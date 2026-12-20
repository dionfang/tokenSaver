/**
 * 样本库自动增长(2026-11-02,承接 importRoutingLog 的对齐结果)。
 *
 * 目的:让"用得越多、语义库越准"这条闭环真正自动跑——routing-log 里的真实 prompt
 * 经对齐器取回完整原文与该轮行为形态,按形态打弱标签,去重后并入样本库(exemplars.json),
 * 并在样本变化时后台重建向量(embedding)。
 *
 * 铁律:
 *   - 黄金集写入面(2026-11-04 全自动定档):**自动代签 + 复核翻案降级**两条机器通道,无人工签字环节;
 *     labelRule 含 ab-constructive 的设计即真值条目复核豁免,永不触碰;
 *   - 标签只来自行为形态,不回灌 L1/L2 预测(翻案降级只摘标签归 unknown,也绝不按预测重贴);
 *   - 频率受限(默认 6h)+ 只在日志有新数据时才跑;
 *   - 向量重建放分离后台(耗时十几秒,不能占钩子时间);
 *   - 全程 fail-open,失败只留痕不影响任何其他功能。
 *
 * 触发:prompt-guard 的 --check 后台分支(见 maybeGrowPool)。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, decisionActive, loadConfig } from './config.mjs';
import { isInquiryShape, normalizeType, classifyPrompt } from './classify.mjs';
import { deriveTierTruth } from './tierTruth.mjs';
import { R3_SEED_MIN, DECISION_BATCH_TIMEOUT_MS } from './thresholds.mjs';
import { buildExemplars, loadPool, promptKey, resolveExemplarCaps } from './buildExemplars.mjs';
import { atomicWriteFileSync, takeJsonLock, releaseJsonLock } from './proc.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = 'autoexemplars.json';
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
// 阶段①(2026-11-10):争议池与标签 TTL
const CONTESTED_FILE = 'contested-pool.jsonl';
const LABEL_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 标签有效期 90 天(复核正常时每周期刷新 reviewedAt)
const CONTESTED_CAP = 500;
const ARB_REASK_MS = 30 * 24 * 60 * 60 * 1000; // 争议池仲裁重问间隔(2026-11-22):决策票免费但每 6h 重投整池是浪费
/** 增长流程内部超时(2026-12-05 用户定档 60-120s):默认 120s。
 *  为什么必须有:2026-12-05 线上——托盘「立即同步」→ --grow-now 在对齐/导出阶段卡死,
 *  持路由锁 11 分钟不返回,面板一直 loading、进度条无数据。托盘 runner 的 6h 死线只兜极端挂死,
 *  用户体感就是"转圈十分钟"。超时后返回 {state:'timeout'},锁由 finally 正常释放,下一次可重试。 */
const GROW_TIMEOUT_MS = 120_000;
/** 复核冷却期(2026-12-05 B 优化,用户批准 A+B)：同一 pkey 距上次复核不足该时长则跳过。
 *  实测依据:golden-review.jsonl 里 872 个已签 pkey **全部**在 7 天内被复核过——每轮重投 880 次,
 *  但标签实际极少变动(翻案率极低)。设 7 天冷却后每轮复核量 ≈ 0,而"标签 TTL 90 天"与
 *  "翻案靠四票一致"两条纠错通道仍然完整:
 *    - TTL(90 天)负责摘掉长期未复核的标签;
 *    - 冷却到期后重新复核,保证每条至少每 7 天被看一次。
 *  设 0 可关闭冷却(回到旧的全量复核行为)。 */
const REVIEW_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

/** 标签 TTL 执行:autoSigned 行 reviewedAt 超期 → 摘签退池;缺失 reviewedAt(迁移期)盖戳保留。
 *  独立于 grow 分支(2026-11-10):长期无新对齐数据时也要能摘掉过期标签。返回 {stamped,demoted,entries}。 */
function enforceLabelTtl(dataDir, now, labelTtlMs) {
  const entries = [];
  let stamped = 0, demoted = 0;
  try {
    const gf = path.join(dataDir, 'routing', 'golden-set.jsonl');
    const gRows = readJsonl(gf);
    if (!gRows.length) return { stamped, demoted, entries };
    let changed = false;
    const next = gRows.map((r) => {
      if (r.autoSigned !== true) return r;
      const at = Number(r.reviewedAt || 0);
      if (!at) { stamped += 1; changed = true; return { ...r, reviewedAt: now }; }
      if (now - at > labelTtlMs) {
        demoted += 1; changed = true;
        entries.push({ pkey: r.pkey || promptKey(r.prompt || ''), prompt: String(r.prompt || '').slice(0, 500), from: r.humanLabel || null, reason: 'ttl-expired' });
        return { ...r, reviewed: false, autoSigned: false, humanLabel: null, autoLabel: null, demotedAt: now, demotedFrom: r.humanLabel || null, demoteRule: 'TTL 过期未复核(自动摘签退池)' };
      }
      return r;
    });
    if (changed) atomicWriteFileSync(gf, next.map((r) => JSON.stringify(r)).join('\n') + '\n');
  } catch { /* fail-open */ }
  return { stamped, demoted, entries };
}

/** 争议/翻案/过期条目入池(按 pkey 合并,保留最近 at,上限 CONTESTED_CAP)。fail-open。 */
function recordContested(dataDir, entries = []) {
  if (!entries.length) return 0;
  try {
    const file = path.join(dataDir, 'routing', CONTESTED_FILE);
    const byKey = new Map();
    for (const r of readJsonl(file)) {
      const k = r.pkey || promptKey(r.prompt || '');
      if (k) byKey.set(k, r);
    }
    for (const e of entries) {
      const k = e.pkey || promptKey(e.prompt || '');
      if (!k) continue;
      byKey.set(k, { ...(byKey.get(k) || {}), ...e, pkey: k, at: Date.now() });
    }
    const rows = [...byKey.values()].sort((a, b) => Number(b.at || 0) - Number(a.at || 0)).slice(0, CONTESTED_CAP);
    atomicWriteFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return entries.length;
  } catch { return 0; }
}

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }

/** 本轮复核已摘签的行不再以代签身份进样本库。pkey 与 promptKey 都参与对齐。 */
export function dropDemotedSigned(signedRows, demotedRows) {
  const dropped = new Set();
  for (const d of demotedRows || []) {
    if (!d) continue;
    if (d.pkey) dropped.add(String(d.pkey));
    const k = promptKey(d.prompt || '');
    if (k) dropped.add(k);
  }
  return (signedRows || []).filter((s) => {
    if (!s || !s.prompt) return false;
    if (s.pkey && dropped.has(String(s.pkey))) return false;
    return !dropped.has(promptKey(s.prompt));
  });
}

/**
 * 合并两个池(raw-labels 历史弱标签 + routing-log 行为标签),按 promptKey 跨文件去重。
 * 纯函数,便于测试。
 */
export function mergePools(primary, extra) {
  const seen = new Set();
  const out = [];
  for (const row of [...(primary || []), ...(extra || [])]) {
    if (!row || !row.prompt || !row.label) continue;
    const k = promptKey(row.prompt);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ...row, promptKey: k });
  }
  return out;
}

/** 把 routing-log 对齐结果转成池条目(只收有标签的)。 */
export function toPoolRows(labels) {
  return (labels || [])
    .filter((r) => r && r.label && r.prompt)
    .map((r) => ({
      id: `rl-${r.promptKey.slice(0, 12)}`,
      project: 'TokenSaver',
      prompt: r.prompt,
      label: r.label,
      labelRule: 'routing-log行为形态',
      toolCalls: r.shape && r.shape.calls,
      writeEdits: r.shape && r.shape.writes,
      reads: r.shape && r.shape.reads,
      source: 'routing-log',
    }));
}

/**
 * R3 硬真值种子(2026-11-22 R3 种子通道):tier-evidence 行 → 'R3' 类池条目。
 * 只认 deriveTierTruth 判 R3 的 p2-escalated 行(escalationTo=R3 或 from=R2 上梯)——
 * R2 档真值不入(multi 类已覆盖 R2 救回,再设 'R2' 类只会稀释 multi 票);非 escalated /
 * 上梯后仍 R1-R2 的行不碰。预测不回灌(#14)不破:deriveTierTruth 签名无 prompt,只吃证据字段;
 * 这也是黄金集治理红线「R3 真值仅 P2 行为证据可达」的既有口径。纯函数,证据字段按
 * tier-evidence 顶层结构适配(escalated/servedTier/escalationFrom·To/calls/writes/errTotal)。
 */
export function r3SeedRows(teRows = []) {
  const out = [];
  for (const r of teRows || []) {
    if (!r || r.escalated !== true || !r.prompt) continue;
    const truth = deriveTierTruth({
      escalated: true,
      escalationTo: r.escalationTo, escalationFrom: r.escalationFrom, servedTier: r.servedTier,
      calls: r.calls, writes: r.writes, errors: r.errTotal,
    });
    if (!truth || truth.tier !== 'R3' || !String(truth.rule || '').startsWith('p2-escalated')) continue;
    out.push({
      id: `te-${String(r.pkey || '').slice(0, 12)}`,
      project: 'TokenSaver',
      prompt: r.prompt,
      label: 'R3',
      confidence: Number(truth.confidence) || 0.8,
      labelRule: 'tier-evidence:p2-escalated(R3 硬真值)',
      source: 'tier-evidence',
    });
  }
  return out;
}

/**
 * 读四档影子账本(usage/routing-shadow.jsonl,source:'tier')→ promptKey → {escalated, servedTier}。
 * 自进化证据回流(2026-11-04):P2 上梯 + 实弹服务档是"低档干不动"的唯一硬证据——黄金集的
 * toolCalls/writeEdits 只能证"活多",证不了"能力不够";这份账本把 R2/R3 真值从恒 0 变成有样本。
 * host 过滤(2026-11-05):影子行自带的宿主标签(zcode|qoder)与 host 过滤条件不符的行不进证据——
 * 两端模型池隔离,别端的 escalated/servedTier 对本端路由没有证据意义。缺 host 的旧行按"通配"收。
 * 同 key 多行取最近,escalated 取并;账本单调增长只读最近 tailCap 行。fail-open(读不到=空表=照旧)。
 */
export function loadShadowEvidence({ dataDir = DATA_DIR, tailCap = 50000, host = null } = {}) {
  const out = new Map();
  let lines;
  try { lines = fs.readFileSync(path.join(dataDir, 'usage', 'routing-shadow.jsonl'), 'utf8').split('\n').filter(Boolean); } catch { return out; }
  if (lines.length > tailCap) lines = lines.slice(-tailCap);
  // 20261126-S2-N4(2026-12-20 T4):证据合并必须限定在同一事件标识内——旧实现跨事件按字段「有值留前值」
  // 拼接:旧上梯行(缺 from/to)+ 后续非上梯行把 servedTier 推到 R3 ⇒ 可伪造 R3 真值。
  // 事件标识=eventId > ts(有 ts 才能判同一事件)> 行号兜底(无 ts 的每行各自独立,不再合并);
  // 跨事件不补字段:上梯字段(from/to/servedTier 等)整组取**最近一次 escalated 事件**自己的值。
  const norm = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const eventsByKey = new Map(); // key → [{ts, rows:[...]}] (同一事件内多行才可合并)
  lines.forEach((l, idx) => {
    let r;
    try { r = JSON.parse(l); } catch { return; }
    if (!r || r.source !== 'tier') return;
    if (host && r.host && r.host !== host) return;
    const key = r.pkey || (r.promptHead ? promptKey(String(r.promptHead)) : null);
    if (!key) return;
    const ek = r.eventId != null ? `id:${r.eventId}` : (r.ts != null ? `ts:${r.ts}|h:${r.host ?? ''}` : `line:${idx}`);
    let list = eventsByKey.get(key);
    if (!list) { list = []; eventsByKey.set(key, list); }
    let ev = list.find((e) => e.ek === ek);
    if (!ev) { ev = { ek, ts: Number(r.ts) || 0, rows: [] }; list.push(ev); }
    ev.rows.push(r);
  });
  for (const [key, list] of eventsByKey) {
    // 每事件先做「事件内」合并(只在本事件行集内留前值——同一请求多行写入才算同一事件)
    const mergeEvent = (rows) => {
      const one = { escalated: false, servedTier: null, servedModel: null, decisionTier: null, flagship: false, escalationFrom: null, escalationTo: null };
      for (const r of rows) {
        if (r.escalated === true) one.escalated = true;
        if (r.flagship === true) one.flagship = true;
        if (norm(r.servedTier)) one.servedTier = norm(r.servedTier);
        if (norm(r.servedModel)) one.servedModel = norm(r.servedModel);
        if (norm(r.decisionTier)) one.decisionTier = norm(r.decisionTier);
        if (norm(r.escalationFrom)) one.escalationFrom = norm(r.escalationFrom);
        if (norm(r.escalationTo)) one.escalationTo = norm(r.escalationTo);
      }
      return one;
    };
    const mergedEvents = list.map((ev) => ({ ts: ev.ts, ...mergeEvent(ev.rows) }));
    const escEvents = mergedEvents.filter((e) => e.escalated);
    const lastEsc = escEvents.length ? escEvents[escEvents.length - 1] : null;
    const latest = mergedEvents[mergedEvents.length - 1];
    // 有上梯事件:整组字段取上梯事件自己(不借后续非上梯事件的 servedTier/from/to 拼接);无则取最近事件
    const src = lastEsc || latest;
    out.set(key, {
      escalated: escEvents.length > 0,
      servedTier: src.servedTier,
      servedModel: src.servedModel,
      decisionTier: src.decisionTier,
      flagship: mergedEvents.some((e) => e.flagship),
      escalationFrom: lastEsc ? lastEsc.escalationFrom : null,
      escalationTo: lastEsc ? lastEsc.escalationTo : null,
    });
  }
  return out;
}

/**
 * 争议池入池映射(纯函数,导出供形状守卫直测)。S2-N1(20261130 夜审 P1):
 * 必须存**原始 voters 对象**({source:{type,...}}),供 arbitrateContested 的 voteLabel 合议读取。
 * 旧实现取 c.vote.voters = voteLabel 的**血缘 detail-map**({type:[sourceNames]}),形状与 voteLabel
 * 读侧契约相反 ⇒ 数组无 .type ⇒ 全部弃权 ⇒ 仲裁通道 500/500 行结构性死亡
 * (生产池实测只积灰;探针回放 0/473 可签、还原形状后 388/473)。
 * c.voters 是 autoSign 收到的原始票(autoSign: contested.push({...c, vote: v, dual}));
 * 仅当 c.voters 缺失(旧调用方/外部注入)才回落 detail-map,读侧 restoreVoters 会兜住存量。
 */
export function toContestedEntry(c) {
  const v = (c && c.vote) || {};
  const rawVoters = (c && c.voters && typeof c.voters === 'object' && Object.keys(c.voters).length)
    ? c.voters
    : (v.voters || {});
  return {
    pkey: c.pkey || promptKey(c.prompt || ''), prompt: String(c.prompt || '').slice(0, 500),
    suggested: v.type || null, votes: v.votes ?? 0, sources: v.sources ?? 0, agreement: v.agreement ?? 0,
    voters: rawVoters, reason: 'quorum-not-met',
  };
}

/**
 * 自动增长一次:对齐 → 并池 → **四票自动代签黄金集** → 写 exemplars.json → 需要时后台重建向量。
 * 返回 {state:'skipped'|'grown'|'failed', ...}。
 */
export async function maybeGrowPool({ dataDir = DATA_DIR, minIntervalMs = DEFAULT_INTERVAL_MS, now = Date.now(), spawnVectors = true, label = true, exportFn = null, labelTtlMs = LABEL_TTL_MS, buildFn = null, timeoutMs = GROW_TIMEOUT_MS } = {}) {
  // 并发锁(2026-11-10 根治):prompt-guard --check 可能多进程同轮并发(09:41 实测两次 grow 叠跑),
  // 重复导出/签入会写坏状态,双双重试向量重建还会叠加常驻重启窗口的资源压力。锁按 pid 存活判定,进程崩溃自动过期。
  const lockPath = path.join(dataDir, 'routing', '.autoexemplars.lock');
  if (!takeJsonLock(lockPath)) return { state: 'skipped', reason: '并发锁占用' };
  // 内部超时(2026-12-05 用户定档):超时返回 {state:'timeout'} 并**照常释放锁**(finally),
  // 不让面板一直 loading、也不让锁挂死到 TTL。协作式:超时后置 aborted 标记,长循环检查后提前退出。
  let timer = null;
  const budget = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  const abort = { aborted: false, at: 0 };
  try {
    return await (budget > 0
      ? Promise.race([
          runGrowInner(abort),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              abort.aborted = true;
              abort.at = Date.now();
              resolve({ state: 'timeout', reason: `增长流程超过 ${Math.round(budget / 1000)}s 未完成(已中止等待,锁已释放;可重试)`, timeoutMs: budget });
            }, budget);
            if (timer.unref) timer.unref();
          }),
        ])
      : runGrowInner(abort));
  } finally {
    if (timer) clearTimeout(timer);
    releaseJsonLock(lockPath);
  }

  async function runGrowInner(abortSignal) {
  try {
    const statePath = path.join(dataDir, 'routing', STATE_FILE);
    const state = readJson(statePath) || {};
    // 节流(2026-11-08 时钟防御):负龄(上次时间戳在未来 = 机器时钟漂移过)不节流,立即放行并自愈——
    // 实弹:错误时钟把 at 写成未来 5 天,6h 节流被判"还剩 131 小时",代签停摆数日无人察觉。
    const age = now - Number(state.at || 0);
    if (state.at && age >= 0 && age < minIntervalMs) return { state: 'skipped', reason: '距上次不足间隔' };
    // Step② 自动触发(2026-11-03 审读修):db→raw-labels 弱标签导出原是全闭环唯一的手动步;
    // 现在随池生长同步重导(本函数只在 prompt-guard --check 后台分支跑,不占注入时间),且放在
    // routing-log 对齐检查之前——db 全量导出是比 routing-log 更全的源头,无新日志时照样值得刷新。
    // 失败 fail-open 沿用旧 raw-labels;exportFn 可注入(测试密闭,不碰真实会话库)。
    try {
      const exp = exportFn || (await import('./exportWeakLabels.mjs')).exportWeakLabels;
      const er = exp({ out: path.join(dataDir, 'routing', 'raw-labels.jsonl') });
      if (er && er.error) console.error(`[warn] 弱标签导出失败(${er.error}),沿用旧 raw-labels`);
    } catch (e) { console.error(`[warn] 弱标签导出异常:${e && e.message ? e.message : e}`); }
    const buildCandidates = buildFn || (await import('./importRoutingLog.mjs')).buildCandidates; // S5-F1 测试缝:可注入对齐器做密闭故障注入
    // logFile 显式按 dataDir 推导(2026-11-03 R1 审查修):buildCandidates 不认 dataDir,缺省会静默落到
    // 全局 routing-log——注入临时 dataDir 的部署/测试隔离契约失效。dbPath 保持全局默认(ZCode 会话库
    // 是机器级资源,与 dataDir 无关;R3 待办:maybeGrowPool 开 dbPath 注入口,测试再密闭)。
    // 协作式中止(2026-12-05):超时已返回 timeout 时不再往下走重活,避免后台继续烧 CPU/写文件。
    // 每次主要步骤前检查一次;已完成的步骤结果保留(写盘是原子的,不会写坏)。
    const checkpoint = (where) => {
      if (abortSignal && abortSignal.aborted) {
        const e = new Error(`超时中止于 ${where}`);
        e.__timeoutAbort = true;
        throw e;
      }
    };
    checkpoint('对齐前');
    // 增量/全量调度(2026-12-05 A 保守版,用户定档):手动触发(托盘「立即同步」/--grow-now,minIntervalMs=0)
    // 走**增量**;6h 节流到点的周期轮走**全量重验**。判定依据 = 本轮是否因节流放行(age 检查在上面已过),
    // 且 state.at 距今 >= 6h。逻辑:minIntervalMs>0(周期轮)且已过节流 → full;minIntervalMs===0(手动)→ incremental。
    // 注意 buildCandidates 自己也按水位 + FULL_VERIFY_INTERVAL_MS 兜底(首装/水位缺失 → 自动 full 一次),
    // 所以这里传 mode 只是"意图",最终以那边判定为准(双保险,不会漏全量也不会误触发全量)。
    const alignMode = minIntervalMs > 0 ? 'full' : 'incremental';
    const built = await buildCandidates({
      logFile: path.join(dataDir, 'usage', 'routing-log.jsonl'),
      out: path.join(dataDir, 'routing', 'routinglog-labels.jsonl'),
      mode: alignMode,
    });
    if (!built.aligned) {
      // 2026-12-05 修正(配合 A 优化):旧判据"本轮 0 对齐"会把**池里积压的待投条目**一并跳过。
      // A 优化后代签只投"未进黄金集的行",积压是常态(增量轮常常 0 新对齐,但池里仍有上百条没投过)。
      // 新判据:只要池里还有"已标但未进集"或"未标"的行,就继续往下走代签;
      // 只有当池里全部行都已进集(且没有 TTL 要处理)时才真 skip。
      const poolNow = readJsonl(path.join(dataDir, 'routing', 'routinglog-labels.jsonl'));
      const goldenNow = readJsonl(path.join(dataDir, 'routing', 'golden-set.jsonl'));
      const inG = new Set(goldenNow.map((r) => r.pkey || promptKey(r.prompt || '')));
      const pending = poolNow.filter((c) => !inG.has(c.promptKey || promptKey(c.prompt || ''))).length;
      // 20261204-S5-N2(2026-12-20 T4):raw-labels 单独增长(对齐 0 但弱标签池变多)也要重建 exemplars/向量——
      // 旧早退只看 "无待投" 就把 exemplars 留旧;现比较 raw-labels 与上次 state 的多少,变多则继续走重建。
      const rawNow = readJsonl(path.join(dataDir, 'routing', 'raw-labels.jsonl')).length;
      const rawPrev = Number(state.rawCount) || 0;
      const rawGrew = rawNow > rawPrev;
      if (pending > 0 || rawGrew) {
        // 有积压或有新弱标签 → 不返回,继续走代签(下方 readJsonl 会重新读同一个文件,语义一致)
      } else {
        // 无新数据且无积压也要执行 TTL(2026-11-10):标签不因"管线闲着"而永久有效
        const ttl = enforceLabelTtl(dataDir, now, labelTtlMs);
        if (ttl.entries.length) recordContested(dataDir, ttl.entries);
        fs.mkdirSync(path.dirname(statePath), { recursive: true });
        fs.writeFileSync(statePath, JSON.stringify({ at: now, result: built, rawCount: rawNow, ttl: { stamped: ttl.stamped, demoted: ttl.demoted } }) + '\n');
        return { state: 'skipped', reason: '无新对齐数据且池内无待投条目', logRows: built.total, ttlDemoted: ttl.demoted };
      }
    }
    const labels = readJsonl(path.join(dataDir, 'routing', 'routinglog-labels.jsonl'));
    // 四票合议代签:L1/L2/决策/行为,决策票按模型档案门槛加权(signing.min 起投/twoVote 记 2 票,反压制),
    // 唯一领先 + 权重≥2 + ≥2 源才签。
    let signStats = null;
    let signedRows = [];
    let reviewStats = null;
    let arbStats = null; // 争议池二轮仲裁(2026-11-22):{asked, signed, stillContested, note}
    if (label) {
      // 影子证据按宿主过滤:两端模型池隔离,qoder 行的 escalated/servedTier 对 zcode 路由无证据意义
      // (promptKey 对齐器不带端信息;宿主名从代理账本口径取,影子行缺 host 的旧记录按通配收进)
      const shadowHost = await detectShadowHost({ dataDir });
      const shadowEvidence = loadShadowEvidence({ dataDir, host: shadowHost });
      checkpoint('代签前');
      const r = await autoSignGolden({ dataDir, labels, shadowEvidence });
      signStats = r;
      signedRows = r.signed || [];
      // 复核翻案(2026-11-04 全自动纠错通道):与代签同周期,同一套四票复核已签机器条目
      checkpoint('复核前');
      try { reviewStats = await reviewGolden({ dataDir }); } catch { /* 复核 fail-open */ }
      // 争议池二轮仲裁(2026-11-22):tev1 对池内 quorum-not-met 条目带外重投一票,与已记的
      // l1/l2/behavior 票合议(voteLabel 同口径,1B 行为否决照旧);达成则签入黄金集并移出争议池。
      checkpoint('仲裁前');
      try { arbStats = await arbitrateContested({ dataDir, now }); } catch { /* 仲裁 fail-open */ }
    }
    // ---------- 阶段①(2026-11-10):争议池 + 标签 TTL ----------
    // 争议池:四票未签出的候选 + 复核翻案行 → data/routing/contested-pool.jsonl(不进黄金集),
    //   供后续人工/跨模型复核;按 pkey 合并、上限 500、按 at 保留最近。
    // TTL:有 reviewedAt 且超期的机器签入行 → 摘签退池(标签不永久有效);缺失 reviewedAt = 迁移期,
    //   盖当前时间戳保留(不误杀存量 279 行)。
    const contestedEntries = [];
    if (signStats && Array.isArray(signStats.contestedRows)) {
      for (const c of signStats.contestedRows) {
        contestedEntries.push(toContestedEntry(c));
      }
    }
    if (reviewStats && Array.isArray(reviewStats.demotedRows)) {
      for (const d of reviewStats.demotedRows) {
        contestedEntries.push({
          pkey: d.pkey || promptKey(d.prompt || ''), prompt: String(d.prompt || '').slice(0, 500),
          suggested: null, reason: 'review-demoted', demoteRule: d.demoteRule || null,
        });
      }
    }
    const ttl = enforceLabelTtl(dataDir, now, labelTtlMs);
    if (ttl.entries.length) contestedEntries.push(...ttl.entries);
    if (ttl.stamped || ttl.demoted) reviewStats = { ...(reviewStats || {}), ttlStamped: ttl.stamped, ttlDemoted: ttl.demoted };
    if (contestedEntries.length) recordContested(dataDir, contestedEntries);
    const primary = loadPool(path.join(dataDir, 'routing', 'raw-labels.jsonl')).pool;
    const extra = toPoolRows(labels);
    // 自动代签的标签回流样本库(2026-11-02 补分发链路;2026-11-06 修优先级倒置):L2 向量空间原先只学
    // "行为形态"标签;代签标签是四票合议,更准 ⇒ 同 prompt 去重**代签排最前**(mergePools 先到先得)。
    // 旧实现把 raw 弱标签放 primary 位,172 条代签只有 4-5 条进库(97% 被去重+120/类配额掐断),
    // "进化回路"两端皆断——现 signed → raw → routing-log 三级优先,配额内代签先占位。
    const signedPool = dropDemotedSigned(signedRows, reviewStats && reviewStats.demotedRows).map((s) => ({
      id: `as-${String(s.pkey || s.prompt || '').slice(0, 12)}`,
      project: s.project || 'TokenSaver',
      prompt: s.prompt,
      label: s.humanLabel,
      labelRule: `ensemble:${s.labelRule || ''}`,
      toolCalls: s.evidence && s.evidence.toolCalls,
      writeEdits: s.evidence && s.evidence.writeEdits,
      // 质量排序用(2026-11-10):signed 来源 + 合议一致度 + 签入时间;新签行因此能挤掉旧弱标签
      confidence: Number(s.agreement) || 0,
      signedAt: Number(s.signedAt) || 0,
      source: 'auto-signed',
    }));
    // R3 硬真值种子通道(2026-11-22):tier-evidence 的 p2-escalated→R3 行按 'R3' 类入池——
    // l2TierRescue 的 R2→R3 救援分支有类才通电(此前库内 R3 类恒 0,分支结构性死亡)。门槛
    // R3_SEED_MIN(thresholds 单源,沿"每类 ≥8 条补嵌"既定设计):不足则计数不入场,噪声隔离。
    // 种子排池首(硬真值优先于弱标签同 prompt 去重);R2 档真值不入池(multi 类已覆盖 R2 救回)。
    const r3SeedsAll = r3SeedRows(readJsonl(path.join(dataDir, 'routing', 'tier-evidence.jsonl')));
    const r3Seeds = r3SeedsAll.length >= R3_SEED_MIN ? r3SeedsAll : [];
    const merged = mergePools([...r3Seeds, ...signedPool, ...primary], extra);
    const exCfg = (() => {
      const c = loadConfig({ soft: true }); // S14-F1(20261120 夜审):后台路径禁 process.exit,坏 JSON 走默认空
      return c._configError ? {} : (c.exemplars || {});
    })();
    const builtLib = buildExemplars(merged, resolveExemplarCaps(exCfg)); // 0=不限;正数才截断
    const exemplars = builtLib.exemplars;
    const outFile = path.join(dataDir, 'routing', 'exemplars.json');
    const before = readJson(outFile);
    // 变更检测用**内容签名**(条数 + id/label 摘要),不能只看条数:2026-11-02 代签标签回流后
    // 条数不变但标签变了,只看条数会漏掉向量重建 → 向量表里的标签陈旧。
    const sig = (arr) => arr.map((e) => `${e.id}:${e.label}`).join('|');
    const beforeSig = before && Array.isArray(before.exemplars) ? sig(before.exemplars) : '';
    const beforeN = (before && Array.isArray(before.exemplars) ? before.exemplars : []).length;
    atomicWriteFileSync(outFile, JSON.stringify({ ...builtLib, source: 'raw-labels + 自动代签 + routing-log行为形态' }, null, 1) + '\n');
    const changed = sig(exemplars) !== beforeSig;
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const slim = (o) => (o ? Object.fromEntries(Object.entries(o).filter(([k]) => !/Rows$/.test(k))) : o); // 状态文件不落整批行(防膨胀)
    fs.writeFileSync(statePath, JSON.stringify({ at: now, pool: merged.length, exemplars: exemplars.length, changed, r3Seeds: r3SeedsAll.length, rawCount: primary.length, sign: slim(signStats), review: slim(reviewStats), arb: slim(arbStats) }) + '\n');
    if (changed && spawnVectors) {
      // 向量重建耗时十几秒 → 分离后台,不等它
      try {
        const child = spawn(process.execPath, [path.join(here, 'modelRoute.mjs'), '--build-vectors'], {
          cwd: here, detached: true, stdio: 'ignore', windowsHide: true,
        });
        child.unref();
        // 留痕分工(2026-11-10 根治):成功/失败由**子进程自己**写(见 modelRoute --build-vectors 分支);
        // 这里只兜底记录异常退出——父进程(prompt-guard --check)可能先退,旧实现全靠它的 exit 回调,
        // 结果 09:41 失败时 build-vectors.log 0 字节、问题被静默一整天。
        const logPath = path.join(path.dirname(statePath), 'build-vectors.log');
        child.on('exit', (code, signal) => {
          if (code === 0 && !signal) return; // 正常退出:子进程已自行落痕,不重复
          try { fs.appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), source: 'spawn-exit', code, signal }) + '\n'); } catch { /* 日志失败不影响主流程 */ }
        });
      } catch { /* 起不来不影响样本库本身 */ }
    }
    return { state: 'grown', pool: merged.length, exemplars: exemplars.length, before: beforeN, changed, r3Seeds: r3SeedsAll.length, contestedPooled: contestedEntries.length, sign: signStats, review: reviewStats, arb: arbStats };
  } catch (e) {
    // 超时中止(2026-12-05):不算失败——已完成的步骤都落盘了,不写 state.at(否则会把
    // 本可重试的一轮节流掉 6h),返回 timeout 让调用方/面板知道是超时而非错误。
    if (e && e.__timeoutAbort) {
      return { state: 'timeout', reason: String(e.message || '超时中止'), timeoutMs: budget };
    }
    // S5-F1(20261118):失败也回写 state.at——原 catch 直接 return,节流看旧 at 连续放行,
    // 黄金集空/报告写失败窗口每轮空转烧 CPU。回写 at 让节流在失败后同样生效。
    try {
      const sp = path.join(dataDir, 'routing', STATE_FILE);
      fs.mkdirSync(path.dirname(sp), { recursive: true });
      fs.writeFileSync(sp, JSON.stringify({ at: now, error: String(e && e.message ? e.message : e) }) + '\n');
    } catch { /* 状态写失败不掩盖原错误 */ }
    return { state: 'failed', reason: String(e && e.message ? e.message : e) };
  }
  }
}

/**
 * 四票合议自动代签(2026-11-03 三投票+一加权定档,L3 层取消;2026-11-09 v3 口径正式化为四票合议):
 *   四票 = L1(词法)/L2(向量)/决策模型/行为形态;
 *   决策票是常驻合议方(本机 225 条实测 49% 成票依赖其凑 quorum,名实相符):起投与 2 票权重门槛按
 *     模型判定档案(resolveDecisionProfile().signing,缺省回退 0.6/0.9)标定——
 *     ≥twoVoteConf 记 2 票/≥min 记 1 票/更低弃权,可影响代签结果,但单票永不独签(quorum 仍要求最高票 ≥2 个不同投票源);
 *   反压制:决策票与行为票相左时权重降回 1 票(autoLabel.voteLabel);断网/跳闸 → 决策票弃权,三票照常,完全离线可用。
 * 唯一领先且 ≥2 票 ⇒ 签(reviewed=true, autoSigned=true);平票/单票 ⇒ 只留池。
 * 产出诊断报告(auto-label-report.md),**不需要人签字**。
 */
/**
 * 决策台账索引(2026-12-05 台账复用):读 data/routing/decision-ledger.jsonl,按 pkey 建
 * 「最新一条 type 判定」映射。用于代签时跳过重投——决策模型确定性,同 pkey 结果不变。
 *
 * 口径要点:
 *   - 只取 kind='type'(难度形态轴);tier 判定(R1-R4)是另一条轴,不参与代签投票。
 *   - 后写覆盖=取最新(同一 pkey 有多个记录时,last-write-wins,与台账 append 顺序一致)。
 *   - 台账行数可达 10 万级(实测 99,915 行);整文件读一遍约 100ms,远比逐条重投(124ms × N)划算。
 *   - 文件缺失/损坏 → 空 Map(退化为全量实投,不影响正确性)。
 *   - 抽出独立函数便于测试注入与观测。
 */
export function buildDecisionLedgerIndex(dataDir = DATA_DIR, { backend = null } = {}) {
  const out = new Map();
  let lines;
  try {
    lines = fs.readFileSync(path.join(dataDir, 'routing', 'decision-ledger.jsonl'), 'utf8').split('\n');
  } catch { return out; }
  for (const line of lines) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || r.kind !== 'type' || !r.pkey || !r.choice) continue;
    // 20261218-S2-N2(2026-12-20 T2):按后端代际过滤——判定模型切换后,旧代际票不再被复用进四票(dmModel 血缘不漂移)。
    // 传 backend 才过滤(旧行 model 缺失时不过滤,向后兼容);不传=全量索引(旧调用方口径)。
    if (backend != null && r.model && String(r.model) !== String(backend)) continue;
    out.set(String(r.pkey), {
      choice: r.choice,
      confidence: Number(r.confidence) || 0,
      probabilities: r.probabilities || {},
      model: r.model || null,
      batchSize: Number(r.batchSize) || 1,
      ts: Number(r.ts) || 0,
    });
  }
  return out;
}

/**
 * 四票组装(代签与复核共用):L1 词法 / L2 向量(低置信弃权)/ 决策模型加权 / 行为形态。
 * 行为票默认取 row.label(代签候选=行为形态标签);复核场景传 behaviorFrom(row) 按 evidence 重放。
 * 决策模型批量判定失败/异常 → 跳闸并弃权,三票照常。返回 {voters:Map(row→voters), decisionNote}。
 */
async function gatherVoters({ rows, dataDir, l2MinConf, decisionMinConf, twoVoteConf = 0.9, classifyBatchFn, behaviorFrom = null }) {
  // 黄金集 L1 票走**不对齐**的决策树(2026-12-19):语义分类自 2026-12-19 起默认按词法难度定档对齐(见 classifyRules 头注),
  // 但代签的 L1 票必须与被评的 classifyDifficulty 互相独立——对齐后这张票在 R1/非 R1 上恒等于难度定档的结论,
  // 经 标签→R 真值(scoreGoldenTier/tierOptimize 的量尺)回流,就是 #14 红线禁止的"预测回灌"。
  const { classifyRules } = await import('./classify.mjs');
  const { l2EmbedFn, loadVectors, knnClassify, vectorsMatchModel } = await import('./modelRoute.mjs');
  const { signable } = await import('./autoLabel.mjs');
  const embedFn = await l2EmbedFn({ dataDir });
  // 指纹不符(嵌入模型已切换)→ KNN 票弃权,不拿旧维度向量出错票(2026-11-08 修)
  const vectorsLoaded = loadVectors(dataDir);
  const vectorsDoc = embedFn && vectorsMatchModel(vectorsLoaded) ? vectorsLoaded : null;
  const dm = await import('./decisionModel.mjs');
  const cfgRaw = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'code-index.config.json'), 'utf8')); } catch { return {}; }
  })();
  // 判定总闸(v4 2026-11-09 远程链删):本地判定恒启用(decisionActive 恒 true);断路器开着时决策票弃权退三票。
  // 把 data config 传给判定:judgeBatch 恒本地(ollama/常驻),与代理判定同口径。
  const decisionOn = decisionActive(cfgRaw) && !dm.breakerOpen(dataDir);
  const decisionByRow = new Map();
  let decisionNote = null;
  let dmModel = null; // 决策模型血缘(2026-11-09):judgeBatch 返回的 backend,随决策票落盘 golden-set
  let ledgerReused = 0; // 台账复用计数(2026-12-05),供 note 与日志观测
  if (decisionOn) {
    try {
      const batch = classifyBatchFn || dm.classifyBatch;
      const cand = rows.map((r, i) => ({ id: i + 1, text: String(r.prompt || ''), row: r })).filter((x) => signable(x.row.prompt));
      if (cand.length) {
        const prof = dm.resolveDecisionProfile ? dm.resolveDecisionProfile(cfgRaw, { dataDir }) : null;
        const maxLat = Number(prof?.arm1?.maxLatencyMs) > 0 ? Number(prof.arm1.maxLatencyMs) : DECISION_BATCH_TIMEOUT_MS; // S2-N5:默认预算单源 thresholds
        // 台账复用(2026-12-05 用户裁定):决策模型是**确定性**的(实测同 prompt 同条件连跑 10 次,
        // choice 与 confidence 六位小数逐位相同),所以同一 pkey 的既往判定结果可直接复用,不必重投。
        // 实测本机:935 条待投里 891 条(95%)台账已有结果 → 只 44 条需实投,246s 段的决策调用几乎清零。
        // 口径:pkey 取 promptKey(完整 prompt,400 字上限),与 appendDecisionLedger 落盘口径完全一致;
        //       取该 pkey **最后一条** kind='type' 记录(后写覆盖=最新)。同名 pkey 既在会话阶段判过
        //       又在代签轮判过时,最新的通常是代签轮(batchSize>1,不带 context),与本次判定条件同型。
        // 边界(保留说明,不做判断):若某 prompt 只在会话阶段判过、从未进过代签池,其最新记录带 context,
        //       复用会有偏差。当前数据 0 例;真出现时按"复用即可"处理(标签是独立难度近似,偏差可接受)。
        // 20261218-S2-N2(2026-12-20 T2):台账复用按当前判定后端代际过滤(prof.backend)——模型切换后旧代际票不串味
        const ledgerIdx = classifyBatchFn ? new Map() : buildDecisionLedgerIndex(dataDir, { backend: prof?.backend || null });
        const reuseRows = [];
        const needRows = [];
        for (const x of cand) {
          const hit = ledgerIdx.get(promptKey(x.text));
          if (hit) { decisionByRow.set(x.row, { type: hit.choice, confidence: hit.confidence, probabilities: hit.probabilities, reused: true }); reuseRows.push(hit); }
          else needRows.push(x);
        }
        ledgerReused = reuseRows.length;
        // 血缘:复用命中时优先取台账里的 model(与实投同源);否则下方实投结果覆盖。
        if (reuseRows.length) dmModel = reuseRows[reuseRows.length - 1].model || dmModel;
        if (needRows.length) {
          const dr = await batch(needRows.map((x) => x.text), { config: cfgRaw, timeoutMs: maxLat }); // S2-2: honoring 档案 maxLatencyMs
          if (dr.skipped) {
            // 批量嵌入让行(2026-11-10):忙跳过 ≠ 故障——不跳闸,决策票本轮弃权,三票照常签
            decisionNote = dr.error || '批量嵌入进行中,决策票本轮弃权';
          } else if (dr.error) {
            dm.tripBreaker(`代签加权失败:${dr.error}`, dataDir);
            decisionNote = `决策模型失败已跳闸:${dr.error}`;
          } else {
            dmModel = dr.backend || dmModel;
            const byId = new Map(needRows.map((x) => [x.id, x]));
            for (const a of dr.answers) {
              const src = byId.get(a.id);
              if (src) decisionByRow.set(src.row, a);
            }
            if (dr.failedChunks) {
              const retryInfo = dr.retriedChunks ? `,退避重试 ${dr.retriedChunks} 次` : '';
              decisionNote = `决策模型 ${dr.failedChunks}/${dr.chunks} 个分片失败已跳过(其余照常计票${retryInfo})`;
            }
          }
        }
        if (reuseRows.length && !decisionNote) {
          decisionNote = `决策票台账复用 ${reuseRows.length} 条(实投 ${needRows.length} 条;模型确定性,同 pkey 结果不变)`;
        }
      }
    } catch (e) {
      dm.tripBreaker(`代签加权异常:${e && e.message ? e.message : e}`, dataDir);
      decisionNote = '决策模型异常已跳闸';
    }
  }
  const voters = new Map();
  // LOO 参照集 pkey 索引(2026-11-10 阶段①):签入行会回流样本库,同一 prompt 的自邻居 cosine≈1;
  // 代签/复核时按 pkey 排除自身,断掉"L2 背答案自证"(taintFactor 只降权不剔除)。
  const refPkeys = vectorsDoc ? new Set(Object.values(vectorsDoc.vectors || {}).map((e) => e && e.pkey).filter(Boolean)) : null;
  for (const c of rows) {
    const l1 = classifyRules(c.prompt, { tierAlign: false }); // 不对齐:与被评的难度分类器保持独立(#14 红线,见函数头)
    let l2 = null;
    // S5-N1(20261204 夜审,2026-12-20):LOO 身份键必须由**完整 prompt** 统一重算 promptKey(400 字);
    // 旧码直接取 c.pkey/c.promptKey(来自 routinglog 的 200 字剪头键),与向量条目 pkey(400) 对不上 ⇒
    // 长 prompt 的自邻居不被排除,以 0.99 置信参与投票。c.promptKey200 仅留作影子账本 join,不作排除键。
    const pk = promptKey(c.prompt || '');
    if (embedFn && vectorsDoc) {
      try {
        const v = await embedFn(c.prompt);
        l2 = knnClassify(v, vectorsDoc, { excludePkey: pk });
        if (l2 && refPkeys && refPkeys.has(pk)) l2.loo = true; // 审计标记:该票已排除自邻居
      } catch { /* L2 失败算弃权 */ }
    }
    const dec = decisionByRow.get(c);
    const dmVote = dec && dec.confidence >= decisionMinConf
      ? { type: dec.type, confidence: dec.confidence, weight: dec.confidence >= twoVoteConf ? 2 : 1, model: dmModel } // 2 票权重门槛按模型档案(v3)
      : null;
    voters.set(c, {
      l1,
      l2: l2 && l2.confidence >= l2MinConf ? l2 : null,                       // 低置信弃权
      decision: dmVote,
      behavior: behaviorFrom ? behaviorFrom(c) : (c.label ? { type: c.label } : null),
    });
  }
  return { voters, decisionNote };
}

async function readL2MinConf(dataDir) {
  // 统一走 resolveL2Config(2026-11-07 嵌套收口):l2.vote.minConf 新结构优先,旧 l2.minConf/旧顶层回落
  try {
    const { resolveL2Config } = await import('./modelRoute.mjs');
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'code-index.config.json'), 'utf8')) || {};
    return resolveL2Config(cfg.modelRouting || {}).voteMinConf;
  } catch { return 0.6; }
}

export async function autoSignGolden({ dataDir = DATA_DIR, labels = null, minVotes = 2, decisionMinConf = null, twoVoteConf = null, l2MinConf = null, classifyBatchFn = null, shadowEvidence = null } = {}) {
  // l2MinConf 缺省读配置 l2.minConf(与 classifyRoute 同一口径,2026-11-03 R1 审查修):
  // 旧硬编码 0.75 在边际置信口径下让 L2 票几乎恒弃权,配置调阈值不生效。
  if (l2MinConf == null) l2MinConf = readL2MinConf(dataDir);
  // 决策票门槛缺省读模型判定档案(v3,2026-11-09):signing.min=起投 / signing.twoVote=2 票权重;
  // 未建档模型回退 FALLBACK(signing 0.6/0.9 沿用旧硬编码;arm1 live:false 恒影子,并非全行为零漂移)。
  if (decisionMinConf == null || twoVoteConf == null) {
    const { resolveDecisionProfile } = await import('./decisionModel.mjs');
    // 20261121-S2-F1(2026-12-20 T4):档案门槛走 dataDir 同源(gatherVoters 同口径),隔离调用不再读生产档案
    const cfgForProfile = (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'code-index.config.json'), 'utf8')); } catch { return {}; } })();
    const prof = resolveDecisionProfile(cfgForProfile, { dataDir });
    if (decisionMinConf == null) decisionMinConf = Number(prof.signing.min) || 0.6;
    if (twoVoteConf == null) twoVoteConf = Number(prof.signing.twoVote) || 0.9;
  }
  const rows = labels || readJsonl(path.join(dataDir, 'routing', 'routinglog-labels.jsonl'));
  const { autoSign, mergeAutoSigned, writeReport } = await import('./autoLabel.mjs');
  const { renumberGolden } = await import('./buildExemplars.mjs');
  const goldenFile = path.join(dataDir, 'routing', 'golden-set.jsonl');
  const existing0 = readJsonl(goldenFile);
  // A 优化(2026-12-05,用户批准 A+B):**已在黄金集的行不再重投四票**。
  // 口径说明(实测校准):跳过的判据是"pkey 已在该黄金集",不是"已有 label"——
  // 后者危险:1034 条有 label 的行里 537 条并不在黄金集(它们当初 quorum 不够落在争议池),
  // 若按 label 跳过,这 537 条永远没机会进集,等于悄悄停掉代签闭环。
  // 收益(本机实测):1614 条 → 1016 条需投,省 598 次(约 37%)。
  // 语义代价:已在集行的 voters/agreement 不再每周刷新(标签本身不变;复核通道 reviewGolden
  // 仍会按冷却期重算它们的票,审计信息不会永久僵死)。
  const inGolden = new Set(existing0.map((r) => r.pkey || promptKey(r.prompt || '')));
  // 只按"是否已在集"过滤,**不在这里做 signable 过滤**——gatherVoters 内部会 map+filter
  // 并保持原始下标作为 decision id(S2-F1 契约),在这里提前筛掉会让 id 整体前移、决策票错贴。
  const needsVote = rows.filter((c) => !inGolden.has(c.promptKey || promptKey(c.prompt || '')));
  const { voters, decisionNote } = needsVote.length
    ? await gatherVoters({ rows: needsVote, dataDir, l2MinConf, decisionMinConf, twoVoteConf, classifyBatchFn })
    : { voters: new Map(), decisionNote: null };
  const withVotes = needsVote.map((c) => ({ ...c, voters: voters.get(c) }));
  const { signed, contested, skipped } = autoSign(withVotes, (c) => c.voters, { minVotes });
  // 影子账本证据回流:promptKey 命中 → evidence 补 escalated/servedTier(P2 硬证据进行为真值,
  // 让 R2/R3 不再是"恒 0";"活多"证不了能力,这份证据才证"低档干不动")。只补不删。
  // signedAt(2026-11-10 阶段①):签入时间戳,TTL 复核的起点;每条都盖,不留"无时间"的标签。
  const signedAt = Date.now();
  // 人工改档锚点回流(20261119 用户裁定,影子先行):仅 live=true 才把人工改档档写进 evidence 供 deriveTierTruth;
  // 默认 live=false 只采集+审计(auditSwitchAgreement),不改真值/代签行为。would* 永不作真值(防循环红线)。
  let msAnchors = null, msLive = false;
  try {
    const ms = await import('./manualSwitch.mjs');
    const lc = loadConfig({ soft: true }); // S14-F1(20261120 夜审):坏 config JSON 时 process.exit 不可捕获,catch 兜不住——soft 化后 msLive=false 即零影响
    const msCfg = lc._configError ? ms.SWITCH_DEFAULTS
      : { ...ms.SWITCH_DEFAULTS, ...(lc.modelRouting?.manualSwitch || {}) };
    msLive = msCfg.enabled === true && msCfg.live === true;
    if (msLive) msAnchors = ms.loadManualSwitchAnchors({ dataDir });
  } catch { /* 通道不可用 = 零影响 */ }
  const signedWithEvidence = signed.map((s) => {
    if (!s.evidence) return { ...s, signedAt };
    // 影子账本的 pkey 是 promptKey(原文前 200 字)。代签原文用默认 400 会让超长 prompt 对不上。
    // 人工改档锚点仍按全文 400 存储,两边分开查,避免修好影子回流时拆掉锚点。
    const pkShadow = promptKey(String(s.prompt || ''), 200);
    const pkAnchor = promptKey(String(s.prompt || ''));
    const ex = shadowEvidence && shadowEvidence.get(pkShadow);
    const extra = {};
    if (ex) {
      if (ex.escalated === true) extra.escalated = true;
      if (ex.servedTier) extra.servedTier = ex.servedTier;
      // P3(2026-12-19):难度 R4 人类轮的 flagship 章——用户点名旗舰的用户侧真值(deriveTierTruth 最高优先级分支)。
      if (ex.flagship === true) extra.flagship = true;
      // S2-1(20261119 夜审):上梯事件行的 from/to 一并回流——黄金证据缺 escalationTo 时
      // deriveTierTruth 只能按 servedTier 回落,真值单源字段不能断流。
      if (ex.escalationFrom) extra.escalationFrom = ex.escalationFrom;
      if (ex.escalationTo) extra.escalationTo = ex.escalationTo;
    }
    if (msLive && msAnchors) {
      const a = msAnchors.get(pkAnchor);
      if (a) { extra.manualSwitch = true; extra.manualSwitchTo = a.toTier; extra.manualSwitchDir = a.dir; extra.manualSwitchLive = true; }
    }
    if (!Object.keys(extra).length) return { ...s, signedAt };
    return { ...s, signedAt, evidence: { ...s.evidence, ...extra } };
  });
  const merged = renumberGolden(mergeAutoSigned(signedWithEvidence, existing0));
  atomicWriteFileSync(goldenFile, merged.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const report = writeReport({ signed, contested, skipped }, { dataDir, decisionNote: decisionNote || '' });
  return { signed: signedWithEvidence, signedCount: signedWithEvidence.length, contested: contested.length, skipped: skipped.length, contestedRows: contested, skippedRows: skipped, golden: merged.length, report: report.out, decisionNote: decisionNote || null };
}

/**
 * 黄金集周期复核(2026-11-04 用户定档:全自动、无人工签后的纠错通道):
 *   对**机器签发**(autoSigned=true)的已签条目用同一套四票重新评审;
 *   当前投票全员一致(唯一领先 + 权重≥minVotes + ≥2 源,与代签同证据强度)且 ≠ 原标签
 *   ⇒ **翻案降级**:摘 reviewed/autoSigned/humanLabel 退回样本池(下个代签周期凭证据可重签);
 *   绝不按当前预测重贴新标签——预测只撤销置信、不写真值,"L1/L2 预测不回灌"红线保持。
 *   豁免:autoSigned!==true 的条目(ab-constructive 设计即真值是全集最高质量真值,永不触碰)。
 *   行为票按 evidence 重放 labelFromShape(证据缺失则弃权);复核历史落 golden-review.jsonl
 *   (stability 口径=历次复核"维持"占比,翻转率最高者即疑似错签排序列表),复核段追加进
 *   auto-label-report.md。全程 fail-open。
 */
export async function reviewGolden({ dataDir = DATA_DIR, minVotes = 2, decisionMinConf = null, twoVoteConf = null, l2MinConf = null, classifyBatchFn = null, now = Date.now(), cooldownMs = REVIEW_COOLDOWN_MS } = {}) {
  if (l2MinConf == null) l2MinConf = readL2MinConf(dataDir);
  // 决策票门槛缺省读模型判定档案(v3,与 autoSignGolden 同口径)
  if (decisionMinConf == null || twoVoteConf == null) {
    const { resolveDecisionProfile } = await import('./decisionModel.mjs');
    const cfgForProfile = (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'code-index.config.json'), 'utf8')); } catch { return {}; } })();
    const prof = resolveDecisionProfile(cfgForProfile, { dataDir }); // S2-F1: dataDir 同源
    if (decisionMinConf == null) decisionMinConf = Number(prof.signing.min) || 0.6;
    if (twoVoteConf == null) twoVoteConf = Number(prof.signing.twoVote) || 0.9;
  }
  const { voteLabel, signable } = await import('./autoLabel.mjs');
  const { labelFromShape } = await import('./importRoutingLog.mjs');
  const goldenFile = path.join(dataDir, 'routing', 'golden-set.jsonl');
  const rows = readJsonl(goldenFile);
  const reviewFile = path.join(dataDir, 'routing', 'golden-review.jsonl');
  // B 优化(2026-12-05,用户批准 A+B):复核冷却期——同一 pkey 距上次复核 < cooldownMs 则跳过。
  // 实测 872 个已签 pkey 全在 7 天内复核过,每轮重投 880 次而标签几乎不变(翻案极罕见)。
  // 冷却到期后自然回到复核队列;reviewedAt 每轮仍刷新(对 kept 行),所以 90 天 TTL 摘签不受影响。
  const lastReviewByPkey = new Map();
  if (cooldownMs > 0) {
    try {
      for (const h of readJsonl(reviewFile)) {
        const k = h.pkey || h.promptHead;
        if (!k) continue;
        const t = Number(h.ts) || 0;
        if (t > (lastReviewByPkey.get(k) || 0)) lastReviewByPkey.set(k, t);
      }
    } catch { /* 台账读不到 → 不设冷却(退化为全量复核) */ }
  }
  const cand0 = rows.filter((r) => r.autoSigned === true && r.reviewed === true && signable(r.prompt));
  const cand = cooldownMs > 0
    ? cand0.filter((r) => {
        const k = r.pkey || r.promptKey || promptKey(String(r.prompt || ''));
        const last = lastReviewByPkey.get(k) || Number(r.reviewedAt) || 0;
        return !last || (now - last) >= cooldownMs;
      })
    : cand0;
  const cooled = cand0.length - cand.length;
  // 冷却跳过的行也要刷新 reviewedAt:否则它们的 reviewedAt 一直停在上次复核时刻,
  // 一旦超过 90 天就会被 TTL 误摘(它们明明刚复核过,只是没到冷却期)。这条很关键。
  const cooledStillStamped = cooled > 0 ? rows.filter((r) => r.autoSigned === true && r.reviewed === true && signable(r.prompt) && !cand.includes(r)) : [];
  const { voters, decisionNote } = await gatherVoters({
    rows: cand, dataDir, l2MinConf, decisionMinConf, twoVoteConf, classifyBatchFn,
    behaviorFrom: (r) => {
      const ev = r.evidence || {};
      const calls = Number(ev.toolCalls);
      const writes = Number(ev.writeEdits);
      if (!Number.isFinite(calls) || !Number.isFinite(writes)) return null; // 证据缺失 → 行为弃权
      const t = labelFromShape({ calls, writes });
      return t ? { type: t } : null;
    },
  });
  const demotedSet = new Map();
  const reviewRows = [];
  const reviewedHeavySet = new Set(); // heavy 反向候选当轮点名去重(跨周期由 reviewRows 台账留痕)
  for (const r of cand) {
    // multi 疑问形态一票否决(2026-11-06 用户拍板):标签=multi 但原文是疑问/征询形态(isInquiryShape:
    // 疑问结构+无祈使+无实改组锚)**且** L1 元提问防线也弃权(classifyPrompt=null)——双确认才否决,
    // 带疑问从句的真任务(把X注册进Y,L1 判 routine)不误伤。行为票把会话级工作强度漏进了单轮标签,
    // "问"被签成"做";否决独立于投票多数(行为票认同正是这批错标的成因),只摘标退池、绝不按预测重贴(红线)。
    if (normalizeType(r.humanLabel) === 'multi' && isInquiryShape(r.prompt) && classifyPrompt(r.prompt) == null) {
      demotedSet.set(r, {
        ...r, reviewed: false, autoSigned: false, humanLabel: null, autoLabel: null,
        demotedAt: now, demotedFrom: r.humanLabel,
        demoteRule: 'multi疑问形态一票否决(问被签成做,2026-11-06 定向翻案)',
      });
      reviewRows.push({
        ts: now, pkey: r.pkey || null, promptHead: String(r.prompt || '').slice(0, 120),
        from: r.humanLabel || null, verdict: 'demoted', votes: 0, sources: 1,
        voters: { multi: ['inquiry-morphology'] },
      });
      continue;
    }
    // multi 行为证据强度对齐(2026-11-06 用户拍板第二刀):multi 是强度声明——evidence 重放
    // labelFromShape 不到 heavy(写≥3/调用≥15)⇒ 签名管线内部不一致(别的票盖过了行为票),复核即摘。
    // 反向候选(2026-11-06 补):light/routine 但 evidence 重放=heavy 的也进复核——此前单向只查 multi,
    // 7 条"写 3-8 个文件"的重活被漏摘;不过反向只**点名不直接摘标**(行为票把会话级强度漏进单轮标签的
    // 方向恰好相反,直接摘会重蹈疑问形态覆辙),靠下方四票复核对齐裁定。
    const behaviorVote = (voters.get(r) || {}).behavior;
    if (normalizeType(r.humanLabel) === 'multi' && behaviorVote && behaviorVote.type && behaviorVote.type !== 'multi') {
      demotedSet.set(r, {
        ...r, reviewed: false, autoSigned: false, humanLabel: null, autoLabel: null,
        demotedAt: now, demotedFrom: r.humanLabel,
        demoteRule: `multi行为证据强度不符(重放=${behaviorVote.type},不到 heavy 门槛)`,
      });
      reviewRows.push({
        ts: now, pkey: r.pkey || null, promptHead: String(r.prompt || '').slice(0, 120),
        from: r.humanLabel || null, verdict: 'demoted', votes: 0, sources: 1,
        voters: { [behaviorVote.type]: ['behavior-replay'] },
      });
      continue;
    }
    if ((normalizeType(r.humanLabel) === 'routine' || normalizeType(r.humanLabel) === 'light')
      && behaviorVote && behaviorVote.type === 'multi' && !reviewedHeavySet.has(r)) {
      // heavy 反向候选:记录复核行(from=原标签,voters 标 behavior-replay→multi)但不摘——
      // reviewedHeavySet 防同一条每周期重复点名(等四票真翻案它才退出循环)。
      reviewRows.push({
        ts: now, pkey: r.pkey || null, promptHead: String(r.prompt || '').slice(0, 120),
        from: r.humanLabel || null, verdict: 'kept', votes: 0, sources: 1,
        voters: { multi: ['behavior-replay'] }, note: 'heavy证据但标'+r.humanLabel+'(反向候选,仅点名)',
      });
      reviewedHeavySet.add(r);
    }
    const v = voteLabel(voters.get(r) || {});
    const flip = !!(v.type && v.type !== r.humanLabel);
    // multi 语义侧强证据门复核(2026-12-20):新签门控要求 multi 须有非行为语义侧强证据(l1/l2 投 multi
    // 或决策票 multi 且 conf≥MULTI_SIGN_DECISION_MIN_CONF);存量 multi 若当前投票被该门挡下(v.multiGate),
    // 与下方「多票一致反对」同理:摘标退池(不重贴),让证据决定能否重签。与「multi行为证据强度不符」同族守卫。
    if (normalizeType(r.humanLabel) === 'multi' && v.multiGate === 'no-semantic-support') {
      demotedSet.set(r, {
        ...r, reviewed: false, autoSigned: false, humanLabel: null, autoLabel: null,
        demotedAt: now, demotedFrom: r.humanLabel,
        demoteRule: 'multi语义侧无强证据(2026-12-20 门控:仅行为票+低置信决策票凑票,摘标退池)',
      });
      reviewRows.push({
        ts: now, pkey: r.pkey || null, promptHead: String(r.prompt || '').slice(0, 120),
        from: r.humanLabel || null, verdict: 'demoted', votes: 0, sources: 1,
        voters: { multi: ['semantic-gate'] },
      });
      continue;
    }
    reviewRows.push({
      ts: now, pkey: r.pkey || null, promptHead: String(r.prompt || '').slice(0, 120),
      from: r.humanLabel || null, verdict: flip ? 'demoted' : 'kept',
      votes: v.votes, sources: v.sources, voters: v.voters,
    });
    if (flip) {
      demotedSet.set(r, {
        ...r, reviewed: false, autoSigned: false, humanLabel: null, autoLabel: null,
        demotedAt: now, demotedFrom: r.humanLabel,
        demoteRule: `复核投票一致反对(${Object.entries(v.voters).map(([t, srcs]) => srcs.join('+') + '→' + t).join(';')})`,
      });
    }
  }
  // 复核时间戳(2026-11-10 阶段①):每条机器签入行盖 reviewedAt——TTL 判活的依据。
  // 复核正常时每周期刷新;复核失效(异常/断路器)时旧戳会超期,由 maybeGrowPool 的 TTL 摘签兜底。
  // 2026-12-05(B 优化):**冷却跳过的行同样盖 reviewedAt**——它们刚复核过,只是没到冷却期;
  // 不盖的话 reviewedAt 会停在上次复核时刻,一旦超过 90 天 TTL 就被误摘(明明刚验过)。
  const keptStamped = new Map();
  for (const r of cand) if (!demotedSet.has(r)) keptStamped.set(r, { ...r, reviewedAt: now });
  for (const r of cooledStillStamped) if (!demotedSet.has(r)) keptStamped.set(r, { ...r, reviewedAt: now });
  if (demotedSet.size || keptStamped.size) {
    const next = rows.map((r) => demotedSet.get(r) || keptStamped.get(r) || r);
    atomicWriteFileSync(goldenFile, next.map((r) => JSON.stringify(r)).join('\n') + '\n');
  }
  // stability 台账(只增;超 2MB 截尾保留最近 2000 条,防单调膨胀)
  try {
    let hist = readJsonl(reviewFile).concat(reviewRows);
    let blob = hist.map((r) => JSON.stringify(r)).join('\n') + '\n';
    if (blob.length > 2 * 1024 * 1024) { hist = hist.slice(-2000); blob = hist.map((r) => JSON.stringify(r)).join('\n') + '\n'; }
    atomicWriteFileSync(reviewFile, blob);
  } catch { /* 台账失败不影响降级 */ }
  // 复核段追加进代签报告:stability 排序列表即"疑似错签"优先复核面
  try {
    const byKey = new Map();
    for (const h of readJsonl(reviewFile)) {
      const k = h.pkey || h.promptHead;
      const s = byKey.get(k) || { n: 0, flips: 0, head: h.promptHead };
      s.n += 1;
      if (h.verdict === 'demoted') s.flips += 1;
      byKey.set(k, s);
    }
    const unstable = [...byKey.entries()].filter(([, s]) => s.flips > 0).sort((a, b) => b[1].flips - a[1].flips).slice(0, 10);
    const sec = [
      '', '## 黄金集复核(翻案降级,stability 口径)', '',
      `> 复核时间:${new Date(now).toISOString()}　候选:${cand.length}　降级:${demotedSet.size}${decisionNote ? '　' + decisionNote : ''}`,
      '降级规则:当前投票全员一致反对原标签(与代签同证据强度)⇒ 摘签退池;设计即真值条目豁免。', '',
      '| 条目 | 复核次数 | 翻案次数 | stability |', '|---|---|---|---|',
      ...unstable.map(([, s]) => `| ${String(s.head).replace(/\|/g, '/').slice(0, 40)} | ${s.n} | ${s.flips} | ${(1 - s.flips / s.n).toFixed(2)} |`),
      '',
    ];
    fs.appendFileSync(path.join(dataDir, 'routing', 'auto-label-report.md'), sec.join('\n'));
  } catch { /* 报告失败不影响降级 */ }
  return { candidates: cand.length, demoted: demotedSet.size, demotedRows: [...demotedSet.values()], golden: rows.length, decisionNote: decisionNote || null };
}

/**
 * 争议池二轮仲裁(2026-11-22):contested-pool.jsonl 此前零消费方、500 条纯积灰——四票未签
 * 候选(quorum-not-met)每周期照旧进出。本通道让决策模型对池内条目**带外重投一票**:新鲜决策票
 * 替换池内陈旧决策票,与已记的 l1/l2/behavior 票重新合议(voteLabel 同口径:唯一领先+权重≥2+
 * ≥2 源,1B 行为否决照旧——单模仍不独签,quorum 纪律不动)。
 *   达成 ⇒ ensemble-arb 签入黄金集(mergeAutoSigned 防丢工)并把条目**移出争议池**;
 *   仍争议 ⇒ 盖 arbAt(ARB_REASK_MS 内不重问:决策票本地免费,但每 6h 重投整池是浪费);
 *   决策跳闸/批量失败 ⇒ 弃权仲裁(fail-open,池与黄金集照旧)。
 * 不带上下文:离线池无 prevAssistant 通道(那是代理 arm 的地),靠重投的置信门槛本身。
 * classifyBatchFn 注入缝供测试密闭。返回 {asked, signed, stillContested, note}。
 */
export async function arbitrateContested({ dataDir = DATA_DIR, now = Date.now(), decisionMinConf = null, twoVoteConf = null, classifyBatchFn = null, arbTtlMs = ARB_REASK_MS } = {}) {
  const rows = readJsonl(path.join(dataDir, 'routing', CONTESTED_FILE));
  if (!rows.length) return { asked: 0, signed: 0, stillContested: 0, note: null };
  // 只仲裁带 voters 的 quorum-not-met 条目(review-demoted/ttl 行无 voters,天然排除);
  // arbAt 未过期的跳过(上轮问过、没结论,30 天内不再烧这批)。
  const cand = rows.filter((r) => r && r.prompt && r.voters && typeof r.voters === 'object'
    && Object.keys(r.voters).length
    && !(Number(r.arbAt) > 0 && now - Number(r.arbAt) < arbTtlMs));
  if (!cand.length) return { asked: 0, signed: 0, stillContested: rows.length, note: '无待仲裁条目' };
  const dm = await import('./decisionModel.mjs');
  const cfgRaw = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'code-index.config.json'), 'utf8')); } catch { return {}; }
  })();
  if (decisionMinConf == null || twoVoteConf == null) {
    const { resolveDecisionProfile } = await import('./decisionModel.mjs');
    const prof = resolveDecisionProfile(cfgRaw, { dataDir }); // S2-F1: dataDir 同源
    if (decisionMinConf == null) decisionMinConf = Number(prof.signing.min) || 0.6;
    if (twoVoteConf == null) twoVoteConf = Number(prof.signing.twoVote) || 0.9;
  }
  // 与 gatherVoters 同闸:本地判定恒启用 + 断路器开 → 本轮弃权仲裁
  if (!(decisionActive(cfgRaw) && !dm.breakerOpen(dataDir))) {
    return { asked: 0, signed: 0, stillContested: rows.length, note: '决策模型断路器开启,本轮弃权仲裁' };
  }
  const { signable, voteLabel, mergeAutoSigned, restoreVoters } = await import('./autoLabel.mjs');
  const { renumberGolden } = await import('./buildExemplars.mjs');
  const batch = classifyBatchFn || dm.classifyBatch;
  const targets = cand.filter((c) => signable(c.prompt)).slice(0, CONTESTED_CAP);
  let answers = new Map(); // text → {type, confidence}
  let dmModel = null;
  let note = null;
  try {
    // 20261130-S2-N5(2026-12-20 T1):批量通道超时预算单源——读档案 maxLatencyMs(与 gatherVoters 同口径),
// 档案缺省回退 DECISION_BATCH_TIMEOUT_MS(原此处裸默认 30000 且不读档案,两通道预算分裂)。
    const tprof = dm.resolveDecisionProfile ? dm.resolveDecisionProfile(cfgRaw, { dataDir }) : null;
    const arbMaxLat = Number(tprof?.arm1?.maxLatencyMs) > 0 ? Number(tprof.arm1.maxLatencyMs) : DECISION_BATCH_TIMEOUT_MS;
    const dr = await batch(targets.map((c) => String(c.prompt || '')), { config: cfgRaw, timeoutMs: arbMaxLat });
    if (dr.error) { note = `决策模型失败,本轮弃权仲裁:${dr.error}`; targets.length = 0; }
    else {
      dmModel = dr.backend || null;
      targets.forEach((c, i) => { const a = (dr.answers || []).find((x) => x.id === i + 1); if (a) answers.set(String(c.prompt || ''), a); });
      if (dr.failedChunks) note = `决策模型 ${dr.failedChunks}/${dr.chunks} 个分片失败已跳过(其余照常仲裁)`;
    }
  } catch (e) { note = `仲裁决策票异常,本轮弃权:${e && e.message ? e.message : e}`; targets.length = 0; }
  const signedRows = [];
  const resolved = new Set();
  const nextRows = rows.map((r) => {
    const hit = targets.find((c) => c === r);
    if (!hit) return r;
    const fresh = answers.get(String(r.prompt || ''));
    // S2-N1(20261130 夜审 P1):存量池行是 detail-map 形状({type:[sources]}),voteLabel 读侧只认
    // {source:{type}} ⇒ 必须还原,否则 500/500 行永久弃权。写侧已修;此还原只作用于存量(有损但保 type)。
    const restored = restoreVoters(r.voters);
    const voters = { ...restored.voters };
    if (fresh && Number(fresh.confidence) >= decisionMinConf) {
      voters.decision = { type: fresh.type, confidence: Number(fresh.confidence), weight: Number(fresh.confidence) >= twoVoteConf ? 2 : 1, ...(dmModel ? { model: dmModel } : {}), fresh: true };
    } else {
      delete voters.decision; // 重投未起投 ⇒ 决策票弃权(不带池内陈旧决策票充数)
    }
    const v = voteLabel(voters);
    if (v.type && !v.contested && v.votes >= 2) {
      resolved.add(r);
      signedRows.push({
        project: r.project || 'TokenSaver',
        prompt: r.prompt,
        autoLabel: v.type, humanLabel: v.type,
        // 双轴契约(2026-12-20):仲裁不等于语义轴合议 ⇒ semanticType 留 null(纯语义轴未算),四票标签另存 ensembleType
        semanticType: null, ensembleType: v.type, intensityType: null,
        reviewed: true, autoSigned: true, arbitrated: true,
        labelRule: `ensemble-arb(${Object.values(v.voters).flat().join('+')})`,
        agreement: v.agreement, votes: v.votes, sources: v.sources,
        voters,
        evidence: { toolCalls: r.toolCalls != null ? r.toolCalls : '-', writeEdits: r.writeEdits != null ? r.writeEdits : '-' },
        signedAt: now,
      });
      return null; // 仲裁达成,移出争议池
    }
    // 未达成:盖戳,重问间隔内跳过。存量 detail-map 行一并把还原后的 voters 写回
    // (S2-N1:避免每周期反复还原;还原有损但保 type,决策票反正会重投)。
    return { ...r, voters: restored.migrated ? { ...restored.voters, ...(voters.decision ? { decision: voters.decision } : {}) } : r.voters, arbAt: now, arbResult: 'still-contested' };
  }).filter(Boolean);
  if (signedRows.length) {
    const goldenFile = path.join(dataDir, 'routing', 'golden-set.jsonl');
    const existing = readJsonl(goldenFile);
    const merged = renumberGolden(mergeAutoSigned(signedRows, existing));
    atomicWriteFileSync(goldenFile, merged.map((x) => JSON.stringify(x)).join('\n') + '\n');
  }
  atomicWriteFileSync(path.join(dataDir, 'routing', CONTESTED_FILE), nextRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return { asked: targets.length, signed: signedRows.length, stillContested: nextRows.length, note };
}

function readJsonl(f) {
  try {
    return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

/**
 * 证据回流的宿主口径:影子行现在自带 host(zcode|qoder),但扩样循环本身跑在"某个部署的 data"上,
 * 它同时服务两端 ⇒ 默认不过滤(收两端,保守:多收证据只会让行为真值更全,不会污染——
 * 真值看的是该 prompt 自己那轮的结果侧事实,与哪个端无关;按端分池是未来"分端校准"才需要的)。
 * 保留 host 入参与过滤逻辑,供测试与未来分端口径使用。
 */
async function detectShadowHost() { return null; }

/** 只重写黄金集与样本库,不嵌向量。托盘先等这一步结束并刷新进度条,再另起 --build-vectors。 */
export async function growDecisionNow({ dataDir = DATA_DIR, timeoutMs = GROW_TIMEOUT_MS } = {}) {
  return maybeGrowPool({ dataDir, minIntervalMs: 0, spawnVectors: false, timeoutMs });
}

/** 命令行一步做完:无视 6 小时节流,先更新黄金集与样本库,再重嵌决策向量。对齐失败不改样本库,仍重嵌现有库。
 *  timeoutMs 只约束增长阶段(grow);向量重建另按自身节奏(有进度文件与托盘超时兜底)。
 *  增长超时 → grown.state='timeout',此时**仍然**重嵌现有库(样本没变但库可能缺向量)。 */
export async function syncDecisionNow({ dataDir = DATA_DIR, timeoutMs = GROW_TIMEOUT_MS } = {}) {
  const grown = await growDecisionNow({ dataDir, timeoutMs });
  const { buildVectors } = await import('./modelRoute.mjs');
  const vectors = await buildVectors({ dataDir });
  return { grown, vectors };
}

// CLI:node autoExemplars.mjs --review-golden | --grow-now | --sync-now
const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun && process.argv.includes('--review-golden')) {
  reviewGolden().then((r) => console.log(JSON.stringify(r))).catch((e) => { console.error(`[err] ${e && e.message ? e.message : e}`); process.exit(1); });
}
if (directRun && process.argv.includes('--grow-now') && !process.argv.includes('--sync-now')) {
  growDecisionNow().then((g) => {
    console.log(JSON.stringify({ grow: g.state, reason: g.reason || null, exemplars: g.exemplars ?? null }));
    if (g.state === 'failed') process.exit(1);
    process.exit(0);
  }).catch((e) => { console.error(`[err] ${e && e.message ? e.message : e}`); process.exit(1); });
}
if (directRun && process.argv.includes('--sync-now')) {
  syncDecisionNow().then((r) => {
    const g = r.grown || {};
    console.log(JSON.stringify({
      grow: g.state, reason: g.reason || null, exemplars: g.exemplars ?? null,
      embedded: r.vectors.embedded, reusedLocal: r.vectors.reusedLocal, ok: r.vectors.ok,
    }));
    if (g.state === 'failed') process.exit(1);
    process.exit(0);
  }).catch((e) => { console.error(`[err] ${e && e.message ? e.message : e}`); process.exit(1); });
}


/**
 * routing-log → db 对齐器(上轮建议 A3:弱标签回填,不依赖人工判定)。
 *
 * routing-log.jsonl 只有 ts/promptHead/L1 预测,没有真实标签——直接当标签源=自我确认偏差。
 * 本工具做四件事:
 *   ① 过滤探针(测试脚本自己产生的 prompt)与空 promptHead;
 *   ② 按 promptKey 唯一化(重复提问只留一条);
 *   ③ 按 ts±10s 窗口对齐 db.sqlite 的 part 表,取回**完整 prompt + session_id**(实测命中率 12/12);
 *   ④ 用该轮 tool_usage 的行为形态打弱标签(与 calibrateSignals 同一口径):
 *        零工具 → light;写≥3 或 调用≥15 → multi;写 1-2 → routine;其余 → null(uncertain,不硬猜)。
 * 标签只来自行为形态,绝不回灌 L1 预测。输出 data/routing/routinglog-labels.jsonl,
 * 供 buildExemplars/黄金集流程消费(格式:{promptKey,prompt,label,source,sessionId,shape,l1})。
 *
 * 用法:node importRoutingLog.mjs --build [--log <routing-log.jsonl>] [--db <db.sqlite>] [--out <jsonl>]
 *      node importRoutingLog.mjs --report
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { DATA_DIR } from './config.mjs';
import { WRITE_TOOLS, DISPATCH_TOOLS, READ_TOOLS } from './calibrateSignals.mjs';
import { atomicWriteFileSync } from './proc.mjs';
import { promptKey } from './buildExemplars.mjs';
import { labelFromCounts } from './tierTruth.mjs';

const require = createRequire(import.meta.url);
const HOME = process.env.USERPROFILE || require('node:os').homedir();
const DEFAULT_LOG = path.join(DATA_DIR, 'usage', 'routing-log.jsonl');
const DEFAULT_DB = path.join(HOME, '.zcode', 'cli', 'db', 'db.sqlite');
const DEFAULT_OUT = path.join(DATA_DIR, 'routing', 'routinglog-labels.jsonl');

/** 探针/自测产生的 prompt(测试脚本与钩子自检),不进样本库。 */
export const PROBE_RE = /拦截阈值测试|补扫验证|livecheck|hostscheck|probe-|hosts-gate/;

export function isProbeRow(row) {
  return PROBE_RE.test(String(row && row.promptHead) || '');
}

/** 行为形态 → 弱标签。委托 tierTruth.labelFromCounts(2026-11-10 二次审计 P1-10.4:
 *  与 profileCalibrate 同域同口径,单一真源防漂移;heavy 门槛 w≥3||c≥15 与 labelTurn 的
 *  prompt 形态域阈值 2026-11-06 已刻意合一,详见 tierTruth 头注)。 */
export function labelFromShape({ calls = 0, writes = 0, dispatches = 0 } = {}) {
  return labelFromCounts({ writes, dispatches, calls });
}

/** ①+②:过滤、唯一化,保序。返回 [{ts,promptHead,type}]。
 *  20261126-S5-F4(2026-12-20 T2):同 promptKey 取**最新轮**(append-only 日志后续同 prompt 轮不再被首现永久压住)——
 *  旧实现首现胜出,L1 预测/对齐窗口停在首轮。保序=首现位置,值=最新(ts 更大者)一条。 */
export function pickCandidates(rows) {
  const idxByKey = new Map();
  const out = [];
  for (const r of rows || []) {
    const head = String((r && r.promptHead) || '');
    if (!head.trim() || head.trim().length < 6) continue;
    if (isProbeRow(r)) continue;
    const k = promptKey(head);
    const item = { ts: Number(r.ts) || 0, promptHead: head, l1: r.type || null };
    const idx = idxByKey.get(k);
    if (idx == null) {
      idxByKey.set(k, out.length);
      out.push(item);
    } else if (item.ts >= out[idx].ts) {
      out[idx] = item; // 同 key 后轮更新(ts 更大);ts 相同保持先见
    }
  }
  return out;
}

function normHead(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 30);
}

/**
 * ③+④:对齐 db 并打标签。db 不可用返回 {rows:[], error}。
 * 对齐判据:part.time_created ∈ [ts-窗口, ts+窗口] 且 data 文本包含 promptHead 归一化前缀。
 */
export async function alignAndLabel(candidates, { dbPath = DEFAULT_DB, windowMs = 10000 } = {}) {
  if (!candidates.length) return { rows: [], missed: 0 }; // 空候选(缺日志/fresh 安装)不探 db(2026-11-18)
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { return { rows: [], error: 'node:sqlite 不可用' }; }
  let db;
  try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch (e) { return { rows: [], error: `db 打不开:${e.message}` }; }
  try {
    // N+1 修复(2026-12-05):原实现对每个候选各查一次 part 的 ±windowMs 窗口 —— 1611 候选 ×
    // 一次全表扫描(961MB 库里 part 表极大)= 400s+ 挂死(「立即同步」卡死真因之一)。
    // 改为:①一次按 [min(ts)-window, max(ts)+window] 全区间取 part 行(单次索引扫描);
    // ②内存里按窗口 + 头前缀匹配。语义与原逐候选版一致(两_pass 精确头优先,再 12 字前缀回落;
    // 同一候选命中集=落在其窗口内的行,按 time_created 升序 —— 与原 near.all 的返回序一致,
    // 因 SQL 无 ORDER BY 时按 rowid,这里显式 ORDER BY time_created,rowid 对同 ts 保持自然序)。
    const tsList = candidates.map((c) => Number(c.ts)).filter(Number.isFinite);
    const winFrom = tsList.length ? Math.min(...tsList) - windowMs : 0;
    const winTo = tsList.length ? Math.max(...tsList) + windowMs : 0;
    let nearRows = [];
    if (tsList.length) {
      nearRows = db.prepare(
        'SELECT session_id, message_id, time_created, data FROM part WHERE time_created BETWEEN ? AND ? ORDER BY time_created ASC',
      ).all(winFrom, winTo);
    }
    // 预解析:只做一次 JSON.parse,后续窗口匹配复用(原实现对每条 SQL 结果重复 textOf)。
    const parsedNear = nearRows.map((h) => ({ raw: h, text: textOf(h.data), norm: textOf(h.data).replace(/\s+/g, ' ') }));
    // 时间有序 → 每个候选只需扫其窗口切片;用下界二分定位起点(候选数量大时收益明显)。
    const tsArr = parsedNear.map((h) => Number(h.raw.time_created) || 0);
    const lowerBound = (ms) => {
      let lo = 0, hi = tsArr.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (tsArr[mid] < ms) lo = mid + 1; else hi = mid; }
      return lo;
    };
    const turnOf = db.prepare('SELECT turn_id FROM turn_usage WHERE user_message_id = ? ORDER BY started_at DESC LIMIT 1');
    const toolsOf = db.prepare('SELECT tool_name, COUNT(*) n FROM tool_usage WHERE turn_id = ? GROUP BY tool_name');
    // N+1 收尾(2026-12-05):turnOf/toolsOf 仍按命中逐条查询(1614 候选 × 2 次 ≈ 41s)。
    // 改为两阶段:先全部对齐出「命中 message_id → promptKey/label 骨架」,再批量取 turn 与工具计数。
    const rows = [];
    let missed = 0;
    const hits = []; // {c, hit}
    for (const c of candidates) {
      const head = normHead(c.promptHead);
      const probe = head.slice(0, 12);
      const ts = Number(c.ts);
      if (!Number.isFinite(ts)) { missed += 1; continue; }
      const from = ts - windowMs, to = ts + windowMs;
      const start = lowerBound(from);
      const hitsAll = [];
      for (let i = start; i < parsedNear.length; i++) {
        const h = parsedNear[i];
        if ((Number(h.raw.time_created) || 0) > to) break;
        if (!h.text) continue;
        hitsAll.push(h);
      }
      // S5-F7(20261118):两_pass 对齐——先全头精确匹配;无命中才用 12 字前缀回落。
      let hit = null;
      for (const h of hitsAll) if (h.norm.includes(head)) { hit = h; break; }
      if (!hit) {
        for (const h of hitsAll) if (h.norm.includes(probe)) { hit = h; break; }
      }
      if (!hit) { missed += 1; continue; }
      hits.push({ c, hit });
    }
    // 批量:message_id → turn_id(同 message 取 started_at 最新一条,与原 ORDER BY DESC LIMIT 1 一致)
    const msgIds = [...new Set(hits.map((x) => x.hit.raw.message_id).filter(Boolean))];
    const turnByMsg = new Map();
    const CHUNK = 900;
    for (let i = 0; i < msgIds.length; i += CHUNK) {
      const chunk = msgIds.slice(i, i + CHUNK);
      const ph = chunk.map(() => '?').join(',');
      const rs = db.prepare(
        `SELECT user_message_id mid, turn_id tid FROM turn_usage
         WHERE user_message_id IN (${ph}) ORDER BY started_at DESC`,
      ).all(...chunk);
      for (const r of rs) if (!turnByMsg.has(r.mid)) turnByMsg.set(r.mid, r.tid); // 首次命中=最新
    }
    // 批量:turn_id → 工具计数
    const turnIds = [...new Set([...turnByMsg.values()].filter(Boolean))];
    const toolsByTurn = new Map();
    for (let i = 0; i < turnIds.length; i += CHUNK) {
      const chunk = turnIds.slice(i, i + CHUNK);
      const ph = chunk.map(() => '?').join(',');
      const rs = db.prepare(`SELECT turn_id tid, tool_name tn, COUNT(*) n FROM tool_usage WHERE turn_id IN (${ph}) GROUP BY turn_id, tool_name`).all(...chunk);
      for (const r of rs) {
        const arr = toolsByTurn.get(r.tid) || [];
        arr.push({ tool_name: r.tn, n: r.n });
        toolsByTurn.set(r.tid, arr);
      }
    }
    for (const { c, hit } of hits) {
      const shape = { calls: 0, writes: 0, dispatches: 0, reads: 0 };
      const tid = turnByMsg.get(hit.raw.message_id);
      if (tid) {
        for (const tr of toolsByTurn.get(tid) || []) {
          const name = String(tr.tool_name || '');
          const n = Number(tr.n) || 0;
          if (WRITE_TOOLS.has(name)) shape.writes += n;
          else if (DISPATCH_TOOLS.has(name)) shape.dispatches += n;
          else if (READ_TOOLS.has(name)) shape.reads += n;
          shape.calls += n;
        }
      }
      rows.push({
        // S5-N1(20261204 夜审,2026-12-20):身份键统一按**完整 prompt** 重算 promptKey(默认 400 字);
        // 旧行存的 promptKey 是 promptHead 的 200 字键,与向量条目 pkey(400) 对不上 ⇒ LOO 自排除失效。
        // 200 字键保留在 promptKey200(影子账本 join 继续用),不再当作身份/排除键。
        promptKey: promptKey(hit.text || c.promptHead),
        promptKey200: promptKey(c.promptHead),
        prompt: hit.text || c.promptHead,
        label: labelFromShape(shape),
        source: 'routing-log',
        sessionId: hit.raw.session_id || null,
        ts: c.ts,
        shape,
        l1: c.l1,
      });
    }
    return { rows, missed };
  } finally { try { db.close(); } catch { /* 已关 */ } }
}

function textOf(data) {
  try {
    const d = JSON.parse(String(data || ''));
    if (d && typeof d.text === 'string') return d.text;
  } catch { /* 非 JSON 忽略 */ }
  return '';
}

/** 对齐水位文件(2026-12-05 A 保守版):记上次**全量重验**的完成时间,决定本轮走增量还是全量。
 *  为什么不放 routinglog-labels.jsonl 里：那是并集写盘的业务产物(旧行要原样保留,加字段会漂移),
 *  水位是纯调度状态,独立落盘更干净。 */
const WATERMARK_FILE = 'routinglog-align-watermark.json';
/** 全量重验周期:与 grow 的 6h 节流同拍(用户 2026-12-05 定档「通过 6 小时倍率更新的逻辑段进行全量重验」)。
 *  即:6h 节流到点的那一轮做全量(重新验证全部历史候选),用户手动点「立即同步」走增量。 */
export const FULL_VERIFY_INTERVAL_MS = 6 * 60 * 60 * 1000;

function readAlignWatermark(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, WATERMARK_FILE), 'utf8')); } catch { return {}; }
}
function writeAlignWatermark(dir, doc) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    atomicWriteFileSync(path.join(dir, WATERMARK_FILE), JSON.stringify({ ...doc, at: Date.now() }) + '\n');
  } catch { /* 水位写失败不影响主流程;下轮退化为全量(保守) */ }
}

/**
 * 主入口。mode:
 *   'incremental'(默认):只对齐水位之后的**新候选**。旧已标行靠并集保留,不再重新验证——
 *     实测把 part 扫描面从 19.5 万行压到 3.9 万行(11s → 约 2s),这是「立即同步」按钮走的路径。
 *   'full':重新验证全部历史候选(与旧行为逐项等价)。由 6h 节流到点的那一轮触发,
 *     用来兜住「db 被清理 / 窗口口径漂移」这类需要重新发现 miss 的场景。
 * fullVerify 布尔参数保留为 mode 的语法糖(旧调用方兼容)。
 */
export async function buildCandidates({ logFile = DEFAULT_LOG, dbPath = DEFAULT_DB, out = DEFAULT_OUT, mode = null, fullVerify = false, writeWatermark = true } = {}) {
  // 缺日志文件=fresh 安装(2026-11-18 测试机 ENOENT:客户端首启无 usage/routing-log.jsonl,
  // --grow-now 即炸面板「立即同步失败」):按空日志 fail-open,与 loadPool/exportWeakLabels 同口径。
  let raw = [];
  try { raw = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); }
  catch { raw = []; }
  const dir = out ? path.dirname(out) : DATA_DIR;
  const wm = readAlignWatermark(dir);
  const wantFull = mode === 'full' || fullVerify === true;
  const allCandidates = pickCandidates(raw);
  // 水位判定:有水位且未到期且非强制全量 → 增量。水位缺省(首装/刚清空)→ 全量一次(自愈)。
  const sinceTs = Number(wm.maxTs) || 0;
  const age = Date.now() - (Number(wm.fullAt) || 0);
  // fullAt 落在未来时 age 为负,旧判断会一直走增量,全量重验被关掉。负龄视为到期,全量轮会重写 fullAt。
  const fullDue = !sinceTs || age < 0 || age >= FULL_VERIFY_INTERVAL_MS;
  const doFull = wantFull || fullDue;
  const candidates = doFull ? allCandidates : allCandidates.filter((c) => (Number(c.ts) || 0) > sinceTs);
  const { rows, missed, error } = await alignAndLabel(candidates, { dbPath });
  // S5-F4/S5-F1 守卫**只对全量生效**:增量轮常常 0 候选(没新提问)或新候选全 miss,
  // 那不是"池要清空"的信号——旧行本来就要靠并集保留,不能因为增量空就拒写。
  if (doFull && (error || (candidates.length > 0 && rows.length === 0))) {
    const why = error ? `db 不可用:${error}` : `对齐全 miss(${candidates.length} 候选 0 命中),疑口径漂移或 db 被清理`;
    return { total: raw.length, candidates: candidates.length, aligned: 0, missed, labeled: 0, mode: 'full', error: `${why};拒绝写盘防清空` };
  }
  if (doFull && error) {
    return { total: raw.length, candidates: candidates.length, aligned: 0, missed, labeled: 0, mode: 'full', error: `db 不可用:${error};拒绝写盘防清空` };
  }
  if (out) {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    // S5-F3(20261118):并集写盘——部分 miss 时旧已标行不得被整文件替换丢掉(池缩水);
    // 新对齐行按 promptKey 覆盖同键,未命中的旧行保留。增量轮同样并集(这就是"增量安全"的根)。
    let existing = [];
    try { existing = fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { /* 无旧文件 */ }
    // S5-N1(2026-12-20):并集键=身份键(完整 prompt 的 promptKey);旧行若只有 200 字 promptKey,按 prompt
    // 重算一次作为并集键,使新旧口径的同 prompt 行合并为一条(新行覆盖旧行),不产生重复。
    const unionKeyOf = (r) => promptKey(r.prompt || '') || r.promptKey || '';
    const byKey = new Map(existing.map((r) => [unionKeyOf(r), r]));
    for (const r of rows) byKey.set(unionKeyOf(r), r);
    const union = [...byKey.values()];
    atomicWriteFileSync(out, union.map((r) => JSON.stringify(r)).join('\n') + (union.length ? '\n' : '')); // S5-F1 原子写保留
  }
  // 推进水位:maxTs=全部候选里见过的最大 ts(不只是本轮对齐成功的——没对齐上的也要记住,
  // 否则它会在每轮都被重试,增量就退化成"只增量新 ts 但反复重扫同一批旧 miss")。
  const maxTsAll = allCandidates.reduce((m, c) => Math.max(m, Number(c.ts) || 0), sinceTs);
  if (writeWatermark) {
    writeAlignWatermark(dir, {
      maxTs: maxTsAll,
      fullAt: doFull ? Date.now() : (Number(wm.fullAt) || 0), // 只有全量轮才刷新 fullAt
      lastMode: doFull ? 'full' : 'incremental',
    });
  }
  return { total: raw.length, candidates: candidates.length, aligned: rows.length, missed, labeled: rows.filter((r) => r.label).length, mode: doFull ? 'full' : 'incremental', out };
}

function report(file = DEFAULT_OUT) {
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  const cnt = {};
  for (const r of rows) cnt[r.label || 'uncertain'] = (cnt[r.label || 'uncertain'] || 0) + 1;
  console.log(`候选 ${rows.length} 条(${file})`);
  console.log('弱标签分布:', JSON.stringify(cnt));
  const agree = rows.filter((r) => r.l1 && r.l1 === r.label).length;
  const both = rows.filter((r) => r.l1 && r.label).length;
  console.log(`L1 预测与行为标签一致:${agree}/${both}${both ? ` (${(agree / both * 100).toFixed(0)}%)` : ''}`);
}

const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) {
  const argv = process.argv;
  const has = (f) => argv.includes(f);
  const val = (f, def) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : def);
  if (has('--report')) {
    try { report(val('--out', DEFAULT_OUT)); } catch (e) { console.error('[err]', e.message); process.exit(1); }
  } else {
    buildCandidates({ logFile: val('--log', DEFAULT_LOG), dbPath: val('--db', DEFAULT_DB), out: val('--out', DEFAULT_OUT) })
      .then((r) => console.log(JSON.stringify(r)))
      .catch((e) => { console.error('[err]', e.message); process.exit(1); });
  }
}
#!/usr/bin/env node
/**
 * memorixRecall.mjs —— 每轮按用户真实提问召回相关项目记忆,由 memorix-hook 在提示类事件注入(2026-12-13)。
 *
 * 为什么要有它:上游三条记忆投递路径在装机版都取不到可用记忆——
 *   ① 会话开始简报:预算 180 tokens(硬上限 320)且用写死的假任务 "Continue the current task.",
 *      实测 176/180,选中的 3 条可靠记忆全被 token-budget 砍掉(dist/cli/index.js: buildTaskWorkset / renderTaskWorksetPrompt);
 *   ② UserPromptSubmit 钩子:只在续接/压缩后恢复/onboarding 才注入,普通提问无注入(buildClaudeContinuationPromptContext);
 *   ③ memorix_search 与 CLI search:打包按 stage-memorix 口径裁了 @lancedb,1.11 控制面绑定项目用 skipCorpusLoad,
 *      内存向量索引不水合 → 只剩 SQLite FTS,而它用 unicode61 分词,中文整句是单个 token → 中文自然语言提问召回为 0
 *      (CREATE_OBSERVATION_FTS / buildFtsQuery)。
 * 所以本模块只读 memorix.db 自己做词法召回:标识符拆分 + CJK 二元组,按语料频次做 IDF 折减(项目名、路径常见词自动降权)。
 * 召回边界:纯中文改写对不上库里的用词时取不到(「发版」对「发布/打包」),这是词法召回的固有上限。
 *
 * 边界:只读、fail-open(库不在/被锁/缺表/老 Node 无 node:sqlite → 回 '' 不注入);不写库、不 spawn、不 import 上游代码。
 *   只投递可自动投递的记忆(与上游同口径:active + 项目可见 + admissionState 非 ephemeral/candidate;命令日志不投递)。
 * 关闭/调档:环境变量 TOKENSAVER_MEMORIX_RECALL=0 关闭;正整数=条数上限;TOKENSAVER_MEMORIX_RECALL_MIN_SCORE=正数=门槛分。
 * 上游口径镜像(项目识别/别名/投递准入/命令日志)由 test/hooks/memorixRecall.test.mjs 对随包 dist 真函数做一致性断言;
 *   分词与 prompt-guard.mjs tokenizeQuery 同词法(受控镜像:转发器热路径不背 prompt-guard 模块图约 100ms 的冷载),
 *   任一侧改分词/键名,两侧同改并跑该一致性断言。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { wrapMemorixInjection } from './hosts/injectionShapes.mjs';

const require = createRequire(import.meta.url);

/** 语义兜底子进程墙钟(2026-12-13):脚本内硬预算 3s(含缓存扫描)+ 进程启动余量;超时即杀,fail-open。 */
export const SEMANTIC_FALLBACK_TIMEOUT_MS = 4000;

/** 篇幅与门槛(每轮注入的硬上限;TokenSaver 本身是省 token 的,宁可少注也不注噪声)。 */
export const RECALL_LIMIT = 3; // 最多注入条数
export const RECALL_SNIPPET_CHARS = 60; // 每条正文片段字符数
export const RECALL_BLOCK_MAX_CHARS = 600; // 整块字符上限(超出即截断后续条目)
export const RECALL_MIN_SCORE = 3.5; // 加权分下限(IDF 折减后):实测泛问(「开始吧」「这个报错怎么解决」)最高 2.8,主题问 ≥3.6
export const RECALL_RELATIVE_MIN = 0.3; // 相对门槛:低于最高分 30% 的条目不注(一强多弱时只留强的)
export const RECALL_SINGLE_HIT_MIN_IDF = 0.8; // 只命中一个词元时,该词的 IDF 须 ≥ 此值(常见词单独命中多为噪声,如 health、auto)
export const RECALL_QUERY_CHARS = 600; // 参与分词的提问长度(粘贴长日志时不放大正则)
export const RECALL_TEXT_CHARS = 1200; // 每条参与匹配的正文长度
export const RECALL_MAX_ROWS = 5000; // 单轮最多扫描的记忆条数(取最近)
/** 字段权重:标题与概念是摘要,命中比正文命中更能说明相关。 */
export const RECALL_FIELDS = Object.freeze([['title', 3], ['concepts', 2.5], ['narrative', 1]]);
/** 新鲜度加成:近 3 天 ×1.2、近 14 天 ×1.1(项目在演进,近期的改动更可能对得上)。 */
const RECENT_BOOST = Object.freeze([[3, 1.2], [14, 1.1]]);
/** 中文虚词与泛词二元组:几乎每句提问都有,不带区分信息。 */
const CJK_STOP = new Set(('一个 这个 那个 怎么 什么 可以 需要 我们 现在 是否 一下 没有 不要 一些 这些 那些 还是 就是 不是 已经 如果 因为 所以 但是 然后 或者 以及 对于 关于 之后 之前 以后 以前 时候 问题 进行 使用 实现 修改 开始 解决 帮我 麻烦 看看 告诉 知道 如何 为什么 怎样 哪一 哪些 哪个 的话 还有 只是 比较 非常 一起 出来 起来 不能 不会 应该 能够 目前 实际 方面 东西 地方 一点 有点 更多 更好 一样 而且 并且 给我 让你 让它 他们 她们 它们 自己 这样 那样 这里 那里 哪儿 多少 一切 所有 每次 别的 其他 是不是 有没有 能不能 可不可 要不要 好不好 对不对 行不行 一堆 很多 许多 部分 相关 有关 针对 根据 按照 依据 通过 利用 采用 加以 做出 给出 予以 而已 罢了 好了 算了 就行 即可 就好 就可以 就能 就会 就是要 只需要 只需 只能 只会 只有 只是要 不仅要 不仅 不但 同时 另外 此外 接着 最后 首先 其次 再次 终于 最终 我的 你的 他的 我们的 你们的 他们的 请把 请帮 现把 先把 再把 把它 把这个 把那个 来做 去做 要做 想做 能做 可做 做个 写个 弄个 变成 改成 弄成 做成 搞成 搞定 弄好 搞个').split(' '));
/** 英文停用词与代码语料常见词(路径段/扩展名/宿主名,几乎每条都命中;其余常见词交给 IDF 折减)。 */
const ASCII_STOP = new Set(('the and for with this that from into not are was has have can will just like get set use file files test node js mjs cjs json md txt dist src index code main app config http https com www true false null new err all but you our out add fix run one two how why what when who yes none tools tool name path dir dirs windows users administrator appdata local temp program hbuilderx project').split(' '));
/** 与上游 COMMAND_LOG_TITLE 同值(dist: /^(Ran:|Command:|Executed:)\s/i)。 */
const COMMAND_LOG_TITLE = /^(Ran:|Command:|Executed:)\s/i;
const PROMPT_EVENTS = new Set(['userpromptsubmit', 'beforesubmitprompt', 'userprompt']);
/** 钩子捕获的正文头(File: <路径> Tool: <工具> ):片段不从这里取;路径可含空格(如 C:\Program Files\…)。 */
const CAPTURE_HEADER_RE = /^File:\s+(.+?)\s+Tool:\s+\w+\s*/;

/** 开关与档位:TOKENSAVER_MEMORIX_RECALL=0/off 关闭;正整数=条数上限;
 *  TOKENSAVER_MEMORIX_RECALL_MIN_SCORE=正数=门槛分;其余(含未设)=默认档。返回 null 表示关闭。 */
export function recallSettings(env = process.env) {
  const raw = String(env.TOKENSAVER_MEMORIX_RECALL ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'off' || raw === 'false') return null;
  const n = Number.parseInt(raw, 10);
  const minScore = Number.parseFloat(String(env.TOKENSAVER_MEMORIX_RECALL_MIN_SCORE ?? '').trim());
  return {
    limit: Number.isSafeInteger(n) && n > 0 ? n : RECALL_LIMIT,
    minScore: Number.isFinite(minScore) && minScore > 0 ? minScore : RECALL_MIN_SCORE,
  };
}

export const isPromptEvent = (event) => PROMPT_EVENTS.has(String(event || '').trim().toLowerCase());

/** 数据目录与上游 resolveDefaultDataDir 同值。 */
export const memorixDataDir = (env = process.env) => env.MEMORIX_DATA_DIR || path.join(os.homedir(), '.memorix', 'data');

/** 从载荷取用户原话(键名候选与 prompt-guard.mjs extractPrompt 同序)。 */
export function extractPrompt(payload) {
  const p = payload || {};
  for (const k of ['prompt', 'user_prompt', 'prompt_text', 'userPrompt', 'input', 'text', 'message']) {
    const v = p[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/** 分词(≡ prompt-guard.mjs tokenizeQuery):标识符拆分 + CJK 二元组。纯函数。 */
export function recallTokens(text) {
  const tokens = [];
  for (const m of String(text || '').matchAll(/[A-Za-z_$][\w$]*|\d+/g)) {
    const w = m[0];
    tokens.push(w.toLowerCase());
    for (const part of w.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[_\-\s]+/)) {
      if (part && part !== w) tokens.push(part.toLowerCase());
    }
  }
  for (const m of String(text || '').matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) tokens.push(run);
    else for (let i = 0; i < run.length - 1; i++) tokens.push(run[i] + run[i + 1]);
  }
  return tokens;
}

/** 词元 → 基础权重:带下划线的标识符 6、三位及以上数字 4、普通英文词 3、中文二元组 1、单个汉字 0.4。纯函数。 */
export function recallTerms(prompt) {
  const terms = new Map();
  for (const token of recallTokens(String(prompt || '').slice(0, RECALL_QUERY_CHARS))) {
    let weight = 0;
    if (/^[a-z0-9_]+$/.test(token)) {
      if (ASCII_STOP.has(token) || (token.length < 3 && !/_/.test(token))) continue;
      if (/^\d+$/.test(token)) weight = token.length >= 3 ? 4 : 0; // 两位及以内数字太泛
      else weight = /_/.test(token) ? 6 : 3;
    } else if (/^[\u4e00-\u9fff]{2}$/.test(token)) {
      if (CJK_STOP.has(token)) continue;
      weight = 1;
    } else if (/^[\u4e00-\u9fff]$/.test(token)) {
      weight = 0.4;
    }
    if (weight > 0) terms.set(token, weight);
  }
  return terms;
}

/** 与上游投递准入同口径:active + 项目可见(personal/team 不投)+ admissionState 非 ephemeral/candidate;命令日志不投。
 *  字段缺省按上游同值处理(status 缺省 active、未知 visibility 视同 project、admissionState 缺省可投)。纯函数。 */
export function isRecallable(row) {
  if (!row || (row.status ?? 'active') !== 'active') return false;
  if (row.visibility === 'personal' || row.visibility === 'team') return false;
  if (row.admissionState === 'ephemeral' || row.admissionState === 'candidate') return false;
  return !COMMAND_LOG_TITLE.test(String(row.title || ''));
}

function buildTermRegex(terms) {
  // 词元只含 [a-z0-9_] 或汉字(含 $ 的不进词元),英文词加词界防子串误中(如 api 命中 capitalize)
  return new RegExp([...terms.keys()].map((t) => (/^[a-z0-9_]+$/.test(t) ? `\\b${t}\\b` : t)).join('|'), 'gi');
}

function recencyBoost(createdAt, now) {
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms)) return 1;
  const days = Math.max(0, (now - ms) / 86_400_000);
  for (const [withinDays, boost] of RECENT_BOOST) if (days <= withinDays) return boost;
  return 1;
}

/** 取正文片段:跳过捕获头;anchor(正文命中处)之前留一点上下文取窗口,无正文命中则取正文开头。 */
export function recallSnippet(row, anchor, { chars = RECALL_SNIPPET_CHARS } = {}) {
  const body = String(row?.narrative || '');
  if (!body) return '';
  const headerEnd = (body.match(CAPTURE_HEADER_RE) || [''])[0].length;
  const start = anchor ? Math.max(headerEnd, anchor.index - 20) : headerEnd;
  const text = body.slice(start, start + chars).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return (start > headerEnd ? '…' : '') + text + (start + chars < body.length ? '…' : '');
}

/** 排序取 top-k(纯函数)。rows=[{id, projectId, type, title, narrative, concepts, createdAt}];返回按分降序、同分取新、
 *  同标题去重的 [{row, score, hits, anchor, snippet}]。两遍扫描:先统计每个词元的命中条数做 IDF,再打分——
 *  项目名、路径常见词这类"条条都中"的词元自动折到接近 0,不需要维护项目相关停用词。
 *  门槛:绝对分 ≥ minScore,且不低于本轮最高分的 RECALL_RELATIVE_MIN 倍;
 *  只命中一个词元时,该词的 IDF 须 ≥ RECALL_SINGLE_HIT_MIN_IDF(常见词单独命中多为噪声)。 */
export function rankRecall(rows, prompt, { limit = RECALL_LIMIT, minScore = RECALL_MIN_SCORE, now = Date.now() } = {}) {
  const terms = recallTerms(prompt);
  if (!terms.size || !Array.isArray(rows) || !rows.length) return [];
  const re = buildTermRegex(terms);
  const corpus = rows.length;
  const df = new Map();
  const matched = [];
  for (const row of rows) {
    if (!isRecallable(row)) continue;
    const byTerm = new Map();
    for (const [field, fieldWeight] of RECALL_FIELDS) {
      const text = row[field];
      if (!text) continue;
      const seen = new Set();
      for (const m of String(text).matchAll(re)) {
        const key = m[0].toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        byTerm.set(key, (byTerm.get(key) || 0) + fieldWeight);
      }
    }
    if (!byTerm.size) continue;
    for (const key of byTerm.keys()) df.set(key, (df.get(key) || 0) + 1);
    matched.push({ row, byTerm });
  }
  const logN = Math.log(1 + corpus);
  const idf = (key) => Math.log(1 + corpus / (df.get(key) || 1)) / logN;
  const scored = [];
  for (const { row, byTerm } of matched) {
    let score = 0;
    let bestIdf = 0;
    for (const [key, fieldWeight] of byTerm) {
      const weight = idf(key);
      score += (terms.get(key) || 0) * weight * fieldWeight;
      if (weight > bestIdf) bestIdf = weight;
    }
    score *= recencyBoost(row.createdAt, now);
    // 片段锚点:正文中"权重×IDF"最强的命中(泛词命中不当锚点);捕获头内的命中不算
    let anchor = null;
    const headerEnd = (String(row.narrative || '').match(CAPTURE_HEADER_RE) || [''])[0].length;
    for (const m of String(row.narrative || '').matchAll(re)) {
      if (m.index < headerEnd) continue;
      const strength = (terms.get(m[0].toLowerCase()) || 0) * idf(m[0].toLowerCase());
      if (!anchor || strength > anchor.strength) anchor = { index: m.index, strength };
    }
    if (score >= minScore && (byTerm.size >= 2 || bestIdf >= RECALL_SINGLE_HIT_MIN_IDF)) scored.push({ row, score, anchor, hits: byTerm.size });
  }
  if (!scored.length) return [];
  const floor = Math.max(minScore, Math.max(...scored.map((item) => item.score)) * RECALL_RELATIVE_MIN);
  scored.sort((a, b) => b.score - a.score || (b.row.id ?? 0) - (a.row.id ?? 0));
  const out = [];
  const titles = new Set();
  for (const item of scored) {
    if (item.score < floor) break;
    const key = String(item.row.title || '').trim().toLowerCase();
    if (key && titles.has(key)) continue; // 同一文件的多次改动只留最高分的一条
    if (key) titles.add(key);
    out.push({ ...item, score: Math.round(item.score * 10) / 10, snippet: recallSnippet(item.row, item.anchor) });
    if (out.length >= limit) break;
  }
  return out;
}

/** 渲染注入块;无条目回 ''。每行带 memorix_detail 可直接用的 typedRef(obs:<id>@<项目>)。 */
export function formatRecallBlock(items) {
  if (!Array.isArray(items) || !items.length) return '';
  const header = '[memorix-recall] 以下项目记忆与本轮提问词法重合,仅供参考(先核实现状再用;取全文用 memorix_detail,ref 见每行):';
  const lines = [];
  let used = header.length;
  for (const it of items) {
    const ref = `obs:${it.row.id}@${it.row.projectId}`;
    const line = `- ${ref} ${it.row.type || 'observation'} | ${String(it.row.title || '').replace(/\s+/g, ' ')}${it.snippet ? ` | ${it.snippet}` : ''}`;
    if (used + line.length > RECALL_BLOCK_MAX_CHARS) break;
    lines.push(line);
    used += line.length;
  }
  return lines.length ? [header, ...lines].join('\n') : '';
}

// ---------- 上游口径镜像(项目识别/别名):只读文件系统,不 spawn git ----------

/** ≡ 上游 normalizePath2:反斜杠归正斜杠、去尾斜杠、Windows 下转小写。 */
export function normalizeMemorixPath(p) {
  let normalized = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') normalized = normalized.toLowerCase();
  return normalized;
}

/** ≡ 上游 normalizeGitRemote:去 .git;ssh 取冒号后路径;URL 取路径段;其余取末两段。 */
export function normalizeGitRemote(remote) {
  const normalized = String(remote).replace(/\.git$/, '');
  const sshMatch = normalized.match(/^[\w-]+@[\w.-]+:(.+)$/);
  if (sshMatch) return sshMatch[1];
  try {
    return new URL(normalized).pathname.replace(/^\//, '');
  } catch {
    const segments = normalized.split('/').filter(Boolean);
    return segments.slice(-2).join('/');
  }
}

/** ≡ 上游 getGitRootWithDiagnostics 的文件系统走查段:自 cwd 向上找 .git(目录或文件);不回退 git CLI。 */
export function findGitRoot(cwd) {
  let dir = path.resolve(cwd);
  const fsRoot = path.parse(dir).root;
  while (dir !== fsRoot) {
    try {
      const st = fs.statSync(path.join(dir, '.git'));
      if (st.isDirectory() || st.isFile()) return dir;
    } catch { /* 无 .git,继续向上 */ }
    dir = path.dirname(dir);
  }
  return null;
}

/** ≡ 上游 readGitConfigRemote:直接读 .git/config 的 [remote "origin"] url(零 spawn)。 */
export function readGitConfigRemote(gitRoot) {
  try {
    const configPath = path.join(gitRoot, '.git', 'config');
    if (!fs.existsSync(configPath)) return null;
    const content = fs.readFileSync(configPath, 'utf-8');
    const remoteMatch = content.match(/\[remote\s+"origin"\]([\s\S]*?)(?=\n\[|$)/);
    if (!remoteMatch) return null;
    const urlMatch = remoteMatch[1].match(/^\s*url\s*=\s*(.+)$/m);
    return urlMatch ? urlMatch[1].trim() : null;
  } catch {
    return null;
  }
}

/** 解析当前目录对应的 Memorix 项目 id 集合:别名登记表(.project-aliases.json,上游每次钩子都会写)按根路径命中取
 *  canonical 组;未登记则按上游同法从 origin 推导。查询时 canonical+aliases 全带上(历史行可能挂在任一别名下)。
 *  返回 { canonical, ids } 或 null(非 git 目录)。 */
export function resolveMemorixProjectIds({ cwd, dataDir } = {}) {
  if (!cwd) return null;
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot) return null;
  const derived = (() => {
    const remote = readGitConfigRemote(gitRoot);
    return remote ? normalizeGitRemote(remote) : `local/${path.basename(gitRoot)}`;
  })();
  let registry = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, '.project-aliases.json'), 'utf-8'));
    if (parsed?.version === 1 && Array.isArray(parsed.groups)) registry = parsed;
  } catch { /* 无登记表/损坏:只认推导 id */ }
  const normalizedRoot = normalizeMemorixPath(gitRoot);
  const group = registry?.groups.find((g) => (g.rootPaths || []).includes(normalizedRoot) || (g.aliases || []).includes(derived) || g.canonical === derived) || null;
  const ids = [...new Set([...(group?.aliases || []), group?.canonical, derived].filter((id) => typeof id === 'string' && id))];
  return { canonical: group?.canonical || derived, ids };
}

/** 只读取出可投递记忆(最近的 RECALL_MAX_ROWS 条)。异常上抛,由调用方 fail-open。 */
export function loadRecallRows({ dataDir, ids, dbPath = dataDir ? path.join(dataDir, 'memorix.db') : '' } = {}) {
  if (!dataDir || !Array.isArray(ids) || !ids.length || !fs.existsSync(dbPath)) return [];
  const { DatabaseSync } = require('node:sqlite'); // 老版本 Node 无此内建 → 抛错由调用方 fail-open
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'observations'").get()) return [];
    const placeholders = ids.map(() => '?').join(', ');
    return db.prepare(`
      SELECT id, projectId, type, title, substr(narrative, 1, ${RECALL_TEXT_CHARS}) AS narrative, concepts, createdAt
      FROM observations
      WHERE projectId IN (${placeholders}) AND status = 'active'
        AND (visibility IS NULL OR visibility NOT IN ('personal', 'team'))
        AND COALESCE(admissionState, '') NOT IN ('ephemeral', 'candidate')
      ORDER BY id DESC
      LIMIT ?
    `).all(...ids, RECALL_MAX_ROWS);
  } finally {
    try { db.close(); } catch { /* 已关 */ }
  }
}

/** 每轮召回入口:取不到/出错一律回 ''(调用方据此不注入)。 */
export function memorixTurnRecall({ payload, dataDir = memorixDataDir(), settings = recallSettings(), now = Date.now() } = {}) {
  try {
    if (!settings) return '';
    const prompt = extractPrompt(payload);
    if (!prompt) return '';
    const cwd = typeof payload?.cwd === 'string' && payload.cwd.trim() ? payload.cwd : process.cwd();
    const project = resolveMemorixProjectIds({ cwd, dataDir });
    if (!project) return '';
    return formatRecallBlock(rankRecall(loadRecallRows({ dataDir, ids: project.ids }), prompt, { limit: settings.limit, minScore: settings.minScore, now }));
  } catch {
    return '';
  }
}

/** 把召回块并入转发器输出:已有上游注入(续接简报等)则接在其后,否则单独成块;recallText 为空时原样返回。
 *  结果里其余顶层字段原样保留(Cursor 的 beforeSubmitPrompt 恒带 continue:true)。 */
export function mergeTurnRecall(result, recallText, { host, event } = {}) {
  if (typeof recallText !== 'string' || !recallText.trim()) return result;
  const wrapped = result?.hookSpecificOutput?.additionalContext ?? result?.additionalContext;
  const context = typeof wrapped === 'string' && wrapped.trim() ? `${wrapped}\n\n${recallText}` : recallText;
  const { additionalContext: _top, hookSpecificOutput: _wrapped, ...rest } = result || {};
  return { ...rest, ...wrapMemorixInjection(host, event, context) };
}

/** 转发器侧安全包装:仅提示类事件调用,任何抛错/非字符串都回 ''。 */
export function safeTurnRecall(turnRecall, event, payload) {
  if (!isPromptEvent(event) || typeof turnRecall !== 'function') return '';
  try {
    const text = turnRecall({ payload });
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

/** 语义兜底(2026-12-13 用户拍板):仅提示类事件且词法召回为空块时,spawn 独立短命进程
 *  memorixSemanticFallback.mjs(复用上游嵌入缓存向量+同款端点现嵌查询,整段 3s 硬预算无重试)。
 *  同步 spawnSync 与转发器主流程同形态;任何失败/超时/空输出回 ''(不拖累词法主路)。
 *  开关:TOKENSAVER_MEMORIX_RECALL=0(词法关则兜底也不跑)/TOKENSAVER_MEMORIX_SEMANTIC=0 单独关兜底。
 *  测试注入 semanticFallback 替身;cwd 取载荷归一值(Cursor 载荷无 cwd 时调用方先经 cursorRecallPayload)。 */
export function semanticFallbackText({ event, payload, lexicalText, spawnFn = spawnSync } = {}) {
  try {
    if (!isPromptEvent(event) || (typeof lexicalText === 'string' && lexicalText.trim())) return '';
    const semOff = String(process.env.TOKENSAVER_MEMORIX_SEMANTIC ?? '').trim().toLowerCase();
    if (semOff === '0' || semOff === 'off' || semOff === 'false') return '';
    if (!recallSettings()) return '';
    const prompt = extractPrompt(payload);
    if (!prompt) return '';
    const cwd = typeof payload?.cwd === 'string' && payload.cwd.trim() ? payload.cwd : process.cwd();
    const req = JSON.stringify({ prompt, cwd, dataDir: memorixDataDir(), limit: RECALL_LIMIT });
    const r = spawnFn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), 'memorixSemanticFallback.mjs')], {
      input: req, encoding: 'utf8', windowsHide: true, timeout: SEMANTIC_FALLBACK_TIMEOUT_MS,
    });
    if (r.status !== 0 || typeof r.stdout !== 'string') return '';
    return r.stdout.trim() ? r.stdout : '';
  } catch {
    return '';
  }
}

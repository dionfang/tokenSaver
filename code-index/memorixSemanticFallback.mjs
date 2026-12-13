#!/usr/bin/env node
/**
 * memorixSemanticFallback.mjs —— 词法零命中时的语义兜底(2026-12-13 用户拍板 dist 补丁路线的召回侧实现)。
 *
 * 背景:memorixRecall 词法召回对纯中文改写取不到(「发版」对「发布/打包」);上游语义路径在装机版恒空
 *   (裁 @lancedb + 控制面 skipCorpusLoad,见 memorixRecall 头注)。本模块不修上游、不依赖 LanceDB:
 *   直接复用上游 API 嵌入缓存(.embedding-api-cache.jsonl)里已有的观测向量,查询向量经 [embedding]
 *   配置的同款端点现嵌(本机常驻实测 ~40ms),余弦排序取 top-N。整段硬预算 3s(上游 1.8s 是纯检索段,
 *   本实现含 389MB 缓存单遍扫描 ~1s,见 SEMANTIC_BUDGET_MS 校准注释),
 *   无重试、fail-open:配置缺/端点不通/缓存缺/超时 → 回 [] 不注入,绝不拖累词法召回主路。
 *
 * 与上游的受控镜像(跨侧一致性由 test/hooks/memorixSemanticFallback.test.mjs 对随包 src/dist 断言):
 *   ① 缓存键 = sha256(namespace + '\0' + normalizeText(text)).hex.slice(0,16)
 *      (src/embedding/api-provider.ts: textHash/normalizeText;normalize=空白折叠+trim+截 32000 字符);
 *   ② namespace = 'v2|' + baseUrl(去尾斜杠) + '|' + model + '|' + (dimensions ?? 'native')(cacheNamespace);
 *   ③ 观测嵌入文本 = [title, narrative, ...facts].join(' ')(src/store/orama-store.ts: observationEmbeddingText)。
 *   缓存 jsonl 行只有 {h,v} 无命名空间,多模型混存时按向量维度=配置 dimensions 过滤(768/1024 不混)。
 *
 * 触发条件(调用方 memorix-hook/memorix-cursor-hook 保证):仅提示类事件且词法召回为空块时才 spawn 本脚本;
 *   本脚本是独立短命进程,stdin 收 {prompt,cwd,dataDir,limit};项目识别复用 memorixRecall 单源(兜底慢路径背得起)。
 * 关闭:TOKENSAVER_MEMORIX_RECALL=0 时调用方不 spawn;TOKENSAVER_MEMORIX_SEMANTIC=0 本脚本自关。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

export const SEMANTIC_BUDGET_MS = 3000; // 整段硬预算:上游 1.8s 是纯检索段;本实现含 389MB 缓存单遍扫描
// (实测 ~0.9-1.5s)+查询现嵌 ~40ms,1.8s 会吃穿(实测 1797ms 贴线丢结果),放宽到 3s;
// 转发器侧 spawnSync 墙钟 SEMANTIC_FALLBACK_TIMEOUT_MS=4s 兜底。仍只在词法零命中时触发,不是每轮成本。
// 余弦下限(2026-12-13 本机探针校准,jina-v2-base-zh 768d):真主题问 top 0.43~0.47,
// 泛问/库内无对应知识 ≤0.37 → 0.40 分界;换嵌入模型须重校准(test 有探针记录)。
export const SEMANTIC_MIN_COS = 0.40;
export const SEMANTIC_RELATIVE_MIN = 0.85; // 相对门槛:低于最高分 85% 不注(一强多弱只留强的,与词法路同思路)
export const SEMANTIC_MAX_ROWS = 1500; // 参与向量匹配的最远观测数(按 id 倒序;控制缓存扫描命中成本)
export const SEMANTIC_CACHE_MAX_BYTES = 512 * 1024 * 1024; // 缓存文件超大即放弃(防失控扫描)
const MAX_INPUT_CHARS = 32000; // ≡ 上游 normalizeText 截断
const SNIPPET_CHARS = 60;
const BLOCK_MAX_CHARS = 600;
/** 钩子捕获正文头(≡ memorixRecall.CAPTURE_HEADER_RE):片段不从这里取,路径占满 60 字就没信息了。 */
const CAPTURE_HEADER_RE = /^File:\s+(.+?)\s+Tool:\s+\w+\s*/;

/** ≡ 上游 normalizeText(api-provider.ts:187)。 */
export const normalizeText = (t) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_INPUT_CHARS);
/** ≡ 上游 cacheNamespace(api-provider.ts:191):baseUrl 去尾斜杠,dimensions 缺省 'native'。 */
export const cacheNamespace = ({ baseUrl, model, dimensions }) => ['v2', String(baseUrl).replace(/\/+$/, ''), model, dimensions ?? 'native'].join('|');
/** ≡ 上游 textHash(api-provider.ts:200)。 */
export const textHash = (text, namespace) => createHash('sha256').update(`${namespace}\u0000${normalizeText(text)}`).digest('hex').slice(0, 16);
/** ≡ 上游 observationEmbeddingText(orama-store.ts:797):title+narrative+facts 展开,空格连接。 */
export function observationEmbeddingText(obs) {
  let facts = obs?.facts;
  if (typeof facts === 'string') { try { facts = JSON.parse(facts); } catch { facts = []; } }
  return [obs?.title ?? '', obs?.narrative ?? '', ...(Array.isArray(facts) ? facts : [])].join(' ');
}

/** 从 ~/.memorix/config.toml 读 [embedding] 段(只取 provider/model/base_url/api_key/dimensions;
 *  逐行正则,不引 TOML 解析器——热路径独立进程,格式由 init memorixEmbeddingSection 单源播种)。 */
export function readEmbeddingConfig(configPath) {
  try {
    const text = fs.readFileSync(configPath, 'utf8');
    const sec = text.match(/\[embedding\]([\s\S]*?)(?=\n\[|$)/);
    if (!sec) return null;
    const get = (k) => sec[1].match(new RegExp(`^\\s*${k}\\s*=\\s*"([^"]*)"`, 'm'))?.[1] ?? null;
    const provider = get('provider');
    const baseUrl = get('base_url');
    const model = get('model');
    if (provider !== 'api' || !baseUrl || !model) return null;
    const dimsRaw = sec[1].match(/^\s*dimensions\s*=\s*(\d+)/m)?.[1];
    return { baseUrl, model, apiKey: get('api_key') || 'none', dimensions: dimsRaw ? Number.parseInt(dimsRaw, 10) : null };
  } catch { return null; }
}

/** 项目 id 集合:直接复用 memorixRecall 的项目识别单源(别名表+origin 推导+归一),不另镜像——
 *  本进程是兜底慢路径,背得起该模块图;热路径(词法召回)不受影响。 */
import { resolveMemorixProjectIds } from './memorixRecall.mjs';
export function resolveProjectIds({ cwd, dataDir }) {
  return resolveMemorixProjectIds({ cwd, dataDir })?.ids ?? null;
}

/** 只读取出可投递观测(口径 ≡ memorixRecall.loadRecallRows;语义路需要完整 narrative+facts 算嵌入文本)。 */
export function loadSemanticRows({ dataDir, ids, dbPath = path.join(dataDir, 'memorix.db') }) {
  if (!Array.isArray(ids) || !ids.length || !fs.existsSync(dbPath)) return [];
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'observations'").get()) return [];
    const placeholders = ids.map(() => '?').join(', ');
    return db.prepare(`
      SELECT id, title, narrative, facts
      FROM observations
      WHERE projectId IN (${placeholders}) AND status = 'active'
        AND (visibility IS NULL OR visibility NOT IN ('personal', 'team'))
        AND COALESCE(admissionState, '') NOT IN ('ephemeral', 'candidate')
      ORDER BY id DESC
      LIMIT ?
    `).all(...ids, SEMANTIC_MAX_ROWS);
  } finally {
    try { db.close(); } catch { /* 已关 */ }
  }
}

/** 扫缓存 jsonl 取目标哈希的向量(流式逐行,只解析命中行的 JSON;维度≠配置 dims 的行跳过——多模型混存防串)。
 *  返回 Map<hash, number[]>;文件缺/超大/读错 → 空 Map(fail-open)。 */
export function loadCachedVectors(cachePath, wantedHashes, dimensions, deadline) {
  const out = new Map();
  if (Date.now() > deadline) return out; // 预算已过直接放弃(首行命中前不检查会漏)
  try {
    const st = fs.statSync(cachePath);
    if (!st.isFile() || st.size > SEMANTIC_CACHE_MAX_BYTES) return out;
    const buf = fs.readFileSync(cachePath);
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] !== 10) continue;
      const line = buf.toString('utf8', start, i);
      start = i + 1;
      const hi = line.indexOf('"h":"');
      if (hi < 0) continue;
      const h = line.slice(hi + 5, hi + 21);
      if (!wantedHashes.has(h) || out.has(h)) continue;
      try {
        const j = JSON.parse(line);
        if (Array.isArray(j.v) && (!dimensions || j.v.length === dimensions)) out.set(h, j.v);
      } catch { /* 坏行跳过 */ }
      if (Date.now() > deadline) break;
      if (out.size === wantedHashes.size) break;
    }
  } catch { /* fail-open */ }
  return out;
}

export function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

/** 查询向量:优先用已扫出的缓存(调用方同批收集);未命中经配置端点现嵌(OpenAI 兼容 /embeddings,无重试,预算内)。 */
export async function embedQuery(prompt, cfg, cachePath, deadline, preloaded = null) {
  const ns = cacheNamespace(cfg);
  const h = textHash(prompt, ns);
  const cached = preloaded?.has(h) ? preloaded : loadCachedVectors(cachePath, new Set([h]), cfg.dimensions, deadline);
  if (cached.has(h)) return cached.get(h);
  const msLeft = deadline - Date.now();
  if (msLeft <= 50) return null;
  const body = { model: cfg.model, input: normalizeText(prompt) };
  if (cfg.dimensions) body.dimensions = cfg.dimensions;
  const res = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/embeddings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.min(msLeft, 1500)),
  });
  if (!res.ok) return null;
  const j = await res.json();
  const v = j?.data?.[0]?.embedding;
  return Array.isArray(v) && v.length ? v : null;
}

/** 语义兜底主函数:返回 [{id,title,score,narrative}] 按余弦降序(≥SEMANTIC_MIN_COS 且 ≥最高分×相对门槛,最多 limit 条)。
 *  缓存文件只读一遍(查询哈希与观测哈希同批收集;389MB 双读会吃穿预算)。 */
export async function semanticRecall({ prompt, cwd, dataDir, limit = 3, now = Date.now(), budgetMs = SEMANTIC_BUDGET_MS }) {
  const deadline = now + budgetMs;
  if (!prompt || !prompt.trim()) return [];
  const cfg = readEmbeddingConfig(path.join(path.dirname(dataDir), 'config.toml'));
  if (!cfg) return [];
  const ids = resolveProjectIds({ cwd, dataDir });
  if (!ids || !ids.length) return [];
  const rows = loadSemanticRows({ dataDir, ids });
  if (!rows.length) return [];
  const ns = cacheNamespace(cfg);
  const wanted = new Map(); // hash → row
  for (const r of rows) wanted.set(textHash(observationEmbeddingText(r), ns), r);
  const cachePath = path.join(dataDir, '.embedding-api-cache.jsonl');
  const qHash = textHash(prompt, ns);
  const allHashes = new Set([...wanted.keys(), qHash]);
  const vectors = loadCachedVectors(cachePath, allHashes, cfg.dimensions, deadline);
  let qv = vectors.get(qHash) || null;
  if (!qv) qv = await embedQuery(prompt, cfg, cachePath, deadline, vectors);
  if (!qv || Date.now() > deadline) return [];
  const scored = [];
  for (const [h, row] of wanted) {
    const v = vectors.get(h);
    if (!v || v.length !== qv.length) continue;
    const score = cosine(qv, v);
    if (score >= SEMANTIC_MIN_COS) scored.push({ id: row.id, title: row.title, score, narrative: row.narrative });
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) return [];
  const floor = scored[0].score * SEMANTIC_RELATIVE_MIN;
  return scored.filter((x) => x.score >= floor).slice(0, limit);
}

/** 注入块:与词法召回同形态(条目=标题+60 字片段),块头标明语义兜底;整块 ≤600 字。 */
export function formatSemanticBlock(items) {
  if (!Array.isArray(items) || !items.length) return '';
  const lines = ['[memorix 语义兜底] 词法未命中,按向量相似度取回(先核实再用;全文用 memorix_detail):'];
  let used = lines[0].length;
  for (const it of items) {
    const snippet = String(it.narrative || '').replace(CAPTURE_HEADER_RE, '').replace(/\s+/g, ' ').trim().slice(0, SNIPPET_CHARS);
    const line = `- #${it.id} ${String(it.title || '').slice(0, 50)}:${snippet}`;
    if (used + line.length + 1 > BLOCK_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

// ---------- CLI 入口(独立短命进程;stdin JSON → stdout 注入块字符串;恒 exit 0) ----------
const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) {
  const off = String(process.env.TOKENSAVER_MEMORIX_SEMANTIC ?? '').trim().toLowerCase();
  let out = '';
  if (off !== '0' && off !== 'off' && off !== 'false') {
    try {
      const req = JSON.parse(fs.readFileSync(0, 'utf8'));
      const dataDir = req.dataDir || process.env.MEMORIX_DATA_DIR || path.join(os.homedir(), '.memorix', 'data');
      const items = await semanticRecall({ prompt: req.prompt, cwd: req.cwd || process.cwd(), dataDir, limit: req.limit || 3 });
      out = formatSemanticBlock(items);
    } catch { /* fail-open */ }
  }
  process.stdout.write(out);
  process.exit(0);
}

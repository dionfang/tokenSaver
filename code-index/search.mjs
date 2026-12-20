#!/usr/bin/env node
/**
 * 混合语义检索 CLI(BM25 词法 + 向量余弦 + 可选 qwen3-reranker 精排)
 *
 * 用法:
 *   node search.mjs 海报正文分页 二维码
 *   node search.mjs "lazy insert restaurant" --k 12
 *   node search.mjs 懒入库 --mode bm25          # 显式纯词法(不依赖模型)
 *   node search.mjs 奖章图标绘制 --rerank       # 先混合检索取前14,再本地 reranker 精排
 *   node search.mjs 限流 --json                 # 机器可读输出(供 agent 消费)
 *   node search.mjs --symbol evaluateReadGuard  # 符号直跳(2026-11-24):块 y 字段确定性匹配,不依赖模型,
 *                                              # 同文件连续块并为定义完整区间,区间宽从块宽收到符号宽
 *
 * 降级链(自动,带警告):嵌入路径在 init.mjs --model-in 选定,运行时不互为后备。
 *   ollama 路径:Ollama 不可用 → bm25。local 路径:优先用常驻进程,不在时本进程加载,不要求 Ollama,拉起失败 → bm25。
 *   精排跟随同一条路径:ollama 用 models.reranker,local 用 models.localReranker(同样优先常驻进程)。
 *   精排拉起失败则沿用第一阶段排序,不改换另一条路径。
 *   bm25 为纯 JS 词法统计(非模型),只要索引数据在就可用。
 * 精排:ollama 无原生 rerank 端点,采用 Qwen3-Reranker 官方判定模板 +
 *       /api/generate(logprobs) 取首 token yes/no 置信度:score = P(yes) 或 1-P(no)。
 *       ollama 精排只认 config.mjs 的 models.reranker(单次命令可用 --rr-model)。
 *       local 精排只认 models.localReranker(Xenova/bge-reranker-base,q8),优先打常驻进程,查询与代码块成对打分。
 *       精排分按 config.mjs 的 rerankBlend(默认 0.275)与一阶段分加权混合后排序,不做全量接管。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureOllama, gpuOptions, resolveGpuMode, ensureModelPlacement, resolveBase } from './ollamaGuard.mjs';
import { loadConfig, DATA_DIR, HF_CACHE_DIR, OLLAMA_KEEP_ALIVE, OLLAMA_NUM_CTX } from './config.mjs';
import { assessModelStatus, addInputSavings, appendReadEvent, countInputTokensPair, ollamaHasModel, mergeHitBodies, sessionFromEnv } from './modelStatus.mjs';
import { loadLocalReranker, scorePair } from './localRerank.mjs';
import { shouldYieldToEmbed, EMBED_BUSY_REASON } from './embedGate.mjs';
import { residentEmbed, residentScorePairs } from './localResident.mjs';
import { activeBackend, vectorPaths, readVectorMeta, vectorSignatureStale } from './vectorStore.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--k', '--mode', '--rr-k', '--rr-model', '--symbol']);
const queryArgs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) { if (VALUE_FLAGS.has(args[i])) i++; }
  else queryArgs.push(args[i]);
}
const flags = args.filter(a => a.startsWith('--'));
const query = queryArgs.join(' ');
const getOpt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const numOpt = (name, def, min) => {
  const n = Number(getOpt(name, def));
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : def;
};
const K = numOpt('--k', 8, 1);
const MODE = getOpt('--mode', 'hybrid'); // hybrid | vec | bm25
const RERANK = flags.includes('--rerank');
const RRK = numOpt('--rr-k', 14, 1);
const AS_JSON = flags.includes('--json');
const SYMBOL = getOpt('--symbol', null);

if (!query && !SYMBOL) { console.error('用法: node search.mjs <查询词> [--k 8] [--mode hybrid|vec|bm25] [--symbol <符号名>] [--json]'); process.exit(1); }

const chunksPath = path.join(DATA_DIR, 'chunks.jsonl');
if (!fs.existsSync(chunksPath)) {
  console.error('[err] 索引尚未建立(data/chunks.jsonl 不存在):请运行 node build.mjs 建立块清单(免模型),再运行 node embed.mjs 生成向量;或等待下次会话启动时 auto.mjs 自动构建');
  process.exit(1);
}
let chunks = fs.readFileSync(chunksPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

// ---------- 符号直跳(--symbol,2026-11-24):块 y 字段确定性匹配,不碰嵌入/精排/降级链 ----------
// y = 块首行所在的顶层符号(build.mjs 从定义行起传播),块首落在符号体内时连续块并成完整定义区间;
// 但定义行落在块中部时没有任何块的 y 携带它——用正文定义行正则兜底(与 build.mjs SYM_RES 同族)。
// 组排序 = 精确(y 或 vue 后缀全等,3) > 正文定义行(2) > y 子串(1),同级按首见块序(扫描序)稳。
if (SYMBOL) {
  const name = String(SYMBOL).trim();
  if (!name) { console.error('用法: node search.mjs --symbol <符号名> [--k 8] [--json]'); process.exit(1); }
  const nl = name.toLowerCase();
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const wordRe = new RegExp(`\\b${esc(nl)}\\b`);
  const rankOf = (y) => {
    const s = String(y || '');
    if (!s) return 0;
    const tail = s.includes(':') ? s.slice(s.lastIndexOf(':') + 1) : s;
    const tl = tail.toLowerCase();
    if (tl === nl || s.toLowerCase() === nl) return 3;
    if (wordRe.test(tl)) return 2;
    if (tl.includes(nl)) return 1;
    return 0;
  };
  // 正文定义行兜底:definition 形态(function/const/class/interface/type/enum/namespace/缩进方法)后跟本名
  const escName = esc(name);
  const DEF_RE = new RegExp(
    `(?:function\\s+\\*?\\s*|(?:const|let|var)\\s+|(?:abstract\\s+)?class\\s+|(?:interface|type|enum)\\s+|namespace\\s+)${escName}\\b` +
    `|^\\s{0,2}(?:async\\s+)?${escName}\\s*\\([^;{=]*\\)\\s*\\{`,
    'm',
  );
  const byFile = new Map();
  chunks.forEach((c, i) => {
    const r = rankOf(c.y) || (DEF_RE.test(String(c.t || '')) ? 2 : 0);
    if (!r) return;
    const g = byFile.get(c.p);
    if (!g) byFile.set(c.p, { p: c.p, s: c.s, e: c.e, rank: r, first: i, idxs: [i] });
    else { g.s = Math.min(g.s, c.s); g.e = Math.max(g.e, c.e); g.rank = Math.max(g.rank, r); g.idxs.push(i); }
  });
  const groups = [...byFile.values()]
    .sort((a, b) => b.rank - a.rank || a.first - b.first || a.p.localeCompare(b.p))
    .slice(0, K);
  if (!groups.length) {
    if (AS_JSON) console.log(JSON.stringify({ mode: 'symbol', hits: [] }, null, 1));
    else console.error(`[info] 符号 "${name}" 未命中(索引块的符号字段无匹配);可退回关键词检索: node search.mjs <关键词> --k 5`);
    process.exit(0);
  }
  const kept = groups.flatMap(g => g.idxs);
  // rank=2(正文定义兜底)时块的 y 是别的符号,展示查询名才不误导
  const symLabel = (g) => (g.rank === 2 ? name : String(chunks[g.first].y || ''));
  let toolOutput;
  if (AS_JSON) {
    toolOutput = JSON.stringify({ mode: 'symbol', hits: groups.map(g => ({
      score: g.rank,
      file: g.p,
      lines: [g.s, g.e],
      symbol: symLabel(g),
    })) }, null, 1);
  } else {
    const label = { 3: 'exact', 2: 'word', 1: 'substr' };
    const lines = [`# 符号: ${name}  (模式:symbol, 命中 ${groups.length} 处/${chunks.length} 块)`];
    groups.forEach((g, r) => {
      const y = symLabel(g);
      lines.push('', `${r + 1}. [${label[g.rank]}] ${g.p}:${g.s}-${g.e}${y ? `  (${y})` : ''}`, `    ${snippet(chunks[g.first], name)}`);
    });
    toolOutput = lines.join('\n');
  }
  // 与关键词检索同通道入账:分母=命中块正文并集,分子=实际输出(Search 事件,源端盖章)
  if (kept.length) {
    const original = mergeHitBodies(chunks, kept);
    try {
      const { original: oTok, compressed: cTok } = await countInputTokensPair(original, toolOutput);
      addInputSavings(oTok, cTok);
      appendReadEvent({ at: Date.now(), session: sessionFromEnv(), kind: 'Search', file: `--symbol ${name}`.slice(0, 120), originalTokens: oTok, compressedTokens: cTok });
    } catch (e) { console.error(`[warn] 输入 token 记账跳过(${e.message})`); }
  }
  if (AS_JSON) console.log(toolOutput);
  else {
    const { relay } = await assessModelStatus();
    console.log(`${toolOutput}\n\n${relay}`);
  }
  process.exit(0);
}

// ---------- 语料选择(2026-11-11):签名过期 ≠ 不可检索 ----------
// embeddings.bin 与 chunks.paired.jsonl 逐位置自洽(embed 写入时同批落盘),快照本身就是
// 一份完整可检索语料(略旧)。此前签名过期直接抛错降级 bm25——代码一改语义检索整轮失效。
// 现改为:过期时优先把语料切到嵌入时快照跑完整混合检索(命中优先);仅快照缺失/损坏
// (字节数 ≠ 块数×dim×4)才保持当前块清单,由向量段指纹校验拒绝后降级 bm25。
// --mode bm25 显式纯词法,不吃快照。
let vecSnapshot = false;
if (MODE !== 'bm25') {
  const vb = activeBackend();
  const vm0 = readVectorMeta(vb);
  if (vm0 && vectorSignatureStale(vm0)) {
    try {
      const paired = fs.readFileSync(vectorPaths(vb).paired, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
      const dim = Number(vm0.dim);
      const expect = paired.length * dim * 4;
      const size = fs.statSync(vectorPaths(vb).emb).size;
      // 覆盖度守卫(2026-11-11 崩溃复盘):嵌入中断留下的部分快照可能只有几十行,
      // 不得吞掉整个语料——只有覆盖当前块清单一半以上才值得切过去
      if (paired.length && paired.length * 2 >= chunks.length && Math.abs(size - expect) <= 4) {
        const currentN = chunks.length; // S14-P1(2026-11-14):先存当前块数再切换,否则警告恒打印快照数(诊断失真)
        chunks = paired;
        vecSnapshot = true;
        console.error(`[warn] 签名过期,基于嵌入时快照检索(快照 ${paired.length} 块/当前 ${currentN} 块;新改动待重嵌后可见: node embed.mjs)`);
      }
    } catch { /* 快照不可读:保持当前块清单,向量段指纹校验会拒绝并降级 bm25 */ }
  }
}

// ---------- 分词:标识符拆分 + CJK 二元组 ----------
function tokenize(text) {
  const tokens = [];
  for (const m of text.matchAll(/[A-Za-z_$][\w$]*|\d+/g)) {
    const w = m[0];
    tokens.push(w.toLowerCase());
    // camelCase / snake_case / kebab-case 拆出的子词也入索引
    for (const part of w.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[_\-\s]+/)) {
      if (part && part !== w) tokens.push(part.toLowerCase());
    }
  }
  for (const m of text.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = m[0];
    if (run.length === 1) tokens.push(run);
    else for (let i = 0; i < run.length - 1; i++) tokens.push(run[i] + run[i + 1]);
  }
  return tokens;
}

// ---------- BM25 ----------
const docTokens = chunks.map(c => tokenize(c.t));
const N = chunks.length;
const avgdl = docTokens.reduce((s, d) => s + d.length, 0) / N || 1;
const df = new Map();
docTokens.forEach(d => {
  const seen = new Set(d);
  for (const t of seen) df.set(t, (df.get(t) || 0) + 1);
});
function bm25Score(qTokens, d) {
  const tf = new Map();
  for (const t of d) tf.set(t, (tf.get(t) || 0) + 1);
  let score = 0;
  const k1 = 1.2, b = 0.75;
  for (const qt of qTokens) {
    const f = tf.get(qt);
    if (!f) continue;
    const idf = Math.log(1 + (N - (df.get(qt) || 0) + 0.5) / ((df.get(qt) || 0) + 0.5));
    score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.length / avgdl));
  }
  return score;
}

const qTokens = tokenize(query);
let bm25 = chunks.map((c, i) => bm25Score(qTokens, docTokens[i]));
const bm25Max = Math.max(...bm25, 1e-9);
bm25 = bm25.map(s => s / bm25Max);

// ---------- 向量 ----------
// 只读当前 modelIn 的 data/vectors/<路径>/。另一条路径的向量不参与,也不被本次检索改写。
// ollama:必须已有 Ollama 服务。local:优先常驻进程,不在时本进程加载,不探测 Ollama。
// 当前路径拉起失败 → bm25,不改换另一条路径。精排跟随 modelIn。
const indexBackend = activeBackend();
const vmeta = readVectorMeta(indexBackend);
const embPath = vectorPaths(indexBackend).emb;

let ollamaUp = false;
const wantVector = MODE !== 'bm25';
const useLocalRerank = loadConfig().modelIn === 'local';
const vectorNeedsOllama = wantVector && indexBackend === 'ollama' && !!vmeta;
const rerankNeedsOllama = RERANK && !useLocalRerank;
if (vectorNeedsOllama || rerankNeedsOllama) {
  const g = await ensureOllama({ onInfo: m => console.error(m) });
  ollamaUp = g.up;
  if (!g.up && vectorNeedsOllama) console.error(`[warn] Ollama 服务不可用(${g.base}),向量检索降级 bm25`);
  else if (!g.up && rerankNeedsOllama) console.error(`[warn] Ollama 服务不可用(${g.base}),精排跳过`);
  else if (g.up) {
    console.error(`[gpu] ${resolveGpuMode().reason}`);
    const cfgModels = loadConfig().models;
    const place = [];
    if (vectorNeedsOllama) place.push(cfgModels.embedding);
    if (rerankNeedsOllama) place.push(cfgModels.reranker);
    await ensureModelPlacement(place, console.error);
  }
}

let vecScores = null;
const canVector = wantVector && vmeta && fs.existsSync(embPath)
  && (vmeta.backend === 'local' || vmeta.backend === 'ollama')
  && (indexBackend === 'local' || (indexBackend === 'ollama' && ollamaUp));
if (canVector) {
  try {
    // 指纹校验:签名过期时语料已切到嵌入时快照(逐位置自洽,直接可用);
    // 只有快照切换失败(语料仍是当前块清单,与向量错位)才拒绝,交由外层降级 bm25
    if (vectorSignatureStale(vmeta) && !vecSnapshot) {
      throw new Error('向量与块清单不一致(代码已变更未重嵌入),请运行 node embed.mjs');
    }
    // S4-F1(20261118):非过期分支也校验字节数=块数×dim×4——崩溃窗口 EMB/PAIRED 错位时
    // 原静默读出错位向量(NaN);现拒绝并交外层降 bm25。
    {
      const dimN = Number(vmeta.dim);
      const expectBytes = chunks.length * dimN * 4;
      const actualBytes = fs.statSync(embPath).size;
      if (dimN > 0 && Math.abs(actualBytes - expectBytes) > 4) throw new Error('向量字节数与块清单×dim 不符(对组错位),降级 bm25');
    }
    let q = null;
    const be = vmeta.backend || indexBackend;
    if (be === 'local') {
      const hosted = await residentEmbed([query]);
      if (hosted) {
        q = hosted[0];
      } else {
    // 常驻不在时本进程回退:探针判定(2026-11-29,与 embed.mjs/常驻同口径)——wasm 机上原生
    // pipeline 必崩,嵌入回退走 wasmEmbed 后路,不再直接 loadTransformers。
    const { shouldUseWasm } = await import('./residentProbe.mjs');
    const verdict = await shouldUseWasm({ modelId: vmeta.model, cacheDir: HF_CACHE_DIR });
    if (verdict.useWasm) {
      const we = await (await import('./wasmEmbed.mjs')).createWasmEmbedder({ modelId: vmeta.model, cacheDir: HF_CACHE_DIR, threads: 2 });
      q = (await we.embed([query]))[0];
    } else {
      const { env, pipeline } = await (await import('./transformersLoader.mjs')).loadTransformers();
      env.cacheDir = HF_CACHE_DIR;
      env.allowLocalModels = true; // S4-F2(20261120 夜):与 2026-11-19 embed 修同口径统一——本地 cacheDir 命中优先,离线/受限网络不强制远端解析
      let pipe;
      try {
        pipe = await pipeline('feature-extraction', vmeta.model, { dtype: 'q8' });
      } catch (e) {
        console.error(`[warn] HuggingFace 下载失败(${e.message}),切换 hf-mirror.com 重试...`);
        env.remoteHost = 'https://hf-mirror.com';
        pipe = await pipeline('feature-extraction', vmeta.model, { dtype: 'q8' });
      }
      // 常驻进程不在时才在本进程加载。jina 不需要输入前缀,也不访问 Ollama
      q = (await pipe([query], { pooling: 'mean', normalize: true })).tolist()[0];
    }
      }
    } else if (be === 'ollama') {      // qwen3-embedding 检索场景官方格式:查询侧加 Instruct 前缀,文档侧为原文
      const base = resolveBase();
      const resp = await fetch(`${base}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: vmeta.model,
          input: [`Instruct: Given a search query, retrieve relevant code chunks from the codebase\nQuery: ${query}`],
          options: { num_ctx: OLLAMA_NUM_CTX, ...gpuOptions() },
          keep_alive: OLLAMA_KEEP_ALIVE,
        }),
        // S4-F2(20261118):查询侧嵌入 fetch 补超时——无 signal 时 Ollama 挂起=检索无限等待
        signal: AbortSignal.timeout(30000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      q = (await resp.json()).embeddings[0];
    } else {
      throw new Error(`索引后端 ${be} 已不再使用,请按 modelIn 重跑 node embed.mjs`);
    }
    if (!q) throw new Error('查询向量生成失败');
    const file = fs.readFileSync(embPath);
    const buf = new Float32Array(file.buffer, file.byteOffset, file.byteLength / 4);
    const dim = vmeta.dim;
    vecScores = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      let dot = 0;
      const off = i * dim;
      for (let d = 0; d < dim; d++) dot += q[d] * buf[off + d];
      vecScores[i] = dot; // jina 与 qwen3-embedding 输出均已归一化,点积即余弦
    }
  } catch (e) {
    console.error(`[warn] 向量检索不可用(${e.message}),降级 bm25`);
  }
} else if (wantVector && vmeta && vmeta.backend !== 'local' && vmeta.backend !== 'ollama') {
  console.error(`[warn] 索引后端 ${vmeta.backend} 已不再使用,降级 bm25。请按 modelIn 重跑 node embed.mjs`);
} else if (wantVector && !(indexBackend === 'ollama' && vmeta && !ollamaUp)) {
  console.error('[warn] 当前路径的向量索引缺失,降级 bm25(只重建该路径: node embed.mjs)');
}

// ---------- 混合打分 + 去重叠 ----------
let scores;
if (MODE === 'bm25' || !vecScores) scores = bm25;
else if (MODE === 'vec') scores = vecScores;
else scores = chunks.map((_, i) => 0.6 * vecScores[i] + 0.4 * bm25[i]);

const order = Array.from(scores.keys()).sort((a, b) => scores[b] - scores[a]);
function rangesOverlap(a, b) {
  return a.s <= b.e && b.s <= a.e;
}
const deduped = [];
for (const i of order) {
  const c = chunks[i];
  const dup = deduped.some(j => chunks[j].p === c.p && rangesOverlap(chunks[j], c));
  if (!dup && scores[i] > 0) deduped.push(i);
}

// ---------- 可选精排(qwen3-reranker via Ollama) ----------
let rrScores = null;
if (RERANK) rrScores = await rerankCandidates(query, deduped.slice(0, Math.max(K, RRK)), scores, chunks);
if (rrScores) {
  // 精排分只按 rerankBlend 小幅纠偏,不做全量接管:实测精排直接重排会把一阶段的好序翻坏,
  // 降权混合后 fileR5/MRR 同时为正收益(2026-10-27 固定池评测,scripts/data/exp-2026-10-26/rerank-bench)
  const w = loadConfig().rerankBlend;
  for (const [i, v] of rrScores) rrScores.set(i, w * v + (1 - w) * scores[i]);
}

let kept = deduped.slice(0, K);
if (rrScores) {
  kept = [...rrScores.keys()].sort((a, b) => rrScores.get(b) - rrScores.get(a)).slice(0, K);
}

async function rerankLocal(query, pool, firstStage, chunks) {
  const rrModel = loadConfig().models.localReranker;
  try {
    const hosted = await residentScorePairs(pool.map(i => ({ query, doc: chunks[i].t.slice(0, 1600) })));
    if (hosted) {
      const results = new Map();
      let failedCount = 0;
      pool.forEach((i, n) => {
        // 20261122-S4-F1(2026-12-20 T4):失败回退=一阶段分本身(混合后 w*fs+(1-w)*fs=fs 真中性;旧 *0.5 把失败集系统性压 −13.75%)
        if (hosted[n] == null) { results.set(i, firstStage[i]); failedCount++; }
        else results.set(i, hosted[n]);
      });
      process.stderr.write(`  模型:${rrModel}(常驻)${failedCount ? `(失败${failedCount}已回退)` : ''}\n`);
      return results;
    }
    const { tokenizer, model } = await loadLocalReranker(rrModel);
    const results = new Map();
    let failedCount = 0;
    for (let n = 0; n < pool.length; n++) {
      const i = pool[n];
      try {
        results.set(i, await scorePair(tokenizer, model, query, chunks[i].t.slice(0, 1600)));
      } catch {
        results.set(i, firstStage[i]); // S4-F1:真中性回退(同常驻分支)
        failedCount++;
      }
      process.stderr.write(`\r[rerank] ${n + 1}/${pool.length}`);
    }
    process.stderr.write(`  模型:${rrModel}${failedCount ? `(失败${failedCount}已回退)` : ''}\n`);
    return results;
  } catch (e) {
    console.error(`\n[warn] 精排不可用(${e.message}),沿用第一阶段排序`);
    return null;
  }
}

async function rerankCandidates(query, pool, firstStage, chunks) {
  if (loadConfig().modelIn === 'local') return rerankLocal(query, pool, firstStage, chunks);
  if (!ollamaUp) return null;
  // 批量嵌入让行(2026-11-11;2026-12-14 自适应):ollama 单并发队列,重嵌**大头**期间精排跳过(返回 null=沿用一阶段排序),
  // 只剩小尾巴(≤EMBED_GATE_SMALL_BACKLOG 块)时照常请求(RX 6800 实测并发只增延迟、不失败)。
  // 忙跳过≠故障,不触发断路器;local 精排不占 ollama 队列(modelIn=local 在上方已提前返回),不受此闸影响。
  if (shouldYieldToEmbed()) {
    process.stderr.write(`[rerank] ${EMBED_BUSY_REASON},精排跳过\n`);
    return null;
  }
  const base = resolveBase();
  try {
    // 固定模型,不做其他 reranker 的探测/回退;名字只来自 config.mjs
    const rrModel = getOpt('--rr-model', null) || loadConfig().models.reranker;
    // S4-F2(20261118 同族):同文件另一处无超时 fetch 一并补(全仓扫尾,防同类挂起)
    const tags = await (await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(10000) })).json();
    if (!ollamaHasModel(tags, rrModel)) {
      throw new Error(`未安装 ${rrModel},请先运行: ollama pull ${rrModel}`);
    }

    const judge = (q, doc) =>
      '<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n' +
      `<|im_start|>user\n<Instruct>: Given a code search query, retrieve relevant code chunks from the codebase\n<Query>: ${q}\n<Document>: ${doc}<|im_end|>\n` +
      '<|im_start|>assistant\n<think>\n\n</think>\n\n';

    // 首 token 为判定:yes → P(yes);no → 1-P(no);其他 → 无法判定,退回半权第一阶段分
    const verdict = (lps) => {
      const first = lps?.[0];
      if (!first) return null;
      const tok = first.token.trim().toLowerCase();
      if (tok === 'yes') return Math.exp(first.logprob);
      if (tok === 'no') return 1 - Math.exp(first.logprob);
      return null;
    };

    const results = new Map();
    const queue = [...pool];
    let done = 0;
    let failedCount = 0;
    async function worker() {
      while (queue.length) {
        const i = queue.shift();
        try {
          const resp = await fetch(`${base}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: rrModel,
              prompt: judge(query, chunks[i].t.slice(0, 1600)),
              raw: true, stream: false, think: false,
              options: { num_predict: 1, temperature: 0, ...gpuOptions() },
              logprobs: true, keep_alive: OLLAMA_KEEP_ALIVE,
            }),
            signal: AbortSignal.timeout(20000), // 单对判定超时兜底,失败走半权回退(2026-11-10 审计修复)
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const v = verdict((await resp.json()).logprobs);
          // 首 token 非 yes/no 的个别块回退一阶段分(混合后真中性)
          results.set(i, v == null ? firstStage[i] : v);
        } catch { results.set(i, firstStage[i]); failedCount++; }
        done++;
        process.stderr.write(`\r[rerank] ${done}/${pool.length}`);
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker)); // 并发 4(v1.0.0 原值;ollama 服务端单队列,并发只增加排队深度不增吞吐)
    process.stderr.write(`  模型:${rrModel}${failedCount ? `(失败${failedCount}已回退)` : ''}\n`);
    return results;
  } catch (e) {
    console.error(`\n[warn] 精排不可用(${e.message}),沿用第一阶段排序`);
    return null;
  }
}

// ---------- 输出 ----------
function snippet(c, terms = query) {
  const body = c.t.split('\n').slice(1);
  const lower = String(terms).toLowerCase();
  const hit = lower.split(/\s+/).filter(Boolean);
  let at = body.findIndex(ln => hit.some(h => ln.toLowerCase().includes(h)));
  if (at < 0) at = body.findIndex(ln => ln.trim() !== '');
  const from = Math.max(at - 1, 0);
  return body.slice(from, from + 3).map(ln => ln.trim().slice(0, 180)).filter(Boolean).join('\n    ');
}

let toolOutput = '';
if (AS_JSON) {
  // S4-F3(2026-11-10 夜审):包 mode 字段——实际生效臂(bm25 降级/--rerank 均可见),
  // 回归指标可据此甄别"被降级臂污染的指标";消费方沿用 hits 数组(regress 的数组提取不受外层对象影响)。
  const jsonMode = (MODE === 'bm25' || !vecScores) ? 'bm25' : MODE;
  // S4-F3(20261118):加 corpus 字段——签名过期切嵌入时快照时 mode 仍是 hybrid,消费方无法分辨
  // 「跑的是旧语料」→ 回归指标被静默污染。corpus=snapshot 即表示命中优先跑的是快照语料。
  const jsonCfg = loadConfig();
  const jsonBackend = vecScores ? (vmeta?.backend || indexBackend) : 'bm25';
  const jsonModel = vecScores && vmeta?.model
    ? vmeta.model
    : (indexBackend === 'local' ? (jsonCfg.models?.localEmbedding || null) : (jsonCfg.models?.embedding || null));
  toolOutput = JSON.stringify({ mode: jsonMode + (rrScores ? '+rerank' : ''), corpus: vecSnapshot ? 'snapshot' : 'current', backend: jsonBackend, model: jsonModel, hits: kept.map(i => ({
    score: Number((rrScores ? rrScores.get(i) : scores[i]).toFixed(4)),
    ...(rrScores ? { firstStage: Number(scores[i].toFixed(4)) } : {}),
    file: chunks[i].p,
    lines: [chunks[i].s, chunks[i].e],
    symbol: chunks[i].y || '',
  })) }, null, 1);
} else {
  const modeUsed = (MODE === 'bm25' || !vecScores) ? 'bm25' : MODE;
  const lines = [`# 查询: ${query}  (模式:${modeUsed}${rrScores ? '+rerank' : ''}, 命中 ${kept.length}/${chunks.length} 块)`];
  kept.forEach((i, r) => {
    const c = chunks[i];
    const sc = rrScores ? `混排 ${rrScores.get(i).toFixed(3)} | 一段 ${scores[i].toFixed(3)}` : scores[i].toFixed(3);
    lines.push('', `${r + 1}. [${sc}] ${c.p}:${c.s}-${c.e}${c.y ? `  (${c.y})` : ''}`, `    ${snippet(c)}`);
  });
  toolOutput = lines.join('\n');
}

// bm25 降级同样记账(2026-11-18 审查:旧门控 vecScores&&kept 使纯词法模式检索节约漏记);
// 原文分母=命中块并集去重,与向量模式同口径,不依赖 vecScores。
if (kept.length) {
  // shortcut: 按命中块正文并集去重计原文(重叠行只计一次,防节约高估),避免再读整文件
  const original = mergeHitBodies(chunks, kept);
  try {
    // 入口一次:命中原文 vs 实际结果;同时落 Search 事件,read-nudge 的 PostToolUse(Bash)按命令认领回会话后,
    // modelStatus 才能按 rollout 做"会话累计"口径修正(命中原文的反事实同样逐请求重复计费)。
    const { original: oTok, compressed: cTok } = await countInputTokensPair(original, toolOutput);
    addInputSavings(oTok, cTok);
    // 源端盖章(PU-003):env 有会话 id(含子代理)即有主,子代理检索也进放大链;无 env 回落 read-nudge 认领
    appendReadEvent({ at: Date.now(), session: sessionFromEnv(), kind: 'Search', file: query.slice(0, 120), originalTokens: oTok, compressedTokens: cTok });
  } catch (e) {
    console.error(`[warn] 输入 token 记账跳过(${e.message})`);
  }
}

if (AS_JSON) console.log(toolOutput);
else {
  const { relay } = await assessModelStatus();
  console.log(`${toolOutput}\n\n${relay}`);
}

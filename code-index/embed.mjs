#!/usr/bin/env node
/**
 * 向量生成器(增量嵌入):只为新增/变更的块调用模型,未变化的块复用既有向量。
 *
 * 复用机制:vectors/<路径>/chunks.paired.jsonl 快照记录"与该目录 embeddings.bin 逐位置配对"的块文本,
 *           以 md5(块文本) 为键复用;块序变化只重排向量、不触发推理。
 *           HEAD 变更或当前路径模型变更时只嵌入差量块。
 *
 * 后端只认 init.mjs --model-in 写入的 modelIn,未配置则为 local。不接受命令行切换路径。
 *   ollama —— 本地 Ollama,qwen3-embedding:0.6b(1024维)
 *   local  —— transformers.js jina-embeddings-v2-base-zh(768维)。优先打常驻进程,不在时本进程加载,不依赖 Ollama
 * 模型名只认 config.mjs,不接受命令行热切换。换路径只走 init.mjs --model-in。
 * ollama 与 local 的向量分目录存放(data/vectors/ollama|local),切换时只增量更新当前目录。
 * 所选路径拉起失败则本进程退出,检索降级 bm25,不自动改换另一条路径。
 *
 * 用法: node embed.mjs [--batch 8] [--batch-tokens 2560] [--force]
 *   --batch         单批最多条数(ollama 默认 32;local 默认 16)
 *   --batch-tokens  单批 token 预算(估算值;ollama 默认 2560,0=只按条数;仅 ollama 生效)——按算力切批,不按条数
 *   Ollama 地址只认 config.mjs 的 ollamaBase,命令行不填
 *   --force  忽略新鲜度短路与向量复用,全量重嵌入
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ensureOllama, gpuOptions, resolveGpuMode, ensureModelPlacement, releaseReplacedOllamaModels } from './ollamaGuard.mjs';
import { loadConfig, DATA_DIR, HF_CACHE_DIR, OLLAMA_KEEP_ALIVE, OLLAMA_NUM_CTX, decisionLocalWanted } from './config.mjs';
import { vectorPaths, readVectorMeta, writeVectorMeta, wantEmbedModel, assertEmbedRow, vectorStoreNeedsEmbed } from './vectorStore.mjs';
import { ensureLocalResident, residentEmbed } from './localResident.mjs';
import { takeJsonLock, releaseJsonLock, pidAlive, atomicWriteFileSync } from './proc.mjs';
import { onnxWeightsJson } from './onnxWeights.mjs';

// 20261120(测试机静默死亡修复):未捕获级失败也必须留 stderr——弹窗 tail=stderr||stdout,stderr 空时
// 死因全丢。原生级崩溃仍接不住,那条路走 onnxProbe 子进程隔离(见 makeEmbedder local 分支)。
process.on('uncaughtException', (e) => { console.error(`[err] 未捕获异常:${e && e.stack ? e.stack : e}`); process.exit(1); });
process.on('unhandledRejection', (e) => { console.error(`[err] 未处理拒绝:${e && e.stack ? e.stack : e}`); process.exit(1); });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHUNKS_PATH = path.join(DATA_DIR, 'chunks.jsonl');
const PIDFILE = path.join(DATA_DIR, '.embed.pid');

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

const args = process.argv.slice(2);
if (args.includes('--model')) {
  console.error('[err] embed.mjs 不接受 --model。模型名只认 config.mjs;换路径请运行 node init.mjs --model-in ollama|local');
  process.exit(1);
}
const getOpt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const { backend } = wantEmbedModel();
const store = vectorPaths(backend);
const PAIRED_PATH = store.paired;
const EMB_PATH = store.emb;
const BATCH_OPT = Number(getOpt('--batch', backend === 'ollama' ? 32 : 16)); // 2026-11-14 恢复 32(曾 8):WHEA 死机初步排查=显卡供电线材(非 GPU 满载本身),保守化解除
const BATCH = Number.isFinite(BATCH_OPT) ? Math.max(1, Math.floor(BATCH_OPT)) : (backend === 'ollama' ? 32 : 16);
// 单批 token 预算(2026-12-05):Ollama 的 /api/embed 把一批里的每条输入当独立 slot 任务**逐条串行**推理
// (0.40 server.log 实证:32 条一批 = 32 个 task 首尾相接),"32 条/批"只是把 32 次推理塞进一个 HTTP 请求——
// 请求时长 = 32 条之和(实测 60~90s),期间同模型的其他调用方(Memorix 嵌入、检索查询)只能在队列里等到超时;
// 超过 180s 还要先赔满一次超时才触发拆批。按 token 组批让每个请求的算力有上界:实测 RX 6600(Vulkan)≈900 真实 token/s,
// 2560 估算 token ≈ 5s/请求,远离超时墙、队列等待短;每请求固定开销是毫秒级,批多了不亏。0 = 关(只按条数切)。
const BATCH_TOKENS_OPT = Number(getOpt('--batch-tokens', backend === 'ollama' ? 2560 : 0)); // 默认按 GPU 档定;CPU-only 机器单批约 1~2 分钟,仍远在 180s 内,再慢由超时拆批兜底
const BATCH_TOKENS = Number.isFinite(BATCH_TOKENS_OPT) ? Math.max(0, Math.floor(BATCH_TOKENS_OPT)) : (backend === 'ollama' ? 2560 : 0);
const FORCE = args.includes('--force');
// CPU 线程上限(2026-11-14 用户定案:本地 transformers.js 嵌入默认"后台缓慢运行"不拉满 CPU):
//   默认取 config embedCpuThreads(≈核数/4,0=全核=旧行为);--cpu-threads 单次覆盖,仅 local 后端生效。
const EMBED_THREADS = Math.max(0, Number(getOpt('--cpu-threads', loadConfig().embedCpuThreads)) || 0);

if (!fs.existsSync(CHUNKS_PATH)) {
  console.error('未找到 data/chunks.jsonl,请先运行 node build.mjs');
  process.exit(1);
}
const chunksRaw = fs.readFileSync(CHUNKS_PATH, 'utf8');
const chunks = chunksRaw.split('\n').filter(Boolean).map(l => JSON.parse(l));
const curSig = md5(chunksRaw);
const meta = readVectorMeta(backend) || {};
console.log(`[info] 载入 ${chunks.length} 个块,后端 = ${backend},目录 = vectors/${backend}${FORCE ? '(--force 全量)' : ''}`);

/** 估算 token 数:中日韩字符≈1,其他≈1/4 */
function estTokens(s) {
  let cjk = 0;
  for (const ch of s) if (ch.charCodeAt(0) > 0x2e7f) cjk++;
  return cjk + Math.floor((s.length - cjk) / 4);
}
// 块最长约 120 行。2048 能装下整块,且低于 jina 上下文和 Ollama num_ctx。两条路径用同一个上限。
// ⚠️ 这是「估算」token,不等于模型真实 token(2026-12-05 线上实测 1651 块:真实 ≈ 估算 × 1.9,估均 800 / 真均 1500;
// 22% 的块真实 > 2048,最大 4095 已顶到当时 OLLAMA_NUM_CTX=4096 的上限;2026-12-05 因此上调到 8192)。两条结论因此成立:
//   ① OLLAMA_NUM_CTX 不能往下调:降到 2048 = 截断两成多块的尾部,而算力并不减少(Ollama 逐条推理,算力只随真实 token 数变,与 ctx 无关);
//   ② 本预算减半只省约 17% 的估算 token(要截断 22.6% 的块),不是数量级的提速手段,索引瘦身应走 skipDirs。
const EMBED_TOKEN_BUDGET = 2048;
function trimToBudget(text, budget = EMBED_TOKEN_BUDGET) {
  const lines = text.split('\n');
  const out = [];
  let used = 0;
  for (const ln of lines) {
    const cost = estTokens(ln) + 1;
    if (used + cost > budget && out.length) break;
    out.push(ln);
    used += cost;
  }
  return out.join('\n');
}

/** 按 token 预算组批(2026-12-05,纯函数):沿入参顺序贪心装箱——批内条数 ≤ maxItems、估算 token 之和 ≤ maxTokens
 *  (0 = 不限);单条自身超预算的自成一批(由超时拆批兜底,这一层不丢数据)。返回「下标数组的数组」,原序覆盖全部入参。 */
function planEmbedBatches(costs, { maxItems = BATCH, maxTokens = BATCH_TOKENS } = {}) {
  const plan = [];
  const limitItems = Math.max(1, Math.floor(Number(maxItems)) || 1);
  const limitTokens = Math.max(0, Math.floor(Number(maxTokens)) || 0);
  let cur = [];
  let used = 0;
  (costs || []).forEach((cost, i) => {
    const c = Math.max(0, Number(cost) || 0);
    if (cur.length && (cur.length >= limitItems || (limitTokens > 0 && used + c > limitTokens))) {
      plan.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(i);
    used += c;
  });
  if (cur.length) plan.push(cur);
  return plan;
}

// ---------- 新鲜度短路:签名一致且向量文件在且模型未变,直接返回 ----------
// 生效模型名只认 config.mjs,不接受命令行覆盖
const effModel = wantEmbedModel().model;
if (!FORCE && meta.signature === curSig && fs.existsSync(EMB_PATH) && meta.model === effModel) {
  if (!fs.existsSync(PAIRED_PATH)) fs.copyFileSync(CHUNKS_PATH, PAIRED_PATH); // 首次建立配对快照
  // 20261204-S4-N2(2026-12-20 T1):旧短路不校验 paired/字节数,损坏向量库(emb 截断/paired 缺失)会反复 exit 0 不自愈;
  // 复用 vectorStoreNeedsEmbed 的完整性结论(dim 正整数/paired 非空/pairedN*dim*4==emb 字节),不自洽→不短路走重建。
  const integ = vectorStoreNeedsEmbed(backend, effModel);
  if (integ.need) {
    console.error(`[warn] 向量库完整性校验未过(${integ.reason || 'unknown'})→ 不短路,走重建`);
  } else {
    // 刷新保鲜时间戳(20261127 修 P1 S11-F1):写独立 checkedAt,**不动 builtAt**——builtAt 本义=向量构建时间,
    // 旧实现每次短路都刷它,上层据 builtAt 判"新鲜"而语料可能陈旧=假新鲜信号(auto.mjs 非 git 24h 判定改读 checkedAt)。
    writeVectorMeta(backend, { ...meta, checkedAt: new Date().toISOString() });
    console.log('[ok] 向量索引已是最新,无需嵌入(已刷新保鲜时间戳)');
    process.exit(0);
  }
}

// ---------- 单实例守卫:已有嵌入进程在跑则直接退出(auto 后台分离场景防重) ----------
// S4-F1(2026-11-11 夜审):旧"读-查-直写"两步非原子,与 --build-vectors 的 wx 锁交叉互拆 → 双嵌入竞跑。
// 统一走 takeJsonLock(wx-first + 陈旧接管,2026-11-10 修的原语;写 {pid,ts} 与 embedBusy 读形一致),持有至退出。
{
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(PIDFILE, 'utf8')); } catch { /* 无锁或损坏 */ }
  if (!takeJsonLock(PIDFILE)) {
    console.log(`[warn] 已有嵌入进程在运行(pid ${Number(prev?.pid) || '?'},ts ${Number(prev?.ts) || '?'}),本次退出`);
    process.exit(3); // S4-3(20261119 夜审):锁忙退出码与「已是最新」(0)区分,查退出码的编排不再把没嵌当成功;消费方 auto/tray 均 fire-and-forget 不分支退出码
  }
  if (prev && Number.isFinite(Number(prev.pid)) && !pidAlive(Number(prev.pid))) {
    console.log(`[info] 接管过期嵌入锁(原 pid ${prev.pid} 已不在)`);
  }
  process.on('exit', () => { releaseJsonLock(PIDFILE); });
}

// ---------- 复用表:旧配对快照 × 旧向量,md5(块文本) → 向量 ----------
function buildReuse(expectedDim = null, expectedModel = null) { // S4-F1(20261118):expectedDim 传入当前嵌入 dim,旧代际不符拒复用
  try {
    if (!fs.existsSync(PAIRED_PATH) || !fs.existsSync(EMB_PATH)) return null;
    // S4-N1(2026-12-20):复用资格同时绑定旧 meta 的模型指纹——同维换嵌入模型(如 ollama 1024 维换另一个模型)
    // 旧向量空间与新模型不可比,按文本 md5 复用会把旧向量贴上新模型 meta。meta.model 缺失/不一致一律不复用。
    if (expectedModel != null && meta.model !== expectedModel) return null;
    const paired = fs.readFileSync(PAIRED_PATH, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    const buf = fs.readFileSync(EMB_PATH);
    const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4);
    if (!paired.length || f32.length % paired.length !== 0) return null;
    const dimOld = f32.length / paired.length;
    if (expectedDim != null && dimOld !== expectedDim) return null; // S4-F1:代际不符拒复用(防 NaN/余弦错位)
    const map = new Map();
    for (let i = 0; i < paired.length; i++) map.set(md5(paired[i].t), f32.subarray(i * dimOld, (i + 1) * dimOld));
    return { map, dimOld };
  } catch { return null; }
}

// ---------- 后端工厂:统一返回 { model, dim, embed(texts[]) => 向量行 } ----------
const OLLAMA_BASE = loadConfig().ollamaBase;
const OLLAMA_MODEL = loadConfig().models.embedding;

// 超时识别(2026-12-05 拆批):精确枚举在前——AbortSignal.timeout 的 TimeoutError、undici 超时码,不依赖报错措辞;
// 报错文本含 timeout/timed out 兜底在后——服务端把超时报成 HTTP 5xx 时也认得出。
// UND_ERR_SOCKET 不是超时,但「对端中途断开」在嵌入路径上多见于大批次把 Ollama 挤爆,同样按体积嫌疑处理。
function isEmbedTimeout(e) {
  if (!e) return false;
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  const code = String(e.cause?.code || e.code || '');
  if (/TIMEOUT|ETIMEDOUT|UND_ERR_SOCKET/.test(code)) return true;
  const c = e.cause || {};
  return /timeout|timed out/i.test(`${e.name || ''} ${e.message || ''} ${c.code || ''} ${c.cause?.code || ''} ${c.message || ''}`);
}

// 单次请求 + 重试梯。韧性(2026-11-10):显式 180s 请求超时(替代 undici 300s 默认,且失败可重试而非整进程崩溃);
// 5 次重试、指数回退——显存挤占/队列卡顿的瞬时 stall、5xx/拒连这类瞬时故障靠同尺寸重试恢复。
async function ollamaEmbedOnce(texts) {
  let lastErr;
  for (let retry = 0; retry < 5; retry++) {
    try {
      const resp = await fetch(`${OLLAMA_BASE}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: OLLAMA_MODEL, input: texts, options: { num_ctx: OLLAMA_NUM_CTX, ...gpuOptions() }, keep_alive: OLLAMA_KEEP_ALIVE }),
        signal: AbortSignal.timeout(180_000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
      const j = await resp.json();
      if (!j.embeddings?.length) throw new Error('响应缺少 embeddings 字段');
      return j.embeddings;
    } catch (e) {
      lastErr = e;
      if (retry === 4) break;
      // 超时不原地重试(2026-12-05):同批重试批次不变,慢 GPU 上必然再超时,立即跳出交给外层对半拆批
      if (isEmbedTimeout(e)) break;
      const wait = [5_000, 15_000, 45_000, 90_000][retry];
      console.log(`[warn] ollama embed 失败(${String(e && e.cause && e.cause.code || e.message).slice(0, 80)}),${wait / 1000}s 后重试 ${retry + 1}/4(批次 ${texts.length} 条)`);
      await new Promise(r => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

// 自适应批上限(2026-12-05):本进程内一旦有批超时被拆,后续批直接按拆后的尺寸发,不再每批先赔一次 180s。
// 只降不升:GPU 后半程变快只是批次偏小(略慢),不会再超时;下一轮嵌入是新进程,自动回到默认 batch。
let ollamaBatchCap = BATCH;
const ollamaBatchStep = () => Math.max(1, Math.min(BATCH, ollamaBatchCap));

// 对半拆批(2026-12-05 慢 GPU 止血):超时类失败把当前批对半拆成两个子批递归重试,保证每批都能在 180s 内返回;
// 子批只剩 1 条仍失败=真失败(模型/服务问题,不是批太大),直接抛出。两个子批按原序拼接,返回行与入参一一对应
// (主循环有 rowsPart.length !== idxs.length 硬校验)。维度探针与批循环都调本函数,拆批单点生效。
// 非超时类失败(拒连、HTTP 4xx/5xx 等)不拆:与批大小无关,拆了只会把一次失败拖成一串,重试梯走完原样抛出。
async function ollamaEmbed(texts) {
  try {
    return await ollamaEmbedOnce(texts);
  } catch (e) {
    if (texts.length <= 1 || !isEmbedTimeout(e)) throw e;
    const mid = Math.ceil(texts.length / 2);
    ollamaBatchCap = Math.min(ollamaBatchCap, mid);
    console.log(`[warn] ollama embed 批次 ${texts.length} 条超时类失败(${String(e && e.cause && e.cause.code || e.message).slice(0, 80)}),对半拆成 ${mid}+${texts.length - mid} 重试`);
    const head = await ollamaEmbed(texts.slice(0, mid));
    const tail = await ollamaEmbed(texts.slice(mid));
    return head.concat(tail);
  }
}

async function makeEmbedder() {
  if (backend === 'ollama') {
    const g = await ensureOllama({ base: OLLAMA_BASE, onInfo: console.log });
    if (!g.up) {
      console.error(`[err] Ollama 嵌入路径不可用(${OLLAMA_BASE},不自动拉起服务,也不改换 local)。本次嵌入失败,检索降级 bm25。切换路径请运行: node init.mjs --model-in local`);
      process.exit(1);
    }
    // keep 名单含决策模型:re-embed 期间不卸它(否则每次重建向量都把判定模型踢出显存,下一轮判定重载 ~1s)
    const decModel = decisionLocalWanted() ? loadConfig().models.decision : null;
    await releaseReplacedOllamaModels([OLLAMA_MODEL, loadConfig().models.reranker, decModel], console.log);
    await ensureModelPlacement([OLLAMA_MODEL], console.log); // 先同步驻留位置,探测请求才会按目标模式加载
    const probe = await ollamaEmbed(['dimension probe']);
    const dim = probe[0].length;
    console.log(`[info] Ollama ${OLLAMA_MODEL} @ ${OLLAMA_BASE},dim=${dim},batch=${BATCH},batchTokens=${BATCH_TOKENS || '不限'} | [gpu] ${resolveGpuMode().reason}`);
    return {
      model: OLLAMA_MODEL, dim,
      async embed(texts) {
        const rows = [];
        for (let off = 0; off < texts.length;) {
          // 步长取自适应批上限(前面有批超时被拆过就按更小步长发);按实际切片长度推进,保证行与入参一一对应
          const slice = texts.slice(off, off + ollamaBatchStep());
          // qwen3-embedding 文档侧不加指令前缀,直接嵌入原文
          rows.push(...await ollamaEmbed(slice.map(t => trimToBudget(t))));
          off += slice.length;
          console.log(`[progress] 嵌入 ${off}/${texts.length}`);
        }
        return rows;
      },
    };
  }
  if (backend === 'local') {
    const MODEL_ID = loadConfig().models.localEmbedding;
    // 先拉常驻再选加载方式(2026-12-07 修「切换模式后常驻空档」):切模式会停掉旧常驻,而新常驻此前要等
    // 「嵌入跑完」或「下次检索」才被拉起——嵌入期间面板三灯全黄。现在嵌入启动时顺带拉起(最多等 90s),
    // 成功即走下方复用分支,全程只有常驻里一份模型;超时/失败照旧退回本进程加载,嵌入不因此失败。
    // 并发安全:ensureLocalResident 自带「正在拉起」锁,与预热脚本同时拉也不会起两个常驻。
    await ensureLocalResident((m) => console.log(`[info] ${m}`), { waitMs: 90_000 });
    const hostedProbe = await residentEmbed(['dim probe']);
    if (hostedProbe?.[0]?.length) {
      const dim = hostedProbe[0].length;
      console.log(`[info] local 嵌入复用常驻进程 ${MODEL_ID},dim=${dim},batch=${BATCH}`);
      return {
        model: MODEL_ID, dim,
        async embed(texts) {
          const rows = [];
          for (let b = 0; b * BATCH < texts.length; b++) {
            const slice = texts.slice(b * BATCH, (b + 1) * BATCH).map(t => trimToBudget(t));
            // S14-F2(20261122):批嵌入必须给显式预算——慢机(≈1s/块)16 块 slice 必超 10s 默认(该默认动机=L2 票/单条查询)
            // →首批即死零进展,冷却重跑无限空转;120s 与单批最长耗时同量级,查询路径 10s 默认不动
            const part = await residentEmbed(slice, 120_000);
            if (!part) throw new Error('local 常驻进程中断');
            rows.push(...part);
            console.log(`[progress] 嵌入 ${Math.min((b + 1) * BATCH, texts.length)}/${texts.length}`);
          }
          return rows;
        },
      };
    }
    const { env, pipeline } = await (await import('./transformersLoader.mjs')).loadTransformers();
    env.cacheDir = HF_CACHE_DIR;
    env.allowLocalModels = true; // 2026-11-19 修(测试机同步报错):packed 布局权重已由向导/托盘下载到 hf-cache,
    // 允许本地命中,离线/受限网络不再强制远端解析;transformers 自行下载时仍会落同一 cacheDir。
    // 常驻进程不在时才在本进程加载。jina 不需要输入前缀,也不访问 Ollama
    console.log(`[info] local 常驻进程不可用,改为本进程加载 ${MODEL_ID},threads=${EMBED_THREADS || '全核'}`);
    const sopt = EMBED_THREADS > 0 ? { session_options: { intraOpNumThreads: EMBED_THREADS, interOpNumThreads: 1 } } : {};
    // 2026-11-19 修(测试机同步报错):加载前核嵌入权重完整——不完整给明确指引(托盘会自动补下载),
    // 不裸抛 transformers 下载异常;完整才进 pipeline(allowLocalModels=true 本地命中优先,受限网络不强制远端)。
    {
      // 完整性门=存在+字节数(20261120 测试机回归:双写竞态/懒下载中断留半截文件,存在性门放过→
      // onnx 原生崩 0xC0000005、探针误判静默死。期望字节单源 onnx-weights.json(S14-F3 20261120 夜:
      // 原三处字面量双写收敛;tray weightsOnline 字面量由 embedProbe.test 三方一致性门对账);
      // config* 无预置字节只查存在。
      const jinaBytes = onnxWeightsJson()['Xenova/jina-embeddings-v2-base-zh'] || {};
      const WFILES = [
        ...Object.entries(jinaBytes).map(([f, bytes]) => ({ f, bytes })),
        { f: 'config.json' },
        { f: 'tokenizer_config.json' },
      ];
      const miss = WFILES.filter(({ f, bytes }) => {
        let st; try { st = fs.statSync(path.join(HF_CACHE_DIR, MODEL_ID, f)); } catch { return true; }
        return bytes ? st.size !== bytes : false;
      });
      if (miss.length) {
        console.error(`[err] 嵌入权重未齐或不完整(${MODEL_ID}: ${miss.map((m) => m.f).join(', ')};目录 ${HF_CACHE_DIR})。`);
        console.error('      请等待托盘自动补权重完成(面板模型灯转绿),或重开安装向导重新下载;权重齐后再次「立即同步」。');
        console.error('      检索暂以 bm25 词法模式服务,不影响其他功能。');
        process.exit(1);
      }
    }
    let pipe;
    // onnx 崩溃隔离探针(20261120 测试机静默死亡修复):本进程 native 会话创建的原生级死亡(stderr 空)
    // 任何 try/catch 接不住 ⇒ 先在子进程创建一次会话:静默死=隔离回退 wasm EP(纯 wasm 不 dlopen 原生 .node);
    // 带错死=stderr 原样 surfaced 定罪;活=本进程照旧 native(零回归)。结论按 ort+node 版本缓存,稳态零开销。
    const onnxProbe = await import('./onnxProbe.mjs');
    let useWasm = false; // 20261120:原生崩⇒纯 wasm 后路(wasmEmbed 接管);'cpu' 不是出路——transformers v4 node 的 cpu EP 仍走 onnxruntime-node 原生库,该机必崩(干净文件复锤)
    const pKey = onnxProbe.probeKey();
    // 20261210-S14-N5:fail 结论(带原因)也在缓存里(TTL 30min)——residentProbe 先探 fail 落缓存后,
    // embed 批嵌免重跑探针,但批嵌语义是「fail 即退出」不能照旧当 native 用:action=fail 单独分支。
    const pCache = onnxProbe.readProbeCache(DATA_DIR, pKey);
    if (pCache && pCache.action === 'fail') {
      console.error(`[err] onnx native 探针 fail(缓存,TTL 内):${pCache.reason || '无原因留痕'}`);
      console.error('      本次嵌入失败,检索降级 bm25。不改换 Ollama 路径。');
      process.exit(1);
    }
    if (pCache) {
      if (pCache.action === 'wasm') { useWasm = true; console.log('[info] onnx 探针缓存:native 曾静默崩溃/超时 → 纯 wasm 后路(wasmEmbed 接管)'); }
      else console.log('[info] onnx 探针缓存:native 可用');
    } else {
      console.log('[info] onnx native 探针(子进程崩溃隔离,仅首跑,结论缓存)…');
      const pr = await onnxProbe.runOnnxProbe({ modelId: MODEL_ID, cacheDir: HF_CACHE_DIR, threads: EMBED_THREADS });
      const dec = onnxProbe.decideProbeOutcome(pr);
      if (dec.action === 'fail') {
        console.error(`[err] onnx native 探针失败:${dec.reason}`);
        console.error('      本次嵌入失败,检索降级 bm25。不改换 Ollama 路径。');
        process.exit(1);
      }
      if (dec.action === 'wasm') { useWasm = true; console.warn(`[warn] ${dec.reason}(回退纯 wasm 后路)`); }
      else console.log('[info] onnx native 探针通过');
      onnxProbe.writeProbeCache(DATA_DIR, pKey, dec.action);
    }
    if (useWasm) {
      // 纯 wasm 后路(20261120 测试机复锤:干净文件仍 0xC0000005 ⇒ onnxruntime-node 原生库在该机必崩,
      // 而 transformers v4 node 构建无可用 wasm 后端,cpu EP=同一原生库)。tokenizers+onnxruntime-web
      // 直推 model_quantized.onnx,零原生 .node,绕开 CPU 指令集/注入/驱动三变量。仅探针实证崩才走,原生优先不变。
      console.log('[info] 切换纯 wasm 后路(tokenizers+onnxruntime-web 直推,零原生 .node)…');
      try {
        const we = await (await import('./wasmEmbed.mjs')).createWasmEmbedder({ modelId: MODEL_ID, cacheDir: HF_CACHE_DIR, threads: EMBED_THREADS || 2 });
        console.log(`[info] 纯 wasm 后路就绪(dim=${we.dim})`);
        return { model: MODEL_ID, dim: we.dim, embed: we.embed };
      } catch (e) {
        console.error(`[err] 纯 wasm 后路就绪失败(${e.message})。本次嵌入失败,检索降级 bm25。不改换 Ollama 路径。`);
        process.exit(1);
      }
    }
    const failPipe = (e) => {
      console.error(`[err] local 嵌入模型拉起失败(${e.message},device=native)。本次嵌入失败,检索降级 bm25。不改换 Ollama 路径。`);
      console.error('      若为离线/受限网络:确认托盘权重灯为绿(权重已齐)后重试;仍失败请把本段报错与弹窗退出码反馈维护者。');
      process.exit(1);
    };
    console.log('[info] 创建 onnx session(device=native cpu)…');
    try {
      pipe = await pipeline('feature-extraction', MODEL_ID, { dtype: 'q8', ...sopt });
    } catch (e) {
      console.warn(`[warn] HuggingFace 下载失败(${e.message}),切换 hf-mirror.com 重试...`);
      env.remoteHost = 'https://hf-mirror.com';
      try { pipe = await pipeline('feature-extraction', MODEL_ID, { dtype: 'q8', ...sopt }); } catch (e2) { failPipe(e2); }
    }
    console.log('[info] session ok,dim 探针…');
    const probe = await pipe(['dim probe'], { pooling: 'mean', normalize: true });
    const dim = probe.tolist()[0].length;
    return {
      model: MODEL_ID, dim,
      async embed(texts) {
        const rows = [];
        for (let b = 0; b * BATCH < texts.length; b++) {
          const slice = texts.slice(b * BATCH, (b + 1) * BATCH).map(t => trimToBudget(t));
          const out = await pipe(slice, { pooling: 'mean', normalize: true });
          rows.push(...out.tolist());
          console.log(`[progress] 嵌入 ${Math.min((b + 1) * BATCH, texts.length)}/${texts.length}`);
        }
        return rows;
      },
    };
  }
  console.error(`[err] modelIn 只能是 ollama 或 local,当前为 ${backend}`);
  process.exit(1);
}

// ---------- 主流程:复用 → 差量嵌入 → 落盘 ----------
const t0 = Date.now();
const emb = await makeEmbedder();

let reuseMap = null;
const reuse = FORCE ? null : buildReuse(emb.dim, emb.model); // S4-F1:传入当前 dim;S4-N1(2026-12-20):同时绑定旧 meta.model,同维异模型不复用
if (reuse) {
  if (reuse.dimOld === emb.dim) reuseMap = reuse.map;
  else console.warn(`[warn] 旧向量维度 ${reuse.dimOld} ≠ 本次 ${emb.dim},改为全量嵌入`);
}

const vec = new Float32Array(chunks.length * emb.dim);
const misses = [];
const reusedRows = []; const reusedIdx = []; // 20261122 修复:复用行并入持久对组(见 flushPartial),重跑中断不再缩水持久水位
let hit = 0;
chunks.forEach((c, i) => {
  const v = reuseMap?.get(md5(c.t));
  if (v) { vec.set(v, i * emb.dim); hit++; reusedRows.push(v); reusedIdx.push(i); }
  else misses.push(i);
});
console.log(`[info] 增量:复用 ${hit} / 待嵌入 ${misses.length}(共 ${chunks.length})`);

// 面板实时进度文件(2026-11-21,仿决策向量 build-vectors.progress.json 其七模式):托盘快通道 5s 读一次,
// done=复用+已嵌(总体口径,增量场景不会假满);开头写一次 hit,面板取 max(meta.chunks, done) 不闪回。
// 完成后删除(meta 落盘即终值);中断删除(残留文件有 pid 门,死 pid 不被面板采纳,删只为不留脏)。
const PROGRESS_FILE = path.join(DATA_DIR, 'embed-progress.json');
const PROGRESS_WRITE_MS = 5_000;
let progressWrittenAt = 0;
const noteProgress = (done, force = false) => {
  const t = Date.now();
  if (!force && progressWrittenAt && t - progressWrittenAt < PROGRESS_WRITE_MS) return;
  progressWrittenAt = t;
  try { fs.writeFileSync(PROGRESS_FILE, JSON.stringify({ done, total: chunks.length, pid: process.pid })); } catch { /* 进度失败不影响嵌入 */ }
};
const clearProgress = () => { try { fs.unlinkSync(PROGRESS_FILE); } catch { /* 无文件忽略 */ } };

if (misses.length) {
  // 分批 + 部分落盘(2026-11-10):定期把已完成行原子写到正式路径——崩溃后 rerun 的复用表按
  // md5(块文本) 跳过已完成块只补剩余,不再从 0 重来;完成后的全量写仍在下方,部分文件只存在于中途。
  // 20261120-S4-F4 间隔 8→16(写放大);20261122 回调 16→4——托盘死线树杀实测每轮丢最多 255 块新算力,
  // 4 批(local=64/ollama=128 块)把单次中断损失压回一个数量级,写放大换持久水位只涨不缩,规模内可接受。
  // 20261122 修复:flush 覆盖写必须并入复用行(reusedRows/reusedIdx)——旧行为只写本 run 新嵌行,
  // 重跑中断会把已复用的持久水位挤掉(掉回幅度从「丢尾巴」放大成「丢整个此前持久层」)。
  // EMB/PAIRED 两 rename 非原子窗仍由 buildReuse 字节数校验+代际守卫兜底(杀进窗口=判 null 全量重嵌,fail-safe)。
  const doneRows = []; const doneIdx = [];
  // 落盘按行数(2026-12-05):原先「每 4 批」在批量变小后会把写盘放大数倍;改按新向量行数计,单次中断最多丢
  // FLUSH_EVERY_ROWS 行新算力(= 原 ollama 档 4 批×32 条的口径),与批大小解耦。
  const FLUSH_EVERY_ROWS = 128;
  let flushedRows = 0;
  noteProgress(hit, true); // 开头先落一次:条停在「复用已覆盖」水位,不先掉回旧 meta 值
  const flushPartial = () => {
    fs.mkdirSync(store.dir, { recursive: true });
    // 行序无关:buildReuse 按 md5(块文本) 配对,只要求 EMB 行 i ↔ PAIRED 行 i 平行
    const allRows = reusedRows.concat(doneRows);
    const allIdx = reusedIdx.concat(doneIdx);
    const parts = allRows.map((row) => Buffer.from(Float32Array.from(row).buffer, Float32Array.from(row).byteOffset, Float32Array.from(row).byteLength));
    // 20261218 修:两处落盘改走 atomicWriteFileSync——Windows 覆盖式 rename 偶发 EPERM/EBUSY(防病毒/索引器/并发读
    // 短暂占用目标)时有限退避重试吸收;裸 renameSync 一失败就留 EMB 新/PAIRED 旧错位,下次 buildReuse 判 null 全量重嵌。
    atomicWriteFileSync(EMB_PATH, Buffer.concat(parts));
    const pairedTxt = allIdx.map((i) => JSON.stringify(chunks[i])).join('\n') + '\n';
    atomicWriteFileSync(PAIRED_PATH, pairedTxt);
    flushedRows = doneRows.length;
    console.log(`[info] 部分进度已落盘(${doneRows.length}/${misses.length},崩溃可续)`);
  };
  // 批边界由 planEmbedBatches 给出(2026-12-05):条数上限 BATCH + token 预算 BATCH_TOKENS,不再按固定条数切;
  // local 后端 BATCH_TOKENS=0,仍是纯条数切批(行为不变)。
  const batchCosts = misses.map((i) => estTokens(trimToBudget(chunks[i].t)));
  const batches = planEmbedBatches(batchCosts);
  const totalCost = batchCosts.reduce((s, c) => s + c, 0);
  let doneCost = 0;
  const tEmbed = Date.now();
  try {
    for (let b = 0; b < batches.length; b++) {
      const idxs = batches[b].map((i) => misses[i]); // 块下标(与旧写法 misses.slice(...) 同口径)
      const cost = batches[b].reduce((s, i) => s + batchCosts[i], 0);
      const tb = Date.now();
      const rowsPart = await emb.embed(idxs.map(i => chunks[i].t));
      if (rowsPart.length !== idxs.length) { console.error(`[err] 嵌入返回 ${rowsPart.length} 行,期望 ${idxs.length}`); clearProgress(); process.exit(1); }
      rowsPart.forEach((row, k) => {
        assertEmbedRow(row, emb.dim);
        vec.set(row, idxs[k] * emb.dim);
        doneRows.push(row);
      });
      doneIdx.push(...idxs);
      doneCost += cost;
      const left = misses.length - doneRows.length;
      // 进度行:面板/状态句按「[progress] 嵌入 X/Y」取值(后缀可追加);后缀给本批规模与耗时、估算 token 均速、剩余预估
      const elapsedS = Math.max(1, (Date.now() - tEmbed) / 1000);
      const rate = doneCost / elapsedS; // 估算 token / 秒(真实 token ≈ 估算 × 1.9)
      const etaMin = rate > 0 ? Math.ceil((totalCost - doneCost) / rate / 60) : 0;
      console.log(`[progress] 嵌入 ${doneRows.length}/${misses.length} | 批 ${b + 1}/${batches.length}:${idxs.length} 条 ≈${cost} tok ${((Date.now() - tb) / 1000).toFixed(1)}s | 均速 ${Math.round(rate)} 估算tok/s,剩余约 ${etaMin} 分`);
      noteProgress(hit + doneRows.length);
      if (doneRows.length - flushedRows >= FLUSH_EVERY_ROWS && left > 0) flushPartial();
    }
  } catch (e) {
    clearProgress(); // 中断不留半截进度(残留也有死 pid 门,删除只为不积脏)
    console.error(`[err] 嵌入中断(${String(e?.message || e).slice(0, 200)}),释放锁;冷却结束后自动续嵌`);
    process.exit(1);
  }
}

fs.mkdirSync(store.dir, { recursive: true });
// tmp + fsync + 同盘 rename(atomicWriteFileSync):嵌入动辄几分钟,中途被 Ctrl+C 不能留下半截向量文件(下次读就是脏数据);
// 20261218 修:Windows 覆盖式 rename 偶发 EPERM/EBUSY 由原子写内有限退避重试吸收(旧裸 renameSync 一失败=EMB/PAIRED 错位全量重嵌)
atomicWriteFileSync(EMB_PATH, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength));
// 配对快照用**内存中的 chunks**(2026-11-11 修竞态):旧实现重读 CHUNKS_PATH 文件,若 chunks 在
// 嵌入期间被 build.mjs 重新生成(行数变化),EMB 行数与 PAIRED 行数错位 → 下次 buildReuse 判 null,复用全失效
atomicWriteFileSync(PAIRED_PATH, chunks.map((c) => JSON.stringify(c)).join('\n') + '\n'); // 配对快照原子替换(2026-11-10 二次审计 P1-3+M2 漏列):copyFileSync 中途断电=向量与快照错位,下次重嵌被固化
writeVectorMeta(backend, { model: emb.model, dim: emb.dim, backend, chunks: chunks.length, signature: curSig, builtAt: new Date().toISOString() });
clearProgress(); // meta 落盘=终值生效,删进度文件,面板条由 meta.chunks 收口(100%)
console.log(`[ok] 完成:复用 ${hit} + 新嵌入 ${misses.length} = ${chunks.length} × ${emb.dim} 维,耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s(模型仅处理 ${misses.length} 块)`);
if (backend === 'local') {
  const health = await ensureLocalResident(console.log);
  if (!health?.embedOk || !health?.rerankOk) console.warn('[warn] 嵌入已完成,local 常驻进程未就绪');
}

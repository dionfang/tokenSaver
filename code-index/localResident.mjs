/**
 * local 路径的常驻进程:把 jina 嵌入和 bge 精排留在这个进程里。
 * warm.mjs 拉起后自己会退出;检索和嵌入连 127.0.0.1,避免每次重新加载。
 * 空闲时限读 config.mjs 的 OLLAMA_KEEP_ALIVE(默认 24h);Ollama 服务自身 keep_alive 默认仍为 2h。模型名只认 config.mjs。
 * 直接运行即当服务;被 import 时只提供客户端。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, HF_CACHE_DIR, loadConfig, OLLAMA_KEEP_ALIVE, decisionLocalWanted, RESIDENT_PORT, PACKED_INSTALL, SANDBOX } from './config.mjs';
import { loadLocalReranker, scorePair } from './localRerank.mjs'; // loadLocalRerankerSafe 内部也用(动态 import 防 wasm 机提前触原生)
import { pidAlive, spawnLogged, findNodeScriptProcesses } from './proc.mjs';
import { createShutdownGuard, SHUTDOWN_AUTH_TOKEN, SHUTDOWN_TOKEN_HEADER, readShutdownToken } from './shutdownToken.mjs'; // 控制通道鉴权单源(2026-12-04 S1-N1)

const here = path.dirname(fileURLToPath(import.meta.url));
const STATE_PATH = path.join(DATA_DIR, '.local-resident.json');
const LOCK_PATH = path.join(DATA_DIR, '.local-resident.lock');
const LOG_PATH = path.join(DATA_DIR, 'local-resident.log');
// 固定端口(方向 B,2026-11-24 拍板):常驻嵌入对外的稳定门牌,外部记忆工具(Memorix 等)直连
// http://127.0.0.1:8118/v1/embeddings;被占回落 listen(0)(见服务尾部 listenFallbackTried 链)。
// 8117=路由代理专用,勿混用;对内消费方走状态文件发现,固定/随机均兼容。
export const RESIDENT_FIXED_PORT = RESIDENT_PORT; // 单源:config.portsFor(CLI 8118 / 客户端 8120)
const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

function keepAliveMs(text) {
  const m = /^(\d+)(h|m|s)$/.exec(String(text || ''));
  if (!m) return 2 * 60 * 60 * 1000;
  const n = Number(m[1]);
  if (m[2] === 'h') return n * 60 * 60 * 1000;
  if (m[2] === 'm') return n * 60 * 1000;
  return n * 1000;
}

/**
 * OpenAI 嵌入方言响应体(方向 B,2026-11-24 拍板):/v1/embeddings 的纯函数核心,导出供单测直测真代码。
 * 入参 body=已解析的请求体(OpenAI 形),pipe=嵌入管线(与 /embed 同一个);返回 {status, payload}。
 * 契约:input 收 string 或 string[];1..64 条(与 /embed 同上限);embedding 顺序=输入顺序;model 原样回显;
 * encoding_format 非 float 宽容忽略(只回 float)。刻意不实现 /api/version(见路由注释)。
 */
export async function openaiEmbeddingsResponse(body, pipe) {
  const input = body?.input;
  // 空字符串=无内容,与空数组同判 400(空串不该产生一条"向量全由 padding 决定"的嵌入)
  // S14-N2(20261127):数组元素逐项校验——旧实现统一 String(t),['ok',''] / [null] / [{}] 都变成
  // 合法字符串并返回 200 与向量,等于把非法成员静默嵌入。标量路径保持既有空串 400 语义。
  let texts = null;
  if (typeof input === 'string') texts = input.trim() ? [input] : null;
  else if (Array.isArray(input)) {
    if (!input.every((t) => typeof t === 'string' && t.trim())) return { status: 400, payload: { error: 'input 数组成员须为非空字符串' } };
    texts = input;
  }
  if (!texts?.length || texts.length > 64) return { status: 400, payload: { error: 'input 须为字符串或 1..64 条数组' } };
  const out = await pipe(texts, { pooling: 'mean', normalize: true });
  const data = out.tolist().map((embedding, index) => ({ object: 'embedding', index, embedding }));
  return { status: 200, payload: { object: 'list', model: String(body?.model || ''), data, usage: { prompt_tokens: 0, total_tokens: 0 } } };
}

function readStateFile() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch { return null; }
}

function modelsMatch(state) {
  // S2-N4(20261130 夜审 P2):本函数是**客户端热路径**(residentHealth/postJson 被 residentEmbed/
  // residentScorePairs/residentDecide 共用,再上溯 modelStatus/status/auto SessionStart/search/embed)。
  // 旧实现裸 loadConfig() ⇒ 坏 config(手改半截/磁盘撕行)时 process.exit(1) 让整个调用进程死亡,
  // 与「判定热路径禁 process.exit」(S12-C13)冲突。改 soft:坏 config 视为「模型不匹配」⇒
  // 调用方自然走重拉/弃权路径(fail-open),不再进程级猝死。
  // 家族史:20261119-2-S1-F1 / 20261120-S1-F1 / 20261120-S14-F1 已修同型,本条是漏网兄弟。
  const c = loadConfig({ soft: true });
  if (c._configError) return false;
  const cfg = c.models;
  // decision 也参与比对(2026-11-08):旧版本状态文件缺该键即视为不匹配 → 换新常驻加载 /decision;
  // decisionLocalWanted=false(开关关/显式远程)时 wanted=null,写到状态文件也是 null,同口径比对
  return state?.embedding === cfg.localEmbedding && state?.reranker === cfg.localReranker
    && state?.decision === (decisionLocalWanted() ? cfg.localDecision : null);
}

async function readBody(req, limit = 32 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(json) });
  res.end(json);
}

/** local 精排(bge-reranker):native 会话。wasm 后路暂无精排实现(2026-11-29),调用方按
 *  shouldUseWasm 优雅降级跳过,不在本函数内二次判定。 */
export async function loadLocalRerankerSafe(modelId, onWarn = console.error) {
  const { shouldUseWasm } = await import('./residentProbe.mjs');
  const verdict = await shouldUseWasm({ modelId, cacheDir: HF_CACHE_DIR });
  if (verdict.useWasm) {
    onWarn(`[warn] onnx 探针判定 wasm(${verdict.reason})→ 本机原生不可用,精排降级跳过(检索无精排,不阻断)`);
    return null;
  }
  const { loadLocalReranker } = await import('./localRerank.mjs');
  return loadLocalReranker(modelId, onWarn);
}

async function loadEmbedder(modelId) {
  // 探针判定单源(2026-11-29 接线缺口修复):action=wasm ⇒ 本进程绝不触碰 onnxruntime-node
  // 原生 .node(embed.mjs 早已消费该缓存,常驻此前没读——原生必崩机上常驻进程静默死亡)。
  const { shouldUseWasm } = await import('./residentProbe.mjs');
  const verdict = await shouldUseWasm({ modelId, cacheDir: HF_CACHE_DIR });
  if (verdict.useWasm) {
    console.error(`[info] onnx 探针判定 wasm(${verdict.reason})→ 嵌入走纯 wasm 后路(wasmEmbed)`);
    const we = await (await import('./wasmEmbed.mjs')).createWasmEmbedder({ modelId, cacheDir: HF_CACHE_DIR, threads: Math.max(1, Number(loadConfig().embedCpuThreads) || 2) });
    return async (texts, opts) => ({ tolist: async () => we.embed(texts) }); // 与 pipeline 返回物同形(pipe(texts,{pooling})→.tolist())
  }
  // 探针判定单源(2026-11-29 接线缺口修复):action=wasm ⇒ 本进程绝不触碰 onnxruntime-node
  // 原生 .node(embed.mjs 早已消费该缓存,常驻此前没读——原生必崩机上常驻进程静默死亡)。
  const { env, pipeline } = await (await import('./transformersLoader.mjs')).loadTransformers();
  env.cacheDir = HF_CACHE_DIR;
  env.allowLocalModels = true; // S4-F2(20261120 夜):与 2026-11-19 embed 修同口径统一——本地 cacheDir 命中优先,离线/受限网络不强制远端解析
  // CPU 线程上限(2026-11-14 用户定案):常驻会话同时承接 embed.mjs 的批量复用路径——批量在此跑时
  // 不允许拉满 CPU;查询单条本就轻,限线程无感。0=全核(旧行为)。
  const cap = Math.max(0, Number(loadConfig().embedCpuThreads) || 0);
  const sopt = cap > 0 ? { session_options: { intraOpNumThreads: cap, interOpNumThreads: 1 } } : {};
  console.error(`[info] 嵌入模型会话 threads=${cap || '全核'}`);
  try {
    return await pipeline('feature-extraction', modelId, { dtype: 'q8', ...sopt });
  } catch (e) {
    console.error(`[warn] HuggingFace 下载失败(${e.message}),切换 hf-mirror.com 重试...`);
    env.remoteHost = 'https://hf-mirror.com';
    return pipeline('feature-extraction', modelId, { dtype: 'q8', ...sopt });
  }
}

/** local 决策模型(2026-11-09 切换定档):Strands-Decider-2B ONNX 指针头(q4f16 默认档)。
 *  分词与 offsets 走官方 tokenizers Rust binding(与 Python 官方栈同一 crate,逐 token 一致,
 *  见 test/strands-align.test.mjs 金标准对照);前向走 onnxruntime-node 直跑图
 *  (input_ids+attention_mask+answer_pos+option_pos → logits)。
 *  modelSpec = 'strands:<hf-cache 目录名>[:档位]'(档位缺省 q4f16,可选 q8);旧 Decision-2.0-Eos 已删(零兼容)。
 *  档位对照(同批 60 条):q4f16 73.3%/1.77s/1.04GB vs q8 70.0%/3.76s/1.72GB——q4f16 全面胜出。 */
export async function loadLocalDecision(modelSpec) {
  // 探针判定(2026-11-29):wasm 机上 onnxruntime-node 必崩 ⇒ 决策优雅降级(决策票弃权,fail-open),
  // 而非进程静默死亡。native 机零变化。
  const { shouldUseWasm } = await import('./residentProbe.mjs');
  const verdict = await shouldUseWasm({});
  if (verdict.useWasm) {
    throw new Error(`onnx 探针判定 wasm(${verdict.reason})→ 本机原生不可用,本地决策模型降级跳过(决策票弃权 fail-open)`);
  }
  // 探针判定(2026-11-29):wasm 机上 onnxruntime-node 必崩 ⇒ 决策优雅降级(决策票弃权,fail-open),
  // 而非进程静默死亡。native 机零变化。

  const m = /^strands:([^:]+)(?::(q4f16|q8|quantized))?$/.exec(String(modelSpec || ''));
  if (!m) throw new Error(`localDecision 暂只支持 strands:<目录>[:档位](收到 ${modelSpec})`);
  const dir = path.join(HF_CACHE_DIR, m[1]);
  const quant = m[2] === 'q8' ? 'quantized' : (m[2] || 'q4f16');
  const onnxPath = path.join(dir, quant === 'quantized' ? 'model_quantized.onnx' : `model_${quant}.onnx`);
  if (!fs.existsSync(onnxPath)) throw new Error(`strands 权重缺失: ${onnxPath}(应位于 code-index/hf-cache/${m[1]}/)`);
  const { loadStrandsTokenizer, STRANDS_CHOICE_TEMPERATURE } = await import('./strandsAlign.mjs');
  const ort = (await import('onnxruntime-node')).default;
  const t0 = Date.now();
  const session = await ort.InferenceSession.create(onnxPath);
  const tokenizer = loadStrandsTokenizer(dir);
  console.error(`[info] strands ONNX ${quant} 会话就绪 ${((Date.now() - t0) / 1000).toFixed(1)}s(${m[1]},input=${session.inputNames.join(',')})`);
  return { tokenizer, session, ort, temperature: STRANDS_CHOICE_TEMPERATURE, backend: `strands-onnx-${quant}` };
}

/** Strands 指针头前向打分:返回 {keys,scores,probabilities}(logits 先除 choice 温度再 softmax,和为 1)。 */
export async function decisionScorePairs(decision, { context, question, options }) {
  const { renderStrandsChoice } = await import('./strandsAlign.mjs');
  const rq = renderStrandsChoice({ state: context, instructions: question, options });
  const { ids, optionPos, answerPos } = await decision.tokenizer.encodePrompt(rq, 4096);
  const L = ids.length;
  const K = optionPos.length;
  const feeds = {
    input_ids: new decision.ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, L]),
    attention_mask: new decision.ort.Tensor('int64', BigInt64Array.from(new Array(L).fill(1), BigInt), [1, L]),
    answer_pos: new decision.ort.Tensor('int64', BigInt64Array.from([answerPos], BigInt), [1]),
    option_pos: new decision.ort.Tensor('int64', BigInt64Array.from(optionPos, BigInt), [1, K]),
  };
  const out = await decision.session.run(feeds);
  const t = out[decision.session.outputNames[0]];
  const raw = Array.from(t.data, Number).slice(0, K).map((v) => v / decision.temperature);
  const mx = Math.max(...raw);
  const exps = raw.map((v) => Math.exp(v - mx));
  const sum = exps.reduce((a, b) => a + b, 0);
  return { keys: rq.keys, scores: raw, probabilities: exps.map((v) => v / sum) };
}

async function fetchHealth(state, ms) {
  const resp = await fetch(`http://127.0.0.1:${state.port}/health`, { signal: AbortSignal.timeout(ms) });
  if (!resp.ok) return null;
  return resp.json();
}

async function waitReady(ms, childPid = 0) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (childPid && !pidAlive(childPid)) return null;
    const state = readStateFile();
    if (state && !pidAlive(state.pid)) return null;
    if (state?.port && modelsMatch(state)) {
      try {
        const health = await fetchHealth(state, 1500);
        if (health?.ready) return health;
      } catch { /* 还在加载 */ }
    }
    await new Promise(r => setTimeout(r, 400));
  }
  return null;
}

function claimStart() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    const fd = fs.openSync(LOCK_PATH, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    fs.closeSync(fd);
    return true;
  } catch {
    try {
      const cur = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
      if (!pidAlive(cur.pid) || Date.now() - cur.ts > 200000) {
        fs.unlinkSync(LOCK_PATH);
        return claimStart();
      }
    } catch { /* 锁文件不可读时让对方继续等 */ }
    return false;
  }
}

function releaseStart() {
  try { fs.unlinkSync(LOCK_PATH); } catch { /* 锁已不在 */ }
}

export async function stopLocalResident() {
  const state = readStateFile();
  if (state?.port && pidAlive(state.pid)) {
    try {
      // 2026-12-04 S1-N1:新实例要求令牌头;取不到令牌就不发(服务端 403),退到下面按 pid 结束(fail-closed 不退回无鉴权)
      const token = readShutdownToken(state.port);
      await fetch(`http://127.0.0.1:${state.port}/shutdown`, {
        method: 'POST',
        headers: token ? { [SHUTDOWN_TOKEN_HEADER]: token } : {},
        signal: AbortSignal.timeout(1500),
      });
    } catch { /* 下面再按 pid 结束 */ }
    await new Promise(r => setTimeout(r, 300));
    if (pidAlive(state.pid)) {
      try { process.kill(state.pid); } catch { /* 已退出 */ }
    }
  } else {
    // 状态 pid 死了/缺状态文件但可能有活进程(2026-12-08 修):昨晚实锤——启动器 pid(20924)与真正监听
    // 端口的真身(10856)对不上,状态 pid 死后旧实现只删状态文件,真身留在端口上白占 ~1.7GB。
    // 现按「本模块目录下的 localResident.mjs」枚举兜底杀(排除本进程自己),失败静默(fail-open)。
    try {
      const found = findNodeScriptProcesses({ scriptNames: ['localResident.mjs'], moduleDir: here });
      for (const p of found) {
        if (p.pid === process.pid) continue;
        try { process.kill(p.pid); } catch { /* 已退出 */ }
      }
    } catch { /* 枚举失败:保持旧行为(fail-open) */ }
  }
  try { fs.unlinkSync(STATE_PATH); } catch { /* 没有状态文件 */ }
}

function startDetached() {
  // 测试闸门(2026-12-07,测试卫生教训:链上套件曾无声拉起真实常驻进程各 ~1.7GB):
  // 沙盒环境默认拒绝拉起;需真实拉起的测试/脚本必须显式授权(=CODE_INDEX_ALLOW_RESIDENT_START=1)。
  // 沙盒外(生产/CLI/嵌入脚本)不受影响。
  if (residentStartForbidden()) {
    throw new Error('测试沙盒未授权拉起常驻(CODE_INDEX_ALLOW_RESIDENT_START=1 才可拉)');
  }
  try { return spawnLogged(path.join(here, 'localResident.mjs'), LOG_PATH, here).pid; }
  catch (e) { console.error(`[warn] localResident 拉起失败:${e && e.message ? e.message : e}`); throw e; } // S7-9:拉起失败补告警
}

/** 测试闸门判定(纯函数,供单测):沙盒环境且未显式授权拉起 → true(禁止)。生产环境恒 false。 */
export function residentStartForbidden(env = process.env, sandboxFlag = SANDBOX) {
  if (!sandboxFlag) return false; // 非沙盒(生产/CLI/嵌入)不拦
  return String(env.CODE_INDEX_ALLOW_RESIDENT_START || '').trim() !== '1';
}

/** 保证与当前 config 模型一致的常驻进程在跑。返回 /health;超时或失败为 null。
 *  retryDecision(2026-11-08,预热路径专用):常驻匹配但决策模型未就绪时,停旧拉新重试一次
 *  (决策模型只在常驻启动时加载,不重启就永远弃权);嵌入/精排正常时仅 warm 传 true,其余调用方默认不打断。
 *  waitMs(2026-12-07):等待就绪上限,默认 180000(原行为不变);嵌入脚本传较短值,常驻拉不起时尽快
 *  退回本进程加载,不让批量嵌入在启动阶段干等。 */
export async function ensureLocalResident(onInfo = () => {}, { retryDecision = false, waitMs = 180000 } = {}) {
  const state = readStateFile();
  if (state && pidAlive(state.pid) && modelsMatch(state)) {
    const health = await waitReady(180000);
    if (health?.ready) {
      // decisionLocalWanted=false(开关关/显式远程)时 decisionOk 恒 false 属预期,不算需要重拉
      if (retryDecision && decisionLocalWanted() && health.decisionOk !== true) {
        onInfo('[info] local 常驻决策模型未就绪,将重启常驻重拉');
        await stopLocalResident();
      } else {
        return health;
      }
    } else {
      onInfo('[warn] local 常驻进程无响应,将重新拉起');
      await stopLocalResident();
    }
  } else if (state && pidAlive(state.pid)) {
    onInfo('[info] local 常驻进程的模型与配置不一致,将重新拉起');
    await stopLocalResident();
  } else if (state) {
    try { fs.unlinkSync(STATE_PATH); } catch { /* 残留状态 */ }
  }
  if (!claimStart()) {
    onInfo('[info] 另一个预热正在拉起 local 常驻进程');
    return waitReady(180000);
  }
  try {
    const pid = startDetached();
    onInfo(`[info] 已分离 local 常驻进程(pid ${pid}),模型留在该进程供后续检索复用。日志 data/local-resident.log`);
    const health = await waitReady(waitMs, pid);
    if (!health?.ready) onInfo('[fail] local 常驻进程在时限内没有完成加载');
    return health;
  } catch (e) {
    // 拉起失败走契约(2026-12-07 闸门落地时补):「超时或失败为 null,不抛不挂」——含测试闸门的拒绝,
    // 也含 spawn 环境级失败;调用方(warm/modelStatus/embed)本就按 null 判失败,不新增崩溃面。
    if (e && /未授权拉起常驻/.test(String(e.message))) onInfo(`[info] ${e.message}`);
    return null;
  } finally {
    releaseStart();
  }
}

async function postJson(pathname, body, ms = 600000) {
  const state = readStateFile();
  if (!state?.port || !pidAlive(state.pid) || !modelsMatch(state)) return null;
  try {
    const resp = await fetch(`http://127.0.0.1:${state.port}${pathname}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
    if (!resp.ok) return null;
    return resp.json();
  } catch { return null; }
}

/** 常驻进程已加载且模型与配置一致时返回 /health,否则 null。
 *  ⚠️ 预算别给太小(2026-11-09 实测):undici 首次建连要 ~600ms,800ms 预算一冷就超时
 *  → 误判"常驻没就绪" → 自愈去拉起第二个常驻(实测双常驻 4.8GB 的起因)。
 *  2026-12-15 用户裁定:默认预算 3s → 10s。/embed 与 /health 同跑一个事件循环,批量嵌入占住主线程时
 *  3s 探针必超时(实测 4×16 并发嵌入连续超时),面板据此把三盏灯打成「未加载」而模型其实全在跑。 */
export const RESIDENT_HEALTH_TIMEOUT_MS = 10_000; // 2026-12-15 用户裁定:探活预算 3s → 10s(见 residentHealth 注释)
export async function residentHealth(ms = RESIDENT_HEALTH_TIMEOUT_MS) {
  const state = readStateFile();
  if (!state?.port || !pidAlive(state.pid) || !modelsMatch(state)) return null;
  try {
    const health = await fetchHealth(state, ms);
    return health?.ready ? health : null;
  } catch { return null; }
}

/** 常驻进程是否在跑(只看状态文件 pid 存活 + 模型与配置一致,**不探 /health**)。
 *  2026-12-15 用户裁定:面板灯的保底判据——进程在就默认绿,探活超时/未知不再算「未加载」。
 *  与 residentHealth 的区别:后者可能被忙窗拖超时,本函数只答「服务在不在」。 */
export function residentProcessServing() {
  const state = readStateFile();
  return !!(state?.port && pidAlive(state.pid) && modelsMatch(state));
}

/** 常驻进程可用时返回向量行,否则 null(调用方改在本进程加载)。 */
/** L2 融合票(可选)的常驻嵌入请求预算(20261120 用户裁定修复「auto 经常无响应」):
 *  常驻 /embed 卡死(死 pid 错配/runner 挂起)时旧预算 120s 每回合白等 ⇒ 收紧到 10s,
 *  到点 fail-open 弃权(embedIntent 侧既有的 6s/8s 预算同族)。黄金值锚:residentEmbed.test 恒断言。 */
export const RESIDENT_EMBED_TIMEOUT_MS = 10_000;

export async function residentEmbed(texts, ms = RESIDENT_EMBED_TIMEOUT_MS) {
  if (!Array.isArray(texts) || !texts.length) return null;
  const json = await postJson('/embed', { texts }, ms);
  if (!Array.isArray(json?.embeddings) || json.embeddings.length !== texts.length) return null;
  return json.embeddings;
}

/** 常驻精排可用时返回与 pairs 等长的分数,否则 null。 */
export async function residentScorePairs(pairs) {
  if (!Array.isArray(pairs) || !pairs.length) return null;
  const json = await postJson('/rerank', { pairs }, 120000);
  if (!Array.isArray(json?.scores) || json.scores.length !== pairs.length) return null;
  return json.scores;
}

/** 常驻本地决策模型可用时返回最优/概率,否则 null(调用方弃权/跳闸,绝不拖回本进程)。 */
export async function residentDecide({ context, question, options }, ms = 120000) {
  const json = await postJson('/decision', { context, question, options }, ms);
  if (!json?.ok || !Array.isArray(json?.probabilities) || !json.probabilities.length) return null;
  return { keys: json.keys, scores: json.scores, probabilities: json.probabilities };
}

if (directRun) {
  const cfg = loadConfig();
  const embeddingId = cfg.models.localEmbedding;
  const rerankerId = cfg.models.localReranker;
  const decisionWanted = decisionLocalWanted();
  const decisionId = decisionWanted ? cfg.models.localDecision : null;
  let pipe = null;
  let reranker = null;
  let decision = null;
  let embedOk = false;
  let rerankOk = false;
  let decisionOk = false;
  let ready = false;
  let idleTimer = null;

  function touchIdle() {
    if (!idleTimer) return;
    idleTimer.refresh();
  }

  const shutdownGuard = createShutdownGuard(); // 控制通道鉴权单源(shutdownToken.mjs):按**实际监听端口**签发令牌(EADDRINUSE 回落随机端口时端口会变)
  const server = http.createServer(async (req, res) => {
    try {
      touchIdle();
      const url = req.url || '/';
      if (req.method === 'GET' && url === '/health') {
        // 2026-12-04 修 S1-N1:仅环回 Host 且无 Origin(挡 DNS rebinding 读取);不再回 dataDir;声明 shutdownAuth:'token'。
        const gate = shutdownGuard.authorizeHealth(req);
        if (!gate.ok) { send(res, gate.status, { ok: false, error: gate.why }); return; }
        shutdownGuard.touch(server); // 令牌文件被清理时按内存令牌补写
        send(res, 200, { ok: true, role: 'resident', pid: process.pid, packed: PACKED_INSTALL, shutdownAuth: SHUTDOWN_AUTH_TOKEN, ready, embedOk, rerankOk, decisionOk, embedding: embeddingId, reranker: rerankerId, decision: decisionId });
        return;
      }
      if (req.method === 'POST' && url === '/shutdown') {
        // 2026-12-04 修 S1-N1:必须带 x-tokensaver-shutdown 令牌头 + 环回 Host + 无 Origin,否则 403。
        const gate = shutdownGuard.authorizeShutdown(req, server);
        if (!gate.ok) {
          console.error(`[auth] /shutdown 拒绝(${gate.why}) host=${req.headers.host || '-'} origin=${req.headers.origin || '-'}`); // 留痕:控制通道被拒可事后查
          send(res, gate.status, { ok: false, error: gate.why });
          return;
        }
        console.error(`[auth] /shutdown 已授权(host=${req.headers.host || '-'}),优雅退出`);
        send(res, 200, { ok: true, pid: process.pid });
        server.close();
        // 2026-12-03 审计补:优雅退出时主动清状态文件(与空闲自退/加载失败同口径),
        // 否则清场后残留死 pid,虽然 ensureLocalResident 会自愈,但面板/探针会短暂读到"有进程"。
        try { fs.unlinkSync(STATE_PATH); } catch { /* 已被清掉 */ }
        setTimeout(() => process.exit(0), 50);
        return; // 20261214-S2-N2(2026-12-20 T1):与同处理器其他分支对齐——缺 return 会继续落到 /embed 等路由段,200 后 ERR_HTTP_HEADERS_SENT 被吞
      }
      if (!ready) {
        send(res, 503, { error: '模型仍在加载' });
        return;
      }
      if (req.method === 'POST' && url === '/embed') {
        if (!pipe) { send(res, 503, { error: '嵌入模型未就绪' }); return; }
        const body = await readBody(req);
        const texts = Array.isArray(body.texts) ? body.texts.map(t => String(t)) : null;
        if (!texts?.length || texts.length > 64) { send(res, 400, { error: 'texts 须为 1 到 64 条' }); return; }
        const out = await pipe(texts, { pooling: 'mean', normalize: true });
        send(res, 200, { embeddings: out.tolist() });
        return;
      }
      // OpenAI 嵌入方言:外部记忆工具直连。Memorix 实测契约:路径 = ${baseUrl}/embeddings(单层,非 /v1),
      // 请求体 {model, input(单文本 string), dimensions?} → 读 response.data[0].embedding 且硬校验维度。
      // 故两条路由都挂:标准 OpenAI 形态 /v1/embeddings 与 Memorix 的 /embeddings(同一纯函数)。
      if (req.method === 'POST' && (url === '/v1/embeddings' || url === '/embeddings')) {
        if (!pipe) { send(res, 503, { error: '嵌入模型未就绪' }); return; }
        const body = await readBody(req);
        const { status, payload } = await openaiEmbeddingsResponse(body, pipe); // async 必须 await(实弹 bug)
        send(res, status, payload);
        return;
      }
      if (req.method === 'POST' && url === '/rerank') {
        if (!reranker) { send(res, 503, { error: '精排模型未就绪' }); return; }
        const body = await readBody(req);
        const pairs = Array.isArray(body.pairs) ? body.pairs : null;
        if (!pairs?.length || pairs.length > 64) { send(res, 400, { error: 'pairs 须为 1 到 64 条' }); return; }
        const scores = [];
        for (const pair of pairs) {
          try {
            scores.push(await scorePair(reranker.tokenizer, reranker.model, String(pair.query || ''), String(pair.doc || '')));
          } catch { scores.push(null); }
        }
        send(res, 200, { scores });
        return;
      }
      if (req.method === 'POST' && url === '/decision') {
        if (!decision) { send(res, 503, { error: '本地决策模型未就绪' }); return; }
        const body = await readBody(req);
        const options = Array.isArray(body.options) ? body.options.slice(0, 16) : null;
        const question = String(body.question || '');
        const context = String(body.context || '');
        if (!question || !options || options.length < 2) { send(res, 400, { error: '需 question 与 2..16 个 options;一题一判' }); return; }
        const out = await decisionScorePairs(decision, { context, question, options });
        send(res, 200, { ok: true, ...out });
        return;
      }
      send(res, 404, { error: '未知路径' });
    } catch (e) {
      if (!res.headersSent) send(res, 500, { error: e.message });
    }
  });

  // 固定端口(方向 B,2026-11-24 拍板):首选 8118,外部记忆工具(Memorix)可直连 http://127.0.0.1:8118/v1/embeddings。
  // 被占(旧实例没死透/TIME_WAIT/他程序)时重试一次 → 仍 EADDRINUSE 则回落 listen(0) 随机端口:
  // 对内消费方(embed/search/warm/auto/托盘)全部现读状态文件取端口,固定或随机都照常工作——
  // 回落只影响写死地址的外部工具,最坏情况=回到本改动前的现状,不为更糟。
  let listenFallbackTried = false;
  async function onListening(port, fallback) {
    const port2 = port;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_PATH, JSON.stringify({ pid: process.pid, port: port2, ...(fallback ? { fixedPortFallback: true } : {}), embedding: embeddingId, reranker: rerankerId, decision: decisionId }));
    console.error(fallback ? `[warn] 固定端口 ${RESIDENT_FIXED_PORT} 被占,本次随机端口 ${port2}(外部直连工具需重启后重试)` : `[info] local 常驻进程监听 127.0.0.1:${port2}`);
    try {
      pipe = await loadEmbedder(embeddingId);
      await pipe(['warm'], { pooling: 'mean', normalize: true });
      embedOk = true;
      console.error(`[ok] ${embeddingId} 已加载`);
    } catch (e) {
      console.error(`[fail] local 嵌入模型拉起失败(${e.message})`);
    }
    try {
      // 精排走探针判定版(2026-11-29):wasm 机返回 null=优雅降级(检索无精排),不进 catch 判死
      reranker = await loadLocalRerankerSafe(rerankerId);
      if (reranker) {
        await scorePair(reranker.tokenizer, reranker.model, 'warm', 'warm');
        rerankOk = true;
        console.error(`[ok] ${rerankerId} 已加载`);
      } else {
        rerankOk = false; // 降级跳过:不算加载失败,但 /rerank 503
      }
    } catch (e) {
      console.error(`[fail] local 精排模型拉起失败(${e.message})`);
    }
    if (decisionId) {
      try {
        decision = await loadLocalDecision(decisionId);
        const probe = await decisionScorePairs(decision, { context: '健康探活', question: '这条探活文本属于哪类任务?', options: [{ key: 'a', description: '甲类' }, { key: 'b', description: '乙类' }] });
        if (!probe || probe.probabilities.length !== 2) throw new Error('打分输出形状异常');
        decisionOk = true;
        console.error(`[ok] ${decisionId} 已加载(Decision2 选项打分判定)`);
      } catch (e) {
        // 2026-11-12 ④:失败行补 e.stack 首帧——20261110 首装窗口期(权重/tokenizer 资产未齐)
        // 出现过无法定位的 undefined.length 崩溃,当时日志只有 message 无位置;资产齐后未再复现。
        // 补位置后若再复发可直接定位(探活/加载/分词任一层)。
        const at = e.stack ? String(e.stack).split('\n')[1]?.trim() || '' : '';
        console.error(`[fail] local 决策模型拉起失败(${e.message}${at ? ';at ' + at : ''}),决策票将弃权(fail-open)`);
      }
    } else {
      console.error('[info] 决策模型走显式远程(providers 已配/开关关),常驻不加载本地决策模型');
    }
    if (!embedOk && !rerankOk) {
      console.error('[fail] 嵌入和精排都没拉起,常驻进程退出');
      try { fs.unlinkSync(STATE_PATH); } catch { /* 状态文件可能已被清掉 */ }
      process.exit(1);
    }
    ready = true;
    idleTimer = setTimeout(() => {
      console.error('[info] local 常驻进程空闲到期,退出');
      try { fs.unlinkSync(STATE_PATH); } catch { /* 同上 */ }
      process.exit(0);
    }, keepAliveMs(OLLAMA_KEEP_ALIVE));
    console.error('[done] local 常驻进程可接受检索与嵌入');
  }
  // 固定端口监听 + EADDRINUSE 回落链(onListening 收编原 listen 回调体)
  server.listen(RESIDENT_FIXED_PORT, '127.0.0.1', async () => onListening(RESIDENT_FIXED_PORT, false));
  server.on('error', (err) => {
    if (err.code !== 'EADDRINUSE' || listenFallbackTried) return;
    listenFallbackTried = true;
    server.close(() => server.listen(0, '127.0.0.1', async () => onListening(server.address().port, true)));
  });
}

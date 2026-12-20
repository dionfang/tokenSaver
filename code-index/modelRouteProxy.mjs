/**
 * 动态模型路由·本地代理(model-routing.md 执行层最终形态):
 * ZCode 主会话的所有请求经本代理转发,按 turn 分类改写 model 字段——
 * 客户端交互与正常会话完全一致(同会话、同上下文、无确认窗),仅后台决定由哪个模型执行。
 *
 * 协议适配层(2026-11-01 重构;2026-11-24 增第三种):线上协议(Anthropic Messages /
 * OpenAI Chat Completions / OpenAI Responses)全部
 * 收敛到 PROTOCOL_ADAPTERS 的适配器对象里——端点识别、turn 检测、会话键材料、鉴权头、
 * usage 提取、请求体准备各一个钩子;决策内核(decideTarget/pickUpstream/健康冷却/记账)
 * 不感知协议,新增接口规范=新增一个适配器,核心零改动。
 *
 * 宿主隔离:/apps/<host> 选本宿主(/apps/anthropic 兼容 ZCode);快照逐供应商带 host 标签,
 * 各宿主只在自己的路由清单里决策(auto 不再混入另一端配置的模型);旧快照无标签退回合并池,重抓后自动隔离。
 *
 * 协议感知选上游(2026-11-24):上游端点形态由**入站请求路径**决定(baseUrl+suffix 原样转发,报文按入站协议发),
 * 而快照此前丢弃了客户端声明的协议字段(死字段 anthropic: 只是 URL 后缀启发式、生产代码从不读)——
 * 混用协议时会把 anthropic 报文发给只懂 OpenAI 的上游(供应商侧 404/400 硬失败,裸 4xx 不冷却不重选)。
 * 现快照逐供应商带 protocols(来源=客户端自定义条目的 API 格式字段:ZCode config.api.type / Qoder 条目 protocol)。
 * auto 激活段只收明确同协议供应商([]=未知也排除),首个干净成功按入站协议建段锁;显式模型无损请求仍可桥接,
 * 含有损内容时退回同协议。auto 永不转信封。
 *
 * 链条目钉死供应商(2026-11-24):派生链条目 = `modelId@providerId`,同名模型挂多家时**各家各自入链**
 * (次序 providerPriority→宿主UI拖动序→providerId),冷却/配额尽自然滑到下一家的同名模型。
 *
 * 策略(默认,保守;与协议无关;2026-11-03 用户终裁:role 两档制已废,tier 四档难度制唯一):
 *   - 四档难度路由:classifyDifficulty 定档(R1 轻量/R2 主力/R3 增强/R4 旗舰=仅显式点名)→ resolveTier
 *     从目标档沿 R4→R3→R2→R1 降档级联,档内按品牌优先序+档位序数滑动。
 *   - 新的人类 turn(最后一条消息是用户文本,非工具结果):
 *       难度 R2-R4 → resolveTier 解析该档模型并建立"阶段"(state Map 按会话驻留);
 *       难度 R1 且 sticky 基准在 R2-R4 → 降档换到 R1 档模型(2026-11-04;不建阶段、终结现有阶段);
 *       歧义轮(难度判定的"无信号兜底/过短"R1,confidence ≤0.5,2026-11-04 用户定策)跳过 R1 宽限,
 *       立即降档到 R1 档模型——"评审有歧义就判定为便宜档";明确 R1 轮(提问/杂务/单点编辑,置信≥0.6)宽限照旧;
 *       难度 R1 且基准已在 R1(auto 会话基准/自定义 R1 模型)或判不出档位 → 保持请求原模型(sticky);
 *       阶段内后续人类轮 → 沿用阶段档(反复升降每轮各付一次切换税,#3),R1 或轮数到顶即收尾。
 *       客户端只能选 auto 虚拟档,不能人工指定档位。
 *   - 工具续接(最后一条是工具结果):阶段内沿用本阶段模型,否则 sticky。
 *   - 证据升级(P2,2026-11-04 逐级上梯):连续 2 个工具轮含报错 tool_result → 从当前服务档上梯一档
 *     (R1→R2→R3→R4 逐级,不越级——资费语义"R2 明确无法解决才上 R3、R3 还失败才试 R4";上梯成功 errStreak 清零重新积累;
 *     受切换税门控,门控抑制不标记下轮重试;目标档不可达则本轮沿用现档)。
 *   - 切换税门控(modelRouting.switchGuard.enabled,默认 true,2026-11-05 用户定档):估算上下文 tokens(标定口径 bytes/3.2)
 *     超阈值时不升档——**只拦升档**(2026-11-04 成本复算修正#5:降档当轮即省钱,拦降档是纯自伤),
 *     R1 降档一律放行。阈值 200000 tokens(≈640KB 请求体),只在极厚上下文才拦。
 *     R1↔R3 交替振荡(自定义 R2-R4 基准 + 难度交替,每轮各付一次冷读)由"档内滑链 + 缓存热窗口"承接,
 *     不做迟滞(hysteresis)——迟滞会让真正的 R1 杂务轮继续跑高价档,方向比策略更重要。
 *   - 运行时 429/5xx/连接失败(netError)同轮重选:失败轮同轮冷却失败模型→重跑 resolveTier(档内滑/降档)
 *     →换模型重发;2xx 只要带正常对话载荷即视为干净成功(助手正文里讨论报错不冷却模型,2026-11-04 修复)。
 * 记账:每次请求落 data/usage/proxy-usage.jsonl(实际服务模型/用量/门控与冷却结果),解决"记账失真"。
 *
 * CLI:node modelRouteProxy.mjs --port 8117|8119(默认按形态:CLI 8117 / 客户端 8119) [--upstreams-file data/routing/proxy-upstreams.json]
 *     --snapshot-upstreams(从 provider_config 抓真实 baseUrl/key 快照,切 baseUrl 前先跑一次)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, loadConfig, PROXY_PORT, PACKED_INSTALL, portsFor } from './config.mjs';
import { atomicWriteFileSync, appendJsonlCrashSafe } from './proc.mjs';
import { classifyPrompt } from './classify.mjs';
import { classifyDifficulty, loadTierCalibration, classifyShortTurn, isContinuationTurn } from './tierClassify.mjs';
import { R1_AMBIGUOUS_CONF as RREF_AMB_CONF, ESC_NEXT as thresholdsEscNext, MAX_PHASE_TURNS, SWITCH_GUARD_MAX_CONTEXT_TOKENS, RREF_CONSULT_TIMEOUT_MS, CACHE_TTL_MS as THRESHOLD_CACHE_TTL_MS, L2_DOWN_MIN_CONF, PHASE_IDLE_MS as THRESHOLD_PHASE_IDLE_MS } from './thresholds.mjs'; // S1-F4 单源;S1-F2 门控两值并入;S2-F1(20261118) 咨询超时并入;L2 降档影子(20261122);S14-F2(20261122) 阶段空闲窗并入
import { readHealth, markHealth as markHealthCool, clearHealth, cooling, isProxyReachable, inventoryFromUpstreams, ingressProviders, upstreamsForHost, deriveTierChains, resolveTier, tierOfModel, logTierShadow, DEFAULT_BRAND_PRIORITY, DEFAULT_MODEL_TIERS, DEFAULT_LIGHT_SUFFIXES, TIER_RANK, loadVectors, knnClassify, vectorsMatchModel, l2TierRescue, l2EmbedFn, resolveL2Config, normalizeProtocols, providerAllowsProtocol, primaryModelsForProtocol, providerBelongsToHost } from './modelRoute.mjs'; // S1-F2(20261218):TIER_RANK 从 modelRoute 单源导入(原局部 RANK 手抄);S1-N3(20261214):cooling/pickUpstream 健康门
import { promptKey } from './buildExemplars.mjs'; // v2 证据采集:proxy 账本行带 pkey,与影子/黄金集同口径 join
import { resolveDecisionProfile, DECISION_PROFILE_FALLBACK, JUDGE_CONTEXT_CHARS } from './decisionModel.mjs'; // v3 档案制(2026-11-09):rRef 本地路径门槛/窗口按被选模型档案标定
import { blendedRate, loadModelPrices } from './costProfile.mjs';
import { isAutoModelName, normalizeAutoModel, normalizeAutoProtocol, resolveZcodeV2Dir } from './virtualProvider.mjs';
import { HOSTS, ROUTING_HOST_IDS } from './hosts/index.mjs'; // 宿主描述注册表(阶段三):快照引擎按路由支持方读各宿主供应商清单;注册表与规格均为叶子,无环
import { readTokensaverProviders, validTokensaverProvider, TOKENSAVER_PROVIDERS_FILE } from './tokensaverPool.mjs'; // TokenSaver 独立自定义模型源(2026-12-16):统一清单第二来源
import { createShutdownGuard, SHUTDOWN_AUTH_TOKEN } from './shutdownToken.mjs'; // 控制通道鉴权单源(2026-12-04 S1-N1):/health 环回门 + /shutdown 令牌门

const self = fileURLToPath(import.meta.url);
const here = path.dirname(self);
const HOME = os.homedir();
const UPSTREAMS_FILE = path.join(DATA_DIR, 'routing', 'proxy-upstreams.json');
const PROXY_USAGE_LOG = path.join(DATA_DIR, 'usage', 'proxy-usage.jsonl');

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

// 阶段/切换税策略默认值:门控默认开启(2026-11-05 用户定档——极厚上下文升档的冷读税不值得付,默认拦;
// 要放行改 data 配置 switchGuard.enabled=false),阶段轮数上限恒生效。
// maxPhaseTurns(2026-11-04 迁移):语义属阶段生命周期、不受门控开关控制,配置新家=modelRouting.maxPhaseTurns
// (旧位置 switchGuard.maxPhaseTurns 仍兼容读取);此处保留作为 decideTarget 无配置时的兜底默认。
const DEFAULT_GUARD = { enabled: true, maxContextTokens: SWITCH_GUARD_MAX_CONTEXT_TOKENS, maxPhaseTurns: MAX_PHASE_TURNS }; // S1-F2(2026-11-17):两值取 thresholds 单源,消残余硬编码

// 门控疲劳放行(2026-11-05 用户定档):同会话被门控连续拦截满 N 次 ⇒ 放行一次升档(证据消耗,计数随新阶段归零)。
// 疲劳 = "反复想升档却一直被拦"的会话级证据,兜住 R1 干完了但质量差、无 P2 报错信号的场景;
// 缓存冷(>5min 空闲,新工作会话)或上下文已压缩(比首次拦截缩水 >30%)则清零重新攒。
const GATE_FATIGUE_RELEASE = 3;
const GATE_COMPRESS_RATIO = 0.7;

// 缓存热窗口(修正#4):显式缓存有效期 5min 确定性过期;隐式缓存 TTL 不确定,按同值保守处理。
// 距上一轮超过该窗口 → 宽限/粘住偏好全部关闭(热缓存假设不成立,换档不再有额外税,黏旧档只是多花钱)。
const CACHE_TTL_MS = THRESHOLD_CACHE_TTL_MS; // S1-F4(20261118):并入 thresholds 单源(原字面量双写)

// ---------- R-ref 预兜底票(v2.1 2026-11-08) ----------
// 判定缓存:同 prompt 判一次,按 pkey 缓存(进程级,代理长驻);TTL 6h、容量 200,简单 LRU。
// 影子账 data/usage/r-ref-shadow.jsonl:逐条记 L1 vs 决策票对照——决策票能否晋升实弹,
// 唯一依据是它与结果侧证据(上梯/干净完成)的一致率,这里只攒数据。
// RREF_AMB_CONF 已单源化(S1-F4):import 自 thresholds.mjs(R1_AMBIGUOUS_CONF as RREF_AMB_CONF)
const RREF_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const RREF_CACHE_MAX = 200;
const rRefCache = new Map(); // key = pkey|decisionModel|contextHash:前文不同不得复用 6h 判定票
function contextHash(context) {
  return crypto.createHash('sha256').update(String(context || '')).digest('hex').slice(0, 16);
}

/**
 * 臂 1/臂 2 的前文。法官只保留 JUDGE_CONTEXT_CHARS 字,所以额度在这里拆:
 * 两边都很长时助手摘要先留一半,人类前文用剩下来的;哪边更短,剩额让给另一边。
 * 只有人类前文时行为与原来一致。
 */
export function buildConsultContext(prevHuman, prevAssistant, budget = JUDGE_CONTEXT_CHARS) {
  const human = String(prevHuman || '').trim();
  const assistant = String(prevAssistant || '').trim();
  const cap = Math.max(0, Number(budget) || 0);
  if (!human && !assistant) return null;
  if (!assistant) return human.slice(0, cap);
  const mark = '[assistant] ';
  if (cap <= mark.length) return (human || assistant).slice(0, cap);
  const sep = human ? '\n' : '';
  const room = cap - sep.length - mark.length;
  const half = Math.ceil(room / 2);
  let aKeep = Math.min(assistant.length, half);
  let hKeep = Math.min(human.length, room - aKeep);
  const left = room - aKeep - hKeep;
  if (left > 0) aKeep = Math.min(assistant.length, aKeep + left);
  const h = human.slice(0, hKeep);
  const a = assistant.slice(0, aKeep);
  return `${h}${h ? '\n' : ''}${mark}${a}`;
}
/**
 * L2 降档救援影子资格判定(2026-11-22,纯函数):终判 R2 且 kNN 高置信投 light。
 * 只判资格不解析模型——影子块里由调用方按资格 resolveTier('R1') 记 l2DownWould*;实弹不改。
 * 单独成函数供单测钉住阈值口径(thresholds L2_DOWN_MIN_CONF 单源)。
 */
export function l2DownWouldTierOf(finalTier, knnVote, minConf = L2_DOWN_MIN_CONF) {
  return !!(finalTier === 'R2' && knnVote && String(knnVote.type) === 'light' && Number(knnVote.confidence) >= minConf);
}

function rRefCacheGet(pkey, decisionModel = '', ctxHash = '') {
  const k = pkey ? `${pkey}|${decisionModel}|${ctxHash}` : null;
  const e = k ? rRefCache.get(k) : null;
  if (!e) return null;
  const ttl = e.negative ? 60_000 : RREF_CACHE_TTL_MS; // S2-F4:负缓存 60s(咨询失败短窗不重复打)
  if (Date.now() - Number(e.at || 0) > ttl) { rRefCache.delete(k); return null; }
  return e;
}
function rRefCacheSet(pkey, v, decisionModel = '', ctxHash = '') {
  const k = `${pkey}|${decisionModel}|${ctxHash}`;
  rRefCache.delete(k); // 先删后插 = 简单 LRU(插入序即新鲜序)
  if (rRefCache.size >= RREF_CACHE_MAX) { const old = rRefCache.keys().next().value; if (old) rRefCache.delete(old); }
  rRefCache.set(k, { ...v, at: Date.now() });
}
function logRRefShadow(usageDir, rec) {
  try {
    fs.mkdirSync(usageDir, { recursive: true });
    fs.appendFileSync(path.join(usageDir, 'r-ref-shadow.jsonl'), JSON.stringify(rec) + '\n');
  } catch (e) { reportUsageWriteFail(e, 'r-ref-shadow'); /* 20261126-S7-F4:影子失败不影响路由但必须计数告警 */ }
}

// 冷却 TTL 分级(2026-11-03 用户定档,按错误性质而非单纯状态码;从低到高 5min/30min/2h/5h):
//   transient 临时限流/并发超限/引擎过载/超时/5xx(可重试,很快恢复)                              → 5min
//   billing   配额耗尽/余额不足/欠费等账单问题(需充值或等额度重置;含裸 429 观察期默认)            → 30min
//   config    配置错误导致模型不通(模型不存在/拼错/下线/未开通、Key 无效或过期、无权访问、地区受限)→ 2h
//   unknown   未知错误兜底(≥400 且带错误信封但无法归类的其它错误响应)                            → 5h
// 客户端请求内容错(参数缺失/JSON 非法/上下文超限/内容安全拦截/方法不允许)不冷却——那是请求方的问题,
// 拉黑模型无济于事,反而会误伤健康模型(见 shouldCoolDown 的 CLIENT_FAULT 兜底)。
const COOL_TTL = { config: 2 * 60 * 60 * 1000, transient: 5 * 60 * 1000, billing: 30 * 60 * 1000, unknown: 5 * 60 * 60 * 1000 };

// 渐进退避上限(2026-11-04):同一 provider/model 连续失败 N 次,冷却=基础 TTL×2^(N-1),按族封顶。
// 目的:额度墙等持久故障不再每 30min 被"探"一次(每次探测连带一次滑档冷读,R2 冷读一轮 ≈0.025M R3 等效);
// config/unknown 封顶=基础值(确定性错误探测成本低,过久冷却反而延迟恢复)。成功服务一次即清零(见转发成功路径)。
const COOL_CAP = { config: 2 * 60 * 60 * 1000, transient: 60 * 60 * 1000, billing: 8 * 60 * 60 * 1000, unknown: 5 * 60 * 60 * 1000 };
// billing 族(配额墙)直降映射(2026-11-04 用户定案):额度耗尽时跳过同档同价重试,从低一档重解析。
const NEXT_LOWER_TIER = { R1: 'R1', R2: 'R1', R3: 'R2', R4: 'R3' };

/** 冷却 TTL:按错误族分级;未知族名兜底到 unknown(5h)。 */
export function coolTtlMs(kind) {
  return COOL_TTL[kind] || COOL_TTL.unknown;
}

// 阶段驻留:空闲 30 分钟即视为另起会话,阶段表上限 200 条(超出按最旧淘汰)——旧实现用 hash%65535
// 且永不回收,理论上跨会话碰撞、且长跑进程里单调累积(H6)。
const PHASE_IDLE_MS = THRESHOLD_PHASE_IDLE_MS; // S14-F2(20261122):并入 thresholds 单源(同 CACHE_TTL_MS 先例 S1-F4)
const PHASE_MAX = 200;
// auto 段锁只在显式模型请求/代理重启时主动结束;24h 无活动视为会话已废弃,避免长跑进程无限累积。
const AUTO_LOCK_IDLE_MS = 24 * 60 * 60 * 1000;
const AUTO_LOCK_MAX = 1000;

// ---------- 协议适配层 ----------
// 适配器契约(全部为纯函数/纯数据变换,不碰网络):
//   isChatRequest(url)              识别本协议的对话端点(决策门);null 分派=透传不改写
//   messagesOf(bodyObj)             请求体 → 归一 messages(决策内核唯一认的形态;
//                                   Chat 用 messages,Responses 把 input/instructions 映射过来)
//   lastMessageKind(messages)       'human'(新人类轮) | 'tool'(工具续接) | 'other'
//   lastHumanText(messages)         最后一条人类消息文本(L1 分类输入)
//   convKeyMaterial(bodyObj, url)   会话键材料串(核心负责 hash 入桶)
//   prepareBody(bodyObj)            转发前的请求体准备(anthropic=原样;openai=流式补 include_usage)
//   upstreamHeaders(apiKey)         发往真实上游的鉴权/协议头
//   grabUsage(sseData, acc)         流式:从一条解析后的 SSE data 对象提取用量/实际模型入 acc
//   grabBodyUsage(bodyObj, acc)     非流式:从整包响应体提取用量/实际模型入 acc
//   countToolErrors(messages)       证据升级(P2):最后一条 user 消息里 is_error 的 tool_result 数(本轮新到的报错)
// acc 为归一化累积器 {inTok,outTok,cacheRead,cacheWrite,inTokInclCache,cacheReported,usageRaw,served},
// 落账字段名与 proxy-usage.jsonl 消费端约定,不随协议变。**inTok 的含义随上游方言**(B1,2026-11-24):
// OpenAI/Responses 方言 inTok=总输入(含缓存命中,cacheRead 是它的子集,inTokInclCache=true);
// Anthropic 方言 inTok=未命中输入(cacheRead/cacheWrite 是另加的量)。字段值一律照上游原样记、不改写;
// 计价/统计端用 costProfile.inputSplit 按标记拆分,不得把 cacheRead 当成 inTok 之外的追加量。

/** Anthropic Messages 协议适配器(ZCode 现网路径,行为与重构前逐字节一致)。 */
/** 剥离宿主注入的 <system-reminder>…</system-reminder> 样板块:难度/L1 分类只应看用户真实提问,
 *  样板固定词表会把"今天天气怎么样"这类纯问答误升档(2026-11-04 实弹账本抓到 R2 误判)。
 *  只影响分类输入与审计 promptHead,转发体原样不动;剥完为空 → 空串(分类器按过短回落 R1)。 */
export function stripHostReminders(text) {
  return String(text || '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')
    .trim();
}

export const anthropicAdapter = {
  name: 'anthropic',
  pathSuffix: '/v1/messages',
  isChatRequest(url) { return typeof url === 'string' && url.endsWith('/v1/messages'); },
  messagesOf(bodyObj) { return Array.isArray(bodyObj?.messages) ? bodyObj.messages : null; },
  lastMessageKind(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m || m.role !== 'user') continue;
      const c = m.content;
      if (typeof c === 'string') return 'human';
      if (Array.isArray(c)) {
        if (c.some((b) => b && b.type === 'tool_result')) return 'tool';
        if (c.some((b) => b && b.type === 'text')) return 'human';
      }
      return 'other';
    }
    return 'other';
  },
  lastHumanText(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m || m.role !== 'user') continue;
      const c = m.content;
      if (typeof c === 'string') return stripHostReminders(c);
      if (Array.isArray(c)) {
        const t = stripHostReminders(c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n'));
        if (t) return t;
      }
    }
    return '';
  },
  convKeyMaterial(bodyObj, reqUrl = '') {
    const first = bodyObj?.messages?.[0]?.content;
    const sys = Array.isArray(bodyObj?.system) ? JSON.stringify(bodyObj.system) : String(bodyObj?.system || '');
    return `${typeof first === 'string' ? first : JSON.stringify(first || '')}|${sys.slice(0, 400)}|${reqUrl}`;
  },
  prepareBody(bodyObj) { return bodyObj; },
  upstreamHeaders(apiKey) {
    return { 'x-api-key': apiKey, 'authorization': `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01' };
  },
  grabUsage(d, acc) {
    if (d?.message?.usage) { anthropicGrab(d.message.usage, acc); acc.served = d.message.model || acc.served; }
    else if (d?.usage) anthropicGrab(d.usage, acc);
  },
  grabBodyUsage(d, acc) {
    if (d?.usage) anthropicGrab(d.usage, acc);
    if (d?.model) acc.served = d.model || acc.served;
  },
  countToolErrors(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m || m.role !== 'user') continue;
      // 只看最后一条 user 消息(≈本轮新到的工具结果):历史报错不得把 streak 永远顶满
      if (!Array.isArray(m.content)) return 0;
      let errs = 0;
      for (const b of m.content) {
        if (!b || b.type !== 'tool_result') continue;
        // ① 结构化标记(宿主标准做法:工具失败 → is_error:true)
        if (b.is_error === true) { errs += 1; continue; }
        // ② 内容形态兜底(2026-11-05 B 项,2026-11-06 收紧):宿主未标 is_error 但内容明显是失败——
        //    强锚(exit code/Traceback/panic/command failed/异常名+冒号)单中即认;弱锚 b 类(errno 常量/
        //    完整失败短语/异常类名)×1 与 a 类(正文常用词 error/not found 等)×0.5,须 b≥2 或 b=1∧a≥2。
        //    防"读含错误词文档"误判。
        if (b.is_error === undefined && toolTextLooksError(b.content)) errs += 1;
      }
      return errs;
    }
    return 0;
  },
  // 同参重复调用检测(2026-11-05 A 项,治"空烧"死循环):模型反复执行*成功但没用*的操作,
  // 不产生 is_error ⇒ P2 永远等不到。改为直接数"同一工具+同一参数"的连续重复次数。
  countRepeatCalls(messages) { return countRepeatCalls(messages, anthropicToolCalls, anthropicToolResults); },
};

// ---------- 死循环检测与工具失败形态识别(2026-11-05 A/B 项) ----------

/** 同参重复调用阈值:连续同工具+同参数 ≥N 次判死循环(2-3 次重试属正常,≥4 次是空烧)。 */
export const REPEAT_LOOP_THRESHOLD = 4;
/** 同结果实锤(2026-11-06):尾连 ≥N 且其中 ≥2 次拿到**相同**非平凡结果 = 确认无进展,
 *  提前于 ≥4 阈值介入;合法重试的结果通常不同,不误伤。 */
export const REPEAT_LOOP_CONFIRM_MIN = 3;

/** 工具结果文本里的失败形态(宿主未标 is_error 时的兜底;宁漏勿误,2026-11-06 收紧):
 *  强锚=命令/进程级失败信号,单独命中即认;弱锚分两级——b 类(errno 常量/完整失败短语/异常类名,
 *  权重 1)与 a 类(正文常用词 error/exception/not found 等,权重 0.5),须 b≥2 或 (b=1 ∧ a≥2) 才认。
 *  防"读含错误词文档"误判(现行 R1→R2 为 10 倍价、R2→R3 为 2 倍价);真实失败通常带强锚或 b 类双锚,不漏。 */
const TOOL_ERROR_STRONG_RE = [
  /\bTraceback \(most recent call last\)/i,
  /\bException in thread\b/i,
  /\bpanic:\s/i,
  /\bexit code [1-9]\d*/i,
  /\bexit status [1-9]\d*/i,
  /\bcommand failed\b/i,
  /timeout of \d+ms exceeded/i,
  // 运行期打印的异常行("TypeError: …" / "Error: …" / "NullPointerException: …")=程序输出语法,强;
  // 正文自然提及的裸词(TypeError/Error)不在此列,走弱锚
  /\b\w*(?:Error|Exception):/i,
];
const TOOL_ERROR_WEAK_B = [
  /\b(TypeError|ReferenceError|SyntaxError|RangeError|FileNotFound\w*|NullPointerException|ParseException)\b/i,
  /permission denied/i,
  /no such file or directory/i,
  /\bcommand not found\b/i,
  /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|EACCES|EPERM|EADDRINUSE|ENOTFOUND|EPIPE)\b/i,
];
const TOOL_ERROR_WEAK_A = [
  /\bError\b/i,
  /\bException\b/i,
  /\bfatal\b/i,
  /\bfailed with\b/i,
  /\bnot found\b/i,
  /\bat \S+:\d+:\d+/i,
];

/** 块数组/字符串 → 纯文本(错误形态判定与结果比对共用)。 */
function contentText(content) {
  return typeof content === 'string' ? content
    : Array.isArray(content) ? content.map((b) => (typeof b === 'string' ? b : (b && b.text) || '')).join('\n')
    : '';
}

/** tool_result 的文本内容 → 是否形似失败(内容可能是字符串或块数组)。 */
function toolTextLooksError(content) {
  const text = contentText(content);
  if (!text.trim()) return false;
  if (TOOL_ERROR_STRONG_RE.some((re) => re.test(text))) return true;
  let b = 0;
  let a = 0;
  for (const re of TOOL_ERROR_WEAK_B) if (re.test(text)) b += 1;
  for (const re of TOOL_ERROR_WEAK_A) if (re.test(text)) a += 1;
  return b >= 2 || (b === 1 && a >= 2);
}

/** anthropic 形态:按顺序抽出所有工具调用 {name, input, id}(assistant 消息里的 tool_use 块)。 */
function anthropicToolCalls(messages) {
  const out = [];
  for (const m of messages || []) {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b && b.type === 'tool_use') out.push({ name: String(b.name || '?'), input: b.input, id: b.id });
    }
  }
  return out;
}

/** anthropic 形态:tool_use_id → 归一结果文本(user 消息里的 tool_result 块;同结果实锤用)。 */
function anthropicToolResults(messages) {
  const out = new Map();
  for (const m of messages || []) {
    if (!m || m.role !== 'user' || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (!b || b.type !== 'tool_result' || !b.tool_use_id) continue;
      out.set(b.tool_use_id, contentText(b.content).trim().slice(0, 4000));
    }
  }
  return out;
}

/** openai 形态:assistant.tool_calls 的 {name, arguments, id}。 */
function openaiToolCalls(messages) {
  const out = [];
  for (const m of messages || []) {
    if (!m || m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const c of m.tool_calls) {
      const fn = (c && c.function) || {};
      let args = fn.arguments;
      if (typeof args === 'string') { try { args = JSON.parse(args); } catch { /* 保留原串 */ } }
      out.push({ name: String(fn.name || '?'), input: args, id: c && c.id });
    }
  }
  return out;
}

/** openai 形态:tool_call_id → 归一结果文本(role:"tool" 消息;同结果实锤用)。 */
function openaiToolResults(messages) {
  const out = new Map();
  for (const m of messages || []) {
    if (!m || m.role !== 'tool' || !m.tool_call_id) continue;
    out.set(m.tool_call_id, contentText(m.content).trim().slice(0, 4000));
  }
  return out;
}

/** 参数归一(键序无关、空白无关),让"同一条命令只差空格"也算同参。 */
function normalizeToolInput(input) {
  let s;
  try { s = JSON.stringify(input); } catch { s = String(input); }
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/**
 * 末尾连续同参调用检测(2026-11-05 A 项,治"空烧"死循环)。
 * 返回 {count, name, key, sameOut}:count=末尾连续"同工具+同参数"的调用次数(≥1);
 * sameOut=这些调用里拿到**相同非平凡结果**的最大次数(2026-11-06,同参且同结果=确认无进展,
 * 配合 loopFiredOf 在尾连 3 时即可提前介入)。
 * 判定基于**请求体里的工具调用序列**,不看结果是否报错——空烧死循环的工具调用全是"成功"的,
 * 只有调用形态本身能暴露它(P2 依赖 is_error,对此无能为力)。
 */
export function countRepeatCalls(messages, extractor, resultsExtractor = null) {
  const calls = extractor(messages || []);
  if (!calls.length) return { count: 0, name: null, key: null, sameOut: 0 };
  const keyOf = (c) => `${c.name}::${normalizeToolInput(c.input)}`;
  const lastKey = keyOf(calls[calls.length - 1]);
  let count = 0;
  const tailIds = [];
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (keyOf(calls[i]) !== lastKey) break;
    count += 1;
    tailIds.push(calls[i].id);
  }
  let sameOut = 0;
  if (resultsExtractor && tailIds.length) {
    const results = resultsExtractor(messages || []);
    const seen = new Map();
    for (const id of tailIds) {
      const t = results.get(id);
      if (typeof t !== 'string' || !t) continue; // 空结果=平凡,不作实锤
      seen.set(t, (seen.get(t) || 0) + 1);
    }
    for (const v of seen.values()) if (v > sameOut) sameOut = v;
  }
  return { count, name: calls[calls.length - 1].name, key: lastKey, sameOut };
}

/** 是否判死循环(2026-11-06):尾连 ≥4;或尾连 ≥3 且同结果实锤 ≥2。纯函数可测。 */
export function loopFiredOf(loop) {
  return !!loop && (loop.count >= REPEAT_LOOP_THRESHOLD
    || (loop.count >= REPEAT_LOOP_CONFIRM_MIN && Number(loop.sameOut || 0) >= 2));
}

function anthropicGrab(u, acc) {
  acc.usageRaw = u;
  // 上游是否真的回报了缓存段?没有这一位就分不清"冷读(真没命中)"与"网关不报缓存字段"(H7)
  if ('cache_read_input_tokens' in u || 'cache_creation_input_tokens' in u || 'cache_read' in u || 'cache_creation' in u) acc.cacheReported = true;
  acc.inTok = num(u.input_tokens) ?? acc.inTok;
  acc.cacheRead = num(u.cache_read_input_tokens) ?? acc.cacheRead;
  acc.cacheWrite = num(u.cache_creation_input_tokens) ?? acc.cacheWrite;
  acc.outTok = num(u.output_tokens) ?? acc.outTok;
}

/**
 * OpenAI Chat Completions 协议适配器(Cursor 自定义 API 等 OpenAI 兼容接入面)。
 * 注意(2026-11-05 账本实证):Qoder 条目虽为 openai-compatible 类型,但条目 protocol=anthropic——
 * 实际流量 95/98 走 /apps/qoder/v1/messages(anthropicAdapter),chat/completions 仅人工探针。
 * 状态:单测覆盖(消息形态/会话键/usage 映射/端到端改写记账);真实 OpenAI 兼容网关未实弹验证。
 * 语义对应:role:"tool" 消息 ↔ Anthropic user 消息内 tool_result 块;system/developer 消息 ↔ 顶层 system 字段。
 */
export const openaiAdapter = {
  name: 'openai',
  pathSuffix: '/chat/completions',
  isChatRequest(url) { return typeof url === 'string' && url.endsWith('/chat/completions'); },
  messagesOf(bodyObj) { return Array.isArray(bodyObj?.messages) ? bodyObj.messages : null; },
  lastMessageKind(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m) continue;
      if (m.role === 'tool') return 'tool';
      if (m.role === 'user') {
        const c = m.content;
        if (typeof c === 'string') return 'human';
        if (Array.isArray(c) && c.some((b) => b && b.type === 'text')) return 'human';
        return 'other';
      }
      return 'other';
    }
    return 'other';
  },
  lastHumanText(messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m || m.role !== 'user') continue;
      const c = m.content;
      if (typeof c === 'string') return stripHostReminders(c);
      if (Array.isArray(c)) {
        const t = stripHostReminders(c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n'));
        if (t) return t;
      }
    }
    return '';
  },
  convKeyMaterial(bodyObj, reqUrl = '') {
    const msgs = Array.isArray(bodyObj?.messages) ? bodyObj.messages : [];
    const sys = msgs.find((m) => m && (m.role === 'system' || m.role === 'developer'));
    const firstUser = msgs.find((m) => m && m.role === 'user');
    const s = sys ? (typeof sys.content === 'string' ? sys.content : JSON.stringify(sys.content || '')) : '';
    const f = firstUser ? (typeof firstUser.content === 'string' ? firstUser.content : JSON.stringify(firstUser.content || '')) : JSON.stringify('');
    return `${f}|${s.slice(0, 400)}|${reqUrl}`;
  },
  // 流式要在请求里显式要 usage,末 chunk 才回 prompt_tokens/completion_tokens(OpenAI 语义)
  prepareBody(bodyObj) {
    if (bodyObj?.stream === true) return { ...bodyObj, stream_options: { ...(bodyObj.stream_options || {}), include_usage: true } };
    return bodyObj;
  },
  upstreamHeaders(apiKey) {
    return { 'authorization': `Bearer ${apiKey}` };
  },
  grabUsage(d, acc) {
    if (d?.usage) openaiGrab(d.usage, acc);
    if (d?.model) acc.served = acc.served || d.model;
  },
  grabBodyUsage(d, acc) {
    if (d?.usage) openaiGrab(d.usage, acc);
    if (d?.model) acc.served = d.model || acc.served;
  },
  // OpenAI 协议的工具报错形态(2026-11-05 修,打通 Cursor 等 openai 接入面的 P2 证据升级;
  // Qoder 主流量走 anthropic 路径原本就通,本实现服务 openai 格式接入面):
  // role:"tool" 消息无结构化 is_error,只能按内容形态认——
  //   ① content 是 JSON 且带 error/errno 字段(结构化失败,最可靠);
  //   ② 文本命中报错形态(ERROR_SHAPE_RE 同款:堆栈帧/异常类名/errno/panic/timeout)。
  // 计数与 anthropic 同口径:**最后一条消息是 tool 才查**(本轮新到的工具结果);
  //   末尾是人话轮(报错后用户已插话)→ 0,历史报错不顶满 streak。
  // 保守性:宁可漏认(0)不可误认——误认会把正常工具输出当失败,凭空烧一次升档冷读。
  countToolErrors(messages) {
    const last = messages && messages.length ? messages[messages.length - 1] : null;
    if (!last || last.role !== 'tool') return 0;
    // 末尾连续的 tool 消息组(parallel tool calls 同轮落多条)
    let j = messages.length - 1;
    let errs = 0;
    while (j >= 0 && messages[j] && messages[j].role === 'tool') {
      if (openaiToolLooksError(messages[j])) errs += 1;
      j -= 1;
    }
    return errs;
  },
  // 同参重复调用检测(2026-11-05 A 项):openai 形态的 tool_calls(函数名+arguments)+ 同结果实锤
  countRepeatCalls(messages) { return countRepeatCalls(messages, openaiToolCalls, openaiToolResults); },
};

/** OpenAI role:"tool" 消息是否形似报错(无 is_error 标记下的保守形态判定;文本侧与 anthropic
 *  tool_result 同款两级形态锚,2026-11-06 收紧)。 */
function openaiToolLooksError(m) {
  const c = m && m.content;
  const text = typeof c === 'string' ? c : Array.isArray(c)
    ? c.map((b) => (typeof b === 'string' ? b : (b && b.text) || '')).join('\n')
    : '';
  if (!text.trim()) return false;
  // 结构化失败:content 是 JSON 且带 error/errno 字段(error 值非空才算)
  try {
    const j = JSON.parse(text);
    if (j && typeof j === 'object') {
      if (j.error) return true;
      if (Number.isFinite(Number(j.errno)) && Number(j.errno) !== 0) return true;
      return false;
    }
  } catch { /* 非 JSON 走形态判定 */ }
  return toolTextLooksError(text);
}

function openaiGrab(u, acc) {
  acc.usageRaw = u;
  // 缓存段判定:chat-completions 在 prompt_tokens_details.cached_tokens,Responses 在
  // input_tokens_details.cached_tokens(2026-11-24 补);部分兼容网关沿用 anthropic 风格字段名,一并认
  if ((u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object' && 'cached_tokens' in u.prompt_tokens_details)
    || (u.input_tokens_details && typeof u.input_tokens_details === 'object' && 'cached_tokens' in u.input_tokens_details)
    || 'cache_read_input_tokens' in u || 'cache_creation_input_tokens' in u) acc.cacheReported = true;
  acc.inTok = num(u.prompt_tokens) ?? num(u.input_tokens) ?? acc.inTok;
  acc.inTokInclCache = true; // OpenAI/Responses 语义:inTok=总输入,cacheRead 是其子集(B1;计价端 inputSplit 拆分)
  acc.outTok = num(u.completion_tokens) ?? num(u.output_tokens) ?? acc.outTok;
  acc.cacheRead = num(u.prompt_tokens_details?.cached_tokens) ?? num(u.input_tokens_details?.cached_tokens) ?? num(u.cache_read_input_tokens) ?? acc.cacheRead;
  acc.cacheWrite = num(u.cache_creation_input_tokens) ?? acc.cacheWrite;
}

/**
 * OpenAI Responses 协议适配器(2026-11-24;ZCode api.type=openai-responses 的内置模板:
 * OpenAI / xAI / opencode 等)。与 Chat Completions 的差异与映射:
 *   - 请求体用 `input`(字符串或 item 数组)而非 messages;系统提示在顶层 `instructions`;
 *   - item 形态:role 消息(content 为 input_text/output_text 块)、function_call、function_call_output、reasoning;
 *   - 用量 `usage.input_tokens/output_tokens`,缓存段 `input_tokens_details.cached_tokens`;
 *   - 流式是 `{type:'response.*', response:{...}}` 事件,用量随 `response.completed` 一起到(无需 stream_options)。
 * 决策内核只认 messages:messagesOf 把 input 归一成 chat 风格(function_call→assistant tool_use、
 * function_call_output→role:'tool'),其余钩子直接复用 chat 版;响应体/事件原样透传,不改写。
 */
export const responsesAdapter = {
  name: 'openai-responses',
  pathSuffix: '/responses',
  isChatRequest(url) { return typeof url === 'string' && url.endsWith('/responses'); },
  messagesOf(bodyObj) {
    const input = bodyObj?.input;
    if (typeof input === 'string') return [{ role: 'user', content: input }];
    if (!Array.isArray(input)) return null;
    const out = [];
    for (const it of input) {
      if (!it || typeof it !== 'object') continue;
      if (it.type === 'function_call') {
        out.push({ role: 'assistant', content: [{ type: 'tool_use', id: it.call_id || it.id || '', name: it.name || '', input: it.arguments }] });
        continue;
      }
      if (it.type === 'function_call_output') {
        const o = it.output;
        out.push({ role: 'tool', tool_call_id: it.call_id || '', content: typeof o === 'string' ? o : JSON.stringify(o ?? '') });
        continue;
      }
      if (it.type === 'reasoning') continue; // 思考项不参与轮型判定
      const role = it.role === 'developer' ? 'system' : String(it.role || 'user');
      const c = it.content;
      if (typeof c === 'string') out.push({ role, content: c });
      else if (Array.isArray(c)) {
        out.push({
          role,
          content: c.filter((b) => b && typeof b.text === 'string' && (b.type === 'input_text' || b.type === 'output_text' || b.type === 'text'))
            .map((b) => b.text).join('\n'),
        });
      } else out.push({ role, content: '' });
    }
    return out;
  },
  lastMessageKind(messages) { return openaiAdapter.lastMessageKind(messages); },
  lastHumanText(messages) { return openaiAdapter.lastHumanText(messages); },
  convKeyMaterial(bodyObj, reqUrl = '') {
    const msgs = this.messagesOf(bodyObj) || [];
    const sys = String(bodyObj?.instructions || '');
    const first = msgs.find((m) => m && m.role === 'user');
    return `${first ? String(first.content || '') : ''}|${sys.slice(0, 400)}|${reqUrl}`;
  },
  prepareBody(bodyObj) { return bodyObj; }, // Responses 流式用量随 completed 事件自带,无 stream_options
  upstreamHeaders(apiKey) { return { authorization: `Bearer ${apiKey}` }; },
  grabUsage(d, acc) {
    const r = d?.response || d; // response.completed 等事件把响应对象包在 response 字段里
    if (r?.usage) openaiGrab(r.usage, acc);
    if (r?.model) acc.served = acc.served || r.model;
  },
  grabBodyUsage(d, acc) {
    if (d?.usage) openaiGrab(d.usage, acc);
    if (d?.model) acc.served = d.model || acc.served;
  },
  countToolErrors(messages) { return openaiAdapter.countToolErrors(messages); },
  countRepeatCalls(messages) { return countRepeatCalls(messages, openaiToolCalls, openaiToolResults); },
};

const PROTOCOL_ADAPTERS = [anthropicAdapter, openaiAdapter, responsesAdapter];

/** 按请求 URL 分派协议适配器;无可匹配端点返回 null(该请求透传不改写)。 */
export function pickProtocolAdapter(url) {
  // SDK 可附加查询串(例如 /v1/messages?beta=true),只按路径识别协议,转发仍保留原查询串。
  const pathname = typeof url === 'string' ? url.split(/[?#]/, 1)[0] : '';
  for (const a of PROTOCOL_ADAPTERS) if (a.isChatRequest(pathname)) return a;
  return null;
}

const ADAPTER_BY_NAME = Object.fromEntries(PROTOCOL_ADAPTERS.map((a) => [a.name, a]));

// ---------- 协议桥(仅显式模型;auto 连续激活段恒走严格同协议透传) ----------
// 红线(用户定):**上下文输入/输出逐字保真** —— 系统提示、每轮消息、工具定义与参数、工具结果、
// 模型输出 token 全部原样搬运;桥只换信封(路径/鉴权头/字段名/事件名),不改写内容。
// fail-closed(用户定):thinking 块 / is_error 工具结果 / cache_control / 多模态块无法跨协议无损
// 映射 → 含这些内容的请求不跨协议选型(留在同协议池),绝不静默丢。
// canonical 形态 = anthropic 报文形(最富:system 字段 + content 块 + tool_use/tool_result)。

const LOSSY_BLOCK_TYPES = new Set(['thinking', 'redacted_thinking', 'image', 'input_image', 'image_url', 'audio', 'input_audio']);

/** 深扫请求体,报告无法跨协议无损映射的内容。纯函数,单次遍历。 */
export function scanLossy(bodyObj) {
  const hit = { thinking: false, isError: false, cacheControl: false, multimodal: false };
  const walk = (v, depth) => {
    if (v == null || typeof v !== 'object' || depth > 24) return;
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
    for (const [k, val] of Object.entries(v)) {
      if (k === 'cache_control' && val != null) { hit.cacheControl = true; continue; }
      if (k === 'is_error' && val === true) { hit.isError = true; continue; }
      if (k === 'type' && typeof val === 'string') {
        if (val === 'thinking' || val === 'redacted_thinking') hit.thinking = true;
        else if (LOSSY_BLOCK_TYPES.has(val)) hit.multimodal = true;
      }
      walk(val, depth + 1);
    }
  };
  walk(bodyObj, 0);
  return hit;
}

const parseArgs = (s) => { try { return typeof s === 'string' ? JSON.parse(s) : (s ?? {}); } catch { return {}; } };
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (typeof b === 'string' ? b : (b && b.text) || '')).join('\n') : String(c ?? ''));

/** 入站请求体 → canonical(anthropic 形)。内容逐字搬运;多文本块按序 join('\n')。 */
function chatToCanonical(b) {
  const sys = [];
  const messages = [];
  for (const m of b.messages || []) {
    if (!m) continue;
    if (m.role === 'system' || m.role === 'developer') { sys.push(textOf(m.content)); continue; }
    if (m.role === 'tool') {
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: m.tool_call_id || '', content: textOf(m.content) }] });
      continue;
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const blocks = [];
      const text = textOf(m.content);
      if (text) blocks.push({ type: 'text', text });
      for (const tc of m.tool_calls) blocks.push({ type: 'tool_use', id: tc.id || '', name: tc.function?.name || '', input: parseArgs(tc.function?.arguments) });
      messages.push({ role: 'assistant', content: blocks });
      continue;
    }
    messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: typeof m.content === 'string' ? m.content : textOf(m.content) });
  }
  return {
    model: b.model,
    system: sys.length ? sys.join('\n') : undefined,
    messages,
    tools: Array.isArray(b.tools) ? b.tools.map((t) => ({ name: t.function?.name ?? t.name, description: t.function?.description ?? t.description, input_schema: t.function?.parameters ?? t.parameters })) : undefined,
    tool_choice: b.tool_choice && b.tool_choice !== 'none' ? (b.tool_choice.type === 'function' ? { type: 'tool', name: b.tool_choice.function?.name } : { type: b.tool_choice.type === 'required' ? 'any' : b.tool_choice.type }) : undefined,
    max_tokens: b.max_tokens, temperature: b.temperature, top_p: b.top_p,
    stop_sequences: b.stop != null ? (Array.isArray(b.stop) ? b.stop : [b.stop]) : undefined,
    stream: b.stream,
  };
}

function responsesToCanonical(b) {
  const messages = [];
  const input = typeof b.input === 'string'
    ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: b.input }] }]
    : (Array.isArray(b.input) ? b.input : []);
  for (const it of input) {
    if (!it || typeof it !== 'object') continue;
    if (it.type === 'function_call') { messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: it.call_id || it.id || '', name: it.name || '', input: parseArgs(it.arguments) }] }); continue; }
    if (it.type === 'function_call_output') { messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: it.call_id || '', content: textOf(it.output) }] }); continue; }
    if (it.type === 'reasoning') continue; // scanLossy 已 fail-closed,此处不再出现
    const role = it.role === 'assistant' ? 'assistant' : 'user';
    const c = it.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n') : '';
    messages.push({ role, content: text });
  }
  return {
    model: b.model,
    system: b.instructions || undefined,
    messages,
    tools: Array.isArray(b.tools) ? b.tools.filter((t) => t && (t.type === 'function' || !t.type)).map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) : undefined,
    max_tokens: b.max_output_tokens ?? b.max_tokens, temperature: b.temperature, top_p: b.top_p,
    stream: b.stream,
  };
}

/** canonical → 目标协议请求体。 */
function canonicalToChat(c) {
  const messages = [];
  if (c.system) messages.push({ role: 'system', content: typeof c.system === 'string' ? c.system : c.system.map((x) => x.text || '').join('\n') });
  for (const m of c.messages || []) {
    if (typeof m.content === 'string') { messages.push({ role: m.role, content: m.content }); continue; }
    const texts = [];
    const toolCalls = [];
    const toolMsgs = [];
    for (const blk of m.content || []) {
      if (!blk) continue;
      if (blk.type === 'text') texts.push(blk.text || '');
      else if (blk.type === 'tool_use') toolCalls.push({ id: blk.id, type: 'function', function: { name: blk.name, arguments: JSON.stringify(blk.input ?? {}) } });
      else if (blk.type === 'tool_result') toolMsgs.push({ role: 'tool', tool_call_id: blk.tool_use_id, content: textOf(blk.content) });
    }
    if (toolCalls.length) {
      messages.push({ role: m.role, content: texts.join('\n') || null, tool_calls: toolCalls });
      messages.push(...toolMsgs);
    } else {
      // S14-R2-N1(2026-12-20):tool 消息必须紧跟 assistant tool_calls(OpenAI 契约);
      // 混合块 [tool_result, text] 时先落 tool 结果,残余文本挪后(语义仍为同轮补充)。
      messages.push(...toolMsgs);
      if (texts.length) messages.push({ role: m.role, content: texts.join('\n') });
    }
  }
  return {
    model: c.model, messages,
    tools: Array.isArray(c.tools) ? c.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } })) : undefined,
    tool_choice: c.tool_choice ? (c.tool_choice.type === 'tool' ? { type: 'function', function: { name: c.tool_choice.name } } : { type: c.tool_choice.type === 'any' ? 'required' : c.tool_choice.type }) : undefined,
    max_tokens: c.max_tokens, temperature: c.temperature, top_p: c.top_p,
    stop: c.stop_sequences, stream: c.stream,
  };
}

function canonicalToResponses(c) {
  const input = [];
  for (const m of c.messages || []) {
    if (typeof m.content === 'string') { input.push({ type: 'message', role: m.role, content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: m.content }] }); continue; }
    for (const blk of m.content || []) {
      if (!blk) continue;
      if (blk.type === 'text') input.push({ type: 'message', role: m.role, content: [{ type: m.role === 'assistant' ? 'output_text' : 'input_text', text: blk.text || '' }] });
      else if (blk.type === 'tool_use') input.push({ type: 'function_call', call_id: blk.id, name: blk.name, arguments: JSON.stringify(blk.input ?? {}) });
      else if (blk.type === 'tool_result') input.push({ type: 'function_call_output', call_id: blk.tool_use_id, output: textOf(blk.content) });
    }
  }
  return {
    model: c.model,
    instructions: c.system ? (typeof c.system === 'string' ? c.system : c.system.map((x) => x.text || '').join('\n')) : undefined,
    input,
    tools: Array.isArray(c.tools) ? c.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema })) : undefined,
    max_output_tokens: c.max_tokens, temperature: c.temperature, top_p: c.top_p, stream: c.stream,
  };
}

/** 跨协议请求桥:入站体 → canonical → 上游协议体。同协议直通;未知对 → fail。 */
export function bridgeRequest(inboundAdapter, targetAdapter, bodyObj) {
  if (!inboundAdapter || !targetAdapter || inboundAdapter.name === targetAdapter.name) return { body: bodyObj };
  const toC = inboundAdapter.name === 'openai' ? chatToCanonical : inboundAdapter.name === 'openai-responses' ? responsesToCanonical : (b) => b; // anthropic = canonical 本形
  const fromC = targetAdapter.name === 'openai' ? canonicalToChat : targetAdapter.name === 'openai-responses' ? canonicalToResponses : (c) => c;
  if (!toC || !fromC) return { fail: `无跨协议桥:${inboundAdapter.name}->${targetAdapter.name}` };
  const body = fromC(toC(bodyObj));
  if (bodyObj.stream === true) body.stream = false; // v1:跨协议强制上游非流式,整包转换后按需合成流
  return { body };
}

// ---------- 响应桥(上游协议体 → 入站协议体;usage 字段同步换算) ----------

function chatResponseToCanonical(b) {
  const msg = b.choices?.[0]?.message || {};
  const blocks = [];
  const text = textOf(msg.content);
  if (text) blocks.push({ type: 'text', text });
  for (const tc of msg.tool_calls || []) blocks.push({ type: 'tool_use', id: tc.id || '', name: tc.function?.name || '', input: parseArgs(tc.function?.arguments) });
  const fr = b.choices?.[0]?.finish_reason;
  const stopReason = fr === 'length' ? 'max_tokens' : (fr === 'tool_calls' || fr === 'function_call') ? 'tool_use' : 'end_turn';
  const u = b.usage || {};
  // 20261126-S14-R2-N3(2026-12-20 T1):anthropic 语义 input_tokens 不含缓存命中段;上游 prompt_tokens 含 cached,
  // 原样填 input 再填 cache_read 会让客户端可见 input+cache_read 双计缓存(prompt=1000/cached=800 应为 200+800)。
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    id: b.id, model: b.model, role: 'assistant', type: 'message', content: blocks, stop_reason: stopReason,
    usage: { input_tokens: u.prompt_tokens == null ? null : Math.max(0, u.prompt_tokens - cached), output_tokens: u.completion_tokens ?? null, cache_read_input_tokens: u.prompt_tokens_details?.cached_tokens ?? undefined },
  };
}

function responsesResponseToCanonical(b) {
  const blocks = [];
  for (const it of b.output || []) {
    if (!it) continue;
    if (it.type === 'message') { const t = (it.content || []).filter((p) => p && typeof p.text === 'string').map((p) => p.text).join('\n'); if (t) blocks.push({ type: 'text', text: t }); }
    else if (it.type === 'function_call') blocks.push({ type: 'tool_use', id: it.call_id || it.id || '', name: it.name || '', input: parseArgs(it.arguments) });
    // reasoning 项不进客户端视图(上游内部思考;anthropic 形无对应容器,丢弃已在本方向语义内)
  }
  const stopReason = b.status === 'incomplete' && b.incomplete_details?.reason === 'max_output_tokens' ? 'max_tokens' : 'end_turn';
  const u = b.usage || {};
  // 20261126-S14-R2-N3(2026-12-20 T1):同 chatResponseToCanonical——Responses input_tokens 含 cached,减后再填
  const cachedR = u.input_tokens_details?.cached_tokens ?? 0;
  return {
    id: b.id, model: b.model, role: 'assistant', type: 'message', content: blocks, stop_reason: stopReason,
    usage: { input_tokens: u.input_tokens == null ? null : Math.max(0, u.input_tokens - cachedR), output_tokens: u.output_tokens ?? null, cache_read_input_tokens: u.input_tokens_details?.cached_tokens ?? undefined },
  };
}

function canonicalToChatResponse(c) {
  const text = (c.content || []).filter((x) => x.type === 'text').map((x) => x.text || '').join('\n');
  const toolCalls = (c.content || []).filter((x) => x.type === 'tool_use').map((x) => ({ id: x.id, type: 'function', function: { name: x.name, arguments: JSON.stringify(x.input ?? {}) } }));
  const fr = c.stop_reason === 'max_tokens' ? 'length' : c.stop_reason === 'tool_use' ? 'tool_calls' : 'stop';
  const u = c.usage || {};
  return {
    id: c.id || 'bridge', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: c.model,
    choices: [{ index: 0, message: { role: 'assistant', content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }, finish_reason: fr }],
    usage: { prompt_tokens: u.input_tokens ?? 0, completion_tokens: u.output_tokens ?? 0, total_tokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0) },
  };
}

function canonicalToResponsesResponse(c) {
  const output = [];
  for (const blk of c.content || []) {
    if (blk.type === 'text') output.push({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: blk.text || '' }] });
    else if (blk.type === 'tool_use') output.push({ type: 'function_call', call_id: blk.id, name: blk.name, arguments: JSON.stringify(blk.input ?? {}) });
  }
  const u = c.usage || {};
  return {
    id: c.id || 'bridge', object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model: c.model, output,
    usage: { input_tokens: u.input_tokens ?? 0, output_tokens: u.output_tokens ?? 0, total_tokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0) },
  };
}

/** 跨协议响应桥:上游协议体 → 入站协议体。 */
export function bridgeResponse(inboundAdapter, targetAdapter, upstreamBody) {
  const toC = targetAdapter.name === 'openai' ? chatResponseToCanonical : targetAdapter.name === 'openai-responses' ? responsesResponseToCanonical : (b) => b;
  const fromC = inboundAdapter.name === 'openai' ? canonicalToChatResponse : inboundAdapter.name === 'openai-responses' ? canonicalToResponsesResponse : (c) => c;
  return fromC(toC(upstreamBody));
}

/** 跨协议 + 客户端要流式:整包转换后合成最小 SSE(文本逐字,无增量打字机)。 */
export function synthesizeStream(inboundAdapter, clientBody) {
  const ev = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  if (inboundAdapter.name === 'anthropic') {
    const parts = [
      ev('message_start', { type: 'message_start', message: { id: clientBody.id, type: 'message', role: 'assistant', model: clientBody.model, content: [], usage: { input_tokens: clientBody.usage?.input_tokens ?? 0, output_tokens: 0 } } }),
    ];
    let idx = 0;
    for (const blk of clientBody.content || []) {
      if (blk.type === 'text') {
        parts.push(ev('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } }));
        parts.push(ev('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: blk.text || '' } }));
      } else if (blk.type === 'tool_use') {
        parts.push(ev('content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: blk.id, name: blk.name, input: {} } }));
        parts.push(ev('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(blk.input ?? {}) } }));
      } else continue;
      parts.push(ev('content_block_stop', { type: 'content_block_stop', index: idx }));
      idx += 1;
    }
    parts.push(ev('message_delta', { type: 'message_delta', delta: { stop_reason: clientBody.stop_reason || 'end_turn', stop_sequence: null }, usage: { output_tokens: clientBody.usage?.output_tokens ?? 0 } }));
    parts.push(ev('message_stop', { type: 'message_stop' }));
    return parts.join('');
  }
  if (inboundAdapter.name === 'openai') {
    // S14-R2-N2(2026-12-20):openai 入站流式跨协议桥此前丢弃 tool_calls(客户端拿 finish_reason=tool_calls
    // 却无调用体 → 工具链断)。补 delta.tool_calls(整包一次性,index 递增),content 空时置 null。
    const msg = clientBody.choices?.[0]?.message || {};
    const delta = { role: 'assistant', content: msg.content ?? null };
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      delta.tool_calls = msg.tool_calls.map((tc, i) => ({ index: i, ...tc }));
    }
    const chunk = {
      id: clientBody.id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: clientBody.model,
      choices: [{ index: 0, delta, finish_reason: clientBody.choices?.[0]?.finish_reason ?? null }],
    };
    return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
  }
  const text = ((clientBody.output || []).find((x) => x.type === 'message')?.content || []).map((p) => p.text || '').join('');
  return [
    ev('response.created', { type: 'response.created', response: { id: clientBody.id, object: 'response', model: clientBody.model } }),
    ev('response.output_text.delta', { type: 'response.output_text.delta', delta: text }),
    ev('response.completed', { type: 'response.completed', response: clientBody }),
  ].join('');
}

// 便捷导出(Anthropic 口径,测试与既有消费者使用;服务端走 pickProtocolAdapter 分派)
export function lastMessageKind(messages) { return anthropicAdapter.lastMessageKind(messages); }
export function lastHumanText(messages) { return anthropicAdapter.lastHumanText(messages); }

/** 客户端会话 ID 提取单源(20261210-S1-N1 审查修:此前与 autoSegmentKeyOf 各持一份逐字重复实现,
 *  加 header 名必双侧漏改——现收敛为本函数,convKeyOf 调用点与 autoSegmentKeyOf 共用)。
 *  取值序:body 常见键(session_id/sessionId/conversation_id/conversationId 及 metadata 同名)
 *  → 常见头(小写归一;Qoder 自定义供应商用无前缀 session-id,ZCode 用 x-session-id)。
 *  无 ID 返回 ''(调用方各自回落材料键/启发式键)。 */
function sessionIdOf(bodyObj, headers = {}) {
  const h = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [String(k).toLowerCase(), v]));
  const headerId = ['session-id', 'x-session-id', 'x-conversation-id', 'x-qoder-session-id', 'x-zcode-session-id', 'x-code-index-session-id']
    .map((k) => h[k]).find((v) => typeof v === 'string' && v.trim());
  return [bodyObj?.session_id, bodyObj?.sessionId, bodyObj?.conversation_id, bodyObj?.conversationId,
    bodyObj?.metadata?.session_id, bodyObj?.metadata?.sessionId, bodyObj?.metadata?.conversation_id, bodyObj?.metadata?.conversationId,
    headerId].find((v) => typeof v === 'string' && v.trim()) || '';
}

/** 会话键:材料串 → hash 入 2^24 桶。会话 ID 优先入键(20261210-S1-N1:无 ID 时两会话同材料
 *  碰撞共享阶段状态,r1Streak/errStreak/suppressedCount 互染);无 ID 回落材料键(旧口径)。 */
export function convKeyOf(bodyObj, reqUrl = '', adapter = anthropicAdapter, sessionId = '') {
  if (typeof sessionId === 'string' && sessionId.trim()) {
    return Math.abs(hash(`conv:id|${reqUrl}|${sessionId.trim()}`)) % 0xffffff;
  }
  return Math.abs(hash(adapter.convKeyMaterial(bodyObj, reqUrl))) % 0xffffff;
}

/**
 * auto 激活段键:跨协议端点识别同一会话,不含 req.url。
 * 优先采用客户端显式会话 ID(请求体/元数据/常见头);没有时用 host+首条用户文本+系统提示回退。
 * 回退是启发式键,两个会话若首轮材料完全相同会碰撞;此时宁可拒绝换协议,也不静默桥接。
 */
export function autoSegmentKeyOf(bodyObj, { host = '', adapter = anthropicAdapter, headers = {} } = {}) {
  const id = sessionIdOf(bodyObj, headers); // 20261210-S1-N1 审查修:与 convKeyOf 共用提取单源,不再各持一份
  if (id) return `auto:${Math.abs(hash(`${host}|id|${id.trim()}`)) % 0xffffff}`;
  const msgs = typeof adapter?.messagesOf === 'function' ? adapter.messagesOf(bodyObj) || [] : [];
  const first = msgs.find((m) => m && m.role === 'user');
  const sys = adapter?.name === 'openai-responses' ? String(bodyObj?.instructions || '')
    : (adapter?.name === 'anthropic' ? textOf(bodyObj?.system)
      : textOf(msgs.find((m) => m && (m.role === 'system' || m.role === 'developer'))?.content));
  return `auto:${Math.abs(hash(`${host}|fallback|${textOf(first?.content)}|${sys}`)) % 0xffffff}`;
}

/** auto 严格同协议池:只保留明确声明该协议的供应商;未知协议不兜底(显式模型仍走旧宽松口径)。 */
export function upstreamsForAutoProtocol(upstreams, protocol) {
  if (!protocol) return upstreams;
  const providers = {};
  for (const [id, p] of Object.entries(upstreams?.providers || {})) {
    const list = Array.isArray(p?.protocols) ? p.protocols.map(String) : [];
    if (list.includes(protocol)) providers[id] = p;
  }
  const ingress = (Array.isArray(upstreams?.ingress) ? upstreams.ingress : []).filter((id) => providers[id]);
  return { ...(upstreams || {}), providers, ingress };
}

/** auto 段锁收尾:仅同一 generation 能修改;显式模型清锁后,旧在途 auto 成功不得复活锁。 */
function settleAutoProtocolLock(locks, key, generation, success, now = Date.now()) {
  const cur = locks.get(key);
  if (!key || !cur || cur.generation !== generation) return false;
  cur.pending = Math.max(0, Number(cur.pending || 0) - 1);
  if (success) { cur.established = true; cur.at = now; }
  else if (!cur.established && cur.pending === 0) locks.delete(key);
  return cur.established === true;
}

/** 阶段表回收:空闲超限删除,超量按最旧淘汰。 */
export function prunePhases(state, now = Date.now(), { idleMs = PHASE_IDLE_MS, max = PHASE_MAX } = {}) {
  for (const [k, v] of state) if (!v || !(Number(v.at || 0) > now - idleMs)) state.delete(k);
  if (state.size > max) {
    const entries = [...state.entries()].sort((a, b) => (Number(a[1]?.at || 0) - Number(b[1]?.at || 0)));
    for (const [k] of entries.slice(0, state.size - max)) state.delete(k);
  }
  return state.size;
}

// ---------- upstream 快照与解析 ----------

/**
 * 从宿主自定义供应商清单抓真实 baseUrl/key/模型清单快照(切 baseUrl 前运行一次)。
 * 幂等合并:baseUrl 已指向本代理(127.0.0.1)的供应商 = 入口供应商,真实上游从**上一次快照**继承
 * (切 baseUrl 后客户端配置里已无真实地址,不继承就会丢失转发目标)——此前直接跳过这类条目,
 * 导致代理不知道自己是从哪个供应商进来的,sticky 请求只能按模型名"第一个持有者"乱发(H1/H4 根因)。
 *
 * 宿主差异(读哪份文件、字段形态、协议字段、enabled 语义、UI 优先序)单源在各宿主 HostSpec 的
 * routing.readProviders(hosts/zcode.mjs、hosts/qoder.mjs,阶段三 2026-12-04 迁出;此前内联于本函数与
 * readQoderProviders)。本函数只做宿主无关的引擎:按 ROUTING_HOST_IDS 序读各宿主 → 统一装配
 * (入口继承 / auto 虚拟名过滤 / 单模型开关 / 协议归一)。**产物与迁移前逐字节一致**,由
 * test/routing/hostRouting.test.mjs 的 golden 钉死(新增支持 auto 的宿主=补 HostSpec.routing,本函数零改动)。
 * 核心能力经 ctx 注入规格文件(readJson/resolveZcodeV2Dir):规格是叶子模块,不反向 import 核心(防环)。
 * 2026-12-18 用户裁定:Codex 放弃 auto 路由支持(保留省耗记账与 Memorix),已从 ROUTING_HOST_IDS 移出。
 */

export function snapshotUpstreams({ home = HOME, outFile = UPSTREAMS_FILE, zcodeV2Dir = null, sourceStamp, retainHosts = [], tokensaverProvidersFile = TOKENSAVER_PROVIDERS_FILE } = {}) {
  // 旧快照:入口供应商的继承源(生产路径=snapshot-refresh 先把旧快照拷到临时文件再调本函数;首装无快照 ⇒ 空表)
  const old = readJson(outFile) || { providers: {} };
  const providers = {};
  const ingress = [];
  const providerOrder = {};
  // 核心能力注入宿主规格(规格文件是叶子模块,不 import 核心):readJson(对象|null)/resolveZcodeV2Dir(→{dir})/defaultHome
  const ctx = { home, defaultHome: HOME, zcodeV2Dir, readJson, resolveZcodeV2Dir };
  const entries = [];
  const tsEntries = readTokensaverProviders({ file: tokensaverProvidersFile });
  // TokenSaver 独立自定义模型源(2026-12-16):tokensaver-providers.json 的条目也汇入统一清单
  // (host:'tokensaver' 仅审计标签,不再参与过滤——共享清单后所有 auto 宿主共用同一份 providers)。
  // 文件缺失/损坏 ⇒ fail-open 零条目,不阻断宿主清单采集。providerOrder 键恒存在(空=无源,与双端「未装不生成」不同)。
  for (const e of tsEntries) {
    entries.push({ host: 'tokensaver', e });
  }
  providerOrder.tokensaver = tsEntries.map((e) => e.providerId);
  for (const id of ROUTING_HOST_IDS) {
    const routing = HOSTS[id].routing;
    // 某一端配置损坏时只保留它上一次成功的清单,不能阻止另一端合法清空。
    if (retainHosts.includes(id)) {
      for (const [pid, p] of Object.entries(old.providers || {})) {
        if (p?.host !== id) continue;
        providers[pid] = p;
        if (p.ingress || old.ingress?.includes(pid)) ingress.push(pid);
      }
      providerOrder[id] = old.providerOrder?.[id] || [];
      continue;
    }
    // 未安装的可选宿主不生成空排序键,旧双端快照保持原形。
    if (routing.configExists && !routing.configExists({ ...ctx, exists: fs.existsSync })) continue;
    // (tokensaver 独立源不走宿主循环:它在函数开头已并入 entries,host 标签='tokensaver')
    if (typeof routing.readProviders !== 'function') continue;
    const res = routing.readProviders({ ...ctx, v2Dir: routing.resolveV2Dir ? routing.resolveV2Dir(ctx) : undefined });
    // 宿主 UI 供应商优先序(2026-11-05):ZCode 把拖动结果存 config.providerOrder(数组即 UI 顺序);
    // Qoder 无拖动序,取 settings.json providers 的文件键序兜底。同名模型取序 = providerPriority(配置)
    // 优先,未进表者按此序——UI 把谁排前,冷却滑动就先耗谁的额度。键序=ROUTING_HOST_IDS 序(zcode 先于 qoder)。
    providerOrder[id] = res.providerOrder;
    for (const e of res.providers) entries.push({ host: id, e });
  }
  // 代理按 /apps/<host> 只在该宿主自己的清单里路由,继承入口时也必须核对归属。
  // 条目序=ROUTING_HOST_IDS 序 × 各宿主清单序 ⇒ providers 键序与 ingress 序均与迁移前一致。
  for (const { host, e } of entries) {
    const raw = e.baseUrl.replace(/\/+$/, '');
    if (!raw) continue;
    const models = e.models;
    const pid = e.providerId;
    // auto 虚拟档(客户端只选它):不进快照的 models(它不是可转发模型),但仍是入口。
    // 判定收窄(2026-12-12 用户裁定):只有「127.0.0.1 且端口=本形态代理端口」才是代理自身入口;
    // 旧口径「127.0.0.1 一律跳过」会误伤本机回环地址的合法上游(如 Strata 本地引擎 127.0.0.1:47831),
    // 导致其模型不进快照、主力模型下拉不显示。路径不参与判断。
    // 两形态端口经 config 的 portsFor 派生(不写字面量,守 portCleanup 的端口单源纪律)
    let base = raw;
    let apiKey = e.apiKey;
    let isIngress = false;
    const proxySelfRe = new RegExp(`:(?:${portsFor(true).proxy}|${portsFor(false).proxy})(?:/|$)`);
    const isProxySelf = raw.includes('127.0.0.1') && proxySelfRe.test(raw);
    if (isProxySelf) {
      const prev = old.providers?.[pid];
      // 共享清单(2026-12-16):入口继承不再核对宿主归属(host 标签仅审计),只要求旧条目是真实上游。
      if (!prev || !prev.baseUrl || proxySelfRe.test(prev.baseUrl)) continue;
      base = prev.baseUrl;
      apiKey = prev.apiKey || apiKey;
      isIngress = true;
    }
    const listed = models.filter((m) => !isAutoModelName(m));
    providers[pid] = {
      baseUrl: base,
      apiKey,
      providerName: e.providerName || '', // 客户端显示名(2026-12-12 用户令);Qoder 无此字段=空串,消费端回落 providerId
      // 协议标签(2026-11-24 用户定):客户端自定义条目的 API 格式字段是真源——规格以 protocolHint 指明读哪个
      // 字段(ZCode=config.api.type;Qoder=条目 protocol),引擎统一归一。
      // 空数组 = 未知(宽松不筛,兼容旧快照/缺字段条目);旧死字段 anthropic:(URL 后缀启发式)已删。
      protocols: normalizeProtocols(e.protocolHint),
      // 单模型开关(2026-11-05):ZCode 关掉厂商下某个模型 = enabled:false,清单不随开关变化 ⇒ 快照必须过滤,
      // 否则关掉的模型仍被 auto 路由调用(规格以 modelEnabled 注入;Qoder 无此表,存在即启用)。
      models: e.modelEnabled ? listed.filter((m) => e.modelEnabled(m)) : listed,
      enabled: e.enabled,
      host,
      ...(isIngress ? { ingress: true } : {}),
    };
    if (isIngress) ingress.push(pid);
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  // proxyPort(2026-12-03 端口分域):快照记下本形态代理端口,供 snapshot-refresh 的快路径守卫
  // 判断「升级后端口是否已对齐」——旧快照无此字段时按不符处理,放行一次刷新(向后兼容)。
  // version 7(2026-12-16):共享模型清单——ZCode 条目加 zcode: 前缀、新增 tokensaver: 独立源、
  // providerOrder 增 tokensaver 键;协议筛选改由代理请求链路按 config.autoProtocol 完成(快照不再承担隔离)。
  atomicWriteFileSync(outFile, JSON.stringify({ version: 7, snapshottedAt: Date.now(), proxyPort: PROXY_PORT, providers, ingress, providerOrder, sourceStamp }, null, 1) + '\n');
  return { providers: Object.keys(providers).length, ingress, providerOrder, outFile };
}

/**
 * 按请求宿主过滤路由清单。
 * 2026-11-24 起实现单源迁至 modelRoute.mjs(doctor/CLI 查询端同口径),此处仅转发导出。
 */
export { upstreamsForHost } from './modelRoute.mjs';

/** model → 拥有它的供应商条目(真实 upstream),不含指向代理自身的条目。 */
export function resolveUpstreamForModel(model, upstreams, protocols = null) {
  const cands = [];
  for (const [providerId, p] of Object.entries(upstreams.providers || {})) {
    if ((p.models || []).includes(model) && p.enabled !== false && p.apiKey) {
      cands.push({ providerId, ...p });
    }
  }
  if (!cands.length) return null;
  if (protocols) {
    // 协议感知(2026-11-24):优先挑协议匹配的上游(未知协议宽松,仍可被选中);
    // 一个都不匹配 → 不发(零互译前提下必 404),交由调用方 502。
    const match = cands.filter((c) => providerAllowsProtocol(c, protocols));
    return match.length ? match[0] : null;
  }
  return cands[0];
}

/**
 * 无入口信息时的上游解析(S1-N2,20261204 夜审):只认真正持有目标模型的供应商。
 * 无持有者→空哨兵 502,绝不把正文盲发给不持有目标模型的第三方账户(错模型/白付 token/外泄);
 * 有持有者但协议不符也走空哨兵并说清原因(必 404,不如本地 502)。
 */
function resolveNoIngressUpstream(model, upstreams, protocols, allowUnlisted = false) {
  const hit = resolveUpstreamForModel(model, upstreams, protocols);
  if (hit) return hit;
  const empty = { baseUrl: '', apiKey: '', protocols: [], models: [] };
  if (allowUnlisted) {
    // 显式开关(config.modelRouting.allowUnlistedPassthrough)才允许透传:只挑协议匹配、启用且有 key 的上游,
    // 并强制 modelNotListed 标记,账本可诊断"打给了未列该模型的账号"。
    for (const [providerId, p] of Object.entries(upstreams?.providers || {})) {
      if (p.enabled !== false && p.apiKey && (!protocols || providerAllowsProtocol(p, protocols))) {
        return { providerId, ...p, modelNotListed: true };
      }
    }
  }
  const holder = resolveUpstreamForModel(model, upstreams, null);
  if (holder) return { ...empty, why: `持有该模型的上游协议与入站不符(${(protocols || []).join('/')})` };
  return { ...empty, why: '无入口信息且无供应商持有该模型(拒绝跨账户盲发)' };
}

/**
 * 选转发目标。优先级:
 *   ① 决策钉住的供应商(存在 + enabled + 有 key + 持有该模型);
 *   ② **入口供应商**(客户端把 baseUrl 切到代理的那几个)——请求必经它进来,sticky 请求就该钉它,
 *      绝不按模型名"快照键序第一个持有者"漂到别人的账户(H1);
 *   ③ 模型不在入口清单(客户端自选了入口供应商没列的模型)→ 仍发给入口供应商的真实上游,
 *      让"这个账号没有这个模型"的错误由它自己返回,**绝不越权打到另一个账户**(H4);
 *   ④ 无入口信息(未切 baseUrl 的裸用场景)→ 退回按模型名找持有者。
 * 协议感知(2026-11-24):protocols 已知时,**已知协议不符的入口不发**——把 anthropic 报文
 *   送给只懂 openai 的入口必然 404,不如本地 502 把原因说清;未知协议(protocols=[])宽松算匹配。
 *   入口全都不匹配 → 空哨兵 502,仍不越权打别家账户(H4 红线不变)。
 */
export function pickUpstream({ providerId, model, upstreams, protocols = null, allowUnlisted = false } = {}) {
  const ups = upstreams?.providers || {};
  const ingress = ingressProviders(upstreams);
  // 20261126-S3-N7(2026-12-20 T1):独立拒绝回环自指——污染/手改快照若把 baseUrl 指回本代理端口,
  // 转发会绕回自身形成环路。与 snapshotUpstreams 的 isProxySelf 同口径(127.0.0.1 且端口=两形态代理端口)。
  const loopRe = new RegExp(`127\\.0\\.0\\.1|localhost|\\[::1\\]`, 'i');
  const selfPortRe = new RegExp(`:(?:${portsFor(true).proxy}|${portsFor(false).proxy})(?:/|$)`);
  const isSelfLoop = (p) => {
    const b = String(p?.baseUrl || '');
    return loopRe.test(b) && selfPortRe.test(b);
  };
  const ok = (id) => {
    const p = ups[id];
    return p && p.enabled !== false && !!p.apiKey && !isSelfLoop(p) ? p : null;
  };
  // 可用入口 = 协议匹配的入口(未知协议宽松算匹配);原 ingress 序保持不变
  const ingressOk = protocols ? ingress.filter((id) => providerAllowsProtocol(ups[id], protocols)) : ingress;
  if (providerId) {
    const p = ok(providerId);
    // 共享池(2026-12-16):钉住的供应商若**协议与池协议不符**,绝不回发给它——链解析按池协议筛,
    // 钉住者却在池外(如段内粘性模型/旧相位),照发必 404;转入下方「池内找持有者」路径。
    if (p && (p.models || []).includes(model) && (!protocols || providerAllowsProtocol(p, protocols))) return { providerId, ...p };
    // 钉住者协议不符(或已不持有)⇒ 在**协议匹配的池**里找该模型的持有者(共享清单跨宿主打通);
    // 找不到才落入下方入口/裸用路径。
    if (p && protocols) {
      const alt = resolveUpstreamForModel(model, ups, protocols);
      if (alt) return alt;
    }
    for (const id of ingressOk) {
      const q = ok(id);
      if (q && (q.models || []).includes(model)) return { providerId: id, ...q };
    }
    // H4(2026-11-09 夜审 S1-F2 修复):与无钉住路径对齐——模型不在入口清单仍只发入口供应商
    // (modelNotListed 让"这个账号没有这个模型"的错由它自己返回),绝不越权兜底到别的账户
    if (ingressOk.length) {
      const q = ok(ingressOk[0]);
      if (q) return { providerId: ingressOk[0], ...q, modelNotListed: true };
      // S1-F2(20261118):ingress 存在但全部不可用(disabled/无 key)→ 空上游走 502,
      // 绝不按模型名漂到同宿主其他账户(H4 红线;原 fallthrough 到 resolveUpstreamForModel 会越权)。
      return { baseUrl: '', apiKey: '', protocols: [], models: [], why: '入口供应商不可用(禁用或无 key)' };
    }
    if (ingress.length) {
      // 有入口但全都不匹配入站协议 → 不发(把 anthropic 报文送进 openai 端点必 404),
      // 也不漂到别家账户(H4 红线):本地 502 说清原因
      return { baseUrl: '', apiKey: '', protocols: [], models: [], why: `入口供应商协议与入站不符(${protocols.join('/')})` };
    }
    // 无入口信息(裸用代理场景)→ 只发真正持有该模型的供应商;无持有者走 502(S1-N2)
    return resolveNoIngressUpstream(model, upstreams, protocols, allowUnlisted);
  }
  for (const id of ingressOk) {
    const q = ok(id);
    if (q && (q.models || []).includes(model)) return { providerId: id, ...q };
  }
  if (ingressOk.length) {
    const q = ok(ingressOk[0]);
    if (q) return { providerId: ingressOk[0], ...q, modelNotListed: true };
    // S1-F2(20261118):无钉住路径同口径——ingress 全坏 → 空上游 502,不漂别账户
    return { baseUrl: '', apiKey: '', protocols: [], models: [], why: '入口供应商不可用(禁用或无 key)' };
  }
  if (ingress.length) {
    return { baseUrl: '', apiKey: '', protocols: [], models: [], why: `入口供应商协议与入站不符(${protocols.join('/')})` };
  }
  // 无入口且无钉住路径:同 S1-N2 口径,只认真正持有该模型的供应商,无持有者即空哨兵 502
  return resolveNoIngressUpstream(model, upstreams, protocols, allowUnlisted);
}

/**
 * auto 综合费率落地(2026-11-05,口径 A;2026-11-06 基准换挡:实际费 ÷ R3 基准费,R3=1x):
 * 每请求按 conv 累计进 data/usage/auto-blend.json(单文件最新会话覆盖,与 gate-notice 同先例),
 * prompt-guard 读它注入综合费率行。费率表(data/routing/model-prices.json)缺省时静默跳过。
 * fail-open:任何异常不写、不影响转发。
 */
export function updateAutoBlend({ dataDir = DATA_DIR, conv = null, row = null, priceTable = null, configPath = null } = {}) {
  try {
    if (!conv || !row || !priceTable) return null;
    const ro = mrRoutingOptions(configPath || path.join(DATA_DIR, 'code-index.config.json'));
    const blended = blendedRate({ rows: [row], priceTable, tierOf: (m) => tierOfModel(m, { modelTiers: ro.modelTiers, lightSuffixes: ro.lightSuffixes }) });
    if (!blended || (!blended.reqs && !blended.failed)) return null;
    const file = path.join(dataDir, 'usage', 'auto-blend.json');
    let cur = null;
    try { cur = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { cur = null; }
    if (!cur || cur.conv !== conv) {
      cur = { conv, at: Date.now(), reqs: 0, actualCost: 0, baseCost: 0, byTier: {}, failed: 0 };
    }
    cur.at = Date.now();
    cur.reqs += blended.reqs;
    cur.failed += blended.failed;
    // 累计保留全精度:4 位舍入会把小额会话成本吞成 0 → baseCost=0 → rate 变 null(2026-11-06 修);展示时才舍
    cur.actualCost += blended.actualCost;
    cur.baseCost += blended.baseCost;
    cur.rate = cur.baseCost > 0 ? Number((cur.actualCost / cur.baseCost).toFixed(3)) : null;
    for (const [t, v] of Object.entries(blended.byTier)) {
      const e = cur.byTier[t] = cur.byTier[t] || { reqs: 0, tokens: 0 };
      e.reqs += v.reqs;
      e.tokens += v.tokens;
    }
    // 全期累计段(2026-11-07 用户定案:注入行/模型名定影都改读全量口径——单会话倍率波动极大且
    // 会话内名字已定影,参考价值低)。首次缺失时从账本全量重算做种子,此后跨会话单调累计。
    // excludeRow(20261127 修 P0 S1-N2):调用方可能已把当前行 append 进账本(logProxyUsage 旧顺序、
    // 外部直调、崩溃重放),种子若含它则随后 += 会双计。按 ts+conv+served 排除当前行,保证种子=纯历史。
    if (!cur.global || typeof cur.global !== 'object') cur.global = seedGlobalBlend({ dataDir, priceTable, configPath, excludeRow: row });
    cur.global.actualCost = (Number(cur.global.actualCost) || 0) + blended.actualCost;
    cur.global.baseCost = (Number(cur.global.baseCost) || 0) + blended.baseCost;
    cur.global.reqs = (Number(cur.global.reqs) || 0) + blended.reqs;
    cur.global.failed = (Number(cur.global.failed) || 0) + blended.failed;
    for (const [t, v] of Object.entries(blended.byTier)) {
      const e = cur.global.byTier[t] = cur.global.byTier[t] || { reqs: 0, tokens: 0 };
      e.reqs += v.reqs;
      e.tokens += v.tokens;
    }
    cur.globalRate = cur.global.baseCost > 0 ? Number((cur.global.actualCost / cur.global.baseCost).toFixed(3)) : null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWriteFileSync(file, JSON.stringify(cur)); // 原子写(2026-11-10 二次审计 P1-3)
    // 名字刷新不在这里(2026-11-07 用户定案):动态显示名的唯一挂载点=会话开启钩子(auto.mjs
    // SessionStart),运行时不再刷——名字在会话生命周期内稳定,新会话开启才吸收最新费率。
    return cur;
  } catch { return null; }
}

/**
 * 全期倍率种子(2026-11-07 用户定案,注入行/模型名定影都改读全量口径):从代理账本
 * 全量重算 auto 流量的实际费与 R3 基准费(global 段缺失时一次性回填,此后增量累计)。
 * 行内 tier/servedTier 缺失的旧行按 served 模型名推档(与 updateAutoBlend 同口径)。
 * 只读账本,不写;算不出任何行返回零值。
 */
export function seedGlobalBlend({ dataDir = DATA_DIR, priceTable = null, configPath = null, excludeRow = null } = {}) {
  const out = { actualCost: 0, baseCost: 0, reqs: 0, failed: 0, byTier: {} };
  try {
    const ro = mrRoutingOptions(configPath || path.join(DATA_DIR, 'code-index.config.json'));
    const prices = priceTable || loadModelPrices({ dataDir });
    if (!prices?.tiers) return out;
    let rows = readJsonlSafe(path.join(dataDir, 'usage', 'proxy-usage.jsonl')).filter((r) => r.requested === AUTO_MODEL);
    // 排除当前行(20261127 修 P0 S1-N2):调用方随后会对它做一次增量累计,种子必须只含历史。
    // 匹配键 ts+conv+served(rec 无稳定 ID);只排除首个命中,避免同 ts 同模型的历史行被误删。
    if (excludeRow && excludeRow.ts != null) {
      const i = rows.findIndex((r) => r.ts === excludeRow.ts && r.conv === excludeRow.conv && r.served === excludeRow.served);
      if (i >= 0) rows = rows.slice(0, i).concat(rows.slice(i + 1));
    }
    const blended = blendedRate({ rows, priceTable: prices, tierOf: (m) => tierOfModel(m, { modelTiers: ro.modelTiers, lightSuffixes: ro.lightSuffixes }) });
    out.actualCost = blended.actualCost || 0;
    out.baseCost = blended.baseCost || 0;
    out.reqs = blended.reqs || 0;
    out.failed = blended.failed || 0;
    out.byTier = blended.byTier || {};
  } catch { /* 全量重算失败 = 从零开始累计 */ }
  return out;
}

function readJsonlSafe(p) {
  try { return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; }
}

/**
 * 门控通知文件 data/usage/gate-notice.json(2026-11-05):prompt-guard 据此在拦截连击中注入一次压缩建议。
 * 代理只在两类事件写:拦截(count/est 锚点;count===1 视为新连击,重置 suggested 注入标记)与疲劳放行(released)。
 * 钩子注入后回写 suggested=true ⇒ 同一连击不重复注入;上下文压缩后连击从 1 重新计数 ⇒ suggested 自然复位。
 * 单用户单文件,最新连击覆盖(多会话同拦时建议可能落进另一会话,可接受)。
 */
export function updateGateNotice({ dataDir = DATA_DIR, decision = null, est = 0, now = Date.now() } = {}) {
  const file = path.join(dataDir, 'usage', 'gate-notice.json');
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { prev = {}; }
  if (decision && decision.suppressed === 'switch-tax') {
    const count = Number(decision.nextPhase?.suppressedCount) || 1;
    const notice = {
      at: now,
      count,
      estFirst: Number(decision.nextPhase?.suppressedEst) || est,
      estLast: est,
      tier: decision.tier || null,
      suggested: count === 1 ? false : prev.suggested === true,
      released: false,
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWriteFileSync(file, JSON.stringify(notice)); // 原子写(2026-11-10 二次审计 P1-3)
    return notice;
  }
  if (decision && decision.gateRelease === true) {
    const notice = { ...prev, at: now, released: true };
    // 20261122-S1-N3(2026-12-20 T4):上梯疲劳放行同口径留痕——旧分支未建目录,首次写盘静默失败(文件缺失).
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); atomicWriteFileSync(file, JSON.stringify(notice)); } catch { /* 留痕失败不影响路由 */ }
    return notice;
  }
  return prev;
}

// ---------- turn 检测与改写决策(纯函数,与协议无关) ----------

/** 有值才出键:决策与阶段对象会被测试/账本按 deepEqual 比对,显式 undefined 键会造成假不等。 */
const provKey = (p) => (p ? { providerId: p } : {});
const baseProvKey = (p) => (p ? { baseProvider: p } : {});

/** 虚拟档位名(2026-11-02 用户定档):客户端唯一可选的模型档,真实模型由决策层决定,不支持手动指定档位。 */
export const AUTO_MODEL = 'auto';

/** auto 档位的 sticky 基准解析:最低有货档的链头(便宜体现在档位归属;链头=该档主力模型(配了的话),否则品牌优先序排序;冷却自动滑链)。纯函数可测。 */
export function resolveAutoBase({ tierChains = {}, providerPriority = [], providerOrder = [], aliases = {}, inventory = [], health = {} } = {}) {
  // v3 价带(2026-11-06):R1=flash/无后缀普通,池内理论恒有货;仍保留级联兜底(R1 空→R2→R3→R4),
  // 取"最低有货档"链头——auto 的 sticky 基准永远是当前池里最便宜的可路由模型。
  for (const t of ['R1', 'R2', 'R3', 'R4']) {
    const r = resolveTier(t, { cfg: { modelRouting: { chains: tierChains, providerPriority, providerOrder, aliases } }, inventory, health });
    if (r && r.modelId) return { modelId: r.modelId, providerId: r.providerId || null, warn: r.warn, tier: r.tier };
  }
  return { modelId: null, providerId: null, warn: '四档链全部为空', tier: null };
}

// ---------- TRAE auto 档动态模型路由已放弃(2026-11-28 用户裁定) ----------
// TRAE 的自定义模型清单在服务端(本地只有缓存,列表刷新即覆盖),取不到「工具内自定义模型清单」,
// 无法实现 auto 档的难度定档与换模型路由 ⇒ 放弃该能力,与 Cursor 同档:仅保留输入端节约/记账与
// memorix 跨会话记忆。此前实现的「镜像 ZCode 供应商成 host:trae 条目 / /apps/trae 前缀 / 进站
// 模型名归一化 / 空报文测试连接短路」已全部撤销(详见 tools/bugfix-sop.md 20261128 其七)。

export function decideTarget({ requestedModel, lastKind, diff = null, tierChains = null, providerPriority = [], providerOrder = [], aliases = {}, inventory, health, upstreams, phase = null, guard = null, contextBytes = 0, errStreak = 0, escalate = false, eagerR3 = false, loopStreak = 0, tierClassify = null, continuation = false, protocol = null, brandPriority = null, primaryModels = null } = {}) {
  const g = { ...DEFAULT_GUARD, ...(guard && typeof guard === 'object' ? guard : {}) };
  const inPhase = !!(phase && phase.model);
  // 档位分类配置(2026-11-06 v4):品牌三档表+轻量后缀(调用方注入,缺省=内置默认)
  const tcls = tierClassify && typeof tierClassify === 'object' ? { modelTiers: tierClassify.modelTiers, lightSuffixes: tierClassify.lightSuffixes } : {};
  // auto 档(2026-11-02):请求模型是虚拟名,没有"客户端所选真实模型"——
  // sticky 基准=R1 档链头解析;阶段/门控逻辑对 auto 同样成立(客户端恒发 auto,不存在"人工改档"路径)。
  const isAuto = requestedModel === AUTO_MODEL;
  // 四档链解析源(优先级:调用方 tierChains > 快照自派生)
  // 自派生口径与生产路径同源(2026-11-24):品牌优先序不再回落硬编码默认、provider 次级取序入链、
  // 入站协议已知时只把协议匹配的上游入链(未知协议宽松)。
  const tc = tierChains || deriveTierChains(upstreams, {
    brandPriority: brandPriority || DEFAULT_BRAND_PRIORITY,
    modelTiers: tcls.modelTiers || null,
    lightSuffixes: tcls.lightSuffixes || null,
    providerPriority,
    providerOrder,
    primaryModels,
    aliases,
    protocols: protocol ? [protocol] : null,
  });
  // auto 基准供应商也要驻留并随决策带回(2026-11-05 修复):此前只回 model 不回 providerId,
  // pickUpstream 落到"按模型名找快照第一个持有者"——不查健康冷却、providerPriority 失效,
  // 同名多供应商时配额墙账号每轮被反复选中。
  const autoBase = isAuto ? resolveAutoBase({ tierChains: tc, providerPriority, providerOrder, aliases, inventory, health }) : null;
  const baseModel = isAuto ? (phase?.baseModel || autoBase.modelId || requestedModel) : requestedModel;
  const baseProvider = isAuto ? (phase?.baseProvider || autoBase.providerId || null) : null;

  // 缓存窗口(提前算:工具续接分支的墓簿也要用)
  const idleMs = phase?.at ? Date.now() - phase.at : Number.POSITIVE_INFINITY;
  const cacheCold = idleMs > CACHE_TTL_MS;
  // 门控疲劳与压缩检测(2026-11-05):est 挂在会话状态上跨轮累积;压缩=比首次拦截缩水 >30%,证据清零重来
  const estNow = estimateContextTokens(contextBytes);
  const gateCompressed = !!(phase?.suppressedEst && estNow > 0 && estNow <= Number(phase.suppressedEst) * GATE_COMPRESS_RATIO);
  const gateFatigue = (cacheCold || gateCompressed) ? 0 : (Number(phase.suppressedCount) || 0);
  const releaseByFatigue = gateFatigue >= GATE_FATIGUE_RELEASE;
  // 门控墓碑:让疲劳计数跨轮存续(工具续接/R1 轮不清零);缓存冷/已压缩/真阶段(有 model)都不携带
  // 20261204-S1-N3(2026-12-20 T4):无阶段 R1 宽限墓碑(r1Streak>=1)也纳入携带——旧只认门控计数,
  // 中间的工具续接/搭桥分支会把宽限墓碑抹掉,第二个明确 R1 轮又享一次首轮宽限。
  const gateTomb = () => (phase && !phase.model && (Number(phase.suppressedCount) >= 1 || Number(phase.r1Streak) >= 1) && !cacheCold && !gateCompressed ? { ...phase } : null);

  // 证据升级(P2,2026-11-04 逐级上梯):连续 2 轮修复失败 → 从**当前服务档**上梯一档(R1→R2→R3→R4,封顶 R4)。
  // 资费语义(R3=1x 基准):R1 会话先试 R2(0.5x),R2 再失败才 R3(1x),R3 还失败才试探 R4(3.625x)——不越级,
  // 且每级都经"目标档链可解析 + 切换税门控(极厚上下文仍拦)"两道天然制约(2026-12-19 用户放行 R3→R4)。
  // 上梯成功后调用方把 errStreak 清零,新档重新积累 2 连才继续上梯。
  // P2 提前一拍(v2 2026-11-08 重建裁定;2026-12-19 扩到 R3):任务难度定档=当前服务档,1 连败即上下一档——
  // R2 难度第 1 次报错→R3,R3 难度第 1 次报错→R4;R1→R2 仍 2 连败。
  // 返回 {decision} 上梯成功 | {mark:false} 已封顶/目标档不可达/门控抑制(落到普通工具续接,streak 保持)。
  const ESC_NEXT = thresholdsEscNext; // S1-F4:上梯表单源(thresholds.mjs)
  // 服务档按链档(2026-11-30 主力模型可跨档):档位语义=「经哪条档链服务」——阶段记的是链档(phase.tier),
  // auto 基准取最低有货档链头所在档(autoBase.tier);模型名字档位(tierOfModel)只在链里查不到时回落。
  // 默认优先级链下链档≡名字档位,零变化;主力被指派到别的档时,上梯阶梯/基准档/宽限降档仍按链档逐级走。
  const nameTierOf = (m) => tierOfModel(m, tcls.modelTiers ? tcls : undefined) || null;
  const phaseTier = inPhase ? (phase.tier || nameTierOf(phase.model)) : null;
  const baseTier = isAuto && autoBase.modelId && autoBase.modelId === baseModel
    ? (autoBase.tier || nameTierOf(baseModel))
    : nameTierOf(baseModel);
  const servingTier = (inPhase ? phaseTier : baseTier) || 'R1';
  // 服务链档留痕(chainTier):只供代理侧同轮滑档取起点(decision.tier 优先 → chainTier → 名字档位)。
  // 不借用 tier 字段——tier 是难度档,账本/费率/证据按既有语义消费;也不动 servedTier(计价轴=模型名字档位)。
  const chainOf = (model) => {
    if (!isAuto) return {};
    const t = inPhase && model === phase.model ? phaseTier : (model === baseModel ? baseTier : null);
    return t ? { chainTier: t } : {};
  };
  const escTarget = ESC_NEXT[servingTier] || null;
  // 20261214-S1-N3(2026-12-20 T1):阶段粘住/工具续接原先直发 phase.model 不看健康表——阶段模型已冷却时
  // 仍被优先重打(其他同阶段会话白付一次失败往返)。已冷却 ⇒ 在阶段档内 resolveTier 重选同档模型并回写阶段。
  const cooledPhaseDecision = (nextPhaseBase, { lastKind: kind } = {}) => {
    const key = `${phase.providerId || ''}/${phase.model}`;
    const now = Date.now();
    if (!cooling(key, health, now)) return null; // 健康:交给原粘住/续接分支
    const pt = phase.tier || phaseTier || null;
    const tr = pt ? resolveTier(pt, { cfg: { modelRouting: { chains: tc, providerPriority, providerOrder, aliases } }, inventory, health, reachable: (r) => isProxyReachable({ ...r, upstreams }) }) : null;
    if (!tr || !tr.modelId || !isProxyReachable({ providerId: tr.providerId, model: tr.modelId, upstreams })) return null; // 同档无替代:保持原状(由下游再判)
    const nextPhase = { ...nextTurnOf(nextPhaseBase || phase), model: tr.modelId, providerId: tr.providerId, tier: tr.tier || pt || phase.tier, r1Streak: 0 };
    return {
      model: tr.modelId, providerId: tr.providerId, ...chainOf(tr.modelId), switched: tr.modelId !== baseModel,
      reason: `阶段模型已冷却(${key})→ 同档重选 ${tr.tier || pt || ''} ${tr.modelId}${kind === 'tool' ? '(工具续接)' : ''}`,
      nextPhase,
    };
  };
  const tryEscalate = () => {
    if (!escTarget) return { mark: false, decision: null };
    // 同一段死循环只升一次(2026-11-05 A 项):已经因循环升过档就不要再升——否则同一循环会连吃多次冷读税。
    if (loopStreak > 0 && phase?.loopEscalated === true) return { mark: false, decision: null };
    // 提前一拍(2026-12-19 扩到 R3):当轮任务定档与当前服务档同级且已有 1 连败 ⇒ 上下一档(R2→R3 / R3→R4);
    // R1→R2 维持 2 连败(R1 杂务报错常自愈,不给 eager)
    if (eagerR3 && (servingTier !== 'R2' && servingTier !== 'R3')) return { mark: false, decision: null };
    if (eagerR3 && Number(errStreak) < 1) return { mark: false, decision: null };
    // 跨档主力(2026-11-30):上梯目标档的链头若就是当前服务模型(主力跨档,或相邻两档共用一个主力),这一级不是真升级——
    // 沿阶梯继续找第一个「换了模型」的档(封顶 R4);否则会空记一次上梯事件、白等两连败才真升级。
    const curModelId = inPhase ? phase.model : baseModel;
    const curProvId = inPhase ? phase.providerId : baseProvider;
    const sameAsCurrent = (x) => x.modelId === curModelId && (x.providerId || null) === (curProvId || null);
    let target = null;
    let targetTier = escTarget;
    for (let t = escTarget; t; t = ESC_NEXT[t]) {
      const r = resolveTier(t, { cfg: { modelRouting: { chains: tc, providerPriority, providerOrder, aliases } }, inventory, health, reachable: (x) => isProxyReachable({ ...x, upstreams }) });
      // 解析结果必须真落在目标档:目标档链空时 resolveTier 会级联降到低档模型,拿它冒充"升级"是纯浪费(白付一次冷读)
      if (!r?.modelId || r.tier !== t) break;
      target = r;
      targetTier = t;
      if (!sameAsCurrent(r)) break;
    }
    const model = target && !sameAsCurrent(target) ? target.modelId : null;
    if (!model || !isProxyReachable({ providerId: target.providerId, model, upstreams })) return { mark: false, decision: null };
    const est = estimateContextTokens(contextBytes);
    // 切换税门控对死循环证据豁免(2026-11-06):门控假设"升档可能不必要",而死循环按定义不会自愈,
    // 拦住升档=R1 空烧到人来救;errStreak 类证据(可能自愈)仍受门控,提前一拍同属此类,受门控约束。
    // S1-F1(20261118):errStreak 上梯被切换税门控拦时,原直接 mark:false 返回——不累进 suppressedCount
    // 也不认 releaseByFatigue,厚上下文长会话永远等不到疲劳放行(难度门 :981 两者都有,此处不对称)。
    // 现与难度门同口径:疲劳满则豁免放行;否则累进计数交由调用方写入 nextPhase。
    if (g.enabled && loopStreak === 0 && est > g.maxContextTokens && !releaseByFatigue) {
      return { mark: false, decision: null, gateSuppressed: { suppressedCount: (Number(phase?.suppressedCount) || 0) + 1, suppressedEst: gateCompressed ? est : (Number(phase?.suppressedEst) || est), suppressedTier: targetTier, at: Date.now() } };
    }
    const nextPhase = {
      model, providerId: target.providerId,
      baseRequested: phase?.baseRequested ?? requestedModel,
      baseModel: phase?.baseModel || baseModel,
      ...baseProvKey(phase?.baseProvider || baseProvider),
      humanTurns: phase?.humanTurns || 0,
      escalated: true, tier: targetTier,
      ...(loopStreak > 0 ? { loopEscalated: true } : {}),
    };
    const why = loopStreak > 0
      ? `死循环(同参数工具调用连续 ${loopStreak} 次,工具都"成功"但没进展)`
      : (eagerR3 && Number(errStreak) < 2
        ? `连续 1 轮修复失败 + 本轮任务定档 R2/R3(提前一拍,不等第 2 连败)`
        : `连续 ${Math.max(errStreak, 2)} 轮修复失败`);
    return { mark: true, decision: { model, providerId: target.providerId, switched: model !== baseModel, escalated: true, escalationFrom: servingTier, escalationTo: targetTier, chainTier: targetTier, reason: `证据升级(${why},${servingTier}→${targetTier} 逐级上梯${targetTier !== escTarget ? `;${escTarget} 档链头仍是当前服务模型(主力跨档/相邻档共用主力),直接上 ${targetTier}` : ''}${releaseByFatigue ? ';门控疲劳放行' : ''})`, nextPhase, ...(releaseByFatigue ? { gateRelease: true } : {}) } };
  };

  if (lastKind !== 'human') {
    let escGate = null; // S1-F1:errStreak 上梯被门控拦时的累进计数,随工具续接 nextPhase 落盘
    if (escalate || eagerR3) {
      const e = tryEscalate();
      if (e.decision) return e.decision;
      if (e.gateSuppressed) escGate = { ...(inPhase ? phase : {}), ...e.gateSuppressed };
      // 已封顶(R4 服务档;2026-12-19 放行 R3→R4 后封顶只剩 R4)/目标档不可达/门控抑制 → 普通工具续接(errStreak 保持;门控抑制轮上下文变薄后下轮重试)
    }
    if (inPhase) return cooledPhaseDecision(escGate || phase, { lastKind: 'tool' })
    || { model: phase.model, providerId: phase.providerId, ...chainOf(phase.model), switched: phase.model !== baseModel, reason: '阶段延续(工具续接沿用升级档)', nextPhase: escGate || phase };
    // auto 且无阶段:sticky 基准=R1 解析(工具续接不重新解析,保持上一发的一致性)
    if (isAuto && baseModel !== requestedModel) return { model: baseModel, ...provKey(baseProvider), ...chainOf(baseModel), switched: baseModel !== requestedModel, reason: 'auto→R1 档(工具续接 sticky)', nextPhase: escGate || gateTomb() };
    return { model: requestedModel, switched: false, reason: 'tool-continuation-sticky', nextPhase: escGate || gateTomb() };
  }
  if (inPhase && !isAuto && phase.baseRequested && requestedModel !== phase.baseRequested) {
    return { model: requestedModel, switched: false, reason: '人工改档,阶段结束', nextPhase: null };
  }

  // 四档实弹路径(#16,2026-11-03 tier 唯一,role 两档制已废):难度定档 → resolveTier 级联降档。
  // 粘住规则(2026-11-04 成本复算 v2 定规则;数字 2026-11-22 按现行画像重算——口径=costProfile.mjs
  //   DEFAULT_COST_PROFILE(2026-11-06 起 R3=1x 基准,R1/R2/R3/R4=0.05/0.5/1/3.625 倍,隐式缓存
  //   hot 0.0115/cold 0.05,单位=M R3 等效;旧 R1 基准画像(1x/8x/15x/100x)时代的原数字见括号备档):
  //   - R1 宽限(修正#1/#1b):当前服务档在 R2-R4 且热缓存仍在时,连续第 1 个 R1 轮留在现档服务
  //     (阶段与具体基座同口径),连续第 2 个才降档/收尾——"降完再升"的冷读税(R2 重升 ≈0.019M)
  //     远大于留档一轮的空转(R2 热轮 ≈0.0058M vs R1 ≈0.0006M),单次插问降档净亏 ≈0.016M,仍净亏
  //     (旧画像:6.2M / 1.82M vs 0.23M / 净亏 ≈5.35M);
  //   - 时间感知(修正#4):距上一轮超过缓存 TTL(thresholds.mjs CACHE_TTL_MS=5min)时热缓存假设失效,
  //     宽限与粘住偏好全部关闭,直接按当轮难度定档——换档不再有额外税,黏在旧档只是多花钱;
  //   - 阶段粘住只在一个档差内成立(R3→R2 盈亏平衡 ≈3.3 轮,与 maxPhaseTurns=4 同量级;旧画像 ≈3.86
  //     轮——换挡后规则常数未随新画像复核,留白昼统一复算,同 S14-F1 r4StepDown 项);
  //   - R4 跨档不粘(修正#2:R4→R2 盈亏平衡 ≈0.5 轮 <1,步降当轮即回本;旧画像 0.3 轮);目标档高于阶段档不粘
  //     (修正#3:阶段里点名旗舰要立即升,不能被粘住吞掉);
  //   - R1 降档不受切换税门控(修正#5),门控只拦升档。
  const effTier = inPhase ? phaseTier : baseTier; // baseTier/phaseTier 已按链档在 servingTier 处算好(2026-11-30)
  const r1Asks = diff?.tier === 'R1';
  // 歧义→便宜档(2026-11-04 用户定策,代码内置不可配——与健康冷却 TTL 同先例):
  // classifyDifficulty 的"无信号兜底/过短"R1 判定 confidence ≤0.5,属于"判不出"而非"明确日常轮";
  // 这类轮跳过 R1 宽限,立即降档到 R1 档模型(宽限本是明确 R1 轮的热缓存 economics,不为歧义轮留高价档)。
  // 明确 R1 轮(提问 0.6/杂务 0.7/单点编辑 0.65)宽限照旧;auto 会话 sticky 基准本就是 R1 链头,天然不受影响。
  const AMBIGUOUS_R1_CONF = RREF_AMB_CONF; // S1-F4:与 arm1 触发窗同一单源(thresholds.mjs R1_AMBIGUOUS_CONF)
  const ambiguousR1 = r1Asks && Number(diff?.confidence) <= AMBIGUOUS_R1_CONF;
  const r1Streak = phase?.r1Streak || 0;
  const phaseAtCap = inPhase && (phase.humanTurns || 0) >= g.maxPhaseTurns;
  // 续接轮保留(2026-11-22 第一档,用户定档):任务档是任务的属性不是单句的属性——
  // 短确认句/短指代轮("好的/继续/修一下")在阶段内沿用阶段档,不进 R1 宽限/降档/阶段结束分支
  // (阶段不被两条 ack 拆掉);R3/R4 均维持原档(阶段轮数上限 maxPhaseTurns+cache TTL 兜底,不另设 R2 封顶);
  // 缓存已冷仍保留(任务连续性优先于热缓存经济学),阶段轮数到顶照常回主循环(有界衰减,不无限付)。
  const continuationKeep = !!(continuation && inPhase && r1Asks);
  // R1 宽限:热缓存 + 服务档 R2-R4 + 未到轮数上限 + 非歧义轮 → 第 1 个连续 R1 轮留在现档;第 2 连/缓存已冷/到顶/歧义才降档。
  // S1-F5(2026-11-10 夜审):无状态(无阶段)会话 cacheCold 恒真,旧口径下宽限分支永不可达——明确 R1 冷启动轮被
  // 即时降档;冷启动会话同样进宽限计数(维持现档一轮,r1Streak 落阶段,下轮仍 R1 再降档)。
  if (r1Asks && !ambiguousR1 && !continuationKeep && (!cacheCold || !inPhase) && !phaseAtCap && r1Streak < 1 && (effTier === 'R2' || effTier === 'R3' || effTier === 'R4')) {
    const keep = inPhase ? phase.model : baseModel;
    return {
      model: keep, ...provKey(inPhase ? phase.providerId : baseProvider), ...chainOf(keep),
      switched: keep !== requestedModel,
      reason: `R1 宽限(1/2):连续第 1 个 R1 轮留在 ${effTier} 档吃热缓存,下轮仍 R1 再降档`,
      nextPhase: inPhase ? { ...phase, r1Streak: 1 } : (gateTomb() ? { ...gateTomb(), r1Streak: 1, at: Date.now() } : { r1Streak: 1, at: Date.now() }),
    };
  }
  const r1Down = r1Asks && !continuationKeep && (baseTier === 'R2' || baseTier === 'R3' || baseTier === 'R4');
  if (r1Down) {
    const tr = resolveTier('R1', { cfg: { modelRouting: { chains: tc, providerPriority, providerOrder, aliases } }, inventory, health, reachable: (r) => isProxyReachable({ ...r, upstreams }) });
    if (tr && tr.modelId && isProxyReachable({ providerId: tr.providerId, model: tr.modelId, upstreams })) {
      return { model: tr.modelId, providerId: tr.providerId, switched: true, reason: `难度 R1 降档(基准 ${baseTier} 档→R1,不建阶段${inPhase ? ',现有阶段收尾' : ''}${ambiguousR1 ? ';歧义轮(置信≤0.5)跳过宽限,有歧义即便宜档' : ''})`, nextPhase: gateTomb(), tier: 'R1' };
    }
    return { model: baseModel, ...provKey(baseProvider), ...chainOf(baseModel), switched: baseModel !== requestedModel, reason: 'R1 档无可用模型,保持 sticky 基准', nextPhase: gateTomb() };
  }
  if (phaseAtCap) {
    return { model: baseModel, ...provKey(baseProvider), ...chainOf(baseModel), switched: baseModel !== requestedModel, reason: `阶段轮数到顶(${g.maxPhaseTurns}),回主循环`, nextPhase: gateTomb() };
  }
  if (inPhase && r1Asks && !continuationKeep) {
    return { model: baseModel, ...provKey(baseProvider), ...chainOf(baseModel), switched: baseModel !== requestedModel, reason: '阶段结束(R1 问答/杂务:连续第 2 个 R1 轮或缓存已冷)', nextPhase: gateTomb() };
  }
  const wantTier = diff && diff.tier && diff.tier !== 'R1' ? diff.tier : null;
  // 粘住门槛(修正#2/#3/#4):目标档高于阶段档(旗舰点名)→ 不粘,立即升;
  // 阶段在 R4 且目标不是 R4 → 不粘(R3=1x 画像下 R4→R2 盈亏平衡约 0.5 轮),按目标档步降;缓存已冷(超 TTL)→ 不粘,按当轮难度重定档。
  // 续接轮豁免 cacheCold(2026-11-22):任务连续性优先于热缓存经济学,轮数上限(phaseAtCap)仍是硬边界。
  const wantAbove = !!(inPhase && wantTier && phaseTier && TIER_RANK[wantTier] > TIER_RANK[phaseTier]);
  const r4StepDown = !!(inPhase && phaseTier === 'R4' && wantTier && wantTier !== 'R4');
  if (inPhase && !wantAbove && !r4StepDown && (!cacheCold || continuationKeep)) {
    return cooledPhaseDecision({ ...nextTurnOf(phase), r1Streak: 0 }, { lastKind: 'human' })
      || { model: phase.model, providerId: phase.providerId, switched: phase.model !== baseModel, reason: `阶段粘住延续(${phase.tier || phaseTier || '升档'}档,第 ${(phase.humanTurns || 0) + 1} 人类轮)${continuationKeep ? ';续接轮沿用任务档' : ''}`, nextPhase: { ...nextTurnOf(phase), r1Streak: 0 } };
  }
  if (wantTier) {
    const tr = resolveTier(wantTier, { cfg: { modelRouting: { chains: tc, providerPriority, providerOrder, aliases } }, inventory, health, reachable: (r) => isProxyReachable({ ...r, upstreams }) });
    if (tr && tr.modelId && isProxyReachable({ providerId: tr.providerId, model: tr.modelId, upstreams })) {
      const nextTurn = { model: tr.modelId, providerId: tr.providerId, baseRequested: requestedModel, baseModel, ...baseProvKey(baseProvider), humanTurns: (phase?.humanTurns || 0) + 1, tier: tr.tier };
      if (tr.modelId === baseModel) return { model: baseModel, providerId: tr.providerId, switched: baseModel !== requestedModel, reason: `${wantTier} 命中但已是该档${tr.downgraded ? `(目标档空,级联降档至 ${tr.tier})` : ''}`, nextPhase: nextTurn, tier: tr.tier };
      if (g.enabled && estNow > g.maxContextTokens && !releaseByFatigue) {
        // 疲劳计数 +1 并挂墓碑存续(cache 冷/已压缩 ⇒ gateFatigue 已清零,从 1 重新攒;锚点 est 供压缩检测)。
        // tier 仍记 wantTier(本轮实际发的是基准模型):该轮若失败,同轮滑档从"想去的档"起滑——
        // 失败轮没有任何产出,换模型是纯改善,切换税权衡不成立(与"滑档不受门控"同一原则)。
        const nextCount = gateFatigue + 1;
        return {
          model: baseModel, ...provKey(baseProvider), switched: baseModel !== requestedModel, suppressed: 'switch-tax',
          reason: `切换税门控:上下文约 ${estNow} tokens > ${g.maxContextTokens},不升档(拦截连击 ${nextCount}/${GATE_FATIGUE_RELEASE};建议压缩上下文或新开会话,连击满即疲劳放行)`,
          nextPhase: { suppressedCount: nextCount, suppressedEst: gateCompressed ? estNow : (Number(phase?.suppressedEst) || estNow), suppressedTier: wantTier, at: Date.now() },
          tier: wantTier,
        };
      }
      // 放行留痕:疲劳放行(证据消耗,新阶段不带 suppressedCount ⇒ 计数自然归零)/压缩后自然升档——供自进化统计
      const gateNote = releaseByFatigue ? `门控疲劳放行(此前连续拦截 ${gateFatigue} 次)` : (gateCompressed ? '压缩后自然升档' : '');
      return { model: tr.modelId, providerId: tr.providerId, switched: true, reason: `难度 ${wantTier}→${tr.tier} 档${tr.downgraded ? '(降档)' : ''}(阶段粘住)${gateNote ? ';' + gateNote : ''}`, nextPhase: nextTurn, tier: tr.tier, downgraded: tr.downgraded === true, ...(releaseByFatigue ? { gateRelease: true } : {}) };
    }
    return { model: baseModel, ...provKey(baseProvider), switched: baseModel !== requestedModel, reason: `${wantTier} 档无可用模型,保持 sticky 基准`, nextPhase: gateTomb(), tier: wantTier };
  }

  // auto 无阶段的新人类轮:sticky 基准=R1 解析(这是 auto 会话的"会话模型")
  if (isAuto && baseModel !== requestedModel) return { model: baseModel, ...provKey(baseProvider), ...chainOf(baseModel), switched: true, reason: 'auto→R1 档(sticky 基准)', nextPhase: gateTomb() };
  return { model: requestedModel, switched: false, reason: 'sticky', nextPhase: gateTomb() };
}

function nextTurnOf(phase) { return { ...phase, humanTurns: (phase.humanTurns || 0) + 1 }; }

/**
 * 上下文 tokens 估算:bytes/3.2(2026-11-01 由代理配对样本标定,替换原 bytes/4 猜测口径)。
 * 样本 = 9 条经本代理转发、上游回真实 usage 的探针(4K/32K/96K 三档 × 代码/中英混排/纯中文三种料),
 * real/est 比值:代码料 1.12-1.14,混排料 1.21-1.29,纯中文料 0.915-0.918(与原口径同步长稳定,线性成立)。
 * 取 bytes/3.2 后:三类料最大欠估 3%(混排),其余全为过估(纯中文最多 +36%)——门控方向上欠估=多花钱,故只留欠估余地不留风险。
 */
export function estimateContextTokens(bytes) {
  const n = Number(bytes);
  return Number.isFinite(n) && n > 0 ? Math.ceil(n / 3.2) : 0;
}

/** CJK 字符数(汉字/假名/全角):用于离线复核标定口径的密度偏差,不参与决策。 */
export function countCjk(s) {
  let n = 0;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if ((c >= 0x3000 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) n += 1;
  }
  return n;
}

// 错误族关键词(2026-11-03 用户定档,覆盖各家文案;中英混排)。状态码优先,body 关键词消歧。
// 客户端请求内容错:参数/JSON/上下文超限/内容安全/方法不允许——不冷却(冷却模型无济于事,反误伤健康模型)。
const CLIENT_FAULT_RE = /missing.{0,20}(param|field|argument|required|value)|invalid.{0,8}(json|param|argument|request|body|payload)|json.{0,8}(parse|decode|invalid|malformed|syntax)|(context.?length|context.?window).{0,12}exceed|request_too_large|request.?too.?large|too.?long|消息体超限|输入超限|badrequest\.toolong|datainspectionfailed|data.?inspection|内容安全|内容审核|敏感|content.?(filter|safety|policy|moderation|risk)|\bsensitive\b|\bsafety\b|recitation|\brisk\b|invalid_request_error|invalidparameter|invalid_argument|参数(错误|非法|缺失)|unprocessable|validation.{0,10}(error|fail)|method not allowed|bad request/i;
// 账单:配额耗尽/余额不足/欠费(先于 transient 判,因 429 既可能限流也可能配额尽)。
const BILLING_RE = /insufficient.?(quota|balance|credit|fund)|insufficient_quota|quota.?(exceed|exhaust|used.?up|deplet)|exceeded.?quota|(freequota|allocationquota).{0,20}exhaust|arrearage|欠费|余额不足|out of (credit|quota|balance)|not enough (balance|credit|quota|fund)|payment.?required|\bbilling\b|充值|recharge/i;
// 配置错误导致模型不通:模型不存在/拼错/下线/未开通、Key 无效或过期、无权访问该模型、地区受限。
// 只收**明确指向模型/鉴权**的文案;裸 unauthorized/forbidden/access denied 太泛(欠费也写 "Access denied"),
// 交给状态码 401/403/404 兜,避免把账单错误判成配置错。
const CONFIG_RE = /model_not_found|model.{0,12}not.{0,6}(found|exist)|no such model|unknown model|invalid model|unsupported model|model not exist|url error|not_found_error|authentication_error|permission_error|invalid.?api.?key|invalidapikey|invalid_?key|model\.accessdenied|认证失败|无权限|无权访问|模型不存在|地区受限|(api.?key|key|token).{0,12}(invalid|error|expired|wrong|过期|无效|错误)/i;
// 临时限流/并发超限/引擎过载/超时/5xx(可重试)。
const TRANSIENT_RE = /rate.?limit|rate_limit_error|too many requests|throttl|overload|overloaded_error|engine_overload|engine_overloaded|concurrency|并发|限流|resource_exhausted|deadline_exceeded|request.?timeout|requesttimeout|timed?.?out|超时|server error busy|server_error|api_error|service unavailable|bad gateway|gateway.?timeout|\b(qps|rpm|tpm|qpm)\b/i;
// 额度墙泛化文案(2026-12-04 用户实证:千帆 token 配额耗尽回此形):message 恰为裸 "Rate limit reached"
// (无 RPM/QPS/并发明细)= 聚合网关用笼统限流文案表达额度墙,归 billing(30min+直降)而非 transient(5min 重探)。
// 只认闭合于 "reached" 的 message——OpenAI 真限流是 "Rate limit reached for…on RPM",带明细不闭合于此,仍走 TRANSIENT_RE。
const QUOTA_WALL_RE = /"message"\s*:\s*"Rate limit reached"/i;
// 错误信封:2xx 也可能裹错误体(GLM/DashScope 业务码),据此判"这不是干净成功"。
const ERR_ENVELOPE_RE = /"error"|"code"\s*:|error_?(code|type)|"errcode"|"success"\s*:\s*false|finish_?reason"?\s*[:=]\s*"?(safety|recitation)/i;
// 对话载荷标记(2026-11-04 修复):2xx 响应里出现这些 = 上游真的在回话(anthropic content/content_block*/
// message_*、openai choices/delta/text),bodyHead 就是**助手自己生成的正文**——正文里出现 "error"/quota/
// rate limit/invalid api key 多半是在讨论报错,不是上游报错。真正的 200 裹错误体只有 code/msg 信封、没有这些标记。
const CHAT_PAYLOAD_RE = /"(content|content_block[a-z_]*|message_start|message_delta|message_stop|choices|delta|text|output)"\s*:/; // 2026-11-24:补 Responses 的 output 载荷

/**
 * 上游是否该进健康冷却(#8 运行时错误驱动 + "清单列出≠可调用"的首调负缓存)。
 * 执行层逻辑就是"错误类型 → 4 档冷却时间"的纯映射:transient 5min / billing 30min / config 2h / unknown 5h,
 * 另有三类不冷却:干净成功、2xx 带正常对话载荷(助手正文里讨论报错≠上游报错)、客户端请求内容错(冷却模型无济于事)。
 * 返回错误族或 null(不冷却)。判定序:
 *   干净成功 → 2xx 有对话载荷 → 配置不通(模型/鉴权文案,先于客户端错:DashScope 把 "Model not exist" 裹在 InvalidParameter 里)
 *   → 客户端请求内容错(不冷却)→ 429 消歧(明确限流信号=transient,否则 billing)→ 账单
 *   → 配置不通(状态码 401/403/404)→ 临时限流/5xx → 未知兜底(≥400 带错误信封)。
 * 状态码优先,body 关键词消歧(聚合网关常拿同一状态码表达不同错误族)。
 * 仅凭状态码(forward 同轮重选门,无 body)也能定族;裸 4xx 无 body 佐证时不轻判 unknown,避免误伤请求格式错。
 */
export function shouldCoolDown({ status, bodyHead } = {}) {
  const s = Number(status) || 0;
  const b = String(bodyHead || '');
  const hasEnvelope = ERR_ENVELOPE_RE.test(b);
  // 干净成功(2xx 且无错误信封)→ 不冷却
  if (s >= 200 && s < 300 && !hasEnvelope) return null;
  // 2xx 带信封但仍有正常对话载荷 → 不冷却(2026-11-04 修复:此前助手正文里的 quota/rate limit/
  // invalid api key 等词会把刚成功服务、有产出的健康模型记 30min-2h 冷却;现网账本实证 1 例)。
  if (s >= 200 && s < 300 && CHAT_PAYLOAD_RE.test(b)) return null;
  // 配置错误导致模型不通(模型不存在/Key 无效/无权访问该模型)→ 2h。**先于客户端错判定**:
  // DashScope 把 "Model not exist." 裹在 code=InvalidParameter 里,若先跑 CLIENT_FAULT 会被误判成请求格式错而不冷却。
  if (CONFIG_RE.test(b)) return 'config';
  // 客户端请求内容错(参数/JSON/上下文超限/内容安全/方法)→ 不冷却:那是请求方的问题,拉黑模型无益反误伤
  if (CLIENT_FAULT_RE.test(b)) return null;
  // 429 消歧(2026-11-03 用户裁定方案1,观察期):body 有**明确限流/并发/节流信号**才 transient(5min);
  // 否则裸 429 / 泛化文案 / 配额余额一律 billing(30min)——聚合网关常拿笼统 429 表达额度墙,
  // 欠冷却(5min)会让没额度的模型每 5 分钟被重探一次,比过冷却真限流更伤。观察后可再调。
  // 2026-12-04 补:裸 "Rate limit reached" 额度墙文案(QUOTA_WALL_RE)先于限流信号判 billing(千帆 token 配额耗尽实证)。
  if (s === 429) return QUOTA_WALL_RE.test(b) ? 'billing' : TRANSIENT_RE.test(b) ? 'transient' : 'billing';
  // 账单(配额/余额/欠费)→ 30min;额度墙泛化文案同归账单(覆盖 200 流式伪成功:200 头+SSE 内 error 事件)
  if (s === 402 || BILLING_RE.test(b) || QUOTA_WALL_RE.test(b)) return 'billing';
  // 配置错误(状态码兜:401 认证失败 / 403 无权限 / 404 模型不存在)→ 2h
  if (s === 401 || s === 403 || s === 404) return 'config';
  // 临时限流/并发/过载/超时/5xx(可重试)→ 5min;5xx 一律 transient(服务器侧错误,换模型可恢复)
  if (s === 408 || s >= 500 || TRANSIENT_RE.test(b)) return 'transient';
  // 未知错误兜底 → 5h:≥400 且带错误信封但无法归类;裸 4xx(无 body)不轻判,多为请求格式错
  if (s >= 400 && hasEnvelope) return 'unknown';
  // S12-A1(2026-11-11 夜审):2xx+错误信封且无对话载荷也归 unknown——此前恒 null(≥400 兜底盖不到
  // 2xx 信封),网关伪成功不冷却不重选,下轮仍选同一坏上游;有对话载荷的 2xx 已在前方放行(2026-11-04 守卫)。
  if (s >= 200 && s < 300 && hasEnvelope) return 'unknown';
  return null;
}

function switchGuard(configPath) {
  const mr = readJson(configPath)?.modelRouting || {};
  const sg = mr.switchGuard && typeof mr.switchGuard === 'object' ? mr.switchGuard : {};
  // maxPhaseTurns 新家=modelRouting.maxPhaseTurns(2026-11-04 迁出;恒生效不属门控),旧位置兜底不丢人工值。
  const n = Number(mr.maxPhaseTurns ?? sg.maxPhaseTurns);
  const maxPhaseTurns = Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_GUARD.maxPhaseTurns;
  return { ...sg, maxPhaseTurns };
}

/**
 * 运行时 429/5xx 同轮重选配置(2026-11-03)。默认开启:失败轮本就拿不到回复,
 * 同轮换模型重试是纯改善;上限 maxRetries 次(默认 2),只在 tier 模式且能重解析出新模型时才真的重发。
 * retryOnRateLimit=false 可整体关闭回到"透传单次错误"旧行为。
 */
function retryConfig(configPath) {
  const mr = readJson(configPath)?.modelRouting || {};
  const enabled = mr.retryOnRateLimit !== false;
  const n = Number(mr.maxRetries);
  const maxRetries = Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), 5) : 2;
  return { enabled, maxRetries };
}

// ---------- 转发与用量旁路 ----------

/** 头部名/值是否可安全写入 Node 请求头(2026-12-04 修崩进程缺陷)。
 *  Node 的 setHeader 只放行头部名 token 集、头部值 \t / \x20-\x7e / \x80-\xff;快照里的 apiKey 一旦混入
 *  中文或控制字符(用户误填/粘贴带入),mod.request 会**同步抛 ERR_INVALID_CHAR**——未捕获即整个代理
 *  进程退出、auto 全端失效(实测:8117 无监听 → 客户端 ECONNREFUSED 重试到超时)。
 *  转发前逐项预检:坏头部一律本地 502,一家供应商的坏 Key 不牵连其余供应商与 auto。 */
const HEADER_NAME_RE = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
const INVALID_HEADER_CHAR_RE = /[^\t\x20-\x7e\x80-\xff]/;
export function isHeaderValueSafe(value) {
  if (value == null) return true;
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  if (typeof value !== 'string') return false;
  return !INVALID_HEADER_CHAR_RE.test(value);
}
/** 返回第一个非法头部项 {name,value};全部合法返回 null。 */
export function firstUnsafeHeader(headers = {}) {
  for (const [name, value] of Object.entries(headers || {})) {
    if (!HEADER_NAME_RE.test(String(name)) || !isHeaderValueSafe(value)) return { name, value };
  }
  return null;
}

export function forward(clientRes, upstream, suffix, bodyObj, reqMeta, adapter = anthropicAdapter, opts = {}) {
  // opts.allowRetry:运行时 429/5xx 同轮重选开关。为 true 时,遇到仅凭状态码即可判定的可冷却错误
  // (shouldCoolDown 任一非 null 族)不向客户端提交(writeHead 延后),丢弃错误体并 resolve {retry:true},
  // 交回上层冷却失败模型→重跑 resolveTier(档内滑/降档)→换模型重发。allowRetry=false 时行为与旧版一致。
  const allowRetry = opts.allowRetry === true;
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(bodyObj));
    if (!upstream.baseUrl) {
      // 空上游(快照缺失/供应商池为空/入口协议不符):直接 502,不让 new URL('') 抛 TypeError 击穿 async handler。
      try {
        clientRes.writeHead(502, { 'content-type': 'application/json' });
        clientRes.end(JSON.stringify({ error: { type: 'proxy_error', message: `no usable upstream baseUrl (snapshot empty or provider unconfigured)${upstream.why ? ' — ' + upstream.why : ''}` } }));
      } catch { /* 客户端已断开 */ }
      resolve({ status: 502, retry: false, netError: false, body: '', headers: {} });
      return;
    }
    const u = new URL((String(upstream.baseUrl || '')).replace(/\/+$/, '') + suffix);
    const mod = u.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (info) => { if (settled) return; settled = true; resolve(info); };
    // 首字节超时(2026-11-10 审计修复):上游 30s 无响应即断连,走下方 error 路径(可重试/502);
    // 只卡"连接后无首字节",不设流中空闲超时——推理模型长思考停顿属合法流量,流中悬挂由客户端 close 兜底。
    const firstByteTimer = setTimeout(() => { try { req.destroy(); } catch { /* 已断开 */ } }, 30000);
    const reqHeaders = {
      'content-type': 'application/json',
      'content-length': body.length,
      ...adapter.upstreamHeaders(upstream.apiKey),
      'accept': clientRes.req?.headers?.accept || '*/*',
    };
    // 头部预检(2026-12-04):坏 apiKey 不得击穿进程——本地 502 + 点名供应商,上游照常不被牵连。
    const badHeader = firstUnsafeHeader(reqHeaders);
    if (badHeader) {
      clearTimeout(firstByteTimer);
      const why = `上游请求头非法(invalid api key:${badHeader.name} 含不可用字符):供应商 ${upstream.providerId || '未知'} 的 apiKey 疑似混入中文/控制字符,请修正`;
      try { clientRes.writeHead(502, { 'content-type': 'application/json' }); clientRes.end(JSON.stringify({ error: { type: 'proxy_error', message: why } })); } catch { /* 客户端已断开 */ }
      resolve({ status: 502, retry: false, netError: false, headerInvalid: true, bodyHead: why, body: '', headers: {} });
      return;
    }
    const req = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search,
      method: 'POST',
      headers: reqHeaders,
    }, (up) => {
      clearTimeout(firstByteTimer); // 首字节已到,超时使命完成
      // 仅状态码即可判定为可重试(config/billing/transient/unknown 任一非 null 族):同轮重选,先不碰客户端。
      // 裸 4xx(如 400 请求格式错)状态码判为 null → 不进重试,照常透传,避免为请求方的错换模型。
      if (allowRetry && shouldCoolDown({ status: up.statusCode })) {
        let ebuf = '';
        up.on('data', (c) => { if (ebuf.length < 4096) ebuf += c.toString('utf8'); });
        const done = () => {
          try { up.destroy(); } catch { /* 已断开 */ }
          const bh = ebuf.slice(0, 2000);
          // 用 status+body 复算错误族(比仅状态码更准:403 内容安全 vs 权限、429 限流 vs 配额尽)
          resolve({ retry: true, status: up.statusCode, cool: shouldCoolDown({ status: up.statusCode, bodyHead: bh }), bodyHead: bh });
        };
        up.on('end', done);
        up.on('error', done);
        return;
      }
      const headers = { ...up.headers };
      delete headers['content-length']; // 流式透传时长度不可预知
      const streaming = !!reqMeta.stream;
      // S12-A1(2026-11-10 落地):非流式整包先缓冲判型再 writeHead——2xx 但 body 是垃圾(非 JSON 且
      // 无对话载荷)时不透传给客户端,改走 502 + unknown 族冷却,防"200 垃圾"静默记成功、下轮仍选同一坏上游。
      // 流式(SSE)无法整包判型,维持原即时透传路径(守卫仅对 stream:false 生效)。
      let headSent = false;
      const held = [];
      const sendHead = () => { if (!headSent) { headSent = true; clientRes.writeHead(up.statusCode, headers); } };
      const acc = { inTok: null, outTok: null, cacheRead: null, cacheWrite: null, inTokInclCache: false, cacheReported: null, usageRaw: null, served: null };
      let buf = '';
      let sbuf = '';
      // 客户端中断(点停止/关窗/超时):上游还在逐 token 生成就是按量白付费——立即拆连接并留痕
      clientRes.on('close', () => {
        if (settled) return;
        try { up.destroy(); } catch { /* 已断开 */ }
        try { req.destroy(); } catch { /* 已断开 */ }
        // 流式前缀已原样透传客户端:客户端见到 SSE 错误事件即断开时状态码仍是 200,不带响应体就会被判成干净成功
        // (不冷却且清零健康记录,客户端每次重试都再撞同一额度墙模型)。只取已完整到达的行:半行 JSON 可能恰好
        // 截在 "error":null 与对话载荷之间,会误判 unknown 冻住健康模型。
        const cut = streaming ? sbuf.lastIndexOf('\n') : -1;
        finish({ ...acc, status: up.statusCode, aborted: true, bodyHead: cut > 0 ? sbuf.slice(0, Math.min(cut, 2000)) : '' });
      });
      up.on('data', (chunk) => {
        if (!streaming) { held.push(chunk); } else { sendHead(); clientRes.write(chunk); }
        if (sbuf.length < 8 * 1024 * 1024) sbuf += chunk.toString('utf8');
        if (streaming) {
          buf += chunk.toString('utf8');
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line.startsWith('data:')) continue;
            try {
              // OpenAI 流末尾的 data: [DONE] 不是 JSON,解析失败按半行/非 JSON 忽略
              const d = JSON.parse(line.slice(5).trim());
              adapter.grabUsage(d, acc);
            } catch { /* 半行/非 JSON 忽略 */ }
          }
        }
      });
      up.on('end', () => {
        if (!streaming) {
          // 垃圾判型(S12-A1):JSON.parse 失败且无对话载荷 = 坏体;超采样上限(8MB)判不动 → 放行防误杀
          let malformed = false;
          if (sbuf && sbuf.length < 8 * 1024 * 1024) {
            try { const d = JSON.parse(sbuf); if (d != null) adapter.grabBodyUsage(d, acc); }
            catch { malformed = !CHAT_PAYLOAD_RE.test(sbuf.slice(0, 2000)); }
            // S12-A1(2026-11-11 夜审):2xx+错误信封且无对话载荷 = 网关伪成功(200 裹 internal_error/
            // {"code":...}/success:false 等),与垃圾体同判:502+unknown 冷却+同轮重选,不把错误信封当成功透传。
            // 判据三重:2xx、命中 ERR_ENVELOPE_RE、无任何对话/用量/模型载荷(防误杀带 error 字段的正常体)。
            if (!malformed && up.statusCode >= 200 && up.statusCode < 300
                && ERR_ENVELOPE_RE.test(sbuf.slice(0, 2000)) && !CHAT_PAYLOAD_RE.test(sbuf.slice(0, 2000))
                && !acc.served && acc.inTok == null && acc.outTok == null) {
              malformed = true;
            }
          }
          if (malformed) {
            const bad = { ...acc, status: 502, malformed: true, cool: 'unknown', bodyHead: 'upstream returned malformed payload', netError: false };
            if (allowRetry) { resolve({ ...bad, retry: true }); }
            else {
              try { clientRes.writeHead(502, { 'content-type': 'application/json' }); clientRes.end(JSON.stringify({ error: { message: 'upstream returned malformed payload' } })); } catch { /* 客户端已断开 */ }
              resolve({ ...bad, retry: false });
            }
            return;
          }
          // 干净:补送头部并整体回放缓冲体(holdBody=桥模式:整包交调用方转换后再写客户端)
          if (opts.holdBody) { resolve({ ...acc, status: up.statusCode, bodyHead: sbuf.slice(0, 2000), fullBody: sbuf }); return; }
          sendHead();
          for (const c of held) clientRes.write(c);
          held.length = 0;
          clientRes.end(); resolve({ ...acc, status: up.statusCode, bodyHead: sbuf.slice(0, 2000) });
          return;
        }
        clientRes.end(); resolve({ ...acc, status: up.statusCode, bodyHead: sbuf.slice(0, 2000) });
      });
      up.on('error', () => { try { clientRes.end(); } catch {} resolve({ ...acc }); });
    });
    req.on('error', () => {
      clearTimeout(firstByteTimer);
      if (allowRetry) { resolve({ retry: true, status: null, cool: 'transient', netError: true }); return; }
      try { clientRes.writeHead(502, { 'content-type': 'application/json' }); clientRes.end(JSON.stringify({ error: { message: 'proxy upstream error' } })); } catch {}
      resolve({});
    });
    req.write(body);
    req.end();
  });
}

/** 同轮重选无替代模型时,把 forward 缓冲下来的错误体提交给客户端(客户端未收到任何 writeHead)。 */
function commitBufferedError(clientRes, usage) {
  try {
    const status = Number(usage?.status) || 502;
    const bodyText = usage?.bodyHead || JSON.stringify({ error: { message: 'no available model after same-turn retry' } });
    if (!clientRes.headersSent) clientRes.writeHead(status, { 'content-type': 'application/json' });
    clientRes.end(bodyText);
  } catch { try { clientRes.end(); } catch { /* 客户端已断开 */ } }
}

/** 账本写入失败告警限频(20261127 修 P0 S1-N3):同一失败原因 60s 内只报一次,避免刷屏;
 *  计数始终累加,便于事后核对丢了多少轮。不阻断用户响应(转发已成功,记账是旁路)。 */
const usageWriteFail = { lastAt: 0, lastKey: '', count: 0 };
function reportUsageWriteFail(err, usageFile) {
  usageWriteFail.count += 1;
  const key = `${err && err.code ? err.code : 'ERR'}|${usageFile}`;
  const now = Date.now();
  if (key === usageWriteFail.lastKey && now - usageWriteFail.lastAt < 60000) return;
  usageWriteFail.lastKey = key; usageWriteFail.lastAt = now;
  console.error(`[warn] 代理账本写入失败(累计 ${usageWriteFail.count} 次,本轮次未入账):${key} — ${err && err.message ? err.message : err}`);
}

function logProxyUsage(rec, usageFile = PROXY_USAGE_LOG, configPath = null) {
  // auto 综合费率累计(2026-11-05):只记 auto 流量(显式选模与本口径无关),按 conv 累进
  // auto-blend.json——成功计入费率,served 且无 token 计失败;费率表缺失静默跳过
  // 顺序(20261127 修 P0 S1-N2):**必须先累计再 append**。updateAutoBlend 在 global 段缺失时
  // 会 seedGlobalBlend 从账本全量重算做种子,若当前行已 append 进账本,种子已含它,随后又 += 一次
  // → 当前行双计(换会话必触发 global 缺失)。先累计时账本尚无当前行,种子=纯历史,增量恰好补上它。
  if (rec.conv && rec.served && rec.requested === AUTO_MODEL) {
    try {
      const prices = loadModelPrices({ dataDir: DATA_DIR });
      if (prices) updateAutoBlend({ dataDir: DATA_DIR, conv: rec.conv, row: rec, priceTable: prices, configPath });
    } catch (e) { reportUsageWriteFail(e, 'auto-blend'); }
  }
  try {
    fs.mkdirSync(path.dirname(usageFile), { recursive: true });
    appendJsonlCrashSafe(usageFile, JSON.stringify(rec) + '\n'); // S12-N1(20261127):crash-tail 安全,半行不粘新记录
  } catch (e) { reportUsageWriteFail(e, usageFile); }
}

/** 请求 URL → 路由宿主。/apps/<host> 前缀判定;其余(含 /apps/anthropic)归 zcode。
 *  单源出口:代理转发端(reqHost)与查询端/测试同口径,加新宿主只改此处。
 *  2026-11-28 用户裁定:**TRAE 放弃 auto 档动态模型路由**(TRAE 模型清单在服务端,本地取不到,
 *  无法做「工具内自定义模型清单 → 难度定档 → 换模型」的路由),故不设 /apps/trae 前缀;
 *  TRAE 与 Cursor 一样只保留输入端节约/记账与 memorix 记忆。 */
export function hostOfUrl(url = '') {
  const m = /^\/apps\/([^/?#]+)/.exec(String(url || ''));
  if (m && ROUTING_HOST_IDS.includes(m[1])) return m[1];
  return 'zcode';
}

// ---------- HTTP 服务 ----------

export function createProxyServer({ port = PROXY_PORT, upstreamsFile = UPSTREAMS_FILE, basePath = '/apps/anthropic', chainsOverride = null, usageFile = PROXY_USAGE_LOG, healthDataDir = DATA_DIR, configPath = path.join(DATA_DIR, 'code-index.config.json'), l2Override = null } = {}) {
  // chainsOverride:测试注入的四档位链(生产恒走快照派生)
  const state = new Map(); // convKey → {model,baseRequested,humanTurns,rev}:升档阶段驻留(#1/#5 阶段粘住);rev=提交代次(并发守卫,2026-12-19)
  let phaseRevSeq = 0; // 2026-12-19 P1(20261126-S1-N1 / 20261120-S1-F2):phase 提交代次单源(单调不复用,跨 convKey 比较只同 key 内有效)
  // 20261126-S7-F4:健康表写失败(磁盘满/权限/路径坏)时的内存冷却兜底——持久化没写进去也要在本进程生效,
  // 否则下一轮继续打刚失败的模型;healthWithMem 把内存冷却并入读端,冷却到期自动清。
  const memCool = new Map(); // modelKey → {cooldownUntil, reason, failCount}
  const healthWithMem = () => {
    const h = readHealth(healthDataDir);
    if (!memCool.size) return h;
    const now = Date.now();
    h.models = h.models || {};
    for (const [k, v] of memCool) {
      if (Number(v.cooldownUntil) > now) { if (!h.models[k] || Number(h.models[k].cooldownUntil) < v.cooldownUntil) h.models[k] = v; }
      else memCool.delete(k);
    }
    return h;
  };
  const markHealthChecked = (args) => {
    const ok = markHealthCool(args);
    if (ok === false) {
      // 写失败:内存兜底(本进程生效)+ 告警已在 modelRoute 内限频落 stderr;不阻断当前响应
      if (args && args.modelKey) memCool.set(args.modelKey, { cooldownUntil: Date.now() + (Number(args.ttlMs) || 30000), reason: `${args.reason || ''}(mem-fallback)`, failCount: 1 });
    } else if (args && args.modelKey) memCool.delete(args.modelKey); // 持久化成功:内存兜底可清
    return ok;
  };
  const autoProtocolLocks = new Map(); // autoSegmentKey → {protocol,generation,pending,established,at};独立于阶段状态
  const sessionL2 = { embedFn: undefined, vectors: undefined }; // L2 融合票缓存(懒初始化:首次 L2 票时挂 embedFn/vectors;l2Live 恒开)
  const shutdownGuard = createShutdownGuard(); // 控制通道鉴权单源(shutdownToken.mjs):/health 与 /shutdown 共用
  const server = http.createServer((req, res) => {
    // 2026-12-03 端口分域配套:代理补就绪探针与优雅退出(此前只有宿主业务路径,探活只能"连端口通不通",
    // 无法确认这是不是「本形态」的代理;安装/切换前的清场流程需要能判定并停掉旧端实例)。
    // 必须在 32MB 收集逻辑之前拦截:探针不发 body,走不到 req 'end' 的常规分支。
    // 2026-12-04 修 S1-N1:两条控制通道都过鉴权门——/health 仅环回 Host 且无 Origin(挡 DNS rebinding 读取),
    // 且不再回 dataDir;响应声明 shutdownAuth:'token' 让清场知道本实例要求令牌。
    if (req.method === 'GET' && req.url === '/health') {
      const gate = shutdownGuard.authorizeHealth(req);
      if (!gate.ok) {
        try { res.writeHead(gate.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: gate.why })); } catch { /* 已断开 */ }
        return;
      }
      shutdownGuard.touch(server); // 令牌文件被临时目录清理时按内存令牌补写,保证合法清场仍可用
      const live = shutdownGuard.tokenFor(server);
      try {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, role: 'proxy', pid: process.pid, port: live?.port ?? port, packed: PACKED_INSTALL, shutdownAuth: SHUTDOWN_AUTH_TOKEN }));
      } catch { /* 已断开 */ }
      return;
    }
    if (req.method === 'POST' && req.url === '/shutdown') {
      // 2026-12-04 修 S1-N1:必须带 x-tokensaver-shutdown 令牌头 + 环回 Host + 无 Origin,否则 403(CSRF/DNS rebinding)。
      const gate = shutdownGuard.authorizeShutdown(req, server);
      if (!gate.ok) {
        // 留痕(2026-12-04):控制通道被拒要能事后查——S0-N1「代理无故退出」此前无任何证据可查。
        console.error(`[auth] /shutdown 拒绝(${gate.why}) host=${req.headers.host || '-'} origin=${req.headers.origin || '-'}`);
        try { res.writeHead(gate.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: gate.why })); } catch { /* 已断开 */ }
        return;
      }
      console.error(`[auth] /shutdown 已授权(host=${req.headers.host || '-'}),优雅退出`);
      // 优雅退出:先回 200 让调用方拿到确认,再释放监听并退出(切换/安装清场用)。
      try { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, pid: process.pid })); } catch { /* 已断开 */ }
      try { server.close(); } catch { /* 已关闭 */ }
      setTimeout(() => process.exit(0), 50);
      return;
    }
    const chunks = [];
    let size = 0;
    let over = false; // S12-3:>32MB 回 413(原直接 destroy=connection reset 无 4xx 语义)
    // 20261121 白昼重落地:夜草案「destroy 挂 res 'finish'」实测仍 ECONNRESET——finish 在响应字节 flush 即刻触发,
    // 客户端还在上传就 RST,已发的 413 被丢。改为 over 后持续排水(data 恒消费不攒),等 req 'end' 自然收尾;
    // 2s 兜底 destroy 只打永不完成上传的慢/恶意连接。
    let overKill = null;
    req.on('data', (c) => { if (over) return; chunks.push(c); size += c.length; if (size > 32 * 1024 * 1024 && !over) { over = true; try { res.writeHead(413, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'proxy_error', message: 'request body too large (>32MB)' } })); } catch { /* 已断开 */ } overKill = setTimeout(() => { try { req.destroy(); } catch { /* 已断开 */ } }, 2000); } });
    req.on('end', async () => {
      // 20261126-S14-R2-N6(2026-12-20 T1):auto 协议锁 pending 收尾放 finally——异常路径也必 settle,否则 pending 泄漏按 24h idle 才回收
      let autoLockPending = false;
      let autoSegmentKey = null;
      let autoLockGeneration = null;
      try {
      if (over) { if (overKill) { clearTimeout(overKill); overKill = null; } return; }
      // 20261119-2-S14-F4(用户拍板方案 A,2026-12-20):方法门收窄——代理对话端点只收 POST(forward 恒 POST 转发,
      // 旧版对 GET 的"透传"实为把 GET 改写为 POST {} 发上游,并非真透传)。非 POST(GET/OPTIONS 等第三方探活)明确 405,
      // 不再沿用空体 400 的模糊文案;POST 空体维持 400(S12-3)。
      if (req.method !== 'POST') {
        try { res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' }); res.end(JSON.stringify({ error: { type: 'proxy_error', message: `method ${req.method} not allowed: proxy only accepts POST chat endpoints (messages/responses/chat/completions)` } })); } catch { /* 已断开 */ }
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) { try { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'proxy_error', message: 'empty request body' } })); } catch { /* 已断开 */ } return; } // S12-3:空体 400
      // 共享模型清单(2026-12-16 用户裁定):所有 auto 宿主共用同一份 proxy-upstreams.json,
      // 不再按宿主过滤;各端只按「参数配置选中的协议」筛可路由清单。
      // TRAE 无 /apps/trae 前缀,hostOfUrl 归 zcode(其客户端本就不指向本代理)。
      const reqHost = hostOfUrl(req.url);
      const cfgForProtocol = readJson(configPath) || {};
      const poolProtocol = normalizeAutoProtocol(cfgForProtocol.autoProtocol) || 'anthropic';
      const upstreams = upstreamsForHost(readJson(upstreamsFile) || { providers: {} }, reqHost);
      let bodyObj = null;
      try { bodyObj = JSON.parse(raw); } catch { /* 非 JSON */ }
      if (!bodyObj && /(messages|responses)/.test(req.url)) { try { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'proxy_error', message: 'invalid JSON body' } })); } catch { /* 已断开 */ } return; } // S12-3:messages/responses 端点非 JSON 400(其余路径仍透传)

      const adapter = bodyObj ? pickProtocolAdapter(req.url) : null;
      // 动态显示名规范化(2026-11-07):客户端条目名可为 "auto×0.189" 形态(综合费率后缀,由
      // refreshAutoModelName 写入用户级配置),入口统一剥后缀回纯 'auto' 再走全链——
      // 下游 isAuto 严格匹配/账本口径零改动保持连续;非 auto 系名字原样透传。
      const isAutoRequest = !!(bodyObj && isAutoModelName(bodyObj.model));
      if (isAutoRequest) bodyObj.model = normalizeAutoModel(bodyObj.model);
      const requestedModel = bodyObj?.model || ''; // 改写前先留存:账本要能对出"客户端要什么/实际谁服务"
      // 入站协议(2026-11-24):上游端点形态由入站路径决定;非对话端点(adapter=null)不筛(透传)。
      const inboundProtocols = adapter && adapter.name ? [adapter.name] : null;
      const lossy = bodyObj ? scanLossy(bodyObj) : null;
      const hasLossy = !!(lossy && (lossy.thinking || lossy.isError || lossy.cacheControl || lossy.multimodal));
      // 共享池协议筛选(2026-12-16):auto 请求按 poolProtocol(参数配置选中协议)筛池;
      // 非对话端点(adapter=null)不筛(透传)。入站协议≠池协议时 auto 也过协议桥(2026-12-16 裁定),
      // 但有损内容(thinking/is_error/cache_control/多模态)fail-closed 409 拒桥(N1,2026-12-18 回归);
      // 显式模型仍按入站协议筛(有损内容 fail-closed 不变)。
      const poolProtocols = isAutoRequest && adapter ? [poolProtocol] : (hasLossy ? inboundProtocols : null);
      const routeUpstreams = isAutoRequest && adapter ? upstreamsForAutoProtocol(upstreams, poolProtocol) : upstreams;
      const convKey = convKeyOf(bodyObj, req.url, adapter || anthropicAdapter, sessionIdOf(bodyObj, req.headers));
      prunePhases(state); // 空闲超限/超量的阶段先回收(H6)
      prunePhases(autoProtocolLocks, Date.now(), { idleMs: AUTO_LOCK_IDLE_MS, max: AUTO_LOCK_MAX });
      if (adapter) {
        const segmentKey = autoSegmentKeyOf(bodyObj, { host: reqHost, adapter, headers: req.headers });
        if (isAutoRequest) {
          autoSegmentKey = segmentKey;
          // S14-20261218-N1(有损内容 fail-closed 回归):auto 请求含 thinking/is_error/cache_control/多模态
          // 且入站协议≠池协议时,跨协议桥(canonicalToChat/ToResponses 只搬 text/tool_use/tool_result)
          // 会**静默丢块**(旧版同协议 fail-closed 分支随 v1.2.5 共享池重构被删)。恢复文件头红线口径
          // (:676「fail-closed(用户定)…绝不静默丢」):本地 409 拒绝,不建/不动段锁、不打上游。
          // 入站=池协议(正常客户端形态)不受影响;无损内容照常按 2026-12-16 裁定过桥。
          if (hasLossy && poolProtocol && adapter.name !== poolProtocol) {
            const flags = [lossy.thinking && 'thinking', lossy.isError && 'is_error', lossy.cacheControl && 'cache_control', lossy.multimodal && 'multimodal'].filter(Boolean).join('/');
            const why = `auto 请求含跨协议不可无损映射内容(${flags}),入站协议 ${adapter.name} ≠ 池协议 ${poolProtocol},fail-closed 拒绝桥接;请修正客户端条目协议使其与参数配置池协议一致,或改参数配置池协议`;
            logProxyUsage({
              ts: Date.now(), conv: convKey, path: req.url, host: reqHost,
              requested: requestedModel, served: null, target: null, provider: null, resolvedProvider: null,
              status: 409, reason: `auto-lossy-bridge:${flags}`, switched: false, routeMode: 'tier',
              autoProtocol: poolProtocol, autoSegment: segmentKey,
              autoProtocolLocked: !!(autoProtocolLocks.get(segmentKey)?.established), protocolBridge: null,
              bodyBytes: size, durationMs: 0,
            }, usageFile, configPath);
            try { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'auto_lossy_bridge_refused', message: why } })); } catch { /* 客户端已断开 */ }
            return;
          }
          const locked = autoProtocolLocks.get(segmentKey);
          // 共享池(2026-12-16):段锁协议=**池协议**(config.autoProtocol)——
          // 与转发端协议筛选同源。auto 请求的入站协议不再参与锁判定(同协议约束由「入站=池协议」的
          // 正常客户端行为满足;参数配置改了协议但客户端条目未刷新时,段内自动按新池协议转发)。
          // 显式模型阶段清锁逻辑不变。
          if (locked && locked.protocol !== poolProtocol) {
            const why = `auto 激活段协议已锁定为 ${locked.protocol},当前池协议为 ${poolProtocol};请先选择显式模型结束本段,再重新启用 auto`;
            logProxyUsage({
              ts: Date.now(), conv: convKey, path: req.url, host: reqHost,
              requested: requestedModel, served: null, target: null, provider: null, resolvedProvider: null,
              status: 409, reason: `auto-protocol-conflict:${why}`, switched: false, routeMode: 'tier',
              autoProtocol: poolProtocol, autoSegment: segmentKey, autoProtocolLocked: true, protocolBridge: null,
              bodyBytes: size, durationMs: 0,
            }, usageFile, configPath);
            try { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'auto_protocol_locked', message: why } })); } catch { /* 客户端已断开 */ }
            return;
          }
          if (locked) {
            autoLockGeneration = locked.generation;
            locked.pending = (Number(locked.pending) || 0) + 1;
            locked.at = Date.now();
            autoLockPending = true;
          } else {
            // 首个成功请求才正式建锁;pending 占位只防止并发首轮跨协议各自成功。
            autoLockGeneration = `${Date.now()}:${Math.random().toString(36).slice(2)}`;
            autoProtocolLocks.set(segmentKey, { protocol: poolProtocol, generation: autoLockGeneration, pending: 1, established: false, at: Date.now() });
            autoLockPending = true;
            // 重新定档(P3-2,2026-11-24 用户裁定「重新 auto 应重新定档」):新 auto 段首轮清掉本会话档位相位,
            // 不继承显式模型段留下的 sticky/上梯钉。必须在"建锁"这支清,不能在显式清锁那支清——显式请求随后
            // 自己的路由还会写回相位;只有新 auto 段开始(锁不存在)时清,才能让 auto 首轮重新难度定档。
            // 连续 auto 段(锁已存在)不走这支,sticky/阶段粘住照常。全新会话此处相位本就为空,delete 为无操作。
            state.delete(convKey);
          }
        } else {
          // 显式模型阶段不属于 auto 段:立即清锁,旧在途 auto 请求凭 generation 失效,不能复活。
          autoProtocolLocks.delete(segmentKey);
        }
      }
      let targetModel = requestedModel;
      let decision = { reason: 'passthrough' };
      let would = null;
      let l1Type = null;
      const routeMode = 'tier'; // 2026-11-03 用户终裁:role 两档制已废,tier 四档难度制唯一
      let diffDecision = null;
      let retryCtx = null; // 同轮重选所需的重解析上下文:{ro, tierChains}
      let loopStreak = 0; // 死循环证据(2026-11-05 A 项):块内检测,账本写入(块外)要读,故在外层声明
      let loopName = null;
      let loopRaw = 0; // 原始尾连数(阈值下也记,账本诊断用)
      let roundErrCount = null; // 本轮 tool_result 报错数(v2 证据采集 2026-11-08):块内数,账本(块外)要读
      let roundErrStreak = 0; // 决策时点的连败计数(账本记决策证据;非状态最终值)
      let rRefUsed = null; // R-ref 预兜底票(v2.1):本轮被救到的档位(账本结构化留痕;影子账里另有逐条明细)
      let lastKindLog = null; // 显式轮型(此前靠 reason 反推,v2 起直接落账)
      let prevHuman = null; // 前轮人类 prompt 摘要≤400 字(人类轮提取;rRef/D4 咨询 context 与账本 prevHead 共用)
      let prevAssistant = null; // 上一条助手回复摘要≤400 字(2026-11-22:续接轮任务难度只能从上一轮回复内容推断,接进 tev1 arm1 context)
      let l2KnnVote = null; // 本轮 kNN 原始票(L2 融合块落,影子账消费:2026-11-22 L2 降档救援影子)
      let promptHeadLog = null; // 本轮任务的人类 prompt 头(与影子/黄金集同 200 字口径,pkey join 用)
      let myCommitRev = null; // 2026-12-19:本请求决策提交的代次(滑档成功回写的乐观锁基准,见 20261120-S1-F2)
      const phaseRevAtArrival = state.get(convKey)?.rev || 0; // 2026-12-19 P1:到达时相位代次(await 期间别人提交过 ⇒ 提交时判并发交错)
      // 归一消息(2026-11-24,Responses 接入):协议差异收敛在 adapter.messagesOf —
      // 决策内核(轮型/人类文本/工具报错/重复调用)只认这一份 messages(Chat/Responses 各自的 input 由适配器映射)。
      const routeMsgs = adapter && typeof adapter.messagesOf === 'function' ? adapter.messagesOf(bodyObj) : null;
      if (adapter && Array.isArray(routeMsgs)) {
        const ro = mrRoutingOptions(configPath, reqHost, poolProtocol);
        // 同名取序(2026-11-05):共享清单(2026-12-16)后合并各宿主的 UI 拖动序/文件键序,
        // resolveRole 在 providerPriority 之后按它排同名供应商——UI 把谁排前,冷却滑动就先耗谁的额度。
        const providerOrder = Object.values(upstreams.providerOrder || {}).flat();
        const lastKind = adapter.lastMessageKind(routeMsgs);
        lastKindLog = lastKind;
        try {
          const head = String(adapter.lastHumanText(routeMsgs) || '').slice(0, 200);
          if (head) promptHeadLog = head;
        } catch { /* prompt 头取不到不阻塞记账 */ }
        // 前轮人类 prompt 摘要(2026-11-09 S3/D4):人类轮算一次——rRef/D4 咨询的 context 与账本 prevHead 字段共用;
        // 直接写外层 prevHuman(1262 行声明),勿在块内重复 let 同名遮蔽——账本在块外读同一变量(2026-11-10 审计 P0 修复)
        if (lastKind === 'human') {
          try {
            const msgs = routeMsgs || [];
            for (let i = msgs.length - 2; i >= 0; i--) {
              const m = msgs[i];
              // S14-P4(2026-11-14):content 支持 blocks 数组形态(Anthropic [{type:'text',text}])——
              // 旧实现只认 string,数组形态 prevHuman 恒 null → rRef/D4 咨询 context 静默缺失
              if (m && m.role === 'user') {
                const txt = Array.isArray(m.content)
                  ? m.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
                  : String(m.content || '');
                if (txt.trim()) { prevHuman = txt.slice(0, 400); break; }
              }
            }
          } catch { /* 取不到不带上下文 */ }
          // 上一条助手回复摘要≤400 字(2026-11-22 用户定档):"继续/好的"这类续接轮的任务难度只能从上一轮
          // 回复内容推断,接进 tev1 arm1 的 context(只喂决策模型,不进词法/L2——助手文本满是词表词会污染词法)。
          // 与前轮人类 prompt 并列拼进同一 context(见下行 rRef 咨询),blocks 数组形态同 S14-P4 口径。
          try {
            const msgs = routeMsgs || [];
            for (let i = msgs.length - 2; i >= 0; i--) {
              const m = msgs[i];
              if (m && m.role === 'assistant') {
                const txt = Array.isArray(m.content)
                  ? m.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
                  : String(m.content || '');
                if (txt.trim()) { prevAssistant = txt.slice(0, 400); break; }
              }
            }
          } catch { /* 取不到不接 */ }
        }
        const l1 = lastKind === 'human' ? classifyPrompt(adapter.lastHumanText(routeMsgs)) : null;
        // 难度定档:人类轮算一次,tier 实弹决策与四档影子共用同一结果
        // 档案(mtime 缓存,默认 disabled)⇒ 人工 --enable 后这里真的改判;读不到/未启用 = 纯词法,零影响
        if (lastKind === 'human') {
          try { diffDecision = classifyDifficulty(adapter.lastHumanText(routeMsgs), { calibration: loadTierCalibration() }); } catch { diffDecision = null; }
          // S2-F2(20261118):词法原始快照必须在 L2 融合/r3Lexical/臂改档**之前**取——l2Live 现恒开,
          // 事后读 diffDecision 会把融合救回后的档/置信记成词法档,污染 D4/D5 门禁对账。
          const lexSnapshot = diffDecision ? { tier: diffDecision.tier, confidence: Number(diffDecision.confidence) } : null;
          // L2 融合票(2026-11-06 进化回路接通):词法判 R1 但 kNN 投 multi 且置信过 l2Live.minConf ⇒ 救回 R2。
          // v2(2026-11-08):词法判 R2 + kNN 高置信投 R3 ⇒ 救回 R3(向量库无 R3 类时自然投不出,fail-open)。
          // modelRouting.l2Live.{enabled,minConf} 门控(ro 每请求现读,改配置即时生效),全程 fail-open:
          // 向量表缺失/嵌入失败/任何异常 = 维持词法定档,零影响。embedFn/vectors 按会话缓存(热路径不重载)。
          if (diffDecision && (diffDecision.tier === 'R1' || diffDecision.tier === 'R2') && ro.l2Live.enabled) {
            try {
              const l2fn = sessionL2.embedFn || (sessionL2.embedFn = l2Override?.embedFn || await l2EmbedFn({ dataDir: DATA_DIR })); // S2-F2 测试注入缝
              if (l2fn) {
                const doc = sessionL2.vectors || (sessionL2.vectors = l2Override?.vectors || loadVectors(DATA_DIR)); // S2-F2 测试注入缝
                // S2-N2(20261126 夜审,2026-12-20):在线 L2 融合必须过向量指纹门(与 classifyRoute/autoExemplars 同口径)。
                // loadVectors 在两层指纹都不匹配时会把 raw doc 原样交回,旧码直接 knnClassify ⇒ 同维异模型仍出高置信票。
                // 测试注入缝(vectors 带 model)同样须对得上,不符即弃权(维持词法定档,不抛错)。
                if (doc && doc.vectors && vectorsMatchModel(doc)) {
                  const vec = await l2fn(adapter.lastHumanText(routeMsgs));
                  const knn = knnClassify(vec, doc);
                  l2KnnVote = knn; // 影子账消费(L2 降档救援):留原始票,别只活在本块作用域里
                  const rescue = l2TierRescue(diffDecision, knn, { minConf: ro.l2Live.minConf });
                  if (rescue) diffDecision = { ...diffDecision, tier: rescue.tier, confidence: rescue.confidence, reason: `${diffDecision.reason}+${rescue.rule}` };
                }
              }
            } catch { /* L2 融合失败 = 维持词法定档 */ }
          }
          // R3 词法总闸(v2 2026-11-08):r3Lexical.enabled=false 时词法 R3 一律降 R2——
          // 只改实弹决策输入,审计与账本以降档后口径为准(与实弹一致);权威语义见 tierClassify 文件头"同击制"。
          if (diffDecision && diffDecision.tier === 'R3' && !ro.r3Lexical.enabled) {
            diffDecision = { ...diffDecision, tier: 'R2', reason: `${diffDecision.reason};r3Lexical 关闭,词法 R3 降 R2` };
          }
          // R-ref 预兜底票,双臂(v2.1-v2.4 2026-11-08;v3 2026-11-09 档案制):
          //   arm1 歧义 R1:触发窗按档案 window——'ambiguous'=词法置信≤RREF_AMB_CONF(旧窄缝),
          //     'all-r1'=全部 R1 轮咨询(本地零成本标定窗);法官投到 R1 以上任何档都
          //     **只按 R2 救回**(v2.4 用户裁定:一步一档封顶,R3 一跃留给 arm2 的 R2→R3 通道);
          //     live=false 影子先行(只记不改);R4 恒不救(只认显式点名)。
          //   arm2 R2 救回:词法定档 R2 即现查(r3Rescue 独立开关),法官投 R3 过 r3MinConf ⇒ 救回 R3 执行;
          //     判定失败/投他档/置信不足 = 维持 R2 原档(fail-open)。
          // 双臂共用:总闸 decisionOn(本地恒开)、断路器未开、prompt ≤ maxChars、pkey 缓存 6h(按模型身份分键)、
          // 影子账逐条留痕(arm/rescueTier 字段区分)。v2.3:次闸 rRef.enabled 已删(总闸+两臂闸即完整开关面)。
          // D4 快照(2026-11-09 审查修):原始词法档 + 临界 flags 必须在**臂改档之前**取——
          // 臂1/arm2 救回会改写 diffDecision.tier,事后直读会把"救回后的档"记成词法档,污染 flags 分布对账。
          const d4Flags = diffDecision && diffDecision.flags && typeof diffDecision.flags === 'object' ? diffDecision.flags : null;
          const d4L1Tier = lexSnapshot ? lexSnapshot.tier : null; // S2-F2:词法原始(融合前)
          const d4L1Conf = lexSnapshot ? lexSnapshot.confidence : null;
          const consultCtx = buildConsultContext(prevHuman, prevAssistant);
          const rRefArm1 = !!(diffDecision && diffDecision.tier === 'R1'
            && (ro.rRef.window === 'all-r1' || Number(diffDecision.confidence) <= RREF_AMB_CONF)
            && ro.decisionOn);
          const rRefArm2 = !!(diffDecision && diffDecision.tier === 'R2' && ro.decisionOn && ro.rRef.r3Rescue);
          if (rRefArm1 || rRefArm2) {
            const consultText = String(adapter.lastHumanText(routeMsgs) || '');
            if (consultText.length <= ro.rRef.maxChars) {
              // 前轮摘要已在人类轮公共处提取(prevHuman/prevAssistant):指代类 prompt("刚才的测试…")盲判是决策模型漏判主因
              // 2026-11-22:context 扩入上一条助手回复摘要,并在法官 400 字额度内为它留位;缓存键一并算入。
              const cKey = promptHeadLog ? promptKey(promptHeadLog) : null;
              const cHash = contextHash(consultCtx);
              const cached = rRefCacheGet(cKey, ro.decisionModel, cHash);
              const negCached = !!cached && cached.negative === true; // S2-F4:负缓存命中=短窗跳过咨询
              let vote = cached && !negCached ? { tier: cached.tier, confidence: cached.confidence, cached: true } : null;
              let voteLatency = null;
              if (!vote && !negCached) {
                try {
                  const dm = await import('./decisionModel.mjs');
                  // 断路器按该实例配置目录隔离(生产=DATA_DIR,隔离测试=注入临时目录,互不绑架)
                  if (!dm.breakerOpen(path.dirname(configPath))) {
                    const jr = await dm.judgeTier(consultText, { context: consultCtx, config: readJson(configPath), dataDir: path.dirname(configPath), timeoutMs: Math.min(RREF_CONSULT_TIMEOUT_MS, ro.rRef.maxLatencyMs || RREF_CONSULT_TIMEOUT_MS) }); // S2-F1:超时兜底单源(thresholds)
                    if (jr.answer && /^R[1-4]$/.test(String(jr.answer.type))) {
                      vote = { tier: String(jr.answer.type), confidence: Number(jr.answer.confidence) || 0, cached: false };
                      voteLatency = Number(jr.latencyMs) || null;
                      if (cKey) rRefCacheSet(cKey, vote, ro.decisionModel, cHash);
                    }
                  }
                } catch { if (cKey) rRefCacheSet(cKey, { tier: null, confidence: 0, negative: true }, ro.decisionModel, cHash); /* S2-F4:失败负缓存 60s,fail-open 维持词法 */ }
              }
              if (vote) {
                const conf = Number(vote.confidence);
                // 救回目标档(v2.4):臂1 恒封顶 R2——法官投到 R1 以上任何档(R2/R3/R4),一步一档只到 R2;
                // 臂2 只在法官投 R3 且过 r3MinConf 时到 R3。两臂都不压制、都受各自置信闸。
                const arm1Rescue = rRefArm1 && ro.rRef.live && vote.tier !== 'R1' && conf >= ro.rRef.minConf;
                const arm2Rescue = rRefArm2 && vote.tier === 'R3' && conf >= ro.rRef.r3MinConf;
                const rescueTier = arm2Rescue ? 'R3' : (arm1Rescue ? 'R2' : null);
                logRRefShadow(path.dirname(usageFile || PROXY_USAGE_LOG), {
                  ts: Date.now(), pkey: cKey, contextHash: cHash, promptHead: promptHeadLog,
                  arm: rRefArm2 ? 'r3-rescue' : 'r1-amb',
                  // 20261218-S2-N5(2026-12-20 T2):lexSnapshot 缺失时不再按臂别虚构(R2/R1)——如实记 null(未实测),
// 消费侧(rrefAudit 拼 rank 时 null→0 自动不参与高档统计;profileCalibrate 侧 l1Tier||'R1' 为旧行兼容保持)。
                  l1Tier: lexSnapshot ? lexSnapshot.tier : null, l1Conf: lexSnapshot ? lexSnapshot.confidence : Number(diffDecision.confidence), // S2-F2:影子 l1Conf 用词法原始
                  rTier: vote.tier, rConf: conf, cached: vote.cached === true, rescueTier,
                  live: rRefArm2 ? true : !!ro.rRef.live, applied: !!rescueTier, host: reqHost,
                  latencyMs: voteLatency, window: rRefArm2 ? null : ro.rRef.window, // v3:D3 参与度入账(延迟/触发窗)
                });
                if (rescueTier) {
                  rRefUsed = rescueTier;
                  const capped = rescueTier !== vote.tier ? `,臂1 封顶 R2(法官原票 ${vote.tier})` : '';
                  diffDecision = {
                    ...diffDecision, tier: rescueTier, confidence: conf,
                    reason: `${diffDecision.reason}+rRef救回(决策票 ${vote.tier}@${conf.toFixed(2)}${capped},${rRefArm2 ? 'R2→R3' : '兜底前'})`,
                  };
                }
              }
            }
          }
          // D4 临界轮仲裁票(影子,2026-11-09 v3 方案 §3 D4):三类词法临界——verifyBlocked(疑问拦截 R1)/
          // r3NearMiss(顶格词命中但独立印证不足,落 R2)/ marginalR2(单信号边际置信 R2)——咨询决策票,
          // **只记不改档**(applied 恒 false):影子对账(rrefAudit)达标后才谈救回权。与 arm1/arm2 共用
          // pkey+模型身份缓存 6h(同轮零重复判定);判定失败/超时 = 影子行缺失,fail-open。
          if (d4Flags && ro.decisionOn) {
            const consultText4 = String(adapter.lastHumanText(routeMsgs) || '');
            if (consultText4.length <= ro.rRef.maxChars) {
              const cKey4 = promptHeadLog ? promptKey(promptHeadLog) : null;
              const cHash4 = contextHash(consultCtx);
              const cached4 = rRefCacheGet(cKey4, ro.decisionModel, cHash4);
              const negCached4 = !!cached4 && cached4.negative === true; // 20261218-S2-N3:负缓存命中=短窗跳过咨询(与 arm1 同口径)
              let vote4 = cached4 && !negCached4 ? { tier: cached4.tier, confidence: cached4.confidence, cached: true } : null;
              let latency4 = null;
              if (!vote4 && !negCached4) {
                try {
                  const dm4 = await import('./decisionModel.mjs');
                  if (!dm4.breakerOpen(path.dirname(configPath))) {
                    const jr4 = await dm4.judgeTier(consultText4, { context: consultCtx, config: readJson(configPath), dataDir: path.dirname(configPath), timeoutMs: Math.min(RREF_CONSULT_TIMEOUT_MS, ro.rRef.maxLatencyMs || RREF_CONSULT_TIMEOUT_MS) }); // S2-F1:超时兜底单源(thresholds)
                    if (jr4.answer && /^R[1-4]$/.test(String(jr4.answer.type))) {
                      vote4 = { tier: String(jr4.answer.type), confidence: Number(jr4.answer.confidence) || 0, cached: false };
                      latency4 = Number(jr4.latencyMs) || null;
                      if (cKey4) rRefCacheSet(cKey4, vote4, ro.decisionModel, cHash4);
                    }
                  }
                } catch {
                  // 20261218-S2-N3(2026-12-20 T2):判定不可用期写负缓存 60s(与 arm1 同口径),避免每个 D4 临界轮重付 timeoutMs
                  if (cKey4) rRefCacheSet(cKey4, { tier: null, confidence: 0, negative: true }, ro.decisionModel, cHash4);
                  /* D4 影子 fail-open */
                }
              }
              if (vote4) {
                logRRefShadow(path.dirname(usageFile || PROXY_USAGE_LOG), {
                  ts: Date.now(), pkey: cKey4, contextHash: cHash4, promptHead: promptHeadLog, arm: 'd4-critical',
                  flags: d4Flags, l1Tier: d4L1Tier, l1Conf: d4L1Conf,
                  rTier: vote4.tier, rConf: Number(vote4.confidence), cached: vote4.cached === true,
                  rescueTier: null, live: false, applied: false, host: reqHost,
                  latencyMs: latency4, window: null,
                });
              }
            }
          }
        }
        // 证据升级(P2,逐级上梯):连续 2 个工具轮含报错 tool_result → 申请上梯;
        // 目标档=当前服务档+1(decideTarget 内定,封顶 R4;2026-12-19 放行 R3→R4),上梯成功后 errStreak 清零重新积累
        const rawPhase0 = state.get(convKey) || null;
        const phaseProvider0 = rawPhase0?.providerId ? routeUpstreams.providers?.[rawPhase0.providerId] : null;
        // 旧阶段可能来自显式模型/已移除供应商;auto 只接受严格同协议池里仍可达的钉死模型。
        const phase0 = isAutoRequest && rawPhase0?.model && (!phaseProvider0 || phaseProvider0.enabled === false || !phaseProvider0.apiKey || !(phaseProvider0.models || []).includes(rawPhase0.model)) ? null : rawPhase0;
        let errStreak = 0;
        let escalate = false;
        let eagerR3 = false; // P2 提前一拍(v2 2026-11-08):R2 难度第 1 次报错即上 R3,见下方工具轮块
        // 死循环检测(2026-11-05 A 项):同工具同参数连续调用 ≥4 次 = 模型在"空烧"(工具全成功但没用)。
        // 这类失败不产生 is_error ⇒ P2 等不到;直接当上梯证据(换强模型是最正当的破局理由)。
        const loop = typeof adapter.countRepeatCalls === 'function' ? adapter.countRepeatCalls(routeMsgs) : { count: 0, name: null, key: null, sameOut: 0 };
        // 判死循环(2026-11-06):尾连 ≥4;或尾连 ≥3 且同结果实锤 ≥2(提前一拍介入)
        loopStreak = loopFiredOf(loop) ? loop.count : 0;
        loopName = loop.count > 0 ? loop.name : null;
        loopRaw = loop.count || 0;
        if (lastKind === 'tool') {
          const errs = adapter.countToolErrors(routeMsgs);
          roundErrCount = errs;
          errStreak = errs > 0 ? ((phase0?.errStreak || 0) + 1) : 0;
          escalate = errStreak >= 2 || loopStreak > 0;
          // P2 提前一拍(v2 2026-11-08 重建裁定;2026-12-19 扩到 R3):任务难度定档 R2 或 R3 时第 1 次报错即上下一档
          // (R2→R3 / R3→R4,不等第 2 连败);R1→R2 仍维持 2 连败不变。工具轮的 lastHumanText 恒可读(即本轮任务的人类 prompt)。
          // 服务档是否真在 R2/R3 由 decideTarget 内验(档位语义只在决策层一处)。
          if (!escalate && ro.r3Lexical.enabled && ro.r3Lexical.eagerEscalate && errStreak >= 1 && loopStreak === 0) {
            try {
              const tTier = classifyDifficulty(adapter.lastHumanText(routeMsgs))?.tier;
              eagerR3 = tTier === 'R2' || tTier === 'R3';
            } catch { eagerR3 = false; }
          }
        }
        roundErrStreak = errStreak;
        // 四档链(同一份快照按 tierOfModel 分桶,档内品牌优先序+档位序数排序;chainsOverride=测试注入的档位链)
        const tierChains = chainsOverride || deriveTierChains(routeUpstreams, { brandPriority: ro.brandPriority, modelTiers: ro.modelTiers, lightSuffixes: ro.lightSuffixes, providerPriority: ro.providerPriority, providerOrder, primaryModels: ro.primaryModels, aliases: ro.aliases, protocols: poolProtocols });
        retryCtx = { ro, tierChains, providerOrder }; // 留给运行时 429 同轮重选:重跑 resolveTier 档内滑/降档
        // 健康/库存快照每轮读一次:实弹决策与难度裸解析审计共用(此前审计块各自重读一遍,同参数重复计算)
        const health0 = healthWithMem();
        const inventory0 = inventoryFromUpstreams(routeUpstreams);
        const d = decideTarget({
          requestedModel: bodyObj.model, lastKind, diff: diffDecision,
          tierChains, providerPriority: ro.providerPriority, providerOrder, aliases: ro.aliases,
          inventory: inventory0,
          health: health0, upstreams: routeUpstreams,
          phase: phase0, guard: switchGuard(configPath), contextBytes: size,
          errStreak, escalate, eagerR3, loopStreak,
          tierClassify: { modelTiers: ro.modelTiers, lightSuffixes: ro.lightSuffixes },
          // 入站协议(2026-11-24):fail-closed 请求按协议筛链;无损请求池子全协议(桥负责信封)
          protocol: poolProtocols ? poolProtocols[0] : null,
          brandPriority: ro.brandPriority,
          // 续接轮保留(2026-11-22 第一档):人类轮判定是否续接(短确认/短指代),阶段内沿用任务档
          continuation: lastKind === 'human' ? isContinuationTurn(adapter.lastHumanText(routeMsgs)).continuation : false,
        });
        decision = d;
        // 门控通知(2026-11-05):拦截连击/疲劳放行落 data/usage/gate-notice.json,prompt-guard 据此注入压缩建议
        try { updateGateNotice({ dataDir: healthDataDir, decision: d, est: estimateContextTokens(size) }); } catch { /* 通知失败不影响路由 */ }
        // P2 上梯事件影子(v2 2026-11-08):上梯发生在工具轮,而影子账本此前只记人类轮 ⇒ escalated 回流
        // 通道事实性失效(全史 shadow escalated 仅 1 行)。上梯成功当轮补一行事件:tier 留空(工具轮无定档),
        // prompt 用本轮任务的人类 prompt(loadShadowEvidence 按 pkey 捕获该任务的硬下界证据),tierReason 记来源。
        if (d.escalated === true) {
          try {
            logTierShadow({
              dataDir: healthDataDir, prompt: adapter.lastHumanText(routeMsgs),
              tier: null, tierConfidence: 0, tierReason: `p2-escalation:${d.reason}`,
              servedModel: d.model, decisionTier: d.tier || null, escalated: true, switched: d.switched === true,
              servedTier: tierOfModel(d.model, { modelTiers: ro.modelTiers, lightSuffixes: ro.lightSuffixes }) || null,
              escalationFrom: d.escalationFrom || null, escalationTo: d.escalationTo || null, host: reqHost,
            });
          } catch { /* 事件影子失败不影响转发 */ }
        }
        l1Type = l1 && l1.type ? l1.type : null;
        // 难度裸解析审计(原"四档影子",2026-11-04 复审正名):tier 已是唯一实弹,这里记的是
        // **只按难度、不受阶段粘住/切换税门控/sticky 约束**时会解析到哪个模型(wouldTier/wouldModel),
        // 与实弹 servedModel 对照 → 观察 R4 是否误升、门控与阶段抑制了多少次换档(黄金集 R4 覆盖恒为 0,
        // R4 定档只能靠这份真实流量证据校准)。复用本轮已算的 diff/tierChains/health/inventory,不重复计算。
        // 全程 try/catch:审计任何异常都不得影响转发。
        if (lastKind === 'human') {
          try {
            const diff = diffDecision || classifyDifficulty(adapter.lastHumanText(routeMsgs), { calibration: loadTierCalibration() });
            const tr = resolveTier(diff.tier, {
              cfg: { modelRouting: { chains: tierChains, providerPriority: ro.providerPriority, providerOrder, aliases: ro.aliases } },
              inventory: inventory0, health: health0,
              reachable: ({ providerId, model }) => isProxyReachable({ providerId, model, upstreams: routeUpstreams }),
            });
            // 歧义轮(置信≤0.5 的 R1)影子 A/B:只记"改判 R2"会解析到哪,不改实弹——攒数据再定策略
            const ambiguousR1 = diff.tier === 'R1' && Number(diff.confidence) <= RREF_AMB_CONF; // S1-F2(2026-11-17):歧义窗阈值取单源
            const amb = ambiguousR1 ? resolveTier('R2', {
              cfg: { modelRouting: { chains: tierChains, providerPriority: ro.providerPriority, providerOrder, aliases: ro.aliases } },
              inventory: inventory0, health: health0,
              reachable: ({ providerId, model }) => isProxyReachable({ providerId, model, upstreams: routeUpstreams }),
            }) : null;
            // 短轮影子观察(2026-11-22 第一档,用户定档):确认句("好的/继续/对")记"继承上一档"会解析到哪
            // (inheritWouldTier/Model,R3/R4 均维持原档,不封顶 R2——与实弹续接闸同口径),用于和 tev1 arm1
            // 救回对账;新短指令("修一下")只打 shortTurn 标签。上一表现档取 state(此刻仍是上轮相位,下行才覆盖写)。
            const shortSc = classifyShortTurn(adapter.lastHumanText(routeMsgs));
            let inheritWouldTier = null;
            let inheritWouldModel = null;
            if (shortSc.kind === 'ack') {
              inheritWouldTier = state.get(convKey)?.tier || null;
              if (inheritWouldTier) {
                const inr = resolveTier(inheritWouldTier, {
                  cfg: { modelRouting: { chains: tierChains, providerPriority: ro.providerPriority, providerOrder, aliases: ro.aliases } },
                  inventory: inventory0, health: health0,
                  reachable: ({ providerId, model }) => isProxyReachable({ providerId, model, upstreams: routeUpstreams }),
                });
                inheritWouldModel = inr ? (inr.modelId || null) : null;
              }
            }
            // L2 降档救援影子(2026-11-22 影子先行,只记账不改):终判 R2 但 kNN 以 ≥L2_DOWN_MIN_CONF 投 light
            // ⇒ 记"改判 R1"会解析到哪(l2DownWould*)——与 ambWould*(改判 R2)镜像对账。升档花真钱、
            // 降档有 P2 上梯兜底,代价不对称,先攒数据再谈转正。l2KnnVote 只在词法 R1/R2 轮被 L2 块置值。
            const l2Down = l2DownWouldTierOf(diff.tier, l2KnnVote) ? resolveTier('R1', {
                cfg: { modelRouting: { chains: tierChains, providerPriority: ro.providerPriority, providerOrder, aliases: ro.aliases } },
                inventory: inventory0, health: health0,
                reachable: ({ providerId, model }) => isProxyReachable({ providerId, model, upstreams: routeUpstreams }),
              }) : null;
            logTierShadow({
              dataDir: healthDataDir, prompt: adapter.lastHumanText(routeMsgs),
              tier: diff.tier, tierConfidence: diff.confidence, tierReason: diff.reason,
              wouldTier: tr.tier || null, wouldModel: tr.modelId || null, wouldProvider: tr.providerId || null,
              downgraded: tr.downgraded === true, servedModel: d.model || requestedModel,
              decisionTier: d.tier || null,
              // 20261122-S2-F2(2026-12-20 T2):人类轮影子行只记当轮事件 escalated(不把阶段态 OR 进来);
              // 阶段态另立 phaseEscalated 字段(保守:只加字段,消费方 tierTruth 仍只读 escalated=当轮硬证据)。
              escalated: d.escalated === true,
              phaseEscalated: !!(d.nextPhase && d.nextPhase.escalated === true) || !!(state.get(convKey) && state.get(convKey).escalated === true),
              switched: d.switched == null ? null : !!d.switched,
              servedTier: tierOfModel(d.model || requestedModel, { modelTiers: ro.modelTiers, lightSuffixes: ro.lightSuffixes }) || null,
              ambWouldTier: amb ? (amb.tier || null) : null,
              ambWouldModel: amb ? (amb.modelId || null) : null,
              flagship: !!(diff && diff.tier === 'R4'), // P3(2026-12-19):难度 R4 人类轮盖用户侧真值章(loadShadowEvidence 回流黄金集)
              host: reqHost,
              shortTurn: shortSc.short ? shortSc.kind : null,
              inheritWouldTier, inheritWouldModel,
              l2DownWouldTier: l2Down ? (l2Down.tier || 'R1') : null,
              l2DownWouldModel: l2Down ? (l2Down.modelId || null) : null,
            });
          } catch { /* 审计失败绝不影响实弹转发 */ }
        }
        // 阶段合并:escalated 仅作账本审计留痕(上梯目标由服务档决定,无需墓碑拦截重复升级);
        // 上梯成功轮 errStreak 清零——新档重新积累 2 连报错才继续上梯(R1→R2→R3 逐级,不越级);
        // errStreak 随状态驻留——普通 sticky 工具轮也要落墓碑,否则连续报错轮计数每轮清零,
        // 证据升级永远凑不齐 2 连(2026-11-03 实弹三连探针抓到);人工改档/收尾/无错轮后重新计数。
        const prevPhase = state.get(convKey);
        const escalatedFlag = d.nextPhase?.escalated === true || prevPhase?.escalated === true || d.escalated === true;
        // 2026-12-19 P1(20261126-S1-N1):并发交错守卫——到达时代次 ≠ 当前代次 ⇒ 本请求 await(L2/决策票)期间别人已提交。
        // 此时 R2 sticky 等分支的 r1Streak:0 不得重置并发 R1 宽限:r1Streak 取 max,提交顺序任意宽限最多生效一次。
        const concurrentCommit = (prevPhase?.rev || 0) !== phaseRevAtArrival;
        if (d.nextPhase) {
          const nextPhase = { ...d.nextPhase, escalated: escalatedFlag, errStreak: d.escalated ? 0 : errStreak, at: Date.now() };
          if (concurrentCommit) nextPhase.r1Streak = Math.max(Number(nextPhase.r1Streak) || 0, Number(prevPhase?.r1Streak) || 0);
          nextPhase.rev = ++phaseRevSeq;
          state.set(convKey, nextPhase);
          myCommitRev = nextPhase.rev;
        } else if (escalatedFlag || errStreak > 0) {
          state.set(convKey, { escalated: escalatedFlag, errStreak, at: Date.now(), rev: ++phaseRevSeq });
        } else state.delete(convKey);
        if (d.switched) bodyObj.model = d.model;
        targetModel = bodyObj.model;
        bodyObj = adapter.prepareBody(bodyObj);
      }

      // /apps/<宿主> 前缀统一剥掉(ZCode=/apps/anthropic,Qoder=/apps/qoder),上游只收 /v1/* 后缀
      const appPrefix = (req.url.match(/^\/apps\/[^/]+/) || [null])[0]
        || (req.url.startsWith(basePath) ? basePath : null);
      const suffix = appPrefix ? req.url.slice(appPrefix.length) : req.url;
      const started = Date.now();

      // 虚拟档位名 auto 绝不原样发给真实账号:解析不出真实模型=该宿主无可路由清单(快照空或全冷却)。
      // 此前它被当普通模型名透传,上游回 404、按 config 族计入健康档案 failCount,白付一次往返还污染冷却。
      if (bodyObj && bodyObj.model === AUTO_MODEL) {
        const why = `${reqHost} 宿主的 auto 档解析不出真实模型(路由清单为空或全部冷却)`;
        if (autoLockPending) { settleAutoProtocolLock(autoProtocolLocks, autoSegmentKey, autoLockGeneration, false); autoLockPending = false; }
        logProxyUsage({
          ts: started, conv: convKey, path: req.url, host: reqHost,
          requested: requestedModel, served: null, target: null, provider: null, resolvedProvider: null,
          ingress: ingressProviders(routeUpstreams).join(',') || null,
          status: 502, reason: `auto-unresolved:${why}`, switched: false, routeMode,
          autoProtocol: isAutoRequest ? adapter?.name || null : null, autoSegment: autoSegmentKey,
          autoProtocolLocked: !!(autoSegmentKey && autoProtocolLocks.get(autoSegmentKey)?.established), protocolBridge: null,
          bodyBytes: size, durationMs: Date.now() - started,
        }, usageFile, configPath);
        try {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'proxy_error', message: `${why};请检查 data/routing/proxy-upstreams.json 与 data/model-health.json` } }));
        } catch { /* 客户端已断开 */ }
        return;
      }

      const isStream = bodyObj?.stream === true;
      const meta = { stream: isStream };
      // 运行时 429/5xx 同轮重选(2026-11-03):失败轮本就拿不到回复,同轮冷却失败模型→重跑 resolveTier
      // (档内滑下一个 / R4→R3→R2→R1 降档)→换模型重发,上限 maxRetries 次;全失败才把末次错误提交给客户端。
      // 只在能重解析出新模型时才真的重发,否则等价旧的"单次透传"行为。
      // 滑档起点(2026-11-04 用户定档):难度定档轮(R2-R4 及 R1 降档轮,decision.tier 有值)从生效档起滑;
      // sticky 请求(具体模型名且未触发 R1 降档、工具续接沿用模型)从 sticky 模型自身所在档位(tierOfModel)起滑。
      // 主力模型可跨档(2026-11-30):sticky/续接轮先取 decision.chainTier(经哪条档链服务),名字档位只作兜底——
      // 否则跨档主力 429 后会从它「名字上的档」起滑,跳过本档默认优先级链直接换档。
      const rc = retryConfig(configPath);
      // ro 只在 adapter 分支作用域内;重试滑档用 retryCtx.ro(同一请求已捕获的配置),无则回落默认
      const roSlide = retryCtx?.ro || { modelTiers: DEFAULT_MODEL_TIERS, lightSuffixes: DEFAULT_LIGHT_SUFFIXES };
      const slideTier = decision.tier || decision.chainTier || (targetModel ? tierOfModel(targetModel, { modelTiers: roSlide.modelTiers, lightSuffixes: roSlide.lightSuffixes }) : null);
      const canRetryRoute = rc.enabled && !!retryCtx && !!slideTier;
      // S1-N2(2026-12-04):未列模型透传仅在 config.modelRouting.allowUnlistedPassthrough=true 时放行
      const allowUnlisted = retryCtx?.ro?.allowUnlistedPassthrough === true;
      let curUpstream = pickUpstream({ providerId: decision.providerId, model: targetModel, upstreams: routeUpstreams, protocols: poolProtocols, allowUnlisted });
      let curModel = targetModel;
      let curBody = bodyObj ?? {};
      let attempts = 0;
      let usage = null;
      let cool = null;
      let bridgeTag = null; // 跨协议选型标记('anthropic->openai' 等;落账审计)
      const retryTrail = [];
      let curSlideTier = slideTier; // 渐进退避后的滑档起点(每次重解析后同步为实际落点,保证单调不回升)
      for (;;) {
        const allowRetry = canRetryRoute && attempts < rc.maxRetries;
        // 协议桥(auto 段内与显式模型共用):入站协议与**池协议**不符时转信封——
        // 路径/鉴权头/请求体按上游协议;内容(系统/消息/工具/工具结果)逐字搬运。
        // 共享清单(2026-12-16):auto 的协议语义从「入站协议=上游协议」改为「池协议=config.autoProtocol」,
        // 入站端点只是传输形态;段锁仍按池协议防漂移。未知上游协议(protocols=[])仍防御性 fail-closed。
        // fail-closed 已在链层(S):含 thinking/is_error/cache_control/多模态的请求池子只留同协议。
        let fwdSuffix = suffix;
        let fwdBody = curBody;
        let fwdAdapter = adapter || anthropicAdapter;
        let fwdMeta = meta;
        bridgeTag = null;
        const upProtos = Array.isArray(curUpstream?.protocols) ? curUpstream.protocols : [];
        if (adapter && upProtos.length && !upProtos.includes(adapter.name)) {
          const target = ADAPTER_BY_NAME[upProtos[0]];
          const br = target ? bridgeRequest(adapter, target, curBody) : { fail: `未知上游协议:${upProtos.join('/')}` };
          if (br.fail) {
            try { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'proxy_error', message: `协议桥拒绝:${br.fail}` } })); } catch { /* 客户端已断开 */ }
            usage = { status: 502, local: true }; // 20261218-S1-F1:本地桥拒绝(请求从未到供应商),不得计入上游冷却
            break;
          }
          bridgeTag = `${adapter.name}->${target.name}`;
          fwdSuffix = target.pathSuffix;
          fwdBody = br.body;
          fwdAdapter = target;
          fwdMeta = { stream: false }; // v1:跨协议强制上游非流式,整包转换后按需合成流
        }
        // 兜底(2026-12-04):forward 内部任何同步抛出(如 Node 头部/选项校验)都不得击穿进程——本地 502 收场。
        try {
          usage = await forward(res, curUpstream, fwdSuffix, fwdBody, fwdMeta, fwdAdapter, { allowRetry, holdBody: bridgeTag != null });
        } catch (e) {
          const why = `上游请求构造失败(${e && e.code ? e.code : 'unknown'}):供应商 ${curUpstream?.providerId || '未知'}`;
          try { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { type: 'proxy_error', message: why } })); } catch { /* 客户端已断开 */ }
          usage = { status: 502, bodyHead: why, local: true }; // 20261218-S1-F1:上游请求构造失败(本地抛出),不计上游冷却
          break;
        }
        // 桥模式:上游整包已 hold,在此转换并写客户端(流式则合成最小 SSE)
        if (bridgeTag && usage.fullBody != null && !usage.retry) {
          let clientBody = null;
          try { clientBody = bridgeResponse(adapter, fwdAdapter, JSON.parse(usage.fullBody)); } catch { clientBody = null; }
          if (!clientBody) {
            usage = { ...usage, malformed: true, cool: 'unknown' };
            try { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'upstream returned malformed payload' } })); } catch { /* 已断开 */ }
          } else if (bodyObj?.stream === true) {
            try { res.writeHead(usage.status || 200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' }); res.end(synthesizeStream(adapter, clientBody)); } catch { /* 已断开 */ }
          } else {
            try { res.writeHead(usage.status || 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(clientBody)); } catch { /* 已断开 */ }
          }
        }
        // netError(上游连不上/DNS 失败)没有状态码可复算:采信 forward 标的 transient——
        // 复算得 null 会被当"客户端请求内容错"直接提交,同轮重选对网络故障形同虚设(2026-11-04 修复)。
        // 20261218-S1-F1(2026-12-20 T1):本地失败(local: 仅桥拒绝/上游请求构造失败两态——请求从未到达供应商)
// 不进入冷却判定(cool=null → 不 markHealth、不降档滑档)——否则会把健康供应商误记 transient。
// 坏 key(headerInvalid)/空上游两种 502 仍走原冷却口径(S7-3 测试:坏 key 冷却后滑到健康供应商)。
        cool = usage.local ? null : (usage.malformed ? 'unknown' : (usage.netError ? (usage.cool || 'transient') : shouldCoolDown(usage)));
        if (!usage.retry) break; // 已提交客户端(成功 / 末次错误透传)
        // body 复算后判为客户端请求内容错(cool=null,如 403 实为内容安全拦截):不是模型可用性问题,
        // 直接把缓冲的错误交回客户端——不换模型、不冷却(换模型也会因同一 prompt 再被拦,冷却更会误伤健康模型)。
        if (!cool) { commitBufferedError(res, usage); break; }
        attempts += 1;
        const failedProvider = curUpstream?.providerId || null;
        if (failedProvider && curModel) {
          markHealthChecked({ dataDir: healthDataDir, modelKey: `${failedProvider}/${curModel}`, reason: `${cool}(http ${usage.status ?? '-'})`, ttlMs: coolTtlMs(cool), capMs: COOL_CAP[cool] || coolTtlMs(cool) });
        }
        // billing 族(配额墙)直降(2026-11-04):额度耗尽时跳过同档同价重试——同档再试一次也要付一份
        // 冷读税(R2 冷读一轮 ≈0.025M R3 等效,口径见 decideTarget 粘住规则注),配额墙不会因换档内成员而解除;transient/config/unknown 保留档内滑动(限流是暂时的)。
        if (cool === 'billing') curSlideTier = NEXT_LOWER_TIER[curSlideTier] || curSlideTier;
        // 本轮失败已在此 mark:清 cool,防止 break 出循环后"末次补记"对同一 provider/model 二次 mark
        // (2026-11-05 修复:无替代而 break 时 failCount 每轮 +2,渐进退避 2^(N-1) 提前翻倍封顶)。
        cool = null;
        let nextModel = null;
        let nextProvider = null;
        try {
          const r = resolveTier(curSlideTier, {
            cfg: { modelRouting: { chains: retryCtx.tierChains, providerPriority: retryCtx.ro.providerPriority, providerOrder: retryCtx.providerOrder, aliases: retryCtx.ro.aliases } },
            inventory: inventoryFromUpstreams(routeUpstreams), health: healthWithMem(),
            reachable: ({ providerId, model }) => isProxyReachable({ providerId, model, upstreams: routeUpstreams }),
          });
          if (r && r.modelId) { nextModel = r.modelId; nextProvider = r.providerId; if (r.tier) curSlideTier = r.tier; }
        } catch { /* 重解析异常即无替代,走末次提交 */ }
        retryTrail.push({ attempt: attempts, failedProvider, failedModel: curModel, status: usage.status ?? null, cool: usage.cool || null, nextModel: nextModel || null, nextProvider: nextProvider || null });
        const nextUpstream = nextModel ? pickUpstream({ providerId: nextProvider, model: nextModel, upstreams: routeUpstreams, protocols: poolProtocols, allowUnlisted }) : null;
        // 无替代 / 解析出的还是刚失败的那个 / 上游无 baseUrl → 把已缓冲的错误提交给客户端,结束
        if (!nextModel || (nextModel === curModel && nextProvider === failedProvider) || !nextUpstream?.baseUrl) {
          commitBufferedError(res, usage);
          break;
        }
        curModel = nextModel;
        curUpstream = nextUpstream;
        curBody = adapter ? adapter.prepareBody({ ...(bodyObj ?? {}), model: nextModel }) : { ...(bodyObj ?? {}), model: nextModel };
      }
      // 末次服务的模型若也是可冷却错误(含 allowRetry=false 提交路径),补记冷却,惠及后续轮次
      if (cool && curUpstream?.providerId && curModel) {
        markHealthChecked({ dataDir: healthDataDir, modelKey: `${curUpstream.providerId}/${curModel}`, reason: `${cool}(http ${usage.status ?? '-'})`, ttlMs: coolTtlMs(cool), capMs: COOL_CAP[cool] || coolTtlMs(cool) });
      }
      // 同轮重选换过模型:把阶段状态回写成最终实际服务的模型(2026-11-05 修复)——
      // 否则下一轮"阶段延续"又发给刚 429 的模型,每轮白付一次重试。
      // S1-F3(2026-11-10 夜审):重选**全败**时末次服务的是刚失败且已冷却的模型,旧逻辑照样回写阶段,
      // 下轮 sticky 直发坏模型;限制为仅当末次是干净成功(与下方成功清零同口径)才回写。
      // 2026-12-19 P1(20261120-S1-F2):乐观锁——仅当 phase 仍是我这轮提交的那一版(rev===myCommitRev)才回写;
      // 晚到成功不得覆盖并发更新的新阶段(harness C:R4 阶段被晚到重试回写 pro-x 覆盖,phase model/tier 不一致)。
      if (attempts > 0 && curModel && myCommitRev != null && !usage?.retry && !usage?.netError && Number(usage?.status) >= 200 && Number(usage?.status) < 300) {
        const ph = state.get(convKey);
        if (ph && ph.model && ph.model !== curModel && ph.rev === myCommitRev) state.set(convKey, { ...ph, model: curModel, providerId: curUpstream?.providerId || ph.providerId, rev: ++phaseRevSeq });
      }
      // 成功清零(2026-11-04):一次干净成功(2xx)即删除该 provider/model 的健康记录,重置渐进退避计数——
      // 恢复中的模型不被历史失败放大冷却;失败透传/客户端错/netError 不清(无记录时 clearHealth 不写盘,热路径零开销)。
      // S12-A1(2026-11-11 夜审):清零前复算错误族——2xx 错误信封(api_error 类)刚在末次补记写入的冷却
      // 会被这里的 2xx 清零立即抹掉(P5 实证 cool=[]),信封体不算干净成功。
      const cleanSuccess = !usage?.retry && !usage?.netError && Number(usage?.status) >= 200 && Number(usage?.status) < 300 && curUpstream?.providerId && curModel
          && !shouldCoolDown({ status: usage.status, bodyHead: usage.bodyHead || '' });
      if (cleanSuccess) {
        clearHealth({ dataDir: healthDataDir, modelKey: `${curUpstream.providerId}/${curModel}`, started }); // 20261214-S1-N4:只清本请求发出前写入的冷却
      }
      const autoProtocolLocked = isAutoRequest && adapter
        ? (autoLockPending ? (autoLockPending = false, settleAutoProtocolLock(autoProtocolLocks, autoSegmentKey, autoLockGeneration, cleanSuccess && !bridgeTag)) : false)
        : false;
      logProxyUsage({
        ts: started, conv: convKey, path: req.url, host: reqHost,
        requested: requestedModel, served: usage.served || curModel,
        target: targetModel || requestedModel || null, // 决策改写目标(快照配置名,如 GLM-5.3-Flash;served 是网关回报的规范名,两者形态不同)
        provider: curUpstream?.providerId || null, // 实际拿到请求的供应商(审计"钉住没钉住";重试后为末次服务者)
        resolvedProvider: decision.providerId || null, // 档位链解析钉住的供应商(sticky 轮无解析=null;与 provider=实际服务者对照,此前读不存在的 resolvedProviderId 恒 null)
        ingress: ingressProviders(routeUpstreams).join(',') || null, // 入口供应商(auto 仅列严格同协议池)
        inTok: usage.inTok, outTok: usage.outTok, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
        inTokInclCache: usage.inTokInclCache === true, // inTok 是否已含缓存命中(OpenAI/Responses 方言=true;计价端 inputSplit 据此拆分,B1)
        cacheReported: usage.cacheReported === true, // 上游是否回报缓存段(false=网关不报,不能据此判冷读)
        usageRaw: usage.usageRaw ? JSON.stringify(usage.usageRaw).slice(0, 400) : null,
        switched: decision.switched, reason: decision.reason,
        // 决策证据(2026-11-03 tier 唯一):l1Type=L1 分类,diffTier=难度定档,tier=实际生效档
        l1Type, tier: decision.tier || null,
        prevHead: prevHuman, // v3 S3 数据面(2026-11-09):前轮人类 prompt 摘要≤400 字(null=无前轮/非人类轮)——代签候选带上下文的供血字段
        servedTier: (usage.served || curModel) ? tierOfModel(usage.served || curModel, { modelTiers: retryCtx?.ro?.modelTiers, lightSuffixes: retryCtx?.ro?.lightSuffixes }) || null : null, // 实弹服务模型所在档(2026-11-06 计价轴:rowCost 优先按它计价)
        suppressed: decision.suppressed, estTokens: estimateContextTokens(size),
        escalated: decision.escalated === true || state.get(convKey)?.escalated === true, routeMode,
        // v2 证据采集(2026-11-08 重建):逐轮错误/轮型/prompt 键直接落账——离线重建区间真值不再靠 reason 反推
        lastKind: lastKindLog, errCount: roundErrCount, errStreak: roundErrStreak,
        rRef: rRefUsed, // R-ref 预兜底票实弹留痕(null=未触发/未救;非空=救到的档)
        escalationFrom: decision.escalationFrom || null, escalationTo: decision.escalationTo || null,
        promptHead: promptHeadLog, pkey: promptHeadLog ? promptKey(promptHeadLog) : null,
        // 死循环证据(2026-11-05 A 项;2026-11-06 起 loopRepeat 记原始尾连数,阈值下也记,供日后调阈值)
        loopRepeat: loopRaw, loopFired: loopStreak > 0, loopTool: loopName,
        retryAttempts: attempts, retryTrail: retryTrail.length ? retryTrail : null, // 同轮重选轨迹(失败模型→重解析出的下一个)
        bodyBytes: size, cjkChars: countCjk(raw),
        cooled: cool || null, phaseTurns: state.get(convKey)?.humanTurns || 0,
        aborted: usage.aborted === true, // 客户端中断轮:上游已被拆除,本轮 outTok 只计到中断点
        protocolBridge: bridgeTag, // auto 恒 null(同协议直通);显式模型仍可跨协议桥接
        autoProtocol: isAutoRequest ? adapter?.name || null : null,
        autoSegment: autoSegmentKey, autoProtocolLocked, // 连续 auto 段锁审计;显式模型请求不建锁
        durationMs: Date.now() - started,
      }, usageFile, configPath);
      } finally {
        // 20261126-S14-R2-N6(2026-12-20 T1):异常路径兜底 settle——pending 必减,未 established 且 pending=0 时锁回收
        if (autoLockPending) settleAutoProtocolLock(autoProtocolLocks, autoSegmentKey, autoLockGeneration, false);
      }
    });
  });
  return server;
}

// inventory 统一由 modelRoute.mjs 的 inventoryFromUpstreams 提供(查询端/改写端同一份口径)。

/** 代理改写端的解析输入:两个键一次取齐,缺省回落解析器默认。 */
/** L2 融合票开关(嵌套收口后由 resolveL2Config 统一解析,本函数保留供外部核对):
 *  **恒开**(2026-11-14 用户裁定)——l2.live.enabled/旧 l2Live.enabled 键不再读取,catch 回落 false 仅作
 *  读配置失败兜底;每轮嵌入与 3MB 向量表加载有成本已随恒开裁定接受,嵌入器未就绪时 l2EmbedFn 返回 null,零影响。 */
export function l2LiveEnabled(configPath = path.join(DATA_DIR, 'code-index.config.json')) {
  try {
    return resolveL2Config(readJson(configPath)?.modelRouting || {}).liveEnabled;
  } catch { return false; }
}

/** 代理改写端的解析输入:两个键一次取齐,缺省回落解析器默认。导出供测试核 l2Live 透传。
 *  2026-12-16 主力模型按协议分表:protocol 参数=池协议(参数配置选中协议),
 *  primaryModelsForProtocol 只吃该协议子表(旧扁平形态同表回落)。reqHost 保留作审计标签。
 *  blend 类只读费率键的调用点 host 无关,缺省 'zcode' 无行为影响。 */
export function mrRoutingOptions(configPath = path.join(DATA_DIR, 'code-index.config.json'), reqHost = 'zcode', protocol = 'anthropic') {
  const mr = readJson(configPath)?.modelRouting || {};
  const l2c = resolveL2Config(mr); // L2 统一解析(嵌套收口,新结构优先旧键回落)
  return {
    providerPriority: Array.isArray(mr.providerPriority) ? mr.providerPriority : [],
    // S1-N2(2026-12-04):未列模型透传开关,默认关;仅显式 true 才允许无入口兜底
    allowUnlistedPassthrough: mr.allowUnlistedPassthrough === true,
    aliases: mr.aliases && typeof mr.aliases === 'object' && !Array.isArray(mr.aliases) ? mr.aliases : {},
    // 品牌优先序(2026-11-03):config.modelRouting.brandPriority 覆盖默认;只排四档链档内顺序,不改档位归属
    brandPriority: Array.isArray(mr.brandPriority) && mr.brandPriority.length ? mr.brandPriority : DEFAULT_BRAND_PRIORITY,
    // 主力模型(2026-11-30 用户需求;2026-12-16 按协议分表):每档可配一个先调的主力({r1..r4:'模型[@供应商]'}),不可用再走默认优先级链;
    // 只吃池协议(protocol)的子表;非对象=未配(协议无关的只读调用缺省 anthropic)
    primaryModels: primaryModelsForProtocol(mr.primaryModels, protocol),
    // 档位分类配置(2026-11-06 v4):品牌三档表 + 轻量后缀,代理侧 tierOfModel/deriveTierChains 与 doctor/CLI 同口径
    modelTiers: mr.modelTiers && typeof mr.modelTiers === 'object' && !Array.isArray(mr.modelTiers) ? mr.modelTiers : DEFAULT_MODEL_TIERS,
    lightSuffixes: Array.isArray(mr.lightSuffixes) ? mr.lightSuffixes.map((s) => String(s).toLowerCase()) : DEFAULT_LIGHT_SUFFIXES,
    // L2 融合票(2026-11-07 嵌套收口):统一走 resolveL2Config 的 liveEnabled/liveMinConf
    // (新 l2.live 优先,旧顶层 l2Live 回落);minConf 缺省 0.3(resolveL2Config 实际缺省,S1-2 20261119 更正旧注 0.8)。
    l2Live: { enabled: l2c.liveEnabled, minConf: l2c.liveMinConf },
    // 决策模型身份(2026-11-09):R-ref 缓存 key 的一部分——切换 tev1↔strands 后旧票不串味。
    // 模型名只认 config.mjs(models 段),与 judgeLocal 的后端分派同源。
    decisionModel: (() => { try { const c = loadConfig({ soft: true }); if (c._configError) return ''; return c.modelIn === 'local' ? String(c.models?.localDecision || 'local') : String(c.models?.decision || 'ollama'); } catch { return ''; } })(),
    // R3 词法通道总闸(v2 重建 2026-11-08):enabled 缺省开(直接实弹,用户裁定)、eagerEscalate=P2 提前一拍缺省开。
    // R3 词法通道(2026-11-14 用户裁定:**恒开**,用户配置中的 r3Lexical 不再生效)——enabled=词法 R3 同击总闸,
    // eagerEscalate=P2 提前一拍;词表本体在 tierClassify.mjs,不进优化器网格。
    r3Lexical: { enabled: true, eagerEscalate: true },
    // 决策模型 R-ref 预兜底票(v2.1→v2.6 2026-11-08;v4 2026-11-09 远程链删,恒本地档案制):
    // decisionOn 恒 true(本地判定恒启用,断路器另有挡闸);rRef 参数走模型判定档案——
    // 默认表 tev1/strands 按档案标定;参数权威=代码档案表+服务器档案层(base 包内嵌 profiles/独立 decision-profiles.base.json),
    // 客户端 config profiles 覆盖通道已移除(2026-11-14,S2-F5①);未建档回退 FALLBACK(救回影子+代签保守计权,零漂移)。
    decisionOn: true,
    rRef: (() => {
      const prof = resolveDecisionProfile(readJson(configPath), { dataDir: path.dirname(configPath) }) // 档案层文件随 dataDir(测试隔离契约,同断路器);
      const fb = DECISION_PROFILE_FALLBACK; // 20261119-2-S1-F2:回落字面量与 FALLBACK 同值双写收敛单源——调档只改 decisionModel 一处
      return {
        live: prof.arm1.live !== false,
        minConf: Number.isFinite(Number(prof.arm1.minConf)) ? Number(prof.arm1.minConf) : fb.arm1.minConf,
        maxChars: Number.isFinite(Number(prof.arm1.maxChars)) ? Math.max(200, Math.floor(Number(prof.arm1.maxChars))) : fb.arm1.maxChars,
        maxLatencyMs: Number.isFinite(Number(prof.arm1.maxLatencyMs)) ? Math.max(1000, Math.floor(Number(prof.arm1.maxLatencyMs))) : RREF_CONSULT_TIMEOUT_MS, // S9-F1: 档案可配的判定延迟预算,judgeTier 超时上限;S2-F1 默认值单源(thresholds)
        r3Rescue: prof.arm2.rescue !== false,
        r3MinConf: Number.isFinite(Number(prof.arm2.r3MinConf)) ? Number(prof.arm2.r3MinConf) : fb.arm2.r3MinConf,
        window: prof.arm1.window === 'all-r1' ? 'all-r1' : fb.arm1.window,
      };
    })(),
  };
}

function hash(s) { let h = 0; for (let i = 0; i < s.length; i += 1) { h = (h * 31 + s.charCodeAt(i)) | 0; } return h; }// ---------- CLI ----------

const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(self);
if (directRun) {
  const argv = process.argv;
  const has = (f) => argv.includes(f);
  const val = (f, def) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : def);
  if (has('--snapshot-upstreams')) {
    // --tier-priority/--clear-priority 已随 role 链删除(2026-11-03):四档链档内排序由 brandPriority 决定
    console.log(JSON.stringify(snapshotUpstreams({ home: HOME, outFile: val('--out', UPSTREAMS_FILE) })));
  } else {
    const port = Number(val('--port', PROXY_PORT));
    const server = createProxyServer({ port, upstreamsFile: val('--upstreams-file', UPSTREAMS_FILE) });
    // 端口已被占用 = 已有实例在服务,静默退出(端口互斥天然单例,不做重复拉起)
    server.on('error', (err) => {
      if (err?.code === 'EADDRINUSE') process.exit(0);
      console.error(`[model-route-proxy] listen 失败:${err?.message || err}`);
      process.exit(1);
    });
    server.listen(port, '127.0.0.1', () => {
      // pid 文件:宿主钩子据此判定"代理在跑"的最快路径(零网络探测)
      const pidFile = path.join(DATA_DIR, 'usage', 'proxy.pid');
      try {
        fs.mkdirSync(path.dirname(pidFile), { recursive: true });
        fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, port, ts: Date.now() }) + '\n');
      } catch { /* 记不上不影响服务 */ }
      const cleanup = () => { try { const rec = JSON.parse(fs.readFileSync(pidFile, 'utf8')); if (Number(rec.pid) === process.pid) fs.unlinkSync(pidFile); } catch { /* 已清理 */ } };
      process.on('exit', cleanup);
      process.on('SIGINT', () => { cleanup(); process.exit(0); });
      process.on('SIGTERM', () => { cleanup(); process.exit(0); });
      console.log(`[model-route-proxy] listening on http://127.0.0.1:${port}(按 turn 分类改写 model,三协议适配:anthropic/openai/openai-responses,SSE 透传)`);
    });
  }
}

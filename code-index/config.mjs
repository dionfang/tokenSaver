/**
 * 配置加载器。⚠️ 没有统一优先级链,不同键走不同的层:
 *   模型部署(models / ollamaBase / gpu):只认本文件。不读环境变量,也不读 data/code-index.config.json。
 *   改完随 git 可见,协作排查时打开本文件即可。单次命令仍可用 CLI(--rr-model)。嵌入模型名与 ollamaBase 不接受命令行覆盖。
 *   rerankBlend(精排混排权重,默认 0.275):data/code-index.config.json 顶层键可覆盖(loadConfig 的展开层直接接住;
 *     night 点扫"blend 无配置通道"即此通道,2026-11-10 夜审 S8-F1 起此为准)。modelIn:init.mjs --model-in > code-index.config.json > 内置默认 local
 *   roots:init --roots 与已有合并(纳入);无参数重跑只读本文件并自愈。运行时 env(CODE_INDEX_ROOTS) 仍可临时盖掉。内置默认空。
 *   skipDirs/exts/chunk/staleNonGitMs/readMaxLines:code-index.config.json > 内置默认(无 env/CLI)
 *   knownAnnotations(2026-11-07 拆出):**独立文件 data/known-annotations.json**(不再存 config),
 *     loadKnownAnnotations() 读取;init 负责旧 config 键的一次性迁移与 roots 变化时的整表重置。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MAX_PHASE_TURNS, SWITCH_GUARD_MAX_CONTEXT_TOKENS, L2_LAYER_WEIGHTS } from './thresholds.mjs'; // S1-F4:阈值单源(thresholds.mjs,叶子无环)
export { MAX_PHASE_TURNS, SWITCH_GUARD_MAX_CONTEXT_TOKENS }; // 供 init 播种骨架引用同一单源

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 模块目录(部署单元:纯工具,零项目内容)。realpath 保证与磁盘大小写一致,不受调用写法影响。 */
export const MODULE_DIR = realpathOr(__dirname);

export function isInsideNodeModules(dir) {
  return String(dir || '').split(path.sep).includes('node_modules');
}

/** 已存在的路径收成同一条(Windows 短路径 vs 长路径),不存在则 path.resolve */
function realpathOr(p) {
  const abs = path.resolve(p || '.');
  try { return fs.realpathSync.native(abs); } catch { return abs; }
}

/** 从 start 向上找 .git。找不到返回 null */
export function findGitRoot(start) {
  let dir = path.resolve(start || '.');
  for (let i = 0; i < 16; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return realpathOr(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * 项目资产 vs 模型缓存落点。
 * 非 npm:data 只跟模块走(code-index 的上一级 data/,或模块自己就是 git 根时用模块内 data/),不跟当前工作区走。
 *   TokenSaver 仓:data 在仓库根;复制到某项目 scripts/code-index:data 在 scripts/data。
 * 安装形态(packed):data 固定落权威用户目录(win=%LOCALAPPDATA%\TokenSaver\data),**不认** CODE_INDEX_DATA_DIR
 *   (见 resolveLayout 注释:env 残留会造成索引/状态双目录分裂)。
 *
 * **CODE_INDEX_DATA_DIR 在任何形态都不再生效**(2026-12-03 用户裁定:删读取,避免被覆盖)。
 * 原设计它是「npm 安装态给使用者的覆盖口」,该渠道 2026-11-17 已废弃;残留的副作用是 —
 * 安装器/旧版/手工写进用户或机器级 env 后,钩子继承它就把数据写到别处(实测 ProgramData 分裂,
 * 面板恒显「代码块清单未建立」)。现收口为:落点只由布局单源决定,进程环境改写不了。
 * 测试/CI 若要指定临时数据目录,必须显式带 **CODE_INDEX_SANDBOX=1**(双键同时生效),避免
 * 生产环境一句 setx 就把数据搬走。
 */
export function resolveLayout({
  moduleDir,
  cwd,
  env = process.env,
  homedir = os.homedir(),
  gitRoot = null,
} = {}) {
  const packed = isInsideNodeModules(moduleDir);
  // 2026-11-17 修复(客户端实测 bug):packed=托盘安装布局,数据必须落用户目录(升级不清)。
  // 旧值 root/scripts/data 的 root=cwd=安装目录 → 向导状态/账本写进安装目录,升级即清+与安装器
  // env(LOCALAPPDATA)分裂 → 重开向导「回初始态+pull 重来」。npm 渠道已弃用,scripts/data 口径作废。
  const canonicalPackedData = process.platform === 'win32'
    ? path.join(env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local'), 'TokenSaver', 'data')
    : path.join(homedir, '.tokensaver', 'data');
  const envData = env.CODE_INDEX_DATA_DIR && String(env.CODE_INDEX_DATA_DIR).trim();
  const sandbox = String(env.CODE_INDEX_SANDBOX || '').trim() === '1';
  // 双键制:env 覆盖只在「显式沙盒」下成立(测试/CI);生产/安装态一律走布局单源。
  const envHonored = !!envData && sandbox;
  const root = realpathOr(gitRoot || findGitRoot(cwd) || findGitRoot(moduleDir) || cwd || '.');
  const moduleAbs = realpathOr(moduleDir);
  const moduleGit = findGitRoot(moduleAbs);
  const dataDir = envHonored
    ? path.resolve(envData)
    : packed
      ? canonicalPackedData
      : moduleGit && realpathOr(moduleGit) === moduleAbs
        ? path.join(moduleAbs, 'data')
        : path.resolve(moduleAbs, '..', 'data');
  // 非空 = 环境里有 CODE_INDEX_DATA_DIR 却未被采纳(缺沙盒开关,或安装态)。必须告警/暴露,不得静默吞线索。
  const ignoredDataEnv = envData && !envHonored && path.resolve(envData) !== path.resolve(dataDir)
    ? envData
    : null;
  const hfCacheDir = packed
    ? path.join(homedir, '.tokensaver', 'hf-cache')
    : path.join(moduleAbs, 'hf-cache');
  return { dataDir, hfCacheDir, packed, ignoredDataEnv, sandbox };
}

const layout = resolveLayout({ moduleDir: MODULE_DIR, cwd: process.cwd() });
/** 项目资产:索引产物、config、CODE_MAP/CODE_DETAILS。模型部署不在这里。 */
export const DATA_DIR = layout.dataDir;
/** transformers.js 模型缓存。权重超过远程单文件限制,不入库。 */
export const HF_CACHE_DIR = layout.hfCacheDir;
export const PACKED_INSTALL = layout.packed;
/** 沙盒双键制的一键(2026-12-07 导出,消费方 localResident 测试闸门):env 显式 CODE_INDEX_SANDBOX=1。
 *  生产/安装态恒 false。真源仍是 layout() 里的同一次读取,不重算。 */
export const SANDBOX = layout.sandbox;

/**
 * 监听端口按形态固定分域(2026-12-03 用户裁定):CLI=8117/8118,客户端安装态=8119/8120。
 *
 * 为什么必须分域:8117/8118 是全机唯一端口,而端口探测(`probeProxy`)只测「通不通」,不校验身份。
 * 双端 A→B / B→A 切换时,新端 ensureProxyRunning 探到旧端代理在听就判 `running` 而不拉起自己的,
 * 于是请求持续打在旧端代理上 → 账本/快照/决策台账全写旧端 data(实测),"切了却没切"且无任何报错。
 * 分域后两端各占各的端口,旧端在跑也不再冒充新端"已就绪",切换语义变干净。
 *
 * 单源规矩:所有消费方(代理/常驻/保活/托盘/虚拟条目 baseUrl/记忆配置)一律引用这里,禁止再写字面量;
 * 跨侧断言 `test/tray/paths.test.mjs` 守住「安装态=8119/8120,CLI=8117/8118」。
 */
export function portsFor(packed = PACKED_INSTALL) {
  return packed
    ? { proxy: 8119, resident: 8120 }
    : { proxy: 8117, resident: 8118 };
}
const PORTS = portsFor();
/** 路由代理端口(宿主的 auto 虚拟条目 baseUrl 指向它)。 */
export const PROXY_PORT = PORTS.proxy;
/** 本地常驻推理服务端口(嵌入/精排/决策;外部记忆工具可直连)。 */
export const RESIDENT_PORT = PORTS.resident;
/** Qoder 用户级配置目录(2026-12-04 用户裁定:**只支持国内版**)—— 安装写钩子/转发器/MCP/虚拟供应商、
 *  卸载清理、路由快照读供应商、auto 入口探测、路由宿主判定,一律只读写 `~/.qoder-cn`,
 *  **不再对国际版 `~/.qoder` 做任何安装/卸载/路由动作**(该目录既不读也不写)。
 *  单源:核心模块一律引本常量;`hosts/qoder.mjs` 是叶子模块不能引核心,保留字面量,
 *  由 `test/hooks/hostSpec.test.mjs` 断言两侧一致(防漂移)。
 *  记账侧(agent-usage/modelStatus 扫 `projects/` 会话日志)属只读统计,不在本裁定范围。 */
export const QODER_USER_DIR = '.qoder-cn';
/** 被拒绝采纳的 CODE_INDEX_DATA_DIR 值(非空=环境里有该变量但未被采纳:缺沙盒开关,或安装态;
 *  仅供诊断日志/状态面,别静默吞掉现场线索)。 */
export const DATA_ENV_IGNORED = layout.ignoredDataEnv || null;
if (DATA_ENV_IGNORED) {
  // 必须让人看见:这正是 2026-12-02/03 测试机「代码块清单未建立」的机制(env 与布局分裂),静默忽略等于把
  // 现场线索吞掉。stderr 不污染钩子 stdout 契约。
  console.error(`[warn] 忽略 CODE_INDEX_DATA_DIR=${DATA_ENV_IGNORED}(落点只由布局决定;会与托盘/代理读的目录分裂);数据固定落 ${DATA_DIR}。测试/CI 需临时目录请同时设 CODE_INDEX_SANDBOX=1`);
}
/** 项目配置:位于项目资产目录(随 data 走,不随模块复制) */
export const CONFIG_PATH = path.join(DATA_DIR, 'code-index.config.json');
/** 关键文件注解库(2026-11-07 自 config 拆出):独立 JSON,顶层即 {路径: 注解} 映射。 */
export const KNOWN_ANNOTATIONS_PATH = path.join(DATA_DIR, 'known-annotations.json');

/** 读注解库:缺失/坏 JSON/非对象回落 {}(只读展示面,不值得硬失败)。 */
export function loadKnownAnnotations(file = KNOWN_ANNOTATIONS_PATH) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch { return {}; }
}
/**
 * Ollama 加载参数。warm、search、embed 必须用同一组:
 * 换 num_ctx 会重载模型,更短的 keep_alive 会把预热的 24h 驻留(OLLAMA_KEEP_ALIVE,2026-11-14 定案 B)改掉。
 */
/** Ollama 模型空闲驻留时长,也是 local 常驻进程的空闲自退周期(2026-11-14 用户定案 B:'2h'→'24h',
 *  三模型常驻不因空闲消失,状态句不再反复"未拉起";显存恒占 ≈4.5GB,桌面上由 Ollama 按压力自行驱逐并自愈)。
 *  取值 'Nh'/'Nm'/'Ns';'-1' 不允许(常驻侧解析仅认数字单位),要近似永久用超大时长如 '168h'(一周)。 */
export const OLLAMA_KEEP_ALIVE = '24h';
export const OLLAMA_NUM_CTX = 8192; // 2026-12-05 用户拍板:嵌入/精排/决策三路统一到 8192(由 4096 上调)。
/** ollama 批量嵌入批间节流:已废并移除(2026-11-14 审查回退——死导出零消费;2026-12-05 连 embed.mjs 的 --pace CLI 一并删除,
 *  WHEA 根因为显卡供电线材且已排除,该应急旋钮不再保留;历史见 agent_reports/fix-logs/fix-20261112-whea-mitigation.md) */

/** 读取目录的 git HEAD;非 git 仓库/命令失败返回 null(保鲜判定与构建记录共用) */
export function gitHeadOf(dir) {
  try {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (r.status === 0) return (r.stdout || '').trim() || null;
  } catch { /* 非 git 或 git 不可用 */ }
  return null;
}

export const DEFAULT_CONFIG = {
  roots: [],
  skipDirs: ['node_modules', '.git', 'unpackage', 'dist', 'dist-dev', 'dist-pro', 'public', 'coverage', '.husky', '.vscode', '.cache', 'mock', 'plop', 'uni_modules', 'static', 'uploadAvatar', '.uni', '.idea'],
  exts: ['js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'vue', 'svelte', 'scss', 'css', 'less', 'html', 'sql', 'wxs', 'json', 'md', 'txt', 'rst', 'yaml', 'yml', 'toml', 'ini', 'xml', 'properties', 'gradle', 'conf', 'py', 'java', 'kt', 'go', 'rs', 'php', 'rb', 'c', 'h', 'cpp', 'hpp', 'cs', 'swift', 'dart', 'scala', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'graphql', 'gql', 'proto'],
  jsonWhitelist: ['package.json', 'pages.json', 'manifest.json', 'tsconfig.json'],
  maxFileBytes: 800 * 1024,
  // Cursor 全量 Read 行数上限。超过 ×1.25 由 preToolUse 拦截;带 offset/limit 的区间读不受限。
  // 2026-11-24 下调 500→300:200-500 行中文件的全读改走语义区间(5 分钟重试/区间读兜底,摩擦面不变)。
  readMaxLines: 300,
  // 拦截记账的上下文上限封顶(tokens,2026-11-26):超上下文大文件(如 13MB dist 产物)即使放行
  // 也会被上游 context-length 拒绝,全量 bytes/4 记账高估。单事件节约 = min(bytes/4, 本上限)。
  // 覆盖入口一次与 computeAccumulation 放大/退款同源封顶;data/code-index.config.json 顶层键可覆盖。
  contextCapTokens: 1000000,
  // 放大结算轮内会话级封顶(× contextCapTokens,2026-12-14):单事件乘积封顶仍挡不住
  // 「同会话数百老事件同时被重放」的近 G 事故(982M),故一个结算轮内同一会话的放大
  // 净增量合计也封顶。实测历史单会话单轮增量最大 5.01M(427 条中 ≥2M 仅 1 条),
  // 5× 几乎零误伤;寿命级累计不封(误伤法律长会话,如 3152 轮那种)。
  sessionCapMultiplier: 5,
  chunk: { targetLines: 70, maxLines: 120, overlapLines: 10, minTail: 15 },
  // L2 样本库配额(2026-11-10 配置化;2026-11-14 起默认不限):
  //   capPerLabel=单类硬上限;totalCap=全库总预算。两者默认 0=不限。
  //   显式配正数且 dynamicQuota=true 时,按各类供给的 sqrt 分摊 totalCap。
  //   dynamicQuota=false 退回旧行为(每类 cap、无全局预算分配)。
  //   authority=同名内容键的标签权威层:'local'(默认,= 项目当前四票自签模式)用本地标签覆盖服务器;
  //     'base' 保留服务器清洗结果(本地只补向量、不改标签)。
  // data/code-index.config.json 的 exemplars 段可覆盖(深合并)。
  // 2026-11-14:base+local 双层向量合并生效 ⇒ 本地层**不限比例**——capPerLabel/totalCap 默认
  //   **0=不生效**(全量入库);显式配正数才重新启用配额治理(两键可独立生效,见 buildExemplars)。
  // knnLocalWeight(PU-001 A,2026-11-17 用户批准):混合向量库中 local 层邻居票权(base 恒 1.0);
  //   仅 base 层有数据时生效,纯 local 库不降权(行为与改前一致)。系统域标定参数,不播种到用户配置面。
  exemplars: { capPerLabel: 0, totalCap: 0, dynamicQuota: true, authority: 'local', knnLocalWeight: L2_LAYER_WEIGHTS.local }, // S14-F4(20261118):默认取 thresholds 单源(原 0.6 字面量双写)
  // 非 git root 的保鲜回退阈值(git root 走 HEAD 比对,不用时间)
  staleNonGitMs: 24 * 60 * 60 * 1000,
  // 模型部署只写在本文件(入库)。不读 OLLAMA_EMBEDDING / OLLAMA_RERANKER / OLLAMA_BASE / OLLAMA_FORCE_*。
  // 迁移前提:目标电脑已安装 Ollama,并手工 pull 下列两个 Ollama 模型(缺失时工具只报错提示,不做自动拉取)。
  // localEmbedding / localReranker 是 modelIn=local 时的 Transformers.js 模型。
  // 不依赖 Ollama。精排用 q8 的 bge-reranker-base(约 279MB)。路径由 init.mjs --model-in 写入 data JSON。
  // 精排与一阶段的混合权重(仅 --rerank 显式开精排时生效):final = w*精排分 + (1-w)*一阶段分。0=精排无效,1=精排全量接管排序。
  // 实测(w=1)两个精排模型都会把一阶段的好序翻坏;细网格调参 w∈[0.25,0.35] 为 fileR5=44/50 平台,
  // 0.275 是平台内 MRR 峰且各子集 maximin 最优,见 exp-2026-10-26/rerank-bench(tune.mjs/maximin.mjs)。
  rerankBlend: 0.275,
  // 本地 transformers.js 嵌入的 CPU 线程上限(2026-11-14 用户定案:嵌入默认"后台缓慢运行"不拉满 CPU):
  //   传给 ORT 会话 intraOpNumThreads(interOp 恒 1);默认=min(4, max(2, 物理核数/4))≈25% CPU。
  //   data/code-index.config.json 顶层键可覆盖;0=全核(旧行为)。embed.mjs 另可用 --cpu-threads 单次覆盖。
  embedCpuThreads: Math.max(2, Math.min(4, Math.floor(os.cpus().length / 4))),
  // 自愈补拉节流(2026-11-14 用户定案:可配置;2026-11-16 默认改 60000):模型被驱逐/缺位后,两次补拉之间的最小间隔。
  //   默认 60000=1 分钟(精排掉线滞后窗口实测 10min 太宽,用户裁决收紧);调大=更省电但滞后久。
  //   data/code-index.config.json 顶层键可覆盖,最小 1000ms。本键是**默认值唯一真源**——
  //   消费侧 modelStatus.mjs 直接回落 DEFAULT_CONFIG.warmMinIntervalMs(2026-11-26 删掉原「|| 60000」重复字面量)。
  warmMinIntervalMs: 60000,
  // Ollama runner 异常自愈(2026-11-17 用户定案,默认开):检测 server.log 近 5 分钟
  //   ≥2 条 "llm server error" 且期望模型未驻留(连载 2 轮健康评估计数)⇒ spawn 重启
  //   ollama serve(Windows taskkill ollama.exe,由托盘自动拉回)+ 随后 warm 回拉。
  //   冷却 ollamaRestartCooldownMs 防故障反复时空转;data/code-index.config.json 顶层键可覆盖;
  //   ollamaAutoRestart=false 即完全关闭(只检测留痕不动作)。⚠ 消费侧兜底 modelStatus.mjs 同改。
  ollamaAutoRestart: true,
  ollamaRestartCooldownMs: 30 * 60 * 1000,
  models: {
    embedding: 'qwen3-embedding:0.6b',
    reranker: 'sam860/qwen3-reranker:0.6b-F16',
    localEmbedding: 'Xenova/jina-embeddings-v2-base-zh',
    localReranker: 'Xenova/bge-reranker-base',
    // 本地决策模型双轨定档(2026-11-09):decision=ollama 路径(tev1:0.8b,systemone 协议),
    // localDecision=纯 Node 常驻路径(Strands-Decider-2B ONNX q4f16 指针头,1.04GB;同批 60 条对照 73.3% vs q8 70.0% 且快 2.1 倍,实测取代 q8)。
    // strands: 前缀指 code-index/hf-cache/<目录>;分词 offsets 走官方 tokenizers Rust binding(零 Python 运行时)。
    // 旧 Decision-2.0-Eos 已废(16.9% 类别崩塌);远程 systemone 端点代码保留,仅显式注入 providers/fetchFn 时可用。
    decision: 'tev1:0.8b',
    localDecision: 'strands:strands-decider-2B-hobson-v19:q4f16',
  },
  modelIn: 'local', // ollama | local。data JSON 可覆盖;缺省或非法值按 local。
  ollamaBase: 'http://localhost:11434',
  gpu: 'auto', // auto=按显存判定;cpu / gpu=强制。改这里,不要设环境变量。
  // 多模型路由门控(model-routing.md #11):默认全关。enabled=true 后 prompt-guard 才跑 L1 分类+路由日志;
  // 二次人工配置:改 data/code-index.config.json 的 modelRouting 段(2026-11-03 起 role 两档制已废:routeMode/roles/chains
  // 均不再被读取,四档链恒由快照派生;providerPriority/brandPriority 仍生效)。
  // l2(2026-11-21 死键模板回收,doc-drift B-1):DEFAULT 不再携带 l2/decisionModel 模板——L2 融合票恒开
  //   (2026-11-14 用户裁定,代码常量),读法统一在 modelRoute.mjs resolveL2Config:shadow/liveEnabled 恒 true
  //   不读配置;标定域阈值 vote.minSim/vote.minConf/live.minConf 仍回落读旧键(l2.vote.*、旧 l2.minSim/minConf、
  //   l2Live.minConf),缺省走 L2_MIN_SIM/L2_MIN_CONF/0.3 常量,行为与模板存在时完全一致。decisionModel 段
  //   (enabled/model/providers)零读者(2026-11-14 收口,判定参数走 decisionModel.mjs 档案表),一并回收;
  //   init scaffold 本就不播种这两段,存量 data JSON 里的同名键按上述回落语义继续被读/忽略,无需清理。
  // brandPriority(2026-11-03 用户需求):自定义品牌调用顺序,只决定"同一档位内谁先被调"(四档链档内排序主键),
  //   **不影响档位归属**(tierOfModel/classifyDifficulty/resolveTier 级联照旧)——即"不影响动态模型路由的调用档位"。
  //   未在列表里的品牌排到所有已列品牌之后;可改 data/code-index.config.json 的 modelRouting.brandPriority 覆盖。
  // primaryModels(2026-11-30 用户需求):四档各可配一个「主力模型」{r1..r4:'模型[@供应商] | 品牌名'}——先调主力,主力不可用
  //   (冷却/禁用/不在快照/协议不符)再走默认优先级链(brandPriority+providerPriority 排出的链);模型主力可跨档
  //   (名字档位≠所指派档也认);写品牌名(如 'glm')=把本档默认链里该品牌的模型整体提到链头,只重排本档、不跨档拉模型。
  // modelTiers/lightSuffixes(2026-11-06 v4 用户定档;v4.1 grok/gemini 移入 mid、后缀表补 sol/sonnet):模型名→档位的品牌面,全部可改 data JSON。
  //   modelTiers=品牌三档默认表(normal=deepseek/glm/qwen/minimax→R2 / mid=kimi/grok/gemini→R3 / high=claude/gpt→R4,
  //   未识别品牌按 normal 兜底);lightSuffixes=轻量版本后缀(命中即默认档降一档,R1 封底,flash 恒 R1)。
  //   pro/max 不特殊:档位语义与品牌等级一一对应。改这里即可重排四档链,不用动代码。
  // 本地量化模型(2026-12-19 用户令):模型名含参数量 token(35b/14b/8b/a3b/0.6b…)或量化格式 token
  //   (q4_k_m/q8_0/awq/gptq/int4/4bit/fp8/gguf…)统一归 R1 轻量档,不看品牌三档(modelRoute.isLocalQuantModelName 单源)。
  // retryOnRateLimit(2026-11-03):运行时 429/5xx 同轮重选开关,默认 true——转发拿到可重试错误时不向客户端透传空回复,
  //   而是同轮冷却失败模型→重跑 resolveTier(档内滑下一个 / R4→R3→R2→R1 降档)→换模型重发;maxRetries=同轮最多重发次数
  //   (默认 2,硬上限 5)。只在 tier 模式且能重解析出新模型时才真的重发,否则等价旧的单次透传;设 false 整体关闭回到旧行为。
  // providerPriority(2026-11-03 恢复):同名模型挂多供应商(多 Token Plan)时的同名取序,空=按快照键序。
  // decisionModel(v4 2026-11-09 本地化收口):决策票恒本地判定(modelIn=ollama 打 models.decision
  //   tev1:0.8b / modelIn=local 打常驻 models.localDecision Strands q4f16),零远程调用、零 key 依赖;
  //   旧键 model/providers/chunkSize/rRef 已废弃不读——实弹定档 arm1/arm2 参数与代签门槛全部走
  //   模型判定档案(resolveDecisionProfile:默认表 tev1 0.4/strands 0.4+FALLBACK;权威参数来自
  //   代码档案表 → 服务器档案层,客户端 config profiles 覆盖通道已移除)。四票合议口径见 autoLabel.mjs 头注;
  //   失败自动跳闸(断路器),恢复=人工 --probe 探活或下次会话启动自动探活;
  //   独立复核 CLI(node decisionModel.mjs --review-golden)只出报告不改量尺。
  // maxPhaseTurns(2026-11-04 自 switchGuard 迁出):升档阶段最多持续的人类轮数,到顶回主循环;
  //   恒生效、不受 switchGuard.enabled 控制(旧位置 switchGuard.maxPhaseTurns 仍兼容读取)。
  // switchGuard(切换税门控,2026-11-05 用户定档:默认开启):enabled=true 时极厚上下文(估算 tokens 超阈值)不升档,
  //   只拦升档——R1 降档当轮即省钱不受门控;maxContextTokens 默认 200000(≈640KB 请求体)。要放行设 enabled=false。
  // tierOptimize(2026-11-04 黄金集迭代优化 + 自进化闭环,默认全关):enabled=true 后 prompt-guard 的 --check
  //   后台分支才在扩样后顺跑一轮 tierOptimize.mjs——用行为侧真值学"逐信号倍数"+搜门槛小网格,5 折折外代价
  //   过门控(改善≥3% 或代价不升且准确率≥+5%,且 R1 召回不倒退>2%)才落候选。迭代只写候选文件(恒 disabled,
  //   绝不碰 live);自动晋升=连续 2 轮接受(间隔≥半节流窗)+逐折无回归+签名异于 live 才通电,晋升满观察窗
  //   (默认 24h)后成本中位恶化>15% 自动回滚 prev 并冷却签名(默认 7 天);--enable/--disable/--rollback-now
  //   手动晋升/关回/回滚(词表永不自动改,预测不回灌)。
  //   minIntervalMs=节流间隔(默认 6h);folds/minN/priorN=折数/最小支持/平滑先验,量尺小时加大 priorN 更保守;
  //   grow=false 只评不扩样;fitCost=true 从 proxy-usage.jsonl 反标定冷热轮实测值(默认用人工画像);
  //   dry=true 只出报告不落档案;allowBoost=false 学到的高纯度信号也只降不升(升档代价 8 倍,升权是加杠杆)。
  modelRouting: { enabled: true, // 20261120 裁定A:路由记账/样本生长闭环全新安装默认开(注入行仅多一行提示);人工改 false 原样保留
 // allowUnlistedPassthrough(2026-12-04 S1-N2):无入口且无供应商持有目标模型时,是否允许透传给协议匹配的启用上游。
 // 默认 false——绝不跨账户盲发未列模型;仅在用户显式开启时透传,且强制 modelNotListed 标记。
 allowUnlistedPassthrough: false,
 retryOnRateLimit: true, maxRetries: 2, providerPriority: [], blendNotice: { enabled: true }, brandPriority: ['glm', 'deepseek', 'qwen', 'minimax', 'kimi', 'grok', 'claude', 'gpt', 'gemini'], primaryModels: {}, modelTiers: { normal: ['deepseek', 'glm', 'qwen', 'minimax'], mid: ['kimi', 'grok', 'gemini'], high: ['claude', 'gpt'] }, lightSuffixes: ['flash', 'preview', 'coding', 'code', 'coder', 'turbo', 'mini', 'air', 'nano', 'event', 'haiku', 'luna', 'lite', 'base', 'sol', 'sonnet'], maxPhaseTurns: MAX_PHASE_TURNS, switchGuard: { enabled: true, maxContextTokens: SWITCH_GUARD_MAX_CONTEXT_TOKENS }, tierOptimize: { enabled: false, minIntervalMs: 6 * 60 * 60 * 1000, folds: 5, minN: 6, priorN: 8, grow: true, fitCost: false, dry: false, allowBoost: false } },
};

export function loadConfig({ soft = false } = {}) {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (e) {
      // 显式失败而非静默回退:config 含 roots/models/注解库,坏 JSON 会让 roots 丢失、行为回默认,必须让人看到
      console.error(`[err] ${CONFIG_PATH} 解析失败(${e.message})——请修复 JSON 后重试;拒绝以默认值静默运行`);
      if (soft) return { ...DEFAULT_CONFIG, _configError: e.message }; // 热路径(判定层)soft 模式:带回错误让调用方 fail-open(夜审 S12-C13)
      process.exit(1);
    }
  }
  const cfg = {
    ...DEFAULT_CONFIG,
    ...fileCfg,
    chunk: { ...DEFAULT_CONFIG.chunk, ...(fileCfg.chunk || {}) },
    exemplars: { ...DEFAULT_CONFIG.exemplars, ...(fileCfg.exemplars || {}) },
    // 模型部署以本文件为准,盖掉 data JSON 里的同名键(该 JSON 不入库,协作时看不见)
    models: { ...DEFAULT_CONFIG.models },
    ollamaBase: DEFAULT_CONFIG.ollamaBase,
    gpu: DEFAULT_CONFIG.gpu,
    // modelIn 由 init --model-in 写入 data JSON。缺省或非法值按 local。
    modelIn: fileCfg.modelIn === 'ollama' ? 'ollama' : 'local',
    modelRouting: { ...DEFAULT_CONFIG.modelRouting, ...(fileCfg.modelRouting && typeof fileCfg.modelRouting === 'object' ? fileCfg.modelRouting : {}) },
  };
  const hiddenDeployKeys = ['models', 'ollamaBase', 'gpu'].filter((k) => fileCfg[k] != null);
  if (hiddenDeployKeys.length) {
    console.error(`[warn] ${hiddenDeployKeys.join('/')} 只认本目录 config.mjs(入库,协作可见);data/code-index.config.json 中的同名键已忽略`);
  }
  // env 覆盖层(机器/CI 临时场景)
  if (process.env.CODE_INDEX_ROOTS) {
    cfg.roots = process.env.CODE_INDEX_ROOTS.split(',').map(s => s.trim()).filter(Boolean);
  }
  return cfg;
}

/** 决策模型路由面判定(2026-11-08 用户定档)。providers 全空模板条目/缺键均不算远程。
 *  - decisionActive=判定总闸:v4(2026-11-09)远程链删后恒 true——本地判定恒启用,断路器另有挡闸
 *  - decisionLocalWanted=本次是否要加载/预热/自愈本地决策模型:恒 true(唯一判定路径)
 *  arm1/arm2 的 live/rescue 闸走模型判定档案(resolveDecisionProfile),不再读 enabled
 */
export function decisionRemoteConfigured(cfg = null) { return false; } // v4 兼容桩:远程已删,恒 false(仅防旧调用方炸)
export function decisionActive(cfg = null) { return true; }
export function decisionLocalWanted(cfg = null) { return true; }

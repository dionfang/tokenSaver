/**
 * 虚拟供应商条目(动态模型路由入口)的清单逻辑,独立成模块:
 * init 播种/自动同步 与 snapshot-refresh 钩子的自动同步 共用同一份实现(避免两处口径漂移)。
 *
 * **auto 档位制(2026-11-02 用户终裁,取代镜像清单制)**:客户端只维护**一个模型档位 `auto`**,
 * 不再镜像真实供应商的模型清单;"实际调用什么模型"完全由决策层决定(代理 decideTarget:
 * sticky 基准=R1 档链头解析,升档=难度定档 R2-R4 按 resolveTier 级联)。
 * 理由:镜像清单制要求"清单内皆可路由"的持续保鲜(实测已两次漂移:glm-5.2 陈旧、Kimi 模板形态),
 * 而 auto 制下客户端清单恒为 ["auto"],从根上消灭"选中即不可路由"整类问题;
 * 真实模型清单继续由各端 hooks/CLI 维护在 data/routing/proxy-upstreams.json(转发路由表)。
 * 迁移:条目清单若仍是旧镜像形态,自动收敛为 ["auto"];tokenSaverMirror='manual' 退出通道保留。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR, PROXY_PORT } from './config.mjs'; // v2Dir 配置的读取来源(config 不反向依赖本模块,无循环)
import { atomicWriteFileSync } from './proc.mjs';

const ok = (msg) => console.log(msg);

/** 虚拟档位名(客户端唯一可选的模型名)。 */
export const AUTO_MODEL = 'auto';

// ---------- ZCode v2 数据目录解析(2026-11-07):用户可在 ZCode 设置里改数据存储路径,----------
// ---------- 恒读 ~/.zcode/v2 会在自定义路径部署上全军覆没(快照 0 条+播种跳过,实弹故障)。----------

/** ZCode 独有文件指纹(2026-11-07 按真实迁移样本 D:/hello/.zcode/v2 修正):
 *  setting.json 不随迁移走(留在旧位置)——目录指纹=ZCode 独有数据文件:
 *  provider_config.json(schemaVersion+config) / credentials.json(zcodejwttoken/oauth: 键形态) / onboarding-record.json(deviceMid)。 */
const ZCODE_V2_MARKERS = ['provider_config.json', 'credentials.json', 'onboarding-record.json', 'bot-config.v3.json'];
/** 慢路径排除目录(系统/噪声;AppData 保留——用户可能把数据自定义进去)。 */
const SEARCH_SKIP = new Set(['windows', 'program files', 'program files (x86)', 'programdata', '$recycle.bin', 'system volume information', 'node_modules', '.git', 'recovery']);
const SEARCH_MAX_DEPTH = 6;

function zcodeConfigLooksZcode(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j.schemaVersion != null && j.config) return true; // provider_config.json 形态
    if (Array.isArray(j.entries) && j.deviceMid) return true; // onboarding-record.json 形态
    if (typeof j === 'object' && j && Object.keys(j).some((k) => /^(oauth:|zcodejwttoken|bot:)/.test(k))) return true; // credentials.json 形态
    if (j.version != null && j.bots) return true; // bot-config.v3.json 形态
    return false;
  } catch { return false; }
}

function zcodeV2LooksLike(dir) {
  try {
    return fs.readdirSync(dir).some((f) => {
      if (f === 'provider_config.json' || f === 'credentials.json' || f === 'onboarding-record.json' || f === 'bot-config.v3.json') return zcodeConfigLooksZcode(path.join(dir, f));
      return false;
    });
  } catch { return false; }
}

/** 递归搜 v2 形态目录(目录含 setting.json[ZCode 指纹]或 provider_config.json);返回命中数组(含 mtime,最新优先)。 */
export function searchV2Dirs(searchRoots) {
  const hits = [];
  const skip = (name) => SEARCH_SKIP.has(name.toLowerCase());
  const walk = (dir, depth) => {
    if (depth > SEARCH_MAX_DEPTH || hits.length > 8) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || skip(e.name)) continue;
      const abs = path.join(dir, e.name);
      if (e.name === 'v2' || zcodeV2LooksLike(abs)) {
        try {
          const st = fs.statSync(abs);
          if (zcodeV2LooksLike(abs)) hits.push({ dir: abs, mtimeMs: st.mtimeMs });
        } catch { /* 不可读跳过 */ }
      }
      walk(abs, depth + 1);
    }
  };
  for (const r of searchRoots) walk(r, 0);
  return hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function listDrives() {
  const out = [];
  for (let c = 67; c <= 90; c += 1) { // D..Z(C 盘由 ~ 兜底)
    const d = `${String.fromCharCode(c)}:\\`;
    try { if (fs.existsSync(d)) out.push(d); } catch { /* 不可读跳过 */ }
  }
  return out;
}

/**
 * 解析 ZCode v2 数据目录(2026-11-07 用户定案 v2Dir 显式配置制):用户可在 ZCode 设置里改数据存储路径,
 * **迁移是复制不是移动**——旧 ~/.zcode/v2 文件原样保留只是不再更新,恒读默认路径/靠"目录存活"探测
 * 都会命中陈旧位置(实弹故障:快照 0 条+播种跳过)。三级定序:
 *   ① data/code-index.config.json 根级 **v2Dir**(非空即最高优先,用户手工填的正确路径——迁移后改这里+重启 ZCode);
 *   ② env ZCODE_V2_DIR 显式指定;
 *   ③ 默认 ~/.zcode/v2 快验(provider_config.json / credentials.json / onboarding-record.json 任一存在);
 *   ④ 慢路径全盘特征搜(D..Z 盘,限深 6,排除系统目录,ZCode 指纹校验,多命中 mtime 最新)——v2Dir 未配时的自动兜底。
 * 返回 {dir, source};搜不到回落 {dir: ~/.zcode/v2, source: 'default'}(消费方按目录缺失自行跳过)。
 * dataDir 用于读 data/code-index.config.json(v2Dir 的来源);缺省用内置 DATA_DIR。
 * **zcode-home.json 缓存机制已废弃**(2026-11-07 用户拍板):"目录存活"无法区分陈旧复制,缓存只会
 * 把错误路径钉死;显式 v2Dir 配置 + 兜底搜索取代它。
 * **沙盒 home 不外泄(2026-11-29)**:USERPROFILE/HOME 被改写成临时目录(测试/工具的沙盒)时,③④ 都落空,
 * 旧实现的全盘搜索(含系统盘)会命中**真实用户**的 v2 目录,随后的播种/刷新直接改写真实 provider_config.json
 * (实弹事故:initSetRoots 子进程 init 按临时 data 的配置把线上 auto 条目协议刷回 anthropic ⇒ auto 请求 502)。
 * 现以进程令牌口径的真实用户目录(os.userInfo,不读环境变量)为准:有效 home ≠ 真实目录、或真实目录取不到 ⇒
 * 只在有效 home 内搜索,不跨盘(显式 v2Dir / ZCODE_V2_DIR 不受影响)。
 * home / profileDir / searchRoots 仅供单测注入;生产走默认值。 */
function realProfileDir() {
  try {
    const h = os.userInfo().homedir;
    return typeof h === 'string' && h ? path.resolve(h) : null;
  } catch { return null; }
}

/** 目录同一性:各自规范到真实路径(展开 8.3 短名;不存在则 resolve),Windows 不分大小写。 */
function sameDir(a, b) {
  const canon = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  const x = canon(a);
  const y = canon(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export function resolveZcodeV2Dir({ dataDir = DATA_DIR, force = false, env = process.env, home = os.homedir(), profileDir, searchRoots = null } = {}) {
  const fallback = path.join(home, '.zcode', 'v2');
  const looksAlive = (dir) => ['provider_config.json', 'credentials.json', 'onboarding-record.json'].some((f) => fs.existsSync(path.join(dir, f)));
  // ① data 配置 v2Dir(用户手工填的正确路径,最高优先)
  let cfgV2 = null;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'code-index.config.json'), 'utf8'));
    const v = String(cfg.v2Dir || '').trim();
    if (v) cfgV2 = path.resolve(v);
  } catch { /* 配置缺失/坏 → 无 v2Dir */ }
  if (cfgV2) {
    if (looksAlive(cfgV2)) return { dir: cfgV2, source: 'config' };
    // 主干自动接(2026-11-07 v2Dir 配置制):填的是数据主干(其下有 .zcode/v2)→ 自动拼接
    const joined = path.join(cfgV2, '.zcode', 'v2');
    if (looksAlive(joined)) return { dir: joined, source: 'config' };
    // 配了但目录不存活:不静默吞——回落探测但打印告警(用户填错路径要让 TA 看见)
    console.error(`[zcode-v2] code-index.config.json 的 v2Dir="${cfgV2}" 不存在或缺少 ZCode 数据文件(含 .zcode/v2 主干拼接),回落自动探测`);
  }
  // ② 显式 env
  const envDir = env.ZCODE_V2_DIR && String(env.ZCODE_V2_DIR).trim();
  if (envDir) return { dir: path.resolve(envDir), source: 'env' };
  // ③ 默认快验
  if (looksAlive(fallback)) return { dir: fallback, source: 'default' };
  // ④ 全盘特征搜(慢;home 树最后一搏:~/.zcode 下除 v2 外是否有 v2 形态目录)
  const homeAlt = path.join(home, '.zcode');
  try {
    const alt = fs.readdirSync(homeAlt, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(homeAlt, e.name)).find((d) => d !== fallback && zcodeV2LooksLike(d));
    if (alt) return { dir: alt, source: 'home-alt' };
  } catch { /* 不可读跳过 */ }
  // 沙盒判定:有效 home(看环境变量)≠ 真实用户目录(进程令牌口径),或真实目录取不到 ⇒ 搜索只在有效 home 内,
  // 不跨盘(listDrives 实际从 C 盘起,系统盘上有真实用户的 ~/.zcode)。
  const real = profileDir === undefined ? realProfileDir() : (profileDir ? path.resolve(profileDir) : null);
  const escaped = !real || !sameDir(home, real);
  const hits = searchV2Dirs(escaped ? [home] : (searchRoots || listDrives()));
  if (hits.length) return { dir: hits[0].dir, source: 'search' };
  // ⑤ 回落默认(消费方按目录缺失自行跳过)
  return { dir: fallback, source: 'default' };
}

/**
 * 动态显示名(2026-11-07 用户定案):模型名可带综合费率后缀 "auto×0.189"——客户端选择器直接显示
 * 当前倍率。解析规则(用户指定):**剔除 × 符号及其后面的字符,再去空格,再与 auto 比较**。
 * 校验锚点一律走 isAutoModelName,不得再用 === AUTO_MODEL 精确比较(带后缀的动态名会被误判)。
 */
export function isAutoModelName(name) {
  return String(name || '').split('×')[0].trim().toLowerCase() === AUTO_MODEL;
}

/** 规范化:isAutoModelName 为真 ⇒ 返回纯 'auto'(下游严格匹配/账本口径保持连续);否则原样返回。 */
export function normalizeAutoModel(name) {
  const n = String(name || '');
  return isAutoModelName(n) ? AUTO_MODEL : n;
}

/** 目标显示名:rate 有效(有限正数)⇒ auto×0.115;无效 ⇒ 纯 auto(名字刷新退回锚名)。 */
export function autoDisplayName(rate) {
  return Number.isFinite(Number(rate)) && Number(rate) > 0 ? `${AUTO_MODEL}×${Number(rate).toFixed(3)}` : AUTO_MODEL;
}

/** ZCode 端虚拟供应商条目的模型清单(单 auto 档;autoName 可带倍率后缀)。 */
export function virtualModelList(autoName = AUTO_MODEL) { return [autoName]; }

/**
 * 镜像清单口径(保留供陈旧度迁移判定):真实自定义供应商的模型并集,先见先序去重;
 * 排除 baseUrl 指向代理的条目(入口/自身,防自指)与无 baseUrl 的条目(不可路由)。
 * personalModelIds 为空时回落 modelOrder(模板供应商形态)。
 */
export function mirroredModelUnion(rules) {
  const models = [];
  for (const r of rules || []) {
    const base = r?.config?.api?.baseUrl || '';
    if (!base || base.includes('127.0.0.1')) continue;
    const listed = r?.config?.personalModelIds || [];
    const source = listed.length ? listed : (r?.config?.modelOrder || []);
    for (const m of source) if (!models.includes(m)) models.push(m);
  }
  return models;
}

/**
 * 虚拟条目陈旧度(纯只读比对,绝不写盘):auto 制下唯一合法清单=["auto"];
 * 返回 {present, isAuto(已是 auto 档), extra(旧镜像残留), stale}。
 */
export function virtualProviderStaleness({ home = os.homedir(), providerId = 'tokenSaverModel', zcodeV2Dir = null } = {}) {
  const file = zcodeConfigFile({ home, zcodeV2Dir });
  let pc;
  try { pc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { present: false, extra: [], stale: false, note: '无 provider_config,无法比对' }; }
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return { present: false, extra: [], stale: false, note: '无 providerRules,无法比对' };
  const entry = rules.find((r) => r?.providerId === providerId);
  if (!entry) return { present: false, extra: [], stale: false, note: '条目不存在(尚未播种)' };
  const listed = entry.config?.personalModelIds || [];
  const extra = listed.filter((m) => !isAutoModelName(m));
  return { present: true, isAuto: listed.some(isAutoModelName) && !extra.length, listed: listed.length, extra, stale: extra.length > 0 || !listed.some(isAutoModelName) };
}

/**
 * 虚拟供应商条目播种(auto 档位制):在 provider 配置文件幂等播种虚拟条目——
 * baseUrl 指向本地代理,模型清单恒为单 auto 档(客户端只选它,真实模型由决策层定)。
 * autoName(2026-11-07 定影语义):**只在会话开启刷新时传入**(auto.mjs SessionStart 是唯一
 * 有资格改名的点);**缺省 = 保持配置现状**——幂等只要求"清单恰好一个 auto 系名字"
 * (isAutoModelName),名字是什么(纯 auto / auto×0.189)一律不动。曾尝试"所有写入方从
 * 倍率账本反算目标名",错在账本是最新会话口径(rate 随会话切换漂移/归 null),会话中期的
 * snapshot-refresh 会把会话开启定好的名字静默刷掉——幂等锚应是配置自身,不是账本。
 * 条目是旧镜像形态 → 收敛为当前清单里的 auto 系名(无则纯 auto);写前备份。
 */
/**
 * ZCode 端 v2 配置文件定位(2026-11-07 路径自适应,Qoder 逻辑零接触):
 *   ① zcodeV2Dir 显式传入 → 直用;② home 显式传入且 ≠ 默认主目录(测试/旧调用)→ 旧拼接;
 *   ③ home 缺省/等于默认主目录(生产)→ resolveZcodeV2Dir 探测(env→缓存→默认快验→全盘特征搜→回落)。
 */
function zcodeConfigFile({ home = os.homedir(), zcodeV2Dir = null } = {}) {
  const v2 = zcodeV2Dir
    || (home && home !== os.homedir() ? path.join(home, '.zcode', 'v2') : resolveZcodeV2Dir().dir);
  return path.join(v2, 'provider_config.json');
}

/** auto 档入站协议取值域(2026-11-29 用户裁定:安装时可选,默认 anthropic)。
 *  三个值 = 代理三协议适配器的一一对应:anthropic→/v1/messages、openai→/chat/completions、
 *  openai-responses→/responses。播种进客户端的入口协议标签与该取值同源,
 *  auto 档只在同协议池里选上游(同协议锁),见 modelRoute.mjs PROTOCOL_ALIASES。 */
export const AUTO_PROTOCOLS = ['anthropic', 'openai', 'openai-responses'];

/** 归一 auto 档入站协议参数(纯):接受 anthropic|openai|openai-responses|responses(别名);
 *  无效/缺省返回 null(调用方回落默认 anthropic)。 */
export function normalizeAutoProtocol(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'responses') return 'openai-responses'; // 用户口径「response 协议」的别名
  return AUTO_PROTOCOLS.includes(s) ? s : null;
}

/** 协议 → 客户端条目协议标签(2026-11-29)。**两端标签域不同**(与快照 PROTOCOL_ALIASES 同一套取值):
 *  ZCode api.type:anthropic-messages / openai-chat-completions / openai-responses(内置模板真实取值集合);
 *  Qoder protocol:anthropic / openai(openai-responses 在 Qoder 端无对应形态,回落 openai 兼容标签)。 */
const zcodeProtocolTag = (p) => (p === 'anthropic' ? 'anthropic-messages' : p === 'openai' ? 'openai-chat-completions' : p);
/** Qoder 条目 protocol 标签(2026-11-29 实机校正):Qoder 真实取值域含三值
 *  anthropic / openai / openai-responses(用户机上的真实供应商条目即有用 openai-responses 的),
 *  故直接透传,不再折叠成 openai——折叠会让 openai-responses 的 auto 落进 chat-completions 池,协议不符。
 *  authType 与 protocol 配对(实机形态):anthropic→api-key(Anthropic Messages 用 x-api-key),
 *  其余两种(OpenAI 方言)→bearer。 */
const qoderProtocolTag = (p) => (p === 'anthropic' ? 'anthropic' : p === 'openai' ? 'openai' : 'openai-responses');
const qoderAuthType = (p) => (qoderProtocolTag(p) === 'anthropic' ? 'api-key' : 'bearer');

export function ensureVirtualProviderEntry({ home = os.homedir(), providerId = 'tokenSaverModel', baseUrl = `http://127.0.0.1:${PROXY_PORT}/apps/zcode`, qoder = false, autoName = null, zcodeV2Dir = null, autoProtocol = null } = {}) {
  const protocol = normalizeAutoProtocol(autoProtocol) || 'anthropic'; // 默认 anthropic(2026-11-29 用户裁定)
  const target = autoName != null && isAutoModelName(autoName) ? autoName : null; // null=保持现状;非 auto 系名字拒绝(锚不可漂移)
  let file;
  if (qoder) {
    // Qoder:用户级 settings.json 的 providers 键(2026-11-02 用户实测确认可写)
    const dir = fs.existsSync(path.join(home, '.qoder-cn')) ? '.qoder-cn' : '.qoder';
    file = path.join(home, dir, 'settings.json');
  } else {
    file = zcodeConfigFile({ home, zcodeV2Dir });
  }
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (!raw) return { seeded: false, note: '未播种(无宿主配置,裸机部署属正常)' };
  let pc;
  try { pc = JSON.parse(raw); } catch { return { seeded: false, note: '未播种(宿主配置非合法 JSON,不动)' }; }

  const autoEntry = (providerName, name) => qoder
    // Qoder 端 id 恒为纯 auto(会话绑定锚;带×的 id 会令客户端绑定失效,2026-11-07 实证),
    // 倍率只进 displayName——选择器渲染 displayName 不渲染 id,可见性不受影响。
    // ZCode 无 per-model displayName 字段,倍率必须留在 id 里。
    // protocol 随 autoProtocol(2026-11-29):客户端按该标签发对应协议的报文。
    ? { baseUrl, apiKey: 'tokensaver-placeholder', type: 'openai-compatible', protocol: qoderProtocolTag(protocol), authType: qoderAuthType(protocol), model: AUTO_MODEL, models: [{ model: AUTO_MODEL, displayName: `TokenSaver ${name}`, contextWindow: 200000, maxOutputTokens: 8192 }], displayName: providerName }
    : zcodeAutoRule(providerId, providerName, baseUrl, name, protocol);

  if (qoder) {
    // Qoder 形态:providers.{id} 对象;条目 id 用固定名(可读)
    pc.providers = pc.providers && typeof pc.providers === 'object' ? pc.providers : {};
    if (pc.providers[providerId]) {
      const e = pc.providers[providerId];
      const listed = (Array.isArray(e.models) ? e.models : []).map((m) => (typeof m === 'string' ? m : m?.model)).filter(Boolean);
      const extra = listed.filter((m) => !isAutoModelName(m));
      // 定影语义(2026-11-07,Qoder 修正):id 锚定纯 auto 永不改;显式 autoName(SessionStart)只刷 displayName
      const keepName = listed.find(isAutoModelName) || AUTO_MODEL;
      const writeName = target || keepName;
      const baseOk = String(e.baseUrl || '').replace(/\/+$/, '') === baseUrl;
      const protoOk = String(e.protocol || '') === qoderProtocolTag(protocol); // 协议漂移(日常切换)就地刷新,2026-11-29
      const shown = Array.isArray(e.models) && e.models[0] && typeof e.models[0] === 'object' ? String(e.models[0].displayName || '') : '';
      const nameOk = listed.length === 1 && listed[0] === AUTO_MODEL && (target == null || shown === `TokenSaver ${target}`);
      if (nameOk && baseOk && protoOk) return { seeded: false, note: '条目已存在(auto 档),无需改动' };
      if (e.tokenSaverMirror === 'manual') return { seeded: false, note: '条目已存在且标记手工维护,不改', extra };
      const backup = file + '.bak-tokensaver';
      fs.copyFileSync(file, backup);
      pc.providers[providerId] = { ...autoEntry('TokenSaver', writeName), tokenSaverMirrorAuto: true };
      atomicWriteFileSync(file, JSON.stringify(pc, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
      ok(`[user] Qoder 虚拟条目 ${providerId} 已刷新(${nameOk ? 'auto 档' : `清单收敛为 ${writeName}`}${baseOk ? '' : ';baseUrl 已切到宿主专属前缀'}${protoOk ? '' : `;入站协议→${qoderProtocolTag(protocol)}`};已备份 ${path.basename(backup)})`);
      return { seeded: false, refreshed: true, note: nameOk && protoOk ? '已对齐' : `清单已刷新为 ${writeName}${protoOk ? '' : `,协议 ${qoderProtocolTag(protocol)}`}`, extra };
    }
    const backup = file + '.bak-tokensaver';
    fs.copyFileSync(file, backup);
    pc.providers[providerId] = autoEntry('TokenSaver', target || AUTO_MODEL);
    atomicWriteFileSync(file, JSON.stringify(pc, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
    ok(`[user] 已播种 Qoder 虚拟供应商 ${providerId}:baseUrl→本地代理,单 auto 档;选择它即启用动态路由;已备份 ${path.basename(backup)}`);
    return { seeded: true, models: [target || AUTO_MODEL], backup, file };
  }

  // ZCode 形态
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return { seeded: false, note: '未播种(无 providerRules 键,不动)' };
  if (rules.some((r) => r?.providerId === providerId)) {
    const entry = rules.find((r) => r?.providerId === providerId);
    const listed = entry.config?.personalModelIds || [];
    const extra = listed.filter((m) => !isAutoModelName(m));
    // baseUrl 变更(2026-11-04 双端隔离:Qoder 专属前缀 /apps/qoder)同样触发就地刷新;
    // 定影语义(2026-11-07):现有 auto 系名保持(target=null);仅显式 autoName(SessionStart)可改名
    const keepName = listed.find(isAutoModelName) || AUTO_MODEL;
    const writeName = target || keepName;
    const baseOk = String(entry.config?.api?.baseUrl || '').replace(/\/+$/, '') === baseUrl;
    const protoOk = String(entry.config?.api?.type || '') === zcodeProtocolTag(protocol); // 协议漂移(日常切换)就地刷新,2026-11-29
    const nameOk = listed.length === 1 && listed.some(isAutoModelName) && (target == null || listed[0] === target);
    if (nameOk && baseOk && protoOk) return { seeded: false, note: '条目已存在(auto 档),清单恒定', extra };
    // 手工维护退出通道
    if (entry.config?.tokenSaverMirror === 'manual') {
      return { seeded: false, note: '条目已存在且标记为手工维护(tokenSaverMirror=manual),不改清单', extra };
    }
    // 旧镜像形态 → 收敛为 auto 档;baseUrl 变更 → 就地刷新(2026-11-04 双端隔离);
    // 协议漂移 → 就地刷新 api.type(2026-11-29 日常切换)
    const backup = file + '.bak-tokensaver';
    fs.copyFileSync(file, backup);
    if (!baseOk && entry.config) entry.config.api = { ...(entry.config.api || { type: 'anthropic-messages' }), baseUrl };
    if (!protoOk && entry.config) entry.config.api = { ...(entry.config.api || {}), type: zcodeProtocolTag(protocol) };
    entry.config.personalModelIds = [writeName];
    if (Array.isArray(entry.config.modelOrder)) entry.config.modelOrder = [writeName];
    const modelRules = pc.config.modelConfigRules?.providerModelRules;
    if (Array.isArray(modelRules)) {
      pc.config.modelConfigRules.providerModelRules = [
        ...modelRules.filter((x) => x?.providerId !== providerId || !isAutoModelName(x?.modelId)),
        { modelId: writeName, config: { enabled: true }, providerId },
      ];
    }
    atomicWriteFileSync(file, JSON.stringify(pc, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
    ok(`[user] 虚拟供应商 ${providerId} 已刷新(${nameOk ? 'auto 档' : `清单收敛为 ${writeName}`};${baseOk ? 'baseUrl 已对齐' : `baseUrl 已切到 ${baseUrl}`};真实清单继续由快照维护;已备份 ${path.basename(backup)})`);
    return { seeded: false, refreshed: true, note: nameOk ? 'baseUrl 已对齐' : `清单已刷新为 ${writeName}`, extra };
  }
  const backup = file + '.bak-tokensaver';
  fs.copyFileSync(file, backup);
  rules.push(autoEntry('TokenSaver', target || AUTO_MODEL));
  const order = pc.config.providerOrder;
  if (Array.isArray(order) && !order.includes(providerId)) order.push(providerId);
  const modelRules = pc.config.modelConfigRules?.providerModelRules;
  if (Array.isArray(modelRules)) modelRules.push({ modelId: target || AUTO_MODEL, config: { enabled: true }, providerId });
  atomicWriteFileSync(file, JSON.stringify(pc, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
  ok(`[user] 已播种虚拟供应商 ${providerId}:baseUrl→本地代理,单 auto 档(真实模型由决策层定);选择它即启用动态路由;已备份 ${path.basename(backup)}`);
  return { seeded: true, models: [target || AUTO_MODEL], backup, file };
}

/** ZCode 形态 auto 条目(播种/迁移兜底共用;name 恒为 auto 系名;protocol=入站协议标签,2026-11-29)。 */
const zcodeAutoRule = (providerId, providerName, baseUrl, name, protocol = 'anthropic') => ({ providerId, providerName, config: { group: 'standard-personal', access: { type: 'api-key', apiKey: 'tokensaver-placeholder' }, api: { type: zcodeProtocolTag(protocol), baseUrl }, personalModelIds: [name], modelOrder: [name] } });

/**
 * v2Dir 主干兜底播种(2026-11-07 v2Dir 配置制):用户迁移数据路径后,迁移过来的 provider_config
 * 可能没有 auto 条目——这里幂等补种一条,路由才有入口可选;已有 auto 系条目则定影不动。
 * 条目名经 autoDisplayName(rate) 带倍率(ZCode 名字即 id,与 SessionStart 刷新同口径);rate 无效回落纯 auto。
 * 只写虚拟条目,不碰真实供应商条目;**禁写根级杂字段**(2026-11-08 用户裁定,取代 writeAutoRateField)。
 * fail-open:异常返回 {skipped}。
 */
export function ensureAutoEntryOnV2Dir({ dataDir = DATA_DIR, rate = null, zcodeV2Dir = null, autoProtocol = null } = {}) {
  try {
    const v2Dir = zcodeV2Dir || resolveZcodeV2Dir({ dataDir }).dir;
    const file = path.join(v2Dir, 'provider_config.json');
    if (!fs.existsSync(file)) return { skipped: '宿主配置不存在' };
    const pc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rules = pc?.config?.providerConfigRules?.providerRules;
    if (!Array.isArray(rules)) return { skipped: '无 providerRules' };
    if (rules.some((r) => (r?.config?.personalModelIds || []).some(isAutoModelName))) return { skipped: 'auto 条目已存在(名字定影)' };
    const backup = file + '.bak-tokensaver';
    fs.copyFileSync(file, backup);
    // autoProtocol(2026-11-29):兜底播种也按配置的入站协议写标签;缺省 anthropic
    rules.push(zcodeAutoRule('tokenSaverModel', 'TokenSaver', `http://127.0.0.1:${PROXY_PORT}/apps/zcode`, autoDisplayName(rate), normalizeAutoProtocol(autoProtocol) || 'anthropic'));
    const order = pc.config.providerOrder;
    if (Array.isArray(order) && !order.includes('tokenSaverModel')) order.push('tokenSaverModel');
    const modelRules = pc.config.modelConfigRules?.providerModelRules;
    if (Array.isArray(modelRules)) modelRules.push({ modelId: autoDisplayName(rate), config: { enabled: true }, providerId: 'tokenSaverModel' });
    atomicWriteFileSync(file, JSON.stringify(pc, null, 2) + '\n');
    return { seeded: true, file, backup };
  } catch (e) {
    return { skipped: String(e && e.message ? e.message : e) };
  }
}

/**
 * 动态显示名刷新(2026-11-08 用户定案,**SessionStart 唯一改名挂载点**):把两端虚拟条目幂等刷成
 * autoDisplayName(rate) 形态——Qoder 倍率只进 models[].displayName(id 恒纯 auto,选择器渲染
 * displayName 照常可见),ZCode 进 personalModelIds/modelOrder(名字即 id,无 displayName 字段)。
 * 会话中期禁改(名字变更令已选模型绑定失效,2026-11-07 实弹事故);禁写根级杂字段。
 * fail-open;无有效费率不动。返回 {zcode, qoder} 两端 ensure 结果摘要。
 */
export function refreshAutoModelName({ home = os.homedir(), rate = null } = {}) {
  const autoName = autoDisplayName(rate);
  if (autoName === AUTO_MODEL) return { zcode: { skipped: '无有效费率,名字保持现名' }, qoder: { skipped: '无有效费率,名字保持现名' } };
  // autoProtocol(2026-11-29 修 bug):本函数由 SessionStart 每会话调用,原实现不传协议 ⇒ 回退默认
  // anthropic ⇒ 把用户切好的 openai-responses 条目刷回去。现从 config 读单源。
  const curAutoProtocol = (() => {
    try {
      const p = String(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'code-index.config.json'), 'utf8')).autoProtocol ?? '').trim().toLowerCase();
      if (['anthropic', 'openai', 'openai-responses'].includes(p)) return p;
      if (p === 'responses') return 'openai-responses';
    } catch { /* 无配置 → 默认 */ }
    return 'anthropic';
  })();
  const out = {};
  for (const qoder of [false, true]) {
    try {
      out[qoder ? 'qoder' : 'zcode'] = ensureVirtualProviderEntry({
        home, qoder,
        providerId: qoder ? 'tokensaver-auto' : 'tokenSaverModel',
        autoName,
        autoProtocol: curAutoProtocol,
        baseUrl: `http://127.0.0.1:${PROXY_PORT}/apps/` + (qoder ? 'qoder' : 'zcode'),
      });
    } catch (e) {
      out[qoder ? 'qoder' : 'zcode'] = { error: String(e && e.message ? e.message : e) };
    }
  }
  return out;
}

/** 当前条目里已写的倍率(ZCode personalModelIds 名 / Qoder displayName,`auto×0.151` 形态)。
 *  两端都读不到带倍率名(未播种/纯 auto/损坏)→ null(调用方 fail-open 放行刷新)。 */
function currentAutoRate({ home = os.homedir(), zcodeV2Dir = null } = {}) {
  try {
    const raw = fs.readFileSync(zcodeConfigFile({ home, zcodeV2Dir }), 'utf8');
    const rules = JSON.parse(raw)?.config?.providerConfigRules?.providerRules;
    const entry = Array.isArray(rules) ? rules.find((r) => r?.providerId === 'tokenSaverModel') : null;
    const name = (entry?.config?.personalModelIds || []).find(isAutoModelName) || '';
    const m = /×([\d.]+)/.exec(name);
    if (m && Number.isFinite(Number(m[1]))) return Number(m[1]);
  } catch { /* 无 ZCode 条目,试 Qoder */ }
  try {
    const dir = fs.existsSync(path.join(home, '.qoder-cn')) ? '.qoder-cn' : '.qoder';
    const pc = JSON.parse(fs.readFileSync(path.join(home, dir, 'settings.json'), 'utf8'));
    const m = /×([\d.]+)/.exec(String(pc?.providers?.['tokensaver-auto']?.models?.[0]?.displayName || ''));
    if (m && Number.isFinite(Number(m[1]))) return Number(m[1]);
  } catch { /* 无 Qoder 条目 */ }
  return null;
}

/** auto×费率动态显示名刷新(20261120 用户裁定:唯一挂载点从 SessionStart(auto.mjs)迁到 6h 黄金集代签
 *  自动拉起)——读 data/usage/auto-blend.json 的全期倍率刷两端条目名。fail-open;返回 {changed,note}。
 *  20261121 用户裁定加偏差死区:与当前条目倍率偏差 <0.05 不刷(每次刷名重写 provider_config 令 ZCode
 *  列表重载,6h 节流下一天最多 4 次太碎);攒到差异够大才动。无当前值(未播种/纯 auto)不设防照常刷。 */
const RATE_REFRESH_DEADBAND = 0.05;
export function refreshAutoNameFromBlend({ dataDir = DATA_DIR, home = os.homedir() } = {}) {
  try {
    const blend = JSON.parse(fs.readFileSync(path.join(dataDir, 'usage', 'auto-blend.json'), 'utf8'));
    const rate = blend && Number.isFinite(Number(blend.globalRate)) ? Number(blend.globalRate) : null;
    if (rate == null || rate <= 0) return { changed: false, note: null };
    const cur = currentAutoRate({ home });
    if (cur != null && Math.abs(rate - cur) < RATE_REFRESH_DEADBAND) {
      return { changed: false, note: `倍率偏差 ${Math.abs(rate - cur).toFixed(3)} <${RATE_REFRESH_DEADBAND},不刷新(当前 auto×${cur.toFixed(3)})` };
    }
    const rr = refreshAutoModelName({ rate, home });
    const changed = [rr.zcode, rr.qoder].some((x) => x && (x.refreshed || x.seeded));
    return { changed, note: rr.zcode?.note || rr.qoder?.note || null };
  } catch { return { changed: false, note: null }; }
}
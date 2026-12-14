/**
 * 本地代理保活(动态模型路由):宿主侧钩子在用户消息进来之前,确保本地代理(modelRouteProxy.mjs)
 * 已经活着——否则选了虚拟供应商 tokenSaverModel 的会话会直接 connection refused。
 *
 * 为什么需要:代理进程是"选了路由模型的会话"的必经路径,当前没有任何自启机制(无计划任务/无启动项),
 * 机器重启或进程退出后路由面就断了。钩子拉起是零新增依赖的做法(钩子基础设施已就位,判据是端口)。
 *
 * 触发判据(按可得信息逐级收紧,拿不准时偏"保活"):
 *   ① 载荷暴露供应商 → 精确:providerId ∈ 虚拟条目 id 集才拉起;
 *   ② 载荷只暴露模型 → auto 档位制下客户端清单恒为 ["auto"],真实模型名(来自其他供应商)可判定为不拉起,
 *      命中虚拟清单或来源不可辨仍按保活处理;
 *   ③ 载荷什么都没暴露 → 保活(漏拉起=会话直接报错;多拉起=一个空闲进程,代价小得多)。
 *
 * 铁律:全程 fail-open——任何异常都不抛、不阻塞用户输入;拉起失败只留痕不报错。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { DATA_DIR, PROXY_PORT, QODER_USER_DIR } from './config.mjs';
import { pidAlive, spawnLogged } from './proc.mjs';
import { isAutoModelName, resolveZcodeV2Dir } from './virtualProvider.mjs';
import { HOSTS, ROUTING_HOST_IDS } from './hosts/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

/** 虚拟供应商 id(ZCode 端,与 init 播种的条目一致)。 */
export const VIRTUAL_PROVIDER_ID = 'tokenSaverModel';
/** 虚拟供应商 id(Qoder 端 settings.json providers 键)。 */
export const QODER_VIRTUAL_PROVIDER_ID = 'tokensaver-auto';
/** Pi 与 OpenCode 共用虚拟供应商 id,不从 ZCode/Qoder 的同名用户条目读取。 */
const BRIDGE_PROVIDER_ID = 'tokensaver';
export const VIRTUAL_PROVIDER_IDS = [VIRTUAL_PROVIDER_ID, QODER_VIRTUAL_PROVIDER_ID, BRIDGE_PROVIDER_ID];
/** 本地代理端口:单源在 config.mjs 的 portsFor(按形态分域:CLI=8117 / 客户端=8119)。
 *  2026-12-03 前此处是 `= 8117` 字面量,与 modelRouteProxy 的默认值各写一份——端口分域后必须单源。 */
export { PROXY_PORT };
/** 拉起后等待端口就绪的上限(毫秒)——不等到就绪,这一轮请求会 connection refused。 */
const READY_WAIT_MS = 2500;
/** 拉起失败后的重试冷却(毫秒):避免代理起不来时每轮都刷一次进程。 */
const RESPAWN_COOLDOWN_MS = 30000;

export function proxyPidPath(dataDir = DATA_DIR) { return path.join(dataDir, 'usage', 'proxy.pid'); }
export function proxyLogPath(dataDir = DATA_DIR) { return path.join(dataDir, 'usage', 'proxy.log'); }
export function respawnGuardPath(dataDir = DATA_DIR) { return path.join(dataDir, 'usage', 'proxy-respawn.json'); }

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

/** 代理 pid 文件在且进程活着 → 确定在跑(最快的判定,零网络)。
 *  pid+ts 双条件(2026-11-10 二次审计 P2-13):防 pid 复用把已死的旧代理误判为存活;无 ts 的旧格式按存活兼容。
 *  2026-12-03 审计补(端口分域升级残留):再加 port 校验——pid 文件记的端口必须等于本形态端口。
 *  否则旧客户端(8117)升级后若旧代理进程仍活着,新客户端(8119)读同一 data 的 pid 文件会判
 *  「running」而不拉自己的代理 ⇒ auto 档全轮 connection refused。无 port 的旧格式按不符处理
 *  (放行重拉一次,新代理写盘即带 port,之后恢复零网络快判)。 */
export function proxyPidAlive(dataDir = DATA_DIR, port = PROXY_PORT) {
  const rec = readJson(proxyPidPath(dataDir));
  if (!rec || !pidAlive(Number(rec.pid))) return false;
  if (Number.isFinite(Number(rec.ts)) && Date.now() - Number(rec.ts) > 24 * 3600 * 1000) return false;
  if (Number(rec.port) !== port) return false;
  return true;
}

/** 登记记录与「此刻真正接入端口的进程」是否为同一个。
 *  proxyPidAlive 只回答「登记的 pid 还活着」——pid 被别的进程复用时,活着的是顶替者而不是登记的那个代理。
 *  真实代理的 GET /health 回报自己的 pid(环回 ~10ms),拿它对账才是「登记 pid = 真实接入进程」的硬证。
 *  返回 true(对得上)/false(端口通但 pid 不符 = 登记失真)/null(端口不通或拿不到 /health,身份不可辨)。 */
export async function proxyIdentityUp(dataDir = DATA_DIR, port = PROXY_PORT, { healthFn = null } = {}) {
  const rec = readJson(proxyPidPath(dataDir));
  if (!rec || !Number.isFinite(Number(rec.pid))) return null;
  const health = healthFn ? await healthFn(port) : await proxyHealth(port);
  return health ? Number(health.pid) === Number(rec.pid) : null;
}

/** 代理 /health(环回)。拿不到 JSON 返回 null。timeoutMs 为请求超时。 */
export function proxyHealth(port = PROXY_PORT, timeoutMs = 800) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; resolve(v); };
    let req;
    try {
      req = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET', timeout: timeoutMs }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { if (buf.length < 8192) buf += c; });
        res.on('end', () => { try { finish(JSON.parse(buf)); } catch { finish(null); } });
      });
    } catch { finish(null); return; }
    req.on('timeout', () => { try { req.destroy(); } catch { /* 已断 */ } finish(null); });
    req.on('error', () => finish(null));
    try { req.end(); } catch { finish(null); }
  });
}

/** 端口探测:本地环回,连上/被拒都是毫秒级。 */
export function probeProxy(port = PROXY_PORT, timeoutMs = 300) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* 已断 */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try { sock.connect(port, '127.0.0.1'); } catch { finish(false); }
  });
}

/** 虚拟条目里的模型清单(auto 档下恒为 ["auto"])。读不到返回空数组。 */
export function virtualProviderModels({ home = os.homedir(), providerId = null, zcodeV2Dir = null } = {}) {
  // 路径自适应(2026-11-08):zcodeV2Dir 显式传入 > home 显式非默认主目录(测试旧拼接)> resolveZcodeV2Dir 探测。
  const v2 = zcodeV2Dir
    || (home && home !== os.homedir() ? path.join(home, '.zcode', 'v2') : resolveZcodeV2Dir().dir);
  const ids = (providerId ? [providerId] : VIRTUAL_PROVIDER_IDS).filter((id) => id !== BRIDGE_PROVIDER_ID);
  const out = [];
  const push = (m) => { if (typeof m === 'string' && m && !out.includes(m)) out.push(m); };
  // ZCode 形态
  const pc = readJson(path.join(v2, 'provider_config.json'));
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (Array.isArray(rules)) {
    for (const id of ids) {
      const entry = rules.find((r) => r?.providerId === id);
      if (Array.isArray(entry?.config?.personalModelIds)) entry.config.personalModelIds.forEach(push);
    }
  }
  // Qoder 形态(2026-12-04 用户裁定:只读国内版 ~/.qoder-cn,国际版目录不参与)
  const st = readJson(path.join(home, QODER_USER_DIR, 'settings.json'));
  for (const id of ids) {
    const models = st?.providers?.[id]?.models;
    if (Array.isArray(models)) models.forEach((m) => push(typeof m === 'string' ? m : m?.model));
  }
  if (!providerId || providerId === BRIDGE_PROVIDER_ID) {
    for (const id of ROUTING_HOST_IDS) {
      const spec = HOSTS[id];
      if (spec.bridgeKind && spec.routing.hasAutoEntry({ home, isAutoModelName })) push('auto');
    }
  }
  return out;
}

/** 载荷里的供应商线索(取第一个非空)。 */
export function providerHintOf(payload) {
  const p = payload || {};
  const cands = [
    p.providerId, p.providerID, p.provider_id, p.provider, p.modelProviderId, p.model_provider_id,
    p.session?.providerId, p.session?.provider, p.model?.providerId, p.model?.providerID, p.model?.provider,
    p.turn?.providerId, p.workspace?.providerId, p.conversation?.providerId,
  ];
  for (const v of cands) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
}

/** 载荷里的模型线索(取第一个非空;model 是对象时取 id)。 */
export function modelHintOf(payload) {
  const p = payload || {};
  const cands = [
    typeof p.model === 'string' ? p.model : null,
    p.model?.id, p.model?.modelID, p.modelId, p.modelID, p.model_id,
    p.session?.model, p.session?.modelId, p.turn?.model, p.conversation?.model,
  ];
  for (const v of cands) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
}

/**
 * 该不该保活代理:能精确判就精确判,判不了偏保活(漏拉起会让会话直接报错,多拉起只多一个空闲进程)。
 * 返回 {needed, reason}。
 */
export function shouldEnsureProxy(payload, { models = [] } = {}) {
  const provider = providerHintOf(payload);
  if (provider) {
    return VIRTUAL_PROVIDER_IDS.includes(provider)
      ? { needed: true, reason: `载荷供应商=${provider}(虚拟条目)` }
      : { needed: false, reason: `载荷供应商=${provider}(非虚拟条目,不拉起)` };
  }
  const model = modelHintOf(payload);
  // 动态显示名(2026-11-07):虚拟条目名可为 "auto×0.189" 形态——判定走 isAutoModelName
  // (剔除 × 后缀再比较),纯清单 includes 会把带后缀的动态名误判成"非路由会话"而漏拉起。
  if (model && models.length && !isAutoModelName(model) && !models.includes(model)) {
    return { needed: false, reason: `载荷模型=${model} 不在虚拟条目清单(非路由会话)` };
  }
  if (model) return { needed: true, reason: `载荷模型=${model} 命中虚拟清单或来源不可辨(保活)` };
  return { needed: true, reason: '载荷未暴露模型/供应商信息(保活)' };
}

/** 拉起后轮询端口就绪。 */
export async function waitProxyReady(port = PROXY_PORT, timeoutMs = READY_WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probeProxy(port, 200)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

/**
 * 确保本地代理在跑:pid 文件活 → 直接返回;端口通 → 返回;否则分离后台拉起并等端口就绪。
 * 全程 fail-open,返回 {state, reason};state ∈ running | started | skipped | failed。
 */
export async function ensureProxyRunning({
  dataDir = DATA_DIR,
  port = PROXY_PORT,
  scriptPath = path.join(here, 'modelRouteProxy.mjs'),
  cwd = here,
  logFile = proxyLogPath(dataDir),
  payload = null,
  models = null,
  probeTimeoutMs = 300,
  waitReadyMs = READY_WAIT_MS,
  healthFn = null,
} = {}) {
  try {
    const list = models || virtualProviderModels({});
    const judge = shouldEnsureProxy(payload || {}, { models: list });
    if (!judge.needed) return { state: 'skipped', reason: judge.reason };
    if (proxyPidAlive(dataDir, port)) {
      // 身份对账(2026-12-08 修):pid 活着 ≠ 它就是登记的那个代理(pid 复用)。拿 /health 回报的真实监听 pid 对账,
      // 对不上 = 登记失真:不认这条登记,删掉它再按端口实况走(端口通=有实例在服务,不通=重拉),不把失真登记当「在跑」。
      const ident = await proxyIdentityUp(dataDir, port, { healthFn });
      if (ident === false) {
        try { fs.unlinkSync(proxyPidPath(dataDir)); } catch { /* 已被清 */ }
      } else {
        return { state: 'running', reason: ident === true ? 'pid 文件在且进程活着(身份对账相符)' : 'pid 文件在且进程活着(端口相符)', via: 'pid' };
      }
    }
    if (await probeProxy(port, probeTimeoutMs)) return { state: 'running', reason: '端口已在监听', via: 'probe' };
    const guard = readJson(respawnGuardPath(dataDir));
    if (guard && Date.now() - Number(guard.at || 0) < RESPAWN_COOLDOWN_MS) {
      return { state: 'failed', reason: `刚拉起失败过(${Math.round((Date.now() - Number(guard.at)) / 1000)}s 内不重试)` };
    }
    if (!fs.existsSync(scriptPath)) return { state: 'failed', reason: `代理脚本不存在:${scriptPath}` };
    const child = spawnLogged(scriptPath, logFile, cwd);
    const ready = await waitProxyReady(port, waitReadyMs);
    if (!ready) {
      try { fs.mkdirSync(path.dirname(respawnGuardPath(dataDir)), { recursive: true }); fs.writeFileSync(respawnGuardPath(dataDir), JSON.stringify({ at: Date.now() })); } catch { /* 记不上就下次再试 */ }
      return { state: 'failed', reason: '已拉起但端口未就绪' };
    }
    try { fs.unlinkSync(respawnGuardPath(dataDir)); } catch { /* 无冷却记录 */ }
    return { state: 'started', reason: `已分离后台拉起代理(端口 ${port}),pid=${child?.pid ?? '?'}`, via: 'spawn', pid: child?.pid ?? null, port };
  } catch (e) {
    return { state: 'failed', reason: `保活异常:${e?.message || e}` };
  }
}

/**
 * 载荷键名采样(只记键名,不记值):用于确认宿主到底暴露了哪些字段(模型/供应商),
 * 以便把保活判据从"拿不准就保活"收紧为精确触发。限频写入(每小时一次)。
 */
export function recordPayloadKeys(payload, { dataDir = DATA_DIR, file = null, minIntervalMs = 60 * 60 * 1000 } = {}) {
  try {
    const keys = Object.keys(payload || {});
    if (!keys.length) return false; // 空载荷(测试/坏 JSON)没有信息量,不落盘占位
    const out = file || path.join(dataDir, 'usage', 'hook-payload-keys.json');
    const prev = readJson(out);
    if (prev && Date.now() - Number(prev.at || 0) < minIntervalMs) return false;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ at: Date.now(), keys, sample: Object.fromEntries(keys.map((k) => [k, typeof (payload || {})[k]])) }, null, 2));
    return true;
  } catch { return false; }
}

// ---------- CLI:node proxyKeepalive.mjs --ensure(20261120 托盘死亡重拉看护配套) ----------
// 托盘 60s 周期兜底调本入口(空载荷=无条件保活③),钩子链断(如 hook-relay 缺件)时保活不再依赖钩子。
// fail-open:任何异常都输出 JSON 且 exit 0,绝不阻塞托盘周期。
// --port <n>(2026-12-08):可选,仅供测试把保活指向临时端口。不传 = 本形态默认端口(托盘调用不传,行为不变)。
// 由来:契约测试原先直接跑 `--ensure` 落在 dev 布局的 8117 上,端口无代理时会真的分离拉起一个 dev 代理
// (N201 同类:套件无声拉起长驻进程)。
const __directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (__directRun && process.argv.includes('--ensure')) {
  const portArgIdx = process.argv.indexOf('--port');
  const portArg = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : NaN;
  const ensurePort = Number.isInteger(portArg) && portArg > 0 && portArg < 65536 ? portArg : PROXY_PORT;
  ensureProxyRunning({ port: ensurePort })
    .then((r) => process.stdout.write(JSON.stringify(r) + '\n'))
    .catch((e) => process.stdout.write(JSON.stringify({ state: 'failed', reason: String(e?.message || e) }) + '\n'))
    .finally(() => process.exit(0));
}

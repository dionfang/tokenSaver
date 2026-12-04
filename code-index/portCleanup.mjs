#!/usr/bin/env node
/**
 * 端口清场(2026-12-03 用户裁定:安装/启动时先优雅停掉「四个端口」上的旧实例,再拉起本端)。
 *
 * 要解决的现实问题:
 *   ① 内存无效占用——旧端(另一种形态,或同形态的旧进程)的代理/常驻还在跑,新端拉起又是一套模型;
 *   ② 模型不匹配被静默调用——旧端常驻装的是另一套模型(如 jina 768d vs qwen 1024d),新端内部消费
 *     经状态文件/端口打到旧实例时,嵌入维度对不上或结果被旧模型代答,静默而不报错;
 *   ③ 切换语义——端口分域(CLI 8117/8118、客户端 8119/8120)后,清场要把**四个**端口都扫一遍,
 *      才能保证 A→B / B→A 不留残影。
 *
 * 探针契约(与两端服务一致):
 *   代理  GET /health → {ok, role:'proxy', pid, port, packed, shutdownAuth}
 *   常驻  GET /health → {ready, embedOk, rerankOk, decisionOk, embedding, reranker, decision, shutdownAuth}
 *   两者  POST /shutdown → {ok:true} 后进程自退(先回包再退,调用方拿得到确认)
 *
 * 鉴权(2026-12-04 修 20261204-S1-N1,单源在 shutdownToken.mjs):
 *   新实例 /health 声明 `shutdownAuth:'token'` ⇒ 清场必须带 `x-tokensaver-shutdown` 令牌头(按端口从
 *   本机令牌文件读);**取不到令牌就不发**(记 no-shutdown-token,fail-closed,绝不退回无鉴权)。
 *   旧实例(≤1.0.8)无该字段 ⇒ 按旧协议无令牌退出并告警(升级路径;旧实例自身仍脆弱,升级即修复)。
 *   /health 已不再回 dataDir(2026-12-04 起),身份判定靠 role/模型字段。
 *
 * 只停「身份可辨认」的实例:拿不到 /health JSON、或 role/模型字段不像本产品 → 不动它,只报告。
 * 这避免误杀占用同端口的无关服务。
 */
import http from 'node:http';
import net from 'node:net';
import { portsFor, PACKED_INSTALL } from './config.mjs';
import { SHUTDOWN_TOKEN_HEADER, SHUTDOWN_AUTH_TOKEN, readShutdownToken } from './shutdownToken.mjs';

/** 四个端口:两种形态的 proxy + resident(不分当前形态,清场要全扫)。 */
export const ALL_PORTS = (() => {
  const cli = portsFor(false);
  const client = portsFor(true);
  return [
    { port: cli.proxy, kind: 'proxy', form: 'cli' },
    { port: cli.resident, kind: 'resident', form: 'cli' },
    { port: client.proxy, kind: 'proxy', form: 'client' },
    { port: client.resident, kind: 'resident', form: 'client' },
  ];
})();

const LOOPBACK = '127.0.0.1';

/** 端口是否在监听(纯 TCP,快)。 */
export function portOpen(port, timeoutMs = 300) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch { /* 已断 */ } resolve(ok); };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    try { sock.connect(port, LOOPBACK); } catch { finish(false); }
  });
}

/** GET /health,拿不到 JSON 返回 null(不把"端口通但不是我方服务"当成本产品实例)。 */
export function healthOf(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; resolve(v); };
    const req = http.request({ host: LOOPBACK, port, path: '/health', method: 'GET', timeout: timeoutMs }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (buf.length < 8192) buf += c; });
      res.on('end', () => {
        try { finish(JSON.parse(buf)); } catch { finish(null); }
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch { /* 已断 */ } finish(null); });
    req.on('error', () => finish(null));
    try { req.end(); } catch { finish(null); }
  });
}

/** POST /shutdown,返回是否拿到 ok 回执。token 给定时带鉴权头(2026-12-04 S1-N1)。 */
export function shutdownOf(port, timeoutMs = 1500, { token = null } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (done) return; done = true; resolve(ok); };
    const req = http.request({
      host: LOOPBACK, port, path: '/shutdown', method: 'POST', timeout: timeoutMs,
      headers: { 'content-type': 'application/json', 'content-length': 0, ...(token ? { [SHUTDOWN_TOKEN_HEADER]: token } : {}) },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (buf.length < 4096) buf += c; });
      res.on('end', () => { let ok = res.statusCode === 200; try { ok = ok && !!JSON.parse(buf)?.ok; } catch { ok = false; } finish(ok); });
    });
    req.on('timeout', () => { try { req.destroy(); } catch { /* 已断 */ } finish(false); });
    req.on('error', () => finish(false));
    try { req.end(); } catch { finish(false); }
  });
}

/** 等端口彻底不再监听(优雅退出需要一点时间);超时返回 false。 */
export async function waitPortClosed(port, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!(await portOpen(port, 200))) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return !(await portOpen(port, 200));
}

/** /health 的形状是不是本产品的代理。 */
function looksLikeOurProxy(h) {
  return !!h && (h.role === 'proxy' || (typeof h.port === 'number' && 'dataDir' in h));
}

/** /health 的形状是不是本产品的本地常驻(三个模型字段至少占一个)。 */
function looksLikeOurResident(h) {
  return !!h && ('embedOk' in h || 'reranker' in h || 'embedding' in h);
}

/**
 * 清场:扫四个端口 → 能确认是我方实例的就 POST /shutdown → 等端口关闭。
 *
 * @param {object} o
 * @param {number[]} o.ports            要清场的端口(默认 ALL_PORTS 全四个)
 * @param {boolean} o.includeCurrent    是否连「当前形态自己的端口」也清(默认 true)。
 *                                      false=只清另一形态(切换/安装时保住正在服务的本端,避免
 *                                      把用户当前会话的代理停掉造成请求空窗)。
 * @param {boolean} o.currentPacked     当前形态(默认取本进程 PACKED_INSTALL);供单测注入
 * @param {Function} o.onInfo           日志(默认 console.error,不污染 stdout 契约)
 * @returns {{scanned:Array, stopped:Array, skipped:Array, failed:Array}}
 */
export async function clearPorts({
  ports = ALL_PORTS.map((p) => p.port),
  includeCurrent = true,
  currentPacked = PACKED_INSTALL,
  onInfo = console.error,
  // 测试注入点
  probeOpen = portOpen,
  probeHealth = healthOf,
  doShutdown = shutdownOf,
  waitClosed = waitPortClosed,
} = {}) {
  const scanned = [], stopped = [], skipped = [], failed = [];
  // 本形态端口集(2026-12-03 审计修:原 includeCurrent 声明后从未使用,--keep-current 是死开关)
  const selfForm = currentPacked ? 'client' : 'cli';
  for (const port of ports) {
    const entry = ALL_PORTS.find((p) => p.port === port);
    const kind = entry?.kind || 'unknown';
    if (!includeCurrent && entry && entry.form === selfForm) {
      skipped.push({ port, kind, reason: 'current-form-kept' });
      continue;
    }
    const open = await probeOpen(port, 300);
    if (!open) { skipped.push({ port, kind, reason: 'not-listening' }); continue; }
    const health = await probeHealth(port);
    const ours = kind === 'proxy' ? looksLikeOurProxy(health) : kind === 'resident' ? looksLikeOurResident(health) : (looksLikeOurProxy(health) || looksLikeOurResident(health));
    scanned.push({ port, kind, open: true, health, ours });
    if (!health || !ours) {
      // 端口通但认不出身份:不动(可能是别人的服务),只报告
      skipped.push({ port, kind, reason: health ? 'foreign-service' : 'no-health', health });
      onInfo(`[info] 端口 ${port}(${kind})在监听但认不出是本产品实例,跳过`);
      continue;
    }
    // 鉴权分流(2026-12-04 S1-N1):新实例要求令牌 ⇒ 取不到就跳过(fail-closed);旧实例无字段 ⇒ 旧协议 + 告警。
    let token = null;
    if (health?.shutdownAuth === SHUTDOWN_AUTH_TOKEN) {
      token = readShutdownToken(port);
      if (!token) {
        skipped.push({ port, kind, reason: 'no-shutdown-token', health });
        onInfo(`[warn] 端口 ${port}(${kind})要求 shutdown 令牌但本机取不到(令牌文件缺失)——拒绝无鉴权退出`);
        continue;
      }
    } else {
      onInfo(`[warn] 端口 ${port}(${kind})为旧版实例(无 shutdown 鉴权),按旧协议退出;升级后即要求令牌`);
    }
    const ok = await doShutdown(port, 1500, { token });
    if (!ok) { failed.push({ port, kind, reason: 'shutdown-refused', health }); onInfo(`[warn] 端口 ${port}(${kind})拒绝优雅退出`); continue; }
    const closed = await waitClosed(port);
    if (closed) { stopped.push({ port, kind, pid: health?.pid ?? null }); onInfo(`[ok] 已优雅停止端口 ${port}(${kind}${health?.pid ? `,pid ${health.pid}` : ''})`); }
    else { failed.push({ port, kind, reason: 'port-still-open', health }); onInfo(`[warn] 端口 ${port}(${kind})已回执但仍未关闭`); }
  }
  return { scanned, stopped, skipped, failed };
}

// CLI:node portCleanup.mjs [--keep-current] [--ports 8117,8118]
const directRun = process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('/portCleanup.mjs');
if (directRun) {
  const argv = process.argv.slice(2);
  const keepCurrent = argv.includes('--keep-current');
  const idx = argv.indexOf('--ports');
  const ports = idx >= 0 && argv[idx + 1]
    ? argv[idx + 1].split(',').map((s) => Number(String(s).trim())).filter((n) => Number.isInteger(n) && n > 0 && n < 65536)
    : ALL_PORTS.map((p) => p.port);
  clearPorts({ ports, includeCurrent: !keepCurrent, onInfo: console.error })
    .then((r) => process.stdout.write(JSON.stringify({ ok: r.failed.length === 0, ...r }) + '\n'))
    .catch((e) => process.stdout.write(JSON.stringify({ ok: false, error: String(e?.message || e) }) + '\n'))
    .finally(() => process.exit(0));
}
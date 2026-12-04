/**
 * shutdownToken.mjs — 本地控制通道(POST /shutdown)鉴权单源(2026-12-04 修 20261204-S1-N1)。
 *
 * 缺陷:代理与常驻的 `POST /shutdown` 无任何鉴权——任意网页发一个跨站简单 POST(表单/fetch no-cors)
 * 即可关掉本地代理/常驻(CSRF);配合 DNS rebinding 还能读 `/health`(暴露 pid/port/dataDir)。
 *
 * 口径(单一真源,代理/常驻/清场三方都从这里取,不在各文件重复实现):
 *  1. **令牌**:每个监听端口一个随机 32 字节令牌,落 `os.tmpdir()/tokensaver-shutdown-<port>.token`
 *     (0600;Windows 下 tmpdir 本身按用户隔离)。**不放在 dataDir**:清场要停的是**另一形态**的实例
 *     (CLI 8117/8118 ↔ 安装态 8119/8120,dataDir 不同),按端口取才能跨形态找到令牌。
 *     令牌**绝不**经 HTTP 返回——`/health` 只声明 `shutdownAuth:'token'`,值只能从本机文件读。
 *  2. **请求门**(authorizeShutdown / authorizeHealth):
 *     - 带 `Origin` 头 ⇒ 403(浏览器跨站/同站 POST 都会带;本产品自己的 node 客户端不带);
 *     - `Host` 不是环回(127.0.0.1 / localhost / ::1)⇒ 403(挡 DNS rebinding:域名解析到 127.0.0.1
 *       但 Host 仍是攻击者域名);
 *     - `/shutdown` 还须带自定义头 `x-tokensaver-shutdown: <令牌>`(自定义头强制 CORS 预检,
 *       浏览器跨站发不出),与本进程令牌做**定长 timingSafeEqual**;缺失/不符/长度不等一律 403。
 *  3. **fail-closed**:令牌文件缺失/不可读时,服务端仍按内存令牌鉴权(本进程不退回无鉴权);
 *     客户端(清场)取不到令牌就**不发** /shutdown,记 `no-shutdown-token` 跳过——绝不为兼容退回无鉴权。
 *  4. **旧版升级路径**:旧实例(≤1.0.8)的 `/health` 没有 `shutdownAuth` 字段,清场按旧协议无令牌退出
 *     并告警;新实例一律要求令牌。旧实例自身仍是脆弱的,升级即修复。
 *  5. **令牌文件自愈**:临时目录可能被清理,`/health` 处理时若文件缺失则按内存令牌补写(touch),
 *     保证长驻实例仍可被合法清场。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** /shutdown 必须携带的自定义请求头(强制 CORS 预检 ⇒ 浏览器跨站发不出)。 */
export const SHUTDOWN_TOKEN_HEADER = 'x-tokensaver-shutdown';

/** /health 声明的鉴权形态:新实例 'token';旧实例无此字段(清场据此走旧协议)。 */
export const SHUTDOWN_AUTH_TOKEN = 'token';

/** 端口 → 令牌文件路径(按端口而非 dataDir,跨形态可寻址)。 */
export function shutdownTokenPath(port) {
  return path.join(os.tmpdir(), `tokensaver-shutdown-${Number(port) || 0}.token`);
}

function writeTokenFile(port, token) {
  try {
    fs.writeFileSync(shutdownTokenPath(port), `${token}\n`, { mode: 0o600 });
    return true;
  } catch { return false; }
}

/** 为端口签发新令牌并落盘(进程启动/首次需要时调用);落盘失败仍返回令牌(服务端内存鉴权不受影响)。 */
export function issueShutdownToken(port) {
  const token = crypto.randomBytes(32).toString('hex');
  writeTokenFile(port, token);
  return token;
}

/** 读端口令牌;文件缺失/空/不可读 ⇒ null(调用方 fail-closed)。 */
export function readShutdownToken(port) {
  try {
    const s = fs.readFileSync(shutdownTokenPath(port), 'utf8').trim();
    return s || null;
  } catch { return null; }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Host 头 → 主机名(去端口;`[::1]:8117` 形态保方括号)。 */
function hostNameOf(hostHeader) {
  const s = String(hostHeader || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('[')) {
    const i = s.indexOf(']');
    return i > 0 ? s.slice(0, i + 1) : s;
  }
  const i = s.lastIndexOf(':');
  return i > 0 ? s.slice(0, i) : s;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** 公共门:Origin 与 Host 环回。返回 null=通过,否则 {status, why}。 */
function commonGate(req) {
  const h = req?.headers || {};
  if (h.origin) return { status: 403, why: 'origin-not-allowed' };
  if (!LOOPBACK_HOSTS.has(hostNameOf(h.host))) return { status: 403, why: 'host-not-loopback' };
  return null;
}

/** /health 门:仅环回 Host 且无 Origin(挡 DNS rebinding 读取)。 */
export function authorizeHealth(req) {
  const deny = commonGate(req);
  return deny ? { ok: false, ...deny } : { ok: true };
}

/** /shutdown 门:公共门 + 令牌头与期望令牌定长相等。expectedToken 为空 ⇒ 一律拒绝(绝不退回无鉴权)。 */
export function authorizeShutdown(req, expectedToken) {
  const deny = commonGate(req);
  if (deny) return { ok: false, ...deny };
  const got = (req?.headers || {})[SHUTDOWN_TOKEN_HEADER];
  if (!expectedToken || !safeEqual(got, expectedToken)) return { ok: false, status: 403, why: 'bad-shutdown-token' };
  return { ok: true };
}

/**
 * 服务端守卫(每个 server 实例一个):按**实际监听端口**签发并缓存令牌(常驻有 EADDRINUSE 回落随机端口的链路,
 * 端口会变,不能只在启动时签一次),并提供 touch(令牌文件被清理时按内存令牌补写)。
 */
export function createShutdownGuard() {
  let token = null;
  let port = null;
  const resolve = (server) => {
    const p = Number(server?.address?.()?.port) || 0;
    if (!p) return null;
    if (!token || port !== p) { port = p; token = issueShutdownToken(p); }
    return { port: p, token };
  };
  return {
    /** 取(必要时签发)当前监听端口的令牌;server 未监听 ⇒ null。 */
    tokenFor: resolve,
    /** 令牌文件缺失时按内存令牌补写(挂在 /health 上,防临时目录清理导致合法清场失效)。 */
    touch(server) {
      const t = resolve(server);
      if (!t) return;
      if (!fs.existsSync(shutdownTokenPath(t.port))) writeTokenFile(t.port, t.token);
    },
    authorizeHealth(req) { return authorizeHealth(req); },
    authorizeShutdown(req, server) {
      const t = resolve(server);
      return authorizeShutdown(req, t?.token);
    },
  };
}

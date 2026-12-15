#!/usr/bin/env node
/**
 * memorixWatchdog.mjs —— Memorix 后台 control plane 守护(2026-11-29)。
 * 背景:serve-http 常驻进程(端口 3211)是 observation-qualify / codegraph-refresh 等维护 job
 * 的执行者之一;进程死后无人拉起,队列整体停滞(2026-11-29 实测:死后无任何 stderr 记录)。
 * memorix 自带 `background start` 已含"前次进程已死则自动重启",本模块只负责发现死亡并调用它。
 *
 * 触发链:
 *   钩子入口 kickWatchdogIfStale()  同步只读心跳文件;心跳陈旧且不在冷却期 → 分离拉起一个守护进程
 *   守护进程 ensureMemorixBackground() /health 探活 → 健康即退;不健康 → `memorix background start`
 *
 * 只守护"崩溃遗留"的服务:~/.memorix/background.json 存在(正常 `background stop` 会删它,不违逆手动停止)。
 * fail-open:任何异常都不抛给宿主钩子。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const MEMORIX_BG_PORT = 3211;
/** 心跳每 30s 写一次;超过 90s 未更新视为死亡(留一个周期余量)。 */
export const HEARTBEAT_STALE_MS = 90_000;
/** 两次拉起之间的最短间隔,防止进程秒死时刷屏拉起。 */
export const WATCHDOG_COOLDOWN_MS = 120_000;
export const HEALTH_TIMEOUT_MS = 2_000;
const START_TIMEOUT_MS = 60_000;

export function memorixHomeDir(home = os.homedir()) {
  return path.join(home, '.memorix');
}

/** 心跳陈旧毫秒数;文件缺失/损坏 → Infinity(视同陈旧)。 */
export function heartbeatAgeMs(home = os.homedir(), now = Date.now()) {
  try {
    const hb = JSON.parse(fs.readFileSync(path.join(memorixHomeDir(home), 'background.heartbeat'), 'utf8'));
    const at = Number(hb.heartbeatAt);
    return Number.isFinite(at) ? now - at : Infinity;
  } catch {
    return Infinity;
  }
}

/** 服务是否处于"受守护"状态:background.json 存在 = 曾经运行且未被正常 stop 清掉。 */
export function isManaged(home = os.homedir()) {
  return fs.existsSync(path.join(memorixHomeDir(home), 'background.json'));
}

export function readWatchdogState(home = os.homedir()) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(memorixHomeDir(home), 'watchdog.json'), 'utf8'));
    return { lastStartAt: Number(s.lastStartAt) || 0 };
  } catch {
    return { lastStartAt: 0 };
  }
}

export function writeWatchdogState(home = os.homedir(), state) {
  fs.mkdirSync(memorixHomeDir(home), { recursive: true });
  fs.writeFileSync(path.join(memorixHomeDir(home), 'watchdog.json'), JSON.stringify(state));
}

/** 纯判定:健康 → ok;未受守护 → idle;冷却期内 → cooldown;否则 → start。 */
export function decideWatchdog({ healthy, managed, lastStartAt = 0, now = Date.now(), cooldownMs = WATCHDOG_COOLDOWN_MS }) {
  if (healthy) return { action: 'ok' };
  if (!managed) return { action: 'idle' };
  if (lastStartAt && now - lastStartAt < cooldownMs) {
    return { action: 'cooldown', waitMs: cooldownMs - (now - lastStartAt) };
  }
  return { action: 'start' };
}

/** 追加一行到 ~/.memorix/watchdog.log(击杀/拉起事件留痕,便于事后归因;失败不影响调用方)。 */
export function appendWatchdogLog(entry, home = os.homedir()) {
  try {
    const at = entry.at ?? Date.now();
    fs.mkdirSync(memorixHomeDir(home), { recursive: true });
    fs.appendFileSync(path.join(memorixHomeDir(home), 'watchdog.log'), `${new Date(at).toISOString()} ${JSON.stringify({ ...entry, at })}\n`);
  } catch { /* 日志失败不影响主流程 */ }
}

/** GET /health 探活:200 才算健康,超时/连接失败均为不健康。 */
export function probeHealth(port = MEMORIX_BG_PORT, timeoutMs = HEALTH_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/** memorix CLI 入口(2026-12-15 修「cli not found」自愈失效):候选与 resolveMemorixCli/resolveMemorixCliForInit 对齐。
 *  原实现只有 vendor+staged 两个开发态候选——装机布局 vendor 被 extraResources 排除、memorix 随包放在
 *  resources/node_modules/(packed),守护每次拉起恒 `memorix cli not found`(watchdog.log 12-06 起 758 连败),
 *  控制面死了拉不活,维护灯恒红。新增 packed 候选:本文件恒在 <resources>/node_modules/code-index/,
 *  按模块目录后缀自推 resources 根(与 memorixStatus.resolveMemorixCli 同一推导,免调用方接线)。
 *  moduleDir 注入供单测模拟装机布局。 */
export function resolveMemorixCliEntry(moduleDir = here) {
  const candidates = [
    // 装机 packed 布局:resources/node_modules/memorix(dist/cli/index.js)
    path.join(moduleDir, '..', 'memorix', 'dist', 'cli', 'index.js'),
    // CLI 本地安装态:code-index/vendor/memorix(init installMemorixLocal 隔离区产物)
    path.join(moduleDir, 'vendor', 'memorix', 'node_modules', 'memorix', 'dist', 'cli', 'index.js'),
    // 开发态 tray 暂存副本
    path.join(moduleDir, '..', 'tray', 'build', 'memorix-staged', 'node_modules', 'memorix', 'dist', 'cli', 'index.js'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/** 同步调用 `memorix background start`(它自身有启动锁与健康等待)。 */
export function startBackgroundSync(entry = resolveMemorixCliEntry()) {
  if (!entry) return { ok: false, detail: 'memorix cli not found' };
  const r = spawnSync(process.execPath, [entry, 'background', 'start'], {
    encoding: 'utf8', windowsHide: true, timeout: START_TIMEOUT_MS,
  });
  return { ok: r.status === 0, detail: `rc=${r.status}` };
}

/** 守护主流程:探活 → 判定 → (必要时)拉起。依赖全部可注入,便于密闭测试。 */
export async function ensureMemorixBackground({
  home = os.homedir(),
  now = Date.now(),
  port = MEMORIX_BG_PORT,
  probe = probeHealth,
  startFn = startBackgroundSync,
  log = () => {},
} = {}) {
  const healthy = await probe(port);
  const managed = isManaged(home);
  const { lastStartAt } = readWatchdogState(home);
  const dec = decideWatchdog({ healthy, managed, lastStartAt, now });
  if (dec.action !== 'start') return dec;
  writeWatchdogState(home, { lastStartAt: now });
  const r = startFn();
  log({ at: now, action: 'start', ok: r.ok, detail: r.detail });
  return { ...dec, started: r.ok };
}

/** 钩子入口:心跳陈旧、受守护、且不在冷却期 → 分离拉起守护进程。同步返回是否已派出。 */
export function kickWatchdogIfStale({ home = os.homedir(), now = Date.now(), spawnFn = spawn } = {}) {
  try {
    if (!isManaged(home)) return false;
    if (heartbeatAgeMs(home, now) < HEARTBEAT_STALE_MS) return false;
    const { lastStartAt } = readWatchdogState(home);
    if (lastStartAt && now - lastStartAt < WATCHDOG_COOLDOWN_MS) return false;
    const child = spawnFn(process.execPath, [path.join(here, 'memorixWatchdog.mjs'), '--ensure'], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.on?.('error', () => {});
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

// ---------- CLI 入口 ----------
const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) {
  const result = await ensureMemorixBackground({ log: (entry) => appendWatchdogLog(entry) });
  if (!process.argv.includes('--ensure')) process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
}

/**
 * 批量嵌入让行闸(2026-11-10;2026-12-14 自适应收窄)。
 * 背景:ollama 单队列串行——代码向量重嵌与四票代签/精排并发时互相排队,签入从数秒拖到数分钟,
 * 重嵌也被压到 0.1 块/秒。规则:**批量重嵌在跑时,生产消费方不向 ollama 发推理请求**
 * (判定票弃权、L2 票弃权、精排降级),让批量任务独占队列尽快跑完。
 *
 * 2026-12-14 RX 6800 实测(getServer 同槽争用,非队列拒绝):嵌入 40 块批量期间判定/精排照常成功,
 * 延迟仅 2.09×/0.65×。因此让行闸改为**按剩余工作量自适应**:`embed-progress.json`(embed.mjs 每 5s 落)
 * 显示剩余 ≤ EMBED_GATE_SMALL_BACKLOG 时视为「小尾巴」,消费方照常请求(只是慢一点);
 * 剩余大/无进度可判(如 modelRoute --build-vectors 持锁)仍恒让行。embedBusy 的严格语义保留给
 * 「防重复起进程」类调用方(warm.mjs / auto.mjs),它们必须继续按锁判忙。
 *
 * 复用 embed.mjs 的单实例锁 data/.embed.pid({pid,ts}),不新增状态文件;进程崩溃/退出后按 pid 存活自动失效。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.mjs';
import { pidAlive, LOCK_TTL_MS } from './proc.mjs';

/** 小尾巴阈值(块数):剩余 ≤ 此值不再让行。RX 6800 实测 ≈5 块/s ⇒ 约 13s;小显存机(≈1 块/s)约 1 分钟。 */
export const EMBED_GATE_SMALL_BACKLOG = 64;

/** 是否有批量嵌入任务在跑(当前进程自己持有锁时不算 busy,供嵌入器内部使用)。严格语义:只判锁。 */
export function embedBusy(dataDir = DATA_DIR) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, '.embed.pid'), 'utf8'));
    if (!raw || !Number.isFinite(Number(raw.pid)) || !Number.isFinite(Number(raw.ts))) return false;
    if (Number(raw.pid) === process.pid) return false;
    if (Date.now() - Number(raw.ts) >= LOCK_TTL_MS) return false;
    return pidAlive(Number(raw.pid));
  } catch { return false; }
}

/** 让行闸的判定结果:{busy, remaining, lockPid}。remaining=null 表示有锁但读不到可信进度(须保守让行)。 */
export function embedBacklog(dataDir = DATA_DIR) {
  let lock = null;
  try { lock = JSON.parse(fs.readFileSync(path.join(dataDir, '.embed.pid'), 'utf8')); } catch { /* 无锁 */ }
  if (!embedBusy(dataDir)) return { busy: false, remaining: null, lockPid: null };
  const lockPid = Number(lock?.pid);
  try {
    const p = JSON.parse(fs.readFileSync(path.join(dataDir, 'embed-progress.json'), 'utf8'));
    // 进度必须属于当前持锁进程——上一轮的残留进度(完成即删,中断也可能留)不得驱动本闸
    if (Number(p?.pid) !== lockPid) return { busy: true, remaining: null, lockPid };
    const done = Number(p?.done), total = Number(p?.total);
    if (!Number.isFinite(done) || !Number.isFinite(total)) return { busy: true, remaining: null, lockPid };
    return { busy: true, remaining: Math.max(0, total - done), lockPid };
  } catch { return { busy: true, remaining: null, lockPid }; }
}

/**
 * 生产消费方是否应让行(判定票/L2 票/精排/意图嵌入统一入口)。
 * 有锁且剩余工作量超过阈值 ⇒ true(让行);小尾巴或无锁 ⇒ false。
 */
export function shouldYieldToEmbed(dataDir = DATA_DIR) {
  const b = embedBacklog(dataDir);
  if (!b.busy) return false;
  if (b.remaining == null) return true; // 读不到进度=无法评估,保守让行
  return b.remaining > EMBED_GATE_SMALL_BACKLOG;
}

/** 让行原因(供台账/日志区分"忙跳过"与真实故障——忙跳过不得触发断路器)。 */
export const EMBED_BUSY_REASON = '批量嵌入进行中(ollama 串行队列让行)';

/** 小尾巴放行的日志措辞(消费方可选打印)。 */
export const EMBED_SMALL_BACKLOG_NOTE = `批量嵌入仅剩小尾巴(≤${EMBED_GATE_SMALL_BACKLOG} 块),照常请求(可能略慢)`;

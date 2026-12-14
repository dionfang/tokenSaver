#!/usr/bin/env node
/**
 * 按宿主拆分省耗账(2026-11-30,P3)。只读,不改任何账本。
 *   水位表 data/read-guard/watermarks.json 的每个事件归属 session:
 *   优先事件显式宿主,其次回合与用量账本;只对 ZCode 已知前缀做历史兼容。
 *   口径与 applySessionAccumulation 一致:入口 tokens + 放大增量 accumulated,voided 事件不计。
 * 用法:node savingsByHost.mjs   → 输出 JSON 分宿主汇总
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './config.mjs';
import { HOST_IDS } from './hosts/index.mjs';

/** Pi/OpenCode 等也使用非 UUID 会话,不能把所有非 UUID 都当作 ZCode。 */
export function hostOfSession(session, toolBySession, host = null) {
  if (HOST_IDS.includes(host)) return host;
  const mapped = toolBySession.get(String(session));
  if (HOST_IDS.includes(mapped)) return mapped;
  return /^(?:sess|session)_/.test(String(session)) ? 'zcode' : 'unknown';
}

/** 两种账本归一成 session → host。Stop 的显式归属优先,缺失或坏行不覆盖已有证据。 */
export function toolMapFromLedger(agentUsagePath, turnsPath = path.join(path.dirname(agentUsagePath), 'turns.jsonl')) {
  const map = new Map();
  for (const [file, sid, host] of [[agentUsagePath, 'conversationId', 'tool'], [turnsPath, 'session', 'host']]) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let j;
      try { j = JSON.parse(line); } catch { continue; }
      if (typeof j?.[sid] === 'string' && j[sid] && j[sid] !== 'unknown' && HOST_IDS.includes(j[host])) map.set(j[sid], j[host]);
    }
  }
  return map;
}

/** 按宿主汇总:{ <host>: {events, entryTokens, amplifiedTokens, total} }。 */
export function savingsByHost({
  watermarksPath = path.join(DATA_DIR, 'read-guard', 'watermarks.json'),
  agentUsagePath = path.join(DATA_DIR, 'usage', 'agent-usage.jsonl'),
  turnsPath,
} = {}) {
  let events = {};
  try {
    const j = JSON.parse(fs.readFileSync(watermarksPath, 'utf8'));
    events = j && typeof j.events === 'object' && j.events ? j.events : {};
  } catch { /* 无水位 → 空汇总 */ }
  const toolBySession = toolMapFromLedger(agentUsagePath, turnsPath);
  const out = {};
  for (const ev of Object.values(events)) {
    if (!ev || typeof ev !== 'object' || ev.voided) continue;
    const host = hostOfSession(ev.session, toolBySession, ev.host);
    const b = (out[host] ||= { events: 0, entryTokens: 0, amplifiedTokens: 0, total: 0 });
    const entry = Math.max(0, Number(ev.tokens) || 0);
    const amp = Math.max(0, Number(ev.accumulated) || 0);
    b.events += 1;
    b.entryTokens += entry;
    b.amplifiedTokens += amp;
    b.total += entry + amp;
  }
  return out;
}

const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) {
  process.stdout.write(JSON.stringify(savingsByHost(), null, 2) + '\n');
}

#!/usr/bin/env node
/**
 * 按宿主拆分省耗账(2026-11-30,P3)。只读,不改任何账本。
 *   水位表 data/read-guard/watermarks.json 的每个事件归属 session:
 *   UUID 会话(Cursor/Qoder)的宿主由 agent-usage.jsonl 的 tool 字段反查;sess_ 会话归 zcode;查不到归 unknown。
 *   口径与 applySessionAccumulation 一致:入口 tokens + 放大增量 accumulated,voided 事件不计。
 * 用法:node savingsByHost.mjs   → 输出 JSON 分宿主汇总
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './config.mjs';
import { isUuidSession } from './modelStatus.mjs';

/** session → 宿主。非 UUID(ZCode sess_)归 zcode;UUID 查 toolBySession(agent-usage 的 tool 字段)。 */
export function hostOfSession(session, toolBySession) {
  if (!isUuidSession(session)) return 'zcode';
  return toolBySession.get(String(session)) || 'unknown';
}

/** agent-usage.jsonl → Map<conversationId, tool>。文件缺失 → 空 Map。 */
export function toolMapFromLedger(agentUsagePath) {
  const map = new Map();
  let text;
  try { text = fs.readFileSync(agentUsagePath, 'utf8'); } catch { return map; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (typeof j?.conversationId === 'string' && typeof j?.tool === 'string') map.set(j.conversationId, j.tool);
  }
  return map;
}

/** 按宿主汇总:{ <host>: {events, entryTokens, amplifiedTokens, total} }。 */
export function savingsByHost({
  watermarksPath = path.join(DATA_DIR, 'read-guard', 'watermarks.json'),
  agentUsagePath = path.join(DATA_DIR, 'usage', 'agent-usage.jsonl'),
} = {}) {
  let events = {};
  try {
    const j = JSON.parse(fs.readFileSync(watermarksPath, 'utf8'));
    events = j && typeof j.events === 'object' && j.events ? j.events : {};
  } catch { /* 无水位 → 空汇总 */ }
  const toolBySession = toolMapFromLedger(agentUsagePath);
  const out = {};
  for (const ev of Object.values(events)) {
    if (!ev || typeof ev !== 'object' || ev.voided) continue;
    const host = hostOfSession(ev.session, toolBySession);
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

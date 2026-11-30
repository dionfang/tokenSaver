#!/usr/bin/env node
/** TEMP 探针(2026-11-30):抓取 trae PreCompact/PostCompact 真实 stdin 载荷,用于分析压缩边界记账可行性。
 *  fail-open:无论如何输出 {},不阻断宿主。分析完样本后删除本文件并移除 traeHookPlan 接线。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', 'data', 'probe');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'trae-compact.jsonl');

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { /* 无 stdin */ }

let evt = {};
try { evt = raw ? JSON.parse(raw) : {}; } catch { /* 非 JSON */ }

const rec = {
  at: Date.now(),
  event: evt.hook_event_name || '(unknown)',
  session: evt.session_id || evt.conversation_id || null,
  raw: evt,
};
try { fs.appendFileSync(outFile, JSON.stringify(rec) + '\n'); } catch { /* 落盘失败不阻断宿主 */ }

console.log('{}');

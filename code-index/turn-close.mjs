#!/usr/bin/env node
/**
 * 各端 Stop 钩子:回合末结算 + 真实模型按回合落账(修 tokens 入账滞后)。
 * --host 由 init 接线时显式传入,用于 turns.jsonl 归属。
 * 不注入任何内容:stdout 空、exit 0(结算幂等,与 UserPromptSubmit/轮内状态句的结算互不重复)。
 * 失败一律静默,不阻塞回合收尾。
 */
import { runHostTurnClose } from './turnStatus.mjs';

const argv = process.argv.slice(2);
const i = argv.indexOf('--host');
const host = String((i >= 0 ? argv[i + 1] : process.env.CODE_INDEX_HOST) || '').trim().toLowerCase() || 'zcode';

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { raw += c; });
process.stdin.on('error', () => process.exit(0));
process.stdin.on('end', () => {
  try {
    runHostTurnClose({ stdinText: raw, host });
  } catch { /* 结算失败不影响回合收尾 */ }
  process.exit(0);
});
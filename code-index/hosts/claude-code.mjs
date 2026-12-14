/**
 * hosts/claude-code.mjs — Claude Code 宿主描述。
 * 钩子是官方 settings.json 的 command 钩子，事件名与载荷同 Claude 形状（--agent claude）。
 * 注入必须包在 hookSpecificOutput 里（与 TRAE 同族）。
 * 动态路由不做：只有一把 ANTHROPIC_BASE_URL，没有带密钥的多供应商清单（2026-11-28 准入）。
 * 叶子模块：只 import node 内置。
 */
import path from 'node:path';

function planGroups({ moduleDir }) {
  const win = (p) => p.split(path.sep).join('/');
  const cmd = (script, ...args) => `node "${win(path.join(moduleDir || '.', script))}"${args.length ? ' ' + args.join(' ') : ''}`;
  const mx = (ev) => cmd('memorix-hook.mjs', '--agent', 'claude', '--event', ev, '--host', 'claude-code');
  return [
    { event: 'SessionStart', matcher: 'startup|resume', command: mx('SessionStart'), timeout: 15 },
    { event: 'SessionStart', matcher: 'startup|resume', command: cmd('session-start.mjs', '--host', 'claude-code'), timeout: 420 },
    { event: 'UserPromptSubmit', matcher: '', command: mx('UserPromptSubmit'), timeout: 15 },
    { event: 'UserPromptSubmit', matcher: '', command: cmd('prompt-guard.mjs', '--host', 'claude-code'), timeout: 10 },
    { event: 'PreToolUse', matcher: 'Read', command: cmd('read-guard.mjs', '--host', 'claude-code'), timeout: 10 },
    { event: 'PreToolUse', matcher: 'Grep', command: cmd('read-guard.mjs', '--host', 'claude-code'), timeout: 10 },
    { event: 'PreToolUse', matcher: 'Bash', command: cmd('read-guard.mjs', '--host', 'claude-code'), timeout: 10 },
    { event: 'PostToolUse', matcher: '', command: mx('PostToolUse'), timeout: 8 },
    { event: 'PostToolUse', matcher: 'Bash', command: cmd('read-nudge.mjs', '--host', 'claude-code'), timeout: 10 },
    { event: 'PostToolUse', matcher: 'Read', command: cmd('read-nudge.mjs', '--host', 'claude-code'), timeout: 10 },
    { event: 'PostToolUse', matcher: 'Bash', command: cmd('commit-refresh.mjs'), timeout: 10 },
    { event: 'PostToolUseFailure', matcher: 'Bash', command: cmd('read-nudge.mjs', '--host', 'claude-code'), timeout: 10 },
    { event: 'PostToolUseFailure', matcher: 'Read', command: cmd('read-nudge.mjs', '--host', 'claude-code'), timeout: 10 },
    { event: 'Stop', matcher: '', command: mx('Stop'), timeout: 8 },
    { event: 'Stop', matcher: '', command: cmd('turn-close.mjs', '--host', 'claude-code'), timeout: 15 },
    { event: 'PreCompact', matcher: '', command: mx('PreCompact'), timeout: 8 },
    { event: 'PostCompact', matcher: '', command: mx('PostCompact'), timeout: 8 },
  ];
}

export default {
  id: 'claude-code',
  label: 'Claude Code',
  /** 用户级钩子落在 settings.json 的 hooks 键，其余键（env、权限）原样保留。 */
  configPathOf: (home) => path.join(home, '.claude', 'settings.json'),
  /** MCP 与钩子不同文件：用户级 ~/.claude.json 的 mcpServers。 */
  mcpPathOf: (home) => path.join(home, '.claude.json'),
  mcpKind: 'mcpServers',
  hookPlan: ({ moduleDir }) => planGroups({ moduleDir }).map(({ event, matcher, command, timeout }) => ({
    event, matcher, hooks: [{ type: 'command', command, timeout }],
  })),
  minOurs: null,
  forwarders: { current: [], legacy: [] },
  routing: { supported: false },
};

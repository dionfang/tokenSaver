/**
 * hosts/codex.mjs — Codex CLI 宿主描述。
 * hooks.json 与 Claude Code 同形（session_id、hook_event_name、hookSpecificOutput）。
 * shell 在钩子里匹配名为 Bash；桌面端真实执行工具名是 exec（旧版 CLI exec_command），
 * matcher 三者全列（2026-12-14 实弹：只写 Bash 时载荷侧失配会整条失效）。
 * 协议 wire_api 只有 responses；ChatGPT 内置模型不进路由。
 *
 * 2026-12-18 用户裁定：放弃 Codex 的 auto 档动态模型路由支持（保留省耗记账与 Memorix）。
 * routing.supported=false ⇒ auto 灯恒灰、不进路由快照/协议池，不播种 auto 入口。
 *
 * ⚠ 部署注意：改完本文件（或任何 hookPlan）后，用户须在 Codex 客户端**重新审核并信任**钩子，
 *   否则 hooks.json 虽被重写、hook/started 事件也照常出现，但 PreToolUse 不会对 exec 生效
 *   （2026-12-14 实弹踩坑：改配置后首轮测试仍放行，重新审核信任后才拦下）。
 */
import path from 'node:path';

function planGroups({ moduleDir }) {
  const win = (p) => p.split(path.sep).join('/');
  const cmd = (script, ...args) => `node "${win(path.join(moduleDir || '.', script))}"${args.length ? ' ' + args.join(' ') : ''}`;
  const mx = (ev) => cmd('memorix-hook.mjs', '--agent', 'claude', '--event', ev, '--host', 'codex');
  return [
    { event: 'SessionStart', matcher: 'startup|resume', command: mx('SessionStart'), timeout: 15 },
    { event: 'SessionStart', matcher: 'startup|resume', command: cmd('session-start.mjs', '--host', 'codex'), timeout: 420 },
    { event: 'UserPromptSubmit', matcher: '', command: mx('UserPromptSubmit'), timeout: 15 },
    { event: 'UserPromptSubmit', matcher: '', command: cmd('prompt-guard.mjs', '--host', 'codex'), timeout: 10 },
    // 2026-12-14:codex 桌面端真实执行工具名是 exec(载荷 tools.exec_command({cmd}) 的 JS 源码),
    // 旧版 CLI 用 exec_command;只写 Bash 全靠宿主别名兜底,载荷侧一旦失配就整条失效——三名单全列。
    { event: 'PreToolUse', matcher: 'Bash|exec|exec_command', command: cmd('read-guard.mjs', '--host', 'codex'), timeout: 10 },
    { event: 'PostToolUse', matcher: '', command: mx('PostToolUse'), timeout: 8 },
    { event: 'PostToolUse', matcher: 'Bash|exec|exec_command', command: cmd('read-nudge.mjs', '--host', 'codex'), timeout: 10 },
    { event: 'PostToolUse', matcher: 'Bash|exec|exec_command', command: cmd('commit-refresh.mjs'), timeout: 10 },
    // Codex 非零退出仍走 PostToolUse，不存在 PostToolUseFailure。
    { event: 'Stop', matcher: '', command: mx('Stop'), timeout: 8 },
    { event: 'Stop', matcher: '', command: cmd('turn-close.mjs', '--host', 'codex'), timeout: 15 },
    { event: 'PreCompact', matcher: '', command: mx('PreCompact'), timeout: 8 },
    { event: 'PostCompact', matcher: '', command: mx('PostCompact'), timeout: 8 },
  ];
}

export default {
  id: 'codex',
  label: 'Codex',
  configPathOf: (home) => path.join(home, '.codex', 'hooks.json'),
  /** MCP 写在用户级 config.toml 的 [mcp_servers.memorix]，不改 hooks 表。 */
  mcpPathOf: (home) => path.join(home, '.codex', 'config.toml'),
  mcpKind: 'toml',
  hookPlan: ({ moduleDir }) => planGroups({ moduleDir }).map(({ event, matcher, command, timeout }) => ({
    event, matcher, hooks: [{ type: 'command', command, timeout }],
  })),
  minOurs: null,
  forwarders: { current: [], legacy: [] },
  routing: { supported: false },
};

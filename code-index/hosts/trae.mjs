/**
 * hosts/trae.mjs — TRAE 宿主描述(HostSpec,阶段二 2026-12-04)。
 * hookPlan 数据自 init.mjs traeHookPlan 原文迁出(该函数已是单源计划形态,本文件即其新家);
 * 消费方三处(init 写入/hooksStatus 灯判定/deploySync 门禁)经 init.mjs 的转发导出零改动继续工作。
 * matcher 用字面工具名分条,避开企业版 invalid_matcher 编译失败拒载整份配置的风险(原文保留)。
 */
import path from 'node:path';

/** 计划组形状(与原 traeHookPlan 输出逐项同构):{ event, matcher, command, timeout }。
 *  command 由 ctx(cmd) 按模块目录生成;顺序即线上顺序。 */
export function traePlanGroups({ moduleDir }) {
  const win = (p) => p.split(path.sep).join('/');
  const cmd = (script, ...args) => `node "${win(path.join(moduleDir, script))}"${args.length ? ' ' + args.join(' ') : ''}`;
  const mx = (ev) => cmd('memorix-hook.mjs', '--agent', 'claude', '--event', ev, '--host', 'trae');
  return [
    { event: 'SessionStart', matcher: 'startup|resume', command: mx('SessionStart'), timeout: 15 },
    { event: 'SessionStart', matcher: 'startup|resume', command: cmd('session-start.mjs', '--host', 'trae'), timeout: 420 },
    { event: 'UserPromptSubmit', matcher: '', command: mx('UserPromptSubmit'), timeout: 15 },
    { event: 'UserPromptSubmit', matcher: '', command: cmd('prompt-guard.mjs', '--host', 'trae'), timeout: 10 },
    { event: 'UserPromptSubmit', matcher: '', command: cmd('snapshot-refresh.mjs'), timeout: 10 },
    { event: 'PreToolUse', matcher: 'Shell', command: cmd('read-guard.mjs', '--host', 'trae'), timeout: 10 },
    { event: 'PreToolUse', matcher: 'Grep', command: cmd('read-guard.mjs', '--host', 'trae'), timeout: 10 },
    { event: 'PreToolUse', matcher: 'Read', command: cmd('read-guard.mjs', '--host', 'trae'), timeout: 10 },
    { event: 'PostToolUse', matcher: '', command: mx('PostToolUse'), timeout: 8 },
    { event: 'PostToolUse', matcher: 'Shell', command: cmd('read-nudge.mjs', '--host', 'trae'), timeout: 10 },
    { event: 'PostToolUse', matcher: 'Read', command: cmd('read-nudge.mjs', '--host', 'trae'), timeout: 10 },
    { event: 'PostToolUse', matcher: 'Shell', command: cmd('commit-refresh.mjs'), timeout: 10 },
    { event: 'PostToolUseFailure', matcher: 'Shell', command: cmd('read-nudge.mjs', '--host', 'trae'), timeout: 10 },
    { event: 'PostToolUseFailure', matcher: 'Read', command: cmd('read-nudge.mjs', '--host', 'trae'), timeout: 10 },
    { event: 'Stop', matcher: '', command: mx('Stop'), timeout: 8 },
    { event: 'Stop', matcher: '', command: cmd('turn-close.mjs', '--host', 'trae'), timeout: 15 },
    { event: 'PreCompact', matcher: '', command: mx('PreCompact'), timeout: 8 },
    { event: 'PostCompact', matcher: '', command: mx('PostCompact'), timeout: 8 },
  ];
}

export default {
  id: 'trae',
  label: 'TRAE',

  /** 钩子计划(原 traeHookPlan 真源迁入;组形状 {event, matcher, hooks:[{type,command,timeout}]} 保持不变)。 */
  hookPlan: ({ moduleDir }) => traePlanGroups({ moduleDir }).map(({ event, matcher, command, timeout }) => ({
    event, matcher,
    hooks: [{ type: 'command', command, timeout }],
  })),

  /** 每事件最少钩子数(TRAE 走计划双向精确比对,无 minOurs 表——hooksStatus assessTrae 不消费该键)。 */
  minOurs: null,

  /** TRAE 直挂无转发器文件(命令直指 code-index/*.mjs)。 */
  forwarders: { current: [], legacy: [] },

  /** auto 档动态模型路由:不支持(2026-11-28 用户裁定放弃)。TRAE 模型清单在服务端、本地取不到,无法做
   *  「工具内自定义模型清单 → 难度定档 → 换模型」的路由,故不设 /apps/trae 入口前缀;与 Cursor 同档。
   *  supported:false ⇒ 不进 ROUTING_HOST_IDS(快照引擎与 auto 灯自动跳过)。 */
  routing: { supported: false },
};

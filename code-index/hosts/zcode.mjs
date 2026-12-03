/**
 * hosts/zcode.mjs — ZCode 宿主描述(HostSpec,阶段二 2026-12-04)。
 * 数据自 init.mjs rewriteZcodeUserHooks 原文迁出,语义零变化;
 * hookPlan 组形状与原 push(name, group) 逐项同构(event 即 push 键,顺序即线上顺序)。
 * zcodeProcess 的 relay 分支(relayExe 兜底形)留在 init 引擎侧——它是部署形态开关,不是宿主差异。
 */
import path from 'node:path';

export default {
  id: 'zcode',
  label: 'ZCode',
  configPathOf: (home) => path.join(home, '.zcode', 'cli', 'config.json'),

  /** 钩子计划(与 rewriteZcodeUserHooks 原 push 序完全一致;script 为 code-index 内文件名)。
   *  timeoutMs 沿用原值;extraArgs 原样透传;statusMessage 原文案。 */
  hookPlan: ({ moduleDir }) => ([
    { event: 'SessionStart', matcher: 'startup|resume', script: 'session-start.mjs', timeoutMs: 420000, statusMessage: "会话启动合并入口:上游快照保鲜+索引保鲜/预热/状态句(闪窗方案 A+C':零闪)", extraArgs: [] },
    { event: 'PostToolUse', matcher: 'Bash', script: 'commit-refresh.mjs', timeoutMs: 10000, statusMessage: '提交后索引保鲜', extraArgs: [] },
    { event: 'PostToolUse', matcher: '^Read$|^Bash$', script: 'read-nudge.mjs', timeoutMs: 10000, statusMessage: '连续读导航+工具结果记账', extraArgs: [] },
    { event: 'PostToolUseFailure', matcher: '^Read$|^Bash$', script: 'read-nudge.mjs', timeoutMs: 10000, statusMessage: '读取失败导航', extraArgs: [] },
    // UserPromptSubmit 双钩子原为同一组([快照保鲜, 语义预取]一组);本条目携带 groupMate 合并语义:
    // 引擎把连续同事件条目聚合为一组,组内钩序=计划序(产物与原单组双钩逐字节一致)。
    { event: 'UserPromptSubmit', matcher: null, script: 'snapshot-refresh.mjs', timeoutMs: 10000, statusMessage: '上游快照保鲜(mtime 快路径)', extraArgs: [], groupKey: 'ups-main' },
    { event: 'UserPromptSubmit', matcher: null, script: 'prompt-guard.mjs', timeoutMs: 10000, statusMessage: '模型变更检测+语义预取', extraArgs: ['--host', 'zcode'], groupKey: 'ups-main' },
    { event: 'PreToolUse', matcher: '^Read$|^Bash$|^Grep$', script: 'read-guard.mjs', timeoutMs: 10000, statusMessage: '超限 Read 改写为语义区间,选不出再拒绝;Grep 补 head_limit', extraArgs: [] },
    { event: 'Stop', matcher: null, script: 'turn-close.mjs', timeoutMs: 15000, statusMessage: '回合末结算+真实模型按回合落账', extraArgs: ['--host', 'zcode'] },
    // 路A Memorix 记忆钩子(与现有钩子并列,不覆盖;--agent claude=ZCode stdin 兼容)
    { event: 'SessionStart', matcher: 'startup|resume', script: 'memorix-hook.mjs', timeoutMs: 15000, statusMessage: 'Memorix 记忆注入(会话开始)', extraArgs: ['--agent', 'claude', '--event', 'SessionStart', '--host', 'zcode'] },
    { event: 'UserPromptSubmit', matcher: null, script: 'memorix-hook.mjs', timeoutMs: 15000, statusMessage: 'Memorix 记忆注入(用户输入)', extraArgs: ['--agent', 'claude', '--event', 'UserPromptSubmit', '--host', 'zcode'] },
    { event: 'PostToolUse', matcher: null, script: 'memorix-hook.mjs', timeoutMs: 8000, statusMessage: 'Memorix 记忆捕获(工具调用)', extraArgs: ['--agent', 'claude', '--event', 'PostToolUse', '--host', 'zcode'] },
    { event: 'Stop', matcher: null, script: 'memorix-hook.mjs', timeoutMs: 8000, statusMessage: 'Memorix 记忆捕获(会话结束)', extraArgs: ['--agent', 'claude', '--event', 'Stop', '--host', 'zcode'] },
  ]),

  /** 每事件最少本模块钩子数(hooksStatus MIN_OURS 真源;值=原手抄表)。 */
  minOurs: { SessionStart: 2, PostToolUse: 3, PostToolUseFailure: 1, UserPromptSubmit: 3, PreToolUse: 1, Stop: 2 },

  /** 用户级转发器文件:zcode 直挂无转发器文件(命令直指 code-index/*.mjs)。 */
  forwarders: { current: [], legacy: [] },
};

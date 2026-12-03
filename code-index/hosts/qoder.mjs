/**
 * hosts/qoder.mjs — Qoder 宿主描述(HostSpec,阶段二 2026-12-04)。
 * hookPlan 数据自 init.mjs rewriteQoderUserHooks 原 prepend 序迁出(引擎按「同事件倒序 prepend」还原,
 * 见 init 引擎侧注释);转发器文件名=USER_FORWARDER_FILES.qoder 原文。
 */
export default {
  id: 'qoder',
  label: 'Qoder',

  /** 钩子计划(prepend 序;timeoutSec 沿用原 qoderCmd 值,script=code-index 目标名或转发器文件名)。 */
  hookPlan: ({ moduleDir }) => ([
    // 用户级转发器(hooks/<file>.mjs 壳,entry 指回 code-index):源生成在 init 的 qoder*Source 族,阶段三再迁
    { event: 'SessionStart', matcher: null, script: 'agent-usage-scan.mjs', timeoutSec: 10, statusMessage: 'Qoder 日志增量记账', forwarder: 'agent-usage-scan.mjs', fwdKind: 'source', fwdFactory: 'qoderAgentUsageScanSource' },
    { event: 'SessionStart', matcher: null, script: 'session-start.mjs', timeoutSec: 420, statusMessage: '索引保鲜检查+预热本地嵌入/精排/决策模型', forwarder: 'session-start.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'auto.mjs', eventName: 'SessionStart' } },
    { event: 'SessionStart', matcher: null, script: 'snapshot-refresh.mjs', timeoutSec: 10, statusMessage: '上游快照保鲜(mtime 快路径)', forwarder: 'snapshot-refresh.mjs', fwdKind: 'passthrough', fwdArgs: { scriptName: 'snapshot-refresh.mjs' } },
    { event: 'UserPromptSubmit', matcher: null, script: 'snapshot-refresh.mjs', timeoutSec: 10, statusMessage: '上游快照保鲜', forwarder: 'snapshot-refresh.mjs', fwdKind: 'passthrough', fwdArgs: { scriptName: 'snapshot-refresh.mjs' } },
    { event: 'UserPromptSubmit', matcher: null, script: 'prompt-guard.mjs', timeoutSec: 10, statusMessage: '模型变更检测', forwarder: 'prompt-guard.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'prompt-guard.mjs', eventName: 'UserPromptSubmit', extraArgs: ['--host', 'qoder'] } },
    { event: 'PostToolUse', matcher: '^Read$|^Bash$', script: 'read-nudge.mjs', timeoutSec: 10, statusMessage: '连续读导航+工具结果记账', forwarder: 'read-nudge.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'read-nudge.mjs', eventName: 'PostToolUse' } },
    { event: 'PostToolUse', matcher: 'Bash|Shell', script: 'commit-refresh.mjs', timeoutSec: 10, statusMessage: '提交后索引保鲜', forwarder: 'commit-refresh.mjs', fwdKind: 'passthrough', fwdArgs: { scriptName: 'commit-refresh.mjs' } },
    // PostToolUseFailure 实测只认字面量工具名(锚定正则不触发)
    { event: 'PostToolUseFailure', matcher: 'Read|Bash', script: 'read-nudge.mjs', timeoutSec: 10, statusMessage: '读取失败导航', forwarder: 'read-nudge.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'read-nudge.mjs', eventName: 'PostToolUseFailure', fwdArgsPostfix: 'PostToolUseFailure' } },
    { event: 'UserPromptSubmit', matcher: null, script: 'prompt-guard.mjs', timeoutSec: 10, statusMessage: '模型变更检测', forwarder: null, fwdKind: 'wrap', fwdArgs: { scriptName: 'prompt-guard.mjs', eventName: 'UserPromptSubmit', extraArgs: ['--host', 'qoder'] } },
    { event: 'PreToolUse', matcher: '^Read$|^Bash$|^Grep$', script: 'read-guard.mjs', timeoutSec: 10, statusMessage: '超限 Read 改写为语义区间,选不出再拒绝;Grep 补 head_limit', forwarder: 'read-guard.mjs', fwdKind: 'readguard' },
    { event: 'Stop', matcher: null, script: 'turn-close.mjs', timeoutSec: 15, statusMessage: '回合末结算+真实模型按回合落账', forwarder: 'turn-close.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'turn-close.mjs', eventName: 'Stop', extraArgs: ['--host', 'qoder'] } },
    // 路A Memorix:每事件独立转发器文件(entry 恒指 memorix-hook.mjs;--agent claude,Qoder stdin 兼容)
    { event: 'SessionStart', matcher: null, script: 'memorix-hook.mjs', timeoutSec: 15, statusMessage: 'Memorix 记忆注入(会话开始)', forwarder: 'memorix-hook-SessionStart.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'memorix-hook.mjs', eventName: 'SessionStart', extraArgs: ['--agent', 'claude', '--event', 'SessionStart', '--host', 'qoder'] } },
    { event: 'UserPromptSubmit', matcher: null, script: 'memorix-hook.mjs', timeoutSec: 15, statusMessage: 'Memorix 记忆注入(用户输入)', forwarder: 'memorix-hook-UserPromptSubmit.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'memorix-hook.mjs', eventName: 'UserPromptSubmit', extraArgs: ['--agent', 'claude', '--event', 'UserPromptSubmit', '--host', 'qoder'] } },
    { event: 'PostToolUse', matcher: null, script: 'memorix-hook.mjs', timeoutSec: 8, statusMessage: 'Memorix 记忆捕获(工具调用)', forwarder: 'memorix-hook-PostToolUse.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'memorix-hook.mjs', eventName: 'PostToolUse', extraArgs: ['--agent', 'claude', '--event', 'PostToolUse', '--host', 'qoder'] } },
    { event: 'Stop', matcher: null, script: 'memorix-hook.mjs', timeoutSec: 8, statusMessage: 'Memorix 记忆捕获(会话结束)', forwarder: 'memorix-hook-Stop.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'memorix-hook.mjs', eventName: 'Stop', extraArgs: ['--agent', 'claude', '--event', 'Stop', '--host', 'qoder'] } },
  ]),

  /** 每事件最少钩子数(hooksStatus MIN_OURS 真源)。 */
  minOurs: { SessionStart: 4, UserPromptSubmit: 3, PostToolUse: 3, PostToolUseFailure: 1, PreToolUse: 1, Stop: 2 },

  /** 用户级转发器文件(=原 USER_FORWARDER_FILES.qoder;legacy=旧输出统计钩子)。 */
  forwarders: {
    current: ['session-start.mjs', 'snapshot-refresh.mjs', 'prompt-guard.mjs', 'commit-refresh.mjs', 'read-guard.mjs', 'read-nudge.mjs', 'agent-usage-scan.mjs', 'turn-close.mjs',
      'memorix-hook-SessionStart.mjs', 'memorix-hook-UserPromptSubmit.mjs', 'memorix-hook-PostToolUse.mjs', 'memorix-hook-Stop.mjs'],
    legacy: ['output-savings.mjs'],
  },
};

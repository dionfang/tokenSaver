/**
 * hosts/cursor.mjs — Cursor 宿主描述(HostSpec,阶段二 2026-12-04)。
 * hookPlan 数据自 init.mjs rewriteCursorUserHooks 迁出;Memorix 事件名单单源
 * CURSOR_MEMORIX_EVENTS(memorix-cursor-hook.mjs)由计划消费,不在本表复制。
 */
import { CURSOR_MEMORIX_EVENTS } from '../memorix-cursor-hook.mjs';

export default {
  id: 'cursor',
  label: 'Cursor',

  /** 钩子计划(写入序=cfg.hooks[ev] 数组内 our 条目的目标顺序;timeout 秒)。
   *  postToolUseFailure 不在计划内:原 init 对该事件只挂 read-nudge 失败导航一条,由下方
   *  failureNudge 字段表达(引擎单独写,不进 hookPlan);EXPECTED_EVENTS 派生时合并进事件集。 */
  hookPlan: ({ hooksDir }) => ([
    { event: 'sessionStart', script: 'warm-code-index.mjs', timeoutSec: 600, statusMessage: '会话启动预热' },
    { event: 'beforeSubmitPrompt', script: 'prompt-guard.mjs', timeoutSec: 10, statusMessage: '模型变更检测' },
    { event: 'preToolUse', script: 'read-guard.mjs', matcher: 'Read', timeoutSec: 10, statusMessage: 'Read 门控' },
    { event: 'preToolUse', script: 'read-guard.mjs', matcher: 'Grep', timeoutSec: 10, statusMessage: 'Grep 门控' },
    { event: 'beforeShellExecution', script: 'read-guard.mjs', matcher: null, timeoutSec: 10, statusMessage: 'Shell 门控' },
    { event: 'postToolUse', script: 'read-nudge.mjs', matcher: 'Read|Bash', timeoutSec: 10, statusMessage: '连续读导航' },
    { event: 'postToolUse', script: 'commit-refresh.mjs', matcher: 'Bash', timeoutSec: 10, statusMessage: '提交后索引保鲜' },
    { event: 'afterAgentResponse', script: 'agent-usage.mjs', matcher: null, timeoutSec: 10, statusMessage: '回复记账' },
    // Memorix 单转发器(事件名单单源 CURSOR_MEMORIX_EVENTS,不挂 stop/preCompact——见 memorix-cursor-hook.mjs 文件头)
    ...CURSOR_MEMORIX_EVENTS.map((ev) => ({ event: ev, script: 'memorix-hook-cursor.mjs', matcher: null, timeoutSec: 'memorix', statusMessage: `Memorix ${ev}` })),
    // 回合结算(stop)与压缩边界(preCompact):各挂一个同进程转发器;stop 不返回 followup_message
    { event: 'stop', script: 'cursor-turn-close.mjs', matcher: null, timeoutSec: 10, statusMessage: '回合末结算' },
    { event: 'preCompact', script: 'cursor-compact.mjs', matcher: null, timeoutSec: 10, statusMessage: '压缩边界记录' },
  ]),

  /** postToolUseFailure 专用(原 init 单独 failHook):read-nudge 失败导航,不在 hookPlan 主表。 */
  failureNudge: { event: 'postToolUseFailure', script: 'read-nudge.mjs', matcher: null, timeoutSec: 10, statusMessage: '读取失败导航' },

  /** 每事件最少钩子数(hooksStatus MIN_OURS 真源;值=原手抄表)。 */
  minOurs: { sessionStart: 2, beforeSubmitPrompt: 2, preToolUse: 2, beforeShellExecution: 2, postToolUse: 2, postToolUseFailure: 1, afterAgentResponse: 2, afterFileEdit: 1, afterMCPExecution: 1 },

  /** 用户级转发器文件(=原 USER_FORWARDER_FILES.cursor)。 */
  forwarders: {
    current: ['warm-code-index.mjs', 'prompt-guard.mjs', 'read-guard.mjs', 'read-nudge.mjs', 'commit-refresh.mjs', 'agent-usage.mjs',
      'memorix-hook-cursor.mjs', 'cursor-turn-close.mjs', 'cursor-compact.mjs'],
    legacy: ['output-savings.mjs', 'memorix-hook-sessionStart.mjs', 'memorix-hook-beforeSubmitPrompt.mjs', 'memorix-hook-afterFileEdit.mjs', 'memorix-hook-beforeShellExecution.mjs', 'memorix-hook-stop.mjs'],
  },

  /** auto 档动态模型路由:不支持(2026-11-28 用户裁定)。Cursor 的模型清单不满足「写入工具内自定义模型清单 →
   *  本地代理透传」准入判据,不做 auto 虚拟条目导入,其 auto 灯恒灰(不支持);只保留输入端节约/记账与
   *  memorix 跨会话记忆。supported:false ⇒ 不进 ROUTING_HOST_IDS(快照引擎与 auto 灯自动跳过)。 */
  routing: { supported: false },
};

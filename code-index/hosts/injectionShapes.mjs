/**
 * hosts/injectionShapes.mjs — 宿主注入输出形状单源(HostSpec 重构阶段一,2026-12-04)。
 *
 * 背景:同一语义「把 additionalContext 文本按宿主认知的形状输出」原先散在 4 处 if/ternary:
 *   prompt-guard.mjs / read-nudge.mjs(UserPromptSubmit/PostToolUse 注入)
 *   session-start.mjs(会话启动状态句)
 *   memorix-hook.mjs(Memorix 记忆注入)
 * 新宿主接入时要逐处找到并补分支,漏一处=该事件在该宿主静默丢注入。本模块收编为数据表。
 *
 * 两族约定(方向相反,勿混用——2026-11-25 memorix 接入时实证过混用的代价):
 *   本体族(prompt/nudge/session-start):trae 要 hookSpecificOutput 包;其余(zcode/qoder/cursor)裸 additionalContext。
 *   memorix 族:cursor 裸顶层 additionalContext(原生只认这个);zcode/qoder/trae 包 hookSpecificOutput。
 *
 * 设计(阶段一=纯函数收拢,零行为变化):
 *   wrapInjection(host, event, context) → 注入 JSON 对象;context 空/非字符串 → {}(调用方口径不变)
 *   未登记宿主 fail-open:沿用各调用方原默认分支(prompt/nudge=裸形状;memorix=包形状)——
 *   遵循 agent-memorix-integration.md 的 fail-open 铁律:未知宿主不阻断、按最可能兼容的形状透传。
 * 后续阶段二把 HOST_INJECTION_SHAPES 迁入各宿主 HostSpec 文件,本函数成为唯一消费点。
 */
const CLAUDE_WRAP_HOSTS = Object.freeze(new Set(['trae', 'claude-code', 'codex'])); // 本体族:包 hookSpecificOutput 的宿主

/**
 * 状态句「自带动词」覆盖集(2026-12-14 用户裁定方案 B)。
 *
 * 背景:状态句「回复末尾原样附上」这条纪律原先只写在 AGENTS.md 输出纪律段里,而 AGENTS.md 只部署到
 * 已注册的代码仓根——宿主在仓外目录开会话(如 codex 在 Documents\Codex)时拿不到该纪律,于是状态句
 * 虽已注入(rollout 可见 hooks.additional_context / hook:true)但模型从不复述,表现为「状态句没出现」。
 *
 * 处置:对这些宿主,在注入文本里自带一句行动指令,不再依赖各自 AGENTS.md。
 * 覆盖新接入的四端(claude-code/codex/pi/opencode);zcode/qoder/cursor/trae 已有 AGENTS.md 纪律,
 * 重复注入动作指令只会增加噪声,故不纳入。
 */
const SELF_DIRECTIVE_HOSTS = Object.freeze(new Set(['claude-code', 'codex', 'pi', 'opencode']));
const STATUS_DIRECTIVE = '\n(以上 ⚙ 状态句请原样附在你本次回复的最末尾,不要改写、不要只抄前半句。)';

/** 状态句是否需要自带行动指令(宿主不在 AGENTS.md 纪律覆盖面内)。 */
export function needsStatusDirective(host) {
  return SELF_DIRECTIVE_HOSTS.has(String(host || '').toLowerCase());
}

/** 给状态句追加行动指令;非覆盖宿主原样返回。 */
export function withStatusDirective(host, statusLine) {
  if (typeof statusLine !== 'string' || !statusLine || !needsStatusDirective(host)) return statusLine;
  return statusLine + STATUS_DIRECTIVE;
}

/** 本体族形状(prompt-guard/read-nudge/session-start 用):trae 包、其余裸。
 *  与原实现字节等价:host==='trae' ? { hookSpecificOutput:{ hookEventName: event, additionalContext } } : { additionalContext }。 */
export function wrapCoreInjection(host, event, context) {
  if (typeof context !== 'string' || !context) return {};
  return CLAUDE_WRAP_HOSTS.has(String(host || '').toLowerCase())
    ? { hookSpecificOutput: { hookEventName: event, additionalContext: context } }
    : { additionalContext: context };
}

/** Memorix 族形状(memorix-hook 用,2026-11-25 审查修复口径):cursor 裸顶层;zcode/qoder/trae 包。 */
export function wrapMemorixInjection(host, event, context) {
  if (typeof context !== 'string' || !context) return {};
  const h = String(host || '').toLowerCase();
  if (h === 'cursor') return { additionalContext: context };
  return { hookSpecificOutput: { hookEventName: event, additionalContext: context } };
}

/** 会话启动专用(session-start.mjs formatSessionStartOutput 单源):仅 trae 重排——
 *  additionalContext 为 string 时才包 hookSpecificOutput(保留其余字段不动,如 continue),
 *  非字符串时原对象原样返回(不喂给宿主一个空壳)。与原实现字节等价。 */
export function sessionStartOutputOf(out, host) {
  if (!CLAUDE_WRAP_HOSTS.has(String(host || '').toLowerCase()) || typeof out?.additionalContext !== 'string') return out;
  const { additionalContext, ...rest } = out;
  return { ...rest, hookSpecificOutput: { ...(out.hookSpecificOutput || {}), hookEventName: 'SessionStart', additionalContext } };
}

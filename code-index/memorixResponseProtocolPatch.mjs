#!/usr/bin/env node
/**
 * memorixResponseProtocolPatch.mjs —— 给裁剪版 Memorix CLI 的 memory LLM 增加 Responses (/responses) 协议。
 *
 * 背景(2026-11-30 用户需求):蒸馏 LLM 配置除 openai(/chat/completions)、anthropic(/v1/messages) 外,
 * 还要支持 response 协议(OpenAI Responses API,POST {base}/responses)。vendor dist 的 callLLM 调度只有
 * anthropic 分支 + openai 回退两条路径,provider="response" 会落到 callOpenAICompatible → 发
 * /chat/completions,协议不符。
 *
 * 修复:
 *   1) 注入 tsCallResponse / tsCallResponseWithTools(在 callLLM 定义前,同作用域可访问 currentConfig /
 *      readResponseText / readResponseJson / LLM_CALL_TIMEOUT_MS);
 *   2) callLLM 调度加 response 分支 → tsCallResponse(返回 {content});
 *   3) callLLMWithTools 调度加 response 分支 → tsCallResponseWithTools(返回 {content, toolCalls})。
 * 请求/响应对齐 OpenAI Responses API:body 用 input/instructions/tools,解析 data.output 的 message/function_call 项。
 * base_url 只填前缀(去尾斜杠后拼 /responses),与 anthropic 补丁同口径——不做「用户已填 /responses」的兼容剥离。
 * -- 幂等:已打过 changed=false;计数守卫:锚点/两个分支各须恰好 1 处,缺/多 fail-loud 不改文件。
 */
import fs from 'node:fs';

function count(hay, needle) {
  if (!needle) return 0;
  return hay.split(needle).length - 1;
}

/** 注入锚点:callLLM 定义(恰好 1 处)。必须含前面的 async,否则注入会把 async 孤立在注入块之前,
 *  ESM 严格模式下 ASI 会把 async 当成独立标识符 → 运行时 ReferenceError: async is not defined
 *  (node --check 查不出,因为语法合法)。 */
export const CALL_LLM_ANCHOR = 'async function callLLM(systemPrompt, userMessage, signal) {';

/** callLLM 调度分支(旧,anthropic + openai 回退)。 */
export const CALL_LLM_BRANCH_OLD = `  if (currentConfig.provider === "anthropic") {
    return callAnthropic(systemPrompt, userMessage, signal);
  }
  return callOpenAICompatible(systemPrompt, userMessage, signal);`;
/** callLLM 调度分支(新,加 response)。 */
export const CALL_LLM_BRANCH_NEW = `  if (currentConfig.provider === "anthropic") {
    return callAnthropic(systemPrompt, userMessage, signal);
  }
  if (currentConfig.provider === "response") {
    return tsCallResponse(systemPrompt, userMessage, signal);
  }
  return callOpenAICompatible(systemPrompt, userMessage, signal);`;

/** callLLMWithTools 调度分支(旧)。 */
export const CALL_LLM_TOOLS_BRANCH_OLD = `  if (currentConfig.provider === "anthropic") {
    return callAnthropicWithTools(messages, tools, signal);
  }
  return callOpenAIWithTools(messages, tools, signal);`;
/** callLLMWithTools 调度分支(新,加 response)。 */
export const CALL_LLM_TOOLS_BRANCH_NEW = `  if (currentConfig.provider === "anthropic") {
    return callAnthropicWithTools(messages, tools, signal);
  }
  if (currentConfig.provider === "response") {
    return tsCallResponseWithTools(messages, tools, signal);
  }
  return callOpenAIWithTools(messages, tools, signal);`;

/** 注入的 response 实现(无模板字符串/反插值,避免补丁文件自身转义冲突;全部字符串拼接)。 */
export const RESPONSE_INJECT = `// --- TokenSaver response 协议补丁(2026-11-30):memory LLM 支持 Responses (/responses) ---
function tsExtractResponseText(data) {
  if (data && typeof data.output_text === "string") return data.output_text;
  const out = data && Array.isArray(data.output) ? data.output : [];
  const parts = [];
  for (const item of out) {
    if (item && item.type === "message" && Array.isArray(item.content)) {
      for (const c of item.content) if (c && c.type === "output_text" && typeof c.text === "string") parts.push(c.text);
    }
  }
  return parts.join("");
}
async function tsCallResponse(systemPrompt, userMessage, signal) {
  const config2 = currentConfig;
  const base = String(config2.baseUrl || "").replace(/\\/+$/, "");
  const url2 = base + "/responses";
  const fetchSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(LLM_CALL_TIMEOUT_MS)]) : AbortSignal.timeout(LLM_CALL_TIMEOUT_MS);
  const body = { model: config2.model, input: userMessage, temperature: 0.1, max_output_tokens: 1024 };
  if (systemPrompt) body.instructions = systemPrompt;
  const response = await fetch(url2, { signal: fetchSignal, method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + config2.apiKey }, body: JSON.stringify(body) });
  if (!response.ok) {
    const err = await readResponseText(response, signal, 64 * 1024).catch(() => "unknown error");
    throw new Error("LLM API error (" + response.status + "): " + err);
  }
  const data = await readResponseJson(response, signal);
  return { content: tsExtractResponseText(data) };
}
async function tsCallResponseWithTools(messages, tools, signal) {
  const config2 = currentConfig;
  const base = String(config2.baseUrl || "").replace(/\\/+$/, "");
  const url2 = base + "/responses";
  const input = [];
  let instructions = "";
  for (const msg of messages) {
    if (msg.role === "system") { instructions = msg.content || ""; continue; }
    if (msg.role === "user") { input.push({ type: "message", role: "user", content: [{ type: "input_text", text: msg.content }] }); continue; }
    if (msg.role === "assistant") {
      if (msg.content) input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: msg.content }] });
      if (Array.isArray(msg.toolCalls)) for (const tc of msg.toolCalls) input.push({ type: "function_call", call_id: tc.id, name: tc.name, arguments: tc.arguments });
      continue;
    }
    if (msg.role === "tool") { input.push({ type: "function_call_output", call_id: msg.toolCallId, output: msg.content }); continue; }
  }
  const body = { model: config2.model, input, temperature: 0.3, max_output_tokens: 2048 };
  if (instructions) body.instructions = instructions;
  if (tools && tools.length) body.tools = tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters }));
  const fetchSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(LLM_CALL_TIMEOUT_MS)]) : AbortSignal.timeout(LLM_CALL_TIMEOUT_MS);
  const response = await fetch(url2, { signal: fetchSignal, method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + config2.apiKey }, body: JSON.stringify(body) });
  if (!response.ok) {
    const err = await readResponseText(response, signal, 64 * 1024).catch(() => "unknown error");
    throw new Error("LLM tool-call API error (" + response.status + "): " + err);
  }
  const data = await readResponseJson(response, signal);
  const out = data && Array.isArray(data.output) ? data.output : [];
  const parts = [];
  const toolCalls = [];
  for (const item of out) {
    if (item && item.type === "message" && Array.isArray(item.content)) {
      for (const c of item.content) if (c && c.type === "output_text" && typeof c.text === "string") parts.push(c.text);
    } else if (item && item.type === "function_call") {
      toolCalls.push({ id: item.call_id, name: item.name, arguments: item.arguments });
    }
  }
  return { content: parts.join(""), toolCalls };
}
`;

/** 给一份 memorix dist/cli/index.js 打 response 协议补丁。
 *  返回 {ok, changed, reason?}。已打过→changed=false;缺文件/计数不符→ok=false 不改文件。 */
export function patchMemorixResponseProtocol(cliPath) {
  if (!cliPath || !fs.existsSync(cliPath)) return { ok: false, reason: 'missing', changed: false };
  const src = fs.readFileSync(cliPath, 'utf8');
  // 幂等:两个分支都已加 response 调用 → 已打
  if (src.includes('return tsCallResponse(systemPrompt, userMessage, signal)')
    && src.includes('return tsCallResponseWithTools(messages, tools, signal)')) {
    return { ok: true, changed: false };
  }
  // 异常:tsCallResponse 已存在但分支不全(半打)→ 拒绝,人工核查
  if (src.includes('tsCallResponse')) {
    return { ok: false, reason: 'partial: tsCallResponse 已存在但分支不全,需人工核查 dist', changed: false };
  }
  if (count(src, CALL_LLM_ANCHOR) !== 1) {
    return { ok: false, reason: `anchor-miss: callLLM 定义锚点出现 ${count(src, CALL_LLM_ANCHOR)} 次(期望 1),上游结构可能已变`, changed: false };
  }
  if (count(src, CALL_LLM_BRANCH_OLD) !== 1) {
    return { ok: false, reason: `callLLM-branch-miss: 旧分支出现 ${count(src, CALL_LLM_BRANCH_OLD)} 次(期望 1)`, changed: false };
  }
  if (count(src, CALL_LLM_TOOLS_BRANCH_OLD) !== 1) {
    return { ok: false, reason: `callLLMWithTools-branch-miss: 旧分支出现 ${count(src, CALL_LLM_TOOLS_BRANCH_OLD)} 次(期望 1)`, changed: false };
  }
  let next = src;
  next = next.replace(CALL_LLM_ANCHOR, RESPONSE_INJECT + CALL_LLM_ANCHOR);
  next = next.replace(CALL_LLM_BRANCH_OLD, CALL_LLM_BRANCH_NEW);
  next = next.replace(CALL_LLM_TOOLS_BRANCH_OLD, CALL_LLM_TOOLS_BRANCH_NEW);
  fs.writeFileSync(cliPath, next);
  return { ok: true, changed: true };
}

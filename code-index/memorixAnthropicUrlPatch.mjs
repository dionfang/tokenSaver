#!/usr/bin/env node
/**
 * memorixAnthropicUrlPatch.mjs —— 给裁剪版 Memorix CLI 修 anthropic 端点拼接。
 *
 * 根因(2026-11-30 实弹):上游 callAnthropic / callAnthropicWithTools / callAnthropicWithToolsStream
 * 三处都用 `url = ${baseUrl}/messages`,只拼 /messages;而标准 Anthropic 兼容端点
 * (千帆 https://qianfan.baidubce.com/anthropic/tokenplan/personal、DeepSeek https://api.deepseek.com/anthropic 等)
 * 实际路径是 {baseUrl}/v1/messages。openai 侧 callOpenAICompatible 已正确拼 /chat/completions 并做尾斜杠归一化,
 * anthropic 侧漏了 /v1,导致用户填纯 base_url 后蒸馏请求 404(命中 .../personal/messages)。
 *
 * 修复:三处统一把 `${config2.baseUrl}/messages` 换成去尾斜杠后拼 `/v1/messages`,
 * 与 openai 的 normalizeOpenAICompatibleBaseUrl 同口径(trim 去尾斜杠)。
 * 蒸馏实际走 callAnthropicWithToolsStream(流式+tools),修后命中 /v1/messages → 200。
 * -- 幂等:已打过 changed=false;stage/init 重装会重打。计数守卫:原文必须恰好 3 处,缺/多都 fail-loud。
 */
import fs from 'node:fs';

/** 旧拼接(上游 1.10.x 三处 anthropic 调用完全同形)。 */
export const ANTH_URL_OLD = '${config2.baseUrl}/messages';
/** 新拼接:去尾斜杠 + /v1/messages(与 openai normalizeOpenAICompatibleBaseUrl 去尾斜杠同口径)。 */
export const ANTH_URL_NEW = '${config2.baseUrl.replace(/\\/+$/, "")}/v1/messages';

function count(hay, needle) {
  if (!needle) return 0;
  return hay.split(needle).length - 1;
}

/** 给一份 memorix dist/cli/index.js 打 anthropic URL 补丁。
 *  返回 {ok, changed, reason?}。已打过→changed=false;缺文件/计数不符→ok=false 不改文件。 */
export function patchMemorixAnthropicUrl(cliPath) {
  if (!cliPath || !fs.existsSync(cliPath)) return { ok: false, reason: 'missing', changed: false };
  const src = fs.readFileSync(cliPath, 'utf8');
  const oldCount = count(src, ANTH_URL_OLD);
  const newCount = count(src, ANTH_URL_NEW);
  // 已全部打新(理想态 3 新 0 旧;容错:只要旧为 0 就算已打)
  if (oldCount === 0) {
    if (newCount >= 1) return { ok: true, changed: false };
    return { ok: false, reason: 'pattern-miss: 既无旧拼接也无新拼接,上游可能改了变量名/结构', changed: false };
  }
  // 仍有旧:必须恰好 3 处(callAnthropic / callAnthropicWithTools / callAnthropicWithToolsStream),多/少都说明上游漂移
  if (oldCount !== 3) {
    return { ok: false, reason: `count-mismatch: 旧拼接出现 ${oldCount} 次(期望 3),上游结构可能已变`, changed: false };
  }
  const next = src.split(ANTH_URL_OLD).join(ANTH_URL_NEW);
  fs.writeFileSync(cliPath, next);
  return { ok: true, changed: true };
}

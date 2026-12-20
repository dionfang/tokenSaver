// ---------- 四档模型分级(2026-11-02 用户定档;2026-11-06 v4 品牌三档+轻量降档,全配置面;v4.1 调档) ----------
// 2026-12-19 拆为叶子模块:modelRoute.mjs 与 tierClassify.mjs 都需要这一组原语(难度定档 P1 用 tierOfModel
// 判「具名高端品牌模型」⇒ modelRoute→classify→tierClassify 成环)。逐字迁移,行为零变化;modelRoute.mjs 重导出
// 既有导出面不变。依赖单向:modelTiers ← modelRoute / tierClassify / classify(经 tierClassify)。
// v4 定档(2026-11-06 用户定档):模型名 → 档位 = **品牌三档默认表 + 轻量后缀降一档**,表与后缀全部进
// data/code-index.config.json 的 modelRouting.modelTiers / lightSuffixes,可按需改:
//   品牌三档:normal=deepseek/glm/qwen/minimax(默认 R2)/ mid=kimi/grok/gemini(默认 R3)/ high=claude/gpt(默认 R4)
//   (v4.1 2026-11-06 用户调整:grok 从未入表、gemini 从 high 移入 mid,high 只剩 claude/gpt);
//   未识别品牌按 normal(R2)兜底;品牌识别用 brandOf(k\d 前缀=kimi、别名收敛、连写子串兜底)。
//   轻量后缀(flash/preview/coding/code/coder/turbo/mini/air/nano/event/haiku/luna/lite/base/sol/sonnet;sol/sonnet v4.1 补,
//   code/coder 2026-11-06 再补——K2.7-Code 这类编码款按轻量款降档):命中即在默认档上**降一档**(R1 封底);
//   flash 恒 R1(最便宜日常主力价带,品牌 flash 也截在此档)。
//   pro/max 不再特殊:普通品牌 pro/max 留 R2、中档品牌全家 R3、高档品牌全家 R4——档位语义与品牌等级一一对应。
//   例:gemini-2.5-pro=R3、claude-3-5-sonnet=R4−1=R3、Kimi-K2.7-Code=R3−1=R2、K2.8-Preview=R3−1=R2、qwen-turbo=R2−1=R1。
const DEFAULT_LIGHT_SUFFIXES = ['flash', 'preview', 'coding', 'code', 'coder', 'turbo', 'mini', 'air', 'nano', 'event', 'haiku', 'luna', 'lite', 'base', 'sol', 'sonnet'];
export { DEFAULT_LIGHT_SUFFIXES };
export const TIER_RANK = { R1: 1, R2: 2, R3: 3, R4: 4 };
export const TIER_ORDER_DESC = ['R4', 'R3', 'R2', 'R1']; // 降档方向
const TIER_BY_RANK = { 1: 'R1', 2: 'R2', 3: 'R3', 4: 'R4' };

/** 配置里的品牌三档表 → {品牌:档基数} 扁平序(normal/mid/high);非法键忽略、大小写收敛。 */
export function normalizeModelTiers(modelTiers = null) {
  const raw = modelTiers && typeof modelTiers === 'object' && !Array.isArray(modelTiers) ? modelTiers : null;
  const order = {};
  for (const grade of ['normal', 'mid', 'high']) {
    const list = raw && Array.isArray(raw[grade]) ? raw[grade] : null;
    for (const b of list || []) {
      const name = String(b || '').trim().toLowerCase();
      if (name) order[name] = grade;
    }
  }
  return order;
}

/** 品牌三档默认表(2026-11-06 v4 用户定档;v4.1 grok/gemini 移入 mid):未识别品牌按 normal。 */
export const DEFAULT_MODEL_TIERS = {
  normal: ['deepseek', 'glm', 'qwen', 'minimax'],
  mid: ['kimi', 'grok', 'gemini'],
  high: ['claude', 'gpt'],
};
const GRADE_BASE = { normal: 'R2', mid: 'R3', high: 'R4' };

/**
 * 本地量化模型名特征判定(2026-12-19 用户令:本地部署的量化模型统一归类为 R1 轻量档)。
 * 按非字母数字切 token 后小写等值匹配,命中任一类即命中(不要求同时命中):
 *   ① 参数量标记:35b / 27b / 14b / 8b / 7b / 0.6b / 1.5b,Moe 激活参数 a3b / a22b —— `^(?:a)?\d+(?:\.\d+)?b$`;
 *   ② 量化格式标记:
 *      - llama.cpp / Ollama GGUF:q2_k / q4_k_m / q4_k_xl / q8_0(切词后为 q2/q4/q8)/ iq4_xs / q4f16(ONNX 合并 token);
 *      - AWQ / GPTQ:awq / gptq / int4 / int8 / 4bit / 8bit / nf4;
 *      - FP8 / FP4:fp8 / fp4;EXL2:exl2;GGUF 文件名后缀:gguf;bitsandbytes:bnb;W4A16/W8A8;
 *      - 分词后 `q4`/`q8` 等已足够覆盖 q4_k_m/q4_0/q8_0 等组合写法。
 * 边界说明:纯函数只认名字(不依赖 baseUrl)——tierOfModel 同时被链派生/下拉/账本 servedTier 共用,
 * 按端点判会让账本与链口径不一致;远端托管但名字带这些 token 的模型(如 7B 蒸馏款)同样按 R1 处理。
 * 反例(不命中):glm-5.4、qwen3.8-max、deepseek-v4-pro、MiniMax-M3(无尺寸/量化 token);
 * Ollama 无标签 `:latest` 或纯 `qwen3:14b` 命中 14b(参数量) 可识别,但若模型名完全无 token 则无法按名判定。
 */
const SIZE_TOKEN_RE = /^(?:a)?\d+(?:\.\d+)?b$/;
const QUANT_TOKEN_RE = /^(?:i?q[0-9]+(?:f\d+)?|awq|gptq|int[248]|[248]bit|nf4|fp[48]|exl2|gguf|bnb|w4a16|w8a8)$/;
export function isLocalQuantModelName(modelId) {
  const tokens = String(modelId || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return tokens.some((t) => SIZE_TOKEN_RE.test(t) || QUANT_TOKEN_RE.test(t));
}

/** 模型 id → 四档(R1/R2/R3/R4)。v4:品牌默认档,轻量后缀降一档,flash 恒 R1;
 *  2026-12-19 增:本地量化模型名(参数量/量化格式 token)统一归 R1。纯函数可测。
 *  非法入参(表为 null/数组、后缀非数组)在函数内回落默认表——解构默认值只兜 undefined,兜不住显式 null。 */
export function tierOfModel(modelId, { modelTiers = DEFAULT_MODEL_TIERS, lightSuffixes = DEFAULT_LIGHT_SUFFIXES } = {}) {
  const id = String(modelId || '');
  const tokens = id.split(/[^A-Za-z0-9]+/).filter(Boolean).map((t) => t.toLowerCase());
  // flash 恒 R1(2026-11-06 v3.1 口径保留:最便宜日常主力价带,品牌 flash 也截在此档)
  if (tokens.includes('flash')) return 'R1';
  // 本地量化模型统一归 R1(2026-12-19 用户令;参数量/量化格式 token 命中即归轻量档,不参与品牌三档降档)
  if (isLocalQuantModelName(id)) return 'R1';
  const mt = modelTiers && typeof modelTiers === 'object' && !Array.isArray(modelTiers) ? modelTiers : DEFAULT_MODEL_TIERS;
  const ls = Array.isArray(lightSuffixes) ? lightSuffixes.map((t) => String(t).toLowerCase()) : DEFAULT_LIGHT_SUFFIXES;
  const grade = normalizeModelTiers(mt)[brandOf(id)] || 'normal'; // 未识别品牌=normal
  const rank = TIER_RANK[GRADE_BASE[grade]] - (tokens.some((t) => ls.includes(t)) ? 1 : 0);
  return TIER_BY_RANK[Math.max(1, Math.min(4, rank))];
}

// ---------- 品牌优先序(2026-11-03 用户需求:config 定义品牌调用顺序,只排"档内谁先被调",不改档位归属) ----------
export const DEFAULT_BRAND_PRIORITY = ['glm', 'deepseek', 'qwen', 'minimax', 'kimi', 'grok', 'claude', 'gpt', 'gemini'];
// 品牌别名收敛:公司名/历史名 → 用户优先序里的规范品牌名(与 PREMIUM_BRAND_RE 同义)
const BRAND_ALIAS = { moonshot: 'kimi', openai: 'gpt', chatgpt: 'gpt', anthropic: 'claude', xai: 'grok' };
const BRAND_TOKENS = ['glm', 'minimax', 'deepseek', 'qwen', 'kimi', 'grok', 'claude', 'gpt', 'gemini', 'moonshot', 'openai', 'chatgpt', 'anthropic', 'xai'];

/** 模型 id → 规范品牌名(小写);k\d 前缀=kimi;别名收敛;token 精确优先,连写(qwen3.8/glm-5.3)走子串兜底;无匹配 null。纯函数可测。 */
export function brandOf(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (/^k\d/.test(id)) return 'kimi'; // k3.1-pro → kimi
  const tokens = id.split(/[^a-z0-9]+/).filter(Boolean);
  for (const t of tokens) {
    if (BRAND_ALIAS[t]) return BRAND_ALIAS[t];
    if (BRAND_TOKENS.includes(t)) return t;
  }
  for (const b of BRAND_TOKENS) if (id.includes(b)) return BRAND_ALIAS[b] || b; // qwen3.8-max/chatglm 等连写
  return null;
}

/** 模型引用名 → 规范品牌名(品牌名/别名收敛;前缀/家族名不是品牌)。modelRoute.brandNameOf 迁移至此。 */
export function canonicalBrandName(name) {
  const t = String(name || '').trim().toLowerCase();
  if (BRAND_ALIAS[t]) return BRAND_ALIAS[t];
  return DEFAULT_BRAND_PRIORITY.includes(t) ? t : null;
}
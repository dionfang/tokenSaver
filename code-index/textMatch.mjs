/**
 * 文本匹配叶子模块(2026-12-19 自 classify.mjs 下沉,逐字迁移,行为零变化):
 *   stripCitations(引用剥离)/ hitsOf(否定感知命中)/ negatedBefore(紧邻前缀否定判定)——
 * L1 语义分类(classify.mjs)与难度定档(tierClassify.mjs)共用的信号匹配口径。
 * 下沉原因(2026-12-19 用户裁定:语义分类以词法难度定档为准):classify.mjs 需要 import tierClassify.classifyDifficulty
 * 做难度档对齐,而 tierClassify 原先 import classify 的 hitsOf/stripCitations ⇒ 成环。共用的文本原语放叶子后依赖单向:
 * classify → tierClassify → textMatch。classify.mjs 仍 re-export stripCitations/hitsOf,既有导入方零改动。
 * 纯函数,不 import 任何本仓模块。
 */

// ---------- 否定过滤:紧邻前缀是否定 ⇒ 该命中不作数 ----------

/** 中文否定:单字 不/没/未/无(不收"别/非"——"区别/级别"这类同字结尾的普通词会误伤)+
 *  紧邻否定 无需/先不/暂不/不再/不要/没有/不需/不用/不必/不需要(2026-11-03 补:原实现漏判"不要X/没有X/
 *  不需要X"——窗口≤3字锚尾,双字否定以第二字结尾,旧正则只认以否定字结尾的形态)。 */
const NEG_ZH_RE = /(?:无需|先不|暂不|不再|不要|没有|不需|不用|不必|不需要|[不没未无])$/;
/** 英文否定要求词边界(防 cannot 的 not 子串误匹配)。 */
const NEG_EN_RE = /(?:^|\s)(?:don'?t|do not|no need|without|avoid|never|not)\s*$/i;

/** 命中位置紧前方(≤3 字中文窗 / ≤14 字符英文窗)是否为否定前缀。 */
function negatedBefore(lowText, idx) {
  if (NEG_ZH_RE.test(lowText.slice(Math.max(0, idx - 3), idx))) return true;
  return NEG_EN_RE.test(lowText.slice(Math.max(0, idx - 14), idx));
}

/** 否定感知命中:每个词只计首次出现;紧邻否定前缀的命中丢弃("没报错"不再是报错)。
 *  导出给 tierClassify 复用(难度定档与 L1 同口径,防"不要重构"误升档花钱)。 */
export function hitsOf(low, words) {
  const out = [];
  for (const w of words) {
    const i = low.indexOf(String(w).toLowerCase());
    if (i < 0) continue;
    if (negatedBefore(low, i)) continue;
    if (!out.includes(w)) out.push(w);
  }
  return out;
}

/**
 * 引用内容不参与路由信号匹配(#9 引用误触发防线)。
 * 实测复现:澄清式提问里引用了含"重构/迁移/批量"字样的他人文本,被误判 T4 并进入代理改写路径。
 * 只剥成对符号(代码围栏/行内码/中文引号/ASCII 双引号),不剥单引号——英文缩写 don't/it's 会跨词误删。
 */
export function stripCitations(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g, ' ');
}

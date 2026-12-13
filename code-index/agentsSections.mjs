/**
 * agentsSections.mjs — AGENTS.md 注入段的写入/剥离纯函数单源(2026-12-04 单仓退订清理;
 * 2026-12-13 增 memorix 指引段,写入函数 applyGuidance 与剥函数同仓单源)。
 *
 * 背景:init.mjs wireAgents 写入三段(<!-- code-index --> 检索纪律 + <!-- memorix-guidance --> 使用指引
 * + <!-- output-diet --> 输出纪律,恒文末);uninit.mjs 全局卸载时剥除。此前剥函数只在 uninit,init 的 --set-roots 移除 root 时无法复用
 * (init 不能 import uninit——uninit 已 import init,反向会成环),被删 root 的纪律段残留原地。
 * 本模块把三段剥离 + 单文件还原从 uninit 抽出为纯函数单源:uninit 转发导出(消费方零改动),
 * init 在 --set-roots 移除名单时调用,实现「单仓退订清理」。
 *
 * 剥离语义与 uninit 原实现逐行一致(含 S3-F1/P2-15 两个边界修复),本文件只搬运不改行为。
 * stripDietSection 需读 output-diet.md 模板(精确块匹配优先)——模板路径由调用方注入,
 * 本模块不依赖 init/uninit/config(纯叶子模块,可被两侧安全 import)。
 */
import fs from 'node:fs';
import path from 'node:path';

const PONYTAIL_MARK = '<!-- ponytail -->';

/** 剥掉纪律段:<!-- code-index --> 标记锚(与 init wireAgents 同构:标题文字可变——
 *  旧版锚定固定标题「## 代码检索纪律」,用户改过标题且未被新版 init 重写的旧部署会剥不掉残留),
 *  至下一个注入段标记或任意层级标题。
 *  S3-F1(2026-11-14 夜审,与已修 P2-15 同族):段后既无标记也无标题时,旧逻辑吞到文末,
 *  连段后无标题的用户纯文本一起删。收窄:段体以编号条目行结尾——尾部非编号行保留不删;
 *  段内无编号行(未知形态)维持旧行为(无法判定边界,保守不动)。 */
export function stripDisciplineSection(content) {
  const sectionRe = /<!-- code-index[^>]*-->[^\r\n]*\r?\n[^\r\n]*[\s\S]*?(?=\r?\n<!-- (?:code-index|ponytail|output-diet|memorix-guidance)[^>]* -->|\r?\n#{2,6} |$)/;
  const m = content.match(sectionRe);
  if (!m) return null;
  let cut = m[0];
  const rest = content.slice(m.index + m[0].length);
  const bounded = /\r?\n<!-- (?:code-index|ponytail|output-diet|memorix-guidance)[^>]* -->|\r?\n#{2,6} /.test('\n' + rest);
  if (!bounded) {
    const lines = cut.split(/\r?\n/);
    let last = -1;
    lines.forEach((l, i) => { if (/^\d+\.\s/.test(l)) last = i; });
    if (last >= 0 && last < lines.length - 1) cut = lines.slice(0, last + 1).join('\n');
  }
  return content.slice(0, m.index) + content.slice(m.index + cut.length);
}

/** 剥掉输出纪律段:优先按 init 写入的精确模板块移除(段后用户内容保留);
 *  模板被改过无法识别时,退化路径切到段后的下一个二级标题(段后用户内容保留),
 *  仅当段后无任何二级标题才切到文末(2026-11-10 二次审计 P2-15:旧退化路径 slice(0,idx) 会
 *  连纪律段之后的用户内容一起删掉,与 stripPonytailSection 同类问题同修)。 */
export function stripDietSection(content, dietTemplatePath) {
  const m = content.match(/<!-- output-diet[^>]* -->/);
  if (!m) return { content, changed: false };
  const idx = m.index;
  let body = '';
  try {
    body = fs.readFileSync(dietTemplatePath, 'utf8').trim();
  } catch { /* 模板不在,走退化路径 */ }
  if (body) {
    const block = `${m[0]}\n${body}\n`;
    const bIdx = content.indexOf(block);
    if (bIdx >= 0) return { content: content.slice(0, bIdx) + content.slice(bIdx + block.length), changed: true };
  }
  const nextHeading = content.indexOf('\n## ', idx + m[0].length);
  const end = nextHeading >= 0 ? nextHeading + 1 : content.length;
  return { content: content.slice(0, idx) + content.slice(end), changed: true };
}

/** 剥掉 ponytail 段(2026-11-03:模板文件已删,不再按精确块匹配):
 *  按写入形态切——标记 + 固定标题起,到下一个二级以上标题或文末,段后用户内容保留;
 *  形态不符(标记存在但找不到该标题)才退化为从标记切到文末(无法区分模板与段后内容)。
 *  旧实现的文件缺失退化路径会误删段后用户内容,此处一并修掉。 */
export function stripPonytailSection(content) {
  const idx = content.indexOf(PONYTAIL_MARK);
  if (idx < 0) return { content, changed: false };
  const headingStart = content.indexOf('## Ponytail 模式', idx);
  if (headingStart < 0) return { content: content.slice(0, idx), changed: true };
  const headingEnd = content.indexOf('\n', headingStart);
  const after = headingEnd >= 0 ? content.slice(headingEnd + 1) : '';
  const m = after.match(/\r?\n#{2,6} /);
  const end = m ? headingEnd + 1 + m.index : content.length;
  return { content: content.slice(0, idx) + content.slice(end), changed: true };
}

/** guidance 段边界:标记行+标题行(标题文字可变,锚是标记)起,到下一个注入段标记/任意层级标题/文末。
 *  与 stripDisciplineSection 同构;段体以编号条目行结尾,无界时尾部非编号行保留(S3-F1 同族收窄)。 */
const GUIDANCE_SECTION_RE = /<!-- memorix-guidance[^>]*-->[^\r\n]*\r?\n[^\r\n]*[\s\S]*?(?=\r?\n<!-- (?:code-index|ponytail|output-diet|memorix-guidance)[^>]* -->|\r?\n#{2,6} |$)/;

/** 剥掉 memorix 使用指引段(2026-12-13 P0):按标记锚切,段后用户内容保留。 */
export function stripGuidanceSection(content) {
  const m = content.match(GUIDANCE_SECTION_RE);
  if (!m) return { content, changed: false };
  let cut = m[0];
  const rest = content.slice(m.index + m[0].length);
  const bounded = /\r?\n<!-- (?:code-index|ponytail|output-diet|memorix-guidance)[^>]* -->|\r?\n#{2,6} /.test('\n' + rest);
  if (!bounded) {
    const lines = cut.split(/\r?\n/);
    let last = -1;
    lines.forEach((l, i) => { if (/^\d+\.\s/.test(l)) last = i; });
    if (last >= 0 && last < lines.length - 1) cut = lines.slice(0, last + 1).join('\n');
  }
  return { content: content.slice(0, m.index) + content.slice(m.index + cut.length), changed: true };
}

/** 纯函数:插入/替换 memorix 指引段(init wireAgents 消费)。位置恒在 output-diet 段之前
 *  (diet 是文末段且 ruleDriftCheck 以 diet 标记→EOF 为规则段,guidance 不得落在其后);
 *  无 diet 段时追加文末。已有 guidance 段原位替换,历史双段自愈(首段换新,余段剥除)。 */
export function applyGuidance(content, block) {
  if (GUIDANCE_SECTION_RE.test(content)) {
    let seen = false;
    return content.replace(new RegExp(GUIDANCE_SECTION_RE.source, 'g'), (m) => {
      if (seen) return '';
      seen = true;
      return block;
    });
  }
  const dietIdx = content.search(/<!-- output-diet[^>]* -->/);
  if (dietIdx >= 0) {
    const head = content.slice(0, dietIdx).replace(/\s+$/, '');
    return (head ? head + '\n\n' : '') + block + '\n' + content.slice(dietIdx);
  }
  const head = content.replace(/\s+$/, '');
  return (head ? head + '\n\n' : '') + block;
}

const rmLocal = (p) => { try { fs.rmSync(p, { force: true }); } catch { /* 尽力删 */ } };

/**
 * 还原单个 AGENTS.md(剥除四段注入,保留用户内容)。返回:
 *   absent(无文件) / no-injection(无注入内容) / clean(剥离并保留原文) / deleted(只剩注入内容,整删)
 * opts.dietTemplatePath:output-diet.md 模板路径(精确块匹配用;缺省走退化路径)。
 * opts.rm:删除文件函数(默认 fs.rmSync force;单测可注入替身)。
 */
export function stripAgentsFile(agentsPath, opts = {}) {
  if (!fs.existsSync(agentsPath)) return 'absent';
  const orig = fs.readFileSync(agentsPath, 'utf8');
  let content = orig;
  const stripped = stripDisciplineSection(content);
  if (stripped !== null) content = stripped;
  const guidance = stripGuidanceSection(content);
  content = guidance.content;
  const diet = stripDietSection(content, opts.dietTemplatePath);
  content = diet.content;
  const pony = stripPonytailSection(content);
  content = pony.content;
  if (!pony.changed && !diet.changed && !guidance.changed && stripped === null) return 'no-injection';
  content = content.replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').trimEnd();
  if (!content.trim()) {
    (opts.rm || rmLocal)(agentsPath);
    return 'deleted';
  }
  if (content !== orig) fs.writeFileSync(agentsPath, content.endsWith('\n') ? content : content + '\n');
  return 'clean';
}

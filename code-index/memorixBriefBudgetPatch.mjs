#!/usr/bin/env node
/**
 * memorixBriefBudgetPatch.mjs —— 放宽 Memorix 简报 token 预算(2026-12-14)。
 *
 * 根因(实弹 1.13.0 dist/cli/index.js):project_context / SessionStart 简报的预算在
 * buildTaskWorkset 里硬编码钳制 `Math.max(96, Math.min(Math.floor(input.maxTokens ?? 180), 320))`,
 * MCP 工具 inputSchema 未暴露预算参数(只有 task/taskId/refresh/format/agent/limit,limit 限制的是
 * 检索源数量),调用方想传大预算也传不进去。实测 full 简报 180 tokens 预算用掉 176,中文记忆每条
 * ~90 tokens,3 条即爆,token-budget 把记忆段砍到 0~2 条——简报的记忆投递名存实亡,全靠每轮召回
 * (memorixRecall)扛。
 *
 * 修复(dist/ 下全部 .js bundle 逐个扫,只改含锚点的文件,1.13.0 实测 4 份命中:
 * cli/index.js、cli/hook-runtime.js、index.js、sdk.js):
 *  1) 默认预算 `input.maxTokens ?? 180` → `?? 480`(中文记忆 5 条余量);
 *  2) 硬上限钳制 `… ?? 180), 320)` → `… ?? 480), 1200)`(预算放宽后钳位同步放宽)。
 * 两处同函数同表达式,按整串锚替换,不落单独数字(避免误伤别处 180/320)。
 * renderTaskWorksetPrompt 的 `input.budget?.maxTokens ?? 180` 是同一链路的渲染段默认值,
 * 调用方 buildTaskWorkset 恒传 budget.maxTokens,该默认值实际不可达;一并不改为同值,保持一致。
 *
 * 幂等:已打 changed=false。计数守卫:每份命中的 bundle 两处锚各恰好 1 处,已打形态(480/1200)也算命中;
 * 含 180 锚但计数对不上、或含钳制语法但既无旧也无新 → fail-loud,一个文件都不写。
 * ⚠️ 上游文本一变(改字段名、改默认值、把钳制改写成别的形状)就 fail-loud,需人工对锚点后放行——有意为之。
 * stage/init 重装会重打。
 */
import fs from 'node:fs';
import path from 'node:path';

/** buildTaskWorkset 的预算钳制原文(1.13.0;两处数字同串,整串替换防误伤)。 */
export const CLAMP_OLD = 'Math.max(96, Math.min(Math.floor(input.maxTokens ?? 180), 320))';
/** 打后:默认 480、硬上限 1200。 */
export const CLAMP_NEW = 'Math.max(96, Math.min(Math.floor(input.maxTokens ?? 480), 1200))';
/** renderTaskWorksetPrompt 的渲染段默认值(同链路,一并对齐)。 */
export const RENDER_OLD = 'input.budget?.maxTokens ?? 180';
export const RENDER_NEW = 'input.budget?.maxTokens ?? 480';

function count(hay, needle) {
  if (!needle) return 0;
  return hay.split(needle).length - 1;
}

/** 单个文件的预算变换。返回 {seen, src?} 或 {fail}。 */
export function budgetSource(src, label) {
  const nClampOld = count(src, CLAMP_OLD);
  const nClampNew = count(src, CLAMP_NEW);
  const nRenderOld = count(src, RENDER_OLD);
  const nRenderNew = count(src, RENDER_NEW);
  if (nClampOld === 0 && nClampNew === 0 && nRenderOld === 0 && nRenderNew === 0) return { seen: false };
  // 已打:两锚均只剩新形态
  if (nClampOld === 0 && nRenderOld === 0) {
    if (nClampNew > 1 || nRenderNew > 1) return { fail: `brief-budget-done-count:${label}:${nClampNew}/${nRenderNew}` };
    return { seen: true };
  }
  // 未打:两处各恰好 1(同 bundle 同链路,缺一即漂移)
  if (nClampOld !== 1 || nRenderOld !== 1) {
    return { fail: `brief-budget-count:${label}:clamp=${nClampOld},render=${nRenderOld}` };
  }
  if (nClampNew || nRenderNew) return { fail: `brief-budget-mixed:${label}` };
  return {
    seen: true,
    src: src.replace(CLAMP_OLD, CLAMP_NEW).replace(RENDER_OLD, RENDER_NEW),
  };
}

/** 给 Memorix 包打简报预算补丁:扫描 dist/ 下全部 .js(1.13.0 同构 bundle 4 份命中:
 *  cli/index.js、cli/hook-runtime.js、index.js、sdk.js),只改含锚点的文件。
 *  返回 {ok, changed, files?, reason?};任何一处对不上原文都不写文件。 */
export function patchMemorixBriefBudget(cliPath) {
  if (!cliPath || !fs.existsSync(cliPath)) return { ok: false, reason: 'missing', changed: false };
  const distDir = path.dirname(path.dirname(cliPath));
  const targets = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) targets.push(p);
    }
  };
  walk(distDir);

  const next = [];
  let seen = 0;
  for (const file of targets) {
    const src = fs.readFileSync(file, 'utf8');
    const label = path.relative(distDir, file).split(path.sep).join('/');
    const r = budgetSource(src, label);
    if (r.fail) return { ok: false, reason: r.fail, changed: false };
    if (r.seen) seen++;
    if (r.src && r.src !== src) next.push([file, r.src]);
  }
  if (seen === 0) {
    return { ok: false, reason: 'brief-budget-pattern-miss: dist 下没有任何 bundle 命中简报预算锚(上游原文已变)', changed: false };
  }
  if (next.length === 0) return { ok: true, changed: false };
  for (const [file, src] of next) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, src);
    fs.renameSync(tmp, file);
  }
  return { ok: true, changed: true, files: next.map(([f]) => path.relative(distDir, f).split(path.sep).join('/')) };
}

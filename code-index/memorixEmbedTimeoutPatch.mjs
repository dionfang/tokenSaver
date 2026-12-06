#!/usr/bin/env node
/**
 * memorixEmbedTimeoutPatch.mjs —— 修 Memorix 1.10.5 嵌入批超时回归(2026-12-05)。
 *
 * 根因(实弹 vendor 1.10.5):1.10.4 的 APIEmbeddingProvider.embedBatch 调 fetchWithRetry 时显式传
 * `{ timeoutMs: 6e4, ...options }`;1.10.5 改为透传调用方 options,而 batchGenerateEmbeddings →
 * provider.embedBatch(texts) 不传 options → 落 fetchWithRetry 闭包默认 1e4(10s)。本地 Ollama
 * 单请求串行慢推理(RX 6600 ~900 token/s),1200~1400 token 的观察批耗时 >10s → 客户端 abort,
 * Ollama 记 cancel task,每 1-4 分钟白占队列 10s,向量缓存写入失败降级词法。
 *
 * 修复(1.10.5 dist 下 7 份同构 bundle 全部扫描:cli/index.js、vector-backfill-runner.js、
 * maintenance-runner.js(实际批处理进程)、media-audio/video-runner.js、index.js、sdk.js):
 *  1) fetchWithRetry 默认 1e4 → 6e4(恢复 1.10.4 语义),上限 6e4 → 3e5(大批次余量);
 *  2) embedBatch 的 processChunk 显式传按批预算 timeoutMs = max(6e4, 条数 × 8e3),
 *     按条数线性放宽,避免一刀切。
 *
 * 幂等:已打 changed=false;1.10.4 安全形态(默认 6e4 + batch 显式 timeoutMs: 6e4)直接跳过。
 * 计数守卫:两个变换点各须恰 1 处;既无旧也无新 → fail-loud 不改文件。stage/init 重装会重打。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 1.10.5 闭包默认超时(10s)。 */
export const DEFAULT_OLD = '? Math.max(100, Math.min(Math.floor(options.timeoutMs), 6e4)) : 1e4;';
/** 修复后:默认 60s、上限 300s。 */
export const DEFAULT_NEW = '? Math.max(100, Math.min(Math.floor(options.timeoutMs), 3e5)) : 6e4;';
/** 1.10.4 安全形态:默认已是 60s,无需改。 */
export const DEFAULT_104 = '? Math.max(100, Math.min(Math.floor(options.timeoutMs), 6e4)) : 6e4;';
/** 1.10.4 embedBatch 已显式传 60s,可安全跳过。 */
const SAFE_BATCH_104 = '{ timeoutMs: 6e4, ...options }';

const BATCH_HEAD = '          try {\n            const response = await fetchWithRetry(\n              `${this.config.baseUrl}/embeddings`,\n              this.config.apiKey,\n              body,\n';
/** 1.10.5:批调用裸传 options(undefined → 闭包默认 10s)。 */
export const BATCH_OLD = BATCH_HEAD + '              options\n            );';
/** 修复后:按批条数线性给预算(单条 8s 余量,下限 60s;上限由 DEFAULT_NEW 的 3e5 钳住)。 */
export const BATCH_NEW = BATCH_HEAD + '              { timeoutMs: Math.max(6e4, chunkTexts.length * 8e3), ...options }\n            );';

function count(hay, needle) {
  if (!needle) return 0;
  return hay.split(needle).length - 1;
}

/** 对单个 dist 文件计算补丁结果。返回 {src} 或 {fail}。 */
function patchSource(src, label) {
  // 已修 / 1.10.4 安全形态:无需动
  if (src.includes(DEFAULT_NEW) && src.includes(BATCH_NEW)) return { src };
  if (src.includes(DEFAULT_104) && src.includes(SAFE_BATCH_104)) return { src };
  const dOld = count(src, DEFAULT_OLD);
  const dNew = count(src, DEFAULT_NEW);
  const bOld = count(src, BATCH_OLD);
  const bNew = count(src, BATCH_NEW);
  if (dOld === 0 && dNew === 0) {
    // 两处锚点都缺席 → 无嵌入代码的无关 dist 文件(纯 CLI 命令等)放过;
    // 只剩 batch 锚点 → 默认值锚点漂移,fail-loud
    if (bOld === 0 && bNew === 0) return { src };
    return { fail: `default-pattern-miss:${label}` };
  }
  if (dOld > 1) return { fail: `default-count:${label}` };
  if (bOld === 0 && bNew === 0) return { fail: `batch-pattern-miss:${label}` };
  if (bOld > 1) return { fail: `batch-count:${label}` };
  let next = src;
  if (dOld === 1) next = next.replace(DEFAULT_OLD, DEFAULT_NEW);
  if (bOld === 1) next = next.replace(BATCH_OLD, BATCH_NEW);
  return { src: next };
}

/** 给 Memorix 包打嵌入超时补丁:扫描 dist/ 下全部 .js(1.10.5 同构 bundle 有 7 份:
 *  cli/index.js、vector-backfill-runner.js、maintenance-runner.js(实际批处理进程)、
 *  media-audio-runner.js、media-video-runner.js、index.js、sdk.js),只改含锚点的文件。
 *  返回 {ok, changed, files?, reason?};任何一处对不上原文都不写文件。 */
export function patchMemorixEmbedTimeout(cliPath) {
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
  for (const file of targets) {
    const src = fs.readFileSync(file, 'utf8');
    const label = path.relative(distDir, file).split(path.sep).join('/');
    const r = patchSource(src, label);
    if (r.fail) return { ok: false, reason: r.fail, changed: false };
    if (r.src !== src) next.push([file, r.src]);
  }
  if (next.length === 0) return { ok: true, changed: false };
  for (const [file, src] of next) fs.writeFileSync(file, src);
  return { ok: true, changed: true, files: next.map(([f]) => path.relative(distDir, f).split(path.sep).join('/')) };
}

/**
 * codexPool.mjs — Codex 模型目录(catalog)的单源(2026-12-16 用户裁定:独立池退役)。
 *
 * 沿革:2026-12-15 B 案曾让 Codex 走独立池(data/routing/codex-pool.json,首装从 ZCode 播种);
 * 2026-12-16 共享模型清单落地后,该独立池**退役**——Codex 与其它 auto 宿主共用同一份
 * proxy-upstreams.json 共享清单,不再有自有池文件。本模块只剩一件事:
 *   data/routing/codex-catalog.json — Codex 原生 catalog schema,代理端点 /apps/codex/models 供数(模型下拉)
 *
 * catalog 的模型清单从**共享快照**里按 openai-responses 协议筛出(Codex 入站恒 responses 协议,
 * auto 段只调度同协议池;下拉里出现的模型必须都是可路由的——与快照条目同一合法性谓词)。
 * catalog 条目以本机 `codex debug models` 导出的真实条目为模板(codex-catalog-template.json,
 * 含 base_instructions 等长字段,不可手写),只改 slug/display_name/priority/visibility。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.mjs'; // 快照缺省路径(调用方不传时的兜底)

const AUTO_SLUG = 'auto';

/** 池条目合法性(readProviders 与 catalog 共用同一谓词:下拉里出现的模型必须都是可路由的)。 */
export function validPoolProvider(p) {
  return !!p && typeof p === 'object' && typeof p.baseUrl === 'string' && /^https?:\/\/[^/]/i.test(p.baseUrl)
    && (Array.isArray(p.models) ? p.models : []).some((m) => typeof m === 'string' && m.trim());
}

/** 共享快照里的供应商 → Codex 下拉可用模型(openai-responses 协议筛;快照侧协议字段=protocols 数组)。
 *  快照缺失/无 responses 供应商 ⇒ 返回空数组(catalog 只剩 auto 置顶项,不虚构模型)。 */
export function codexCatalogModels(snap) {
  const models = [];
  for (const p of Object.values(snap?.providers || {})) {
    if (!validPoolProvider(p)) continue;
    // 协议筛:快照条目的 protocols 数组含 openai-responses 才进下拉(空数组=未知,与 auto 池筛选同口径不兜底)。
    const protos = Array.isArray(p.protocols) ? p.protocols.map(String) : [];
    if (!protos.includes('openai-responses')) continue;
    for (const m of p.models || []) if (typeof m === 'string' && m.trim() && !m.trim().toLowerCase().startsWith('auto')) models.push(m);
  }
  return models;
}

/**
 * 由共享快照生成 catalog(Codex 原生 schema)。模板=本机 `codex debug models` 导出的真实条目;模板缺失 ⇒
 * 返回 {ok:false}(不写半成品:Codex 对 schema 极严,少字段整表解码失败)。auto 条目排首位(下拉置顶)。
 * 条目字段只改 slug/display_name/description/priority/visibility;context_window 等沿用模板。
 */
export function syncCodexCatalog({ dataDir = DATA_DIR, templateFile = null, snapFile = null, writeFile = fs.writeFileSync } = {}) {
  const tplFile = templateFile || path.join(dataDir, 'routing', 'codex-catalog-template.json');
  const snapF = snapFile || path.join(dataDir, 'routing', 'proxy-upstreams.json');
  const outFile = path.join(dataDir, 'routing', 'codex-catalog.json');
  let tpl, snap;
  try { tpl = JSON.parse(fs.readFileSync(tplFile, 'utf8')); snap = JSON.parse(fs.readFileSync(snapF, 'utf8')); } catch { return { ok: false, note: '模板或共享快照不可读' }; }
  const base = (tpl.models || []).find((m) => m.visibility === 'list') || (tpl.models || [])[0];
  if (!base) return { ok: false, note: '模板无模型条目' };
  const slugs = [AUTO_SLUG, ...codexCatalogModels(snap)];
  const models = [...new Set(slugs)].map((slug, i) => ({
    ...base, slug, display_name: slug,
    description: slug === AUTO_SLUG ? 'TokenSaver auto(难度定档→自动换模型)' : 'via TokenSaver shared pool',
    priority: i, visibility: 'list',
  }));
  writeFile(outFile, JSON.stringify({ models }));
  return { ok: true, file: outFile, count: models.length };
}
/**
 * codexPool.mjs — Codex auto 池与模型目录的单源(2026-12-15 用户裁定 B 案)。
 *
 * 背景:Codex 的 ~/.codex/config.toml 只能把自定义网关当「显式选模」用,没有可供 auto 调度的自有池;
 * 用户裁定 Codex 走独立池(不共享 zcode 池)。本模块维护两份 TokenSaver 自有资产:
 *   data/routing/codex-pool.json      — auto 池(供应商/凭据/模型/协议),hosts/codex.mjs readProviders 读它打 host:'codex'
 *   data/routing/codex-catalog.json   — Codex 原生 catalog schema,代理端点 /apps/codex/models 供数(模型下拉)
 *
 * 池的来源(首装播种):ZCode 自定义供应商里协议为 openai-responses 的条目(Codex 入站恒 responses,
 * 同协议锁下只有 responses 池可被调度;anthropic 协议供应商不进 Codex 池,这不是缺陷是协议边界)。
 * 已有池文件不覆盖(用户可手工增删供应商);池文件变更后由 syncCodexCatalog 重生成 catalog。
 * catalog 条目以本机 `codex debug models` 导出的真实条目为模板(codex-catalog-template.json,
 * 含 base_instructions 等长字段,不可手写),只改 slug/display_name/priority/visibility。
 */
import fs from 'node:fs';
import path from 'node:path';

const AUTO_SLUG = 'auto';

/** 池条目合法性(readProviders 与 catalog 共用同一谓词:下拉里出现的模型必须都是可路由的)。 */
export function validPoolProvider(p) {
  return !!p && typeof p === 'object' && typeof p.baseUrl === 'string' && /^https?:\/\/[^/]/i.test(p.baseUrl)
    && (Array.isArray(p.models) ? p.models : []).some((m) => typeof m === 'string' && m.trim());
}

/** ZCode provider_config.json → Codex 池条目(只收 openai-responses 协议;auto 虚拟条目与指向代理的入口不收)。 */
export function codexPoolFromZcode(pc) {
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return [];
  const out = [];
  for (const r of rules) {
    const api = r?.config?.api;
    const base = String(api?.baseUrl || '').trim();
    // 协议标签口径与 ZCode api.type 一致;只有 responses 能被 Codex 的 auto 段调度
    if (!base || /127\.0\.0\.1/.test(base) || (api?.type || api?.protocol) !== 'openai-responses') continue;
    const models = (r.config?.personalModelIds || []).filter((m) => typeof m === 'string' && m.trim() && !String(m).split('×')[0].trim().toLowerCase().startsWith('auto'));
    if (!models.length) continue;
    out.push({
      // 池文件内存原始 id(# 双写转义保留);快照侧由 hosts/codex.mjs readProviders 统一加 codex: 前缀。
      providerId: String(r.providerId || '').replaceAll('#', '##'),
      providerName: r.providerName || r.providerId || '',
      baseUrl: base.replace(/\/+$/, ''),
      apiKey: r.config?.access?.apiKey || '',
      models,
      protocol: 'openai-responses',
    });
  }
  return out;
}

/** 首装播种:池文件缺失才从 ZCode 生成;已有不动。返回 {seeded, file, providers}。 */
export function seedCodexPool({ dataDir, zcodeProviderConfig, writeFile = fs.writeFileSync }) {
  const file = path.join(dataDir, 'routing', 'codex-pool.json');
  if (fs.existsSync(file)) return { seeded: false, file, note: '已有池文件,不覆盖' };
  const providers = codexPoolFromZcode(zcodeProviderConfig);
  writeFile(file, JSON.stringify({ $说明: 'Codex auto 池(TokenSaver 自维护,2026-12-15 B 案)。providers 内条目全部 host:codex,与其它宿主互不混池;改后重跑 init 重生成 catalog。protocol 取值域=ZCode api.type。', providers }, null, 2) + '\n');
  return { seeded: true, file, providers };
}

/**
 * 由池生成 catalog(Codex 原生 schema)。模板=本机 `codex debug models` 导出的真实条目;模板缺失 ⇒
 * 返回 {ok:false}(不写半成品:Codex 对 schema 极严,少字段整表解码失败)。auto 条目排首位(下拉置顶)。
 * 条目字段只改 slug/display_name/description/priority/visibility;context_window 等沿用模板。
 */
export function syncCodexCatalog({ dataDir, templateFile = path.join(dataDir, 'routing', 'codex-catalog-template.json'), writeFile = fs.writeFileSync } = {}) {
  const poolFile = path.join(dataDir, 'routing', 'codex-pool.json');
  const outFile = path.join(dataDir, 'routing', 'codex-catalog.json');
  let tpl, pool;
  try { tpl = JSON.parse(fs.readFileSync(templateFile, 'utf8')); pool = JSON.parse(fs.readFileSync(poolFile, 'utf8')); } catch { return { ok: false, note: '模板或池文件不可读' }; }
  const base = (tpl.models || []).find((m) => m.visibility === 'list') || (tpl.models || [])[0];
  if (!base) return { ok: false, note: '模板无模型条目' };
  const slugs = [AUTO_SLUG, ...(pool.providers || []).filter(validPoolProvider).flatMap((p) => p.models || [])];
  const models = [...new Set(slugs)].map((slug, i) => ({
    ...base, slug, display_name: slug,
    description: slug === AUTO_SLUG ? 'TokenSaver auto(难度定档→自动换模型)' : 'via TokenSaver codex pool',
    priority: i, visibility: 'list',
  }));
  writeFile(outFile, JSON.stringify({ models }));
  return { ok: true, file: outFile, count: models.length };
}

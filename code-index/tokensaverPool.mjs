/**
 * tokensaverPool.mjs — TokenSaver 独立自定义模型源(2026-12-16 用户裁定,共享模型清单重构)。
 *
 * 背景:动态路由模型清单有两个来源,汇入统一的 proxy-upstreams.json:
 *   ① 各 agent 工具同步(snapshotUpstreams 按 ROUTING_HOST_IDS 读各宿主自定义清单,带宿主前缀);
 *   ② TokenSaver 独立配置(本模块):data/routing/tokensaver-providers.json,条目 providerId 加
 *      `tokensaver:` 前缀,host 标签='tokensaver'(仅审计,共享清单后不参与过滤)。
 *  来源 ② 的维护界面(状态面板)2026-12-17 落地:写入语义单源在本模块(maskApiKey/list/upsert/remove),
 *  init.mjs 的 --custom-model-* 旗标只做参数解析与编排(读改写经本模块纯函数),tray 只经 init CLI 消费。
 *
 * 文件格式(providers 数组,与 codex-pool.json 同构):
 *   { "providers": [
 *       { "providerId": "my-gateway", "providerName": "我的网关",
 *         "baseUrl": "https://...", "apiKey": "...",
 *         "models": ["model-a", "model-b"], "protocol": "anthropic" } ] }
 *   protocol 取值域=代理三协议(anthropic / openai / openai-responses);缺省/未知 ⇒ protocols=[](宽松不筛)。
 *  文件缺失/损坏/空 providers ⇒ 零条目 fail-open,不阻断宿主清单采集。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.mjs';

/** 独立源文件默认路径(快照/刷新/后续面板共用单源)。 */
export const TOKENSAVER_PROVIDERS_FILE = path.join(DATA_DIR, 'routing', 'tokensaver-providers.json');

/** 条目合法性(快照合并与后续面板写入校验共用同一谓词)。 */
export function validTokensaverProvider(p) {
  return !!p && typeof p === 'object' && typeof p.baseUrl === 'string' && /^https?:\/\/[^/]/i.test(p.baseUrl)
    && (Array.isArray(p.models) ? p.models : []).some((m) => typeof m === 'string' && m.trim());
}

/**
 * 读独立源文件 → 统一供应商条目(providerId 加 tokensaver: 前缀,`#` 双写转义与 pi/opencode 同规则)。
 * @param {{file?: string, readJson?: (f: string) => any}} opts file 缺省=TOKENSAVER_PROVIDERS_FILE;readJson 注入供测试。
 * @returns {Array<{providerId, providerName, baseUrl, apiKey, models, enabled, protocolHint, modelEnabled}>}
 */
export function readTokensaverProviders({ file = TOKENSAVER_PROVIDERS_FILE, readJson = null } = {}) {
  const read = readJson || ((f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } });
  const j = read(file);
  const providers = [];
  if (!j || typeof j !== 'object' || !Array.isArray(j.providers)) return providers;
  for (const p of j.providers) {
    if (!validTokensaverProvider(p)) continue;
    const models = (Array.isArray(p.models) ? p.models : []).filter((m) => typeof m === 'string' && m.trim());
    providers.push({
      providerId: `tokensaver:${String(p.providerId || '').replaceAll('#', '##')}`,
      providerName: p.providerName || p.providerId || '',
      baseUrl: String(p.baseUrl).replace(/\/+$/, ''),
      apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
      models,
      enabled: p.enabled !== false,
      protocolHint: { protocol: p.protocol },
      modelEnabled: null,
    });
  }
  return providers;
}

/* ── 写入面(2026-12-17 自定义模型页):语义单源在本模块,init.mjs --custom-model-* 只编排 ── */

/** 协议值域(与快照 normalizeProtocols 同口径);init 侧校验引用本常量,不另立清单。 */
export const CUSTOM_MODEL_PROTOCOLS = ['anthropic', 'openai', 'openai-responses'];

/** apiKey 掩码:保留前 4 后 4,中段定长 *;≤8 位全 *;空⇒空。仅展示用,原始 key 永不经本函数外的通道回传渲染层。 */
export function maskApiKey(key) {
  const k = typeof key === 'string' ? key : '';
  if (!k) return '';
  if (k.length <= 8) return '*'.repeat(k.length);
  return `${k.slice(0, 4)}********${k.slice(-4)}`;
}

/** models 归一:数组或换行/逗号分隔字符串 ⇒ 去空白去重数组;空 ⇒ 抛错(谓词同 validTokensaverProvider 的模型面)。 */
export function normalizeCustomModels(models) {
  const list = (Array.isArray(models) ? models : String(models ?? '').split(/[\n,，]/))
    .map((m) => String(m).trim()).filter(Boolean);
  if (!list.length) throw new Error('模型清单不能为空(至少一个模型名)');
  return [...new Set(list)];
}

/**
 * 读原始文件条目表(未加前缀、未掩码的**原样**形态,供 list 掩码后回显与 upsert 保留原 key)。
 * 缺失/损坏/无 providers 数组 ⇒ [] (fail-open,与 readTokensaverProviders 同 philosophy)。
 */
function readRawProviders(file) {
  let j = null;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
  return j && typeof j === 'object' && Array.isArray(j.providers) ? j.providers : [];
}

/** 原子写:tmp+rename;保留文件里 providers 之外的顶层键(前向兼容未来手工加的注记键)。 */
function writeRawProviders(file, providers) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let doc = { providers };
  try {
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (old && typeof old === 'object' && !Array.isArray(old)) doc = { ...old, providers };
  } catch { /* 首写/坏文件:只写 providers */ }
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * 列表(展示形态):每条附 keyMask/hasKey,**不含原始 apiKey**;缺失/损坏 ⇒ []。
 * @param {{file?: string}} opts
 */
export function listTokensaverProviders({ file = TOKENSAVER_PROVIDERS_FILE } = {}) {
  return readRawProviders(file).filter((p) => p && typeof p === 'object').map((p) => ({
    providerId: String(p.providerId ?? ''),
    providerName: String(p.providerName ?? '') || String(p.providerId ?? ''),
    baseUrl: String(p.baseUrl ?? ''),
    protocol: p.protocol == null ? '' : String(p.protocol),
    enabled: p.enabled !== false,
    models: (Array.isArray(p.models) ? p.models : []).filter((m) => typeof m === 'string' && m.trim()).map((m) => String(m).trim()),
    hasKey: typeof p.apiKey === 'string' && !!p.apiKey.trim(),
    keyMask: maskApiKey(typeof p.apiKey === 'string' ? p.apiKey : ''),
  }));
}

/**
 * 新增/覆盖(upsert):providerId 按原始名精确匹配,存在⇒整条替换,不存在⇒追加。
 * entry 形态同文件条目(providerId 必填非空;baseUrl 过 validTokensaverProvider 同谓词;models 经 normalizeCustomModels;
 * protocol 可选但给了就必须 ∈ CUSTOM_MODEL_PROTOCOLS)。apiKey 缺省/空:
 *   - 覆盖已有条目且原条目有 key ⇒ 沿用原 key(keepApiKey 语义,编辑界面「留空不修改」);
 *   - 新增且无 key ⇒ 抛错(无 key 条目进不了可路由池,存了也是死条目)。
 * @returns {{providers: number, providerId: string, keptApiKey: boolean}} 写后总条数
 */
export function upsertTokensaverProvider({ file = TOKENSAVER_PROVIDERS_FILE, entry } = {}) {
  if (!entry || typeof entry !== 'object') throw new Error('条目必须是对象');
  const providerId = String(entry.providerId ?? '').trim();
  if (!providerId) throw new Error('providerId 不能为空');
  const raw = readRawProviders(file);
  const idx = raw.findIndex((p) => p && typeof p === 'object' && String(p.providerId ?? '').trim() === providerId);
  const prev = idx >= 0 ? raw[idx] : null;
  // baseUrl 部分更新合并语义:未提供/空 ⇒ 沿用原条目;新增且无 ⇒ 抛错
  let baseUrl = String(entry.baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!baseUrl) {
    baseUrl = prev && typeof prev.baseUrl === 'string' ? prev.baseUrl.trim().replace(/\/+$/, '') : '';
    if (!baseUrl) throw new Error('baseUrl 不能为空(新增必填,修改可留空沿用原值)');
  }
  if (!/^https?:\/\/[^/]/i.test(baseUrl)) throw new Error(`baseUrl 不合法(须为 http(s) 地址且含主机): ${baseUrl || '(空)'}`);
  const protocol = entry.protocol == null || String(entry.protocol).trim() === '' ? null : String(entry.protocol).trim();
  if (protocol && !CUSTOM_MODEL_PROTOCOLS.includes(protocol)) throw new Error(`protocol 不合法(值域 ${CUSTOM_MODEL_PROTOCOLS.join(' / ')}): ${protocol}`);
  const models = normalizeCustomModels(entry.models);
  const newKey = typeof entry.apiKey === 'string' ? entry.apiKey.trim() : '';
  let apiKey = newKey;
  let keptApiKey = false;
  if (!apiKey) {
    const prevKey = prev && typeof prev.apiKey === 'string' ? prev.apiKey.trim() : '';
    if (prev && prevKey) { apiKey = prevKey; keptApiKey = true; }
    else if (!prev) throw new Error('新增供应商必须填 apiKey(无 key 条目不可路由,不予写入)');
  }
  const out = { providerId, baseUrl, apiKey, models };
  // 部分更新合并语义:providerName/protocol/enabled 未提供 ⇒ 沿用原条目(表单只传改动面);新增时 providerName 回落 providerId
  const name = String(entry.providerName ?? '').trim();
  out.providerName = name || (prev && typeof prev.providerName === 'string' && prev.providerName.trim()) || providerId;
  if (protocol) out.protocol = protocol;
  else if (prev && prev.protocol != null && String(prev.protocol).trim()) out.protocol = String(prev.protocol).trim();
  if (entry.enabled === false) out.enabled = false;
  else if (prev && prev.enabled === false) out.enabled = false;
  if (idx >= 0) raw[idx] = out; else raw.push(out);
  writeRawProviders(file, raw);
  return { providers: raw.length, providerId, keptApiKey };
}

/** 删除:不存在 ⇒ 抛错;成功 ⇒ {providers: 剩余条数}。 */
export function removeTokensaverProvider({ file = TOKENSAVER_PROVIDERS_FILE, providerId } = {}) {
  const id = String(providerId ?? '').trim();
  if (!id) throw new Error('providerId 不能为空');
  const raw = readRawProviders(file);
  const idx = raw.findIndex((p) => p && typeof p === 'object' && String(p.providerId ?? '').trim() === id);
  if (idx < 0) throw new Error(`供应商不存在: ${id}`);
  raw.splice(idx, 1);
  writeRawProviders(file, raw);
  return { providers: raw.length };
}
/**
 * tokensaverPool.mjs — TokenSaver 独立自定义模型源(2026-12-16 用户裁定,共享模型清单重构)。
 *
 * 背景:动态路由模型清单有两个来源,汇入统一的 proxy-upstreams.json:
 *   ① 各 agent 工具同步(snapshotUpstreams 按 ROUTING_HOST_IDS 读各宿主自定义清单,带宿主前缀);
 *   ② TokenSaver 独立配置(本模块):data/routing/tokensaver-providers.json,条目 providerId 加
 *      `tokensaver:` 前缀,host 标签='tokensaver'(仅审计,共享清单后不参与过滤)。
 *  来源 ② 的维护界面(状态面板)后续轮实现;本轮只提供读取逻辑与文件格式约定,用户可手工维护文件。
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
#!/usr/bin/env node
/**
 * 配置与派生定位值真源微 CLI(2026-11-29 铁律整改):托盘侧唯一「读核心配置 + 派生定位值」通道。
 * 输出 roots/modelIn/autoProtocol/models(单源 config.mjs loadConfig)与 currentEmbedModel/vectorsSlug/knnLayerPaths
 * (单源 vectorLayers.mjs)。禁止托盘直读 code-index.config.json、禁止复述模型默认名与 slug/路径算法。
 *   node config-read.mjs   # stdout JSON;纯只读,loadConfig soft 失败时回落默认值,不 exit 非零。
 */
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadConfig, DATA_DIR } from './config.mjs';
import { currentEmbedModel, vectorsSlug, vectorsLayerPaths } from './vectorLayers.mjs';
import { normalizeAutoProtocol } from './virtualProvider.mjs';
import { memorixMemoryLlmConfig } from './memorixLlmConfig.mjs'; // [memory.llm] 只读单源(叶子,2026-12-18)

/** 托盘消费的单源摘要(纯函数,供单测)。 */
export function readConfigSummary() {
  const cfg = loadConfig({ soft: true });
  const embed = currentEmbedModel();
  const p = vectorsLayerPaths(DATA_DIR, embed);
  return {
    roots: Array.isArray(cfg.roots) ? cfg.roots.filter((r) => typeof r === 'string' && r) : [],
    modelIn: cfg.modelIn === 'ollama' ? 'ollama' : 'local',
    // auto 动态路由协议(2026-11-30 V4):归一单源 virtualProvider.normalizeAutoProtocol(responses 别名/
    // 非法值回落 anthropic),面板回显不再直读 config 复述归一逻辑。
    autoProtocol: normalizeAutoProtocol(cfg.autoProtocol) || 'anthropic',
    // memorix 蒸馏 LLM 现有配置(2026-12-18):{provider,model,baseUrl,apiKey:true|false} 或 null——向导切模式回填
    // 记忆蒸馏步用(api_key 只回布尔,不回显密钥本体);无段=null,渲染层 fail-open 空表单。
    memoryLlm: memorixMemoryLlmConfig(),
    models: cfg.models ?? {},
    currentEmbedModel: embed,
    vectorsSlug: vectorsSlug(embed),
    knnLayerPaths: { slug: p.slug, base: p.base.slugFile, local: p.local.slugFile },
  };
}

const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) console.log(JSON.stringify(readConfigSummary(), null, 1));

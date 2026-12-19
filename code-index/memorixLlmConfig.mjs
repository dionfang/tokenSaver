/**
 * ~/.memorix/config.toml [memory.llm] 段只读解析(叶子模块,2026-12-18 从 memorixStatus.mjs 抽出):
 * 供 config-read 摘要(向导切模式回填记忆蒸馏步)与 memorixStatus 快通道(面板配置页回显)共用单源;
 * memorixStatus 依赖 init.mjs 等重模块,config-read 不便整拉,故独立成叶子(两消费方均不 import 本文件的反向依赖)。
 * provider/model/base_url 平铺键极简解析;api_key 不回显(只回 configured: true/false,
 * 不把密钥读进任何渲染层/摘要输出)。读不到/无段 → null。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function memorixMemoryLlmConfig({ home = os.homedir() } = {}) {
  try {
    const text = fs.readFileSync(path.join(home, '.memorix', 'config.toml'), 'utf8');
    const lines = text.split('\n');
    const s = lines.findIndex((l) => l.trim() === '[memory.llm]');
    if (s < 0) return null;
    const out = { provider: null, model: null, baseUrl: null, apiKey: false };
    for (let i = s + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) break;
      const m = /^\s*(provider|model|base_url|api_key)\s*=\s*"([^"]*)"/.exec(lines[i]);
      if (!m) continue;
      if (m[1] === 'provider') out.provider = m[2];
      if (m[1] === 'model') out.model = m[2];
      if (m[1] === 'base_url') out.baseUrl = m[2];
      if (m[1] === 'api_key' && m[2] && m[2] !== 'none') out.apiKey = true;
    }
    return out.provider || out.model || out.baseUrl ? out : null;
  } catch { return null; }
}

/**
 * hosts/opencode.mjs — OpenCode 宿主描述。
 * 模型清单在 ~/.config/opencode/opencode.json 的 provider (V1) / providers (V2)，经 /apps/opencode 透传。
 * 钩子是进程内插件（bridgeKind=opencode）。shell 工具名由 HOST_TOOL_NAME_MAP 映射为 bash。
 * 叶子模块：只 import node 内置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const AUTO_ID = 'tokensaver';
const PACKAGES = {
  provider: { anthropic: '@ai-sdk/anthropic', openai: '@ai-sdk/openai-compatible', 'openai-responses': '@ai-sdk/openai' },
  providers: {
    anthropic: '@opencode/ai/providers/anthropic-compatible',
    openai: '@opencode/ai/providers/openai-compatible',
    'openai-responses': '@opencode/ai/providers/openai-compatible/responses',
  },
};
const PROTOCOLS = new Map([
  ...Object.values(PACKAGES).flatMap((names) => Object.entries(names).map(([tag, pkg]) => [pkg, tag])),
  ['@opencode/ai/providers/anthropic', 'anthropic'],
  ['@opencode/ai/providers/openai/chat', 'openai'],
  ['@opencode/ai/providers/openai', 'openai-responses'],
  ['@opencode/ai/providers/openai/responses', 'openai-responses'],
  ['@opencode/ai/providers/openai-compatible-responses', 'openai-responses'],
]);

function configFile(home) {
  const dir = path.join(home, '.config', 'opencode');
  const json = path.join(dir, 'opencode.json');
  if (fs.existsSync(json)) return json;
  const jsonc = path.join(dir, 'opencode.jsonc');
  if (fs.existsSync(jsonc)) return jsonc;
  return json;
}

/** OpenCode 的 json/jsonc 允许注释和尾逗号。注释里的花括号不能当配置读，否则播种会把用户清单当成损坏。 */
export function parseOpenCodeConfig(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      out += c;
      while (++i < text.length) {
        out += text[i];
        if (text[i] === '\\') { if (++i < text.length) out += text[i]; }
        else if (text[i] === '"') break;
      }
      continue;
    }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      if (i >= text.length) return null;
      i++;
      continue;
    }
    out += c;
  }
  let cleaned = '';
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    if (c === '"') {
      cleaned += c;
      while (++i < out.length) {
        cleaned += out[i];
        if (out[i] === '\\') { if (++i < out.length) cleaned += out[i]; }
        else if (out[i] === '"') break;
      }
      continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    cleaned += c;
  }
  try { return JSON.parse(cleaned); } catch { return null; }
}

function readCfg(file) {
  try { return parseOpenCodeConfig(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const isRecord = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const validCfg = (cfg) => isRecord(cfg) && Object.keys(PACKAGES).every((k) => !Object.hasOwn(cfg, k) || isRecord(cfg[k]));

// 优先原有入口和供应商表；没有表时与 MCP 安装保持一致，保留已有 V1 配置，新装用 V2。
function autoBag(cfg) {
  const existing = Object.keys(PACKAGES).filter((k) => Object.hasOwn(cfg[k] || {}, AUTO_ID));
  if (existing.length > 1) return null;
  if (existing.length) return existing[0];
  if (cfg.providers) return 'providers';
  if (cfg.provider) return 'provider';
  const legacy = !cfg.mcp?.servers && (Object.hasOwn(cfg, 'plugin') || Object.keys(cfg.mcp || {}).length);
  return legacy ? 'provider' : 'providers';
}

function autoEntry(bag, port, tag) {
  // 两代 SDK 均拼 /messages，而代理按 /v1/messages 识别；OpenAI 两协议的版本段留给上游。
  const baseURL = `http://127.0.0.1:${port}/apps/opencode${tag === 'anthropic' ? '/v1' : ''}`;
  const settings = { baseURL, apiKey: 'tokensaver' };
  const pkg = PACKAGES[bag][tag];
  return {
    name: 'TokenSaver',
    ...(bag === 'providers' ? { package: pkg, settings } : { npm: pkg, options: settings }),
    models: { auto: { name: 'auto' } },
  };
}

function ownsAuto(bag, entry, allowLegacy = false) {
  const baseURL = entry?.settings?.baseURL ?? entry?.options?.baseURL;
  if (typeof baseURL !== 'string') return false;
  const match = /^http:\/\/127\.0\.0\.1:(\d+)\/apps\/opencode(\/v1)?$/.exec(baseURL);
  const tag = PROTOCOLS.get(entry?.package ?? entry?.npm);
  if (!match || !tag) return false;
  if (isDeepStrictEqual(entry, autoEntry(bag, match[1], tag))) return true;
  // 初版只写这两种精确形状，不认同名用户条目或用户增补过的配置。
  if (!allowLegacy || bag !== 'providers') return false;
  return isDeepStrictEqual(entry, {
    name: 'TokenSaver', package: match[2] ? PACKAGES.providers.openai : '@opencode/ai/providers/anthropic',
    settings: { baseURL }, models: { auto: { name: 'auto' } },
  });
}

function tagOf(p, m) {
  // 不按 provider ID 猜协议；非白名单包（如 Google/Bedrock）不可落进 Chat 池。
  const pkg = m.package ?? m.provider?.npm ?? p.package ?? p.npm;
  if (pkg != null) return typeof pkg === 'string' && PROTOCOLS.get(pkg.replace(/^aisdk:/, ''));
  const hint = p.protocol ?? p.settings?.protocol ?? p.options?.protocol;
  return typeof hint === 'string' && Object.hasOwn(PACKAGES.providers, hint) ? hint : null;
}

function keyOf(p, m) {
  const direct = m.settings?.apiKey ?? m.options?.apiKey ?? p.settings?.apiKey ?? p.options?.apiKey ?? p.apiKey;
  if (typeof direct === 'string') {
    const ref = /^\{env:(\w+)\}$/.exec(direct);
    if (ref) return process.env[ref[1]] || '';
    return direct.startsWith('{') ? '' : direct;
  }
  const name = Array.isArray(p.env) ? p.env.find((x) => typeof x === 'string' && process.env[x]) : '';
  return name ? process.env[name] : '';
}

function modelsOf(models) {
  if (Array.isArray(models)) return models.map((m) => typeof m === 'string' ? [m, {}] : [m?.model ?? m?.id, m]);
  return isRecord(models) ? Object.entries(models) : [];
}

function enabled(cfg, id) {
  return !(Array.isArray(cfg.disabled_providers) && cfg.disabled_providers.includes(id))
    && (!Array.isArray(cfg.enabled_providers) || cfg.enabled_providers.includes(id));
}

export default {
  id: 'opencode',
  label: 'OpenCode',
  configPathOf: (home) => path.join(home, '.config', 'opencode', 'plugins', 'tokensaver.js'),
  bridgeKind: 'opencode',
  mcpPathOf: (home) => configFile(home),
  mcpKind: 'opencode',
  hookPlan: ({ moduleDir }) => {
    const win = (p) => p.split(path.sep).join('/');
    const cmd = (script, ...args) => `node "${win(path.join(moduleDir || '.', script))}"${args.length ? ' ' + args.join(' ') : ''}`;
    const mx = (ev) => cmd('memorix-hook.mjs', '--agent', 'claude', '--event', ev, '--host', 'opencode');
    const rows = [
      { event: 'chat.message', matcher: '', command: cmd('prompt-guard.mjs', '--host', 'opencode'), timeout: 10 },
      { event: 'chat.message', matcher: '', command: mx('UserPromptSubmit'), timeout: 15 },
      { event: 'chat.message', matcher: '', command: cmd('snapshot-refresh.mjs', '--host', 'opencode'), timeout: 10 },
      { event: 'tool.execute.before', matcher: 'shell|bash|read|grep', command: cmd('read-guard.mjs', '--host', 'opencode'), timeout: 10 },
      { event: 'tool.execute.after', matcher: '', command: mx('PostToolUse'), timeout: 8 },
      { event: 'tool.execute.after', matcher: 'shell|bash|read', command: cmd('read-nudge.mjs', '--host', 'opencode'), timeout: 10 },
      { event: 'tool.execute.after', matcher: 'shell|bash', command: cmd('commit-refresh.mjs'), timeout: 10 },
      { event: 'session.idle', matcher: '', command: cmd('turn-close.mjs', '--host', 'opencode'), timeout: 15 },
      { event: 'session.idle', matcher: '', command: mx('Stop'), timeout: 15 },
      { event: 'session.created', matcher: '', command: cmd('session-start.mjs', '--host', 'opencode'), timeout: 30 },
      { event: 'session.created', matcher: '', command: mx('SessionStart'), timeout: 15 },
    ];
    return rows.map(({ event, matcher, command, timeout }) => ({
      event, matcher, hooks: [{ type: 'command', command, timeout }],
    }));
  },
  minOurs: null,
  forwarders: { current: ['tokensaver.js'], legacy: [] },
  routing: {
    supported: true,
    configExists: ({ home, exists }) => exists(path.join(home, '.config', 'opencode', 'opencode.json')) || exists(path.join(home, '.config', 'opencode', 'opencode.jsonc')),
    readProviders: ({ home }) => {
      const file = configFile(home);
      const j = readCfg(file);
      // V2 与 V1 允许顶层并存，同 ID 新版优先，单个条目不跨版本拼接。
      const bag = validCfg(j) ? { ...j.provider, ...j.providers } : {};
      const providers = [];
      for (const [id, p] of Object.entries(bag)) {
        if (id === AUTO_ID || !isRecord(p) || !enabled(j, id)) continue;
        const groups = new Map();
        for (const [alias, m] of modelsOf(p.models)) {
          if (!isRecord(m) || m.disabled || m.enabled === false || m.status === 'deprecated' || (m.type && m.type !== 'chat')) continue;
          if ((Array.isArray(p.blacklist) && p.blacklist.includes(alias)) || (Array.isArray(p.whitelist) && !p.whitelist.includes(alias))) continue;
          const model = m.modelID ?? m.id ?? alias;
          if (typeof model !== 'string' || !model.trim()) continue;
          const tag = tagOf(p, m);
          const raw = m.settings?.baseURL ?? m.options?.baseURL ?? m.provider?.api ?? p.settings?.baseURL ?? p.options?.baseURL ?? p.api ?? p.baseURL ?? p.baseUrl;
          if (!tag || typeof raw !== 'string' || !/^https?:\/\/[^/]/i.test(raw)) continue;
          try { new URL(raw); } catch { continue; }
          let baseUrl = raw.replace(/\/+$/, '');
          if (tag === 'anthropic') baseUrl = baseUrl.replace(/\/v1$/, '');
          const apiKey = keyOf(p, m);
          const key = JSON.stringify([tag, baseUrl, apiKey]);
          if (!groups.has(key)) groups.set(key, {
            providerId: `opencode:${id.replaceAll('#', '##')}${groups.size ? '#' + groups.size : ''}`,
            providerName: p.name || id, baseUrl, apiKey, models: [],
            enabled: p.enabled !== false && !p.disabled, protocolHint: { protocol: tag }, modelEnabled: null,
          });
          groups.get(key).models.push(model);
        }
        providers.push(...groups.values());
      }
      return { providerOrder: providers.map((e) => e.providerId), providers };
    },
    hasAutoEntry: ({ home, proxyPort }) => {
      const cfg = readCfg(configFile(home));
      const bag = validCfg(cfg) && autoBag(cfg);
      const entry = bag && cfg[bag]?.[AUTO_ID];
      if (!bag || !enabled(cfg, AUTO_ID) || !ownsAuto(bag, entry)) return false;
      if (proxyPort == null) return true;
      const baseURL = entry.settings?.baseURL ?? entry.options?.baseURL;
      const port = /^http:\/\/127\.0\.0\.1:(\d+)\/apps\/opencode(?:\/v1)?$/.exec(baseURL)?.[1];
      return Number(port) === Number(proxyPort);
    },
    protocolTag: (p) => (p === 'openai-completions' ? 'openai' : p),
    seedAuto: ({ home, proxyPort, protocol, writeFile = fs.writeFileSync }) => {
      const dir = path.join(home, '.config', 'opencode');
      if (!fs.existsSync(dir)) return { seeded: false, note: '宿主未装' };
      const file = configFile(home);
      const cfg = fs.existsSync(file) ? readCfg(file) : { $schema: 'https://opencode.ai/config.json' };
      if (!validCfg(cfg)) return { seeded: false, note: 'OpenCode 配置格式异常,不动' };
      const bag = autoBag(cfg);
      if (!bag || !enabled(cfg, AUTO_ID)) return { seeded: false, note: '同名冲突或已禁用,不动' };
      cfg[bag] ??= {};
      const cur = cfg[bag][AUTO_ID];
      if (Object.hasOwn(cfg[bag], AUTO_ID) && !ownsAuto(bag, cur, true)) return { seeded: false, note: '同名用户供应商,不动' };
      const next = autoEntry(bag, proxyPort, Object.hasOwn(PACKAGES[bag], protocol) ? protocol : 'openai');
      if (isDeepStrictEqual(cur, next)) return { seeded: false, note: '已在位' };
      cfg[bag][AUTO_ID] = next;
      if (fs.existsSync(file) && !fs.existsSync(file + '.bak-tokensaver')) fs.copyFileSync(file, file + '.bak-tokensaver', fs.constants.COPYFILE_EXCL);
      writeFile(file, JSON.stringify(cfg, null, 2) + '\n');
      return { seeded: !cur, refreshed: !!cur, note: cur ? '已刷新 tokensaver' : '已播种 tokensaver' };
    },
    removeAuto: ({ home, writeFile = fs.writeFileSync }) => {
      const file = configFile(home);
      const cfg = readCfg(file);
      const bag = validCfg(cfg) && autoBag(cfg);
      if (!bag || !ownsAuto(bag, cfg[bag]?.[AUTO_ID], true)) return { removed: false };
      delete cfg[bag][AUTO_ID];
      writeFile(file, JSON.stringify(cfg, null, 2) + '\n');
      return { removed: true, file };
    },
  },
};

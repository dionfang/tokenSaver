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

// ---------- JSONC 注释保留编辑(20261220, E5 20261214-S3-N2) ----------
// 旧实现 seedAuto/removeAuto 直接 JSON.stringify(cfg) 回写:纯 JSON 文件无碍,但 .jsonc 用户注释、
// 尾逗号与排版会被洗掉(播种→摘除往返不等、注释丢失)。这里做定点文本编辑:只动 tokensaver 成员,
// 其余字节(注释/空白/尾逗号/用户条目)原样保留。解析失败/结构异常时返回 null 由调用方回退旧行为。
function jcSkipWs(text, i) {
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (text[i] === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue; }
    return i;
  }
}
function jcSkipString(text, i) {
  i++;
  while (i < text.length) {
    if (text[i] === '\\') { i += 2; continue; }
    if (text[i] === '"') return i + 1;
    i++;
  }
  return i;
}
function jcSkipValue(text, i) {
  i = jcSkipWs(text, i);
  const c = text[i];
  if (c === '"') return jcSkipString(text, i);
  if (c === '{' || c === '[') {
    const open = c; const close = c === '{' ? '}' : ']';
    let depth = 0;
    while (i < text.length) {
      i = jcSkipWs(text, i);
      if (text[i] === '"') { i = jcSkipString(text, i); continue; }
      if (text[i] === open) depth++;
      else if (text[i] === close) { depth--; if (depth === 0) return i + 1; }
      i++;
    }
    return i;
  }
  let j = i;
  while (j < text.length && !/[,\}\];\s\/]/.test(text[j])) j++;
  return j;
}
/** 扫描 object(从 openIdx='{' 起)的顶层成员;返回 { openIdx, closeIdx, members:[{key,keyStart,valueStart,valueEnd,commaAfter,commaPos}] } 或 null。 */
function jcMembers(text, openIdx) {
  if (text[openIdx] !== '{') return null;
  const members = [];
  let i = openIdx + 1;
  for (;;) {
    i = jcSkipWs(text, i);
    if (i >= text.length) return null;
    if (text[i] === '}') return { openIdx, closeIdx: i, members };
    if (text[i] !== '"') return null;
    const keyStart = i;
    const keyEnd = jcSkipString(text, i);
    let key;
    try { key = JSON.parse(text.slice(keyStart, keyEnd)); } catch { return null; }
    i = jcSkipWs(text, keyEnd);
    if (text[i] !== ':') return null;
    i = jcSkipWs(text, i + 1);
    const valueStart = i;
    const valueEnd = jcSkipValue(text, valueStart);
    i = jcSkipWs(text, valueEnd);
    let commaAfter = false; let commaPos = -1;
    if (text[i] === ',') { commaAfter = true; commaPos = i; i++; }
    members.push({ key, keyStart, valueStart, valueEnd, commaAfter, commaPos });
  }
}
/** 在 raw 文本顶层找 bag 对象的位置。返回 { text, bag } 或 null。 */
function jcLocateBag(raw, bag) {
  if (typeof raw !== 'string') return null;
  const text = raw;
  let i = jcSkipWs(text, 0);
  if (text.charCodeAt(i) === 0xfeff) i = jcSkipWs(text, i + 1);
  if (text[i] !== '{') return null;
  const root = jcMembers(text, i);
  if (!root) return null;
  const m = root.members.find((x) => x.key === bag);
  if (!m) return { text, bag: null };
  if (text[m.valueStart] !== '{') return null;
  return { text, bag: jcMembers(text, m.valueStart) };
}
/** 定点写入/替换 tokensaver 成员(保留注释/排版);返回新文本或 null(无法安全编辑)。 */
export function jsoncUpsertMember(raw, bag, memberKey, valueObj) {
  const loc = jcLocateBag(raw, bag);
  if (!loc) return null;
  const text = loc.text;
  const val = JSON.stringify(valueObj);
  const keyJson = JSON.stringify(memberKey);
  if (!loc.bag) {
    // 没有该 bag 键:回退(结构变化多,交给调用方按旧行为处理)
    return null;
  }
  const b = loc.bag;
  const existing = b.members.find((x) => x.key === memberKey);
  if (existing) return text.slice(0, existing.valueStart) + val + text.slice(existing.valueEnd);
  if (!b.members.length) {
    // 空对象:直接塞在 } 前(原空白原样保留,摘除时删成员文本即复原)
    return text.slice(0, b.closeIdx) + `${keyJson}: ${val}` + text.slice(b.closeIdx);
  }
  const first = b.members[0];
  const nl = text.lastIndexOf('\n', first.keyStart - 1);
  const lineStart = nl + 1;
  const prefix = text.slice(lineStart, first.keyStart);
  if (nl >= 0 && /^[ \t]*$/.test(prefix)) {
    // 成员各自成行:在首个成员所在行之前插入独立一行(尾逗号随行,摘除整行即复原)
    return text.slice(0, lineStart) + `${prefix}${keyJson}: ${val},\n` + text.slice(lineStart);
  }
  // 单行内联对象:插到首个成员前,带 "," + 空格;摘除时连逗号与一个空格一并删
  return text.slice(0, first.keyStart) + `${keyJson}: ${val}, ` + text.slice(first.keyStart);
}
/** 定点摘除 tokensaver 成员;返回新文本或 null(调用方回退)。 */
export function jsoncRemoveMember(raw, bag, memberKey) {
  const loc = jcLocateBag(raw, bag);
  if (!loc || !loc.bag) return null;
  const text = loc.text;
  const m = loc.bag.members.find((x) => x.key === memberKey);
  if (!m) return null;
  let start = m.keyStart; let end = m.commaAfter ? m.commaPos + 1 : m.valueEnd;
  const nl = text.lastIndexOf('\n', m.keyStart - 1);
  const lineStart = nl + 1;
  const prefix = text.slice(lineStart, m.keyStart);
  if (nl >= 0 && /^[ \t]*$/.test(prefix)) {
    // 独立成行:连同行尾换行一起删(seed 插入的是独立行,往返逐字节复原)
    let e = end;
    while (e < text.length && (text[e] === ' ' || text[e] === '\t')) e++;
    if (text[e] === '\r') e++;
    if (text[e] === '\n') e++;
    return text.slice(0, lineStart) + text.slice(e);
  }
  // 内联:连尾逗号+一个空格一起删(与 jsoncUpsertMember 内联插入对称)
  let e = end;
  if (text[e] === ' ') e++;
  return text.slice(0, start) + text.slice(e);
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
      const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      const cfg = raw != null ? parseOpenCodeConfig(raw) : { $schema: 'https://opencode.ai/config.json' };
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
      // 20261220(E5 20261214-S3-N2):.jsonc 用定点文本编辑保留注释/排版/尾逗号;纯 JSON 或结构变化回退 JSON.stringify。
      const jsonc = file.endsWith('.jsonc') && raw != null ? jsoncUpsertMember(raw, bag, AUTO_ID, next) : null;
      writeFile(file, jsonc != null ? jsonc : JSON.stringify(cfg, null, 2) + '\n');
      return { seeded: !cur, refreshed: !!cur, note: cur ? '已刷新 tokensaver' : '已播种 tokensaver' };
    },
    removeAuto: ({ home, writeFile = fs.writeFileSync }) => {
      const file = configFile(home);
      const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      const cfg = raw != null ? parseOpenCodeConfig(raw) : null;
      const bag = validCfg(cfg) && autoBag(cfg);
      if (!bag || !ownsAuto(bag, cfg[bag]?.[AUTO_ID], true)) return { removed: false };
      const jsonc = file.endsWith('.jsonc') && raw != null ? jsoncRemoveMember(raw, bag, AUTO_ID) : null;
      if (jsonc != null) {
        writeFile(file, jsonc);
        return { removed: true, file };
      }
      delete cfg[bag][AUTO_ID];
      writeFile(file, JSON.stringify(cfg, null, 2) + '\n');
      return { removed: true, file };
    },
  },
};

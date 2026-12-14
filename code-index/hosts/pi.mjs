/**
 * hosts/pi.mjs — Pi coding agent 宿主描述。
 * 模型清单是 ~/.pi/agent/models.json（baseUrl、api、apiKey、models），本地可读写，经 /apps/pi 透传。
 * 只快照带 models 且协议落在 anthropic / openai / openai-responses 的 provider；google-generative-ai 跳过。
 * 钩子是进程内扩展（bridgePath），不写 hooks.json。叶子模块：只 import node 内置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const AUTO_ID = 'tokensaver';
const KNOWN = new Set(['anthropic', 'openai', 'openai-responses']);
const API_OF = {
  anthropic: 'anthropic-messages',
  openai: 'openai-completions',
  'openai-responses': 'openai-responses',
};
const TAG_OF = {
  'anthropic-messages': 'anthropic',
  'openai-completions': 'openai',
  openai: 'openai',
  'openai-responses': 'openai-responses',
  anthropic: 'anthropic',
};

function modelsFile(home) {
  return path.join(home, '.pi', 'agent', 'models.json');
}

function protocolTag(api) {
  return typeof api === 'string' ? TAG_OF[api.toLowerCase()] || '' : '';
}

function readCfg(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const isRecord = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const validCfg = (cfg) => isRecord(cfg) && (!Object.hasOwn(cfg, 'providers') || isRecord(cfg.providers));

function autoEntry(port, api) {
  // Pi 的 Anthropic SDK 加 /v1/messages；OpenAI 加 /chat/completions 或 /responses。
  // 代理仅剥 /apps/pi，版本段由各自上游 baseUrl 提供，不在入口重复加。
  return {
    name: 'TokenSaver', baseUrl: `http://127.0.0.1:${port}/apps/pi`, api,
    apiKey: 'tokensaver', models: [{ id: 'auto', name: 'auto' }],
  };
}

function ownsAuto(entry, allowLegacy = false) {
  if (typeof entry?.baseUrl !== 'string') return false;
  const match = /^http:\/\/127\.0\.0\.1:(\d+)\/apps\/pi(\/v1)?$/.exec(entry?.baseUrl);
  if (!match || !Object.values(API_OF).includes(entry.api)) return false;
  const expected = autoEntry(match[1], entry.api);
  if (allowLegacy && match[2]) expected.baseUrl += '/v1';
  return isDeepStrictEqual(entry, expected);
}

function resolveKey(apiKey) {
  if (typeof apiKey !== 'string') return '';
  const s = apiKey.trim();
  if (s.startsWith('!')) return '';
  const m = /^\$(?:\{(\w+)\}|(\w+))$/.exec(s);
  if (s.startsWith('$')) return m ? process.env[m[1] || m[2]] || '' : '';
  return s;
}

export default {
  id: 'pi',
  label: 'Pi',
  configPathOf: (home) => path.join(home, '.pi', 'agent', 'extensions', 'tokensaver.ts'),
  bridgeKind: 'pi',
  mcpPathOf: (home) => path.join(home, '.pi', 'agent', 'mcp.json'),
  mcpKind: 'mcpServers',
  hookPlan: ({ moduleDir }) => {
    const win = (p) => p.split(path.sep).join('/');
    const cmd = (script, ...args) => `node "${win(path.join(moduleDir || '.', script))}"${args.length ? ' ' + args.join(' ') : ''}`;
    const mx = (ev) => cmd('memorix-hook.mjs', '--agent', 'claude', '--event', ev, '--host', 'pi');
    const rows = [
      { event: 'session_start', matcher: '', command: cmd('session-start.mjs', '--host', 'pi'), timeout: 30 },
      { event: 'session_start', matcher: '', command: mx('SessionStart'), timeout: 15 },
      { event: 'before_agent_start', matcher: '', command: cmd('prompt-guard.mjs', '--host', 'pi'), timeout: 10 },
      { event: 'before_agent_start', matcher: '', command: mx('UserPromptSubmit'), timeout: 15 },
      { event: 'before_agent_start', matcher: '', command: cmd('snapshot-refresh.mjs', '--host', 'pi'), timeout: 10 },
      { event: 'tool_call', matcher: 'bash|read|grep', command: cmd('read-guard.mjs', '--host', 'pi'), timeout: 10 },
      { event: 'tool_result', matcher: '', command: mx('PostToolUse'), timeout: 8 },
      { event: 'tool_result', matcher: 'bash|read', command: cmd('read-nudge.mjs', '--host', 'pi'), timeout: 10 },
      { event: 'tool_result', matcher: 'bash', command: cmd('commit-refresh.mjs'), timeout: 10 },
      { event: 'agent_settled', matcher: '', command: cmd('turn-close.mjs', '--host', 'pi'), timeout: 15 },
      { event: 'agent_settled', matcher: '', command: mx('Stop'), timeout: 15 },
    ];
    return rows.map(({ event, matcher, command, timeout }) => ({
      event, matcher, hooks: [{ type: 'command', command, timeout }],
    }));
  },
  minOurs: null,
  forwarders: { current: ['tokensaver.ts'], legacy: [] },
  routing: {
    supported: true,
    configExists: ({ home, exists }) => exists(modelsFile(home)),
    readProviders: ({ home }) => {
      const j = readCfg(modelsFile(home));
      const providers = [];
      for (const [id, p] of Object.entries(validCfg(j) ? j.providers || {} : {})) {
        if (id === AUTO_ID || !isRecord(p) || !Array.isArray(p.models)) continue;
        // 仅显式自定义清单；不枚举内置目录或 modelOverrides。每组只允许一个协议和端点。
        const groups = new Map();
        for (const m of p.models) {
          const model = typeof m === 'string' ? m : m?.id;
          if (typeof model !== 'string' || !model.trim() || m.enabled === false || m.disabled || (m.type && m.type !== 'chat')) continue;
          const tag = protocolTag(m.api ?? p.api);
          const raw = m.baseUrl ?? p.baseUrl;
          if (!KNOWN.has(tag) || typeof raw !== 'string' || !/^https?:\/\/[^/]/i.test(raw)) continue;
          try { new URL(raw); } catch { continue; }
          const baseUrl = raw.replace(/\/+$/, '');
          const key = `${tag}:${baseUrl}`;
          if (!groups.has(key)) groups.set(key, {
            providerId: `pi:${id.replaceAll('#', '##')}${groups.size ? '#' + groups.size : ''}`,
            providerName: p.name || id, baseUrl, apiKey: resolveKey(p.apiKey),
            models: [], enabled: p.enabled !== false && !p.disabled,
            protocolHint: { protocol: tag }, modelEnabled: null,
          });
          groups.get(key).models.push(model);
        }
        providers.push(...groups.values());
      }
      return { providerOrder: providers.map((e) => e.providerId), providers };
    },
    hasAutoEntry: ({ home, proxyPort }) => {
      const entry = readCfg(modelsFile(home))?.providers?.[AUTO_ID];
      if (!ownsAuto(entry)) return false;
      if (proxyPort == null) return true;
      const port = /^http:\/\/127\.0\.0\.1:(\d+)\/apps\/pi(?:\/v1)?$/.exec(entry.baseUrl)?.[1];
      return Number(port) === Number(proxyPort);
    },
    protocolTag: (p) => protocolTag(p) || p,
    seedAuto: ({ home, proxyPort, protocol, writeFile = fs.writeFileSync }) => {
      if (!fs.existsSync(path.join(home, '.pi'))) return { seeded: false, note: '宿主未装' };
      const proto = KNOWN.has(protocol) ? protocol : 'anthropic';
      const file = modelsFile(home);
      const cfg = fs.existsSync(file) ? readCfg(file) : {};
      if (!validCfg(cfg)) return { seeded: false, note: 'models.json 格式异常,不动' };
      cfg.providers ??= {};
      const cur = cfg.providers[AUTO_ID];
      if (Object.hasOwn(cfg.providers, AUTO_ID) && !ownsAuto(cur, true)) return { seeded: false, note: '同名用户供应商,不动' };
      const next = autoEntry(proxyPort, API_OF[proto]);
      if (isDeepStrictEqual(cur, next)) return { seeded: false, note: '已在位' };
      cfg.providers[AUTO_ID] = next;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file) && !fs.existsSync(file + '.bak-tokensaver')) fs.copyFileSync(file, file + '.bak-tokensaver', fs.constants.COPYFILE_EXCL);
      writeFile(file, JSON.stringify(cfg, null, 2) + '\n');
      return { seeded: !cur, refreshed: !!cur, note: cur ? '已刷新 tokensaver' : '已播种 tokensaver' };
    },
    removeAuto: ({ home, writeFile = fs.writeFileSync }) => {
      const file = modelsFile(home);
      const cfg = readCfg(file);
      if (!validCfg(cfg) || !ownsAuto(cfg.providers?.[AUTO_ID], true)) return { removed: false };
      delete cfg.providers[AUTO_ID];
      writeFile(file, JSON.stringify(cfg, null, 2) + '\n');
      return { removed: true, file };
    },
  },
};

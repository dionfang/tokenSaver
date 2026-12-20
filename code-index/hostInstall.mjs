/**
 * hostInstall.mjs — Claude Code / Codex / Pi / OpenCode 的安装与卸载。
 * 命令钩子（Claude Code、Codex）复用 TRAE 的分组形状；Pi 与 OpenCode 写进程内桥，
 * 由桥把宿主事件收成 Claude 载荷再调用既有脚本。不改 ZCode/Qoder/Cursor/TRAE 的写入路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteFileSync } from './proc.mjs';
import { HOSTS } from './hosts/index.mjs';
import { parseOpenCodeConfig } from './hosts/opencode.mjs';

const BRIDGE_MARK = 'TOKENSAVER_BRIDGE';
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function readJson(file) {
  const raw = readText(file);
  if (raw == null) return fs.existsSync(file) ? { broken: true } : { missing: true };
  try {
    const base = path.basename(file);
    const cfg = base === 'opencode.json' || base === 'opencode.jsonc' ? parseOpenCodeConfig(raw) : JSON.parse(raw);
    return isObject(cfg) ? { cfg, raw } : { broken: true, raw };
  } catch { return { broken: true, raw }; }
}

function saveJson(file, cfg, raw) {
  const eol = raw?.includes('\r\n') ? '\r\n' : '\n';
  const text = JSON.stringify(cfg, null, 2).replace(/\n/g, eol) + (raw == null || raw.endsWith('\n') ? eol : '');
  if (text !== raw) atomicWriteFileSync(file, text);
}

// basename 不足以认领用户脚本。旧版不带 --host 的刷新钩子只能与同目录的已知计划一起摘。
// 20261220(E5 20261214-S3-N2):退役脚本(output-savings 等已下线、不在当前 hookPlan 的名单成员)
// 旧实现只按「当前计划命令精确匹配」剥离 → 旧安装目录的 output-savings 条目永不摘。
// 现:带 `--host <id>` 标记且 isOurs 认领即摘(名单族老宿主同口径);第三方同名无标记仍保留。
function stripPlan(id, hooks, isOurs, moduleDir = path.dirname(fileURLToPath(import.meta.url))) {
  const commands = new Set();
  const dirs = new Set([moduleDir]);
  for (const rows of Object.values(hooks)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) for (const h of Array.isArray(row?.hooks) ? row.hooks : []) {
      const cmd = h?.command;
      if (typeof cmd !== 'string' || !cmd.endsWith(` --host ${id}`) || !isOurs(cmd)) continue;
      const dir = /^node "(.+)\/[^/"]+\.mjs" /.exec(cmd)?.[1];
      if (dir) dirs.add(dir);
    }
  }
  for (const dir of dirs) {
    for (const g of HOSTS[id].hookPlan({ moduleDir: dir })) commands.add(g.hooks[0].command);
    commands.add(`node "${dir}/snapshot-refresh.mjs"`);
  }
  const oursHosted = (cmd) => typeof cmd === 'string' && cmd.endsWith(` --host ${id}`) && isOurs(cmd);
  let groups = 0;
  for (const [event, rows] of Object.entries(hooks)) {
    if (!Array.isArray(rows) || !rows.length) continue;
    hooks[event] = rows.filter(g => {
      if (!Array.isArray(g?.hooks)) return true;
      const kept = g.hooks.filter(h => !(commands.has(h?.command) || oursHosted(h?.command)));
      if (kept.length === g.hooks.length) return true;
      groups++;
      g.hooks = kept;
      return kept.length > 0;
    });
    if (!hooks[event].length) delete hooks[event];
  }
  return groups;
}

/** 摘掉本模块命令钩子后，按计划原序置前。其他顶层键不动。 */
export function rewritePlanHost({ id, moduleDir, isOurs, home }) {
  const spec = HOSTS[id];
  const cfgPath = spec.configPathOf(home);
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const loaded = readJson(cfgPath);
  if (loaded.broken) return { ok: false, note: `${cfgPath} 解析失败,未改` };
  const cfg = loaded.cfg ?? {};
  if (!('hooks' in cfg)) cfg.hooks = {};
  const plan = spec.hookPlan({ moduleDir });
  if (!isObject(cfg.hooks) || plan.some(({ event }) => event in cfg.hooks && !Array.isArray(cfg.hooks[event]))) {
    return { ok: false, note: `${cfgPath} hooks 结构异常,未改` };
  }
  stripPlan(id, cfg.hooks, isOurs, moduleDir);
  for (const event of new Set(plan.map((g) => g.event))) {
    const ours = plan.filter((g) => g.event === event).map(({ event: _e, ...g }) => g);
    cfg.hooks[event] = [...ours, ...(Array.isArray(cfg.hooks[event]) ? cfg.hooks[event] : [])];
  }
  saveJson(cfgPath, cfg, loaded.raw);
  return { ok: true, file: cfgPath };
}

export function uninstallPlanHost({ id, home, isOurs, moduleDir }) {
  const spec = HOSTS[id];
  const file = spec.configPathOf(home);
  const loaded = readJson(file);
  if (!isObject(loaded.cfg?.hooks)) return { removed: false, file, groups: 0 };
  const cfg = loaded.cfg;
  const groups = stripPlan(id, cfg.hooks, isOurs, moduleDir);
  if (groups) saveJson(file, cfg, loaded.raw);
  return { removed: groups > 0, file, groups };
}

function bridgeBody(moduleDir, kind) {
  const url = pathToFileURL(path.join(moduleDir, 'hostBridge.mjs')).href;
  return `// ${BRIDGE_MARK} host=${kind}\nexport { ${kind}Bridge as default } from ${JSON.stringify(url)};\n`;
}

export function writeBridge({ id, moduleDir, home }) {
  const spec = HOSTS[id];
  if (!spec.bridgeKind) return { ok: false, note: '无桥' };
  const file = spec.configPathOf(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = bridgeBody(moduleDir, spec.bridgeKind);
  const prev = readText(file);
  if (prev === body) return { ok: true, file, note: '桥已对齐' };
  if (fs.existsSync(file) && !prev?.startsWith(`// ${BRIDGE_MARK} host=${id}\n`)) return { ok: false, file, note: `同名插件非 TokenSaver 所有,未改 ${file}` };
  atomicWriteFileSync(file, body);
  return { ok: true, file, note: prev ? '桥已刷新' : '桥已写入' };
}

export function removeBridge({ id, home }) {
  const spec = HOSTS[id];
  if (!spec.bridgeKind) return { removed: false };
  const file = spec.configPathOf(home);
  const text = readText(file);
  if (!text?.startsWith(`// ${BRIDGE_MARK} host=${id}\n`)) return { removed: false, file };
  fs.rmSync(file, { force: true });
  return { removed: true, file };
}

export function bridgeInstalled(id, home, moduleDir = path.dirname(fileURLToPath(import.meta.url))) {
  const spec = HOSTS[id];
  if (!spec?.bridgeKind) return false;
  const text = readText(spec.configPathOf(home));
  return text === bridgeBody(moduleDir, spec.bridgeKind) && fs.existsSync(path.join(moduleDir, 'hostBridge.mjs'));
}

// 旧版没有标记，只认随包 Node CLI 的完整启动形状，不凭 memorix 这个名字认领。
function legacyEntry(command, args) {
  return /(?:^|[\\/])node(?:\.exe)?$/i.test(command) && Array.isArray(args) && args.length === 4
    && /[\\/]memorix[\\/]dist[\\/]cli[\\/]index\.js$/i.test(args[0])
    && args.slice(1).join(' ') === 'serve --mode micro';
}

// TOML 只替换生成器写出的三行；用户表、嵌套表、内联表、多行字符串均保守跳过。
function codexSection(text) {
  const conflict = { conflict: true };
  if (/"""|'''/.test(text)) return conflict;
  const headers = text.match(/^[ \t]*\[?["']?mcp_servers["']?[ \t]*\.[ \t]*["']?memorix\b/gm) || [];
  if (/^[ \t]*(?:["']?mcp_servers["']?|["']?memorix["']?)[ \t]*=/m.test(text)) return conflict;
  if (!headers.length) return {};
  const match = /^\[mcp_servers\.memorix\]( # TokenSaver)?\r?\ncommand = (".*")\r?\nargs = (\[.*\])(?:\r?\n|$)/m.exec(text);
  if (headers.length !== 1 || !match) return conflict;
  const end = match.index + match[0].length;
  const next = text.slice(end).split(/\r?\n/).find(s => s.trim() && !s.trim().startsWith('#'));
  if (next && !next.trim().startsWith('[')) return conflict;
  try {
    const command = JSON.parse(match[2]);
    const args = JSON.parse(match[3]);
    if (typeof command !== 'string' || !Array.isArray(args)) return conflict;
    return { start: match.index, end, entry: { command, args, env: {} }, owned: !!match[1] || legacyEntry(command, args) };
  } catch { return conflict; }
}

export function readCodexMcpEntry(home) {
  return codexSection(readText(HOSTS.codex.mcpPathOf(home)) || '').entry ?? null;
}

function mcpParent(cfg, openCode) {
  if (!openCode) {
    if (!('mcpServers' in cfg)) cfg.mcpServers = {};
    return isObject(cfg.mcpServers) ? cfg.mcpServers : null;
  }
  if (!('mcp' in cfg)) cfg.mcp = {};
  if (!isObject(cfg.mcp)) return null;
  // 两代槽位都在时只动较新的 servers；servers 还没有 memorix 时，旧版条目继续留在 mcp.memorix，避免双写。
  if (isObject(cfg.mcp.servers) && 'memorix' in cfg.mcp.servers) return cfg.mcp.servers;
  if ('memorix' in cfg.mcp) return cfg.mcp;
  if (!('servers' in cfg.mcp) && (!('providers' in cfg) && ('provider' in cfg || 'plugin' in cfg || Object.keys(cfg.mcp).length))) return cfg.mcp;
  if (!('servers' in cfg.mcp)) cfg.mcp.servers = {};
  return isObject(cfg.mcp.servers) ? cfg.mcp.servers : null;
}

function ownsMcp(s, openCode) {
  if (!isObject(s) || s.disabled === true || s.enabled === false) return false;
  const env = openCode ? s.environment : s.env;
  if (env?.TOKENSAVER_MANAGED === '1') return true;
  if (env && Object.keys(env).length) return false;
  const keys = openCode ? ['type', 'command', 'enabled'] : ['command', 'args', 'env'];
  if (Object.keys(s).some(k => !keys.includes(k))) return false;
  return openCode ? s.type === 'local' && Array.isArray(s.command) && legacyEntry(s.command[0], s.command.slice(1))
    : legacyEntry(s.command, s.args);
}

export function ensureHostMcp({ id, home, entry }) {
  const spec = HOSTS[id];
  if (!entry) return { registered: false, note: 'memorix CLI 未探到,跳过 MCP 注册' };
  const file = spec.mcpPathOf(home);
  const skip = { registered: false, note: `${file} 已有自定义 memorix 或配置结构异常,未改` };
  if (spec.mcpKind === 'toml') {
    const raw = readText(file);
    if (raw == null && fs.existsSync(file)) return skip;
    const text = raw || '';
    const cur = codexSection(text);
    if (cur.conflict || (cur.entry && !cur.owned)) return skip;
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    const block = ['[mcp_servers.memorix] # TokenSaver', `command = ${JSON.stringify(entry.command)}`, `args = ${JSON.stringify(entry.args || [])}`, ''].join(nl);
    const next = cur.owned ? text.slice(0, cur.start) + block + text.slice(cur.end)
      : text + (text && !text.endsWith('\n') ? nl : '') + block;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (text !== next) atomicWriteFileSync(file, next);
    return { registered: true, note: '已注册 mcp_servers.memorix' };
  }
  const loaded = readJson(file);
  if (loaded.broken) return skip;
  const openCode = spec.mcpKind === 'opencode';
  const cfg = loaded.cfg ?? (openCode ? { $schema: 'https://opencode.ai/config.json' } : {});
  const parent = mcpParent(cfg, openCode);
  if (!parent || ('memorix' in parent && !ownsMcp(parent.memorix, openCode))) return skip;
  const env = { ...entry.env, TOKENSAVER_MANAGED: '1' };
  parent.memorix = openCode
    ? { type: 'local', command: [entry.command, ...(entry.args || [])], environment: env }
    : { command: entry.command, args: entry.args || [], env };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  saveJson(file, cfg, loaded.raw);
  return { registered: true, note: '已注册 memorix' };
}

export function removeHostMcp({ id, home }) {
  const spec = HOSTS[id];
  const file = spec.mcpPathOf(home);
  if (spec.mcpKind === 'toml') {
    const text = readText(file);
    const cur = codexSection(text || '');
    if (!cur.owned) return { removed: false, file };
    atomicWriteFileSync(file, text.slice(0, cur.start) + text.slice(cur.end));
    return { removed: true, file };
  }
  const loaded = readJson(file);
  if (loaded.missing || loaded.broken) return { removed: false, file };
  const cfg = loaded.cfg;
  const openCode = spec.mcpKind === 'opencode';
  const slots = openCode && isObject(cfg?.mcp) ? [cfg.mcp, cfg.mcp.servers] : [mcpParent(cfg, openCode)];
  let removed = false;
  for (const slot of slots) {
    if (!isObject(slot) || !ownsMcp(slot.memorix, openCode)) continue;
    delete slot.memorix;
    removed = true;
  }
  if (!removed) return { removed: false, file };
  saveJson(file, cfg, loaded.raw);
  return { removed: true, file };
}

export function readJsonMcpEntry(file) {
  const loaded = readJson(file);
  if (loaded.missing || loaded.broken) return null;
  return loaded.cfg?.mcpServers?.memorix || null;
}

export function readOpencodeMcpEntry(home) {
  const loaded = readJson(HOSTS.opencode.mcpPathOf(home));
  if (loaded.missing || loaded.broken) return null;
  const s = mcpParent(loaded.cfg, true)?.memorix;
  if (!s || s.disabled === true || s.enabled === false || s.type !== 'local') return null;
  if (Array.isArray(s.command) && s.command.length) return { command: s.command[0], args: s.command.slice(1), env: {} };
  return null;
}

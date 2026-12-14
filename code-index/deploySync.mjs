#!/usr/bin/env node
/**
 * 部署产物一致性门禁:校验本仓 AGENTS.md 的三个注入段(检索纪律/memorix 使用指引/输出纪律)是否等于当前代码库模板,
 * 并校验用户级 hooks 转发器的「安装⊆USER_FORWARDER_FILES 登记、uninit 清理≡登记」单源同步。
 *   node deploySync.mjs [--root 仓库根] [--json]
 *   node deploySync.mjs --selftest
 *
 * 规则 10 的执行体:改了 init.mjs 纪律段 / output-diet.md / 段生成逻辑后,先 npm test 全绿,
 * 再跑本门禁;不一致会逐条列出差异,按提示重新运行 `node init.mjs` 全盘部署即可。
 * 比较用「段落多重集」(排序后逐段比),对段落顺序调整和空白差异免疫。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findGitRoot, DATA_DIR, PACKED_INSTALL } from './config.mjs';
import { disciplineBlock, DIET_MARK, dietBlock, GUIDANCE_MARK, guidanceBlock, USER_FORWARDER_FILES, traeHookPlan, rewriteTraeUserHooks, ensureTraeMemorixMcp, resolveMemorixCliForInit, memorixMcpServerEntry, isCodeIndexHookRef } from './init.mjs';
import { CURSOR_FORWARDERS, QODER_FORWARDERS, BRIDGE_FORWARDERS } from './uninit.mjs';
import { HOSTS } from './hosts/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};

const DISC_RE = /<!-- code-index[^>]*-->\s*## 代码检索纪律[\s\S]*?(?=\r?\n<!-- (?:ponytail|output-diet|memorix-guidance)[^>]* -->|\r?\n## |$)/;
// guidance 段提取与 init GUIDANCE_SECTION_RE 同构:吞标记行+标题行,lookahead 兼容下一注入段标记/
// 任意层级标题(标题文字可变,用户改过段内标题也整段命中;只锚标记行会截出半段假红)。
const GUIDANCE_RE = /<!-- memorix-guidance[^>]*-->[^\r\n]*\r?\n[^\r\n]*[\s\S]*?(?=\r?\n<!-- (?:code-index|ponytail|output-diet|memorix-guidance)[^>]* -->|\r?\n#{2,6} |$)/;
const DIET_RE = /<!-- output-diet[^>]* -->[\s\S]*$/;

/** 段落多重集:归行符、按空行切段、去首尾空白、过滤空段。 */
function paras(text) {
  return text.replace(/\r\n/g, '\n').split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
}

/** 比较 expected 与 actual 段落(多集),返回问题列表;有差异即不同步。 */
export function diffSection(name, expected, actual) {
  const a = paras(expected).sort();
  const b = paras(actual).sort();
  const issues = [];
  const pool = new Map();
  for (const p of a) pool.set(p, (pool.get(p) || 0) + 1);
  for (const p of b) pool.set(p, (pool.get(p) || 0) - 1);
  const missing = [], extra = [];
  for (const [p, n] of pool) {
    if (n > 0) for (let i = 0; i < n; i++) missing.push(p);
    else if (n < 0) for (let i = 0; i < -n; i++) extra.push(p);
  }
  for (const p of missing) issues.push(`${name}:缺少/已改段 ⇒ ${p.slice(0, 120)}`);
  for (const p of extra) issues.push(`${name}:AGENTS.md 多出/旧段 ⇒ ${p.slice(0, 120)}`);
  return issues;
}

/** 校验一段 AGENTS.md 全文;返回 { ok, issues }。toolDir 供安装态复核(绝对路径模板)注入。 */
export function checkAgents(content, { rel = 'code-index', dataRel = 'data', packed = false, toolDir = null } = {}) {
  const issues = [];
  const text = stringify(content);
  const discExpected = disciplineBlock({ rel, dataRel, packed, toolDir });
  const dietExpected = dietBlock(path.join(here));
  const discActual = text.match(DISC_RE)?.[0];
  const guidanceExpected = guidanceBlock(path.join(here));
  const guidanceActual = text.match(GUIDANCE_RE)?.[0];
  const dietActual = text.match(DIET_RE)?.[0];
  if (!discActual) issues.push('缺少检索纪律段(<!-- code-index... -->)');
  else issues.push(...diffSection('检索纪律段', discExpected, discActual));
  if (!guidanceActual) issues.push(`缺少 Memorix 使用指引段(${GUIDANCE_MARK})`);
  else {
    issues.push(...diffSection('Memorix 指引段', guidanceExpected, guidanceActual));
    // 位置纪律:guidance 恒在 output-diet 之前(ruleDriftCheck 以 diet 标记→EOF 为规则段,
    // guidance 落其后会污染 S11 的 sha 判定)。
    const gIdx = text.search(/<!-- memorix-guidance[^>]* -->/);
    const dIdx = text.search(/<!-- output-diet[^>]* -->/);
    if (gIdx >= 0 && dIdx >= 0 && gIdx > dIdx) issues.push('Memorix 指引段位置错误:应在输出纪律段之前(ruleDriftCheck 规则段=diet 标记→EOF)');
  }
  if (!dietActual) issues.push(`缺少输出纪律段(${DIET_MARK})`);
  else issues.push(...diffSection('输出纪律段', dietExpected, dietActual));
  if (text.includes('<!-- ponytail -->')) issues.push('残留旧 ponytail 段(init 会自动迁移剥离)');
  return { ok: issues.length === 0, issues };
}

function stringify(content) {
  // 传 Buffer 也接受,统一成字符串,省得调用方各自转
  return typeof content === 'string' ? content : content.toString('utf8');
}

/** 从 init.mjs 源码提取用户级转发器安装名(rewrite*UserHooks 里 writeFileSync(path.join(hooksDir,'x.mjs')))。 */
export function parseInitForwarders(src) {
  return [...String(src || '').matchAll(/writeFileSync\(\s*path\.join\(\s*hooksDir\s*,\s*'([\w.-]+\.mjs)'\s*\)/g)].map(m => m[1]);
}

/** hooks 部署/卸载同步门禁(2026-11-10 纪律段第 10 条扩围):
 *  ①init 实际安装(writeFileSync)⊆ USER_FORWARDER_FILES 登记的 current 并集——装了没登记,卸载与门禁都会漏;
 *  ②uninit 清理清单 ≡ 登记的 current∪legacy——手抄漂移/漏项都会残留或误删。 */
export function checkForwarderSync({ initSource = '' } = {}) {
  const issues = [];
  const allCurrent = new Set(Object.values(USER_FORWARDER_FILES).flatMap(x => x.current || []));
  for (const f of parseInitForwarders(initSource)) {
    if (!allCurrent.has(f)) issues.push(`hooks:init 安装的转发器 ${f} 未登记进 USER_FORWARDER_FILES(卸载会漏,请先登记再装)`);
  }
  for (const spec of Object.values(HOSTS).filter(s => s.bridgeKind)) {
    const file = path.basename(spec.configPathOf(os.homedir()));
    if (!USER_FORWARDER_FILES[spec.id]?.current.includes(file) || !BRIDGE_FORWARDERS[spec.id]?.includes(file)) {
      issues.push(`hooks:${spec.id} 的桥 ${file} 未同步登记安装/卸载清单`);
    }
  }
  const uninitLists = { cursor: CURSOR_FORWARDERS, qoder: QODER_FORWARDERS, ...BRIDGE_FORWARDERS };
  for (const [host, list] of Object.entries(uninitLists)) {
    const reg = [...(USER_FORWARDER_FILES[host]?.current || []), ...(USER_FORWARDER_FILES[host]?.legacy || [])];
    for (const f of reg) if (!list.includes(f)) issues.push(`hooks:${host} 的 uninit 清理清单缺 ${f}(卸载会残留)`);
    for (const f of list) if (!reg.includes(f)) issues.push(`hooks:${host} 的 uninit 清理清单多出 ${f}(不在单源登记内,疑似手抄漂移)`);
  }
  return issues;
}

/** TRAE 用户级配置一致性门禁:仅当 ~/.trae-cn 在才校验,未装零影响。
 *  hooks 逐组核对 traeHookPlan 的 event/matcher/command/timeout,并拒绝本模块残留/路径漂移;
 *  MCP 核对 mcpServers.memorix 与当前 CLI 解析出的 command/args(serve --mode micro)一致。 */
export function checkTraeConfig({ home = os.homedir(), appData = path.join(home, 'AppData', 'Roaming'), cli = null } = {}) {
  const issues = [];
  const traeDir = path.join(home, '.trae-cn');
  if (!fs.existsSync(traeDir)) return issues; // 未装 TRAE,零影响
  const plan = traeHookPlan();
  const expectedCommands = new Set(plan.map((g) => g.hooks[0].command));
  const knownScript = /(?:^|[\\/])(?:read-guard|read-nudge|prompt-guard|commit-refresh|session-start|snapshot-refresh|turn-close|memorix-hook)\.mjs(?:"|'|\s|$)/;
  const file = path.join(traeDir, 'hooks.json');
  if (!fs.existsSync(file)) issues.push('trae:~/.trae-cn/hooks.json 缺失(TRAE 已装但未接 hooks,需 node init.mjs --hooks trae)');
  let hooks = {};
  if (fs.existsSync(file)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      hooks = cfg?.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks) ? cfg.hooks : {};
      if (cfg?.version !== 1) issues.push('trae:hooks.json version 应为 1');
    } catch { issues.push('trae:hooks.json 非合法 JSON'); }
  }
  for (const expected of plan) {
    const eh = expected.hooks[0];
    const groups = Array.isArray(hooks[expected.event]) ? hooks[expected.event] : [];
    const found = groups.some((g) => g?.matcher === expected.matcher && (Array.isArray(g?.hooks) ? g.hooks : []).some((h) => h?.type === eh.type && h?.command === eh.command && h?.timeout === eh.timeout));
    if (!found) issues.push(`trae:${expected.event} 缺/漂移 matcher=${expected.matcher || '*'} command=${eh.command} timeout=${eh.timeout}`);
  }
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) for (const h of (Array.isArray(g?.hooks) ? g.hooks : [])) {
      const command = String(h?.command || '');
      if ((isCodeIndexHookRef(command) || knownScript.test(command)) && !expectedCommands.has(command)) issues.push(`trae:${event} 有残留/路径漂移 command=${command}`);
    }
  }
  const mcpFile = path.join(appData, 'Trae CN', 'User', 'mcp.json');
  if (!fs.existsSync(mcpFile)) issues.push('trae:%APPDATA%/Trae CN/User/mcp.json 缺失(需 node init.mjs --hooks trae)');
  else {
    let mcp = null;
    try { mcp = JSON.parse(fs.readFileSync(mcpFile, 'utf8')); }
    catch { issues.push('trae:mcp.json 非合法 JSON'); }
    if (mcp) {
      const entry = mcp?.mcpServers?.memorix;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) issues.push('trae:mcp.json 缺有效的 mcpServers.memorix');
      else {
        const resolved = cli || resolveMemorixCliForInit();
        if (!resolved) issues.push('trae:memorix CLI 未探到,无法校验 MCP 当前入口');
        else {
          const expected = memorixMcpServerEntry(resolved);
          if (entry.command !== expected.command || JSON.stringify(entry.args) !== JSON.stringify(expected.args)) issues.push('trae:mcpServers.memorix command/args 与当前 CLI 入口漂移');
          if (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env)) issues.push('trae:mcpServers.memorix env 应为对象');
        }
      }
    }
  }
  return issues;
}

function selftest() {
  const rel = 'code-index', dataRel = 'data';
  const disc = disciplineBlock({ rel, dataRel, packed: false });
  const guidance = guidanceBlock(here);
  const diet = dietBlock(here);
  const good = `# 项目\n\n${disc}\n${guidance}\n${diet}`;
  const base = checkAgents(good, { rel, dataRel });
  if (!base.ok) throw new Error('自检失败:正确样本被判不同步\n' + base.issues.join('\n'));
  // 段落顺序调整 → 仍同步(多集比较)
  const discParas = paras(disc);
  const shuffled = discParas.slice(0, 2).concat([discParas[discParas.length - 1]], discParas.slice(2, -1)).join('\n\n');
  if (!checkAgents(`# 项目\n\n${shuffled}\n${guidance}\n${diet}`, { rel, dataRel }).ok) throw new Error('自检失败:段落换序被误判');
  // 删掉一条 → 判不同步且指出缺失段
  const dropped = discParas.filter((_, i) => i !== discParas.length - 1).join('\n\n');
  const r1 = checkAgents(`# 项目\n\n${dropped}\n${guidance}\n${diet}`, { rel, dataRel });
  if (r1.ok || !r1.issues.some(x => x.includes('缺少/已改段'))) throw new Error('自检失败:删段未被识别');
  // 改一个字 → 判不同步
  const edited = discParas.map(p => (p.includes('部署产物同步') ? p.replace('部署产物同步', '部署产物同歩') : p)).join('\n\n');
  if (checkAgents(`# 项目\n\n${edited}\n${guidance}\n${diet}`, { rel, dataRel }).ok) throw new Error('自检失败:改字未被识别');
  // 输出纪律段被改 → 判不同步
  const dietBad = diet.replace('直接写文件', '直接开始写文件');
  if (checkAgents(`# 项目\n\n${disc}\n${guidance}\n${dietBad}`, { rel, dataRel }).ok) throw new Error('自检失败:输出纪律段差异未被识别');
  // guidance 段缺失/被改/位置在 diet 之后 → 都必须判不同步(2026-12-13 P0)
  if (!checkAgents(`# 项目\n\n${disc}\n${diet}`, { rel, dataRel }).issues.some(x => x.includes('使用指引段'))) throw new Error('自检失败:guidance 缺失未被识别');
  const guidanceBad = guidance.replace('先取简报', '先拿简报');
  if (checkAgents(`# 项目\n\n${disc}\n${guidanceBad}\n${diet}`, { rel, dataRel }).ok) throw new Error('自检失败:guidance 段差异未被识别');
  if (!checkAgents(`# 项目\n\n${disc}\n${diet}\n${guidance}`, { rel, dataRel }).issues.some(x => x.includes('位置错误'))) throw new Error('自检失败:guidance 落在 diet 之后未被识别');
  // 旧 ponytail 残留 → 判不同步
  if (checkAgents(`# 项目\n\n${disc}\n${guidance}\n${diet}\n<!-- ponytail -->\n## Ponytail 模式\n\nold\n`, { rel, dataRel }).ok) throw new Error('自检失败:ponytail 残留未被识别');
  // hooks 同步门禁:真实 init.mjs 源必须全过;漏登记/手抄漂移必须被识别
  const realSrc = fs.readFileSync(path.join(here, 'init.mjs'), 'utf8');
  const fw = checkForwarderSync({ initSource: realSrc });
  if (fw.length) throw new Error('自检失败:hooks 单源不同步\n' + fw.join('\n'));
  if (!checkForwarderSync({ initSource: "fs.writeFileSync(path.join(hooksDir, 'ghost.mjs'), x)" }).some(x => x.includes('ghost.mjs'))) {
    throw new Error('自检失败:未登记的安装未被识别');
  }
  // TRAE 门禁:用真实 writer 生成合法样本;缺文件/事件、事件错挂、hooks 路径与 MCP 入口漂移都必须被识别。
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-trae-'));
  const fakeCli = { command: process.execPath, args: [path.join(tmpHome, 'memorix', 'index.js')], source: 'local' };
  try {
    if (checkTraeConfig({ home: tmpHome, cli: fakeCli }).length) throw new Error('自检失败:未装 TRAE 应零影响');
    fs.mkdirSync(path.join(tmpHome, '.trae-cn'), { recursive: true });
    if (!checkTraeConfig({ home: tmpHome, cli: fakeCli }).some(x => x.includes('hooks.json 缺失'))) throw new Error('自检失败:TRAE 已装但 hooks.json 缺失未被识别');
    fs.mkdirSync(path.join(tmpHome, 'AppData', 'Roaming', 'Trae CN', 'User'), { recursive: true });
    rewriteTraeUserHooks({ home: tmpHome });
    ensureTraeMemorixMcp({ home: tmpHome, cli: fakeCli });
    const okIssues = checkTraeConfig({ home: tmpHome, cli: fakeCli });
    if (okIssues.length) throw new Error('自检失败:真实 writer 生成的 TRAE 配置被判不同步\n' + okIssues.join('\n'));
    const cfgFile = path.join(tmpHome, '.trae-cn', 'hooks.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    const savedStop = cfg.hooks.Stop;
    delete cfg.hooks.Stop;
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    if (!checkTraeConfig({ home: tmpHome, cli: fakeCli }).some(x => x.includes('Stop'))) throw new Error('自检失败:缺 Stop 事件未被识别');
    cfg.hooks.Stop = savedStop;
    const wrongCommand = traeHookPlan().find(g => g.event === 'SessionStart' && g.hooks[0].command.includes('session-start')).hooks[0].command;
    cfg.hooks.PreToolUse = [{ matcher: 'Read', hooks: [{ type: 'command', command: wrongCommand, timeout: 10 }] }];
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    if (!checkTraeConfig({ home: tmpHome, cli: fakeCli }).some(x => x.includes('PreToolUse'))) throw new Error('自检失败:全事件错挂/缺组未被识别');
    cfg.hooks.PreToolUse = [{ matcher: 'Read', hooks: [{ type: 'command', command: 'node "D:/elsewhere/read-guard.mjs"', timeout: 10 }] }];
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    if (!checkTraeConfig({ home: tmpHome, cli: fakeCli }).some(x => x.includes('路径漂移'))) throw new Error('自检失败:hooks 路径漂移未被识别');
    const mcpFile = path.join(tmpHome, 'AppData', 'Roaming', 'Trae CN', 'User', 'mcp.json');
    const mcp = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
    mcp.mcpServers.memorix.args[0] = path.join(tmpHome, 'old', 'index.js');
    fs.writeFileSync(mcpFile, JSON.stringify(mcp));
    if (!checkTraeConfig({ home: tmpHome, cli: fakeCli }).some(x => x.includes('MCP') || x.includes('mcpServers.memorix'))) throw new Error('自检失败:MCP 入口漂移未被识别');
    fs.rmSync(mcpFile);
    if (!checkTraeConfig({ home: tmpHome, cli: fakeCli }).some(x => x.includes('mcp.json 缺失'))) throw new Error('自检失败:MCP 文件缺失未被识别');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
  console.log('[selftest] deploySync ok');
}

// directRun 守卫(init.mjs:1253 同惯例):import 只拿导出不跑主流程——gate.mjs ② 要 import
// parseInitForwarders/checkForwarderSync,旧形态 import 即跑比对并 process.exit(1)(2026-12-10 抓出)。
// selftest 分支也在守卫内:宿主 argv 恰好带 --selftest 时 import 本模块不得被 process.exit(0) 劫持(同日实证)。
const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) {

if (argv.includes('--selftest')) {
  selftest();
  process.exit(0);
}
const root = path.resolve(opt('--root', findGitRoot(here) || process.cwd()));
const agentsPath = path.join(root, 'AGENTS.md');
const rel = path.relative(root, here).split(path.sep).join('/') || '.';
const dataRel = path.relative(root, DATA_DIR).split(path.sep).join('/') || '.';
if (!fs.existsSync(agentsPath)) {
  console.error(`[err] 找不到 ${agentsPath}`);
  process.exit(1);
}
const result = checkAgents(fs.readFileSync(agentsPath, 'utf8'), { rel, dataRel, packed: PACKED_INSTALL, toolDir: here });
result.issues.push(...checkForwarderSync({ initSource: fs.readFileSync(path.join(here, 'init.mjs'), 'utf8') }));
result.issues.push(...checkTraeConfig({}));
result.ok = result.issues.length === 0;
if (argv.includes('--json')) {
  console.log(JSON.stringify({ root, rel, dataRel, ...result }, null, 1));
} else if (result.ok) {
  console.log(`[ok] ${agentsPath} 的三个注入段与当前代码库模板一致(${rel}),hooks 单源同步通过`);
} else {
  console.error(`[err] ${agentsPath} 与代码库模板不一致,共 ${result.issues.length} 处:`);
  for (const i of result.issues) console.error('  - ' + i);
  console.error(`\n修复:重新运行 node ${path.join(rel, 'init.mjs').split(path.sep).join('/')}(全盘部署,幂等:重写 hooks 与各仓 AGENTS.md),再跑本门禁`);
}
process.exit(result.ok ? 0 : 1);
}
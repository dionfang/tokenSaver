#!/usr/bin/env node
/**
 * 卸载部署:移除 init.mjs 装到各处的钩子与注入段,逐步在命令行回显状态。
 *   node uninit.mjs
 *
 * 做这些事(每完成一步输出一行 [ok]/[skip]):
 *   1) 读取部署清单(data/code-index.config.json 的 roots + 工具仓自身)
 *   2) 移除用户级钩子:ZCode ~/.zcode/cli/config.json、Cursor ~/.cursor/hooks.json(+转发器)、
 *      Qoder ~/.qoder-cn/settings.json(+转发器;2026-12-04 裁定只支持国内版,国际版 ~/.qoder 不触碰)。文件只剩本模块骨架则整删;
 *      含其他配置(如 ZCode 的 plugins)只摘钩子条目,文件保留;
 *      同时移除 init 播种的虚拟供应商条目(ZCode tokenSaverModel 与 Qoder tokensaver-auto,真实供应商不动)
 *   3) 防御性清理各项目工作区钩子残留(.zcode/.cursor/.qoder 里本模块的条目与转发器)
 *   4) 还原各项目 AGENTS.md:剥掉纪律段(<!-- code-index -->)与输出纪律段(<!-- output-diet -->;兼容剥旧 ponytail 段);
 *      剥完只剩空白 → 整文件删除;有用户内容 → 保留其余原文
 *   5) 清理运行时痕迹(data/.prefetch-last.json)
 *
 * 不动:data/(索引、节约账、read-guard 记录)、code-index/ 本体、CODE_MAP.md、.gitignore、
 *       用户自己的 skills 与其他工具的钩子、用户级环境变量 OLLAMA_MAX_LOADED_MODELS
 *       (init 设=5,良性 Ollama 驻留调优、可能用户自设,保留不回退)。重新部署:node init.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { DATA_DIR, findGitRoot, QODER_USER_DIR } from './config.mjs';
import {
  isCodeIndexHookRef,
  isOurZcodeHook,
  dropHookGroups,
  cleanCursorWorkspaceHooks,
  cleanQoderWorkspaceHooks,
  cleanZcodeWorkspaceHooks,
  USER_FORWARDER_FILES,
  uninstallMemorix,
  removeMemorixMcp,
  removeQoderMemorixMcp,
  removeCursorMemorixMcp,
  removeTraeMemorixMcp,
  removeClaudeDesktopMcp,
} from './init.mjs';
import { uninstallPlanHost, removeBridge, removeHostMcp } from './hostInstall.mjs';
import { atomicWriteFileSync } from './proc.mjs';
import { HOSTS } from './hosts/index.mjs';
import { resolveZcodeV2Dir } from './virtualProvider.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const say = (msg) => process.stdout.write(msg + '\n');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function rmIfExists(file) {
  try {
    if (!fs.existsSync(file)) return false;
    fs.rmSync(file, { force: true });
    return true;
  } catch { return false; }
}

function rmdirIfEmpty(dir) {
  try { if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* 非空,留着 */ }
}

// ---------- 步骤 2:用户级钩子 ----------

/** 用户级转发器清理清单:自 init.mjs 的 USER_FORWARDER_FILES 单源派生(2026-11-10 纪律段第 10 条),
 *  禁止手抄——deploySync 门禁校验「安装⊆登记、卸载≡登记」,两边漂移都会被拦。 */
export const CURSOR_FORWARDERS = [...USER_FORWARDER_FILES.cursor.current, ...USER_FORWARDER_FILES.cursor.legacy];
export const QODER_FORWARDERS = [...USER_FORWARDER_FILES.qoder.current, ...USER_FORWARDER_FILES.qoder.legacy];
export const BRIDGE_FORWARDERS = Object.fromEntries(Object.entries(USER_FORWARDER_FILES)
  .filter(([id]) => HOSTS[id].bridgeKind)
  .map(([id, files]) => [id, [...files.current, ...files.legacy]]));

export function uninstallZcodeUserHooks({ home = os.homedir() } = {}) {
  const file = path.join(home, '.zcode', 'cli', 'config.json');
  const cfg = readJson(file);
  if (!cfg) return { host: 'ZCode', file, touched: false, note: '未安装(无配置文件)' };
  if (!cfg.hooks || typeof cfg.hooks !== 'object') return { host: 'ZCode', file, touched: false, note: '无 hooks 键' };
  const events = cfg.hooks.events && typeof cfg.hooks.events === 'object' ? cfg.hooks.events : {};
  let groups = 0;
  for (const key of Object.keys(events)) {
    if (!Array.isArray(events[key])) continue;
    const before = events[key].length;
    events[key] = dropHookGroups(events[key], isOurZcodeHook);
    groups += before - events[key].length;
    if (!events[key].length) delete events[key];
  }
  const skeletonOnly = Object.keys(cfg).every(k => k === 'hooks')
    && Object.keys(cfg.hooks).every(k => k === 'enabled' || k === 'events')
    && Object.keys(events).length === 0;
  if (skeletonOnly) {
    rmIfExists(file);
    return { host: 'ZCode', file, touched: groups > 0, groups, fileDeleted: true };
  }
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
  return { host: 'ZCode', file, touched: groups > 0, groups, fileDeleted: false };
}

export function uninstallCursorUserHooks({ home = os.homedir() } = {}) {
  const hooksDir = path.join(home, '.cursor', 'hooks');
  const file = path.join(home, '.cursor', 'hooks.json');
  const cfg = readJson(file);
  let groups = 0;
  let fileDeleted = false;
  if (cfg && typeof cfg === 'object' && cfg.hooks && typeof cfg.hooks === 'object') {
    for (const key of Object.keys(cfg.hooks)) {
      if (!Array.isArray(cfg.hooks[key])) continue;
      const before = cfg.hooks[key].length;
      cfg.hooks[key] = cfg.hooks[key].filter(h => !isCodeIndexHookRef(h?.command));
      groups += before - cfg.hooks[key].length;
      if (!cfg.hooks[key].length) delete cfg.hooks[key];
    }
    const skeletonOnly = Object.keys(cfg).every(k => k === 'version' || k === 'hooks') && Object.keys(cfg.hooks).length === 0;
    if (skeletonOnly) { rmIfExists(file); fileDeleted = true; }
    else fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
  }
  let forwarders = 0;
  for (const f of CURSOR_FORWARDERS) if (rmIfExists(path.join(hooksDir, f))) forwarders++;
  rmdirIfEmpty(hooksDir);
  return { host: 'Cursor', file, touched: groups > 0 || forwarders > 0 || fileDeleted, groups, forwarders, fileDeleted };
}

export function uninstallQoderUserHooks({ home = os.homedir() } = {}) {
  // 2026-12-04 用户裁定:只清国内版 ~/.qoder-cn;国际版 ~/.qoder 不做任何卸载动作(既不读也不写)
  const userDir = path.join(home, QODER_USER_DIR);
  const hooksDir = path.join(userDir, 'hooks');
  const file = path.join(userDir, 'settings.json');
  const cfg = readJson(file);
  let groups = 0;
  let fileDeleted = false;
  if (cfg && typeof cfg === 'object' && cfg.hooks && typeof cfg.hooks === 'object') {
    for (const key of Object.keys(cfg.hooks)) {
      if (!Array.isArray(cfg.hooks[key])) continue;
      const before = cfg.hooks[key].length;
      cfg.hooks[key] = dropHookGroups(cfg.hooks[key], (h) => isCodeIndexHookRef(h?.command));
      groups += before - cfg.hooks[key].length;
      if (!cfg.hooks[key].length) delete cfg.hooks[key];
    }
    // 20261218-S3-F1(2026-12-20 T3):骨架判据扩到 providers——uninit 先摘钩子再摘虚拟供应商条目后,
    // 文件成 {hooks:{},providers:{}} 空骨架(旧判据只认 hooks 单键 ⇒ 永留空骨架)
    const skeletonOnly = Object.keys(cfg).every(k => k === 'hooks' || k === 'providers') && Object.keys(cfg.hooks).length === 0
      && (!cfg.providers || (typeof cfg.providers === 'object' && Object.keys(cfg.providers).length === 0));
    if (skeletonOnly) { rmIfExists(file); fileDeleted = true; }
    else fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
  }
  // 20261218-S3-F1:顺带清残留的 settings.json.bak-tokensaver(含旧配置全文,卸载后不该留)
  if (rmIfExists(file + '.bak-tokensaver')) fileDeleted = fileDeleted || !fs.existsSync(file);
  let forwarders = 0;
  for (const f of QODER_FORWARDERS) if (rmIfExists(path.join(hooksDir, f))) forwarders++;
  rmdirIfEmpty(hooksDir);
  rmdirIfEmpty(userDir);
  return { host: 'Qoder', file, touched: groups > 0 || forwarders > 0 || fileDeleted, groups, forwarders, fileDeleted };
}

/** 摘除 TRAE 用户级钩子(~/.trae-cn/hooks.json,Claude 分组格式;trae 无转发器文件,只摘配置条目)。
 *  按 isCodeIndexHookRef 识别本模块 command(绝对路径含 code-index/),他牌条目保留;
 *  文件只剩 {version,hooks:{}} 骨架则整删(注册时新建的空壳不留)。 */
export function uninstallTraeUserHooks({ home = os.homedir() } = {}) {
  const file = path.join(home, '.trae-cn', 'hooks.json');
  const cfg = readJson(file);
  let groups = 0;
  let fileDeleted = false;
  if (cfg && typeof cfg === 'object' && cfg.hooks && typeof cfg.hooks === 'object') {
    for (const key of Object.keys(cfg.hooks)) {
      if (!Array.isArray(cfg.hooks[key])) continue;
      const before = cfg.hooks[key].length;
      cfg.hooks[key] = dropHookGroups(cfg.hooks[key], (h) => isCodeIndexHookRef(h?.command));
      groups += before - cfg.hooks[key].length;
      if (!cfg.hooks[key].length) delete cfg.hooks[key];
    }
    const skeletonOnly = Object.keys(cfg).every(k => k === 'version' || k === 'hooks') && Object.keys(cfg.hooks).length === 0;
    if (skeletonOnly) { rmIfExists(file); fileDeleted = true; }
    else fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
  }
  // 20261218-S3-F4(2026-12-20 T3):删 hooks.json 后递归清空目录 ~/.trae-cn(无转发器文件,像 cursor/qoder 分支)
  rmdirIfEmpty(path.join(home, '.trae-cn'));
  return { host: 'TRAE', file, touched: groups > 0 || fileDeleted, groups, forwarders: 0, fileDeleted };
}

// ---------- 步骤 4:AGENTS.md ----------

/** 剥段函数已抽到 agentsSections.mjs(2026-12-04 单仓退订清理:init --set-roots 移除 root 时也用
 *  同一实现;uninit 转发导出保持消费方/test 零改动,行为与原 uninit 本体逐行一致)。
 *  stripAgentsFile 转发版默认注入本模块旁的 output-diet.md 模板路径——原 uninit 本体按 here 解析
 *  模板(精确块匹配优先),单参调用必须与旧行为一致(否则退化路径残留标题,rootB 判 clean 不判 deleted)。 */
import { stripAgentsFile as _stripAgentsFile, stripDietSection as _stripDietSection } from './agentsSections.mjs';
export function stripAgentsFile(agentsPath, opts = {}) {
  return _stripAgentsFile(agentsPath, { dietTemplatePath: path.join(here, 'output-diet.md'), ...opts });
}
export function stripDietSection(content, dietTemplatePath) {
  // 原本体按 here 找模板(闭包);转发版默认注入同一路径,显式传参可覆盖(签名向后兼容)。
  return _stripDietSection(content, dietTemplatePath || path.join(here, 'output-diet.md'));
}
export { stripDisciplineSection, stripPonytailSection, stripGuidanceSection } from './agentsSections.mjs';

// ---------- 主流程 ----------

function collectRoots() {
  const roots = [];
  const repoRoot = findGitRoot(here) || findGitRoot(process.cwd());
  if (repoRoot) roots.push(repoRoot);
  const cfg = readJson(path.join(DATA_DIR, 'code-index.config.json'));
  for (const r of (cfg && Array.isArray(cfg.roots) ? cfg.roots : [])) {
    const p = path.resolve(r);
    if (!roots.includes(p)) roots.push(p);
  }
  return roots;
}

/** 移除 init 播种的虚拟供应商条目(ZCode=tokenSaverModel,连同 providerOrder/modelRules 引用;
 *  Qoder=tokensaver-auto,providers 键下条目),真实供应商与其他配置不动。 */
export function removeVirtualProviderEntry({ home = os.homedir(), providerId = 'tokenSaverModel', qoder = false, zcodeV2Dir = null } = {}) {
  let file;
  if (qoder) {
    // 2026-12-04 用户裁定:只清国内版 ~/.qoder-cn(国际版目录不做任何卸载动作)
    file = path.join(home, QODER_USER_DIR, 'settings.json');
  } else {
    // 路径自适应(2026-11-08):迁移数据路径后虚拟条目在新 v2 目录,恒读默认 ~/.zcode/v2 清不掉。
    // 定序与快照同源:zcodeV2Dir 显式传入 > home 显式非默认主目录(测试旧拼接)> resolveZcodeV2Dir 探测。
    const v2 = zcodeV2Dir
      || (home && home !== os.homedir() ? path.join(home, '.zcode', 'v2') : resolveZcodeV2Dir().dir);
    file = path.join(v2, 'provider_config.json');
  }
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (!raw) return { removed: false, note: qoder ? '无 Qoder settings.json' : '无 provider_config' };
  let pc;
  try { pc = JSON.parse(raw); } catch { return { removed: false, note: '宿主配置非合法 JSON,不动' }; }
  if (qoder) {
    if (!pc || typeof pc !== 'object' || !pc.providers || typeof pc.providers !== 'object' || !pc.providers[providerId]) return { removed: false, note: '无该条目' };
    fs.copyFileSync(file, file + '.bak-tokensaver');
    delete pc.providers[providerId];
    // 20261218-S3-F1(2026-12-20 T3):删条目后成空骨架(只剩 hooks/providers 且都空)⇒ 整文件删(不留空壳);
    // uninstallQoderUserHooks 先跑已把 hooks 清空,此处在 removeVirtualProviderEntry 后补最后一刀。
    const emptyAfter = Object.keys(pc).every(k => k === 'hooks' || k === 'providers')
      && (!pc.hooks || Object.keys(pc.hooks).length === 0)
      && (!pc.providers || Object.keys(pc.providers).length === 0);
    if (emptyAfter) {
      rmIfExists(file);
      rmIfExists(file + '.bak-tokensaver'); // 20261218-S3-F1:整删时连带清备份(含旧配置全文,不留残留)
    } else fs.writeFileSync(file, JSON.stringify(pc, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
    return { removed: true, file, skeletonDeleted: emptyAfter };
  }
  const rules = pc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules) || !rules.some((r) => r?.providerId === providerId)) return { removed: false, note: '无该条目' };
  fs.copyFileSync(file, file + '.bak-tokensaver');
  pc.config.providerConfigRules.providerRules = rules.filter((r) => r?.providerId !== providerId);
  if (Array.isArray(pc.config.providerOrder)) pc.config.providerOrder = pc.config.providerOrder.filter((id) => id !== providerId);
  const modelRules = pc.config.modelConfigRules?.providerModelRules;
  if (Array.isArray(modelRules)) pc.config.modelConfigRules.providerModelRules = modelRules.filter((x) => x?.providerId !== providerId);
  fs.writeFileSync(file, JSON.stringify(pc, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
  return { removed: true, file };
}

/** S14-R3-T10(2026-12-20):运行时痕迹清理抽成真实导出函数(卸载主流程与测试同源调用)。
 *  只删运行期状态文件(data/.prefetch-last.json),不动 data/ 其余(索引/节约账/read-guard 记录)。 */
export function cleanRuntimeTrace({ dataDir = DATA_DIR } = {}) {
  const removedPrefetch = rmIfExists(path.join(dataDir, '.prefetch-last.json'));
  return { removedPrefetch, dataDir };
}

function main() {
  say('==== TokenSaver 卸载部署 ====');

  say('[1/5] 读取部署清单(data/code-index.config.json)');
  const roots = collectRoots();
  if (!roots.length) say('  [warn] 未找到任何已部署项目(无 roots、无 git 根)');
  else say(`  [ok] ${roots.length} 个项目:${roots.map(r => path.basename(r)).join(', ')}`);

  say('[2/5] 移除用户级钩子(无 workspace 信任门控的那份)');
  const zk = uninstallZcodeUserHooks();
  say(`  [ok] ZCode:${zk.touched ? `移除 ${zk.groups} 组钩子` : '无本模块钩子'}${zk.fileDeleted ? ',空壳配置已删除' : ''}(${zk.file})`);
  const vp = removeVirtualProviderEntry();
  say(`  [ok] ZCode:${vp.removed ? '已移除虚拟供应商条目 tokenSaverModel' : `虚拟供应商条目:${vp.note}`}`);
  const cu = uninstallCursorUserHooks();
  say(`  [ok] Cursor:${cu.touched ? `移除 ${cu.groups} 组钩子、${cu.forwarders} 个转发器` : '无本模块钩子'}${cu.fileDeleted ? ',空壳配置已删除' : ''}(${cu.file})`);
  const qd = uninstallQoderUserHooks();
  say(`  [ok] Qoder:${qd.touched ? `移除 ${qd.groups} 组钩子、${qd.forwarders} 个转发器` : '无本模块钩子'}${qd.fileDeleted ? ',空壳配置已删除' : ''}(${qd.file})`);
  const vq = removeVirtualProviderEntry({ providerId: 'tokensaver-auto', qoder: true });
  say(`  [ok] Qoder:${vq.removed ? '已移除虚拟供应商条目 tokensaver-auto' : `虚拟供应商条目:${vq.note}`}`);
  const tr = uninstallTraeUserHooks();
  say(`  [ok] TRAE:${tr.touched ? `移除 ${tr.groups} 组钩子` : '无本模块钩子'}${tr.fileDeleted ? ',空壳配置已删除' : ''}(${tr.file})`);
  for (const id of ['claude-code', 'codex']) {
    const u = uninstallPlanHost({ id, home: os.homedir(), isOurs: isCodeIndexHookRef });
    say(`  [ok] ${HOSTS[id].label}:${u.removed ? `移除 ${u.groups} 组钩子` : '无本模块钩子'}(${u.file})`);
  }
  for (const id of Object.keys(BRIDGE_FORWARDERS)) {
    const b = removeBridge({ id, home: os.homedir() });
    const a = HOSTS[id].routing.removeAuto({ home: os.homedir(), writeFile: atomicWriteFileSync });
    say(`  [ok] ${HOSTS[id].label}:${b.removed ? '桥已删' : '无桥'}${a.removed ? ',虚拟模型已摘' : ''}`);
  }

  say('[3/5] 清理各项目工作区钩子残留');
  for (const r of roots) {
    const name = path.basename(r);
    if (!fs.existsSync(r)) { say(`  [skip] [${name}] 目录不存在`); continue; }
    cleanZcodeWorkspaceHooks(r);
    cleanCursorWorkspaceHooks(r);
    cleanQoderWorkspaceHooks(r);
  }

  say('[4/5] 还原各项目 AGENTS.md(剥除注入段,保留用户内容)');
  for (const r of roots) {
    const name = path.basename(r);
    const agentsPath = path.join(r, 'AGENTS.md');
    const st = stripAgentsFile(agentsPath);
    if (st === 'absent') say(`  [skip] [${name}] 无 AGENTS.md`);
    else if (st === 'no-injection') say(`  [skip] [${name}] 无注入内容`);
    else if (st === 'deleted') say(`  [ok] [${name}] 文件仅含注入内容,已整文件删除`);
    else say(`  [ok] [${name}] 已剥除纪律段与输出纪律段(含旧 ponytail),用户内容保留`);
  }

  say('[5/5] 清理运行时痕迹');
  const rt = cleanRuntimeTrace();
  if (rt.removedPrefetch) say('  [ok] data/.prefetch-last.json 已删除');
  else say('  [skip] 无预取状态');

  const mx = uninstallMemorix();
  const mxMcp = removeMemorixMcp();
  const qxMcp = removeQoderMemorixMcp();
  const cxMcp = removeCursorMemorixMcp();
  const txMcp = removeTraeMemorixMcp();
  const dxMcp = removeClaudeDesktopMcp();
  const extraMcp = ['claude-code', 'codex', 'pi', 'opencode'].map((id) => removeHostMcp({ id, home: os.homedir() }));
  const extraMcpNote = extraMcp.filter((r) => r.removed).map((r) => path.basename(r.file)).join(',');
  say(`  [${mx.removedPkg || mx.removedCfg ? 'ok' : 'skip'}] Memorix:${mx.removedPkg ? '已删本地包(code-index/vendor/memorix)' : '未装/卸载跳过'}${mx.removedCfg ? ',config.toml 已删' : ''}${mxMcp.removed ? ',ZCode MCP 注册已摘' : ''}${qxMcp.removed ? ',Qoder MCP 注册已摘' : ''}${cxMcp.removed ? ',Cursor MCP 注册已摘' : ''}${txMcp.removed ? ',TRAE MCP 注册已摘' : ''}${dxMcp.removed ? ',Claude Desktop MCP 注册已摘' : ''}${extraMcpNote ? `,${extraMcpNote} MCP 已摘` : ''};数据目录 ~/.memorix/ 保留(手动可删);全局 npm 环境不动(自装的全局 memorix 不代卸)`);

  say('============ 卸载完成 ============');
  say('未动:data/(索引、节约账、read-guard 记录)、code-index/ 本体、CODE_MAP.md、.gitignore、用户自己的 skills 与其他工具的钩子');
  say('保留:用户级环境变量 OLLAMA_MAX_LOADED_MODELS(init 设=5,良性 Ollama 驻留调优、可能用户自设,不回退)');
  say('需要彻底清数据请手动删除 data/;重新部署:node init.mjs');
}

const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) main();

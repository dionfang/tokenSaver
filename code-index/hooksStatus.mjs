#!/usr/bin/env node
/**
 * 用户级钩子与进程内桥的接线状态判定(tray 方案 §5.3.4)。
 *   node hooksStatus.mjs [--home <dir>]     # stdout JSON;exit 恒 0(只读,托盘解析 stdout)
 * 单一真源铁律:谓词复用 init.mjs 现成 export(isOurZcodeHook/isCodeIndexHookRef),判定=写入逻辑的镜像,
 * 禁止复制正则;数据面只读宿主配置与转发器文件,不 import modelStatus(避免拉起 Ollama 探测,§20.2-P3-3)。
 * 灯口径:🟢 预期事件全到位且指向文件存在 / 🔴 缺事件或缺文件或配置损坏 / ⚪ 宿主未装(配置文件不存在,不判红)。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isOurZcodeHook, isCodeIndexHookRef, qoderUserDir, USER_FORWARDER_FILES, traeHookPlan } from './init.mjs';
import { bridgeInstalled } from './hostInstall.mjs';

const TRAE_PLAN = traeHookPlan();

/** init.mjs 各端装配的预期事件清单(判定=写入镜像;改动 rewrite*UserHooks 时同步此表)。
 *  键集合=已接入宿主真源:tray/src/util/toolRegistry.mjs CONNECTED_TOOLS 是本表的受控防御镜像
 *  (面板建行/修复白名单用),两侧集合相等由 test/tray/hooksStatus.test.mjs 源码断言兜底;
 *  新增宿主时同步两侧并跑该断言。
 *  阶段二(2026-12-04):EXPECTED_EVENTS/MIN_OURS 从各宿主 HostSpec.hookPlan/minOurs(经 init 的
 *  HOSTS 注册表)派生——判定与写入自此同源,hookPlan 改动自动反映;表值与原手抄表逐项一致。 */
import { HOSTS } from './hosts/index.mjs';
// postToolUseFailure 在 cursor HostSpec 的 failureNudge 字段(不在 hookPlan 主表),事件集须并入;
// cursor 计划里的 stop/preCompact(回合结算/压缩边界)原判定表不查——按原表口径排除(判定行为零变化,
// 其接线由 deploySync 与 stop/preCompact 各自的门守)。其余宿主计划事件全量派生。
const eventsOf = (spec, opts = {}) => {
  const all = [...new Set([...spec.hookPlan({ moduleDir: null }).map((g) => g.event), ...(spec.failureNudge ? [spec.failureNudge.event] : [])])];
  return opts.exclude ? all.filter((e) => !opts.exclude.includes(e)) : all;
};
export const EXPECTED_EVENTS = {
  zcode: eventsOf(HOSTS.zcode),
  cursor: eventsOf(HOSTS.cursor, { exclude: ['stop', 'preCompact'] }),
  qoder: eventsOf(HOSTS.qoder),
  trae: [...new Set(TRAE_PLAN.map((g) => g.event))],
  'claude-code': eventsOf(HOSTS['claude-code']),
  codex: eventsOf(HOSTS.codex),
  pi: eventsOf(HOSTS.pi),
  opencode: eventsOf(HOSTS.opencode),
};

/** 每个事件至少要有这么多条本模块钩子(与 init rewrite* 写入条数一致,含路A memorix 记忆钩子)。
 *  只要求「有一条」会把少挂一组(如 PostToolUse 只剩 read-nudge)判成绿。
 *  路A(2026-11-25):memorix-hook 追加挂载后各事件 +1(SessionStart/UserPromptSubmit/PostToolUse/Stop 等)。
 *  阶段二:MIN_OURS 真源=HostSpec.minOurs(zcode/qoder/cursor);trae 走计划双向精确比对不需要该表。 */
const MIN_OURS = {
  zcode: HOSTS.zcode.minOurs,
  cursor: HOSTS.cursor.minOurs,
  qoder: HOSTS.qoder.minOurs,
};

const readJson = (file) => {
  if (!fs.existsSync(file)) return { missing: true };
  try { return { cfg: JSON.parse(fs.readFileSync(file, 'utf8')) }; }
  catch (e) { return { broken: String(e.message).slice(0, 120) }; }
};

/** 从命令串提取 .mjs 脚本路径(`node C:/x/y.mjs` / `C:\Users\First Last\...` / 引号包裹)。
 *  旧正则 `[^\s"']+` 在用户目录含空格时截断 → brokenRefs 误红。
 *  盘符路径必须带 `[A-Za-z]:` 前缀,禁止裸 `/Users/...` 从 `C:/Users` 中误切。 */
export function scriptRefsIn(cmd) {
  const s = String(cmd || '');
  const out = [];
  for (const m of s.matchAll(/"([^"]+\.mjs)"|'([^']+\.mjs)'/g)) out.push(m[1] || m[2]);
  if (out.length) return [...new Set(out)];
  // Windows 盘符绝对路径(路径段内允许空格)
  for (const m of s.matchAll(/[A-Za-z]:(?:[\\/][^\\/:*?"<>|\r\n]+)*[\\/][^\\/:*?"<>|\r\n]+\.mjs/g)) out.push(m[0]);
  // POSIX 绝对路径(仅空白后的 / 起头,避免吃到 C:/ 的尾巴)
  for (const m of s.matchAll(/(?:^|[\s])(\/(?:[^\/\s:*?"<>|\r\n]+\/)*[^\/\s:*?"<>|\r\n]+\.mjs)/g)) out.push(m[1]);
  // 相对 hooks/foo.mjs(仅当还没有绝对命中;避免空格路径段被二次切成假相对路径)
  if (!out.length) {
    for (const m of s.matchAll(/(?:^|[\s])((?:[\w.-]+[\\/])+[\w.-]+\.mjs)(?=\s|$)/g)) out.push(m[1]);
  }
  return [...new Set(out)];
}

const lamp = (host, configPath, cfgRes, detail) => {
  if (cfgRes.missing) return { host, state: 'absent', form: null, missingEvents: [], brokenRefs: [], forwardersMissing: [], configPath };
  const { missingEvents = [], brokenRefs = [], forwardersMissing = [], form = null, totalEvents = 0, fullyMissing = 0 } = detail;
  // 三态(2026-11-25 用户裁定):完整=绿 / 部分缺失=黄 / 完全未装(所有事件零钩子)或配置损坏=红。
  // 部分缺失=有 missingEvents 但非全部事件都零钩子(基础钩子在、memorix 缺等);完全未装=全部事件零钩子。
  let state;
  if (cfgRes.broken) state = 'red';
  else if (!missingEvents.length && !brokenRefs.length && !forwardersMissing.length) state = 'green';
  else if (totalEvents > 0 && fullyMissing >= totalEvents) state = 'red'; // 完全未装任何钩子
  else state = 'yellow'; // 部分缺失
  return { host, state, form, missingEvents, brokenRefs, forwardersMissing, configPath, ...(cfgRes.broken ? { note: `JSON 解析失败:${cfgRes.broken}` } : {}) };
};

function assessZcode(home) {
  const configPath = HOSTS.zcode.configPathOf(home); // 与 init 写入同取(HostSpec 路径单源)
  const cfgRes = readJson(configPath);
  if (cfgRes.missing || cfgRes.broken) return lamp('zcode', configPath, cfgRes, {});
  const events = cfgRes.cfg?.hooks?.events && typeof cfgRes.cfg.hooks.events === 'object' ? cfgRes.cfg.hooks.events : {};
  const missingEvents = [], brokenRefs = [];
  let form = 'node';
  let fullyMissing = 0;
  for (const ev of EXPECTED_EVENTS.zcode) {
    const groups = Array.isArray(events[ev]) ? events[ev] : [];
    const ours = groups.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : [])).filter(isOurZcodeHook);
    const need = MIN_OURS.zcode[ev] ?? 1;
    if (ours.length === 0) fullyMissing++;
    if (ours.length < need) { missingEvents.push(ev); continue; }
    for (const h of ours) {
      form = h.command === 'node' ? form : 'relay'; // relay 形:command=中继 exe,脚本在 args[0];node 形:直启
      for (const ref of [...(h.command !== 'node' ? [h.command] : []), ...(Array.isArray(h.args) ? h.args.filter((a) => typeof a === 'string' && a.endsWith('.mjs')) : [])]) {
        if (!fs.existsSync(ref)) brokenRefs.push(ref);
      }
    }
  }
  return lamp('zcode', configPath, cfgRes, { missingEvents, brokenRefs, form, totalEvents: EXPECTED_EVENTS.zcode.length, fullyMissing });
}

/** Cursor/Qoder 共用:判 ours=isCodeIndexHookRef(command)。Cursor 单层(hooks.<event>=[hook]),
 *  Qoder 双层(hooks.<event>=[{hooks:[hook]}],与 init 的 prepend(事件,{hooks:[qoderCmd…]) 对应)→ 两层兼容展开。 */
function assessForwarderHost({ host, configPath, cfgRes, hooksRoot, expected, forwarders }) {
  if (cfgRes.missing || cfgRes.broken) return lamp(host, configPath, cfgRes, {});
  const hooks = cfgRes.cfg?.hooks && typeof cfgRes.cfg.hooks === 'object' ? cfgRes.cfg.hooks : {};
  const missingEvents = [], brokenRefs = [], forwardersMissing = [];
  let fullyMissing = 0;
  for (const ev of expected) {
    const entries = Array.isArray(hooks[ev]) ? hooks[ev] : [];
    const ours = entries
      .flatMap((e) => (Array.isArray(e?.hooks) ? e.hooks : [e]))
      .filter((h) => isCodeIndexHookRef(h?.command));
    const need = MIN_OURS[host]?.[ev] ?? 1;
    if (ours.length === 0) fullyMissing++;
    if (ours.length < need) { missingEvents.push(ev); continue; }
    for (const h of ours) for (const ref of scriptRefsIn(h.command)) if (!fs.existsSync(ref)) brokenRefs.push(ref);
  }
  for (const f of forwarders) if (!fs.existsSync(path.join(hooksRoot, f))) forwardersMissing.push(f);
  return lamp(host, configPath, cfgRes, { missingEvents, brokenRefs, forwardersMissing, form: 'node', totalEvents: expected.length, fullyMissing });
}

const assessCursor = (home) => assessForwarderHost({
  host: 'cursor',
  configPath: path.join(home, '.cursor', 'hooks.json'),
  cfgRes: readJson(path.join(home, '.cursor', 'hooks.json')),
  hooksRoot: path.join(home, '.cursor', 'hooks'),
  expected: EXPECTED_EVENTS.cursor,
  forwarders: [...USER_FORWARDER_FILES.cursor.current],
});

const assessQoder = (home) => {
  const userDir = qoderUserDir(home);
  return assessForwarderHost({
    host: 'qoder',
    configPath: path.join(userDir, 'settings.json'),
    cfgRes: readJson(path.join(userDir, 'settings.json')),
    hooksRoot: path.join(userDir, 'hooks'),
    expected: EXPECTED_EVENTS.qoder,
    forwarders: [...USER_FORWARDER_FILES.qoder.current],
  });
};

const assessTrae = (home) => {
  const configPath = path.join(home, '.trae-cn', 'hooks.json');
  const cfgRes = readJson(configPath);
  if (cfgRes.missing || cfgRes.broken) return lamp('trae', configPath, cfgRes, {});
  const hooks = cfgRes.cfg?.hooks && typeof cfgRes.cfg.hooks === 'object' ? cfgRes.cfg.hooks : {};
  const missingEvents = [], brokenRefs = [];
  let fullyMissing = 0;
  for (const ev of EXPECTED_EVENTS.trae) {
    const entries = Array.isArray(hooks[ev]) ? hooks[ev] : [];
    const actual = entries.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : [])
      .filter((h) => isCodeIndexHookRef(h?.command))
      .map((h) => ({ matcher: g.matcher, type: h.type, command: h.command, timeout: h.timeout })));
    if (!actual.length) fullyMissing++;
    const unmatched = [...actual];
    let complete = true;
    for (const g of TRAE_PLAN.filter((item) => item.event === ev)) for (const h of g.hooks) {
      const idx = unmatched.findIndex((a) => a.matcher === g.matcher && a.type === h.type && a.command === h.command && a.timeout === h.timeout);
      if (idx < 0) complete = false;
      else unmatched.splice(idx, 1);
    }
    if (unmatched.length) complete = false; // 计划完整但残留旧钩子同样判黄;第三方条目已在 actual 外排除
    if (!complete) missingEvents.push(ev);
    for (const h of actual) for (const ref of scriptRefsIn(h.command)) if (!fs.existsSync(ref)) brokenRefs.push(ref);
  }
  return lamp('trae', configPath, cfgRes, { missingEvents, brokenRefs, forwardersMissing: [], form: 'node', totalEvents: EXPECTED_EVENTS.trae.length, fullyMissing });
};

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

/** Claude Code / Codex:与 TRAE 相同的分组精确比对。计划命令含本机 moduleDir。 */
function assessPlanHost(id, home) {
  const spec = HOSTS[id];
  const configPath = spec.configPathOf(home);
  const cfgRes = readJson(configPath);
  if (cfgRes.missing || cfgRes.broken) return lamp(id, configPath, cfgRes, {});
  if (cfgRes.cfg?.disableAllHooks === true) {
    const events = EXPECTED_EVENTS[id];
    return { ...lamp(id, configPath, {}, { missingEvents: events, totalEvents: events.length, fullyMissing: events.length }), note: '宿主配置已禁用全部钩子' };
  }
  const plan = spec.hookPlan({ moduleDir });
  const commands = new Set(plan.flatMap((g) => g.hooks.map((h) => h.command)));
  // 同名用户脚本不属于安装计划;兼顾旧布局带 --host 的命令与本布局遗留刷新钩子。
  const isManaged = (cmd) => typeof cmd === 'string' && (commands.has(cmd)
    || (isCodeIndexHookRef(cmd) && cmd.endsWith(` --host ${id}`))
    || cmd === `node "${path.join(moduleDir, 'snapshot-refresh.mjs').split(path.sep).join('/')}"`);
  const hooks = cfgRes.cfg?.hooks && typeof cfgRes.cfg.hooks === 'object' ? cfgRes.cfg.hooks : {};
  const missingEvents = [];
  const brokenRefs = [];
  let fullyMissing = 0;
  // rewritePlanHost 会清除计划外的旧钩子;检测也要检查这些事件,不把重复执行误报为健康。
  for (const ev of new Set([...EXPECTED_EVENTS[id], ...Object.keys(hooks)])) {
    const entries = Array.isArray(hooks[ev]) ? hooks[ev] : [];
    const actual = entries.flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : [])
      .filter((h) => isManaged(h?.command))
      .map((h) => ({ matcher: g.matcher, type: h.type, command: h.command, timeout: h.timeout })));
    if (!actual.length && EXPECTED_EVENTS[id].includes(ev)) fullyMissing++;
    const unmatched = [...actual];
    let complete = true;
    for (const g of plan.filter((item) => item.event === ev)) for (const h of g.hooks) {
      const idx = unmatched.findIndex((a) => a.matcher === g.matcher && a.type === h.type && a.command === h.command && a.timeout === h.timeout);
      if (idx < 0) complete = false;
      else unmatched.splice(idx, 1);
    }
    if (unmatched.length) complete = false;
    if (!complete) missingEvents.push(ev);
    for (const h of actual) for (const ref of scriptRefsIn(h.command)) if (!fs.existsSync(ref)) brokenRefs.push(ref);
  }
  return lamp(id, configPath, cfgRes, { missingEvents, brokenRefs, forwardersMissing: [], form: 'node', totalEvents: EXPECTED_EVENTS[id].length, fullyMissing });
}

/** Pi / OpenCode:桥与安装模板一致且计划脚本均在位才绿;文件不在=未装(灰)。 */
function assessBridgeHost(id, home) {
  const configPath = HOSTS[id].configPathOf(home);
  if (!fs.existsSync(configPath)) return lamp(id, configPath, { missing: true }, {});
  if (!bridgeInstalled(id, home, moduleDir)) {
    return lamp(id, configPath, {}, { missingEvents: ['bridge'], brokenRefs: [], forwardersMissing: [], totalEvents: 1, fullyMissing: 1 });
  }
  const refs = HOSTS[id].hookPlan({ moduleDir }).flatMap((g) => g.hooks.flatMap((h) => scriptRefsIn(h.command)));
  const brokenRefs = [...new Set(refs)].filter((ref) => !fs.existsSync(ref));
  return lamp(id, configPath, {}, { brokenRefs, form: 'bridge', totalEvents: 1 });
}

/** 纯判定(供单测与 CLI)。 */
export function assessHooksStatus({ home = os.homedir() } = {}) {
  return {
    zcode: assessZcode(home), cursor: assessCursor(home), qoder: assessQoder(home), trae: assessTrae(home),
    'claude-code': assessPlanHost('claude-code', home), codex: assessPlanHost('codex', home),
    pi: assessBridgeHost('pi', home), opencode: assessBridgeHost('opencode', home),
  };
}

const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) {
  const homeIdx = process.argv.indexOf('--home');
  const home = homeIdx > -1 ? process.argv[homeIdx + 1] : os.homedir();
  console.log(JSON.stringify(assessHooksStatus({ home }), null, 1));
}

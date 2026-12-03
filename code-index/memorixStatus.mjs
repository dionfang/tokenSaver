#!/usr/bin/env node
/**
 * Memorix 跨会话记忆状态判定(B2,2026-11-25;托盘状态面板接入点,照 hooksStatus.mjs 契约)。
 *   node memorixStatus.mjs [--home <dir>] [--project <root>]   # stdout JSON;exit 恒 0(只读,托盘解析 stdout)
 *
 * 采集:spawn memorix CLI `status --json` + `doctor --json`(只取 stdout,日志走 stderr;
 *   extractMemorixJson 防御性提取,B1 已实测闭环)。归一成面板灯契约:
 *   { installed, cliPath, embedding:{state,provider,dimensions}, observations:{total,active},
 *     data:{backend,healthy}, codeMemory:{files,symbols,edges,freshness,state}, maintenance:{pending,failed,state},
 *     conflicts:{found,state}, issues:[], mcp:{registered}, version }
 * 灯口径(照 hooksLamps):拿不到结果/未安装=absent 不判红;装了但嵌入 off=yellow(功能降级非故障)。
 * 纯函数 normalizeMemorixStatus 导出供单测(假 JSON 注入,不 spawn 真 CLI)。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractMemorixJson } from './init.mjs';
import { resolveMemorixPathCli } from './memorix-hook.mjs'; // PATH 兜底单源(转发器与托盘同一实现;本文件不被 hook 反向 import,无环)
import { resolveLayout, PROXY_PORT } from './config.mjs'; // auto 灯数据目录兜底单源(20261126;config 不 import 本文件,无环)
import { resolveZcodeV2Dir, isAutoModelName } from './virtualProvider.mjs'; // auto 虚拟条目检测(20261128;virtualProvider 不 import 本文件,无环)

const here = path.dirname(fileURLToPath(import.meta.url));

/** 解析 memorix CLI 入口:packed resources(装机态)→ staged(开发态)→ 本地 node_modules
 *  (CLI 安装态,2026-11-25 本地化:不占全局 npm)→ PATH 兜底(存量全局安装兼容)。
 *  返回 {command, args, source} 或 null(未安装)。纯路径探测,不执行。 */
export function resolveMemorixCli({ resourcesPath = null, home = os.homedir(), moduleDir = here, platform = process.platform, probeFn = null, stagedEntry = null } = {}) {
  // 20261125 修复(0.2.26 测试机全灰):poller spawn 本微 CLI 不带 --resources,装机态 resourcesPath=null
  // 会跳过 packed 探测(staged 路径拼 ../tray 在装机目录永不存在、测试机 PATH 无 memorix)→ 恒 absent。
  // packed 布局下本文件恒在 resources/node_modules/code-index/,据模块目录后缀自推 resources 根
  // (单源,免调用方接线;moduleDir 注入供单测模拟装机布局)。
  if (!resourcesPath) {
    const parent = path.dirname(moduleDir);
    if (path.basename(moduleDir) === 'code-index' && path.basename(parent) === 'node_modules') resourcesPath = path.dirname(parent);
  }
  // packed 布局:resources/node_modules/memorix/dist/cli/index.js(electron-builder extraResources)
  if (resourcesPath) {
    const packed = path.join(resourcesPath, 'node_modules', 'memorix', 'dist', 'cli', 'index.js');
    if (fs.existsSync(packed)) return { command: process.execPath, args: [packed], source: 'packed' };
  }
  // 开发态:本仓 tray/build/memorix-staged(staging 产物)。stagedEntry 注入供单测(否则开发机恒命中,走不到 PATH 分支)
  const staged = stagedEntry || path.join(here, '..', 'tray', 'build', 'memorix-staged', 'node_modules', 'memorix', 'dist', 'cli', 'index.js');
  if (fs.existsSync(staged)) return { command: process.execPath, args: [staged], source: 'staged' };
  // CLI 本地安装态:code-index/vendor/memorix(init installMemorixLocal 隔离区产物)
  const local = path.join(moduleDir, 'vendor', 'memorix', 'node_modules', 'memorix', 'dist', 'cli', 'index.js');
  if (fs.existsSync(local)) return { command: process.execPath, args: [local], source: 'local' };
  // PATH 上的 memorix(存量全局安装兼容,最后一跳)。2026-11-26 与转发器同病修复:
  // 此前直接返回命令名,Windows 上 spawn .cmd 不带 shell 报 EINVAL、裸 memorix 报 ENOENT(实测 Node 22.19)
  // → 托盘记忆灯恒灰。现收敛到 memorix-hook 的 resolveMemorixPathCli 单源(该处解析真实 JS 入口;
  // memorix-hook 不反向 import 本文件,无环),这里只补 source 标签。解析不出 → null(未安装)。
  const viaPath = resolveMemorixPathCli({ platform, probe: probeFn || null });
  return viaPath ? { ...viaPath, source: 'path' } : null;
}

/** 读 ~/.memorix/config.toml [embedding] 的 base_url/model(极简解析,只认本工具生成的平铺键)。
 *  读不到返回 null(探活跳过,灯回落 doctor 口径)。 */
export function memorixEmbeddingEndpoint({ home = os.homedir() } = {}) {
  try {
    const text = fs.readFileSync(path.join(home, '.memorix', 'config.toml'), 'utf8');
    const lines = text.split('\n');
    const s = lines.findIndex((l) => l.trim() === '[embedding]');
    if (s < 0) return null;
    let baseUrl = null, model = null;
    for (let i = s + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) break;
      const m = /^\s*(base_url|model)\s*=\s*"([^"]*)"/.exec(lines[i]);
      if (m?.[1] === 'base_url') baseUrl = m[2];
      if (m?.[1] === 'model') model = m[2];
    }
    return baseUrl ? { baseUrl, model } : null;
  } catch { return null; }
}

/** 读 ~/.memorix/config.toml [memory.llm] 段(蒸馏 LLM,2026-11-30 起单源;面板回显用):provider/model/base_url
 *  平铺键极简解析(与 memorixEmbeddingEndpoint 同口径);api_key 不回显(只回 configured: true/false,
 *  面板只需知道配没配 key,不把密钥读进渲染层)。读不到/无段 → null。 */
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

/** 端点真探活(2026-11-25 审查修复):doctor/status 的 ready 可由维度缓存判出(loadCachedDims 命中即建 provider,
 *  不发网络请求),端点死了灯仍绿=假绿。这里对 base_url 发一次真实 /embeddings 微请求兜底。
 *  2026-11-25 二修(自咬循环):4s 超时 × 冷加载窗口(加载+排队可达 4s+)必撞 → 499 断开 → Ollama 记
 *  "llm server error"+aborting load → 探针自己制造加载中止(实测 22:50:51 4.12s 499 即此因)。改为:
 *  ①超时 4s→12s(覆盖冷加载排队;探活低频,不抢时不敏感);②fail-open 分级——超时/断开返回 null(探针
 *  未能完成判定),不返回 false,仅明确 HTTP 响应(4xx/5xx)才判 false。灯口径: null=未知(不吃缓存翻红),
 *  false=确证不可达才红。
 *  返回 true/false/null;探活函数可注入供单测。 */
export async function probeMemorixEndpoint({ home = os.homedir(), timeoutMs = 12_000, fetchFn = fetch } = {}) {
  const ep = memorixEmbeddingEndpoint({ home });
  if (!ep) return null; // 无配置=不探(灯回落 doctor 口径)
  try {
    const r = await fetchFn(`${ep.baseUrl.replace(/\/+$/, '')}/embeddings`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer none' },
      body: JSON.stringify({ model: ep.model || 'probe', input: 'probe' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return r.ok;
  } catch (e) {
    // 超时/连接被拒=探测未完成(极可能撞冷加载窗口),不判死;其余网络错也不判死(端点死由 HTTP 码确证)
    return null;
  }
}

/** 从 CLI 解析结果回溯 memorix 真实 package.json 版本(20261126):CLI 入口(JS 路径在 cli.args 首个
 *  .js)沿目录链向上找 node_modules/memorix/package.json(packed/vendor/staged/全局 npm 同构);
 *  读不到(裸命令名/自装布局)返回 null。纯函数供单测(entryPath/readFile 注入)。 */
export function memorixCliPackageVersion(cli, { readFile = (p) => JSON.parse(fs.readFileSync(p, 'utf8')) } = {}) {
  const entry = Array.isArray(cli?.args) ? cli.args.find((a) => typeof a === 'string' && /\.js$/i.test(a)) : null;
  if (!entry) return null;
  let dir = path.dirname(path.resolve(entry));
  for (let i = 0; i < 8; i++) {
    // 入口在 <pkg>/dist/cli/index.js → package.json 在入口向上最多三级;沿链找 node_modules/memorix/package.json
    const cand = path.join(dir, 'package.json');
    if (path.basename(path.dirname(dir)) === 'memorix' || path.basename(dir) === 'memorix') {
      try {
        const pkg = readFile(cand);
        if (pkg && typeof pkg === 'object' && typeof pkg.version === 'string') return pkg.version;
      } catch { /* 继续向上 */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

/** 归一 memorix status+doctor JSON → 面板灯契约(纯函数,单测注入假 JSON)。
 *  status/doctor 任一缺失按可得字段降级;全缺=installed:false。
 *  endpointUp(可选,true/false/null):端点真探活结果;false 时嵌入灯强制 red(维度缓存假绿防线)。
 *  storeReady(可选,true/false/null,2026-12-03 用户裁定):全局记忆库 ~/.memorix/data/memorix.db
 *  在盘且非空的真实探测结果。Memorix 全项目共用一个全局库,git 项目身份只是归属分区;
 *  非 git 目录绑不定项目时 doctor 报 backend=unknown,但只要全局库在且无确证损坏,
 *  记忆沉淀通道就是活的 ⇒ data 灯按「存储通道」判绿,不再恒黄(黄仅留给真没建过库的初始态)。 */
export function normalizeMemorixStatus({ status = null, doctor = null, cli = null, mcpRegistered = false, endpointUp = null, storeReady = null } = {}) {
  const installed = !!(cli && (status || doctor));
  if (!installed) {
    return { installed: false, cliPath: cli ? `${cli.command} ${cli.args.join(' ')}`.trim() : null, mcp: { registered: mcpRegistered }, state: 'absent' };
  }
  // 嵌入后端:doctor.embedding.status 优先(ready/off/error),回落 status.search.embedding
  const emb = doctor?.embedding || status?.search?.embedding || {};
  const embMode = String(emb.mode || status?.search?.embedding?.mode || 'off');
  const embReady = emb.status === 'ready' || emb.available === true;
  const embedding = {
    provider: emb.provider || status?.search?.embedding?.provider || null,
    dimensions: emb.dimensions ?? status?.search?.embedding?.dimensions ?? null,
    // 灯:ready=green / off(降级 BM25)=yellow / 其余(error/探测失败)=red;
    // 真探活一票否决维度缓存假绿;endpointUp 分级(2026-11-25 二修):false=确证不可达才红,
    // null=探测未完成(超时/断连=极可能撞冷加载窗口)不动 doctor 判定——探针不该把自己撞窗口记成故障
    state: endpointUp === false ? 'red' : (embReady ? 'green' : (embMode === 'off' ? 'yellow' : 'red')),
    mode: embMode,
    endpointUp,
  };
  const obs = status?.observations || doctor?.data || {};
  const observations = { total: obs.total ?? obs.observations ?? 0, active: obs.active ?? 0 };
  // 数据后端:doctor.data.backend;issues 里有 data 类问题=不健康。
  // 20261126 用户裁定口径:后端不可知/项目未建=初始态或无项目,不是故障 → 黄灯(降级提示);
  // 只有确证的存储损坏/degraded 才红。
  // 20261127 二修(0.2.27 测试机实证):上轮只兜了 backend=unknown 分支,漏了 issue 文本路——
  // 「No project detected — data status unavailable.」「requires a git repo」含 data/project 字样,
  // 正则误判不健康 → 红。no-project/git-repo 类 issue 是环境初始态,与「存储损坏」区分:先剔除
  // no-project 类文本再判 data 类问题;剔除后无 data 类问题但 backend 仍 unknown/unavailable → 黄。
  const issues = Array.isArray(doctor?.issues) ? doctor.issues : [];
  const noProject = (i) => /no project|requires a git repo|git repo to establish/i.test(JSON.stringify(i));
  const dataIssues = issues.filter((i) => !noProject(i));
  const dataBackend = String(doctor?.data?.backend || 'unknown');
  const dataHealthy = !dataIssues.some((i) => /data|sqlite|store|backend/i.test(JSON.stringify(i)));
  // 数据后端灯(2026-12-03 用户裁定:不强制 git 仓,记忆沉淀通道活着就该绿):
  //  确证损坏 ⇒ red;backend 为具体值(sqlite 等)且健康 ⇒ green;
  //  backend unknown/unavailable 但「全局库在盘且非空」(storeReady=true ⇒ 沉淀通道活)⇒ green
  //  ——Memorix 全项目共用 ~/.memorix/data/memorix.db,非 git 目录只是绑不定项目归属,
  //  写入照样落全局库;真没建过库(storeReady=false/null)才黄(初始态)。degraded 只读仍走黄。
  const data = {
    backend: dataBackend,
    healthy: dataHealthy,
    state: dataHealthy
      ? (['unknown', 'unavailable'].includes(dataBackend)
        ? (storeReady === true ? 'green' : (dataBackend === 'degraded' ? 'yellow' : 'yellow'))
        : 'green')
      : 'red',
  };
  // 代码记忆图谱(2026-11-26 用户裁定:取消该状态灯,改为文字信息)
  // 理由:freshness(stale/suspect)是「内容新鲜度」而非运行状态——代码一改,旧符号必然不再被索引,
  // stale>0 是恒真条件,当灯看只会误导(用户明确「不能准确反映 Memorix 运行状态」)。故:
  //   ①stale/suspect 不再产生灯、也不再进总灯,只透传数字供面板写一行文字;
  //   ②parserErrors>0 是**真故障**(语义解析失败 → 注入的上下文不完整),不能跟着灯一起丢掉,
  //     单列 parserErrorState 供面板以红字提示,并单独拉红总灯。
  const cm = doctor?.codeMemory || {};
  const fr = cm.freshness || {};
  const parserErrors = cm.parserErrors ?? 0;
  const codeMemory = {
    files: cm.files ?? 0, symbols: cm.symbols ?? 0, edges: cm.edges ?? 0,
    freshness: fr, parserErrors,
    affectsOverall: false, // 显式声明:新鲜度不参与健康聚合(供面板/单测断言,防后人又接回总灯)
    parserErrorState: parserErrors > 0 ? 'red' : 'green',
  };
  // 维护任务:doctor.lifecycle.maintenance.summary + failedJobs[]
  // 灯口径(2026-11-26 用户令修复,与 codeMemory stale 同理):上游对非 vector-backfill 的失败任务**没有重跑入口**
  // (enqueue 里只有 vector-backfill 有 failed→pending 复活分支),失败记录按 DEFAULT_FAILED_HISTORY_RETENTION_MS
  // 保留 30 天 → 任何一次瞬时失败(如人工并发写库撞 database is locked)都会让红灯常亮 30 天,而后继刷新早已成功。
  // 故按「失败是否新鲜」判:24h 内有失败=red(真在出问题);更早的失败=red→yellow(未处置的历史残留,值得看一眼但不阻断);
  // 无失败=green。failedJobs 缺失(老版本 CLI)时回落有失败即 red,不放宽。
  const maint = doctor?.lifecycle?.maintenance?.summary || {};
  const failedJobs = Array.isArray(doctor?.lifecycle?.maintenance?.failedJobs) ? doctor.lifecycle.maintenance.failedJobs : null;
  const FRESH_FAILURE_MS = 24 * 60 * 60 * 1000;
  let maintState = 'green';
  if ((maint.failed ?? 0) > 0) {
    const times = failedJobs ? failedJobs.map((j) => Number(j?.updatedAt)).filter(Number.isFinite) : [];
    const fresh = times.some((t) => Number.isFinite(t) && Date.now() - t <= FRESH_FAILURE_MS);
    maintState = !failedJobs ? 'red' : (fresh ? 'red' : 'yellow');
  }
  const maintenance = { pending: maint.pending ?? 0, failed: maint.failed ?? 0, completed: maint.completed ?? 0, state: maintState, ...failedJobs?.length ? { failedJobs: failedJobs.slice(0, 5) } : {} };
  // 冲突
  const conflictsFound = doctor?.conflicts?.found === true || (Array.isArray(status?.rules?.conflicts) && status.rules.conflicts.length > 0);
  const conflicts = { found: conflictsFound, state: conflictsFound ? 'red' : 'green' };
  // 版本(20261126 用户裁定):CLI 入口真实 package.json 版本优先——上游 dist 的 getCliVersion() 写死
  // `true ? "1.10.3" : pkg.version`(恒 1.10.3,真值在死分支),doctor.autoUpdate.currentVersion 随之
  // 错报;CLI args 里首个 .js 入口沿 node_modules/memorix/package.json 回溯真实版本,读不到回落自报值。
  const version = memorixCliPackageVersion(cli) || doctor?.autoUpdate?.currentVersion || null;
  // 总灯(2026-11-29 用户裁定 A):红灯只在「彻底不可用」=存储确证损坏(data red,新记忆完全写不进,
  // 沉淀通道死掉)时亮;嵌入端点不可达/维护失败/冲突/语义解析失败都属降级或局部问题——子灯照红便于
  // 定位,但总灯至多黄(刚安装未建库=data yellow 同属黄:环境初始态,不代表故障)。
  // 2026-11-26 起 freshness 不进聚合(见 codeMemory 注释)。
  // 判据:data.state==='red' ⇒ red;否则任一子项红或黄 ⇒ yellow;全绿 ⇒ green。
  // 取舍理由:总灯是概览,子灯定位。若把任何子项红都上提为总红,新装机/端点未预热这类常见初始态会让
  // 「跨会话记忆」整块常红,用户无法区分「真坏了」与「还没用起来」(20261129 面板实拍即此现象)。
  const parts = [embedding.state, data.state, codeMemory.parserErrorState, maintenance.state, conflicts.state];
  const state = data.state === 'red' ? 'red'
    : (parts.includes('red') || parts.includes('yellow') ? 'yellow' : 'green');
  return {
    installed: true, cliPath: `${cli.command} ${cli.args.join(' ')}`.trim(), source: cli.source,
    embedding, observations, data, codeMemory, maintenance, conflicts,
    issues: issues.slice(0, 10), mcp: { registered: mcpRegistered }, version, state,
  };
}

/** 判 Memorix MCP 是否在位(只读,三宿主):ZCode mcp.servers.memorix、Qoder mcpServers.memorix
 *  (CN ~/.qoder-cn / 国际 ~/.qoder)或 Cursor ~/.cursor/mcp.json 的 mcpServers.memorix,
 *  任一在位即算注册——面板单灯口径,不按宿主细分。 */
export function memorixMcpRegistered({ home = os.homedir() } = {}) {
  const per = memorixMcpPerHost({ home });
  return per.zcode || per.qoder || per.cursor || per.trae;
}

/** per-host MCP 在位判定(阶段C 面板「工具接入状态」用):各宿主独立判,供 per-tool 记忆灯。 */
export function memorixMcpPerHost({ home = os.homedir(), appData = path.join(home, 'AppData', 'Roaming') } = {}) {
  const out = { zcode: false, qoder: false, cursor: false, trae: false };
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, '.zcode', 'cli', 'config.json'), 'utf8'));
    out.zcode = !!cfg?.mcp?.servers?.memorix;
  } catch { /* 宿主未装/非法 JSON */ }
  for (const dir of ['.qoder-cn', '.qoder']) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(home, dir, 'settings.json'), 'utf8'));
      if (cfg?.mcpServers?.memorix) { out.qoder = true; break; }
    } catch { /* 同上 */ }
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8'));
    out.cursor = !!cfg?.mcpServers?.memorix;
  } catch { /* 未配/非法 JSON */ }
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(appData, 'Trae CN', 'User', 'mcp.json'), 'utf8'));
    out.trae = !!cfg?.mcpServers?.memorix;
  } catch { /* 未配/非法 JSON */ }
  return out;
}

/** per-host 动态路由 auto 灯(2026-11-28 用户裁定口径重定):
 *  「auto 档动态模型路由」的基本要求(用户定档):auto 虚拟模型必须能被写进**工具内自定义模型清单**,
 *  由本地代理透传做难度定档与换模型;工具的模型清单取不到(清单在服务端)或没有可透传的本地代理,
 *  就**不做 auto 档虚拟模型的自动配置导入**,该工具的 auto 灯恒灰(不支持)。
 *  ⇒ 支持 auto 路由的工具只有 ZCode 与 Qoder(各自模型清单本地可读+本地可写,可播种 auto 虚拟条目);
 *    Cursor 与 TRAE 恒 absent(灰)。
 *  支持端的口径(用户裁定):该工具有 auto 虚拟条目 + 快照里有带 Key 的路由供应商 + 代理在跑 = 绿;
 *    有条目与供应商但代理没跑 = 红(代理离线);缺可路由供应商 = 黄(未配置供应商)。
 *  返回 {zcode,qoder,cursor,trae} 各 green/yellow/red/absent。纯读快照+探活,fail-open。 */
export function autoRoutePerHost({ dataDir = null, proxyPort = PROXY_PORT, probeProxy = null, home = os.homedir() } = {}) {
  // 支持 auto 档动态模型路由的宿主(单源,2026-11-28 用户裁定):模型清单本地可读可写 ⇒ 可播种
  // auto 虚拟条目并由本地代理透传做难度定档与换模型。**不在此表的宿主(Cursor/TRAE)恒灰**:
  // Cursor 本就不走 auto;TRAE 的模型清单在服务端、本地取不到 ⇒ 放弃该能力(与 Cursor 同档)。
  const AUTO_SUPPORTED = ['zcode', 'qoder'];
  const out = { zcode: 'absent', qoder: 'absent', cursor: 'absent', trae: 'absent' };
  // 兜底单源(20261126 修复):原硬编码 ~/.tokensaver/data 与 config.mjs resolveLayout 真实布局分裂——
  // dev 布局 data 在仓根 data/、packed 在 %LOCALAPPDATA%\TokenSaver\data,硬编码两处都读不到 → 恒 absent。
  // 现走 resolveLayout({moduleDir}) 单源推导(moduleDir 即本文件目录,packed 布局下 moduleDir 在
  // resources/node_modules/code-index,resolveLayout 自判 isInsideNodeModules 归用户目录)。
  // 20261202 收紧:原 `dataDir || process.env.CODE_INDEX_DATA_DIR || resolveLayout(...)` 的裸 env 分支已删——
  // 安装态下该 env 可能是安装器/机器级残留,与布局单源判定相反(实测 ProgramData 分裂致 auto 灯 absent)。
  const dir = dataDir || resolveLayout({ moduleDir: here, cwd: process.cwd() }).dataDir;
  let snap = null;
  try {
    snap = JSON.parse(fs.readFileSync(path.join(dir, 'routing', 'proxy-upstreams.json'), 'utf8'));
  } catch { snap = null; }
  const hostHas = { zcode: false, qoder: false };
  for (const p of Object.values(snap?.providers || {})) {
    if (p?.enabled === false || !p?.apiKey) continue;
    const h = p?.host;
    if (h === 'zcode' || h === 'qoder') hostHas[h] = true;
  }
  // auto 虚拟条目是否在位(用户口径:入口在位才算「接入了 auto」):ZCode=provider_config.json 的 providerRules,
  // Qoder=settings.json 的 providers 里含 auto 模型名的条目。二者都读不到 ⇒ 视为未注入。
  const autoEntry = { zcode: false, qoder: false };
  try {
    // ZCode v2 目录定位与 modelRouteProxy.snapshotUpstreams 同口径:显式 home(≠本机)时直接拼路径,
    // 否则走 resolveZcodeV2Dir 探测(它读本机主目录,沙箱 home 下会读串)。
    const zcodeV2Dir = (home && home !== os.homedir())
      ? path.join(home, '.zcode', 'v2')
      : resolveZcodeV2Dir({ dataDir: dir }).dir;
    const pc = JSON.parse(fs.readFileSync(path.join(zcodeV2Dir, 'provider_config.json'), 'utf8'));
    const rules = pc?.config?.providerConfigRules?.providerRules || [];
    autoEntry.zcode = rules.some((r) => {
      const ids = r?.config?.personalModelIds || [];
      return ids.some((m) => isAutoModelName(m)) || isAutoModelName(r?.providerName);
    });
  } catch { /* ZCode 未装/读不到 ⇒ 未注入 */ }
  for (const d of ['.qoder-cn', '.qoder']) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(home, d, 'settings.json'), 'utf8'));
      for (const p of Object.values(cfg?.providers || {})) {
        const ids = (Array.isArray(p?.models) ? p.models : []).map((m) => (typeof m === 'string' ? m : m?.model)).filter(Boolean);
        if (ids.some(isAutoModelName) || isAutoModelName(p?.model)) { autoEntry.qoder = true; break; }
      }
      if (autoEntry.qoder) break;
    } catch { /* 同上 */ }
  }
  // 代理可达性:注入 probeProxy 供单测;默认用 proxy.pid 判活(与 proxyKeepalive 同口径,pid 在且进程活≈可达)
  let proxyUp = false;
  if (typeof probeProxy === 'function') proxyUp = !!probeProxy(proxyPort);
  else {
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(dir, 'usage', 'proxy.pid'), 'utf8'));
      if (pj?.pid) { try { process.kill(pj.pid, 0); proxyUp = true; } catch { proxyUp = false; } }
    } catch { proxyUp = false; }
  }
  for (const h of AUTO_SUPPORTED) {
    if (!autoEntry[h]) { out[h] = 'yellow'; continue; }        // 未注入 auto 入口(点「修复」可补)
    if (!hostHas[h]) { out[h] = 'yellow'; continue; }          // 未配置可路由的供应商
    out[h] = proxyUp ? 'green' : 'red';                        // 代理离线=红
  }
  // 不在 AUTO_SUPPORTED 的宿主(Cursor/TRAE)恒 absent(灰)=不支持 auto 档动态模型路由
  return out;
}

/** 采集主流程:resolve CLI → spawn status/doctor --json(只取 stdout)→ 归一。fail-open。
 *  project 解析(20261127 修:托盘 cwd 固定在安装目录,非 git 目录 → Memorix 判 no-project,
 *  数据后端灯误红、记忆量恒 0):--project 显式 > env CODE_INDEX_MEMORIX_PROJECT > 配置 roots 首个
 *  在盘目录 > cwd。roots 均不在盘/未配置时回落 cwd(保持旧行为,灯由 no-project 黄灯口径兜底)。 */
export function resolveMemorixProject({ project = null, moduleDir = here } = {}) {
  if (project) return project;
  if (process.env.CODE_INDEX_MEMORIX_PROJECT) return process.env.CODE_INDEX_MEMORIX_PROJECT;
  try {
    for (const r of memorixConfigRoots(moduleDir)) {
      try { if (fs.existsSync(r) && isGitRoot(r)) return r; } catch { /* 下一候选 */ }
    }
  } catch { /* 配置不可读回落 cwd */ }
  return process.cwd();
}

/** 读 data/code-index.config.json 的 roots(极简,与 loadConfig 同文件同键;不引整份 loadConfig
 *  是因其 process.exit(1) 语义不适合托盘微 CLI——解析失败按无 roots 处理,fail-open)。 */
function memorixConfigRoots(moduleDir) {
  try {
    const DATA_DIR = resolveLayout({ moduleDir, cwd: process.cwd() }).dataDir;
    const j = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'code-index.config.json'), 'utf8'));
    return Array.isArray(j.roots) ? j.roots.filter(Boolean) : [];
  } catch { return []; }
}

function isGitRoot(dir) {
  try { return fs.existsSync(path.join(dir, '.git')); } catch { return false; }
}

/** 全局记忆库真实探测(2026-12-03 用户裁定:存储灯按「沉淀通道活着」判,不强制 git 仓):
 *  ~/.memorix/data/memorix.db 在盘且非空(>0 字节)⇒ true;不在/空 ⇒ false。
 *  Memoriix 全项目共用这一个库,doctor 的 no-project/backend=unknown 只代表「项目归属绑不定」,
 *  不代表通道死——写入照样落全局库。fail-open:探测异常按 null(退回 doctor 口径)。 */
function probeMemorixStore({ home = os.homedir() } = {}) {
  try {
    const db = path.join(home, '.memorix', 'data', 'memorix.db');
    const st = fs.statSync(db);
    return st.isFile() && st.size > 0;
  } catch { return null; }
}

export async function collectMemorixStatus({ home = os.homedir(), resourcesPath = null, project = null, timeoutMs = 30_000, dataDir = null } = {}) {
  // project 解析单源(20261127):显式参数 > env > 配置 roots 首个 git 目录 > cwd。
  const proj = resolveMemorixProject({ project });
  const cli = resolveMemorixCli({ resourcesPath, home });
  const mcpRegistered = memorixMcpRegistered({ home });
  // 阶段C:per-host 子项灯数据(面板「工具接入状态」用),与 memorix 安装与否无关,恒采集
  const mcpPerHost = memorixMcpPerHost({ home });
  const autoPerHost = autoRoutePerHost({ dataDir });
  // [memory.llm] 蒸馏 LLM 配置回显(2026-11-30 起单源;托盘面板回显用,平铺只读无 key)
  const memoryLlm = memorixMemoryLlmConfig({ home });
  // 端点真探活(维度缓存假绿防线):仅在 doctor 报 ready 时探(off/未装不浪费请求)
  const endpointUp = await probeMemorixEndpoint({ home });
  const storeReady = probeMemorixStore({ home });
  const extra = { mcpPerHost, autoPerHost, ...(memoryLlm ? { memoryLlm } : {}) };
  if (!cli) return { ...normalizeMemorixStatus({ cli: null, mcpRegistered }), ...extra };
  const run = (sub) => {
    try {
      // 跳过 memorix CLI 自重启 wrapper(与 memorix-hook.mjs 同源):托盘每分钟轮询这两个 spawn,
      // 实测 status 3992→2105ms、doctor 5238→3237ms,少一半的后台 CPU 占用
      const r = spawnSync(cli.command, [...cli.args, sub, '--json', '--cwd', proj], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, cwd: proj, env: { ...process.env, __MEMORIX_HEAP: '1' } });
      return extractMemorixJson(r.stdout); // 只取 stdout;日志在 stderr,extractMemorixJson 防御兜底
    } catch { return null; }
  };
  const status = run('status');
  const doctor = run('doctor');
  return { ...normalizeMemorixStatus({ status, doctor, cli, mcpRegistered, endpointUp, storeReady }), ...extra };
}

// ---------- CLI 入口 ----------
const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) {
  const argv = process.argv.slice(2);
  const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
  const out = await collectMemorixStatus({ home: opt('--home', os.homedir()), project: opt('--project', null), resourcesPath: opt('--resources', null) });
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(0); // 恒 0(只读,托盘解析 stdout)
}

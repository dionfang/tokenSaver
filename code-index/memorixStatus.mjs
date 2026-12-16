#!/usr/bin/env node
/**
 * Memorix 跨会话记忆状态判定(B2,2026-11-25;托盘状态面板接入点,照 hooksStatus.mjs 契约)。
 *   node memorixStatus.mjs [--home <dir>] [--project <root>]   # stdout JSON;exit 恒 0(只读,托盘解析 stdout)
 *     --memory-llm-only  快通道:只读 [memory.llm] 段,输出 { memoryLlm }(配置页回显用;不 spawn CLI、不探活)
 *     --maintain         维护通道:清 TTL 缓存 + 控制面重启 + codegraph 排队(见 runMemorixMaintenance)
 *
 * 采集:spawn memorix CLI `status --json` + `doctor --json`(只取 stdout,日志走 stderr;
 *   extractMemorixJson 防御性提取,B1 已实测闭环)。归一成面板灯契约:
 *   { installed, cliPath, embedding:{state,provider,dimensions}, observations:{total,active},
 *     data:{backend,healthy}, codeMemory:{files,symbols,edges,freshness}, codeGraph:{state,indexedAt,detail}(刷新图谱灯,不进总灯),
 *     maintenance:{pending,failed,state,detail,workerAlive},
 *     conflicts:{found,state}, issues:[], mcp:{registered}, version }
 * 灯口径(照 hooksLamps):拿不到结果/未安装=absent 不判红;装了但嵌入 off=yellow(功能降级非故障)。
 * 纯函数 normalizeMemorixStatus 导出供单测(假 JSON 注入,不 spawn 真 CLI)。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extractMemorixJson, memorixMcpEntryStale, resolveMemorixCliForInit } from './init.mjs';
import { readCodexMcpEntry, readJsonMcpEntry, readOpencodeMcpEntry } from './hostInstall.mjs';
import { resolveMemorixPathCli } from './memorix-hook.mjs'; // PATH 兜底单源(转发器与托盘同一实现;本文件不被 hook 反向 import,无环)
import { resolveLayout, PROXY_PORT, QODER_USER_DIR, OLLAMA_NUM_CTX } from './config.mjs'; // auto 灯数据目录兜底单源(20261126;config 不 import 本文件,无环)
import { resolveBase, gpuOptions } from './ollamaGuard.mjs'; // 探活请求的加载参数单源(2026-12-05):与 embed/search/warm 同组;ollamaGuard 不 import 本文件,无环
import { resolveZcodeV2Dir, isAutoModelName } from './virtualProvider.mjs'; // auto 虚拟条目检测(20261128;virtualProvider 不 import 本文件,无环)
import { HOSTS, HOST_IDS, ROUTING_HOST_IDS } from './hosts/index.mjs'; // 宿主描述注册表(阶段三):auto 灯支持方与入口探测单源(init 已传递加载,无环)
import { resolveClaudeDesktopConfig } from './hosts/claude-desktop.mjs'; // Claude Desktop MCP 配置路径解析(2026-12-15;叶子模块,无环)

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

/** 同一服务端点判定(探针专用):协议+端口一致且主机同为回环或同名字即同一端点(Memorix 模板写 127.0.0.1,
 *  用户 config 可能把 ollamaBase 写成 localhost,不能因此判成两个服务)。解析失败=false。 */
function sameEndpoint(a, b) {
  try {
    const ua = new URL(String(a)), ub = new URL(String(b));
    const loop = (u) => (/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname) ? 'loopback' : u.hostname.toLowerCase());
    const port = (u) => u.port || (u.protocol === 'https:' ? '443' : '80');
    return ua.protocol === ub.protocol && port(ua) === port(ub) && loop(ua) === loop(ub);
  } catch { return false; }
}

/** 探活请求体(2026-12-05 重载抖动修复,纯函数):端点就是本工具在用的 Ollama 时,带上与 embed/search/warm 同一组
 *  加载参数(config 单源 num_ctx + 落位)。Ollama 按 options 判定 runner 可否复用——裸请求按默认 ctx(0.40 实测 8192)
 *  加载,与本工具的请求互踢:托盘每分钟一探 ⇒ 模型每分钟被整载重载一次,之后首个嵌入请求白等 3~5s
 *  (server.log 两天 514 次 reloading model,其中每 85s 一次的等差序列即本探针)。其他端点(本地常驻进程/第三方 API)
 *  保持 Memorix 原样裸请求——第三方 API 不认 options,带上会 400 假红;ollamaBase 取不到同样退回裸请求(fail-open)。 */
export function memorixProbeBody(ep, { ollamaBase, numCtx = OLLAMA_NUM_CTX, gpu = null } = {}) {
  const body = { model: ep?.model || 'probe', input: 'probe' };
  let base = ollamaBase; // 不传=自己解析;显式传 null=视为取不到(单测与调用方注入用)
  if (base === undefined) { try { base = resolveBase(); } catch { base = null; } } // 坏配置不抛:探活不是硬失败点
  if (base && sameEndpoint(ep?.baseUrl, base)) body.options = { num_ctx: numCtx, ...(gpu || gpuOptions()) };
  return body;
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
      body: JSON.stringify(memorixProbeBody(ep)),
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
 *  记忆沉淀通道就是活的 ⇒ data 灯按「存储通道」判绿,不再恒黄(黄仅留给真没建过库的初始态)。
 *  workerAlive(可选,true/false/null,2026-12-06 用户裁定):后台维护 worker(serve 控制面)存活探测,
 *  判据=~/.memorix/background.heartbeat 新鲜度(上游 30s 一写,进程退出自删)。null=探测不可得,
 *  维护灯回落 doctor summary 可读性;workerHeartbeatAgeMs 供悬停文案(心跳距今毫秒)。 */
export function normalizeMemorixStatus({ status = null, doctor = null, cli = null, mcpRegistered = false, endpointUp = null, storeReady = null, workerAlive = null, workerHeartbeatAgeMs = null } = {}) {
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
  // 「刷新图谱」灯(2026-12-07 用户需求:维护灯只判维护进程存活后,图谱刷新结果单列一盏)。
  // 判据=doctor.codeMemory 的索引结果,**不读维护队列的 failed 计数**——那批 codegraph-refresh 失败是
  // 瞬时锁竞争留下的历史残渣(记录 30 天老化),按它判色会重演维护灯「长期挂色」的老问题。
  //   green:建过图谱(files>0)且无语义解析失败;
  //   red:从未建过(files 缺失/为 0),或语义解析失败(parserErrors>0,注入的上下文不完整);
  //   absent:未安装(memorixLamps 未安装分支给出)。
  // **不设黄档**:上游没有周期性刷新——自动刷新只在 serve 启动时触发一次(索引超 10 分钟即入队),
  // 之后代码再改图谱也不动,直到下次重启或点「立即同步」。按「超时变黄」判色会让这盏灯在每次重启
  // 10 分钟后永久挂黄(同 2026-11-26 取消旧图谱灯的原因)。灯只答「图谱刷新功能是否正常」,
  // 新鲜度只进悬停文案。
  // 不进总灯聚合(同 parserErrorState 之外的图谱数据,2026-11-26 用户裁定)。
  const graphIndexedAt = typeof cm.indexedAt === 'string' && cm.indexedAt ? cm.indexedAt : null;
  const graphState = parserErrors > 0 || !cm.files ? 'red' : 'green';
  const codeGraph = {
    state: graphState, indexedAt: graphIndexedAt, parserErrors, affectsOverall: false,
    detail: graphState === 'red' ? (parserErrors > 0 ? `语义解析失败 ${parserErrors} 个文件(注入上下文不完整)` : '图谱未建立')
      : `图谱已建立(索引时间 ${formatClock(Date.parse(graphIndexedAt)) ?? '未知'})`,
  };
  // 维护任务灯(2026-12-06 用户裁定改口径):不再按 failed 历史判色——非 vector-backfill 失败任务无重跑入口、
  // 记录留 30 天(上游 enqueue 前置 pruneCompletedHistory 自动老化),按失败判色只会让瞬时锁竞争的历史残渣
  // 长期挂黄,而队列早已正常运转。改为**后台维护队列是否正常运行**:
  //   workerAlive===true ⇒ green(维护 worker 跑在 serve 控制面里,心跳文件新鲜=进程活着、2s 轮询在消费队列);
  //   workerAlive===false ⇒ red(心跳超期/缺失=worker 死了,pending 无人认领);
  //   workerAlive===null(探测不可得,如老 CLI 无心跳文件且无进程信息)⇒ 回落 summary 可读性:
  //     doctor 报得出 maintenance.summary=green,报不出=red(队列不可观测按异常处理)。
  // failed/pending/completed/failedJobs 仍透传供悬停与排查,不参与判色。
  const maint = doctor?.lifecycle?.maintenance?.summary || {};
  const failedJobs = Array.isArray(doctor?.lifecycle?.maintenance?.failedJobs) ? doctor.lifecycle.maintenance.failedJobs : null;
  const hasSummary = !!doctor?.lifecycle?.maintenance?.summary;
  const maintState = workerAlive === true ? 'green'
    : workerAlive === false ? 'red'
      : (hasSummary ? 'green' : 'red');
  const maintDetail = workerAlive === true ? `后台维护进程运行中(心跳 ${Number.isFinite(workerHeartbeatAgeMs) ? Math.round(workerHeartbeatAgeMs / 1000) + 's 前' : '新鲜'})`
    : workerAlive === false ? (workerHeartbeatAgeMs == null ? '后台维护进程心跳缺失(worker 未运行)' : `后台维护进程心跳超期(${Math.round(workerHeartbeatAgeMs / 1000)}s 前,worker 疑似死亡)`)
      : (hasSummary ? '维护队列可读(无 worker 心跳探测)' : '维护队列不可观测(doctor 无 maintenance 数据)');
  const maintenance = {
    pending: maint.pending ?? 0, running: maint.running ?? 0, retrying: maint.retrying ?? 0,
    failed: maint.failed ?? 0, completed: maint.completed ?? 0,
    workerAlive, state: maintState, detail: maintDetail,
    ...failedJobs?.length ? { failedJobs: failedJobs.slice(0, 5) } : {},
  };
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
    embedding, observations, data, codeMemory, codeGraph, maintenance, conflicts,
    issues: issues.slice(0, 10), mcp: { registered: mcpRegistered }, version, state,
  };
}

/** 任一宿主的 Memorix MCP 在位即算注册——面板单灯口径。 */
export function memorixMcpRegistered({ home = os.homedir() } = {}) {
  const per = memorixMcpPerHost({ home });
  return Object.values(per).some(Boolean);
}

/** 读各宿主已注册的 memorix MCP 条目(未装/未配/非法 JSON=null)。在位判定与漂移判定共用这一次读取;
 *  Qoder 只看国内版 ~/.qoder-cn(2026-12-04 裁定,国际版目录不参与判定)。
 *  'claude-desktop'(2026-12-15)是**非注册表键**:Desktop 主界面没有命令钩子,只做 MCP,故不进 HOSTS;
 *  它的结果由 foldDesktopEntry 折叠进 'claude-code' 键(托盘 Claude Code 行同一盏灯),不单独占键。
 *  appData/localAppData 可注入供单测(默认 %APPDATA% / %LOCALAPPDATA%)。 */
function readHostMcpEntries({ home, appData = path.join(home, 'AppData', 'Roaming'), localAppData = path.join(home, 'AppData', 'Local') }) {
  const read = (file, pick) => {
    try { const cfg = JSON.parse(fs.readFileSync(file, 'utf8')); return pick(cfg) || null; } catch { return null; }
  };
  const desktopLoc = resolveClaudeDesktopConfig({ home, localAppData, appData });
  return {
    zcode: read(path.join(home, '.zcode', 'cli', 'config.json'), (c) => c?.mcp?.servers?.memorix),
    qoder: read(path.join(home, QODER_USER_DIR, 'settings.json'), (c) => c?.mcpServers?.memorix),
    cursor: read(path.join(home, '.cursor', 'mcp.json'), (c) => c?.mcpServers?.memorix),
    trae: read(path.join(appData, 'Trae CN', 'User', 'mcp.json'), (c) => c?.mcpServers?.memorix),
    'claude-code': readJsonMcpEntry(HOSTS['claude-code'].mcpPathOf(home)),
    codex: readCodexMcpEntry(home),
    pi: readJsonMcpEntry(HOSTS.pi.mcpPathOf(home)),
    opencode: readOpencodeMcpEntry(home),
    // 非注册表键:供 foldDesktopEntry 折叠;同时把解析到的配置文件路径带出去(面板悬停明细用)
    'claude-desktop': { entry: desktopLoc ? readJsonMcpEntry(desktopLoc.file) : null, file: desktopLoc?.file ?? null, installed: !!desktopLoc },
  };
}

/** 把 Claude Desktop 的条目折叠进 claude-code 键(2026-12-15):托盘只有「Claude Code」一行,
 *  该行的「记忆MCP」灯=CLI 与 Desktop 任一在位即绿、任一在位且漂移即黄。
 *  返回值仍按 HOST_IDS 出键(8 键形状不变,既有 deepEqual 断言零改动)。 */
function foldDesktopEntry(entries, valueOf) {
  const d = entries?.['claude-desktop'];
  if (!d) return entries;
  const merged = { ...entries, 'claude-code': valueOf(entries['claude-code'], d.entry) };
  delete merged['claude-desktop'];
  return merged;
}

/** Claude Desktop 侧明细(面板悬停用):present/stale/file/installed。不进 per-host 键集。 */
export function claudeDesktopMcpDetail({ home = os.homedir(), appData, localAppData, entries = readHostMcpEntries({ home, appData, localAppData }), resolved = null, moduleDir = here } = {}) {
  const d = entries?.['claude-desktop'] || { entry: null, file: null, installed: false };
  const cur = resolved || resolveMemorixCliForInit({ moduleDir });
  return {
    installed: d.installed === true,
    file: d.file,
    present: mcpPresent(d.entry),
    stale: !!(mcpPresent(d.entry) && cur && memorixMcpEntryStale(d.entry, cur)),
  };
}

/** 空壳、禁用条目不能点亮在位灯;兼容用户自装的远程 MCP。 */
function mcpPresent(entry) {
  return entry?.enabled !== false && entry?.disabled !== true
    && [entry?.command, entry?.url].some((s) => typeof s === 'string' && !!s.trim());
}

/** per-host MCP 在位判定(阶段C 面板「工具接入状态」用):各宿主独立判,供 per-tool 记忆灯。
 *  Claude Desktop 折叠进 'claude-code'(CLI 或 Desktop 任一在位即 true),键集仍按 HOST_IDS。 */
export function memorixMcpPerHost({ home = os.homedir(), appData, localAppData, entries = readHostMcpEntries({ home, appData, localAppData }) } = {}) {
  // 折叠:Desktop 条目在位 ⇒ claude-code 视为在位(同一盏灯;用户不需区分是 CLI 还是 Desktop 缺配置)
  const folded = foldDesktopEntry(entries, (cli, desktop) => (mcpPresent(cli) || mcpPresent(desktop) ? (cli || desktop) : (cli ?? desktop)));
  return Object.fromEntries(HOST_IDS.map((id) => [id, mcpPresent(folded[id])]));
}

/** per-host MCP 入口漂移(2026-12-05 用户裁定 B 方案):条目在位、但 JS 入口与「修复」将写入的入口不同
 *  (升级装新版 / CLI↔客户端切换后,旧条目仍指另一布局副本)。面板「记忆MCP」子灯据此出黄,点「修复」收敛。
 *  期望入口必须取**写入侧同一解析器** init.resolveMemorixCliForInit——本文件自用的 resolveMemorixCli
 *  在开发布局优先 staged,与 init(local 优先)不同步,拿它比会出现「点修复也灭不掉」的假黄。
 *  漂移判定单源=init.memorixMcpEntryStale(恒重接口径)。解析不出 CLI / 条目无 .js 入口(用户自装形态)
 *  ⇒ 不判漂移(fail-open)。resolved 可注入供单测;纯读,不写宿主配置(tray 修复仍走 init.mjs CLI)。 */
export function memorixMcpStalePerHost({ home = os.homedir(), appData, localAppData, entries = readHostMcpEntries({ home, appData, localAppData }), moduleDir = here, resolved = null } = {}) {
  const cur = resolved || resolveMemorixCliForInit({ moduleDir });
  const stale = (entry) => !!(mcpPresent(entry) && cur && memorixMcpEntryStale(entry, cur));
  // 折叠:CLI 与 Desktop 任一在位且漂移 ⇒ claude-code 判漂移(点「修复」会一并重接两边)
  const folded = foldDesktopEntry(entries, (cli, desktop) => (stale(cli) || stale(desktop) ? (cli || desktop) : (cli ?? desktop)));
  return Object.fromEntries(HOST_IDS.map((id) => [id, stale(folded[id])]));
}

/** per-host 动态路由 auto 灯(2026-11-28 用户裁定口径重定):
 *  「auto 档动态模型路由」的基本要求(用户定档):auto 虚拟模型必须能被写进**工具内自定义模型清单**,
 *  由本地代理透传做难度定档与换模型;工具的模型清单取不到(清单在服务端)或没有可透传的本地代理,
 *  就**不做 auto 档虚拟模型的自动配置导入**,该工具的 auto 灯恒灰(不支持)。
 *  支持方从 HostSpec 派生,其余宿主恒 absent(灰)。
 *  支持端的口径(用户裁定):该工具有 auto 虚拟条目 + 快照里有带 Key 的路由供应商 + 代理在跑 = 绿;
 *    有条目与供应商但代理没跑 = 红(代理离线);缺可路由供应商 = 黄(未配置供应商)。
 *  返回各宿主 green/yellow/red/absent。纯读快照+探活,fail-open。 */
export async function autoRoutePerHost({ dataDir = null, proxyPort = PROXY_PORT, probeProxy = null, home = os.homedir(), healthFn = null } = {}) {
  // 支持 auto 档动态模型路由的宿主:注册表派生(HostSpec.routing.supported,阶段三 2026-12-04;此前为手抄清单)。
  // 准入(2026-11-28 用户裁定):模型清单本地可读可写 ⇒ 可播种 auto 虚拟条目并由本地代理透传做难度定档与换模型。
  // **不在此表的宿主(Cursor/TRAE)恒灰**:Cursor 本就不走 auto;TRAE 的模型清单在服务端、本地取不到。
  // 新增支持方=补 HostSpec.routing(readProviders 快照侧 + hasAutoEntry 灯侧),本函数零改动。
  const AUTO_SUPPORTED = ROUTING_HOST_IDS;
  // 各宿主初态:全宿主 absent(键序=注册表序);不支持方恒 absent(灰)=不支持 auto 档动态模型路由
  const out = Object.fromEntries(HOST_IDS.map((h) => [h, 'absent']));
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
  // 共享模型清单(2026-12-16):快照里有「带 Key 且启用」的可路由供应商 ⇒ 全部支持方灯口径共享
  // (不再按 host 标签分宿主——各端只按参数配置选中的协议筛清单,协议筛选属代理请求链路,灯不重算)。
  const poolHas = (() => {
    for (const p of Object.values(snap?.providers || {})) {
      if (p?.enabled === false || typeof p?.apiKey !== 'string' || !p.apiKey.trim()) continue;
      // 快照生成时会剔除虚拟档及停用的模型,空池不能只凭 Key 亮绿。
      if (!Array.isArray(p.models) || !p.models.some((m) => typeof m === 'string' && m.trim() && !isAutoModelName(m))) continue;
      if (typeof p.baseUrl !== 'string' || !p.baseUrl.trim()) continue;
      return true;
    }
    return false;
  })();
  // auto 虚拟入口是否在位(用户口径:入口在位才算「接入了 auto」):各宿主 HostSpec.routing.hasAutoEntry 判定
  // (ZCode=provider_config.json 的 providerRules 含 auto 名;Qoder=settings.json 的 providers 含 auto 模型名),
  // 核心能力经 ctx 注入;读不到 ⇒ 视为未注入。次序=注册表序(zcode 先于 qoder),与迁移前一致。
  const entryCtx = { home, dataDir: dir, proxyPort, defaultHome: os.homedir(), resolveZcodeV2Dir, isAutoModelName };
  const autoEntry = {};
  for (const h of AUTO_SUPPORTED) autoEntry[h] = HOSTS[h].routing.hasAutoEntry(entryCtx) === true;
  // 代理可达性:注入 probeProxy 供单测;默认走 proxyKeepalive 的身份对账单源(2026-12-08 修)——
  // 原先此处裸读 proxy.pid 只判「pid 活着」且不校验 port,pid 被复用时会把无关进程认成代理而亮假绿灯。
  // 三态:对账相符=绿;/health 回报的接入 pid ≠ 登记 pid(登记失真)=红;端口不通/身份不可辨=红(代理离线)。
  let proxyUp = false;
  if (typeof probeProxy === 'function') proxyUp = (await probeProxy(proxyPort)) === true;
  else {
    const { proxyIdentityUp } = await import('./proxyKeepalive.mjs'); // 懒加载:proxyKeepalive 不反向依赖本文件,无环
    proxyUp = (await proxyIdentityUp(dir, proxyPort, { healthFn })) === true;
  }
  for (const h of AUTO_SUPPORTED) {
    if (!autoEntry[h]) { out[h] = 'yellow'; continue; }        // 未注入 auto 入口(点「修复」可补)
    if (!poolHas) { out[h] = 'yellow'; continue; }             // 共享清单无可路由供应商
    out[h] = proxyUp ? 'green' : 'red';                        // 代理离线=红
  }
  return out; // 不在 AUTO_SUPPORTED 的宿主保持 absent(灰)=不支持 auto 档动态模型路由
}

/** 采集主流程:resolve CLI → spawn status/doctor --json(只取 stdout)→ 归一。fail-open。
 *  project 解析(20261127 修:托盘 cwd 固定在安装目录,非 git 目录 → Memorix 判 no-project,
 *  数据后端灯误红、记忆量恒 0):--project 显式 > env CODE_INDEX_MEMORIX_PROJECT > 配置 roots 首个
 *  在盘目录 > cwd。roots 均不在盘/未配置时回落 cwd(保持旧行为,灯由 no-project 黄灯口径兜底)。 */
export function resolveMemorixProject({ project = null, moduleDir = here, home = os.homedir() } = {}) {
  if (project) return project;
  if (process.env.CODE_INDEX_MEMORIX_PROJECT) return process.env.CODE_INDEX_MEMORIX_PROJECT;
  // 2026-12-05 修「面板记忆 1/1、代码图谱 0」:多仓 roots 下「配置 roots 首个 git 目录」只是
  // roots 字典序,不是用户正在工作的项目——实弹:客户端配置 roots[0]=foodfocus,面板统计的是
  // foodfocus 的记忆(1/1),而当前工作项目 TokenSaver 实有 5308/1367。memorix 自维护
  // ~/.memorix/last-project-root(每次会话更新),在 env 之后、roots 之前插它作锚:
  // 文件存在且指向的目录在盘上即用;锚缺失/目录已删走原退化链(roots 首个 git > cwd)。
  try {
    const anchor = path.join(home, '.memorix', 'last-project-root');
    const p = fs.readFileSync(anchor, 'utf8').trim();
    if (p && fs.existsSync(p)) return p;
  } catch { /* 锚缺失/读不了 → 走原链 */ }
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

/** 每项目记忆统计(2026-12-05 用户需求:面板记忆卡右侧滚动区按 roots 项目目录列活跃记忆)。
 *  数据源=全局库 observations.projectId(Memorix 全项目共用一个库,项目归属是它自己的 slug,
 *  如 dionfang/TokenSaver);映射:slug 末段 ≡ roots 目录 basename(大小写不敏感,实弹 foodfocus≡foodFocus),
 *  匹配不上的 slug(含无项目主体记忆)归「其他」桶。readOnly 直读、fail-open:读不出返回 null(面板隐藏该区)。 */
export async function memorixPerProjectStats({ home = os.homedir(), roots = [] } = {}) {
  let rows;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(home, '.memorix', 'data', 'memorix.db'), { readOnly: true });
    try {
      rows = db.prepare("SELECT projectId, COUNT(*) AS total, SUM(status = 'active') AS active FROM observations GROUP BY projectId").all();
    } finally { try { db.close(); } catch { /* 已关 */ } }
  } catch { return null; }
  if (!Array.isArray(rows) || !rows.length) return null;
  const byBase = new Map();
  for (const r of roots) {
    try { const b = path.basename(String(r)).toLowerCase(); if (b && !byBase.has(b)) byBase.set(b, path.basename(String(r))); } catch { /* 坏路径跳过 */ }
  }
  const proj = new Map(); // roots basename(原大小写) -> {active,total}
  const other = { active: 0, total: 0 };
  for (const r of rows) {
    const last = String(r.projectId || '').split('/').pop().toLowerCase();
    const name = byBase.get(last) || null;
    const bucket = name ? (proj.get(name) || proj.set(name, { active: 0, total: 0 }).get(name)) : other;
    bucket.total += Number(r.total) || 0;
    bucket.active += Number(r.active) || 0;
  }
  const projects = [...proj.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.total - a.total);
  return { projects, other };
}

/** [memory.llm] 明文读取(仅进程内探活用,2026-12-05):与 memorixMemoryLlmConfig 同解析,
 *  但 apiKey 回明文串——探活请求必须带真 key(假 key 恒 401 假黄)。**禁止进 stdout 快照**:
 *  collectMemorixStatus 对外仍只暴露 memorixMemoryLlmConfig 的布尔位。 */
export function memorixMemoryLlmRaw({ home = os.homedir() } = {}) {
  try {
    const text = fs.readFileSync(path.join(home, '.memorix', 'config.toml'), 'utf8');
    const lines = text.split('\n');
    const s = lines.findIndex((l) => l.trim() === '[memory.llm]');
    if (s < 0) return null;
    const out = { provider: null, model: null, baseUrl: null, apiKey: null };
    for (let i = s + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) break;
      const m = /^\s*(provider|model|base_url|api_key)\s*=\s*"([^"]*)"/.exec(lines[i]);
      if (!m) continue;
      if (m[1] === 'provider') out.provider = m[2];
      if (m[1] === 'model') out.model = m[2];
      if (m[1] === 'base_url') out.baseUrl = m[2];
      if (m[1] === 'api_key') out.apiKey = m[2];
    }
    return out.provider || out.model || out.baseUrl ? out : null;
  } catch { return null; }
}

/** 蒸馏 LLM 端点探活(2026-12-05 假绿修复):配置齐全 ≠ 端点可用。
 *  实弹:千帆端点月配额耗尽(429 credit_quota_exceeded),formation 管道零运行、蒸馏从未成功,
 *  灯却按「四项配置齐全」恒绿——用户看到「未配置」与绿灯并存的矛盾。现补第二判据:
 *  发 max_tokens=1 最小请求:2xx=通;401/403=鉴权坏;402/429 或配额类文本=配额墙;连不上/超时=不可达。
 *  后三者 up=false(灯黄),2xx/400/404(端点在、只是请求形态不对)up=true。
 *  30 分钟 TTL 缓存(与 doctor 缓存同思路;「立即同步」清缓存强制重探)。fail-open:探测自身抛错按 null(不降级灯)。 */
export const DISTILL_PROBE_CACHE_TTL_MS = 30 * 60 * 1000;
/** 失败结果短 TTL(2026-12-15 用户裁定):up=false 且属瞬时类(unreachable/server/原因未知)时 60s 即过期,
 *  下一轮轮询(蒸馏黄灯期 memorix 节拍同步降到 60s,见 tray/src/poller.mjs MX_LAMP_INTERVAL_MS)即真重探,
 *  引擎重启/冷加载这类瞬时故障一分钟内自愈,不必等用户点「立即同步」。
 *  quota/auth 属"真坏"(配额恢复以小时计,重探无意义)保持 30min 长 TTL,不被高频重试打爆端点。 */
export const DISTILL_PROBE_FAIL_CACHE_TTL_MS = 60 * 1000;
const LONG_TTL_FAIL_REASONS = new Set(['quota', 'auth']);
/** 失败是否属「瞬时类、值得加快重探」——reason 分类的**单源**(2026-12-15 用户裁定:区分 reason)。
 *  true  = unreachable/server/原因未知:引擎重启、冷加载这类瞬时故障,配短 TTL(60s)与采集节拍降档
 *          (tray/src/poller.mjs MX_LAMP_INTERVAL_MS)一分钟内自愈,不必等用户点「立即同步」。
 *  false = quota/auth:配额恢复以小时计、api_key 坏了重探也无用 ⇒ 长 TTL + 常规节拍,不打爆端点。
 *  探活结果带 transient 位随快照透出,tray 侧只读不算(架构铁律:核心语义单源在 code-index)。 */
export const isTransientDistillFailure = (probe) => (probe?.up === false && !LONG_TTL_FAIL_REASONS.has(probe?.reason));
/** 缓存条目的有效 TTL:up=true 或 quota/auth 失败=30min;其余失败(unreachable/server/无 reason)=60s。 */
const distillProbeCacheTtl = (probe) => (isTransientDistillFailure(probe)
  ? DISTILL_PROBE_FAIL_CACHE_TTL_MS : DISTILL_PROBE_CACHE_TTL_MS);
const QUOTA_RE = /quota|credit|balance|billing|429|402/i;
export async function probeDistillEndpoint(memoryLlm, { cachePath = null, timeoutMs = 15_000, fetchFn = null, now = Date.now() } = {}) {
  const provider = String(memoryLlm?.provider || '').trim().toLowerCase();
  const configured = (provider === 'openai' || provider === 'anthropic' || provider === 'response')
    && !!String(memoryLlm?.model || '').trim() && !!String(memoryLlm?.baseUrl || '').trim();
  if (!configured) return null; // 配置不齐=灯本灰,不浪费请求
  if (cachePath) {
    try {
      const j = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      // 2026-12-15:TTL 按缓存内容分档——失败条目(非 quota/auth)60s 即过期,成功与"真坏"仍 30min
      if (j && Number.isFinite(j.at) && now - j.at < distillProbeCacheTtl(j.probe) && j.probe) {
        // 旧版本写的缓存无 transient 位 ⇒ 按单源现算补齐,否则升级前的失败记录会被误当"真坏"
        return { ...j.probe, transient: isTransientDistillFailure(j.probe) };
      }
    } catch { /* 无缓存/坏缓存 → 真探 */ }
  }
  // 20261210-S14-N1:路径/头/body 三形态按协议分派——旧实现把 response 拼成 {base}/v1/messages +
  // anthropic 头(x-api-key/anthropic-version)+ messages body,而 Responses API 实调 {base}/responses +
  // Bearer 头 + input 形态;401/403 被误判 auth→up=false→蒸馏灯方向性假黄。
  // baseUrl 已带 /v1 时只补尾段,防双重 /v1(openai 风格 base 常以 /v1 结尾)
  const base = String(memoryLlm.baseUrl).replace(/\/+$/, '');
  const tail = provider === 'openai' ? 'chat/completions' : provider === 'response' ? 'responses' : 'messages';
  const url = /\/v1$/.test(base) ? `${base}/${tail}` : `${base}/v1/${tail}`;
  const isAnthropic = provider === 'anthropic';
  const headers = isAnthropic
    ? { 'content-type': 'application/json', 'x-api-key': String(memoryLlm.apiKey || ''), 'anthropic-version': '2023-06-01' }
    : { 'content-type': 'application/json', authorization: `Bearer ${String(memoryLlm.apiKey || '')}` };
  const bodyObj = provider === 'response'
    ? { model: memoryLlm.model, max_output_tokens: 1, input: 'ping' }
    : { model: memoryLlm.model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] };
  const doFetch = fetchFn || globalThis.fetch;
  let probe;
  try {
    const res = await doFetch(url, {
      method: 'POST',
      // 真 key 进程内直读(memorixMemoryLlmRaw):假 key 恒 401 会把可用端点判成假黄
      headers,
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text().catch(() => '');
    const quota = res.status === 402 || res.status === 429 || QUOTA_RE.test(text.slice(0, 400));
    probe = quota
      ? { up: false, reason: 'quota', status: res.status }
      : { up: !(res.status === 401 || res.status === 403 || res.status >= 500), reason: res.status === 401 || res.status === 403 ? 'auth' : (res.status >= 500 ? 'server' : null), status: res.status };
  } catch {
    probe = { up: false, reason: 'unreachable', status: null };
  }
  // transient 位随结果落盘/透出(分类单源 isTransientDistillFailure):tray 侧据此决定是否降采集节拍
  probe.transient = isTransientDistillFailure(probe);
  if (cachePath) {
    try { fs.mkdirSync(path.dirname(cachePath), { recursive: true }); fs.writeFileSync(cachePath, JSON.stringify({ at: now, probe })); } catch { /* 缓存失败不影响主流程 */ }
  }
  return probe;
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

/** 后台维护 worker 存活探测(2026-12-06 用户裁定:维护灯改判「队列是否正常运行」)。
 *  判据单源=~/.memorix/background.heartbeat:上游 serve 控制面每 30s 写一次
 *  {pid,port,uptime,heartbeatAt},优雅退出时自删。维护 worker(MaintenanceJobWorker,2s 轮询
 *  maintenance_jobs)就跑在这个进程里 ⇒ 心跳新鲜=worker 活着在消费队列。
 *  阈值 90s=3 个心跳周期(容忍一次写失败/GC 停顿);文件缺失:background.json 存在(装过守护)⇒ false
 *  (进程死了),连 background.json 都没有 ⇒ null(未部署守护,探测不可得,灯回落 summary 口径)。
 *  返回 { alive: true/false/null, ageMs: number|null }。fail-open:读文件异常按 null。 */
export const MEMORIX_WORKER_HEARTBEAT_STALE_MS = 90_000;
export function probeMemorixWorker({ home = os.homedir(), now = Date.now() } = {}) {
  try {
    const hb = path.join(home, '.memorix', 'background.heartbeat');
    let raw = null;
    try { raw = fs.readFileSync(hb, 'utf8'); } catch { raw = null; }
    if (raw != null) {
      const j = JSON.parse(raw);
      const t = Number(j?.heartbeatAt);
      if (!Number.isFinite(t)) return { alive: null, ageMs: null };
      const age = Math.max(0, now - t);
      return { alive: age <= MEMORIX_WORKER_HEARTBEAT_STALE_MS, ageMs: age };
    }
    // 心跳缺失:装过守护(background.json 在)=进程死;从未部署=null 不可观测
    try {
      fs.statSync(path.join(home, '.memorix', 'background.json'));
      return { alive: false, ageMs: null };
    } catch { return { alive: null, ageMs: null }; }
  } catch { return { alive: null, ageMs: null }; }
}

export async function collectMemorixStatus({ home = os.homedir(), resourcesPath = null, project = null, timeoutMs = 30_000, dataDir = null } = {}) {
  // project 解析单源(20261127):显式参数 > env > 配置 roots 首个 git 目录 > cwd。
  const proj = resolveMemorixProject({ project, home });
  const cli = resolveMemorixCli({ resourcesPath, home });
  // 阶段C:per-host 子项灯数据(面板「工具接入状态」用),与 memorix 安装与否无关,恒采集
  const entries = readHostMcpEntries({ home });
  const mcpPerHost = memorixMcpPerHost({ entries });
  const mcpRegistered = Object.values(mcpPerHost).some(Boolean);
  // 入口漂移(2026-12-05 B 方案):期望入口与「修复」写入侧同解析器 ⇒ 灯黄 ⇔ 点修复会改写条目
  const stalePerHost = memorixMcpStalePerHost({ entries });
  // Claude Desktop 侧明细(2026-12-15):折叠进 claude-code 灯,这里只给面板悬停区分「CLI 缺/Desktop 缺」
  const claudeDesktopMcp = claudeDesktopMcpDetail({ entries });
  const autoPerHost = await autoRoutePerHost({ dataDir, home });
  // [memory.llm] 蒸馏 LLM 配置回显(2026-11-30 起单源;托盘面板回显用,平铺只读无 key)
  const memoryLlm = memorixMemoryLlmConfig({ home });
  // 蒸馏端点探活(2026-12-05 假绿修复):配置齐才探,30min 缓存;结果只进快照 distillProbe 位。
  // 入参用明文版(探活必须带真 key);快照对外仍只暴露布尔位 memoryLlm
  const distillProbe = await probeDistillEndpoint(memorixMemoryLlmRaw({ home }), {
    cachePath: dataDir ? path.join(dataDir, 'memorix-distill-probe-cache.json') : null,
  });
  // 每项目记忆统计(2026-12-05 用户需求:记忆卡右侧滚动区);roots 取配置表,读库失败 null
  let perProject = null;
  try { perProject = await memorixPerProjectStats({ home, roots: memorixConfigRoots(here) }); } catch { perProject = null; }
  // 端点真探活(维度缓存假绿防线):仅在 doctor 报 ready 时探(off/未装不浪费请求)
  const endpointUp = await probeMemorixEndpoint({ home });
  const storeReady = probeMemorixStore({ home });
  // 维护 worker 存活(2026-12-06):心跳文件直读,零 spawn;维护灯判据单源
  const worker = probeMemorixWorker({ home });
  const extra = { mcpPerHost, autoPerHost, stalePerHost, claudeDesktopMcp, ...(memoryLlm ? { memoryLlm } : {}), ...(distillProbe ? { distillProbe } : {}), ...(perProject ? { perProject } : {}) };
  if (!cli) return { ...normalizeMemorixStatus({ cli: null, mcpRegistered }), ...extra };
  // 2026-12-05 锁竞争治理(实弹:maintenance 任务因 database is locked 8/8 耗尽):
  // ①status/doctor 并行 spawn——两个独立子进程同时起,墙钟 ≈ max(2.1s,3.2s)≈3.2s,原串行 ≈5.3s;
  // ②doctor 结果 TTL 缓存——doctor 字段(backend/issues/conflicts)变化慢,10 分钟内复用上次结果,
  //   每分钟轮询的 memorix CLI 占用从「2 次串行≈5.3s」降到「1 次 status≈2.1s + 每 10 分钟一次 doctor」。
  const DOCTOR_CACHE_TTL_MS = 10 * 60 * 1000;
  const doctorCachePath = dataDir ? path.join(dataDir, 'memorix-doctor-cache.json') : null;
  const readDoctorCache = () => {
    try {
      const j = JSON.parse(fs.readFileSync(doctorCachePath, 'utf8'));
      return j && typeof j === 'object' && Number.isFinite(j.at) && (Date.now() - j.at < DOCTOR_CACHE_TTL_MS) && j.doctor ? j.doctor : null;
      } catch { return null; }
  };
  const writeDoctorCache = (doc) => {
    if (!doctorCachePath) return;
    try { fs.mkdirSync(path.dirname(doctorCachePath), { recursive: true }); fs.writeFileSync(doctorCachePath, JSON.stringify({ at: Date.now(), doctor: doc })); } catch { /* 缓存失败不影响主流程 */ }
  };
  const cachedDoctor = readDoctorCache();
  const [status, doctor] = await Promise.all([
    runAsync(cli, 'status', proj, timeoutMs),
    cachedDoctor ? Promise.resolve(cachedDoctor) : runAsync(cli, 'doctor', proj, timeoutMs).then((d) => { if (d) writeDoctorCache(d); return d; }),
  ]);
  return { ...normalizeMemorixStatus({ status, doctor, cli, mcpRegistered, endpointUp, storeReady, workerAlive: worker.alive, workerHeartbeatAgeMs: worker.ageMs }), ...extra };
}

/** ISO 时间串 → 本地 HH:MM(图谱灯悬停用);解析不出返回 null,调用方自兜底。 */
function formatClock(ms) {
  return Number.isFinite(ms) ? new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : null;
}

/** run 的异步版(2026-12-05 并行化):spawn 事件模型与 spawnSync 相同,Promise 包装供 Promise.all。 */
function runAsync(cli, sub, proj, timeoutMs) {
  return new Promise((resolve) => {
    try {
      const child = spawn(cli.command, [...cli.args, sub, '--json', '--cwd', proj], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: timeoutMs, cwd: proj, env: { ...process.env, __MEMORIX_HEAP: '1' } });
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      child.on('error', () => resolve(null));
      child.on('close', (code) => resolve(code === 0 ? extractMemorixJson(out) : null));
    } catch { resolve(null); }
  });
}

/** 「立即同步」维护通道(2026-12-05 用户需求:对 memorix 状态做维护)。三步:
 *  ①清 doctor/蒸馏探活 TTL 缓存——下一次轮询立即重采(否则维护效果最长 10/30min 才上灯);
 *  ②memorix background restart——维护 worker 跑在 serve 控制面里,实弹 201 条 database-is-locked
 *    失败把 worker 打疲,重启即重建 worker 队列;无守护(未受管/健康探测失败)时跳过不报错;
 *  ③codegraph refresh 排队(当前 project)——图谱刷新任务显式补一发。
 *  只读探测+受管重启,不碰用户数据;exit 恒 0,结果走 stdout JSON。 */
export async function runMemorixMaintenance({ home = os.homedir(), dataDir = null, project = null, resourcesPath = null, spawnFn = null, collectFn = null } = {}) {
  const steps = [];
  for (const f of ['memorix-doctor-cache.json', 'memorix-distill-probe-cache.json']) {
    if (!dataDir) continue;
    try { fs.rmSync(path.join(dataDir, f), { force: true }); steps.push({ step: `cache:${f}`, ok: true }); } catch (e) { steps.push({ step: `cache:${f}`, ok: false, error: e.message }); }
  }
  const cli = resolveMemorixCli({ resourcesPath, home });
  // 异步 spawn(托盘 IPC 里跑,spawnSync 会冻 Electron 主进程);spawnFn 注入供单测
  const runStep = (name, args, opts, timeoutMs) => new Promise((resolve) => {
    if (spawnFn) { try { resolve({ step: name, ...spawnFn(args, opts) }); } catch (e) { resolve({ step: name, ok: false, error: e.message }); } return; }
    try {
      const child = spawn(cli.command, [...cli.args, ...args], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: timeoutMs, ...opts });
      child.on('error', () => resolve({ step: name, ok: false, error: 'spawn failed' }));
      child.on('close', (code) => resolve({ step: name, ok: code === 0, detail: `rc=${code}` }));
    } catch (e) { resolve({ step: name, ok: false, error: e.message }); }
  });
  if (cli) steps.push(await runStep('background-restart', ['background', 'restart'], {}, 90_000));
  else steps.push({ step: 'background-restart', ok: false, detail: 'memorix cli not found' });
  const proj = resolveMemorixProject({ project, home });
  if (cli) steps.push(await runStep('codegraph-refresh', ['codegraph', 'refresh', '--cwd', proj], { cwd: proj }, 60_000));
  // 维护后健康判定(2026-12-08 用户裁定「文案安静,只异常提示」):
  //   不再用 steps 的返回码定文案——codegraph-refresh 是「排队」动作,rc≠0 多为瞬时锁竞争(database is
  //   locked),本体仍健康,按 rc 判会误报「部分失败」(20261208 实拍:灯全绿却红字)。改为维护后**重采一次**
  //   状态(步骤①已清 doctor TTL 缓存,采到新鲜数据),用与卡片总灯**同源**的 state 客观反映运行状态。
  //   steps 原样保留,降级为悬停排查信息(各步 rc 仍可见),不参与文案判定。
  //   collectFn 注入供单测(默认 collectMemorixStatus,真 spawn,约 5-7s,在 180s 超时内)。
  let health;
  try {
    const snap = collectFn
      ? await collectFn({ home, dataDir, project: proj, resourcesPath })
      : await collectMemorixStatus({ home, dataDir, project: proj, resourcesPath });
    health = summarizeMaintenanceHealth(snap);
  } catch (e) {
    health = { state: 'err', headline: '记忆维护后状态采集失败', abnormal: [{ name: '状态采集', state: 'red', detail: String(e?.message || e) }] };
  }
  return { ok: health.state === 'ok', steps, health };
}

/** 把归一后的 memorix 状态快照压成「维护后健康」摘要(2026-12-08)。
 *  state 直接取快照总灯 state(green→ok / yellow→warn / red·absent→err),**不另造判据**——与卡片总灯必然一致。
 *  abnormal 列出非绿子灯(短名+detail,复用各灯单源文案),供面板异常时悬停定位;总灯 green 时面板不展示,
 *  故 codeGraph/distill 这类不进总灯聚合的灯异常不会打扰(卡片自己亮红即可)。子灯名与面板 setLamp 短名对齐。 */
export function summarizeMaintenanceHealth(snap) {
  const s = snap?.state;
  const state = s === 'green' ? 'ok' : s === 'yellow' ? 'warn' : 'err';
  const headline = state === 'ok' ? '记忆维护完成' : state === 'warn' ? '记忆服务部分异常' : (s === 'absent' ? '未检测到 Memorix' : '记忆服务异常');
  const abnormal = [];
  if (!snap || s === 'absent') return { state, headline, abnormal };
  const push = (name, st, detail) => { if (st && st !== 'green' && st !== 'absent') abnormal.push({ name, state: st, detail: detail || '' }); };
  push('存储记忆', snap.data?.state, snap.data?.backend ? `后端 ${snap.data.backend}` : '');
  push('嵌入端点', snap.embedding?.state, '');
  push('维护', snap.maintenance?.state, snap.maintenance?.detail);
  push('冲突', snap.conflicts?.state, snap.conflicts?.found ? '检测到冲突' : '');
  push('刷新图谱', snap.codeGraph?.state, snap.codeGraph?.detail);
  if (snap.codeMemory?.parserErrorState === 'red') push('语义解析', 'red', `解析失败 ${snap.codeMemory.parserErrors ?? 0} 个文件`);
  return { state, headline, abnormal };
}

// ---------- CLI 入口 ----------
const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) {
  const argv = process.argv.slice(2);
  const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
  // 快通道(2026-12-06 修「配置页打开未加载已配置参数」):只读 [memory.llm] 段,不 spawn memorix CLI、
  // 不探端点。此前配置页回显走全量采集(spawn status/doctor 两路 CLI + 嵌入探活),实弹 5.3~7s 才回显,
  // 期间页面是空表单;memorix CLI 慢/卡时 30s 超时后被页面静默吞错 ⇒ 用户看到的就是「没加载」。
  // 输出恒 { memoryLlm }(无段=null),单源仍是 memorixMemoryLlmConfig(api_key 只回布尔)。
  if (argv.includes('--memory-llm-only')) {
    process.stdout.write(JSON.stringify({ memoryLlm: memorixMemoryLlmConfig({ home: opt('--home', os.homedir()) }) }) + '\n');
    process.exit(0);
  }
  const dataDir = opt('--data-dir', null) || process.env.CODE_INDEX_DATA_DIR || null;
  if (argv.includes('--maintain')) {
    const out = await runMemorixMaintenance({ home: opt('--home', os.homedir()), dataDir, project: opt('--project', null), resourcesPath: opt('--resources', null) });
    process.stdout.write(JSON.stringify(out) + '\n');
    process.exit(0);
  }
  const out = await collectMemorixStatus({ home: opt('--home', os.homedir()), project: opt('--project', null), resourcesPath: opt('--resources', null), dataDir });
  process.stdout.write(JSON.stringify(out) + '\n');
  process.exit(0); // 恒 0(只读,托盘解析 stdout)
}

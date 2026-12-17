#!/usr/bin/env node
/**
 * 枢纽初始化。在 TokenSaver/code-index 运行(数据始终写在本工具仓的 data/,不写进业务仓):
 *   node init.mjs [--roots "D:/repoA,D:/repoB"] [--model-in ollama|local] [--hooks all|detected|cursor|zcode|qoder|trae|claude-code|codex|pi|opencode]
 *
 * --roots 纳入扫描目录(与已有 roots 合并,不覆盖)。以后改 data/code-index.config.json 的 roots,
 * 再跑一次不带参数的 node init.mjs 即可:自愈仍存在的路径、给新 git 仓挂钩子、后台按配置重建索引。
 *
 * --model-in 决定嵌入路径,写入 data/code-index.config.json 的 modelIn;本地决策判定(2026-11-08 本地化)
 * 跟随同一路径,不再依赖任何远程网关:
 *   local(新建配置时的默认) —— 常驻进程加载 models.localEmbedding、models.localReranker 与
 *     models.localDecision(strands:strands-decider-2B-hobson-v19,权重在 code-index/hf-cache/,纯 Node 指针头);常驻不在时嵌入当次进程内加载,决策票弃权。不依赖 Ollama
 *   ollama —— 通过已运行的 Ollama 加载 models.embedding、models.reranker 与 models.decision(tev1:0.8b)
 * 不传 --model-in 不改已有 modelIn。参数名写错、缺少取值、取值非法,或 --roots 为空:报错退出且不改配置。
 * 两条路径拉起失败时检索都降级 bm25,运行时不改换另一条路径。
 *
 * 做这些事:
 *   1) 写 data/code-index.config.json(相对本模块的上一级 data/)。没有该文件时新建
 *      (roots 缺省 = 工具仓 git 根,modelIn 缺省 local)。
 *      已有文件保留其余键:传了 --roots 就并入 roots;不传则按文件自愈,不把工具仓自己塞进 roots。
 *      只有传了 --model-in 才写 modelIn。
 *   2) 安装依赖 npm install --ignore-scripts(必装,local 路径需要 transformers.js)
 *   3) **分离后台**启动 auto.mjs 建首版索引(build 内联其内 + embed 后台增量 + 预热;
 *      init 秒级返回不等待;进度看 data/auto.log 与 data/embed.log;期间检索 bm25 可用)
 *   4) 接线会话 hook:**统一装在用户级配置**(ZCode ~/.zcode/cli/config.json;Cursor ~/.cursor/hooks.json;
 *      Qoder ~/.qoder-cn/settings.json;2026-12-04 裁定只支持国内版),绝对路径直指本模块,所有工作区共享一份,
 *      不依赖各仓的工作区信任审批。同时清理各 root 工作区里本模块的旧钩子与转发器。
 *      默认只装当前 agent(HOOK_TOOLS 内任一:Cursor/ZCode/Qoder/TRAE/Claude Code/Codex/Pi/OpenCode)那一套;认不出则八套都装(HOOK_TOOLS 单源)。
 *      Cursor 另接 beforeSubmitPrompt → prompt-guard(透传 additionalContext 注入;改嵌入模型才后台重嵌)+ afterAgentResponse → agent-usage(token 记账)。
 *      四套都接 Read/终端整读拦截(超限先改写语义区间,选不出再 deny;区间读放行;5 分钟内重试放行;出错 fail-open):
 *      Cursor preToolUse 两条字面 matcher(Read、Grep)+beforeShellExecution(cat)+postToolUse 字面 Bash(git commit 保鲜);
 *      ZCode/Qoder/TRAE PreToolUse ^Read$|^Bash$|^Grep$。正则不能写进 Cursor 的 matcher,否则整组被跳过。
 *      (四端 PostToolUse → read-nudge;ZCode/Qoder/TRAE 的提交保鲜 matcher 为 Bash / Bash|Shell / Shell)。
 *      --hooks all|detected|cursor|zcode|qoder|trae|claude-code|codex|pi|opencode 可覆盖。每次运行只重写选中工具的用户级配置里本模块的钩子;
 *      同文件里的其他钩子保留。JSON 解析失败则不改该文件。
 *   4b) ZCode 专用:幂等播种虚拟供应商条目 tokenSaverModel(~/.zcode/v2/provider_config.json;
 *      baseUrl→本地代理(auto 前缀 /apps/zcode(2026-11-07 前缀统一 /apps/<宿主>)),模型清单恒为单 auto 档(2026-11-02 档位制取代镜像清单制),
 *      占位 key 零真实凭据)。
 *      条目惰性:不被会话选中即零行为,选中=人工启用(#11 口径);已存在(含人工改过)原样保留,
 *      刷新=删条目重跑 init;写前备份 .bak-tokensaver;uninit 对称移除。宿主行为三项已活体验证
 *      (2026-11-01):外部写入被接受、热生效(改后 12s 内客户端按新 baseUrl 发请求)、运行期与重启不反向覆写。
 *   4c) Qoder 专用:同策略播种用户级自定义模型条目 tokensaver-auto(单 auto 档,
 *      baseUrl=http://127.0.0.1:8117/apps/qoder;前缀区分宿主,代理按前缀判路由池,见 #14 双端隔离)。
 *   5) AGENTS.md:已有 code-index 标记则替换纪律段(含文档英文一条),没有则追加;文件不存在则新建。
 *      再追加或替换末尾的输出纪律段(<!-- output-diet-v10 -->;遇旧版本段与旧 Ponytail 段一并迁移剥离),不改纪律段和其他原文。
 *      补 .gitignore:本地复制部署忽略整个本目录和平行 data/;npm 安装只忽略 data/。.cursor/.zcode/.qoder 始终忽略。
 *      不存在 CODE_MAP.md 时写一份空模板,已有则不动。
 * 依赖安装与索引构建均不可跳过。
 * data/session-savings.json 按日本机已加载项目的检索累计,本脚本不读不删。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, DATA_DIR, CONFIG_PATH, PACKED_INSTALL, PROXY_PORT, RESIDENT_PORT, QODER_USER_DIR, findGitRoot, KNOWN_ANNOTATIONS_PATH, loadKnownAnnotations, MAX_PHASE_TURNS, SWITCH_GUARD_MAX_CONTEXT_TOKENS, resolveLayout } from './config.mjs';
import { localOnnxCached } from './localRerank.mjs';
import { spawnLogged, atomicWriteFileSync, findNodeScriptProcesses } from './proc.mjs';
import { startBackgroundSync, appendWatchdogLog } from './memorixWatchdog.mjs';
import { resolveClaudeDesktopConfig } from './hosts/claude-desktop.mjs'; // Claude Desktop MCP 配置路径解析(动态包族名)
import { listTokensaverProviders, upsertTokensaverProvider, removeTokensaverProvider, TOKENSAVER_PROVIDERS_FILE } from './tokensaverPool.mjs'; // 自定义模型清单(2026-12-17 参数配置页;写语义单源在该模块)

const here = fs.realpathSync.native(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
export const HOOK_TOOLS = ['cursor', 'zcode', 'qoder', 'trae', 'claude-code', 'codex', 'pi', 'opencode'];
const INIT_USAGE = '可用参数: --roots "D:/a,D:/b"(并入,可重复)  --set-roots "D:/a,D:/b"(整表替换,可重复;传空=清空)  --model-in ollama|local  --auto-protocol anthropic|openai|openai-responses(auto 动态路由协议,默认 anthropic)  --hooks all|detected|cursor|zcode|qoder|trae|claude-code|codex|pi|opencode  --routing-on(显式开路由记账,向导完成携带)  --memorix-llm-provider openai|anthropic|response  --memorix-llm-model <模型名>  --memorix-llm-base-url <端点>  --memorix-llm-api-key <key>(四参成组,只支持独立API)  --primary-model [protocol:]r2=模型|品牌(四档主力模型,按模型协议分表 anthropic|openai|openai-responses;裸档位=三协议同写,可重复;传空=清该档)  --brand-priority glm,minimax,deepseek,...(品牌优先序整表重排,须含全部默认品牌无重复;2026-12-12)  --custom-models-list(只读输出自维护模型清单 JSON,apiKey 掩码)  --custom-model-add <json>(新增自定义供应商;json 含 providerId/baseUrl/apiKey/models[,protocol/providerName])  --custom-model-update <json>(修改;json 必含 providerId,apiKey 留空=沿用原值)  --custom-model-del <providerId>(删除;三者写完自动刷新共享快照)  --ollama-tune(仅写用户级 OLLAMA_MAX_LOADED_MODELS=5 后退出,不做其余部署;向导 gpu 复检用)  --interactive(命令行问答)。等号写法也认。';

/**
 * 从进程环境判断当前是哪个 agent。认不出返回 null。
 * Cursor agent 注入 CURSOR_AGENT;Qoder/ZCode 注入各自 PROJECT_DIR。
 * 不看 CLAUDE_* (Qoder/ZCode 会同时带上)。
 */
export function detectAgent(env = process.env) {
  if (env.CURSOR_AGENT || env.CURSOR_CONVERSATION_ID || env.CURSOR_TRACE_ID || env.CURSOR_REQUEST_ID) return 'cursor';
  if (env.QODER_PROJECT_DIR || env.QODER_CONFIG_DIR || env.QODER_SESSION_ID || env.QODER_CWD) return 'qoder';
  if (env.ZCODE_PROJECT_DIR || env.ZCODE_SESSION_ID || env.ZCODE_PLUGIN_ROOT) return 'zcode';
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude-code';
  if (env.CODEX_THREAD_ID) return 'codex';
  if (env.OPENCODE === '1' || env.OPENCODE === 'true') return 'opencode';
  const cwd = env.VSCODE_CWD || '';
  if (/[\\/][Cc]ursor(?:\.app)?(?:[\\/]|$)/.test(cwd)) return 'cursor';
  if (/[\\/][Qq]oder(?:\.app)?(?:[\\/]|$)/.test(cwd)) return 'qoder';
  if (/[\\/][Zz][Cc]ode(?:\.app)?(?:[\\/]|$)/.test(cwd)) return 'zcode';
  return null;
}

/** --hooks 优先;否则检测到哪个装哪个;都没有则八套全接(HOOK_TOOLS 单源)。 */
export function resolveHookTargets(hooksArg, env = process.env) {
  if (hooksArg === 'all') return [...HOOK_TOOLS];
  if (hooksArg === 'detected') return detectInstalledAgents(); // 2026-11-25 用户裁定:只接电脑已装的 agent
  if (hooksArg) return [hooksArg];
  const d = detectAgent(env);
  return d ? [d] : [...HOOK_TOOLS];
}

/** 按配置目录存在性探测电脑已安装的 agent 工具(2026-11-25 用户裁定:向导只接检测到的)。
 *  不同于 detectAgent(运行时 env 探测当前宿主):此函数看 ~/.zcode、~/.cursor、~/.qoder-cn/~/.qoder 目录。
 *  返回检测到的工具数组(可能为空=一个都没装);纯函数,home 可注入供单测。 */
export function detectInstalledAgents(home = os.homedir()) {
  const out = [];
  if (fs.existsSync(path.join(home, '.zcode'))) out.push('zcode');
  if (fs.existsSync(path.join(home, '.cursor'))) out.push('cursor');
  if (fs.existsSync(path.join(home, QODER_USER_DIR))) out.push('qoder'); // 只认国内版(2026-12-04 裁定)
  if (fs.existsSync(path.join(home, '.trae-cn'))) out.push('trae');
  if (fs.existsSync(path.join(home, '.claude'))) out.push('claude-code');
  if (fs.existsSync(path.join(home, '.codex'))) out.push('codex');
  if (fs.existsSync(path.join(home, '.pi'))) out.push('pi');
  if (fs.existsSync(path.join(home, '.config', 'opencode')) || fs.existsSync(path.join(home, '.opencode'))) out.push('opencode');
  return out;
}

/** Ollama 并发驻留上限调优(2026-11-30 V2 单源收敛,唯一实现):写用户级 OLLAMA_MAX_LOADED_MODELS=5,
 *  防聊天模型挤入 LRU 逐走调用最稀疏的嵌入模型(keep_alive 24h 救不了 LRU;2026-11-18 方案 A)。
 *  幂等:REG_SZ 实际值数值比较(旧 includes('5') 把 15/50/25 误判已配),已同值零动作;
 *  reg/powershell 三发各 10s 超时;失败不抛(调用方提示手工)。对已运行 Ollama 需重启生效(env 启动时读)。
 *  卸载(uninit)保留此环境变量不回退(P3 2026-11-24)。消费方:本文件 gpu 部署段 + --ollama-tune 早退分支
 *  (向导 gpu 复检经 CLI 调这里;托盘侧禁止镜像本算法,test/init.test.mjs 源码锚守卫)。 */
export function ensureOllamaMaxLoaded({ platform = process.platform, env = process.env, run = spawnSync } = {}) {
  const KEY = 'OLLAMA_MAX_LOADED_MODELS', WANT = '5';
  if (platform !== 'win32') {
    return env[KEY]
      ? { ok: true, already: true, note: `环境变量已设 ${KEY}=${env[KEY]}` }
      : { ok: true, already: false, note: `Linux/macOS:建议为 Ollama 服务设 ${KEY}=${WANT}(防嵌入模型被 LRU 驱逐;如 systemd Environment=)` };
  }
  try {
    const q = run('reg', ['query', 'HKCU\\Environment', '/v', KEY], { windowsHide: true, encoding: 'utf8', timeout: 10_000 });
    const cur = Number((/REG_SZ\s+(\S+)/.exec(String(q.stdout || '')) || [])[1]);
    if (q.status === 0 && String(q.stdout || '').includes(KEY) && cur === Number(WANT)) {
      return { ok: true, already: true, note: `Ollama 并发驻留上限已配置(${KEY}=${WANT})` };
    }
    const set = run('reg', ['add', 'HKCU\\Environment', '/v', KEY, '/t', 'REG_SZ', '/d', WANT, '/f'], { windowsHide: true, encoding: 'utf8', timeout: 10_000 });
    if (set.status !== 0) return { ok: false, already: false, note: `${KEY} 写入失败(可手工设:系统环境变量同名=${WANT}),不影响安装` };
    try { run('powershell', ['-NoProfile', '-Command', `[Environment]::SetEnvironmentVariable("${KEY}","${WANT}","User")`], { windowsHide: true, encoding: 'utf8', timeout: 10_000 }); } catch { /* 广播尽力 */ }
    return { ok: true, already: false, note: `已写入用户级 ${KEY}=${WANT}(防嵌入模型被 LRU 驱逐)——对已在运行的 Ollama 需重启后生效` };
  } catch (e) {
    return { ok: false, already: false, note: `${KEY} 配置异常(${e?.message || e}),不影响安装` };
  }
}

/** Codex auto 入口占位密钥(2026-12-15):[model_providers.tokensaver] 的 env_key=TOKENSAVER_PROXY_KEY,
 *  Codex 启动时要求该用户级环境变量非空(否则报 Missing environment variable)。本地代理不校验入站密钥
 *  (真实上游凭据在路由快照里),故值恒为占位串。名称/值单源在此:init 写入、uninit 清理(仅删占位值)、
 *  安装器/卸载器受控镜像(跨侧一致性由 test/tray/appUpdater.test.mjs 断言)。 */
export const CODEX_PROXY_KEY_NAME = 'TOKENSAVER_PROXY_KEY';
export const CODEX_PROXY_KEY_VALUE = 'local-proxy-placeholder';

/** 写用户级 TOKENSAVER_PROXY_KEY(win32: reg query→add + PowerShell 广播;已有非空用户值不覆盖)。
 *  幂等、失败不抛;注入 run 供单测。CODE_INDEX_NO_ENV_WRITE=1 时跳过(门禁套件隔离真实注册表)。 */
export function ensureCodexProxyKey({ platform = process.platform, env = process.env, run = spawnSync } = {}) {
  const KEY = CODEX_PROXY_KEY_NAME, WANT = CODEX_PROXY_KEY_VALUE;
  if (String(env.CODE_INDEX_NO_ENV_WRITE || '') === '1') return { ok: true, already: true, skipped: true, note: `已跳过 ${KEY} 写入(测试隔离)` };
  if (platform !== 'win32') {
    return env[KEY]
      ? { ok: true, already: true, note: `环境变量已设 ${KEY}` }
      : { ok: true, already: false, note: `Linux/macOS:建议设 ${KEY}=${WANT}(Codex auto 入口 env_key 需要)` };
  }
  try {
    const q = run('reg', ['query', 'HKCU\\Environment', '/v', KEY], { windowsHide: true, encoding: 'utf8', timeout: 10_000 });
    const cur = ((/REG_SZ\s+(.+?)\s*$/m.exec(String(q.stdout || '')) || [])[1] || '').trim();
    if (q.status === 0 && cur) {
      return { ok: true, already: true, note: cur === WANT ? `${KEY} 已配置(${WANT})` : `${KEY} 已有用户自定义值,保留不覆盖` };
    }
    const set = run('reg', ['add', 'HKCU\\Environment', '/v', KEY, '/t', 'REG_SZ', '/d', WANT, '/f'], { windowsHide: true, encoding: 'utf8', timeout: 10_000 });
    if (set.status !== 0) return { ok: false, already: false, note: `${KEY} 写入失败(可手工设用户环境变量 ${KEY}=${WANT})` };
    try { run('powershell', ['-NoProfile', '-Command', `[Environment]::SetEnvironmentVariable("${KEY}","${WANT}","User")`], { windowsHide: true, encoding: 'utf8', timeout: 10_000 }); } catch { /* 广播尽力 */ }
    return { ok: true, already: false, note: `已写入用户级 ${KEY}=${WANT}(Codex auto 入口占位密钥)` };
  } catch (e) {
    return { ok: false, already: false, note: `${KEY} 配置异常(${e?.message || e})` };
  }
}

/** 卸载时移除用户级 TOKENSAVER_PROXY_KEY:仅值等于本模块占位串才删(防误删用户自定义),并广播。 */
export function removeCodexProxyKey({ platform = process.platform, env = process.env, run = spawnSync } = {}) {
  const KEY = CODEX_PROXY_KEY_NAME, WANT = CODEX_PROXY_KEY_VALUE;
  if (String(env.CODE_INDEX_NO_ENV_WRITE || '') === '1') return { removed: false, skipped: true, note: `已跳过 ${KEY} 移除(测试隔离)` };
  if (platform !== 'win32') return { removed: false, note: `Linux/macOS:如需移除请手工 unset ${KEY}` };
  try {
    const q = run('reg', ['query', 'HKCU\\Environment', '/v', KEY], { windowsHide: true, encoding: 'utf8', timeout: 10_000 });
    const cur = ((/REG_SZ\s+(.+?)\s*$/m.exec(String(q.stdout || '')) || [])[1] || '').trim();
    if (q.status !== 0 || !cur) return { removed: false, note: `${KEY} 未设置` };
    if (cur !== WANT) return { removed: false, note: `${KEY} 为用户自定义值,保留` };
    const del = run('reg', ['delete', 'HKCU\\Environment', '/v', KEY, '/f'], { windowsHide: true, encoding: 'utf8', timeout: 10_000 });
    if (del.status !== 0) return { removed: false, note: `${KEY} 删除失败(可手工移除用户环境变量)` };
    try { run('powershell', ['-NoProfile', '-Command', `[Environment]::SetEnvironmentVariable("${KEY}",$null,"User")`], { windowsHide: true, encoding: 'utf8', timeout: 10_000 }); } catch { /* 广播尽力 */ }
    return { removed: true, note: `已移除用户级 ${KEY}(占位值)` };
  } catch (e) {
    return { removed: false, note: `${KEY} 移除异常(${e?.message || e})` };
  }
}

/** 解析 init 参数。错误时返回 { error },不写配置。同一参数出现多次时后者生效。 */
export function parseInitArgs(argv) {
  const out = { roots: null, modelIn: null, hooks: null, memorixLlm: null, interactive: false };
  const unknown = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      unknown.push(token);
      continue;
    }
    let name = token;
    let value;
    // 20261120 裁定A:无值旗标(向导 DONE 携带)——显式开路由记账
    if (token === '--routing-on') { out.routingOn = true; continue; }
    // 命令行交互式接入(2026-11-27):无值旗标,进入 readline 问答
    if (token === '--interactive') { out.interactive = true; continue; }
    // 仅调优 Ollama 驻留上限(2026-11-30 V2 单源收敛):无值旗标,早退只做 env 写入,不跑部署
    if (token === '--ollama-tune') { out.ollamaTune = true; continue; }
    // 自定义模型清单(2026-12-17 用户需求:参数配置→自定义模型页):无值旗标=只读列表(掩码 JSON 输出),早退不跑部署
    if (token === '--custom-models-list') {
      if (out.customModels) return { error: '--custom-models-* 一次只认一个操作' };
      out.customModels = { op: 'list' };
      continue;
    }
    const eq = token.indexOf('=');
    if (eq !== -1) {
      name = token.slice(0, eq);
      value = token.slice(eq + 1);
    }
    if (name !== '--roots' && name !== '--set-roots' && name !== '--model-in' && name !== '--hooks' && name !== '--routing-on' && name !== '--auto-protocol' && name !== '--primary-model' && name !== '--brand-priority' && !name.startsWith('--memorix-llm-') && name !== '--custom-model-add' && name !== '--custom-model-update' && name !== '--custom-model-del') {
      unknown.push(name);
      continue;
    }
    if (value === undefined) {
      const next = argv[i + 1];
      if (name === '--set-roots') {
        // 2026-11-16(用户需求:向导二次运行换目录):--set-roots 允许空值(=清空所有 roots);
        // 后随其他 -- 参数时视为空;否则取 next(可为空串)。
        if (next === undefined || String(next).startsWith('--')) value = '';
        else { value = next; i++; }
      } else {
        if (!next || next.startsWith('--')) return { error: `${name} 需要取值。${INIT_USAGE}` };
        value = next;
        i++;
      }
    }
    if (!String(value).trim() && name !== '--set-roots' && name !== '--primary-model') return { error: `${name} 需要取值。${INIT_USAGE}` };
    if (name === '--roots') {
      // 可重复(逗号分隔亦可);合并语义(并入现有)
      out.roots = [...(out.roots || []), ...splitRoots(value)];
    } else if (name === '--set-roots') {
      // 替换语义:最终 roots = 本次给出的集合(整表替换,可移除旧目录);可重复传多个路径;
      // 任一次给空串 → 整体清空(语义:--set-roots "" = 不保留任何 root)
      out.setRootsGiven = true;
      const parts = splitRoots(value);
      if (!parts.length) out.setRootsClear = true;
      out.setRoots = [...(out.setRoots || []), ...parts];
    } else if (name === '--model-in') out.modelIn = value;
    else if (name === '--auto-protocol') out.autoProtocol = value;
    else if (name === '--primary-model') out.primaryModels = [...(out.primaryModels || []), String(value)];
    else if (name === '--brand-priority') out.brandPriority = String(value);
    else if (name === '--memorix-llm-provider') out.memorixLlm = { ...(out.memorixLlm || {}), provider: value };
    else if (name === '--memorix-llm-model') out.memorixLlm = { ...(out.memorixLlm || {}), model: value };
    else if (name === '--memorix-llm-base-url') out.memorixLlm = { ...(out.memorixLlm || {}), baseUrl: value };
    else if (name === '--memorix-llm-api-key') out.memorixLlm = { ...(out.memorixLlm || {}), apiKey: value };
    else if (name === '--custom-model-add' || name === '--custom-model-update') {
      if (out.customModels) return { error: '--custom-models-* 一次只认一个操作' };
      out.customModels = { op: name === '--custom-model-add' ? 'add' : 'update', raw: String(value) };
    } else if (name === '--custom-model-del') {
      if (out.customModels) return { error: '--custom-models-* 一次只认一个操作' };
      out.customModels = { op: 'del', raw: String(value).trim() };
    } else {
      const v = String(value).trim().toLowerCase();
      if (v !== 'all' && v !== 'detected' && !HOOK_TOOLS.includes(v)) {
        return { error: `--hooks 只能是 all|detected|${HOOK_TOOLS.join('|')},收到 ${value}` };
      }
      out.hooks = v;
    }
  }
  if (unknown.length) return { error: `无法识别的参数: ${unknown.join(' ')}。${INIT_USAGE}` };
  if (out.modelIn && out.modelIn !== 'ollama' && out.modelIn !== 'local') {
    return { error: `--model-in 只能是 ollama 或 local,收到 ${out.modelIn}` };
  }
  // auto 动态路由协议(2026-11-29 用户裁定:安装时可配,默认 anthropic):取值域三协议,
  // 'responses' 作 'openai-responses' 的别名接受(用户口径「response 协议」)。
  if (out.autoProtocol != null) {
    const p = normalizeAutoProtocol(out.autoProtocol);
    if (!p) return { error: `--auto-protocol 只能是 anthropic|openai|openai-responses,收到 ${out.autoProtocol}` };
    out.autoProtocol = p;
  }
  // 四档主力模型(2026-11-30 用户需求):--primary-model 档位=值 可重复;这里只校验并归一成表(primaryModelsTable)
  if (out.primaryModels) {
    try { out.primaryModelsTable = parsePrimaryModelArgs(out.primaryModels); } catch (e) { return { error: `${e.message}。${INIT_USAGE}` }; }
  }
  // 品牌优先序(2026-12-12 用户需求:状态面板 tab 页可排序):整表重排——只改次序,不增删品牌;
  // 集合必须 ≡ 默认 9 品牌(校验单源 DEFAULT_BRAND_PRIORITY),缺/重/未知品牌一律拒收
  if (out.brandPriority != null) {
    const err = validateBrandPriority(out.brandPriority);
    if (err) return { error: `--brand-priority ${err}。${INIT_USAGE}` };
    out.brandPriorityTable = out.brandPriority.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  }
  // 自定义模型清单旗标(2026-12-17):单操作互斥 + JSON 载荷形态守卫;字段值域(baseUrl/protocol/models/apiKey)
  // 校验单源在 tokensaverPool.mjs 的 upsert/remove,这里只做解析层能做的形态检查
  if (out.customModels) {
    const cm = out.customModels;
    const mixed = ['roots', 'setRootsGiven', 'modelIn', 'hooks', 'routingOn', 'autoProtocol', 'primaryModels', 'brandPriority', 'memorixLlm', 'interactive', 'ollamaTune'].filter((k) => out[k] != null && out[k] !== false);
    if (mixed.length) return { error: `--custom-models-* 不可与 ${mixed.join('/')} 等部署参数混用(一次只做一个操作)。${INIT_USAGE}` };
    if (cm.op === 'add' || cm.op === 'update') {
      let payload = null;
      try { payload = JSON.parse(cm.raw); } catch { /* 落到下方形态报错 */ }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { error: `--custom-model-${cm.op} 的取值必须是 JSON 对象(如 {"providerId":"my-gate","baseUrl":"https://...","apiKey":"...","models":["m1"]})。${INIT_USAGE}` };
      }
      cm.payload = payload;
      if (cm.op === 'update' && !String(payload.providerId ?? '').trim()) return { error: '--custom-model-update 的 JSON 必须含 providerId' };
    }
    if (cm.op === 'del' && !cm.raw) return { error: '--custom-model-del 需要 providerId 取值' };
  }
  if (out.memorixLlm) {
    const llm = out.memorixLlm;
    const prov = String(llm.provider || '').trim().toLowerCase();
    if (prov !== 'openai' && prov !== 'anthropic' && prov !== 'response') {
      return { error: `--memorix-llm-provider 只能是 openai/anthropic/response(独立 API),收到 ${llm.provider}` };
    }
    if (!llm.model || !String(llm.model).trim() || !llm.baseUrl || !String(llm.baseUrl).trim() || !llm.apiKey || !String(llm.apiKey).trim()) {
      return { error: `--memorix-llm 四参成组:provider/model/base-url/api-key 缺一不可。${INIT_USAGE}` };
    }
    out.memorixLlm.provider = prov;
  }
  if (out.roots != null && out.setRootsGiven) {
    return { error: `--roots 与 --set-roots 不可同时使用(前者并入,后者整表替换)。${INIT_USAGE}` };
  }
  if (out.roots != null && !out.roots.length) {
    return { error: `--roots 需要至少一个路径。${INIT_USAGE}` };
  }
  return out;
}

export function splitRoots(raw) {
  return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** 命令行交互式收集(2026-11-27):--interactive 时问答收集 hooks 与 memorix 蒸馏 LLM 配置。
 *  只做参数收集,不落业务逻辑;结果 { hooks, memorixLlm } 供 parseInitArgs 合并。
 *  hooks 口径与 resolveHookTargets 对齐(单值:detected|all|单个工具名)。
 *  ask 队列化(2026-11-28 修):rl.question 在输入流一次性喂入多行(管道/脚本喂数)时,第二问起
 *  行事件已被旧 callback 消费/丢弃 → promise 永不 resolve → init 挂死(EXIT 13 实测);
 *  自建 line 队列 + closed 兜底(EOF 后的 ask 直接空串),TTY 交互行为不变。 */
export function makeAsk(stream, out = process.stdout) {
  const rl = readline.createInterface({ input: stream, output: out, terminal: false });
  const queue = [];
  let pending = null;
  let closed = false;
  const onLine = (l) => { if (pending) { const p = pending; pending = null; p(l); } else queue.push(l); };
  const onClose = () => { closed = true; if (pending) { const p = pending; pending = null; p(''); } };
  rl.on('line', onLine);
  rl.on('close', onClose);
  const ask = (q) => { out.write(q); return new Promise((r) => { if (queue.length) r(queue.shift()); else if (closed) r(''); else pending = r; }); };
  ask.finish = () => { rl.removeListener('line', onLine); rl.removeListener('close', onClose); };
  return ask;
}

export async function interactiveCollect(initial = {}, { stream = process.stdin, out = process.stdout } = {}) {
  const ask = makeAsk(stream, out);
  try {
    const installed = detectInstalledAgents();
    const hint = installed.length ? `已装:${installed.join('/')}` : `可选:${HOOK_TOOLS.join('/')}`;
    const hooksAns = (await ask(`接入哪些工具?[${hint}] 回车=已安装的全部,或 all/具体工具名:`)).trim().toLowerCase();
    let hooks;
    if (hooksAns === 'all') hooks = 'all';
    else if (HOOK_TOOLS.includes(hooksAns)) hooks = hooksAns;
    else hooks = installed.length ? 'detected' : 'all';
    const llmAns = (await ask('配置 memorix 蒸馏 LLM 吗?[y/N] 只支持独立 API(openai/anthropic/response):')).trim().toLowerCase();
    if (llmAns === 'y' || llmAns === 'yes') {
      const prov = (await ask('协议(openai/anthropic/response):')).trim().toLowerCase() || 'openai';
      const model = (await ask('模型名:')).trim();
      const baseUrl = (await ask('base_url:')).trim();
      const apiKey = (await ask('api_key:')).trim();
      // 20261210-S14-N2:response 协议此前被三元判定静默丢弃(不报错不落盘不提示)——与
      // parseInitArgs/面板/向导 fsm/wizard.html 四处已支持对齐;非法协议同样要出声,不得静默吞。
      const llm = (prov === 'openai' || prov === 'anthropic' || prov === 'response') && model && baseUrl && apiKey
        ? { provider: prov, model, baseUrl, apiKey }
        : null;
      if (!llm && (prov === 'openai' || prov === 'anthropic' || prov === 'response')) {
        out.write(`[warn] memorix 蒸馏 LLM 配置不完整(模型名/base_url/api_key 缺项),已跳过。协议=${prov}\n`);
      } else if (!['openai', 'anthropic', 'response'].includes(prov)) {
        out.write(`[warn] 未知协议「${prov}」(支持 openai/anthropic/response),已跳过 memorix 蒸馏 LLM 配置。\n`);
      }
      return { hooks, memorixLlm: llm };
    }
    return { hooks, memorixLlm: null };
  } finally {
    // stdin 是宿主资源不归本工具所有,不 rl.close()(只摘自己的 line/close 监听),
    // 防 EOF 残余事件复挂;out 不动。
    ask.finish?.();
  }
}

/** 注解保留策略:roots 实际变化时旧注解可能指向已剔除的目录,整表重置;--roots 未变或未传则增量保留。 */
export function rollKnownAnnotations(prev, rootsChanged) {
  if (!prev || typeof prev !== 'object' || Array.isArray(prev)) return {};
  return rootsChanged ? {} : prev;
}

/**
 * knownAnnotations 迁移(2026-11-07 用户拍板:注解库拆出 config,独立 data/known-annotations.json):
 * 旧 config 键存在 ⇒ 条目并入新文件(新文件已有条目优先,旧条目补缺),然后从 config 删键。
 * 幂等:config 无该键时零动作。纯 I/O 在调用方(init 主流程),本函数可测。
 */
export function migrateKnownAnnotations(cfgOld, annFile = KNOWN_ANNOTATIONS_PATH) {
  const old = cfgOld && cfgOld.knownAnnotations;
  if (old === undefined) return { migrated: 0, removedKey: false };
  if (!old || typeof old !== 'object' || Array.isArray(old) || !Object.keys(old).length) {
    delete cfgOld.knownAnnotations;
    return { migrated: 0, removedKey: true };
  }
  let cur = {};
  try {
    const j = JSON.parse(fs.readFileSync(annFile, 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) cur = j;
  } catch { cur = {}; }
  let added = 0;
  for (const [k, v] of Object.entries(old)) if (!(k in cur)) { cur[k] = v; added += 1; }
  fs.mkdirSync(path.dirname(annFile), { recursive: true });
  fs.writeFileSync(annFile, JSON.stringify(cur, null, 2) + '\n');
  delete cfgOld.knownAnnotations;
  return { migrated: added, removedKey: true, total: Object.keys(cur).length };
}

/** skipDirs 迁移(2026-12-06 用户裁定「客户端布局不跳 code-index 收进默认表」):剥掉存量配置里按名
 *  'code-index' 的跳过项。理由:客户端布局工具在 Program Files(非 git 仓),build 的 hub 豁免失效,
 *  按名跳会误伤用户开发仓里的工具源码(实证:84 条注解死链);工具自身排除由 build.mjs 路径判定兜底
 *  (非 hub 时 isModuleDir 按真实路径排除)。只剥这一项,其余用户自定义项不动;幂等,无则零动作。 */
export function migrateSkipDirsCodeIndex(cfgOld) {
  if (!cfgOld || !Array.isArray(cfgOld.skipDirs) || !cfgOld.skipDirs.includes('code-index')) return { removed: false };
  cfgOld.skipDirs = cfgOld.skipDirs.filter((d) => d !== 'code-index');
  return { removed: true };
}

/** 播种默认路由价格表(P2,2026-11-24):data/routing/model-prices.json 是 gitignored 本地资产、不随包,
 *  全新安装(尤其复制部署不带 data/)缺它 → loadModelPrices 返回 null → auto 综合费率行与 rowCost/blendedRate
 *  成本统计静默缺失(路由定档本身不受影响)。仅在缺失时写一份默认 tiers 代表价(R3=1x 基准),
 *  已有则绝不覆盖(用户实际资费优先)。幂等;返回 {seeded, file, note?}。 */
export function seedDefaultModelPrices({ dataDir = DATA_DIR } = {}) {
  const file = path.join(dataDir, 'routing', 'model-prices.json');
  if (fs.existsSync(file)) return { seeded: false, file, note: '已有价格表,不覆盖' };
  const table = {
    $说明: 'auto 综合费率表(init 播种的默认代表价,非实际资费):按四个难度档位计价,单位元/百万 tokens。请按所接供应商的实际资费编辑本文件,即时生效。每档 input/cacheRead/output 三段单价 + cacheWrite(缺省按 input 计)。轮的档位由代理定档决定。',
    priceTableVersion: 2,
    tiers: {
      R1: { input: 2, cacheRead: 0.04, output: 8, cacheWrite: 2 },
      R2: { input: 9, cacheRead: 0.3, output: 27, cacheWrite: 9 },
      R3: { input: 20, cacheRead: 2, output: 100, cacheWrite: 20 },
      R4: { input: 28.6, cacheRead: 2.86, output: 143, cacheWrite: 28.6 },
    },
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(table, null, 2) + '\n');
  return { seeded: true, file };
}

// ---------- Memorix 跨会话记忆集成(2026-11-25 用户拍板:默认开,替代 OpenViking) ----------

/** Memorix 要求 Node ≥22.18(实测 22.19 可用);旧 Node 跳过安装不阻主流程。纯函数。 */
export function memorixNodeOk(nodeVersion) {
  const m = /^v(\d+)\.(\d+)\.(\d+)/.exec(String(nodeVersion || ''));
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 22 || (major === 22 && minor >= 18);
}

/** 按 modelIn 生成 Memorix 嵌入 TOML(阶段A,2026-11-25):GPU=Ollama OpenAI 兼容层(须带 /v1,
 *  memorix 1.10.x 直拼 ${base_url}/embeddings);CPU=本地常驻 RESIDENT_PORT 的 OpenAI 方言 shim(同 pipe)。
 *  两种接法均已实弹验证(api-qwen3 1024d / api-jina 768d)。纯函数。 */
/** 只产 [embedding] 段(补写场景用;20261127 修 S14-N1:旧实现连同 [memory] 一起返回,
 *  导致已有 [memory] 的配置文件被追加出第二个 memory 表 → TOML 非法/覆盖用户设置)。 */
export function memorixEmbeddingSection(modelIn) {
  if (modelIn === 'local') {
    return ['[embedding]',
      'provider = "api"',
      'model = "jina-embeddings-v2-base-zh"',
      `base_url = "http://127.0.0.1:${RESIDENT_PORT}"`,
      'api_key = "none"',
      'dimensions = 768',
      ''].join('\n');
  }
  return ['[embedding]',
    'provider = "api"',
    'model = "qwen3-embedding:0.6b"',
    'base_url = "http://127.0.0.1:11434/v1"',
    'api_key = "none"',
    'dimensions = 1024',
    ''].join('\n');
}

/** 完整默认模板([embedding]+[memory])——**仅用于新建文件**。 */
export function memorixEmbeddingToml(modelIn) {
  return memorixEmbeddingSection(modelIn) + ['[memory]', 'inject = "full"', 'formation = "active"', ''].join('\n');
}

/** 写 ~/.memorix/config.toml。新建=完整模板;已存在则**只补缺失的 [embedding] 段**(既有 [memory] 原样保留;
 *  用户改过则整体不动)。返回 {written, file, note}。 */
export function ensureMemorixConfig({ home = os.homedir(), modelIn = 'local' } = {}) {
  const file = path.join(home, '.memorix', 'config.toml');
  try {
    if (fs.existsSync(file)) {
      const prev = fs.readFileSync(file, 'utf8');
      if (/\[embedding\]/.test(prev)) return { written: false, file, note: '已有 config.toml(含 [embedding]),不覆盖' };
      // S14-N1(20261127):补写只追加 [embedding] 段——旧实现追加完整模板会把 [memory] 写第二遍。
      fs.writeFileSync(file, prev.trimEnd() + '\n\n' + memorixEmbeddingSection(modelIn));
      return { written: true, file, note: '已有 config.toml,已补 [embedding] 段(既有 [memory] 原样保留)' };
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, memorixEmbeddingToml(modelIn));
    return { written: true, file, note: '新建' };
  } catch (e) { return { written: false, file, note: `写失败:${e.message}` }; }
}

/** 切档同步 Memorix 嵌入配置(2026-11-25):现 [embedding] 段恰等于两套受管模板之一才按 modelIn 重写,
 *  用户自定义段不动(SOP N11);保留 [memory]/[agent] 等其余段落。warm.mjs 每次预热收尾调用,幂等。
 *  无文件/缺段委托 ensureMemorixConfig(播种口径不变)。返回 {synced, file, note}。fail-open。 */
/** 数据配置是否显式写了 modelIn(ollama|local)。缺文件/缺键/非法值 → false。
 *  warm 同步 Memorix 配置的门闩:缺省时 loadConfig 会回落 local,若在沙盒数据目录(CODE_INDEX_DATA_DIR)下
 *  跑 warm,就会把真实 ~/.memorix/config.toml 误改成 local 模板并杀后台(2026-11-29 实测)。 */
export function hasExplicitModelIn(configPath = CONFIG_PATH) {
  try {
    const m = JSON.parse(fs.readFileSync(configPath, 'utf8'))?.modelIn;
    return m === 'ollama' || m === 'local';
  } catch { return false; }
}

/** warm 能否同步真实 ~/.memorix/config.toml(2026-11-29 彻底收口):
 *  ①数据目录必须是默认布局目录(托盘/安装态也走默认布局;沙盒 CODE_INDEX_DATA_DIR 指向别处 → 拒绝);
 *  ②数据配置须显式写了 modelIn。二者缺一不可,否则沙盒 warm 会把真实 Memorix 配置改写并杀后台。 */
export function memorixSyncAllowed({
  dataDir = DATA_DIR,
  configPath = CONFIG_PATH,
  defaultDataDir = resolveLayout({ moduleDir: here, cwd: process.cwd(), env: {} }).dataDir,
} = {}) {
  if (path.resolve(dataDir) !== path.resolve(defaultDataDir)) return false;
  return hasExplicitModelIn(configPath);
}

export function syncMemorixEmbedding({ home = os.homedir(), modelIn = 'local' } = {}) {
  const file = path.join(home, '.memorix', 'config.toml');
  try {
    if (!fs.existsSync(file)) {
      const r = ensureMemorixConfig({ home, modelIn });
      return { synced: r.written, file, note: r.note };
    }
    const prev = fs.readFileSync(file, 'utf8');
    const lines = prev.split('\n');
    const start = lines.findIndex((l) => l.trim() === '[embedding]');
    if (start < 0) {
      const r = ensureMemorixConfig({ home, modelIn });
      return { synced: r.written, file, note: r.note };
    }
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) { end = i; break; }
    }
    const norm = (ls) => ls.map((l) => l.trim()).filter(Boolean).join('\n');
    const cur = norm(lines.slice(start, end));
    const tplSection = (m) => {
      const t = memorixEmbeddingToml(m).split('\n');
      const s = t.indexOf('[embedding]');
      const e = t.findIndex((l, i) => i > s && l.startsWith('['));
      return norm(t.slice(s, e < 0 ? t.length : e));
    };
    // 2026-12-03 审计修(升级阻断):端口分域后 local 段 base_url 由 8118 变 8120(客户端)。
    // 旧口径 managed = 「当前段逐字等于某模板」⇒ 存量机的旧端口段判等失败 → 被当成「用户自定义」
    // 拒绝覆盖 → Memorix 永远连旧端口(客户端常驻已在 8120),语义检索静默降级为词法。
    // 现改为**语义判等**:除 base_url 的端口外其余键值与模板一致即视为受管段(端口是可变字段,
    // 由本函数负责对齐);用户真改过 model/dimensions/provider/api_key 仍判自定义、不动。
    const stripPort = (s) => s.replace(/base_url\s*=\s*"http:\/\/127\.0\.0\.1:\d+(\/v1)?"/g, 'base_url = "<port>"');
    const managed = ['local', 'ollama'].some((m) => stripPort(cur) === stripPort(tplSection(m)));
    if (!managed) return { synced: false, file, note: '用户自定义 [embedding],不覆盖' };
    const target = tplSection(modelIn);
    if (cur === target) return { synced: false, file, note: '已同步' };
    const targetLines = memorixEmbeddingToml(modelIn).split('\n');
    const ts = targetLines.indexOf('[embedding]');
    const te = targetLines.findIndex((l, i) => i > ts && l.startsWith('['));
    const next = [...lines.slice(0, start), ...targetLines.slice(ts, te < 0 ? targetLines.length : te), ...lines.slice(end)].join('\n');
    fs.writeFileSync(file, next);
    return { synced: true, file, note: `已同步 ${modelIn}`, changedAt: Date.now() };
  } catch (e) { return { synced: false, file, note: `同步失败:${e.message}` }; }
}

/** 存量机 inject 升档同步(2026-11-26 用户拍板:所有 agent 工具默认 full 保跨会话记忆生效)。
 *  ensureMemorixConfig 见 [embedding] 即不覆盖、syncMemorixEmbedding 只碰 [embedding]——存量机的
 *  inject="minimal" 播种值没人改,这里补上:仅把恰为旧播种默认 "minimal" 的行升为 "full";
 *  用户显式改过的其他值(silent/自定义)不动(N11 同口径)。幂等;无文件/无该行 no-op。
 *  返回 {synced, file, note}。fail-open。 */
export function syncMemorixInject({ home = os.homedir() } = {}) {
  const file = path.join(home, '.memorix', 'config.toml');
  try {
    if (!fs.existsSync(file)) return { synced: false, file, note: '无 config.toml,不处理' };
    const prev = fs.readFileSync(file, 'utf8');
    if (!/^\s*inject\s*=\s*"minimal"\s*$/m.test(prev)) return { synced: false, file, note: '非 minimal 播种值,不动' };
    fs.writeFileSync(file, prev.replace(/^(\s*inject\s*=\s*)"minimal"(\s*)$/m, '$1"full"$2'));
    return { synced: true, file, note: 'inject minimal→full(存量播种值升档)', changedAt: Date.now() };
  } catch (e) { return { synced: false, file, note: `同步失败:${e.message}` }; }
}

/** TOML 基本字符串转义(P3,2026-11-27):值含引号/反斜杠/换行会产非法 TOML,api_key 尤其高风险。 */
export function tomlEscape(s) {
  return String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '').replace(/\n/g, '\\n');
}

/** 只产 [memory.llm] 段(形成/压缩/去重管道的 memory scope LLM;2026-11-30 起蒸馏配置单源)。
 *  vendor dist 的 getResolvedMemoryLane 只读 toml.memory.llm,不回退 [agent]——
 *  故蒸馏必须靠本段启用。[agent] 仅供 agent scope(memorix ask),TokenSaver 全仓零引用,不再写入。
 *  段首 # tokensaver-managed 是受管标记,sync 只凭它判定受管,杜绝覆盖用户手改段。 */
export function memorixMemoryLlmSection(llm) {
  const provider = tomlEscape(llm?.provider);
  const model = tomlEscape(llm?.model);
  const baseUrl = tomlEscape(llm?.baseUrl);
  const apiKey = tomlEscape(llm?.apiKey);
  return ['[memory.llm]',
    '# tokensaver-managed',
    `provider = "${provider}"`,
    `model = "${model}"`,
    `base_url = "${baseUrl}"`,
    `api_key = "${apiKey}"`,
    ''].join('\n');
}

/** 写 ~/.memorix/config.toml 的 [memory.llm] 段(蒸馏 LLM 单源;2026-11-30 起不再写 [agent])。
 *  无文件 → ensureMemorixConfig 播种后写;有文件无 [memory.llm] → 插到 [memory] 段后;
 *  有 [memory.llm] 且受管(含 # tokensaver-managed)→ 重写;用户手改 [memory.llm] → 不动(N11)。
 *  迁移:旧版受管写入的 [agent] 段(含 # tokensaver-managed)会被清理——配置已迁到 [memory.llm];
 *  用户手改的 [agent](无受管标记)保留不动。
 *  provider 白名单在 parseInitArgs 已校验;此处 fail-open。 */
export function syncMemorixMemoryLlm({ home = os.homedir(), llm = null } = {}) {
  if (!llm) return { synced: false, file: null, note: '未提供 memorix LLM 配置,跳过' };
  const file = path.join(home, '.memorix', 'config.toml');
  try {
    if (!fs.existsSync(file)) {
      const r = ensureMemorixConfig({ home, modelIn: 'local' });
      if (!r.written && !fs.existsSync(file)) return { synced: false, file, note: `无 config.toml 且播种失败:${r.note}` };
    }
    let lines = fs.readFileSync(file, 'utf8').split('\n');
    // 迁移清理:移除旧版受管写入的 [agent] 段(仅当含 # tokensaver-managed 标记;用户手改段不动)
    let removedLegacyAgent = false;
    {
      const hi = lines.findIndex((l) => l.trim() === '[agent]');
      if (hi >= 0) {
        let end = lines.length;
        for (let i = hi + 1; i < lines.length; i++) if (/^\s*\[/.test(lines[i])) { end = i; break; }
        const cur = lines.slice(hi, end).map((l) => l.trim()).filter(Boolean).join('\n');
        if (/^#\s*tokensaver-managed\s*$/m.test(cur)) {
          lines = [...lines.slice(0, hi), ...lines.slice(end)];
          removedLegacyAgent = true;
        }
      }
    }
    // 纯函数:定位 header 段,受管则替换为 block;缺则插到 afterHeader 段后(无则末尾追加)。
    const syncBlock = (header, block, { afterHeader = null } = {}) => {
      const blockLines = block.trim().split('\n');
      const hi = lines.findIndex((l) => l.trim() === header);
      if (hi < 0) {
        let at = lines.length;
        if (afterHeader) {
          const ai = lines.findIndex((l) => l.trim() === afterHeader);
          if (ai >= 0) {
            let e = lines.length;
            for (let i = ai + 1; i < lines.length; i++) if (/^\s*\[/.test(lines[i])) { e = i; break; }
            at = e;
          }
        }
        lines = [...lines.slice(0, at), '', ...blockLines, ...lines.slice(at)];
        return { changed: true, managed: true };
      }
      let end = lines.length;
      for (let i = hi + 1; i < lines.length; i++) if (/^\s*\[/.test(lines[i])) { end = i; break; }
      const norm = (ls) => ls.map((l) => l.trim()).filter(Boolean).join('\n');
      const cur = norm(lines.slice(hi, end));
      const isManaged = /^#\s*tokensaver-managed\s*$/m.test(cur);
      if (!isManaged) return { changed: false, managed: false };
      const target = norm(blockLines);
      if (cur === target) return { changed: false, managed: true };
      lines = [...lines.slice(0, hi), ...blockLines, ...lines.slice(end)];
      return { changed: true, managed: true };
    };
    const m = syncBlock('[memory.llm]', memorixMemoryLlmSection(llm), { afterHeader: '[memory]' });
    if (!m.managed) return { synced: false, file, note: '用户自定义 [memory.llm] 段,不覆盖' };
    if (!removedLegacyAgent && !m.changed) return { synced: false, file, note: '已同步' };
    fs.writeFileSync(file, lines.join('\n').trimEnd() + '\n');
    return { synced: true, file, note: removedLegacyAgent ? '已迁移:清理受管 [agent],写入 [memory.llm]' : '已同步 [memory.llm] 段(蒸馏 LLM)', changedAt: Date.now() };
  } catch (e) { return { synced: false, file, note: `同步失败:${e.message}` }; }
}

/** 判定某 memorix serve 进程是否「持有旧嵌入配置」(纯函数,供单测)。
 *  口径(用户拍板 2026-11-25):切档只改 ~/.memorix/config.toml 的嵌入端点,memorix 二进制路径不变,
 *  所以判据不是「路径不同」而是「进程启动早于配置改写时刻」——它读到的就是旧配置。
 *  边界:①只认 serve 长驻(hook/status 等短命进程不杀);②命令行含 memorix 但入口不可辨 → 不碰;
 *  ③启动时间不可辨 → 不碰(宁不杀,不可误伤);④与新入口路径不同的一律杀(本地化迁移:旧全局路径的 serve 必须换)。
 *  入参 cmd=归一化命令行;startedAt=进程启动时间戳(ms,可空);cfgChangedAt=配置改写时刻(ms);newEntry=新入口。 */
export function memorixServeIsStale(cmd, startedAt, cfgChangedAt, newEntry = '') {
  const norm = String(cmd || '').split(/[\\/]/).join('/');
  if (!/memorix/i.test(norm)) return false;
  if (!/\bserve\b/.test(norm)) return false; // 只认 serve 长驻
  const js = norm.match(/[^\s"']*memorix[^\s"']*\.js/i);
  if (!js) return false; // 入口不可辨 → 不碰(N11 不误伤用户自装)
  const target = String(newEntry || '').split(/[\\/]/).join('/');
  if (target && js[0] !== target) return true; // 指向旧安装路径 → 换
  if (!Number.isFinite(startedAt) || !Number.isFinite(cfgChangedAt)) return false; // 启动时间不可辨 → 不碰
  return startedAt < cfgChangedAt; // 早于配置改写 = 持有旧配置
}

/** 切档后结束持有旧嵌入配置的 memorix serve 长驻进程(2026-11-25 用户拍板:自动重启 MCP)。
 *  背景:memorix 无配置热重载(resetProvider 零调用点 / toml 缓存无失效入口,实测 vendor dist),
 *  改写 ~/.memorix/config.toml 后已在跑的 serve 进程仍持旧 provider → 记忆语义检索停留在旧端点。
 *  宿主(ZCode/Qoder/Cursor)的 MCP 客户端在 stdio 断开后重连并按注册条目重拉 → 新入口/新配置生效。
 *  只杀「持有旧配置」或「指向旧安装路径」的进程;用户自装且配置未变的实例不动。fail-open。 */
export function killStaleMemorixServe({
  newEntry = '', cfgChangedAt = 0, platform = process.platform, onInfo = console.error,
  listFn = findNodeScriptProcesses, killFn = (pid) => process.kill(pid),
  startFn = startBackgroundSync, logFn = (e) => appendWatchdogLog(e),
} = {}) {
  const scanned = [];
  const killed = [];
  let controlPlaneKilled = false;
  try {
    const procs = listFn({ scriptNames: ['memorix'], moduleDir: '', platform, withStartedAt: true });
    for (const p of procs) {
      if (!memorixServeIsStale(p.cmd, p.startedAt, cfgChangedAt, newEntry)) continue;
      scanned.push(p.pid);
      try {
        killFn(p.pid);
        killed.push(p.pid);
        // serve-http = 后台 control plane:宿主不会替它重拉(无 stdio 连接),必须自己拉起,否则队列停滞
        const isControlPlane = /\bserve-http\b/.test(p.cmd);
        if (isControlPlane) controlPlaneKilled = true;
        logFn({ action: 'killed-stale-serve', pid: p.pid, controlPlane: isControlPlane, cfgChangedAt });
        onInfo(`  [ok] 已结束旧 Memorix ${isControlPlane ? '后台 control plane' : 'MCP'} 进程 ${p.pid}(嵌入配置已变更)`);
      } catch { /* 已退出 */ }
    }
  } catch { /* 枚举失败 fail-open */ }
  let relaunched = null;
  if (controlPlaneKilled) {
    relaunched = startFn();
    logFn({ action: 'relaunch-control-plane', ok: relaunched.ok, detail: relaunched.detail });
    onInfo(`  [${relaunched.ok ? 'ok' : 'warn'}] 后台 control plane 已按新配置重拉(${relaunched.detail})`);
  }
  return { scanned, killed, relaunched };
}

/** 安装/校验本地 memorix(2026-11-25 用户拍板:CLI 模式不占全局 npm,与客户端随包同构):
 *  装进 code-index/vendor/memorix/(独立 package.json 隔离区)。
 *  ⚠️ 不能装进 code-index/node_modules 本体(2026-11-25 实弹两坑):①在主目录跑
 *  `npm i memorix --omit=optional` 会按 memorix 视角重算整棵树,裁掉主项目 sharp 的 win32 平台可选件
 *  (transformersLoader 崩);②--no-save 装的包会被下一次主项目 `npm install` 当 extraneous 剪掉。
 *  vendor 子目录有自己的 package.json(memorix 登记为 dependency),主项目 npm 不认识也不会碰它。
 *  --omit=optional 只作用于 vendor 树(裁 @lancedb 326MB/better-sqlite3,api 路径零依赖,916MB→~250MB)。
 *  版本钉 MEMORIX_PINNED_VERSION 只作用于这份 CLI vendor。已装版本等于钉则只重打补丁;
 *  读到的版本与钉不同则删掉 vendor 再装钉版。安装包内置版本另钉在
 *  tray/build/stage-memorix.mjs 的 MEMORIX_PACK_VERSION,两边互不跟随。失败一律不阻主流程(fail-open)。
 *  moduleDir 注入供单测(不真 npm)。npmSpawn 注入供单测,默认真 npm。 */
import { patchMemorixCursorContinuation } from './memorixCursorPatch.mjs';
import { patchMemorixAnthropicUrl } from './memorixAnthropicUrlPatch.mjs';
import { patchMemorixResponseProtocol } from './memorixResponseProtocolPatch.mjs';
import { patchMemorixEmbedTimeout } from './memorixEmbedTimeoutPatch.mjs';
import { patchMemorixReconcileLock } from './memorixReconcilePatch.mjs';
import { patchMemorixBriefBudget } from './memorixBriefBudgetPatch.mjs';
import { CURSOR_MEMORIX_EVENTS, cursorMemorixTimeoutSec } from './memorix-cursor-hook.mjs';
export const MEMORIX_PINNED_VERSION = '1.13.0';
export function memorixVendorDir(moduleDir = here) { return path.join(moduleDir, 'vendor', 'memorix'); }
export function memorixLocalEntry(moduleDir = here) { return path.join(memorixVendorDir(moduleDir), 'node_modules', 'memorix', 'dist', 'cli', 'index.js'); }
function readMemorixInstalledVersion(moduleDir) {
  try {
    const ver = JSON.parse(fs.readFileSync(path.join(memorixVendorDir(moduleDir), 'node_modules', 'memorix', 'package.json'), 'utf8')).version;
    return typeof ver === 'string' && ver ? ver : null;
  } catch { return null; }
}
function applyMemorixVendorPatches(entry, onInfo) {
  const patched = patchMemorixCursorContinuation(entry);
  if (!patched.ok) onInfo(`  [warn] memorix cursor 通道补丁未打上(${patched.reason})`);
  else if (patched.changed) onInfo('  [ok] memorix cursor 通道补丁已打上(续接简报+编辑正文+回复准入)');
  const anth = patchMemorixAnthropicUrl(entry);
  if (!anth.ok) onInfo(`  [warn] memorix anthropic 端点补丁未打上(${anth.reason})`);
  else if (anth.changed) onInfo('  [ok] memorix anthropic 端点已归一为 /v1/messages(蒸馏兼容千帆/DeepSeek 等)');
  const resp = patchMemorixResponseProtocol(entry);
  if (!resp.ok) onInfo(`  [warn] memorix response 协议补丁未打上(${resp.reason})`);
  else if (resp.changed) onInfo('  [ok] memorix response 协议已接入(/responses 端点,蒸馏可选 response 协议)');
  const emb = patchMemorixEmbedTimeout(entry);
  if (!emb.ok) onInfo(`  [warn] memorix 嵌入批超时补丁未打上(${emb.reason})`);
  else if (emb.changed) onInfo('  [ok] memorix 嵌入批超时已放宽(默认 60s/按批线性,防 10s abort 空占 Ollama 队列)');
  const lock = patchMemorixReconcileLock(entry);
  if (!lock.ok) onInfo(`  [warn] memorix SQLite 锁补丁未打上(${lock.reason})`);
  else if (lock.changed) onInfo('  [ok] memorix SQLite 锁补丁已打上(reconcile 事务外读 + 判定认 node:sqlite + 默认事务 IMMEDIATE)');
  const brief = patchMemorixBriefBudget(entry);
  if (!brief.ok) onInfo(`  [warn] memorix 简报预算补丁未打上(${brief.reason})`);
  else if (brief.changed) onInfo('  [ok] memorix 简报预算已放宽(默认 180→480、硬上限 320→1200,记忆段不再被砍到 0 条)');
}
export function installMemorixLocal({ onInfo = console.error, npmRegistry = null, timeoutMs = 10 * 60 * 1000, moduleDir = here, npmSpawn = spawnSync } = {}) {
  if (!memorixNodeOk(process.version)) {
    onInfo(`  [note] Node ${process.version} < 22.18,Memorix(跨会话记忆)跳过安装(不影响索引/路由)`);
    return { installed: false, reason: 'node-too-old' };
  }
  const entry = memorixLocalEntry(moduleDir);
  const installedVer = readMemorixInstalledVersion(moduleDir);
  if (fs.existsSync(entry) && (!installedVer || installedVer === MEMORIX_PINNED_VERSION)) {
    applyMemorixVendorPatches(entry, onInfo);
    onInfo('  [ok] memorix 已本地安装(校验过)');
    return { installed: true, already: true, entry };
  }
  if (installedVer && installedVer !== MEMORIX_PINNED_VERSION) {
    onInfo(`  [note] memorix v${installedVer} ≠ 钉版 ${MEMORIX_PINNED_VERSION},重装`);
    try { fs.rmSync(memorixVendorDir(moduleDir), { recursive: true, force: true }); }
    catch (e) { return { installed: false, reason: `旧 vendor 删除失败:${e.message}` }; }
  }
  const vendor = memorixVendorDir(moduleDir);
  try {
    fs.mkdirSync(vendor, { recursive: true });
    fs.writeFileSync(path.join(vendor, 'package.json'), JSON.stringify({ name: 'memorix-vendor', private: true, version: '0.0.0', dependencies: { memorix: MEMORIX_PINNED_VERSION } }, null, 2) + '\n');
  } catch (e) { return { installed: false, reason: `vendor 目录写失败:${e.message}` }; }
  const args = ['install', '--omit=optional', '--no-audit', '--no-fund'];
  if (npmRegistry) args.push(`--registry=${npmRegistry}`);
  const r = npmSpawn('npm', args, { cwd: vendor, windowsHide: true, encoding: 'utf8', timeout: timeoutMs, shell: true });
  if (r.status === 0 && fs.existsSync(entry)) {
    applyMemorixVendorPatches(entry, onInfo);
    onInfo(`  [ok] memorix 已本地安装 v${MEMORIX_PINNED_VERSION}(vendor 隔离区,--omit=optional 裁剪,不占全局 npm)`);
    return { installed: true, entry };
  }
  onInfo(`  [warn] memorix 本地安装失败(不阻主流程;可手动在 code-index/vendor/memorix 执行 npm i --omit=optional):${String(r.stderr || '').slice(0, 120)}`);
  return { installed: false, reason: 'npm-failed' };
}

/** 从 memorix CLI 的 stdout 提取 JSON(防御层,B1 2026-11-25 实测闭环)。
 *  实测:memorix --json 模式日志走 stderr、stdout 纯 JSON(status/doctor/recent 三命令首字符皆 {、零 [memorix])。
 *  故 spawn 只取 stdout 即可直接 parse;本函数是稳健兜底——万一上游某版本往 stdout 掺 [memorix] 日志/
 *  ExperimentalWarning,取首个 { 或 [ 起的子串试解析,失败再逐行扫描找完整 JSON 块。纯函数,供单测与 B2 微 CLI 消费。
 *  返回解析后的对象;无合法 JSON 返回 null(fail-open,调用方按 absent 处理)。 */
export function extractMemorixJson(stdout) {
  const s = String(stdout || '');
  if (!s.trim()) return null;
  // 快路径:整段就是 JSON(实测常态)
  try { return JSON.parse(s); } catch { /* 掺了前缀/后缀,走提取 */ }
  // 找 JSON 起点:逐行取 trim 后以 { 或 [ 开头的行(不能全局 search 字符——
  // [memorix] 日志的 [ 会被误当数组起点)。memorix 输出皆对象,优先 {。
  const lines = s.split('\n');
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith('{')) { startIdx = i; break; } // 对象起点直接认(memorix 输出皆对象)
    // [ 开头须后跟 JSON 数组合法首字符,排除 [memorix] 这类日志([m 字母不算)
    if (t.startsWith('[') && /^[\s]*\[["\{\[\d\-tfn]/.test(t)) { startIdx = i; break; }
  }
  if (startIdx < 0) return null;
  const body = lines.slice(startIdx).join('\n');
  try { return JSON.parse(body); } catch { /* 末尾可能有噪声,截到最后一个 } 或 ] */ }
  for (const close of ['}', ']']) {
    const end = body.lastIndexOf(close);
    if (end > 0) {
      try { return JSON.parse(body.slice(0, end + 1)); } catch { /* 继续 */ }
    }
  }
  return null;
}

/** 注册 Memorix MCP 到 ZCode(B2,2026-11-25):写 ~/.zcode/cli/config.json 的 mcp.servers.memorix
 *  (照 OpenViking 范式 {command,args,env})。command=node 运行时,args=[memorix CLI, serve, --mode, micro]。
 *  同入口幂等不重写;入口漂移(含跨布局)恒刷新(2026-12-05 裁定,见 memorixMcpEntryStale);
 *  memorix 未安装/CLI 探不到则跳过(fail-open)。返回 {registered, note}。 */
export function ensureMemorixMcp({ home = os.homedir(), cli = null } = {}) {
  const file = path.join(home, '.zcode', 'cli', 'config.json');
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { registered: false, note: '无 ZCode config.json(宿主未装)' }; }
  const resolved = cli || resolveMemorixCliForInit();
  const existing = cfg?.mcp?.servers?.memorix;
  if (existing && !memorixMcpEntryStale(existing, resolved)) return { registered: true, note: '已注册,不覆盖' };
  if (!resolved) return { registered: false, note: 'memorix CLI 未探到,跳过 MCP 注册' };
  cfg.mcp = cfg.mcp || {};
  cfg.mcp.servers = cfg.mcp.servers || {};
  cfg.mcp.servers.memorix = memorixMcpServerEntry(resolved);
  try {
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
    return { registered: true, note: existing ? '入口漂移已刷新 mcp.servers.memorix' : '已注册 mcp.servers.memorix' };
  } catch (e) { return { registered: false, note: `写失败:${e.message}` }; }
}

/** 装机态 packed memorix CLI(纯路径核对,20261125 修复 0.2.26 测试机记忆 MCP 灯灰):
 *  布局 resources/node_modules/{code-index,memorix} 同级,入口=模块目录/../memorix/dist/cli/index.js。
 *  不 import memorixStatus.resolveMemorixCli——它反向 import 本文件 extractMemorixJson,顶层会成环。
 *  command=node 绝对路径+JS 入口(N102 口径)。探不到返回 null。moduleDir 注入供单测。 */
export function resolvePackedMemorixCli({ moduleDir = here } = {}) {
  const entry = path.join(moduleDir, '..', 'memorix', 'dist', 'cli', 'index.js');
  return fs.existsSync(entry) ? { command: process.execPath, args: [entry], source: 'packed' } : null;
}

/** init 侧探 memorix CLI(避免循环 import 内联轻量版)。本地 node_modules 优先(2026-11-25 本地化),
 *  装机 packed 次之(2026-12-02 修复:托盘「修复」走本函数,装机布局 vendor 被 extraResources 排除,
 *  只查 vendor+PATH 恒 null → ensure*MemorixMcp 全部跳过,MCP 写不进;随包 memorix 明明在位),
 *  PATH 末位兜底(存量全局安装兼容)。PATH 探到后必须解析出真实 JS 入口:
 *  `node memorix` 按路径解析会 Cannot find module(2026-11-25 实证),裸 .cmd shim 又依赖宿主 shell。
 *  Windows:npm 全局 shim 与 node_modules 同目录;POSIX:bin 符号链接 realpath 直指 CLI JS。
 *  解析不出才回退命令名(交宿主 shell 解析)。返回 {command,args,source} 或 null。 */
export function resolveMemorixCliForInit({ moduleDir = here } = {}) {
  const local = memorixLocalEntry(moduleDir);
  if (fs.existsSync(local)) return { command: process.execPath, args: [local], source: 'local' };
  const packed = resolvePackedMemorixCli({ moduleDir }); // 开发布局 <仓>/memorix 不存在 → 恒 null,不影响本地/PATH 口径
  if (packed) return packed;
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['memorix'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  if (probe.status !== 0 || !String(probe.stdout || '').trim()) return null;
  const shim = String(probe.stdout).split('\n')[0].trim();
  const candidates = [path.join(path.dirname(shim), 'node_modules', 'memorix', 'dist', 'cli', 'index.js')];
  try { candidates.push(fs.realpathSync(shim)); } catch { /* 非符号链接 */ }
  for (const c of candidates) {
    if (/\.js$/i.test(c) && fs.existsSync(c)) return { command: process.execPath, args: [c], source: 'path' };
  }
  return { command: 'memorix', args: [], source: 'path-shim' };
}

/** MCP 条目入口漂移判定(2026-11-25 本地化迁移;2026-12-05 用户裁定改恒重接):已注册条目的 JS 入口
 *  (args 首个 .js)与当前解析不一致 → 一律须刷新,**不再因旧入口文件仍在盘上就保留**(旧 N11 作废)。
 *  为什么改:CLI 模式与客户端安装态是两套布局(开发仓 vendor vs 安装目录随包 memorix),切换后旧入口
 *  往往仍活(开发仓没删)——N11 把「旧入口活着」当用户自装证据不覆盖,于是四端 MCP 条目长期指向
 *  另一布局的副本,「旧入口与新入口混用不被感知」(2026-12-04 客户端切换实弹:条目恒指开发仓)。
 *  我们写的条目形态本就唯一(command=node 绝对路径 + args 首项 memorix CLI js + serve --mode micro),
 *  用户自装 memorix 不会长成这样;真自装形态(裸命令/不同 args)解析不出 .js 入口,仍走 false 不碰。
 *  返回 true=应刷新。纯函数供单测;existsSync 形参保留(测试注入用,语义已不参与判定)。 */
export function memorixMcpEntryStale(entry, resolved, existsSync = fs.existsSync) {
  if (!entry || !resolved) return false;
  const oldJs = Array.isArray(entry.args) ? entry.args.find((a) => typeof a === 'string' && /\.js$/i.test(a)) : null;
  const newJs = resolved.args.find((a) => typeof a === 'string' && /\.js$/i.test(a));
  if (!oldJs || !newJs) return false;
  return path.resolve(oldJs) !== path.resolve(newJs);
}

/** 三宿主共用的 Memorix MCP stdio 条目。command/args 前缀由 CLI 解析决定,这里只追加 serve。 */
export function memorixMcpServerEntry(resolved) {
  return {
    command: resolved.command,
    args: [...resolved.args, 'serve', '--mode', 'micro'],
    env: {},
  };
}

/** 摘除 Memorix MCP 注册(B2 对称清理,uninit 消费):删 mcp.servers.memorix,其余 mcp.servers 不动。 */
export function removeMemorixMcp({ home = os.homedir() } = {}) {
  const file = path.join(home, '.zcode', 'cli', 'config.json');
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { removed: false }; }
  if (!cfg?.mcp?.servers?.memorix) return { removed: false };
  delete cfg.mcp.servers.memorix;
  try { fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n'); return { removed: true }; }
  catch { return { removed: false }; }
}

/** 注册 Memorix MCP 到 Qoder(B2 补全,2026-11-25):写用户级 settings.json 的 mcpServers.memorix
 *  (官方自定义连接器形态 {command,args,env};目录口径同 qoderUserDir:2026-12-04 起恒国内版 ~/.qoder-cn)。
 *  真源是 settings.json 顶层 mcpServers(官方 settings-reference 缺省 {};connectors 也写这个键)。
 *  宿主从未加过自定义 MCP 时该键不存在,首次注册补建;mcp-router.json 是运行时路由状态,不写。
 *  其余键与既有他牌 MCP 条目原样保留。settings.json 是宿主活跃文件,
 *  照 virtualProvider 惯例写前备份 .bak-tokensaver + 原子写。同入口幂等、入口漂移恒刷新
 *  (2026-12-05 裁定);宿主未装/CLI 探不到跳过(fail-open)。 */
export function ensureQoderMemorixMcp({ home = os.homedir(), cli = null } = {}) {
  const file = path.join(qoderUserDir(home), 'settings.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { registered: false, note: '无 Qoder settings.json(宿主未装)' }; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch { return { registered: false, note: 'Qoder settings.json 非合法 JSON,不动' }; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { registered: false, note: 'Qoder settings.json 非对象,不动' };
  const resolved = cli || resolveMemorixCliForInit();
  const existing = cfg.mcpServers?.memorix;
  if (existing && !memorixMcpEntryStale(existing, resolved)) return { registered: true, note: '已注册,不覆盖' };
  if (!resolved) return { registered: false, note: 'memorix CLI 未探到,跳过 MCP 注册' };
  cfg.mcpServers = cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) ? cfg.mcpServers : {};
  cfg.mcpServers.memorix = memorixMcpServerEntry(resolved);
  try {
    fs.copyFileSync(file, file + '.bak-tokensaver');
    atomicWriteFileSync(file, JSON.stringify(cfg, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
    return { registered: true, note: existing ? '入口漂移已刷新 mcpServers.memorix' : '已注册 mcpServers.memorix' };
  } catch (e) { return { registered: false, note: `写失败:${e.message}` }; }
}

/** 摘除 Qoder 端 Memorix MCP 注册(B2 对称清理,uninit 消费):删 mcpServers.memorix,其余键与他牌条目不动。 */
export function removeQoderMemorixMcp({ home = os.homedir() } = {}) {
  const file = path.join(qoderUserDir(home), 'settings.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { removed: false }; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch { return { removed: false }; }
  if (!cfg?.mcpServers?.memorix) return { removed: false };
  delete cfg.mcpServers.memorix;
  try {
    fs.copyFileSync(file, file + '.bak-tokensaver');
    atomicWriteFileSync(file, JSON.stringify(cfg, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
    return { removed: true };
  } catch { return { removed: false }; }
}

/** 注册 Memorix MCP 到 TRAE(2026-11-27):写用户级 %APPDATA%\Trae CN\User\mcp.json 的 mcpServers.memorix。
 *  落点经 workbench 二进制实证:joinPath(userSettingsResource,"..","mcp.json"),scope=user——
 *  与 Cursor 的 ~/.cursor/mcp.json 同构(标准形态 {mcpServers:{...}}),TRAE 面板 Global MCP 直接加载,无需项目级开关。
 *  宿主未装(%APPDATA%/Trae CN/User 目录不在)则跳过;已有文件保留他牌条目,写前备份 .bak-tokensaver + 原子写。
 *  appData 可注入(测试用临时目录,避免写真机)。 */
export function ensureTraeMemorixMcp({ home = os.homedir(), cli = null, appData = path.join(home, 'AppData', 'Roaming') } = {}) {
  const dir = path.join(appData, 'Trae CN', 'User');
  if (!fs.existsSync(dir)) return { registered: false, note: '无 %APPDATA%/Trae CN/User(宿主未装)' };
  const file = path.join(dir, 'mcp.json');
  let raw = null;
  let cfg = {};
  if (fs.existsSync(file)) {
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { registered: false, note: `读失败:${e.message}` }; }
    try { cfg = JSON.parse(raw); } catch { return { registered: false, note: 'TRAE mcp.json 非合法 JSON,不动' }; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { registered: false, note: 'TRAE mcp.json 非对象,不动' };
  }
  const resolved = cli || resolveMemorixCliForInit();
  const existing = cfg.mcpServers?.memorix;
  if (existing && !memorixMcpEntryStale(existing, resolved)) return { registered: true, note: '已注册,不覆盖' };
  if (!resolved) return { registered: false, note: 'memorix CLI 未探到,跳过 MCP 注册' };
  cfg.mcpServers = cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) ? cfg.mcpServers : {};
  cfg.mcpServers.memorix = memorixMcpServerEntry(resolved);
  try {
    if (raw != null) fs.copyFileSync(file, file + '.bak-tokensaver');
    const eol = raw == null || raw.endsWith('\n') ? '\n' : '';
    atomicWriteFileSync(file, JSON.stringify(cfg, null, 2) + eol);
    return { registered: true, note: raw == null ? '已新建 mcp.json 并注册 mcpServers.memorix' : (existing ? '入口漂移已刷新 mcpServers.memorix' : '已注册 mcpServers.memorix') };
  } catch (e) { return { registered: false, note: `写失败:${e.message}` }; }
}

/** 摘除 TRAE 端 Memorix MCP 注册(对称清理,uninit 消费):删 mcpServers.memorix。他牌条目保留;摘空则删文件。 */
export function removeTraeMemorixMcp({ home = os.homedir(), appData = path.join(home, 'AppData', 'Roaming') } = {}) {
  const file = path.join(appData, 'Trae CN', 'User', 'mcp.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { removed: false }; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch { return { removed: false }; }
  if (!cfg?.mcpServers?.memorix) return { removed: false };
  delete cfg.mcpServers.memorix;
  if (cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) && Object.keys(cfg.mcpServers).length === 0) {
    delete cfg.mcpServers;
  }
  try {
    fs.copyFileSync(file, file + '.bak-tokensaver');
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg) || Object.keys(cfg).length === 0) {
      fs.rmSync(file, { force: true });
    } else {
      atomicWriteFileSync(file, JSON.stringify(cfg, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
    }
    return { removed: true };
  } catch { return { removed: false }; }
}

/** 注册 Memorix MCP 到 Cursor(B2,2026-11-25):写用户级 ~/.cursor/mcp.json 的 mcpServers.memorix
 *  (标准形态 {mcpServers:{<name>:{command,args,env}}},与 ZCode 的 mcp.servers 不同)。
 *  宿主装了但从没配过 MCP 时文件不存在——~/.cursor 目录在则新建;目录都不在则当宿主未装跳过。
 *  已有文件:他牌条目与其余顶层键保留,写前备份 .bak-tokensaver + 原子写;非法 JSON 不动。
 *  同入口幂等、入口漂移恒刷新(2026-12-05 裁定);CLI 探不到跳过(fail-open)。 */
export function ensureCursorMemorixMcp({ home = os.homedir(), cli = null } = {}) {
  const dir = path.join(home, '.cursor');
  if (!fs.existsSync(dir)) return { registered: false, note: '无 ~/.cursor(宿主未装)' };
  const file = path.join(dir, 'mcp.json');
  let raw = null;
  let cfg = {};
  if (fs.existsSync(file)) {
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { registered: false, note: `读失败:${e.message}` }; }
    try { cfg = JSON.parse(raw); } catch { return { registered: false, note: 'Cursor mcp.json 非合法 JSON,不动' }; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { registered: false, note: 'Cursor mcp.json 非对象,不动' };
  }
  const resolved = cli || resolveMemorixCliForInit();
  const existing = cfg.mcpServers?.memorix;
  if (existing && !memorixMcpEntryStale(existing, resolved)) return { registered: true, note: '已注册,不覆盖' };
  if (!resolved) return { registered: false, note: 'memorix CLI 未探到,跳过 MCP 注册' };
  cfg.mcpServers = cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) ? cfg.mcpServers : {};
  cfg.mcpServers.memorix = memorixMcpServerEntry(resolved);
  try {
    if (raw != null) fs.copyFileSync(file, file + '.bak-tokensaver');
    const eol = raw == null || raw.endsWith('\n') ? '\n' : '';
    atomicWriteFileSync(file, JSON.stringify(cfg, null, 2) + eol);
    return { registered: true, note: raw == null ? '已新建 mcp.json 并注册 mcpServers.memorix' : (existing ? '入口漂移已刷新 mcpServers.memorix' : '已注册 mcpServers.memorix') };
  } catch (e) { return { registered: false, note: `写失败:${e.message}` }; }
}

/** 摘除 Cursor 端 Memorix MCP 注册(B2 对称清理,uninit 消费):删 mcpServers.memorix。
 *  他牌条目保留;摘完若文件不再有任何键则删文件(注册时新建的空壳不留)。 */
export function removeCursorMemorixMcp({ home = os.homedir() } = {}) {
  const file = path.join(home, '.cursor', 'mcp.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { removed: false }; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch { return { removed: false }; }
  if (!cfg?.mcpServers?.memorix) return { removed: false };
  delete cfg.mcpServers.memorix;
  if (cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) && Object.keys(cfg.mcpServers).length === 0) {
    delete cfg.mcpServers;
  }
  try {
    fs.copyFileSync(file, file + '.bak-tokensaver');
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg) || Object.keys(cfg).length === 0) {
      fs.rmSync(file, { force: true });
    } else {
      atomicWriteFileSync(file, JSON.stringify(cfg, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
    }
    return { removed: true };
  } catch { return { removed: false }; }
}

/** 注册 Memorix MCP 到 Claude Desktop(2026-12-15):写 claude_desktop_config.json 的 mcpServers.memorix。
 *  路径单源=hosts/claude-desktop.mjs 的 resolveClaudeDesktopConfig(动态包族名,新布局 %LOCALAPPDATA%\Claude-Data\
 *  claude_*\ → 旧布局 %APPDATA%\Claude\ → env.CLAUDE_USER_DATA_DIR 覆盖)。
 *  Desktop 主界面没有命令钩子(只有内嵌 Code 会话走 ~/.claude/settings.json,由 claude-code 宿主覆盖),故本函数
 *  只管 MCP;形态与 Cursor/TRAE 同构(标准 {mcpServers:{<name>:{command,args,env}}};Desktop 要求 command 而非 URL)。
 *  宿主未装(解析不到数据目录)→ 跳过,**不新建目录**(fail-open)。文件不存在 → 新建只含 mcpServers;
 *  已存在 → 保留 preferences 等全部其他顶层键与他牌 MCP 条目,写前备份 .bak-tokensaver + 原子写;
 *  非法 JSON 不动。同入口幂等、入口漂移恒刷新(2026-12-05 裁定);CLI 探不到跳过。
 *  ⚠ Desktop 退出时会回写本文件——写入须在应用未运行时进行,否则会被覆盖。 */
export function ensureClaudeDesktopMcp({ home = os.homedir(), cli = null, env = process.env, localAppData = null, appData = null } = {}) {
  const loc = resolveClaudeDesktopConfig({ home, env, localAppData, appData });
  if (!loc) return { registered: false, note: '无 Claude Desktop 数据目录(宿主未装)', file: null };
  const { file } = loc;
  let raw = null;
  let cfg = {};
  if (fs.existsSync(file)) {
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { registered: false, note: `读失败:${e.message}`, file }; }
    try { cfg = JSON.parse(raw); } catch { return { registered: false, note: 'Claude Desktop claude_desktop_config.json 非合法 JSON,不动', file }; }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { registered: false, note: 'Claude Desktop 配置非对象,不动', file };
  }
  const resolved = cli || resolveMemorixCliForInit();
  const existing = cfg.mcpServers?.memorix;
  if (existing && !memorixMcpEntryStale(existing, resolved)) return { registered: true, note: '已注册,不覆盖', file };
  if (!resolved) return { registered: false, note: 'memorix CLI 未探到,跳过 MCP 注册', file };
  cfg.mcpServers = cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) ? cfg.mcpServers : {};
  cfg.mcpServers.memorix = memorixMcpServerEntry(resolved);
  try {
    if (raw != null) fs.copyFileSync(file, file + '.bak-tokensaver');
    const eol = raw == null || raw.endsWith('\n') ? '\n' : '';
    atomicWriteFileSync(file, JSON.stringify(cfg, null, 2) + eol);
    return { registered: true, note: raw == null ? '已新建 claude_desktop_config.json 并注册 mcpServers.memorix' : (existing ? '入口漂移已刷新 mcpServers.memorix' : '已注册 mcpServers.memorix'), file };
  } catch (e) { return { registered: false, note: `写失败:${e.message}`, file }; }
}

/** 摘除 Claude Desktop 端 Memorix MCP 注册(对称清理,uninit 消费):删 mcpServers.memorix。
 *  preferences 等其余顶层键与他牌条目原样保留;**不删文件**(该文件是宿主活跃配置,含登录态与偏好)。 */
export function removeClaudeDesktopMcp({ home = os.homedir(), env = process.env, localAppData = null, appData = null } = {}) {
  const loc = resolveClaudeDesktopConfig({ home, env, localAppData, appData });
  if (!loc) return { removed: false, file: null };
  const { file } = loc;
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return { removed: false, file }; }
  let cfg;
  try { cfg = JSON.parse(raw); } catch { return { removed: false, file }; }
  if (!cfg?.mcpServers?.memorix) return { removed: false, file };
  delete cfg.mcpServers.memorix;
  if (cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) && Object.keys(cfg.mcpServers).length === 0) {
    delete cfg.mcpServers;
  }
  try {
    fs.copyFileSync(file, file + '.bak-tokensaver');
    atomicWriteFileSync(file, JSON.stringify(cfg, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
    return { removed: true, file };
  } catch { return { removed: false, file }; }
}

/** 卸载 Memorix(阶段A 对称清理,uninit 消费;2026-11-25 本地化:删本地包目录,不碰全局 npm——
 *  用户自装的全局 memorix 属用户环境,不代卸)+删 ~/.memorix/config.toml;数据目录
 *  ~/.memorix/(SQLite 记忆)保留——与 data/「部署卸载≠数据卸载」同口径。fail-open 不阻卸载。 */
export function uninstallMemorix({ home = os.homedir(), moduleDir = here } = {}) {
  const cfgFile = path.join(home, '.memorix', 'config.toml');
  let removedCfg = false;
  try {
    if (fs.existsSync(cfgFile)) { fs.rmSync(cfgFile, { force: true }); removedCfg = true; }
  } catch { /* 尽力 */ }
  let removedPkg = false;
  const pkgDir = memorixVendorDir(moduleDir);
  try {
    if (fs.existsSync(pkgDir)) { fs.rmSync(pkgDir, { recursive: true, force: true }); removedPkg = true; }
  } catch { /* 尽力 */ }
  return { removedCfg, removedPkg };
}

function posixAbs(p) {
  return path.resolve(p).split(path.sep).join('/');
}

/** 已有 ∪ 新增,绝对路径去重(Windows 大小写不敏感)。 */
export function mergeRoots(existing, added) {
  const out = [];
  const seen = new Set();
  const add = (r) => {
    if (r == null || String(r).trim() === '') return;
    const n = posixAbs(r);
    const k = n.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push(n);
  };
  for (const r of existing || []) add(r);
  for (const r of added || []) add(r);
  return out;
}

/** 仍存在的保留;缺失的按 siblingOf+basename 猜一次。 */
export function healRoots(roots, { siblingOf, exists = fs.existsSync, onMissing, onHeal } = {}) {
  const healed = [];
  for (const r of roots || []) {
    if (exists(r)) {
      healed.push(String(r).split(path.sep).join('/'));
      continue;
    }
    const guess = siblingOf ? path.join(siblingOf, path.basename(r)).split(path.sep).join('/') : '';
    if (guess && exists(guess)) {
      healed.push(guess);
      if (onHeal) onHeal(r, guess);
    } else if (onMissing) onMissing(r);
  }
  return healed;
}

const log = (s) => console.log(s);
const ok = (s) => console.log(`  [ok] ${s}`);

export const DIET_MARK = '<!-- output-diet-v10 -->';
export const GUIDANCE_MARK = '<!-- memorix-guidance:v1 -->';

/** 输出纪律块:标记行 + output-diet.md 全文(内容同步自 A/B 实验的 v7 定稿,防漂移由 init.test 断言)。 */
export function dietBlock(hereDir) {
  const body = fs.readFileSync(path.join(hereDir, 'output-diet.md'), 'utf8').trim();
  return `${DIET_MARK}\n${body}\n`;
}

/** Memorix 使用指引块(2026-12-13 P0,对比官方 setup 的 guidance 面补齐):标记行 + memorix-guidance.md 全文。
 *  内容按 micro 档(9 工具)裁剪——只教装机注册的 micro 档暴露的工具,勿教 lite/team 才有的。
 *  位置恒在 output-diet 段之前(ruleDriftCheck 以 diet 标记→EOF 为规则段,guidance 不得落其后)。 */
export function guidanceBlock(hereDir) {
  const body = fs.readFileSync(path.join(hereDir, 'memorix-guidance.md'), 'utf8').trim();
  return `${GUIDANCE_MARK}\n${body}\n`;
}

/** 纯函数:给定 AGENTS.md 原文与纪律块,返回应用后的全文(追加/替换文末输出纪律段,剥离旧 Ponytail 段)。
 * shortcut: 注入段按 init 惯例恒为文末段,剥离即从标记切到文末。 */
export function applyDiet(content, block) {
  const pi = content.indexOf('<!-- ponytail -->');
  if (pi >= 0) content = content.slice(0, pi).replace(/\s+$/, '');
  const re = /<!-- output-diet[^>]* -->[\s\S]*$/;
  if (re.test(content)) return content.replace(re, block);
  if (content && !content.endsWith('\n')) content += '\n';
  return content + (content ? '\n' : '') + block;
}

/** 注入段跟随目标文件行尾:模板恒为 LF,仓内多是 CRLF,混用会让整文件显示为已改。 */
export function withEol(text, eol) {
  return eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text;
}

/** 刷新单仓 AGENTS.md 三个注入段(检索纪律 + memorix 使用指引 + 输出纪律),不碰 hooks/索引;init 与 deploySync 共用。 */
function wireAgents(root) {
  const agentsPath = path.join(root, 'AGENTS.md');
  const rel = path.relative(root, here).split(path.sep).join('/');
  const dataRel = path.relative(root, DATA_DIR).split(path.sep).join('/');
  const content = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : null;
  const eol = content && content.includes('\r\n') ? '\r\n' : '\n';
  const nItems = disciplineItems({ rel, dataRel, packed: PACKED_INSTALL }).length; // 条数从清单推导,不再硬编码
  const block = withEol(disciplineBlock({ rel, dataRel, packed: PACKED_INSTALL }), eol);
  const snippet = eol + block;
  // 标记与标题之间允许空行(如 prettier 会插入),否则匹配失败会再追加一段
  // 标记行做锚(2026-11-08 加固):不再锚定标题文字——用户改过 `## 代码检索纪律` 标题也能命中替换,
  // 不会走追加分支产生双段;lookahead 兼容另一段 code-index/ponytail/output-diet 标记与任意 H2。
  // 匹配体必须吞掉标记行+标题行(标题文字可变),否则 lookahead 会命中段内自己的 H2 只换掉标记行。
  const sectionRe = /<!-- code-index[^>]*-->[^\r\n]*\r?\n[^\r\n]*[\s\S]*?(?=\r?\n<!-- (?:code-index|ponytail|output-diet|memorix-guidance)[^>]* -->|\r?\n## |$)/;
  if (content && sectionRe.test(content)) {
    // 全局替换兼历史双段自愈:第一段换新块,旧版本(标题被改时追加)残留的多余 code-index 段一并剥除
    let seen = false;
    const next = content.replace(new RegExp(sectionRe.source, 'g'), (m) => {
      if (seen) return '';
      seen = true;
      return block;
    });
    if (next === content) ok(`[${path.basename(root)}] AGENTS.md 纪律段已与当前模板一致,跳过`);
    else {
      fs.writeFileSync(agentsPath, next.endsWith('\n') ? next : next + eol);
      ok(`[${path.basename(root)}] AGENTS.md 纪律段已按当前模板更新(${nItems} 条)`);
    }
  } else if (content) {
    fs.appendFileSync(agentsPath, snippet);
    ok(`[${path.basename(root)}] AGENTS.md 已追加检索纪律段(${nItems} 条)`);
  } else {
    fs.writeFileSync(agentsPath, block);
    ok(`[${path.basename(root)}] AGENTS.md 已写入检索纪律段(${nItems} 条)`);
  }
  upsertGuidance(agentsPath);
  upsertDiet(agentsPath);
}

/** 插入或原位替换 memorix 使用指引段(漂移恒刷新,与 MCP 入口漂移同口径);恒在 output-diet 之前。 */
function upsertGuidance(agentsPath) {
  const content = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : '';
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const next = withEol(applyGuidance(content, guidanceBlock(here)), eol);
  if (next === content) { ok(`[memorix-guidance] 已一致,跳过`); return; }
  fs.writeFileSync(agentsPath, next.endsWith('\n') ? next : next + eol);
  ok(content.includes('memorix-guidance') ? `[memorix-guidance] 已按 memorix-guidance.md 更新` : `[memorix-guidance] 已插入 Memorix 使用指引段`);
}

/** 追加或替换文末输出纪律段;旧 Ponytail 段一并剥离(实测反效果)。 */
function upsertDiet(agentsPath) {
  const content = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : '';
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const next = withEol(applyDiet(content, dietBlock(here)), eol);
  if (next === content) { ok(`[output-diet] 已在文末,跳过`); return; }
  fs.writeFileSync(agentsPath, next.endsWith('\n') ? next : next + eol);
  ok(content.includes('output-diet') ? `[output-diet] 已按 output-diet.md 更新文末段落` : `[output-diet] 已追加到 AGENTS.md 末尾`);
}

/** modelRouting 配置骨架(#11):结构就位、开关默认开启(20261120 裁定A:样本闭环全新安装即通电);四档链由运行时快照自动派生,无 chains 配置。人工配置后 init 绝不覆盖。配置方法见 部署使用说明.txt 与 README。 */
export function modelRoutingScaffold() {
  return {
    enabled: true, // 20261120 裁定A:全新安装默认开;人工配置过(含显式 false)原样保留不覆盖
    // 实弹路由(2026-11-03 用户终裁):role 两档制已废,tier 四档难度制唯一(classifyDifficulty 定档 →
    // resolveTier 降档级联;routeMode/roles/chains 配置键已删,不再被读取)。
    // 运行时 429/5xx 同轮重选(2026-11-03):默认 true——转发拿到可重试错误(429/500/502/503/529)时不向客户端
    // 透传空回复,而是同轮冷却失败模型→重跑 resolveTier(档内滑下一个 / R4→R3→R2→R1 降档)→换模型重发;
    // maxRetries=同轮最多重发次数(默认 2,硬上限 5)。只在 tier 模式且能重解析出新模型时才真的重发,否则等价旧的单次透传。
    // 失败轮本就拿不到回复,同轮重试是纯改善;设 retryOnRateLimit:false 整体关闭回到"透传单次错误"旧行为。
    retryOnRateLimit: true,
    maxRetries: 2,
    // L2/标定键已回收(2026-11-14 用户裁定):shadow/live.enabled 恒开(不再播种);vote/live 阈值属
    // 标定域走代码默认(resolveL2Config),不暴露给用户配置面。
    // r3Lexical 恒开(2026-11-14 用户裁定):enabled/eagerEscalate 不再播种/不再读配置;
    // l2/decisionModel 段同样已回收(恒开项不播种,标定键走代码默认,死键不落配置面)。
    // decisionModel 段已回收(2026-11-14):判定恒本地,enabled/model/providers/rRef 全部零消费
    // (参数权威=模型判定档案,客户端 config 不得打乱)——不再播种死键。
    // auto 综合费率行开关(2026-11-06):prompt-guard 每轮注入"最近会话实际费 ÷ R3 基准费"倍率行的总开关
    // (仅路由宿主);enabled=false 只停注入,记账照常。价格表=data/routing/model-prices.json。
    blendNotice: { enabled: true },
    // 生效宿主范围(2026-11-03 用户终裁):hosts 配置项已废——运行时恒按用户级目录自动检测
    // (prompt-guard.mjs routingHostsOf),检测不到的端不在路由面,重新部署 init 即恢复,不兜底。
    // 四档链恒由运行时从实时快照自主派生(2026-11-03 起 role 人工链/roles 映射/routeMode 已废,
    // 不再有 chains 配置逃生通道;档内排序=brandPriority 品牌优先序+价格)。
    // 供应商优先级(2026-11-03 恢复播种):**同名模型挂多个供应商**(如多个 Token Plan、额度不同)时
    // 决定"同名谁先被调"——数组越靠前越先;冷却/配额尽自动滑到下一供应商的同名模型(健康冷却按
    // providerId/modelId 隔离)。空数组=按快照键序取第一个持有者;也可在链里用 模型@供应商 钉死。
    providerPriority: [],
    // 品牌调用优先序(2026-11-03 用户需求):自定义品牌顺序,只决定"四档链同一档位内谁先被调",
    // **不影响档位归属**(tierOfModel/classifyDifficulty/resolveTier 级联照旧)= 不影响动态路由的调用档位。
    // 未列出的品牌排到所有已列品牌之后;改这里即可覆盖默认序。tier 模式(或四档影子)消费。
    brandPriority: ['glm', 'deepseek', 'qwen', 'minimax', 'kimi', 'grok', 'claude', 'gpt', 'gemini'],
    // 四档主力模型(2026-11-30 用户需求;2026-12-16 按协议分表):每档可单独配一个先调的主力模型,主力不可用再按上面的品牌优先序走默认链。
    // 写法 {zcode:{r1:'模型', r2:'模型@供应商', ...}, qoder:{...}}:外层键=工具(支持 auto 路由的宿主),内层键=档位、
    // 值=模型名(可带 @供应商 钉死一家);留空/不写=该档不设主力。旧全局形态 {r1..r4}(无工具外层键)仍可读:按「双宿主同表」回落。
    // 值写品牌名(如 'glm')=把该档里这个品牌的模型整体提到链头(只重排本档,不从别的档拉模型)。
    // 模型主力可跨档(模型名字上的档位不必等于这里指派的档);模型须在本宿主快照的可路由池里(有 key、已启用、协议相符)。
    primaryModels: {},
    // 品牌三档默认表(2026-11-06 v4 用户定档;v4.1 grok/gemini 移入 mid):模型名 → 档位的品牌面。
    // normal=deepseek/glm/qwen/minimax(默认 R2),mid=kimi/grok/gemini(默认 R3),high=claude/gpt(默认 R4);未识别品牌按 normal 兜底。
    // 轻量后缀(lightSuffixes)把默认档降一档(flash 恒 R1)。pro/max 不特殊:档位语义与品牌等级一一对应。改这里即重排全链。
    modelTiers: { normal: ['deepseek', 'glm', 'qwen', 'minimax'], mid: ['kimi', 'grok', 'gemini'], high: ['claude', 'gpt'] },
    // 轻量版本后缀(2026-11-06 v4;v4.1 补 sol/sonnet,再补 code/coder——编码款按轻量款降档):命中任一 token 视为轻量版,品牌默认档降一档(R1 封底);可增删。
    lightSuffixes: ['flash', 'preview', 'coding', 'code', 'coder', 'turbo', 'mini', 'air', 'nano', 'event', 'haiku', 'luna', 'lite', 'base', 'sol', 'sonnet'],
    // 阶段轮数上限(2026-11-04 自 switchGuard 迁出):升档阶段最多持续的人类轮数,到顶回主循环;
    //   恒生效、不受切换税门控开关控制——语义属阶段生命周期,不属门控;旧位置 switchGuard.maxPhaseTurns 仍兼容读取。
    maxPhaseTurns: MAX_PHASE_TURNS,
    // 切换税门控(#3):升档前估算上下文 tokens(标定口径 bytes/3.2),超阈值则不换档;**只拦升档**——
    // R1 降档当轮即省钱,不受门控(2026-11-04 成本复算修正)。
    // 阈值口径:冷读一口税 ≈ 0.34 credits/千 tokens(reasoner 档实测);原 32000(≈11 credits)与用户
    // 2026-11-01 定调"切换税相对长期占用高价模型划算、不是障碍"冲突 ⇒ 抬到 200000(≈640KB 请求体),
    // 只在极厚上下文才拦;2026-11-05 用户定档:门控默认开启(极厚上下文升档的冷读税不值得付),
    // 要放行改 data 配置 switchGuard.enabled=false。
    switchGuard: { enabled: true, maxContextTokens: SWITCH_GUARD_MAX_CONTEXT_TOKENS },
// 难度档迭代优化 + 自进化闭环(2026-11-04):enabled=true 后 --check 后台分支在扩样后顺跑一轮 tierOptimize——
  //   学逐信号倍数 + 搜门槛小网格,折外代价过门控才落候选(恒 disabled,绝不碰 live);
  //   自动晋升=连续 2 轮接受(间隔≥半节流窗)+逐折无回归+签名异于 live 才通电,晋升满观察窗(默认 24h)后
  //   成本中位恶化>15% 自动回滚 prev 并冷却签名;--enable/--disable/--rollback-now 手动晋升/关回/回滚。
  //   词表永不自动改;allowBoost=false 时高纯度信号只降不升(升档增加成本,升权等于加杠杆)。
    tierOptimize: { enabled: false }, // 算法参数(folds/minN/priorN 等)已回收为系统域(2026-11-14),代码默认兜底
  };
}

/**
 * 确保 cfg 有 modelRouting 段(三级播种,人工配置零覆盖):
 *   ① modelRouting 段缺失 → 播种整骨架;
 *   ② 段在但缺 tierOptimize / blendNotice / modelTiers / lightSuffixes(或非对象)→ 只补缺的键,骨架各参数全关(enabled:false);
 *      (decisionModel / l2 / r3Lexical / l2Live 已回收不再补段,见函数体内 2026-11-14 裁定注);
 *   ③ 已存在 → 原样保留(含人工配置的 model/providers/key),init 绝不覆盖。
 * 返回 {cfg,seeded,patched}:seeded=整段新建,patched=只补了缺失子键。
 */
export function ensureModelRoutingSection(cfg) {
  if (cfg && typeof cfg === 'object' && cfg.modelRouting && typeof cfg.modelRouting === 'object' && !Array.isArray(cfg.modelRouting)) {
    const mr = cfg.modelRouting;
    const scaffold = modelRoutingScaffold();
    const add = {};
    // 2026-11-14 用户裁定:decisionModel(死键)/l2(恒开+标定回收)/r3Lexical(恒开)三段**不再补段**——
    // 人工配置里残留的旧键原样保留不碰(不删用户文件内容),但 init 不再写入这些键。
    // tierOptimize 缺失补默认关的骨架(2026-11-04):补上键不等于通电,enabled 仍 false(算法参数已回收为系统域)
    if (!mr.tierOptimize || typeof mr.tierOptimize !== 'object' || Array.isArray(mr.tierOptimize)) add.tierOptimize = scaffold.tierOptimize;
    // blendNotice 缺失补默认开骨架(2026-11-06):人工改过则原样保留
    if (!mr.blendNotice || typeof mr.blendNotice !== 'object' || Array.isArray(mr.blendNotice)) add.blendNotice = scaffold.blendNotice;
    // 品牌三档表/轻量后缀缺失补默认骨架(2026-11-06 v4):人工配置过(哪怕空数组)原样保留
    if (!mr.modelTiers || typeof mr.modelTiers !== 'object' || Array.isArray(mr.modelTiers)) add.modelTiers = scaffold.modelTiers;
    if (!Array.isArray(mr.lightSuffixes)) add.lightSuffixes = scaffold.lightSuffixes;
    // l2/r3Lexical 不再补段(2026-11-14 用户裁定):l2.shadow/live.enabled 与 r3Lexical.enabled/eagerEscalate
    // 恒开(代码常量,配置键不读取);l2 阈值属标定域走代码默认——旧配置残留键原样保留不碰。
    if (Object.keys(add).length) {
      return { cfg: { ...cfg, modelRouting: { ...mr, ...add } }, seeded: false, patched: true };
    }
    return { cfg, seeded: false, patched: false };
  }
  return { cfg: { ...cfg, modelRouting: modelRoutingScaffold() }, seeded: true, patched: false };
}

const PRIMARY_MODEL_TIERS = ['r1', 'r2', 'r3', 'r4'];
/** 主力模型分表的协议轴(2026-12-16 用户裁定:工具分表改模型协议分表;序=modelRoute.mjs PRIMARY_PROTOCOLS 同序)。 */
const PRIMARY_PROTOCOLS = ['anthropic', 'openai', 'openai-responses'];
const primaryModelSummary = (table) => (Object.keys(table).length ? Object.entries(table).map(([k, v]) => `${k}=${v}`).join(' ') : '(全部不设)');

/** 品牌优先序校验(2026-12-12 --brand-priority):只重排不增删——集合须与默认 9 品牌完全一致。
 *  返回错误文案;合法返回 null。集合单源 DEFAULT_BRAND_PRIORITY(modelRoute)。纯函数可测。 */
export function validateBrandPriority(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '需要取值(逗号分隔的品牌全排列,如 glm,minimax,deepseek,qwen,kimi,grok,claude,gpt,gemini)';
  const arr = s.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  const want = DEFAULT_BRAND_PRIORITY.slice();
  if (arr.length !== want.length) return `必须恰好 ${want.length} 个品牌,收到 ${arr.length} 个`;
  if (new Set(arr).size !== arr.length) return '品牌有重复';
  for (const b of arr) if (!want.includes(b)) return `未知品牌「${b}」(只允许重排默认 9 品牌,不增删)`;
  return null;
}

/**
 * --primary-model 参数归一(2026-11-30 用户需求;2026-12-16 按协议分表——共享模型清单后主力随协议走):
 *   每条可写 `[protocol:]档位=值`,protocol ∈ PRIMARY_PROTOCOLS(anthropic|openai|openai-responses);
 *   **裸档位=给全部协议同款赋值**(等价旧全局语义,三协议同写,存量命令行脚本零破坏)。
 *   值=模型名(可带 @供应商)或品牌名,去首尾空白;传空=清掉该档该协议。
 *   返回 {protocol1:{r1..r4}, protocol2:{...}}(只含非空档);写法不对抛 Error。纯函数可测。
 *   ⚠ 前缀解析用第一个冒号(协议名自身不含冒号);旧工具前缀(zcode: 等)显式报错,不静默当协议。
 */
export function parsePrimaryModelArgs(values) {
  const table = {};
  for (const raw of Array.isArray(values) ? values : []) {
    const s = String(raw ?? '');
    const eq = s.indexOf('=');
    if (eq <= 0) throw new Error(`--primary-model 要写成 [protocol:]档位=模型或品牌,如 r2=glm-5.3、anthropic:r1=deepseek、openai-responses:r3=(留空=不设),收到「${s}」`);
    const left = s.slice(0, eq).trim();
    const value = s.slice(eq + 1).trim();
    let protocol = null;
    let tier = left;
    const colon = left.indexOf(':');
    if (colon >= 0) {
      protocol = left.slice(0, colon).toLowerCase();
      tier = left.slice(colon + 1);
    }
    if (protocol && !PRIMARY_PROTOCOLS.includes(protocol)) {
      throw new Error(protocol && ROUTING_HOST_IDS.includes(protocol)
        ? `--primary-model 已改按协议分表(2026-12-16),工具前缀 ${protocol}: 不再支持;协议只能是 ${PRIMARY_PROTOCOLS.join('|')},收到「${s}」`
        : `--primary-model 协议只能是 ${PRIMARY_PROTOCOLS.join('|')},收到「${s}」`);
    }
    if (!PRIMARY_MODEL_TIERS.includes(tier.toLowerCase())) throw new Error(`--primary-model 档位只能是 r1|r2|r3|r4,收到「${s}」`);
    if (/[\x00-\x1f]/.test(value) || value.length > 120) throw new Error(`--primary-model ${tier} 的取值不合法(不能有控制字符,最长 120 字符)`);
    const protocols = protocol ? [protocol] : PRIMARY_PROTOCOLS;
    for (const p of protocols) {
      if (!table[p]) table[p] = {};
      // 空值保留为 ''(显式「清该档」标记):applyPrimaryModels 只遍历表里存在的键,直接删掉会让清档语义丢失
      table[p][tier.toLowerCase()] = value;
    }
  }
  return table;
}

/**
 * 把 --primary-model 的分表并进 modelRouting(2026-12-16 按协议分表):
 *   primaryModels 落盘形态 = { anthropic:{r1..r4}, openai:{r1..r4}, 'openai-responses':{r1..r4} }(新形态);
 *   旧形态读入时向外展开(一次显式写入即迁移为新形态,代理侧行为不变):
 *   - 扁平 {r1..r4} = 协议无关老全局表 ⇒ 三协议同表(primaryModelsForProtocol 同口径回落);
 *   - 工具分表 {zcode:{...},...}(2026-12-12 形态)⇒ 回落 zcode 子表(原双端同表口径)。
 *   **按协议+档合并**:传了非空值写入、传空清除、没传的档原样保留;各协议独立,互不冲掉。
 * 现表先归一(只认 r1..r4 的非空字符串),归一后同值=未变更(不重写文件)。返回 {modelRouting, changed, summary}。纯函数可测。
 */
export function applyPrimaryModels(modelRouting, table) {
  const base = modelRouting && typeof modelRouting === 'object' && !Array.isArray(modelRouting) ? modelRouting : {};
  const raw = base.primaryModels && typeof base.primaryModels === 'object' && !Array.isArray(base.primaryModels) ? base.primaryModels : {};
  const keys = Object.keys(raw);
  // 旧形态识别(与 primaryModelsForProtocol 同口径):扁平=顶层键全 ∈ 档位键;工具分表=顶层键含宿主名。
  const isFlat = keys.length > 0 && keys.every((k) => PRIMARY_MODEL_TIERS.includes(String(k).toLowerCase()));
  const isPerHost = !isFlat && keys.some((k) => ROUTING_HOST_IDS.includes(k));
  const sourceOf = (p) => {
    if (isFlat) return raw;
    if (isPerHost) return raw.zcode && typeof raw.zcode === 'object' ? raw.zcode : {};
    return raw[p] && typeof raw[p] === 'object' ? raw[p] : {};
  };
  const prev = {}; // 映射前视图(只含真实配置的协议;未配的协议=空表)
  for (const p of PRIMARY_PROTOCOLS) {
    const per = sourceOf(p);
    for (const [k, v] of Object.entries(per)) {
      const t = String(k).toLowerCase();
      if (PRIMARY_MODEL_TIERS.includes(t) && typeof v === 'string' && v.trim()) (prev[p] = prev[p] || {})[t] = v.trim();
    }
  }
  const next = {}; // 目标视图
  for (const p of PRIMARY_PROTOCOLS) next[p] = { ...(prev[p] || {}) };
  for (const [p, sub] of Object.entries(table || {})) {
    if (!PRIMARY_PROTOCOLS.includes(p)) continue;
    for (const t of Object.keys(sub)) {
      if (sub[t] && String(sub[t]).trim()) next[p][t] = String(sub[t]).trim();
      else delete next[p][t]; // 空串=显式清该档该协议
    }
  }
  const perProtocolPlain = {};
  for (const p of PRIMARY_PROTOCOLS) {
    const ordered = {};
    for (const t of PRIMARY_MODEL_TIERS) if (next[p] && next[p][t]) ordered[t] = next[p][t];
    perProtocolPlain[p] = ordered;
  }
  const prevPlain = {};
  for (const p of PRIMARY_PROTOCOLS) prevPlain[p] = {};
  for (const p of PRIMARY_PROTOCOLS) {
    for (const t of PRIMARY_MODEL_TIERS) if (prev[p] && prev[p][t]) prevPlain[p][t] = prev[p][t];
  }
  const summary = PRIMARY_PROTOCOLS.map((p) => `${p}:${primaryModelSummary(perProtocolPlain[p])}`).join('; ');
  return { modelRouting: { ...base, primaryModels: perProtocolPlain }, changed: JSON.stringify(prevPlain) !== JSON.stringify(perProtocolPlain), summary };
}

/**
 * 自定义模型清单操作(2026-12-17 用户需求:参数配置→自定义模型页增删改)。
 * 写语义单源在 tokensaverPool.mjs(upsert/remove/list 纯函数+原子写);本函数只做 CLI 编排:
 * 存在性检查(add 拒重/update 拒缺)→ 调池函数 → 自动刷新共享快照(best-effort,失败只警告不回滚)。
 * @param {{op: 'list'|'add'|'update'|'del', raw?: string, payload?: object}} cm parseInitArgs 产物
 * @returns {{ok: true, json?: string, lines?: string[]} | {ok: false, error: string}}
 */
function runCustomModelsOp(cm) {
  try {
    if (cm.op === 'list') {
      // 掩码形态(listTokensaverProviders 不含原始 apiKey);单行 JSON 供托盘解析(与 --primary-options 同约定)
      return { ok: true, json: JSON.stringify({ ok: true, providers: listTokensaverProviders() }) };
    }
    const existing = listTokensaverProviders().map((p) => p.providerId);
    if (cm.op === 'add') {
      const id = String(cm.payload.providerId ?? '').trim();
      if (!id) throw new Error('providerId 不能为空');
      if (existing.includes(id)) throw new Error(`供应商已存在: ${id}(修改请用 --custom-model-update)`);
      const r = upsertTokensaverProvider({ entry: cm.payload });
      return finishCustomModelsWrite(r, `新增 ${id}`);
    }
    if (cm.op === 'update') {
      const id = String(cm.payload.providerId ?? '').trim();
      if (!existing.includes(id)) throw new Error(`供应商不存在: ${id}(新增请用 --custom-model-add)`);
      const r = upsertTokensaverProvider({ entry: cm.payload });
      return finishCustomModelsWrite(r, `修改 ${id}${r.keptApiKey ? '(apiKey 沿用原值)' : ''}`);
    }
    const r = removeTokensaverProvider({ providerId: cm.raw });
    return finishCustomModelsWrite(r, `删除 ${cm.raw}`);
  } catch (e) { return { ok: false, error: e.message }; }
}

/** 写操作收尾:摘要行 + 自动刷新共享快照(先例=:2833 池播种块;best-effort——文件已是真源,刷新失败下轮兜底)。 */
function finishCustomModelsWrite(r, label) {
  const lines = [`自定义模型${label}(清单共 ${r.providers} 条)`];
  const sr = spawnSync(process.execPath, [path.join(here, 'snapshot-refresh.mjs')], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  if (sr.status === 0) lines.push('共享快照已刷新(代理逐请求重读,即时生效)');
  else lines.push('[warn] 共享快照刷新失败(清单文件已是真源,下轮自动刷新兜底)');
  return { ok: true, lines };
}

const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
// 枢纽以本模块所在仓为准,不跟当前工作区走,避免在业务仓里跑 init 把 data 搞乱。
// Bug3(20261118):打包/复制部署无 .git 时回落模块上级目录为锚,不硬退(roots 以参数/config 为准)。
export function resolveRepoRoot(moduleDir, cwd) {
  const r = findGitRoot(moduleDir) || findGitRoot(cwd);
  if (r) return { root: r, fallback: false };
  return { root: path.resolve(moduleDir, '..'), fallback: true };
}
const { root: repoRoot, fallback: repoRootFallback } = resolveRepoRoot(here, process.cwd());
if (repoRootFallback) console.error('[note] 未发现工具仓 .git(打包/复制部署),以模块上级目录为锚;roots 以参数/config 为准');

/** 工具仓自身是否自动并入接线名单(20261120 测试机 Program Files 安装 EPERM 修复,纯函数可测):
 *  - packed 部署:repoRoot 回退锚=安装目录(resources/node_modules),不是代码仓——写 AGENTS.md/.zcode
 *    进安装目录无意义,且 Program Files 等只读安装位置直接 EPERM abort 整个 init(修复钩子按钮死在这);
 *  - alien DATA_DIR+真 git 仓(N82):防临时数据直跑真仓 init 污染真仓 AGENTS.md;
 *  两种情况都只接显式 roots(用户登记的代码目录),不接工具仓/安装目录自身。 */
export function shouldAutoWireRepoRoot({ packed, alienDataDir }) {
  return !packed && !alienDataDir;
}
// 20261128 修:parsedArgs 声明提升到模块级——第二段([4/5]+[5/5] 接线段)要读 interactive 收集后的
// hooks;旧实现两段各自 parseInitArgs(args)(各自 if(directRun) 块的局部量),交互结果被丢弃。
let parsedArgs = null;
if (directRun) {
parsedArgs = parseInitArgs(args);
if (parsedArgs.error) {
  console.error(`[err] ${parsedArgs.error}`);
  process.exit(1);
}
// --ollama-tune 早退(2026-11-30 V2 单源收敛):只做 Ollama 驻留上限调优,不写配置/不装依赖/不接线。
// 向导 gpu 复检(recheck-ollama)经此分支消费同一实现,托盘不再镜像 reg 写入算法。
if (parsedArgs.ollamaTune) {
  const t = ensureOllamaMaxLoaded();
  console.log(`  [${t.ok ? 'ok' : 'warn'}] ${t.note}`);
  process.exit(t.ok ? 0 : 1);
}
// --custom-models-* 早退(2026-12-17 用户需求:参数配置→自定义模型页):只做自维护清单读改写+快照刷新,
// 不写主配置/不装依赖/不接线——与 --ollama-tune 同属「配置面微操作」通道,托盘经 runner.run('init') 消费。
if (parsedArgs.customModels) {
  const r = runCustomModelsOp(parsedArgs.customModels);
  if (!r.ok) {
    console.error(`[err] ${r.error}`);
    process.exit(1);
  }
  if (r.json) console.log(r.json);
  for (const l of r.lines || []) ok(l);
  process.exit(0);
}
if (parsedArgs.interactive) {
  const collected = await interactiveCollect(parsedArgs);
  parsedArgs.hooks = collected.hooks ?? parsedArgs.hooks;
  parsedArgs.memorixLlm = collected.memorixLlm ?? parsedArgs.memorixLlm;
}
const rootsArg = parsedArgs.roots;
const setRootsArg = parsedArgs.setRootsGiven ? (parsedArgs.setRootsClear ? [] : (parsedArgs.setRoots || [])) : null;
const modelInArg = parsedArgs.modelIn;
// auto 动态路由协议(2026-11-29 用户裁定):--auto-protocol 显式传值才改配置(N11 口径:人工改的值原样保留,
// 不传=保持现状);播种两端虚拟条目时带上,条目协议标签与该值同源
const autoProtocolArg = normalizeAutoProtocol(parsedArgs.autoProtocol);
log(`\n[1/5] 生成配置`);
const configPath = path.join(DATA_DIR, 'code-index.config.json');
fs.mkdirSync(DATA_DIR, { recursive: true }); // 新项目首装:平行 data/ 目录尚不存在
ok(`数据目录 ${DATA_DIR}`);
const hostRoot = repoRoot.split(path.sep).join('/');
const siblingOf = path.dirname(repoRoot);
  const takeExistingRoots = (list) => {
    const wanted = Array.isArray(list) ? list : splitRoots(list);
    const present = [];
    for (const r of wanted) {
      if (fs.existsSync(r)) present.push(r);
      else console.error(`  [warn] roots 跳过不存在的路径: ${r}`);
    }
    return present;
  };
let roots;
const configExisted = fs.existsSync(configPath);
const chosenBackend = modelInArg || 'local';
if (configExisted) {
  const cfgOld = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  let dirty = false;
  // knownAnnotations 迁移(2026-11-07):旧 config 键 → data/known-annotations.json(幂等,无键零动作)。
  // 必须先于 roots 逻辑:roots 变化会重置注解库,先迁移才不会丢掉旧 config 里的沉淀。
  const annMig = migrateKnownAnnotations(cfgOld);
  if (annMig.removedKey) {
    dirty = true;
    ok(`knownAnnotations 已迁出 config → data/known-annotations.json(并入 ${annMig.migrated} 条,库内共 ${annMig.total ?? 0} 条)`);
  }
  // skipDirs 迁移(2026-12-06 用户裁定「客户端布局不跳 code-index 收进默认表」):存量配置剥按名
  // 'code-index' 跳过项(幂等;理由见 migrateSkipDirsCodeIndex 注释)。只剥这一项,其余自定义项不动。
  const skipMig = migrateSkipDirsCodeIndex(cfgOld);
  if (skipMig.removed) {
    dirty = true;
    ok('skipDirs 已剥除按名 "code-index" 跳过项(2026-12-06 裁定;工具自身由 build 路径判定排除,开发仓源码不再被误伤)');
  }
  if (setRootsArg != null) {
    // 替换语义(2026-11-16 用户需求:向导二次运行换目录/移除目录):最终 roots = 本次集合
    const next = takeExistingRoots(setRootsArg);
    if (setRootsArg.length && !next.length) {
      console.error('[err] --set-roots 没有可用路径,未改配置');
      process.exit(1);
    }
    // 单仓退订清理(2026-12-04):被移出名单的 root 剥掉 AGENTS.md 注入段(保留用户内容),
    // 与 uninit 全局剥除同一实现(agentsSections.mjs)。absent/no-injection 静默跳过;
    // bugfix-sop.md 不清(用户仓经验资产,uninit 全局卸载也不删)。
    // 仅整表替换分支做(--roots 并入语义只增不减);差异按解析后路径判。
    const prevRootsResolved = (cfgOld.roots || []).map(r => path.resolve(r));
    const nextSet = new Set(next.map(r => path.resolve(r)));
    for (const p of prevRootsResolved.filter(p => !nextSet.has(p))) {
      const st = stripAgentsFile(path.join(p, 'AGENTS.md'), { dietTemplatePath: path.join(here, 'output-diet.md') });
      if (st === 'clean') console.error(`  [ok] [${path.basename(p)}] 已退订:AGENTS.md 注入段剥除(用户内容保留)`);
      else if (st === 'deleted') console.error(`  [ok] [${path.basename(p)}] 已退订:AGENTS.md 仅含注入内容,已整文件删除`);
    }
    roots = next;
    if (JSON.stringify(roots) !== JSON.stringify(cfgOld.roots || [])) {
      cfgOld.roots = roots;
      // roots 变化 ⇒ 注解库整表重置(与 --roots 并入语义同源:旧注解只对原 roots 有效)
      const prevAnn = loadKnownAnnotations();
      const rolled = rollKnownAnnotations(prevAnn, true);
      if (Object.keys(prevAnn).length) {
        fs.writeFileSync(KNOWN_ANNOTATIONS_PATH, JSON.stringify(rolled, null, 2) + '\n');
        ok(`roots 已变化,known-annotations.json 整表重置(${Object.keys(prevAnn).length} 条旧注解只对原 roots 有效)`);
      }
      dirty = true;
      ok(`roots 已整表替换 = ${JSON.stringify(roots)}`);
    } else {
      roots = cfgOld.roots || [];
      ok(`roots 未变化,known-annotations.json 增量保留 ${JSON.stringify(roots)}`);
    }
  } else if (rootsArg) {
    const added = takeExistingRoots(rootsArg);
    if (!added.length && !(cfgOld.roots || []).length) {
      console.error('[err] --roots 没有可用路径,未改配置');
      process.exit(1);
    }
    roots = mergeRoots(cfgOld.roots || [], added);
    if (JSON.stringify(roots) !== JSON.stringify(cfgOld.roots || [])) {
      cfgOld.roots = roots;
      // roots 变化 ⇒ 注解库整表重置(2026-11-07 起作用于独立文件,不再在 config 里)
      const prevAnn = loadKnownAnnotations();
      const rolled = rollKnownAnnotations(prevAnn, true);
      if (Object.keys(prevAnn).length) {
        fs.writeFileSync(KNOWN_ANNOTATIONS_PATH, JSON.stringify(rolled, null, 2) + '\n');
        ok(`roots 已变化,known-annotations.json 整表重置(${Object.keys(prevAnn).length} 条旧注解只对原 roots 有效)`);
      }
      dirty = true;
      ok(`已纳入 roots = ${JSON.stringify(roots)}`);
    } else {
      roots = cfgOld.roots || [];
      ok(`roots 未变化,known-annotations.json 增量保留 ${JSON.stringify(roots)}`);
    }
  } else {
    roots = healRoots(cfgOld.roots || [], {
      siblingOf,
      onHeal: (from, to) => ok(`root 自愈:${from} → ${to}(兄弟目录约定)`),
      onMissing: (r) => console.error(`  [warn] root ${r} 在本机不存在且无法按兄弟目录定位,已剔除;改配置或 --roots 再纳入`),
    });
    if (!roots.length) {
      // N82 同款守卫(2026-11-29 修):临时/异位 DATA_DIR 跑真仓 init 时,「回退为工具仓自身」
      // 会把工具仓补进 effRoots ⇒ 绕过 wireRoots 名单的 autoWireRepo 守卫 ⇒ 用临时 DATA_DIR 的
      // dataRel 重写真仓 AGENTS.md 纪律段(实测:沙盒探针二跑起污染)。守卫态下不回退,roots 留空。
      const n82FallbackGuard = PACKED_INSTALL || (path.resolve(DATA_DIR) !== path.resolve(resolveLayout({ moduleDir: here, cwd: process.cwd(), env: {} }).dataDir) && !!findGitRoot(here));
      if (n82FallbackGuard) {
        console.error('  [warn] 配置里没有仍存在的 root;N82 守卫下(临时/异位 DATA_DIR)不回退为工具仓自身,roots 保持空——工具仓 AGENTS.md 不被本次接线名单触碰');
        roots = [];
      } else {
        console.error('  [warn] 配置里没有仍存在的 root,回退为工具仓自身;请在 data/code-index.config.json 填写业务目录后重跑 init');
        roots = [hostRoot];
      }
    }
    if (JSON.stringify(roots) !== JSON.stringify(cfgOld.roots || [])) {
      cfgOld.roots = roots;
      dirty = true;
      ok(`roots 已按配置生效 ${JSON.stringify(roots)}`);
    } else {
      ok(`按配置 roots 接线并重建索引 ${JSON.stringify(roots)}`);
    }
  }
  if (modelInArg) {
    if (cfgOld.modelIn !== modelInArg) {
      cfgOld.modelIn = modelInArg;
      dirty = true;
      ok(`嵌入路径已设为 ${modelInArg}(${modelInArg === 'local' ? 'transformers.js,不依赖 Ollama' : 'Ollama'})`);
    } else {
      ok(`嵌入路径已是 ${modelInArg}`);
    }
  }
  // auto 动态路由协议(2026-11-29):显式传值才写/改;播种读取的是 resolvedAutoProtocol(本键>已有值>默认)
  if (autoProtocolArg) {
    if (cfgOld.autoProtocol !== autoProtocolArg) {
      cfgOld.autoProtocol = autoProtocolArg;
      dirty = true;
      ok(`auto 动态路由协议已设为 ${autoProtocolArg}`);
    } else {
      ok(`auto 动态路由协议已是 ${autoProtocolArg}`);
    }
  }
  // modelRouting 骨架播种(#11):段缺失建整骨架,缺可选子键(tierOptimize/blendNotice/modelTiers/lightSuffixes)只补对应键(l2/decisionModel/l2Live 已回收不补,见 ensureModelRoutingSection);人工配置原样保留
  const mr = ensureModelRoutingSection(cfgOld);
  if (mr.seeded) {
    cfgOld.modelRouting = mr.cfg.modelRouting;
    dirty = true;
    ok('[user] data 配置已建 modelRouting 骨架(开关开启=路由记账/样本闭环通电,20261120 裁定A;四档链运行时自动派生)');
  } else if (mr.patched) {
    cfgOld.modelRouting = mr.cfg.modelRouting;
    dirty = true;
    ok('[user] data 配置 modelRouting 缺可选子键(decisionModel/tierOptimize/blendNotice/modelTiers/lightSuffixes/l2),已补默认骨架(其余键原样保留,不覆盖人工配置)');
  }
  // 四档主力模型(2026-11-30 用户需求;2026-12-12 按工具分表):--primary-model 显式传值才写/改(N11 口径);
  // 按 host+档合并,没传的保留、传空=清该档;旧全局形态首次写入即迁移为分表形态(代理行为不变——旧全局=双宿主同表)
  if (parsedArgs.primaryModelsTable) {
    const applied = applyPrimaryModels(cfgOld.modelRouting, parsedArgs.primaryModelsTable);
    cfgOld.modelRouting = applied.modelRouting;
    if (applied.changed) { dirty = true; ok(`[user] data 配置四档主力模型:${applied.summary}`); }
    else ok(`四档主力模型已是:${applied.summary}`);
  }
  // 品牌优先序(2026-12-12 用户需求:状态面板 tab 页可排序):--brand-priority 显式传值才写/改(N11 口径);
  // 整表重排(校验在 parseInitArgs,集合恒=默认 9 品牌),同序=未变更不重写
  if (parsedArgs.brandPriorityTable) {
    const prevBp = Array.isArray(cfgOld.modelRouting?.brandPriority) ? cfgOld.modelRouting.brandPriority : null;
    if (JSON.stringify(prevBp) !== JSON.stringify(parsedArgs.brandPriorityTable)) {
      cfgOld.modelRouting.brandPriority = parsedArgs.brandPriorityTable;
      dirty = true;
      ok(`[user] data 配置品牌优先序:${parsedArgs.brandPriorityTable.join(',')}`);
    } else {
      ok(`品牌优先序已是:${parsedArgs.brandPriorityTable.join(',')}`);
    }
  }
  // 20261120 裁定A:向导完成显式开路由记账(覆盖旧脚手架播种 enabled:false 的已装机;重跑向导即翻 true,幂等)。
  // 人工此后显式改回 false 的机器:仅再次重跑向导才会再翻——无向导动作不碰人工值。
  if (args.includes('--routing-on') && cfgOld.modelRouting && cfgOld.modelRouting.enabled !== true) {
    cfgOld.modelRouting.enabled = true;
    dirty = true;
    ok('[user] modelRouting.enabled=true(路由记账/样本生长闭环开启,20261120 裁定A 向导显式开)');
  }
  if (dirty) fs.writeFileSync(configPath, JSON.stringify(cfgOld, null, 2));
} else {
  if (setRootsArg != null) {
    const next = takeExistingRoots(setRootsArg);
    if (setRootsArg.length && !next.length) {
      console.error('[err] --set-roots 没有可用路径,未写配置');
      process.exit(1);
    }
    roots = next;
  } else if (rootsArg) {
    roots = mergeRoots([], takeExistingRoots(rootsArg));
    if (!roots.length) {
      console.error('[err] --roots 没有可用路径,未写配置');
      process.exit(1);
    }
  } else {
    // 首装不带 --roots(2026-11-07 用户定案):roots 留空完成安装(钩子/配置/纪律段全就位),
    // 索引面等用户配置项目目录后重跑 init 或 build 再建——成功框会给出配置指引。
    roots = [];
    ok('未传 --roots:roots 置空完成安装(钩子与配置已就位);请在 data/code-index.config.json 的 roots 填入项目目录后重跑 node init.mjs(见下方提示框)');
  }
  const desc = '项目配置。数据在 TokenSaver 自己的 data/。改 roots 后重新 node init.mjs(不必带参)即纳入新目录并挂钩子。未写的键用 config.mjs 默认值。模型名、ollamaBase、gpu、OLLAMA_KEEP_ALIVE、OLLAMA_NUM_CTX 只写 config.mjs。roots: 本文件为清单;init --roots 并入;CODE_INDEX_ROOTS 运行时可临时盖掉。modelIn: --model-in > 本文件 > local。autoProtocol(2026-11-29): auto 动态路由协议 anthropic|openai|openai-responses,--auto-protocol 显式传值才改;播种虚拟条目读 本键>默认 anthropic;日常切换也可用状态面板「参数配置 → auto 动态路由协议」菜单。skipDirs 整表替换。v2Dir: ZCode 数据存储路径迁移后填实际路径(带/不带 .zcode/v2 均可,空=默认 ~/.zcode/v2)。staleNonGitMs: 非git root 的重建回退时钟(毫秒,默认 86400000=24h;git root 走 HEAD 指纹,不受此值影响)。knownAnnotations 已拆出本文件(2026-11-07):独立存 data/known-annotations.json,首装为空;init --roots 使 roots 变化时整表重置,未变则原样保留,由深挖后手工追加。';
  // 2026-12-06 用户裁定:默认表不再按名跳 'code-index'——客户端布局下工具在 Program Files(非 git 仓),
  // build 的 hub 豁免失效,按名跳会误伤用户开发仓里的工具源码(实证:84 条注解死链+检索命中不了核心)。
  // 工具自身的排除改由 build.mjs 的路径判定兜底(非 hub 时 isModuleDir 按真实路径排除,不按名字误伤);
  // path.basename(here) 保留(复制部署形态目录名可能不叫 code-index)。
  const skipDirs = [...new Set([...DEFAULT_CONFIG.skipDirs, path.basename(here), '.cursor', '.zcode', '.qoder'])];
  fs.writeFileSync(configPath, JSON.stringify({
    $说明: desc,
    // v2Dir/staleNonGitMs 落盘(2026-11-08):结果框指引与实物对齐——用户直接改值即可,不必自建键
    v2Dir: '',
    roots,
    modelIn: chosenBackend,
    // auto 动态路由协议(2026-11-29):首装落显式值或默认 anthropic;日常切换用 --auto-protocol 或状态面板菜单
    autoProtocol: autoProtocolArg || 'anthropic',
    skipDirs,
    staleNonGitMs: DEFAULT_CONFIG.staleNonGitMs,
    // 首装播种同样吃 --primary-model(2026-11-30;2026-12-12 分表)与 --brand-priority(整表重排):
    // 首装带参时一并落进骨架,不要求二跑;applyPrimaryModels 兼任归一
    modelRouting: (() => {
      let scaffold = modelRoutingScaffold();
      if (parsedArgs.primaryModelsTable) scaffold = applyPrimaryModels(scaffold, parsedArgs.primaryModelsTable).modelRouting;
      if (parsedArgs.brandPriorityTable) scaffold.brandPriority = parsedArgs.brandPriorityTable;
      return scaffold;
    })(),
  }, null, 2));
  // 注解库独立文件(2026-11-07 拆出 config):首装建空表,已有则不动(增量沉淀)
  if (!fs.existsSync(KNOWN_ANNOTATIONS_PATH)) {
    fs.mkdirSync(path.dirname(KNOWN_ANNOTATIONS_PATH), { recursive: true });
    fs.writeFileSync(KNOWN_ANNOTATIONS_PATH, '{}\n');
  }
  ok(`已生成,roots = ${JSON.stringify(roots)},嵌入路径 = ${chosenBackend};skipDirs 含内置默认(2026-12-06 起不按名跳 code-index,工具自身由 build 路径判定排除)`);
}
if (!configExisted || modelInArg) {
  if (chosenBackend === 'local') {
    const embId = DEFAULT_CONFIG.models.localEmbedding;
    const rrId = DEFAULT_CONFIG.models.localReranker;
    const decId = DEFAULT_CONFIG.models.localDecision;
    const bundled = localOnnxCached(embId) && localOnnxCached(rrId) && localOnnxCached(decId);
    console.error(`  [注意] 嵌入路径为 local:transformers.js 由常驻进程加载,不依赖 Ollama。常驻不在时当次进程内加载。`);
    console.error(bundled
      ? '        本目录 hf-cache 已含嵌入/精排/决策三个模型权重,无需下载。'
      : '        hf-cache 缺权重,首次使用会下载。');
    console.error(`        嵌入 ${embId}`);
    console.error(`        精排 ${rrId}(q8)`);
    console.error(`        决策 ${decId}(本地判定,替代远程 decision-model-preview)`);
  } else {
    console.error('  [注意] 嵌入路径为 ollama。目标电脑需已安装 Ollama 客户端,并**手工** pull(本模块不自动拉取):');
    console.error(`        ollama pull ${DEFAULT_CONFIG.models.embedding}`);
    console.error(`        ollama pull ${DEFAULT_CONFIG.models.reranker}`);
    console.error(`        ollama pull ${DEFAULT_CONFIG.models.decision}(本地决策判定,替代远程 decision-model-preview)`);
    // 2026-11-18 用户裁决(方案 A 客户端化):gpu 路径代写用户级 OLLAMA_MAX_LOADED_MODELS=5。
    // 2026-11-30 V2 单源收敛:实现唯一在 ensureOllamaMaxLoaded(本文件顶部导出),向导经 --ollama-tune
    // 走同一函数;此处只消费返回值打日志,不再内联 reg 算法。
    const tune = ensureOllamaMaxLoaded();
    console.error(`  [${tune.ok ? 'ok' : 'warn'}] ${tune.note}`);
  }
  console.error('        该路径拉起失败时检索降级 bm25,不自动改换另一条路径;决策模型拉起失败则决策票弃权(fail-open)。');
}

log(`\n[2/5] 安装依赖`);
if (PACKED_INSTALL) {
  ok('npm 包已安装,跳过模块目录 npm install');
} else {
  const r = spawnSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: here, stdio: 'inherit', shell: true, windowsHide: true }); // 闪窗修复(2026-11-14):shell:true 的 cmd 窗也要藏
  if (r.status !== 0) {
    console.error('  [err] npm install 失败(可试 --registry=https://registry.npmmirror.com 后重跑)');
    process.exit(1);
  }
  ok('依赖就绪');
}

log(`\n[3/5] 端口清场 + 后台启动首版索引构建(不等待)`);
{
  // 2026-12-03 用户裁定(安装/切换清场):先扫四个端口(CLI 8117/8118、客户端 8119/8120),把能确认是
  // 本产品的旧代理/旧常驻**优雅退出**(POST /shutdown)再拉起本端。目的:①旧端进程不再白占内存;
  // ②旧常驻装的是另一套模型,不清场会让新端内部消费静默打到旧实例(维度不符/被旧模型代答而不报错);
  // ③A↔B 切换不留残影。fail-open:清场异常不阻断安装主流程(只告警)。
  // 2026-12-03 审计修:includeCurrent=false —— **只清另一形态**。init 常被用户在活跃会话里重跑
  // (改 roots/修钩子),若连本端代理一起停,本会话下一轮请求会 connection refused(CLI 靠 prompt-guard
  // 下轮自愈,托盘侧要等 60s watchdog),属自伤。本端实例的模型一致性由 warm/cleanup 既有链负责。
  try {
    const { clearPorts } = await import('./portCleanup.mjs');
    const r = await clearPorts({ includeCurrent: false, onInfo: console.error });
    if (r.stopped.length) ok(`端口清场:已优雅停止另一形态实例 ${r.stopped.map((s) => `${s.port}(${s.kind})`).join(', ')}`);
    if (r.failed.length) console.error(`  [warn] 端口清场未完成:${r.failed.map((f) => `${f.port}:${f.reason}`).join(', ')}(继续安装)`);
    if (!r.stopped.length && !r.failed.length) ok('端口清场:另一形态无残留实例');
  } catch (e) {
    console.error(`  [warn] 端口清场跳过:${e?.message || e}(继续安装)`);
  }
  const child = spawnLogged(path.join(here, 'auto.mjs'), path.join(DATA_DIR, 'auto.log'), here);
  ok(`auto.mjs 已分离后台运行(pid ${child.pid}):build → 增量 embed → 预热;进度看 data/auto.log 与 data/embed.log`);
  console.error('  [note] 所选嵌入路径拉起失败时检索保持 bm25,不自动改换另一条路径。CPU 全量嵌入可达十几分钟(后台进行,不阻塞)');
}

// Memorix 跨会话记忆(阶段A,2026-11-25 用户拍板:默认开,替代 OpenViking):本地安装+按 modelIn 写嵌入配置。
// 安装失败/Node 过旧一律 fail-open 跳过(不阻索引/路由主流程);数据目录 ~/.memorix/ 归用户,uninit 不删数据。
// 20261125 修复(0.2.26 测试机记忆 MCP 灯灰):原 !PACKED_INSTALL 门把装机态整块跳掉——随包 memorix 在
// resources/node_modules/memorix(B1),装机态只免安装这一步,嵌入配置+三宿主 MCP 注册照做;
// CLI 用 packed 入口(node 绝对路径+JS 入口,N102 口径),不探 PATH(测试机无全局 memorix)。
// 20261125 二次拍板:CLI 模式也不占全局 npm——installMemorixLocal 装进 code-index/vendor/memorix(与随包同构)。
// 20261126 用户裁定(修复语义 per-host):MCP 注册/嵌入配置跟随 --hooks 门控——面板修复按钮只修本工具,
// 不再代写其余宿主的 MCP。--hooks 未指定(resolveHookTargets 默认三套全接)时保持全注册(首装/向导全量)。
{
  const packedCli = PACKED_INSTALL ? resolvePackedMemorixCli({}) : null;
  const mx = PACKED_INSTALL ? { installed: !!packedCli } : installMemorixLocal({});
  if (mx.installed) {
    const hookTools = resolveHookTargets(parsedArgs.hooks);
    let cfgModelIn = null;
    try { cfgModelIn = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'code-index.config.json'), 'utf8'))?.modelIn; } catch { /* 无配置 */ }
    const chosen = (modelInArg || cfgModelIn) || 'local';
    const cfg = ensureMemorixConfig({ modelIn: chosen });
    console.error(`  [ok] Memorix 嵌入配置(${chosen === 'local' ? 'CPU/ jina 768d' : 'GPU/11434 qwen 1024d'}):${cfg.note}(${cfg.file})`);
    const inj = syncMemorixInject({});
    if (inj.synced) console.error(`  [ok] Memorix 注入档:${inj.note}(${inj.file})`);
    const mllm = syncMemorixMemoryLlm({ llm: parsedArgs.memorixLlm });
    if (mllm.synced) console.error(`  [ok] Memorix 蒸馏 LLM:${mllm.note}(${mllm.file})`);
    else if (parsedArgs.memorixLlm) console.error(`  [note] Memorix 蒸馏 LLM:${mllm.note}`);
    if (hookTools.includes('zcode')) {
      const mcp = ensureMemorixMcp({ cli: packedCli });
      console.error(`  [${mcp.registered ? 'ok' : 'note'}] Memorix MCP(ZCode):${mcp.note}`);
    } else console.error('  [note] Memorix MCP(ZCode):本次 --hooks 未含 zcode,跳过(per-host 修复语义)');
    if (hookTools.includes('qoder')) {
      const qmcp = ensureQoderMemorixMcp({ cli: packedCli });
      console.error(`  [${qmcp.registered ? 'ok' : 'note'}] Memorix MCP(Qoder):${qmcp.note}`);
    } else console.error('  [note] Memorix MCP(Qoder):本次 --hooks 未含 qoder,跳过(per-host 修复语义)');
    if (hookTools.includes('cursor')) {
      const cmcp = ensureCursorMemorixMcp({ cli: packedCli });
      console.error(`  [${cmcp.registered ? 'ok' : 'note'}] Memorix MCP(Cursor):${cmcp.note}`);
    } else console.error('  [note] Memorix MCP(Cursor):本次 --hooks 未含 cursor,跳过(per-host 修复语义)');
    if (hookTools.includes('trae')) {
      const tmcp = ensureTraeMemorixMcp({ cli: packedCli });
      console.error(`  [${tmcp.registered ? 'ok' : 'note'}] Memorix MCP(TRAE):${tmcp.note}`);
    } else console.error('  [note] Memorix MCP(TRAE):本次 --hooks 未含 trae,跳过(per-host 修复语义)');
    for (const id of ['claude-code', 'codex', 'pi', 'opencode']) {
      if (!hookTools.includes(id)) {
        console.error(`  [note] Memorix MCP(${HOSTS[id].label}):本次 --hooks 未含 ${id},跳过(per-host 修复语义)`);
        continue;
      }
      const resolved = packedCli || resolveMemorixCliForInit();
      const mcp = ensureHostMcp({ id, home: os.homedir(), entry: resolved ? memorixMcpServerEntry(resolved) : null });
      console.error(`  [${mcp.registered ? 'ok' : 'note'}] Memorix MCP(${HOSTS[id].label}):${mcp.note}`);
    }
    // Claude Desktop(2026-12-15):与 claude-code 共用一条 per-host 修复链——托盘「Claude Code」行的「修复」
    // 按钮跑的是 `init.mjs --hooks claude-code`,Desktop 侧 MCP 随之一起修好,不另开参数/IPC。
    if (hookTools.includes('claude-code')) {
      const dmcp = ensureClaudeDesktopMcp({ cli: packedCli });
      console.error(`  [${dmcp.registered ? 'ok' : 'note'}] Memorix MCP(Claude Desktop):${dmcp.note}${dmcp.file ? `(${dmcp.file})` : ''}`);
    } else console.error('  [note] Memorix MCP(Claude Desktop):本次 --hooks 未含 claude-code,跳过(per-host 修复语义)');
  }
}
}

/** 仓库根到目标的 gitignore 路径(/scripts/code-index/)。目标在仓外则返回 null。 */
export function toGitignorePath(repoRoot, target) {
  let from = repoRoot;
  let to = target;
  try { from = fs.realpathSync.native(repoRoot); } catch { from = path.resolve(repoRoot); }
  try { to = fs.realpathSync.native(target); } catch { to = path.resolve(target); }
  let rel = path.relative(from, to).split(path.sep).join('/');
  if (!rel || rel === '.' || rel.startsWith('..')) return null;
  if (!rel.startsWith('/')) rel = '/' + rel;
  return rel.endsWith('/') ? rel : rel + '/';
}

const EDITOR_IGNORE = ['/.zcode/', '/.cursor/', '/.qoder/', '/.trae/'];

/** 本地复制部署:忽略整个模块目录和平行 data。npm 安装只忽略 data。.cursor/.zcode 始终忽略。 */
export function gitignoreEntries({ packed, repoRoot, moduleDir, dataDir }) {
  const out = [...EDITOR_IGNORE];
  const data = toGitignorePath(repoRoot, dataDir);
  if (data) out.push(data);
  if (!packed) {
    // 枢纽仓源码在 git 根下的 code-index/,不能 ignore;复制部署在 scripts/code-index/ 才忽略。
    const hubSelf = path.resolve(path.dirname(moduleDir)) === path.resolve(repoRoot);
    if (!hubSelf) {
      const mod = toGitignorePath(repoRoot, moduleDir);
      if (mod) out.push(mod);
    }
  }
  return [...new Set(out)];
}

/** 确保 .gitignore 含指定行(精确匹配,幂等);有新增时附一行注释标记 */
function ensureGitignore(root, entries) {
  const giPath = path.join(root, '.gitignore');
  let lines = [];
  try { lines = fs.readFileSync(giPath, 'utf8').split(/\r?\n/); } catch { /* 无文件,新建 */ }
  const have = new Set(lines.map(l => l.trim()));
  const missing = entries.map(e => e.startsWith('/') ? e : '/' + e).filter(e => !have.has(e));
  if (!missing.length) { ok(`[${path.basename(root)}] .gitignore 已覆盖所需条目`); return; }
  if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
  lines.push('# code-index(部署目录、data、.cursor/.zcode/.qoder 钩子不入库)');
  lines.push(...missing);
  fs.writeFileSync(giPath, lines.join('\n') + '\n');
  ok(`[${path.basename(root)}] .gitignore 已追加:${missing.join(', ')}`);
}

/** 只认本模块的脚本。项目里别的 auto.mjs / warm.mjs 不碰。目录名不限(复制部署常用 code-index)。 */
export function isCodeIndexHookRef(value) {
  // TRAE 存「整条命令串」(node "路径" 参数),脚本名后带收尾引号与参数——旧正则要求 .mjs 在串尾
  // 全漏判 ⇒ rewrite 不把安装态条目当自己人,残留与本仓条目并存(deploySync 红,2026-12-05 实弹)。
  // 归一:去引号 + 剥 node/bun/deno 启动器前缀,只留脚本路径+参数,与既有各形态同口径。
  const s = String(value || '').replace(/\\/g, '/').replace(/["']/g, '').replace(/^(?:node|bun|deno)\s+(?=\S)/, '');
  // output-savings 已下线,仍匹配以便 rewrite 时卸掉旧钩子;尾部允许附加事件名参数(read-nudge 复用同一转发器)
  if (/(?:^|\/)(?:warm-code-index|output-savings|prompt-guard|read-guard|read-nudge|commit-refresh|snapshot-refresh|agent-usage-scan|agent-usage|turn-close|cursor-turn-close|cursor-compact|probe-compact)\.mjs(?:\s+.*)?$/.test(s)) return true; // probe-compact=已下线 TEMP 探针(20261130),仍匹配以便 rewrite/uninit 摘掉旧部署条目
  // session-start 补册(20261126 测试机实证):relay 时代 SessionStart 挂它,脚本名单漏了它——换安装
  // 位置后 herePosix 兜底失效,旧条目(含 relay exe 形)清不掉,与新条目并存成 13 条。
  if (/(?:^|\/)session-start\.mjs(?:\s+.*)?$/.test(s)) return true;
  // hook-relay exe 补册(20261126):relay 已退役,历史 relay 形条目(command=bin/hook-relay.exe,
  // 脚本进 args)在 rewrite 清理时须整体识别——exe 不带 .mjs 后缀,此前名单全漏。
  // 收窄:必须处于 code-index/tokensaver 目录链下(与下方 names.mjs 同一目录约束),防误伤他人同名 exe。
  if (/(?:^|\/)(?:code-index|tokensaver)\/bin\/hook-relay(?:-\w+)?\.exe(?:\s+\S+)?$/.test(s)) return true;
  // 路A(2026-11-25):Memorix 记忆钩子。ZCode 直挂 memorix-hook.mjs;Qoder 每事件 memorix-hook-<event>.mjs;Cursor 单文件 memorix-hook-cursor.mjs(可带 --event=)
  if (/(?:^|\/)memorix-hook(?:-[A-Za-z]+)?\.mjs(?:\s+.*)?$/.test(s)) return true;
  // settings.json 里存的是整条命令(`node .qoder/hooks/...`),.qoder 前是空格而非 /,故前缀要含空白和引号
  if (/(?:^|[\s/"'])\.qoder(?:-cn)?\/hooks\/(?:session-start|prompt-guard|commit-refresh|read-guard|read-nudge|turn-close)\.mjs(?:\s+\S+)?$/.test(s)) return true;
  if (/(?:^|[\s/"'])\.zcode\/hooks\/(?:session-start|prompt-guard|commit-refresh|read-guard)\.mjs$/.test(s)) return true;
  const dir = path.basename(here).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = 'session-start|agent-usage|agent-usage-scan|auto|commit-refresh|prompt-guard|read-guard|read-nudge|snapshot-refresh|warm|output-savings|turn-close|memorix-hook';
  if (new RegExp(`(?:^|/)(?:code-index|tokensaver|${dir})/(?:${names})\\.mjs$`).test(s)) return true;
  const herePosix = here.replace(/\\/g, '/');
  return s.includes(herePosix + '/') || s.endsWith(herePosix);
}

function hookEntryExpr(hooksDir, scriptName) {
  const target = path.join(here, scriptName);
  const rel = path.relative(hooksDir, target);
  if (path.isAbsolute(rel)) return JSON.stringify(target.split(path.sep).join('/'));
  const relPosix = (rel || path.basename(target)).split(path.sep).join('/');
  return `path.resolve(here, ${JSON.stringify(relPosix)})`;
}

function hookPrelude(hooksDir, scriptName) {
  const rel = path.relative(hooksDir, path.join(here, scriptName));
  if (path.isAbsolute(rel)) return `import { spawn } from 'node:child_process'\n\n`;
  return `import { spawn } from 'node:child_process'\nimport path from 'node:path'\nimport { fileURLToPath } from 'node:url'\n\nconst here = path.dirname(fileURLToPath(import.meta.url))\n`;
}

function hookScript(hooksDir, scriptName, comment, body) {
  return `/** ${comment} */\n${hookPrelude(hooksDir, scriptName)}const entry = ${hookEntryExpr(hooksDir, scriptName)}\n${body}`;
}

function cursorForwarderSource(hooksDir) {
  const body = `const child = spawn(process.execPath, [entry], { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true })\nchild.on('error', (err) => { console.error('[fail] 无法启动 code-index:', err.message); process.exit(0) })\nchild.on('exit', () => process.exit(0))\n`;
  return hookScript(hooksDir, 'auto.mjs', 'Cursor sessionStart: 转发到当前 code-index 的 auto.mjs。stdout 保持空。', body);
}

function cursorPromptGuardSource(hooksDir) {
  const body = `let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { raw += c })
process.stdin.on('end', () => {
  const child = spawn(process.execPath, [entry, '--host', 'cursor'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c) => { out += c })
  child.on('error', () => { process.stdout.write('{"continue":true}'); process.exit(0) })
  child.on('exit', () => {
    try {
      const parsed = JSON.parse(out)
      const payload = { continue: parsed.continue !== false }
      if (typeof parsed.additionalContext === 'string' && parsed.additionalContext) payload.additionalContext = parsed.additionalContext
      process.stdout.write(JSON.stringify(payload))
    } catch {
      process.stdout.write('{"continue":true}')
    }
    process.exit(0)
  })
  child.stdin.write(raw)
  child.stdin.end()
})
`;
  return hookScript(hooksDir, 'prompt-guard.mjs', 'Cursor beforeSubmitPrompt: 本进程读完 stdin 再写入子进程。Windows 上 inherit 接不到 Cursor 后写入的管道。', body);
}

// Cursor Memorix 单转发器(2026-11-26):stdin 读完再喂给 memorix-cursor-hook.mjs,事件名原样转发(--event=)。
// 不走共享 memorix-hook.mjs,避免和 ZCode/Qoder 的 claude 通道缠在一起。
function cursorMemorixHookSource(hooksDir) {
  const body = `let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { raw += c })
process.stdin.on('end', () => {
  const child = spawn(process.execPath, [entry, ...process.argv.slice(2)], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c) => { out += c })
  child.on('error', () => { process.stdout.write('{}'); process.exit(0) })
  child.on('exit', () => { process.stdout.write(out.trim() || '{}'); process.exit(0) })
  child.stdin.write(raw)
  child.stdin.end()
})
`;
  return hookScript(hooksDir, 'memorix-cursor-hook.mjs', 'Cursor Memorix: 单转发器,事件由 --event= 传入(注入/捕获)。', body);
}

function cursorReadGuardSource(hooksDir) {
  const entryExpr = hookEntryExpr(hooksDir, 'read-guard.mjs');
  const rel = path.relative(hooksDir, path.join(here, 'read-guard.mjs'));
  // 同进程读 Cursor 写入的 stdin。Windows 上子进程 inherit 接不到后写入的管道,空输入会放行。
  const head = path.isAbsolute(rel)
    ? `import { pathToFileURL } from 'node:url'\n`
    : `import path from 'node:path'\nimport { fileURLToPath, pathToFileURL } from 'node:url'\n\nconst here = path.dirname(fileURLToPath(import.meta.url))\n`;
  return `/** Cursor preToolUse Read/Grep: 同进程调用 read-guard.mjs。改写输出 updated_input;选不出区间才 deny;失败则 allow。 */\n${head}const entry = ${entryExpr}\nlet raw = ''\nprocess.stdin.setEncoding('utf8')\nprocess.stdin.on('data', (c) => { raw += c })\nprocess.stdin.on('end', async () => {\n  try {\n    const { runReadGuard } = await import(pathToFileURL(entry).href)\n    await runReadGuard({ stdinText: raw })\n  } catch {\n    process.stdout.write('{"permission":"allow"}')\n  }\n})\n`;
}

function cursorReadNudgeSource(hooksDir) {
  const entryExpr = hookEntryExpr(hooksDir, 'read-nudge.mjs');
  const rel = path.relative(hooksDir, path.join(here, 'read-nudge.mjs'));
  const head = path.isAbsolute(rel)
    ? `import { pathToFileURL } from 'node:url'\n`
    : `import path from 'node:path'\nimport { fileURLToPath, pathToFileURL } from 'node:url'\n\nconst here = path.dirname(fileURLToPath(import.meta.url))\n`;
  return `/** Cursor postToolUse/postToolUseFailure: 同进程调用 read-nudge.mjs,输出 additionalContext 导航;失败静默。 */\n${head}const entry = ${entryExpr}\nlet raw = ''\nprocess.stdin.setEncoding('utf8')\nprocess.stdin.on('data', (c) => { raw += c })\nprocess.stdin.on('end', async () => {\n  try {\n    const { runReadNudge } = await import(pathToFileURL(entry).href)\n    await runReadNudge({ stdinText: raw })\n  } catch {\n    process.stdout.write('{}')\n  }\n})\n`;
}

function cursorCommitRefreshSource(hooksDir) {
  const entryExpr = hookEntryExpr(hooksDir, 'commit-refresh.mjs');
  const rel = path.relative(hooksDir, path.join(here, 'commit-refresh.mjs'));
  const head = path.isAbsolute(rel)
    ? `import { pathToFileURL } from 'node:url'\n`
    : `import path from 'node:path'\nimport { fileURLToPath, pathToFileURL } from 'node:url'\n\nconst here = path.dirname(fileURLToPath(import.meta.url))\n`;
  return `/** Cursor postToolUse Bash: 同进程调用 commit-refresh.mjs。非 git commit 立即返回;失败静默。 */\n${head}const entry = ${entryExpr}\nlet raw = ''\nprocess.stdin.setEncoding('utf8')\nprocess.stdin.on('data', (c) => { raw += c })\nprocess.stdin.on('end', async () => {\n  try {\n    const { runCommitRefresh } = await import(pathToFileURL(entry).href)\n    runCommitRefresh(raw)\n  } catch { /* 提交保鲜失败不阻断 */ }\n  process.stdout.write('{}')\n})\n`;
}

function cursorAgentUsageSource(hooksDir) {
  const entryExpr = hookEntryExpr(hooksDir, 'agent-usage.mjs');
  const rel = path.relative(hooksDir, path.join(here, 'agent-usage.mjs'));
  const head = path.isAbsolute(rel)
    ? `import { pathToFileURL } from 'node:url'\n`
    : `import path from 'node:path'\nimport { fileURLToPath, pathToFileURL } from 'node:url'\n\nconst here = path.dirname(fileURLToPath(import.meta.url))\n`;
  return `/** Cursor afterAgentResponse: 同进程调用 agent-usage.mjs 记账(input/output/cache tokens)。只落盘不注入;失败静默回 {}。 */\n${head}const entry = ${entryExpr}\nlet raw = ''\nprocess.stdin.setEncoding('utf8')\nprocess.stdin.on('data', (c) => { raw += c })\nprocess.stdin.on('end', async () => {\n  try {\n    const { runAgentUsage } = await import(pathToFileURL(entry).href)\n    await runAgentUsage({ stdinText: raw, tool: 'cursor' })\n  } catch { /* 记账失败不阻断 */ }\n  process.stdout.write('{}')\n})\n`;
}

// Cursor stop(2026-11-30,P1):同进程调用 turnStatus.mjs 的 runCursorTurnClose,回合结算并以 host=cursor 落 turns.jsonl。
function cursorTurnCloseSource(hooksDir) {
  const entryExpr = hookEntryExpr(hooksDir, 'turnStatus.mjs');
  const rel = path.relative(hooksDir, path.join(here, 'turnStatus.mjs'));
  const head = path.isAbsolute(rel)
    ? `import { pathToFileURL } from 'node:url'\n`
    : `import path from 'node:path'\nimport { fileURLToPath, pathToFileURL } from 'node:url'\n\nconst here = path.dirname(fileURLToPath(import.meta.url))\n`;
  return `/** Cursor stop: 同进程调用 turnStatus.mjs 回合结算(host=cursor → turns.jsonl)。不返回 followup_message;失败静默回 {}。 */\n${head}const entry = ${entryExpr}\nlet raw = ''\nprocess.stdin.setEncoding('utf8')\nprocess.stdin.on('data', (c) => { raw += c })\nprocess.stdin.on('end', async () => {\n  try {\n    const { runCursorTurnClose } = await import(pathToFileURL(entry).href)\n    runCursorTurnClose({ stdinText: raw })\n  } catch { /* 结算失败不阻断 */ }\n  process.stdout.write('{}')\n})\n`;
}

// Cursor preCompact(2026-11-30,P2):同进程调用 agent-usage.mjs 的 runCursorCompact,把压缩边界写入放大截断映射。
function cursorCompactSource(hooksDir) {
  const entryExpr = hookEntryExpr(hooksDir, 'agent-usage.mjs');
  const rel = path.relative(hooksDir, path.join(here, 'agent-usage.mjs'));
  const head = path.isAbsolute(rel)
    ? `import { pathToFileURL } from 'node:url'\n`
    : `import path from 'node:path'\nimport { fileURLToPath, pathToFileURL } from 'node:url'\n\nconst here = path.dirname(fileURLToPath(import.meta.url))\n`;
  return `/** Cursor preCompact: 同进程调用 agent-usage.mjs 记压缩边界(放大计数在边界前截断)。只落盘不注入;失败静默回 {}。 */\n${head}const entry = ${entryExpr}\nlet raw = ''\nprocess.stdin.setEncoding('utf8')\nprocess.stdin.on('data', (c) => { raw += c })\nprocess.stdin.on('end', async () => {\n  try {\n    const { runCursorCompact } = await import(pathToFileURL(entry).href)\n    runCursorCompact({ stdinText: raw })\n  } catch { /* 记边界失败不阻断 */ }\n  process.stdout.write('{}')\n})\n`;
}

function qoderReadGuardSource(hooksDir) {
  const body = `const child = spawn(process.execPath, [entry], { stdio: ['inherit', 'pipe', 'inherit'], windowsHide: true })
let out = ''
child.stdout.on('data', (d) => { out += d })
child.on('error', () => { process.stdout.write('{}'); process.exit(0) })
child.on('exit', () => {
  const s = String(out).trim()
  try {
    const o = JSON.parse(s).hookSpecificOutput
    // deny 与 updatedInput(语义区间改写)都要透传;其余(含 allow 的 {})一律 {} fail-open
    if (o && (o.permissionDecision || o.updatedInput)) process.stdout.write(s)
    else process.stdout.write('{}')
  } catch { process.stdout.write('{}') }
  process.exit(0)
})
`;
  return hookScript(hooksDir, 'read-guard.mjs', 'Qoder PreToolUse: 透传 read-guard.mjs 的 deny/区间改写;无 hookSpecificOutput 则 {} fail-open。', body);
}

/** 清理后若整个文件只剩空骨架(无任何他人配置),连文件一起删,目录空了就回收。 */
function removeIfPureSkeleton(file, isEmptyFn) {
  try {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cfg && typeof cfg === 'object' && !Array.isArray(cfg) && isEmptyFn(cfg)) {
      fs.rmSync(file, { force: true });
      return true;
    }
  } catch { /* JSON 坏了不敢删 */ }
  return false;
}

const isPlainObject = (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0;

/** 只清理:把本模块接入该工作区的 Cursor 钩子条目与转发器移除(钩子已迁用户级 ~/.cursor/hooks.json)。 */
export function cleanCursorWorkspaceHooks(root) {
  const hooksJson = path.join(root, '.cursor', 'hooks.json');
  const hooksDir = path.join(root, '.cursor', 'hooks');
  let fileGone = false;
  if (fs.existsSync(hooksJson)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(hooksJson, 'utf8'));
      let changed = false;
      if (cfg && typeof cfg === 'object' && cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks)) {
        for (const key of Object.keys(cfg.hooks)) {
          if (!Array.isArray(cfg.hooks[key])) continue;
          const before = cfg.hooks[key].length;
          cfg.hooks[key] = cfg.hooks[key].filter(h => !isCodeIndexHookRef(h?.command));
          if (cfg.hooks[key].length !== before) changed = true;
          if (!cfg.hooks[key].length) delete cfg.hooks[key];
        }
        // 只剩骨架(没有 version 之外的其他键、hooks 已空)→ 整个文件删掉
        const skeletonOnly = Object.keys(cfg).every(k => k === 'version' || k === 'hooks') && isPlainObject(cfg.hooks);
        if (skeletonOnly) fileGone = removeIfPureSkeleton(hooksJson, () => true);
        else if (changed) fs.writeFileSync(hooksJson, JSON.stringify(cfg, null, 2) + '\n');
      }
    } catch { /* JSON 坏了不动,只删转发器 */ }
  }
  for (const f of ['warm-code-index.mjs', 'prompt-guard.mjs', 'read-guard.mjs', 'read-nudge.mjs', 'commit-refresh.mjs', 'output-savings.mjs']) {
    try { fs.rmSync(path.join(hooksDir, f), { force: true }); } catch { /* 无该文件 */ }
  }
  try { fs.rmdirSync(hooksDir); } catch { /* 非空(如用户的 skills)或不存在 */ }
  try { fs.rmdirSync(path.dirname(hooksDir)); } catch { /* 非空,留着 */ }
  ok(`[${path.basename(root)}] Cursor 工作区钩子已清理${fileGone ? '(空壳 hooks.json 已删除)' : ''}(钩子在用户级 ~/.cursor/hooks.json)`);
}

/** GUI 子系统中继 exe(闪窗方案 C' 本地等效,2026-11-13;2026-11-26 退役,保留作兜底)。
 *  【当前状态】运行时不使用:ZCode 3.18.2 已给钩子 spawn 加 windowsHide,且不用 KILL_ON_JOB_CLOSE
 *  级联杀,中继的两个存在理由都消失 → rewriteZcodeUserHooks 默认 relayExe=null 走 node 直启。
 *  打包也不含编译产物(见 tray/electron-builder.yml 的 "!bin/hook-relay.exe")。
 *  【兜底用途】源码 hook-relay.cs 仍在包内:若将来 ZCode 回归闪窗/级联杀,三种方式可重新启用——
 *  ①init 传 relayExe:'auto';②调用方显式传 exe 路径;③本函数会按需用系统 csc 现编(无需发布新包)。
 *  编不出时回退 node 直启(仅剩入口闪窗),不影响功能。 */
export const HOOK_RELAY_EXE = path.join(here, 'bin', 'hook-relay.exe');
export const HOOK_RELAY_CS = path.join(here, 'hook-relay.cs');

/** 中继是否过期(2026-11-26):构建标识的唯一真源是 hook-relay.cs 里的字面量 TOKENSAVER_RELAY_BUILD="…",
 *  编译后以 UTF-16 字面量存在 exe 里(.NET #US 堆)。exe 里找不到当前标识 = 源码改过而 exe 没重编。
 *  不用 mtime 比:复制/打包不保 mtime 时,「新源码+旧 exe」同批落盘会被判成同步(initSetRoots 夹具的 cpSync 即如此)。
 *  任一读不到(无 exe/无源码/源码无标识)→ 不过期:宁用旧 exe,不退化成 node 直启闪窗。路径可注入供单测。 */
export function hookRelayStale({ exe = HOOK_RELAY_EXE, cs = HOOK_RELAY_CS } = {}) {
  try {
    const id = /TOKENSAVER_RELAY_BUILD"\]\s*=\s*"([^"]+)"/.exec(fs.readFileSync(cs, 'utf8'))?.[1];
    if (!id) return false;
    return !fs.readFileSync(exe).includes(Buffer.from(id, 'utf16le'));
  } catch { return false; }
}

const cscPath = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

/** 确保 GUI 中继在位。默认只做「缺则首编」;rebuild=true(仅 init 主流程经 rewriteZcodeUserHooks 传入)时,
 *  源码改过而 exe 没重编(hookRelayStale)才重编替换——测试走 auto 实况时不得改动线上 bin/。
 *  exe/cs/csc 可注入供单测。 */
export function ensureHookRelay({ rebuild = false, exe = HOOK_RELAY_EXE, cs = HOOK_RELAY_CS, csc = cscPath() } = {}) {
  if (process.platform !== 'win32') return { relay: null, note: '非 Windows,回退 node 直启' };
  const have = fs.existsSync(exe);
  if (have && !(rebuild && hookRelayStale({ exe, cs }))) return { relay: exe, note: '已有中继' };
  // 过期重编不成时沿用旧 exe:只是缺新能力(钩子脚本据 TOKENSAVER_RELAY_DETACH_SAFE 回落慢而正确的路径),不该退化成闪窗
  const keepOld = (why) => (have ? { relay: exe, note: `${why},沿用旧中继` } : { relay: null, note: `${why},回退 node 直启` });
  if (!fs.existsSync(csc)) return keepOld('无 .NET Framework csc');
  if (!fs.existsSync(cs)) return keepOld('缺 hook-relay.cs');
  const binDir = path.dirname(exe);
  const name = path.basename(exe);
  const tmp = `${exe}.${process.pid}.new`;
  const old = `${exe}.${process.pid}.old`;
  try {
    fs.mkdirSync(binDir, { recursive: true });
    // 上次替换时旧 exe 仍被别的会话的钩子占用而没删掉的,现在再清
    for (const f of fs.readdirSync(binDir)) {
      if (!f.startsWith(`${name}.`) || !/^\.\d+\.old$/.test(f.slice(name.length))) continue;
      try { fs.rmSync(path.join(binDir, f), { force: true }); } catch { /* 仍被占用,下次再清 */ }
    }
    // 运行中的 exe 覆盖不了、删不掉,但改得了名(Windows 映像文件语义):先编到旁路文件,旧 exe 挪开让位,新 exe 换名上位
    const r = spawnSync(csc, ['-nologo', '-target:winexe', `-out:${tmp}`, cs], { timeout: 60000, windowsHide: true });
    if (r.status !== 0 || !fs.existsSync(tmp)) throw new Error(String(r.stderr || '未知编译错误').slice(0, 200));
    if (have) fs.renameSync(exe, old);
    try { fs.renameSync(tmp, exe); }
    catch (e) { if (have) { try { fs.renameSync(old, exe); } catch { /* 旧 exe 挪不回来,下次 init 再补 */ } } throw e; }
    if (have) { try { fs.rmSync(old, { force: true }); } catch { /* 旧中继仍被占用,下次 init 再清 */ } }
    ok(`[user] 钩子 GUI 中继已编译:bin/${name}${have ? '(源码更新,已替换旧中继)' : ''}(入口+子进程零闪,stdout 契约不变)`);
    return { relay: exe, note: have ? '源码更新,已重编替换' : '现编译成功' };
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 没产出 */ }
    console.error(`[warn] 中继编译失败,${have ? '沿用旧中继' : '回退 node 直启'}:${e.message}`);
    return keepOld(`编译失败:${e.message}`);
  }
}

function zcodeProcess(script, timeoutMs, statusMessage, extraArgs = [], relayExe = null) {
  // 2026-11-26 relay 退役:默认 node 直启(ZCode 3.18.2 已带 windowsHide,不再闪窗)。
  // 仅当显式传 relayExe(兜底启用钩子中继)时改走 GUI 子系统 exe,脚本进 args。
  const scriptPosix = script.split(path.sep).join('/');
  if (relayExe) return { type: 'process', command: relayExe.split(path.sep).join('/'), args: [scriptPosix, ...extraArgs], timeoutMs, statusMessage };
  return { type: 'process', command: 'node', args: [scriptPosix, ...extraArgs], timeoutMs, statusMessage };
}

export function isOurZcodeHook(h) {
  const refs = [h?.command, ...(Array.isArray(h?.args) ? h.args : [])];
  return refs.some(isCodeIndexHookRef);
}

/** 按判定函数剔除钩子组;组内清空则整组移除。 */
export function dropHookGroups(groups, isOurs) {
  const kept = [];
  for (const g of groups || []) {
    if (!g || typeof g !== 'object' || !Array.isArray(g.hooks)) { kept.push(g); continue; }
    const hooks = g.hooks.filter((h) => !isOurs(h));
    if (hooks.length) kept.push({ ...g, hooks });
  }
  return kept;
}

/**
 * 只清理:把本模块接入该工作区的 ZCode 钩子条目与转发器移除(钩子已迁用户级 ~/.zcode/cli/config.json)。
 */
export function cleanZcodeWorkspaceHooks(root) {
  const zcodePath = path.join(root, '.zcode', 'config.json');
  const hooksDir = path.join(root, '.zcode', 'hooks');
  let fileGone = false;
  if (fs.existsSync(zcodePath)) {
    try {
      const zc = JSON.parse(fs.readFileSync(zcodePath, 'utf8'));
      if (zc && typeof zc === 'object' && zc.hooks && typeof zc.hooks === 'object' && !Array.isArray(zc.hooks)) {
        const events = zc.hooks.events && typeof zc.hooks.events === 'object' && !Array.isArray(zc.hooks.events) ? zc.hooks.events : {};
        let changed = false;
        for (const key of Object.keys(events)) {
          if (Array.isArray(events[key])) {
            const before = events[key].length;
            events[key] = dropHookGroups(events[key], isOurZcodeHook);
            if (events[key].length !== before) changed = true;
            if (!events[key].length) delete events[key];
          }
        }
        // 只剩骨架(顶层只有 hooks、hooks 里只有 enabled/events 且 events 已空)→ 整个文件删掉
        const skeletonOnly = Object.keys(zc).every(k => k === 'hooks')
          && Object.keys(zc.hooks).every(k => k === 'enabled' || k === 'events')
          && Object.keys(events).length === 0;
        if (skeletonOnly) fileGone = removeIfPureSkeleton(zcodePath, () => true);
        else if (changed) fs.writeFileSync(zcodePath, JSON.stringify(zc, null, 2) + '\n');
      }
    } catch { /* JSON 坏了不动,只删转发器 */ }
  }
  for (const f of ['session-start.mjs', 'prompt-guard.mjs', 'commit-refresh.mjs', 'read-guard.mjs', 'output-savings.mjs']) {
    try { fs.rmSync(path.join(hooksDir, f), { force: true }); } catch { /* 无该文件 */ }
  }
  try { fs.rmdirSync(hooksDir); } catch { /* 非空或不存在 */ }
  try { fs.rmdirSync(path.dirname(hooksDir)); } catch { /* 非空,留着 */ }
  ok(`[${path.basename(root)}] ZCode 工作区钩子已清理${fileGone ? '(空壳 config.json 已删除)' : ''}(钩子在用户级 ~/.zcode/cli/config.json)`);
}

function qoderWrapSource(hooksDir, scriptName, eventName, extraArgs = []) {
  const argsExpr = extraArgs.map((a) => `, ${JSON.stringify(a)}`).join('');
  // 20261210-S3-F1:全家族 fail-open 口径——entry 不存在时 spawn 出的子进程在 loader 阶段 MODULE_NOT_FOUND,
  // 该错误是 fatal,连父进程 uncaughtException 都接不住(实测 runMain/_resolveFilename 直崩);
  // 唯一可靠解法=spawn 前 fs.existsSync 预检,不存在即静默 exit 0(宿主无感)。
  return hookScript(hooksDir, scriptName, `Qoder ${eventName}: 转发 ${scriptName},把 additionalContext 包成 hookSpecificOutput(argv[2] 可覆盖事件名)。`, `import fs from 'node:fs'
if (!fs.existsSync(entry)) process.exit(0) // S3-F1:entry 失效 fail-open(loader 阶段 MODULE_NOT_FOUND 不可捕获,预检是唯一解)
const child = spawn(process.execPath, [entry${argsExpr}], { stdio: ['inherit', 'pipe', 'inherit'], windowsHide: true })
let out = ''
child.stdout.on('data', (d) => { out += d })
child.on('error', () => process.exit(0))
child.on('exit', (code) => {
  const eventName = process.argv[2] || ${JSON.stringify(eventName)}
  try {
    const j = JSON.parse(String(out).trim() || '{}')
    const ctx = j.additionalContext || j.hookSpecificOutput && j.hookSpecificOutput.additionalContext
    if (ctx) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: eventName, additionalContext: ctx } }))
  } catch { /* 无 JSON 则静默 */ }
  process.exit(0) // 与 Cursor 钩子 fail-open 对齐:内层非零不让宿主把钩子记成失败
})
`);
}

function qoderPassthroughSource(hooksDir, scriptName) {
  // 20261210-S3-F1:同上 fail-open(预检形态)。
  return hookScript(hooksDir, scriptName, `Qoder: 转发 ${scriptName}。stdout 保持空。`, `import fs from 'node:fs'
if (!fs.existsSync(entry)) process.exit(0) // S3-F1:entry 失效 fail-open
const child = spawn(process.execPath, [entry], { stdio: 'inherit', windowsHide: true })
child.on('error', () => process.exit(0))
child.on('exit', () => process.exit(0))
`);
}

function qoderCmd(rel, timeoutSec, statusMessage) {
  return { type: 'command', command: 'node ' + rel, timeout: timeoutSec, statusMessage };
}

/** 只清理:把本模块接入该工作区的 Qoder 钩子条目与转发器移除(钩子已迁用户级 ~/.qoder-cn/settings.json)。 */
export function cleanQoderWorkspaceHooks(root) {
  const settingsPath = path.join(root, '.qoder', 'settings.json');
  const hooksDir = path.join(root, '.qoder', 'hooks');
  let fileGone = false;
  if (fs.existsSync(settingsPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      let changed = false;
      if (cfg && typeof cfg === 'object' && cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks)) {
        for (const key of Object.keys(cfg.hooks)) {
          if (Array.isArray(cfg.hooks[key])) {
            const before = cfg.hooks[key].length;
            cfg.hooks[key] = dropHookGroups(cfg.hooks[key], (h) => isCodeIndexHookRef(h?.command));
            if (cfg.hooks[key].length !== before) changed = true;
            if (!cfg.hooks[key].length) delete cfg.hooks[key];
          }
        }
        // 只剩骨架(顶层只有空 hooks)→ 整个文件删掉
        if (Object.keys(cfg).every(k => k === 'hooks') && isPlainObject(cfg.hooks)) fileGone = removeIfPureSkeleton(settingsPath, () => true);
        else if (changed) fs.writeFileSync(settingsPath, JSON.stringify(cfg, null, 2) + '\n');
      }
    } catch { /* JSON 坏了不动,只删转发器 */ }
  }
  for (const f of ['session-start.mjs', 'prompt-guard.mjs', 'commit-refresh.mjs', 'read-guard.mjs', 'read-nudge.mjs', 'output-savings.mjs']) {
    try { fs.rmSync(path.join(hooksDir, f), { force: true }); } catch { /* 无该文件 */ }
  }
  try { fs.rmdirSync(hooksDir); } catch { /* 非空或不存在 */ }
  try { fs.rmdirSync(path.dirname(hooksDir)); } catch { /* 非空,留着 */ }
  ok(`[${path.basename(root)}] Qoder 工作区钩子已清理${fileGone ? '(空壳 settings.json 已删除)' : ''}(钩子在用户级 ~/.qoder-cn/settings.json)`);
}

/** Qoder 用户级配置目录:2026-12-04 用户裁定**只支持国内版** —— 恒 `~/.qoder-cn`
 *  (不再因国际版 `~/.qoder` 存在而改道,也不对国际版目录做任何安装/卸载动作)。 */
export function qoderUserDir(home = os.homedir()) {
  return path.join(home, QODER_USER_DIR);
}

/** Qoder SessionStart 记账转发器:同进程调用 agent-usage.mjs 扫描 Qoder 会话日志增量记账(Qoder 无 afterAgentResponse 事件)。 */
function qoderAgentUsageScanSource(hooksDir) {
  const entryExpr = hookEntryExpr(hooksDir, 'agent-usage.mjs');
  const rel = path.relative(hooksDir, path.join(here, 'agent-usage.mjs'));
  const head = path.isAbsolute(rel)
    ? `import { pathToFileURL } from 'node:url'\n`
    : `import path from 'node:path'\nimport { fileURLToPath, pathToFileURL } from 'node:url'\n\nconst here = path.dirname(fileURLToPath(import.meta.url))\n`;
  return `/** Qoder SessionStart: 同进程调用 agent-usage.mjs 扫描 Qoder 会话日志做增量记账(→ data/usage/agent-usage.jsonl)。只落盘不注入;失败静默回 {}。 */\n${head}const entry = ${entryExpr}\nlet raw = ''\nprocess.stdin.setEncoding('utf8')\nprocess.stdin.on('data', (c) => { raw += c })\nprocess.stdin.on('end', async () => {\n  try {\n    const { scanQoderUsage } = await import(pathToFileURL(entry).href)\n    scanQoderUsage({})\n  } catch { /* 记账失败不阻断 */ }\n  process.stdout.write('{}')\n})\n`;
}

/**
 * ZCode 用户级接线:~/.zcode/cli/config.json 的 hooks 键,绝对路径直指本模块脚本。
 * 该文件还存插件开关等其他状态,只动 hooks 键;同文件其他钩子保留。无 workspace 信任门控。
 */
export function rewriteZcodeUserHooks({ home = os.homedir(), relayExe = null, rebuildRelay = false } = {}) {
  // 2026-11-26 relay 退役:ZCode 3.18.2 已修闪窗(钩子 spawn 带 windowsHide)且不用 KILL_ON_JOB_CLOSE
  // (JobObject 仅 SILENT_BREAKAWAY_OK),node 直启既不闪窗也不杀后台——relay 的两个存在理由都消失。
  // 默认 null=node 直启(生产唯一路径)。hook-relay.cs 保留作兜底:显式传 exe 路径或 'auto'
  // 才会启用中继形(新版 ZCode 若回归闪窗/级联杀时用);'auto'=ensureHookRelay 按需现编。
  const relay = relayExe === 'auto' ? ensureHookRelay({ rebuild: rebuildRelay }).relay : relayExe;
  const cfgPath = zcodeSpec.configPathOf(home); // 路径单源在 HostSpec(与 hooksStatus 判定同取)
  let cfg = {};
  if (fs.existsSync(cfgPath)) {
    try {
      cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch (e) {
      console.error(`[warn] ${cfgPath} 解析失败,未改(${e.message})`);
      return;
    }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
  cfg.hooks = cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks) ? cfg.hooks : {};
  cfg.hooks.enabled = true;
  const events = cfg.hooks.events && typeof cfg.hooks.events === 'object' && !Array.isArray(cfg.hooks.events) ? cfg.hooks.events : {};
  cfg.hooks.events = events;
  for (const key of Object.keys(events)) {
    if (Array.isArray(events[key])) events[key] = dropHookGroups(events[key], isOurZcodeHook);
  }
  const push = (name, group) => { events[name] = [...(Array.isArray(events[name]) ? events[name] : []), group]; };
  // 阶段二(2026-12-04):钩子计划数据迁 hosts/zcode.mjs(zcodeSpec.hookPlan),本函数退化为
  // config 读写壳+计划消费引擎。连续同事件且同 groupKey 的计划项聚合为一组(组内钩序=计划序),
  // 无 groupKey 的项各成一组——还原原「UserPromptSubmit 一组双钩子」的产物形态,产物零 diff。
  let grouped = [];
  for (const g of zcodeSpec.hookPlan({ moduleDir: here })) {
    const last = grouped[grouped.length - 1];
    if (g.groupKey && last && last.event === g.event && last.groupKey === g.groupKey) last.procs.push(zcodeProcess(path.join(here, g.script), g.timeoutMs, g.statusMessage, g.extraArgs, relay));
    else grouped.push({ event: g.event, groupKey: g.groupKey || null, matcher: g.matcher, procs: [zcodeProcess(path.join(here, g.script), g.timeoutMs, g.statusMessage, g.extraArgs, relay)] });
  }
  for (const g of grouped) {
    push(g.event, g.matcher ? { matcher: g.matcher, hooks: g.procs } : { hooks: g.procs });
  }
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
  ok(`[user] ZCode 用户级钩子已写入 ${cfgPath}(绝对路径直指本模块)`);
}

// 虚拟供应商清单逻辑已抽到 virtualProvider.mjs(与 snapshot-refresh 的自动同步共用同一实现)
import { mirroredModelUnion, virtualProviderStaleness, ensureVirtualProviderEntry, normalizeAutoProtocol, resolveZcodeV2Dir } from './virtualProvider.mjs';
import { syncCodexCatalog } from './codexPool.mjs'; // Codex 模型目录(2026-12-16 独立池退役:catalog 由共享快照生成)
export { mirroredModelUnion, virtualProviderStaleness, ensureVirtualProviderEntry };
// HostSpec 注册表(阶段二,2026-12-04):四端钩子计划/转发器清单/最小钩子数的真源迁 hosts/,
// init 的 rewrite 引擎与 hooksStatus/uninit/deploySync 经原导出名继续零改动消费。
// ROUTING_HOST_IDS=auto 路由支持方(主力模型分表的 host 白名单,2026-12-12),单源自注册表不镜像。
import { HOSTS, ROUTING_HOST_IDS } from './hosts/index.mjs';
import { rewritePlanHost, writeBridge, ensureHostMcp } from './hostInstall.mjs';
// 品牌优先序校验单源(2026-12-12 --brand-priority):与 modelRoutingScaffold 字面量同集合,
// 跨侧一致性由 test/routing/modelRoute.test.mjs S7-N1 源码正则守卫。
import { DEFAULT_BRAND_PRIORITY } from './modelRoute.mjs';
const zcodeSpec = HOSTS.zcode;
// AGENTS.md 剥离/指引段纯函数单源(2026-12-04 单仓退订清理;2026-12-13 增 applyGuidance):
// 与 uninit 同一实现,剥被移除 root 的注入段;guidance 写入与剥除同仓单源。
import { stripAgentsFile, applyGuidance } from './agentsSections.mjs';

/** 用户级转发器文件名单一来源(2026-11-10 纪律段第 10 条):uninit 的清理清单与 deploySync 的
 *  hooks 同步门禁都从这里取,禁止在 uninit 手抄。增删/改名 rewrite*UserHooks 里的转发器时,
 *  先来这里登记再写安装——漏登记会被 deploySync 拦下(安装⊆登记、卸载≡登记)。
 *  CURRENT=现装文件名;LEGACY=历史版本装过、卸载/清理仍要扫的文件名。
 *  阶段二(2026-12-04):登记数据迁各宿主 HostSpec.forwarders(hosts/*.mjs),本导出从 HostSpec 派生,
 *  形状/键序与原表一致,uninit/deploySync/hooksStatus 零改动消费。zcode/trae 无转发器(空表)。 */
export const USER_FORWARDER_FILES = {
  cursor: HOSTS.cursor.forwarders,
  qoder: HOSTS.qoder.forwarders,
  pi: HOSTS.pi.forwarders,
  opencode: HOSTS.opencode.forwarders,
};

/**
 * Cursor 用户级接线:~/.cursor/hooks.json + ~/.cursor/hooks/ 转发器(Cursor 自己的用户级初始化也用这个目录)。
 * sessionStart/beforeSubmitPrompt 保留转发器(stdout 契约)。preToolUse 的 Read 与 Grep、postToolUse 的提交保鲜各用字面 matcher。
 */
export function rewriteCursorUserHooks({ home = os.homedir() } = {}) {
  // 阶段二(2026-12-04):钩子计划迁 hosts/cursor.mjs(HostSpec.hookPlan+failureNudge);本函数保留:
  // ①转发器文件生成(源生成函数族 cursor*Source 不动,由计划 fwdGen 分派)
  // ②hooks.json 读写壳 ③写入引擎。写入产物与收编前逐字节一致(验收=重跑后 hooks.json 零 diff)。
  const cursorSpec = HOSTS.cursor;
  const plan = cursorSpec.hookPlan({ hooksDir: null });
  const fwdGen = {
    'warm-code-index.mjs': cursorForwarderSource,
    'prompt-guard.mjs': cursorPromptGuardSource,
    'read-guard.mjs': cursorReadGuardSource,
    'read-nudge.mjs': cursorReadNudgeSource,
    'commit-refresh.mjs': cursorCommitRefreshSource,
    'agent-usage.mjs': cursorAgentUsageSource,
    'memorix-hook-cursor.mjs': cursorMemorixHookSource,
    'cursor-turn-close.mjs': cursorTurnCloseSource,
    'cursor-compact.mjs': cursorCompactSource,
  };
  const hooksDir = path.join(home, '.cursor', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  for (const f of cursorSpec.forwarders.current) {
    const gen = fwdGen[f];
    if (!gen) throw new Error(`cursor HostSpec 转发器缺源生成函数: ${f}`);
    fs.writeFileSync(path.join(hooksDir, f), gen(hooksDir));
  }
  for (const old of USER_FORWARDER_FILES.cursor.legacy) {
    try { fs.rmSync(path.join(hooksDir, old), { force: true }); } catch { /* 旧转发器 */ }
  }
  const cfgPath = path.join(home, '.cursor', 'hooks.json');
  let cfg = { version: 1, hooks: {} };
  if (fs.existsSync(cfgPath)) {
    try {
      cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch (e) {
      console.error(`[warn] ${cfgPath} 解析失败,未改(${e.message})`);
      return;
    }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = { version: 1, hooks: {} };
  if (cfg.version == null) cfg.version = 1;
  if (!cfg.hooks || typeof cfg.hooks !== 'object' || Array.isArray(cfg.hooks)) cfg.hooks = {};
  for (const key of Object.keys(cfg.hooks)) {
    if (!Array.isArray(cfg.hooks[key])) continue;
    cfg.hooks[key] = cfg.hooks[key].filter(h => !isCodeIndexHookRef(h?.command));
    if (!cfg.hooks[key].length) delete cfg.hooks[key];
  }
  const win = p => p.split(path.sep).join('/');
  // 写入引擎:cursor 形态=扁平 hook {command, matcher?, timeout}。
  // 计划项 timeoutSec='memorix' 表示取 memorixHookTimeoutMs 单源(注入15s/捕获8s,原 mxCmd 逻辑);
  // 其余为字面秒。写入语义区分:postToolUseFailure 之外用「前置」(原 ours/hook 展开序),memorix/stop/preCompact 用「追加」
  // (原 mxCmd/stop/preCompact 是 append 形态)——保持与原逐行写入完全相同的数组顺序。
  const FRONT_EVENTS = new Set(['sessionStart', 'beforeSubmitPrompt', 'preToolUse', 'beforeShellExecution', 'postToolUse', 'afterAgentResponse']);
  const hookOf = (g) => {
    const timeout = g.timeoutSec === 'memorix' ? cursorMemorixTimeoutSec(g.event) : g.timeoutSec;
    const command = g.script === 'memorix-hook-cursor.mjs' ? `node ${win(path.join(hooksDir, g.script))} --event=${g.event}` : `node ${win(path.join(hooksDir, g.script))}`;
    const h = { command, ...(g.matcher ? { matcher: g.matcher } : {}), timeout };
    return h;
  };
  // 前置组还原原序:原代码同事件多钩子是「一条表达式列全」([readHook, grepHook, ...rest]),即计划序=数组序;
  // 引擎按计划序收集该事件的 our 条目再一次性前插,避免逐条 unshift 造成倒序。memorix/stop/preCompact 原为
  // 追加(append)形态,保持 append。
  const frontGroups = new Map();
  for (const g of plan) {
    if (FRONT_EVENTS.has(g.event)) {
      if (!frontGroups.has(g.event)) frontGroups.set(g.event, []);
      frontGroups.get(g.event).push(hookOf(g));
    } else {
      const h = hookOf(g);
      cfg.hooks[g.event] = [...(cfg.hooks[g.event] || []), h];
    }
  }
  for (const [ev, hs] of frontGroups) cfg.hooks[ev] = [...hs, ...(cfg.hooks[ev] || [])];
  // postToolUseFailure(failureNudge 专用,追加形态——原 failHook 是 unshift 前插,保持一致)
  const fn = cursorSpec.failureNudge;
  const fh = { command: `node ${win(path.join(hooksDir, fn.script))}`, timeout: fn.timeoutSec };
  cfg.hooks[fn.event] = [fh, ...(cfg.hooks[fn.event] || [])];
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
  ok(`[user] Cursor 用户级钩子已写入 ${cfgPath}`);
}

/**
 * Qoder 用户级接线:~/.qoder-cn/settings.json(2026-12-04 裁定:只支持国内版)+ 同目录 hooks/ 转发器。
 * SDK 按 user → project → local 顺序合并 settings,同形状。
 */
export function rewriteQoderUserHooks({ home = os.homedir() } = {}) {
  // 阶段二(2026-12-04):钩子计划与转发器登记迁 hosts/qoder.mjs(HostSpec);本函数保留:
  // ①转发器文件生成(源生成函数族 qoder*Source 不动,由计划 fwdKind/fwdArgs 驱动)
  // ②settings.json 读写壳 ③prepend 引擎(计划序即原 prepend 调用序,逐条 prepend 还原线上顺序)。
  // 写入产物与收编前逐字节一致(验收=重跑后 settings.json 零 diff)。
  const userDir = qoderUserDir(home);
  const hooksDir = path.join(userDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const qoderSpec = HOSTS.qoder;
  const plan = qoderSpec.hookPlan({ moduleDir: here });
  // 转发器文件生成:计划项按 fwdKind 分派到对应源生成函数;每文件只写一次(同文件多事件复用)
  const fwdWritten = new Set();
  for (const g of plan) {
    if (!g.forwarder || fwdWritten.has(g.forwarder)) continue;
    fwdWritten.add(g.forwarder);
    const a = g.fwdArgs || {};
    switch (g.fwdKind) {
      case 'wrap': fs.writeFileSync(path.join(hooksDir, g.forwarder), qoderWrapSource(hooksDir, a.scriptName, a.eventName, a.extraArgs || [])); break;
      case 'passthrough': fs.writeFileSync(path.join(hooksDir, g.forwarder), qoderPassthroughSource(hooksDir, a.scriptName)); break;
      case 'readguard': fs.writeFileSync(path.join(hooksDir, g.forwarder), qoderReadGuardSource(hooksDir)); break;
      case 'source': fs.writeFileSync(path.join(hooksDir, g.forwarder), qoderAgentUsageScanSource(hooksDir)); break;
      default: throw new Error(`qoder HostSpec 未知 fwdKind: ${g.fwdKind}`);
    }
  }
  for (const old of qoderSpec.forwarders.legacy) {
    try { fs.rmSync(path.join(hooksDir, old), { force: true }); } catch { /* 旧转发器 */ }
  }
  const settingsPath = path.join(userDir, 'settings.json');
  let cfg = { hooks: {} };
  if (fs.existsSync(settingsPath)) {
    try {
      cfg = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch (e) {
      console.error(`[warn] ${settingsPath} 解析失败,未改(${e.message})`);
      return;
    }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
  const hooks = cfg.hooks && typeof cfg.hooks === 'object' && !Array.isArray(cfg.hooks) ? cfg.hooks : {};
  cfg.hooks = hooks;
  for (const key of Object.keys(hooks)) {
    if (Array.isArray(hooks[key])) hooks[key] = dropHookGroups(hooks[key], (h) => isCodeIndexHookRef(h?.command));
  }
  const prepend = (name, group) => { hooks[name] = [group, ...(Array.isArray(hooks[name]) ? hooks[name] : [])]; };
  const fwd = f => path.join(hooksDir, f).split(path.sep).join('/');
  // PostToolUseFailure 的 read-nudge 命令带事件名后缀(argv[2] 覆盖事件名),由计划的 fwdArgsPostfix 表达
  for (const g of plan) {
    const cmdFile = g.forwarder || g.script;
    const cmdStr = fwd(cmdFile) + (g.fwdArgs?.fwdArgsPostfix ? ' ' + g.fwdArgs.fwdArgsPostfix : '');
    prepend(g.event, g.matcher ? { matcher: g.matcher, hooks: [qoderCmd(cmdStr, g.timeoutSec, g.statusMessage)] }
      : { hooks: [qoderCmd(cmdStr, g.timeoutSec, g.statusMessage)] });
  }
  fs.writeFileSync(settingsPath, JSON.stringify(cfg, null, 2) + '\n');
  ok(`[user] Qoder 用户级钩子已写入 ${settingsPath}`);
}

/** TRAE 用户级 hooks 写入计划(单一真源):hooksStatus 的灯色判定与 deploySync 的一致性门禁都消费此表。
 *  顺序即线上顺序;matcher 用字面工具名分条,避开企业版 invalid_matcher 编译失败拒载整份配置的风险。
 *  阶段二(2026-12-04):计划数据迁 hosts/trae.mjs(HostSpec.hookPlan),本函数保持原签名原输出委托转发。 */
export function traeHookPlan({ moduleDir = here } = {}) {
  return HOSTS.trae.hookPlan({ moduleDir });
}

/** TRAE 用户级接线:~/.trae-cn/hooks.json(Claude 原生格式);node 直启,不经转发器/hook-relay(2026-11-27 用户裁定)。
 *  幂等:先摘除本模块旧条目,再把 traeHookPlan 原序置前;重跑不变、他牌条目保留。 */
export function rewriteTraeUserHooks({ home = os.homedir() } = {}) {
  const cfgPath = path.join(home, '.trae-cn', 'hooks.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  let cfg = { version: 1, hooks: {} };
  if (fs.existsSync(cfgPath)) {
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); }
    catch (e) { console.error(`[warn] ${cfgPath} 解析失败,未改(${e.message})`); return; }
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = { version: 1, hooks: {} };
  if (cfg.version == null) cfg.version = 1;
  if (!cfg.hooks || typeof cfg.hooks !== 'object' || Array.isArray(cfg.hooks)) cfg.hooks = {};
  for (const key of Object.keys(cfg.hooks)) {
    if (Array.isArray(cfg.hooks[key])) {
      cfg.hooks[key] = dropHookGroups(cfg.hooks[key], (h) => isCodeIndexHookRef(h?.command));
      if (!cfg.hooks[key].length) delete cfg.hooks[key];
    }
  }
  const plan = traeHookPlan();
  for (const event of new Set(plan.map((g) => g.event))) {
    const ours = plan.filter((g) => g.event === event).map(({ event: _event, ...g }) => g);
    cfg.hooks[event] = [...ours, ...(Array.isArray(cfg.hooks[event]) ? cfg.hooks[event] : [])];
  }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
  ok(`[user] TRAE 用户级钩子已写入 ${cfgPath}`);
}

/** AGENTS.md 检索纪律条目(纪律段的事实来源;init 与 deploySync 共用)。
 *  rel=本模块相对目标仓的路径;dataRel=data 相对路径;packed=安装形态(客户端);
 *  toolDir=安装形态的工具目录绝对路径(缺省=本模块目录,测试可注入)。
 *  2026-12-05 方案 A:安装态一律用 `node "<工具目录>/xxx.mjs"` 绝对路径——
 *  本包从未提供 `bin` 入口(包名 tokensaver-deploy 且无 bin 字段),`npx tokensaver` 会去
 *  公共 registry 拉到同名占位包后报 "could not determine executable to run",agent 只能退回
 *  开发副本、把账记进另一份 data(线上实测省耗统计分裂)。绝对路径与钩子现有的写法一致,
 *  零 PATH 依赖。 */
export function disciplineItems({ rel, dataRel, packed = false, toolDir = null }) {
  const dir = packed ? String(toolDir || here).split(path.sep).join('/') : '';
  const packedRun = (name, args = '') => `node "${dir}/${name}"${args ? ' ' + args : ''}`;
  const searchCmd = packed
    ? packedRun('search.mjs', '<中英文关键词> --k 5')
    : 'cd ' + rel + ' && node search.mjs <中英文关键词> --k 5';
  const statusCmd = packed ? packedRun('status.mjs') : 'node ' + rel + '/status.mjs';
  const autoCmd = packed ? packedRun('auto.mjs') : 'cd ' + rel + ' && node auto.mjs';
  const rebuildCmd = packed
    ? packedRun('build.mjs') + ' && ' + packedRun('embed.mjs')
    : 'cd ' + rel + ' && node build.mjs && node embed.mjs';
  const embedCmd = packed ? packedRun('embed.mjs') : 'node embed.mjs';
  const annotationCmd = packed ? packedRun('annotationCheck.mjs') : 'cd ' + rel + ' && node annotationCheck.mjs';
  const pathHint = packed
    ? '命令在任意目录可用(工具目录绝对路径 `node ...`),不要 cd 进安装目录的 node_modules;写路径用正斜杠加引号'
    : '派单/命令里的路径必须用正斜杠+引号(`cd "' + rel + '"`):git bash 下不带引号的反斜杠路径会被转义吞掉';
  const toolLabel = packed ? `node "${dir}/search.mjs"` : rel;
  const P = (n, t) => n + '. ' + t;
  const items = [
    P(1, '**全局背景**:先读 `' + dataRel + '/CODE_MAP.md`(架构速查模板,随使用逐步充实;或自行维护项目架构说明)'),
    P(2, '**无条件先走索引**:定位/阅读/修改代码前先执行至少一次 `' + searchCmd + '`(默认混合检索,**不要加 --rerank**,精排要加载 reranker 会拖慢会话)。即使已有 file:行号也先检索核对;Grep 作补充。确需精排时再手动加 `--rerank`'),
    P(3, '按返回的 `file:起-止行` 用 Read 精读目标区间(offset/limit);定位阶段禁止未检索就整文件通读 300 行以上的大文件。Cursor/ZCode/Qoder 下超上限的全量 Read 与 Bash 里 cat 整读大文件都会被钩子拦下:三端的全量 Read 都默认改写为语义最相关区间(按提问选段),选不出区间才拒绝(拒绝信息自带检索/区间读/grep 替代方案);改走检索+区间读;同一目标 5 分钟内重试一次即放行。**修改类任务改动完成后,对所涉及文件做一次较大范围复查**(捕捉跨中间件/跨函数的副作用)'),
    P(4, pathHint),
    P(5, '**模型状态提示(整句照抄,禁止截短)**:每轮 UserPromptSubmit 会注入一句以 `⚙ ` 开头的状态句——**注入的第一字符就是 ⚙,前面没有任何前缀文字**(2026-11-28 起早前缀已取消,不要在 ⚙ 前补任何字);轮内工具执行后可能再注入更新的一条(句首已是【本轮:…】,数字也已结算)。句首【】段按注入相位区分:**【上轮:模型名】**(UserPromptSubmit/会话开始注入——本轮请求尚未发出,取该会话最近完成轮实际服务的模型)与**【本轮:模型名】**(轮内工具后的注入——本轮实际路由到的真实模型);查无记录时该段省略。把 ⚙ 开头的**整句**原样附在每次回复末尾——从 ⚙ 一直到句末,包括句首【】段与"今日累计节约 … tokens，总计节约 … tokens"两段,一个字都不能省;只抄前半句、截掉数字段、或沿用前几轮数字都算违规。**以最新注入的那一条为准**,会话开始时注入的那句仅作首轮兜底。该句只含:句首【上轮/本轮:模型名】、是否启动成功、嵌入/精排/决策模型名、失败时的最可能原因,或成功时今日累计/总计两个 tokens 数(总计为全历史日求和)。不要加长、不要改写、不要拼接不同轮次的片段;没有这句输出时不得虚构'),
    P(6, '**知识沉淀**:完成某文件的深挖/修复/排查后,若 `' + dataRel + '/known-annotations.json` 无该文件条目,追加一条(格式:`"项目名/相对路径": "一句话职责+关键机制"`,≤50 字);仅真实读码理解后写入,禁止批量生成;写后必跑 `' + annotationCmd + '` 体检——键必须命中索引路径(死链在 details.mjs 里永不显示,先改键名或删条),文本 ≤50 字,JSON 保持合法'),
    P(7, '**提交后保鲜**:执行 `git commit` 后,运行 `' + autoCmd + '`(HEAD 没变秒级跳过;有变更时 build 内联约 10s+嵌入转后台)——有 PostToolUse hook 的环境已自动做,重复触发零成本'),
    P(8, '索引保鲜由会话 hook 自动判定(git 仓库按 HEAD,非 git 目录 24h 回退;嵌入路径或模型变更则重嵌)。手动重建:`' + rebuildCmd + '`。向量过期或切换嵌入模型时运行 `' + embedCmd + '`(只更新当前路径 data/vectors;维度不一致或 `--force` 时该目录全量),完成后以 `' + statusCmd + '` 验证。所选嵌入路径(init --model-in ollama|local)拉起失败时检索降级 bm25;显式 `--mode bm25` 可主动选用'),
    P(9, '**文档英文**:`README.md` 与 code-index 的 `部署使用说明.txt` 在中文正文后各有一段英文译文。修改时保留英文段,并按改过的中文改对应英文。禁止删掉英文只留中文。'),
    P(10, '**部署产物同步**:改了 `init.mjs` 的纪律段/输出纪律段/hooks、`output-diet.md` 等部署模板或 AGENTS.md 段规则后,先让测试全绿,再运行 `' + (packed ? packedRun('deploySync.mjs') : 'cd ' + rel + ' && node deploySync.mjs') + '` 校验一致性;不一致就重新运行 `' + (packed ? packedRun('init.mjs') : 'node init.mjs') + '` 全盘部署(幂等,会重写 hooks 与各仓 AGENTS.md),再跑门禁确认。门禁未过不得声称部署已与代码库一致。**增删/改名用户级 hooks 转发器时,必须同步 `init.mjs` 与 `uninit.mjs` 两处部署/清理逻辑**:先登记 `init.mjs` 的 `USER_FORWARDER_FILES` 单源清单(uninit 清理与 deploySync 门禁都从这里取),漏登记会被 deploySync 拦下(安装⊆登记、卸载≡登记,卸载残留/手抄漂移都算不过)'),
    P(11, '**实验数据保护**:`agent_reports/`(A/B 实验结果 ab-logs 等,2026-11-07 自 data/ab 迁入、2026-11-11 自 test/ab/result 迁入;2026-11-14 用户定:全部本地资产不入 git)等实验目录里是唯一的原始证据,删了不可再生且**无版本控制兜底**(git 里已取消追踪):禁止 `git clean -x/-X`、`rm -rf agent_reports` 这类顺手清理;要重跑实验就直接覆盖写(`prepare` 只清任务工作目录),确需清理先征得用户同意'),
    P(12, '**缺陷文档回写**:按缺陷文档(如 `agent_reports/failures.md`)修完 bug 后,必须回写该文档——逐条标注已修/未修与修复位置,并把该文档标记为「已处理」;同一份文档不得再作为待修清单二次下发,重复下发时先核对文档内的已修标记,只处理仍未修的条目'),
    P(13, '**修复复盘自更新**:按缺陷文档修完 bug 后,除回写缺陷文档(第 12 条)与归档修复日志(第 14 条)外,还须复盘本轮踩到的问题(缺陷可能已在工作区修过/断言空跑/守卫没进门禁链/文档行号漂移/范围外的坑等),把可互鉴的教训写成「触发条件→下次先做什么」追加进本仓 `bugfix-sop.md` 的「注意事项」(定位顺序:仓根目录,无则 `tools/`;只增不删,失效条目标【已废】),并在同文件「复盘流水」追加本轮小结——小结必须写「本轮用上了哪几条既有 N」,至少一条真实复用。开工前先读该文件,避免重复犯同样的错;两处均无该文件时,首次修复时按「作业规程 / 注意事项 / 复盘流水」三段骨架创建(铺在仓根目录)。`bugfix-sop.md` 是可演进的作业细则,本纪律段是它的索引与强制入口'),
    P(14, '**修复日志归档**:每次 bug 修复**轮次**收尾时,在本仓 `agent_reports/fix-logs/`(无则创建)落一份当轮修复日志,文件名 `fix-<YYYYMMDD>-<主题>.md`,内容至少五段:①输入文档与条目数 ②已修清单(file:行 + 验证方式) ③留待清单与理由 ④门禁/回归结果 ⑤关联指针(台账 id、缺陷文档回执位置、`bugfix-sop.md` 复盘条目)。复盘流水的当轮条目回链该日志;日志属本地资产(`agent_reports/` 已 ignore),不 commit。跨会话追溯路径:缺陷文档回执(第 12 条)→ 修复日志(本条)→ SOP 复盘(第 13 条)三层互链'),
    P(15, '**测试脚本组织**(按仓适用:按被测域分目录是 TokenSaver 路由栈的现状;测试平铺的仓(如 TSServer)按该仓现状落位,勿迁移目录):test/ 按被测域分目录——`routing/`(模型路由与成本)/`decision/`(判定与代签)/`hooks/`(钩子与端上守卫)/`tray/`(托盘客户端接入面);全局基建套件放 test/ 根,实弹评测工具进 `test/scripts/`,历史 work 档案进 `test/archive/`;新增测试脚本必须落在对应域目录,并同步 `test/readme.md` 登记与 code-index/package.json 门禁链——链外测试等于没有守卫'),
    P(16, '**删除文件必须经用户明确同意**(2026-11-26 用户立规,因误 `rm -rf tray/release3/` 整目录):删除、清空、覆盖任何非本轮自己新建的文件或目录,都要先征得同意——包括「看起来是可再生的构建产物/缓存/临时输出」。「可再生」是用户才能下的判断,不是 agent 的免责理由;构建产物里可能含历史 blockmap、未入库的验证证据等不可追回内容。清理前至少先 `ls -R` 列全并说明将删什么、为什么、影响面,等明确同意再动手。**安全例外(可不问,但仍须最小化)**:仅限本轮自己刚生成、且路径可精确断定的单个临时文件(如自己写的 `*.mjs` 探针、探针产出的 `*.log`);含用户资产、仓库文件、`agent_reports/`、`data/`、release/ 目录一律不适用例外。删除受保护资产另见第 11 条(实验数据禁止顺手清理)'),
    P(17, '**动态模型路由(auto 档)的基本要求**(2026-11-28 用户定档):①auto 档虚拟模型配置须能**写入工具内的自定义模型清单**,再由本地代理透传实现「难度定档 → 换模型」的路由;②各 agent 按**各自模型清单快照独立隔离**,互不混池;③**内置模型不支持路由**(只有自定义模型清单里的条目可路由);④**协议按 auto 档初次调用时的入站协议锁定**,该激活段内不进行跨协议路由(跨协议桥接仅显式模型保留)。**准入判据**:工具的模型清单本地可读可写、且能经本地代理透传 ⇒ 做 auto 档虚拟模型的自动配置导入;取不到模型清单或无法透传 ⇒ **不做导入**,其 auto 档状态灯恒灰(不支持)。当前支持方为 ZCode、Qoder、Codex、Pi、OpenCode;Cursor、TRAE、Claude Code 不支持,只保留输入端节约/记账与 memorix 跨会话记忆。**Codex(2026-12-16 独立池退役)**:不再有自维护的 data/routing/codex-pool.json,Codex 与其它 auto 宿主共用共享模型清单,只调度 openai-responses 协议池;auto 入口=config.toml 追加 [model_providers.tokensaver](不动官方 openai provider 与顶层默认模型,切回官方内置零配置);模型下拉由代理端点 /apps/codex/models 供数(catalog 由共享快照按 responses 协议生成;Codex 自定义 provider 无 model_catalog_url 时下拉回落 OpenAI 模型)。Claude Code 判不支持:全局唯一的 ANTHROPIC_BASE_URL 改指代理会挤掉官方内置模型,做不到随时切回'),
  ];
  return items;
}

/** AGENTS.md 检索纪律段(纯函数,供 init 与 deploySync 共用;内容即部署产物的事实来源)。 */
export function disciplineBlock({ rel, dataRel, packed = false, toolDir = null }) {
  const MARK_V2 = '<!-- code-index:v2 -->';
  const dir = packed ? String(toolDir || here).split(path.sep).join('/') : '';
  const toolLabel = packed ? `node "${dir}/search.mjs"` : rel;
  const items = disciplineItems({ rel, dataRel, packed, toolDir });
  const snippet = `\n${MARK_V2}\n## 代码检索纪律(节约 token)\n\n本项目已部署本地语义索引(工具在 \`${toolLabel}\`,项目资产在 \`${dataRel}\`):\n\n${items.join('\n\n')}\n`;
  return snippet.trim() + '\n';
}

if (directRun) {
let currentStep = 'parse-args';
try {
// 20261128 修:interactive 收集的 hooks 必须汇入本段——旧代码重新 parseInitArgs(args) 取 hooks,
// 交互问答结果被丢弃(用户答 all 只接了当前宿主)。parsedArgs 已提升为模块级(第一段收集后),
// CLI 显式 --hooks 优先,无显式时用交互收集值;纯参数运行两者同值,行为不变。
const hookArg = parsedArgs.interactive ? (parseInitArgs(args).hooks || parsedArgs.hooks) : parseInitArgs(args).hooks;
const hookTools = resolveHookTargets(hookArg);
{
  const detected = detectAgent();
  if (hookArg === 'detected') {
    if (hookTools.length) ok(`hooks = ${hookTools.join(',')} (检测到已安装的 agent,只接这些;未装的后续用面板修复按钮补接)`);
    else ok('未检测到已安装的 agent,本次不接钩子;装了后用面板修复按钮接线');
  } else if (hookArg) ok(`hooks = ${hookTools.join(',')} (--hooks)`);
  else if (detected) ok(`检测到当前为 ${detected},只接线该工具 hooks(其余可用 --hooks all 或 --hooks <名>)`);
  else ok(`未识别当前 agent,接线 ${HOOK_TOOLS.join('/')}(可用 --hooks 指定)`);
}
log(`\n[4/5]+[5/5] 对每个 git 仓库 root 接线会话 hook + AGENTS.md 检索纪律`);

/** 给一个 git 仓库根清理旧工作区钩子、刷新 AGENTS.md(钩子本体在用户级,只在循环后装一次) */
function wireRepo(root) {
  if (hookTools.includes('zcode')) cleanZcodeWorkspaceHooks(root);
  if (hookTools.includes('cursor')) cleanCursorWorkspaceHooks(root);
  if (hookTools.includes('qoder')) cleanQoderWorkspaceHooks(root);
  wireAgents(root);
  ensureBugfixSop(root);
}

/** 缺陷修复作业规程(bugfix-sop.md):纪律段第 13 条指定的复盘落点。
 *  只在缺失时铺骨架骨架(三段:作业规程/注意事项/复盘流水),**已存在绝不覆盖**——里面是各仓自己累积的经验。 */
function ensureBugfixSop(root) {
  const p = path.join(root, 'bugfix-sop.md');
  if (fs.existsSync(p)) return;
  // 2026-11-11:允许收进 tools/(本工具仓即此布局);tools/ 已有就绝不重铺,防根目录出现第二份骨架
  if (fs.existsSync(path.join(root, 'tools', 'bugfix-sop.md'))) return;
  fs.writeFileSync(p, `# 缺陷文档修复 · 作业规程与复盘

> 本文件由 code-index init 铺骨架(纪律段第 13 条指定);内容由 agent 在每次「按缺陷文档修完 bug」后复盘追加。
> 三段结构:一、作业规程(固定步骤) 二、注意事项(累积,每条写成「触发条件 → 下次先做什么」) 三、复盘流水(按日期追加)。
> 分工:缺陷文档**本身**由纪律段第 12 条负责回写;本文件只管「我该怎么干」。

## 一、作业规程

0. 划范围:只做文档里的 Bug;文档没提的问题即使是真 bug 也不擅自修,发现了只报告。
1. 定位:先走 code-index 检索核对文档给的 file:行号(行号会漂移,以检索结果为准)。
2. 判状态:先 git diff 看工作区(缺陷可能已修过只是没提交),再在 HEAD 版本上复现确认缺陷真的存在;已修则转为「补回归守卫 + 回写文档」。
3. 改:按根因改,不顺手改坏别处;范围外的坑记录不改。
4. 验:断言在缺陷代码上确实失败、在修复代码上确实通过(防空跑);全量门禁绿;校验类逻辑另扫假阴性。
5. 守卫入链:回归断言必须挂在 npm test 门禁链上,链外的测试等于没有守卫。
6. 回写缺陷文档:逐条标状态 + 顶部标「已处理」+ 配套台账置 fixed。
7. 复盘回写本文件:新教训进「注意事项」,本轮小结进「复盘流水」;小结必须写「本轮用上了哪几条既有 N」(至少一条真实复用)。
8. 归档修复日志:当轮收尾在本仓 \`agent_reports/fix-logs/\` 落 \`fix-<YYYYMMDD>-<主题>.md\`(输入/已修/留待/门禁/关联指针五段),复盘条目回链它。

## 二、注意事项

(暂无。每轮修复后按「触发条件 → 下次先做什么」追加。只增不删:失效条目标题改 \`**Nn【已废】原标题**\`,正文与原因保留供考古。)

## 三、复盘流水

(暂无。每轮修复后追加一条:本轮范围 / 新踩的坑 / 更新到第几条注意事项 / 本轮用上了哪几条既有 N。)
`, 'utf8');
  ok(`[${path.basename(root)}] bugfix-sop.md 作业规程骨架已铺(纪律段第 13 条的复盘落点)`);
}

// 非 git root 也接线 AGENTS.md/bugfix-sop(检索纪律与 git 无关,2026-11-18 用户审查指出旧「非git只索引不接线」不合理);
// git 门只 gate .gitignore。索引保鲜对非 git 走 mtime/24h 回退(auto.mjs),commit-refresh 自 gate 于 git commit 文本。
function wireRootsList(roots, repoRoot) {
  for (const r of roots) {
    const isGit = fs.existsSync(path.join(r, '.git'));
    wireRepo(r);
    if (!isGit) { console.error(`  [note] ${r} 非 git 仓库:AGENTS.md 已接线,保鲜走 mtime/24h 回退,不写 .gitignore`); continue; }
    const giEntries = r === repoRoot
      ? gitignoreEntries({ packed: PACKED_INSTALL, repoRoot, moduleDir: here, dataDir: DATA_DIR })
      : [...EDITOR_IGNORE];
    ensureGitignore(r, giEntries);
  }
}
// 宿主仓库 + config 实际生效的每个 root(去重)
currentStep = 'wire-repos(接线各仓库 hooks + AGENTS.md)';
const effRoots = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'code-index.config.json'), 'utf8')).roots || []; }
  catch { return []; }
})();
// N82 守卫(20261120 用户裁定修)+ packed EPERM 修(20261120 测试机 Program Files 安装实证):
// 工具仓自身是否自动并入接线名单由 shouldAutoWireRepoRoot(顶层纯函数)判定:
//   packed ⇒ repoRoot 回退锚=安装目录(非代码仓;只读安装位置写 AGENTS.md/.zcode 会 EPERM abort 整个 init);
//   alien DATA_DIR+真 git 仓 ⇒ 防临时数据直跑真仓 init 污染真仓 AGENTS.md(N82)。
// 两种情况都只接显式 roots(用户登记的代码目录);不自动并入时高声 warn。
const n82DefaultDataDir = resolveLayout({ moduleDir: here, cwd: process.cwd(), env: {} }).dataDir;
const n82Alien = path.resolve(DATA_DIR) !== path.resolve(n82DefaultDataDir) && !!findGitRoot(here);
const autoWireRepo = shouldAutoWireRepoRoot({ packed: PACKED_INSTALL, alienDataDir: n82Alien });
let wireRoots = [...new Set([...(autoWireRepo ? [repoRoot] : []), ...effRoots.map(r => path.resolve(r))])];
if (!autoWireRepo) {
  console.error(`[warn] 不自动接线工具仓/安装目录自身(${PACKED_INSTALL ? 'packed 部署:安装目录非代码仓,只读安装位置会 EPERM' : `N82 守卫:DATA_DIR(${DATA_DIR})非默认落点(${n82DefaultDataDir})且模块在 git 仓内`});显式 roots 不受影响`);
}
wireRootsList(wireRoots, repoRoot);

// 钩子本体统一装在用户级:所有工作区共享一份,绝对路径直指本模块,不依赖各仓的 workspace 信任审批
currentStep = 'user-hooks(用户级钩子接线)';
log(`\n[user] 用户级钩子接线(${hookTools.join(', ')})`);
// auto 动态路由协议(2026-11-29):播种/刷新两端虚拟条目统一按「--auto-protocol 显式值 > config 已有值 > 默认 anthropic」
// 取协议;条目协议标签即客户端发报文的协议(auto 档同协议锁的入站侧来源)。
// 作用域说明:本段在第二个 if(directRun) 块内,「[1/5] 生成配置」段的 configPath/autoProtocolArg 互不可见,
// 故直接以 DATA_DIR 拼路径读 config(parsedArgs 在模块顶层,两块都可见)。
const readConfigAutoProtocol = () => {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'code-index.config.json'), 'utf8')).autoProtocol; } catch { return null; }
};
const resolvedAutoProtocol = normalizeAutoProtocol(parsedArgs.autoProtocol) || normalizeAutoProtocol(readConfigAutoProtocol()) || 'anthropic';
if (hookTools.includes('zcode')) {
  currentStep = 'zcode-virtual-entry(ZCode auto 档播种)';
  // relay 已退役(2026-11-26):默认 relayExe=null 走 node 直启,不传 rebuildRelay——
  // 传了也不会编(rebuildRelay 只在 relayExe==='auto' 分支被消费),留着会误导读者以为还在用中继。
  rewriteZcodeUserHooks({});
  // autoName 不传(2026-11-07 定影语义):现有 auto 系名原样保持,改名权只在会话开启钩子
  const vp = ensureVirtualProviderEntry({ autoProtocol: resolvedAutoProtocol });
  // 播种/同步时函数内已打过日志,这里只补"无事发生"的说明,避免重复两行
  if (!vp.seeded && !vp.refreshed) console.log(`  [note] 虚拟供应商 tokenSaverModel:${vp.note}`);
}
if (hookTools.includes('qoder')) {
  currentStep = 'qoder-virtual-entry(Qoder auto 档播种)';
  // Qoder 接入(2026-11-02 用户实测:自定义模型可写用户级 settings.json):播种 tokensaver-auto
  // 虚拟条目(单 auto 档,同 ZCode 策略);快照/清单同步由 snapshot-refresh 双端共用。
  // 双端隔离(2026-11-04 用户定档):Qoder 走宿主专属前缀 /apps/qoder——代理按前缀判宿主,
  // 各宿主只在快照中带自己 host 标签的供应商里路由,auto 不再混入另一端配置的模型。
  const vq = ensureVirtualProviderEntry({ qoder: true, providerId: 'tokensaver-auto', baseUrl: `http://127.0.0.1:${PROXY_PORT}/apps/qoder`, autoProtocol: resolvedAutoProtocol });
  if (!vq.seeded && !vq.refreshed) console.log(`  [note] Qoder 虚拟供应商 tokensaver-auto:${vq.note}`);
}
if (hookTools.includes('cursor')) rewriteCursorUserHooks();
if (hookTools.includes('qoder')) rewriteQoderUserHooks();
if (hookTools.includes('trae')) rewriteTraeUserHooks();
for (const id of ['claude-code', 'codex']) {
  if (!hookTools.includes(id)) continue;
  const rw = rewritePlanHost({ id, moduleDir: here, isOurs: isCodeIndexHookRef, home: os.homedir() });
  if (rw.ok) ok(`[user] ${HOSTS[id].label} 用户级钩子已写入 ${rw.file}`);
  else console.error(`  [warn] ${HOSTS[id].label}: ${rw.note}`);
  // Codex auto 路由(2026-12-15 B 案):钩子写完即播种 auto 入口(写 config.toml,与钩子同文件族)
  if (id === 'codex' && rw.ok) {
    const seed = HOSTS[id].routing.seedAuto({ home: os.homedir(), proxyPort: PROXY_PORT, writeFile: atomicWriteFileSync });
    if (seed.seeded || seed.refreshed) ok(`[user] ${HOSTS[id].label} 虚拟模型:${seed.note}`);
    else console.log(`  [note] ${HOSTS[id].label} 虚拟模型:${seed.note}`);
    // Codex 的 env_key 要求用户级环境变量非空(2026-12-15):入口属于本模块即确保占位密钥在位
    // (托盘修复按钮走 init --hooks codex,同样经此补齐;用户自定义同名供应商时不碰)。
    if (seed.active) {
      const key = ensureCodexProxyKey();
      if (key.ok && !key.already) ok(`[user] Codex 环境变量:${key.note}`);
      else if (key.ok) console.log(`  [note] Codex 环境变量:${key.note}`);
      else console.error(`  [warn] Codex 环境变量:${key.note}`);
    }
  }
}
for (const id of ['pi', 'opencode']) {
  if (!hookTools.includes(id)) continue;
  const br = writeBridge({ id, moduleDir: here, home: os.homedir() });
  if (!br.ok) {
    console.error(`  [warn] ${HOSTS[id].label}: ${br.note},跳过虚拟模型`);
    continue;
  }
  ok(`[user] ${HOSTS[id].label} 桥已写入 ${br.file}(${br.note})`);
  const seed = HOSTS[id].routing.seedAuto({ home: os.homedir(), proxyPort: PROXY_PORT, protocol: resolvedAutoProtocol, writeFile: atomicWriteFileSync });
  if (seed.seeded || seed.refreshed) ok(`[user] ${HOSTS[id].label} 虚拟模型:${seed.note}`);
  else console.log(`  [note] ${HOSTS[id].label} 虚拟模型:${seed.note}`);
}

currentStep = 'code-map(CODE_MAP 模板)';
log(`\n============ 初始化完成 ============`);// CODE_MAP 模板(项目资产,位于 data/;已存在则不动)
const codeMapPath = path.join(DATA_DIR, 'CODE_MAP.md');
if (!fs.existsSync(codeMapPath)) {
  fs.writeFileSync(codeMapPath, `# CODE_MAP —— 项目代码知识地图(由 agent 在深挖中持续维护)\n\n> 用法:先读本文获得全局背景 → node search.mjs 检索定位 → 按行区间精读。\n> 建议内容:项目架构图、核心链路、关键文件职责、已知问题速查。\n\n(模板生成于 ${new Date().toISOString().slice(0, 10)};请按项目实际逐步充实,knownAnnotations 同步沉淀)\n`);
  ok(`已生成 CODE_MAP 模板:${codeMapPath}(请逐步充实)`);
}
// 默认路由价格表(P2,2026-11-24):缺失才播种、已有不覆盖;auto 综合费率行与成本统计依赖它
const mpSeed = seedDefaultModelPrices();
if (mpSeed.seeded) ok(`已播种默认路由价格表:${mpSeed.file}(代表价,请按实际资费调整)`);
// Codex 模型目录(2026-12-16 独立池退役):catalog 改由共享快照按 responses 协议生成(codexPool.mjs)。
// 先确保快照在位(init 播种的虚拟条目要进快照),再由快照重生成 catalog。
try {
  const snapFile = path.join(DATA_DIR, 'routing', 'proxy-upstreams.json');
  if (!fs.existsSync(snapFile)) {
    const sr = spawnSync(process.execPath, [path.join(here, 'snapshot-refresh.mjs')], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (sr.status === 0) ok('路由快照已生成');
    else console.error(`  [warn] 路由快照刷新失败(rc=${sr.status}),Codex 目录与 auto 首次调用可能 502,下一轮会话钩子会自愈`);
  }
  const cat = syncCodexCatalog({ dataDir: DATA_DIR });
  if (cat.ok) ok(`Codex 模型目录已同步:${cat.file}(${cat.count} 条,含 auto)`);
  else console.log(`  [note] Codex 模型目录未生成:${cat.note}(需 data/routing/codex-catalog-template.json 与路由快照)`);
} catch (e) { console.error(`  [warn] Codex 模型目录同步失败:${e && e.message ? e.message : e}`); }
log(`提示:项目资产都在 ${DATA_DIR} 目录下——配置 code-index.config.json、知识地图 CODE_MAP.md、索引 chunks.jsonl/index.json/vectors/(向量)。Ollama/local 模型权重不随本目录复制。`);
// 结果框(2026-11-07 用户要求):顶部大字安装结果 + v2Dir 重要提示。
// ZCode 数据存储路径可在其设置里修改,迁移是复制不是移动——旧 ~/.zcode/v2 文件仍在但不再更新,
// 快照/auto 播种会读到陈旧数据。醒目告知用户改 v2Dir。
// roots 终态从盘上 config 读(本块与 roots 决策块是两个独立 directRun 作用域,变量不互通;
// config 在上一块已写盘,读盘即最终态)
const rootsEmptyNow = (() => {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'code-index.config.json'), 'utf8'));
    return !(Array.isArray(c.roots) && c.roots.length);
  } catch { return false; }
})();
printResultBox(null, { rootsEmpty: rootsEmptyNow });
} catch (e) {
  console.error(`\n[err] 安装中断于环节「${currentStep}」: ${e && e.message ? e.message : e}`);
  if (e && e.stack) console.error(e.stack.split('\n').slice(1, 4).join('\n'));
  printResultBox(currentStep);
  process.exit(1);
}
}

/** 安装结果框(成功=█ 块大字"安装成功";失败=✖ 大字"安装失败"+环节)。72 列等宽;
 *  中文按 2 列手工对齐(padEnd 按字符数算会在宽字符行溢出)。
 *  opts.rootsEmpty(2026-11-07 首装免 roots):成功框追加"配置项目目录"指引段。 */
function printResultBox(failedStep, opts = {}) {
  const W = '*'.repeat(72);
  const blank = '*' + ' '.repeat(70) + '*';
  if (failedStep) {
    console.error(W);
    console.error(blank);
    console.error('*   ✖✖✖  安 装 失 败  ✖✖✖' + ' '.repeat(47) + '*');
    console.error(('*   失败环节: ' + String(failedStep).slice(0, 40)).padEnd(71, ' ') + '*');
    console.error(blank);
    console.error(W);
    console.error('*   排查后重跑 node init.mjs(幂等);仍失败请把上方 [err] 反馈维护者' + ' '.repeat(8) + '*');
    console.error(W);
  } else {
    log(W);
    log(blank);
    log('*   ███  安 装 成 功  ███   (dionfang/TokenSaver)' + ' '.repeat(22) + '*');
    log(blank);
    log(W);
    if (opts.rootsEmpty) {
      log('*  下一步(必做):roots 当前为空,索引尚未覆盖任何项目——请编辑' + ' '.repeat(9) + '*');
      log(('*  ' + DATA_DIR + path.sep + 'code-index.config.json').padEnd(71, ' ') + '*');
      log('*  的 "roots": [] 填入您的项目目录(可多个),例如:' + ' '.repeat(21) + '*');
      log('*    "roots": ["D:/HbuilderX-Project/my-app", "D:/work/shop"]' + ' '.repeat(11) + '*');
      log('*  然后重跑 node init.mjs(纳入索引+接线各仓钩子与 AGENTS.md)。' + ' '.repeat(10) + '*');
      log(W);
    }
    log('*  重要:如果您在 ZCode 设置中修改过「数据存储路径」,请编辑' + ' '.repeat(15) + '*');
    log(('*  ' + DATA_DIR + path.sep + 'code-index.config.json').padEnd(71, ' ') + '*');
    log('*  中的根级字段  "v2Dir": ""  ,填入迁移后的实际数据路径' + ' '.repeat(17) + '*');
    log('*  (示例:"v2Dir": "D:/hello/.zcode/v2"),然后重启 ZCode。' + ' '.repeat(13) + '*');
    log('*  不填写则按默认 ~/.zcode/v2 读取——迁移后那里是陈旧副本,' + ' '.repeat(11) + '*');
    log('*  会导致 auto 档快照为空、模型清单缺失。' + ' '.repeat(29) + '*');
    log(W);
  }
}

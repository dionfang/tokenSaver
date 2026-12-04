/**
 * hosts/qoder.mjs — Qoder 宿主描述(HostSpec,阶段二 2026-12-04;阶段三同日扩 routing)。
 * hookPlan 数据自 init.mjs rewriteQoderUserHooks 原 prepend 序迁出(引擎按「同事件倒序 prepend」还原,
 * 见 init 引擎侧注释);转发器文件名=USER_FORWARDER_FILES.qoder 原文。
 * 路由读取器(routing)自 modelRouteProxy.readQoderProviders/snapshotUpstreams 与 memorixStatus.autoRoutePerHost
 * 原文迁出(阶段三):本文件是**叶子模块**(只 import node 内置),核心能力经 ctx 注入(readJson / isAutoModelName)。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 协议 → Qoder 条目 protocol 标签;authType 由标签派生(保持原 qoderAuthType ← qoderProtocolTag 的依赖关系)。 */
const protocolTag = (p) => (p === 'anthropic' ? 'anthropic' : p === 'openai' ? 'openai' : 'openai-responses');
const authType = (p) => (protocolTag(p) === 'anthropic' ? 'api-key' : 'bearer');

export default {
  id: 'qoder',
  label: 'Qoder',

  /** 钩子计划(prepend 序;timeoutSec 沿用原 qoderCmd 值,script=code-index 目标名或转发器文件名)。 */
  hookPlan: ({ moduleDir }) => ([
    // 用户级转发器(hooks/<file>.mjs 壳,entry 指回 code-index):源生成留在 init 的 qoder*Source 族(部署形态逻辑)
    { event: 'SessionStart', matcher: null, script: 'agent-usage-scan.mjs', timeoutSec: 10, statusMessage: 'Qoder 日志增量记账', forwarder: 'agent-usage-scan.mjs', fwdKind: 'source', fwdFactory: 'qoderAgentUsageScanSource' },
    { event: 'SessionStart', matcher: null, script: 'session-start.mjs', timeoutSec: 420, statusMessage: '索引保鲜检查+预热本地嵌入/精排/决策模型', forwarder: 'session-start.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'auto.mjs', eventName: 'SessionStart' } },
    { event: 'SessionStart', matcher: null, script: 'snapshot-refresh.mjs', timeoutSec: 10, statusMessage: '上游快照保鲜(mtime 快路径)', forwarder: 'snapshot-refresh.mjs', fwdKind: 'passthrough', fwdArgs: { scriptName: 'snapshot-refresh.mjs' } },
    { event: 'UserPromptSubmit', matcher: null, script: 'snapshot-refresh.mjs', timeoutSec: 10, statusMessage: '上游快照保鲜', forwarder: 'snapshot-refresh.mjs', fwdKind: 'passthrough', fwdArgs: { scriptName: 'snapshot-refresh.mjs' } },
    { event: 'UserPromptSubmit', matcher: null, script: 'prompt-guard.mjs', timeoutSec: 10, statusMessage: '模型变更检测', forwarder: 'prompt-guard.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'prompt-guard.mjs', eventName: 'UserPromptSubmit', extraArgs: ['--host', 'qoder'] } },
    { event: 'PostToolUse', matcher: '^Read$|^Bash$', script: 'read-nudge.mjs', timeoutSec: 10, statusMessage: '连续读导航+工具结果记账', forwarder: 'read-nudge.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'read-nudge.mjs', eventName: 'PostToolUse' } },
    { event: 'PostToolUse', matcher: 'Bash|Shell', script: 'commit-refresh.mjs', timeoutSec: 10, statusMessage: '提交后索引保鲜', forwarder: 'commit-refresh.mjs', fwdKind: 'passthrough', fwdArgs: { scriptName: 'commit-refresh.mjs' } },
    // PostToolUseFailure 实测只认字面量工具名(锚定正则不触发)
    { event: 'PostToolUseFailure', matcher: 'Read|Bash', script: 'read-nudge.mjs', timeoutSec: 10, statusMessage: '读取失败导航', forwarder: 'read-nudge.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'read-nudge.mjs', eventName: 'PostToolUseFailure', fwdArgsPostfix: 'PostToolUseFailure' } },
    { event: 'UserPromptSubmit', matcher: null, script: 'prompt-guard.mjs', timeoutSec: 10, statusMessage: '模型变更检测', forwarder: null, fwdKind: 'wrap', fwdArgs: { scriptName: 'prompt-guard.mjs', eventName: 'UserPromptSubmit', extraArgs: ['--host', 'qoder'] } },
    { event: 'PreToolUse', matcher: '^Read$|^Bash$|^Grep$', script: 'read-guard.mjs', timeoutSec: 10, statusMessage: '超限 Read 改写为语义区间,选不出再拒绝;Grep 补 head_limit', forwarder: 'read-guard.mjs', fwdKind: 'readguard' },
    { event: 'Stop', matcher: null, script: 'turn-close.mjs', timeoutSec: 15, statusMessage: '回合末结算+真实模型按回合落账', forwarder: 'turn-close.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'turn-close.mjs', eventName: 'Stop', extraArgs: ['--host', 'qoder'] } },
    // 路A Memorix:每事件独立转发器文件(entry 恒指 memorix-hook.mjs;--agent claude,Qoder stdin 兼容)
    { event: 'SessionStart', matcher: null, script: 'memorix-hook.mjs', timeoutSec: 15, statusMessage: 'Memorix 记忆注入(会话开始)', forwarder: 'memorix-hook-SessionStart.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'memorix-hook.mjs', eventName: 'SessionStart', extraArgs: ['--agent', 'claude', '--event', 'SessionStart', '--host', 'qoder'] } },
    { event: 'UserPromptSubmit', matcher: null, script: 'memorix-hook.mjs', timeoutSec: 15, statusMessage: 'Memorix 记忆注入(用户输入)', forwarder: 'memorix-hook-UserPromptSubmit.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'memorix-hook.mjs', eventName: 'UserPromptSubmit', extraArgs: ['--agent', 'claude', '--event', 'UserPromptSubmit', '--host', 'qoder'] } },
    { event: 'PostToolUse', matcher: null, script: 'memorix-hook.mjs', timeoutSec: 8, statusMessage: 'Memorix 记忆捕获(工具调用)', forwarder: 'memorix-hook-PostToolUse.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'memorix-hook.mjs', eventName: 'PostToolUse', extraArgs: ['--agent', 'claude', '--event', 'PostToolUse', '--host', 'qoder'] } },
    { event: 'Stop', matcher: null, script: 'memorix-hook.mjs', timeoutSec: 8, statusMessage: 'Memorix 记忆捕获(会话结束)', forwarder: 'memorix-hook-Stop.mjs', fwdKind: 'wrap', fwdArgs: { scriptName: 'memorix-hook.mjs', eventName: 'Stop', extraArgs: ['--agent', 'claude', '--event', 'Stop', '--host', 'qoder'] } },
  ]),

  /** 每事件最少钩子数(hooksStatus MIN_OURS 真源)。 */
  minOurs: { SessionStart: 4, UserPromptSubmit: 3, PostToolUse: 3, PostToolUseFailure: 1, PreToolUse: 1, Stop: 2 },

  /** 用户级转发器文件(=原 USER_FORWARDER_FILES.qoder;legacy=旧输出统计钩子)。 */
  forwarders: {
    current: ['session-start.mjs', 'snapshot-refresh.mjs', 'prompt-guard.mjs', 'commit-refresh.mjs', 'read-guard.mjs', 'read-nudge.mjs', 'agent-usage-scan.mjs', 'turn-close.mjs',
      'memorix-hook-SessionStart.mjs', 'memorix-hook-UserPromptSubmit.mjs', 'memorix-hook-PostToolUse.mjs', 'memorix-hook-Stop.mjs'],
    legacy: ['output-savings.mjs'],
  },

  /** auto 档动态模型路由(阶段三):自定义模型可写用户级 settings.json 的 providers(2026-11-02 实测),
   *  经本地代理宿主专属前缀透传。 */
  routing: {
    supported: true,

    /** 读自定义供应商清单 → 统一条目(原文迁自 readQoderProviders,逐表达式等价)。
     *  两目录按序读(.qoder-cn 先于 .qoder;同 id 后者覆盖前者);providerId 加 qoder: 前缀防与 ZCode 冲突;
     *  协议真源=条目 protocol(**勿取 p.type**——它恒为 'openai-compatible',客户端分类,非报文协议);
     *  无 enabled 键,存在即启用。providerOrder=两目录文件键序(含空 baseUrl 与重复 id)。 */
    readProviders: ({ home, readJson }) => {
      const providers = [];
      for (const dir of ['.qoder-cn', '.qoder']) {
        const j = readJson(path.join(home, dir, 'settings.json'));
        if (!j?.providers) continue;
        providers.push(...Object.entries(j.providers).map(([id, p]) => ({
          providerId: `qoder:${id}`,
          baseUrl: String(p?.baseUrl || '').replace(/\/+$/, ''),
          apiKey: p?.apiKey || '',
          models: (Array.isArray(p?.models) ? p.models : []).map((m) => (typeof m === 'string' ? m : m?.model)).filter(Boolean),
          enabled: true,
          protocolHint: { protocol: p?.protocol },
          modelEnabled: null,
        })));
      }
      return { providerOrder: providers.map((e) => e.providerId), providers };
    },

    /** auto 虚拟入口是否在位(auto 灯口径,原文迁自 memorixStatus.autoRoutePerHost):
     *  providers 里含 auto 系模型名的条目(顶层 model 或 models 任一)。**逐目录 try/catch**:
     *  某目录读不到/坏 JSON 只跳过该目录,继续查下一个(既有行为,重构只搬运不改)。 */
    hasAutoEntry: ({ home, isAutoModelName }) => {
      for (const d of ['.qoder-cn', '.qoder']) {
        try {
          const cfg = JSON.parse(fs.readFileSync(path.join(home, d, 'settings.json'), 'utf8'));
          for (const p of Object.values(cfg?.providers || {})) {
            const ids = (Array.isArray(p?.models) ? p.models : []).map((m) => (typeof m === 'string' ? m : m?.model)).filter(Boolean);
            if (ids.some(isAutoModelName) || isAutoModelName(p?.model)) return true;
          }
        } catch { /* 该目录未装/读不到/坏 JSON ⇒ 看下一个目录 */ }
      }
      return false;
    },

    /** 协议 → Qoder 条目 protocol 标签(2026-11-29 实机校正):真实取值域含三值,直接透传不折叠——
     *  折叠会让 openai-responses 的 auto 落进 chat-completions 池,协议不符。
     *  authType 与 protocol 配对(实机形态):anthropic→api-key(Anthropic Messages 用 x-api-key),其余→bearer。 */
    protocolTag,
    authType,
  },
};

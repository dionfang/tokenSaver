/**
 * hosts/zcode.mjs — ZCode 宿主描述(HostSpec,阶段二 2026-12-04;阶段三同日扩 routing)。
 * 钩子计划数据自 init.mjs rewriteZcodeUserHooks 原文迁出,语义零变化;
 * hookPlan 组形状与原 push(name, group) 逐项同构(event 即 push 键,顺序即线上顺序)。
 * zcodeProcess 的 relay 分支(relayExe 兜底形)留在 init 引擎侧——它是部署形态开关,不是宿主差异。
 * 路由读取器(routing)自 modelRouteProxy.snapshotUpstreams / memorixStatus.autoRoutePerHost /
 * virtualProvider 协议标签原文迁出(阶段三):本文件是**叶子模块**(只 import node 内置),
 * 核心能力经 ctx 注入——readJson(对象|null)/ resolveZcodeV2Dir → {dir} / isAutoModelName / defaultHome。
 */
import fs from 'node:fs';
import path from 'node:path';

export default {
  id: 'zcode',
  label: 'ZCode',
  /** 用户级钩子配置文件(init 写入 / hooksStatus 判定共用)。 */
  configPathOf: (home) => path.join(home, '.zcode', 'cli', 'config.json'),

  /** 钩子计划(与 rewriteZcodeUserHooks 原 push 序完全一致;script 为 code-index 内文件名)。
   *  timeoutMs 沿用原值;extraArgs 原样透传;statusMessage 原文案。 */
  hookPlan: ({ moduleDir }) => ([
    { event: 'SessionStart', matcher: 'startup|resume', script: 'session-start.mjs', timeoutMs: 420000, statusMessage: "会话启动合并入口:上游快照保鲜+索引保鲜/预热/状态句(闪窗方案 A+C':零闪)", extraArgs: [] },
    { event: 'PostToolUse', matcher: 'Bash', script: 'commit-refresh.mjs', timeoutMs: 10000, statusMessage: '提交后索引保鲜', extraArgs: [] },
    { event: 'PostToolUse', matcher: '^Read$|^Bash$', script: 'read-nudge.mjs', timeoutMs: 10000, statusMessage: '连续读导航+工具结果记账', extraArgs: [] },
    { event: 'PostToolUseFailure', matcher: '^Read$|^Bash$', script: 'read-nudge.mjs', timeoutMs: 10000, statusMessage: '读取失败导航', extraArgs: [] },
    // UserPromptSubmit 双钩子原为同一组([快照保鲜, 语义预取]一组);两条计划项携带同一 groupKey:
    // 引擎把连续同事件同 groupKey 的条目聚合为一组,组内钩序=计划序(产物与原单组双钩逐字节一致)。
    { event: 'UserPromptSubmit', matcher: null, script: 'snapshot-refresh.mjs', timeoutMs: 10000, statusMessage: '上游快照保鲜(mtime 快路径)', extraArgs: [], groupKey: 'ups-main' },
    { event: 'UserPromptSubmit', matcher: null, script: 'prompt-guard.mjs', timeoutMs: 10000, statusMessage: '模型变更检测+语义预取', extraArgs: ['--host', 'zcode'], groupKey: 'ups-main' },
    { event: 'PreToolUse', matcher: '^Read$|^Bash$|^Grep$', script: 'read-guard.mjs', timeoutMs: 10000, statusMessage: '超限 Read 改写为语义区间,选不出再拒绝;Grep 补 head_limit', extraArgs: [] },
    { event: 'Stop', matcher: null, script: 'turn-close.mjs', timeoutMs: 15000, statusMessage: '回合末结算+真实模型按回合落账', extraArgs: ['--host', 'zcode'] },
    // 路A Memorix 记忆钩子(与现有钩子并列,不覆盖;--agent claude=ZCode stdin 兼容)
    { event: 'SessionStart', matcher: 'startup|resume', script: 'memorix-hook.mjs', timeoutMs: 15000, statusMessage: 'Memorix 记忆注入(会话开始)', extraArgs: ['--agent', 'claude', '--event', 'SessionStart', '--host', 'zcode'] },
    { event: 'UserPromptSubmit', matcher: null, script: 'memorix-hook.mjs', timeoutMs: 15000, statusMessage: 'Memorix 记忆注入(用户输入)', extraArgs: ['--agent', 'claude', '--event', 'UserPromptSubmit', '--host', 'zcode'] },
    { event: 'PostToolUse', matcher: null, script: 'memorix-hook.mjs', timeoutMs: 8000, statusMessage: 'Memorix 记忆捕获(工具调用)', extraArgs: ['--agent', 'claude', '--event', 'PostToolUse', '--host', 'zcode'] },
    { event: 'Stop', matcher: null, script: 'memorix-hook.mjs', timeoutMs: 8000, statusMessage: 'Memorix 记忆捕获(会话结束)', extraArgs: ['--agent', 'claude', '--event', 'Stop', '--host', 'zcode'] },
  ]),

  /** 每事件最少本模块钩子数(hooksStatus MIN_OURS 真源;值=原手抄表)。 */
  minOurs: { SessionStart: 2, PostToolUse: 3, PostToolUseFailure: 1, UserPromptSubmit: 3, PreToolUse: 1, Stop: 2 },

  /** 用户级转发器文件:zcode 直挂无转发器文件(命令直指 code-index/*.mjs)。 */
  forwarders: { current: [], legacy: [] },

  /** auto 档动态模型路由(阶段三):模型清单本地可读可写(provider_config.json)且经本地代理透传。 */
  routing: {
    supported: true,

    /** ZCode v2 数据目录定位(快照口径,原文迁自 snapshotUpstreams):zcodeV2Dir 显式优先;
     *  home 显式且 ≠ 引擎主目录(测试/沙盒)用旧拼接;home 缺省或=主目录(生产)走 resolveZcodeV2Dir 探测。 */
    resolveV2Dir: ({ home, defaultHome, zcodeV2Dir, resolveZcodeV2Dir }) => zcodeV2Dir
      || (home && home !== defaultHome ? path.join(home, '.zcode', 'v2') : resolveZcodeV2Dir().dir),

    /** 读自定义供应商清单 → 统一条目(原文迁自 snapshotUpstreams 的 ZCode 分支,逐表达式等价;
     *  2026-12-16 共享清单重构:providerId 加 zcode: 前缀——qoder:/codex:/pi:/opencode:/tokensaver: 同规则,
     *  前缀使各源条目在统一清单里全局可辨;`#` 双写转义与 pi/opencode 同规则(# 是合成 id 的组分隔符)。
     *  返回 { providerOrder, providers:[{ providerId, baseUrl(未 trim,引擎统一 trim), apiKey, models(未滤 auto),
     *  enabled, protocolHint:{apiType}, modelEnabled(m) }] }。
     *  providerOrder=宿主 UI 拖动序原样(String 化、去空,含已不存在的 id;快照侧按前缀映射消费);
     *  modelEnabled=单模型开关(config.modelConfigRules.providerModelRules,键 providerId/modelId;无记录默认开)。 */
    readProviders: ({ v2Dir, readJson }) => {
      const pc = readJson(path.join(v2Dir, 'provider_config.json'));
      const rules = pc?.config?.providerConfigRules?.providerRules || [];
      const modelEnabled = new Map();
      for (const x of pc?.config?.modelConfigRules?.providerModelRules || []) {
        if (x?.providerId && x?.modelId) modelEnabled.set(`${String(x.providerId).replaceAll('#', '##')}/${x.modelId}`, x.config?.enabled !== false);
      }
      return {
        providerOrder: (Array.isArray(pc?.config?.providerOrder) ? pc.config.providerOrder : []).map(String).filter(Boolean).map((id) => `zcode:${id.replaceAll('#', '##')}`),
        providers: rules.map((rule) => {
          const pid = `zcode:${String(rule.providerId).replaceAll('#', '##')}`;
          // 单模型开关查表键仍用**原始 providerId/modelId**(modelConfigRules.providerModelRules 的键不含 zcode: 前缀,
          // 2026-12-16 前缀只加在快照 providerId 上;查表键误用前缀 pid 会让开关滤除失效,golden 回归曾红)。
          const rawId = String(rule.providerId);
          return {
            providerId: pid,
            providerName: rule?.providerName != null ? rule.providerName : '', // 客户端显示名(2026-12-12 用户令);缺失空串
            baseUrl: rule.config?.api?.baseUrl || rule.baseUrl || '',
            apiKey: rule.config?.access?.apiKey || rule.apiKey || '',
            models: rule.config?.personalModelIds || rule.models || [],
            enabled: rule.enabled !== false,
            protocolHint: { apiType: rule.config?.api?.type },
            modelEnabled: (m) => (modelEnabled.has(`${rawId}/${m}`) ? modelEnabled.get(`${rawId}/${m}`) : true),
          };
        }),
      };
    },

    /** auto 虚拟入口是否在位(auto 灯口径,原文迁自 memorixStatus.autoRoutePerHost)。
     *  ⚠ 与快照口径的 v2 目录解析**不同**(此处 resolveZcodeV2Dir 带 { dataDir })——既有差异,
     *  重构只搬运不统一;读不到/坏 JSON ⇒ false。 */
    hasAutoEntry: ({ home, dataDir, defaultHome, resolveZcodeV2Dir, isAutoModelName }) => {
      try {
        const v2Dir = (home && home !== defaultHome) ? path.join(home, '.zcode', 'v2') : resolveZcodeV2Dir({ dataDir }).dir;
        const pc = JSON.parse(fs.readFileSync(path.join(v2Dir, 'provider_config.json'), 'utf8'));
        const rules = pc?.config?.providerConfigRules?.providerRules || [];
        return rules.some((r) => {
          const ids = r?.config?.personalModelIds || [];
          return ids.some((m) => isAutoModelName(m)) || isAutoModelName(r?.providerName);
        });
      } catch { return false; /* ZCode 未装/读不到 ⇒ 未注入 */ }
    },

    /** 协议 → 客户端条目协议标签:ZCode api.type 取值域(内置模板真实取值集合)。 */
    protocolTag: (p) => (p === 'anthropic' ? 'anthropic-messages' : p === 'openai' ? 'openai-chat-completions' : p),
  },
};

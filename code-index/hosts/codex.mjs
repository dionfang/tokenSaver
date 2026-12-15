/**
 * hosts/codex.mjs — Codex CLI 宿主描述。
 * hooks.json 与 Claude Code 同形（session_id、hook_event_name、hookSpecificOutput）。
 * shell 在钩子里匹配名为 Bash；桌面端真实执行工具名是 exec（旧版 CLI exec_command），
 * matcher 三者全列（2026-12-14 实弹：只写 Bash 时载荷侧失配会整条失效）。
 * 协议 wire_api 只有 responses；ChatGPT 内置模型不进路由。
 *
 * auto 档动态模型路由（2026-12-15 用户裁定 B 案）：Codex 的供应商清单 ~/.codex/config.toml 没有可被
 * auto 调度的「自己的池」（用户只把自定义网关写进去做显式选模），故 auto 的池**单源于 TokenSaver
 * 自维护的 data/routing/codex-pool.json**（readProviders 读它并打 host:'codex' 标签，经快照引擎走既有
 * upstreamsForHost 隔离，与其它宿主互不混池）。auto 入口=在 config.toml 追加 [model_providers.tokensaver]
 * （base_url 指本地代理 /apps/codex），模型下拉由代理的 catalog 端点 /apps/codex/models 供数
 * （Codex 自定义 provider 无 model_catalog_url 时 model/list 回落 OpenAI 模型，选不到 auto；
 * 2026-12-15 实弹）。官方 openai provider 与默认模型不动 ⇒ 切回官方内置零配置。
 *
 * ⚠ 部署注意：改完本文件（或任何 hookPlan）后，用户须在 Codex 客户端**重新审核并信任**钩子，
 *   否则 hooks.json 虽被重写、hook/started 事件也照常出现，但 PreToolUse 不会对 exec 生效
 *   （2026-12-14 实弹踩坑：改配置后首轮测试仍放行，重新审核信任后才拦下）。
 */
import fs from 'node:fs';
import path from 'node:path';

function planGroups({ moduleDir }) {
  const win = (p) => p.split(path.sep).join('/');
  const cmd = (script, ...args) => `node "${win(path.join(moduleDir || '.', script))}"${args.length ? ' ' + args.join(' ') : ''}`;
  const mx = (ev) => cmd('memorix-hook.mjs', '--agent', 'claude', '--event', ev, '--host', 'codex');
  return [
    { event: 'SessionStart', matcher: 'startup|resume', command: mx('SessionStart'), timeout: 15 },
    { event: 'SessionStart', matcher: 'startup|resume', command: cmd('session-start.mjs', '--host', 'codex'), timeout: 420 },
    { event: 'UserPromptSubmit', matcher: '', command: mx('UserPromptSubmit'), timeout: 15 },
    { event: 'UserPromptSubmit', matcher: '', command: cmd('prompt-guard.mjs', '--host', 'codex'), timeout: 10 },
    // 2026-12-14:codex 桌面端真实执行工具名是 exec(载荷 tools.exec_command({cmd}) 的 JS 源码),
    // 旧版 CLI 用 exec_command;只写 Bash 全靠宿主别名兜底,载荷侧一旦失配就整条失效——三名单全列。
    { event: 'PreToolUse', matcher: 'Bash|exec|exec_command', command: cmd('read-guard.mjs', '--host', 'codex'), timeout: 10 },
    { event: 'PostToolUse', matcher: '', command: mx('PostToolUse'), timeout: 8 },
    { event: 'PostToolUse', matcher: 'Bash|exec|exec_command', command: cmd('read-nudge.mjs', '--host', 'codex'), timeout: 10 },
    { event: 'PostToolUse', matcher: 'Bash|exec|exec_command', command: cmd('commit-refresh.mjs'), timeout: 10 },
    // Codex 非零退出仍走 PostToolUse，不存在 PostToolUseFailure。
    { event: 'Stop', matcher: '', command: mx('Stop'), timeout: 8 },
    { event: 'Stop', matcher: '', command: cmd('turn-close.mjs', '--host', 'codex'), timeout: 15 },
    { event: 'PreCompact', matcher: '', command: mx('PreCompact'), timeout: 8 },
    { event: 'PostCompact', matcher: '', command: mx('PostCompact'), timeout: 8 },
  ];
}

export default {
  id: 'codex',
  label: 'Codex',
  configPathOf: (home) => path.join(home, '.codex', 'hooks.json'),
  /** MCP 写在用户级 config.toml 的 [mcp_servers.memorix]，不改 hooks 表。 */
  mcpPathOf: (home) => path.join(home, '.codex', 'config.toml'),
  mcpKind: 'toml',
  hookPlan: ({ moduleDir }) => planGroups({ moduleDir }).map(({ event, matcher, command, timeout }) => ({
    event, matcher, hooks: [{ type: 'command', command, timeout }],
  })),
  minOurs: null,
  forwarders: { current: [], legacy: [] },
  routing: {
    supported: true,
    /** auto 池单源(TokenSaver 自维护);由引擎经 ctx.poolFile 注入绝对路径,规格不 import config.mjs(叶子)。 */
    configExists: ({ exists, poolFile }) => exists(poolFile),
    /** 读 codex-pool.json → 统一供应商条目,全部打 host:'codex'。文件形态:
     *  { providers: [{ providerId, providerName, baseUrl, apiKey, models:[...], protocol:'openai-responses' }] }
     *  protocol 取值域与 ZCode api.type 同(anthropic-messages / openai-chat-completions / openai-responses),
     *  经 protocolTag 归一为代理协议标签;Codex 入站恒 responses,auto 只调度 responses 协议池(同协议锁)。 */
    readProviders: ({ readJson, poolFile, validPoolProvider }) => {
      const j = readJson(poolFile);
      const providers = [];
      const valid = validPoolProvider || ((p) => !!p && typeof p.baseUrl === 'string' && Array.isArray(p.models) && p.models.length);
      for (const p of (Array.isArray(j?.providers) ? j.providers : [])) {
        if (!valid(p)) continue;
        const baseUrl = p.baseUrl.replace(/\/+$/, '');
        const models = (Array.isArray(p.models) ? p.models : []).filter((m) => typeof m === 'string' && m.trim());
        providers.push({
          providerId: `codex:${String(p.providerId || '').replaceAll('#', '##')}`,
          providerName: p.providerName || p.providerId || '',
          baseUrl,
          apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
          models,
          enabled: p.enabled !== false,
          protocolHint: { protocol: p.protocol },
          modelEnabled: null,
        });
      }
      return { providerOrder: providers.map((e) => e.providerId), providers };
    },
    /** auto 入口在位=config.toml 有 [model_providers.tokensaver] 且 base_url 指向本形态代理端口。
     *  只解析该段的 base_url 一个键(叶子模块不引 TOML 库;整文件由 Codex 自己解析,这里只做存在性判定)。 */
    hasAutoEntry: ({ home, proxyPort }) => {
      let toml;
      try { toml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'); } catch { return false; }
      const sec = toml.match(/\[model_providers\.tokensaver\][^\[]*/)?.[0];
      if (!sec) return false;
      const port = /base_url\s*=\s*"http:\/\/127\.0\.0\.1:(\d+)\/apps\/codex"/.exec(sec)?.[1];
      if (port == null) return false;
      return proxyPort == null || Number(port) === Number(proxyPort);
    },
    /** 协议 → 代理协议标签(与 ZCode api.type 取值域一致;未知标签原样透传由引擎归一)。 */
    protocolTag: (p) => p,
    /** 播种 auto 入口:config.toml 追加 [model_providers.tokensaver](已在位且 base_url/协议一致=幂等)。
     *  密钥用占位串:代理持有真实上游凭据(快照),Codex 只需通过 provider 的 env_key 非空校验;
     *  wire_api 恒 responses(Codex 唯一协议);model_catalog_url 指向代理 catalog 端点(下拉可选 auto)。
     *  只追加本段,不动官方 openai provider 与顶层 model/model_provider ⇒ 用户切回官方零配置。 */
    seedAuto: ({ home, proxyPort, writeFile = fs.writeFileSync }) => {
      const dir = path.join(home, '.codex');
      if (!fs.existsSync(dir)) return { seeded: false, refreshed: false, active: false, note: '宿主未装' };
      const file = path.join(dir, 'config.toml');
      let toml = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const want = [
        `[model_providers.tokensaver]`,
        `name = "TokenSaver"`,
        `base_url = "http://127.0.0.1:${proxyPort}/apps/codex"`,
        `env_key = "TOKENSAVER_PROXY_KEY"`,
        `wire_api = "responses"`,
        `model_catalog_url = "http://127.0.0.1:${proxyPort}/apps/codex/models"`,
      ].join('\n');
      const re = /\[model_providers\.tokensaver\][^\[]*(?:\n|$)/;
      const cur = toml.match(re)?.[0].trimEnd();
      if (cur === want) return { seeded: false, refreshed: false, active: true, note: '已在位' };
      if (cur && !/^base_url = "http:\/\/127\.0\.0\.1:\d+\/apps\/codex"$/m.test(cur)) return { seeded: false, refreshed: false, active: false, note: '同名用户供应商,不动' };
      if (!fs.existsSync(file + '.bak-tokensaver') && fs.existsSync(file)) fs.copyFileSync(file, file + '.bak-tokensaver', fs.constants.COPYFILE_EXCL);
      const next = cur ? toml.replace(re, want + '\n') : toml + (toml.endsWith('\n') || !toml ? '' : '\n') + '\n' + want + '\n';
      writeFile(file, next);
      return { seeded: !cur, refreshed: !!cur, active: true, note: cur ? '已刷新 tokensaver' : '已播种 tokensaver' };
    },
    removeAuto: ({ home, writeFile = fs.writeFileSync }) => {
      const file = path.join(home, '.codex', 'config.toml');
      if (!fs.existsSync(file)) return { removed: false };
      const toml = fs.readFileSync(file, 'utf8');
      const re = /\n?\[model_providers\.tokensaver\][^\[]*(?:\n|$)/;
      if (!re.test(toml)) return { removed: false };
      writeFile(file, toml.replace(re, '\n').replace(/\n{3,}/g, '\n\n'));
      return { removed: true, file };
    },
  },
};

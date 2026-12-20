/** Pi 扩展与 OpenCode 插件的运行时。只加载 Node 内置模块，核心钩子在子进程运行。 */
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function run(script, args, payload, timeout = 10000) {
  return new Promise((resolve) => {
    try {
      const file = fileURLToPath(new URL(script, import.meta.url));
      const child = execFile('node', [file, ...args], {
        cwd: payload.cwd, timeout, windowsHide: true, encoding: 'utf8',
      }, (err, stdout) => {
        if (err) {
          // 20261214-S3-N1:运行时不可用(node 不在 PATH → ENOENT/EACCES)不能当成"空结果放行"——
          // 返回显式标记,由 before() 对安全护栏走 fail-closed(破坏性命令绝不因桥坏而放行)。
          if (err.code === 'ENOENT' || err.code === 'EACCES') return resolve({ __runnerUnavailable: err.code });
          return resolve({});
        }
        // 整体优先；有启动日志时只接受完整 JSON 行，绝不能按最后一个左花括号截断。
        try { return resolve(JSON.parse(stdout) ?? {}); } catch { /* 日志前缀 */ }
        for (const line of stdout.trim().split(/\r?\n/).reverse()) {
          if (!line.trimStart().startsWith('{')) continue;
          try { return resolve(JSON.parse(line)); } catch { /* 非 JSON 日志 */ }
        }
        resolve({});
      });
      child.stdin.on('error', () => {}); // 只触发刷新的脚本可能不读 stdin
      child.stdin.end(JSON.stringify(payload));
    } catch { resolve({}); }
  });
}

const contextOf = (j) => j.hookSpecificOutput?.additionalContext || j.additionalContext || '';
const join = (...bits) => bits.filter(Boolean).join('\n');
const textOf = (parts) => typeof parts === 'string' ? parts : (Array.isArray(parts) ? parts : [])
  .filter(p => p?.type === 'text' && !p.synthetic && !p.ignored).map(p => p.text).join('\n');

function pipeline(host) {
  const args = ['--host', host];
  const starts = new Map();
  const active = new Set();
  const memory = (p) => run('memorix-hook.mjs', ['--agent', 'claude', '--event', p.hook_event_name, ...args], p, 15000);
  function start(base) {
    if (!base.session_id) return;
    const p = { ...base, hook_event_name: 'SessionStart', source: 'startup' };
    const pending = Promise.all([run('session-start.mjs', args, p, 30000), memory(p)]);
    starts.set(p.session_id, pending);
    return pending;
  }
  async function prompt(base, prompt) {
    const id = base.session_id;
    if (!id) return '';
    const pending = starts.get(id);
    starts.delete(id);
    active.add(id);
    const p = { ...base, hook_event_name: 'UserPromptSubmit', prompt };
    const first = await pending || [];
    await run('snapshot-refresh.mjs', args, p);
    const next = await Promise.all([run('prompt-guard.mjs', args, p), memory(p)]);
    return join(...first.concat(next).map(contextOf));
  }
  async function stop(base) {
    if (!active.delete(base.session_id)) return;
    const p = { ...base, hook_event_name: 'Stop' };
    await Promise.all([run('turn-close.mjs', args, p, 15000), memory(p)]);
  }
  function tool(base, event, name, input) {
    const tool_name = ({ bash: 'Bash', shell: 'Bash', read: 'Read', grep: 'Grep' })[name] || name;
    const file = input?.filePath ?? input?.path;
    const tool_input = file ? { ...input, file_path: file } : input || {};
    return { ...base, hook_event_name: event, tool_name, tool_input };
  }
  async function before(base, name, input) {
    if (!input || !['bash', 'shell', 'read', 'grep'].includes(name)) return;
    // 20261214-S3-N1:无会话 id 时旧实现整体 return(护栏静默放行 fail-open)。
    // 护栏是安全边界,与是否记台账无关——无 id 仍必须跑 read-guard;破坏性命令(npm deny)照常拦。
    // session_id 空时不带账本 session 字段仍可判定(accepts no session:read-guard 自身对空 session 有兜底)。
    const p = tool(base, 'PreToolUse', name, input);
    const raw = await run('read-guard.mjs', args, p);
    // 20261214-S3-N1:护栏子进程跑不起来(node 不在 PATH/无权限)→ fail-closed 拒绝,不当放行
    if (raw?.__runnerUnavailable) return `code-index: 护栏运行时不可用(node ${raw.__runnerUnavailable}),按安全策略拒绝执行`;
    const out = raw.hookSpecificOutput;
    if (out?.permissionDecision === 'deny') return out.permissionDecisionReason || 'blocked by TokenSaver';
    // 不把归一化的 file_path 或 Claude 专有 head_limit 写回原生工具。
    const upd = out?.updatedInput;
    if (!upd) return;
    if (name === 'read' && Number.isInteger(upd.offset) && Number.isInteger(upd.limit)) {
      Object.assign(input, { offset: upd.offset, limit: upd.limit });
    }
    if (name === 'grep' && host === 'pi' && input.limit == null && Number.isInteger(upd.head_limit)) input.limit = upd.head_limit;
  }
  async function after(base, name, input, content, failed) {
    if (!base.session_id) return '';
    const p = tool(base, 'PostToolUse', name, input);
    const text = textOf(content);
    p.tool_response = p.tool_name === 'Read' ? { content: text } : { stdout: text };
    const tasks = [];
    if (p.tool_name === 'Bash' || p.tool_name === 'Read') {
      tasks.push(run('read-nudge.mjs', args, failed ? { ...p, hook_event_name: 'PostToolUseFailure' } : p));
    }
    if (!failed) {
      tasks.push(memory(p));
      if (p.tool_name === 'Bash') tasks.push(run('commit-refresh.mjs', [], p));
    }
    return join(...(await Promise.all(tasks)).map(contextOf));
  }
  function forget(id) { starts.delete(id); active.delete(id); }
  return { start, prompt, before, after, stop, forget };
}

export function piBridge(pi) {
  const flow = pipeline('pi');
  const base = ctx => ({
    cwd: ctx.cwd || process.cwd(), session_id: ctx.sessionManager?.getSessionId?.(),
    model: ctx.model?.id, providerId: ctx.model?.provider,
  });
  pi.on('session_start', async (_, ctx) => { await flow.start(base(ctx)); });
  pi.on('before_agent_start', async (event, ctx) => {
    const content = await flow.prompt(base(ctx), event.prompt || '');
    if (content) return { message: { customType: 'tokensaver', content, display: false } };
  });
  pi.on('tool_call', async (event, ctx) => {
    const reason = await flow.before(base(ctx), event.toolName, event.input);
    if (reason) return { block: true, reason };
  });
  pi.on('tool_result', async (e, ctx) => {
    const extra = await flow.after(base(ctx), e.toolName, e.input, e.content, e.isError);
    if (!extra) return;
    const blocks = Array.isArray(e.content) ? e.content : [{ type: 'text', text: textOf(e.content) }];
    return { content: [...blocks, { type: 'text', text: extra }] };
  });
  pi.on('agent_settled', async (_, ctx) => flow.stop(base(ctx)));
  pi.on('session_shutdown', async (_, ctx) => flow.forget(base(ctx).session_id));
}

function openCode(ctx) {
  const flow = pipeline('opencode');
  const cwd = ctx.location?.directory || ctx.directory || process.cwd();
  const base = (e) => ({
    cwd, session_id: e.sessionID || e.info?.id || e.session?.id,
    model: e.model?.modelID || e.model?.id, providerId: e.model?.providerID,
  });
  async function event(e) {
    const p = base(e.properties || e.data || e);
    if (e.type === 'session.created') await flow.start(p);
    // 新版 OpenCode 回合结束发 session.execution.*(durable);session.idle 已弃用不再发射,
    // session.status 的 idle 态是同一边界的 ephemeral 镜像——三者都收敛到 stop(active 集合幂等去重)。
    if (e.type === 'session.idle'
      || e.type === 'session.execution.succeeded'
      || e.type === 'session.execution.failed'
      || e.type === 'session.execution.interrupted'
      || (e.type === 'session.status' && (e.data?.status?.type ?? e.properties?.status?.type) === 'idle')) {
      await flow.stop(p);
    }
    if (e.type === 'session.deleted') flow.forget(p.session_id);
  }
  async function before(e, input) {
    const reason = await flow.before(base(e), e.tool, input);
    if (reason) throw new Error(reason);
  }
  return { flow, base, event, before };
}

// OpenCode ≥1.18.29 走 server()；V2 只识别 id + setup()，不会调用旧的字符串事件表。
export const opencodeBridge = {
  id: 'tokensaver',
  async server(ctx) {
    const { flow, base, event, before } = openCode(ctx);
    return {
      event: ({ event: e }) => event(e),
      'chat.message': async (e, out) => {
        if (!Array.isArray(out.parts)) return;
        const text = await flow.prompt(base(e), textOf(out.parts));
        if (text) out.parts.push({ type: 'text', text, synthetic: true });
      },
      'tool.execute.before': (e, out) => before(e, out.args),
      'tool.execute.after': async (e, out) => {
        const extra = await flow.after(base(e), e.tool, e.args, out.output);
        if (extra) out.output = join(out.output, extra);
      },
    };
  },
  async setup(ctx) {
    const { flow, base, event, before } = openCode(ctx);
    const contexts = new Map();
    await ctx.session.hook('prompt', async e => {
      const p = base(e);
      const text = await flow.prompt(p, e.prompt.text);
      if (text) contexts.set(p.session_id, text);
    });
    await ctx.session.hook('context', e => {
      const text = contexts.get(e.sessionID);
      if (text) e.system.push({ type: 'text', text });
    });
    await ctx.tool.hook('execute.before', e => before(e, e.input));
    await ctx.tool.hook('execute.after', async e => {
      const extra = await flow.after(base(e), e.tool, e.input, e.result?.output ?? e.result?.content, e.status === 'error');
      if (!extra || !e.result) return;
      if (typeof e.result.output === 'string') e.result = { ...e.result, output: join(e.result.output, extra) };
      else if (Array.isArray(e.result.content)) e.result = { ...e.result, content: [...e.result.content, { type: 'text', text: extra }] };
    });
    const controller = new AbortController();
    const types = ['session.created', 'session.idle', 'session.deleted',
      'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted', 'session.status'];
    void (async () => {
      for await (const e of ctx.event.subscribe({ types, signal: controller.signal })) {
        const payload = e.data || e.properties || e;
        if (e.type !== 'session.created') contexts.delete(base(payload).session_id);
        await event(e);
      }
    })().catch(err => { if (!controller.signal.aborted) console.warn('[TokenSaver] OpenCode event stream:', err.message); });
    return () => controller.abort();
  },
};

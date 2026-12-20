/**
 * PostToolUse / PostToolUseFailure:连续读导航 + 工具结果记账。
 * ZCode 直呼本脚本,matcher 为 ^Read$|^Bash$。Qoder 的 PostToolUse 用同一正则,失败事件只用字面 Read|Bash,转发器把 additionalContext 包成 hookSpecificOutput。
 * Cursor 的 postToolUse matcher 为字面 Read|Bash,失败事件不带 matcher,经 ~/.cursor/hooks/read-nudge.mjs 同进程调 runReadNudge。
 * 不拦截任何调用,只在必要时输出 additionalContext(实测 ZCode/Cursor 都注入到对话):
 *   Read 区间读同一文件 ≥2 段 → 提示合并为一次读完,或先 search 拿大纲
 *   Bash 输出超过 bashDumpBytes → 提示改用 Read offset/limit 或先检索
 *   PostToolUseFailure(Read/Bash 失败) → 指回 search 找正确文件
 * 记账:Read 实际进入上下文的字节数按 bytes/4 折 token,记入 session-savings.json
 *   当日桶的 readInputTokens(独立字段,不进 savedTokens,不影响现有口径)。
 *   read-guard 改写注入的区间读(history.hookRewrites 标记)只记账、不进连续读计数。
 * 状态:data/read-guard/<会话>.reads.json;所有失败 fail-open(输出空对象)。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, MODULE_DIR, loadConfig } from './config.mjs';
import { addReadInputTokens, appendReadEvent, findSearchEventRef, readReadEvents } from './modelStatus.mjs';
import { resolveGuardExts, isBinaryFile, isBinaryText } from './read-guard.mjs'; // S3-F1:与其共用的文本类型白名单——图片/二进制按 bytes/4 折账会记成天量虚账;X2/N5 复用二进制嗅探
import { wrapCoreInjection } from './hosts/injectionShapes.mjs';

const HUGE_BYTES = 8 * 1024 * 1024;
const READ_WINDOW_MS = 10 * 60 * 1000;
const FAILURE_WINDOW_MS = 5 * 60 * 1000;
const HOOK_REWRITE_WINDOW_MS = 5 * 60 * 1000;
const DEFAULT_DUMP_BYTES = 24 * 1024;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function nudgeConfig() {
  const cfg = readJson(path.join(DATA_DIR, 'code-index.config.json')) || {};
  const n = cfg.nudge && typeof cfg.nudge === 'object' ? cfg.nudge : {};
  return {
    enabled: n.enabled !== false,
    bashDumpBytes: Number.isFinite(Number(n.bashDumpBytes)) && Number(n.bashDumpBytes) > 0 ? Number(n.bashDumpBytes) : DEFAULT_DUMP_BYTES,
    windowMs: Number.isFinite(Number(n.windowMs)) && Number(n.windowMs) > 0 ? Number(n.windowMs) : READ_WINDOW_MS,
  };
}

function countLines(file, size) {
  if (size > HUGE_BYTES) return Math.ceil(size / 40);
  try { return fs.readFileSync(file, 'utf8').length ? fs.readFileSync(file, 'utf8').split('\n').length : 0; } catch { return 0; }
}

function searchCmd() {
  // 与 read-guard 同口径(2026-12-05 方案 A):安装态不再给 `npx tokensaver`(本包无 bin 入口)。
  return `node "${MODULE_DIR.split(path.sep).join('/')}/search.mjs"`;
}

/** 纯函数:依据历史与本次工具调用,决定是否注入。返回 {history, context?, accountTokens}。 */
export function evaluateNudge({ hookEventName, toolName, toolInput, toolResponse, history, now, config, statFile, binaryProbe }) {
  const h = history && typeof history === 'object' ? history : {};
  if (!config.enabled) return { history: h };
  if (toolName !== 'Read' && toolName !== 'Bash' && toolName !== 'Shell') return { history: h };
  const ti = toolInput || {};
  // Pi/OpenCode 桥的读文件和命令结果可以直接是文本。
  const resp = typeof toolResponse === 'string' ? { stdout: toolResponse } : (toolResponse || {});

  if (hookEventName === 'PostToolUseFailure' || hookEventName === 'postToolUseFailure') {
    if (Number.isFinite(h.lastFailureNudgeAt) && now - h.lastFailureNudgeAt < FAILURE_WINDOW_MS) return { history: h };
    h.lastFailureNudgeAt = now;
    return {
      history: h,
      context: `[code-index] 该次 Read/Bash 失败。用 \`${searchCmd()} <关键词> --k 5\` 定位正确文件/命令后再试。`,
    };
  }

  if (toolName === 'Read') {
    const rawPath = ti.file_path || ti.filePath || ti.path || ti.target_file;
    if (!rawPath || typeof rawPath !== 'string') return { history: h };
    const ranged = ti.offset != null || ti.limit != null;
    const bytes = Number(resp.stdoutBytes) || Number(resp.contentBytes)
      || (typeof resp.stdout === 'string' ? Buffer.byteLength(resp.stdout) : 0)
      || (typeof resp.content === 'string' ? Buffer.byteLength(resp.content) : 0)
      || (typeof resp.file?.content === 'string' ? Buffer.byteLength(resp.file.content) : 0); // Qoder:tool_response.file.content
    const key = path.isAbsolute(rawPath) ? rawPath : path.resolve(process.cwd(), rawPath);
    // S3-F1(2026-11-10 夜审):readInputTokens 记账必须先过文本类型白名单——图片走宿主视觉通道(真实成本千级)
    // 按文本 bytes/4 折算曾记出两个数量级的虚账(3MB jpg = 78.6 万 token)。白名单与 read-guard 同一份口径。
    // S3-F1(2026-11-11 夜审):再补 NUL 嗅探——名义文本扩展名实为二进制的结果按 bytes/4 折账同样虚高
    // (read-guard 有同款嗅探;此处只看结果头部 8KB,NUL=二进制不记账)。
    // 20261120-S3-F3(夜审):嗅探面扩全三路载荷——stdout 之外,Qoder 的 resp.file?.content 与 resp.content
    // 头部 8KB 同嗅(此前只嗅 stdout,Qoder 二进制载荷仍按 bytes/4 记虚账)。
    // X2/N5(20261220):① 魔数嗅探(可打印无 NUL 的 PDF/ZIP 等伪装文本);② 宿主只给字节数无内容时,
    // 用盘上文件实存嗅探分类;两者都拿不到(文件不存在且无载荷)⇒ 分类未知,不计 bytes/4(宁缺勿虚)。
    const inlineText = [resp.stdout, resp.content, resp.file?.content].find((v) => typeof v === 'string');
    let binClass = 'unknown';
    if (inlineText !== undefined) binClass = isBinaryText(inlineText) ? 'binary' : 'text';
    else if (typeof binaryProbe === 'function') {
      const b = binaryProbe(key);
      if (b === true) binClass = 'binary';
      else if (b === false) binClass = 'text';
    }
    const extsOk = resolveGuardExts().has(path.extname(key).toLowerCase().replace(/^\./, '')) && binClass === 'text';
    const st = h.reads && typeof h.reads[key] === 'object' ? { ...h.reads[key] } : { ranges: 0, bytes: 0, lastAt: 0, nudgedAt: 0 };
    let context;
    if (ranged) {
      const markedAt = h.hookRewrites && Number.isFinite(h.hookRewrites[key]) ? h.hookRewrites[key] : null;
      if (markedAt != null) {
        delete h.hookRewrites[key]; // 一次性消费(过期的也顺手清掉)
        if (now - markedAt < HOOK_REWRITE_WINDOW_MS) {
          // read-guard 改写注入的区间读:不进"连续区间读"启发式(那会把钩子行为算成 agent 意图),
          // 字节照常记账(内容实际进入了上下文)。
          st.lastAt = now;
          h.reads = { ...(h.reads || {}), [key]: st };
          return { history: h, accountTokens: extsOk ? Math.ceil(bytes / 4) : 0 };
        }
      }
      st.ranges += 1;
      st.bytes += bytes;
      st.lastAt = now;
      if (st.ranges >= 2 && now - st.nudgedAt > config.windowMs) {
        st.nudgedAt = now;
        let total = '';
        if (typeof statFile === 'function') {
          const info = statFile(key);
          if (info && info.lines) total = `,全文 ${info.lines} 行`;
        }
        // Cursor 载荷不带字节量,bytes=0 时省略 KB 段;不足 1KB 也不显示
        const kb = st.bytes >= 1024 ? `(约 ${Math.round(st.bytes / 1024)} KB)` : '';
        context = `[code-index] 已对 ${key} 连续区间读 ${st.ranges} 段${kb}${total}。若在通读,合并为一次 Read(offset=起点,limit=剩余行数);若在找实现,先 \`${searchCmd()} <符号> --k 5\` 拿大纲再精准跳。`;
      }
    } else {
      // 全量读:序列结束,清零(提示抑制也一并重置,新序列是新交互)
      st.ranges = 0;
      st.bytes = 0;
      st.lastAt = now;
      st.nudgedAt = 0;
    }
    h.reads = { ...(h.reads || {}), [key]: st };
    return { history: h, context, accountTokens: extsOk ? Math.ceil(bytes / 4) : 0 };
  }

  // Bash:大输出提示
  const bytes = Number(resp.stdoutBytes) || (typeof resp.stdout === 'string' ? Buffer.byteLength(resp.stdout) : 0);
  if (bytes > config.bashDumpBytes && now - (h.lastBashNudgeAt || 0) > config.windowMs) {
    h.lastBashNudgeAt = now;
    return { history: h, context: `[code-index] 上条命令输出约 ${Math.round(bytes / 1024)} KB。若在翻找文件内容,改用 Read 的 offset/limit,或先 \`${searchCmd()} <关键词> --k 5\` 定位再精准读取。` };
  }
  return { history: h };
}

function respond(obj) {
  process.stdout.write(JSON.stringify(obj ?? {}));
}

/**
 * 同进程入口(Cursor 转发器用):解析载荷 → 判定 → 落状态/记账 → 输出 additionalContext。
 * 兼容两种载荷:ZCode(toolResponse.stdoutBytes/stdout)与 Cursor(tool_output 为字符串或 {output})。
 * opts: stateDir 覆盖状态目录(测试密闭);account=false 跳过记账(测试)。
 */
export async function runReadNudge({ stdinText, stateDir = path.join(DATA_DIR, 'read-guard'), account = true, statusRefresh = true, host } = {}) {
  let payload = {};
  try {
    payload = JSON.parse(String(stdinText != null ? stdinText : await new Promise((resolve) => {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { data += c; });
      process.stdin.on('end', () => resolve(data));
      process.stdin.on('error', () => resolve(data));
    }) || '{}'));
  } catch { return respond({}); }

  try {
    const config = nudgeConfig();
    // 会话标识各宿主不同:ZCode=sessionId/session_id;Cursor=conversation_id;取不到才用 unknown
    const sessionId = payload.sessionId || payload.session_id || payload.sessionID || payload.conversation_id || payload.conversationId || payload.thread_id || 'unknown';
    const stateFile = path.join(stateDir, `${String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80)}.reads.json`);
    const history = readJson(stateFile) || {};
    const now = Date.now();
    // Cursor:tool_output(字符串或 {output})归一为 stdout 口径
    let toolResponse = payload.toolResponse || payload.tool_response;
    if (!toolResponse && payload.tool_output != null) {
      const to = payload.tool_output;
      toolResponse = typeof to === 'string' ? { stdout: to }
        : (typeof to.output === 'string' ? { stdout: to.output, stdoutBytes: Number(to.outputBytes) || undefined } : to);
    }
    let toolName = payload.llm_tool_name || payload.llmToolName || payload.toolName || payload.tool_name;
    if (host === 'codex' && toolName === 'exec_command') toolName = 'Bash';
    if (host === 'opencode' || host === 'pi') {
      if (toolName === 'bash' || toolName === 'shell') toolName = 'Bash';
      if (toolName === 'read') toolName = 'Read';
    }
    const toolInput = payload.toolInput || payload.tool_input;
    const hookEv = payload.hookEventName || payload.hook_event_name;
    const r = evaluateNudge({
      hookEventName: hookEv,
      toolName,
      toolInput,
      toolResponse,
      history,
      now,
      config,
      statFile: (f) => {
        try {
          const st = fs.statSync(f);
          return st.isFile() ? { file: f, size: st.size, lines: countLines(f, st.size) } : null;
        } catch { return null; }
      },
      // X2/N5:宿主只给 stdoutBytes 无内容时,按盘上文件实存分类二进制(text/binary/unknown——拿不到=unknown 不计账)
      binaryProbe: (f) => {
        try {
          const st = fs.statSync(f);
          if (!st.isFile()) return null;
          return isBinaryFile(f, st.size);
        } catch { return null; }
      },
    });
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(r.history));
    } catch { /* 状态记不上不影响注入 */ }
    if (account && r.accountTokens > 0) {
      try { addReadInputTokens(r.accountTokens); } catch { /* 记账失败不影响注入 */ }
    }
    // 检索事件归属:Bash 里跑的 search.mjs 先落了无主 Search 事件;主会话的 PostToolUse 按命令原文认领,
    // 之后 modelStatus 才能对该事件做会话累计修正。子代理无钩子,检索事件保持无主(只记入口一次)。
    try {
      const cmd = toolInput?.command ?? toolInput?.cmd;
      if (account && sessionId !== 'unknown' && !/failure$/i.test(hookEv) && (toolName === 'Bash' || toolName === 'Shell') && typeof cmd === 'string' && cmd.includes('search.mjs')) {
        const ref = findSearchEventRef(readReadEvents(), cmd, Date.now());
        if (ref != null) appendReadEvent({ at: Date.now(), session: sessionId, host: host === 'trae' ? undefined : host, kind: 'SearchClaim', refAt: ref });
      }
    } catch { /* 认领失败不影响注入 */ }
    // 轮内状态句刷新(2026-11-04 用户拍板):新轮第一发请求完成后,真实模型已可查——
    // 注入最新一条状态句,模型回复末尾照抄的就是本轮模型(修"模型名滞后一轮");渲染过程顺带结算放大节约。
    // Cursor 成功事件不带 hook_event_name,按成功处理;失败事件不刷新。
    let context = r.context || '';
    if (statusRefresh && (!hookEv || hookEv === 'PostToolUse') && sessionId && sessionId !== 'unknown') {
      try {
        const { freshStatusLine } = await import('./turnStatus.mjs');
        const fresh = await freshStatusLine({ stateDir, sid: sessionId });
        // 2026-12-14 方案 A:仓内会话的 AGENTS.md 已含"原样附上"纪律,仓外自带动词(与 prompt-guard 同判据单源)。
        if (fresh) {
          const { withStatusDirective } = await import('./hosts/injectionShapes.mjs');
          let roots = null;
          try { roots = loadConfig({ soft: true })?.roots; } catch { /* 取不到 → 判为未覆盖,加动词 */ }
          const line = withStatusDirective(fresh, payload.cwd, roots);
          context = context ? `${context}\n${line}` : line;
        }
      } catch { /* 刷新失败不影响导航注入 */ }
    }
    // 旧转发器未传 host 时只回退注入形状,不能把默认值写入账本。
    const result = !context ? {} : wrapCoreInjection(host || 'zcode', hookEv || 'PostToolUse', context);
    respond(result);
    return result;
  } catch { respond({}); return {}; }
}

async function main() {
  const hostIdx = process.argv.indexOf('--host');
  const host = hostIdx >= 0 ? process.argv[hostIdx + 1] : process.env.CODE_INDEX_HOST;
  await runReadNudge({ host });
  process.exit(0);
}

const directRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (directRun) main();

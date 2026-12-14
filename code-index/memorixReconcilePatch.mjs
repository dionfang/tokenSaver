#!/usr/bin/env node
/**
 * memorixReconcilePatch.mjs —— 修 Memorix 维护任务 codegraph-refresh 的 `database is locked`(2026-12-13)。
 *
 * 根因(实弹 1.11.1 / 1.13.0):codegraph-refresh 每次都跑 CodeGraphStore.reconcileLocalImportTargets,它用
 * DEFERRED 事务「先读后写」——先把项目全部边读出来(本项目 4.95 万边 ≈370ms),再执行首条 UPDATE。WAL 下
 * 读快照建立后只要别的连接提交过一次,升级为写就立即返回 SQLITE_BUSY_SNAPSHOT,busy_timeout 完全不参与。
 * 生产写入均 6~7 次/秒、脉冲 10~13 次/秒,单次刷新撞车率 73%+;runner 内没有重试,任务级 8 次重试跑同一段代码。
 *
 * 修复(dist/ 下全部 bundle 逐个扫,只改含锚点的文件):
 *  1) reconcile 改「事务外读、事务内只写」:listEdges 与解析目标挪到事务外,事务里只剩 UPDATE 循环。
 *     写锁持有时间从 ≈370ms 读窗降到几十毫秒(实测别的写入者最大停顿 435ms → 63ms)。调用行原样不动——
 *     1.10.4/1.11.1 是裸 `tx();`,1.12.0+ 是 `retrySqliteBusySync(() => tx(), "…")` 包裹,两种都认;
 *     上游若自己改成 `tx.immediate()` 则视为已修,跳过。
 *  2) isTransientSqliteError 认 node:sqlite 的错误:打包用 --omit=optional 裁掉 better-sqlite3 后走
 *     node:sqlite,其错误 code 恒为 "ERR_SQLITE_ERROR",BUSY 家族只在 errcode(5/261/517/773,模 256 都等于 5);
 *     上游判定只匹配 /^SQLITE_BUSY/,于是 1.12.0+ 的 retrySqliteBusySync 在我们的构建下一次都不重试。
 *     老版本 Node 没有 errcode 属性时该判定恒 false,行为等同未打补丁。
 *     ⚠️ 只改这一处不够:持续写入下 3 次立即重试照样全撞(实测 0/20),必须与事务模式修复一起打。
 *  3) 兼容层(bun-sqlite-compat)默认事务模式 DEFERRED→IMMEDIATE:上游所有「先读后写」事务
 *     (recordCodeStateSnapshot、upsertObservationRefs 的条件读、long-term 状态迁移、graph-store、mini-skill、
 *     media 等)都经 db.transaction(fn) 的默认入口,DEFERRED 读快照后被别的连接提交过就立即 BUSY_SNAPSHOT。
 *     改默认为 IMMEDIATE 后事务一开始就拿写锁(受 busy_timeout 约束、可排队),读→写不再因快照失效秒败。
 *     取证:全部事务回调要么首操作即写、要么先读后写,无大读取量纯读事务,全局改默认无读性能回归;
 *     上游 claimTask 已用 .immediate()(注释「acquire write lock before reading」),此改与其同模式。
 *     只改默认入口,.deferred/.immediate/.exclusive 显式变体不动。reconcile 仍保留「事务外读」以缩短持锁。
 *
 * 实测(生产库只读快照副本 + 仓库只读副本 + 每 50ms 一提交的并发写入者 + 真实 maintenance-runner,各 20 次):
 *  未打 0/20;仅 reconcile+判定(无兼容层)1.10.4 20/20、1.11.1 14/20、1.13.0 19/20(残余失败=recordCodeStateSnapshot
 *  等其余先读后写事务);三处全打后 1.10.4/1.11.1/1.13.0 均 20/20(见 test 与 fix-log)。
 *
 * 幂等:已打 changed=false。计数守卫:reconcile、判定、兼容层三处各须至少一个 bundle 命中(已打也算),单个 bundle 里
 * reconcile 事务与兼容层默认入口各须恰好 1 处;对不上原文 fail-loud,一个文件都不写。改动的文件写入前先过 node --check。
 * ⚠️ 上游文本一变(如 1.11.1 → 1.12.0 的调用行被包了一层)就会 fail-loud,需人工对锚点后再放行——有意为之。
 * stage/init 重装会重打。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** reconcile 的待写数组:事务外读出的目标先落这里,事务里只写。同时是「已打过」的识别标记。 */
export const RECONCILE_PENDING = '__memorixReconcilePending';
/**
 * reconcile 事务锚:tx 定义行 + 回调首两行。回调在全包唯一——impactSlice 也遍历 listEdges,
 * 但它循环体首行是 const endpoints,所以只锚 for 行不够。bundler 会改写变量名(update2 等),一律捕获不写死。
 */
const RECONCILE_ANCHOR = new RegExp([
  '([ \\t]*)const (tx\\d*) = this\\.db\\.transaction\\(\\(\\) => \\{(\\r?\\n)',
  '[ \\t]*for \\(const edge of this\\.listEdges\\(projectId\\)\\) \\{\\r?\\n',
  '([ \\t]*if \\(edge\\.type !== ["\']imports["\'] \\|\\| !edge\\.fromFileId\\) continue;)\\r?\\n',
  '([\\s\\S]*?)',
  '([ \\t]*)\\}\\r?\\n[ \\t]*\\}\\);',
].join(''), 'g');
/** 回调体最后一条语句必须是 updateN.run(...); */
const UPDATE_LINE = /([ \t]*)(update\d*)\.run\((.*)\);[ \t]*\r?\n$/;
/** 上游已自行改成 IMMEDIATE 的调用形态。 */
const CALLED_IMMEDIATE = /\.immediate\(\)/;
/** 判定函数定义:参数名会被 bundler 改写(1.13.0 的 cli/index.js 里成 error40),不写死。 */
const PREDICATE_DEF = /function isTransientSqliteError\((\w+)\) \{/g;
/** 上游判定只认 better-sqlite3 形态的 code。 */
export const PREDICATE_OLD = 'return /^SQLITE_BUSY(?:_|$)/i.test(code);';
/** 打后:node:sqlite 形态下 errcode 模 256 等于 5(SQLITE_BUSY 家族;LOCKED 不在内)才算可重试。 */
export const PREDICATE_NEW = (param) => `return /^SQLITE_BUSY(?:_|$)/i.test(code) || Number(${param}?.errcode) % 256 === 5;`;
const PREDICATE_DONE = 'errcode) % 256 === 5;';
/** 定义之后到 return 的最大距离(超出说明函数体已变样)。 */
const PREDICATE_WINDOW = 400;

/**
 * 兼容层(bun-sqlite-compat)默认事务模式锚:db.transaction(fn) 返回的可调用对象默认走 DEFERRED。
 * 上游所有「先读后写」事务(recordCodeStateSnapshot、upsertObservationRefs 的条件读、long-term 状态迁移、
 * graph-store、mini-skill、media 等)都经此默认入口,DEFERRED 读快照后被别的连接提交过就立即 BUSY_SNAPSHOT。
 * 改默认为 IMMEDIATE:事务一开始就拿写锁(受 busy_timeout 约束、可排队),读→写不再因快照失效而秒败。
 * 取证:全部事务回调要么首操作即写、要么先读后写,无大读取量纯读事务,故全局改默认无读性能回归;
 * 上游 claimTask 已用 .immediate()(注释「acquire write lock before reading」),此改与其同模式。
 * 只改默认入口,.deferred/.immediate/.exclusive 显式变体不动。每 bundle 恰 1 处。
 */
export const COMPAT_DEFAULT_OLD = 'const transaction = (...args) => run("DEFERRED", args);';
export const COMPAT_DEFAULT_NEW = 'const transaction = (...args) => run("IMMEDIATE", args);';

function count(hay, needle) {
  if (!needle) return 0;
  return hay.split(needle).length - 1;
}

/** 单个文件的 reconcile 变换。返回 {seen, src?} 或 {fail}。 */
function reconcileSource(src, label) {
  if (src.includes(RECONCILE_PENDING)) {
    const n = count(src, `const ${RECONCILE_PENDING} = [];`);
    return n === 1 ? { seen: true } : { fail: `reconcile-marker-count:${label}:${n}` };
  }
  if (!src.includes('reconcileLocalImportTargets(')) return { seen: false };
  const found = [...src.matchAll(RECONCILE_ANCHOR)];
  if (found.length === 0) {
    // 方法还在却对不上原文 → 上游漂移;连方法名都没了的整体漂移由调用方按「零命中」兜底
    return src.includes('reconcileLocalImportTargets(projectId) {') ? { fail: `reconcile-pattern-miss:${label}` } : { seen: false };
  }
  if (found.length > 1) return { fail: `reconcile-count:${label}:${found.length}` };
  const m = found[0];
  const [, indTx, tx, eol, ifLine, body, indClose] = m;
  // 紧跟回调之后的调用必须就是这个 tx(裸调或 retrySqliteBusySync 包裹)
  const after = src.slice(m.index + m[0].length, m.index + m[0].length + 200);
  const call = new RegExp(`^\\s*(retrySqliteBusySync\\(\\(\\) => )?${tx}(\\.immediate)?\\(\\)(, |;)`).exec(after);
  if (!call) return { fail: `reconcile-call-pattern-miss:${label}` };
  if (call[2]) return { seen: true }; // 上游已自己用 immediate,不动
  const update = UPDATE_LINE.exec(body);
  if (!update) return { fail: `reconcile-update-pattern-miss:${label}` };
  const newBody = `${body.slice(0, update.index)}${update[1]}${RECONCILE_PENDING}.push([${update[3]}]);${eol}`;
  const next = [
    `const ${RECONCILE_PENDING} = [];`,
    'for (const edge of this.listEdges(projectId)) {',
    ifLine,
    `${newBody}${indClose}}`,
    `const ${tx} = this.db.transaction(() => {`,
    `  for (const pair of ${RECONCILE_PENDING}) ${update[2]}.run(pair[0], pair[1]);`,
    '});',
  ].join(`${eol}${indTx}`);
  return { seen: true, src: `${src.slice(0, m.index)}${indTx}${next}${src.slice(m.index + m[0].length)}` };
}

/** 单个文件的判定函数变换。返回 {seen, src?} 或 {fail}。 */
function predicateSource(src, label) {
  if (!src.includes('isTransientSqliteError')) return { seen: false };
  let out = '';
  let last = 0;
  let seen = 0;
  for (const m of src.matchAll(PREDICATE_DEF)) {
    seen++;
    if (src.slice(m.index, m.index + PREDICATE_WINDOW).includes(PREDICATE_DONE)) continue; // 已打过
    const at = src.indexOf(PREDICATE_OLD, m.index);
    if (at < 0 || at - m.index > PREDICATE_WINDOW) return { fail: `predicate-pattern-miss:${label}` };
    out += `${src.slice(last, at)}${PREDICATE_NEW(m[1])}`;
    last = at + PREDICATE_OLD.length;
  }
  return seen ? { seen: true, ...(out ? { src: out + src.slice(last) } : {}) } : { seen: false };
}

/** 单个文件的兼容层默认事务变换(DEFERRED→IMMEDIATE)。返回 {seen, src?} 或 {fail}。 */
function compatSource(src, label) {
  const nOld = count(src, COMPAT_DEFAULT_OLD);
  const nNew = count(src, COMPAT_DEFAULT_NEW);
  if (nOld === 0 && nNew === 0) return { seen: false };
  if (nOld > 1) return { fail: `compat-default-count:${label}:${nOld}` };
  if (nOld === 0) return { seen: true }; // 已打过
  return { seen: true, src: src.replace(COMPAT_DEFAULT_OLD, COMPAT_DEFAULT_NEW) };
}

/** dist 文件语法检查:按 stdin 喂给 node --check,不落临时文件。memorix 包是 ESM,只有 .cjs 按 CommonJS 解析。 */
export function memorixDistSyntaxOk(src, file) {
  const inputType = String(file).endsWith('.cjs') ? 'commonjs' : 'module';
  const r = spawnSync(process.execPath, ['--input-type=' + inputType, '--check'], {
    input: src, encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
  });
  return r.status === 0;
}

/** 给 Memorix 包打 SQLite 锁补丁:扫描 dist/ 下全部 .js/.mjs/.cjs(同构 bundle 在 1.10.4 有 7 份、
 *  1.11.1 起 8 份——cli/index、cli/hook-runtime、maintenance-runner、vector-backfill-runner、
 *  media-audio/video-runner、index、sdk),只改含锚点的文件。
 *  返回 {ok, changed, files?, reason?};任何一处对不上原文或语法检查不过,都不写文件。
 *  syntaxOk 注入供单测(默认真跑 node --check)。 */
export function patchMemorixReconcileLock(cliPath, { syntaxOk = memorixDistSyntaxOk } = {}) {
  if (!cliPath || !fs.existsSync(cliPath)) return { ok: false, reason: 'missing', changed: false };
  const distDir = path.dirname(path.dirname(cliPath));
  const targets = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|mjs|cjs)$/.test(e.name)) targets.push(p);
    }
  };
  walk(distDir);

  const next = [];
  let reconcileSeen = 0;
  let predicateSeen = 0;
  let compatSeen = 0;
  for (const file of targets) {
    const src = fs.readFileSync(file, 'utf8');
    const label = path.relative(distDir, file).split(path.sep).join('/');
    const r = reconcileSource(src, label);
    if (r.fail) return { ok: false, reason: r.fail, changed: false };
    const out = r.src || src;
    const p = predicateSource(out, label);
    if (p.fail) return { ok: false, reason: p.fail, changed: false };
    const out2 = p.src || out;
    const c = compatSource(out2, label);
    if (c.fail) return { ok: false, reason: c.fail, changed: false };
    const merged = c.src || out2;
    if (r.seen) reconcileSeen++;
    if (p.seen) predicateSeen++;
    if (c.seen) compatSeen++;
    if (merged !== src) next.push([file, merged, label]);
  }
  if (reconcileSeen === 0) {
    return { ok: false, reason: 'reconcile-pattern-miss: dist 下没有任何 bundle 命中 reconcile 事务(上游原文已变)', changed: false };
  }
  if (predicateSeen === 0) {
    return { ok: false, reason: 'predicate-pattern-miss: dist 下没有任何 bundle 命中 isTransientSqliteError(上游原文已变)', changed: false };
  }
  if (compatSeen === 0) {
    return { ok: false, reason: 'compat-default-pattern-miss: dist 下没有任何 bundle 命中兼容层默认事务(上游原文已变)', changed: false };
  }
  for (const [file, src, label] of next) {
    if (!syntaxOk(src, file)) return { ok: false, reason: `syntax-check-fail:${label}`, changed: false };
  }
  if (next.length === 0) return { ok: true, changed: false };
  for (const [file, src] of next) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, src);
    fs.renameSync(tmp, file);
  }
  return { ok: true, changed: true, files: next.map(([, , label]) => label) };
}

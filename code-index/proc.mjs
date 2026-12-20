/**
 * 进程/锁/后台拉起。auto、embed、warm、hooks 共用同一套判定,避免各文件各写一份 pidAlive。
 * 锁与 pid 文件都是 {pid,ts};超过 LOCK_TTL_MS 视为陈旧(防 PID 重用)。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export const LOCK_TTL_MS = 6 * 60 * 60 * 1000;

export function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === 'EPERM'; }
}

export function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return null; }
}

export function takeJsonLock(lockPath, { ttlMs = LOCK_TTL_MS } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  // wx-first(2026-11-10 二次审计 P1-5):先尝试原子创建,存在才走"读-验陈-清-重试"一次,
  // 消除"读旧锁→unlink→open(wx)"之间他人新锁被误删的 TOCTOU 窗口。
  // ttlMs 可覆盖(2026-12-20 S1-N1):短锁(如健康表毫秒级临界区)用短租期,防存活外部 PID 持锁 6h 才回收。
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return false;
      // 2026-12-20 T4:陈旧锁回收必须串行化(reap 锁),否则两个等待者先后判陈旧 → B unlink 后建新锁,
      // C 再 unlink 把 B 的新锁删掉 → 双持有者(实测 memorix 捕获串行断言偶发倒序 13ms)。
      // 只让持 reap 锁的那一个进程复核+删锁;其他等待者让行(返回 false 由调用方重试)。
      const reap = lockPath + '.reap';
      let reapFd = null;
      try { reapFd = fs.openSync(reap, 'wx'); } catch {
        // reap 锁残留(持者崩溃)超 2s 才强制回收,防卡死
        try {
          if (Date.now() - fs.statSync(reap).mtimeMs > 2000) { fs.unlinkSync(reap); reapFd = fs.openSync(reap, 'wx'); }
        } catch { /* 对手已清或仍新鲜:让行 */ }
        if (reapFd == null) return false;
      }
      try {
        let raw = null;
        try { raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch { /* 锁文件损坏/半写 */ }
        // 空/半写锁文件不再一律当陈旧——openSync('wx') 建文件与 writeFileSync 写内容之间存在
        // 微秒级窗口,对手此刻读到空内容会把「新鲜锁」当陈旧删掉。解析失败看 mtime:1s 内视为新鲜不删,超 1s 才按损坏回收。
        let corruptFresh = false;
        if (!raw) {
          try { corruptFresh = Date.now() - fs.statSync(lockPath).mtimeMs < 1000; } catch { /* 已消失→按陈旧走 */ }
        }
        const stale = !raw ? !corruptFresh : (!pidAlive(raw.pid) || !Number.isFinite(raw.ts) || Date.now() - raw.ts >= ttlMs);
        if (stale) {
          try { fs.unlinkSync(lockPath); } catch { /* 对手已清→下轮 wx 直接成功 */ }
        } else return false;
      } finally {
        try { fs.closeSync(reapFd); } catch { /* 已关 */ }
        try { fs.unlinkSync(reap); } catch { /* 已删 */ }
      }
    }
  }
  return false;
}

/** 只删除本进程持有的锁。晚退出的旧进程不能删掉后任已经写上的锁。 */
export function releaseJsonLock(lockPath, ownerPid = process.pid) {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (Number(raw?.pid) !== Number(ownerPid)) return false;
  } catch { return false; }
  try { fs.unlinkSync(lockPath); return true; } catch { return false; }
}

/** 解析 Windows WMI CreationDate → 毫秒时间戳。
 *  实弹坑(2026-11-25):ConvertTo-Json 把 CreationDate 序列化成 "/Date(1794790424141)/"
 *  (WMI DMTF 形态),不是 ISO 串 → Date.parse 直接 NaN。三形态都认,认不出返 null。 */
export function parseWinCreationDate(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v);
  const m = s.match(/\/Date\((-?\d+)\)\//);
  if (m) return Number(m[1]);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/**
 * 找本模块脚本的运行中进程(孤儿清扫/看护去重用)。
 * 返回 [{pid, cmd}]。Windows 走 WQL 一把取全 node 进程再在 JS 里过滤;
 * moduleDir 用来只认"本模块目录下的同名脚本"(别的项目同名脚本不算)。
 */
export function findNodeScriptProcesses({ scriptNames = [], moduleDir = '', platform = process.platform, withStartedAt = false }) {
  const out = [];
  const dir = String(moduleDir || '').split(/[\\/]/).join('/');
  const want = scriptNames.map(String).filter(Boolean);
  if (!want.length) return out;
  try {
    if (platform === 'win32') {
      const filters = want.map((s) => `CommandLine LIKE '%${s}%'`).join(' OR ');
      const sel = withStartedAt ? 'ProcessId,CommandLine,CreationDate' : 'ProcessId,CommandLine';
      const q = `Get-CimInstance Win32_Process -Filter "Name='node.exe' AND (${filters})" | Select-Object ${sel} | ConvertTo-Json -Compress`;
      const r = spawnSync('powershell', ['-NoProfile', '-Command', q], { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 1 << 24 });
      const parsed = JSON.parse(String(r.stdout || '[]').trim() || '[]');
      const list = Array.isArray(parsed) ? parsed : [parsed];
      for (const p of list) {
        const pid = Number(p && p.ProcessId);
        const cmd = String((p && p.CommandLine) || '');
        if (!pid || !cmd) continue;
        const norm = cmd.split(/[\\/]/).join('/');
        if (dir && !norm.includes(dir)) continue;
        if (!want.some((s) => norm.includes(s))) continue;
        const rec = { pid, cmd: norm };
        if (withStartedAt) {
          rec.startedAt = parseWinCreationDate(p && p.CreationDate);
        }
        out.push(rec);
      }
    } else {
      const r = spawnSync('pgrep', ['-f', want.join('|')], { encoding: 'utf8', timeout: 8000 });
      for (const line of String(r.stdout || '').split(/\r?\n/)) {
        const pid = Number(line.trim());
        if (!pid) continue;
        let cmd = '';
        try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { continue; }
        const norm = cmd.split(/[\\/]/).join('/');
        if (dir && !norm.includes(dir)) continue;
        if (!want.some((s) => norm.includes(s))) continue;
        const rec = { pid, cmd: norm };
        if (withStartedAt) {
          try {
            const st = fs.statSync(`/proc/${pid}`);
            rec.startedAt = Math.floor(st.birthtimeMs || st.mtimeMs);
          } catch { rec.startedAt = null; }
        }
        out.push(rec);
      }
    }
  } catch { /* 枚举失败:当没有(fail-open,下轮自愈) */ }
  return out;
}

/**
 * 布局无关的常驻候选排序(20261218 修 S16-F1):findNodeScriptProcesses 的 moduleDir 是排除语义
 * ("别的项目同名脚本不算"),双布局机上按开发仓目录过滤会漏认安装版常驻
 * (Program Files/%LOCALAPPDATA% 下的 resources/node_modules/code-index)→ 客户端接管机探活恒假阴性。
 * 用法:调用方**不传 moduleDir** 全量扫,把命中交给本函数按「cmdline 含 code-index 目录段」过滤,
 * preferDirs(开发仓 code-index 目录)命中排前。返回排序后的候选数组(过滤掉非 TokenSaver 布局的同名脚本)。
 */
export function rankResidentCandidates(hits, preferDirs = []) {
  const prefs = (Array.isArray(preferDirs) ? preferDirs : [preferDirs])
    .map((d) => String(d || '').split(/[\\/]/).join('/')).filter(Boolean);
  const ranked = (hits || []).filter((p) => /[\\/]code-index[\\/]/.test(String((p && p.cmd) || '')));
  ranked.sort((a, b) => {
    const ra = prefs.some((d) => a.cmd.includes(d)) ? 0 : 1;
    const rb = prefs.some((d) => b.cmd.includes(d)) ? 0 : 1;
    return ra - rb;
  });
  return ranked;
}

/** 分离后台 node 脚本,stdout/stderr 追加到 logAbs。调用方负责 unref 后的语义。args 可传附加参数。 */
export function spawnLogged(scriptAbs, logAbs, cwd, args = []) {
  fs.mkdirSync(path.dirname(logAbs), { recursive: true });
  const logFd = fs.openSync(logAbs, 'a');
  try {
    const child = spawn(process.execPath, [scriptAbs, ...args], {
      cwd,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    child.unref();
    return child;
  } finally { fs.closeSync(logFd); } // spawn 同步抛错也关 fd(2026-11-10 审计修复)
}

/**
 * 原子写(2026-11-10 审计修复):同目录 tmp + rename(Windows rename 覆盖已存在目标),崩溃不留半截文件。
 * 失败先清 tmp 再抛出。跨进程并发仍由调用方按需上 takeJsonLock;单进程内覆盖写点全部应改走本函数。
 * 2026-11-11 补 fsync:tmp 数据先落盘再 rename——掉电/异常关机时 NTFS 只保 rename 元数据、不保数据块,
 * 无 fsync 会留下"大小对、内容全 NUL"的空账(11-11 0:20 断电实证,rename 原子性只防并发撕裂不防掉电)。
 */
export function atomicWriteFileSync(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* 未开成 */ }
    try { fs.unlinkSync(tmp); } catch { /* tmp 已不在 */ }
    throw e;
  }
  try { fs.closeSync(fd); } catch { /* 已关 */ }
  // Windows 覆盖式 rename 偶发 EPERM/EBUSY(防病毒/索引器/并发读短暂占用目标文件)→ 有限次同步退避重试
  // (仅错误路径,热路径零开销)。实证:modelRouteProxy.test B3 flake——注入一次 EPERM 即复现「限流模型未冷却」
  // (markHealth 静默吞错,下一轮又打刚 429 的坏模型)。20261119 修复。
  for (let t = 0; ; t++) {
    try { fs.renameSync(tmp, file); break; }
    catch (e) {
      const transient = !!(e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES'));
      if (!transient || t >= 3) { try { fs.unlinkSync(tmp); } catch { /* tmp 已不在 */ } throw e; }
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (t + 1)); } catch { /* 无 SAB 支持时直接下一轮 */ }
    }
  }
}

/** JSON 原子写(2 空格缩进,与既有 writeFileSync(JSON.stringify(x, null, 2)) 口径一致)。 */
export function atomicWriteJsonSync(file, obj, space = 2) {
  atomicWriteFileSync(file, JSON.stringify(obj, null, space));
}

/** crash-tail 安全 JSONL append(20261127 修 P1 S12-N1/N3):既有文件末字节非换行(进程崩溃留半行)时
 *  先补一个换行再写,保证首条新记录独立可解析,不粘到半行上。空文件/正常换行结尾零额外开销。
 *  只读末字节(O(1)),不整读文件。调用方自行 catch(记账旁路不阻断主流程)。 */
export function appendJsonlCrashSafe(file, text) {
  let needNL = false;
  try {
    const st = fs.statSync(file);
    if (st.size > 0) {
      const fd = fs.openSync(file, 'r');
      try {
        const b = Buffer.alloc(1);
        fs.readSync(fd, b, 0, 1, st.size - 1);
        needNL = b[0] !== 0x0a;
      } finally { fs.closeSync(fd); }
    }
  } catch { /* 文件不存在=空,直接写 */ }
  fs.appendFileSync(file, (needNL ? '\n' : '') + text);
}

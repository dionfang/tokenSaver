/**
 * hosts/claude-desktop.mjs — Claude Desktop 的 MCP 配置文件路径解析(2026-12-15)。
 *
 * 为什么单独一个模块而不是进 hosts/index.mjs 注册表:Desktop 主界面**没有 settings.json 命令钩子**
 * (只有它内嵌的 Code 会话走 ~/.claude/settings.json,那已被既有 claude-code 宿主覆盖),而 HostSpec 契约
 * 要求每个宿主必须有非空 hookPlan(test/hooks/hostSpec.test.mjs 契约 1/2)。Desktop 只做 MCP,故走独立通道,
 * 与 claude-code 共用「Claude Code」面板行(托盘不新增行)。
 *
 * 路径形态(2026-12-15 本机 MSIX 商店版 19.9903.1 实弹 + app.asar 实证):
 *   - 新布局(应用「移动用户数据」后): %LOCALAPPDATA%\Claude-Data\<包族名>\claude_desktop_config.json
 *     包族名动态(如 claude_pzs8sxrjxfjjc),**禁止写死**——扫目录取含配置文件者,多份取 mtime 最新。
 *   - 旧布局(未移动 / 老版本残留): %APPDATA%\Claude\claude_desktop_config.json
 *     (Claude-Data/README.txt 载明「Older files of Claude's may also be left in %APPDATA%\Claude」)
 *   - 显式覆盖: env.CLAUDE_USER_DATA_DIR(app.asar 中 `process.env.CLAUDE_USER_DATA_DIR` → userData 根)
 *
 * Desktop 要求 MCP server 用 command 而非 URL(asar 提示串「MCP servers in claude_desktop_config.json
 * need a command, not a URL」),我方 memorixMcpServerEntry 形态 {command,args,env} 天然兼容。
 *
 * 叶子模块:只 import node 内置(满足 hostSpec.test.mjs 契约 9e 的 hosts/ 目录扫描)。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CONFIG_NAME = 'claude_desktop_config.json';

/** 读目录失败/不存在 → 空数组(宿主未装,调用方 fail-open)。 */
function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  } catch { return []; }
}

function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return -Infinity; }
}

/** 包族目录里能证明「这就是 Claude Desktop 的 userData」的特征文件(没有配置文件时用它判定已装)。
 *  纯空目录不算——不对任意 claude_* 空壳建配置文件。 */
const DATA_DIR_MARKERS = ['Local State', 'Preferences', 'config.json', 'window-state.json', 'claude-code-sessions'];

function looksLikeClaudeData(dir) {
  if (fs.existsSync(path.join(dir, CONFIG_NAME))) return true;
  return DATA_DIR_MARKERS.some((m) => fs.existsSync(path.join(dir, m)));
}

/**
 * 解析 Claude Desktop 的 MCP 配置文件位置。
 * @param {{home?: string, env?: NodeJS.ProcessEnv, localAppData?: string, appData?: string}} opts
 *   home/appData/localAppData 可注入供单测(避免碰真机);env 缺省读 process.env。
 * @returns {{dir: string, file: string, layout: 'env'|'moved'|'legacy'}|null} 未装=null
 */
export function resolveClaudeDesktopConfig({ home = os.homedir(), env = process.env, localAppData = null, appData = null } = {}) {
  // 1) 显式覆盖:CLAUDE_USER_DATA_DIR 指向 userData 根,配置文件在其下(应用支持该 env 改数据目录)
  const override = typeof env.CLAUDE_USER_DATA_DIR === 'string' ? env.CLAUDE_USER_DATA_DIR.trim() : '';
  if (override) {
    const file = path.join(override, CONFIG_NAME);
    // 目录存在即认(配置文件可能尚未生成——首次启动前;写入侧会新建),目录不在则继续回落
    if (fs.existsSync(override)) return { dir: override, file, layout: 'env' };
  }
  // 2) 新布局:%LOCALAPPDATA%\Claude-Data\claude_*\claude_desktop_config.json(包族名动态)
  const localRoot = localAppData
    || (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim())
    || (home ? path.join(home, 'AppData', 'Local') : null);
  if (localRoot) {
    const dataRoot = path.join(localRoot, 'Claude-Data');
    // 只认 claude_* 包族目录;命中判据=有配置文件或 userData 特征文件(纯空目录不算,不对空壳建配置);
    // 多份并存时取「有配置文件者优先,其次 mtime 最新」(与 virtualProvider 扫 v2 目录同口径)
    const candidates = listDirs(dataRoot)
      .filter((d) => /^claude_/i.test(path.basename(d)))
      .filter(looksLikeClaudeData)
      .map((d) => ({ dir: d, file: path.join(d, CONFIG_NAME), has: fs.existsSync(path.join(d, CONFIG_NAME)) }))
      .sort((a, b) => (b.has - a.has) || (mtimeOf(b.file) - mtimeOf(a.file)));
    if (candidates.length) return { dir: candidates[0].dir, file: candidates[0].file, layout: 'moved' };
  }
  // 3) 旧布局:%APPDATA%\Claude\claude_desktop_config.json
  const roamingRoot = appData
    || (typeof env.APPDATA === 'string' && env.APPDATA.trim())
    || (home ? path.join(home, 'AppData', 'Roaming') : null);
  if (roamingRoot) {
    const dir = path.join(roamingRoot, 'Claude');
    const file = path.join(dir, CONFIG_NAME);
    if (looksLikeClaudeData(dir)) return { dir, file, layout: 'legacy' };
  }
  return null; // 宿主未装
}

/** Desktop 侧 MCP 条目宿主 id(仅作内部键与日志标签,不进 HOSTS 注册表)。 */
export const CLAUDE_DESKTOP_ID = 'claude-desktop';

/** 显示名(init/uninit 日志与面板悬停文案用)。 */
export const CLAUDE_DESKTOP_LABEL = 'Claude Desktop';

export { CONFIG_NAME as CLAUDE_DESKTOP_CONFIG_NAME };


#!/usr/bin/env node
/**
 * snapshot-refresh.mjs — 会话/每轮钩子守卫:同步宿主自定义上游,只保鲜已接入端的虚拟 auto 条目。
 *
 * 背景:代理(modelRouteProxy.mjs)每请求读 data/routing/proxy-upstreams.json 做"模型→供应商"库存与转发解析,
 * 但该快照原先只在手动跑 `node modelRouteProxy.mjs --snapshot-upstreams` 时重抓;用户改完 provider_config
 * 若不重跑,新模型不在库存 → 路由链匹配不到、请求落兜底。本脚本由 SessionStart hook 自动执行,等价于重跑该命令,
 * 临时文件写入 + 校验 + 同目录原子替换。配置损坏保留该端库存;合法空清单和删除配置须撤销旧库存。
 *
 * 幂等:逐文件比对时间、大小及存在性,包括协议配置与接线标记。未变化时不重抓、不播种。
 * 挂载:SessionStart(每次新会话/恢复)+ UserPromptSubmit(每轮消息,mtime 快路径零开销,
 *      解决"会话中途改模型清单"场景)。stdout 恒 {}——本脚本只做同步,永不注入上下文。
 * 出口:始终以退出码 0 结束(hook 失败不该阻断会话),刷新与失败原因写进同目录 snapshot-refresh.log。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR, PROXY_PORT, QODER_USER_DIR } from './config.mjs';
import { snapshotUpstreams } from './modelRouteProxy.mjs';
import { ensureVirtualProviderEntry, ensureAutoEntryOnV2Dir, normalizeAutoProtocol, resolveZcodeV2Dir } from './virtualProvider.mjs';
import { HOSTS, ROUTING_HOST_IDS } from './hosts/index.mjs';
import { bridgeInstalled } from './hostInstall.mjs';
import { parseOpenCodeConfig } from './hosts/opencode.mjs';
import { TOKENSAVER_PROVIDERS_FILE } from './tokensaverPool.mjs'; // TokenSaver 独立自定义模型源(2026-12-16):统一清单第二来源
import { atomicWriteFileSync } from './proc.mjs';

// 变更守卫同走路径自适应(2026-11-08):与快照本体(snapshotUpstreams→resolveZcodeV2Dir)同源,
// 否则迁移数据路径后守卫仍盯旧 ~/.zcode/v2 的陈旧副本——mtime 恒不变,新路径改模型清单永不触发重抓。
const home = os.homedir();
const zcodeV2Dir = resolveZcodeV2Dir().dir;
const configFile = path.join(DATA_DIR, 'code-index.config.json');
const files = {
  zcode: path.join(zcodeV2Dir, 'provider_config.json'),
  qoder: path.join(home, QODER_USER_DIR, 'settings.json'),
  pi: path.join(home, '.pi', 'agent', 'models.json'),
  opencode: HOSTS.opencode.mcpPathOf(home), // 与宿主共用 json/jsonc 优先序
  codex: path.join(DATA_DIR, 'routing', 'codex-pool.json'), // Codex auto 池单源(2026-12-15 B 案):改池即重抓快照
  tokensaver: TOKENSAVER_PROVIDERS_FILE, // TokenSaver 独立自定义模型源(2026-12-16):改文件即重抓快照(面板维护界面后续)
};
const bridgeHosts = ROUTING_HOST_IDS.filter((id) => HOSTS[id].bridgeKind);
const zcodeHooks = HOSTS.zcode.configPathOf(home);
const SNAP_FILE = path.join(DATA_DIR, 'routing', 'proxy-upstreams.json');
const TMP_FILE = SNAP_FILE + '.' + process.pid + '.tmp'; // pid 命名:UserPromptSubmit 每轮跑,防两会话同轮并发互踩
const LOG_FILE = path.join(path.dirname(SNAP_FILE), 'snapshot-refresh.log');

function log(line) {
  try { fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${line}\n`); } catch { /* 日志失败不影响主流程 */ }
}

function readJson(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return file === files.opencode ? parseOpenCodeConfig(raw) : JSON.parse(raw);
  } catch { return null; }
}

function sourceStamp() {
  const watched = [...Object.values(files), configFile, zcodeHooks, ...bridgeHosts.map((id) => HOSTS[id].configPathOf(home))];
  return watched.map((file) => {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return st ? [path.extname(file), st.mtimeMs, st.size] : null;
  });
}

const record = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function validSource(id, cfg) {
  // 损坏判定在 readJson 之后:坏文件返回 null ⇒ 调用方按「文件损坏」走 retainHosts(保留旧库存)。
  if (id === 'codex' || id === 'tokensaver') return record(cfg) && Array.isArray(cfg.providers); // 池/独立源文件形态=providers 数组(与宿主 settings 的 record 形态不同)
  if (!record(cfg)) return false;
  if (id === 'zcode') return Array.isArray(cfg.config?.providerConfigRules?.providerRules);
  if (id === 'opencode' && 'provider' in cfg && !record(cfg.provider)) return false;
  return !('providers' in cfg) || record(cfg.providers);
}

// init --hooks 是单次选择,并无持久目标列表。只凭宿主目录存在不能授权补种。
function hasSnapshotHook(events) {
  const groups = events?.UserPromptSubmit;
  return Array.isArray(groups) && groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) =>
    [h?.command, ...(Array.isArray(h?.args) ? h.args : [])].some((s) => /(?:^|[/\\])snapshot-refresh\.mjs["']?$/.test(s))));
}

function refreshAuto(configs, resolvedAutoProtocol) {
  for (const name of bridgeHosts) {
    if (!configs[name] || !bridgeInstalled(name, home)) continue;
    try {
      const r = HOSTS[name].routing.seedAuto({ home, proxyPort: PROXY_PORT, protocol: resolvedAutoProtocol, writeFile: atomicWriteFileSync });
      if (r?.seeded || r?.refreshed) log(`${name} virtual-provider: ${r.note}`);
    } catch (e) { log(`${name} virtual-provider FAILED: ${e && e.message || e}`); }
  }
  const rules = configs.zcode?.config?.providerConfigRules?.providerRules;
  if (rules && hasSnapshotHook(readJson(zcodeHooks)?.hooks?.events)) {
    try {
      // 迁移 v2Dir 时按同一协议补种,不覆盖已有的 auto×倍率。
      if (!rules.some((r) => r?.providerId === 'tokenSaverModel')) {
        const rate = readJson(path.join(DATA_DIR, 'usage', 'auto-blend.json'))?.globalRate;
        const heal = ensureAutoEntryOnV2Dir({ rate, zcodeV2Dir, autoProtocol: resolvedAutoProtocol });
        if (heal.seeded) log(`auto-entry self-healed: ${heal.file}`);
      }
      const vp = ensureVirtualProviderEntry({ zcodeV2Dir, autoProtocol: resolvedAutoProtocol });
      if (vp.refreshed) log(`virtual-provider synced: ${vp.note}`);
    } catch (e) { log(`virtual-provider sync FAILED: ${e.message}`); }
  }
  if (hasSnapshotHook(configs.qoder?.hooks)) {
    try {
      const vq = ensureVirtualProviderEntry({ qoder: true, providerId: 'tokensaver-auto', baseUrl: `http://127.0.0.1:${PROXY_PORT}/apps/qoder`, autoProtocol: resolvedAutoProtocol });
      if (vq.refreshed) log(`qoder virtual-provider synced: ${vq.note}`);
    } catch (e) { log(`qoder virtual-provider sync FAILED: ${e.message}`); }
  }
}

function main() {
  const snap = readJson(SNAP_FILE);
  // 端口分域升级、旧快照无逐文件指纹、配置被删除均须重抓。
  if (Number(snap?.proxyPort) === PROXY_PORT && JSON.stringify(snap.sourceStamp) === JSON.stringify(sourceStamp())) return;
  const configs = {};
  const retainHosts = [];
  for (const [id, file] of Object.entries(files)) {
    if (!fs.statSync(file, { throwIfNoEntry: false })) continue;
    const cfg = readJson(file);
    if (validSource(id, cfg)) configs[id] = cfg;
    else retainHosts.push(id);
  }
  const cfg = readJson(configFile);
  // 核心配置写入中/损坏时不按默认协议反向改宿主。
  if (record(cfg) || !fs.existsSync(configFile)) {
    // virtualProvider 也被交互式 init 调用,会打印播种结果。钩子 stdout 只能有一个 JSON 对象。
    const print = console.log;
    try {
      console.log = log;
      refreshAuto(configs, normalizeAutoProtocol(cfg?.autoProtocol) || 'anthropic');
    } finally { console.log = print; }
  }
  // 先备份旧快照到临时文件:snapshotUpstreams 的 ingress 继承逻辑读的就是 outFile,
  // 直接写临时路径会让"baseUrl 已指向代理"的入口供应商丢失真实上游继承。
  // 首装(无快照)时跳过备份:snapshotUpstreams 读到空 old 会全量重抓,不能再把这里抛穿。
  fs.mkdirSync(path.dirname(SNAP_FILE), { recursive: true });
  if (fs.existsSync(SNAP_FILE)) fs.copyFileSync(SNAP_FILE, TMP_FILE);
  const r = snapshotUpstreams({ outFile: TMP_FILE, zcodeV2Dir, sourceStamp: sourceStamp(), retainHosts });
  const next = readJson(TMP_FILE);
  if (!record(next?.providers) || Object.keys(next.providers).length !== r.providers) throw new Error('新快照校验失败,保留旧快照');
  fs.renameSync(TMP_FILE, SNAP_FILE); // 同盘原子替换
  // 密钥副本清理:快照里存的是真实上游 apiKey,历史 .bak 等于把密钥再多抄一份到磁盘且永不过期
  try {
    const dir = path.dirname(SNAP_FILE);
    const base = path.basename(SNAP_FILE);
    let pruned = 0;
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(base + '.bak')) continue;
      try { fs.rmSync(path.join(dir, f), { force: true }); pruned += 1; } catch { /* 删不掉就算了 */ }
    }
    if (pruned) log(`pruned ${pruned} 个含密钥的快照备份`);
  } catch { /* 目录读不到不影响刷新 */ }
  log(`refreshed: providers=${r.providers} retained=[${retainHosts.join(',')}] ingress=[${r.ingress.join(',')}] snapshottedAt=${new Date(next.snapshottedAt).toLocaleString()}`);
}

try { main(); } catch (e) { log(`FAILED: ${e && e.message || e}`); } finally {
  try { fs.rmSync(TMP_FILE, { force: true }); } catch { /* 已替换或本就不在 */ }
  // UserPromptSubmit 宿主契约:输出 {additionalContext} 对象或不输出有效内容。本脚本永不注入,恒回 {}。
  try { process.stdout.write('{}\n'); } catch { /* stdout 不可写也无妨 */ }
}

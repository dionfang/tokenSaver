/**
 * residentProbe.mjs — 常驻侧 native/wasm 判定单源(2026-11-29 接线缺口修复)。
 *
 * 背景(embedProbe 探针接线缺口):embed.mjs 早已消费 onnx-native-probe.json 缓存
 * (action=wasm ⇒ 批量嵌入走 wasmEmbed 后路),但 localResident/search 等常驻/回退
 * 路径不读该判定,直接经 transformers pipeline 调 onnxruntime-node 原生 .node ⇒
 * 在原生必崩的机器(安全软件注入环境)上常驻进程**静默死亡**、search 本进程回退同崩,
 * 「探针已判 wasm,常驻却没消费」——CPU 模式整面看起来全挂,其实逃生通道只接了一半。
 *
 * 本模块把「该不该走 wasm」收敛成单源:
 *   shouldUseWasm() — 读探针缓存(键与 embed.mjs 完全一致);无缓存时**主动跑一次探针**
 *   (子进程崩溃隔离,结论写回缓存,惠及 embed.mjs 后续批嵌);探针本身失败则按 native
 *   处理(不猜 wasm——探针没证据,维持旧路径,失败行由加载器 catch 留痕)。
 */
import { DATA_DIR } from './config.mjs';
import { probeCachePath } from './onnxProbe.mjs';

/** 常驻侧判定:探针缓存 action=wasm ⇒ 嵌入/精排/决策都不得触碰 onnxruntime-node 原生 .node。
 *  返回 {useWasm, reason}。runOnnxProbe 可注入(测试);默认懒经 onnxProbe 原样跑。 */
export async function shouldUseWasm({ dataDir = DATA_DIR, probeKey, runOnnxProbe, modelId, cacheDir, threads, dtype = 'q8' } = {}) {
  const onnxProbe = await import('./onnxProbe.mjs');
  const key = probeKey ? probeKey() : onnxProbe.probeKey(dtype);
  const cached = onnxProbe.readProbeCache(dataDir, key);
  if (cached) return { useWasm: cached.action === 'wasm', reason: `探针缓存 action=${cached.action}${cached.reason ? `:${cached.reason}` : ''}` };
  // 无缓存(或 fail TTL 过期):主动探针一次(结论写缓存,embed.mjs 后续直接命中)
  const pr = await (runOnnxProbe || onnxProbe.runOnnxProbe)({ modelId, cacheDir, threads, dtype });
  const dec = onnxProbe.decideProbeOutcome(pr);
  if (dec.action === 'native' || dec.action === 'wasm') {
    onnxProbe.writeProbeCache(dataDir, key, dec.action);
    return { useWasm: dec.action === 'wasm', reason: dec.reason };
  }
  // fail(带错死/异常退出):不猜 wasm,按 native 走旧路径(加载失败行由各加载器 catch 留痕)。
  // 20261210-S14-N5:fail 结论带原因落缓存(短 TTL)——fail 机器免每次拉起/检索重跑探针子进程。
  onnxProbe.writeProbeCache(dataDir, key, 'fail', dec.reason);
  return { useWasm: false, reason: `探针 fail 不改道:${dec.reason}` };
}

/** dataDir 探针缓存路径(导出便于测试与对账,与 onnxProbe.probeCachePath 单源)。 */
export function residentProbeCachePath(dataDir = DATA_DIR) {
  return probeCachePath(dataDir);
}

/**
 * hosts/index.mjs — HostSpec 注册表(阶段二 2026-12-04;阶段三同日扩 routing;2026-12-14 扩至八端)。
 * 单一入口:八端宿主描述(zcode/qoder/cursor/trae/claude-code/codex/pi/opencode)各一个文件,本表聚合。
 * 设计约束(阶段一已立,本阶段延续):
 *   - 本表只收「宿主差异的数据」;三模块核心逻辑(modelStatus 账本、modelRoute 路由、
 *     memorix-hook 转发协议)不 import 本表——方向永远是「接入层消费核心」,不是反向。
 *     ⚠ 例外(阶段三起):路由/灯/虚拟条目的**引擎**为消费宿主差异,须读注册表
 *     (modelRouteProxy.snapshotUpstreams、memorixStatus.autoRoutePerHost、virtualProvider 协议标签)。
 *   - **规格文件是叶子模块**(只 import node 内置;唯一例外 cursor.mjs 引 memorix-cursor-hook 的
 *     事件名单常量,该模块自身叶子):规格需要的核心能力(readJson / resolveZcodeV2Dir / isAutoModelName)
 *     一律由引擎经 ctx 注入。原因:modelRoute → virtualProvider 已有依赖,规格若反向 import 核心,
 *     virtualProvider 引规格(协议标签)即成环。新增规格文件请遵守。
 *   - 新宿主接入 SOP:新建 hosts/<id>.mjs → 本表加一行 → rewrite 引擎/判定/门禁自动生效;
 *     若该宿主支持 auto 档动态模型路由(模型清单本地可读可写且可经本地代理透传),再实现
 *     routing.readProviders/hasAutoEntry 并置 supported:true——ROUTING_HOST_IDS 自动纳入。
 */
import zcode from './zcode.mjs';
import qoder from './qoder.mjs';
import cursor from './cursor.mjs';
import trae from './trae.mjs';
import claudeCode from './claude-code.mjs';
import codex from './codex.mjs';
import pi from './pi.mjs';
import opencode from './opencode.mjs';

export const HOSTS = { zcode, qoder, cursor, trae, 'claude-code': claudeCode, codex, pi, opencode };

/** 已接入宿主 id 有序集合(顺序即消费方遍历序)。 */
export const HOST_IDS = Object.keys(HOSTS);

/** 支持 auto 档动态模型路由的宿主(= routing.supported,按注册表序)。
 *  准入判据(2026-11-28 用户裁定):模型清单本地可读可写 ⇒ 可播种 auto 虚拟条目,并由本地代理透传做
 *  难度定档与换模型;取不到模型清单或无法透传 ⇒ 不做导入,其 auto 灯恒灰(不支持)。
 *  消费方:代理快照引擎(按此序读各宿主供应商清单)、auto 灯判定(支持方名单)。
 *  托盘 toolRegistry.AUTO_ROUTE_TOOLS 是本表的受控防御镜像(AGENTS.md 铁律第 6 条例外),
 *  两侧集合相等由 test/tray/memorixStatus.test.mjs 值比较断言兜底;新增支持方须同步两侧。 */
export const ROUTING_HOST_IDS = HOST_IDS.filter((id) => HOSTS[id].routing?.supported === true);

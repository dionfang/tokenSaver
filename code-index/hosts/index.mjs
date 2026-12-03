/**
 * hosts/index.mjs — HostSpec 注册表(阶段二,2026-12-04)。
 * 单一入口:四端宿主描述(zcode/qoder/cursor/trae)各一个文件,本表聚合。
 * 设计约束(阶段一已立,本阶段延续):
 *   - 本表只收「宿主差异的数据」;三模块核心逻辑(modelStatus 账本、modelRoute 路由、
 *     memorix-hook 转发协议)不 import 本表——方向永远是「接入层消费核心」,不是反向。
 *   - 阶段二只迁移 hookPlan(钩子事件编排数据);routing.readProviders(阶段三)与
 *     memorix 通道(阶段四)后续迁入,届时在本表字段下追加。
 *   - 新宿主接入 SOP:新建 hosts/<id>.mjs → 本表加一行 → rewrite 引擎/判定/门禁自动生效。
 */
import zcode from './zcode.mjs';
import qoder from './qoder.mjs';
import cursor from './cursor.mjs';
import trae from './trae.mjs';

export const HOSTS = { zcode, qoder, cursor, trae };

/** 已接入宿主 id 有序集合(顺序即消费方遍历序)。 */
export const HOST_IDS = Object.keys(HOSTS);

/**
 * 档位真值的**行为侧通道**(2026-11-04,给"黄金集 R 真值"补一条独立量尺)。
 *
 * 为什么需要:类型→R 设计映射(TIER_FROM_TYPE)把 multi(重实现,旧 T4/T5)一律当 R2 难度,但"这一轮实际写了 10 个文件"
 * 与"这件事需要更强档的慎重能力"不是一回事;而分类器自己的预测绝不能当真值(#14 红线:预测不回灌)。
 * 本模块只吃**结果侧证据**(这一轮实际做了什么:工具调用数/写入数/错误数/是否触发 P2 上梯/用户是否点名旗舰),
 * 函数签名里根本没有 prompt 参数 ⇒ 结构上无法自我确认。它与词法分类器正交,与类型映射并列,
 * 两条口径**分开报数、永不混算**(混了就分不清是"分类器不准"还是"量尺漂移")。
 *
 * 上梯口径与 modelRouteProxy 一致:P2 = 当前服务档连续 2 轮修复失败才升一档(R1→R2→R3→R4 逐级,封顶 R4),
 * 所以"escalated 的那一轮"就是**低档确实干不动**的直接证据 ⇒ 真值 = 上梯后的那一档。
 * R4 真值两类:用户显式点名旗舰(词法侧行为不写、只写用户侧事实),或 P2 自 R3 上梯(2026-12-19 用户放行;
 * 前置=目标档真的可达——resolveTier 级联巡检保证上梯目标链可解析,代理才会升)。
 */
import { TIER_FROM_TYPE, TIER_FROM_INTENSITY } from './tierClassify.mjs';
import { ESC_NEXT } from './thresholds.mjs'; // S1-F4:上梯表单源(thresholds.mjs)

const TIERS = ['R1', 'R2', 'R3', 'R4'];

/** 黄金条目里的 evidence 归一化('—'/缺字段 → null,不把脏值当 0)。 */
export function evidenceOf(row = {}) {
  const ev = row.evidence || {};
  const n = (v) => (typeof v === 'string' && !v.trim() ? null : Number.isFinite(Number(v)) ? Number(v) : null);
  // '—'(影子账本里的"无记录")与空串一律当缺字段,别让脏值冒充合法档位
  const t = (v) => (typeof v === 'string' && v.trim() && v.trim() !== '—' ? v.trim() : null);
  return {
    calls: n(ev.toolCalls ?? ev.calls),
    writes: n(ev.writeEdits ?? ev.writes),
    reads: n(ev.reads),
    errors: n(ev.errors),
    escalated: ev.escalated === true,
    servedTier: t(ev.servedTier),
    // S2-1(20261119 夜审):转发上梯事件行的 escalationFrom/To——上梯目标档是影子行里唯一编码
    // "真值=上梯后档"的字段(loadShadowEvidence 曾丢字段,deriveTierTruth 只能错按 servedTier 推)。
    escalationFrom: t(ev.escalationFrom),
    escalationTo: t(ev.escalationTo),
    flagship: ev.flagship === true,
    // 人工改档锚点(20261119 用户裁定):用户主动改档动作=深思熟虑的档位判断(独立于分类器,非循环)。
    // 只采「改档动作」不采静态默认选档;升档高权/降档低权。影子先行:manualSwitchLive=true 才采纳。
    manualSwitch: ev.manualSwitch === true,
    manualSwitchTo: t(ev.manualSwitchTo),
    manualSwitchDir: t(ev.manualSwitchDir),
    manualSwitchLive: ev.manualSwitchLive === true,
  };
}

/**
 * 结果侧证据 → 难度真值。返回 {tier, confidence, rule} 或 {tier:null}(证据不足就不编真值)。
 * 优先级:用户点名旗舰 > P2 上梯(最硬:低档真干不动了) > 疑难形态 > 重形态 > 轻问答/例行小改。
 */
/** 三档类型口径·行为计数域(2026-11-10 二次审计 P1-10.4):importRoutingLog 与 profileCalibrate
 *  两份独立实现合并为单一真源。light=零工具;multi=w≥3||c≥15;routine=w≥1;其余不猜(返回 null)。
 *  注:exportWeakLabels.labelTurn 属 prompt 形态域(we/total 是从 prompt 文本估的写数/总轮数,
 *  估计有噪 ⇒ routine 支多一道 total≥3 护栏),与行为计数域**有意不同**,勿盲目合并(见该文件头注)。 */
export function labelFromCounts({ writes = 0, dispatches = 0, calls = 0 } = {}) {
  const w = Number(writes) || 0;
  const d = Number(dispatches) || 0;
  const c = Number(calls) || 0;
  if (w === 0 && d === 0 && c === 0) return 'light';
  if (w >= 3 || c >= 15) return 'multi';
  if (w >= 1) return 'routine';
  return null;
}

export function deriveTierTruth(ev = {}) {
  const calls = Number.isFinite(ev.calls) ? ev.calls : null;
  const writes = Number.isFinite(ev.writes) ? ev.writes : null;
  const errors = Number.isFinite(ev.errors) ? ev.errors : null;

  if (ev.flagship === true) return { tier: 'R4', confidence: 0.9, rule: 'user-named-flagship' };
  if (ev.escalated === true) {
    // 上梯那一轮 = 低档真干不动的直接证据 ⇒ 真值取上梯后的目标档(ESC_NEXT 逐级,封顶 R4;2026-12-19 放行 R3→R4);
    // 已在上限仍标 escalated 时**保持原档**,不能倒挂成低一档(那会把"最强档还失败"误读成"活儿轻")。
    // S2-1(20261119 夜审):上梯事件行的 servedTier 记**上梯后**实际服务档(modelRouteProxy 两路写方
    // 均记上梯目标档;生产 routing-shadow 4 条 escalated 行实测 servedTier=escalationTo)——旧口径
    // from=servedTier 再 ESC_NEXT 会把 R1→R2 上梯推成 R3。真值单源=escalationTo(与 extractTierEvidence
    // p2-exact 同口径);缺 escalationTo 按 escalationFrom 推目标,再缺按 servedTier 本身(上梯后档
    // 即真值,自然满足"R3 封顶保持原档"),全缺才按 R1 起步的旧兜底。
    const to = TIERS.includes(ev.escalationTo) ? ev.escalationTo : null;
    const from = TIERS.includes(ev.escalationFrom) ? ev.escalationFrom : null;
    const served = TIERS.includes(ev.servedTier) ? ev.servedTier : null;
    const tier = to || (from ? (ESC_NEXT[from] || from) : null) || served || (ESC_NEXT.R1 || 'R2');
    const via = to ? `to ${to}` : from ? `from ${from}` : served ? `served ${served}` : 'from R1';
    return { tier, confidence: 0.8, rule: `p2-escalated(${via})` };
  }
  // 人工改档锚点(20261119 用户裁定):用户主动改档=经过思考的档位判断,是独立于分类器的用户侧事实
  // (与 flagship 同类,非预测回灌⇒不触 #14 循环红线)。升档=「当前档干不动」的人工判断(人肉版 P2,高权);
  // 降档动机混杂(可能省钱/求快而非任务轻)⇒低权;同档换模型难度信号最弱。结果侧上梯证据优先于人工判断,
  // 故本分支置于 escalated 之后。影子先行:仅 manualSwitchLive=true 采纳,默认只采集+审计不改真值。
  if (ev.manualSwitch === true && ev.manualSwitchLive === true && TIERS.includes(ev.manualSwitchTo)) {
    const dir = ev.manualSwitchDir;
    const conf = dir === 'up' ? 0.8 : dir === 'down' ? 0.5 : 0.3;
    return { tier: ev.manualSwitchTo, confidence: conf, rule: `human-switch-${dir || 'lateral'}(人工改档锚点${dir === 'down' ? ',动机混杂降权' : dir === 'up' ? ',深思熟虑升档' : ''})` };
  }
  if (writes === null && calls === null) return { tier: null, confidence: 0, rule: 'no-evidence' };
  if (errors !== null && errors >= 2 && (writes === 0 || writes <= 2)) {
    return { tier: 'R2', confidence: 0.65, rule: `troubleshoot-shape(e${errors})` };
  }
  if ((writes !== null && writes >= 3) || (calls !== null && calls >= 15)) {
    return { tier: 'R2', confidence: 0.6, rule: `heavy-shape(c${calls ?? '-'}w${writes ?? '-'})` };
  }
  if ((calls === null || calls <= 2) && writes === 0) return { tier: 'R1', confidence: 0.85, rule: 'answer-only' };
  if ((calls === null || calls <= 8) && (writes === null || writes <= 2)) {
    return { tier: 'R1', confidence: 0.6, rule: `light-shape(c${calls ?? '-'}w${writes ?? '-'})` };
  }
  return { tier: null, confidence: 0, rule: 'inconclusive-shape' };
}

/** T→R 设计映射口径的 R 真值(旧口径;现网优先走强度轴,见 tierTruthFromAxes)。 */
export function truthFromType(row = {}) {
  return TIER_FROM_TYPE[String(row.humanLabel || '')] || null;
}

/**
 * 双轴 → R 真值(2026-11-06 现网口径):**语义轴优先**,强度轴仅作回落。
 * 为什么语义轴优先:R 档问的是"这件事需要多强的能力",与**意图形态**(多点改组⇒慎重档)同源;
 *   强度轴量的是"这轮实际干了多重的活"(结果侧)——活多不等于要强模型(读 15 个文件的轮照样 R1)。
 *   实测(当前黄金集 172 行):语义轴派生 R 真值 acc 0.767,强度轴派生只有 0.671 ⇒ 强度轴派生会**变差**,不采用。
 *   强度轴的正当用途是"实际行为成本度量"(跨档占比/漏升返工),不是"应该需要哪一档"。
 * 兼容:两轴都缺 ⇒ null(该行不进量尺)。
 */
export function tierTruthFromAxes(row = {}) {
  // 2026-12-20 语义纯净化(20261204-S2-N2):semanticType 现契约=纯语义轴结果(未达 quorum 写 null,见 autoLabel.autoSign);
  // 显式 null 时**不得**回落 humanLabel/ensembleType(那会把行为票混回语义轴)。
  // 仅旧行(无 semanticType 字段,2026-12-20 前签入)按 humanLabel 兼容回落;存量旧值不失真、不重算(迁移需人工裁定,台账提议)。
  const hasSemAttr = Object.prototype.hasOwnProperty.call(row, 'semanticType');
  const semRaw = hasSemAttr ? row.semanticType : row.humanLabel;
  const sem = semRaw == null ? '' : String(semRaw);
  if (TIER_FROM_TYPE[sem]) return { tier: TIER_FROM_TYPE[sem], source: 'semantic' };
  const inten = row.intensityType ? String(row.intensityType) : null;
  if (inten && TIER_FROM_INTENSITY[inten]) return { tier: TIER_FROM_INTENSITY[inten], source: 'intensity' };
  return { tier: null, source: null };
}

/**
 * 双通道并排:返回 {behavior, map, agree, tier}(tier 取"用哪条做优化目标"的那条,默认行为侧)。
 * 两条都缺 ⇒ tier=null,该行不进量尺。
 * 2026-11-06 双轴:map 通道走 tierTruthFromAxes——语义轴优先、强度轴仅回落(口径依据见其头注,不在此重复)。
 */
export function reconcile(row = {}, { prefer = 'behavior' } = {}) {
  const behavior = deriveTierTruth(evidenceOf(row));
  const axes = tierTruthFromAxes(row);
  const map = axes.tier;
  const agree = !!(behavior.tier && map) ? behavior.tier === map : null;
  const tier = prefer === 'map' ? (map || behavior.tier || null) : (behavior.tier || map || null);
  const source = tier && tier === behavior.tier ? (map ? (agree ? 'both' : 'behavior') : 'behavior') : (tier ? `map:${axes.source}` : null);
  return { behavior: behavior.tier, behaviorRule: behavior.rule, behaviorConfidence: behavior.confidence, map, mapSource: axes.source, agree, tier, source, interval: tierIntervalOf(row) };
}

/**
 * 结果侧证据 → 难度真值**区间**(自进化 v2,2026-11-08 重建裁定;推翻"点值即真值")。
 * 任务所需档 N 是未知量,证据只给出区间 [min,max]:
 *   - escalated(上梯)⇒ [目标档, 目标档] 精确点:低档已连续失败(硬下界)、目标档完成过该段任务(上界),双界同点;
 *   - 疑难/重形态/轻问答等形状规则 ⇒ 与 v1 逐位相同的单点区间(量尺向后兼容,历史数可比);
 *   - 行内已带 tierInterval/interval(离线抽取器产物,如干净完成 ⇒ [R1, served] 的可解性上界;上梯+段内
 *     干净完成 ⇒ 精确点)——直接采用,抽取器已做时间线级证据合成,比行内形状规则强;
 *   - 两通道都给不出 ⇒ null(该行不进量尺)。
 * 优先序:行内区间证据 > 行为侧形状 > T→R 双轴回落。预测绝不参与(#14,本函数看不见 prompt)。
 */
export function tierIntervalOf(row = {}) {
  const iv = row.tierInterval && typeof row.tierInterval === 'object' ? row.tierInterval
    : (row.interval && typeof row.interval === 'object' ? row.interval : null);
  if (iv && TIERS.includes(iv.min) && TIERS.includes(iv.max)) {
    if (TIERS.indexOf(iv.min) <= TIERS.indexOf(iv.max)) return { min: iv.min, max: iv.max, src: iv.src || 'evidence' };
    // 倒置区间=脏数据:不采信,继续走行为侧/映射回落(不 return null)
  }
  const b = deriveTierTruth(evidenceOf(row));
  if (b.tier) return { min: b.tier, max: b.tier, src: `behavior:${b.rule}` };
  const axes = tierTruthFromAxes(row);
  if (axes.tier) return { min: axes.tier, max: axes.tier, src: `axes:${axes.source}` };
  return null;
}

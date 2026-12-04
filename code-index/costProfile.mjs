/**
 * 档位成本画像(单位:**R3 价 token 等效 / 每请求**)。2026-11-04 用户提供画像包,本模块把它固化成可计算的代价函数;
 * 2026-11-06 v2 基准换挡:用户实测各档综合单价 R1/R2/R3/R4 = 0.16/1.6/3.2/11.6 元/MTok,**基准费率 = R3 = 1x**,
 * 全部量纲常数随基准同步换算(相对比较与百分比门槛不受影响;档间相对比 1:10:20:72.5 取代旧口径 1:8:15:100)。
 */
import fs from 'node:fs';
import { CACHE_TTL_MS } from './thresholds.mjs'; // S1-F4(20261118):缓存 TTL 事实单源
import path from 'node:path';
/**
 *
 * 画像基线:1M = 965k 缓存读 + 34k 新输入 + 1k 输出(一次请求的 token 构成)。
 *   - 隐式缓存(自动、不可关,命中部分按输入标准价 20% 计费):热轮 0.0115M / 冷轮 0.05M / 切换税 0.0385M
 *   - 显式缓存(主动创建,创建 125%、命中 10%、5min TTL):创建轮 0.062M / 命中轮 0.0065M / 换模型税 0.0555M
 *   ⇒ 两条"税"都不是独立项,恒等于 (冷读价 − 热读价):隐式 0.05−0.0115=0.0385、显式 0.062−0.0065=0.0555。
 *     **切换模型最大的冷读付费就是缓存费**,所以路由的代价函数必须以"是否换档"为第一变量。
 * 档位倍率(2026-11-06 实测,基准 R3=1x):R1=0.05x(日常主力)/ R2=0.5x(增强)/ R3=1x(最强,基准)/ R4=3.625x(奢侈,仅显式点名)。
 *   倍率乘在**整轮价**上(缓存读写同样按该档模型自己的单价结算)⇒ 高档误升一轮的损失 = 倍率 ×(冷读 − 热读),
 *   这正是 tierClassify 把成本悬崖放在 R1→R2、并要求 P2 行为证据才上梯的量化理由。
 *
 * 本模块只做算术,不读黄金集、不判档位;判定在 tierOptimize.mjs,消费在 modelRouteProxy.mjs(影子口径)。
 * 两个"定价旋钮"必须诚实标注:`underTier.failTurns` 与 `qualityPenaltyPerStepM` 是**返工定价**,不是实测值
 * (实测只能给出 token 侧代价;"弱模型干重活"的质量损失无法从账本读出),改它们等于改优化目标,须人工决定。
 */

/** 画像默认值(2026-11-04 用户给定口径;2026-11-06 换 R3 基准,M = 100 万 R3 等效 token)。 */
export const DEFAULT_COST_PROFILE = {
  version: 1,
  builtAt: null,
  source: 'user-profile-20261106-r3base',
  /** 单次请求的 token 构成锚点(仅用于报告口径换算,不参与判定)。 */
  requestMix: { perRequestM: 1.0, cachedM: 0.965, freshM: 0.034, outputM: 0.001 },
  /** 档位单价倍率(相对 R3=1x 基准;2026-11-06 用户实测综合单价 R1/R2/R3/R4 = 0.16/1.6/3.2/11.6 元/MTok,倍率=单价÷R3)。 */
  tierMultiplier: { R1: 0.05, R2: 0.5, R3: 1, R4: 3.625 },
  /** 隐式缓存:自动、命中 20%。 */
  implicit: { hitDiscount: 0.2, hotM: 0.0115, coldM: 0.05 },
  /** 显式缓存:创建 125% / 命中 10% / TTL 5min。 */
  explicit: { hitDiscount: 0.1, createDiscount: 1.25, hotM: 0.0065, coldM: 0.062, ttlMs: CACHE_TTL_MS }, // S1-F4(20261118):TTL 事实并入 thresholds 单源
  /** 当前计费面(隐式=默认;显式需主动开启,本机以隐式为主)。 */
  cacheMode: 'implicit',
  /** 漏升(该升没升)的返工模型:P2 要连续 2 轮失败才上梯,故空转轮数 = 2。 */
  underTier: { failTurns: 2 },
  /** 每低一档的质量损失定价(M R3 等效;默认 1 个冷读轮 ≈ 一次返工,人工旋钮,非实测)。 */
  qualityPenaltyPerStepM: 0.05,
};

const TIERS = ['R1', 'R2', 'R3', 'R4'];
const num = (v, def) => (Number.isFinite(Number(v)) ? Number(v) : def);

/** 合并画像:部分传入即可,缺字段回落默认;非法值一律丢弃(纯函数)。 */
export function resolveCostProfile(p) {
  const d = DEFAULT_COST_PROFILE;
  if (!p || typeof p !== 'object') {
    // 无入参也必须返回**独立副本**:嵌套对象(tierMultiplier/implicit/explicit/requestMix/underTier)
    // 若与 DEFAULT_COST_PROFILE 共享引用,调用方变异返回值会污染模块级默认档案(费率全局漂移)。
    return {
      ...d,
      requestMix: { ...d.requestMix },
      tierMultiplier: { ...d.tierMultiplier },
      implicit: { ...d.implicit },
      explicit: { ...d.explicit },
      underTier: { ...d.underTier },
    };
  }
  const merge = (base, over) => {
    const out = { ...base };
    if (over && typeof over === 'object') for (const k of Object.keys(base)) {
      if (Number.isFinite(Number(over[k])) || typeof over[k] === 'string') out[k] = k === 'ttlMs' ? num(over[k], base[k]) : (typeof base[k] === 'number' ? num(over[k], base[k]) : String(over[k] || base[k]));
    }
    return out;
  };
  const mult = { ...d.tierMultiplier };
  if (p.tierMultiplier) for (const t of TIERS) if (Number.isFinite(Number(p.tierMultiplier[t])) && Number(p.tierMultiplier[t]) > 0) mult[t] = Number(p.tierMultiplier[t]);
  const cacheMode = p.cacheMode === 'explicit' ? 'explicit' : p.cacheMode === 'implicit' ? 'implicit' : d.cacheMode;
  return {
    version: num(p.version, d.version),
    builtAt: p.builtAt || null,
    source: p.source || d.source,
    requestMix: merge(d.requestMix, p.requestMix),
    tierMultiplier: mult,
    implicit: merge(d.implicit, p.implicit),
    explicit: merge(d.explicit, p.explicit),
    cacheMode,
    underTier: merge(d.underTier, p.underTier),
    qualityPenaltyPerStepM: num(p.qualityPenaltyPerStepM, d.qualityPenaltyPerStepM),
  };
}

/** 档位序数(R1=1…R4=4);未知档按 R1 计(最省侧,与分类器回落同口径)。 */
export function tierRank(tier) {
  const i = TIERS.indexOf(tier);
  return i < 0 ? 1 : i + 1;
}

/** 该档单价倍率。 */
export function tierMultiplier(profile, tier) {
  const p = resolveCostProfile(profile);
  return num(p.tierMultiplier[tier], 1);
}

/**
 * 单轮基础价(M R3 等效,不含档位倍率)。
 * state: 'hot'(吃热缓存/命中) | 'cold'(冷读,含换档即付的切换税)。
 */
export function baseTurn(profile, { state = 'hot', cacheMode = null } = {}) {
  const p = resolveCostProfile(profile);
  const side = (cacheMode || p.cacheMode) === 'explicit' ? p.explicit : p.implicit;
  return state === 'cold' ? side.coldM : side.hotM;
}

/** 切换税(M R3 等效,按目标档倍率放大)——报告用,判定用不到(冷读里已含)。 */
export function switchTax(profile, { toTier = 'R1', cacheMode = null } = {}) {
  const cold = baseTurn(profile, { state: 'cold', cacheMode });
  const hot = baseTurn(profile, { state: 'hot', cacheMode });
  return Number(((cold - hot) * tierMultiplier(profile, toTier)).toFixed(4));
}

/**
 * **一轮定档决定**的代价(M R3 等效)+ 转移后的档位状态。纯函数;序列由 policyCost 折叠。
 * 约定(关键是"换档必冷读"对正确/错误决定**一视同仁**,否则基线不公平):
 *   - 判对(pred===true):与上一轮同档 → 吃热缓存 hot×mult;跨档而来 → 冷读 cold×mult(正确的升档照样付税)
 *   - 误升(pred>true):当轮在高档付费(换档即冷读),阶段驻留 ⇒ 下一轮仍在这档(与代理阶段机制同口径)
 *   - 漏升(pred<true):先在弱档空转 failTurns 轮(P2 要连续 2 轮失败才上梯),再由证据升上去付一次冷读,
 *     状态转到真值档;另加质量损失 steps × qualityPenaltyPerStepM
 * qualityPenaltyPerStepM=0 ⇒ 退化为纯 token 口径(此时"恒 R1"往往最省,这是事实不是 bug)。
 * prevTier 缺省视为 'R1'(auto 会话的 sticky 基准)。
 */
export function turnCost(profile, { prevTier = null, trueTier, predTier } = {}) {
  const p = resolveCostProfile(profile);
  const hot = baseTurn(p, { state: 'hot' });
  const cold = baseTurn(p, { state: 'cold' });
  const t = TIERS.includes(trueTier) ? trueTier : 'R1';
  const q = TIERS.includes(predTier) ? predTier : 'R1';
  const pv = TIERS.includes(prevTier) ? prevTier : 'R1';
  const mt = tierMultiplier(p, t);
  const mq = tierMultiplier(p, q);
  const sameAsPrev = q === pv;
  let kind = 'correct';
  let steps = 0;
  let tokenCost;
  let nextTier = q;
  if (q === t) {
    tokenCost = (sameAsPrev ? hot : cold) * mq;
  } else if (tierRank(q) > tierRank(t)) {
    kind = 'over';
    steps = tierRank(q) - tierRank(t);
    tokenCost = (sameAsPrev ? hot : cold) * mq;
  } else {
    kind = 'under';
    steps = tierRank(t) - tierRank(q);
    const fail = Math.max(1, num(p.underTier.failTurns, 2));
    tokenCost = (sameAsPrev ? fail * hot : cold + (fail - 1) * hot) * mq + cold * mt;
    nextTier = t;
  }
  const qualityPenalty = kind === 'under' ? steps * num(p.qualityPenaltyPerStepM, 0) : 0;
  return {
    kind,
    steps,
    tokenCost: Number(tokenCost.toFixed(4)),
    qualityPenalty: Number(qualityPenalty.toFixed(4)),
    total: Number((tokenCost + qualityPenalty).toFixed(4)),
    nextTier,
  };
}

/** 兼容旧名:无状态的单轮代价(prevTier 默认 R1)。 */
export const decisionCost = (profile, { trueTier, predTier } = {}) => {
  const { nextTier, ...rest } = turnCost(profile, { trueTier, predTier });
  return rest;
};

/**
 * **区间真值版一轮代价**(自进化 v2,2026-11-08 重建裁定;真值从点值改 [min,max] 区间)。
 * 任务所需档 N ∈ [L,U];预测 p 的计价:
 *   - p < L:漏升 —— 弱档空转 failTurns 轮 + 上梯冷读到 L + 每档差质量损失(与 v1 under 同公式,trueTier 换 L);
 *   - L ≤ p ≤ U:最优带,零罚(同/跨档吃热/冷缓存,与 v1 correct 同公式);
 *   - p > U:误升 —— 当轮在高档付费(换档即冷读),阶段驻留 ⇒ nextTier 停在 p(v1 over 同公式,trueTier 换 U)。
 * 兼容性:单点区间 [t,t] 与 v1 turnCost 三分支**逐位相等**(历史量尺数字可比);入参 interval 优先,
 * 缺 interval 或非法时回落 trueTier 单点(旧调用零改动)。
 */
export function intervalCost(profile, { prevTier = null, interval = null, predTier = null, trueTier = null } = {}) {
  const p = resolveCostProfile(profile);
  let L = null;
  let U = null;
  if (interval && TIERS.includes(interval.min) && TIERS.includes(interval.max)) { L = interval.min; U = interval.max; }
  else { const t = TIERS.includes(trueTier) ? trueTier : 'R1'; L = t; U = t; }
  if (tierRank(U) < tierRank(L)) return intervalCost(p, { prevTier, interval: { min: U, max: L }, predTier }); // 防御:倒置区间交换后重算
  const hot = baseTurn(p, { state: 'hot' });
  const cold = baseTurn(p, { state: 'cold' });
  const q = TIERS.includes(predTier) ? predTier : 'R1';
  const pv = TIERS.includes(prevTier) ? prevTier : 'R1';
  const mq = tierMultiplier(p, q);
  const sameAsPrev = q === pv;
  let kind = 'correct';
  let steps = 0;
  let tokenCost;
  let nextTier = q;
  if (tierRank(q) < tierRank(L)) {
    kind = 'under';
    steps = tierRank(L) - tierRank(q);
    const fail = Math.max(1, num(p.underTier.failTurns, 2));
    tokenCost = (sameAsPrev ? fail * hot : cold + (fail - 1) * hot) * mq + cold * tierMultiplier(p, L);
    nextTier = L;
  } else if (tierRank(q) > tierRank(U)) {
    kind = 'over';
    steps = tierRank(q) - tierRank(U);
    tokenCost = (sameAsPrev ? hot : cold) * mq;
  } else {
    tokenCost = (sameAsPrev ? hot : cold) * mq;
  }
  const qualityPenalty = kind === 'under' ? steps * num(p.qualityPenaltyPerStepM, 0) : 0;
  return {
    kind,
    steps,
    tokenCost: Number(tokenCost.toFixed(4)),
    qualityPenalty: Number(qualityPenalty.toFixed(4)),
    total: Number((tokenCost + qualityPenalty).toFixed(4)),
    nextTier,
  };
}

/** 行 → 区间 [min,max](点值即单点);缺省恒 R1。 */
function rowIntervalOf(r = {}) {
  if (r.interval && TIERS.includes(r.interval.min) && TIERS.includes(r.interval.max)) return { min: r.interval.min, max: r.interval.max };
  const t = TIERS.includes(r.trueTier) ? r.trueTier : 'R1';
  return { min: t, max: t };
}

/**
 * **区间真值策略总代价**(自进化 v2):与 policyCost 同构(序列折叠、双基线),行序=会话时序。
 * 基线:alwaysR1=恒判 R1;oracle=状态感知最优——当前档已在带内就不换(吃热缓存),否则跳到下界 L
 * (带内任意档零罚,最优策略=尽量少换档、被迫才换到最便宜的带内档)。
 */
export function intervalPolicyCost(profile, rows = []) {
  const p = resolveCostProfile(profile);
  const fold = (predOf) => {
    let prev = null;
    let token = 0;
    let penalty = 0;
    let switches = 0;
    for (const r of rows) {
      const iv = rowIntervalOf(r);
      const c = intervalCost(p, { prevTier: prev, interval: iv, predTier: predOf(r, prev, iv) });
      token += c.tokenCost;
      penalty += c.qualityPenalty;
      if ((prev || 'R1') !== c.nextTier) switches += 1;
      prev = c.nextTier;
    }
    return { token: Number(token.toFixed(3)), penalty: Number(penalty.toFixed(3)), total: Number((token + penalty).toFixed(3)), switches };
  };
  const actual = fold((r) => r.predTier || 'R1');
  let hit = 0;
  let over = 0;
  let under = 0;
  for (const r of rows) {
    const iv = rowIntervalOf(r);
    const k = intervalCost(p, { interval: iv, predTier: r.predTier }).kind;
    if (k === 'over') over += 1;
    else if (k === 'under') under += 1;
    else hit += 1;
  }
  const n = rows.length;
  const alwaysR1 = fold(() => 'R1');
  const oracle = fold((_r, prev, iv) => {
    if (prev && tierRank(prev) >= tierRank(iv.min) && tierRank(prev) <= tierRank(iv.max)) return prev; // 已在带内:不换档
    return iv.min;
  });
  return {
    n,
    hit,
    over,
    under,
    accuracy: n ? Number((hit / n).toFixed(3)) : null,
    tokenCost: actual.token,
    qualityPenalty: actual.penalty,
    total: actual.total,
    switches: actual.switches,
    perRowMean: n ? Number((actual.total / n).toFixed(4)) : null,
    baselines: { alwaysR1: alwaysR1.total, alwaysR1Token: alwaysR1.token, oracle: oracle.total, oracleToken: oracle.token },
  };
}

/**
 * 一个策略在**按时间顺序**排列的真值行上的总代价(逐行折叠档位状态 ⇒ 行序=会话时序,黄金集 id 序即是)。
 * 基准线走同一条折叠规则,可横向比较:alwaysR1=恒判 R1;oracle=每轮判对(真实难度变化照样要付切换税)。
 */
export function policyCost(profile, rows = []) {
  const p = resolveCostProfile(profile);
  const fold = (predOf) => {
    let prev = null;
    let token = 0;
    let penalty = 0;
    let switches = 0;
    for (const r of rows) {
      const c = turnCost(p, { prevTier: prev, trueTier: r.trueTier, predTier: predOf(r) });
      token += c.tokenCost;
      penalty += c.qualityPenalty;
      if ((prev || 'R1') !== c.nextTier) switches += 1;
      prev = c.nextTier;
    }
    return { token: Number(token.toFixed(3)), penalty: Number(penalty.toFixed(3)), total: Number((token + penalty).toFixed(3)), switches };
  };
  const actual = fold((r) => r.predTier || 'R1');
  let hit = 0;
  let over = 0;
  let under = 0;
  for (const r of rows) {
    const k = turnCost(p, { trueTier: r.trueTier, predTier: r.predTier }).kind;
    if (k === 'over') over += 1;
    else if (k === 'under') under += 1;
    else hit += 1;
  }
  const n = rows.length;
  const alwaysR1 = fold(() => 'R1');
  const oracle = fold((r) => r.trueTier);
  return {
    n,
    hit,
    over,
    under,
    accuracy: n ? Number((hit / n).toFixed(3)) : null,
    tokenCost: actual.token,
    qualityPenalty: actual.penalty,
    total: actual.total,
    switches: actual.switches,
    perRowMean: n ? Number((actual.total / n).toFixed(4)) : null,
    baselines: { alwaysR1: alwaysR1.total, alwaysR1Token: alwaysR1.token, oracle: oracle.total, oracleToken: oracle.token },
  };
}

const pct = (arr, q) => {
  if (!arr.length) return null;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(q * (a.length - 1)))];
};

/**
 * 用代理账本(data/usage/proxy-usage.jsonl)复核画像。同一口径下
 *   equiv = inTok + cacheRead × 命中折扣 + cacheWrite × 创建折扣
 * **关键是归一化**:画像锚点是"1M 上下文的一口价"(热 0.0115 / 冷 0.05,M R3 等效),而账本里的请求上下文从几十 K 到
 * 几十万 K 不等——直接取 equiv 的 p50 会得到"冷 0.0004M < 热 0.047M"这种**尺寸混杂的假结论**。
 * 故按 contextM = (inTok+cacheRead+cacheWrite)/1e6 归一(perM = equivM / contextM),
 * 再与锚点 0.0115/0.05 直接可比;contextM < minContextM 的请求固定开销占比过大,剔除不参与复核。
 * 账本行若为 OpenAI/Responses 方言(inTokInclCache=true,inTok 已含缓存命中),经 inputSplit 拆分后与本式同口径(B1)。
 * tierOf 由调用方注入(modelRoute.tierOfModel),避免本模块依赖路由模块造成循环引用。
 */
export function fitFromLedger({ rows = [], tierOf = null, minContextM = 0.05 } = {}) {
  const p = resolveCostProfile(null);
  const groups = new Map();
  let used = 0;
  let droppedBySize = 0;
  for (const r of rows) {
    const inTok = Number(r.inTok), outTok = Number(r.outTok), cr = Number(r.cacheRead), cw = Number(r.cacheWrite);
    if (![inTok, outTok, cr, cw].every(Number.isFinite)) continue;
    const s = inputSplit(r); // B1:OpenAI/Responses 方言行 inTok 含命中段,先拆成 未命中/命中/缓存写 再算
    const contextM = (s.miss + s.hit + s.cw) / 1e6;
    if (!(contextM > 0)) continue;
    if (contextM < minContextM) { droppedBySize += 1; continue; }
    const cache = s.hit > 0 ? 'hot' : 'cold';
    const tier = (r.tier && TIERS.includes(r.tier)) ? r.tier : (tierOf ? tierOf(r.served || r.target || '') : null) || 'unknown';
    const equivM = (s.miss + s.hit * p.implicit.hitDiscount + s.cw * p.explicit.createDiscount) / 1e6;
    used += 1;
    const key = `${tier}|${cache}${r.switched ? '|switch' : ''}`;
    const g = groups.get(key) || { key, tier, cache, switched: !!r.switched, vals: [], ctx: [] };
    g.vals.push(equivM / contextM);
    g.ctx.push(contextM);
    groups.set(key, g);
  }
  const out = [...groups.values()].map((g) => ({
    key: g.key, tier: g.tier, cache: g.cache, switched: g.switched, n: g.vals.length,
    perMP50: Number(pct(g.vals, 0.5).toFixed(4)), perMP90: Number(pct(g.vals, 0.9).toFixed(4)),
    perMMean: Number((g.vals.reduce((s, v) => s + v, 0) / g.vals.length).toFixed(4)),
    contextMP50: Number(pct(g.ctx, 0.5).toFixed(4)),
  })).sort((a, b) => b.n - a.n);
  const hotR1 = out.find((g) => g.tier === 'R1' && g.cache === 'hot' && !g.switched);
  const coldR1 = out.find((g) => g.tier === 'R1' && g.cache === 'cold');
  const enough = (g) => g && g.n >= 20;
  return {
    used,
    droppedBySize,
    minContextM,
    groups: out,
    // comparable=false 时 implied 为 null:账本里没有够大且够多的样本 ⇒ **不许拿不可比的数当成"复核通过"**
    comparable: !!(enough(hotR1) && enough(coldR1)),
    implied: enough(hotR1) && enough(coldR1)
      ? {
        perMHot: hotR1.perMP50, perMCold: coldR1.perMP50,
        switchTaxPerM: Number((coldR1.perMP50 - hotR1.perMP50).toFixed(4)),
        nHot: hotR1.n, nCold: coldR1.n,
      }
      : null,
    againstProfile: { perMHot: p.implicit.hotM, perMCold: p.implicit.coldM },
  };
}

// ---------- 综合费率(2026-11-05 v2;2026-11-06 基准换挡:口径 A=实际费 ÷ R3 基准费,按四档价格表计价,不按真实模型) ----------

const _pricesCache = new Map();

/** 读费率表(data/routing/model-prices.json 的 tiers 段;mtime 缓存;缺文件/坏 JSON 返回 null=不算费率)。 */
export function loadModelPrices({ dataDir = null, file = null } = {}) {
  const p = file || (dataDir ? path.join(dataDir, 'routing', 'model-prices.json') : null);
  if (!p) return null;
  try {
    const st = fs.statSync(p);
    const hit = _pricesCache.get(p);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.data;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    // S1-N4(20261127):只 JSON.parse 不校验字段可产生负费用/NaN——rowCost 直接算术,负价格得负 actualCost,
    // 缺 cacheRead 且命中缓存时 NaN 序列化成 null。这里做字段级归一(内存副本,不改用户文件)。
    const norm = normalizePriceTable(data);
    _pricesCache.set(p, { mtimeMs: st.mtimeMs, data: norm });
    return norm;
  } catch { return null; }
}

/** 价格表字段级归一(S1-N4):tiers[tier].{input,output,cacheRead,cacheWrite} 必须有限非负,
 *  否则置 0 并在 `__repaired` 留痕供白天核对。结构与 tiers 异常时原样返回(上层按旧行为处理)。 */
export function normalizePriceTable(data) {
  if (!data || typeof data !== 'object' || !data.tiers || typeof data.tiers !== 'object') return data;
  const repaired = [];
  const tiers = {};
  for (const [tier, price] of Object.entries(data.tiers)) {
    if (!price || typeof price !== 'object') { tiers[tier] = price; continue; }
    const out = { ...price };
    for (const f of ['input', 'output', 'cacheRead', 'cacheWrite']) {
      const has = f in out;
      const v = has ? Number(out[f]) : NaN;
      if (!has || !Number.isFinite(v) || v < 0) { repaired.push(`${tier}.${f}:${has ? JSON.stringify(out[f]) : '缺省'}→0`); out[f] = 0; continue; }
      out[f] = v;
    }
    tiers[tier] = out;
  }
  if (!repaired.length) return data;
  return { ...data, tiers, __repaired: repaired };
}

/**
 * 账本行输入三段拆分(单源,B1 2026-11-24):同一笔流量两种方言的 inTok 含义相反——
 *   OpenAI/Responses 方言:inTok=总输入(prompt_tokens/input_tokens),cacheRead 是它的**子集**;
 *   Anthropic 方言:inTok=未命中输入(input_tokens),cacheRead/cacheWrite 是**另加**的量。
 * 账本行以 inTokInclCache 标记前者(代理 openaiGrab 置位);旧行无标记按 Anthropic 语义
 * (历史 OpenAI/Responses 方言行 cached_tokens 均为 0,两种语义等价)。
 * 计价/上下文统计一律先拆分再算:未命中 miss × 输入价 + 命中 hit × 缓存读价 + 缓存写 cw × 缓存写价;
 * 总输入 = miss + hit + cw。inTok 字段本身照上游原样保留,不改写。
 */
export function inputSplit(row = {}) {
  const pos = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  const total = pos(row.inTok);
  const hit = pos(row.cacheRead);
  return { miss: row.inTokInclCache === true ? Math.max(0, total - hit) : total, hit, cw: pos(row.cacheWrite) };
}

/**
 * 一行账本 → 该请求实际费与 R3 基准费(元)。四段计价:输入 + 缓存写(cacheWrite 键,缺省按 input 计)
 * + 缓存读 + 输出,价格按**难度档位**取
 * (费率表 tiers 段;档位=账本 tier 字段,sticky 轮缺 tier 时按模型名 tierOf 推档)。
 * 基准费率 = R3 = 1x(2026-11-06 用户定档):base 段按 R3 单价计,rate=实际费÷基准费即"综合倍率"。
 * 输入段经 inputSplit 拆分(B1):OpenAI/Responses 方言行 inTok 含缓存命中,命中部分只按缓存读价计一次。
 * token 全缺/为 0 的行(失败请求)返回 null(不入分子分母);无表/无档 → null。
 */
export function rowCost({ row = {}, priceTable = null, tierOf = null } = {}) {
  const tiers = priceTable?.tiers;
  if (!tiers) return null;
  const s = inputSplit(row);
  const out = Number(row.outTok);
  const hasTokens = [s.miss, s.hit, out].some((v) => v > 0);
  if (!hasTokens) return null;
  const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
  // 计价轴(2026-11-06 修 37% 错配账):优先实弹服务档(servedTier 字段,代理 2026-11-06 起落账本)——
  // 难度档(decision.tier)在门控拦截轮/降档轮/429 重选轮与实弹模型错位(实测 37% 行错配,最高虚 8x)。
  // 旧账本行无 servedTier 时回落难度档(与旧行为一致,不倒退),再缺按模型名 tierOf 推档。
  const tier = TIERS.includes(row.servedTier) ? row.servedTier
    : TIERS.includes(row.tier) ? row.tier
      : (tierOf ? tierOf(row.served || row.requested || '') : null);
  const price = tiers[tier] || null;
  if (!price) return null;
  const baseTier = tiers.R3;
  if (!baseTier) return null;
  const m = 1e6;
  const cwP = price.cacheWrite ?? price.input;
  const cwB = baseTier.cacheWrite ?? baseTier.input;
  const actual = (s.miss * price.input + s.cw * cwP + s.hit * price.cacheRead + n(out) * price.output) / m;
  const base = (s.miss * baseTier.input + s.cw * cwB + s.hit * baseTier.cacheRead + n(out) * baseTier.output) / m;
  return { actual, base, tier };
}

/**
 * 综合费率(口径 A):Σ实际费 ÷ ΣR3 基准费。纯函数;rows=proxy-usage 子集(某会话/某日)。
 * 输出 {rate, actualCost, baseCost, reqs, failed, byTier:{R1:{reqs,tokens},...}}。
 * rate=1.0 ⇒ 这段流量等效全走 R3(基准 1x);rate=0.05 ⇒ 等效全走 R1;auto 的"综合倍率"即此值。
 * 无费率表 ⇒ reqs=0/rate=null(调用方不注入),不做倍率合成兜底——价格口径唯一。
 */
export function blendedRate({ rows = [], priceTable = null, tierOf = null } = {}) {
  if (!priceTable?.tiers) return { rate: null, actualCost: 0, baseCost: 0, reqs: 0, failed: 0, byTier: {} };
  let actual = 0;
  let base = 0;
  let reqs = 0;
  let failed = 0;
  const byTier = {};
  for (const row of rows) {
    const c = rowCost({ row, priceTable, tierOf });
    if (!c) { if (row.served && Number(row.inTok) === 0) failed += 1; continue; }
    reqs += 1;
    actual += c.actual;
    base += c.base;
    const s = inputSplit(row);
    const t = byTier[c.tier] = byTier[c.tier] || { reqs: 0, tokens: 0 };
    t.reqs += 1;
    t.tokens += s.miss + s.hit + (Number(row.outTok) || 0); // 总输入(按方言拆分后同口径,B1)+ 输出
  }
  return {
    rate: base > 0 ? Number((actual / base).toFixed(3)) : null,
    actualCost: actual,
    baseCost: base,
    reqs,
    failed,
    byTier,
  };
}

// CLI:node costProfile.mjs --fit [--usage 文件] | --explain | --rate [--conv conv键] [--days N]
const directRun = process.argv[1] && process.argv[1].endsWith('costProfile.mjs');
if (directRun) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { DATA_DIR } = await import('./config.mjs');
  const argv = process.argv.slice(2);
  const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
  if (argv.includes('--fit')) {
    const file = opt('--usage', path.join(DATA_DIR, 'usage', 'proxy-usage.jsonl'));
    let rows = [];
    try { rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { console.error(`账本不可读:${file}`); process.exit(1); }
    const { tierOfModel, tierClassifyOptions } = await import('./modelRoute.mjs');
    console.log(JSON.stringify(fitFromLedger({ rows, tierOf: (m) => tierOfModel(m, tierClassifyOptions()) }), null, 1));
  } else if (argv.includes('--rate')) {
    const file = opt('--usage', path.join(DATA_DIR, 'usage', 'proxy-usage.jsonl'));
    let rows = [];
    try { rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { console.error(`账本不可读:${file}`); process.exit(1); }
    const { tierOfModel, tierClassifyOptions } = await import('./modelRoute.mjs');
    const prices = loadModelPrices({ dataDir: DATA_DIR });
    const conv = opt('--conv', null);
    const days = Number(opt('--days', 0));
    const cut = days > 0 ? Date.now() - days * 864e5 : 0;
    const picked = rows.filter((r) => (!conv || r.conv === conv) && r.ts >= cut);
    const tierOf = (m) => tierOfModel(m, tierClassifyOptions());
    console.log(JSON.stringify(blendedRate({ rows: picked, priceTable: prices, tierOf }), null, 1));
  } else {
    const p = resolveCostProfile(null);
    for (const t of TIERS) {
      console.log(`${t} ×${p.tierMultiplier[t]}: 热轮 ${(baseTurn(p, { state: 'hot' }) * p.tierMultiplier[t]).toFixed(2)}M / 冷轮 ${(baseTurn(p, { state: 'cold' }) * p.tierMultiplier[t]).toFixed(2)}M / 切换税 ${switchTax(p, { toTier: t }).toFixed(2)}M`);
    }
  }
}

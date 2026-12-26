'use strict';

// 当日复盘：把「计划」和「实际成交」摆在一起，只做四件事——
// 分了哪类、做没做、临时单赚没赚、计划单赚没赚。
//
// 口径（2026-12-27 本人定）：
// - 胜负按 **T+1 收盘** 判，不用当日收盘：盘中经常临收盘才买，当日收盘价对这笔几乎没有意义；
// - 临时单额外看 **3 日**：短打和试仓的差别要过几天才看得出，只看 T+1 会误伤；
// - 取不到收盘价就写 unknown / pending，**不用估算价填**；
// - 不给买卖建议、不给目标价、不预测；样本 < 3 只记数不下结论。

const fs = require('node:fs');
const path = require('node:path');
const { resolveMemberPath } = require('../../tenant');
const { writeAtomic } = require('../../util');
const policy = require('../../policy');
const ledger = require('./ledger');
const quotes = require('./quotes');
const fillsStore = require('./fills');
const positionsStore = require('./positions');
const { addDays, codeFromSymbol } = require('./importer');
const { BUY_ACTIONS, SELL_ACTIONS, HOLD_ACTIONS, SHORT_STOP_PCT } = require('./taxonomy');

const APP = 'stock';
const PLAN_LOOKBACK_DAYS = 14;
const RESULT_OFFSET = 1;
const ADHOC_HORIZON = 3;
// R2 时限（2026-12-27 本人定）：本仓第 10 个交易日到期，只看「有没有启动迹象」，不看涨没涨。
const R2_MAX_HOLD_DAYS = 10;
// 持仓一拿就是十几个自然日，找「这一仓的计划」要回看得比逐笔分类更远。
const HOLD_LOOKBACK_DAYS = 60;
const MIN_SAMPLE = 3;

const CATEGORIES = {
  'planned-executed': '计划内执行',
  'planned-missed': '计划内未执行',
  adhoc: '临时单',
  'plan-only': '不动/观察',
  'intraday-t': '日内T（净仓位不变）',
};

function vwap(list) {
  const qty = list.reduce((a, r) => a + r.qty, 0);
  if (!qty) return null;
  return list.reduce((a, r) => a + r.price * r.qty, 0) / qty;
}

/** 计划：窗口内每只票只认最近一条（持仓计划往往是几天前写的）。 */
function planMap(home, member, date, lookbackDays = PLAN_LOOKBACK_DAYS) {
  const from = addDays(date, -lookbackDays);
  const map = new Map();
  for (const entry of ledger.readRange(home, member, from, date)) {
    const code = codeFromSymbol(entry.target) || quotes.extractCode(entry.target);
    if (!code) continue;
    map.set(code, entry);
  }
  return map;
}

function groupFills(rows) {
  const map = new Map();
  for (const row of rows) {
    const g = map.get(row.symbol) || { symbol: row.symbol, name: null, buys: [], sells: [] };
    if (!g.name && row.name) g.name = row.name;
    if (row.side === 'buy') g.buys.push(row);
    else g.sells.push(row);
    map.set(row.symbol, g);
  }
  for (const g of map.values()) {
    g.buys.sort((a, b) => a.time.localeCompare(b.time));
    g.sells.sort((a, b) => a.time.localeCompare(b.time));
    g.buyQty = g.buys.reduce((a, r) => a + r.qty, 0);
    g.sellQty = g.sells.reduce((a, r) => a + r.qty, 0);
    g.buyVwap = vwap(g.buys);
    g.sellVwap = vwap(g.sells);
    // 买卖数量相等 = 净仓位没变 = 日内 T。数量不等就不是纯 T，按方向归类并写明。
    g.isT = g.buyQty > 0 && g.sellQty > 0 && Math.abs(g.buyQty - g.sellQty) < 1e-6;
    g.firstTime = (g.buys[0] || g.sells[0]).time;
  }
  return map;
}

function tradesText(g) {
  const part = (list, label) => (list.length
    ? `${label} ${list.map((r) => `${r.qty}@${r.price}`).join(' + ')}`
    : null);
  return [part(g.buys, '买'), part(g.sells, '卖')].filter(Boolean).join('；');
}

/**
 * 分类：计划说做什么，实际做了什么。
 * 与计划相反、或计划是「不动/观察」却成交的，一律算临时单——
 * 这比笼统的「计划外」更能说明问题：计划就在那儿，人偏没照着做。
 */
function classify(plan, group) {
  if (group && group.isT) {
    return {
      category: 'intraday-t',
      note: `当日买卖各 ${group.buyQty} 股，净仓位不变 → 按日内 T 结算（卖价 vs 买价）`,
    };
  }
  if (group && !plan) {
    return { category: 'adhoc', note: '计划里没有这只票' };
  }
  if (group && plan) {
    const action = plan.action;
    const didBuy = group.buys.length > 0;
    const didSell = group.sells.length > 0;
    if (!action) {
      return { category: 'planned-executed', note: '计划未写动作（老条目），只能判「做了」，判不了方向' };
    }
    if (HOLD_ACTIONS.includes(action)) {
      return { category: 'adhoc', note: `计划是「${action}」，实际成交 → 视为临时单` };
    }
    if (BUY_ACTIONS.includes(action) && didBuy) {
      return {
        category: 'planned-executed',
        note: didSell ? `计划「${action}」，但同时有卖出` : '',
      };
    }
    if (SELL_ACTIONS.includes(action) && didSell) {
      return {
        category: 'planned-executed',
        note: didBuy ? `计划「${action}」，但同时有买入` : '',
      };
    }
    const actual = didBuy ? '买入' : '卖出';
    return { category: 'adhoc', note: `计划动作「${action}」，实际${actual} → 与计划相反，视为临时单` };
  }
  if (!group && plan) {
    if (plan.action && HOLD_ACTIONS.includes(plan.action)) {
      return { category: 'plan-only', note: `计划「${plan.action}」，当日无成交（正常）` };
    }
    return {
      category: 'planned-missed',
      note: plan.action ? `计划「${plan.action}」，当日没有这笔成交` : '计划未写动作，当日没有成交',
    };
  }
  return { category: 'adhoc', note: '' };
}

/**
 * 持仓：把全部成交按标的滚成「这一仓」——净股数、买入均价、建仓日。
 * 卖出只减股数，不改均价（均价永远是本仓买入的加权成本）。
 */
function holdingMap(allRows, date) {
  const map = new Map();
  for (const r of allRows) {
    if (!r || !r.symbol || !r.date || r.date > date) continue;
    const code = codeFromSymbol(r.symbol) || String(r.symbol);
    const h = map.get(code) || { code, name: r.name || null, qty: 0, cost: 0, buyQty: 0, firstDate: null };
    if (r.side === 'buy') {
      h.qty += r.qty;
      h.cost += r.price * r.qty;
      h.buyQty += r.qty;
      if (!h.firstDate) h.firstDate = r.date;
      if (r.name) h.name = r.name;
    } else if (r.side === 'sell') {
      h.qty -= r.qty;
    }
    map.set(code, h);
  }
  const out = new Map();
  for (const [code, h] of map) {
    if (h.qty > 1e-6 && h.buyQty > 0) out.set(code, { ...h, avgCost: h.cost / h.buyQty });
  }
  return out;
}

/** 一笔的胜负：T+1 收盘（或第 N 根 K 线）对比成交均价。 */
function judge({ side, price, bar, offset }) {
  if (!bar) return { outcome: 'pending', close: null, reason: `尚无第 ${offset} 个交易日收盘` };
  if (price === null) return { outcome: 'unknown', close: bar.close, reason: '成交均价缺失' };
  const diff = bar.close - price;
  let outcome;
  if (Math.abs(diff) < 1e-9) outcome = 'flat';
  else if (side === 'buy') outcome = diff > 0 ? 'win' : 'lose';
  else outcome = diff < 0 ? 'win' : 'lose';
  return { outcome, close: bar.close, closeDate: bar.date, price: Number(price.toFixed(3)) };
}

function fmtPct(v) {
  return v === null ? '—' : `${(v * 100).toFixed(1)}%`;
}

function rate(decided) {
  const win = decided.filter((d) => d === 'win').length;
  const lose = decided.filter((d) => d === 'lose').length;
  return { win, lose, total: decided.length, value: decided.length ? win / decided.length : null };
}

function render({ date, rows, summary, fillsWarning, positions }) {
  const out = [];
  out.push(`# 交易复盘 ${date}`, '');
  if (fillsWarning) out.push(`> ⚠ ${fillsWarning}`, '');

  out.push('## 1. 逐笔对照', '');
  out.push('| 时间 | 标的 | 计划动作 | 实际成交 | 分类 | T+1 | 3 日 | 说明 |');
  out.push('|---|---|---|---|---|---|---|---|');
  if (rows.length === 0) {
    out.push('| — | — | — | — | — | — | — | 当日既无计划也无成交 |');
  }
  for (const r of rows) {
    out.push(`| ${r.time || '—'} | ${r.target} | ${r.planAction || '—'} | ${r.trades || '—'} | ${CATEGORIES[r.category]} | ${r.t1Text} | ${r.d3Text} | ${r.note || ''} |`);
  }
  out.push('');

  out.push('## 2. 汇总', '');
  out.push('| 项 | 数值 |', '|---|---|');
  out.push(`| 计划内执行 | ${summary.counts['planned-executed']} |`);
  out.push(`| 计划内未执行 | ${summary.counts['planned-missed']} |`);
  out.push(`| 临时单 | ${summary.counts.adhoc} |`);
  out.push(`| 不动/观察（正常） | ${summary.counts['plan-only']} |`);
  out.push(`| 日内T（买卖数量相等、净仓位不变） | ${summary.counts['intraday-t']} |`);
  out.push(`| 计划单 T+1 胜率 | ${fmtPct(summary.plannedRate.value)}（${summary.plannedRate.win} 胜 / ${summary.plannedRate.lose} 负 / ${summary.plannedRate.total} 笔可判） |`);
  out.push(`| 临时单 T+1 胜率 | ${fmtPct(summary.adhocRate.value)}（${summary.adhocRate.win} 胜 / ${summary.adhocRate.lose} 负 / ${summary.adhocRate.total} 笔可判） |`);
  out.push(`| 临时单 3 日胜率 | ${fmtPct(summary.adhocD3Rate.value)}（${summary.adhocD3Rate.win} 胜 / ${summary.adhocD3Rate.lose} 负 / ${summary.adhocD3Rate.total} 笔可判） |`);
  out.push(`| 做T成功率（卖价高于买价即降成本，当日可判） | ${fmtPct(summary.tRate.value)}（${summary.tRate.win} 降成本 / ${summary.tRate.lose} 抬成本 / ${summary.tRate.total} 对） |`);
  out.push('');
  for (const n of summary.notes) out.push(`- ${n}`);
  if (summary.notes.length) out.push('');

  const missed = rows.filter((r) => r.category === 'planned-missed');
  out.push('## 3. 计划内未执行（最该追问的一类）', '');
  if (missed.length === 0) {
    out.push('无。', '');
  } else {
    for (const r of missed) out.push(`- ${r.target}：计划${r.planAction ? `「${r.planAction}」` : ''}，当日没有这笔成交`);
    out.push('');
  }

  out.push('## 4. 持仓快照（短线仓：止损位置与时限，时限按这一仓登记）', '');
  if (!positions || positions.length === 0) {
    out.push('按已登记的成交滚算，当前没有未平掉的持仓。', '');
  } else {
    out.push('| 标的 | 净股数 | 买入均价 | 建仓日 | 持有交易日 | 持仓性质 | 止损线 | 最新收盘 | 当前盈亏 | 区间最高浮盈 | 距止损 | 时限 / 保本 |');
    out.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const p of positions) {
      const dist = p.distance === null
        ? '—'
        : `${p.distance >= 0 ? '+' : ''}${(p.distance * 100).toFixed(1)}%${p.distance < 0 ? '｜**已跌破**' : ''}`;
      const now = p.nowGain === null ? '—' : `${p.nowGain >= 0 ? '+' : ''}${(p.nowGain * 100).toFixed(1)}%`;
      const peak = p.peakGain === null
        ? (p.fresh ? '当日建仓' : '—')
        : `${p.peakGain >= 0 ? '+' : ''}${(p.peakGain * 100).toFixed(1)}%`;
      const limit = p.hold === '短线'
        ? (p.due
          ? `已满 ${p.limitDays} 日：有启动迹象→写观察续期，没有→放弃`
          : (p.heldDays
            ? `还剩 ${Math.max(p.limitDays - p.heldDays, 0)} 日${p.limitDays === R2_MAX_HOLD_DAYS ? '' : `（${p.limitDays} 个交易日内不盈利即止损）`}`
            : '—'))
        : '—（未写持仓性质）';
      const be = p.gaveBack ? '｜**已吐出全部浮盈**（R4）' : '';
      const waive = p.waiveStop ? '｜本人已声明等解套，止损只作参考' : '';
      out.push(`| ${p.target} | ${p.qty} | ${p.avgCost} | ${p.firstDate} | ${p.heldDays || '—'}${p.error ? '（取数失败）' : ''} | ${p.hold || '—'} | ${p.stop === null ? '—' : p.stop} | ${p.lastClose === null ? '—' : p.lastClose} | ${now} | ${peak} | ${dist} | ${limit}${be}${waive} |`);
    }
    out.push('');
    out.push('止损线按**本仓买入均价**算（不是当日均价），持有交易日从本仓第一笔买入算起。');
    out.push('「区间最高浮盈」取**建仓次日起**盘中最高价对本仓均价（建仓当日的最高价可能出现在你买入之前，算进去是假浮盈）；「当前盈亏」取最新收盘对本仓均价。');
    const gaveBacks = positions.filter((p) => p.gaveBack && !p.waiveStop);
    if (gaveBacks.length) {
      out.push('');
      out.push(`**R4 保本退出（本次触发 ${gaveBacks.length} 只）**：${gaveBacks.map((p) => `${p.target} 最高浮盈 ${(p.peakGain * 100).toFixed(1)}% → 现在 ${(p.nowGain * 100).toFixed(1)}%`).join('；')}。按你自己定的口径，盈利的票最差也要在成本线（本仓均价 ${gaveBacks.map((p) => p.avgCost).join(' / ')}）出掉，不许从浮盈拿到亏损。这里只报位置，不替你下单。`);
    }
    const waived = positions.filter((p) => p.waiveStop);
    if (waived.length) {
      out.push('');
      out.push(`**本人已声明「等解套」的仓（${waived.length} 只，不再当新触发重复计数）**：${waived.map((p) => `${p.target}${p.gaveBack ? ` 最高浮盈 ${(p.peakGain * 100).toFixed(1)}% → 现在 ${(p.nowGain * 100).toFixed(1)}%` : ''}`).join('；')}。这是你本人给这仓的例外，止损数与 R4 只作参考；账本照记位置，不替你改主意。`);
    }
    out.push('');
  }

  out.push('---', '');
  out.push('- **工具性质**：只对照计划与成交、只做统计，**不构成投资建议**，不给买卖方向与目标价。');
  out.push(`- **口径**：胜负按成交日之后第 ${RESULT_OFFSET} 个交易日收盘价对比成交均价（买入类收盘更高为胜，卖出类收盘更低为胜）；临时单另看第 ${ADHOC_HORIZON} 个交易日。买卖价按当日同向成交的成交量加权。取不到收盘价写 pending/unknown，不估算。`);
  out.push(`- **样本**：可判笔数 < ${MIN_SAMPLE} 时只记数，不下结论。`);
  out.push('- **日内T**：同一标的当日买卖数量相等、净仓位不变时单独成类，按卖价 vs 买价判「降成本 / 抬成本」，不等 T+1；数量不等的买卖不算纯 T，按方向归类。');
  out.push('- **持仓性质**：这一仓登记成 `短线` 的（没登记才看台账条目里的 `- 持仓性质:`），止损线 = **本仓均价** × (1 - 4%)；逐笔行和第 4 节用同一份均价、同一份登记，每行都报这一次的位置（离止损多远 / 已跌破），只报位置不替你决定卖不卖。');
  out.push('- **时限**：短线默认 10 个交易日；登记时用 `--days` 可给个别仓更短的时限（科创50ETF = 3 个交易日，3 日内不能盈利即按止损处理）。到期的提示照报「已满 N 日」。');
  out.push('- **等解套声明**：登记时 `--waive-stop` 表示你本人已决定这仓不止损、等解套；行内标出来，R4 不再当新触发重复计数，位置照报。');
  out.push('- **R4 保本退出**：建仓次日以来盘中出现过浮盈（最高价 > 本仓均价），之后收盘却跌回均价以下，就记「已吐出全部浮盈」。这是你自己定的下限：盈利的票最差也在成本线出掉，不许从浮盈拿到亏损。只报事实，不替你下单。');
  return `${out.join('\n')}\n`;
}

/**
 * 持仓快照：每个未平仓的标的给出本仓均价、止损线（短线）、持有交易日数与是否到 10 日。
 * 设计上「没有当日成交」的日子也要能看——止损和时限是每天都要看的，不是只有成交那天才看。
 */
async function buildPositions({ holdings, plans, holds = new Map(), series, policyError, deps, date }) {
  const positions = [];
  for (const h of holdings.values()) {
    const plan = plans.get(h.code) || null;
    // 持仓性质优先认登记表（跟着这一仓走），退化到「这一仓的计划条目」
    const entry = holds.get(h.code) || null;
    const hold = entry ? entry.hold : (plan ? plan.hold : null);
    const holdNote = entry && entry.note ? entry.note : null;
    // 时限跟着这一仓走：短线默认 10 个交易日，个别票本人给得更短（科创50ETF 只给 3 天）
    const limitDays = entry && entry.timeLimitDays ? entry.timeLimitDays : R2_MAX_HOLD_DAYS;
    // 本人已明确「不止损、等解套」：位置照报，但行内标出来，不再当新触发重复计数
    const waiveStop = !!(entry && entry.waiveStop);
    let s = series.get(h.code);
    if (!s && !policyError) {
      try {
        s = await quotes.fetchDaily(h.code, { count: 120, fetchImpl: deps.fetchImpl });
      } catch (err) {
        s = { error: err.message };
      }
      series.set(h.code, s);
    }
    const bars = s && !s.error ? s.rows.filter((r) => r.date >= h.firstDate && r.date <= date) : [];
    const lastBar = bars.length ? bars[bars.length - 1] : null;
    const lastClose = lastBar ? lastBar.close : null;
    // 价格小于 1 元的是 ETF 这类（0.788 跌 4% 只有 3 分钱），留两位小数会看不出位置，留三位
    const stop = hold === '短线' ? Number((h.avgCost * (1 - SHORT_STOP_PCT)).toFixed(h.avgCost < 1 ? 3 : 2)) : null;
    // R4 保本退出（2026-12-27 本人从瑞芯微这笔总结出来的）：建仓以来出现过浮盈，
    // 之后却回落到成本价以下，就是「把赚的还回去再倒亏」。两个口子分开记：
    // - peakHigh 用盘中最高价：浮盈是盘中真实看到过的，不能因为收盘没站住就不算；
    // - nowClose 用收盘价：与复盘其余口径一致，不拿盘中最低价夸大亏损。
    // 建仓当日的最高价可能出现在你买入之前，算进去就是假浮盈；只从建仓日的第二天起算。
    // 一天都还没过完的仓（建仓日就是最新一天）不判 R4，列里写「当日建仓」。
    const afterBars = bars.filter((r) => r.date > h.firstDate);
    const peakHigh = afterBars.length ? Math.max(...afterBars.map((r) => r.high)) : null;
    const peakGain = peakHigh && h.avgCost ? peakHigh / h.avgCost - 1 : null;
    const nowGain = lastClose && h.avgCost ? lastClose / h.avgCost - 1 : null;
    const gaveBack = peakGain !== null && nowGain !== null && peakGain > 0 && nowGain < 0;
    const fresh = bars.length > 0 && afterBars.length === 0;
    positions.push({
      code: h.code,
      target: h.name ? `${h.name}（${h.code}）` : h.code,
      qty: h.qty,
      avgCost: Number(h.avgCost.toFixed(3)),
      firstDate: h.firstDate,
      heldDays: bars.length || null,
      hold,
      holdNote,
      stop,
      lastClose,
      distance: stop && lastClose ? lastClose / stop - 1 : null,
      due: hold === '短线' && bars.length >= limitDays,
      limitDays,
      waiveStop,
      peakHigh,
      peakGain,
      nowGain,
      gaveBack,
      fresh,
      error: s && s.error ? s.error : null,
    });
  }
  positions.sort((a, b) => String(a.firstDate).localeCompare(String(b.firstDate)));
  return positions;
}

function saveReview({ home, member, date, markdown }) {
  const file = resolveMemberPath(home, member, APP, 'reviews', `${date}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, markdown);
  return path.relative(home, file).split(path.sep).join('/');
}

async function buildReview({ home, member, tenant, date, save = false, deps = {} }) {
  const { data } = fillsStore.readFills(home, member, date);
  const fillRows = data && Array.isArray(data.rows) ? data.rows : [];
  const hasFills = fillRows.length > 0;
  const plans = planMap(home, member, date);

  // 没有成交记录时不能把计划当成「未执行」——那会把「忘了登记」污蔑成「没照计划做」。
  if (!hasFills) {
    const rows = [...plans.values()].map((p) => ({
      time: null,
      target: p.target,
      code: quotes.extractCode(p.target) || null,
      planAction: p.action,
      planWhy: p.why,
      planExpectation: p.expectation || null,
      hold: p.hold || null,
      trades: null,
      category: 'plan-only',
      t1: null,
      d3: null,
      t1Text: '—',
      d3Text: '—',
      note: '未登记成交，无法判定执行',
    }));
    const summary = {
      counts: { 'planned-executed': 0, 'planned-missed': 0, adhoc: 0, 'plan-only': plans.size, 'intraday-t': 0 },
      plannedRate: rate([]),
      adhocRate: rate([]),
      adhocD3Rate: rate([]),
      tRate: rate([]),
      notes: ['当日没有任何成交记录：先 `stock fills --from <文件> --confirm` 登记，再复盘'],
    };
    const warning = '本日尚未登记成交，下面只列计划，不判定「执行/未执行」。';
    // 持仓快照与「有没有当日成交」无关：止损位置和 10 日时限每天都要看。
    const holdings = holdingMap(fillsStore.readAllFills(home, member), date);
    let policyError0 = null;
    try {
      policy.assertDataSource(tenant, 'tencent');
      policy.assertNetwork(tenant, 'public-quotes');
    } catch (err) {
      policyError0 = err.message;
    }
    const positions = await buildPositions({ holdings, plans: planMap(home, member, date, HOLD_LOOKBACK_DAYS), holds: positionsStore.readPositions(home, member), series: new Map(), policyError: policyError0, deps, date });
    const markdown = render({ date, rows, summary, fillsWarning: warning, positions });
    return {
      app: APP,
      command: 'review',
      status: 'no-fills',
      date,
      counts: summary.counts,
      rows,
      positions,
      markdown,
      file: save ? saveReview({ home, member, date, markdown }) : null,
      hint: '没有成交记录：登记后重跑 review',
    };
  }

  const groups = groupFills(fillRows);
  const codes = new Set([...groups.keys(), ...plans.keys()]);
  // 持仓：从本仓第一笔买入算起，才能给出「持有第几个交易日」和「按本仓均价算的止损线」。
  const holdings = holdingMap(fillsStore.readAllFills(home, member), date);
  const holdPlans = planMap(home, member, date, HOLD_LOOKBACK_DAYS);
  // 持仓性质只读一次：逐笔行的止损提示和第 4 节快照必须用同一份口径，否则同一只票
  // 会出现「逐笔行按台账条目的 hold 判、快照按登记表判」两套说法。
  const holds = positionsStore.readPositions(home, member);
  // 行情：每只票取一次日 K，T+1 / T+3 都从同一份序列里定位，不额外维护日历。
  const series = new Map();
  let policyError = null;
  try {
    policy.assertDataSource(tenant, 'tencent');
    policy.assertNetwork(tenant, 'public-quotes');
  } catch (err) {
    policyError = err.message;
  }

  const rows = [];
  const collected = { 'planned-executed': [], 'planned-missed': [], adhoc: [], 'plan-only': [], 'intraday-t': [] };

  for (const code of codes) {
    const plan = plans.get(code) || null;
    const group = groups.get(code) || null;
    const { category, note } = classify(plan, group);

    let t1 = null;
    let d3 = null;
    let spread = null;
    const price = group ? (group.buys.length ? group.buyVwap : group.sellVwap) : null;
    if (group && group.isT) {
      // 日内 T 当天就能结算：卖得比买得高才算降了成本，不需要等收盘
      spread = Number((group.sellVwap - group.buyVwap).toFixed(3));
      t1 = { outcome: spread > 0 ? 'win' : spread < 0 ? 'lose' : 'flat', spread };
    } else if (group && !policyError) {
      if (!series.has(code)) {
        try {
          series.set(code, await quotes.fetchDaily(code, { count: 60, fetchImpl: deps.fetchImpl }));
        } catch (err) {
          series.set(code, { error: err.message });
        }
      }
      const s = series.get(code);
      if (s && s.error) {
        t1 = { outcome: 'unknown', reason: `取数失败：${s.error}` };
        d3 = { outcome: 'unknown', reason: `取数失败：${s.error}` };
      } else if (s) {
        const after = s.rows.filter((r) => r.date > date);
        const side = group.buys.length ? 'buy' : 'sell';
        t1 = judge({ side, price, bar: after[RESULT_OFFSET - 1], offset: RESULT_OFFSET });
        d3 = judge({ side, price, bar: after[ADHOC_HORIZON - 1], offset: ADHOC_HORIZON });
      }
    } else if (group && policyError) {
      t1 = { outcome: 'unknown', reason: `策略拒绝：${policyError}` };
      d3 = { outcome: 'unknown', reason: `策略拒绝：${policyError}` };
    }

    const target = (plan && plan.target) || (group && group.name ? `${group.name}（${code}）` : code);
    const noteParts = [note];
    // 当时的理由原样带出来：复盘的价值一半在「看见自己当时怎么想的」。
    if (plan && plan.why) noteParts.push(`理由: ${plan.why}`);
    if (t1 && t1.reason && t1.outcome !== 'win') noteParts.push(t1.reason);
    // 自己定的纪律，自己核对：短线仓的止损线是「本仓均价 × (1-4%)」，账本只报位置不替你决定。
    // 持仓性质优先认登记表（这一仓），台账条目里的 `- 持仓性质:` 只在没登记时兜底；
    // 基准价优先用这一仓的累计均价（跨日加仓时才和第 4 节同一口径），没有持仓数据才退回当日成交均价；
    // 价格小于 1 元的（ETF）留三位小数，否则 0.788 的 96% 会被写成 0.76，看不出位置。
    const rowHold = (holds.get(code) && holds.get(code).hold) || (plan && plan.hold) || null;
    const held = holdings.get(code);
    const base = (held && held.avgCost) || price;
    if (!group?.isT && rowHold === '短线' && base) {
      const stop = Number((base * (1 - SHORT_STOP_PCT)).toFixed(base < 1 ? 3 : 2));
      if (t1 && t1.close) {
        // 位置对比的是本仓均价（止损线的基准），不是这一笔的成交价：跨日加仓后两者会不一样。
        const pct = t1.close / base - 1;
        if (pct <= -SHORT_STOP_PCT) {
          noteParts.push(`止损线 ${stop}（本仓均价 -4%），T+1 收盘 ${t1.close}（${(pct * 100).toFixed(1)}%），已跌破`);
        } else {
          noteParts.push(`止损线 ${stop}（本仓均价 -4%），T+1 收盘 ${t1.close} 差 ${(pct * 100).toFixed(1)}%`);
        }
      } else {
        noteParts.push(`止损线 ${stop}（本仓均价 -4%），T+1 收盘待补`);
      }
    }
    if (rowHold) noteParts.push(`持仓性质: ${rowHold}`);
    const row = {
      time: group ? group.firstTime : null,
      target,
      code,
      planAction: plan ? plan.action : null,
      planWhy: plan ? plan.why : null,
      planExpectation: plan ? plan.expectation : null,
      hold: plan ? plan.hold : null,
      trades: group ? tradesText(group) : null,
      category,
      t1: t1 ? t1.outcome : null,
      d3: d3 ? d3.outcome : null,
      t1Text: spread !== null
        ? `T ${t1.outcome}（价差 ${spread > 0 ? '+' : ''}${spread}）`
        : (t1 ? `${t1.outcome}${t1.close ? `（${t1.close}）` : ''}` : '—'),
      d3Text: category === 'adhoc' && d3 ? `${d3.outcome}${d3.close ? `（${d3.close}）` : ''}` : '—',
      note: noteParts.filter(Boolean).join('；'),
    };
    rows.push(row);
    collected[category].push(row);
  }

  rows.sort((a, b) => String(a.time || '99:99').localeCompare(String(b.time || '99:99')));

  // 持仓快照：止损线按本仓买入均价算（不是当日均价），时限按本仓持有交易日数算。
  const positions = await buildPositions({ holdings, plans: holdPlans, holds, series, policyError, deps, date });

  const decided = (list) => list.map((r) => r.t1).filter((o) => o === 'win' || o === 'lose');
  const decidedD3 = (list) => list.map((r) => r.d3).filter((o) => o === 'win' || o === 'lose');
  const plannedRate = rate(decided(collected['planned-executed']));
  const adhocRate = rate(decided(collected.adhoc));
  const adhocD3Rate = rate(collected.adhoc.filter((r) => r.d3).map((r) => r.d3).filter((o) => o === 'win' || o === 'lose'));
  const tRate = rate(decided(collected['intraday-t']));

  const counts = {
    'planned-executed': collected['planned-executed'].length,
    'planned-missed': collected['planned-missed'].length,
    adhoc: collected.adhoc.length,
    'plan-only': collected['plan-only'].length,
    'intraday-t': collected['intraday-t'].length,
  };

  const notes = [];
  for (const [key, label] of [['planned', plannedRate], ['adhoc', adhocRate], ['t', tRate]]) {
    if (label.total > 0 && label.total < MIN_SAMPLE) {
      const name = key === 'planned' ? '计划单' : key === 'adhoc' ? '临时单' : '日内T';
      notes.push(`${name}只有 ${label.total} 笔可判，样本不足，只记录不下结论`);
    }
  }
  if (counts.adhoc > 0 && adhocD3Rate.total < counts.adhoc) {
    notes.push(`临时单里有 ${counts.adhoc - adhocD3Rate.total} 笔还没满 ${ADHOC_HORIZON} 个交易日，3 日结果待补`);
  }
  if (plans.size === 0) notes.push('当日及之前 14 天没有任何计划条目：全部成交都会被记为临时单');

  const summary = { counts, plannedRate, adhocRate, adhocD3Rate, tRate, notes };
  const markdown = render({ date, rows, summary, positions });
  const file = save ? saveReview({ home, member, date, markdown }) : null;

  return {
    app: APP,
    command: 'review',
    status: 'ok',
    date,
    counts,
    rates: {
      planned: plannedRate,
      adhoc: adhocRate,
      adhocD3: adhocD3Rate,
      t: tRate,
    },
    rows,
    positions,
    markdown,
    file,
  };
}

/**
 * 只算「持仓今天有什么要处理的」：跌破止损 / 到期限 / 只剩 1 日 / R4 触发。
 * 盘后提醒（remind）用它，口径与复盘第 4 节共用 buildPositions，不另写一套判断，
 * 否则同一天会出现「复盘说跌破、提醒说没事」这种自相矛盾。
 */
async function positionProblems({ home, member, tenant, date, deps = {} }) {
  const holdings = holdingMap(fillsStore.readAllFills(home, member), date);
  const holds = positionsStore.readPositions(home, member);
  let policyError = null;
  try {
    policy.assertDataSource(tenant, 'tencent');
    policy.assertNetwork(tenant, 'public-quotes');
  } catch (err) {
    policyError = err.message;
  }
  const positions = await buildPositions({
    holdings, plans: planMap(home, member, date, HOLD_LOOKBACK_DAYS), holds,
    series: new Map(), policyError, deps, date,
  });
  const items = [];
  for (const p of positions) {
    if (p.waiveStop) continue;
    if (p.stop !== null && p.distance !== null && p.distance < 0) {
      items.push({ code: p.code, target: p.target, kind: 'stop', text: `已跌破止损 ${p.stop}（现价 ${p.lastClose}）` });
    }
    if (p.hold === '短线' && p.due) {
      items.push({ code: p.code, target: p.target, kind: 'due', text: `已满 ${p.limitDays} 个交易日：有启动迹象就写观察续期，没有就放弃` });
    } else if (p.hold === '短线' && p.heldDays && p.limitDays - p.heldDays === 1) {
      items.push({ code: p.code, target: p.target, kind: 'due-soon', text: `还剩 1 日（这仓的时限是 ${p.limitDays} 个交易日）` });
    }
    if (p.gaveBack) {
      items.push({ code: p.code, target: p.target, kind: 'r4', text: `已吐出全部浮盈（最高 ${(p.peakGain * 100).toFixed(1)}% → 现在 ${(p.nowGain * 100).toFixed(1)}%）` });
    }
  }
  const waived = positions.filter((p) => p.waiveStop)
    .map((p) => ({ code: p.code, target: p.target, kind: 'waived', text: '本人已声明等解套，只报位置' }));
  return {
    positions,
    items,
    waived,
    summary: { held: positions.length, problems: items.length, waived: waived.length, policyError: policyError || null },
  };
}

module.exports = {
  APP,
  PLAN_LOOKBACK_DAYS,
  RESULT_OFFSET,
  ADHOC_HORIZON,
  R2_MAX_HOLD_DAYS,
  MIN_SAMPLE,
  CATEGORIES,
  planMap,
  groupFills,
  classify,
  holdingMap,
  judge,
  render,
  buildReview,
  buildPositions,
  positionProblems,
  saveReview,
  vwap,
};

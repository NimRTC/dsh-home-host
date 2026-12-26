'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveMemberPath } = require('../../tenant');
const { writeAtomic } = require('../../util');
const policy = require('../../policy');
const ledger = require('./ledger');
const quotes = require('./quotes');
const fillsStore = require('./fills');
const review = require('./review');
const { ATTRIBUTIONS, SETUPS, UNTAGGED_SETUP } = require('./taxonomy');

const APP = 'stock';
const CALENDAR_SYMBOL = 'sh000001';
const OVERDUE_TRADING_DAYS = 1; // 「超过 1 个交易日」→ 已过 >= 2 个交易日
const MIN_SAMPLE = 3;

function pad(n) {
  return String(n).padStart(2, '0');
}

function parseUTC(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function fmtUTC(d) {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function isoWeek(date) {
  const t = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dow = (t.getUTCDay() + 6) % 7;
  t.setUTCDate(t.getUTCDate() - dow + 3); // Thursday of this week
  const first = new Date(Date.UTC(t.getUTCFullYear(), 0, 4));
  const firstDow = (first.getUTCDay() + 6) % 7;
  first.setUTCDate(first.getUTCDate() - firstDow + 3); // first Thursday
  return 1 + Math.round((t - first) / (7 * 86400000));
}

/** Natural week: Monday .. Sunday, containing `dateStr`. */
function weekRange(dateStr) {
  const d = parseUTC(dateStr);
  if (Number.isNaN(d.getTime())) throw new Error(`invalid date "${dateStr}": expected YYYY-MM-DD`);
  const dow = (d.getUTCDay() + 6) % 7;
  const start = new Date(d);
  start.setUTCDate(d.getUTCDate() - dow);
  const end = new Date(start);
  end.setUTCDate(start.getUTCDate() + 6);
  return {
    start: fmtUTC(start),
    end: fmtUTC(end),
    label: `${start.getUTCFullYear()}-W${pad(isoWeek(start))}`,
  };
}

function tradingDaysAfter(calendar, verifyDate) {
  if (!calendar || !verifyDate) return null;
  return calendar.tradingDays.filter((d) => d > verifyDate).length;
}

function summarize(entries, calendar) {
  const counts = {
    total: entries.length,
    filled: 0,
    hit: 0,
    partial: 0,
    miss: 0,
    unverified: 0,
    pending: 0,
    pendingNotDue: 0,
    overdue: 0,
    overdueUnknown: 0,
  };
  const rows = [];

  for (const e of entries) {
    const daysAfter = tradingDaysAfter(calendar, e.verifyDate);
    let state;
    if (!e.pending) {
      state = 'filled';
      counts.filled += 1;
      if (e.result === '命中') counts.hit += 1;
      else if (e.result === '部分命中') counts.partial += 1;
      else if (e.result === '未命中') counts.miss += 1;
      else counts.unverified += 1;
    } else {
      counts.pending += 1;
      if (daysAfter === null) {
        state = 'overdue-unknown';
        counts.overdueUnknown += 1;
      } else if (daysAfter > OVERDUE_TRADING_DAYS) {
        state = 'overdue';
        counts.overdue += 1;
      } else {
        state = 'pending';
        counts.pendingNotDue += 1;
      }
    }
    rows.push({ ...e, daysAfter, state });
  }

  const verified = counts.hit + counts.partial + counts.miss;
  const hitRate = verified === 0 ? null : counts.hit / verified;

  const buckets = [1, 2, 3, 4, 5].map((score) => {
    const inBucket = rows.filter((r) => r.state === 'filled' && r.confidence === score && r.result !== '未验证');
    const hit = inBucket.filter((r) => r.result === '命中').length;
    const partial = inBucket.filter((r) => r.result === '部分命中').length;
    const miss = inBucket.filter((r) => r.result === '未命中').length;
    return {
      score,
      sample: inBucket.length,
      hit,
      partial,
      miss,
      rate: inBucket.length === 0 ? null : hit / inBucket.length,
      note: inBucket.length > 0 && inBucket.length < 3 ? '样本不足' : '',
    };
  });

  const attributionCounts = ATTRIBUTIONS.map((name) => ({
    name,
    count: rows.filter((r) => r.state === 'filled' && r.attribution === name).length,
  }));
  const unattributed = rows.filter((r) => r.state === 'filled' && (!r.attribution || r.attribution === '-')).length;

  return { counts, rows, verified, hitRate, buckets, attributionCounts, unattributed };
}

function pct(v) {
  return v === null ? '—' : `${(v * 100).toFixed(1)}%`;
}

function renderReport({ week, entries, calendar, calendarError, execution }) {
  const s = summarize(entries, calendar);
  const c = s.counts;
  const out = [];

  out.push(`# 股票复盘周报 ${week.label}（${week.start} ~ ${week.end}）`, '');

  out.push('## 1. 本周概览', '');
  out.push('| 项 | 数值 |', '|---|---|');
  out.push(`| 预期总数 | ${c.total} |`);
  out.push(`| 已回填 | ${c.filled} |`);
  out.push(`| 待回填（未到期） | ${c.pendingNotDue} |`);
  out.push(`| 逾期缺口 | ${c.overdue}${c.overdueUnknown ? ` + ${c.overdueUnknown} 条无法判定` : ''} |`);
  out.push(`| 命中 / 部分命中 / 未命中 | ${c.hit} / ${c.partial} / ${c.miss} |`);
  out.push(`| 未验证（取数失败或无代码） | ${c.unverified} |`);
  out.push(`| 命中率（已回填、不含未验证） | ${s.verified === 0 ? '—（尚无可判定样本）' : pct(s.hitRate)} |`);
  out.push('');

  out.push('## 2. 把握分校准', '');
  out.push('| 把握分 | 样本 | 命中 | 部分命中 | 未命中 | 命中率 | 备注 |', '|---|---|---|---|---|---|---|');
  for (const b of s.buckets) {
    out.push(`| ${b.score} | ${b.sample} | ${b.hit} | ${b.partial} | ${b.miss} | ${pct(b.rate)} | ${b.note || ''} |`);
  }
  out.push('');

  out.push('## 3. 归因分布', '');
  out.push('| 归因 | 次数 | 占比 |', '|---|---|---|');
  const attributedTotal = c.filled || 0;
  for (const a of s.attributionCounts) {
    const share = attributedTotal === 0 ? '—' : pct(a.count / attributedTotal);
    out.push(`| ${a.name} | ${a.count} | ${share} |`);
  }
  if (s.unattributed > 0) out.push(`| 未填 | ${s.unattributed} | ${pct(s.unattributed / attributedTotal)} |`);
  out.push('', '人工复盘结论：______（手填）', '');

  out.push('## 4. 逾期缺口（不推定结果）', '');
  const overdue = s.rows.filter((r) => r.state === 'overdue');
  if (overdue.length === 0) {
    out.push('本周无逾期缺口。', '');
  } else {
    out.push('| 条目 | 标的 | 验证时点 | 已过交易日 |', '|---|---|---|---|');
    for (const r of overdue) {
      out.push(`| ${r.id} | ${r.target} | ${r.verifyAt} | ${r.daysAfter} |`);
    }
    out.push('', '逾期条目不自动推定结果，需回填或显性放弃。', '');
  }
  if (c.overdueUnknown > 0) {
    out.push(`另有 ${c.overdueUnknown} 条待回填条目无法判定逾期：交易日历取数失败${calendarError ? `（${calendarError}）` : ''}，不做推定。`, '');
  }

  renderExecution(out, execution);

  out.push('## 6. 纪律自检（手填）', '');
  out.push('- [ ] 本周有计划外交易（看上面 5 里临时单那几行）');
  out.push('- [ ] 有未按失效条件处理的持仓');
  out.push('- [ ] 有追高开仓', '');

  out.push('## 7. 下周修正（手填，最多 3 条）', '');
  out.push('1. ______', '2. ______', '3. ______', '');

  out.push('---', '');
  out.push('- **工具性质**：判断质量的统计账本，不是行情软件、不是荐股工具、不是回测平台，不构成投资建议。');
  out.push('- **数据来源**：腾讯公开行情；个股前复权（qfq），指数不复权。交易日历取自数据源实际返回的 bar，本地不维护节假日表。');
  out.push(`- **口径**：命中率 = 命中 ÷（命中 + 部分命中 + 未命中），「未验证」不计入分母；板块同步度类条件无法机器判定，由人工归因。逾期判定：自然周内，验证时点后超过 ${OVERDUE_TRADING_DAYS} 个交易日（即已过 ${OVERDUE_TRADING_DAYS + 1} 个交易日）仍未回填。`);

  return { markdown: `${out.join('\n')}\n`, summary: s };
}

function pctOr(v) {
  return v === null || v === undefined ? '—' : pct(v);
}

// P2：把「计划单 vs 临时单」的结果并进周报。数据只从 fills + 台账 + 行情来，
// 一天一天调用 review 的同一套口径，不另写一份判定规则。
async function buildExecution({ home, member, tenant, week, deps = {} }) {
  const dates = [];
  for (let d = parseUTC(week.start); fmtUTC(d) <= week.end; d = new Date(d.getTime() + 86400000)) {
    dates.push(fmtUTC(d));
  }

  const days = [];
  for (const date of dates) {
    if (!fs.existsSync(fillsStore.fillsPath(home, member, date))) continue;
    const out = await review.buildReview({ home, member, tenant, date, deps });
    if (out.status !== 'ok') continue;
    days.push({ date, counts: out.counts, rates: out.rates, rows: out.rows });
  }

  const totals = { 'planned-executed': 0, 'planned-missed': 0, adhoc: 0, 'plan-only': 0, 'intraday-t': 0 };
  const agg = { planned: { win: 0, lose: 0, total: 0 }, adhoc: { win: 0, lose: 0, total: 0 }, t: { win: 0, lose: 0, total: 0 } };
  const adhocList = [];
  for (const d of days) {
    for (const k of Object.keys(totals)) totals[k] += d.counts[k] || 0;
    for (const k of Object.keys(agg)) {
      agg[k].win += d.rates[k].win;
      agg[k].lose += d.rates[k].lose;
      agg[k].total += d.rates[k].total;
    }
    for (const r of d.rows) {
      if (r.category === 'adhoc') adhocList.push({ date: d.date, target: r.target, t1Text: r.t1Text, note: r.note });
    }
  }
  const finish = (a) => ({ ...a, value: a.total ? a.win / a.total : null });

  const notes = [];
  for (const [key, name] of [['planned', '计划单'], ['adhoc', '临时单'], ['t', '日内T']]) {
    if (agg[key].total > 0 && agg[key].total < MIN_SAMPLE) notes.push(`${name}本周只有 ${agg[key].total} 笔可判，样本不足，只记录不下结论`);
  }
  const tradeCount = totals['planned-executed'] + totals.adhoc + totals['intraday-t'];

  return {
    days: days.map((d) => ({ date: d.date, counts: d.counts, rates: d.rates })),
    totals: { ...totals, tradeCount },
    rates: { planned: finish(agg.planned), adhoc: finish(agg.adhoc), t: finish(agg.t) },
    adhocList,
    notes,
  };
}

function renderExecution(out, execution) {
  out.push('## 5. 执行质量（计划 vs 实际成交）', '');
  if (!execution || execution.days.length === 0) {
    out.push('本周没有登记任何成交，无法评估「计划 vs 临时单」。先 `stock fills --from <文件> --confirm` 登记。', '');
    return;
  }
  out.push('| 日期 | 计划内执行 | 计划内未执行 | 临时单 | 日内T | 计划单胜率 | 临时单胜率 |');
  out.push('|---|---|---|---|---|---|---|');
  for (const d of execution.days) {
    out.push(`| ${d.date} | ${d.counts['planned-executed']} | ${d.counts['planned-missed']} | ${d.counts.adhoc} | ${d.counts['intraday-t']} | ${pctOr(d.rates.planned.value)} | ${pctOr(d.rates.adhoc.value)} |`);
  }
  out.push('');
  const t = execution.totals;
  const r = execution.rates;
  out.push(`- 本周成交 ${execution.days.length} 天：计划内执行 ${t['planned-executed']} 笔、计划内未执行 ${t['planned-missed']} 条、临时单 ${t.adhoc} 笔、日内T ${t['intraday-t']} 对。`);
  if (t.tradeCount > 0) out.push(`- 临时单占比 ${pct(t.adhoc / t.tradeCount)}（临时单 ${t.adhoc} ÷ 独立判断 ${t.tradeCount} 笔）。`);
  out.push(`- 计划单 T+1 胜率 ${pctOr(r.planned.value)}（${r.planned.win} 胜 / ${r.planned.lose} 负 / ${r.planned.total} 笔可判）｜临时单 T+1 胜率 ${pctOr(r.adhoc.value)}（${r.adhoc.win} 胜 / ${r.adhoc.lose} 负 / ${r.adhoc.total} 笔可判）。`);
  out.push(`- 做T ${r.t.total} 对：降成本 ${r.t.win}、抬成本 ${r.t.lose}（成功率 ${pctOr(r.t.value)}，卖价高于买价即成功，当日可判）。`);
  for (const n of execution.notes) out.push(`- ${n}`);
  out.push('');
  if (execution.adhocList.length) {
    out.push('本周临时单（计划外的每一笔，逐条看）：', '');
    for (const a of execution.adhocList) out.push(`- ${a.date} ${a.target}：T+1 ${a.t1Text}${a.note ? `；${a.note}` : ''}`);
    out.push('');
  }
}

function saveReport({ home, member, week, markdown }) {  const file = resolveMemberPath(home, member, APP, 'reports', `${week.start}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, markdown);
  return path.relative(home, file).split(path.sep).join('/');
}

async function buildWeekReport({ home, member, tenant, date, save = false, deps = {} }) {
  const week = weekRange(date);
  const entries = ledger.readRange(home, member, week.start, week.end);

  let calendar = null;
  let calendarError = null;
  try {
    policy.assertDataSource(tenant, 'tencent');
    policy.assertNetwork(tenant, 'public-quotes');
    const series = await quotes.fetchSeries(CALENDAR_SYMBOL, {
      count: 120,
      fetchImpl: deps.fetchImpl,
    });
    calendar = { latest: quotes.lastTradingDay(series), tradingDays: series.tradingDays, provider: series.provider };
  } catch (err) {
    calendarError = err.message;
  }

  const execution = await buildExecution({ home, member, tenant, week, deps });
  const { markdown, summary } = renderReport({ week, entries, calendar, calendarError, execution });
  const file = save ? saveReport({ home, member, week, markdown }) : null;

  return {
    app: APP,
    command: 'report',
    status: 'ok',
    week,
    counts: summary.counts,
    execution,
    calendar: calendar ? { latest: calendar.latest, provider: calendar.provider } : { error: calendarError },
    file,
    markdown,
  };
}

/** Natural month: 1st .. last day of the month containing `dateStr`. */
function monthRange(dateStr) {
  const d = parseUTC(dateStr);
  // parseUTC 会把 2026-13-01 进位成 2027-01-01，必须回写比对才算真校验
  if (Number.isNaN(d.getTime()) || fmtUTC(d) !== String(dateStr)) {
    throw new Error(`invalid date "${dateStr}": expected YYYY-MM-DD`);
  }
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  return {
    start: fmtUTC(new Date(Date.UTC(y, m, 1))),
    end: fmtUTC(new Date(Date.UTC(y, m + 1, 0))),
    label: `${y}-${pad(m + 1)}`,
  };
}

/** Per-setup stats. 未标注 (legacy entries) is listed only when it actually has entries. */
function setupBuckets(rows) {
  return [...SETUPS, UNTAGGED_SETUP]
    .map((name) => {
      const inBucket = rows.filter((r) => r.setup === name);
      // 「未验证」不进分母：取数失败不是判断错的证据
      const decided = inBucket.filter((r) => r.state === 'filled' && r.result !== '未验证');
      const hit = decided.filter((r) => r.result === '命中').length;
      const partial = decided.filter((r) => r.result === '部分命中').length;
      const miss = decided.filter((r) => r.result === '未命中').length;
      return {
        name,
        total: inBucket.length,
        decided: decided.length,
        hit,
        partial,
        miss,
        rate: decided.length === 0 ? null : hit / decided.length,
        note: decided.length > 0 && decided.length < MIN_SAMPLE ? '样本不足' : '',
      };
    })
    .filter((b) => b.name !== UNTAGGED_SETUP || b.total > 0);
}

function renderMonthReport({ month, entries, calendar, calendarError }) {
  const s = summarize(entries, calendar);
  const c = s.counts;
  const setups = setupBuckets(s.rows);
  const out = [];

  out.push(`# 股票复盘月报 ${month.label}（${month.start} ~ ${month.end}）`, '');

  out.push('## 1. 本月概览', '');
  out.push('| 项 | 数值 |', '|---|---|');
  out.push(`| 预期总数 | ${c.total} |`);
  out.push(`| 已回填 | ${c.filled} |`);
  out.push(`| 待回填（未到期） | ${c.pendingNotDue} |`);
  out.push(`| 逾期缺口 | ${c.overdue}${c.overdueUnknown ? ` + ${c.overdueUnknown} 条无法判定` : ''} |`);
  out.push(`| 命中 / 部分命中 / 未命中 | ${c.hit} / ${c.partial} / ${c.miss} |`);
  out.push(`| 未验证（取数失败或无代码） | ${c.unverified} |`);
  out.push(`| 命中率（已回填、不含未验证） | ${s.verified === 0 ? '—（本月无可判定样本）' : pct(s.hitRate)} |`);
  out.push('');

  out.push('## 2. 按 setup 类型', '');
  out.push('| 类型 | 条目 | 可判定 | 命中 | 部分命中 | 未命中 | 命中率 | 备注 |', '|---|---|---|---|---|---|---|---|');
  for (const b of setups) {
    out.push(`| ${b.name} | ${b.total} | ${b.decided} | ${b.hit} | ${b.partial} | ${b.miss} | ${pct(b.rate)} | ${b.note || ''} |`);
  }
  if (setups.every((b) => b.decided === 0)) {
    out.push('', '本月没有任何可判定样本，先把「回填」补齐再看类型差异。', '');
  } else {
    out.push('', '命中率只在「可判定」样本上计算；样本 < 3 的桶标「样本不足」，不要据此下结论。', '');
  }

  out.push('## 3. 把握分校准', '');
  out.push('| 把握分 | 样本 | 命中 | 部分命中 | 未命中 | 命中率 | 备注 |', '|---|---|---|---|---|---|---|');
  for (const b of s.buckets) {
    out.push(`| ${b.score} | ${b.sample} | ${b.hit} | ${b.partial} | ${b.miss} | ${pct(b.rate)} | ${b.note || ''} |`);
  }
  out.push('');

  out.push('## 4. 归因分布', '');
  out.push('| 归因 | 次数 | 占比 |', '|---|---|---|');
  for (const a of s.attributionCounts) {
    const share = c.filled === 0 ? '—' : pct(a.count / c.filled);
    out.push(`| ${a.name} | ${a.count} | ${share} |`);
  }
  if (s.unattributed > 0) out.push(`| 未填 | ${s.unattributed} | ${pct(s.unattributed / c.filled)} |`);
  out.push('');

  out.push('## 5. 逾期缺口（不推定结果）', '');
  const overdue = s.rows.filter((r) => r.state === 'overdue');
  if (overdue.length === 0) {
    out.push('本月无逾期缺口。', '');
  } else {
    out.push('| 条目 | 标的 | 类型 | 验证时点 | 已过交易日 |', '|---|---|---|---|---|');
    for (const r of overdue) {
      out.push(`| ${r.id} | ${r.target} | ${r.setup} | ${r.verifyAt} | ${r.daysAfter} |`);
    }
    out.push('', '逾期条目不自动推定结果，需回填或显性放弃。', '');
  }
  if (c.overdueUnknown > 0) {
    out.push(`另有 ${c.overdueUnknown} 条待回填条目无法判定逾期：交易日历取数失败${calendarError ? `（${calendarError}）` : ''}，不做推定。`, '');
  }

  // 月报只统计台账（计划本身），不复算成交执行质量：执行质量要逐日拉行情对 T+1，
  // 在这里再算一遍就是第二套口径。要说清楚边界，别让人以为「本月没有临时单」。
  out.push('- 执行质量（计划内执行 / 临时单 / 日内T / 持仓止损）只在**周报**和**逐日复盘**里算，本表不重复统计；想看某个月的执行质量，用 `stock report --date <该月任一周>` 逐周看。', '');

  out.push('## 6. 月度结论与下月修正（手填）', '');  out.push('- 本月哪种类型最可靠：______');
  out.push('- 哪种类型该少做或不做：______');
  out.push('- 把握分是否高估：______');
  out.push('- 下月最多 3 条修正：', '  1. ______', '  2. ______', '  3. ______', '');

  out.push('---', '');
  out.push('- **工具性质**：判断质量的统计账本，不是行情软件、不是荐股工具、不是回测平台，不构成投资建议。');
  out.push('- **数据来源**：腾讯公开行情；个股前复权（qfq），指数不复权。交易日历取自数据源实际返回的 bar，本地不维护节假日表。');
  out.push(`- **口径**：按月内记录日归集；命中率 = 命中 ÷（命中 + 部分命中 + 未命中），「未验证」不计入分母；类型为空的老条目计入「${UNTAGGED_SETUP}」，不回填。逾期判定：验证时点后超过 ${OVERDUE_TRADING_DAYS} 个交易日（即已过 ${OVERDUE_TRADING_DAYS + 1} 个交易日）仍未回填。`);

  return { markdown: `${out.join('\n')}\n`, summary: { ...s, setups } };
}

function saveMonthReport({ home, member, month, markdown }) {
  const file = resolveMemberPath(home, member, APP, 'reports', `month-${month.label}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, markdown);
  return path.relative(home, file).split(path.sep).join('/');
}

async function loadCalendar(tenant, deps) {
  try {
    policy.assertDataSource(tenant, 'tencent');
    policy.assertNetwork(tenant, 'public-quotes');
    const series = await quotes.fetchSeries(CALENDAR_SYMBOL, {
      count: 120,
      fetchImpl: deps.fetchImpl,
    });
    return {
      calendar: { latest: quotes.lastTradingDay(series), tradingDays: series.tradingDays, provider: series.provider },
      calendarError: null,
    };
  } catch (err) {
    return { calendar: null, calendarError: err.message };
  }
}

async function buildMonthReport({ home, member, tenant, date, save = false, deps = {} }) {
  const month = monthRange(date);
  const entries = ledger.readRange(home, member, month.start, month.end);
  const { calendar, calendarError } = await loadCalendar(tenant, deps);

  const { markdown, summary } = renderMonthReport({ month, entries, calendar, calendarError });
  const file = save ? saveMonthReport({ home, member, month, markdown }) : null;

  return {
    app: APP,
    command: 'month',
    status: 'ok',
    month,
    counts: summary.counts,
    setups: summary.setups.map((b) => ({
      name: b.name, total: b.total, decided: b.decided, hit: b.hit,
      partial: b.partial, miss: b.miss, rate: b.rate, note: b.note,
    })),
    calendar: calendar ? { latest: calendar.latest, provider: calendar.provider } : { error: calendarError },
    file,
    markdown,
  };
}

module.exports = {
  CALENDAR_SYMBOL,
  OVERDUE_TRADING_DAYS,
  MIN_SAMPLE,
  weekRange,
  monthRange,
  summarize,
  loadCalendar,
  setupBuckets,
  renderReport,
  renderExecution,
  buildExecution,
  renderMonthReport,
  saveReport,
  saveMonthReport,
  buildWeekReport,
  buildMonthReport,
};

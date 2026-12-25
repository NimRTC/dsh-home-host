'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveMemberPath } = require('../../tenant');
const { writeAtomic } = require('../../util');
const policy = require('../../policy');
const ledger = require('./ledger');
const quotes = require('./quotes');

const APP = 'stock';
const CALENDAR_SYMBOL = 'sh000001';
const OVERDUE_TRADING_DAYS = 1; // 「超过 1 个交易日」→ 已过 >= 2 个交易日
const ATTRIBUTIONS = ['环境误判', '板块节奏错', '个股事件', '执行纪律', '纯随机噪声'];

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

function renderReport({ week, entries, calendar, calendarError }) {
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

  out.push('## 5. 纪律自检（手填）', '');
  out.push('- [ ] 本周有计划外交易');
  out.push('- [ ] 有未按失效条件处理的持仓');
  out.push('- [ ] 有追高开仓', '');

  out.push('## 6. 下周修正（手填，最多 3 条）', '');
  out.push('1. ______', '2. ______', '3. ______', '');

  out.push('---', '');
  out.push('- **工具性质**：判断质量的统计账本，不是行情软件、不是荐股工具、不是回测平台，不构成投资建议。');
  out.push('- **数据来源**：腾讯公开行情；个股前复权（qfq），指数不复权。交易日历取自数据源实际返回的 bar，本地不维护节假日表。');
  out.push(`- **口径**：命中率 = 命中 ÷（命中 + 部分命中 + 未命中），「未验证」不计入分母；板块同步度类条件无法机器判定，由人工归因。逾期判定：自然周内，验证时点后超过 ${OVERDUE_TRADING_DAYS} 个交易日（即已过 ${OVERDUE_TRADING_DAYS + 1} 个交易日）仍未回填。`);

  return { markdown: `${out.join('\n')}\n`, summary: s };
}

function saveReport({ home, member, week, markdown }) {
  const file = resolveMemberPath(home, member, APP, 'reports', `${week.start}.md`);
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

  const { markdown, summary } = renderReport({ week, entries, calendar, calendarError });
  const file = save ? saveReport({ home, member, week, markdown }) : null;

  return {
    app: APP,
    command: 'report',
    status: 'ok',
    week,
    counts: summary.counts,
    calendar: calendar ? { latest: calendar.latest, provider: calendar.provider } : { error: calendarError },
    file,
    markdown,
  };
}

module.exports = {
  CALENDAR_SYMBOL,
  OVERDUE_TRADING_DAYS,
  weekRange,
  summarize,
  renderReport,
  saveReport,
  buildWeekReport,
};

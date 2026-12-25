'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const members = require('../src/members');
const tenant = require('../src/tenant');
const stockApp = require('../src/apps/stock');
const report = require('../src/apps/stock/report');

const CAL_DAYS = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'];

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-report-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  members.addMember(home, 'alice', '1111');
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  return home;
}

function calendarFetch(days) {
  return async () => ({
    ok: true,
    json: async () => ({ code: 0, data: { sh000001: { day: days.map((d) => [d, '1', '1', '1', '1', '1']) } } }),
  });
}

function entry(over) {
  return {
    date: '2026-12-22',
    id: 'EXP-2026-12-22-01',
    target: '600036',
    expectation: '若明日站上 MA5 则延续',
    invalidation: '收盘跌破 MA5',
    confidence: 3,
    verifyAt: '2026-12-23 收盘',
    verifyDate: '2026-12-23',
    result: '命中',
    pending: false,
    attribution: '环境误判',
    note: '',
    ...over,
  };
}

test('natural week is Monday..Sunday with an ISO label', () => {
  assert.deepEqual(report.weekRange('2026-12-24'), { start: '2026-12-21', end: '2026-12-27', label: '2026-W52' });
  assert.deepEqual(report.weekRange('2026-12-21'), { start: '2026-12-21', end: '2026-12-27', label: '2026-W52' });
  assert.deepEqual(report.weekRange('2026-12-27'), { start: '2026-12-21', end: '2026-12-27', label: '2026-W52' });
  assert.deepEqual(report.weekRange('2026-12-28'), { start: '2026-12-28', end: '2027-01-03', label: '2026-W53' });
});

test('report counts, calibration buckets, overdue gap and footer', () => {
  const entries = [
    entry({ id: 'A', confidence: 5, result: '命中', attribution: '环境误判' }),
    entry({ id: 'B', confidence: 3, result: '未命中', attribution: '板块节奏错' }),
    entry({ id: 'C', confidence: 1, result: '（回填）', pending: true, verifyDate: '2026-12-18', verifyAt: '2026-12-18 收盘' }),
    entry({ id: 'D', confidence: 2, result: '（回填）', pending: true, verifyDate: '2026-12-25', verifyAt: '2026-12-25 收盘' }),
  ];
  const { markdown, summary } = report.renderReport({
    week: report.weekRange('2026-12-22'),
    entries,
    calendar: { latest: '2026-12-25', tradingDays: CAL_DAYS },
    calendarError: null,
  });

  assert.equal(summary.counts.total, 4);
  assert.equal(summary.counts.filled, 2);
  assert.equal(summary.counts.hit, 1);
  assert.equal(summary.counts.miss, 1);
  assert.equal(summary.counts.overdue, 1);
  assert.equal(summary.counts.pendingNotDue, 1);
  assert.equal(summary.hitRate, 0.5);

  assert.ok(markdown.includes('| 预期总数 | 4 |'));
  assert.ok(markdown.includes('| 命中率（已回填、不含未验证） | 50.0% |'));
  assert.ok(markdown.includes('| 逾期缺口 | 1 |'));
  // sample < 3 in a bucket must be flagged, not silently shown as a rate
  assert.equal(summary.buckets[4].note, '样本不足');
  assert.ok(markdown.includes('样本不足'));
  // overdue entry is listed without inferring a result
  assert.ok(markdown.includes('| C |'));
  assert.ok(markdown.includes('逾期条目不自动推定结果'));
  assert.ok(markdown.includes('| 环境误判 | 1 |'));
  assert.ok(markdown.includes('不构成投资建议'));
  assert.ok(markdown.includes('前复权'));
});

test('without a calendar the gap is reported as undeterminable, never guessed', () => {
  const entries = [entry({ id: 'C', result: '（回填）', pending: true, verifyDate: '2026-12-18' })];
  const { markdown, summary } = report.renderReport({
    week: report.weekRange('2026-12-22'),
    entries,
    calendar: null,
    calendarError: 'offline mode',
  });
  assert.equal(summary.counts.overdue, 0);
  assert.equal(summary.counts.overdueUnknown, 1);
  assert.ok(markdown.includes('无法判定逾期'));
  assert.ok(markdown.includes('offline mode'));
});

test('buildWeekReport reads the real ledger and can save the weekly file', async (t) => {
  const home = setup(t);
  const base = { home, member: 'alice', tenant: stockApp.manifest };

  stockApp.record({ home, member: 'alice', date: '2026-12-22', draft: {
    target: '600036', expectation: '若明日站上 MA5 则延续', invalidation: '收盘跌破 MA5',
    confidence: 5, verifyAt: '2026-12-23 收盘',
  } });
  stockApp.record({ home, member: 'alice', date: '2026-12-24', draft: {
    target: '601318', expectation: '若明日放量则新高', invalidation: '收盘跌破 MA10',
    confidence: 3, verifyAt: '2026-12-25 收盘',
  } });
  stockApp.record({ home, member: 'alice', date: '2026-12-25', draft: {
    target: '600519', expectation: '若明日缩量则回踩', invalidation: '放量新高',
    confidence: 2, verifyAt: '2026-12-25 收盘',
  } });

  await stockApp.verify({ ...base, flags: {
    date: '2026-12-24', confirm: true, id: 'EXP-2026-12-24-01', result: '命中', attribution: '个股事件',
  } });

  const out = await stockApp.report({ ...base, flags: { date: '2026-12-24', save: true }, deps: { fetchImpl: calendarFetch(CAL_DAYS) } });

  assert.equal(out.status, 'ok');
  assert.equal(out.week.start, '2026-12-21');
  assert.equal(out.counts.total, 3);
  assert.equal(out.counts.filled, 1);
  assert.equal(out.counts.overdue, 1, '12-22 那条验证时点 12-23，之后已过 2 个交易日');
  assert.equal(out.counts.pendingNotDue, 1);
  assert.equal(out.calendar.latest, '2026-12-25');
  assert.equal(out.file, 'alice/stock/reports/2026-12-21.md');

  const saved = fs.readFileSync(path.join(home, 'alice', 'stock', 'reports', '2026-12-21.md'), 'utf8');
  assert.ok(saved.includes('# 股票复盘周报 2026-W52'));
  assert.ok(saved.includes('| EXP-2026-12-22-01 |'));
  assert.ok(!saved.includes('EXP-2026-12-25-01'), '未到期的条目不该进逾期表');
});

test('offline report still returns a usable shell without inventing gaps', async (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', date: '2026-12-22', draft: {
    target: '600036', expectation: '若明日站上 MA5 则延续', invalidation: '收盘跌破 MA5',
    confidence: 4, verifyAt: '2026-12-23 收盘',
  } });

  const prev = process.env.HOMEHOST_OFFLINE;
  process.env.HOMEHOST_OFFLINE = '1';
  try {
    const out = await stockApp.report({ home, member: 'alice', tenant: stockApp.manifest, flags: { date: '2026-12-22' } });
    assert.equal(out.status, 'ok');
    assert.equal(out.counts.overdue, 0);
    assert.equal(out.counts.overdueUnknown, 1);
    assert.match(out.calendar.error, /offline/);
  } finally {
    if (prev === undefined) delete process.env.HOMEHOST_OFFLINE;
    else process.env.HOMEHOST_OFFLINE = prev;
  }
});

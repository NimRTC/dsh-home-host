'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const members = require('../src/members');
const tenant = require('../src/tenant');
const stockApp = require('../src/apps/stock');
const reminder = require('../src/apps/stock/remind');
const fills = require('../src/apps/stock/fills');
/** 成交走真实入口（buildFills + confirm），与生产同一路径。 */
function addFills(home, date, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-remindfills-'));
  const file = path.join(dir, 'f.json');
  fs.writeFileSync(file, JSON.stringify({ date, rows }), 'utf8');
  const res = fills.buildFills({ home, member: 'alice', date, from: file, confirm: true });
  assert.equal(res.status, 'recorded');
  return res;
}

const CAL_DAYS = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'];

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-remind-'));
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

function offlineFetch() {
  return async () => {
    throw new Error('offline');
  };
}

/** 盘后 15:30 的本地时间，避免「没到收盘」分支干扰。 */
const AFTER_CLOSE = new Date(2026, 11, 24, 15, 30);

function recordEntry(home, date, extra = {}) {
  return stockApp.record({
    home,
    member: 'alice',
    date,
    draft: {
      target: '600036',
      expectation: '若明日收盘站上 MA5 则延续',
      invalidation: '收盘跌破 MA5',
      confidence: 3,
      verifyAt: `${date} 收盘`,
      ...extra,
    },
  });
}

test('trading day without a record asks for the post-close record', async (t) => {
  const home = setup(t);
  const res = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-24' }, now: AFTER_CLOSE,
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(res.isTradingDay, true);
  assert.equal(res.recordedToday, 0);
  assert.equal(res.shouldRemind, true);
  assert.equal(res.nextAction, 'record-today');
  assert.ok(res.reasons.includes(reminder.REASONS.TRADING_DAY_NOT_RECORDED));
  // 提醒不写任何文件
  assert.equal(fs.existsSync(path.join(home, 'alice', 'stock', 'reminders')), false);
});

test('non-trading day stays silent and says why', async (t) => {
  const home = setup(t);
  // 2026-12-26 是周六，不在假日历里
  const res = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-26' }, now: AFTER_CLOSE,
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(res.isTradingDay, false);
  assert.equal(res.shouldRemind, false);
  assert.equal(res.nextAction, 'nothing');
  assert.match(res.message, /非交易日/);
});

test('a calendar it cannot read is reported, never guessed', async (t) => {
  const home = setup(t);
  const res = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-24' }, now: AFTER_CLOSE,
    deps: { fetchImpl: offlineFetch() },
  });
  assert.equal(res.isTradingDay, null);
  assert.equal(res.shouldRemind, false);
  assert.ok(res.calendarError);
  assert.ok(res.reasons.includes(reminder.REASONS.CALENDAR_UNKNOWN));
  assert.match(res.message, /无法判定/);
});

test('before the close it does not nag', async (t) => {
  const home = setup(t);
  const res = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-24' }, now: new Date(2026, 11, 24, 14, 5),
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(res.early, true);
  assert.equal(res.shouldRemind, false);
  assert.ok(res.reasons.includes(reminder.REASONS.BEFORE_CLOSE));
});

test('entries already due that day turn the reminder into a backfill nudge', async (t) => {
  const home = setup(t);
  // 12-23 记的、验证时点是 12-23 收盘：到 12-24 已过 1 个交易日 → 到期待回填
  recordEntry(home, '2026-12-23');
  const res = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-24' }, now: AFTER_CLOSE,
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(res.pendingDue, 1);
  assert.equal(res.shouldRemind, true);
  assert.equal(res.nextAction, 'backfill-first');
  assert.equal(res.dueItems[0].id, 'EXP-2026-12-23-01');

  // 再晚一天（12-25）：已过 2 个交易日（12-24、12-25）→ 从「到期」升级成「逾期」
  const later = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-25' }, now: AFTER_CLOSE,
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(later.overdue, 1);
  assert.equal(later.overdueItems[0].daysAfter, 2);
  assert.ok(later.reasons.includes(reminder.REASONS.OVERDUE));
});

test('a filled entry leaves the day quiet once the record exists', async (t) => {
  const home = setup(t);
  const rec = recordEntry(home, '2026-12-23');
  const res0 = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-24' }, now: AFTER_CLOSE,
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(res0.nextAction, 'backfill-first');
  stockApp.verify; // 回填走 verify 的 confirm 分支，这里直接写台账以免依赖行情
  stockApp.ledgerFile; // 保持引用，说明我们用的是同一份台账
  const ledgerMod = require('../src/apps/stock/ledger');
  ledgerMod.fillVerify({
    home, member: 'alice', date: '2026-12-23', id: rec.id,
    result: '命中', attribution: '个股事件', note: '收盘站上 MA5',
  });
  recordEntry(home, '2026-12-24');

  const res = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-24' }, now: AFTER_CLOSE,
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(res.pendingDue, 0);
  assert.equal(res.overdue, 0);
  assert.equal(res.recordedToday, 1);
  assert.equal(res.shouldRemind, false);
  assert.equal(res.nextAction, 'nothing');
  assert.ok(res.reasons.includes(reminder.REASONS.ALREADY_RECORDED));
});

test('a weekend still surfaces a backfill gap instead of claiming there is nothing', async (t) => {
  const home = setup(t);
  recordEntry(home, '2026-12-24');
  const res = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-26' }, now: AFTER_CLOSE,
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(res.isTradingDay, false);
  assert.equal(res.shouldRemind, false, '定时提醒只在交易日发');
  assert.equal(res.pendingDue, 1);
  assert.equal(res.nextAction, 'backfill-first', '有欠账就先还账');
  assert.match(res.message, /非交易日/);
  assert.match(res.message, /待回填/);
});

test('--log writes one line only when it actually reminded', async (t) => {
  const home = setup(t);
  const quiet = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-26', log: true }, now: AFTER_CLOSE,
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(quiet.logFile, undefined);
  assert.equal(fs.existsSync(path.join(home, 'alice', 'stock', 'reminders')), false);

  const loud = await stockApp.remind({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-24', log: true }, now: AFTER_CLOSE,
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(loud.logFile, 'alice/stock/reminders/2026-12.log');
  const text = fs.readFileSync(path.join(home, 'alice', 'stock', 'reminders', '2026-12.log'), 'utf8');
  assert.match(text, /2026-12-24 remind: recordedToday=0/);
  assert.match(text, /action=record-today/);
});

test('盘后提醒也报持仓止损/时限：跌破止损的仓要出现在提醒里，声明等解套的不算', async (t) => {
  const home = setup(t);
  const fills = require('../src/apps/stock/fills');
  const review = require('../src/apps/stock/review');
  const day = '2026-12-25';
  // 12-21 建仓 600 股，12-25 收 213.21 跌穿 240.978 × 96% = 231.34
  addFills(home, '2026-12-21', [{ time: '09:31:00', symbol: '603893', name: '瑞芯微', side: 'buy', price: 240.978, qty: 600 }]);
  stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '603893', hold: '短线' } });
  const bars = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25']
    .map((d, i) => [d, '241', i === 4 ? '213.21' : '236', i === 4 ? '213.21' : '241', '210', '10000']);
  const deps = { fetchImpl: async (url) => {
    const m = String(url).match(/param=([a-z]{2}\d{6})/);
    const symbol = m ? m[1] : '';
    const body = symbol === 'sh000001' ? { sh000001: { day: bars } } : { [symbol]: { qfqday: bars } };
    return { ok: true, json: async () => ({ code: 0, data: body }) };
  } };

  let res = await reminder.buildReminder({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: day, deps,
  });
  assert.match(res.message, /持仓要处理/);
  assert.match(res.message, /603893|瑞芯微/);
  assert.match(res.message, /已跌破止损/);
  assert.equal(res.nextAction, 'check-positions');
  assert.equal(res.positions.items.length > 0, true);

  // 声明等解套后：不再当「要处理」，提醒回到正常口径
  stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '603893', 'waive-stop': true } });
  res = await reminder.buildReminder({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: day, deps,
  });
  assert.doesNotMatch(res.message, /已跌破止损/);
  assert.equal(res.positions.items.length, 0);
  assert.equal(res.positions.summary.waived, 1);
});

test('逐笔行的止损提示也用登记表口径：只在 position 登记短线，逐笔行照样给止损线（ETF 三位小数）', async (t) => {
  const home = setup(t);
  const fills = require('../src/apps/stock/fills');
  const review = require('../src/apps/stock/review');
  const day = '2026-12-25';
  addFills(home, '2026-12-25', [{ time: '14:38:47', symbol: '588060', name: '科创50ETF广发', side: 'buy', price: 0.788, qty: 50000 }]);
  stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '588060', hold: '短线', days: '3' } });
  const bars = [['2026-12-24', '0.79', '0.79', '0.79', '0.79', '10000'],
    ['2026-12-25', '0.788', '0.784', '0.79', '0.78', '10000']];
  const res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: day,
    deps: { fetchImpl: async () => ({ ok: true, json: async () => ({ data: { sh588060: { day: bars } } }) }) },
  });
  const row = res.rows.find((r) => r.code === '588060');
  assert.match(row.note, /止损线 0\.756/);
  assert.doesNotMatch(row.note, /止损线 0\.76（/);
});
test('明天的日期不能被判成非交易日：日历没到那一天就说「未定」', async (t) => {
  const home = setup(t);
  // 日历只有 12-21..12-25 这几根；12-28 是下周一（工作日）→ 不能说没开市
  const res = await reminder.buildReminder({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-28',
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(res.isTradingDay, null);
  assert.ok(res.reasons.includes('calendar-not-yet-published'));
  assert.match(res.message, /还没更新到这一天/);
  // 同一天的周末仍然可以直接判定（不需要 K 线）
  const sat = await reminder.buildReminder({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-26',
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });
  assert.equal(sat.isTradingDay, false);
});

test('行情三入口：主入口 501 时退到 kline/kline，并如实标 source、说明没有复权', async (t) => {
  const quotes = require('../src/apps/stock/quotes');
  const seen = [];
  const bars = [['2026-12-25', '13.81', '13.63', '13.9', '13.5', '10000']];
  const res = await quotes.fetchSeries('sh688783', {
    count: 5,
    fetchImpl: async (url) => {
      seen.push(url);
      if (url.includes('fqkline')) return { ok: false, status: 501, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ code: 0, data: { sh688783: { day: bars } } }) };
    },
  });
  assert.equal(seen.length, 3, '前两个入口都该试过');
  assert.ok(seen[2].includes('kline/kline'));
  assert.ok(!seen[2].includes('qfq'), '第三入口不带复权参数');
  assert.equal(res.source, 'web.ifzq-kline');
  assert.equal(res.adjust, 'none');
  assert.equal(res.provider, 'tencent');
  assert.equal(res.rows.at(-1).close, 13.63);
});
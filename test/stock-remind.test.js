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

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const members = require('../src/members');
const tenant = require('../src/tenant');
const stockApp = require('../src/apps/stock');
const fills = require('../src/apps/stock/fills');
const review = require('../src/apps/stock/review');

const DATE = '2026-12-25';

const PLAN = {
  target: '西安奕材（688783）',
  setup: '超跌反弹',
  action: '加仓',
  why: '跟踪过的票，跌破 15 认为安全边际够',
  expectation: '若明日不破 13.60 则逐步回到 15 上方',
  invalidation: '收盘跌破 13.00 或连续两日缩量新低',
  confidence: 3,
  verifyAt: '2026-12-30 收盘',
};

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-review-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  members.addMember(home, 'alice', '1111');
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  return home;
}

/** 腾讯 fqkline 形状：{ data: { sh688783: { qfqday: [[date, open, close, high, low, volume], …] } } } */
function fakeFetch(map) {
  return async (url) => {
    const m = String(url).match(/param=([a-z]{2}\d{6})/);
    const symbol = m ? m[1] : null;
    const bars = map[symbol] || [];
    return { ok: true, json: async () => ({ data: { [symbol]: { qfqday: bars } } }) };
  };
}

function bar(date, close) {
  return [date, close, close, close, close, 10000];
}

function addFills(home, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-reviewsrc-'));
  const file = path.join(dir, 'f.json');
  fs.writeFileSync(file, JSON.stringify({ date: DATE, rows }), 'utf8');
  const res = fills.buildFills({ home, member: 'alice', date: DATE, from: file, confirm: true });
  assert.equal(res.status, 'recorded');
  return res;
}

const T = tenant.loadTenant;

test('review: 计划内执行，胜负按 T+1 收盘（加权均价对比）', async (t) => {
  const home = setup(t);
  tenant.loadTenant(home, 'alice', 'stock');
  stockApp.record({ home, member: 'alice', draft: PLAN, date: DATE });
  addFills(home, [
    { time: '09:35:28', symbol: '688783', name: '西安奕材', side: 'buy', price: 14.15, qty: 1000 },
    { time: '13:54:07', symbol: '688783', name: '西安奕材', side: 'buy', price: 13.64, qty: 1000 },
  ]);

  const tenantJson = T(home, 'alice', 'stock');
  const res = await review.buildReview({
    home, member: 'alice', tenant: tenantJson, date: DATE,
    deps: {
      fetchImpl: fakeFetch({
        sh688783: [bar('2026-12-24', 14.23), bar('2026-12-25', 13.63), bar('2026-12-26', 13.9), bar('2026-12-29', 13.5)],
      }),
    },
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.counts['planned-executed'], 1);
  assert.equal(res.counts.adhoc, 0);
  const row = res.rows[0];
  assert.equal(row.category, 'planned-executed');
  assert.equal(row.planAction, '加仓');
  assert.equal(row.t1, 'win'); // 13.90 > 加权均价 13.895
  assert.match(row.note, /理由: 跟踪过的票/);
  assert.match(res.markdown, /计划内执行/);
});

test('review: 无计划的成交算临时单，并给出 T+1 与 3 日两个结果', async (t) => {
  const home = setup(t);
  addFills(home, [
    { time: '14:38:47', symbol: '688783', name: '西安奕材', side: 'buy', price: 14.0, qty: 1000 },
  ]);

  const res = await review.buildReview({
    home, member: 'alice', tenant: T(home, 'alice', 'stock'), date: DATE,
    deps: {
      fetchImpl: fakeFetch({
        sh688783: [bar('2026-12-25', 13.63), bar('2026-12-26', 13.5), bar('2026-12-29', 13.4), bar('2026-12-30', 14.6)],
      }),
    },
  });

  const row = res.rows[0];
  assert.equal(row.category, 'adhoc');
  assert.equal(row.t1, 'lose');
  assert.equal(row.d3, 'win');
  assert.equal(res.rates.adhocD3.win, 1);
  assert.match(row.note, /计划里没有这只票/);
});

test('review: 与计划相反的动作算临时单，不动计划里成交也算临时单', async (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', date: DATE, draft: { ...PLAN, action: '减仓' } });
  stockApp.record({
    home, member: 'alice', date: DATE,
    draft: { ...PLAN, target: '招商银行（600036）', action: '观察', expectation: '若放量站上 MA5 则后续关注' },
  });
  addFills(home, [
    { time: '09:35:28', symbol: '688783', name: '西安奕材', side: 'buy', price: 14.15, qty: 1000 },
    { time: '10:20:00', symbol: '600036', name: '招商银行', side: 'sell', price: 41.5, qty: 200 },
  ]);

  const res = await review.buildReview({
    home, member: 'alice', tenant: T(home, 'alice', 'stock'), date: DATE,
    deps: {
      fetchImpl: fakeFetch({
        sh688783: [bar('2026-12-25', 13.63), bar('2026-12-26', 13.5)],
        sh600036: [bar('2026-12-25', 41.0), bar('2026-12-26', 41.8)],
      }),
    },
  });

  const xa = res.rows.find((r) => r.code === '688783');
  const zs = res.rows.find((r) => r.code === '600036');
  assert.equal(xa.category, 'adhoc');
  assert.match(xa.note, /与计划相反/);
  assert.equal(zs.category, 'adhoc');
  assert.match(zs.note, /计划是「观察」/);
});

test('review: 计划写了没做 = 计划内未执行；观察计划无成交算正常', async (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', date: DATE, draft: PLAN });
  stockApp.record({
    home, member: 'alice', date: DATE,
    draft: { ...PLAN, target: '三七互娱（002555）', action: '观察' },
  });
  // 有一笔别的票的成交：成交文件存在，才谈得上「计划里的票没做」
  addFills(home, [
    { time: '14:38:47', symbol: '588000', name: '科创50ETF', side: 'buy', price: 0.788, qty: 50000 },
  ]);

  const res = await review.buildReview({
    home, member: 'alice', tenant: T(home, 'alice', 'stock'), date: DATE,
    deps: { fetchImpl: fakeFetch({ sh588000: [bar('2026-12-25', 0.79), bar('2026-12-26', 0.8)] }) },
  });

  assert.equal(res.counts['planned-missed'], 1);
  assert.equal(res.counts['plan-only'], 1);
  assert.equal(res.counts.adhoc, 1);
  assert.match(res.markdown, /计划内未执行/);
  assert.match(res.markdown, /西安奕材/);
});

test('review: 没有成交记录时不把计划污蔑成未执行', async (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', date: DATE, draft: PLAN });

  const res = await review.buildReview({
    home, member: 'alice', tenant: T(home, 'alice', 'stock'), date: DATE,
    deps: { fetchImpl: fakeFetch({}) },
  });

  assert.equal(res.status, 'no-fills');
  assert.equal(res.counts['planned-missed'], 0);
  assert.equal(res.counts['plan-only'], 1);
  assert.match(res.markdown, /尚未登记成交/);
});

test('review: 取不到行情时写 unknown，不估算', async (t) => {
  const home = setup(t);
  addFills(home, [
    { time: '09:35:28', symbol: '688783', name: '西安奕材', side: 'buy', price: 14.15, qty: 1000 },
  ]);

  const res = await review.buildReview({
    home, member: 'alice', tenant: T(home, 'alice', 'stock'), date: DATE,
    deps: {
      fetchImpl: async () => { throw new Error('boom'); },
    },
  });

  const row = res.rows[0];
  assert.equal(row.t1, 'unknown');
  assert.match(row.note, /取数失败/);
});

test('record: 动作与选票理由写进台账，非法动作被拒', (t) => {
  const home = setup(t);
  const res = stockApp.record({ home, member: 'alice', draft: PLAN, date: DATE });
  assert.equal(res.action, '加仓');
  const text = fs.readFileSync(path.join(home, 'alice', 'stock', 'ledger', `${DATE}.md`), 'utf8');
  assert.match(text, /- 动作: 加仓/);
  assert.match(text, /- 选票理由: 跟踪过的票/);

  assert.throws(
    () => stockApp.record({ home, member: 'alice', date: DATE, draft: { ...PLAN, action: '梭哈' } }),
    /动作必须是/,
  );
});

test('ledger: 老条目没有动作/理由行也照旧能读', (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', date: DATE, draft: { ...PLAN, action: undefined, why: undefined } });
  const text = fs.readFileSync(path.join(home, 'alice', 'stock', 'ledger', `${DATE}.md`), 'utf8');
  assert.equal(/- 动作:/.test(text), false);
  assert.equal(/- 选票理由:/.test(text), false);

  const entries = require('../src/apps/stock/ledger').readRange(home, 'alice', DATE, DATE);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].action, null);
  assert.equal(entries[0].why, null);
});

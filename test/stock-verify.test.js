'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const members = require('../src/members');
const tenant = require('../src/tenant');
const stockApp = require('../src/apps/stock');
const ledger = require('../src/apps/stock/ledger');
const quotes = require('../src/apps/stock/quotes');

const RECORD_DATE = '2026-12-24';
const VERIFY_DATE = '2026-12-25';
const SYM = 'sh600036';

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-verify-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  members.addMember(home, 'alice', '1111');
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  return home;
}

function draft(over = {}) {
  return {
    target: '银行板块 / 600036',
    expectation: '若明日放量站上 MA5 且板块内 3 只以上同步上涨，则次日有延续',
    invalidation: '收盘跌破 MA5',
    confidence: 3,
    verifyAt: `${VERIFY_DATE} 收盘`,
    ...over,
  };
}

// [date, open, close, high, low, volume]
function bars(closes, volumes) {
  const dates = ['2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', VERIFY_DATE];
  return closes.map((c, i) => [dates[i], String(c), String(c), String(c), String(c), String(volumes[i])]);
}

function fakeFetch(rows) {
  return async () => ({ ok: true, json: async () => ({ code: 0, data: { [SYM]: { qfqday: rows } } }) });
}

test('quotes: code/symbol extraction and indicator math', () => {
  assert.equal(quotes.extractCode('银行板块 / 600036'), '600036');
  assert.equal(quotes.extractCode('600036'), '600036');
  assert.equal(quotes.extractCode('银行板块'), null);
  assert.equal(quotes.extractCode('板块内 3 只同步'), null);
  assert.equal(quotes.toSymbol('600036'), 'sh600036');
  assert.equal(quotes.toSymbol('000001'), 'sz000001');
  assert.throws(() => quotes.toSymbol('9999999'), /invalid code/);

  const series = {
    provider: 'tencent',
    tradingDays: ['2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', VERIFY_DATE],
    rows: bars([10, 10.1, 10.2, 10.3, 10.4, 11.5], [100, 100, 100, 100, 100, 150]).map((r) => ({
      date: r[0], open: +r[1], close: +r[2], high: +r[3], low: +r[4], volume: +r[5],
    })),
  };
  assert.equal(quotes.isTradingDay(series, VERIFY_DATE), true);
  assert.equal(quotes.isTradingDay(series, '2026-12-26'), false);
  assert.equal(quotes.lastTradingDay(series), VERIFY_DATE);

  const ind = quotes.indicatorsAt(series, VERIFY_DATE);
  assert.equal(ind.close, 11.5);
  assert.equal(ind.prevClose, 10.4);
  assert.equal(ind.ma5, 10.5);
  assert.equal(ind.aboveMa5, true);
  assert.equal(ind.breakdownMa5, false);
  assert.equal(ind.volumeRatio, 1.5);
  assert.equal(quotes.indicatorsAt(series, '2026-12-26'), null);
});

test('verify draft: objective data only, minimal context packet, audit written', async (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', draft: draft(), date: RECORD_DATE });

  const out = await stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: { date: RECORD_DATE },
    deps: { fetchImpl: fakeFetch(bars([10, 10.1, 10.2, 10.3, 10.4, 11.5], [100, 100, 100, 100, 100, 150])) },
  });

  assert.equal(out.status, 'draft');
  assert.equal(out.id, `EXP-${RECORD_DATE}-01`);
  assert.equal(out.verifyDate, VERIFY_DATE);
  assert.equal(out.code, '600036');
  assert.equal(out.check.close, 11.5);
  assert.equal(out.check.aboveMa5, true);
  assert.equal(out.check.provider, 'tencent');
  assert.equal(out.check.adjust, 'qfq');
  assert.equal(out.suggested.result, '命中');
  assert.equal(out.suggested.attributionCandidates.length, 5);

  // only declared fields leave the CLI
  assert.deepEqual(Object.keys(out.context.fields).sort(), ['check', 'invalidation', 'statement']);
  assert.equal(JSON.stringify(out.context).includes('把握分'), false);

  const audit = fs.readFileSync(path.join(home, 'audit', 'context-log.jsonl'), 'utf8');
  const line = JSON.parse(audit.trim().split('\n').pop());
  assert.equal(line.task, 'verify');
  assert.deepEqual(line.fields.sort(), ['check', 'invalidation', 'statement']);

  // draft alone never writes to the ledger
  const text = ledger.readLedger(home, 'alice', RECORD_DATE).text;
  assert.ok(text.includes('- 验证结果: （回填）'));
});

test('verify draft: breakdown of MA5 suggests 未命中', async (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', draft: draft(), date: RECORD_DATE });
  const out = await stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: { date: RECORD_DATE },
    deps: { fetchImpl: fakeFetch(bars([10, 10.1, 10.2, 10.3, 10.4, 9.0], [100, 100, 100, 100, 100, 150])) },
  });
  assert.equal(out.check.breakdownMa5, true);
  assert.equal(out.suggested.result, '未命中');
});

test('verify marks 未验证 instead of estimating when data is missing', async (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', draft: draft({ target: '银行板块' }), date: RECORD_DATE });
  const noCode = await stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: { date: RECORD_DATE }, deps: { fetchImpl: fakeFetch([]) },
  });
  assert.equal(noCode.check, null);
  assert.match(noCode.reason, /无可识别 6 位代码/);
  assert.equal(noCode.suggested.result, '未验证');

  stockApp.record({ home, member: 'alice', draft: draft({ target: '600519' }), date: RECORD_DATE });
  const fetchFail = await stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: { date: RECORD_DATE, id: `EXP-${RECORD_DATE}-02` },
    deps: { fetchImpl: async () => { throw new Error('ECONNRESET'); } },
  });
  assert.equal(fetchFail.check, null);
  assert.match(fetchFail.reason, /取数失败（tencent）：ECONNRESET/);

  const nonTradingDay = await stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: { date: RECORD_DATE, id: `EXP-${RECORD_DATE}-01` },
    deps: { fetchImpl: fakeFetch(bars([10, 10.1, 10.2, 10.3, 10.4, 11.5], [100, 100, 100, 100, 100, 150])) },
  });
  assert.equal(nonTradingDay.check, null, '板块预期无代码，取数不应发生');
});

test('F2/F3: confirm appends only the three backfill lines, once', async (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', draft: draft(), date: RECORD_DATE });
  const id = `EXP-${RECORD_DATE}-01`;
  const before = ledger.readLedger(home, 'alice', RECORD_DATE).text;
  const expectationBlock = before.split('\n').filter((l) => l.startsWith('- 标的:') || l.startsWith('- 预期:')
    || l.startsWith('- 失效条件:') || l.startsWith('- 把握分:') || l.startsWith('- 验证时点:'));

  const out = await stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: {
      date: RECORD_DATE, confirm: true, id,
      result: '未命中', attribution: '板块节奏错', note: '口径: 前复权；次日板块整体回撤',
    },
  });
  assert.equal(out.status, 'verified');

  const after = ledger.readLedger(home, 'alice', RECORD_DATE).text;
  const expectationAfter = after.split('\n').filter((l) => l.startsWith('- 标的:') || l.startsWith('- 预期:')
    || l.startsWith('- 失效条件:') || l.startsWith('- 把握分:') || l.startsWith('- 验证时点:'));
  assert.deepEqual(expectationAfter, expectationBlock, '预期区必须逐字不变');
  assert.ok(after.includes('- 验证结果: 未命中'));
  assert.ok(after.includes('- 归因: 板块节奏错'));
  assert.ok(after.includes('- 备注: 口径: 前复权；次日板块整体回撤'));

  await assert.rejects(() => stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: { date: RECORD_DATE, confirm: true, id, result: '命中', attribution: '执行纪律' },
  }), /已回填/);

  await assert.rejects(() => stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: { date: RECORD_DATE, confirm: true, id: `EXP-${RECORD_DATE}-02`, result: '命中', attribution: '执行纪律' },
  }), /not found/);
});

test('backfill requires one of the five attributions', async (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', draft: draft(), date: RECORD_DATE });
  const base = { home, member: 'alice', tenant: stockApp.manifest };
  const id = `EXP-${RECORD_DATE}-01`;

  await assert.rejects(() => stockApp.verify({ ...base, flags: { date: RECORD_DATE, confirm: true, id, result: '命中' } }), /需单选归因/);
  await assert.rejects(() => stockApp.verify({ ...base, flags: { date: RECORD_DATE, confirm: true, id, result: '命中', attribution: '运气不好' } }), /归因必须是/);
  await assert.rejects(() => stockApp.verify({ ...base, flags: { date: RECORD_DATE, confirm: true, id, result: '大赚', attribution: '执行纪律' } }), /result 必须是/);

  // 未验证 (data unavailable) legitimately has no attribution
  const ok = await stockApp.verify({ ...base, flags: { date: RECORD_DATE, confirm: true, id, result: '未验证' } });
  assert.equal(ok.result, '未验证');
  assert.ok(ledger.readLedger(home, 'alice', RECORD_DATE).text.includes('- 归因: -'));
});

test('pending entries are consumed in order', async (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', draft: draft({ target: '600036' }), date: RECORD_DATE });
  stockApp.record({ home, member: 'alice', draft: draft({ target: '600519' }), date: RECORD_DATE });

  await stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: { date: RECORD_DATE, confirm: true, id: `EXP-${RECORD_DATE}-01`, result: '命中', attribution: '纯随机噪声' },
  });

  const next = await stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: { date: RECORD_DATE },
    deps: { fetchImpl: fakeFetch(bars([10, 10.1, 10.2, 10.3, 10.4, 11.5], [100, 100, 100, 100, 100, 150])) },
  });
  assert.equal(next.id, `EXP-${RECORD_DATE}-02`);

  await stockApp.verify({
    home, member: 'alice', tenant: stockApp.manifest,
    flags: { date: RECORD_DATE, confirm: true, id: `EXP-${RECORD_DATE}-02`, result: '命中', attribution: '环境误判' },
  });
  const done = await stockApp.verify({ home, member: 'alice', tenant: stockApp.manifest, flags: { date: RECORD_DATE } });
  assert.equal(done.status, 'nothing-pending');
});

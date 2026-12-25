'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const members = require('../src/members');
const tenant = require('../src/tenant');
const stockApp = require('../src/apps/stock');
const { run } = require('../src/cli');

const DATE = '2026-12-26';

const GOOD = {
  target: '银行板块 / 600036',
  expectation: '若明日放量站上 MA5 且板块内 ≥3 只同步上涨，则次日有延续',
  invalidation: '收盘跌破 MA5 或板块同步度 <2 只',
  confidence: 3,
  verifyAt: '2026-12-27 收盘',
};

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-stock-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  members.addMember(home, 'alice', '1111');
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  return home;
}

function ledger(home, member = 'alice', date = DATE) {
  const file = path.join(home, member, 'stock', 'ledger', `${date}.md`);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

test('F1: record writes the five elements into the member ledger', (t) => {
  const home = setup(t);
  const res = stockApp.record({ home, member: 'alice', draft: GOOD, date: DATE });

  assert.equal(res.status, 'recorded');
  assert.equal(res.id, 'EXP-2026-12-26-01');
  assert.equal(res.file, 'alice/stock/ledger/2026-12-26.md');
  assert.equal(res.entries, 1);
  assert.equal(res.remaining, 4);

  const text = ledger(home);
  for (const piece of [
    '### EXP-2026-12-26-01',
    '- 标的: 银行板块 / 600036',
    '- 预期: 若明日放量站上 MA5',
    '- 失效条件: 收盘跌破 MA5',
    '- 把握分: 3/5',
    '- 验证时点: 2026-12-27 收盘',
    '- 验证结果: （回填）',
    '- 归因: （回填单选）',
    '- 备注: （回填追加，不改上文）',
  ]) {
    assert.ok(text.includes(piece), `ledger missing: ${piece}`);
  }
  assert.ok(text.includes('预期区落盘即冻结'));
});

test('entries get sequential ids and the daily cap of 5 is enforced', (t) => {
  const home = setup(t);
  for (let i = 1; i <= 5; i++) {
    const res = stockApp.record({ home, member: 'alice', draft: { ...GOOD, target: `标的-${i}` }, date: DATE });
    assert.equal(res.id, `EXP-${DATE}-0${i}`);
    assert.equal(res.entries, i);
  }
  assert.throws(
    () => stockApp.record({ home, member: 'alice', draft: GOOD, date: DATE }),
    /上限 5 条/
  );
  assert.equal((ledger(home).match(/^### EXP-/gm) || []).length, 5);
});

test('incomplete or unfalsifiable drafts are refused', (t) => {
  const home = setup(t);
  const base = { home, member: 'alice', date: DATE };

  assert.throws(() => stockApp.record({ ...base, draft: { ...GOOD, invalidation: '  ' } }), /missing required field "invalidation"/);
  assert.throws(() => stockApp.record({ ...base, draft: { ...GOOD, target: undefined } }), /missing required field "target"/);
  assert.throws(() => stockApp.record({ ...base, draft: { ...GOOD, confidence: 6 } }), /把握分必须是 1–5/);
  assert.throws(() => stockApp.record({ ...base, draft: { ...GOOD, confidence: undefined } }), /missing required field "confidence"/);
  assert.throws(() => stockApp.record({ ...base, draft: { ...GOOD, expectation: '看好这个板块' } }), /无条件表述/);
  assert.throws(() => stockApp.record({ ...base, draft: { ...GOOD, expectation: '放量站上 MA5 后延续' } }), /缺少条件词/);
  assert.throws(() => stockApp.record({ ...base, draft: { ...GOOD, expectation: '若放量站上 MA5' } }), /缺少结论词/);
  assert.throws(() => stockApp.record({ ...base, draft: { ...GOOD, verifyAt: '下周' } }), /需含 YYYY-MM-DD/);
  assert.throws(() => stockApp.record({ ...base, draft: { ...GOOD, verifyAt: '2026-12-25 收盘' } }), /早于记录日/);

  // nothing was persisted by any refused attempt
  assert.equal(ledger(home), '');
});

test('immutability: the same entry id cannot be written twice', (t) => {
  const home = setup(t);
  stockApp.record({ home, member: 'alice', draft: { ...GOOD, id: `EXP-${DATE}-01` }, date: DATE });
  assert.throws(
    () => stockApp.record({ home, member: 'alice', draft: { ...GOOD, id: `EXP-${DATE}-01` }, date: DATE }),
    /duplicate entry id/
  );
  assert.throws(
    () => stockApp.record({ home, member: 'alice', draft: { ...GOOD, id: 'EXP-2026-12-27-01' }, date: DATE }),
    /does not match record date/
  );
  assert.equal((ledger(home).match(/^### EXP-/gm) || []).length, 1);
});

test('ledger stays inside the member x app namespace', (t) => {
  const home = setup(t);
  members.addMember(home, 'bob', '2222');
  tenant.initTenant(home, 'bob', 'stock', stockApp.manifest);

  stockApp.record({ home, member: 'alice', draft: GOOD, date: DATE });
  assert.equal(ledger(home, 'alice').length > 0, true);
  assert.equal(ledger(home, 'bob'), '');

  stockApp.record({ home, member: 'bob', draft: { ...GOOD, target: '证券板块' }, date: DATE });
  assert.ok(!ledger(home, 'alice').includes('证券板块'));
  assert.ok(ledger(home, 'bob').includes('证券板块'));

  assert.throws(() => stockApp.record({ home, member: 'alice', draft: GOOD, date: '../../bob/stock/ledger/x' }), /invalid date/);
});

test('CLI: stock record end-to-end through the tenant layer', async (t) => {
  const home = setup(t);
  const base = ['--home', home];
  const session = JSON.parse((await run(['member', 'login', 'alice', '--pin', '1111', ...base])).output);

  const res = await run([
    'stock', 'record', '--token', session.token,
    '--date', DATE,
    '--target', '银行板块 / 600036',
    '--expectation', '若明日放量站上 MA5 且板块内 ≥3 只同步上涨，则次日有延续',
    '--invalidation', '收盘跌破 MA5',
    '--confidence', '3',
    '--verify-at', '2026-12-27 收盘',
    ...base,
  ]);
  const out = JSON.parse(res.output);
  assert.equal(out.status, 'recorded');
  assert.equal(out.id, `EXP-${DATE}-01`);
  assert.ok(ledger(home).includes('- 把握分: 3/5'));

  // JSON draft path (what the DSH shell will send)
  const viaDraft = JSON.parse((await run([
    'stock', 'record', '--member', 'alice', '--date', DATE,
    '--draft', JSON.stringify({ ...GOOD, target: '券商板块' }),
    ...base,
  ])).output);
  assert.equal(viaDraft.id, `EXP-${DATE}-02`);

  // unfalsifiable wording is refused through the CLI too
  await assert.rejects(() => run([
    'stock', 'record', '--member', 'alice', '--date', DATE,
    '--target', 'x', '--expectation', '看好', '--invalidation', 'y',
    '--confidence', '3', '--verify-at', '2026-12-27', ...base,
  ]), /无条件表述/);

  // report runs from the CLI too; offline it must not guess overdue gaps
  const prevOffline = process.env.HOMEHOST_OFFLINE;
  process.env.HOMEHOST_OFFLINE = '1';
  try {
    const rep = JSON.parse((await run(['stock', 'report', '--member', 'alice', '--date', DATE, ...base])).output);
    assert.equal(rep.status, 'ok');
    assert.match(rep.calendar.error, /offline/);
    assert.equal(rep.counts.overdue, 0);
  } finally {
    if (prevOffline === undefined) delete process.env.HOMEHOST_OFFLINE;
    else process.env.HOMEHOST_OFFLINE = prevOffline;
  }
});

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

const DATE = '2026-12-25';

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-fills-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  members.addMember(home, 'alice', '1111');
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  return home;
}

function write(t, name, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-fillsrc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

// 券商 App 那种明细：同一条委托跟一行 0.000 / 0
const CSV = [
  '时间,代码,名称,买卖,成交价,数量,金额',
  '09:35:28,688783,西安奕材,融资买入,14.150,1000,14150.00',
  '09:35:28,688783,西安奕材,融资买入,0.000,0,0.000',
  '13:54:07,688783,西安奕材,融资买入,13.640,1000,13640.00',
  '14:38:47,588000,科创50ETF,担保品买入,0.788,50000,39400.00',
  '14:52:10,688783,西安奕材,卖券还款,13.700,500,6850.00',
].join('\n');

test('fills: 0 价 0 量的重复行被丢弃，干跑不落盘', (t) => {
  const home = setup(t);
  const file = write(t, 'fills.csv', CSV);
  const res = fills.buildFills({ home, member: 'alice', date: DATE, from: file });

  assert.equal(res.status, 'dry-run');
  assert.equal(res.validCount, 4);
  assert.equal(res.droppedCount, 1);
  assert.equal(res.dropped[0].reason, 'zero-price-or-qty');
  assert.equal(res.rows.length, 4);
  assert.equal(res.rows[0].side, 'buy');
  assert.equal(res.rows[3].side, 'sell');
  assert.equal(fs.existsSync(path.join(home, 'alice', 'stock', 'fills', `${DATE}.json`)), false);
});

test('fills: --confirm 落盘后可读回，且同一份明细再导一次是幂等的', (t) => {
  const home = setup(t);
  const file = write(t, 'fills.csv', CSV);

  const first = fills.buildFills({ home, member: 'alice', date: DATE, from: file, confirm: true });
  assert.equal(first.status, 'recorded');
  assert.equal(first.imported.length, 4);
  assert.equal(first.file, `alice/stock/fills/${DATE}.json`);

  const stored = fills.readFills(home, 'alice', DATE).data;
  assert.equal(stored.date, DATE);
  assert.equal(stored.rows.length, 4);
  assert.equal(stored.rows[1].amount, 13640);

  const again = fills.buildFills({ home, member: 'alice', date: DATE, from: file, confirm: true });
  assert.equal(again.status, 'recorded');
  assert.equal(again.imported.length, 0);
  assert.equal(again.skippedCount, 4);
  assert.match(again.hint, /幂等/);
  assert.equal(fills.readFills(home, 'alice', DATE).data.rows.length, 4);
});

test('fills: 有一行不合规就整批拒绝，不写半个文件', (t) => {
  const home = setup(t);
  const file = write(t, 'bad.csv', [
    '时间,代码,名称,买卖,成交价,数量',
    '09:35:28,688783,西安奕材,买入,14.150,1000',
    '09:40:00,西安奕材,西安奕材,买入,14.100,500',
  ].join('\n'));

  assert.throws(
    () => fills.buildFills({ home, member: 'alice', date: DATE, from: file, confirm: true }),
    /整批拒绝/,
  );
  assert.equal(fs.existsSync(path.join(home, 'alice', 'stock', 'fills', `${DATE}.json`)), false);
});

test('fills: 方向词宽容识别（融资买入 / 卖券还款 / 担保品卖出）', () => {
  assert.equal(fills.normalizeSide('融资买入'), 'buy');
  assert.equal(fills.normalizeSide('卖券还款'), 'sell');
  assert.equal(fills.normalizeSide('担保品卖出'), 'sell');
  assert.equal(fills.normalizeSide('随便什么'), null);
  assert.equal(fills.normalizeSide(''), null);
});

test('fills: JSON 自带日期时可省略 --date；无日期且未指定则报错', (t) => {
  const home = setup(t);
  const withDate = write(t, 'f.json', JSON.stringify({
    date: '2026-12-24',
    sources: ['broker-screenshot'],
    rows: [{ time: '10:01:02', symbol: '600036', name: '招商银行', side: 'buy', price: 41.2, qty: 100 }],
  }));
  const res = fills.buildFills({ home, member: 'alice', from: withDate });
  assert.equal(res.date, '2026-12-24');

  const noDate = write(t, 'g.json', JSON.stringify([
    { time: '10:01:02', symbol: '600036', side: 'buy', price: 41.2, qty: 100 },
  ]));
  assert.throws(() => fills.buildFills({ home, member: 'alice', from: noDate }), /成交日期未知/);
});

test('fills: CSV 带「成交日期」列时自动识别日期，跨天则拒绝', (t) => {
  const home = setup(t);
  const oneDay = write(t, 'd.csv', [
    '成交日期,成交时间,证券代码,证券名称,操作,成交价格,成交数量',
    '2026-12-25,09:35:28,688783,西安奕材,融资买入,14.150,1000',
    '2026-12-25,13:54:07,688783,西安奕材,融资买入,13.640,1000',
  ].join('\n'));
  const res = fills.buildFills({ home, member: 'alice', from: oneDay });
  assert.equal(res.date, '2026-12-25');
  assert.equal(res.rows.length, 2);

  const twoDays = write(t, 'e.csv', [
    '日期,时间,代码,名称,买卖,成交价,数量',
    '2026/12/24,09:35:28,688783,西安奕材,买入,14.30,1000',
    '2026/12/25,09:35:28,688783,西安奕材,买入,14.15,1000',
  ].join('\n'));
  assert.throws(() => fills.buildFills({ home, member: 'alice', from: twoDays }), /跨了 2 个日期/);
});
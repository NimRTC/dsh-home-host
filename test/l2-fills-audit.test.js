'use strict';

// 成交审计是「拿真实成交去对真实逐笔」的统计工具：判错方向就会给出误导性的比例，
// 所以把判定口径、成交装载（跳 0 价行、按日期过滤）和报告形态都钉死。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  fillSql, judgeFlow, flowLabel, loadFills, summarize, renderReport, parseArgs, NEUTRAL_RATIO,
} = require('../scripts/l2-fills-audit.js');

test('顺逆判定：买入看净流入，卖出看净流出，5% 之内算持平', () => {
  const amt = 20000000; // 窗口成交额 2000 万，阈值 100 万
  assert.equal(judgeFlow({ side: 'buy', net: 3000000, amt }).flow, 'with');
  assert.equal(judgeFlow({ side: 'buy', net: -3000000, amt }).flow, 'against');
  assert.equal(judgeFlow({ side: 'sell', net: -3000000, amt }).flow, 'with');
  assert.equal(judgeFlow({ side: 'sell', net: 3000000, amt }).flow, 'against');
  assert.equal(judgeFlow({ side: 'buy', net: 500000, amt }).flow, 'flat');
  assert.equal(judgeFlow({ side: 'buy', net: -500000, amt }).flow, 'flat');
  assert.equal(NEUTRAL_RATIO, 0.05);
});

test('窗口没成交时判「无数据」，不硬算成持平', () => {
  assert.equal(judgeFlow({ side: 'buy', net: 0, amt: 0 }).flow, 'nodata');
  assert.equal(flowLabel('nodata'), '—');
  assert.equal(flowLabel('against'), '逆');
});

test('成交 SQL 把日期与时刻都限死，且只读', () => {
  const sql = fillSql({ date: '2026-12-21', symbol: '600487', at: '13:52:40', pad: 5 });
  assert.match(sql, /trading_date = '2026-12-21'/);
  assert.match(sql, /symbol = '600487'/);
  assert.match(sql, /'13:52:40'::time - interval '5 minutes'/);
  assert.match(sql, /'13:52:40'::time \+ interval '5 minutes'/);
  assert.doesNotMatch(sql, /\b(insert|update|delete|drop|alter|create)\b/i);
});

test('成交装载：跳 0 价 0 量回报行、只取区间内日期、按时间排序', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'l2audit-'));
  const dir = path.join(home, 'm1', 'stock', 'fills');
  fs.mkdirSync(dir, { recursive: true });
  const rows = (date, list) => JSON.stringify({ date, rows: list });
  fs.writeFileSync(path.join(dir, '2026-12-21.json'), rows('2026-12-21', [
    { date: '2026-12-21', time: '14:00:00', symbol: '600487', name: '亨通光电', side: 'sell', price: 38.68, qty: 2000, amount: 77360 },
    { date: '2026-12-21', time: '13:52:40', symbol: '600487', name: '亨通光电', side: 'buy', price: 38.81, qty: 2000, amount: 77620 },
    { date: '2026-12-21', time: '10:00:00', symbol: '600487', name: '亨通光电', side: 'buy', price: 0, qty: 0, amount: 0 },
  ]));
  fs.writeFileSync(path.join(dir, '2026-12-09.json'), rows('2026-12-09', [
    { date: '2026-12-09', time: '10:00:00', symbol: '600000', name: '浦发银行', side: 'buy', price: 9.9, qty: 100, amount: 990 },
  ]));
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignore me');

  const got = loadFills({ home, member: 'm1', from: '2026-12-15', to: '2026-12-25' });
  assert.equal(got.length, 2, '0 价行与区间外日期都要被剔掉');
  assert.equal(got[0].time, '13:52:40');
  assert.equal(got[1].time, '14:00:00');
  fs.rmSync(home, { recursive: true, force: true });
});

test('汇总按买卖分开计数，且不把「查不到」混进比例', () => {
  const mk = (side, flow, after, slip) => ({ side, flow, after, slip, price: 10, qty: 100, pre: {}, post: {}, day: {}, pos: 0.5 });
  const stats = summarize([
    mk('buy', 'against', 'against', 0.001),
    mk('buy', 'with', 'with', -0.001),
    mk('buy', 'flat', 'against', 0),
    mk('sell', 'with', 'against', -0.002),
  ]);
  assert.equal(stats.buy.n, 3);
  assert.equal(stats.buy.against, 1);
  assert.equal(stats.buy.with, 1);
  assert.equal(stats.buy.flat, 1);
  assert.equal(stats.buy.afterAgainst, 2);
  assert.equal(stats.sell.n, 1);
  assert.ok(Math.abs(stats.sell.avgSlip + 0.002) < 1e-9);
});

test('报告把明细、统计、未覆盖三类都写出来，且不给买卖判断', () => {
  const audited = [{
    date: '2026-12-21', time: '13:52:40', symbol: '600487', name: '亨通光电', side: 'buy',
    price: 38.81, qty: 2000,
    pre: { n: 100, amt: 20000000, net: 3000000, vwap: 38.79 },
    post: { n: 120, amt: 21000000, net: -1100000, vwap: 38.8 },
    flow: 'with', after: 'against', slip: 0.0001, pos: 0.571,
    day: { ticks: 133210 },
  }];
  const uncovered = [{ date: '2026-12-25', symbol: '588060', name: '科创50ETF广发', side: 'buy', price: 0.788, qty: 50000 }];
  const text = renderReport({
    from: '2026-12-21', to: '2026-12-25', audited, uncovered,
    stats: summarize(audited), pad: 5, big: 500000,
  });
  assert.match(text, /成交 2 笔（对得上 L2 的 1 笔）/);
  assert.match(text, /600487/);
  assert.match(text, /57%/);
  assert.match(text, /\[统计\]/);
  assert.match(text, /买入 1 笔：逆着主动资金 0 \/ 顺着 1/);
  assert.match(text, /对不上 L2 的 1 笔/);
  assert.match(text, /588060/);
  assert.doesNotMatch(text, /建议|应该买|应该卖|目标价/);
});

test('参数解析：数据根/成员/区间有默认与校验', () => {
  const o = parseArgs(['--home', 'D:\\dsh-data', '--from', '2026-12-21', '--to', '2026-12-25']);
  assert.equal(o.member, 'runshine');
  assert.equal(o.pad, 5);
  assert.throws(() => parseArgs(['--from', '2026/12/21']), /YYYY-MM-DD/);
  assert.equal(parseArgs(['--home', 'x', '--from', '2026-12-21', '--to', '2026-12-25', '--pad', '99']).pad, 30);
});

'use strict';

// L2 取证脚本是「读生产库」的工具，写错一次就可能查错数或破坏只读边界，
// 所以这里把不依赖数据库的部分全钉住：参数校验、SQL 只读性、报告口径、CLI 退出码。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  assertDate, assertSymbol, assertClock, parseAt,
  money, signedMoney, qty, int, posInRange,
  daySql, ordersSql, pointSql, rangeSql, renderReport, parseArgs,
} = require('../scripts/l2-evidence.js');

const BASE = { date: '2026-12-21', symbol: '600487', big: 500000 };

test('参数校验：日期/代码/时间只接受约定格式', () => {
  assert.equal(assertDate('2026-12-21'), '2026-12-21');
  assert.throws(() => assertDate('2026/12/21'), /YYYY-MM-DD/);
  assert.equal(assertSymbol('600487'), '600487');
  assert.throws(() => assertSymbol('60048'), /6 位/);
  // 时间补齐秒，避免 13:52 与 13:52:00 两种写法在 SQL 里出现两种口径
  assert.equal(assertClock('9:05'), '09:05:00');
  assert.equal(assertClock('13:52:40'), '13:52:40');
  assert.throws(() => assertClock('24:00'), /越界/);
});

test('--at 可以带成交价，用来对窗口 VWAP 做差', () => {
  assert.deepEqual(parseAt('13:52:40@38.81'), { at: '13:52:40', px: 38.81 });
  assert.deepEqual(parseAt('14:48'), { at: '14:48:00', px: null });
  assert.throws(() => parseAt('13:52@0'), /不合法/);
});

test('金额与数量按人看的单位走，负数带符号', () => {
  assert.equal(money(42070000), '4207.0 万');
  assert.equal(money(100000000), '1.00 亿');
  assert.equal(money(3200), '3200 元');
  assert.equal(signedMoney(58643000), '+5864.3 万');
  assert.equal(signedMoney(-11288000), '-1128.8 万');
  assert.equal(signedMoney(0), '0');
  assert.equal(qty(53663946), '5366.39 万股');
  assert.equal(int(133210), '133,210');
});

test('posInRange 给出成交价在当日区间的位置，区间退化时不硬算', () => {
  assert.equal(posInRange(38.81, 38.37, 39.14).toFixed(3), '0.571');
  assert.equal(posInRange(39.14, 38.37, 39.14), 1);
  assert.equal(posInRange(38.5, 38.5, 38.5), null);
});

test('四段 SQL 全是只读查询，没有任何写语句', () => {
  const sqls = [
    daySql(BASE),
    ordersSql(BASE),
    pointSql({ ...BASE, at: '13:52:40', window: 3 }),
    rangeSql({ ...BASE, from: '13:52:40', to: '14:48:00' }),
  ];
  for (const sql of sqls) {
    assert.match(sql, /^\s*(with|select)/i);
    assert.doesNotMatch(sql, /\b(insert|update|delete|drop|alter|truncate|create)\b/i);
  }
});

test('SQL 里日期与代码都过转义，注入不进去', () => {
  const sql = daySql({ date: '2026-12-21', symbol: '600487', big: 500000 });
  assert.match(sql, /trading_date = '2026-12-21'/);
  assert.match(sql, /symbol = '600487'/);
  // 大单门槛按数字拼，不带引号
  assert.match(sql, /amount >= 500000/);
});

test('时点窗口按 --window 收窄，越界被夹住', () => {
  assert.match(pointSql({ ...BASE, at: '13:52:40', window: 3 }), /interval '3 minutes'/);
  assert.match(pointSql({ ...BASE, at: '13:52:40', window: 0 }), /interval '1 minutes'/);
  assert.match(pointSql({ ...BASE, at: '13:52:40', window: 999 }), /interval '120 minutes'/);
});

test('参数解析：--at 可多次，--from/--to 分别记录', () => {
  const opts = parseArgs(['--symbol', '600487', '--date', '2026-12-21',
    '--at', '13:52:40@38.81', '--at', '14:48:00@38.68', '--from', '13:52:40', '--to', '14:48:00']);
  assert.equal(opts.symbol, '600487');
  assert.equal(opts.at.length, 2);
  assert.equal(opts.at[1].px, 38.68);
  assert.equal(opts.from, '13:52:40');
});

test('没有 L2 记录时明确说没覆盖，而不是打一堆 0', () => {
  const text = renderReport({
    symbol: '588060', date: '2026-12-25', big: 500000, window: 3,
    day: { ticks: 0 }, orders: null, points: [], range: null,
  });
  assert.match(text, /这天没有 L2 记录/);
  assert.match(text, /ETF 没订/);
});

test('报告把全天、大单、时点、区间四段都落出来，且不下买卖判断', () => {
  const text = renderReport({
    symbol: '600487',
    date: '2026-12-21',
    big: 500000,
    window: 3,
    day: {
      ticks: 133210, vol: 53663946, amt: 2078670000, open: 38.37, high: 39.14, low: 38.37, close: 38.77,
      vwap: 38.73, firstTs: '09:25:00', lastTs: '15:00:00',
      buyAmt: 1044000000, sellAmt: 1002000000, buyN: 65715, sellN: 65918,
      bigBuyAmt: 100000000, bigSellAmt: 41493000, bigBuyN: 79, bigSellN: 46,
    },
    orders: { newBuyN: 68108, newSellN: 82043, cancelN: 59211, newBuyVol: 1e6, newSellVol: 1e6, cancelVol: 8e5, bigCancelN: 280 },
    points: [{
      at: '13:52:40', px: 38.81,
      win: { n: 900, vol: 608200, amt: 23592000, net: 5749000, bigNet: 0, low: 38.72, high: 38.83, vwap: 38.79 },
      minute: { amt: 3104000, vol: 80000, net: 272000, vwap: 38.8 },
      near: { n: 319, vwap: 38.8, low: 38.79, high: 38.82 },
      before30: -26139000, dayBefore: 22329000, dayBeforeAmt: 1616000000,
    }],
    range: {
      from: '13:52:40', to: '14:48:00',
      win: { n: 19919, vol: 8068900, amt: 312000000, net: -8765000, buy: 152000000, sell: 161000000, bigNet: 32548000, low: 38.65, high: 38.83, vwap: 38.72 },
      before30: -26139000, dayBefore: 22329000,
    },
  });
  assert.match(text, /\[全天\]/);
  assert.match(text, /大单（单笔 ≥ 50\.0 万）/);
  assert.match(text, /\[委托与撤单\]/);
  assert.match(text, /\[时点 13:52:40 ±3 分钟\]/);
  assert.match(text, /你的成交价 38\.81/);
  assert.match(text, /在当日区间 57\.1% 位置/);
  assert.match(text, /\[区间 13:52:40 → 14:48:00\]/);
  // 只给读数，不给「该买/该卖」
  assert.doesNotMatch(text, /建议|应该买|应该卖|目标价/);
});

test('CLI 参数不全时以退出码 2 结束，不连库也不打印假数据', () => {
  const res = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'l2-evidence.js'), '--symbol', '600487'], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--date/);
});

test('CLI 认不出的参数直接拒绝，不猜', () => {
  const res = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'l2-evidence.js'), '--symbol', '600487', '--date', '2026-12-21', '--drift', '1'], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /不认识的参数/);
});

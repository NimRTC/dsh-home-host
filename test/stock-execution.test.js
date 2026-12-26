'use strict';

// P2：日内 T 单独成类 + 持仓性质决定「跌了怎么办」+ 周报并入「计划 vs 临时单」。
// 口径来源是用户 2026-12-27 的口述：短打票 4% 以内止损、长期看好的补仓、有底仓时日内做 T 降成本。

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
const report = require('../src/apps/stock/report');

const DATE = '2026-12-25';

function setup(t, prefix) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  members.addMember(home, 'alice', '1111');
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  return home;
}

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

function addFills(home, date, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-exc-'));
  const file = path.join(dir, 'f.json');
  fs.writeFileSync(file, JSON.stringify({ date, rows }), 'utf8');
  const res = fills.buildFills({ home, member: 'alice', date, from: file, confirm: true });
  assert.equal(res.status, 'recorded');
  return res;
}

test('review: 同日买卖数量相等记成日内T，按卖价 vs 买价判降没降成本，不等 T+1', async (t) => {
  const home = setup(t, 'homehost-t-');
  addFills(home, DATE, [
    { time: '09:41:00', symbol: '600036', name: '招商银行', side: 'buy', price: 40.0, qty: 1000 },
    { time: '14:20:00', symbol: '600036', name: '招商银行', side: 'sell', price: 40.4, qty: 1000 },
  ]);

  const res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: DATE,
    // 故意给一根很差的 T+1 收盘：日内 T 不该被 T+1 影响
    deps: { fetchImpl: fakeFetch({ sh600036: [bar('2026-12-26', 38.0)] }) },
  });

  assert.equal(res.counts['intraday-t'], 1);
  assert.equal(res.counts.adhoc, 0, '净仓位没变就不是临时单');
  const row = res.rows.find((r) => r.code === '600036');
  assert.equal(row.category, 'intraday-t');
  assert.equal(row.t1, 'win');
  assert.match(row.t1Text, /价差 \+0\.4/);
  assert.equal(res.rates.t.value, 1);
  assert.match(res.markdown, /\| 日内T（买卖数量相等、净仓位不变） \| 1 \|/);
});

test('review: 买 1000 卖 800 不是纯 T，仍按方向归类；做T抬成本记 lose', async (t) => {
  const home = setup(t, 'homehost-t2-');
  addFills(home, DATE, [
    { time: '09:41:00', symbol: '600036', name: '招商银行', side: 'buy', price: 40.0, qty: 1000 },
    { time: '14:20:00', symbol: '600036', name: '招商银行', side: 'sell', price: 39.8, qty: 800 },
  ]);

  const res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: DATE,
    deps: { fetchImpl: fakeFetch({ sh600036: [bar('2026-12-26', 40.5)] }) },
  });

  assert.equal(res.counts['intraday-t'], 0, '数量不等不算绑定日内 T');
  assert.equal(res.counts.adhoc, 1, '没有计划就还是临时单');

  // 数量相等但卖价低于买价 → 抬成本
  const home2 = setup(t, 'homehost-t3-');
  addFills(home2, DATE, [
    { time: '09:41:00', symbol: '600036', name: '招商银行', side: 'buy', price: 40.0, qty: 1000 },
    { time: '14:20:00', symbol: '600036', name: '招商银行', side: 'sell', price: 39.8, qty: 1000 },
  ]);
  const res2 = await review.buildReview({
    home: home2, member: 'alice', tenant: tenant.loadTenant(home2, 'alice', 'stock'), date: DATE,
    deps: { fetchImpl: fakeFetch({ sh600036: [bar('2026-12-26', 41.0)] }) },
  });
  assert.equal(res2.counts['intraday-t'], 1);
  assert.equal(res2.rows[0].t1, 'lose');
  assert.equal(res2.rates.t.lose, 1);
});

test('record: 持仓性质三值可选，非法值被拒；短打票跌到 -4% 复盘只提示不替你卖', async (t) => {
  const home = setup(t, 'homehost-hold-');
  const entry = stockApp.record({
    home, member: 'alice', date: DATE,
    draft: {
      target: '西安奕材（688783）',
      setup: '超跌反弹',
      action: '加仓',
      why: '跟踪过，跌破 15 安全边际够',
      hold: '短线',
      expectation: '若两日内站回 15 上方则视为买点成立',
      invalidation: '亏损超过 4% 离场',
      confidence: 3,
      verifyAt: '2026-12-30 收盘',
    },
  });
  assert.equal(entry.hold, '短线');
  const text = fs.readFileSync(path.join(home, 'alice', 'stock', 'ledger', `${DATE}.md`), 'utf8');
  assert.match(text, /- 持仓性质: 短线/);

  assert.throws(
    () => stockApp.record({ home, member: 'alice', date: DATE, draft: { target: '招商银行（600036）', expectation: '若三日内创新高则视为启动成立', invalidation: '跌破 39 离场', confidence: 3, verifyAt: '2026-12-30 收盘', hold: '中线' } }),
    /持仓性质必须是/,
  );

  addFills(home, DATE, [
    { time: '09:35:28', symbol: '688783', name: '西安奕材', side: 'buy', price: 14.15, qty: 1000 },
  ]);
  const res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: DATE,
    deps: { fetchImpl: fakeFetch({ sh688783: [bar('2026-12-26', 13.4)] }) },
  });
  const row = res.rows.find((r) => r.code === '688783');
  assert.equal(row.category, 'planned-executed');
  assert.equal(row.hold, '短线');
  assert.match(row.note, /止损线 13\.58（本仓均价 -4%）/);
  assert.match(row.note, /已跌破/);
  assert.match(row.note, /持仓性质: 短线/);
});

test('周报：并入「计划内执行 / 临时单 / 日内T」与胜率，没有成交时说清楚而不是编数', async (t) => {
  const home = setup(t, 'homehost-exec-');
  stockApp.record({
    home, member: 'alice', date: DATE,
    draft: {
      target: '招商银行（600036）', setup: '板块轮动', action: '加仓', why: '板块刚启动，这只涨得少',
      expectation: '若三日内创新高则视为板块启动成立', invalidation: '跌破 39', confidence: 3, verifyAt: '2026-12-30 收盘',
    },
  });
  addFills(home, DATE, [
    { time: '09:41:00', symbol: '600036', name: '招商银行', side: 'buy', price: 40.0, qty: 1000 },
    { time: '14:20:00', symbol: '600036', name: '招商银行', side: 'sell', price: 40.4, qty: 1000 },
  ]);

  const out = await report.buildWeekReport({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: DATE,
    deps: { fetchImpl: fakeFetch({ sh000001: [bar('2026-12-24', 3400), bar('2026-12-25', 3410)], sh600036: [bar('2026-12-26', 40.5)] }) },
  });

  assert.equal(out.execution.days.length, 1);
  assert.equal(out.execution.totals['intraday-t'], 1);
  assert.match(out.markdown, /## 5\. 执行质量（计划 vs 实际成交）/);
  assert.match(out.markdown, /做T 1 对：降成本 1、抬成本 0/);
  assert.match(out.markdown, /## 6\. 纪律自检/);

  // 同一周，账本在、成交没登记 → 说清楚，不虚报 0 胜率
  const bare = setup(t, 'homehost-exec2-');
  stockApp.record({
    home: bare, member: 'alice', date: DATE,
    draft: { target: '招商银行（600036）', setup: '板块轮动', expectation: '若三日内创新高则视为启动成立', invalidation: '跌破 39 离场', confidence: 3, verifyAt: '2026-12-30 收盘' },
  });
  const out2 = await report.buildWeekReport({
    home: bare, member: 'alice', tenant: tenant.loadTenant(bare, 'alice', 'stock'), date: DATE,
    deps: { fetchImpl: fakeFetch({ sh000001: [bar('2026-12-24', 3400), bar('2026-12-25', 3410)] }) },
  });
  assert.equal(out2.execution.days.length, 0);
  assert.match(out2.markdown, /本周没有登记任何成交，无法评估/);
});

test('持仓快照：止损线按本仓买入均价算，持有满 10 个交易日就报到期限', async (t) => {
  const home = setup(t, 'homehost-pos-');
  stockApp.record({
    home, member: 'alice', date: '2026-12-10',
    draft: {
      target: '西安奕材（688783）', setup: '超跌反弹', action: '加仓', why: '跟踪过，跌破 15 安全边际够',
      hold: '短线', expectation: '若 10 个交易日内站回 15 上方则视为买点成立',
      invalidation: '成交均价 -4% 止损', confidence: 3, verifyAt: '2026-12-24 收盘',
    },
  });
  addFills(home, '2026-12-10', [{ time: '10:00:00', symbol: '688783', name: '西安奕材', side: 'buy', price: 14.15, qty: 1000 }]);
  addFills(home, '2026-12-11', [{ time: '13:54:07', symbol: '688783', name: '西安奕材', side: 'buy', price: 13.64, qty: 1000 }]);

  const days = ['2026-12-10', '2026-12-11', '2026-12-12', '2026-12-15', '2026-12-16', '2026-12-17',
    '2026-12-18', '2026-12-19', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'];
  // 最后一个成交日（12-11）之后还要有数据，review 才判得了 T+1
  const bars = days.map((d, i) => bar(d, i === days.length - 1 ? 13.63 : 14.0));

  const res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-25',
    deps: { fetchImpl: fakeFetch({ sh688783: bars }) },
  });

  assert.equal(res.positions.length, 1);
  const p = res.positions[0];
  assert.equal(p.qty, 2000);
  assert.equal(p.avgCost, 13.895);
  assert.equal(p.stop, 13.34, '止损线按本仓均价 13.895 × 96%，不是当日价');
  assert.equal(p.firstDate, '2026-12-10');
  assert.equal(p.heldDays, 12);
  assert.equal(p.due, true);
  assert.match(res.markdown, /## 4\. 持仓快照/);
  assert.match(res.markdown, /已满 10 日：有启动迹象→写观察续期，没有→放弃/);
  assert.match(res.markdown, /\| 13\.34 \| 13\.63 \| -1\.9% \| \+0\.8% \| \+2\.2% \|/);
  // R4：建仓以来盘中最高价高过本仓均价（+0.8%），收盘却跌回均价以下（-1.9%）
  assert.equal(p.gaveBack, true, '建仓后出现过浮盈又跌回成本线以下，要记「已吐出全部浮盈」');
  assert.match(res.markdown, /已吐出全部浮盈/);
});

test('R4 只在建仓次日起算：当天刚建的仓不判「吐出浮盈」，跌破止损要标出来', async (t) => {
  const home = setup(t, 'homehost-posfresh-');
  // 建仓当天（12-25）盘中冲到 14.27、收盘 13.63 跌回均价以下 —— 建仓当日的最高价可能出现在
  // 你买入之前，不能算成「曾经浮盈」，所以这天不触发 R4
  addFills(home, '2026-12-25', [
    { time: '09:35:28', symbol: '688783', name: '西安奕材', side: 'buy', price: 14.15, qty: 1000 },
    { time: '13:54:07', symbol: '688783', name: '西安奕材', side: 'buy', price: 13.64, qty: 1000 },
  ]);
  // date, open, close, high, low, volume —— 12-25 盘中最高 14.27、收 13.63
  const bars = [bar('2026-12-24', 13.9), ['2026-12-25', 14.19, 13.63, 14.27, 13.58, 10000]];
  let res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-25',
    deps: { fetchImpl: fakeFetch({ sh688783: bars }) },
  });
  stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '688783', hold: '短线' } });
  res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-25',
    deps: { fetchImpl: fakeFetch({ sh688783: bars }) },
  });
  const p = res.positions[0];
  assert.equal(p.fresh, true);
  assert.equal(p.peakGain, null, '建仓当日的盘中高点不参与 R4');
  assert.equal(p.gaveBack, false);
  assert.match(res.markdown, /当日建仓/);

  // 第二天继续跌穿止损线（13.895 × 96% = 13.34）
  const bars2 = [...bars, ['2026-12-26', 13.5, 13.1, 14.2, 13.0, 10000]];
  const res2 = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-26',
    deps: { fetchImpl: fakeFetch({ sh688783: bars2 }) },
  });
  assert.equal(res2.positions[0].gaveBack, true, '次日盘中 14.2 高过均价、收 13.1，这才叫吐出浮盈');
  assert.match(res2.markdown, /已跌破/);
});

test('持仓登记：没有计划条目也能给止损线；改主意覆盖而不是新增；撤销后回到空', async (t) => {
  const home = setup(t, 'homehost-holdreg-');
  // 只有成交、完全不写台账：这是真实情况（用户事后才补「这仓算什么性质」）
  addFills(home, '2026-12-25', [
    { time: '09:35:28', symbol: '688783', name: '西安奕材', side: 'buy', price: 14.15, qty: 1000 },
    { time: '13:54:07', symbol: '688783', name: '西安奕材', side: 'buy', price: 13.64, qty: 1000 },
    { time: '13:54:15', symbol: '688783', name: '西安奕材', side: 'buy', price: 13.64, qty: 1000 },
  ]);
  const days = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'];
  const bars = days.map((d, i) => bar(d, i === days.length - 1 ? 13.63 : 13.9));

  // 没登记：持仓性质为空，止损线算不出来
  let res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-25',
    deps: { fetchImpl: fakeFetch({ sh688783: bars }) },
  });
  assert.equal(res.positions[0].hold, null);
  assert.equal(res.positions[0].stop, null);

  // 登记为短线：3000 股、均价 13.81、止损 13.26
  const saved = stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '688783', hold: '短线', note: '做短线' } });
  assert.equal(saved.status, 'saved');
  res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-25',
    deps: { fetchImpl: fakeFetch({ sh688783: bars }) },
  });
  assert.equal(res.positions[0].qty, 3000);
  assert.equal(res.positions[0].avgCost, 13.81);
  assert.equal(res.positions[0].hold, '短线');
  assert.equal(res.positions[0].stop, 13.26);

  // 改主意：覆盖同一只票，不产生第二条
  stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '688783', hold: '长线' } });
  const listed = stockApp.positionCmd({ home, member: 'alice', flags: {} });
  assert.equal(listed.positions.length, 1);
  assert.equal(listed.positions[0].hold, '长线');

  // 撤销
  assert.equal(stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '688783', hold: 'none' } }).status, 'cleared');
  assert.equal(stockApp.positionCmd({ home, member: 'alice', flags: {} }).positions.length, 0);

  // 非法值必须拒
  assert.throws(() => stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '688783', hold: '短打' } }), /持仓性质必须是/);
});

test('时限可以按仓给得更短（科创50ETF 3 日）；声明等解套后 R4 不再当新触发重复计数', async (t) => {
  const home = setup(t, 'homehost-days-');
  addFills(home, '2026-12-21', [
    { time: '09:31:00', symbol: '588060', name: '科创50ETF广发', side: 'buy', price: 0.788, qty: 50000 },
  ]);
  const days = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-25'];
  const bars = days.map((d, i) => bar(d, i === days.length - 1 ? 0.784 : 0.788));

  stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '588060', hold: '短线', days: '3', note: '不做T，3 日不盈利就止损' } });
  const listed = stockApp.positionCmd({ home, member: 'alice', flags: {} });
  assert.equal(listed.positions[0].timeLimitDays, 3);

  // 默认 10 日：第 4 个交易日还不到期
  let res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-25',
    deps: { fetchImpl: fakeFetch({ sh588060: bars }) },
  });
  assert.equal(res.positions[0].limitDays, 3);
  assert.equal(res.positions[0].due, true, '给了 3 日时限，第 3 个交易日以后就该报到期');
  assert.match(res.markdown, /已满 3 日/);

  // 等解套声明：R4 段不再把它列为新触发，行内标出来
  stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '588060', 'waive-stop': true } });
  // 造一段「曾经浮盈、现在亏」的走势：次日盘中冲高、随后收盘跌回均价下方
  const bars2 = [['2026-12-21', 0.788, 0.788, 0.788, 0.788, 10000],
    ['2026-12-22', 0.80, 0.82, 0.83, 0.79, 10000],
    ['2026-12-23', 0.80, 0.79, 0.80, 0.78, 10000],
    ['2026-12-25', 0.79, 0.784, 0.79, 0.78, 10000]];
  res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-25',
    deps: { fetchImpl: fakeFetch({ sh588060: bars2 }) },
  });
  const p = res.positions[0];
  assert.equal(p.gaveBack, true, '最高价 0.83 高过均价，收盘 0.784 跌回均价下方');
  assert.equal(p.waiveStop, true);
  assert.match(res.markdown, /本人已声明等解套/);
  assert.match(res.markdown, /不再当新触发重复计数/);

  // 撤销等解套：回到正常 R4 提示
  stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '588060', 'waive-stop': 'false' } });
  res = await review.buildReview({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'), date: '2026-12-25',
    deps: { fetchImpl: fakeFetch({ sh588060: bars2 }) },
  });
  assert.equal(res.positions[0].waiveStop, false);
  assert.match(res.markdown, /R4 保本退出（本次触发 1 只）/);
  assert.throws(() => stockApp.positionCmd({ home, member: 'alice', flags: { symbol: '588060', days: '0' } }), /时限要是/);
});
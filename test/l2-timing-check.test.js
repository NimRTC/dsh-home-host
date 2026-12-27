'use strict';

// 时点纪律是「事前可判」的规则，一旦口径写反（比如把卖出也按买入判），
// 复核表会给出完全错误的结论。这里把阈值、判定、结论、输出形态全钉住。

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  TH, readingSql, computeReadings, evaluate, verdict, outcome,
  summarizeBatch, renderSingle, renderBatch, parseArgs, fmtPct,
} = require('../scripts/l2-timing-check.js');

const RAW = {
  ticks: 1000, px_at: 10, day_low: 9, day_high: 11, day_vwap: 9.5, day_amt: 1e8, close: 10.2,
  pre5_px: 9.8, pre5_net: 3000000, pre5_amt: 20000000,
  pre30_net: -5000000, pre30_amt: 90000000,
  cancel_ratio: 0.42, p30: 10.1, p60: 10.15,
};

test('读数：位置、VWAP 偏离、5 分钟动量、资金占额都按市场最后一口价算', () => {
  const r = computeReadings(RAW, { price: 10, side: 'buy' });
  assert.equal(r.pos, 0.5);
  assert.equal(r.vsVwap.toFixed(4), (10 / 9.5 - 1).toFixed(4));
  assert.equal(r.mom.toFixed(4), (10 / 9.8 - 1).toFixed(4));
  assert.equal(r.flowRatio, 0.15);
  assert.equal(r.ret30.toFixed(4), (10.1 / 10 - 1).toFixed(4));
  assert.equal(r.cancelRatio, 0.42);
});

test('不给成交价时用当时市场价，不编一个价', () => {
  const r = computeReadings(RAW, { side: 'buy' });
  assert.equal(r.px, 10);
  assert.equal(r.marketPx, 10);
});

test('C1 追高：VWAP 上方且动量向上才触碰，缺一个都不算', () => {
  const base = computeReadings(RAW, { price: 10, side: 'buy' });
  assert.equal(evaluate(base, { th: TH })[0].hit, true, 'VWAP +5.26%、动量 +2.04% 应触碰');
  const flatMom = { ...base, mom: -0.001 };
  assert.equal(evaluate(flatMom, { th: TH })[0].hit, false, '动量转负就不算追高');
  const belowVwap = { ...base, vsVwap: -0.001 };
  assert.equal(evaluate(belowVwap, { th: TH })[0].hit, false, '价在 VWAP 下方不算追高');
});

test('C2 接跌：只看同票当日第 2 笔及以后，且要资金明显净流出', () => {
  const r = computeReadings(RAW, { price: 10, side: 'buy' });
  assert.equal(evaluate(r, { priorBuys: 0, th: TH })[1].hit, false, '第 1 笔不受 C2 管');
  const outflow = { ...r, flowRatio: -0.03 };
  assert.equal(evaluate(outflow, { priorBuys: 1, th: TH })[1].hit, true);
  assert.equal(evaluate(outflow, { priorBuys: 1, th: { ...TH, flowRatio: 0.05 } })[1].hit, false, '阈值放宽就放过');
});

test('C3 急跌砸：只对卖出判，而且标成观察项、不参与合适与否', () => {
  const sell = computeReadings({ ...RAW, pre5_px: 10.2 }, { price: 10, side: 'sell' });
  const checks = evaluate(sell, { th: TH });
  assert.equal(checks.length, 1);
  assert.equal(checks[0].code, 'C3');
  assert.equal(checks[0].hit, true);
  assert.equal(checks[0].observe, true);
  assert.equal(verdict(sell, checks).discipline, '合规', '观察项不能判成不合适');
});

test('结论：纪律看事前、结果看事后，两者分开算', () => {
  const hit = { side: 'buy', ret30: -0.01 };
  const checks = [{ code: 'C1', hit: true, label: '追高' }, { code: 'C2', hit: false, label: '接跌' }];
  assert.deepEqual(verdict(hit, checks), { discipline: '不合适', reason: '追高' });
  assert.equal(outcome(hit), 'bad', '买入后 30 分钟跌了 = 没占到便宜');
  assert.equal(outcome({ side: 'buy', ret30: 0.01 }), 'good');
  assert.equal(outcome({ side: 'sell', ret30: -0.01 }), 'good', '卖完跌了 = 卖得对');
  assert.equal(outcome({ side: 'buy', ret30: null }), null);
});

test('批量汇总把不合适组与合规组的后 30 分钟分开平均', () => {
  const mk = (side, disc, ret30) => ({
    fill: { side }, readings: { ret30 }, discipline: disc,
    checks: [{ code: 'C1', hit: disc !== '合规' }], missing: false,
  });
  const stats = summarizeBatch([
    mk('buy', '不合适', -0.01), mk('buy', '不合适', -0.02), mk('buy', '合规', 0.01),
    mk('sell', '合规', -0.005), { fill: { side: 'buy' }, missing: true },
  ]);
  assert.equal(stats.total, 5);
  assert.equal(stats.covered, 4);
  assert.equal(stats.missing, 1);
  assert.equal(stats.buys.n, 3);
  assert.equal(stats.buys.bad, 2);
  assert.equal(stats.buys.ret30Bad.toFixed(4), '-0.0150');
  assert.equal(stats.buys.ret30Ok.toFixed(4), '0.0100');
});

test('读数 SQL 只读且把日期/时刻限死', () => {
  const sql = readingSql('2026-12-21', '600487', '13:52:40');
  assert.match(sql, /trading_date = '2026-12-21'/);
  assert.match(sql, /'13:52:40'::time - interval '5 minutes'/);
  assert.doesNotMatch(sql, /\b(insert|update|delete|drop|alter|create)\b/i);
});

test('单点输出写清读数与判定，且不给买卖方向', () => {
  const r = computeReadings(RAW, { price: 10, side: 'buy' });
  const checks = evaluate(r, { th: TH });
  const text = renderSingle({ symbol: '600487', date: '2026-12-21', at: '13:52:40', r, checks, disc: verdict(r, checks), th: TH });
  assert.match(text, /时点检查 · 600487 · 2026-12-21 13:52:40（买）/);
  assert.match(text, /✗ 触碰 {2}C1 追高/);
  assert.match(text, /纪律：不合适（追高）/);
  assert.doesNotMatch(text, /建议|目标价|应该买|应该卖/);
});

test('批量输出三段齐全：明细、汇总、阈值回写', () => {
  const rows = [{
    fill: { date: '2026-12-21', time: '13:52:40', symbol: '600487', side: 'buy', price: 10 },
    readings: computeReadings(RAW, { price: 10, side: 'buy' }),
    checks: [{ code: 'C1', label: '追高', hit: true }, { code: 'C2', label: '接跌', hit: false }],
    discipline: '不合适', reason: '追高', outcome: 'bad', missing: false,
  }, {
    fill: { date: '2026-12-25', time: '14:38:47', symbol: '588060', side: 'buy', price: 0.788 },
    missing: true,
  }];
  const text = renderBatch({ from: '2026-12-21', to: '2026-12-25', rows, stats: summarizeBatch(rows), th: TH });
  assert.match(text, /成交 2 笔（对得上 L2 的 1 笔）/);
  assert.match(text, /不合适·追高/);
  assert.match(text, /无 L2/);
  assert.match(text, /\[汇总\]/);
  assert.match(text, /卖出 0 笔/);
  assert.match(text, /阈值：C1/);
  assert.doesNotMatch(text, /建议|目标价/);
});

test('参数：阈值按百分数传入、--side 只认买卖、缺参报错', () => {
  const o = parseArgs(['--symbol', '600487', '--date', '2026-12-21', '--at', '13:52:40', '--flow-ratio', '3', '--crush', '-0.5']);
  assert.equal(o.th.flowRatio, 0.03);
  assert.equal(o.th.crushMomentum, -0.005);
  assert.throws(() => parseArgs(['--side', 'hold']), /buy \/ sell/);
  assert.equal(fmtPct(-0.003), '-0.30%');
});

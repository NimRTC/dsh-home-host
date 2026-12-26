'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stockApp = require('../src/apps/stock');
const report = require('../src/apps/stock/report');
const ledger = require('../src/apps/stock/ledger');

const EXAMPLES = path.join(__dirname, '..', 'data', 'examples');
const CAL_DAYS = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'];

function calendarFetch(days) {
  return async () => ({
    ok: true,
    json: async () => ({ code: 0, data: { sh000001: { day: days.map((d) => [d, '1', '1', '1', '1', '1']) } } }),
  });
}

function copyExamples(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-examples-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.cpSync(EXAMPLES, home, { recursive: true });
  return home;
}

test('the demo tenant is exactly what app init would write today', () => {
  // 示例租户落后于 manifest 时，照抄示例的成员会在第一条新命令上撞 capability denied。
  const shipped = JSON.parse(fs.readFileSync(path.join(EXAMPLES, 'demo', 'stock', 'tenant.json'), 'utf8'));
  assert.deepEqual(shipped, stockApp.manifest);
});

test('shipped examples are readable ledgers, not decoration', (t) => {
  const home = copyExamples(t);
  const member = 'demo';
  const app = path.join(home, member, 'stock');
  assert.ok(fs.existsSync(path.join(app, 'tenant.json')), 'examples must ship a tenant.json');

  const days = fs.readdirSync(path.join(app, 'ledger')).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(days, ['2026-12-21.md', '2026-12-22.md', '2026-12-23.md', '2026-12-24.md']);

  const all = ledger.readRange(home, member, '2026-12-21', '2026-12-25');
  assert.equal(all.length, 8, '示例应有 8 条预期');
  for (const e of all) {
    assert.match(e.id, /^EXP-\d{4}-\d{2}-\d{2}-\d{2}$/);
    assert.ok(e.target && e.expectation && e.invalidation, `${e.id} 五要素不全`);
    assert.ok(Number.isInteger(e.confidence) && e.confidence >= 1 && e.confidence <= 5);
    assert.ok(e.verifyDate, `${e.id} 验证时点缺日期`);
  }

  // 虚构标的：不带 6 位真实代码，避免示例被误读成个股推荐
  for (const e of all) assert.match(e.target, /^DEMO-[A-Z]/, `${e.id} 标的应为虚构名 DEMO-*`);
});

test('examples produce a full weekly report through the real report path', async (t) => {
  const home = copyExamples(t);
  const out = await report.buildWeekReport({
    home,
    member: 'demo',
    tenant: stockApp.manifest,
    date: '2026-12-24',
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });

  assert.equal(out.status, 'ok');
  assert.equal(out.week.label, '2026-W52');
  assert.equal(out.counts.total, 8);
  assert.equal(out.counts.filled, 6);
  assert.equal(out.counts.partial, 1);
  assert.equal(out.counts.overdue, 1, '12-23 那条验证时点 12-23，之后已过 2 个交易日');
  assert.equal(out.counts.pendingNotDue, 1);
  assert.equal(out.counts.overdueUnknown, 0);

  // 六条已回填里 2 命中 / 1 部分命中 / 3 未命中 → 33.3%
  assert.ok(out.markdown.includes('| 命中率（已回填、不含未验证） | 33.3% |'));
  // 五类归因都被用到，统计表要能对上
  for (const name of stockApp.attributions) assert.ok(out.markdown.includes(`| ${name} |`), `缺归因行: ${name}`);
  assert.ok(out.markdown.includes('逾期条目不自动推定结果'));
  assert.ok(out.markdown.includes('不构成投资建议'));
});

test('examples stay offline-safe: no calendar means gap reported as undeterminable', async (t) => {
  const home = copyExamples(t);
  const prev = process.env.HOMEHOST_OFFLINE;
  process.env.HOMEHOST_OFFLINE = '1';
  try {
    const out = await report.buildWeekReport({
      home, member: 'demo', tenant: stockApp.manifest, date: '2026-12-24',
    });
    assert.equal(out.counts.overdue, 0);
    assert.equal(out.counts.overdueUnknown, 2, '两条待回填都无法判定逾期，不做推定');
    assert.match(out.calendar.error, /offline/);
  } finally {
    if (prev === undefined) delete process.env.HOMEHOST_OFFLINE;
    else process.env.HOMEHOST_OFFLINE = prev;
  }
});

test('shipped monthly example is byte-identical to what the code renders', async (t) => {
  const home = copyExamples(t);
  const out = await report.buildMonthReport({
    home,
    member: 'demo',
    tenant: stockApp.manifest,
    date: '2026-12-24',
    deps: { fetchImpl: calendarFetch(CAL_DAYS) },
  });

  assert.equal(out.month.label, '2026-12');
  assert.equal(out.counts.total, 8);
  const byName = Object.fromEntries(out.setups.map((s) => [s.name, s]));
  // 五类标签都用到了，老条目已补齐类型行 → 不应出现「未标注」
  for (const name of stockApp.setups) assert.ok(byName[name], `缺类型行: ${name}`);
  assert.equal(byName['未标注'], undefined, '示例台账已补齐类型行，不该再有未标注条目');
  // 事件驱动是唯一有 2 条可判定样本的类型：1 部分命中 + 1 命中 → 50%
  assert.equal(byName['事件驱动'].decided, 2);
  assert.equal(byName['事件驱动'].rate, 0.5);

  const shipped = fs.readFileSync(path.join(home, 'demo', 'stock', 'reports', 'month-2026-12.md'), 'utf8');
  assert.equal(
    out.markdown,
    shipped,
    '仓库里的示例月报与代码输出不一致：改完统计逻辑要重新生成 data/examples/demo/stock/reports/month-2026-12.md',
  );
});

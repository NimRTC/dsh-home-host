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

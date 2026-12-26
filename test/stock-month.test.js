'use strict';

// 阶段 2 第一刀：自然月报 + setup 类型。
// 这一组同时验证三件跨层的事：
//   1) 新字段（类型）能落盘、能解析、老账本缺行时按「未标注」统计而不是崩；
//   2) 新命令（month）必须先进 tenant.json 白名单，老租户要显式 app upgrade 才放行；
//   3) 月报只在「可判定」样本上算命中率，「未验证」不进分母。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.HOMEHOST_OFFLINE = '1';

const members = require('../src/members');
const tenant = require('../src/tenant');
const report = require('../src/apps/stock/report');
const stockApp = require('../src/apps/stock');
const { run } = require('../src/cli');

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-month-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

/** 老版本 tenant.json：阶段 2 的两条命令（month / import）都还没有。 */
function legacyManifest() {
  const m = JSON.parse(JSON.stringify(stockApp.manifest));
  m.capabilities.commands = ['record', 'verify', 'report'];
  delete m.contextProviders.month;
  return m;
}

test('monthRange covers the whole natural month', () => {
  assert.deepEqual(report.monthRange('2026-12-15'), {
    start: '2026-12-01', end: '2026-12-31', label: '2026-12',
  });
  // 闰年二月
  assert.deepEqual(report.monthRange('2028-02-10'), {
    start: '2028-02-01', end: '2028-02-29', label: '2028-02',
  });
  assert.deepEqual(report.monthRange('2026-01-01'), {
    start: '2026-01-01', end: '2026-01-31', label: '2026-01',
  });
  assert.throws(() => report.monthRange('2026-13-01'), /invalid date/);
});

test('legacy tenant without month is refused until app upgrade --confirm', async (t) => {
  const home = tmpHome(t);
  const base = ['--home', home];
  const login = JSON.parse((await run(['member', 'add', 'alice', '--pin', '1111', ...base]).then(() => run(['member', 'login', 'alice', '--pin', '1111', ...base]))).output);
  assert.ok(login.token);
  tenant.initTenant(home, 'alice', 'stock', legacyManifest());

  await assert.rejects(
    () => run(['stock', 'month', ...base]),
    /capability denied: commands "month"/,
  );

  const dry = JSON.parse((await run(['app', 'upgrade', 'stock', ...base])).output);
  assert.equal(dry.changed, true);
  assert.equal(dry.applied, false);
  assert.deepEqual(dry.added.commands, ['month', 'import', 'remind', 'fills', 'review', 'position']);
  assert.deepEqual(dry.added.contextTasks, ['month']);
  // 干跑不落盘
  await assert.rejects(() => run(['stock', 'month', ...base]), /capability denied/);

  const applied = JSON.parse((await run(['app', 'upgrade', 'stock', '--confirm', ...base])).output);
  assert.equal(applied.applied, true);
  assert.ok(applied.manifest.capabilities.commands.includes('month'));
  assert.deepEqual(applied.manifest.contextProviders.month, ['stats']);
  // 原有能力不被削减
  for (const cmd of ['record', 'verify', 'report']) {
    assert.ok(applied.manifest.capabilities.commands.includes(cmd));
  }

  const status = JSON.parse((await run(['stock', 'month', ...base])).output);
  assert.equal(status.status, 'ok');
  assert.equal(status.month.label, '2026-12');
  assert.equal(status.counts.total, 0);

  // 再跑一次应报「无变化」，不做无意义的写入
  const again = JSON.parse((await run(['app', 'upgrade', 'stock', '--confirm', ...base])).output);
  assert.equal(again.changed, false);
});

test('setup type is stored per entry and old entries fall back to 未标注', async (t) => {
  const home = tmpHome(t);
  const base = ['--home', home];
  await run(['member', 'add', 'alice', '--pin', '1111', ...base]);
  await run(['member', 'login', 'alice', '--pin', '1111', ...base]);
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);

  const rec = JSON.parse((await run([
    'stock', 'record', ...base,
    '--date', '2026-12-10',
    '--target', '600036', '--confidence', '4', '--verify-at', '2026-12-11',
    '--setup', '趋势跟随',
    '--expectation', '若明日放量站上 MA5 则延续',
    '--invalidation', '收盘跌破 MA5',
  ])).output);
  assert.equal(rec.setup, '趋势跟随');
  const text = fs.readFileSync(path.join(home, 'alice', 'stock', 'ledger', '2026-12-10.md'), 'utf8');
  assert.match(text, /- 类型: 趋势跟随/);

  // 非法类型必须被拒，不能悄悄存成自由文本
  await assert.rejects(
    () => run([
      'stock', 'record', ...base,
      '--date', '2026-12-10', '--target', '600000', '--confidence', '3', '--verify-at', '2026-12-11',
      '--setup', '打板',
      '--expectation', '若明日站上 MA5 则延续', '--invalidation', '收盘跌破 MA5',
    ]),
    /类型必须是/,
  );

  // 省略类型 → 未标注
  const untagged = JSON.parse((await run([
    'stock', 'record', ...base,
    '--date', '2026-12-11',
    '--target', '600519', '--confidence', '3', '--verify-at', '2026-12-14',
    '--expectation', '若明日站上 MA5 则延续', '--invalidation', '收盘跌破 MA5',
  ])).output);
  assert.equal(untagged.setup, '未标注');

  // 老账本（没有「类型」行）按未标注统计，不报错、不回填
  const legacy = [
    '# 复盘台账 2026-12-12',
    '',
    '### EXP-2026-12-12-01',
    '- 标的: 000001',
    '- 预期: 若明日站上 MA5 则延续',
    '- 失效条件: 收盘跌破 MA5',
    '- 把握分: 2/5',
    '- 验证时点: 2026-12-15',
    '- 验证结果: 命中',
    '- 归因: 事件驱动'.replace('事件驱动', '个股事件'),
    '- 备注: 老格式条目',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(home, 'alice', 'stock', 'ledger', '2026-12-12.md'), legacy, 'utf8');

  const entries = require('../src/apps/stock/ledger').readRange(home, 'alice', '2026-12-01', '2026-12-31');
  assert.equal(entries.length, 3);
  assert.equal(entries.find((e) => e.id === 'EXP-2026-12-12-01').setup, '未标注');
});

test('monthly report aggregates hit rate per setup, excluding 未验证', async (t) => {
  const home = tmpHome(t);
  const base = ['--home', home];
  await run(['member', 'add', 'alice', '--pin', '1111', ...base]);
  await run(['member', 'login', 'alice', '--pin', '1111', ...base]);
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);

  const recordOn = async (date, setup, target, confidence) => {
    const args = [
      'stock', 'record', ...base, '--date', date, '--target', target,
      '--confidence', String(confidence), '--verify-at', date,
      '--expectation', '若次日站上 MA5 则延续', '--invalidation', '收盘跌破 MA5',
    ];
    if (setup) args.push('--setup', setup);
    return JSON.parse((await run(args)).output);
  };
  const confirm = async (date, id, result, attribution) => {
    const args = [
      'stock', 'verify', ...base, '--date', date, '--confirm', '--id', id, '--result', result,
    ];
    if (attribution) args.push('--attribution', attribution);
    return JSON.parse((await run(args)).output);
  };

  const a = await recordOn('2026-12-01', '趋势跟随', '600036', 5);
  const b = await recordOn('2026-12-02', '趋势跟随', '600000', 4);
  const c = await recordOn('2026-12-03', '事件驱动', '601318', 3);
  const d = await recordOn('2026-12-04', '事件驱动', '601398', 2);
  await recordOn('2026-12-05', '超跌反弹', '000001', 3);

  await confirm('2026-12-01', a.id, '命中', '个股事件');
  await confirm('2026-12-02', b.id, '命中', '个股事件');
  await confirm('2026-12-03', c.id, '未命中', '环境误判');
  await confirm('2026-12-04', d.id, '未验证', null);

  const res = await stockApp.month({
    home, member: 'alice', tenant: tenant.loadTenant(home, 'alice', 'stock'),
    flags: { date: '2026-12-20', save: true },
    deps: {},
  });

  assert.equal(res.status, 'ok');
  assert.equal(res.counts.total, 5);
  assert.equal(res.counts.filled, 4);
  assert.equal(res.counts.pending, 1);

  const byName = Object.fromEntries(res.setups.map((s) => [s.name, s]));
  // 趋势跟随：2 条都可判定，全命中
  assert.equal(byName['趋势跟随'].total, 2);
  assert.equal(byName['趋势跟随'].decided, 2);
  assert.equal(byName['趋势跟随'].rate, 1);
  assert.equal(byName['趋势跟随'].note, '样本不足'); // 2 < 3
  // 事件驱动：1 命中样本 + 1 条未验证，未验证不进分母
  assert.equal(byName['事件驱动'].total, 2);
  assert.equal(byName['事件驱动'].decided, 1);
  assert.equal(byName['事件驱动'].hit, 0);
  assert.equal(byName['事件驱动'].miss, 1);
  assert.equal(byName['事件驱动'].rate, 0);
  // 超跌反弹：只有待回填，可判定为 0，不给命中率
  assert.equal(byName['超跌反弹'].total, 1);
  assert.equal(byName['超跌反弹'].decided, 0);
  assert.equal(byName['超跌反弹'].rate, null);
  // 本月没有老格式条目 → 不列「未标注」行
  assert.equal(byName['未标注'], undefined);

  assert.match(res.markdown, /## 2\. 按 setup 类型/);
  assert.match(res.markdown, /命中率（已回填、不含未验证） \| 66\.7%/);
  assert.equal(res.file, 'alice/stock/reports/month-2026-12.md');
  assert.ok(fs.existsSync(path.join(home, 'alice', 'stock', 'reports', 'month-2026-12.md')));
});

'use strict';

// 走真实 CLI 入口（src/cli 的 run），而不是直接调模块：
// 参数解析、命令分发、错误文案这些「接线」问题只有在这里才会暴露。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { run } = require('../src/cli');
const ledger = require('../src/apps/stock/ledger');

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

async function ready(home) {
  const base = ['--home', home];
  await run(['member', 'add', 'alice', '--pin', '1111', ...base]);
  await run(['member', 'login', 'alice', '--pin', '1111', ...base]);
  await run(['app', 'init', 'stock', '--member', 'alice', ...base]);
  return base;
}

// 交易日历走注入的假 fetch：CI 是离线的（HOMEHOST_OFFLINE=1），
// 若让 CLI 真去取 sh000001，remind 的结论就成了「环境有没有网」的函数。
const CAL_DAYS = ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25'];
const deps = {
  fetchImpl: async () => ({
    ok: true,
    json: async () => ({ code: 0, data: { sh000001: { day: CAL_DAYS.map((d) => [d, '1', '1', '1', '1', '1']) } } }),
  }),
};

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value), 'utf8');
}

test('CLI: import dry-run → resolve → confirm, with the 来源 line on disk', async (t) => {
  const home = tmpHome(t);
  const base = await ready(home);
  const snapshot = path.join(home, 'snapshot.json');
  writeJson(snapshot, {
    day: '2026-12-24',
    expectations: [
      { id: 'e1', symbol: 'SH603138', name: '海量数据', scenario: '算力主线二进三', failIf: '跌破 12.40' },
    ],
  });

  const dry = JSON.parse((await run(['stock', 'import', '--from', snapshot, ...base])).output);
  assert.equal(dry.status, 'dry-run');
  assert.equal(dry.readyCount, 0);
  assert.match(dry.blocked[0].reason, /confidence/);
  assert.equal(fs.existsSync(ledger.ledgerPath(home, 'alice', '2026-12-24')), false);

  const resolve = path.join(home, 'resolve.json');
  writeJson(resolve, { e1: { confidence: 4, expectation: '若开盘不破均价，则看封板' } });
  const withResolve = JSON.parse((await run(['stock', 'import', '--from', snapshot, '--resolve', resolve, ...base])).output);
  assert.equal(withResolve.readyCount, 1);

  const applied = JSON.parse((await run(['stock', 'import', '--from', snapshot, '--resolve', resolve, '--confirm', ...base])).output);
  assert.equal(applied.status, 'imported');
  const text = fs.readFileSync(ledger.ledgerPath(home, 'alice', '2026-12-24'), 'utf8');
  assert.match(text, /- 来源: dsh-stock-panel/);
  assert.match(text, /- 把握分: 4\/5/);
});

test('CLI: remind says "nothing" on a weekend and writes no log', async (t) => {
  const home = tmpHome(t);
  const base = await ready(home);
  const res = JSON.parse((await run(['stock', 'remind', '--date', '2026-12-26', '--log', ...base], { deps })).output);
  assert.equal(res.isTradingDay, false);
  assert.equal(res.nextAction, 'nothing');
  assert.equal(res.logFile, undefined);
  assert.equal(fs.existsSync(path.join(home, 'alice', 'stock', 'reminders')), false);
});

test('CLI: an old tenant is refused, then app upgrade --confirm opens exactly the new commands', async (t) => {
  const home = tmpHome(t);
  const base = ['--home', home];
  await run(['member', 'add', 'alice', '--pin', '1111', ...base]);
  await run(['member', 'login', 'alice', '--pin', '1111', ...base]);

  // 手工写一份阶段 1 的旧租户，模拟已有成员目录
  const dir = path.join(home, 'alice', 'stock');
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'tenant.json'), {
    app: 'stock',
    schemaVersion: 1,
    capabilities: {
      dataSources: ['tencent'],
      network: ['public-quotes'],
      commands: ['record', 'verify', 'report'],
    },
    contextProviders: { record: ['draft'], verify: ['statement', 'invalidation', 'check'], report: ['stats'] },
  });

  await assert.rejects(() => run(['stock', 'remind', ...base]), /capability denied: commands "remind"/);

  const dry = JSON.parse((await run(['app', 'upgrade', 'stock', ...base])).output);
  assert.deepEqual(dry.added.commands, ['month', 'import', 'remind', 'fills', 'review', 'position']);
  assert.deepEqual(dry.added.dataSources, [], '不擅自扩大数据源白名单');
  assert.deepEqual(dry.notGranted.dataSources, ['eastmoney', 'akshare'], '差异要报出来，但不自动加白');
  assert.match(dry.hint, /notGranted/);
  assert.equal(dry.applied, false);

  const applied = JSON.parse((await run(['app', 'upgrade', 'stock', '--confirm', ...base])).output);
  assert.deepEqual(applied.manifest.capabilities.dataSources, ['tencent'], '升级后数据源仍是原来那一个');
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'tenant.json'), 'utf8'));
  assert.deepEqual(stored.capabilities.dataSources, ['tencent']);

  await run(['app', 'upgrade', 'stock', '--confirm', ...base]);
  const res = JSON.parse((await run(['stock', 'remind', '--date', '2026-12-26', ...base], { deps })).output);
  assert.equal(res.command, 'remind');
  assert.equal(res.status, 'ok');
});

test('CLI: help lists every stock command the app actually implements', async (t) => {
  const stockApp = require('../src/apps/stock');
  const home = tmpHome(t);
  const base = ['--home', home];
  const { output } = await run(['help', ...base]);
  for (const command of stockApp.manifest.capabilities.commands) {
    assert.match(output, new RegExp(`homehost stock ${command}\\b`), `help 缺少 ${command}`);
  }
});

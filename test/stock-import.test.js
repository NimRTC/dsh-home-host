'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const stockApp = require('../src/apps/stock/index.js');
const importer = require('../src/apps/stock/importer.js');
const ledger = require('../src/apps/stock/ledger.js');

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-import-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

/** 按 LisonEvf/dsh-stock-panel PRODUCT-DESIGN §4.2 的 ReviewSnapshot 形状造样本。 */
function panelSnapshot() {
  return {
    day: '2026-12-24',
    savedAt: '2026-12-24T15:41:00+08:00',
    breadth: { up: 2100, down: 2700, limitUp: 43, limitDown: 6, amountYi: 11200 },
    regime: 'cold',
    expectations: [
      {
        id: 'e1',
        symbol: 'SH603138',
        name: '海量数据',
        tags: { themeDay: 'day2+', level: 'high', role: 'leader' },
        state: 'strong',
        scenario: '算力主线二进三，开盘不破均价则看封板',
        auctionOK: '高开3%以上且竞价量>昨日20%',
        failIf: '跌破 12.40 或高开低走破均价',
        reason: '昨日板块资金净流入居前，龙头封单 3.2 亿',
      },
      {
        id: 'e2',
        symbol: 'SZ000001',
        name: '平安银行',
        scenario: '低开震荡',
        failIf: '跌破 9.80',
      },
    ],
  };
}

test('import dry-run maps a panel ReviewSnapshot without writing anything', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'snapshot.json');
  fs.writeFileSync(file, JSON.stringify(panelSnapshot()), 'utf8');

  const res = importer.buildImport({ home, member: 'alice', from: file });
  assert.equal(res.status, 'dry-run');
  assert.equal(res.shape, 'snapshot');
  assert.equal(res.recordDate, '2026-12-24', '快照自带 day 即默认记录日');
  assert.equal(res.total, 2);
  assert.equal(res.readyCount, 0);
  // 面板没有把握分、scenario 不是条件句 → 两条都 blocked，且理由逐条说清
  assert.equal(res.blocked.length, 2);
  assert.match(res.blocked[0].reason, /confidence/);
  assert.match(res.blocked[1].reason, /confidence/);

  // 干跑不落盘
  assert.equal(fs.existsSync(ledger.ledgerPath(home, 'alice', '2026-12-24')), false);
  // 类型不反推：一律「未标注」
  assert.equal(res.rows[0].setup, '未标注');
  // 标的取 6 位代码
  assert.equal(res.rows[0].target, '海量数据（603138）');
});

test('resolve file supplies the human judgement; only then the entry is ready', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'snapshot.json');
  fs.writeFileSync(file, JSON.stringify(panelSnapshot()), 'utf8');
  const resolve = path.join(home, 'resolve.json');
  fs.writeFileSync(resolve, JSON.stringify({
    e1: {
      expectation: '若开盘高开3%以上且不破均价，则看封板',
      confidence: 4,
      setup: '事件驱动',
    },
    e2: { confidence: 2 },
  }), 'utf8');

  const res = importer.buildImport({ home, member: 'alice', from: file, resolve });
  assert.equal(res.readyCount, 1, '只补齐了 e1 的条件句与把握分');
  assert.equal(res.blocked.length, 1);
  assert.equal(res.blocked[0].sourceId, 'e2');
  assert.match(res.blocked[0].reason, /条件句/);
  assert.equal(res.rows[0].resolved, true);
  // 面板条目是「明日剧本」→ 缺省验证时点 = 记录日次日收盘，且在干跑里可见
  assert.equal(res.rows[0].verifyAt, '2026-12-25 收盘');
});

test('confirm appends with a 来源 line, and the expectation block stays frozen', async (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'items.json');
  fs.writeFileSync(file, JSON.stringify([
    {
      id: 'p1',
      symbol: 'SH600036',
      name: '招商银行',
      scenario: '若放量站上 5 日线，则看继续修复',
      failIf: '收盘跌破 33.50',
      confidence: 3,
      setup: '趋势跟随',
    },
  ]), 'utf8');

  const res = await stockApp.importList({ home, member: 'alice', flags: { from: file, confirm: true } });
  assert.equal(res.status, 'imported');
  assert.equal(res.imported.length, 1);
  const text = fs.readFileSync(ledger.ledgerPath(home, 'alice', res.recordDate), 'utf8');
  assert.match(text, /- 来源: dsh-stock-panel/);
  assert.match(text, /- 类型: 趋势跟随/);
  assert.match(text, /- 把握分: 3\/5/);

  // 解析层能读回来源，手工录入的条目则没有这一行
  const rows = ledger.readRange(home, 'alice', res.recordDate, res.recordDate);
  assert.equal(rows[0].source, 'dsh-stock-panel');
  const manual = stockApp.record({
    home, member: 'alice', date: res.recordDate,
    draft: {
      target: '600519', expectation: '若放量突破前高，则看加速', invalidation: '跌破 1500',
      confidence: 3, verifyAt: `${res.recordDate} 收盘`,
    },
  });
  const after = ledger.readRange(home, 'alice', res.recordDate, res.recordDate);
  assert.equal(after.find((r) => r.id === manual.id).source, null);
});

test('CSV fallback keeps the same validation gate', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'list.csv');
  fs.writeFileSync(file, [
    '标的,预期,失效条件,把握分,类型,验证时点,备注',
    '中际旭创,若放量突破 120 则看加速,跌破 110,4,趋势跟随,2026-12-25 收盘,面板复制',
    '北方华创,看好反弹,,,,,',
  ].join('\n'), 'utf8');

  const dry = importer.buildImport({ home, member: 'alice', from: file, date: '2026-12-24' });
  assert.equal(dry.shape, 'csv');
  assert.equal(dry.total, 2);
  assert.equal(dry.readyCount, 1);
  assert.equal(dry.blocked.length, 1);
  // 无条件表述「看好」必须被拦下，不能因为来自 CSV 就放宽
  assert.match(dry.blocked[0].reason, /invalidation|无条件表述|条件句|confidence/);
});

test('import refuses to exceed the daily cap instead of half-importing', async (t) => {
  const home = tmpHome(t);
  const date = '2026-12-24';
  for (let i = 1; i <= 4; i++) {
    stockApp.record({
      home, member: 'alice', date,
      draft: {
        target: `60${i}000`,
        expectation: '若放量突破前高，则看加速',
        invalidation: '跌破 10 日线',
        confidence: 3,
        verifyAt: `${date} 收盘`,
      },
    });
  }
  const file = path.join(home, 'two.json');
  fs.writeFileSync(file, JSON.stringify([
    { id: 'a', symbol: 'SZ000002', name: '万科A', scenario: '若放量突破，则看修复', failIf: '跌破 8', confidence: 3 },
    { id: 'b', symbol: 'SZ000063', name: '中兴通讯', scenario: '若放量突破，则看修复', failIf: '跌破 30', confidence: 3 },
  ]), 'utf8');

  await assert.rejects(
    () => stockApp.importList({ home, member: 'alice', flags: { from: file, date, confirm: true } }),
    /超当日上限/,
  );
  // 整批拒绝：台账仍是 4 条，没有写进半批
  assert.equal(ledger.countEntries(ledger.readLedger(home, 'alice', date).text), 4);
});

test('unrecognized JSON is rejected with a readable hint', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'weird.json');
  fs.writeFileSync(file, JSON.stringify({ foo: 1 }), 'utf8');
  assert.throws(() => importer.buildImport({ home, member: 'alice', from: file }), /ReviewSnapshot/);
});

test('同一天再导一次不重复记账：按面板 id 判重，重跑是幂等的', async (t) => {
  const home = tmpHome(t);
  const date = '2026-12-24';
  const file = path.join(home, 'snapshot.json');
  fs.writeFileSync(file, JSON.stringify({
    day: date,
    expectations: [
      { id: 'e1', symbol: 'SH603138', name: '海量数据', scenario: '若放量站上均价，则看封板', failIf: '跌破 12.40', confidence: 4, setup: '事件驱动' },
      { id: 'e2', symbol: 'SZ000001', name: '平安银行', scenario: '若低开不破前低，则看修复', failIf: '跌破 9.80', confidence: 2, setup: '超跌反弹' },
    ],
  }), 'utf8');

  const first = await stockApp.importList({ home, member: 'alice', flags: { from: file, confirm: true } });
  assert.equal(first.status, 'imported');
  assert.equal(first.imported.length, 2);
  assert.equal(first.skipped.length, 0);
  assert.equal(ledger.countEntries(ledger.readLedger(home, 'alice', date).text), 2);

  // 面板 id 落进台账，判重才有依据
  const text = ledger.readLedger(home, 'alice', date).text;
  assert.match(text, /- 来源ID: e1/);

  // 再导同一份文件：不报错、不新增、全部标记跳过
  const second = await stockApp.importList({ home, member: 'alice', flags: { from: file, confirm: true } });
  assert.equal(second.status, 'imported');
  assert.equal(second.imported.length, 0, '第二次不该新增任何条目');
  assert.equal(second.skipped.length, 2);
  assert.deepEqual(second.skipped.map((s) => s.reason), ['id', 'id']);
  assert.match(second.hint, /幂等/);
  assert.equal(ledger.countEntries(ledger.readLedger(home, 'alice', date).text), 2, '台账仍是 2 条，命中率分母没被灌水');
});

test('干跑就把重复项标出来，不用等 --confirm 才知道', async (t) => {
  const home = tmpHome(t);
  const date = '2026-12-24';
  stockApp.record({
    home, member: 'alice', date,
    draft: {
      target: '招商银行（600036）',
      expectation: '若放量站上 5 日线，则看继续修复',
      invalidation: '收盘跌破 33.50',
      confidence: 3,
      verifyAt: `${date} 收盘`,
    },
  });

  // CSV 没有稳定 id → 走「标的 + 预期原文」指纹，与手写条目撞上
  const file = path.join(home, 'list.csv');
  fs.writeFileSync(file, [
    '标的,预期,失效条件,把握分,类型,验证时点',
    '招商银行（600036）,若放量站上 5 日线，则看继续修复,收盘跌破 33.50,3,趋势跟随,2026-12-24 收盘',
  ].join('\n'), 'utf8');

  const dry = importer.buildImport({ home, member: 'alice', from: file, date });
  assert.equal(dry.status, 'dry-run');
  assert.equal(dry.readyCount, 1);
  assert.equal(dry.freshCount, 0);
  assert.equal(dry.skipped.length, 1);
  assert.equal(dry.skipped[0].reason, 'fingerprint');
  assert.equal(dry.rows[0].duplicate, 'fingerprint');
  assert.match(dry.hint, /已有/);
});

test('部分重复时只补新增的，上限按新增条数算', async (t) => {
  const home = tmpHome(t);
  const date = '2026-12-24';
  const mk = (id, name, code) => ({
    id, symbol: code, name,
    scenario: '若放量突破前高，则看加速', failIf: '跌破 10 日线', confidence: 3, setup: '趋势跟随',
  });
  const file = path.join(home, 'batch.json');
  fs.writeFileSync(file, JSON.stringify([mk('a', '海量数据', 'SH603138'), mk('b', '平安银行', 'SZ000001')]), 'utf8');
  const first = await stockApp.importList({ home, member: 'alice', flags: { from: file, date, confirm: true } });
  assert.equal(first.imported.length, 2);

  // 面板第二天又给了一份：a 是旧的，b 也重复，c 才是新的
  fs.writeFileSync(file, JSON.stringify([
    mk('a', '海量数据', 'SH603138'),
    mk('b', '平安银行', 'SZ000001'),
    mk('c', '中兴通讯', 'SZ000063'),
  ]), 'utf8');
  const second = await stockApp.importList({ home, member: 'alice', flags: { from: file, date, confirm: true } });
  assert.equal(second.imported.length, 1);
  assert.equal(second.imported[0].sourceId, 'c');
  assert.deepEqual(second.skipped.map((s) => s.sourceId), ['a', 'b']);
  assert.equal(ledger.countEntries(ledger.readLedger(home, 'alice', date).text), 3);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { apply, buildArgv, buildDoctorArgv, dataRoot, inject, name } from '../plugin.mjs';

test('插件导出 cordis 约定字段', () => {
  assert.equal(name, 'dsh-home-host');
  assert.deepEqual(inject, ['tools']);
  assert.equal(typeof apply, 'function');
});

test('record 把 draft 原样翻成 --draft JSON', () => {
  const argv = buildArgv({
    command: 'record',
    member: 'ada',
    draft: { target: 'sh600036', expectation: '收盘站上 MA5', invalidation: '跌破 42', confidence: 4, verifyAt: '2026-12-25' },
  });
  assert.deepEqual(argv.slice(0, 4), ['stock', 'record', '--member', 'ada']);
  assert.equal(argv[4], '--draft');
  assert.deepEqual(JSON.parse(argv[5]), {
    target: 'sh600036',
    expectation: '收盘站上 MA5',
    invalidation: '跌破 42',
    confidence: 4,
    verifyAt: '2026-12-25',
  });
});

test('record 缺 draft 时不猜，直接抛教学文案', () => {
  assert.throws(() => buildArgv({ command: 'record', member: 'ada' }), /record 缺 draft/);
});

test('verify 永不自己加 --confirm', () => {
  const argv = buildArgv({ command: 'verify', member: 'ada', id: 'exp-1' });
  assert.deepEqual(argv, ['stock', 'verify', '--member', 'ada', '--id', 'exp-1']);
  assert.equal(argv.includes('--confirm'), false);
  assert.equal(argv.includes('--result'), false);
});

test('report 只有 save 为 true 才落盘', () => {
  assert.deepEqual(buildArgv({ command: 'report', member: 'ada' }), ['stock', 'report', '--member', 'ada']);
  assert.deepEqual(buildArgv({ command: 'report', member: 'ada', date: '2026-12-25', save: true }), [
    'stock',
    'report',
    '--member',
    'ada',
    '--date',
    '2026-12-25',
    '--save',
  ]);
});

test('数据根缺失时拒绝执行，而不是回落到包内 ./data', () => {
  // 插件跑在 node_modules 里的安装目录，回落 ./data 等于把账本放进代码目录，重装就没了
  assert.equal(dataRoot({}), null);
  assert.equal(dataRoot({ HOMEHOST_HOME: "   " }), null);
  assert.equal(dataRoot({ HOMEHOST_HOME: "/srv/dsh-data" }), "/srv/dsh-data");
});

test('--home 显式传进 CLI，不依赖进程环境里恰好有同一个变量', () => {
  const argv = buildArgv({ command: "remind", member: "ada" }, { home: "/srv/dsh-data" });
  assert.deepEqual(argv, ["stock", "remind", "--member", "ada", "--home", "/srv/dsh-data"]);
  // 不传就不追加，保持旧调用兼容
  assert.equal(buildArgv({ command: "remind", member: "ada" }).includes("--home"), false);
});


test('doctor 的 argv 默认走 --json，并显式带上数据根', () => {
  assert.deepEqual(buildDoctorArgv({}, { home: '/srv/dsh-data' }), ['doctor', '--json', '--home', '/srv/dsh-data']);
  // 没有数据根就不追加 --home，交给 CLI 自己按 HOMEHOST_HOME/默认值解析
  assert.deepEqual(buildDoctorArgv(), ['doctor', '--json']);
  assert.deepEqual(buildDoctorArgv({ json: false }), ['doctor']);
});
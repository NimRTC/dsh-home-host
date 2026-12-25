import test from 'node:test';
import assert from 'node:assert/strict';

import { apply, buildArgv, inject, name } from '../plugin.mjs';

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

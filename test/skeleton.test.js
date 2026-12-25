'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const members = require('../src/members');
const tenant = require('../src/tenant');
const policy = require('../src/policy');
const context = require('../src/context');
const { run } = require('../src/cli');
const stockApp = require('../src/apps/stock');

// these tests must never touch the network; offline mode also proves that a
// failed calendar fetch degrades to "cannot determine" instead of guessing
process.env.HOMEHOST_OFFLINE = '1';

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function dummyManifest(app) {
  return {
    app,
    schemaVersion: 1,
    capabilities: { dataSources: ['dummy-source'], network: ['none'], commands: ['run'] },
    contextProviders: { run: ['public'] },
  };
}

test('two members are isolated; cross-member paths denied', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');
  members.addMember(home, 'bob', '2222');
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  tenant.initTenant(home, 'bob', 'stock', stockApp.manifest);

  const aliceFile = tenant.resolveMemberPath(home, 'alice', 'stock', 'ledger', '2026-12-26.md');
  const bobFile = tenant.resolveMemberPath(home, 'bob', 'stock', 'ledger', '2026-12-26.md');
  assert.notEqual(aliceFile, bobFile);
  assert.ok(aliceFile.startsWith(path.join(home, 'alice', 'stock')));
  assert.ok(bobFile.startsWith(path.join(home, 'bob', 'stock')));
  assert.deepEqual(tenant.listApps(home, 'alice'), ['stock']);
  assert.deepEqual(tenant.listApps(home, 'bob'), ['stock']);

  // bob's session must not resolve to alice
  const s = members.login(home, 'bob', '2222');
  assert.equal(members.resolveMember(home, { token: s.token }), 'bob');
  assert.throws(() => members.resolveMember(home, { token: s.token, member: 'alice' }), /member mismatch/);
  assert.throws(() => members.login(home, 'bob', 'wrong'), /invalid pin/);
});

test('path traversal and bad identifiers are rejected', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');
  assert.throws(() => tenant.resolveMemberPath(home, 'alice', 'stock', '..', '..', 'bob', 'x'), /traversal|escapes/);
  assert.throws(() => tenant.resolveMemberPath(home, 'alice', 'stock', '/etc/passwd'), /absolute path denied/);
  assert.throws(() => members.addMember(home, '../evil', '1111'), /invalid member/);
  assert.throws(() => members.addMember(home, 'Alice', '1111'), /invalid member/);
  assert.throws(() => tenant.initTenant(home, 'alice', '../stock', stockApp.manifest), /invalid app/);
});

test('cross-app isolation: same member, stock cannot host dummy and vice versa', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  tenant.initTenant(home, 'alice', 'dummy', dummyManifest('dummy'));
  const stockDir = tenant.tenantDir(home, 'alice', 'stock');
  const dummyDir = tenant.tenantDir(home, 'alice', 'dummy');
  assert.ok(stockDir.endsWith(path.join('alice', 'stock')));
  assert.ok(dummyDir.endsWith(path.join('alice', 'dummy')));
  // '..' traversal from one app into a sibling app is rejected outright
  assert.throws(
    () => tenant.resolveMemberPath(home, 'alice', 'dummy', '..', 'stock', 'ledger', 'x.md'),
    /traversal|escapes/
  );
});

test('capability whitelist denies undeclared datasource/network/command', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');
  const manifest = tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  assert.doesNotThrow(() => policy.assertDataSource(manifest, 'akshare'));
  assert.doesNotThrow(() => policy.assertNetwork(manifest, 'public-quotes'));
  assert.doesNotThrow(() => policy.assertCommand(manifest, 'verify'));
  assert.throws(() => policy.assertDataSource(manifest, 'wind'), /capability denied/);
  assert.throws(() => policy.assertNetwork(manifest, 'internal'), /capability denied/);
  assert.throws(() => policy.assertCommand(manifest, 'trade'), /capability denied/);
});

test('context packet contains only declared fields, strips secrets, writes audit', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');
  const manifest = tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  const packet = context.buildContextPacket(manifest, {
    home, member: 'alice', app: 'stock', task: 'verify', model: 'test-model',
    fields: {
      statement: 'if close stands above MA5 then continuation',
      invalidation: 'close below MA5',
      check: { triggered: true },
      wholeLedger: ['should-not-leak'],
      apiKey: 'sk-secret',
      pin: '1234',
    },
  });
  assert.deepEqual(Object.keys(packet.fields).sort(), ['check', 'invalidation', 'statement']);
  const serialized = JSON.stringify(packet);
  assert.ok(!serialized.includes('sk-secret'));
  assert.ok(!serialized.includes('should-not-leak'));
  const audit = fs.readFileSync(path.join(home, 'audit', 'context-log.jsonl'), 'utf8');
  const line = JSON.parse(audit.trim().split('\n').pop());
  assert.equal(line.member, 'alice');
  assert.equal(line.task, 'verify');
  assert.deepEqual(line.fields.sort(), ['check', 'invalidation', 'statement']);
  assert.throws(() => context.buildContextPacket(manifest, {
    home, member: 'alice', app: 'stock', task: 'trade', fields: {},
  }), /undeclared context task/);
});

test('secret-looking fields are dropped even when declared', (t) => {
  const manifest = {
    app: 'stock', schemaVersion: 1,
    capabilities: { dataSources: [], network: [], commands: [] },
    contextProviders: { verify: ['statement', 'apiKey'] },
  };
  const packet = context.buildContextPacket(manifest, {
    member: 'alice', app: 'stock', task: 'verify', fields: { statement: 'ok', apiKey: 'nope' },
  });
  assert.deepEqual(Object.keys(packet.fields), ['statement']);
});

test('CLI end-to-end: member add/login, app init, stock placeholder', async (t) => {
  const home = tmpHome(t);
  const base = ['--home', home];
  await run(['member', 'add', 'alice', '--pin', '1111', ...base]);
  const loginRes = await run(['member', 'login', 'alice', '--pin', '1111', ...base]);
  const session = JSON.parse(loginRes.output);
  assert.ok(session.token);
  // 已有成员后再建成员需要现有身份（这里靠 alice 的会话）
  await run(['member', 'add', 'bob', '--pin', '2222', ...base]);

  const initRes = await run(['app', 'init', 'stock', '--member', 'alice', ...base]);
  const init = JSON.parse(initRes.output);
  assert.equal(init.app, 'stock');
  assert.equal(init.manifest.app, 'stock');

  const stockRes = await run(['stock', 'report', '--token', session.token, ...base]);
  const stockOut = JSON.parse(stockRes.output);
  assert.equal(stockOut.status, 'ok');
  assert.ok(stockOut.markdown.includes('本周概览'));
  assert.equal(stockOut.calendar.error, 'offline mode (HOMEHOST_OFFLINE=1)');

  // verify has been implemented since P2: it refuses to run without a ledger
  await assert.rejects(
    () => run(['stock', 'verify', '--token', session.token, ...base]),
    /ledger not found/
  );

  // acting member is the logged-in one: asking for another member is refused outright,
  // not silently answered from bob's (empty) tenant
  await assert.rejects(
    () => run(['stock', 'verify', '--member', 'bob', ...base]),
    /member mismatch/
  );
  await assert.rejects(
    () => run(['stock', 'trade', '--token', session.token, ...base]),
    /capability denied/
  );

  const list = JSON.parse((await run(['member', 'list', ...base])).output);
  assert.deepEqual(list.map((m) => m.name), ['alice', 'bob']);
});

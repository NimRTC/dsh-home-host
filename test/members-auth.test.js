'use strict';

// 成员身份是应用层边界：薄壳 / 模型能拼出任意 `--member <name>`，
// 所以「成员名」本身不能当凭据。这组用例把这条边界钉死在 CLI 层。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const members = require('../src/members');
const tenant = require('../src/tenant');
const stockApp = require('../src/apps/stock');
const { run } = require('../src/cli');

process.env.HOMEHOST_OFFLINE = '1';

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-auth-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('--member alone is not a credential', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');
  members.addMember(home, 'bob', '2222');

  assert.throws(() => members.resolveMember(home, { member: 'bob' }), /--member alone is not a credential/);
  assert.throws(() => members.resolveMember(home, {}), /no current member/);
  // 现场认证是另一条合法路径，不落地会话
  assert.equal(members.resolveMember(home, { member: 'bob', pin: '2222' }), 'bob');
  assert.equal(members.loadSessionFile(home), null);
});

test('login writes a machine session file; commands resolve from it; logout removes it', async (t) => {
  const home = tmpHome(t);
  const base = ['--home', home];
  await run(['member', 'add', 'alice', '--pin', '1111', ...base]);

  const login = JSON.parse((await run(['member', 'login', 'alice', '--pin', '1111', ...base])).output);
  const local = members.loadSessionFile(home);
  assert.equal(local.member, 'alice');
  assert.equal(local.token, login.token);

  // 没有 --member、没有 --token 也能解析出当前成员
  assert.equal(await run(['member', 'whoami', ...base]).then((r) => r.output), 'alice');

  const out = JSON.parse((await run(['member', 'logout', ...base])).output);
  assert.equal(out.loggedOut, true);
  assert.equal(fs.existsSync(members.sessionFile(home)), false);
  await assert.rejects(() => run(['member', 'whoami', ...base]), /no current member/);
});

test('cross-member requests are refused even with a live session', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');
  members.addMember(home, 'bob', '2222');
  const session = members.login(home, 'alice', '1111');

  assert.equal(members.resolveMember(home, { token: session.token }), 'alice');
  assert.throws(
    () => members.resolveMember(home, { token: session.token, member: 'bob' }),
    /member mismatch/,
  );
  assert.throws(() => members.resolveMember(home, { member: 'bob' }), /member mismatch/);
  // 换成员必须重新登录
  const bobSession = members.login(home, 'bob', '2222');
  assert.equal(members.resolveMember(home, {}), 'bob');
  assert.equal(members.resolveMember(home, { token: bobSession.token }), 'bob');
});

test('an expired or revoked machine session falls back to "no current member"', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');
  const session = members.login(home, 'alice', '1111');
  // 手工把令牌从 sessions.json 里撤掉，模拟过期 / 被登出
  const sessionsFile = path.join(home, 'sessions.json');
  fs.writeFileSync(sessionsFile, JSON.stringify({ sessions: [] }), 'utf8');

  assert.throws(() => members.resolveMember(home, {}), /no current member/);
  // 失效的登录态文件应被顺手清掉，不留半死状态
  assert.equal(fs.existsSync(members.sessionFile(home)), false);
  assert.throws(() => members.resolveMember(home, { token: session.token }), /invalid or expired session token/);
});

test('repeated wrong pins lock the member for a while', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');
  for (let i = 1; i < members.MAX_PIN_FAILURES; i++) {
    assert.throws(() => members.resolveMember(home, { member: 'alice', pin: '0000' }), /invalid pin/);
  }
  assert.throws(
    () => members.resolveMember(home, { member: 'alice', pin: '0000' }),
    /too many failures/,
  );
  // 锁定期内即使口令正确也不放行，且报错文案指向锁定而不是口令错
  assert.throws(() => members.resolveMember(home, { member: 'alice', pin: '1111' }), /locked for/);
  const listed = members.listMembers(home).find((m) => m.name === 'alice');
  assert.equal(listed.locked, true);
  // 锁是临时的：等到期后正确口令应能登入
  const data = members.loadMembers(home);
  data.members.find((m) => m.name === 'alice').lockedUntil = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(path.join(home, 'members.json'), JSON.stringify(data, null, 2), 'utf8');
  assert.equal(members.resolveMember(home, { member: 'alice', pin: '1111' }), 'alice');
});

test('removing a member archives data and revokes access; --purge deletes it', async (t) => {
  const home = tmpHome(t);
  const base = ['--home', home];
  members.addMember(home, 'alice', '1111');
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  const session = members.login(home, 'alice', '1111');
  const dataDir = path.join(home, 'alice');
  assert.ok(fs.existsSync(dataDir));

  const removed = JSON.parse((await run(['member', 'remove', 'alice', ...base])).output);
  assert.equal(removed.data, 'archived');
  assert.ok(removed.archivePath && fs.existsSync(removed.archivePath));
  assert.ok(fs.existsSync(path.join(removed.archivePath, 'stock', 'tenant.json')));
  // 原成员目录已不在，数据不再处于可访问路径上
  assert.equal(fs.existsSync(dataDir), false);
  // 会话与登录态一并吊销
  assert.throws(() => members.resolveMember(home, { token: session.token }), /invalid or expired session token/);
  assert.equal(fs.existsSync(members.sessionFile(home)), false);
  assert.throws(() => members.resolveMember(home, { member: 'alice', pin: '1111' }), /not found|no current member/);

  // 重建同名成员不会继承旧数据
  members.addMember(home, 'alice', '3333');
  tenant.initTenant(home, 'alice', 'stock', stockApp.manifest);
  assert.deepEqual(tenant.listApps(home, 'alice'), ['stock']);
  assert.equal(
    fs.existsSync(path.join(home, 'alice', 'stock', 'ledger')),
    false,
    're-added member must start from an empty tenant, not the archived one',
  );

  // 移除必须以本人在场：别的成员登录着不能替他撤权
  members.addMember(home, 'bob', '2222');
  members.login(home, 'bob', '2222');
  await assert.rejects(
    () => run(['member', 'remove', 'alice', ...base]),
    /must run as the member being removed/,
  );

  members.login(home, 'alice', '3333');
  const purged = JSON.parse((await run(['member', 'remove', 'alice', '--purge', ...base])).output);
  assert.equal(purged.data, 'purged');
  assert.equal(fs.existsSync(path.join(home, 'alice')), false);
});

test('改 PIN：旧会话全失效、新 PIN 生效、旧 PIN 不再可用', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');
  const session = members.login(home, 'alice', '1111');

  const out = members.changePin(home, { name: 'alice', oldPin: '1111', newPin: '246810' });
  assert.equal(out.changed, true);
  assert.equal(out.sessionsRevoked, 1);
  // 旧令牌立刻作废，本机登录态文件也被清掉 —— 改密不能只换哈希
  assert.throws(() => members.resolveMember(home, { token: session.token }), /invalid or expired session token/);
  assert.equal(members.loadSessionFile(home), null);
  // 旧 PIN 失效、新 PIN 可用
  assert.throws(() => members.login(home, 'alice', '1111'), /invalid pin/);
  assert.equal(members.login(home, 'alice', '246810').member, 'alice');
});

test('改 PIN 的边界：新 PIN 太短、与旧 PIN 相同、旧 PIN 错', (t) => {
  const home = tmpHome(t);
  members.addMember(home, 'alice', '1111');

  assert.throws(() => members.changePin(home, { name: 'alice', oldPin: '1111', newPin: '12' }), /at least 4/);
  assert.throws(() => members.changePin(home, { name: 'alice', oldPin: '1111', newPin: '1111' }), /must differ/);
  assert.throws(() => members.changePin(home, { name: 'alice', oldPin: '9999', newPin: '246810' }), /invalid pin/);
  // 旧 PIN 错的失败也要计入锁定计数（改密口不能变成无限试 PIN 的通道）
  const data = JSON.parse(fs.readFileSync(path.join(home, 'members.json'), 'utf8'));
  assert.ok(data.members[0].failedPinAttempts >= 1);
});
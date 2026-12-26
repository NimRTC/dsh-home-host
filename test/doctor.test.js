'use strict';

// doctor 的价值全在"判据对不对"：它要么替人说清环境哪里错了，要么就是在制造假警报。
// 所以这里既测纯函数判据（能注入 env/now/platform/命令输出），也走一次真实 CLI 接线。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const doctor = require('../src/doctor');
const { run } = require('../src/cli');

function tmpHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-doctor-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('parseReminderCommand: Windows 计划任务的命令行', () => {
  // 真实 schtasks 输出一定给可执行文件加引号（路径里有空格）
  const line = '"C:\\Program Files\\nodejs\\node.exe" "D:\\MyOpen\\dsh-home-host\\bin\\homehost.js" stock '
    + 'remind --member alice --log --home "D:\\dsh-data"';
  const p = doctor.parseReminderCommand(line);
  assert.equal(p.nodePath, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(p.home, 'D:\\dsh-data');
  assert.equal(p.member, 'alice');
});

test('parseReminderCommand: Linux crontab（cd && node 形式，单引号）', () => {
  const line = "10 15 * * 1-5 cd '/mnt/d/MyOpen/dsh-home-host' && '/usr/bin/node' "
    + "bin/homehost.js stock remind --member bob --log --home '/mnt/d/dsh-data' # homehost-stock-remind:bob";
  const p = doctor.parseReminderCommand(line);
  assert.equal(p.nodePath, '/usr/bin/node');
  assert.equal(p.home, '/mnt/d/dsh-data');
  assert.equal(p.member, 'bob');
});

test('compareReminder: 数据根不一致 / 缺 --home / 临时目录 node 都要报出来', () => {
  const mismatched = doctor.compareReminder(
    '/usr/bin/node bin/homehost.js stock remind --home /srv/data',
    { home: '/srv/other', env: {}, platform: 'linux' },
  );
  assert.equal(mismatched.problems.length, 1);
  assert.match(mismatched.problems[0], /\/srv\/data/);
  assert.match(mismatched.problems[0], /\/srv\/other/);

  const noHome = doctor.compareReminder('/usr/bin/node bin/homehost.js stock remind', {
    home: '/srv/data', env: {}, platform: 'linux',
  });
  assert.match(noHome.problems[0], /没写 --home/);

  const tempNode = doctor.compareReminder('/tmp/nope/node bin/homehost.js stock remind --home /srv/data', {
    home: '/srv/data', env: {}, platform: 'linux',
  });
  assert.equal(tempNode.problems.length, 1);
  assert.match(tempNode.problems[0], /临时目录/);

  const fine = doctor.compareReminder('C:\\Program Files\\nodejs\\node.exe x --home "D:\\dsh-data"', {
    home: 'D:\\dsh-data', env: {}, platform: 'win32',
  });
  assert.deepEqual(fine.problems, []);
});

test('isTempPath: 临时目录与常规安装路径', () => {
  assert.equal(doctor.isTempPath('/tmp/nope/node', {}, 'linux'), true);
  assert.equal(doctor.isTempPath('/dev/shm/n/node', {}, 'linux'), true);
  assert.equal(doctor.isTempPath('/usr/bin/node', {}, 'linux'), false);
  assert.equal(doctor.isTempPath('C:\\Users\\a\\AppData\\Local\\Temp\\n\\node.exe',
    { TEMP: 'C:\\Users\\a\\AppData\\Local\\Temp' }, 'win32'), true);
  assert.equal(doctor.isTempPath('C:\\Program Files\\nodejs\\node.exe', {}, 'win32'), false);
});

test('checkNode: 临时目录或版本过低判 fail，正常判 ok', () => {
  const temp = doctor.checkNode({ execPath: '/tmp/x/node', version: 'v24.0.0', platform: 'linux', env: {} });
  assert.equal(temp.level, 'fail');
  assert.match(temp.hint, /稳定路径/);

  const old = doctor.checkNode({ execPath: '/usr/bin/node', version: 'v16.20.0', platform: 'linux', env: {} });
  assert.equal(old.level, 'fail');

  const good = doctor.checkNode({ execPath: '/usr/bin/node', version: 'v20.11.0', platform: 'linux', env: {} });
  assert.equal(good.level, 'ok');
});

test('checkDataHome: 仓库内 warn、仓库外 ok、写不进 fail', (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-repo-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  const inside = doctor.checkDataHome({ home: path.join(repoRoot, 'data'), repoRoot });
  assert.equal(inside.level, 'warn');
  assert.match(inside.hint, /同生共死/);

  const outsideHome = tmpHome(t);
  const outside = doctor.checkDataHome({ home: outsideHome, repoRoot });
  assert.equal(outside.level, 'ok');

  const blockedFs = {
    existsSync: () => false,
    mkdirSync: () => {},
    writeFileSync: () => { throw new Error('EACCES'); },
    unlinkSync: () => {},
  };
  const blocked = doctor.checkDataHome({ home: '/nope', repoRoot, fsImpl: blockedFs });
  assert.equal(blocked.level, 'fail');
  assert.match(blocked.detail, /EACCES/);
});

test('checkTimezone: +08:00 之外一律 warn（提醒按本地 15:10 走）', () => {
  const cn = doctor.checkTimezone({ now: { getTimezoneOffset: () => -480, toISOString: () => '2026-12-26T07:00:00.000Z' } });
  assert.equal(cn.level, 'ok');
  assert.match(cn.detail, /UTC\+08:00/);

  const utc = doctor.checkTimezone({ now: { getTimezoneOffset: () => 0, toISOString: () => '2026-12-26T07:00:00.000Z' } });
  assert.equal(utc.level, 'warn');
  assert.match(utc.hint, /Asia\/Shanghai/);
});

test('checkReminder(win32): 读回命令行比对数据根，不一致要 warn', async () => {
  const csv = '"\\HomeHost Stock Remind (alice)","2026/12/28 15:10:00","Ready"\r\n"\\Other","N/A","Ready"\r\n';
  const detailOk = 'TaskName: \\HomeHost Stock Remind (alice)\r\n'
    + 'Task To Run: C:\\Program Files\\nodejs\\node.exe x stock remind --member alice --home "D:\\dsh-data"\r\n'
    + 'Start In: D:\\MyOpen\\dsh-home-host\r\n';
  const detailOther = detailOk.replace('D:\\\\dsh-data', 'D:\\\\old-data');

  const fake = (detail) => async (cmd, args) => {
    if (args.includes('/fo') && args.includes('csv')) return { ok: true, stdout: csv, error: null };
    return { ok: true, stdout: detail, error: null };
  };

  const ok = await doctor.checkReminder({
    platform: 'win32', home: 'D:\\dsh-data', env: {},
    deps: { runCmd: fake(detailOk.replace(/\\\\/g, '\\')) },
  });
  assert.equal(ok.level, 'ok');

  const bad = await doctor.checkReminder({
    platform: 'win32', home: 'D:\\dsh-data', env: {},
    deps: { runCmd: fake(detailOk.replace(/\\\\/g, '\\').replace('D:\\dsh-data', 'D:\\old-data')) },
  });
  assert.equal(bad.level, 'warn');
  assert.match(bad.hint, /另一本账/);
});

test('checkReminder(win32): 没有任务时给出注册提示，查不到命令则 skip', async () => {
  const none = await doctor.checkReminder({
    platform: 'win32', home: 'D:\\dsh-data', env: {},
    deps: { runCmd: async () => ({ ok: true, stdout: '"\\SomethingElse","N/A","Ready"\r\n', error: null }) },
  });
  assert.equal(none.level, 'warn');
  assert.match(none.hint, /scripts/);

  const broken = await doctor.checkReminder({
    platform: 'win32', home: 'D:\\dsh-data', env: {},
    deps: { runCmd: async () => ({ ok: false, stdout: '', error: '拒绝访问' }) },
  });
  assert.equal(broken.level, 'skip');
});

test('checkReminder(linux): 重复的 crontab 行要提示，单行且同账本判 ok', async () => {
  const dup = await doctor.checkReminder({
    platform: 'linux', home: '/srv/data', env: {},
    deps: {
      runCmd: async () => ({
        ok: true,
        stdout: "10 15 * * 1-5 /usr/bin/node x --home '/srv/data' # homehost-stock-remind:alice\n"
          + "10 15 * * 1-5 /usr/bin/node x --home '/srv/data' # homehost-stock-remind:alice\n",
        error: null,
      }),
    },
  });
  assert.equal(dup.level, 'warn');
  assert.match(dup.detail, /2 条/);

  const single = await doctor.checkReminder({
    platform: 'linux', home: '/srv/data', env: {},
    deps: {
      runCmd: async () => ({
        ok: true, stdout: "10 15 * * 1-5 /usr/bin/node x --home '/srv/data' # homehost-stock-remind:alice\n", error: null,
      }),
    },
  });
  assert.equal(single.level, 'ok');
});

test('collectChecks: 空账本能跑完全部检查，不因某项自己炸而整体失败', async (t) => {
  const home = tmpHome(t);
  await run(['member', 'add', 'alice', '--pin', '1111', '--home', home]);
  await run(['member', 'login', 'alice', '--pin', '1111', '--home', home]);
  await run(['app', 'init', 'stock', '--member', 'alice', '--home', home]);

  const result = await doctor.collectChecks({
    home,
    deps: {
      runCmd: async () => ({ ok: false, stdout: '', error: '测试里不碰真实定时器' }),
      // 断网环境：日历检查应当降级为 warn/skip，而不是 fail
      fetchImpl: async () => { throw new Error('offline'); },
    },
  });
  const ids = result.checks.map((c) => c.id);
  assert.deepEqual(ids, ['node', 'data-root', 'identity', 'ledger', 'timezone', 'calendar', 'reminder']);
  assert.deepEqual(result.fails, []);
  assert.ok(result.checks.every((c) => !/检查自己出错了/.test(c.detail)));
});

test('doctor 走 CLI：--json 可解析，账本有记录时不报空账本', async (t) => {
  const home = tmpHome(t);
  await run(['member', 'add', 'alice', '--pin', '1111', '--home', home]);
  // 用 30 天会话：盘后定时任务靠它，12 小时的会话会在第二天静默失效，doctor 会警告
  await run(['member', 'login', 'alice', '--pin', '1111', '--ttl-hours', '720', '--home', home]);
  await run(['app', 'init', 'stock', '--member', 'alice', '--home', home]);
  await run(['stock', 'record', '--target', '招商银行（600036）', '--expectation', '若明日收盘站上 MA5 则确认反弹',
    '--invalidation', '跌破 32 元', '--confidence', '3', '--verify-at', '2026-12-28',
    '--member', 'alice', '--home', home]);

  const { code, output } = await run(['doctor', '--json', '--home', home], {
    deps: { runCmd: async () => ({ ok: false, stdout: '', error: 'skip' }), fetchImpl: async () => { throw new Error('offline'); } },
  });
  const parsed = JSON.parse(output);
  assert.equal(parsed.command, 'doctor');
  assert.equal(code, 0);
  assert.ok(parsed.checks.some((c) => c.id === 'ledger' && c.level === 'ok' && /1 天 \/ 1 条/.test(c.detail)));

  // 人话输出里每项都要有一行，非 ok 的下面跟一行修法
  const human = await run(['doctor', '--home', home], {
    deps: { runCmd: async () => ({ ok: false, stdout: '', error: 'skip' }), fetchImpl: async () => { throw new Error('offline'); } },
  });
  assert.match(human.output, /homehost doctor — 数据根/);
  assert.match(human.output, /\[ok\]\s+identity/);
  assert.match(human.output, /结论：/);
});

test('会话只剩 12 小时时 doctor 要警告（盘后定时任务靠它，过期会静默失败）', async (t) => {
  const home = tmpHome(t);
  await run(['member', 'add', 'alice', '--pin', '1111', '--home', home]);
  await run(['member', 'login', 'alice', '--pin', '1111', '--home', home]);
  const { output } = await run(['doctor', '--home', home], {
    deps: { runCmd: async () => ({ ok: false, stdout: '', error: 'skip' }), fetchImpl: async () => { throw new Error('offline'); } },
  });
  assert.match(output, /\[warn\]\s+identity/);
  assert.match(output, /会话只剩/);
  assert.match(output, /--ttl-hours 720/);
});

test('login --ttl-hours 的边界：720 可以，0 和 721 被拒', async (t) => {
  const home = tmpHome(t);
  await run(['member', 'add', 'alice', '--pin', '1111', '--home', home]);
  const ok = await run(['member', 'login', 'alice', '--pin', '1111', '--ttl-hours', '720', '--home', home]);
  assert.equal(ok.code, 0);
  const parsed = JSON.parse(ok.output);
  const hours = (new Date(parsed.expiresAt).getTime() - Date.now()) / 3600000;
  assert.ok(hours > 718 && hours <= 720, `期望约 720 小时，实际 ${hours.toFixed(1)}`);

  for (const bad of ['0', '721', '1.5']) {
    // 参数错直接抛，不返回 code：CLI 一贯如此，错参数不该被当成正常输出
    await assert.rejects(
      () => run(['member', 'login', 'alice', '--pin', '1111', '--ttl-hours', bad, '--home', home]),
      /1~720/,
      `${bad} 应该被拒`,
    );
  }
});
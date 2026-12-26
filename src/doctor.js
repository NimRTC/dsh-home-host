'use strict';

// `homehost doctor` —— 装完/出问题时的自检。
//
// 为什么值得一个独立命令：这个系统的失败大多不是"功能没写"，而是环境读错了东西，
// 而且错法都很安静——账本读成 node_modules 里那本空的、定时器落在 UTC 的机器上、
// 定时任务用的 node 在 /tmp 里被清理掉。三种情况都在本机真实发生过一次，
// 每次都表现为"看起来装好了但没功能"。所以把判据写成可执行的检查，而不是文档里的一段提醒。

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const members = require('./members');
const tenant = require('./tenant');
const ledger = require('./apps/stock/ledger');
const report = require('./apps/stock/report');

const LEVELS = { OK: 'ok', WARN: 'warn', FAIL: 'fail', SKIP: 'skip' };

// 临时目录下的 node 会被系统清理：定时任务今天能跑、下周就静默失败。
const TEMP_PREFIXES = ['/tmp/', '/var/tmp/', '/run/', '/dev/shm/'];

const REPO_ROOT = path.resolve(__dirname, '..');
const CHINA_OFFSET_MINUTES = -480; // getTimezoneOffset() 的符号与 UTC 偏移相反

function pad(n) {
  return String(n).padStart(2, '0');
}

function fmtOffset(minutes) {
  const sign = minutes <= 0 ? '+' : '-';
  const abs = Math.abs(minutes);
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** 本地时间可读化：会话过期时间、日志时间都按本地时区显示，别让人自己换算 UTC。 */
function fmtLocal(value) {
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return String(value);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function check(id, level, detail, hint) {
  return hint ? { id, level, detail, hint } : { id, level, detail };
}

/** node 本体：版本够不够、可执行文件是不是躺在会被清理的临时目录里。 */
function checkNode({ execPath, version, platform, env }) {
  const major = Number(String(version).replace(/^v/, '').split('.')[0]);
  if (isTempPath(execPath, env, platform)) {
    return check('node', LEVELS.FAIL, `${version} @ ${execPath}（可执行文件在临时目录里）`,
      '把 node 装到稳定路径（Windows: C:\\Program Files\\nodejs；Linux: 发行版包或 /usr/local/bin），'
      + '否则系统清理临时目录后定时任务会静默失败。装好后重跑一次提醒安装器指向新 node。');
  }
  if (major < 18) {
    return check('node', LEVELS.FAIL, `${version} @ ${execPath}（要求 >= 18）`, '升级 node 到 18 以上。');
  }
  return check('node', LEVELS.OK, `${version} @ ${execPath}`);
}

/** 数据根：能不能写、是不是又落回代码目录里了。 */
function checkDataHome({ home, repoRoot, fsImpl = fs }) {
  const exists = fsImpl.existsSync(home);
  let writable = false;
  let writeError = null;
  try {
    fsImpl.mkdirSync(home, { recursive: true });
    const probe = path.join(home, `.doctor-probe-${process.pid}`);
    fsImpl.writeFileSync(probe, 'ok');
    fsImpl.unlinkSync(probe);
    writable = true;
  } catch (err) {
    writeError = err.message;
  }

  if (!writable) {
    return check('data-root', LEVELS.FAIL, `${home}（写入失败：${writeError}）`,
      '换一个有权限的目录，或用 --home / HOMEHOST_HOME 指定；账本、会话、日志都写在这里。');
  }
  if (isInside(repoRoot, home)) {
    return check('data-root', LEVELS.WARN, `${home}（在代码目录 ${repoRoot} 内${exists ? '' : '，本次新建'}）`,
      '数据根不该和代码同生共死：重新 clone、切分支、清理工作区都会顺手带走账本。'
      + '把 HOMEHOST_HOME 指到仓库外（如 D:\\dsh-data），把现有数据挪过去后再用同一路径。');
  }
  return check('data-root', LEVELS.OK, `${home}${exists ? '' : '（本次新建）'}`);
}

/** 身份：有没有成员、本机是不是还挂着有效会话。 */
function checkIdentity({ home }) {
  let list;
  try {
    list = members.listMembers(home);
  } catch (err) {
    return check('identity', LEVELS.FAIL, `读不出成员表：${err.message}`,
      'members.json 可能损坏；确认数据根指向的是不是那本真账本。');
  }
  if (list.length === 0) {
    return check('identity', LEVELS.WARN, '还没有成员',
      '先建档并登录：node bin/homehost.js member add <name> --pin <pin>，再 member login <name> --pin <pin>。');
  }
  const session = members.loadSessionFile(home);
  const names = list.map((m) => m.name).join(', ');
  if (!session) {
    return check('identity', LEVELS.WARN, `${list.length} 个成员（${names}），本机没有有效会话`,
      '本机会话默认 12 小时过期，过期后一律报「没有登录会话」：重新 member login <name> --pin <pin> 即可。'
      + '要让周一至五的盘后定时提醒不因会话过期静默失败，登录时加 --ttl-hours 720（30 天上限，到期再登一次）。');
  }
  // 定时提醒靠的正是这个会话：只剩不到 2 天时提前警告，别等它某天悄悄跑不动。
  const leftMs = new Date(session.expiresAt).getTime() - Date.now();
  const leftHours = Math.round(leftMs / 3600000);
  if (leftMs < 48 * 3600000) {
    return check('identity', LEVELS.WARN,
      `${list.length} 个成员（${names}），当前登录 ${session.member}，会话只剩 ${leftHours} 小时（有效至 ${fmtLocal(session.expiresAt)}）`,
      '盘后提醒用的就是这个会话：续一次 member login <name> --pin <pin> --ttl-hours 720。');
  }
  return check('identity', LEVELS.OK, `${list.length} 个成员（${names}），当前登录 ${session.member}（有效至 ${fmtLocal(session.expiresAt)}，剩 ${leftHours} 小时）`);
}

/** 账本：每个成员记了多少天、多少条。空账本是最常见的"读错根"的表征。 */
function checkLedger({ home, fsImpl }) {
  let list;
  try {
    list = members.listMembers(home);
  } catch {
    return check('ledger', LEVELS.SKIP, '成员表不可读，跳过');
  }
  if (list.length === 0) return check('ledger', LEVELS.SKIP, '还没有成员，跳过');

  const rows = [];
  let totalEntries = 0;
  for (const m of list) {
    let dir;
    try {
      dir = tenant.resolveMemberPath(home, m.name, 'stock', 'ledger');
    } catch {
      rows.push(`${m.name}: 路径被拒`);
      continue;
    }
    if (!fsImpl.existsSync(dir)) {
      rows.push(`${m.name}: 0 天`);
      continue;
    }
    const files = fsImpl.readdirSync(dir).filter((f) => f.endsWith('.md'));
    let entries = 0;
    for (const f of files) entries += ledger.countEntries(fsImpl.readFileSync(path.join(dir, f), 'utf8'));
    totalEntries += entries;
    rows.push(`${m.name}: ${files.length} 天 / ${entries} 条`);
  }

  if (totalEntries === 0) {
    return check('ledger', LEVELS.WARN, `${rows.join('；')}（空账本）`,
      '如果这台机器上本该有记录，先确认数据根指向对不对（上面那行 data-root）；'
      + '确实是新账本就从 stock record 或 stock import 开始。');
  }
  return check('ledger', LEVELS.OK, rows.join('；'));
}

/** 时区：盘后提醒按本地 15:10 触发，机器在 UTC 就会错 8 小时。 */
function checkTimezone({ now }) {
  const offset = now.getTimezoneOffset();
  const text = `${fmtOffset(offset)}（本地时间 ${now.toISOString()} 对应的偏移）`;
  if (offset !== CHINA_OFFSET_MINUTES) {
    return check('timezone', LEVELS.WARN, text,
      '这套东西按 A 股收盘节奏走，提醒默认 15:10（+08:00）。把系统时区设成 Asia/Shanghai，'
      + '或在装提醒时显式给对时区（Linux 安装器会直接拦下非 +0800 的机器，可用 --allow-foreign-tz 放行）。');
  }
  return check('timezone', LEVELS.OK, text);
}

/** 行情源：交易日历取不取得到。取不到不是错误（离线可用），但要让人知道判断会降级。 */
async function checkCalendar({ home, deps }) {
  let member = null;
  try {
    const list = members.listMembers(home);
    const session = members.loadSessionFile(home);
    member = (session && session.member) || (list[0] && list[0].name) || null;
  } catch {
    return check('calendar', LEVELS.SKIP, '成员表不可读，跳过');
  }
  if (!member) return check('calendar', LEVELS.SKIP, '还没有成员，跳过');

  let t;
  try {
    t = tenant.loadTenant(home, member, 'stock');
  } catch {
    return check('calendar', LEVELS.SKIP, `${member} 还没有 stock 租户（先 app init stock），跳过`);
  }

  try {
    const { calendar, calendarError } = await report.loadCalendar(t, deps);
    if (calendarError) throw new Error(calendarError);
    return check('calendar', LEVELS.OK,
      `${calendar.provider} · 最新交易日 ${calendar.latest} · 窗口内 ${calendar.tradingDays.length} 个交易日`);
  } catch (err) {
    return check('calendar', LEVELS.WARN, `取不到交易日历：${err.message}`,
      '离线或断网时记账/回填仍可用，但 remind 会给出 calendar-unknown、不再判定逾期。'
      + '要恢复就把网络放开（HOMEHOST_OFFLINE 未设、公开行情可访问）。');
  }
}

/** 提醒：到点有没有东西在跑、跑的是不是这本账。Windows 看计划任务，其他看 crontab 标记行。 */
function runCmd(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 10000 }, (error, stdout) => {
      resolve({ ok: !error, stdout: stdout || '', error: error ? error.message : null });
    });
  });
}

/**
 * 从一条定时命令里读出 node 路径与数据根，用来判断"定时器跑的是不是这本账"。
 * Windows 计划任务和 Linux 安装器写的命令行形状不同（引号/`cd … &&`），但 `--home` 是同一套。
 * @param {string} cmdline 定时器里登记的命令行。
 * @returns {{nodePath: string|null, home: string|null, member: string|null}}
 */
function parseReminderCommand(cmdline) {
  const text = String(cmdline || '');
  // crontab 一行是 "分 时 日 月 周 cd … && node …"，只看 && 之后那段才不会把 "10" 当成可执行文件。
  const tail = text.includes('&&') ? text.slice(text.lastIndexOf('&&') + 2) : text;
  const nodeMatch = tail.match(/["']([^"']*node[^"']*)["']/i) || tail.match(/(\S*node\S*)/i);
  const homeMatch = text.match(/--home\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const memberMatch = text.match(/--member\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
  return {
    nodePath: nodeMatch ? nodeMatch[1] : null,
    home: homeMatch ? (homeMatch[1] || homeMatch[2] || homeMatch[3]) : null,
    member: memberMatch ? (memberMatch[1] || memberMatch[2] || memberMatch[3]) : null,
  };
}

function isTempPath(p, env, platform) {
  const lower = String(p || '').toLowerCase().replace(/\\/g, '/');
  if (TEMP_PREFIXES.some((prefix) => lower.startsWith(prefix))) return true;
  return platform === 'win32' && [env.TEMP, env.TMP].filter(Boolean)
    .some((t) => lower.startsWith(String(t).toLowerCase().replace(/\\/g, '/')));
}

/** 定时器与 CLI 是否指向同一本账、同一个 node —— 这是"提醒存在但从没生效"的常见根因。 */
function compareReminder(cmdline, { home, env, platform }) {
  const parsed = parseReminderCommand(cmdline);
  const problems = [];
  if (!parsed.home) {
    problems.push('命令里没写 --home：会回落到 HOMEHOST_HOME 或代码目录下的 ./data，可能与现在的账本不是同一本');
  } else if (path.resolve(parsed.home) !== path.resolve(home)) {
    problems.push(`命令写的是 --home ${parsed.home}，而当前数据根是 ${home}（提醒会写进另一本账）`);
  }
  if (parsed.nodePath && isTempPath(parsed.nodePath, env, platform)) {
    problems.push(`用的是临时目录里的 node（${parsed.nodePath}），被清理后会静默失败`);
  }
  return { parsed, problems };
}

async function checkReminder({ platform, home, env, deps }) {
  const cmd = deps.runCmd || runCmd;

  if (platform === 'win32') {
    const listing = await cmd('schtasks', ['/query', '/fo', 'csv']);
    if (!listing.ok) {
      return check('reminder', LEVELS.SKIP, `查不到计划任务（${listing.error || '命令失败'}）`, null);
    }
    const names = listing.stdout.split(/\r?\n/)
      .filter((l) => /HomeHost Stock Remind/i.test(l))
      .map((l) => {
        const m = l.match(/^"((?:[^"]|"")*)"/);
        return m ? m[1].replace(/""/g, '"') : null;
      })
      .filter(Boolean);
    if (names.length === 0) {
      return check('reminder', LEVELS.WARN, '没有找到盘后提醒的计划任务',
        '用 scripts 里的注册命令建一个（周一至周五 15:10，-DataHome 指向同一个数据根），'
        + '或自己用别的定时器跑 `homehost stock remind --log`。');
    }
    // 只有名字看不出它到底跑哪本账，把命令行取回来比一比。
    const detail = await cmd('schtasks', ['/query', '/tn', names[0], '/fo', 'list', '/v']);
    const runLine = (detail.stdout.match(/Task To Run:\s*([\s\S]*?)(?:\r?\n(?:Start In|Comment|Scheduled Task State):)/)
      || detail.stdout.match(/Task To Run:\s*(.+)/) || [])[1];
    if (!runLine) {
      return check('reminder', LEVELS.OK, `${names.length} 条计划任务（${names[0]}），读不到命令行，未比对数据根`);
    }
    const { problems } = compareReminder(runLine, { home, env, platform });
    const trimmed = runLine.replace(/\s+/g, ' ').trim();
    if (problems.length > 0) {
      return check('reminder', LEVELS.WARN, `${names.length} 条计划任务（${names[0]}）：${trimmed}`,
        `${problems.join('；')}。重新注册时把 -DataHome 与 --home 指到同一处。`);
    }
    return check('reminder', LEVELS.OK, `${names.length} 条计划任务，指向同一本账：${trimmed}`);
  }

  const r = await cmd('crontab', ['-l']);
  if (!r.ok) {
    return check('reminder', LEVELS.SKIP, '这台机器上没有 crontab（或读不到）',
      '要定时提醒就装 cron 后用 scripts/reminder-linux.sh 注册；不装也不影响记账。');
  }
  const lines = r.stdout.split(/\r?\n/).filter((l) => l.includes('# homehost-stock-remind:'));
  if (lines.length === 0) {
    return check('reminder', LEVELS.WARN, 'crontab 里没有 homehost 提醒行',
      '跑 scripts/reminder-linux.sh --member <name> --data-home <dir> 注册（幂等，重复装不会堆行）。');
  }
  if (lines.length > 1) {
    return check('reminder', LEVELS.WARN, `crontab 里有 ${lines.length} 条 homehost 提醒行（重复）`,
      '同一个成员只该有一条：先 --uninstall 再装一次。');
  }
  const { problems } = compareReminder(lines[0], { home, env, platform });
  if (problems.length > 0) {
    return check('reminder', LEVELS.WARN, `crontab 已注册：${lines[0].trim().slice(0, 90)}`, `${problems.join('；')}。`);
  }
  return check('reminder', LEVELS.OK, `crontab 已注册，指向同一本账：${lines[0].trim().slice(0, 90)}`);
}

/**
 * 跑全部检查。不抛异常：任何一项自己炸了都折成 fail/skip，doctor 的职责是把话说清楚。
 * @param {object} [opts]
 * @param {string} [opts.home] 数据根。
 * @returns {Promise<{ok: boolean, home: string, checks: object[], fails: string[], warns: string[]}>}
 */
async function collectChecks({
  home,
  env = process.env,
  now = new Date(),
  platform = process.platform,
  deps = {},
  repoRoot = REPO_ROOT,
  fsImpl = fs,
} = {}) {
  const checks = [];

  const guarded = async (id, fn) => {
    try {
      const c = await fn();
      if (c) checks.push(c);
    } catch (err) {
      checks.push(check(id, LEVELS.FAIL, `检查自己出错了：${err.message}`,
        '这是 doctor 的缺陷而不是环境的：把这段报错记下来。'));
    }
  };

  await guarded('node', () => checkNode({
    execPath: deps.execPath || process.execPath,
    version: deps.nodeVersion || process.version,
    platform,
    env,
  }));
  await guarded('data-root', () => checkDataHome({ home, repoRoot, fsImpl }));
  await guarded('identity', () => checkIdentity({ home }));
  await guarded('ledger', () => checkLedger({ home, fsImpl }));
  await guarded('timezone', () => checkTimezone({ now, platform }));
  await guarded('calendar', () => checkCalendar({ home, deps }));
  await guarded('reminder', () => checkReminder({ platform, home, env, deps }));

  const fails = checks.filter((c) => c.level === LEVELS.FAIL).map((c) => c.id);
  const warns = checks.filter((c) => c.level === LEVELS.WARN).map((c) => c.id);
  return { ok: fails.length === 0, home, checks, fails, warns };
}

function label(level) {
  return { ok: '[ok]  ', warn: '[warn]', fail: '[fail]', skip: '[skip]' }[level] || '[?]   ';
}

/** 人话输出：一行一项，非 ok 的下一行跟修法。 */
function render(checks, home) {
  const out = [`homehost doctor — 数据根 ${home}`, ''];
  for (const c of checks) {
    out.push(`${label(c.level)} ${c.id.padEnd(10)} ${c.detail}`);
    if (c.hint) out.push(`       → ${c.hint}`);
  }
  const fails = checks.filter((c) => c.level === LEVELS.FAIL).length;
  const warns = checks.filter((c) => c.level === LEVELS.WARN).length;
  out.push('');
  out.push(fails === 0 && warns === 0
    ? '结论：全部通过，可以正常记账与提醒。'
    : `结论：${fails} 项必须处理，${warns} 项建议处理。`);
  return out.join('\n');
}

/**
 * @returns {Promise<{code: number, output: string}>} code=1 表示有必须处理的项。
 */
async function runDoctor(opts = {}) {
  const result = await collectChecks(opts);
  const output = opts.json
    ? JSON.stringify({ app: 'homehost', command: 'doctor', ...result }, null, 2)
    : render(result.checks, result.home);
  return { code: result.fails.length > 0 ? 1 : 0, output, result };
}

module.exports = {
  LEVELS,
  REPO_ROOT,
  CHINA_OFFSET_MINUTES,
  TEMP_PREFIXES,
  fmtOffset,
  fmtLocal,
  isInside,
  isTempPath,
  checkNode,
  checkDataHome,
  checkIdentity,
  checkLedger,
  checkTimezone,
  checkCalendar,
  checkReminder,
  parseReminderCommand,
  compareReminder,
  collectChecks,
  render,
  runDoctor,
};

'use strict';

const path = require('node:path');
const members = require('./members');
const tenant = require('./tenant');
const policy = require('./policy');
const stockApp = require('./apps/stock');

const APPS = { stock: stockApp };

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) args.flags[a.slice(2, eq)] = a.slice(eq + 1);
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) args.flags[a.slice(2)] = argv[++i];
      else args.flags[a.slice(2)] = true;
    } else args._.push(a);
  }
  return args;
}

function help() {
  return [
    'homehost — DSH home host CLI (member x app tenants)',
    '',
    'Usage:',
    '  homehost doctor [--json]                      # 环境自检：node / 数据根 / 身份 / 账本 / 时区 / 日历 / 提醒',
    '  homehost member add <name> --pin <pin>',
    '  homehost member list',
    '  homehost member login <name> --pin <pin> [--ttl-hours <1-720>]  # 默认 12h；定时任务用 720（30 天）',
    '  homehost member logout [--token <t>]          # default: drop the current machine session',
    '  homehost member passwd <name> --old <pin> --new <pin>  # 改 PIN；旧会话全部失效',
    '  homehost member whoami [--token <t>] [--member <name>]',
    '  homehost member remove <name> [--purge]       # default: archive data to .removed/',
    '  homehost app list|init <app>',
    '  homehost app upgrade <app> [--confirm]        # add newly declared capabilities to tenant.json',
    '  homehost stock record --target <t> --expectation <e> --invalidation <i>',
    '                        --confidence <1-5> --verify-at <YYYY-MM-DD> [--setup <类型>] [--id <exp-id>] [--date <d>]',
    '                        [--action <买入|加仓|减仓|清仓|不动|观察>] [--why <一句话：为什么是这只>]',
    '                        [--hold <短线|长线|底仓做T>]  # 这笔仓怎么处理，决定跌了怎么办',
    '  homehost stock record --draft <json>',
    '                        # 类型: 趋势跟随 | 事件驱动 | 超跌反弹 | 板块轮动 | 逆势防守（省略记「未标注」）',
    '  homehost stock position [--symbol <6位> --hold <短线|长线|底仓做T|none> [--note <一句话>] [--days <交易日>] [--waive-stop]]',
    '                        # 登记这一仓怎么处理（决定止损线算不算）；不带参数列出已登记',
    '                        # --days 给这仓单独的时限（如 ETF 只给 3 个交易日）；--waive-stop 声明不止损、等解套',
    '  homehost stock fills --from <file.csv|json> [--date <d>] [--confirm]',
    '                        # 登记实际成交；默认干跑。0 价/0 量的重复行自动丢弃',
    '  homehost stock review [--date <d>] [--save]',
    '                        # 计划 vs 成交：计划内执行 / 计划内未执行 / 临时单 / 不动观察 / 日内T',
    '  homehost stock verify [--date <d>] [--id <exp-id>]   # build backfill draft',
    '  homehost stock verify --confirm --id <exp-id> --result <命中|部分命中|未命中|未验证>',
    '                        --attribution <环境误判|板块节奏错|个股事件|执行纪律|纯随机噪声>',
    '                        [--note <text>] [--date <d>]',
    '  homehost stock report [--date <d>] [--save]  # 自然周报，含「计划 vs 临时单」执行质量一节',
    '  homehost stock month [--date <d>] [--save]   # natural-month report by setup type',
    '  homehost stock import --from <file.json|csv> [--resolve <file.json>] [--date <d>]',
    '                        # 单向导入 dsh-stock-panel 次日预期清单；默认干跑，--confirm 才落盘',
    '  homehost stock remind [--date <d>] [--log]   # 工作日盘后提醒（只判断，不生成预期）',
    '',
    'Identity: every command acts as the logged-in member (see `member login`) or as',
    '          `--member <name> --pin <pin>` given inline. `--member` alone is not a credential.',
    '',
    'Options: --home <dir>  data root (default: $HOMEHOST_HOME or ./data)',
    '         --member <name>  assert/verify the acting member; requires a session or --pin',
  ].join('\n');
}

async function run(argv, options = {}) {
  const { _: pos, flags } = parseArgs(argv);
  const home = tenant.resolveHome({ home: flags.home });
  const [group, sub, ...rest] = pos;

  if (!group || group === 'help' || group === '--help' || group === '-h') {
    return { code: 0, output: help() };
  }

  // doctor 不需要登录：它要在"登不上 / 读不到账本"的时候也能跑。
  if (group === 'doctor') {
    const { runDoctor } = require('./doctor');
    const result = await runDoctor({ home, json: flags.json === true, deps: options.deps || {} });
    return { code: result.code, output: result.output };
  }

  if (group === 'member') {
    if (sub === 'list') return { code: 0, output: JSON.stringify(members.listMembers(home), null, 2) };
    if (sub === 'add') {
      const name = rest[0];
      if (!name || !flags.pin) throw new Error('usage: member add <name> --pin <pin>');
      // 首次建档（注册表为空）允许无会话；之后新增成员要现有成员身份，避免孤儿档案被随手塞进来
      if (members.listMembers(home).length > 0) {
        members.resolveMember(home, { token: flags.token, member: flags.member, pin: flags.pin });
      }
      return { code: 0, output: JSON.stringify(members.addMember(home, name, flags.pin)) };
    }
    if (sub === 'remove') {
      const name = rest[0];
      if (!name) throw new Error('usage: member remove <name> [--purge]');
      // 移除是不可逆的撤权动作：必须以被移除成员本人身份执行（忘 PIN 只能手工改 members.json）
      const current = members.resolveMember(home, { token: flags.token, member: flags.member, pin: flags.pin });
      if (current !== name) {
        throw new Error(
          `member remove must run as the member being removed: current login is ${current} ` +
            `(run: homehost member login ${name} --pin <pin>)`,
        );
      }
      return { code: 0, output: JSON.stringify(members.removeMember(home, name, { purge: flags.purge === true })) };
    }
    if (sub === 'login') {
      const name = rest[0] || flags.member;
      if (!name || !flags.pin) throw new Error('usage: member login <name> --pin <pin> [--ttl-hours <1-720>]');
      // 定时任务每天自己跑，没人会记得天天重新登录：允许换一个更长的会话，
      // 但给上限（720 小时 = 30 天），避免出现「永远不会过期」的凭据。
      let ttlHours = null;
      if (flags['ttl-hours'] !== undefined) {
        ttlHours = Number(flags['ttl-hours']);
        if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 720) {
          throw new Error(`会话时长要是 1~720 小时之间的整数，收到「${flags['ttl-hours']}」`);
        }
      }
      const s = members.login(home, name, flags.pin, ttlHours ? ttlHours * 3600 * 1000 : undefined);
      return { code: 0, output: JSON.stringify(s) };
    }
    if (sub === 'passwd') {
      // 旧 PIN 就是凭据：不需要会话（正是"会话已过期/怀疑泄露"时要用它）。
      const name = rest[0] || flags.member;
      if (!name || !flags.old || !flags.new) throw new Error('usage: member passwd <name> --old <pin> --new <pin>');
      return { code: 0, output: JSON.stringify(members.changePin(home, { name, oldPin: flags.old, newPin: flags.new })) };
    }
    if (sub === 'logout') {      return { code: 0, output: JSON.stringify(members.logout(home, flags.token)) };
    }
    if (sub === 'whoami') {
      const m = members.resolveMember(home, { token: flags.token, member: flags.member, pin: flags.pin });
      return { code: 0, output: m };
    }
    throw new Error(`unknown member command "${sub || ''}"\n${help()}`);
  }

  if (group === 'app') {
    if (sub === 'list') {
      const m = members.resolveMember(home, { token: flags.token, member: flags.member, pin: flags.pin });
      return { code: 0, output: JSON.stringify(tenant.listApps(home, m)) };
    }
    if (sub === 'init') {
      const appName = rest[0];
      if (!appName) throw new Error('usage: app init <app>');
      const m = members.resolveMember(home, { token: flags.token, member: flags.member, pin: flags.pin });
      const def = APPS[appName];
      if (!def) throw new Error(`unknown app "${appName}"`);
      const manifest = tenant.initTenant(home, m, appName, def.manifest);
      return { code: 0, output: JSON.stringify({ member: m, app: appName, manifest }) };
    }
    if (sub === 'upgrade') {
      const appName = rest[0];
      if (!appName) throw new Error('usage: app upgrade <app> [--confirm]');
      const m = members.resolveMember(home, { token: flags.token, member: flags.member, pin: flags.pin });
      const def = APPS[appName];
      if (!def) throw new Error(`unknown app "${appName}"`);
      const result = tenant.upgradeTenant(home, m, appName, def.manifest, { confirm: flags.confirm === true });
      return { code: 0, output: JSON.stringify({ member: m, app: appName, ...result }) };
    }
    throw new Error(`unknown app command "${sub || ''}"\n${help()}`);
  }

  if (group === 'stock') {
    const m = members.resolveMember(home, { token: flags.token, member: flags.member, pin: flags.pin });
    const t = tenant.loadTenant(home, m, 'stock');
    if (!sub) throw new Error(`usage: homehost stock record|verify|report|month|import|remind|fills|review\n${help()}`);
    policy.assertCommand(t, sub);
    const result = await stockApp.run({ command: sub, member: m, home, tenant: t, flags, rest, deps: options.deps || {} });
    return { code: 0, output: JSON.stringify(result) };
  }

  throw new Error(`unknown command "${group}"\n${help()}`);
}

module.exports = { run, parseArgs, help, resolveHome: tenant.resolveHome };

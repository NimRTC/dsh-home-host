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
    '  homehost member list|add|remove|login|logout|whoami [--member <name>] [--pin <pin>] [--token <t>]',
    '  homehost app list|init <app> [--member <name>]',
    '  homehost stock record --member <name> --target <t> --expectation <e> --invalidation <i>',
    '                        --confidence <1-5> --verify-at <YYYY-MM-DD> [--id <exp-id>] [--date <d>]',
    '  homehost stock record --member <name> --draft <json>',
    '  homehost stock verify [--member <name>] [--date <d>] [--id <exp-id>]   # build backfill draft',
    '  homehost stock verify --confirm --id <exp-id> --result <命中|部分命中|未命中|未验证>',
    '                        --attribution <环境误判|板块节奏错|个股事件|执行纪律|纯随机噪声>',
    '                        [--note <text>] [--date <d>]',
    '  homehost stock report [--member <name>] [--date <d>] [--save]  # natural-week report',
    '',
    'Options: --home <dir>  data root (default: $HOMEHOST_HOME or ./data)',
    '         --member <name>  current member (or use a login session token)',
  ].join('\n');
}

async function run(argv) {
  const { _: pos, flags } = parseArgs(argv);
  const home = tenant.resolveHome({ home: flags.home });
  const [group, sub, ...rest] = pos;

  if (!group || group === 'help' || group === '--help' || group === '-h') {
    return { code: 0, output: help() };
  }

  if (group === 'member') {
    if (sub === 'list') return { code: 0, output: JSON.stringify(members.listMembers(home), null, 2) };
    if (sub === 'add') {
      const name = rest[0] || flags.member;
      if (!name || !flags.pin) throw new Error('usage: member add <name> --pin <pin>');
      return { code: 0, output: JSON.stringify(members.addMember(home, name, flags.pin)) };
    }
    if (sub === 'remove') {
      const name = rest[0] || flags.member;
      if (!name) throw new Error('usage: member remove <name>');
      return { code: 0, output: JSON.stringify(members.removeMember(home, name)) };
    }
    if (sub === 'login') {
      const name = rest[0] || flags.member;
      if (!name || !flags.pin) throw new Error('usage: member login <name> --pin <pin>');
      const s = members.login(home, name, flags.pin);
      return { code: 0, output: JSON.stringify(s) };
    }
    if (sub === 'logout') {
      if (!flags.token) throw new Error('usage: member logout --token <t>');
      return { code: 0, output: JSON.stringify(members.logout(home, flags.token)) };
    }
    if (sub === 'whoami') {
      const m = members.resolveMember(home, { token: flags.token, member: flags.member });
      return { code: 0, output: m };
    }
    throw new Error(`unknown member command "${sub || ''}"\n${help()}`);
  }

  if (group === 'app') {
    if (sub === 'list') {
      const m = members.resolveMember(home, { token: flags.token, member: flags.member });
      return { code: 0, output: JSON.stringify(tenant.listApps(home, m)) };
    }
    if (sub === 'init') {
      const appName = rest[0];
      if (!appName) throw new Error('usage: app init <app> --member <name>');
      const m = members.resolveMember(home, { token: flags.token, member: flags.member });
      const def = APPS[appName];
      if (!def) throw new Error(`unknown app "${appName}"`);
      const manifest = tenant.initTenant(home, m, appName, def.manifest);
      return { code: 0, output: JSON.stringify({ member: m, app: appName, manifest }) };
    }
    throw new Error(`unknown app command "${sub || ''}"\n${help()}`);
  }

  if (group === 'stock') {
    const m = members.resolveMember(home, { token: flags.token, member: flags.member });
    const t = tenant.loadTenant(home, m, 'stock');
    if (!sub) throw new Error(`usage: homehost stock record|verify|report\n${help()}`);
    policy.assertCommand(t, sub);
    const result = await stockApp.run({ command: sub, member: m, home, tenant: t, flags, rest });
    return { code: 0, output: JSON.stringify(result) };
  }

  throw new Error(`unknown command "${group}"\n${help()}`);
}

module.exports = { run, parseArgs, help, resolveHome: tenant.resolveHome };

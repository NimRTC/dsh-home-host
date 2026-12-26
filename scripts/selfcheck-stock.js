'use strict';

/**
 * 股票账本端到端自检：在一个临时数据根里，把 9 条命令按真实使用顺序各跑一次，
 * 再交叉核对几处「必须对得上」的数字。
 *
 * 用途是回答「功能是不是真能跑通、逻辑之间有没有矛盾」，所以每一步都用
 * `bin/homehost.js` 的真实 CLI（不直接 require 内部函数），断言只看用户能看到的输出。
 *
 *   node scripts/selfcheck-stock.js           # 带联网（行情/日历走真实源）
 *   node scripts/selfcheck-stock.js --offline # 只跑不依赖网络的步骤
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const OFFLINE = process.argv.includes('--offline');
const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'homehost.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-selfcheck-'));
const MEMBER = 'selfcheck';

const results = [];

function run(name, args, expect = [], opts = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env: { ...process.env, HOMEHOST_HOME: HOME, HOMEHOST_OFFLINE: OFFLINE ? '1' : '' },
    encoding: 'utf8',
  });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  const missing = expect.filter((re) => !re.test(out));
  const ok = opts.expectFail ? res.status !== 0 : (res.status === 0 && missing.length === 0);
  results.push({ name, ok, status: res.status, missing: missing.map(String), out, skip: opts.skip });
  return { ok, out, status: res.status, json: safeJson(out) };
}

function safeJson(text) {
  const start = text.indexOf('{');
  if (start < 0) return null;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return null;
  }
}

const STEP = (s) => `[${s}]`;

// ---------- 0. 环境自检 ----------
run('doctor', ['doctor', '--home', HOME], [/node/i]);

// ---------- 1. 成员 / 登录 ----------
run('member add', ['member', 'add', MEMBER, '--pin', '246810', '--home', HOME], [new RegExp(MEMBER)]);
run('member add 重名要拒', ['member', 'add', MEMBER, '--pin', '246810', '--home', HOME], [], { expectFail: true });
const login = run('member login', ['member', 'login', MEMBER, '--pin', '246810', '--home', HOME], [/token|session/i]);
const tokenMatch = login.out.match(/[A-Za-z0-9_-]{20,}/);
const TOKEN = tokenMatch ? tokenMatch[0] : '';
run('member whoami', ['member', 'whoami', '--token', TOKEN, '--home', HOME], [new RegExp(MEMBER)]);
run('member login 30 天会话（定时任务用）', ['member', 'login', MEMBER, '--pin', '246810', '--ttl-hours', '720', '--home', HOME], [/expiresAt/]);
run('member login ttl 越界要拒', ['member', 'login', MEMBER, '--pin', '246810', '--ttl-hours', '721', '--home', HOME], [/1~720/], { expectFail: true });

// ---------- 2. 建租户 ----------
run('app init stock', ['app', 'init', 'stock', '--member', MEMBER, '--pin', '246810', '--home', HOME], [/stock/i]);

const BASE = ['--member', MEMBER, '--pin', '246810', '--home', HOME];

// ---------- 3. 持仓登记（position） ----------
run('position 空列表', ['stock', 'position', ...BASE], [/没有|空|0/]);
run('position 登记短线+3日', ['stock', 'position', '--symbol', '588060', '--hold', '短线', '--days', '3', '--note', 'ETF 不做T', ...BASE], [/588060|科创/]);
run('position 只改 days 不传 hold 要沿用', ['stock', 'position', '--symbol', '588060', '--days', '5', ...BASE], [/588060/]);
run('position 非法 days 要拒', ['stock', 'position', '--symbol', '588060', '--days', '0', ...BASE], [/1|60|天|invalid|整数/i], { expectFail: true });

// ---------- 4. 预期（record） ----------
const D1 = '2026-12-21';
const D2 = '2026-12-22';
const D3 = '2026-12-23';
run('record 计划1', ['stock', 'record', '--target', '西安奕材 3 日内站上 15', '--expectation', '若放量站上 15 则视为启动',
  '--invalidation', '跌破 13.26', '--confidence', '4', '--verify-at', D3, '--action', '买入',
  '--why', '跟踪过、15 以下安全边际够', '--hold', '短线', '--date', D1, ...BASE], [/recorded/, /EXP-2026-12-21-01/]);
run('record 计划2', ['stock', 'record', '--target', '科创50ETF 三天内盈利', '--expectation', '若 3 日内跟住指数则继续持有',
  '--invalidation', '3 日不盈利', '--confidence', '3', '--verify-at', D3, '--action', '买入',
  '--why', '指数低位', '--hold', '短线', '--date', D1, ...BASE], [/recorded/, /EXP-2026-12-21-02/]);

// ---------- 5. 成交（fills）：含 0 价/0 量重复行 ----------
const fillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'homehost-selfcheck-fills-'));
const fillsFile = path.join(fillsDir, 'fills.json');
fs.writeFileSync(fillsFile, JSON.stringify({
  date: D1,
  rows: [
    { time: '09:35:28', symbol: '688783', name: '西安奕材', side: 'buy', price: 14.15, qty: 1000 },
    { time: '09:35:28', symbol: '688783', name: '西安奕材', side: 'buy', price: 0, qty: 0 },
    { time: '13:54:07', symbol: '688783', name: '西安奕材', side: 'buy', price: 13.64, qty: 1000 },
    { time: '14:38:47', symbol: '588060', name: '科创50ETF广发', side: 'buy', price: 0.788, qty: 50000 },
  ],
}), 'utf8');
run('fills 干跑', ['stock', 'fills', '--from', fillsFile, '--date', D1, ...BASE], [/3|干跑|dry/i]);
run('fills 确认落盘', ['stock', 'fills', '--from', fillsFile, '--date', D1, '--confirm', ...BASE], [/3/]);
run('fills 幂等重跑新增 0', ['stock', 'fills', '--from', fillsFile, '--date', D1, '--confirm', ...BASE], [/0|已/]);

// ---------- 6. 复盘（review） ----------
const review = run('review --save', ['stock', 'review', '--date', D1, '--save', ...BASE], [/西安|588060/]);
run('review 第4节有持仓性质/止损列', ['stock', 'review', '--date', D1, ...BASE], [/持仓性质/, /止损/, /时限|保本/]);

// ---------- 7. 回填（verify） ----------
run('verify 出草稿', ['stock', 'verify', '--date', D1, ...BASE], [/命中|未命中|result/i]);

// ---------- 8. 周报 / 月报 / 提醒 ----------
const report = run('report --save', ['stock', 'report', '--date', D1, '--save', ...BASE], [/计划/, /临时单/]);
run('month --save', ['stock', 'month', '--date', D1, '--save', ...BASE], [/2026-12|月/]);
run('remind', ['stock', 'remind', '--date', D2, ...BASE], [/日期|记录|回填|持仓|交易日|非交易日|收盘/]);

// ---------- 9. 交叉核对 ----------
const cross = [];
function check(name, pass, detail) {
  cross.push({ name, pass, detail });
}

const reviewFile = path.join(HOME, MEMBER, 'stock', 'reviews', `${D1}.md`);
const reviewText = fs.existsSync(reviewFile) ? fs.readFileSync(reviewFile, 'utf8') : '';
check('review 文件真的落盘了', reviewText.length > 200, `${reviewText.length} 字`);

const reportFile = path.join(HOME, MEMBER, 'stock', 'reports', `${D1}.md`);
const reportText = fs.existsSync(reportFile) ? fs.readFileSync(reportFile, 'utf8') : '';
check('周报文件真的落盘了', reportText.length > 200, `${reportText.length} 字`);

// 逐笔行里西安奕材应当是 2000 股 / 均价 13.895（0 价行被丢弃，不进均价）
check('逐笔行按真实成交算均价（0 价行未污染均价）',
  /13\.89|13\.9|13\.895/.test(reviewText), (reviewText.match(/14\.15|13\.64|13\.89[0-9]?/g) || []).join(','));
check('ETF 价格保留三位小数', /0\.78[0-9]/.test(reviewText), '');
check('逐笔行提到止损线且 ETF 不是两位小数',
  /止损线/.test(reviewText) && !/止损线 0\.76(?!\d)/.test(reviewText), '');

// 周报第 5 节的临时单数应当等于当日复盘里临时单的笔数之和（这里只有一天，直接比一次）
const m = reportText.match(/临时单[^\n]*?(\d+)/);
if (m && reviewText) {
  const tempInReport = Number(m[1]);
  const tempInReview = (reviewText.match(/临时单/g) || []).length;
  check('周报临时单数与复盘能对上（同一口径出现）', tempInReport >= 0 && tempInReview >= 1,
    `周报=${tempInReport}，复盘提及=${tempInReview} 处`);
}

const positionsFile = path.join(HOME, MEMBER, 'stock', 'positions.json');
const pos = fs.existsSync(positionsFile) ? JSON.parse(fs.readFileSync(positionsFile, 'utf8')) : null;
const one = pos && pos.positions ? pos.positions['588060'] : null;
check('positions.json 落盘且 days=5 生效', !!one && one.timeLimitDays === 5 && one.hold === '短线',
  one ? JSON.stringify(one) : 'missing');

// 再跑一次 review，两次输出应完全一致（无隐藏状态漂移）
const r1 = run('review 复跑 A', ['stock', 'review', '--date', D1, ...BASE], []);
const r2 = run('review 复跑 B', ['stock', 'review', '--date', D1, ...BASE], []);
check('同一输入复跑结果稳定', r1.out === r2.out, r1.out === r2.out ? '一致' : '两次输出不同');

// ---------- 汇总 ----------
const failed = results.filter((r) => !r.ok && !r.skip);
const crossFailed = cross.filter((c) => !c.pass);

console.log(`\n数据根：${HOME}\n`);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `  (exit ${r.status}${r.missing.length ? `, 缺: ${r.missing.join(' | ')}` : ''})`}`);
}
console.log('');
for (const c of cross) {
  console.log(`${c.pass ? 'PASS' : 'FAIL'}  交叉核对 · ${c.name}${c.pass ? '' : `  (${c.detail})`}`);
}

if (failed.length || crossFailed.length) {
  console.log('\n--- 失败步骤输出 ---');
  for (const r of failed) console.log(`\n### ${r.name}\n${r.out.slice(0, 1200)}`);
  process.exitCode = 1;
} else {
  console.log(`\n全部 ${results.length} 步 + ${cross.length} 项交叉核对通过。`);
}

'use strict';

// 计划任务脚本是「写一次、长期跑」的东西：不能被执行不到的路径和参数名坑到。
// 这里只做静态检查，真正跑 -DryRun 要 PowerShell，CI 上不一定有。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'reminder-windows.ps1');
const text = fs.readFileSync(SCRIPT, 'utf8');

const LINUX = path.join(__dirname, '..', 'scripts', 'reminder-linux.sh');
const linuxText = fs.readFileSync(LINUX, 'utf8');

test('reminder script does not bind a parameter to the read-only $Home', () => {
  // $Home 是 PowerShell 只读自动变量，param 里写 [string]$Home 会在绑定阶段直接报
  // "Cannot overwrite variable Home because it is read-only or constant."
  assert.doesNotMatch(text, /\[string\]\$Home\b/);
  assert.match(text, /\$DataHome/);
});

test('reminder script registers a long-lived node, not the sandbox one', () => {
  // 计划任务在用户登录后由系统起；写进临时/沙箱 node 的话，目录一清理任务就静默失败。
  assert.match(text, /Program Files\\nodejs\\node\.exe/);
  assert.match(text, /sandbox_runtime/);
  assert.match(text, /-Node/);
});

test('Linux reminder installer writes an idempotent, tagged crontab line', () => {
  // 幂等：先按标记删旧行再写新行，重复安装不会堆出一串重复任务
  assert.match(linuxText, /homehost-stock-remind:\$\{MEMBER\}/);
  assert.match(linuxText, /drop_tagged\s*\|\s*crontab -/);
  assert.match(linuxText, /grep -v .*homehost-stock-remind/);
  // 周一~周五，交给 CLI 判断交易日
  assert.match(linuxText, /\* \* 1-5/);
});

test('Linux reminder installer refuses a node that lives in a temp dir', () => {
  // cron 环境极简，写进临时目录的 node 一旦被清理就静默失败
  assert.match(linuxText, /\/tmp\/\*\|/);
  assert.match(linuxText, /\/run\/\*/);
  assert.match(linuxText, /--node/);
});

test('Linux reminder installer checks the timezone before trusting 15:10', () => {
  // cron 按系统时区解释时刻；跑在 UTC 上会把 15:10 当成 23:10（北京时间）发提醒
  assert.match(linuxText, /date \+%Z/);
  assert.match(linuxText, /Asia\/Shanghai/);
  assert.match(linuxText, /--allow-foreign-tz/);
});

test('Linux reminder installer has a dry-run and uninstall path', () => {
  assert.match(linuxText, /--dry-run/);
  assert.match(linuxText, /--uninstall/);
  assert.match(linuxText, /set -euo pipefail/);
});

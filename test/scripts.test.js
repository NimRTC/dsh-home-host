'use strict';

// 计划任务脚本是「写一次、长期跑」的东西：不能被执行不到的路径和参数名坑到。
// 这里只做静态检查，真正跑 -DryRun 要 PowerShell，CI 上不一定有。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'reminder-windows.ps1');
const text = fs.readFileSync(SCRIPT, 'utf8');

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

#!/usr/bin/env node
'use strict';

const { run } = require('../src/cli');

run(process.argv.slice(2))
  .then(({ code, output }) => {
    if (output) process.stdout.write(`${output}\n`);
    // 非 0 退出码是契约的一部分（doctor 有 fail 项时返回 1），不能吞掉。
    if (code) process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`error: ${err.message}\n`);
    process.exitCode = 1;
  });

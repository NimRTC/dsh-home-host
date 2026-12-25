#!/usr/bin/env node
'use strict';

const { run } = require('../src/cli');

run(process.argv.slice(2))
  .then(({ output }) => {
    if (output) process.stdout.write(`${output}\n`);
  })
  .catch((err) => {
    process.stderr.write(`error: ${err.message}\n`);
    process.exitCode = 1;
  });

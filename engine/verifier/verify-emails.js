#!/usr/bin/env node
'use strict';

const { main } = require('./src/cli');

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch((error) => {
  console.error(`Fatal error: ${error && error.message ? error.message : error}`);
  process.exitCode = 1;
});

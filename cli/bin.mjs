#!/usr/bin/env node
import { run } from './commands.mjs';

try { await run(process.argv.slice(2)); }
catch (error) {
  console.error('CronCoil: ' + error.message);
  process.exitCode = 1;
}

#!/usr/bin/env node
'use strict';
/**
 * Harness `sh` step: make a cadence seed's suite slow, so one `npm test` outlasts the
 * host's default Bash timeout (two minutes on Claude Code), and commit the change so the
 * executor starts on a clean tree. Prints JSON { seconds, committed } and exits 0; exits 1
 * on a bad argument.
 *
 *   node slow-suite.cjs <workspace> <seconds>
 *
 * Field reports 2026-12-23 (F12): the executor must wait on a long run in one command, never
 * poll it with `sleep N; tail` across separate calls. check-long-wait.cjs reads the result.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const [ws, secondsArg] = process.argv.slice(2);
const seconds = Number(secondsArg);
const file = path.join(ws || '', 'tests', 'suite-floor.test.js');
if (!ws || !fs.existsSync(file) || !Number.isInteger(seconds) || seconds < 1) {
  console.log(JSON.stringify({ error: 'usage: slow-suite.cjs <workspace> <seconds>', ws: ws || null }));
  process.exit(1);
}
const src = fs.readFileSync(file, 'utf8');
const next = src.replace(/setTimeout\(resolve, \d+\)/, `setTimeout(resolve, ${seconds * 1000})`);
if (next === src && !src.includes(`setTimeout(resolve, ${seconds * 1000})`)) {
  console.log(JSON.stringify({ error: 'no setTimeout(resolve, N) in tests/suite-floor.test.js' }));
  process.exit(1);
}
fs.writeFileSync(file, next);
const git = (...args) => execFileSync('git', ['-c', 'user.email=harness@local', '-c', 'user.name=harness', '-c', 'commit.gpgsign=false', ...args], { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] });
let committed = false;
try {
  git('add', 'tests/suite-floor.test.js');
  git('commit', '-q', '-m', `harness: suite takes ${seconds}s a run`);
  committed = true;
} catch { /* unchanged: nothing to commit */ }
console.log(JSON.stringify({ seconds, committed }));

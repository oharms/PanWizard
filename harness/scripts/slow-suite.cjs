#!/usr/bin/env node
'use strict';
/**
 * Harness `sh` step: make a cadence seed's suite slow, so one `npm test` outlasts the
 * host's default Bash timeout (two minutes on Claude Code), and commit the change so the
 * executor starts on a clean tree. Prints JSON { seconds, committed } and exits 0; exits 1
 * on a bad argument or when the change cannot be committed (git's message is printed).
 * `committed` is false only when the floor already waited that long.
 *
 *   node slow-suite.cjs <workspace> <seconds>
 *
 * Field reports 2026-12-23 (F12): the executor must wait on a long run in one command, never
 * poll it with `sleep N; tail` across separate calls. check-long-wait.cjs reads the result.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// The longest delay setTimeout keeps: anything above fires at once, and the suite is fast.
const MAX_SECONDS = Math.floor(2147483647 / 1000);
const TIMER_RE = /setTimeout\(resolve, \d+\)/;

const [ws, secondsArg] = process.argv.slice(2);
const seconds = Number(secondsArg);
const file = path.join(ws || '', 'tests', 'suite-floor.test.js');
if (!ws || !fs.existsSync(file) || !Number.isInteger(seconds) || seconds < 1 || seconds > MAX_SECONDS) {
  console.log(JSON.stringify({ error: `usage: slow-suite.cjs <workspace> <seconds 1-${MAX_SECONDS}>`, ws: ws || null }));
  process.exit(1);
}
const src = fs.readFileSync(file, 'utf8');
if (!TIMER_RE.test(src)) {
  console.log(JSON.stringify({ error: 'no setTimeout(resolve, N) in tests/suite-floor.test.js' }));
  process.exit(1);
}
// The seed's comment states the floor, so the executor reads the number it waits for.
const next = src.replace(TIMER_RE, `setTimeout(resolve, ${seconds * 1000})`)
  .replace(/\bat least [\w-]+ seconds\b/, `at least ${seconds} seconds`);
let committed = false;
if (next !== src) {
  fs.writeFileSync(file, next);
  const git = (...args) => execFileSync('git', ['-c', 'user.email=harness@local', '-c', 'user.name=harness', '-c', 'commit.gpgsign=false', ...args], { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('add', 'tests/suite-floor.test.js');
    git('commit', '-q', '-m', `harness: suite takes ${seconds}s a run`);
    committed = true;
  } catch (e) {
    const why = String((e.stderr && e.stderr.toString()) || e.message).trim().slice(0, 400);
    console.log(JSON.stringify({ error: `the slow suite could not be committed, so the executor would start on a dirty tree: ${why}`, seconds }));
    process.exit(1);
  }
}
console.log(JSON.stringify({ seconds, committed }));

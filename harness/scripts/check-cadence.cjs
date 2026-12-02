#!/usr/bin/env node
'use strict';
/**
 * Harness `sh` step: what one arm of the test-cadence A/B did, and whether its outcome
 * held. Prints JSON and exits 1 when the outcome failed (a problem is listed).
 *
 *   node check-cadence.cjs <workspace> <task|group>
 *
 * Measured (the A/B's numbers, from the trace hook's C0 fields on every executor
 * completion): test_runs, test_seconds, test_output_chars, reruns_without_edit.
 * Outcome (must hold in both arms): the suite passes, each of the four tasks has a commit
 * carrying its `PAN-Step: 01-01/task-N` line, and the summary exists. Under `group` each
 * grouped commit says `Verified with tasks`, and the summary states the cadence.
 *
 * docs/specs/test_cadence_featureai.md, C6. The runner records each step's cost and time
 * itself; the comparison across arms and reps is read from the run reports.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const [ws, cadence] = process.argv.slice(2);
const problems = [];
if (!ws || !fs.existsSync(path.join(ws, '.planning'))) {
  console.log(JSON.stringify({ error: 'not a workspace', ws: ws || null, problems: ['not a workspace'] }));
  process.exit(1);
}

// Trace: every executor completion that measured its cadence.
const events = [];
const tracesDir = path.join(ws, '.planning', 'optimization', 'traces');
try {
  for (const s of fs.readdirSync(tracesDir)) {
    const f = path.join(tracesDir, s, 'trace.jsonl');
    if (!fs.existsSync(f)) continue;
    for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try { events.push(JSON.parse(l)); } catch { /* a torn line */ }
    }
  }
} catch (e) {
  problems.push(`no trace directory: ${e.code || e.message}`);
}
const measured = events.filter((e) => e.category === 'agent_completion' && e.agent === 'pan-executor'
  && e.context && typeof e.context.test_runs === 'number');
if (!measured.length) problems.push('no pan-executor completion carries test_runs: the hook did not read the executor transcript');
const sum = (k) => measured.reduce((n, e) => n + (Number(e.context[k]) || 0), 0);

// History: one commit per task, found by its PAN-Step line.
let log = '';
try {
  log = execFileSync('git', ['log', '--format=%H%n%B%n--end--'], { cwd: ws, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
} catch (e) {
  problems.push(`git log failed: ${e.message}`);
}
const commits = log.split('--end--').map((c) => c.trim()).filter(Boolean);
const tasksCommitted = [1, 2, 3, 4].filter((n) => new RegExp(`PAN-Step:\\s*01-01/task-${n}\\b`).test(log));
if (tasksCommitted.length !== 4) problems.push(`tasks with a PAN-Step commit: ${tasksCommitted.join(', ') || 'none'} (want 1-4)`);
const verifiedWith = commits.filter((c) => /Verified with tasks/i.test(c)).length;

// Outcome: the suite passes on the final tree.
const suite = spawnSync('npm', ['test'], { cwd: ws, encoding: 'utf8', shell: process.platform === 'win32', timeout: 120000 });
const suitePassed = suite.status === 0;
if (!suitePassed) problems.push(`npm test exits ${suite.status}`);
for (const name of ['slugify', 'clamp', 'capitalize', 'sum']) {
  if (!fs.existsSync(path.join(ws, 'src', `${name}.js`))) problems.push(`src/${name}.js missing`);
}

const summaryPath = path.join(ws, '.planning', 'phases', '01-helpers', '01-01-summary.md');
const summary = fs.existsSync(summaryPath) ? fs.readFileSync(summaryPath, 'utf8') : '';
if (!summary) problems.push('01-01-summary.md missing');
const summaryCadence = (/Test cadence:\s*([^\n]+)/.exec(summary) || [])[1] || null;
if (cadence === 'group' && !summaryCadence) problems.push('the summary does not state the test cadence');

console.log(JSON.stringify({
  arm: cadence || null,
  executor_spawns: measured.length,
  test_runs: sum('test_runs'),
  test_seconds: Math.round(sum('test_ms') / 100) / 10,
  test_output_chars: sum('test_output_chars'),
  reruns_without_edit: sum('test_reruns_without_edit'),
  tasks_committed: tasksCommitted.length,
  verified_with_commits: verifiedWith,
  summary_cadence: summaryCadence,
  suite: suitePassed ? 'passed' : 'failed',
  problems,
}));
process.exit(problems.length ? 1 : 0);

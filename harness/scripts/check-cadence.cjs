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
 * Outcome (must hold in both arms): the suite passes, each task of plan 01-01 has a commit of
 * its own carrying its `PAN-Step: 01-01/task-N` line (`coalesced_commits` counts commits that
 * carry several), every artifact the plan names exists, and
 * the summary exists. The plan is read from the workspace, so the script serves every
 * cadence seed (cadence-plan, cadence-mixed). Under `group` each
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

// The plan: its phase directory, its auto tasks and the artifacts its must_haves name.
let phaseDir = null;
let plan = '';
try {
  for (const d of fs.readdirSync(path.join(ws, '.planning', 'phases'))) {
    const p = path.join(ws, '.planning', 'phases', d, '01-01-plan.md');
    if (fs.existsSync(p)) { phaseDir = d; plan = fs.readFileSync(p, 'utf8'); break; }
  }
} catch { /* reported below */ }
if (!plan) problems.push('no 01-01-plan.md under .planning/phases/');
const taskCount = (plan.match(/<task type="auto">/g) || []).length;
const artifacts = [];
const art = /\n  artifacts:\n((?:    - .+\n)+)/.exec(plan.replace(/\r\n/g, '\n'));
if (art) for (const l of art[1].split('\n')) { const m = /^    - (.+)$/.exec(l); if (m) artifacts.push(m[1].trim()); }

// History: one commit per task, found by its PAN-Step line.
let log = '';
try {
  log = execFileSync('git', ['log', '--format=%H%n%B%n--end--'], { cwd: ws, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
} catch (e) {
  problems.push(`git log failed: ${e.message}`);
}
const commits = log.split('--end--').map((c) => c.trim()).filter(Boolean);
const wanted = Array.from({ length: taskCount }, (_, i) => i + 1);
// Each task's own commit: one that carries its PAN-Step line and no other task's. A coalesced
// commit (several tasks' lines) is not allowed for these tasks, which all name a verification
// (agents/pan-executor.md task_commit_protocol), so it does not count for any of them.
const ownCommit = new Set();
let coalesced = 0;
for (const c of commits) {
  const steps = [...new Set([...c.matchAll(/PAN-Step:\s*01-01\/task-(\d+)\b/g)].map((m) => Number(m[1])))];
  if (steps.length === 1) ownCommit.add(steps[0]);
  else if (steps.length > 1) coalesced++;
}
const tasksCommitted = wanted.filter((n) => ownCommit.has(n));
if (tasksCommitted.length !== taskCount) problems.push(`tasks with a PAN-Step commit of their own: ${tasksCommitted.join(', ') || 'none'} (want 1-${taskCount})${coalesced ? `; ${coalesced} commit(s) carry several tasks' PAN-Step lines` : ''}`);
const verifiedWith = commits.filter((c) => /Verified with tasks/i.test(c)).length;

// Outcome: the suite passes on the final tree.
const suite = spawnSync('npm', ['test'], { cwd: ws, encoding: 'utf8', shell: process.platform === 'win32', timeout: 600000 });
const suitePassed = suite.status === 0;
// A timeout leaves status null: say so, rather than read like a failing suite.
if (!suitePassed) problems.push(suite.error ? `npm test did not finish: ${suite.error.code || suite.error.message}${suite.signal ? ` (${suite.signal})` : ''}` : `npm test exits ${suite.status}`);
for (const a of artifacts) if (!fs.existsSync(path.join(ws, a))) problems.push(`${a} missing`);

const summaryPath = path.join(ws, '.planning', 'phases', phaseDir || '01-helpers', '01-01-summary.md');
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
  tasks: taskCount,
  tasks_committed: tasksCommitted.length,
  coalesced_commits: coalesced,
  verified_with_commits: verifiedWith,
  summary_cadence: summaryCadence,
  suite: suitePassed ? 'passed' : 'failed',
  problems,
}));
process.exit(problems.length ? 1 : 0);

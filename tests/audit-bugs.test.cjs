/**
 * Defects the 2026-12-30 document audit reproduced: each test runs the command the way
 * the audit did and pins what it should answer.
 */
'use strict';
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { createTempProject, cleanup, TOOLS_PATH } = require('./helpers.cjs');

let dir;
const file = (...p) => path.join(dir, '.planning', ...p);
const write = (rel, text) => { fs.mkdirSync(path.dirname(file(rel)), { recursive: true }); fs.writeFileSync(file(rel), text); };
const read = (rel) => fs.readFileSync(file(rel), 'utf8');
const run = (...args) => {
  const r = spawnSync(process.execPath, [TOOLS_PATH, ...args], { cwd: dir, encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* raw or an error on stderr */ }
  return { ...r, json };
};
const ROADMAP = '# Roadmap\n\n## Phases\n\n- [ ] **Phase 1: A**\n- [ ] **Phase 2: B**\n\n### Phase 1: A\n\n**Goal:** a\n\n### Phase 2: B\n\n**Goal:** b\n';
beforeEach(() => { dir = createTempProject(); write('roadmap.md', ROADMAP); });
afterEach(() => cleanup(dir));

describe('phase count in state.md', () => {
  const total = () => read('state.md').match(/\*\*Total Phases:\*\* (-?\d+)/)[1];
  test('add and insert raise it, remove lowers it, and it never goes below zero', () => {
    write('state.md', '# State\n\n**Total Phases:** 2\n**Status:** Planning\n');
    run('phase', 'add', 'Third');
    assert.equal(total(), '3');
    run('phase', 'insert', '1', 'Urgent');
    assert.equal(total(), '4');
    run('phase', 'remove', '1.1');
    run('phase', 'remove', '3');
    assert.equal(total(), '2');
    write('state.md', '# State\n\n**Total Phases:** 0\n');
    run('phase', 'remove', '2');
    assert.equal(total(), '0');
  });
});

test('config-set refuses a model_profile that does not exist and writes nothing', () => {
  write('config.json', '{"model_profile":"balanced"}');
  const r = run('config-set', 'model_profile', 'foo');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /quality, balanced, budget/);
  assert.equal(read('config.json'), '{"model_profile":"balanced"}');
  assert.equal(run('config-set', 'model_profile', 'budget').status, 0);
});

test('size phase and size phase-plan name an unknown phase', () => {
  for (const verb of ['phase', 'phase-plan']) {
    const r = run('size', verb, '99');
    assert.equal(r.status, 1, verb);
    assert.equal(r.json.error, 'phase_not_found', verb);
  }
  assert.equal(run('size', 'phase', '1').json.path, 'full');
});

test('verify references does not take a command in backticks for a path', () => {
  fs.writeFileSync(path.join(dir, 'a.md'), 'Run `node scripts/none.cjs`, see `src/gone.js`.\n');
  assert.deepEqual(run('verify', 'references', 'a.md').json.missing, ['src/gone.js']);
});

test('record-session moves stopped_at in the front matter with the body', () => {
  write('state.md', '---\npan_state_version: 1.0\nstopped_at: old\n---\n\n# State\n\n**Stopped At:** old\n');
  run('state', 'record-session', '--stopped-at', 'new stop');
  assert.match(read('state.md'), /^stopped_at: new stop$/m);
  assert.match(read('state.md'), /\*\*Stopped At:\*\* new stop/);
});

test('a scaffolded UAT is complete once every test has a result', () => {
  fs.mkdirSync(file('phases', '01-a'), { recursive: true });
  run('scaffold', 'uat', '--phase', '1');
  const uat = path.join('phases', '01-a', '01-uat.md');
  write(uat, read(uat).replace(/_One [^\n]*_/, '### 1. It works\nexpected: works\nresult: [pending]'));
  run('uat', 'record', '1', '--test', '1', '--result', 'pass');
  assert.match(read(uat), /^status: complete$/m);
});

test('milestone complete keeps the one-liners and task counts of PAN\'s own summaries, newest milestone first', () => {
  write('state.md', '# State\n\n**Status:** Done\n');
  write('requirements.md', '# Requirements\n');
  write('milestones.md', '# Project Milestones: X\n\n## v1.0 First (Shipped: 2026-01-01)\n\nold\n');
  write('phases/01-a/01-01-plan.md', '---\nphase: 01-a\n---\n');
  write('phases/01-a/01-01-summary.md', '---\nphase: 01-a\n---\n\n# Phase 1: A Summary\n\n**Login with refresh tokens**\n\n## Performance\n\n- **Tasks:** 3\n');
  const r = run('milestone', 'complete', 'v1.1', '--name', 'Second', '--force', '--reason', 'test');
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const text = read('milestones.md');
  assert.ok(text.indexOf('## v1.1') > 0 && text.indexOf('## v1.1') < text.indexOf('## v1.0'), text);
  assert.match(text, /Login with refresh tokens/);
  assert.match(text, /3 tasks/);
});

describe('next-action on a phase whose verifier found gaps', () => {
  const git = (...a) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
  const verification = (status) => {
    write('phases/01-a/01-01-plan.md', '---\nphase: 01-a\nplan: 01\nfiles_modified: [src/a.js]\n---\n');
    write('phases/01-a/01-01-summary.md', '---\nphase: 01-a\n---\n');
    write('requirements.md', '# Requirements\n');
    write('phases/01-a/01-verification.md', `---\nstatus: ${status}\nverified_commit: ${git('rev-parse', 'HEAD').stdout.trim()}\n---\n`);
  };
  beforeEach(() => {
    git('init', '-q');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '1;\n');
    git('add', '-A'); git('commit', '-q', '-m', 'feat(01-01): a');
  });
  test('it plans the gaps, or verifies again once the code changed; a passed phase completes', () => {
    verification('gaps_found');
    let r = run('next-action').json;
    assert.deepEqual([r.action, r.reason, r.command], ['plan_gaps', 'verification_gaps_found', '/pan:plan-phase 1 --gaps']);
    fs.writeFileSync(path.join(dir, 'src', 'a.js'), '2;\n');
    r = run('next-action').json;
    assert.deepEqual([r.action, r.reason], ['verify', 'verification_stale']);
    verification('passed');
    assert.equal(run('next-action').json.action, 'complete_phase');
  });
  test('autodev stops at the gate instead of starting a round of gap plans', () => {
    const { decideStop } = require('../pan-wizard-core/bin/lib/autodev.cjs');
    const s = decideStop({ unit: { action: 'plan_gaps', phase: '1', command: '/pan:plan-phase 1 --gaps', reason: 'verification_gaps_found' } });
    assert.equal(s.reason, 'gate_failed');
  });
});

test('turning the mutation gate off lifts a refusal an earlier gate run recorded', () => {
  const V = require('../pan-wizard-core/bin/lib/verify.cjs');
  write('phases/01-a/01-01-plan.md', '---\nphase: 01-a\n---\n');
  write('phases/01-a/01-01-summary.md', '---\nphase: 01-a\n---\n');
  write('phases/01-a/01-verification.md', '---\nstatus: passed\n---\n');
  write('phases/01-a/01-mutation.json', JSON.stringify({ mode: 'gate', score: 0.1, survived: 9, sampled: 10, gate: { failed: true, floor: 0.6 } }));
  write('config.json', '{"workflow":{"mutation_gate":"gate"}}');
  assert.equal(V.reconcilePhase(dir, '1').reconciled, false);
  write('config.json', '{"workflow":{"mutation_gate":"report"}}');
  assert.equal(V.reconcilePhase(dir, '1').reconciled, true);
});

describe('phase remove and nested decimals', () => {
  const dirs = () => fs.readdirSync(file('phases')).sort();
  beforeEach(() => {
    const names = [['5', 'base'], ['5.1', 'one'], ['5.1.1', 'nested'], ['5.1.2', 'nested-two'], ['5.2', 'two'], ['5.2.1', 'deep']];
    write('roadmap.md', `# Roadmap\n\n## Phases\n\n${names.map(([n, s]) => `- [ ] **Phase ${n}: ${s}**`).join('\n')}\n\n${names.map(([n, s]) => `### Phase ${n}: ${s}\n\n**Goal:** g\n`).join('\n')}`);
    for (const [n, s] of names) write(`phases/0${n}-${s}/0${n}-01-plan.md`, '---\n---\n');
  });
  test('removing 5.1.1 renumbers 5.1.2 and leaves 5.2 alone', () => {
    assert.equal(run('phase', 'remove', '5.1.1').status, 0);
    assert.deepEqual(dirs(), ['05-base', '05.1-one', '05.1.1-nested-two', '05.2-two', '05.2.1-deep']);
    assert.deepEqual(fs.readdirSync(file('phases', '05.1.1-nested-two')), ['05.1.1-01-plan.md']);
    assert.match(read('roadmap.md'), /### Phase 5\.1\.1: nested-two[\s\S]*### Phase 5\.2: two/);
  });
  test('removing 5.1 is refused while 5.1.1 exists; then 5.2 and what is under it move down', () => {
    const r = run('phase', 'remove', '5.1');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /5\.1\.1, 5\.1\.2/);
    run('phase', 'remove', '5.1.2');
    run('phase', 'remove', '5.1.1');
    assert.equal(run('phase', 'remove', '5.1').status, 0);
    assert.deepEqual(dirs(), ['05-base', '05.1-two', '05.1.1-deep']);
    assert.match(read('roadmap.md'), /### Phase 5\.1: two[\s\S]*### Phase 5\.1\.1: deep/);
    assert.doesNotMatch(read('roadmap.md'), /5\.2/);
  });
});

test('phases list --phase reports a missing phase with and without a phases directory', () => {
  assert.equal(run('phases', 'list', '--phase', '9').status, 1);
  fs.rmSync(file('phases'), { recursive: true, force: true });
  const r = run('phases', 'list', '--phase', '9');
  assert.equal(r.status, 1);
  assert.equal(r.json.error, 'Phase not found');
});

test('worktree preflight without branches is a usage error, not a clean verdict', () => {
  const r = run('worktree', 'preflight', '--test', 'node -e 0');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--branches/);
});

test('merge request says at once what the confirmation would refuse', () => {
  assert.deepEqual(run('merge', 'request', 'feat/x').json.will_be_refused, ['ci_not_green', 'verify_not_passed']);
  assert.deepEqual(run('merge', 'request', 'feat/y', '--ci-green').json.will_be_refused, ['verify_not_passed']);
});

test('an assertion called through another name counts as one', () => {
  const { ASSERT_RE } = require('../pan-wizard-core/bin/lib/verify-integrity.cjs');
  const hit = (line) => ASSERT_RE.some((re) => re.test(line));
  assert.equal(hit('  a.equal(x, 1);'), true);
  assert.equal(hit('  t.deepEqual(x, [1]);'), true);
  assert.equal(hit('  list.push(x);'), false);
});

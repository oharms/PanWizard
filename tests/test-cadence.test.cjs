/**
 * Test cadence (docs/specs/test_cadence_featureai.md): C2, the executor's `group`
 * cadence behind `workflow.test_cadence`, and C3, focus-exec's batch-end suite.
 *
 * The cadence is prompt behaviour; what code can pin is the switch (its default and
 * that the executor reads it) and the contract the prompts state: where a group ends,
 * that no task is committed on a failing check, and that a verification is not run
 * again on unchanged files.
 */
'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildConfigDefaults } = require('../pan-wizard-core/bin/lib/config.cjs');
const { runPanTools, cleanup } = require('./helpers.cjs');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const section = (text, tag) => {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  assert.ok(m, `<${tag}> section exists`);
  return m[1];
};

describe('workflow.test_cadence: the switch', () => {
  test('defaults to group (ADR-0054), in the engine defaults and the shipped template', () => {
    assert.equal(buildConfigDefaults(false, {}).workflow.test_cadence, 'group');
    assert.equal(JSON.parse(read('pan-wizard-core/templates/config.json')).workflow.test_cadence, 'group');
  });

  test('a user default of task carries through, and the other workflow keys survive', () => {
    const d = buildConfigDefaults(false, { workflow: { test_cadence: 'task' } });
    assert.equal(d.workflow.test_cadence, 'task');
    assert.equal(d.workflow.verifier, true);
  });

  test('config-set and config-get round-trip it in a project', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-cadence-'));
    try {
      fs.mkdirSync(path.join(dir, '.planning'));
      fs.writeFileSync(path.join(dir, '.planning', 'config.json'), read('pan-wizard-core/templates/config.json'));
      const get = () => runPanTools('config-get workflow.test_cadence --raw', dir);
      assert.equal(get().output, 'group');
      assert.equal(runPanTools('config-set workflow.test_cadence task', dir).success, true);
      assert.equal(get().output, 'task');
    } finally { cleanup(dir); }
  });
});

describe('the executor states the cadence contract', () => {
  const executor = read('agents/pan-executor.md');
  const cadence = section(executor, 'test_cadence');

  test('it reads the switch itself, falling back to group (the default)', () => {
    assert.match(cadence, /config-get workflow\.test_cadence 2>\/dev\/null \|\| echo group/);
    assert.match(cadence, /\*\*`group`\*\* \(the default, and any value other than `task`\)/);
  });

  test('a group is at most 3 adjacent auto tasks of one plan', () => {
    assert.match(cadence, /up to 3 adjacent `type="auto"` tasks of this plan/);
  });

  test('every boundary that needs its own answer ends a group', () => {
    for (const boundary of [/a checkpoint/, /a TDD task/, /handed to local offload/, /`tier="T2"` or higher/, /edits a file an earlier task of the group edited/, /after any deviation/, /at the plan's last task/]) {
      assert.match(cadence, boundary);
    }
  });

  test('failures are found per task, commits stay per task, and nothing is committed on a failing check', () => {
    assert.match(cadence, /run the failing tasks' checks one task at a time/);
    assert.match(cadence, /commit each task on its own \(task_commit_protocol\), staging only its files/);
    assert.match(cadence, /`Verified with tasks N-M`/);
    assert.match(cadence, /Never commit a task while a check of its group is failing/);
  });

  test('under either cadence: no re-run on unchanged files, short output, the cadence in the summary', () => {
    assert.match(cadence, /Do not run a verification again when no file has changed since its last run/);
    assert.match(cadence, /pan-tools test run --command/);
    assert.match(cadence, /Test cadence: group \(G groups, R verification runs\)/);
  });

  test('execute_tasks points the verification step at the cadence', () => {
    assert.match(section(executor, 'execution_flow'), /under `group` cadence, at the group's end: see test_cadence/);
  });
});

describe('focus-exec: targeted tests per item, the full suite at the batch end (C3)', () => {
  const focus = read('pan-wizard-core/workflows/focus-exec.md');

  test('STANDARD and FULL no longer run the full suite after each item', () => {
    assert.doesNotMatch(focus, /Full test suite after each item/);
    assert.match(focus, /\*\*STANDARD \(M\):\*\* The item's own tests after each item; the full test suite once, at the batch end\./);
    assert.match(focus, /\*\*FULL \(L\/XL\):\*\* The project's build step \(if it has one\) \+ the item's own tests after each item; the full test suite once, at the batch end\./);
  });

  test('a batch-end failure is traced to its item before anything is reverted', () => {
    assert.match(focus, /find the item that broke it before Rule 6 reverts anything/);
  });

  test('the help tier table says the same', () => {
    const help = read('pan-wizard-core/workflows/help.md');
    assert.match(help, /\| STANDARD \| M \| The item's own tests after each item; full suite at the batch end \|/);
    assert.match(help, /\| FULL \| L, XL \| Build \+ the item's own tests after each item; full suite at the batch end \|/);
  });
});

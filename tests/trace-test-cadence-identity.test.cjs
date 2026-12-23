/**
 * The test-cadence counter counts runs by identity (field reports 2026-12-23, F6).
 *
 * One `editedSinceLastRun` flag covered every suite, so running the unit suite and then
 * the database suite read as a rerun; a fix made with `sed -i` was not an edit; and
 * `terraform test`, Pester and a project's own wrapper script were not runs at all.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { extractTestRuns, isShellEditCommand, isTestRunCommand } = require('../hooks/pan-trace-logger.js');

let n = 0;
const call = (name, input) => {
  const id = `toolu_${++n}`;
  return [
    { type: 'assistant', timestamp: '2026-12-23T10:00:00Z', message: { content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', timestamp: '2026-12-23T10:00:05Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } },
  ];
};
const bash = (command) => call('Bash', { command });
const edit = (file_path) => call('Edit', { file_path, old_string: 'a', new_string: 'b' });
const runs = (...steps) => extractTestRuns(steps.flat());

describe('reruns are counted per run identity', () => {
  test('(a) edit, run, sed -i, run: no rerun', () => {
    const r = runs(edit('src/a.ts'), bash('npm test'), bash("sed -i 's/a/b/' src/a.ts"), bash('npm test'));
    assert.equal(r.testRuns, 2);
    assert.equal(r.rerunsWithoutEdit, 0);
  });

  test('(b) the unit suite, then the database suite: no rerun', () => {
    const r = runs(bash('npm run test:unit'), bash('npm run test:db'));
    assert.equal(r.testRuns, 2);
    assert.equal(r.rerunsWithoutEdit, 0);
  });

  test('(c) the same run twice with nothing changed: one rerun', () => {
    const r = runs(bash('npm run test:unit'), bash('npm run test:db'), bash('npm run test:unit'));
    assert.equal(r.rerunsWithoutEdit, 1);
  });

  test('a redirect into a scratch path is not an edit, a redirect into the tree is', () => {
    assert.equal(runs(bash('npm test'), bash('echo hi > /dev/null'), bash('npm test')).rerunsWithoutEdit, 1);
    assert.equal(runs(bash('npm test'), bash('echo "x" > src/config.json'), bash('npm test')).rerunsWithoutEdit, 0);
    assert.equal(isShellEditCommand('npm test > out/test.log 2>&1'), false);
    assert.equal(isShellEditCommand('git restore src/a.ts'), true);
    assert.equal(isShellEditCommand('grep -n foo src/a.ts'), false);
  });
});

describe('more runners are runs', () => {
  test('(d) terraform test and Invoke-Pester', () => {
    assert.equal(runs(bash('terraform test -filter=tests/main.tftest.hcl')).testRuns, 1);
    assert.equal(isTestRunCommand('Invoke-Pester -Path tests'), true);
    assert.equal(isTestRunCommand('terraform plan'), false);
  });

  test("a project's declared test command is a run", () => {
    const cmd = 'pwsh -File eng/ci.ps1 -Stage test';
    assert.equal(isTestRunCommand(cmd), false);
    assert.equal(isTestRunCommand(cmd, ['pwsh -File eng/ci.ps1']), true);
    assert.equal(extractTestRuns(bash(cmd), ['pwsh -File eng/ci.ps1']).testRuns, 1);
  });
});

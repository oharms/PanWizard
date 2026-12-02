/**
 * Plan-time check that each task's <automated> command parses (market-ideas M2-4,
 * docs/specs/market-delta-2026-12-superplan.md). Syntax only: nothing is executed.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { automatedParseProblem } = require('../pan-wizard-core/bin/lib/verify.cjs');
const { runPanTools, cleanup } = require('./helpers.cjs');

const hasBash = !spawnSync('bash', ['-c', 'exit 0'], { windowsHide: true }).error;

describe('automatedParseProblem: node -e bodies (no shell needed)', () => {
  const p = (c) => automatedParseProblem(c, { bash: false });
  test('a valid node -e script passes, in either quote style', () => {
    assert.equal(p(`node -e "const {greet}=require('./src/greet.js'); if (greet('Ada')!=='Hello, Ada!') process.exit(1)"`), null);
    assert.equal(p(`node -e 'require("assert").ok(1)'`), null);
    assert.equal(p(`node --no-warnings -e "process.exit(0)"`), null, 'flags before -e');
  });
  test('a node -e script that does not compile is reported with the compiler message', () => {
    assert.match(p('node -e "if (x ===) process.exit(1)"'), /node -e script does not compile: Unexpected token/);
    assert.match(p(`node -e 'const a = ;'`), /does not compile/);
  });
  test('escaped quotes inside a double-quoted body are unescaped before compiling', () => {
    assert.equal(p('node -e "console.log(\\"hi\\")"'), null);
  });
  test('the script is compiled, never run', () => {
    const marker = path.join(os.tmpdir(), `pan-parse-never-run-${process.pid}`);
    assert.equal(p(`node -e 'require("fs").writeFileSync(${JSON.stringify(marker)}, "x")'`), null);
    assert.equal(fs.existsSync(marker), false);
  });
  test('placeholders and commands without node -e are not judged here', () => {
    assert.equal(p('MISSING — Wave 0 must create tests/x.test.js first'), null);
    assert.equal(p('npm test'), null);
    assert.equal(p('pytest tests/test_x.py::test_y -x'), null);
    assert.equal(p(''), null);
    assert.equal(p(null), null);
  });
});

describe('automatedParseProblem: shell syntax through bash -n', { skip: !hasBash && 'bash is not on this machine' }, () => {
  test('an unterminated quote is reported', () => {
    assert.match(automatedParseProblem('echo "unterminated'), /shell syntax does not parse/);
  });
  test('valid compound commands pass', () => {
    assert.equal(automatedParseProblem('npm test && node -e "process.exit(0)" || exit 1'), null);
    assert.equal(automatedParseProblem('cd build && ctest -C Release -R "^foo$"'), null);
  });
  test('bash -n reads, it does not run: a command with side effects is not executed', () => {
    const marker = path.join(os.tmpdir(), `pan-bash-never-run-${process.pid}`).replace(/\\/g, '/');
    assert.equal(automatedParseProblem(`touch "${marker}"`), null);
    assert.equal(fs.existsSync(marker), false);
  });
});

describe('verify plan-structure warns on an <automated> command that does not parse', () => {
  test('one broken and one valid task: one warning naming the task', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-plan-parse-'));
    try {
      fs.mkdirSync(path.join(dir, '.planning'));
      const plan = path.join(dir, 'plan.md');
      fs.writeFileSync(plan, `---
phase: 01-x
plan: 01
type: execute
wave: 1
depends_on: []
files_modified: [src/a.js]
autonomous: true
---

<tasks>

<task type="auto">
  <name>Task 1: good</name>
  <files>src/a.js</files>
  <action>Write a.</action>
  <verify>
    <automated>node -e "process.exit(0)"</automated>
  </verify>
  <done>ok</done>
</task>

<task type="auto">
  <name>Task 2: broken</name>
  <files>src/a.js</files>
  <action>Write b.</action>
  <verify>
    <automated tier="T1">node -e "if (x ===) process.exit(1)"</automated>
  </verify>
  <done>ok</done>
</task>

</tasks>
`);
      const r = runPanTools(`verify plan-structure "${plan}"`, dir);
      const out = JSON.parse(r.output);
      const parseWarnings = out.warnings.filter((w) => /<automated>/.test(w));
      assert.equal(parseWarnings.length, 1, JSON.stringify(out.warnings));
      assert.match(parseWarnings[0], /^Task 'Task 2: broken' <automated> its node -e script does not compile/);
    } finally { cleanup(dir); }
  });
});

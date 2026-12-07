'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createScenarioRunner } = require('../helpers.cjs');

describe('E2E Feedback: Performance Sanity', () => {
  let runner;

  before(() => {
    runner = createScenarioRunner('claude');
    const pd = path.join(runner.tmpDir, '.planning');
    fs.mkdirSync(path.join(pd, 'phases'), { recursive: true });
    fs.writeFileSync(path.join(pd, 'state.md'), [
      '---', 'Status: In progress', 'Current Phase: 01', '---', '',
      '## Key Decisions', '', '## Active Blockers', '', '## Session History', '',
    ].join('\n'));
    fs.writeFileSync(path.join(pd, 'roadmap.md'), '## Roadmap\n\n| Phase | Name | Status |\n|---|---|---|\n');
    fs.writeFileSync(path.join(pd, 'config.json'), JSON.stringify({ model_profile: 'balanced' }));
    // Create 10 phases for performance test
    for (let i = 1; i <= 10; i++) {
      const num = i.toString().padStart(2, '0');
      runner.run(`phase add perf-${num}`);
    }
  });

  after(() => { runner.cleanup(); });

  // Thresholds are a regression-canary, not a benchmark. Each runner.run() spawns
  // `node pan-tools.cjs <cmd>`, and on a loaded machine Node's startup alone can take
  // seconds: a fixed limit (500/1000 before 2026-05, 5000 until 2026-12-06) failed
  // whenever the full gate ran its suites side by side. The limit is now relative:
  // the larger of 5000ms and six times what a bare `pan-tools help` costs right
  // before the command, measured the same way. A genuine regression (seconds of
  // work on ten phases) still exceeds it; a busy machine slows both sides alike.
  function limitMs() {
    const start = Date.now();
    const r = runner.run('help');
    assert.ok(r.success, `baseline help should succeed: ${r.error}`);
    return Math.max(5000, 6 * (Date.now() - start));
  }

  test('state json completes within the load-relative limit', () => {
    const limit = limitMs();
    const start = Date.now();
    const r = runner.run('state json');
    const elapsed = Date.now() - start;
    assert.ok(r.success, `should succeed: ${r.error}`);
    assert.ok(elapsed < limit, `state json took ${elapsed}ms, limit ${limit}ms`);
  });

  test('phases list (10 phases) completes within the load-relative limit', () => {
    const limit = limitMs();
    const start = Date.now();
    const r = runner.run('phases list');
    const elapsed = Date.now() - start;
    assert.ok(r.success, `should succeed: ${r.error}`);
    const p = JSON.parse(r.output);
    assert.equal(p.count, 10, 'should have 10 phases');
    assert.ok(elapsed < limit, `phases list took ${elapsed}ms, limit ${limit}ms`);
  });

  test('focus scan (10 phases) completes within the load-relative limit', () => {
    const limit = limitMs();
    const start = Date.now();
    const r = runner.run('focus scan');
    const elapsed = Date.now() - start;
    assert.ok(r.success, `should succeed: ${r.error}`);
    assert.ok(elapsed < limit, `focus scan took ${elapsed}ms, limit ${limit}ms`);
  });

  test('validate health completes within the load-relative limit', () => {
    const limit = limitMs();
    const start = Date.now();
    const r = runner.run('validate health');
    const elapsed = Date.now() - start;
    assert.equal(r.success, JSON.parse(r.output).status !== 'broken', 'exit code mirrors the verdict: broken exits non-zero (reality check R2)');
    assert.ok(elapsed < limit, `validate health took ${elapsed}ms, limit ${limit}ms`);
  });
});

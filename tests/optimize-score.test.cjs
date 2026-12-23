/**
 * The optimization score from rates (field reports 2026-12-23, triage F3).
 *
 * The optimizer used to compute `100 - 5 x errors` itself, which reached 0 at twenty
 * errors: six projects scored 0 with failure rates near 3%. The engine now computes the
 * score from rates, and the analysis carries it with its basis.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { optimizationScore, analyzeEvents } = require('../pan-wizard-core/bin/lib/optimize.cjs');

const base = { otherErrors: 0, gaps: 0, redundancies: 0, spawns: 10 };

describe('the optimization score scales with the failure rate, not the count', () => {
  test('300 calls with 30 failures (10%) scores above 0, where the old formula gave 0', () => {
    const { score } = optimizationScore({ ...base, toolCalls: 300, toolErrors: 30 });
    assert.ok(score > 0 && score < 100, `score ${score}`);
    assert.equal(score, 70);
  });

  test('the same failures over twice the calls score higher', () => {
    const a = optimizationScore({ ...base, toolCalls: 300, toolErrors: 30 }).score;
    const b = optimizationScore({ ...base, toolCalls: 600, toolErrors: 30 }).score;
    assert.ok(b > a, `${b} > ${a}`);
  });

  test('no problems is 100; every part at its cap is 0; it never leaves 0-100', () => {
    assert.equal(optimizationScore({ ...base, toolCalls: 50, toolErrors: 0 }).score, 100);
    assert.equal(optimizationScore({ toolCalls: 10, toolErrors: 10, otherErrors: 99, gaps: 99, redundancies: 99, spawns: 1 }).score, 0);
    assert.equal(optimizationScore({ toolCalls: 0, toolErrors: 0, otherErrors: 0, gaps: 0, redundancies: 0, spawns: 0 }).score, 100);
  });

  test('with no measured calls the tool part falls back to failures per spawn', () => {
    const r = optimizationScore({ ...base, toolCalls: 0, toolErrors: 5 });
    assert.equal(r.basis.tool_error_rate, null);
    assert.equal(r.score, 70);
  });

  test('the analysis carries the score, its basis and the expected exits from completion events', () => {
    const completion = (calls, errs, expected) => ({ v: 2, ts: '2026-12-23T10:00:00Z', session: 's', agent: 'pan-executor', type: 'decision', category: 'agent_completion', context: { tool_calls: calls, tool_errors: errs, expected_exits: expected } });
    const a = analyzeEvents([completion(200, 4, 7), completion(100, 2, 1)], {});
    assert.equal(a.summary.tool_calls_measured, 300);
    assert.equal(a.summary.expected_exits, 8);
    assert.equal(a.summary.score_basis.tool_error_rate, 0.02);
    assert.equal(a.summary.score, 94);
  });

  test('the optimizer quotes the engine score and no longer restates a formula', () => {
    const body = fs.readFileSync(path.join(__dirname, '..', 'agents', 'pan-optimizer.md'), 'utf8');
    assert.match(body, /summary\.score/);
    assert.doesNotMatch(body, /errors \* 5/);
  });
});

describe('agents are counted by id, not by completion (field reports 2026-12-23, F7)', () => {
  test('three completions of one resumed agent are one agent and two resumes', () => {
    const done = (id, ts) => ({ v: 2, ts, session: 's', agent: 'pan-executor', type: 'decision', category: 'agent_completion', context: { agent_id: id, tool_calls: 10, tool_errors: 0 } });
    const a = analyzeEvents([done('a1', '2026-12-23T10:00:00Z'), done('a1', '2026-12-23T10:05:00Z'), done('a1', '2026-12-23T10:09:00Z'), done('b2', '2026-12-23T10:10:00Z')], {});
    assert.equal(a.summary.spawns_measured, 4);
    assert.equal(a.summary.agents_measured, 2);
    assert.equal(a.summary.resumes, 2);
  });
});

/**
 * The usage census credits a command a judge's verdict shows ran (field reports
 * 2026-12-23, F5): 18 plan-checker verdicts sat beside "Commands used: none".
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { usageCensus } = require('../pan-wizard-core/bin/lib/usage.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');

let dir;
beforeEach(() => { dir = createTempProject(); });
afterEach(() => cleanup(dir));

const inv = { commands: ['plan-phase', 'exec-phase', 'quick'], agents: ['pan-plan-checker'] };
const verdict = (agent, ts) => JSON.stringify({ v: 1, kind: 'verdict', ts, agent, phase: '01', outcome: 'pass', verdict: 'passed', finding_ids: [] });

describe('commands inferred from verdicts', () => {
  test('a plan-checker verdict and no command rows: plan-phase is used, inferred', () => {
    fs.writeFileSync(path.join(dir, '.planning', 'findings.jsonl'), [verdict('pan-plan-checker', '2026-12-22T10:00:00Z'), verdict('pan-plan-checker', '2026-12-23T10:00:00Z'), verdict('pan-someone-else', '2026-12-23T10:00:00Z')].join('\n') + '\n');
    const c = usageCensus(dir, { inv, now: '2026-12-23T12:00:00Z' });
    assert.deepEqual(c.commands.used.map((u) => [u.name, u.inferred, u.calls, u.turns]), [['plan-phase', 2, 0, 0]]);
    assert.deepEqual(c.commands.never_used, ['exec-phase', 'quick']);
    assert.equal(c.sources.judge_verdicts, 3);
    assert.equal(c.current_turn_counted, false);
  });

  test('a verdict outside the window is not a use', () => {
    fs.writeFileSync(path.join(dir, '.planning', 'findings.jsonl'), verdict('pan-plan-checker', '2026-01-01T10:00:00Z') + '\n');
    const c = usageCensus(dir, { inv, now: '2026-12-23T12:00:00Z', since: Date.parse('2026-12-01T00:00:00Z') });
    assert.deepEqual(c.commands.used, []);
  });
});

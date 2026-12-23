/**
 * cost.cjs — the per-phase spend budget (`cost.phase_budget_usd`).
 *
 * Every project has a budget per phase: $20 unless config says otherwise, `0` turns it
 * off. It only warns: `near` from 80% of the budget, `over` once spend reaches it.
 * Nothing stops on it. Spend is the phase's priced rows in the cost ledger, with
 * suspect and empty rows left out, as everywhere else.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const C = require('../pan-wizard-core/bin/lib/cost.cjs');
const { buildConfigDefaults } = require('../pan-wizard-core/bin/lib/config.cjs');
const { runPanTools, createTempProject, cleanup } = require('./helpers.cjs');

let dir;
beforeEach(() => { dir = createTempProject(); });
afterEach(() => cleanup(dir));

function ledger(rows) {
  const d = path.join(dir, '.planning', 'metrics');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'tokens.jsonl'), rows.map((r) => JSON.stringify({ ts: '2026-10-18T10:00:00Z', model: 'm', output_tokens: 1, ...r })).join('\n') + '\n');
}
const config = (cost) => fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ cost }));

describe('phase budget', () => {
  test('the default is auto, warn only, and new configs carry it; with no history it is off', () => {
    assert.equal(C.AUTO_BUDGET_MIN_PHASES, 5);
    assert.equal(buildConfigDefaults(false, {}).cost.phase_budget_usd, 'auto');
    const tpl = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'pan-wizard-core', 'templates', 'config.json'), 'utf-8'));
    assert.equal(tpl.cost.phase_budget_usd, 'auto');
    const b = C.phaseBudget(dir, '3');
    assert.deepEqual([b.budget_usd, b.budget_source, b.based_on_phases, b.status, b.mode, b.warn_at_pct], [0, 'auto_insufficient', 0, 'off', 'warn', 80]);
  });

  test('auto: once 5 other phases have spend, the budget is their p90 (field reports 2026-12-23, F13)', () => {
    const hist = [10, 20, 30, 40, 50].map((usd, i) => ({ phase: String(i + 1).padStart(2, '0'), cost_usd: usd }));
    ledger([...hist.slice(0, 4), { phase: '09', cost_usd: 30 }]);
    assert.equal(C.phaseBudget(dir, '09').budget_source, 'auto_insufficient', 'four other phases are not enough; the phase itself does not count');
    ledger([...hist, { phase: '09', cost_usd: 30 }]);
    const b = C.phaseBudget(dir, '9');
    assert.deepEqual([b.budget_source, b.based_on_phases, b.budget_usd, b.status], ['forecast_p90', 5, 46, 'ok']);
    ledger([...hist, { phase: '09', cost_usd: 40 }]);
    assert.equal(C.phaseBudget(dir, '9').status, 'near');
    config({ phase_budget_usd: 20 });
    assert.deepEqual([C.phaseBudget(dir, '9').budget_usd, C.phaseBudget(dir, '9').budget_source, C.phaseBudget(dir, '9').status], [20, 'config', 'over'], 'an explicit budget wins');
  });

  test('spend is the phase\'s own priced rows; near from 80%, over at the budget', () => {
    config({ phase_budget_usd: 20 });
    ledger([
      { phase: '03', agent: 'pan-executor', cost_usd: 10 },
      { phase: '3', agent: 'pan-verifier', cost_usd: 6.5 },
      { phase: '04', agent: 'pan-executor', cost_usd: 50 },
    ]);
    const b = C.phaseBudget(dir, '03');
    assert.deepEqual([b.spent_usd, b.pct, b.status], [16.5, 82.5, 'near']);
    ledger([{ phase: '03', cost_usd: 20 }]);
    assert.equal(C.phaseBudget(dir, '3').status, 'over');
    ledger([{ phase: '03', cost_usd: 15.9 }]);
    assert.equal(C.phaseBudget(dir, '3').status, 'ok');
  });

  test('suspect and empty rows are not spend; unpriced rows are counted, not guessed', () => {
    ledger([
      { phase: '03', cost_usd: 5 },
      { phase: '03', cost_usd: 900, output_tokens: 2e7 },
      { phase: '03', model: null, output_tokens: 0 },
      { phase: '03', model: 'no-such-model', tier: null, cost_usd: null, output_tokens: 100 },
    ]);
    const b = C.phaseBudget(dir, '3');
    assert.deepEqual([b.spent_usd, b.unpriced], [5, 1]);
  });

  test('config sets the budget; 0 or false turns it off; a bad value is auto', () => {
    ledger([{ phase: '03', cost_usd: 30 }]);
    config({ phase_budget_usd: 50 });
    assert.deepEqual([C.phaseBudget(dir, '3').budget_usd, C.phaseBudget(dir, '3').status], [50, 'ok']);
    config({ phase_budget_usd: 0 });
    assert.equal(C.phaseBudget(dir, '3').status, 'off');
    config({ phase_budget_usd: false });
    assert.equal(C.phaseBudget(dir, '3').status, 'off');
    config({ phase_budget_usd: 'lots' });
    assert.equal(C.phaseBudget(dir, '3').budget_source, 'auto_insufficient');
    config({ phase_budget_usd: -5 });
    assert.equal(C.phaseBudget(dir, '3').budget_source, 'auto_insufficient');
  });

  test('CLI: cost budget --phase N; --raw prints the status; it never exits 1 for spend', () => {
    ledger([{ phase: '03', cost_usd: 25 }]);
    config({ phase_budget_usd: 20 });
    const r = runPanTools('cost budget --phase 3', dir);
    assert.equal(r.success, true, r.error);
    assert.equal(JSON.parse(r.output).status, 'over');
    assert.equal(runPanTools('cost budget 3 --raw', dir).output, 'over');
    assert.equal(runPanTools('cost budget --raw', dir).success, false, 'a phase is required');
  });
});

describe('phase budget and forecast: records read once by the caller', () => {
  test('opts.records gives the same answer as reading the ledger, and is used instead of it', () => {
    ledger([{ phase: '3', agent: 'pan-executor', cost_usd: 4 }, { phase: '4', agent: 'pan-executor', cost_usd: 2 }]);
    const records = C.readRecords(dir);
    assert.deepEqual(C.phaseBudget(dir, '3', { records }), C.phaseBudget(dir, '3'));
    assert.deepEqual(C.costForecast(dir, { plans: 2, records }), C.costForecast(dir, { plans: 2 }));
    assert.equal(C.phaseBudget(dir, '3', { records: [] }).spent_usd, 0, 'the given records are the ones counted');
    assert.equal(C.costForecast(dir, { records: [] }).per_plan.n, 0);
  });
});

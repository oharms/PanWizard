/**
 * Tests for campaign.cjs — scheduled self-resuming army campaigns (ADR-0034).
 * `now` is injected so schedule logic is deterministic.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const c = require('../pan-wizard-core/bin/lib/campaign.cjs');

let cwd;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-campaign-'));
  fs.mkdirSync(path.join(cwd, '.planning', 'orchestration'), { recursive: true });
});
afterEach(() => { fs.rmSync(cwd, { recursive: true, force: true }); });

const T0 = new Date('2026-06-12T09:00:00Z');

describe('campaign — parseCadence', () => {
  test('named + numeric cadences', () => {
    assert.equal(c.parseCadence('hourly'), 3600000);
    assert.equal(c.parseCadence('daily'), 86400000);
    assert.equal(c.parseCadence('weekly'), 7 * 86400000);
    assert.equal(c.parseCadence('6h'), 6 * 3600000);
    assert.equal(c.parseCadence('3d'), 3 * 86400000);
  });
  test('rejects garbage', () => {
    assert.equal(c.parseCadence('nope'), null);
    assert.equal(c.parseCadence('0h'), null);
    assert.equal(c.parseCadence(''), null);
  });
});

describe('campaign — schedule + due', () => {
  test('writeSchedule sets defaults and next_due = now', () => {
    const s = c.writeSchedule(cwd, { goal: 'ship v1', cadence: 'daily' }, T0);
    assert.equal(s.goal, 'ship v1');
    assert.equal(s.source, 'backlog');
    assert.equal(s.daily_budget, 300);
    assert.equal(s.enabled, true);
    assert.equal(s.next_due, T0.toISOString());
  });

  test('rejects invalid cadence', () => {
    assert.ok(c.writeSchedule(cwd, { cadence: 'nope' }, T0).error);
  });

  test('an update without --cadence keeps the stored cadence', () => {
    // `campaign schedule --pause` on an hourly campaign used to set it back to daily:
    // the dispatcher defaulted --cadence and writeSchedule never read the stored one.
    const { runPanTools } = require('./helpers.cjs');
    const arm = runPanTools('campaign schedule --cadence hourly --goal ship', cwd);
    assert.ok(arm.success, arm.error);
    const paused = runPanTools('campaign schedule --pause', cwd);
    assert.ok(paused.success, paused.error);
    const s = c.readSchedule(cwd);
    assert.equal(s.cadence, 'hourly');
    assert.equal(s.paused, true);
    assert.equal(s.goal, 'ship');
    assert.equal(c.writeSchedule(cwd, { paused: false }, T0).cadence, 'hourly');
    assert.match(runPanTools('campaign schedule --disable --raw', cwd).output, /^Campaign disabled/);
    assert.match(runPanTools('campaign schedule --cadence daily --raw', cwd).output, /^Campaign disabled/, 'an update does not claim to arm it');
    assert.match(runPanTools('campaign schedule --resume --raw', cwd).output, /^Campaign scheduled/);
    assert.equal(c.readSchedule(cwd).enabled, true);
    fs.rmSync(path.join(cwd, '.planning', 'orchestration'), { recursive: true, force: true });
    fs.mkdirSync(path.join(cwd, '.planning', 'orchestration'), { recursive: true });
    assert.equal(c.writeSchedule(cwd, {}, T0).cadence, 'daily', 'a first arm still defaults to daily');
  });

  test('isRunDue: due at/after next_due, not before', () => {
    c.writeSchedule(cwd, { cadence: 'daily' }, T0);
    const s = c.readSchedule(cwd);
    assert.equal(c.isRunDue(s, T0).due, true);
    const before = new Date(T0.getTime() - 1000);
    // next_due == T0, so a moment before T0 is not yet due
    assert.equal(c.isRunDue(s, before).reason, 'not_yet');
  });

  test('isRunDue: disabled / paused short-circuit', () => {
    c.writeSchedule(cwd, { cadence: 'daily', enabled: false }, T0);
    assert.equal(c.isRunDue(c.readSchedule(cwd), T0).reason, 'disabled');
    c.writeSchedule(cwd, { cadence: 'daily', enabled: true, paused: true }, T0);
    assert.equal(c.isRunDue(c.readSchedule(cwd), T0).reason, 'paused');
  });

  test('daily budget is advisory by default — an exhausted budget does NOT block a due run', () => {
    c.writeSchedule(cwd, { cadence: 'hourly', daily_budget: 100 }, T0);
    c.recordRun(cwd, { items_landed: 1, points_used: 100 }, new Date('2026-06-12T09:30:00Z'));
    const s = c.readSchedule(cwd);
    const later = new Date('2026-06-12T11:00:00Z'); // past hourly next_due, same UTC day
    const d = c.isRunDue(s, later);
    assert.equal(d.due, true, 'budget over-run is an indication, not a blocker, by default');
    assert.equal(d.spent_today, 100, 'spend is still tracked + surfaced');
  });

  test('daily budget blocks only when explicitly enforced (enforce_budget:true)', () => {
    c.writeSchedule(cwd, { cadence: 'hourly', daily_budget: 100, enforce_budget: true }, T0);
    c.recordRun(cwd, { items_landed: 1, points_used: 100 }, new Date('2026-06-12T09:30:00Z'));
    const s = c.readSchedule(cwd);
    const later = new Date('2026-06-12T11:00:00Z');
    const d = c.isRunDue(s, later);
    assert.equal(d.due, false);
    assert.equal(d.reason, 'budget_exhausted_today');
  });

  test('budget resets next day', () => {
    c.writeSchedule(cwd, { cadence: 'hourly', daily_budget: 100 }, T0);
    c.recordRun(cwd, { points_used: 100 }, new Date('2026-06-12T09:30:00Z'));
    const nextDay = new Date('2026-06-13T10:00:00Z');
    const d = c.isRunDue(c.readSchedule(cwd), nextDay);
    assert.equal(d.spent_today, 0);
    assert.equal(d.due, true);
  });
});

describe('campaign — recordRun', () => {
  test('advances next_due by cadence and appends history', () => {
    c.writeSchedule(cwd, { cadence: 'daily' }, T0);
    const s = c.recordRun(cwd, { items_landed: 3, points_used: 120 }, T0);
    assert.equal(s.history.length, 1);
    assert.equal(s.history[0].items_landed, 3);
    assert.equal(s.last_run, T0.toISOString());
    assert.equal(s.next_due, new Date(T0.getTime() + 86400000).toISOString());
  });

  test('history is capped', () => {
    c.writeSchedule(cwd, { cadence: 'hourly' }, T0);
    for (let i = 0; i < 60; i++) {
      c.recordRun(cwd, { points_used: 1 }, new Date(T0.getTime() + i * 3600000));
    }
    assert.ok(c.readSchedule(cwd).history.length <= 50);
  });

  test('errors with no schedule', () => {
    assert.ok(c.recordRun(cwd, { points_used: 1 }, T0).error);
  });
});

describe('campaign — isDreamDue', () => {
  test('false until first run', () => {
    c.writeSchedule(cwd, { cadence: 'daily' }, T0);
    assert.equal(c.isDreamDue(c.readSchedule(cwd), T0), false);
  });

  // M8 regression: the predicate is "once per calendar day that had activity".
  // Same-day-as-last-run must stay false (the old `||` made it permanently true
  // after the first run, so a dream fired after every cycle).
  test('false on the same calendar day as the last run', () => {
    c.writeSchedule(cwd, { cadence: 'daily' }, T0);
    c.recordRun(cwd, { points_used: 10 }, T0);
    assert.equal(c.isDreamDue(c.readSchedule(cwd), T0), false);
  });

  test('true on a later calendar day once there is recorded activity', () => {
    c.writeSchedule(cwd, { cadence: 'daily' }, T0);
    c.recordRun(cwd, { points_used: 10 }, T0);
    const nextDay = new Date('2026-06-13T09:00:00Z');
    assert.equal(c.isDreamDue(c.readSchedule(cwd), nextDay), true);
  });
});

describe('telemetry P1/P2 — campaign verify-reserve indicators (status only)', () => {
  const { runPanTools } = require('./helpers.cjs');
  test('campaign status surfaces verify_reserve without moving the due threshold', () => {
    c.writeSchedule(cwd, { cadence: 'daily', daily_budget: 100 }, T0);
    const s = JSON.parse(runPanTools('campaign status', cwd).output);
    assert.equal(s.verify_reserve, 15, 'ceil(100 * 0.15)');
    assert.equal(typeof s.into_verify_reserve, 'boolean');
  });

  test('campaign due is exit-coded per its contract: not-due exits non-zero (M9)', () => {
    const { createTempProject, cleanup } = require('./helpers.cjs');
    const tmp = createTempProject();
    try {
      // No schedule configured → not due → exit 1 so `campaign due && run` gates.
      const r = runPanTools('campaign due', tmp);
      assert.equal(r.success, false, 'not-due must exit non-zero');
      const j = JSON.parse(r.output);
      assert.equal(j.due, false);
    } finally { cleanup(tmp); }
  });
});

/**
 * An interrupted turn leaves a trace (market-ideas MI-197).
 *
 * Claude Code fires no Stop for a turn that an interrupt ends; since 2.1.335 it fires
 * `Interrupt` instead. The trace logger records who stopped the turn and why, and the
 * analysis counts it without charging it to an agent. The payload below is the example on
 * code.claude.com/docs/en/hooks, read 2026-12-15.
 */
'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const H = require('../hooks/pan-trace-logger.js');
const { analyzeEvents } = require('../pan-wizard-core/bin/lib/optimize.cjs');
const lib = require('../bin/install-lib.cjs');
const { cleanup } = require('./helpers.cjs');

const HOOK = path.join(__dirname, '..', 'hooks', 'pan-trace-logger.js');
const payload = (cwd, over = {}) => ({
  session_id: 'abc123', transcript_path: path.join(cwd, 'none.jsonl'), cwd, permission_mode: 'default',
  hook_event_name: 'Interrupt', source: 'user', reason: 'stop', via: 'terminal', ...over,
});

describe('the hook process on an Interrupt payload', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-interrupt-')); });
  afterEach(() => cleanup(dir));
  const run = (over) => spawnSync(process.execPath, [HOOK], { cwd: dir, input: JSON.stringify(payload(dir, over)), encoding: 'utf8' });
  const project = () => {
    fs.mkdirSync(path.join(dir, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'state.md'), '# State\n');
    fs.writeFileSync(path.join(dir, '.planning', 'project.md'), '# Project\n');
  };
  const traced = () => {
    const root = path.join(dir, '.planning', H.OPTIMIZE_DIR, H.TRACES_DIR);
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root).map((s) => path.join(root, s, H.TRACE_EVENT_FILE)).filter((f) => fs.existsSync(f))
      .flatMap((f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l)));
  };

  test('records one event with the source, the reason and the origin', () => {
    project();
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    const events = traced();
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].type, events[0].category, events[0].agent], ['interrupt', 'turn_interrupted', null]);
    assert.deepEqual(events[0].context, { source: 'user', reason: 'stop', via: 'terminal' });
  });

  test('two interrupts are two events', () => {
    project();
    run();
    run({ source: 'system', reason: 'permission_denied', via: undefined });
    assert.deepEqual(traced().map((e) => e.context), [
      { source: 'user', reason: 'stop', via: 'terminal' },
      { source: 'system', reason: 'permission_denied', via: null },
    ]);
  });

  test('outside a PAN project it writes nothing', () => {
    assert.equal(run().status, 0);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe('buildInterruptEvents', () => {
  test('a value Claude Code does not document is recorded as other, never copied', () => {
    const [e] = H.buildInterruptEvents(payload('/p', { source: 'secret text', reason: 'more text', via: 'elsewhere' }), 's1');
    assert.deepEqual(e.context, { source: 'other', reason: 'other', via: 'other' });
    assert.doesNotMatch(JSON.stringify(e), /secret text|more text|elsewhere/);
  });

  test('any other hook event gives nothing', () => {
    assert.deepEqual(H.buildInterruptEvents({ hook_event_name: 'SubagentStop', source: 'user' }, 's1'), []);
    assert.deepEqual(H.buildInterruptEvents(null, 's1'), []);
  });
});

describe('the analysis', () => {
  const done = (ts) => ({ type: 'decision', category: 'agent_completion', agent: 'pan-executor', description: 'd', ts, context: {} });
  const stopped = (ts, source) => ({ type: 'interrupt', category: 'turn_interrupted', agent: null, description: 'd', ts, context: { source, reason: 'stop' } });

  test('counts interrupted turns, and those a person stopped, apart from errors', () => {
    const { summary } = analyzeEvents([stopped('2026-12-15T10:00:00Z', 'user'), stopped('2026-12-15T10:01:00Z', 'system'), done('2026-12-15T10:02:00Z')], null);
    assert.deepEqual([summary.interrupted_turns, summary.interrupted_by_user, summary.errors], [2, 1, 0]);
  });

  test('an interrupt does not shorten the interval of the agent around it', () => {
    const slow = (events) => analyzeEvents(events, null).timing.slow_agents;
    const plain = [done('2026-12-15T10:00:00Z'), done('2026-12-15T10:05:00Z')];
    const expected = slow(plain);
    assert.equal(expected[0].avg_interval_ms, 300000);
    assert.deepEqual(slow([plain[0], stopped('2026-12-15T10:04:00Z', 'user'), plain[1]]), expected);
  });
});

describe('registration', () => {
  test('only Claude Code has the slot, and the plugin carries it', () => {
    const slots = Object.entries(lib.HOOK_EVENT_MAP).filter(([, spec]) => spec).map(([r, spec]) => [r, spec.interrupt]);
    assert.deepEqual(slots, [['claude', 'Interrupt'], ['gemini', null], ['codex', null], ['copilot', null]]);
    const entries = lib.buildPluginHooksConfig().hooks.Interrupt;
    assert.equal(entries.length, 1);
    assert.match(entries[0].hooks[0].command, /pan-trace-logger\.js/);
  });
});

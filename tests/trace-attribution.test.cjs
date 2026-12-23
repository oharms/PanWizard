/**
 * Phase and command attribution outside an explicit trace session (field reports
 * 2026-12-23, triage F4 and F5).
 *
 * Eleven projects found every trace event with `phase: null` and `command: null`, and a
 * usage census that read "Commands used: none" while the judges ran. Their lanes work
 * from written briefs: the model starts PAN commands through the Skill tool, never as a
 * typed slash command, and the day-scoped auto session names no phase. The hooks now
 * read a command from a Skill call too, the trace logger falls back to the phase
 * state.md names, and the census folds an alias into the command it forwards to.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const trace = require('../hooks/pan-trace-logger.js');
const cost = require('../hooks/pan-cost-logger.js');
const stop = require('../hooks/pan-stop-guard.js');
const { readInventory, commandName, usageCensus } = require('../pan-wizard-core/bin/lib/usage.cjs');

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-attr-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const skillCall = (skill, uuid = 'u-skill', id = 'toolu_' + uuid) => ({ type: 'assistant', uuid, message: { content: [{ type: 'text', text: 'Starting the phase.' }, { type: 'tool_use', id, name: 'Skill', input: { skill } }] } });
// The host's reply to a Skill call: loaded, refused, or a reload that ran nothing.
const skillResult = (uuid = 'u-skill', { error = false, text = 'Launching skill' } = {}) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_' + uuid, is_error: error, content: text }] } });
const ran = (skill, uuid) => [skillCall(skill, uuid), skillResult(uuid)];
const typed = (text, uuid = 'u-typed') => ({ type: 'user', uuid, message: { content: [{ type: 'text', text }] } });
const toolResult = (text) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: text }] } });
function transcript(records) {
  const f = path.join(dir, 'session.jsonl');
  fs.writeFileSync(f, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return f;
}

describe('a PAN command started through the Skill tool is attributed', () => {
  test('the trace, cost and stop hooks all read it', () => {
    const f = transcript([typed('Work through the brief in docs/brief.md'), ...ran('pan:exec-phase', 'u-skill'), toolResult('loaded')]);
    assert.equal(trace.readCommandFromTranscript(f), 'exec-phase');
    assert.equal(cost.readCommandFromTranscript(f), 'exec-phase');
    assert.deepEqual(stop.readCommandTurnFromTranscript(f), { command: 'exec-phase', turn: 'u-skill' });
  });

  test('the most recent of a typed command and a Skill call wins', () => {
    const f = transcript([typed('<command-name>/pan:plan-phase</command-name>'), ...ran('pan-verify-work', 'u2')]);
    assert.equal(trace.readCommandFromTranscript(f), 'verify-work');
    const g = transcript([...ran('pan:exec-phase', 'u3'), typed('<command-name>/pan:plan-phase</command-name>')]);
    assert.equal(trace.readCommandFromTranscript(g), 'plan-phase');
  });

  test('a skill outside PAN\'s namespace is not a PAN command', () => {
    const f = transcript([...ran('code-review', 'u4'), ...ran('panda:review', 'u5')]);
    assert.equal(trace.readCommandFromTranscript(f), null);
    assert.equal(trace.readCommandFromTranscript(transcript(ran('pan-wizard:quick', 'u6'))), 'quick', 'the plugin namespace');
    assert.equal(trace.panSkillCommand(skillCall('pan:learn')), 'learn');
    assert.equal(trace.panSkillCommand(typed('pan:learn')), null);
  });
});

describe('a Skill call that did not run is not attributed', () => {
  test('no result, a refused call, and a reload that ran nothing', () => {
    const prior = typed('<command-name>/pan:plan-phase</command-name>', 'u0');
    assert.equal(trace.readCommandFromTranscript(transcript([prior, skillCall('pan:exec-phase', 'u1')])), 'plan-phase', 'no result yet');
    assert.equal(trace.readCommandFromTranscript(transcript([prior, skillCall('pan:exec-phase', 'u1'), skillResult('u1', { error: true, text: 'Permission denied' })])), 'plan-phase', 'refused');
    assert.equal(trace.readCommandFromTranscript(transcript([prior, skillCall('pan:exec-phase', 'u1'), skillResult('u1', { text: 'Reload of /pan:exec-phase: nothing was run' })])), 'plan-phase', 'reload');
    const meta = { type: 'user', isMeta: true, message: { content: [{ type: 'text', text: '(Reload of /pan:exec-phase)' }] } };
    assert.equal(trace.readCommandFromTranscript(transcript([prior, skillCall('pan:exec-phase', 'u1'), skillResult('u1'), meta])), 'plan-phase', 'meta reload notice');
    assert.deepEqual(stop.readCommandTurnFromTranscript(transcript([prior, skillCall('pan:exec-phase', 'u1'), skillResult('u1', { error: true })])), { command: 'plan-phase', turn: 'u0' });
  });
});

describe('the phase falls back to the one state.md names', () => {
  const state = (body) => { fs.mkdirSync(path.join(dir, '.planning'), { recursive: true }); fs.writeFileSync(path.join(dir, '.planning', 'state.md'), body); };

  test('the template form, padded as phase directories are', () => {
    state('# State\n\n**Current Phase:** 7\n**Current Phase Name:** Exports\n');
    assert.equal(trace.readPhaseFromState(dir), '07');
  });

  test('a decimal phase and a plain-text label', () => {
    state('Current Phase: 12.1\n');
    assert.equal(trace.readPhaseFromState(dir), '12.1');
  });

  test('no state.md, or no phase in it, is null', () => {
    assert.equal(trace.readPhaseFromState(dir), null);
    state('# State\n\nnothing here\n');
    assert.equal(trace.readPhaseFromState(dir), null);
    assert.equal(trace.readPhaseFromState(null), null);
  });
});

describe('the usage census folds an alias into the command it forwards to', () => {
  test('an alias use is credited to its target, and the inventory lists the target once', () => {
    const root = path.join(dir, 'install');
    fs.mkdirSync(path.join(root, 'commands', 'pan'), { recursive: true });
    for (const n of ['focus-auto', 'focus-exec', 'focus-scan', 'learn', 'optimize', 'plan-phase']) fs.writeFileSync(path.join(root, 'commands', 'pan', `${n}.md`), '# x\n');
    const inv = readInventory(root);
    assert.deepEqual(inv.commands, ['focus-auto', 'learn', 'plan-phase']);
    assert.equal(commandName('/pan:focus-exec'), 'focus-auto');
    assert.equal(commandName('pan-optimize'), 'learn');
    assert.equal(commandName('exec-phase'), 'exec-phase');

    const project = path.join(dir, 'project');
    fs.mkdirSync(path.join(project, '.planning', 'metrics'), { recursive: true });
    fs.writeFileSync(path.join(project, '.planning', 'metrics', 'commands.jsonl'),
      JSON.stringify({ v: 1, ts: '2026-12-23T10:00:00Z', command: 'focus-exec', session: 's1', turn: 't1' }) + '\n');
    const census = usageCensus(project, { inv, now: '2026-12-23T12:00:00Z' });
    assert.deepEqual(census.commands.used.map((c) => [c.name, c.turns]), [['focus-auto', 1]]);
    assert.equal(census.commands.installed, 3);
    assert.deepEqual(census.commands.never_used, ['learn', 'plan-phase']);
  });
});

// The host sends the folder the session is in at that moment. After a `cd` the planning tree is
// above it, and every PAN hook must still find it: until 3.53.2 they started and did nothing.
'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOOKS = path.join(__dirname, '..', 'hooks');
const TOOLS = path.join(__dirname, '..', 'pan-wizard-core', 'bin', 'pan-tools.cjs');

describe('PAN hooks in a subfolder of the project', () => {
  let project;
  let sub;
  const run = (hook, payload, args = [], env = {}) => spawnSync(process.execPath, [path.join(HOOKS, hook), ...args], {
    cwd: payload.cwd, input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, PAN_TRACK: '', PAN_PLANNING_DIR: '', ...env },
  });
  const write = (cwd, file) => run('pan-guard.js', { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: file, content: 'x' }, cwd }, ['--host', 'claude']);

  before(() => {
    project = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-hook-root-'));
    sub = path.join(project, 'src', 'deep');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(path.join(project, '.git'));
    fs.mkdirSync(path.join(project, '.planning'));
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), '{"hooks":{"guard":"enforce"}}');
    fs.writeFileSync(path.join(project, '.planning', 'state.md'), '---\ncurrent_phase: 1\nstatus: executing\n---\n# State\n\n**Current Phase:** 1\n**Status:** Executing\n');
    fs.writeFileSync(path.join(project, '.planning', 'roadmap.md'), '# Roadmap\n\n- [ ] **Phase 1: Base** - start\n');
  });
  after(() => fs.rmSync(project, { recursive: true, force: true }));

  test('the guard blocks a state write, by absolute path and relative to the session\'s folder', () => {
    for (const file of [path.join(project, '.planning', 'state.md'), '../../.planning/state.md']) {
      const r = write(sub, file);
      assert.equal(r.status, 2, `${file}: ${r.stderr}`);
      assert.match(r.stderr, /\.planning\/state\.md is PAN's own state/);
    }
    assert.equal(write(sub, 'notes.txt').status, 0);
  });

  test('the loggers write into the project\'s tree, and none is made in the subfolder', () => {
    const payload = { hook_event_name: 'SubagentStop', session_id: 's1', agent_type: 'pan-executor', agent_id: 'a1', cwd: sub };
    run('pan-cost-logger.js', payload);
    run('pan-trace-logger.js', payload);
    assert.ok(fs.existsSync(path.join(project, '.planning', 'metrics', 'tokens.jsonl')), 'cost row');
    assert.ok(fs.existsSync(path.join(project, '.planning', 'optimization', 'traces')), 'trace');
    assert.equal(fs.existsSync(path.join(sub, '.planning')), false);
  });

  test('state re-injection after a compaction finds the position', () => {
    const r = run('pan-state-reinject.js', { hook_event_name: 'SessionStart', source: 'compact', session_id: 's1', cwd: sub });
    assert.match(r.stdout, /additionalContext/);
  });

  test('another repository inside the project is not the project', () => {
    const inner = path.join(project, 'vendor');
    fs.mkdirSync(path.join(inner, '.git'), { recursive: true });
    assert.equal(write(inner, path.join(project, '.planning', 'state.md')).status, 0);
  });

  test('the home folder\'s own tree is not every folder\'s project', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-hook-home-'));
    try {
      fs.mkdirSync(path.join(home, '.planning'));
      fs.writeFileSync(path.join(home, '.planning', 'config.json'), '{"hooks":{"guard":"enforce"}}');
      fs.mkdirSync(path.join(home, 'work'));
      const r = run('pan-guard.js', { tool_name: 'Write', tool_input: { file_path: path.join(home, '.planning', 'state.md'), content: 'x' }, cwd: path.join(home, 'work') }, ['--host', 'claude'], { HOME: home, USERPROFILE: home });
      assert.equal(r.status, 0);
      if (process.platform === 'win32') {
        const lower = path.join(home, 'work').replace(/^[A-Z]:/, (c) => c.toLowerCase());
        const l = run('pan-guard.js', { tool_name: 'Write', tool_input: { file_path: path.join(home, '.planning', 'state.md'), content: 'x' }, cwd: lower }, ['--host', 'claude'], { HOME: home, USERPROFILE: home });
        assert.equal(l.status, 0, 'a lower-case drive letter is the same home');
      }
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  test('the guard fails open on a payload whose workspace is an object', () => {
    const r = spawnSync(process.execPath, [path.join(HOOKS, 'pan-guard.js')], { cwd: sub, input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'notes.txt', content: 'x' }, workspace: { current_dir: sub } }), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });

  test('a folder every user can write to is nobody\'s project', { skip: process.platform === 'win32' && 'POSIX permissions' }, () => {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-hook-shared-'));
    try {
      fs.mkdirSync(path.join(shared, '.planning'));
      fs.writeFileSync(path.join(shared, '.planning', 'config.json'), '{"hooks":{"guard":"enforce"}}');
      fs.mkdirSync(path.join(shared, 'mine'));
      fs.chmodSync(shared, 0o1777);
      assert.equal(write(path.join(shared, 'mine'), path.join(shared, '.planning', 'state.md')).status, 0);
    } finally { fs.rmSync(shared, { recursive: true, force: true }); }
  });

  test('an empty current_phase in the front matter is no phase name', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-hook-fm-'));
    try {
      fs.mkdirSync(path.join(dir, '.git'));
      fs.mkdirSync(path.join(dir, '.planning'));
      fs.writeFileSync(path.join(dir, '.planning', 'state.md'), '---\ncurrent_phase:\nstatus: planning\n---\n# State\n');
      run('pan-cost-logger.js', { hook_event_name: 'SubagentStop', session_id: 's2', agent_type: 'pan-executor', agent_id: 'a2', cwd: dir });
      const row = JSON.parse(fs.readFileSync(path.join(dir, '.planning', 'metrics', 'tokens.jsonl'), 'utf8').trim().split('\n')[0]);
      assert.equal(row.phase, null);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('every hook that reads the tree carries the same projectRoot()', () => {
    const copies = ['guard', 'stop-guard', 'state-reinject', 'context-monitor', 'cost-logger', 'trace-logger']
      .map((h) => /function projectRoot\(cwd\) \{[\s\S]*?\n\}/.exec(fs.readFileSync(path.join(HOOKS, `pan-${h}.js`), 'utf8'))[0]);
    assert.equal(new Set(copies).size, 1);
  });
});

describe('an empty state field', () => {
  test('is read as empty, and writing it leaves the next line alone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-empty-field-'));
    const tool = (...args) => spawnSync(process.execPath, [TOOLS, ...args, '--cwd', dir], { encoding: 'utf8' });
    try {
      fs.mkdirSync(path.join(dir, '.planning'));
      const file = path.join(dir, '.planning', 'state.md');
      for (const [verb, args] of [['update', ['update', 'Current Plan', '5']], ['patch', ['patch', '--Current Plan', '5']]]) {
        fs.writeFileSync(file, '# State\n\n**Current Phase:** 1\n**Current Plan:**\n**Status:** Planning\n');
        assert.doesNotMatch(tool('state', 'get', 'Current Plan').stdout, /Planning/);
        const r = tool('state', ...args);
        const text = fs.readFileSync(file, 'utf8');
        assert.match(text, /^\*\*Current Plan:\*\* 5$/m, `${verb}: ${r.stdout}${r.stderr}`);
        assert.match(text, /^\*\*Status:\*\* Planning$/m, verb);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

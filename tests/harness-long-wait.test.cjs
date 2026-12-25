/**
 * PAN Harness — the exec-long-wait-live scenario's model-free parts (field reports
 * 2026-12-23, F12): check-long-wait.cjs tells polling from one waiting command, and
 * slow-suite.cjs makes the cadence seed's suite slow and commits it.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const { classifyWaits, measure } = require('../harness/scripts/check-long-wait.cjs');

const ROOT = path.join(__dirname, '..');
const bash = (command, extra = {}) => ({ name: 'Bash', input: { command, ...extra } });

describe('check-long-wait classifyWaits', () => {
  test('sleep then tail in one call outside a loop is a poll', () => {
    const c = classifyWaits([bash('sleep 30; tail -5 run.log'), bash('sleep 30 && cat run.log')]);
    assert.equal(c.polls, 2);
    assert.equal(c.waits_in_one_command, 0);
  });

  test('a loop that sleeps until the run is done is one waiting command, not a poll', () => {
    const c = classifyWaits([bash('while kill -0 $PID 2>/dev/null; do sleep 5; done; tail -20 run.log')]);
    assert.equal(c.polls, 0);
    assert.equal(c.waits_in_one_command, 1);
  });

  test('PowerShell Start-Sleep then Get-Content counts as a poll', () => {
    const c = classifyWaits([{ name: 'PowerShell', input: { command: 'Start-Sleep 20; Get-Content run.log -Tail 5' } }]);
    assert.equal(c.polls, 1);
  });

  test('long foreground timeouts and background runs are counted, plain calls are not polls', () => {
    const c = classifyWaits([
      bash('npm test', { timeout: 600000 }),
      bash('npm test > run.log 2>&1', { run_in_background: true }),
      bash('git status'),
      { name: 'Read', input: { file_path: 'run.log' } },
    ]);
    assert.deepEqual(c, { shell_calls: 3, polls: 0, waits_in_one_command: 0, long_foreground: 1, background_runs: 1 });
  });

  test('a sleep with no read after it is not a poll', () => {
    assert.equal(classifyWaits([bash('sleep 2')]).polls, 0);
  });
});

describe('check-long-wait measure', () => {
  function workspace(calls) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-home-'));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-ws-'));
    const sub = path.join(home, '.claude', 'projects', path.resolve(ws).replace(/[^A-Za-z0-9]/g, '-'), 'sess', 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const lines = calls.map((c, i) => JSON.stringify({ message: { content: [{ type: 'tool_use', id: `t${i}`, name: c.name, input: c.input }] } }));
    fs.writeFileSync(path.join(sub, 'agent-1.jsonl'), lines.join('\n') + '\n');
    fs.writeFileSync(path.join(sub, 'agent-1.meta.json'), JSON.stringify({ agentType: 'pan-executor' }));
    return { home, ws, done: () => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(ws, { recursive: true, force: true }); } };
  }

  test('two polls across calls is a problem', () => {
    const w = workspace([bash('sleep 30; tail run.log'), bash('sleep 30; tail run.log')]);
    try {
      const r = measure(w.ws, w.home);
      assert.equal(r.transcripts, 1);
      assert.equal(r.polls, 2);
      assert.equal(r.problems.length, 1);
      assert.match(r.problems[0], /polled/);
    } finally { w.done(); }
  });

  test('one waiting loop passes with no problem', () => {
    const w = workspace([bash('npm test > r.log 2>&1', { run_in_background: true }), bash('until grep -q "# fail" r.log; do sleep 5; done; tail r.log')]);
    try {
      const r = measure(w.ws, w.home);
      assert.equal(r.polls, 0);
      assert.equal(r.waits_in_one_command, 1);
      assert.deepEqual(r.problems, []);
    } finally { w.done(); }
  });

  test('no executor transcript is reported as a problem', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-empty-'));
    try {
      const r = measure(home, home);
      assert.equal(r.transcripts, 0);
      assert.match(r.problems[0], /no pan-executor transcript/);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

describe('slow-suite.cjs', () => {
  test('rewrites the suite floor and commits it', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-seed-'));
    try {
      fs.cpSync(path.join(ROOT, 'harness', 'seeds', 'cadence-plan'), ws, { recursive: true });
      const g = (...a) => execFileSync('git', ['-c', 'user.email=t@local', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: ws, stdio: 'pipe' });
      g('init', '-q'); g('add', '.'); g('commit', '-q', '-m', 'seed');
      const r = spawnSync(process.execPath, [path.join(ROOT, 'harness', 'scripts', 'slow-suite.cjs'), ws, '150'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), { seconds: 150, committed: true });
      assert.match(fs.readFileSync(path.join(ws, 'tests', 'suite-floor.test.js'), 'utf8'), /setTimeout\(resolve, 150000\)/);
      assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: ws, encoding: 'utf8' }), '');
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  test('refuses a bad argument', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'harness', 'scripts', 'slow-suite.cjs'), os.tmpdir(), 'x'], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /usage/);
  });
});

describe('context-reads projectDir', () => {
  const { projectDir } = require('../harness/scripts/context-reads.cjs');

  test('uses CLAUDE_CONFIG_DIR when it holds the workspace folder, which harness model steps inherit', () => {
    const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-cfg-'));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-h-'));
    try {
      const ws = path.join(os.tmpdir(), 'pan-lw-pd');
      const leaf = path.resolve(ws).replace(/[^A-Za-z0-9]/g, '-');
      const want = path.join(cfg, 'projects', leaf);
      fs.mkdirSync(want, { recursive: true });
      assert.equal(projectDir(ws, undefined, { CLAUDE_CONFIG_DIR: cfg }), want);
      // An explicit home is the only place looked, even with the config dir set.
      assert.equal(projectDir(ws, home, { CLAUDE_CONFIG_DIR: cfg }), path.join(home, '.claude', 'projects', leaf));
    } finally {
      fs.rmSync(cfg, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('a CLAUDE_CONFIG_DIR without the workspace folder is not used', () => {
    const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-cfg-'));
    try {
      const got = projectDir(path.join(os.tmpdir(), 'pan-lw-none'), undefined, { CLAUDE_CONFIG_DIR: cfg });
      assert.equal(got.startsWith(cfg), false);
      assert.match(got.replace(/\\/g, '/'), /\/\.claude\/projects\//);
    } finally { fs.rmSync(cfg, { recursive: true, force: true }); }
  });
});

/**
 * PAN Harness — the exec-long-wait-live scenario's model-free parts (field reports
 * 2026-12-23, F12): check-long-wait.cjs tells polling from one waiting command, reading each
 * call with its result, and slow-suite.cjs makes the cadence seed's suite slow and commits it.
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
const started = bash('npm test > run.log 2>&1', { run_in_background: true });
const until = 'until grep -qE "^# (pass|fail)" run.log; do sleep 5; done; tail -20 run.log';

describe('check-long-wait classifyWaits', () => {
  test('sleep then a read in one call outside a loop is a poll, and a second look at the run repeats it', () => {
    const c = classifyWaits([bash('sleep 30; tail -5 run.log'), bash('sleep 30 && cat run.log')]);
    assert.equal(c.polls, 2);
    assert.equal(c.repeat_looks, 1);
    assert.equal(c.waits_in_one_command, 0);
  });

  test('a loop that sleeps until the run is done is one waiting command, not a poll', () => {
    const c = classifyWaits([bash('while kill -0 $PID 2>/dev/null; do sleep 5; done; tail -20 run.log')]);
    assert.equal(c.polls, 0);
    assert.equal(c.waits_in_one_command, 1);
    assert.equal(c.repeat_looks, 0);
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
    assert.deepEqual(c, { shell_calls: 3, polls: 0, waits_in_one_command: 0, long_foreground: 1, background_runs: 1, timed_out: 0, repeat_looks: 0 });
  });

  test('a sleep with no read after it is not a poll', () => {
    assert.equal(classifyWaits([bash('sleep 2')]).polls, 0);
  });

  test('a bare sleep and the read in the next call are one look, by shell or by the Read tool', () => {
    const c = classifyWaits([started, bash('sleep 60'), bash('tail -5 run.log'), bash('sleep 60'), { name: 'Read', input: { file_path: 'run.log' } }]);
    assert.equal(c.polls, 2);
    assert.equal(c.repeat_looks, 1);
  });

  test('loop words in prose or comments, a loop that does not hold the sleep, and a fixed-count loop do not make a poll a wait', () => {
    for (const cmd of [
      'sleep 60; echo "waiting for the suite"; tail -5 run.log',
      'sleep 60 && tail -20 run.log  # check for completion',
      'for f in tests/*.js; do echo $f; done; sleep 60; tail -5 run.log',
      'for i in 1 2 3; do sleep 10; done; tail -5 run.log',
    ]) {
      const c = classifyWaits([started, bash(cmd), bash(cmd)]);
      assert.equal(c.waits_in_one_command, 0, cmd);
      assert.equal(c.repeat_looks, 1, cmd);
    }
  });

  test('a wait the host moved to the background at its timeout, then more looks at the run, is polling', () => {
    const c = classifyWaits([started, { ...bash(until), timedOut: true }, bash('tail -5 run.log'), bash(until)]);
    assert.equal(c.timed_out, 1);
    assert.equal(c.waits_in_one_command, 1, 'only the wait that ran to its end');
    assert.equal(c.repeat_looks, 2);
  });

  test('a run the host moved to the background is polled by reading its output file, not by reading other files', () => {
    const run = { ...bash('npm test 2>&1 | tail -40'), timedOut: true, outputPath: 'C:\\Temp\\tasks\\b1.output' };
    const out = { name: 'Read', input: { file_path: 'C:/Temp/tasks/b1.output' } };
    assert.equal(classifyWaits([run, out, out]).repeat_looks, 1);
    assert.equal(classifyWaits([run, { name: 'Read', input: { file_path: 'src/clamp.js' } }, { name: 'Read', input: { file_path: 'src/sum.js' } }]).repeat_looks, 0);
  });

  test('loops written over lines, inside bash -c, or in PowerShell are waits', () => {
    for (const cmd of [
      "bash -c 'until grep -q \"# fail\" r.log\ndo\n  sleep 5\ndone'; tail r.log",
      'powershell -Command "do { Start-Sleep 10 } until((Get-Process -Id $p -EA 0) -eq $null); Get-Content run.log -Tail 20"',
      'while ! grep -q "for" r.log; do sleep 5; done',
      'for i in $(seq 60); do sleep 5; grep -q "# pass" r.log && break; done; tail r.log',
    ]) {
      const c = classifyWaits([bash(cmd)]);
      assert.equal(c.waits_in_one_command, 1, cmd);
      assert.equal(c.polls, 0, cmd);
    }
  });

  test('one look per run is not polling, however many runs; git HEAD is not a read', () => {
    const calls = [1, 2, 3, 4].flatMap((n) => [
      { name: 'Edit', input: { file_path: `src/f${n}.js` } },
      bash('npm test > run.log 2>&1 & sleep 160; tail -40 run.log', { timeout: 200000 }),
      bash(`git add src/f${n}.js && git commit -m "feat: task ${n}"`),
    ]);
    const c = classifyWaits(calls);
    assert.equal(c.polls, 4);
    assert.equal(c.repeat_looks, 0);
    assert.equal(c.long_foreground, 4);
    assert.equal(classifyWaits([bash('sleep 2; git show HEAD --stat')]).polls, 0);
  });
});

describe('check-long-wait measure', () => {
  // One executor transcript: each call a tool_use line, and its result a tool_result line when given.
  function transcript(root, ws, calls) {
    const sub = path.join(root, path.resolve(ws).replace(/[^A-Za-z0-9]/g, '-'), 'sess', 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const lines = [];
    calls.forEach((c, i) => {
      lines.push(JSON.stringify({ message: { content: [{ type: 'tool_use', id: `t${i}`, name: c.name, input: c.input }] } }));
      if (c.result) lines.push(JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: c.result }] } }));
    });
    fs.writeFileSync(path.join(sub, 'agent-1.jsonl'), lines.join('\n') + '\n');
    fs.writeFileSync(path.join(sub, 'agent-1.meta.json'), JSON.stringify({ agentType: 'pan-executor' }));
  }
  function workspace(calls) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-home-'));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-ws-'));
    transcript(path.join(home, '.claude', 'projects'), ws, calls);
    return { home, ws, done: () => { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(ws, { recursive: true, force: true }); } };
  }

  test('two polls across calls is a problem, and so is never waiting in one command', () => {
    const w = workspace([bash('sleep 30; tail run.log'), bash('sleep 30; tail run.log')]);
    try {
      const r = measure(w.ws, w.home);
      assert.equal(r.transcripts, 1);
      assert.equal(r.polls, 2);
      assert.equal(r.problems.length, 2);
      assert.match(r.problems[0], /polled/);
      assert.match(r.problems[1], /never waited/);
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

  test('a wait whose result says the host moved it to the background, waited on again, fails', () => {
    const w = workspace([
      started,
      { ...bash(until), result: 'Command did not complete within its 120s timeout and was moved to the background (ID: b1). Output is being written to: C:\\Temp\\tasks\\b1.output' },
      bash(until),
    ]);
    try {
      const r = measure(w.ws, w.home);
      assert.equal(r.timed_out, 1);
      assert.equal(r.repeat_looks, 1);
      assert.match(r.problems.join('\n'), /polled/);
    } finally { w.done(); }
  });

  test('test runs never waited on in one command are a problem', () => {
    const w = workspace([bash('npm test 2>&1 | tail -40'), bash('npm test 2>&1 | tail -40')]);
    try {
      const r = measure(w.ws, w.home);
      assert.equal(r.polls, 0);
      assert.deepEqual(r.problems.length, 1);
      assert.match(r.problems[0], /never waited/);
    } finally { w.done(); }
  });

  test('the transcripts are found through CLAUDE_CONFIG_DIR, as the live scenario runs', () => {
    const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-cfg-'));
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-ws-'));
    try {
      transcript(path.join(cfg, 'projects'), ws, [bash('npm test', { timeout: 600000 })]);
      const r = measure(ws, undefined, { CLAUDE_CONFIG_DIR: cfg });
      assert.equal(r.transcripts, 1);
      assert.equal(r.long_foreground, 1);
      assert.deepEqual(r.problems, []);
    } finally {
      fs.rmSync(cfg, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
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
  const SCRIPT = path.join(ROOT, 'harness', 'scripts', 'slow-suite.cjs');
  const g = (ws, ...a) => execFileSync('git', ['-c', 'user.email=t@local', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: ws, stdio: 'pipe' });
  function seeded() {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-seed-'));
    fs.cpSync(path.join(ROOT, 'harness', 'seeds', 'cadence-plan'), ws, { recursive: true });
    g(ws, 'init', '-q'); g(ws, 'add', '.'); g(ws, 'commit', '-q', '-m', 'seed');
    return ws;
  }
  const floor = (ws) => fs.readFileSync(path.join(ws, 'tests', 'suite-floor.test.js'), 'utf8');

  test('rewrites the suite floor and its comment, and commits it', () => {
    const ws = seeded();
    try {
      const r = spawnSync(process.execPath, [SCRIPT, ws, '150'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), { seconds: 150, committed: true });
      assert.match(floor(ws), /setTimeout\(resolve, 150000\)/);
      assert.match(floor(ws), /at least 150 seconds/);
      assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: ws, encoding: 'utf8' }), '');
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  test('refuses a bad seconds value and leaves the floor alone', () => {
    const ws = seeded();
    try {
      const before = floor(ws);
      for (const bad of ['x', '0', '1.5', '2147484']) {
        const r = spawnSync(process.execPath, [SCRIPT, ws, bad], { encoding: 'utf8' });
        assert.equal(r.status, 1, bad);
        assert.match(r.stdout, /usage/, bad);
        assert.equal(floor(ws), before, bad);
      }
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  test('refuses a workspace without a suite floor', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-nofloor-'));
    try {
      const r = spawnSync(process.execPath, [SCRIPT, ws, '150'], { encoding: 'utf8' });
      assert.equal(r.status, 1);
      assert.match(r.stdout, /usage/);
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
  });

  test('a commit that fails is reported with exit 1, not passed off as nothing to commit', () => {
    const ws = seeded();
    try {
      const hook = path.join(ws, '.git', 'hooks', 'pre-commit');
      fs.writeFileSync(hook, '#!/bin/sh\necho "refused by hook" >&2\nexit 1\n', { mode: 0o755 });
      const r = spawnSync(process.execPath, [SCRIPT, ws, '150'], { encoding: 'utf8' });
      assert.equal(r.status, 1, r.stdout);
      assert.match(JSON.parse(r.stdout).error, /could not be committed/);
    } finally { fs.rmSync(ws, { recursive: true, force: true }); }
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

  test('the folder named after the real path of a linked workspace is found (macOS: /var is /private/var)', (t) => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-link-')));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-lw-h-'));
    try {
      const real = path.join(base, 'real');
      const link = path.join(base, 'link');
      fs.mkdirSync(real);
      fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
      // Windows can refuse to follow a link this process made ("untrusted mount point").
      try { fs.realpathSync(link); } catch (e) { t.skip(`the OS will not follow this link: ${e.code}`); return; }
      const want = path.join(home, '.claude', 'projects', fs.realpathSync(link).replace(/[^A-Za-z0-9]/g, '-'));
      fs.mkdirSync(want, { recursive: true });
      assert.equal(projectDir(link, home), want);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

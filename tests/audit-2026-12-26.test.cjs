/**
 * The code defects the 2026-12-26 document audit found, one describe per defect.
 * Each test fails on the code before the fix.
 */
'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { cleanup, TOOLS_PATH } = require('./helpers.cjs');

const LIB = path.join(__dirname, '..', 'pan-wizard-core', 'bin', 'lib');
const A = require(path.join(LIB, 'autodev.cjs'));
const G = require('../hooks/pan-guard.js');
const SECRET = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';

let dir;
const write = (rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const repo = () => { git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't'); git('config', 'commit.gpgsign', 'false'); };
const commitAll = (m) => { git('add', '-A'); git('commit', '-q', '-m', m); };
const env = { ...process.env, PAN_TRACK: '', PAN_PLANNING_DIR: '' };
const pan = (...args) => { const r = spawnSync(process.execPath, [TOOLS_PATH, ...args], { cwd: dir, encoding: 'utf8', env }); let json = null; try { json = JSON.parse(r.stdout); } catch { /* text */ } return { status: r.status, json, stdout: r.stdout, stderr: r.stderr }; };

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-audit-')); fs.mkdirSync(path.join(dir, '.planning', 'phases'), { recursive: true }); });
afterEach(() => cleanup(dir));

describe('autodev --worktrees keeps unmerged work', () => {
  const setup = (sharedFile) => {
    repo();
    write('src/a.js', '// a\n');
    write('.planning/project.md', '# P\n');
    write('.planning/requirements.md', '# R\n');
    write('.planning/config.json', JSON.stringify({ workflow: { phase_gate: 'warn' } }));
    write('.planning/roadmap.md', '# Roadmap\n\n- [ ] **Phase 1: A**\n\n### Phase 1: A\n**Goal:** g\n');
    ['01-01', '01-02'].forEach((id, i) => write(`.planning/phases/01-a/${id}-plan.md`, `---\nphase: 01\nwave: 1\nfiles_modified: [${sharedFile ? 'src/a.js' : `src/f${i}.js`}]\n---\n<objective>\nx\n</objective>\n`));
    commitAll('planned');
  };
  const session = (fn) => (cwd, unit) => { fn(cwd, unit); return { exit: unit.plan === '01-02' ? 1 : 0, cost_usd: 0, argv: [], duration_ms: 1 }; };
  const branches = () => git('branch', '--list', 'pan/autodev-*').split('\n').map((b) => b.replace(/^[*+ ]+/, '')).filter(Boolean);

  test('a failed plan and the finished plan beside it keep their branches, and the stop names them', () => {
    setup(false);
    const r = A.runAutodev(dir, { host: 'claude', worktrees: true, execute: session((cwd, u) => fs.writeFileSync(path.join(cwd, 'src', `${u.plan}.js`), `// ${u.plan}\n`)) });
    assert.equal(r.stop.reason, 'human_needed', JSON.stringify(r));
    const kept = branches();
    assert.equal(kept.length, 2, `both plans' branches are kept, got ${kept}`);
    for (const id of ['01-01', '01-02']) {
      const b = kept.find((x) => x.includes(`-${id}-`)); // the random suffix can start "02": "…-01-01-0271"
      assert.equal(git('show', `${b}:src/${id}.js`), `// ${id}`);
      assert.ok(r.stop.detail.includes(b), r.stop.detail);
    }
    assert.equal(git('worktree', 'list').split('\n').length, 1, 'their worktrees are still removed');
  });

  test('a failed plan that did nothing leaves no branch and claims none', () => {
    setup(true);
    const r = A.runAutodev(dir, { host: 'claude', worktrees: true, execute: () => ({ exit: 1, cost_usd: 0, argv: [], duration_ms: 1 }) });
    assert.deepEqual(branches(), []);
    assert.doesNotMatch(r.stop.detail, /kept/);
  });

  test('work a commit hook refused stays in its worktree', () => {
    setup(true);
    write('hooks-dir/pre-commit', '#!/bin/sh\nexit 1\n');
    fs.chmodSync(path.join(dir, 'hooks-dir', 'pre-commit'), 0o755);
    git('config', 'core.hooksPath', path.join(dir, 'hooks-dir').replace(/\\/g, '/'));
    let wt;
    try {
      const r = A.runAutodev(dir, { host: 'claude', worktrees: true, execute: (cwd) => { wt = cwd; fs.writeFileSync(path.join(cwd, 'src', 'new.js'), '// new\n'); return { exit: 1, cost_usd: 0, argv: [], duration_ms: 1 }; } });
      assert.equal(fs.readFileSync(path.join(wt, 'src', 'new.js'), 'utf8'), '// new\n');
      assert.match(r.stop.detail, /uncommitted work in/);
    } finally { if (wt) fs.rmSync(wt, { recursive: true, force: true }); }
  });
});

describe('autodev records', () => {
  test('a start refused for want of a budget leaves no run behind', () => {
    const r = pan('autodev', 'run');
    assert.equal(r.json.error, 'budget_required');
    assert.equal(A.autodevActivity(dir), null);
  });

  test('status, report and replay of an unknown run are refused by name', () => {
    A.runAutodev(dir, { host: 'claude', execute: () => ({ exit: 0 }) });
    for (const sub of ['status', 'report', 'replay']) {
      const r = pan('autodev', sub, '--run', 'run-nope');
      assert.equal(r.json && r.json.error, 'run_not_found', `${sub}: ${r.stdout}${r.stderr}`);
      assert.equal(r.status, 1, sub);
    }
  });
});

describe('worktree preflight', () => {
  test('a branch that does not exist is not a conflict', () => {
    repo(); write('a.txt', 'a\n'); commitAll('a');
    const r = pan('worktree', 'preflight', '--branches', 'no-such-branch', '--test', 'node -e 0');
    assert.equal(r.json && r.json.error, 'branch_not_found', r.stdout + r.stderr);
  });
});

describe('roadmap analyze reads the right checkbox', () => {
  const complete = (list) => {
    write('.planning/roadmap.md', `# Roadmap\n\n## Phases\n\n${list}\n\n### Phase 1: Alpha\n**Goal:** a\n\n### Phase 10: Beta\n**Goal:** b\n`);
    return Object.fromEntries(pan('roadmap', 'analyze').json.phases.map((p) => [p.number, p.roadmap_complete]));
  };
  test('a ticked Phase 10 listed first does not tick Phase 1', () => {
    assert.deepEqual(complete('- [x] **Phase 10: Beta**\n- [ ] **Phase 1: Alpha**'), { 1: false, 10: true });
  });
  test('an uppercase X is a tick', () => {
    assert.deepEqual(complete('- [X] **Phase 1: Alpha**\n- [ ] **Phase 10: Beta**'), { 1: true, 10: false });
  });
});

describe('another planning tree', () => {
  const T = '.planning/tracks/a';
  beforeEach(() => write(`${T}/roadmap.md`, '# Roadmap\n\n## Phases\n\n- [ ] **Phase 1: Alpha**\n\n### Phase 1: Alpha\n**Goal:** a\n'));

  test('phase add and phase insert name the directory they made', () => {
    fs.mkdirSync(path.join(dir, T, 'phases'), { recursive: true });
    for (const args of [['phase', 'add', 'Beta'], ['phase', 'insert', '1', 'Gamma']]) {
      const r = pan(...args, '--track', 'a');
      assert.ok(r.json.directory.startsWith(`${T}/phases/`), r.json.directory);
      assert.ok(fs.existsSync(path.join(dir, r.json.directory)));
    }
  });

  test('debug repro finds the session of the active track', () => {
    write(`${T}/debug/boom.md`, '---\nstatus: open\n---\n\n## Reproduction\ncommand: node -e 0\n');
    const r = pan('debug', 'repro', 'boom', '--track', 'a');
    assert.equal(r.json && r.json.result, 'green', r.stdout + r.stderr);
  });

  test('the test-run tree id ignores a planning tree outside .planning', () => {
    repo(); write('a.txt', 'a\n'); write('plans/state.md', 'one\n'); commitAll('a');
    const id = () => execFileSync(process.execPath, ['-e', `process.stdout.write(String(require(${JSON.stringify(path.join(LIB, 'test-gate.cjs'))}).treeIdOf(process.cwd())))`], { cwd: dir, encoding: 'utf8', env: { ...env, PAN_PLANNING_DIR: 'plans' } });
    const before = id();
    write('plans/state.md', 'two\n');
    assert.match(before, /^[0-9a-f]{40}/);
    assert.equal(id(), before);
    write('a.txt', 'b\n');
    assert.notEqual(id(), before, 'code still counts');
  });

  test('the test-run tree id sees a same-size edit made in the second the index was written', () => {
    const { treeIdOf } = require(path.join(LIB, 'test-gate.cjs'));
    const at = Math.floor(Date.now() / 1000) - 60;
    const file = path.join(dir, 'a.txt');
    repo(); git('config', 'core.trustctime', 'false');
    write('a.txt', 'a\n'); fs.utimesSync(file, at, at); commitAll('a');
    const before = treeIdOf(dir);
    assert.match(before, /^[0-9a-f]{40}/);
    fs.writeFileSync(file, 'b\n'); fs.utimesSync(file, at, at);
    fs.utimesSync(path.join(dir, '.git', 'index'), at, at);
    assert.notEqual(treeIdOf(dir), before);
  });
});

describe('test timeouts, findings, commits, reviews', () => {
  test('verify red uses workflow.test_timeout_minutes', () => {
    repo();
    write('.planning/config.json', JSON.stringify({ workflow: { test_timeout_minutes: 0.01 } }));
    write('.planning/roadmap.md', '# Roadmap\n\n### Phase 2: M\n');
    write('.planning/phases/02-m/02-01-plan.md', '---\nphase: 02-m\nplan: 01\n---\n');
    write('package.json', JSON.stringify({ name: 'x', scripts: { test: 'node --test' } }));
    commitAll('chore: before');
    write('test/slow.test.js', "const fs = require('fs');\nrequire('node:test')('slow', () => new Promise((r) => setTimeout(r, fs.existsSync('done') ? 0 : 4000)));\n");
    commitAll('test(02-01): slow');
    const r = pan('verify', 'red', '2');
    assert.equal(r.json.files[0].verdict, 'not_green', JSON.stringify(r.json));
  });

  test('findings prove without --test prints its usage', () => {
    const r = pan('findings', 'prove', 'f_1');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Usage: findings prove/);
  });

  test('committing unchanged files beside other edits is nothing_to_commit', () => {
    repo(); write('a.txt', 'a\n'); write('b.txt', 'b\n'); commitAll('a'); write('b.txt', 'c\n');
    const r = pan('git', 'commit', '--message', 'x', '--files', 'a.txt');
    assert.equal(r.json && r.json.reason, 'nothing_to_commit', r.stdout + r.stderr);
    assert.equal(r.status, 0);
  });

  test('review-deep analyze with nothing to read is refused', () => {
    const r = pan('review-deep', 'analyze', '1');
    assert.match(r.json.error, /No input files/);
    assert.equal(r.status, 1);
  });
});

describe('an experiment run\'s exit code', () => {
  test('0 for a finished run, 1 for a failed one', () => {
    const root = path.join(dir, 'exp');
    write('idea.md', '# Idea\n## Problem\nx\n');
    const made = require(path.join(LIB, 'experiment.cjs')).newExperiment('e1', { root, ideaPath: path.join(dir, 'idea.md'), runtime: 'claude', skipInstaller: true });
    assert.equal(made.error, undefined);
    write('ok.js', ''); write('bad.js', 'process.exit(3)');
    // The override splits on the first colon, so the scripts are named relative to the experiment.
    const rel = (f) => path.relative(made.path || path.join(root, 'e1'), path.join(dir, f)).replace(/\\/g, '/');
    const go = (f) => pan('experiment', 'run', 'e1', '--root', root, '--runtime-override', `node:${rel(f)}`);
    const good = go('ok.js');
    assert.equal(good.json.status, 'done', good.stdout + good.stderr);
    assert.equal(good.status, 0);
    const bad = go('bad.js');
    assert.equal(bad.json.status, 'failed');
    assert.equal(bad.status, 1);
  });
});

describe('the guard reads shell writes', () => {
  const paths = (command) => G.shellWrites(command).filter((w) => !w.unresolved).map((w) => w.path);
  const hits = (command, extra = {}) => G.evaluate({ ...G.normalise({ tool_name: 'Bash', tool_input: { command } }), ...extra }, dir, '.planning');

  test('redirects, tee, sed -i, cp, mv, heredocs and PowerShell writers', () => {
    assert.deepEqual(paths('echo hi > a.txt && echo b >> "b c.txt"'), ['a.txt', 'b c.txt']);
    assert.deepEqual(paths('make 2>&1 | tee -a build.log'), ['build.log']);
    assert.deepEqual(paths("sed -i 's/a>b/c/' src/x.js src/y.js"), ['src/x.js', 'src/y.js']);
    assert.deepEqual(paths("sed -i -e 's/a/b/' src/x.js"), ['src/x.js']);
    assert.deepEqual(paths('cd sub && cp a b/c.txt; mv d ../e'), ['sub/b/c.txt', 'sub/../e']);
    assert.deepEqual(paths("cat > conf.env <<'EOF'\nx > y.txt\nEOF\necho z > after.txt"), ['conf.env', 'after.txt']);
    assert.deepEqual(paths("'x' | Set-Content -Path out.txt"), ['out.txt']);
    assert.deepEqual(paths("bash -lc 'echo x > in.txt'"), ['in.txt']);
    assert.deepEqual(G.normalise({ tool_name: 'shell', tool_input: { command: ['bash', '-lc', 'echo x > c.txt'] } }).writes.map((w) => w.path), ['c.txt']);
  });

  test('text that only looks like a write is not one', () => {
    for (const c of ['npm test 2>/dev/null', 'npm test 2>&1', 'echo "a > b"', "node -e 'if (a > b) x()'", 'cat .planning/state.md', '[[ a > b ]]', 'grep -n "x" f # > g', 'sort < in.txt', 'cat <<< hi', 'sed -n 1,5p f']) {
      assert.deepEqual(G.shellWrites(c), [], c);
    }
  });

  test('a credential or PAN state written by a shell is denied under enforce', () => {
    for (const [command, rule] of [
      [`echo "TOKEN=${SECRET}" > .env`, 'secret_write'],
      [`cat > "$F" <<EOF\n${SECRET}\nEOF`, 'secret_write'],
      ['echo x >> .planning/state.md', 'state_write'],
      ["sed -i 's/a/b/' .planning/state.md", 'state_write'],
    ]) {
      const deny = G.decide(hits(command), 'enforce');
      assert.equal(deny && deny.rule, rule, command);
    }
    assert.deepEqual(hits(`curl -H "Authorization: ${SECRET}" https://example.com > out.json`), [], 'a credential used, not written');
  });

  test('the rules that guess from a path only report a shell write', () => {
    const h = hits('npm test > out.log', { agent: 'pan-verifier' });
    assert.deepEqual(h.map((x) => [x.rule, x.via]), [['judge_write', 'shell']]);
    assert.equal(G.decide(h, 'enforce'), null);
  });

  test('end to end: the hook exits 2 and logs the row', () => {
    write('.planning/config.json', JSON.stringify({ hooks: { guard: 'enforce' } }));
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'hooks', 'pan-guard.js'), '--host', 'claude'], { cwd: dir, encoding: 'utf8', env, input: JSON.stringify({ cwd: dir, tool_name: 'Bash', tool_input: { command: 'echo x > .planning/state.md' } }) });
    assert.equal(r.status, 2, r.stderr);
    const row = JSON.parse(fs.readFileSync(path.join(dir, '.planning', 'guard.jsonl'), 'utf8').trim());
    assert.deepEqual([row.rule, row.via, row.action], ['state_write', 'shell', 'denied']);
  });
});

describe('the Agent Plugins bundle registers the guard', () => {
  test('for Codex and Copilot, each with its host', () => {
    const lib = require('../bin/install-lib.cjs');
    assert.equal(lib.buildCopilotPluginHooksConfig({ guardCommand: 'node g.js --host copilot' }).hooks.PreToolUse[0].command, 'node g.js --host copilot');
    const out = require('./helpers.cjs').buildAgentPluginInto();
    try {
    const cmd = (f) => JSON.parse(fs.readFileSync(path.join(out, f), 'utf8')).hooks.PreToolUse;
    assert.match(cmd('hooks/hooks.json')[0].hooks[0].command, /pan-guard\.js --host codex$/);
    assert.match(cmd('com.github.copilot/hooks/hooks.json')[0].command, /pan-guard\.js --host copilot$/);
    } finally { fs.rmSync(out, { recursive: true, force: true }); }
  });
});

describe('slow agents', () => {
  const O = require(path.join(LIB, 'optimize.cjs'));
  const at = (min) => new Date(Date.UTC(2026, 0, 1, 0, min)).toISOString();
  const done = (agent, min, ms) => ({ ts: at(min), agent, type: 'decision', category: 'agent_completion', description: 'x', context: { duration_ms: ms } });
  test('idle time before a quick agent is not its own; a measured slow one is named', () => {
    const r = O.analyzeEvents([done('pan-executor', 0, 600000), done('pan-verifier', 60, 20000)]);
    assert.deepEqual((r.timing.slow_agents || []).map((s) => s.agent), ['pan-executor']);
  });
});

describe('prompts', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  test('settings recommends the automatic phase budget', () => {
    assert.match(read('pan-wizard-core/workflows/settings.md'), /label: "Automatic \(Recommended\)"/);
  });
  test('the native wave script accepts minor findings and defers the rest, as exec-phase does', () => {
    assert.match(read('bin/install-lib.cjs'), /--open --severity info,low --as decision/);
  });
});

// A project install's hooks run from wherever the session is (owner report 2026-12-29).
//
// Claude Code runs a hook in the session's current directory. PAN registered
// `node .claude/hooks/pan-stop-guard.js`, so after a `cd` into a worktree every hook
// ended in "Cannot find module" and none of PAN's checks ran.

'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const lib = require('../bin/install-lib.cjs');
const { installInto } = require('./helpers.cjs');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, stdio: 'pipe' });
/** Run a registered command the way a host does: one string, given to the shell. */
function run(command, cwd, env = {}) {
  return spawnSync(command, { cwd, shell: true, input: 'IN', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: '', ...env } });
}

describe('buildLocalHookCommand', () => {
  let root;
  let project;
  const command = lib.buildLocalHookCommand('.claude', 'pan-x.js', '--host claude');

  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pan-launcher-')));
    project = path.join(root, 'my project');
    fs.mkdirSync(path.join(project, '.claude', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(project, 'src', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.writeFileSync(path.join(project, '.claude', 'hooks', 'pan-x.js'),
      "if (require.main === module) { process.stdout.write(['RAN', ...process.argv.slice(2), require('fs').readFileSync(0, 'utf8')].join(' ')); process.exitCode = 2; }\n");
    fs.writeFileSync(path.join(project, '.gitignore'), '.claude/\n.w/\n');
    git(project, 'init', '-q');
    git(project, 'add', '-A');
    git(project, 'commit', '-qm', 'base');
    git(project, 'worktree', 'add', '-q', '.w/docs');
    git(project, 'worktree', 'add', '-q', '../beside');
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const [where, rel] of [['the project root', 'my project'], ['a subdirectory', 'my project/src/deep'],
    ['a worktree inside the project', 'my project/.w/docs'], ['a worktree beside the project', 'beside']]) {
    test(`runs the script from ${where}, with its arguments, input and exit code`, () => {
      const r = run(command, path.join(root, rel));
      assert.equal(r.stdout, 'RAN --host claude IN', r.stderr);
      assert.equal(r.status, 2);
    });
  }

  test('finds the project through CLAUDE_PROJECT_DIR when the session is outside it', () => {
    assert.equal(run(command, path.join(root, 'elsewhere'), { CLAUDE_PROJECT_DIR: project }).stdout, 'RAN --host claude IN');
  });

  test('ends quietly where PAN is not installed', () => {
    const r = run(command, path.join(root, 'elsewhere'));
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  });

  test('leaves the home directory to the global install, and a repository to itself', () => {
    const env = { HOME: project, USERPROFILE: project };
    assert.equal(run(command, path.join(project, 'src'), env).stdout, '');
    const inner = path.join(project, 'src', 'other-repo');
    fs.mkdirSync(inner);
    git(inner, 'init', '-q');
    assert.equal(run(command, inner).stdout, '', 'another repository does not run this project\'s hooks');
  });

  test('has nothing a shell would expand, and names its script to PAN\'s own checks', () => {
    const launcher = /^node -e "([^"]+)" /.exec(command)[1];
    assert.doesNotMatch(launcher, /[$`\\%]/);
    assert.equal(lib.hookCommandScript(command), '.claude/hooks/pan-x.js');
  });
});

describe('an upgrade repoints the hooks an older install registered', () => {
  const commandsOf = (hooks) => Object.values(hooks).flat().flatMap((g) => g.hooks.map((h) => h.command));

  test('the statusline: PAN\'s old command is replaced, a user\'s own stays', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-launcher-sl-'));
    try {
      installInto(dir, ['--claude']);
      const file = path.join(dir, '.claude', 'settings.json');
      const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
      const wanted = lib.buildLocalHookCommand('.claude', 'pan-statusline.js');
      for (const [before, after] of [['node .claude/hooks/pan-statusline.js', wanted], ['node my-line.js', 'node my-line.js']]) {
        settings.statusLine = { type: 'command', command: before };
        fs.writeFileSync(file, JSON.stringify(settings));
        installInto(dir, ['--claude']);
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).statusLine.command, after);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('codex: a hooks.json that is not strict JSON is left as it is', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-launcher-cx-'));
    try {
      const file = path.join(dir, '.codex', 'hooks.json');
      const mine = '{\n  // my own hook\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "node mine.js" }] }] }\n}\n';
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, mine);
      installInto(dir, ['--codex']);
      assert.equal(fs.readFileSync(file, 'utf8'), mine);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('claude and codex: PAN\'s old commands are replaced, an edited one and a foreign one stay', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-launcher-up-'));
    try {
      installInto(dir, ['--claude', '--codex']);
      for (const [rel, base] of [['.claude/settings.json', '.claude'], ['.codex/hooks.json', '.codex']]) {
        const file = path.join(dir, rel);
        const fresh = fs.readFileSync(file, 'utf8');
        const old = JSON.parse(fresh);
        for (const group of Object.values(old.hooks).flat()) {
          for (const h of group.hooks) h.command = `node ${h.command.slice(h.command.lastIndexOf('" ') + 2)}`;
        }
        const edited = `node --no-warnings ${base}/hooks/pan-stop-guard.js`;
        old.hooks.Stop[0].hooks[0].command = edited;
        old.hooks.Stop.push({ hooks: [{ type: 'command', command: 'node mine.js' }] });
        fs.writeFileSync(file, JSON.stringify(old));
        installInto(dir, ['--claude', '--codex']);
        const now = commandsOf(JSON.parse(fs.readFileSync(file, 'utf8')).hooks);
        const want = commandsOf(JSON.parse(fresh).hooks).filter((c) => !c.includes('pan-stop-guard'));
        assert.deepEqual(now.slice().sort(), [...want, edited, 'node mine.js'].sort(), rel);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

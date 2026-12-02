/**
 * scripts/dev-hooks.cjs — `npm run dev:hooks` fills .claude/hooks/ with the hook scripts
 * this repository's own .claude/settings.json runs (gitignored, so absent in a fresh clone,
 * where every tool call then reported a hook error). Run against temp checkouts only.
 */
'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const D = require('../scripts/dev-hooks.cjs');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'dev-hooks.cjs');
let root;
const w = (rel, text) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-dev-hooks-'));
  w('.claude/settings.json', JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/pan-check-update.js' }] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: 'node .claude/hooks/pan-context-monitor.js' }] }],
    },
    statusLine: { type: 'command', command: 'node .claude\\hooks\\pan-statusline.js' },
  }));
  for (const n of ['pan-check-update.js', 'pan-context-monitor.js', 'pan-statusline.js', 'pan-guard.js']) w(`hooks/dist/${n}`, `// ${n}\n`);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('dev-hooks', () => {
  test('registeredHooks reads the scripts the settings run, either slash', () => {
    assert.deepEqual(D.registeredHooks(root), ['pan-check-update.js', 'pan-context-monitor.js', 'pan-statusline.js']);
  });

  test('settings.local.json registrations count too', () => {
    w('.claude/settings.local.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: 'node .claude/hooks/pan-guard.js' }] }] } }));
    assert.ok(D.registeredHooks(root).includes('pan-guard.js'));
  });

  test('a fresh clone is missing every hook; the run copies exactly those, nothing else', () => {
    assert.equal(run('--check').status, 1, 'check fails before');
    assert.ok(D.hookStates(root).every((s) => s.state === 'missing'));
    const r = run('--no-build');
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(fs.readdirSync(path.join(root, '.claude', 'hooks')).sort(), ['pan-check-update.js', 'pan-context-monitor.js', 'pan-statusline.js']);
    assert.equal(run('--check').status, 0, 'check passes after');
  });

  test('a stale copy is reported and replaced', () => {
    run('--no-build');
    w('hooks/dist/pan-statusline.js', '// newer\n');
    assert.equal(D.hookStates(root).find((s) => s.name === 'pan-statusline.js').state, 'stale');
    assert.equal(run('--check').status, 1);
    assert.equal(run('--no-build').status, 0);
    assert.equal(fs.readFileSync(path.join(root, '.claude', 'hooks', 'pan-statusline.js'), 'utf8'), '// newer\n');
  });

  test('a registered hook with no built source fails the run', () => {
    fs.rmSync(path.join(root, 'hooks', 'dist', 'pan-check-update.js'));
    const r = run('--no-build');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /hooks\/dist\/pan-check-update\.js/);
  });

  test('no registrations: nothing to do, exit 0', () => {
    w('.claude/settings.json', '{}');
    const r = run('--no-build');
    assert.equal(r.status, 0);
    assert.equal(fs.existsSync(path.join(root, '.claude', 'hooks')), false);
  });

  test('this repository registers hooks that the build produces', () => {
    const repo = path.join(__dirname, '..');
    const names = D.registeredHooks(repo);
    assert.ok(names.length > 0, 'the tracked settings register hooks');
    const toCopy = fs.readFileSync(path.join(repo, 'scripts', 'build-hooks.js'), 'utf8');
    for (const n of names) assert.ok(toCopy.includes(n), `${n} is built by scripts/build-hooks.js`);
  });
});

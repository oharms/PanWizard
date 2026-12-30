/** Installer options: what it does not know it refuses, and it writes nothing. */
'use strict';
const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { cleanup } = require('./helpers.cjs');
const { unknownInstallerArgs } = require('../bin/install-lib.cjs');

const INSTALLER = path.join(__dirname, '..', 'bin', 'install.js');
let dir;
let home;
const run = (...args) => {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const k of ['CLAUDE_CONFIG_DIR', 'GEMINI_CONFIG_DIR']) delete env[k];
  return spawnSync(process.execPath, [INSTALLER, ...args], { cwd: dir, env, encoding: 'utf8' });
};
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-opts-')); home = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-opts-home-')); });
afterEach(() => { cleanup(dir); cleanup(home); });

describe('installer options', () => {
  test('an unknown option or word is refused with exit 1 and nothing is written', () => {
    for (const argv of [['--cluade'], ['--claude', '--locl'], ['codex'], ['--uninstall', '--local', '--gemni']]) {
      const r = run(...argv);
      assert.equal(r.status, 1, argv.join(' '));
      assert.match(r.stderr, /Unknown option: (--cluade|--locl|codex|--gemni)\./);
      assert.deepEqual(fs.readdirSync(dir), []);
    }
  });

  test('--version and -v print the version alone', () => {
    const { version } = require('../package.json');
    for (const flag of ['--version', '-v']) {
      const r = run(flag);
      assert.equal(r.status, 0);
      assert.equal(r.stdout, `${version}\n`);
    }
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test('the value of an option is not taken for an option', () => {
    assert.deepEqual(unknownInstallerArgs(['--codex', '-c', '/x', '--config-dir=/a=b', '--user-invoked-only', 'a,b'], ['--codex']), []);
    assert.deepEqual(unknownInstallerArgs(['--config-dirr=/x'], ['--codex']), ['--config-dirr=/x']);
  });
});

describe('uninstall for Gemini and experimental.enableAgents', () => {
  const file = () => path.join(dir, '.gemini', 'settings.json');
  const settings = () => (fs.existsSync(file()) ? JSON.parse(fs.readFileSync(file(), 'utf8')) : {});
  const roundTrip = (before) => {
    if (before) { fs.mkdirSync(path.dirname(file())); fs.writeFileSync(file(), JSON.stringify(before)); }
    assert.equal(run('--gemini', '--local').status, 0);
    assert.equal(run('--gemini', '--local').status, 0, 'and an update over it');
    assert.equal(settings().experimental.enableAgents, true);
    assert.equal(run('--gemini', '--local', '--uninstall').status, 0);
    return settings().experimental;
  };
  test('your own true stays', () => assert.deepEqual(roundTrip({ experimental: { enableAgents: true } }), { enableAgents: true }));
  test('your own false comes back', () => assert.deepEqual(roundTrip({ experimental: { enableAgents: false } }), { enableAgents: false }));
  test('PAN\'s own is removed', () => assert.equal(roundTrip(null), undefined));
});

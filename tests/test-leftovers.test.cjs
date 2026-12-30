'use strict';
// The suite and the harness once left over a thousand folders in the owner's temp directory and
// a hundred plugin copies in the real ~/.copilot. Neither may leave anything behind.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

test('run-tests removes what its tests leave in the temp directory, also when one fails', (t) => {
  const box = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-left-'));
  t.after(() => fs.rmSync(box, { recursive: true, force: true }));
  const temp = path.join(box, 'temp');
  const suite = path.join(box, 'suite');
  fs.mkdirSync(temp);
  fs.mkdirSync(suite);
  fs.writeFileSync(path.join(suite, 'a.test.cjs'), `const fs=require('fs'),os=require('os'),path=require('path');
require('node:test').test('leaves a folder', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'left-'));
  fs.writeFileSync(${JSON.stringify(path.join(box, 'seen.txt'))}, d);
  if (process.env.FAIL_IT) throw new Error('on purpose');
});\n`);
  for (const fail of ['', '1']) {
    const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, FAIL_IT: fail, PAN_TEST_CONCURRENCY: '1' };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'run-tests.cjs'), suite], { env, encoding: 'utf8' });
    assert.equal(r.status, fail ? 1 : 0, r.stdout + r.stderr);
    const seen = fs.readFileSync(path.join(box, 'seen.txt'), 'utf8');
    assert.match(seen, /pan-suite-/, 'the test ran in the run\'s own temp directory');
    assert.equal(fs.existsSync(seen), false);
    assert.deepEqual(fs.readdirSync(temp).filter((n) => n.startsWith('pan-suite-')), []);
  }
});

test('a harness step that changes the plugins of Copilot or Codex gets its own config home', () => {
  const HOME = { copilot: 'COPILOT_HOME', codex: 'CODEX_HOME' };
  const dir = path.join(ROOT, 'harness', 'scenarios');
  let seen = 0;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    for (const step of JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).steps || []) {
      if (step.kind !== 'cli' || !HOME[step.bin] || (step.args || [])[0] !== 'plugin') continue;
      seen++;
      assert.match((step.env || {})[HOME[step.bin]] || '', /^<(other|ws)>\//, `${f}: ${step.args.join(' ')}`);
    }
  }
  assert.ok(seen >= 4, `only ${seen} plugin steps found`);
});

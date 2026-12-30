#!/usr/bin/env node
/**
 * Glob-free test runner. `node --test tests/*.test.cjs` relies on shell glob
 * expansion: bash provides it (linux/macOS) and Node >=22 expands test-path
 * globs itself, but Windows PowerShell does neither on Node 18/20 — the
 * literal pattern "tests/*.test.cjs" matches no file and the run exits 1.
 * This script expands the pattern deterministically on every platform.
 *
 * Usage: node scripts/run-tests.cjs [--watch] <dir> [<dir> ...]
 *   Runs every *.test.cjs DIRECTLY inside each listed directory (no recursion,
 *   so `tests` and `tests/scenarios` stay separately addressable).
 *   --watch re-runs on change. It must go through this script too: since Node 21
 *   a bare `node --test --watch tests/` treats `tests/` as a glob pattern, fails
 *   to match the directory as a file, and crashes having run nothing (audit L36 /
 *   N8) — so the same deterministic expansion has to feed --watch.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const argv = process.argv.slice(2);
const watch = argv[0] === '--watch';
const dirs = watch ? argv.slice(1) : argv;
if (dirs.length === 0) {
  console.error('Usage: node scripts/run-tests.cjs [--watch] <dir> [<dir> ...]');
  process.exit(1);
}

const files = [];
for (const dir of dirs) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (e) {
    console.error(`run-tests: cannot read directory ${dir}: ${e.message}`);
    process.exit(1);
  }
  for (const name of entries.sort()) {
    if (name.endsWith('.test.cjs')) files.push(path.join(dir, name));
  }
}

if (files.length === 0) {
  console.error(`run-tests: no *.test.cjs files found in: ${dirs.join(', ')}`);
  process.exit(1);
}

// PAN_TEST_CONCURRENCY caps how many test files run at once (scripts/local-ci.cjs sets it).
// Node's default is one per core but one: on a 40-core machine that is 39 files at a time,
// and the suite's wall-clock checks were never meant for that. The flag needs Node 20.10+; an older Node runs through the API below.
const [major, minor] = process.versions.node.split('.').map(Number);
const cap = Number(process.env.PAN_TEST_CONCURRENCY);
const concurrency = cap > 0 && (major > 20 || (major === 20 && minor >= 10)) ? [`--test-concurrency=${cap}`] : [];
const nodeArgs = watch ? ['--test', '--watch', ...concurrency, ...files] : ['--test', ...concurrency, ...files];
// Git exports GIT_DIR and friends to the hooks it runs. Inherited by the suite, every
// `git init`/`git config`/`git push` a test runs in its temp directory would act on the
// repository the hook belongs to instead: run from the pre-push hook, the suite once
// rewrote this checkout's config and branches and pushed a test history to origin/main.
const GIT_REPO_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH', 'GIT_NAMESPACE'];
const env = { ...process.env };
for (const k of GIT_REPO_ENV) delete env[k];
// One temp directory for the whole run, removed at its end: what a test leaves behind goes
// with it. A local-ci gate has given the run one already.
if (!/^pan-lci-/.test(path.basename(os.tmpdir()))) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-suite-'));
  for (const k of ['TEMP', 'TMP', 'TMPDIR']) env[k] = process.env[k] = tmp;
  process.on('exit', () => {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
    catch (e) { console.error(`run-tests: could not remove ${tmp}: ${e.message}`); }
  });
}
if (cap > 0 && !concurrency.length && !watch) {
  // No flag on this Node (18, early 20), but the runner's own API takes the cap.
  for (const k of GIT_REPO_ENV) delete process.env[k];
  const { run } = require('node:test');
  const { spec: Spec } = require('node:test/reporters');
  run({ files: files.map((f) => path.resolve(f)), concurrency: cap })
    .on('test:fail', () => { process.exitCode = 1; })
    .compose(new Spec())
    .pipe(process.stdout);
} else {
  const result = spawnSync(process.execPath, nodeArgs, { stdio: 'inherit', env });
  process.exit(result.status ?? 1);
}

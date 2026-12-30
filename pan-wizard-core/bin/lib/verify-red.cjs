'use strict';
/**
 * RED and catch proof (program V4): does each test this phase wrote actually test what
 * the phase built?
 *
 * A test that passes before the phase's code exists cannot have caught anything: it is
 * tautological, or it tests something the phase did not change. So, independent of the
 * order the commits landed in (Meta's "weak catch"):
 *
 *   base    the parent of the phase's oldest plan commit (`{type}({phase}-{plan}):`)
 *   tests   the test files the phase's plan commits added or changed, as they are now
 *   red     in a throwaway worktree at the base, with the test file copied in from HEAD,
 *           the test must FAIL (a crash on a missing module counts: the code is not there)
 *   green   at HEAD it must PASS
 *
 *   caught       red at the base, green at HEAD
 *   not_red      passes without the phase's code: it cannot have caught a regression
 *   not_green    fails at HEAD: the test gate reports that, not this check
 *   not_checked  no command can run that one file (cargo, Maven, Gradle, make), with why
 *
 * Each file runs on its own (`workflow.test_file_command`, else derived from the suite's
 * runner: test-gate.cjs `fileCommand`). The worktree links the project's node_modules,
 * which git does not track, so a JS runner resolves the same at the base as at HEAD.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execGit, findPhaseInternal, output, error } = require('./core.cjs');
const { committedFiles } = require('./verify-scope.cjs');
const { isTestFile } = require('./verify-integrity.cjs');
const TG = require('./test-gate.cjs');

const DEFAULT_FILE_TIMEOUT_MS = 5 * 60 * 1000;

/** One file's limit: --timeout, else workflow.test_timeout_minutes, else five minutes. */
function fileTimeoutMs(cwd, opts) {
  return opts.timeoutMs || TG.configuredTimeoutMs(TG.rawConfig(cwd)) || DEFAULT_FILE_TIMEOUT_MS;
}

/**
 * The commit the phase started from: the parent of its oldest plan commit.
 * @returns {{base: string, files: Set<string>, testFiles: Set<string>, commits: number}|{base: null, reason: string}}
 */
function phaseBase(cwd, phase) {
  const c = committedFiles(cwd, phase);
  if (!c.git) return { base: null, reason: 'git is unavailable' };
  if (!c.commits) return { base: null, reason: 'the phase has no plan commits (subjects like feat(03-01): …)' };
  const oldest = c.hashes[c.hashes.length - 1];
  const r = execGit(cwd, ['rev-parse', '--verify', '-q', `${oldest}^`]);
  if (r.exitCode !== 0 || !r.stdout) return { base: null, reason: 'the phase starts at the first commit of the repository: there is no base to run against' };
  return { base: r.stdout.trim(), files: c.files, testFiles: c.testFiles, commits: c.commits };
}

/** Remove a directory link (a junction or a symlink) without touching what it points to. */
function unlinkDir(p) {
  try { fs.unlinkSync(p); } catch { try { fs.rmdirSync(p); } catch { /* already gone */ } }
}

/** Link the project's node_modules into a worktree. Returns the function that unlinks it. */
function linkModules(cwd, dir) {
  const link = path.join(dir, 'node_modules');
  const modules = path.join(cwd, 'node_modules');
  if (!fs.existsSync(modules) || fs.existsSync(link)) return () => {};
  try { fs.symlinkSync(modules, link, 'junction'); } catch { return () => {}; /* runs without it */ }
  return () => unlinkDir(link);
}

/**
 * Run `fn(dir)` in a detached worktree at `rev`, then remove the worktree. The project's
 * node_modules is linked in (and unlinked before git removes the worktree, so the removal
 * can never reach the real one).
 * @returns {{value?: *, error?: string}}
 */
function withWorktree(cwd, rev, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-wt-'));
  const dir = path.join(root, 'wt');
  const add = execGit(cwd, ['worktree', 'add', '--detach', '-q', dir, rev]);
  if (add.exitCode !== 0) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
    return { error: `git worktree add failed: ${add.stderr || add.stdout}` };
  }
  const unlinkModules = linkModules(cwd, dir);
  try {
    return { value: fn(dir) };
  } finally {
    unlinkModules();
    execGit(cwd, ['worktree', 'remove', '--force', dir]);
    execGit(cwd, ['worktree', 'prune']);
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

const tail = (s) => TG.stripAnsi(String(s || '')).replace(/\r\n?/g, '\n').trim().split('\n').slice(-6).join('\n');

/**
 * The RED/catch proof for one phase.
 * @param {string} cwd
 * @param {string} phase
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Object} `{phase, checked, ok, base, files: [{file, verdict, command, base_exit, head_exit, detail}], reason?}` or `{error, reason}`
 */
function checkRed(cwd, phase, opts = {}) {
  const info = findPhaseInternal(cwd, phase);
  if (!info) return { error: 'phase_not_found', reason: `no phase directory for phase ${phase}` };
  const phaseNumber = info.phase_number || String(phase);
  const b = phaseBase(cwd, phaseNumber);
  if (!b.base) return { phase: phaseNumber, checked: false, ok: true, files: [], reason: b.reason };
  const tests = [...new Set([...b.files, ...b.testFiles])].filter((f) => isTestFile(f) && fs.existsSync(path.join(cwd, f))).sort();
  if (!tests.length) return { phase: phaseNumber, checked: false, ok: true, base: b.base, files: [], reason: 'the phase changed no test file' };
  const timeoutMs = fileTimeoutMs(cwd, opts);
  const files = [];
  const wt = withWorktree(cwd, b.base, (dir) => {
    for (const file of tests) {
      const fc = TG.fileCommand(cwd, file);
      if (!fc.command) { files.push({ file, verdict: 'not_checked', detail: fc.reason }); continue; }
      const dest = path.join(dir, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(cwd, file), dest);
      const atBase = TG.runCommand(dir, fc.command, timeoutMs);
      const atHead = TG.runCommand(cwd, fc.command, timeoutMs);
      const red = atBase.exit !== 0;
      const green = atHead.exit === 0;
      const verdict = red && green ? 'caught' : (!red ? 'not_red' : 'not_green');
      const detail = verdict === 'not_red'
        ? 'passes without the phase\'s code: it is tautological, or tests something the phase did not change'
        : verdict === 'not_green' ? `fails at HEAD: ${tail(atHead.output)}` : null;
      files.push({ file, verdict, command: fc.command, base_exit: atBase.exit, head_exit: atHead.exit, ...(detail ? { detail } : {}) });
    }
  });
  if (wt.error) return { phase: phaseNumber, checked: false, ok: true, base: b.base, files: [], reason: wt.error };
  const ran = files.filter((f) => f.verdict !== 'not_checked');
  return {
    phase: phaseNumber, checked: ran.length > 0, ok: ran.every((f) => f.verdict === 'caught'), base: b.base,
    caught: ran.filter((f) => f.verdict === 'caught').length, files,
    ...(ran.length ? {} : { reason: 'no changed test file could be run on its own' }),
  };
}

/**
 * Prove a review finding with a catching test (program R5): the inverse of RED. The
 * test shows the defect the phase introduced when it PASSES at the phase's base (the
 * behaviour was right before) and FAILS at HEAD (the phase broke it).
 *
 *   confirmed       passes at the base, fails at HEAD
 *   fails_at_base   fails before the phase too: not specific to the change
 *   passes_at_head  the defect it claims is not there, or the test does not reach it
 *   not_checked     no base, no command for the file, or the worktree failed (with why)
 *
 * @returns {{status, test, base?, command?, base_exit?, head_exit?, detail?}}
 */
function proveFinding(cwd, phase, testFile, opts = {}) {
  const test = String(testFile || '').split(path.sep).join('/').split('\\').join('/');
  if (!test || !fs.existsSync(path.join(cwd, test))) return { status: 'not_checked', test, detail: 'the test file does not exist' };
  const info = findPhaseInternal(cwd, phase);
  const b = phaseBase(cwd, (info && info.phase_number) || String(phase));
  if (!b.base) return { status: 'not_checked', test, detail: b.reason };
  const fc = TG.fileCommand(cwd, test);
  if (!fc.command) return { status: 'not_checked', test, detail: fc.reason };
  const timeoutMs = fileTimeoutMs(cwd, opts);
  let atBase = null;
  const wt = withWorktree(cwd, b.base, (dir) => {
    const dest = path.join(dir, test);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(cwd, test), dest);
    atBase = TG.runCommand(dir, fc.command, timeoutMs);
  });
  if (wt.error) return { status: 'not_checked', test, base: b.base, detail: wt.error };
  const atHead = TG.runCommand(cwd, fc.command, timeoutMs);
  const status = atBase.exit !== 0 ? 'fails_at_base' : (atHead.exit === 0 ? 'passes_at_head' : 'confirmed');
  const detail = status === 'fails_at_base' ? `fails before the phase too: ${tail(atBase.output)}`
    : status === 'passes_at_head' ? 'passes at HEAD: it does not show the defect the finding claims' : null;
  return { status, test, base: b.base, command: fc.command, base_exit: atBase.exit, head_exit: atHead.exit, ...(detail ? { detail } : {}) };
}

/** `pan-tools verify red <phase> [--timeout <ms>]`: exit 1 when a test is not_red or not_green. */
function cmdVerifyRed(cwd, phase, raw, opts = {}) {
  if (!phase) error('Usage: verify red <phase> [--timeout <ms>]');
  const r = checkRed(cwd, phase, { timeoutMs: opts.timeout ? Number(opts.timeout) : undefined });
  if (r.error) error(r.reason);
  output(r, raw, !r.checked ? 'not_checked' : (r.ok ? 'caught' : 'not_caught'), r.ok ? 0 : 1);
}

module.exports = {
  linkModules, checkRed, cmdVerifyRed, phaseBase, withWorktree, proveFinding };

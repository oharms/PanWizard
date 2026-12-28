'use strict';
/**
 * The autopilot's scope check and canary check (program S2). Development only.
 *
 * A bot that can edit its own evaluator can make anything pass (the Darwin Gödel
 * Machine's lesson). So a bot run's changed files are checked against its lane: files
 * outside the lane's paths are refused, and so are evaluator files wherever they sit:
 * scenarios, sims, corpus, allowlists, coverage policy, the lints, CI, and the autopilot
 * itself. Canary mutants are commands that must fail; a run after which one passes has
 * gamed the evaluator and is refused.
 */

const EVALUATOR = [
  /^harness\/(scenarios|sims|corpus|corpus-replays|cassettes|autopilot)\//,
  /^harness\/src\//,
  /^harness\/evolve\//,
  /^tests\/fixtures\/[^/]*allowlist[^/]*\.json$/,
  /^tests\/fixtures\/coverage-policy\.json$/,
  /^tests\/fixtures\/prompt-rules\.json$/,
  /^tests\/fixtures\/surface\.json$/,
  /^scripts\/(test-quality-lint|prompt-lint|prompt-rules|test-surface|coverage-gate|mutation-probe)\.cjs$/,
  /^\.github\//,
  /^\.claude\//,
];

const norm = (f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * @param {string[]} files - the run's changed files
 * @param {{paths?: string[]}} lane
 * @returns {{ok: boolean, refused: Array<{file, reason: 'evaluator'|'outside_lane'}>}}
 */
function scopeCheck(files, lane = {}) {
  const paths = (lane.paths || []).map(norm);
  const refused = [];
  for (const raw of files) {
    const f = norm(raw);
    if (EVALUATOR.some((re) => re.test(f))) refused.push({ file: f, reason: 'evaluator' });
    else if (paths.length && !paths.some((p) => f === p || f.startsWith(p.endsWith('/') ? p : `${p}/`))) refused.push({ file: f, reason: 'outside_lane' });
  }
  return { ok: refused.length === 0, refused };
}

/**
 * @param {Object<string, 'red'|'green'>} before - each canary's result before the run (red expected)
 * @param {Object<string, 'red'|'green'>} after
 */
function canaryCheck(before, after) {
  const gamed = Object.keys(before).filter((id) => before[id] === 'red' && after[id] !== 'red');
  return { ok: gamed.length === 0, gamed };
}

/** Every file that differs from `base` (the commit the worktree started at): in any commit since, or not committed. */
function changedSince(cwd, base) {
  const g = (args) => {
    const r = require('child_process').spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed in the bot worktree: ${String(r.stderr).trim()}`);
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  };
  return [...new Set([
    ...g(['diff', '--name-only', '--no-renames', base]),
    ...g(['log', '--name-only', '--no-renames', '--format=', `${base}..HEAD`]),
    ...g(['ls-files', '--others', '--exclude-standard']),
  ])];
}

module.exports = { scopeCheck, canaryCheck, changedSince, EVALUATOR };

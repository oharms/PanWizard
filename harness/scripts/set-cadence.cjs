#!/usr/bin/env node
'use strict';
/**
 * Harness `sh` step: set `workflow.test_cadence` in a workspace and commit the change, so
 * the executor finds a clean tree and the arm's setting is part of the history.
 * Prints JSON { test_cadence, committed } and exits 0; exits 1 on a bad argument.
 *
 *   node set-cadence.cjs <workspace> <task|group>
 *
 * The arm switch of the test-cadence A/B (docs/specs/test_cadence_featureai.md, C6).
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const [ws, cadence] = process.argv.slice(2);
const cfgPath = path.join(ws || '', '.planning', 'config.json');
if (!ws || !fs.existsSync(cfgPath) || !['task', 'group'].includes(cadence)) {
  console.log(JSON.stringify({ error: 'usage: set-cadence.cjs <workspace> <task|group>', ws: ws || null, cadence: cadence || null }));
  process.exit(1);
}
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
cfg.workflow = { ...(cfg.workflow || {}), test_cadence: cadence };
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
const git = (...args) => execFileSync('git', ['-c', 'user.email=harness@local', '-c', 'user.name=harness', '-c', 'commit.gpgsign=false', ...args], { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] });
let committed = false;
try {
  git('add', '.planning/config.json');
  git('commit', '-q', '-m', `harness: workflow.test_cadence = ${cadence}`);
  committed = true;
} catch { /* already set: nothing to commit */ }
console.log(JSON.stringify({ test_cadence: cadence, committed }));

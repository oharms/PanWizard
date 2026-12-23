/**
 * New phase directories get a slug of at most 40 characters, cut at a word boundary
 * (field reports 2026-12-23, F17: a 66-character phase directory broke Windows paths).
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { phaseSlug, PHASE_SLUG_MAX } = require('../pan-wizard-core/bin/lib/core.cjs');
const { createTempProject, cleanup } = require('./helpers.cjs');

const TOOLS = path.join(__dirname, '..', 'pan-wizard-core', 'bin', 'pan-tools.cjs');
const LONG = 'Reconcile payment provider settlement files with the internal ledger nightly';

describe('phaseSlug', () => {
  test('caps at 40 characters on a word boundary; short names are unchanged', () => {
    assert.equal(PHASE_SLUG_MAX, 40);
    const s = phaseSlug(LONG);
    assert.ok(s.length <= 40, s);
    assert.equal(s, 'reconcile-payment-provider-settlement');
    assert.equal(phaseSlug('Auth flow'), 'auth-flow');
    assert.equal(phaseSlug('a'.repeat(60)), 'a'.repeat(40), 'one long word is cut hard');
    assert.equal(phaseSlug(''), null);
  });
});

describe('phase add creates a capped directory; an existing long one is left alone', () => {
  let dir;
  beforeEach(() => {
    dir = createTempProject();
    fs.writeFileSync(path.join(dir, '.planning', 'roadmap.md'), '# Roadmap\n\n## Phases\n\n### Phase 1: An existing phase with a very long descriptive name kept as is\n**Goal:** x\n');
    fs.mkdirSync(path.join(dir, '.planning', 'phases', '01-an-existing-phase-with-a-very-long-descriptive-name-kept-as-is'), { recursive: true });
  });
  afterEach(() => cleanup(dir));

  test('the new directory name is capped and the old one is untouched', () => {
    const out = JSON.parse(execFileSync(process.execPath, [TOOLS, 'phase', 'add', LONG], { cwd: dir, encoding: 'utf-8' }));
    const dirs = fs.readdirSync(path.join(dir, '.planning', 'phases')).sort();
    assert.ok(dirs.includes('01-an-existing-phase-with-a-very-long-descriptive-name-kept-as-is'));
    const added = dirs.find((d) => d.startsWith('02-'));
    assert.equal(added, '02-reconcile-payment-provider-settlement', JSON.stringify(out));
  });
});

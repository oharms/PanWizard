/**
 * Browser evidence before UAT, engine half (R9a, docs/specs/market-delta-2026-12-superplan.md).
 * The record's validation, and `scaffold uat` / `uat evidence` using it: judgment, failed
 * and not-checked behaviours become tests; passed ones a machine-checked list that is not
 * a test; off by default; stale or invalid records ignored.
 */
'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const BE = require('../pan-wizard-core/bin/lib/browser-evidence.cjs');
const { parseUat } = require('../pan-wizard-core/bin/lib/uat.cjs');
const { runPanTools, cleanup } = require('./helpers.cjs');

const record = (over = {}) => ({
  schema_version: 1, outcome: 'verified', reason: 'ok', server: 'playwright', target: 'http://localhost:3000',
  captured_at: '2026-12-03T10:00:00Z', verified_commit: 'abc1234',
  behaviors: [
    { id: 'b1', source: 'plan 01-01 truth 1', action: 'Open the home page', expected: 'The title reads Shop', class: 'machine', verdict: 'passed' },
    { id: 'b2', source: 'plan 01-01 truth 2', action: 'Add an item to the cart', expected: 'The badge shows 1', class: 'machine', verdict: 'failed', observed: 'badge shows 0' },
    { id: 'b3', source: 'plan 01-01 truth 3', action: 'Look at the checkout page', expected: 'It feels uncluttered', class: 'judgment', verdict: 'not_checked' },
  ],
  ...over,
});

describe('validateBrowserEvidence', () => {
  test('a well-formed record is valid', () => {
    assert.deepEqual(BE.validateBrowserEvidence(record()), []);
  });
  test('bad enums, a missing source, oversized observed text and a passed judgment are refused', () => {
    const bad = record({ outcome: 'great', reason: 'because' });
    bad.behaviors[0].verdict = 'ok';
    delete bad.behaviors[1].source;
    bad.behaviors[1].observed = 'x'.repeat(BE.MAX_OBSERVED + 1);
    bad.behaviors[2].verdict = 'passed';
    const errs = BE.validateBrowserEvidence(bad).join(' | ');
    for (const want of [/outcome must be/, /reason must be/, /verdict must be/, /source is required/, /observed must be text/, /judgment behaviour is for the person/]) assert.match(errs, want);
  });
  test('screenshots only when config:workflow.browser_evidence_screenshots is on; a non-object is refused', () => {
    assert.match(BE.validateBrowserEvidence(record({ screenshots: ['a.png'] })).join(), /screenshots are recorded only when/);
    assert.deepEqual(BE.validateBrowserEvidence(record({ screenshots: ['a.png'] }), { screenshots: true }), []);
    assert.deepEqual(BE.validateBrowserEvidence(null), ['the record is not a JSON object']);
  });
  test('config:workflow.browser_evidence and its screenshots setting default to off', () => {
    assert.deepEqual(BE.browserEvidenceSettings({}), { enabled: false, screenshots: false });
    assert.deepEqual(BE.browserEvidenceSettings({ workflow: { browser_evidence: true } }), { enabled: true, screenshots: false });
    assert.deepEqual(BE.browserEvidenceSettings({ workflow: { browser_evidence: true, browser_evidence_screenshots: true } }), { enabled: true, screenshots: true });
  });
});

describe('scaffold uat and uat evidence with a browser-evidence record', () => {
  let dir; let head;
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  const phaseDir = () => path.join(dir, '.planning', 'phases', '01-shop');
  const writeEvidence = (over) => fs.writeFileSync(path.join(phaseDir(), '01-browser-evidence.json'), JSON.stringify(record({ verified_commit: head, ...over })));
  const setConfig = (wf) => fs.writeFileSync(path.join(dir, '.planning', 'config.json'), JSON.stringify({ workflow: wf }));
  const scaffold = () => JSON.parse(runPanTools('scaffold uat --phase 1', dir).output);
  const uatText = () => fs.readFileSync(path.join(phaseDir(), '01-uat.md'), 'utf8');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-browser-evidence-'));
    fs.mkdirSync(phaseDir(), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'roadmap.md'), '# Roadmap\n\n### Phase 1: Shop\n');
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'seed');
    head = git('rev-parse', 'HEAD');
  });
  afterEach(() => cleanup(dir));

  test('on and current: failed and judgment items become tests; the passed one is listed, not a test', () => {
    setConfig({ browser_evidence: true });
    writeEvidence();
    const r = scaffold();
    assert.deepEqual(r.browser_evidence, { used: true, tests: 2, machine_checked: 1 });
    const text = uatText();
    const parsed = parseUat(text);
    assert.deepEqual(parsed.tests.map((t) => t.name), ['Add an item to the cart', 'Look at the checkout page']);
    assert.match(parsed.tests[0].expected, /The badge shows 1 \(browser check failed; observed: badge shows 0\)/);
    assert.ok(parsed.tests.every((t) => t.result === 'pending'), 'nothing is marked passed for the person');
    assert.match(text, /## Machine-checked\n[\s\S]*- Open the home page → The title reads Shop/);
    assert.ok(text.indexOf('## Machine-checked') < text.indexOf('## Gaps'));
  });

  test('uat record still works with the machine-checked section present', () => {
    setConfig({ browser_evidence: true });
    writeEvidence();
    scaffold();
    const r = runPanTools('uat record 1 --test 1 --result pass', dir);
    assert.ok(r.success, r.error);
    assert.match(uatText(), /## Machine-checked/, 'the section survives the rewrite');
  });

  test('off by default: the record is ignored and the scaffold is as before', () => {
    writeEvidence();
    const r = scaffold();
    assert.deepEqual(r.browser_evidence, { used: false, ignored: 'disabled' });
    assert.doesNotMatch(uatText(), /Machine-checked/);
    assert.match(uatText(), /_One `### N\. <name>` per user-observable truth/);
  });

  test('a record from another commit is ignored; an invalid one is ignored with its errors', () => {
    setConfig({ browser_evidence: true });
    writeEvidence({ verified_commit: 'deadbee' });
    assert.equal(scaffold().browser_evidence.ignored, 'stale');
    fs.rmSync(path.join(phaseDir(), '01-uat.md'));
    writeEvidence({ outcome: 'great' });
    const r = scaffold();
    assert.equal(r.browser_evidence.ignored, 'invalid');
    assert.match(r.browser_evidence.errors.join(), /outcome must be/);
  });

  test('no record: no browser_evidence key at all', () => {
    setConfig({ browser_evidence: true });
    assert.equal(scaffold().browser_evidence.ignored, 'none');
  });

  test('uat evidence reports whether UAT would use the record', () => {
    setConfig({ browser_evidence: true });
    writeEvidence();
    const ok = JSON.parse(runPanTools('uat evidence 1', dir).output);
    assert.deepEqual([ok.usable, ok.file], [true, '.planning/phases/01-shop/01-browser-evidence.json']);
    writeEvidence({ verified_commit: 'deadbee' });
    assert.equal(runPanTools('uat evidence 1 --raw', dir).output, 'stale');
    assert.equal(JSON.parse(runPanTools('uat evidence 9', dir).output).error, 'phase_not_found');
  });
});

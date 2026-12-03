'use strict';
/**
 * Browser evidence before UAT, engine half (R9a, docs/specs/market-delta-2026-12-superplan.md;
 * the prober agent that writes the record is R9b).
 *
 * A prober drives a browser MCP server against the running app and records, per
 * interaction-level behaviour from the plan, whether the page showed what the plan expects:
 * `{phase}-browser-evidence.json` in the phase directory. The engine validates it and
 * `scaffold uat` uses it: judgment, failed and not-checked behaviours become UAT tests (a
 * failed one says what the browser observed); passed ones are listed in a read-only
 * "Machine-checked" section that is not a test — only the person marks a test passed.
 *
 * Off by default (`workflow.browser_evidence`); a record whose commit is not HEAD is
 * ignored (it describes other code). PAN never ships or starts a browser server.
 */
const fs = require('fs');
const path = require('path');

const EVIDENCE_SUFFIX = '-browser-evidence.json';
const SCHEMA_VERSION = 1;
const OUTCOMES = ['verified', 'nothing_to_report', 'could_not_look'];
const REASONS = ['ok', 'no_browser_mcp', 'target_unreachable', 'profile_locked', 'no_behaviors', 'disabled'];
const CLASSES = ['machine', 'judgment'];
const VERDICTS = ['passed', 'failed', 'not_checked'];
const MAX_OBSERVED = 400;
const MAX_BEHAVIORS = 100;

const str = (v) => typeof v === 'string' && v.trim().length > 0;

/**
 * Problems with a browser-evidence record; an empty list means it is valid.
 * @param {object} ev
 * @param {{screenshots?: boolean}} [opts] screenshots: whether `workflow.browser_evidence_screenshots` is on
 * @returns {string[]}
 */
function validateBrowserEvidence(ev, opts = {}) {
  const errors = [];
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return ['the record is not a JSON object'];
  if (ev.schema_version !== SCHEMA_VERSION) errors.push(`schema_version must be ${SCHEMA_VERSION}`);
  if (!OUTCOMES.includes(ev.outcome)) errors.push(`outcome must be one of ${OUTCOMES.join(', ')}`);
  if (!REASONS.includes(ev.reason)) errors.push(`reason must be one of ${REASONS.join(', ')}`);
  if (!str(ev.captured_at) || Number.isNaN(Date.parse(ev.captured_at))) errors.push('captured_at must be an ISO date');
  if (!/^[0-9a-f]{7,40}$/i.test(String(ev.verified_commit || ''))) errors.push('verified_commit must be a commit sha');
  if (!Array.isArray(ev.behaviors)) errors.push('behaviors must be an array');
  const list = Array.isArray(ev.behaviors) ? ev.behaviors : [];
  if (list.length > MAX_BEHAVIORS) errors.push(`at most ${MAX_BEHAVIORS} behaviors`);
  list.slice(0, MAX_BEHAVIORS).forEach((b, i) => {
    const at = `behaviors[${i}]`;
    if (!b || typeof b !== 'object') { errors.push(`${at} is not an object`); return; }
    for (const k of ['id', 'source', 'action', 'expected']) if (!str(b[k])) errors.push(`${at}.${k} is required`);
    if (!CLASSES.includes(b.class)) errors.push(`${at}.class must be one of ${CLASSES.join(', ')}`);
    if (!VERDICTS.includes(b.verdict)) errors.push(`${at}.verdict must be one of ${VERDICTS.join(', ')}`);
    if (b.class === 'judgment' && b.verdict === 'passed') errors.push(`${at}: a judgment behaviour is for the person; it cannot be passed by the browser`);
    if (b.observed !== undefined && (typeof b.observed !== 'string' || b.observed.length > MAX_OBSERVED)) errors.push(`${at}.observed must be text of at most ${MAX_OBSERVED} characters`);
  });
  if (ev.screenshots !== undefined && !opts.screenshots) errors.push('screenshots are recorded only when workflow.browser_evidence_screenshots is on');
  return errors;
}

/** `workflow.browser_evidence` and `workflow.browser_evidence_screenshots` from a parsed config. */
function browserEvidenceSettings(config) {
  const wf = (config && config.workflow) || {};
  return { enabled: wf.browser_evidence === true, screenshots: wf.browser_evidence_screenshots === true };
}

/**
 * The phase's browser evidence for UAT, or why it is not used.
 * @returns {{evidence: object|null, ignored: string|null, errors?: string[]}}
 */
function readBrowserEvidence(phaseDir, padded, { head = null, settings = { enabled: false, screenshots: false } } = {}) {
  const file = path.join(phaseDir, `${padded}${EVIDENCE_SUFFIX}`);
  if (!fs.existsSync(file)) return { evidence: null, ignored: 'none' };
  if (!settings.enabled) return { evidence: null, ignored: 'disabled' };
  let ev;
  try { ev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { evidence: null, ignored: 'unreadable' }; }
  const errors = validateBrowserEvidence(ev, settings);
  if (errors.length) return { evidence: null, ignored: 'invalid', errors };
  if (head && !String(head).toLowerCase().startsWith(String(ev.verified_commit).toLowerCase())) return { evidence: null, ignored: 'stale' };
  return { evidence: ev, ignored: null };
}

/** UAT text from evidence: the tests block body and the machine-checked section. */
function evidenceForUat(ev) {
  const tests = [];
  const checked = [];
  for (const b of ev.behaviors) {
    if (b.verdict === 'passed') { checked.push(`- ${b.action} → ${b.expected} (${b.source})`); continue; }
    const note = b.verdict === 'failed'
      ? ` (browser check failed; observed: ${String(b.observed || 'nothing recorded').replace(/\s+/g, ' ')})`
      : (b.verdict === 'not_checked' ? ' (not checked in the browser)' : '');
    tests.push({ name: b.action, expected: `${b.expected}${note}` });
  }
  const testsBody = tests.map((t, i) => `### ${i + 1}. ${t.name}\nexpected: ${t.expected}\nresult: [pending]`).join('\n\n');
  const checkedSection = checked.length
    ? `## Machine-checked\n\n_Checked in the browser at the recorded commit (\`${ev.verified_commit}\`); not tests, nothing to answer. Listed so you can see what was covered — it is not a coverage claim._\n\n${checked.join('\n')}\n`
    : '';
  return { testsBody, checkedSection, tests: tests.length, checked: checked.length };
}

/**
 * `pan-tools uat evidence <phase>`: validate the phase's browser evidence and say whether
 * UAT would use it. Exit 0 whatever the verdict; callers read `usable`.
 */
function cmdUatEvidence(cwd, phase, raw) {
  const { findPhaseInternal, execGit, output, error, toPosix } = require('./core.cjs');
  const { planningPath } = require('./utils.cjs');
  if (!phase) error('Usage: uat evidence <phase>');
  const info = findPhaseInternal(cwd, phase);
  if (!info) { output({ error: 'phase_not_found', phase }, raw, 'phase_not_found'); return; }
  const dir = path.join(cwd, info.directory);
  const padded = String(info.phase_number).split('.').map((p, i) => (i === 0 ? p.padStart(2, '0') : p)).join('.');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(planningPath(cwd, 'config.json'), 'utf8')); } catch { /* defaults */ }
  const head = execGit(cwd, ['rev-parse', 'HEAD']);
  const got = readBrowserEvidence(dir, padded, { head: head.exitCode === 0 ? head.stdout.trim() : null, settings: browserEvidenceSettings(cfg) });
  const file = toPosix(path.relative(cwd, path.join(dir, `${padded}${EVIDENCE_SUFFIX}`)));
  const out = { file, usable: !!got.evidence, ...(got.ignored ? { ignored: got.ignored } : {}), ...(got.errors ? { errors: got.errors } : {}) };
  output(out, raw, out.usable ? 'usable' : (got.ignored || 'unusable'));
}

module.exports = {
  cmdUatEvidence,
  EVIDENCE_SUFFIX, SCHEMA_VERSION, OUTCOMES, REASONS, VERDICTS, MAX_OBSERVED,
  validateBrowserEvidence, browserEvidenceSettings, readBrowserEvidence, evidenceForUat,
};

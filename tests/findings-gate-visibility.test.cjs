/**
 * What a workflow can see when it records a judge (field reports 2026-12-23, F10, F11,
 * F14).
 *
 * F10: a passing re-check that left earlier findings unanswered printed only `passed`
 * under --raw, so plan-phase went ahead on "12 unaddressed", and the workflows sent the
 * record's errors to /dev/null. F11: a check recorded past its loop's cap said nothing.
 * F14: on PASS_WITH_WARNINGS every open finding was deferred, so feedback showed the
 * accepted warnings as a backlog of open defects.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const F = require('../pan-wizard-core/bin/lib/findings.cjs');
const feedback = require('../pan-wizard-core/bin/lib/feedback.cjs');
const { execFileSync } = require('child_process');
const { createTempProject, cleanup } = require('./helpers.cjs');

const TOOLS = path.join(__dirname, '..', 'pan-wizard-core', 'bin', 'pan-tools.cjs');
function runPanTools(args, cwd) {
  try { return { success: true, output: execFileSync(process.execPath, [TOOLS, ...args], { cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }) }; } catch (e) { return { success: false, output: String(e.stdout || ''), error: String(e.stderr || e.message) }; }
}

const FENCE = '`'.repeat(3);
const block = (agent, verdict, outcome, findings = [], resolutions) => `## Check\n\n${FENCE}pan-verdict\n${JSON.stringify({ contract: '1.0', agent, phase: '03', verdict, outcome, findings, ...(resolutions ? { resolutions } : {}) })}\n${FENCE}\n`;
const issue = (n, severity = 'medium') => ({ class: 'quality', severity, where: `src/a${n}.ts:${n}`, summary: `issue number ${n} in module a${n}` });

let dir;
beforeEach(() => {
  dir = createTempProject();
  fs.mkdirSync(path.join(dir, '.planning', 'phases', '03-auth'), { recursive: true });
});
afterEach(() => cleanup(dir));

function writeCheck(name, text) {
  const f = path.join(dir, '.planning', 'phases', '03-auth', name);
  fs.writeFileSync(f, text);
  return path.relative(dir, f);
}

describe('findings record --raw shows a pass that left findings unanswered', () => {
  test('a second line `unaddressed N`, and the plain word when nothing is left', () => {
    const first = writeCheck('03-plan-check.md', block('pan-plan-checker', 'issues_found', 'fail', [issue(1), issue(2)]));
    const r1 = runPanTools(['findings', 'record', '--phase', '3', '--agent', 'pan-plan-checker', '--file', first, '--raw'], dir);
    assert.equal(r1.output.trim(), 'issues_found');

    const second = writeCheck('03-plan-check.md', block('pan-plan-checker', 'passed', 'pass') + '\nre-check\n');
    const r2 = runPanTools(['findings', 'record', '--phase', '3', '--agent', 'pan-plan-checker', '--file', second, '--raw'], dir);
    assert.equal(r2.success, true, r2.error);
    assert.deepEqual(r2.output.trim().split(/\r?\n/), ['passed', 'unaddressed 2']);

    const ids = F.listFindings(dir).findings.map((f) => f.id);
    const third = writeCheck('03-plan-check.md', block('pan-plan-checker', 'passed', 'pass', [], ids.map((id) => ({ id, status: 'resolved', evidence: 'checked the plan again' }))) + '\nthird\n');
    const r3 = runPanTools(['findings', 'record', '--phase', '3', '--agent', 'pan-plan-checker', '--file', third, '--raw'], dir);
    assert.equal(r3.output.trim(), 'passed');
  });

  test('a failing verdict prints its word alone, whatever is unaddressed', () => {
    assert.equal(F.rawRecordLine({ verdict: 'issues_found', outcome: 'fail', unaddressed: ['f_1'] }), 'issues_found');
    assert.equal(F.rawRecordLine({ verdict: 'PASS_WITH_WARNINGS', outcome: 'pass', unaddressed: ['f_1', 'f_2', 'f_3'] }), 'PASS_WITH_WARNINGS\nunaddressed 3');
    assert.equal(F.rawRecordLine({ outcome: 'pass', unaddressed: [] }), 'pass');
  });
});

describe('a check recorded past its loop cap warns', () => {
  test('the third design check is over the cap of two, the second is not', () => {
    const rec = (i) => F.recordVerdict(dir, { phase: '03', agent: 'pan-design-checker', text: block('pan-design-checker', 'GAPS', 'fail', [issue(i)]) + `\nrun ${i}\n` });
    assert.ok(!rec(1).warnings.some((w) => w.startsWith('attempt_over_cap')));
    assert.ok(!rec(2).warnings.some((w) => w.startsWith('attempt_over_cap')));
    const third = rec(3);
    assert.equal(third.attempt, 3);
    assert.ok(third.warnings.some((w) => w.startsWith('attempt_over_cap: attempt 3 of pan-design-checker')), JSON.stringify(third.warnings));
  });

  test('the reviewer has no cap', () => {
    for (let i = 1; i <= 5; i++) {
      const r = F.recordVerdict(dir, { phase: '03', text: block('pan-reviewer', 'NEEDS_FIXES', 'fail', [issue(i, 'high')]) + `\nrun ${i}\n` });
      assert.ok(!r.warnings.some((w) => w.startsWith('attempt_over_cap')));
    }
  });
});

describe('PASS_WITH_WARNINGS: accepted warnings are not a deferred backlog', () => {
  test('dispose --severity takes only the named severities, and rejects an unknown one', () => {
    F.recordVerdict(dir, { phase: '03', text: block('pan-reviewer', 'PASS_WITH_WARNINGS', 'pass', [issue(1, 'info'), issue(2, 'low'), issue(3, 'medium')]) });
    const bad = F.disposeFindings(dir, { phase: '03', agent: 'pan-reviewer', open: true, severity: 'info,trivial', as: 'decision', reason: 'x' });
    assert.equal(bad.error, 'invalid_severity');
    const acc = runPanTools(['findings', 'dispose', '--phase', '03', '--agent', 'pan-reviewer', '--open', '--severity', 'info,low', '--as', 'decision', '--reason', 'accepted at review: PASS_WITH_WARNINGS'], dir);
    assert.equal(acc.success, true, acc.error);
    assert.equal(JSON.parse(acc.output).disposed.length, 2);
    F.disposeFindings(dir, { phase: '03', agent: 'pan-reviewer', open: true, as: 'deferred', reason: 'deferred at review: PASS_WITH_WARNINGS' });
    const byStatus = Object.fromEntries(F.listFindings(dir).findings.map((f) => [f.severity, f.status]));
    assert.deepEqual(byStatus, { info: 'decision', low: 'decision', medium: 'deferred' });
  });

  test('feedback counts them as accepted warnings, old deferred records included', () => {
    F.recordVerdict(dir, { phase: '03', text: block('pan-reviewer', 'PASS_WITH_WARNINGS', 'pass', [1, 2, 3, 4, 5, 6].map((n) => issue(n, n <= 3 ? 'info' : 'medium'))) });
    const [a, b, c, d, e, g] = F.listFindings(dir).findings.map((f) => f.id);
    F.disposeFindings(dir, { ids: [a, b], as: 'deferred', reason: 'accepted at review: PASS_WITH_WARNINGS' }); // records written by 3.50 and earlier
    F.disposeFindings(dir, { ids: [c], as: 'decision', reason: 'accepted at review: PASS_WITH_WARNINGS' });
    F.disposeFindings(dir, { ids: [d, e], as: 'deferred', reason: 'deferred at review: PASS_WITH_WARNINGS' });
    F.disposeFindings(dir, { ids: [g], as: 'deferred', reason: 'waiting on the vendor fix' });
    const m = feedback.collect(dir, {});
    const q = m.judges['pan-reviewer'].by_class.quality;
    assert.equal(q.accepted, 3);
    assert.equal(q.deferred, 3);
    assert.equal(q.decision || 0, 0);
    assert.match(feedback.render(m), /accepted warning/);
  });
});

describe('the workflows no longer hide a failed record', () => {
  test('no shipped prompt sends `findings record` output to /dev/null', () => {
    const root = path.join(__dirname, '..');
    const files = [
      ...['commands/pan', 'agents', 'pan-wizard-core/workflows', 'pan-wizard-core/references'].flatMap((d) => fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith('.md')).map((f) => path.join(root, d, f))),
    ];
    const hits = [];
    for (const f of files) {
      for (const [i, line] of fs.readFileSync(f, 'utf-8').split(/\r?\n/).entries()) {
        if (/findings record\b/.test(line) && /2>\s*\/dev\/null/.test(line)) hits.push(`${path.relative(root, f)}:${i + 1}`);
      }
    }
    assert.deepEqual(hits, []);
  });
});

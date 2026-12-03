'use strict';
/**
 * The phase gate (program V1): may this phase be marked complete?
 *
 * Every guarantee at the end of PAN's loop used to be a sentence in a workflow:
 * "do not advance unless the verification passed", "reconcile before advancing".
 * The model skipped one (exec-phase's `--no-transition` path never ran reconcile at
 * all), and `phase complete` marked the phase done regardless. The gate puts those
 * rules in code, in one function every caller uses: `phase complete`, the native
 * exec-waves script, and the MCP merge request.
 *
 * Refusal reasons, one code per class:
 *   no_plans · missing_summary · no_verification · verification_unreadable ·
 *   verification_failed (V9 lowering included) · human_needed_unapproved ·
 *   verification_stale · reconcile_contradiction · test_failed · open_findings ·
 *   stubs_found · integrity_violation
 *
 * What the gate could not check is listed in `not_checked`, never refused on:
 * a skipped test gate, an unknown freshness, no git, no plan commits, the verifier
 * switched off. `workflow.phase_gate` is `enforce` (the default since V1E: refuse
 * unless `--force --reason`, which records a decision) or `warn` (report and proceed).
 */
const fs = require('fs');
const path = require('path');
const { findPhaseInternal, safeReadFile, loadConfig, output, error } = require('./core.cjs');
const { isVerificationFile } = require('./constants.cjs');
const { planningPath } = require('./utils.cjs');

const MODES = Object.freeze(['warn', 'enforce']);
const SERIOUS = new Set(['critical', 'high']);

/** `workflow.phase_gate` from config.json: `warn`, or (anything else, absent included) `enforce`. */
function gateMode(cwd) {
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(planningPath(cwd, 'config.json'), 'utf-8')); } catch { /* defaults */ }
  const v = cfg && cfg.workflow && cfg.workflow.phase_gate;
  return MODES.includes(v) ? v : 'enforce';
}

/**
 * @param {string} cwd
 * @param {string|number} phase
 * @param {{mode?: 'warn'|'enforce'}} [opts]
 * @returns {{phase, mode, ok, reasons: Array<{code, detail}>, facts: Object, not_checked: Array<{check, reason}>}|{error, reason}}
 */
function phaseGate(cwd, phase, opts = {}) {
  const info = findPhaseInternal(cwd, phase);
  if (!info || !info.found) return { error: 'phase_not_found', reason: `no phase directory for phase ${phase}` };
  const V = require('./verdict.cjs');
  const F = require('./findings.cjs');
  const { reconcilePhase, verificationFreshness, scanStubs } = require('./verify.cjs');
  const { committedFiles, refreshCheck } = require('./verify-scope.cjs');
  const { checkTestIntegrity } = require('./verify-integrity.cjs');
  const TG = require('./test-gate.cjs');

  const mode = MODES.includes(opts.mode) ? opts.mode : gateMode(cwd);
  const reasons = [];
  const notChecked = [];
  const facts = {};
  const refuse = (code, detail, extra = {}) => reasons.push({ code, detail, ...extra });
  const skip = (check, reason) => notChecked.push({ check, reason });
  const phaseNumber = info.phase_number || String(phase);
  const dir = path.join(cwd, info.directory);

  // 1. Every plan has a summary.
  const plans = info.plans || [];
  const incomplete = info.incomplete_plans || [];
  facts.plans = `${plans.length - incomplete.length}/${plans.length}`;
  if (!plans.length) refuse('no_plans', 'the phase has no plans: it was never planned, so there is nothing to verify or complete');
  else if (incomplete.length) refuse('missing_summary', `${incomplete.length} plan(s) have no summary: ${incomplete.join(', ')}`, { plans: incomplete });

  // 2. A passing verification (with code facts applied, V9).
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* unreadable reads as empty */ }
  const verFile = names.filter(isVerificationFile).sort().pop();
  const verifierOn = loadConfig(cwd).verifier !== false;
  if (!verFile) {
    // A phase with no plans has nothing to verify: no_plans is the one refusal, so the
    // next step it names (plan it, or remove it) is the only one shown.
    if (!plans.length) skip('verification', 'the phase has no plans');
    else if (verifierOn) refuse('no_verification', 'the phase has no verification');
    else skip('verification', 'workflow.verifier is off');
  } else {
    // The engine's test run (V2) is a code fact: a failed run lowers a written pass.
    const run = TG.readTestRun(cwd, phaseNumber);
    const parsed = V.parseVerdictText(safeReadFile(path.join(dir, verFile)) || '', { agent: 'pan-verifier', phase: phaseNumber, facts: TG.testRunFacts(cwd, phaseNumber) });
    if (!parsed.ok) {
      refuse('verification_unreadable', `${verFile}: ${parsed.reason}`);
    } else {
      const v = parsed.verdict;
      const fm = V.verdictFromVerificationFrontmatter(safeReadFile(path.join(dir, verFile)) || '') || {};
      facts.verification = v.verdict;
      // The verification's own word, else the engine's record of the run.
      const gate = fm.test_gate || (run && run.status) || null;
      facts.test_gate = gate;
      if (run) facts.test_run = run.status;
      if (parsed.lowered_by && parsed.lowered_by.length) facts.lowered_by = parsed.lowered_by;
      if (gate === 'failed') refuse('test_failed', fm.test_gate === 'failed' ? 'the verification records test_gate: failed' : `the engine's test run failed: ${run.reason || 'see the test-run record'}`);
      else if (gate === 'skipped') skip('tests', fm.test_gate ? 'the test gate was skipped' : (run.reason || 'the test gate was skipped'));
      else if (!gate) skip('tests', 'the verification does not record its test gate');
      if (v.outcome === 'fail') {
        refuse('verification_failed', `the verification is ${v.verdict}${v.agent_verdict ? ` (the verifier wrote ${v.agent_verdict})` : ''}`);
      } else if (v.outcome === 'needs_human') {
        const human = F.listFindings(cwd, { phase: phaseNumber, agent: 'pan-verifier', class: 'human' }).findings;
        const unapproved = human.filter((f) => f.status !== 'decision');
        if (unapproved.length || !human.length) {
          refuse('human_needed_unapproved', `${unapproved.length || 'the'} human verification item(s) have no recorded approval; record it with \`findings dispose <id> --as decision --reason "<what was checked>"\``, { ids: unapproved.map((f) => f.id) });
        }
      }
    }
  }

  // 3. The verification still describes the code.
  if (verFile) {
    const fresh = verificationFreshness(cwd, phaseNumber, info);
    facts.freshness = fresh.state;
    if (fresh.state === 'stale') {
      // Comment-only, committed changes can be moved past cheaply (`verify refresh`);
      // anything else needs the verifier again. The gate refuses either way.
      const pre = refreshCheck(cwd, fresh);
      refuse('verification_stale', `files changed since the verified commit: ${(fresh.changed_since || []).slice(0, 5).join(', ')}`, { changed_since: fresh.changed_since, comment_only: !pre.error });
    }
    else if (fresh.state === 'unknown') skip('freshness', fresh.reason || 'unknown');
  }

  // 4. The written verdict agrees with the mechanical checks.
  if (verFile) {
    const rec = reconcilePhase(cwd, phaseNumber);
    facts.reconciled = rec.reconciled;
    if (!rec.reconciled) refuse('reconcile_contradiction', rec.contradictions.join('; '), { contradictions: rec.contradictions });
  }

  // 5. No critical or high finding left open without a disposition.
  const open = F.listFindings(cwd, { phase: phaseNumber, status: 'open' }).findings
    .filter((f) => SERIOUS.has(f.severity) && f.class !== 'human');
  facts.open_serious_findings = open.length;
  if (open.length) refuse('open_findings', `${open.length} critical/high finding(s) are open: dispose each (\`findings dispose <id> --as fixed|deferred|dismissed|decision --reason "…"\`) or fix it`, { ids: open.map((f) => f.id) });

  // 6. No stub in the files the phase committed.
  const committed = committedFiles(cwd, phaseNumber);
  if (!committed.git) {
    skip('stubs', 'git is unavailable');
  } else {
    const files = [...committed.files].filter((f) => fs.existsSync(path.join(cwd, f)));
    const stubs = scanStubs(cwd, { files });
    facts.stubs_blocking = stubs.blocking;
    if (stubs.blocking) refuse('stubs_found', `${stubs.blocking} stub marker(s) in committed files: ${stubs.findings.filter((s) => s.severity === 'high').slice(0, 3).map((s) => `${s.file}:${s.line}`).join(', ')}`);
  }

  // 7. The phase did not weaken its own tests.
  const integrity = checkTestIntegrity(cwd, phaseNumber);
  if (integrity.error || !integrity.checked) {
    skip('test_integrity', integrity.reason || integrity.error);
  } else {
    facts.test_integrity = integrity.ok ? 'clean' : 'violated';
    if (!integrity.ok) refuse('integrity_violation', integrity.violations.slice(0, 3).map((x) => `${x.code} ${x.file}`).join('; '), { violations: integrity.violations });
  }

  for (const r of reasons) r.next = nextStep(r, phaseNumber);
  // The one command to run next: the first refusal's (they are pushed in the order a
  // phase moves through them: plan, execute, verify, then the checks on the result).
  const next = reasons.length ? reasons[0].next : `pan-tools phase complete ${unpad(phaseNumber)}`;
  return { phase: phaseNumber, mode, ok: reasons.length === 0, reasons, next, facts, not_checked: notChecked };
}

/**
 * The single next command for a refusal, so a caller is never left re-running the
 * gate on a phase that has not changed (field reports on 3.45.0: no_plans was the
 * most common refusal in nine projects, and the refusal did not say what to do).
 * @param {{code: string, comment_only?: boolean}} r
 * @param {string} n - the phase number
 * @returns {string}
 */
function nextStep(r, phase) {
  const n = String(phase).replace(/^0+(?=\d)/, ''); // the roadmap's spelling: "3", not "03"
  switch (r.code) {
    case 'no_plans': return `/pan:plan-phase ${n} (or /pan:remove-phase ${n} if the phase is no longer wanted)`;
    case 'missing_summary': return `/pan:exec-phase ${n} (runs the plans that have no summary)`;
    case 'no_verification':
    case 'verification_unreadable':
    case 'reconcile_contradiction': return `/pan:verify-phase ${n}`;
    case 'verification_stale': return r.comment_only
      ? `pan-tools verify refresh ${n} --reason "<what changed>" (only comments changed since the verification)`
      : `/pan:verify-phase ${n} (code changed since the verification; pan-tools verify refresh ${n} --reason "<what changed>" covers committed comment-only edits)`;
    case 'verification_failed': return `/pan:plan-phase ${n} --gaps, then /pan:exec-phase ${n} --gaps-only`;
    case 'test_failed': return `fix the failing tests, then /pan:verify-phase ${n}`;
    case 'human_needed_unapproved': return 'check the human items, then pan-tools findings dispose <id> --as decision --reason "<what was checked>"';
    case 'open_findings': return `pan-tools findings list --phase ${n} --status open, then fix or dispose each`;
    case 'stubs_found': return `replace the stubs, then /pan:verify-phase ${n}`;
    case 'integrity_violation': return `pan-tools verify test-integrity ${n}, then restore the weakened tests`;
    default: return `pan-tools phase gate ${n}`;
  }
}

/**
 * `--force --reason`: complete past the gate, on the record. Every open finding the
 * gate counted gets a `decision` disposition with the reason, and the trace logs it.
 */
function recordGateOverride(cwd, gate, reason) {
  const F = require('./findings.cjs');
  const ids = [];
  for (const r of gate.reasons) for (const id of r.ids || []) if (!ids.includes(id)) ids.push(id);
  const disposed = ids.length ? F.disposeFindings(cwd, { ids, as: 'decision', reason: `phase completed past the gate: ${reason}` }) : { disposed: [] };
  try {
    require('./optimize.cjs').logTraceEvent(cwd, {
      type: 'decision', category: 'phase_gate_forced', agent: 'orchestrator', phase: gate.phase,
      description: `phase ${gate.phase} completed past the gate (${gate.reasons.map((r) => r.code).join(', ')}): ${reason}`,
      impact: 'major', context: { reasons: gate.reasons.map((r) => r.code), reason },
    });
  } catch { /* telemetry is best effort */ }
  return { reason, refused_by: gate.reasons.map((r) => r.code), disposed: disposed.disposed || [] };
}

function cmdPhaseGate(cwd, phase, raw, opts = {}) {
  if (!phase) error('Usage: phase gate <N> [--mode warn|enforce]');
  const r = phaseGate(cwd, phase, opts);
  if (r.error) { output(r, raw); return; }
  output(r, raw, r.ok ? 'pass' : 'refuse', r.ok ? 0 : 1);
}

/**
 * The phase numbers the roadmap has ticked (`- [x] … Phase N`), unpadded, from
 * roadmap.md and the shipped-phase archive roadmap compaction writes.
 * @returns {Set<string>}
 */
function tickedPhases(cwd) {
  const { ROADMAP_FILE } = require('./constants.cjs');
  const ticked = new Set();
  for (const name of [ROADMAP_FILE, 'roadmap-history.md']) {
    const text = safeReadFile(planningPath(cwd, name)) || '';
    for (const m of text.matchAll(/^\s*-\s*\[[xX]\]\s*.*?Phase\s+0*(\d+(?:\.\d+)*)/gim)) ticked.add(m[1]);
  }
  return ticked;
}

const unpad = (n) => String(n).replace(/^0+(?=\d)/, '');

/**
 * Every open phase (a directory the roadmap has not ticked), with the gate's verdict
 * and the single command that moves it on. Read-only: it never plans, removes or
 * rewrites a phase. `hygiene scan` lists it; `feedback` counts from it.
 * @returns {{phases: Array<{phase, directory, state: 'ready'|'unplanned'|'blocked', blocked_by: string[], next: string}>, completed: number}}
 */
function phaseStates(cwd) {
  const { comparePhaseNum } = require('./core.cjs');
  const { withCommitLogCache } = require('./verify-scope.cjs');
  let names = [];
  try { names = fs.readdirSync(planningPath(cwd, 'phases'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { /* no phases */ }
  const dirs = names.map((name) => ({ name, num: (name.match(/^(\d+(?:\.\d+)*)/) || [])[1] || null }))
    .filter((d) => d.num)
    .sort((a, b) => comparePhaseNum(a.num, b.num));
  const ticked = tickedPhases(cwd);
  const phases = [];
  let completed = 0;
  withCommitLogCache(() => {
    for (const d of dirs) {
      if (ticked.has(unpad(d.num))) { completed++; continue; }
      let g;
      try { g = phaseGate(cwd, d.num, { mode: 'warn' }); } catch { continue; }
      if (!g || g.error) continue;
      const codes = g.reasons.map((r) => r.code);
      phases.push({
        phase: g.phase,
        directory: d.name,
        state: g.ok ? 'ready' : codes[0] === 'no_plans' ? 'unplanned' : 'blocked',
        blocked_by: codes,
        next: g.next,
      });
    }
  });
  return { phases, completed };
}

module.exports = { phaseGate, phaseStates, tickedPhases, nextStep, recordGateOverride, gateMode, cmdPhaseGate, MODES };

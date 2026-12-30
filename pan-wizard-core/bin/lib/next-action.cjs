'use strict';
/**
 * One next-action router (program L7): `pan-tools next-action`.
 *
 * progress, resume and transition each kept their own routing table over the same
 * facts. They now ask this verb, which reads the disk (roadmap.md and the phase
 * directories) into the snapshot the MCP orchestrator's state machine
 * (mcp/orchestrator.cjs `nextAction`) keys on, and maps its decision to the command
 * that carries it out.
 *
 * Run facts on disk: a phase is `verified` when it has a verification file, and
 * finished (`merged` in the state machine's words) when its roadmap checkbox is ticked,
 * which `phase complete` does. Two interactive routes come before the machine: diagnosed
 * UAT gaps are planned first, and a project between milestones (roadmap but no
 * requirements.md) starts the next one.
 */

const fs = require('fs');
const path = require('path');
const { output } = require('./core.cjs');
const { planningPath } = require('./utils.cjs');
const { enumerateRoadmapPhases, enrichPhaseWithDiskStatus } = require('./roadmap.cjs');
const { nextAction } = require('../../mcp/orchestrator.cjs');

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function phaseDir(cwd, number) {
  const root = path.join(planningPath(cwd), 'phases');
  const num = String(number);
  const padded = num.includes('.') ? num : num.padStart(2, '0');
  try {
    const d = fs.readdirSync(root, { withFileTypes: true })
      .find((e) => e.isDirectory() && (e.name === padded || e.name.startsWith(`${padded}-`) || e.name.startsWith(`${num}-`)));
    return d ? path.join(root, d.name) : null;
  } catch { return null; }
}

function listDir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}

/**
 * The state machine's snapshot, read from disk.
 * @returns {{phases: Array<{number, status, verified, merged, uat_gaps, gaps_found?}>, roadmap: boolean, requirements: boolean}}
 */
function diskSnapshot(cwd) {
  const planning = planningPath(cwd);
  let content = null;
  try { content = fs.readFileSync(path.join(planning, 'roadmap.md'), 'utf8').replace(/\r\n/g, '\n'); } catch {}
  const requirements = fs.existsSync(path.join(planning, 'requirements.md'));
  if (content === null) return { phases: [], roadmap: false, requirements };
  const phases = enumerateRoadmapPhases(content).map((raw) => {
    const p = enrichPhaseWithDiskStatus(cwd, raw);
    const dir = phaseDir(cwd, p.number);
    const files = dir ? listDir(dir) : [];
    const ticked = new RegExp(`-\\s*\\[x\\]\\s*.*Phase\\s+${escapeRegex(p.number)}\\b`, 'i').test(content);
    const uatGaps = files.filter((f) => /uat\.md$/i.test(f)).some((f) => {
      try { return /^status:\s*diagnosed\s*$/m.test(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return false; }
    });
    const verification = files.filter((f) => f === 'verification.md' || f.endsWith('-verification.md')).sort().pop();
    let gapsFound = false;
    try { gapsFound = !!verification && /^status:\s*["']?gaps_found\b/m.test(fs.readFileSync(path.join(dir, verification), 'utf8')); } catch { /* unreadable: the gate reports it */ }
    return {
      number: p.number,
      status: p.disk_status === 'no_directory' ? 'empty' : p.disk_status,
      verified: !!verification,
      ...(gapsFound ? { gaps_found: true } : {}),
      merged: ticked,
      uat_gaps: uatGaps,
    };
  });
  return { phases, roadmap: true, requirements };
}

const COMMANDS = {
  plan: (n) => `/pan:plan-phase ${n}`,
  execute: (n) => `/pan:exec-phase ${n}`,
  verify: (n) => `/pan:verify-phase ${n}`,
  complete_phase: (n) => `pan-tools phase complete ${n}`,
  plan_gaps: (n) => `/pan:plan-phase ${n} --gaps`,
  audit_milestone: () => '/pan:milestone-audit',
  new_milestone: () => '/pan:milestone-new',
  new_project: () => '/pan:new-project',
};

/**
 * Decide the next step for the project at `cwd`.
 * @returns {{action: string, phase: string|null, reason: string, command: string|null, done: boolean}}
 */
function routeNextAction(cwd) {
  const snap = diskSnapshot(cwd);
  const result = (action, phase, reason, done = false) => ({
    action, phase: phase == null ? null : String(phase), reason,
    command: COMMANDS[action] ? COMMANDS[action](phase) : null, done,
  });
  if (!snap.roadmap) return result('new_project', null, 'no_roadmap');
  if (!snap.requirements) return result('new_milestone', null, 'between_milestones');

  const open = snap.phases.find((p) => !(p.verified && p.merged));
  if (open && open.uat_gaps) return result('plan_gaps', open.number, 'uat_gaps_diagnosed');

  const d = nextAction({ phases: snap.phases });
  if (d.action === 'request_merge') {
    // `phase complete` refuses a phase whose verifier found gaps, so that is no next step:
    // plan the gaps, or verify again when the code changed since that verdict.
    if (open && String(open.number) === String(d.args.phase) && open.gaps_found) {
      const stale = require('./verify-scope.cjs').verificationFreshness(cwd, open.number).state === 'stale';
      return stale ? result('verify', d.args.phase, 'verification_stale') : result('plan_gaps', d.args.phase, 'verification_gaps_found');
    }
    return result('complete_phase', d.args.phase, d.reason);
  }
  if (d.action === 'stop' && d.reason === 'all_complete') return result('audit_milestone', null, 'all_phases_complete');
  if (d.action === 'stop') return result('stop', null, d.reason, d.done);
  return result(d.action, d.args && d.args.phase, d.reason);
}

/**
 * The next step the user should take: an open pause waiting for a person first (a
 * question asked before the session ended is asked again), then an open focus cycle
 * or a stale focus run (spec D5), then the phase router. Autodev calls routeNextAction directly: it refuses
 * to start beside focus work, so it never needs this layer.
 * @returns {{action, phase, reason, command, done, focus?}}
 */
function nextStep(cwd) {
  const pause = require('./pause.cjs').pauseNextStep(cwd);
  if (pause) return { action: pause.action, phase: null, reason: pause.reason, command: pause.command, done: false, detail: pause.detail, pause: pause.pause, open_pauses: pause.open_pauses };
  const focus = require('./focus.cjs');
  const fa = focus.focusActivity(cwd);
  const step = focus.focusNextStep(fa);
  if (step) return { action: step.action, phase: null, reason: step.reason, command: step.command, done: false, detail: step.detail, focus: fa };
  return routeNextAction(cwd);
}

function cmdNextAction(cwd, raw) {
  const r = nextStep(cwd);
  output(r, raw, r.command || r.action);
}

module.exports = { diskSnapshot, routeNextAction, nextStep, cmdNextAction };

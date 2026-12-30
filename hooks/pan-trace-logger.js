#!/usr/bin/env node
// pan-trace-logger — SubagentStop hook (v3.5+), and Interrupt on Claude Code.
//
// Fires alongside pan-cost-logger on every SubagentStop event. In a PAN project
// (see isPanProject — M62) it ensures a day-scoped trace session exists and
// appends a completion event to it. This is the automatic instrumentation layer
// of the circular optimization loop — no extra user action required. Outside a
// PAN project the hook no-ops, so a global install does not create .planning/
// trace artifacts in every repo the user opens.
//
// Events logged per subagent:
//   - completion: agent finished, tokens used, exit status, tool calls/failures
//   - redundancy: detected when the same agent type ran twice in this session
//     with similar token counts (rough heuristic for repeated work)
//   - tool_error: a failed tool call inside the subagent's own transcript
//     (evidence loop, ADR-0049), grouped per spawn, redacted, capped
//
// Logged per interrupted turn (Claude Code 2.1.335+, main conversation only):
//   - interrupt: who stopped the turn (user, session, system) and why
//
// Errors are swallowed — this hook must never block the main agent loop.

const fs = require('fs');
const os = require('os');
const path = require('path');

// ─── R39: one run per hook when Claude and Copilot share a project ───────────
// Copilot CLI also runs the hooks in a repository's .claude/settings.json and
// .claude/settings.local.json. Measured 2026-09-26 (Copilot CLI 1.0.88, repository
// hooks loaded): in a project with both the Claude and the Copilot install, every
// PAN hook ran twice under Copilot — once from .github/hooks/pan.json, once from the
// Claude settings. The Copilot project copy (this file under .github/hooks) steps
// aside whenever the project's Claude settings register the same script, so the hook
// runs once, and runs again from here the moment the Claude registration is gone.
// Both files are repository hooks to Copilot and load under the same trust rule, so
// deferring never leaves zero. Only this copy defers: Claude Code never reads
// .github/hooks, Gemini and Codex never read .claude/settings.json, and a global
// Copilot copy loads where repository hooks may not. Identical in every hook
// Copilot registers — tests/copilot-hook-dedupe.test.cjs pins the copies.
function deferToClaudeRegistration(projectDir, hookFile = __filename) {
  // Assembled, not written as a literal: the installer rewrites every quoted .claude
  // literal in a hook copy to that runtime's own directory, and this one must stay Claude's.
  const claudeDir = ['.', 'claude'].join('');
  try {
    const hooksDir = path.dirname(hookFile);
    if (path.basename(hooksDir) !== 'hooks' || path.basename(path.dirname(hooksDir)) !== '.github') return false;
    if (typeof projectDir !== 'string' || !projectDir) return false;
    const script = path.basename(hookFile);
    for (const name of ['settings.json', 'settings.local.json']) {
      let settings;
      try { settings = JSON.parse(fs.readFileSync(path.join(projectDir, claudeDir, name), 'utf8')); } catch { continue; }
      const events = settings && typeof settings.hooks === 'object' ? settings.hooks : null;
      if (!events) continue;
      for (const groups of Object.values(events)) {
        if (!Array.isArray(groups)) continue;
        for (const group of groups) {
          const handlers = group && Array.isArray(group.hooks) ? group.hooks : [];
          if (handlers.some((h) => h && typeof h.command === 'string' && h.command.includes(script))) return true;
        }
      }
    }
  } catch { /* fail open: run this copy */ }
  return false;
}
const crypto = require('crypto');
/**
 * Which planning tree this hook acts on.
 *
 * Mirrors pan-wizard-core/bin/lib/planning-root.cjs, which hooks cannot require
 * (they are standalone and run inside the host runtime). Every PAN hook that
 * reads the planning tree carries an identical copy — if the CLI is pointed at a track while a hook still writes to
 * `.planning/`, that tree's telemetry lands in the wrong place.
 *
 * Env only — a hook gets no argv. A value that escapes the project root is
 * ignored rather than honoured: a bad value degrades to the default, never
 * writes outside the project.
 */
function planningDirName() {
  const raw = process.env.PAN_PLANNING_DIR || '';
  if (raw.trim()) {
    const rel = raw.trim().replace(/\\/g, '/');
    const bad = rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)
      || rel.split('/').includes('..');
    if (!bad) return rel;
  }
  const track = (process.env.PAN_TRACK || '').trim();
  if (track && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(track)) {
    return `.planning/tracks/${track}`;
  }
  return '.planning';
}

/**
 * The project folder a session is in: the nearest folder up from `cwd` that holds the planning
 * tree, no further than the repository root, and never the home folder or one that every user
 * of the computer can write to (`/tmp`): what is in there may not be this project's.
 * A host sends the folder the session is in at that moment, so after a `cd` the tree is above
 * it. `cwd` when there is none.
 */
function projectRoot(cwd) {
  const home = require('os').homedir();
  for (let d = path.resolve(cwd), below = ''; d !== below; below = d, d = path.dirname(d)) {
    if (!path.relative(home, d)) break;
    if (below && process.platform !== 'win32' && (fs.statSync(d, { throwIfNoEntry: false })?.mode & 0o002)) break;
    if (fs.existsSync(path.join(d, planningDirName()))) return d;
    if (fs.existsSync(path.join(d, '.git'))) break;
  }
  return cwd;
}

/** Absolute path inside the active planning tree. */
function planningPath(cwd, ...segments) {
  return path.join(cwd, ...planningDirName().split('/'), ...segments);
}

// Runtime config dirs a local PAN install lands in (mirrors installer getDirName).
// Every runtime PAN installs into, by config-directory name. Built from the runtime
// names rather than written as literals on purpose: the installer templates a hook by
// rewriting the string `'.claude'`, including a catch-all for unanchored occurrences,
// which rewrote this list too — a Codex install shipped `.codex` twice and no `.claude`
// at all, so this predicate stopped recognising a Claude-only project (2026-09-17).
// This list is runtime-AGNOSTIC and must survive the install byte for byte.
const PAN_RUNTIME_DIRS = ['claude', 'codex', 'gemini', 'opencode', 'github', 'pi'].map((r) => `.${r}`);

// M62: only instrument actual PAN projects. A global-install hook fires in EVERY
// repo the user opens; without this gate it silently creates .planning/
// optimization + trace artifacts in non-PAN repos. A project counts as PAN if it
// already has a .planning/ tree (a /pan command created it) OR carries a local
// PAN install (a manifest / core payload under a runtime config dir — covers a
// fresh local install before any .planning/ exists). Global installs in a plain
// repo match neither, so the hook no-ops. Best-effort — never throws.
function isPanProject(cwd) {
  try {
    if (!cwd) return false;
    if (fs.existsSync(planningPath(cwd))) return true;
    for (const d of PAN_RUNTIME_DIRS) {
      if (fs.existsSync(path.join(cwd, d, 'pan-file-manifest.json'))) return true;
      if (fs.existsSync(path.join(cwd, d, 'pan-wizard-core'))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// Resolved per call via planningDirName() so a track-scoped run traces into
// its own tree; kept as a name for the code paths that only need the label.
const PLANNING_DIR = planningDirName();

// Telemetry FILLS a planning tree; it never brings one into existence. isPanProject
// above also accepts a bare install marker, which is right for "is PAN here" but wrong
// as a licence to write: a global-install hook fires in every repo the user opens, and
// scaffolding `.planning/` on the marker alone made repos that had merely installed PAN
// look like half-built projects to `validate health` and `hygiene scan` — five of the
// fourteen field projects swept on 2026-09-17 had a planning tree no /pan command ever
// created. Before the first /pan command there is no project to attribute a run to, so
// the honest record is no record. Best-effort — never throws.
function hasPlanningTree(cwd) {
  try {
    return !!cwd && fs.existsSync(planningPath(cwd));
  } catch {
    return false;
  }
}

const OPTIMIZE_DIR = 'optimization';
const TRACES_DIR = 'traces';
const CURRENT_SESSION_FILE = 'current-session';
const TRACE_EVENT_FILE = 'trace.jsonl';

// Trace event schema version. v3 added the per-invocation `event_sig`
// discriminator to the completion event's context; v4 added `agent_id` and the
// `agent-transcript` token source (both in lockstep with pan-cost-logger.js, whose
// ledger rows gained the same fields). v5 is this hook's alone: `tool_calls` and
// `tool_errors` on the completion and the `error/tool_error` event. The cost
// ledger's rows did not change, so pan-cost-logger stays at 4. v6 (test cadence,
// docs/specs/test_cadence_featureai.md C0) adds `test_runs`, `test_ms`,
// `test_output_chars` and `test_reruns_without_edit` to the completion.
const SCHEMA_V = 6;

// YYYYMMDD stamp for a Date (the day-scope of an auto-session id).
function dayStamp(d) {
  return d.toISOString().replace(/[-:T]/g, '').slice(0, 8);
}

// Duration of a transcript slice from its first→last record timestamp; null when
// either bound is missing/unparseable (never a fabricated 0).
function durationFromSpan(firstTs, lastTs) {
  if (!firstTs || !lastTs) return null;
  const a = Date.parse(firstTs);
  const b = Date.parse(lastTs);
  return Number.isFinite(a) && Number.isFinite(b) ? b - a : null;
}

// Read a session's persisted command/phase (written by optimize.cjs
// initTraceSession) so hook events can inherit them. Best-effort → {} on miss.
/**
 * The phase .planning/state.md names as current, padded as phase directories are
 * (`7` -> `07`, `7.1` -> `07.1`), or null. Used only when neither the payload nor the
 * trace session names a phase: the day-scoped auto session never does, so outside an
 * explicit trace session every event carried `phase: null` (field reports 2026-12-23, F4).
 */
function readPhaseFromState(cwd) {
  try {
    if (!cwd) return null;
    const text = fs.readFileSync(planningPath(cwd, 'state.md'), 'utf-8');
    const m = text.match(/^\s*(?:\*\*)?Current Phase(?:\*\*)?:(?:\*\*)?\s*(\d+)([A-Za-z]?)((?:\.\d+)*)\b/mi);
    if (!m) return null;
    return m[1].padStart(2, '0') + m[2].toUpperCase() + m[3];
  } catch {
    return null;
  }
}

function readSessionMetaById(cwd, sid) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(getTracesDir(cwd), sid, 'session.json'), 'utf-8'));
    return meta && typeof meta === 'object' ? meta : {};
  } catch {
    return {};
  }
}

// Finalize a session in place: recompute event_count / type_counts / agents from
// its trace.jsonl and stamp ended_at. Inlined (the hook can't import optimize.cjs)
// and mirrors optimize.cjs endTraceSession's count loop so day-rollover leaves a
// properly-closed session behind. Best-effort; never throws.
function finalizeSession(cwd, sid) {
  try {
    const sessionDir = path.join(getTracesDir(cwd), sid);
    const metaPath = path.join(sessionDir, 'session.json');
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')); } catch { return; }
    let eventCount = 0;
    const agentNames = new Set();
    const typeCounts = {};
    try {
      const raw = fs.readFileSync(path.join(sessionDir, TRACE_EVENT_FILE), 'utf-8');
      raw.trim().split('\n').filter(Boolean).forEach((line) => {
        try {
          const e = JSON.parse(line);
          eventCount++;
          if (e.agent) agentNames.add(e.agent);
          typeCounts[e.type] = (typeCounts[e.type] || 0) + 1;
        } catch { /* skip malformed */ }
      });
    } catch { /* no trace.jsonl */ }
    meta.ended_at = new Date().toISOString();
    meta.event_count = eventCount;
    meta.agent_count = agentNames.size;
    meta.agents = Array.from(agentNames);
    meta.type_counts = typeCounts;
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
  } catch { /* best-effort */ }
}

// How much of a session transcript's tail to read when looking for the command that
// spawned this agent. A long session file runs to hundreds of megabytes, and the answer
// is always in the most recent turns, so the read is bounded.
const COMMAND_TAIL_BYTES = 262144;

// PAN's own command namespace, as a runtime writes it: `/pan:exec-phase` (Claude Code,
// Gemini) or `/pan-exec-phase` (Codex, OpenCode, Copilot, and Claude Code after --unified-skills). Only these spawn PAN agents,
// so only these are attributed — a host UI command (`/model`, `/compact`) and a plain
// typed prompt leave the row honestly unattributed instead of borrowing a name.
const PAN_COMMAND_RE = /<command-name>\s*\/?pan[:-]([a-z0-9][a-z0-9-]*)\s*<\/command-name>/i;

// A PAN command the model started itself, through the Skill tool, rather than one the
// user typed: an assistant record whose tool_use is `Skill` with `skill: "pan:<name>"`.
// Coordinators and lanes that work from a written brief never type a slash command, so
// without this their work carried `command: null` (field reports 2026-12-23, F4/F5).
// The plugin build namespaces its skills `pan-wizard:<name>`.
const PAN_SKILL_RE = /^\/?(?:pan-wizard:|pan[:-])([a-z0-9][a-z0-9-]*)$/i;
// A Skill call counts only when it ran: its tool_result came back without an error, and
// the host did not report it as a reload that ran nothing. The transcript is read from
// the end, so a call's result is seen before the call itself.
const SKILL_NOOP_RE = /^\(?\s*Reload of\b|nothing was run/i;
function blockText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n');
  return '';
}
function noteSkillResults(rec, seen) {
  if (!rec || rec.type !== 'user' || !rec.message) return;
  const content = rec.message.content;
  if (rec.isMeta && SKILL_NOOP_RE.test(blockText(content).trim())) seen.noop = true;
  if (!Array.isArray(content)) return;
  for (const b of content) {
    if (!b || b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
    if (b.is_error === true || SKILL_NOOP_RE.test(blockText(b.content).trim())) seen.bad.add(b.tool_use_id);
    else seen.ok.add(b.tool_use_id);
  }
}
function panSkillCommand(rec, seen) {
  if (!rec || rec.type !== 'assistant' || !rec.message || !Array.isArray(rec.message.content)) return null;
  for (let j = rec.message.content.length - 1; j >= 0; j--) {
    const b = rec.message.content[j];
    if (!b || b.type !== 'tool_use' || b.name !== 'Skill' || !b.input) continue;
    if (seen) {
      const noop = seen.noop;
      seen.noop = false;
      if (noop || seen.bad.has(b.id) || !seen.ok.has(b.id)) continue;
    }
    const m = typeof b.input.skill === 'string' ? b.input.skill.trim().match(PAN_SKILL_RE) : null;
    if (m) return m[1].toLowerCase();
  }
  return null;
}
// Autodev's lean execute unit types no slash command: its prompt names the exec-lean
// workflow (autodev.cjs unitPrompt). Without this the lean sessions, most of a lean
// project's spend, carried `command: null` (2026-10-25).
const LEAN_UNIT_RE = /^PAN autodev unit, lean phase \d/i;

/**
 * The PAN command in whose turn this agent ran, read from the PARENT session transcript.
 *
 * `command` used to come only from the optimizer's trace session, and tracing is off by
 * default, so outside focus mode every field row carried `command: null` and "which
 * command got expensive" was unanswerable from PAN's own telemetry (field sweep
 * 2026-09-17, 976 rows). A runtime records a slash-command invocation as a TYPED user
 * turn carrying `<command-name>`, so the tail's most recent such turn names this work.
 *
 * Only typed user turns count. A tool_result record is the host replying to a tool call,
 * and its payload may quote a command tag verbatim — a transcript that had grepped another
 * project's history reported that project's command as its own until this was record-scoped
 * rather than text-scoped. Turns without a command (plain prose, an injected reminder) are
 * skipped rather than treated as clearing the attribution, so a mid-run "continue" does not
 * erase it.
 *
 * This is attribution by recency, not by proof: an agent spawned from a plain prompt long
 * after a PAN command still reads as that command while it remains in the window. Scoping
 * the match to PAN's namespace is what keeps that bounded — a session that has run no PAN
 * command reports null rather than naming whatever the user last typed.
 *
 * Returns the bare command name (`/pan:exec-phase` → `exec-phase`) or null. Never throws.
 */
function readCommandFromTranscript(transcriptPath) {
  try {
    if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
    const fd = fs.openSync(transcriptPath, 'r');
    let text;
    let partial = false;
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - COMMAND_TAIL_BYTES);
      partial = start > 0;
      const len = size - start;
      if (len <= 0) return null;
      const buf = Buffer.allocUnsafe(len);
      const read = fs.readSync(fd, buf, 0, len, start);
      text = buf.toString('utf-8', 0, read);
    } finally {
      fs.closeSync(fd);
    }
    const lines = text.split(/\r?\n/);
    if (partial) lines.shift(); // a mid-record first line
    const skillSeen = { ok: new Set(), bad: new Set(), noop: false };
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      let rec;
      try { rec = JSON.parse(lines[i]); } catch { continue; }
      noteSkillResults(rec, skillSeen);
      const viaSkill = panSkillCommand(rec, skillSeen);
      if (viaSkill) return viaSkill;
      if (!rec || rec.type !== 'user' || !rec.message) continue;
      const content = rec.message.content;
      let typed = null;
      if (typeof content === 'string') typed = content;
      else if (Array.isArray(content)) {
        if (content.some((b) => b && b.type === 'tool_result')) continue; // host reply, not a typed turn
        typed = content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
      }
      if (!typed) continue;
      const m = typed.match(PAN_COMMAND_RE);
      if (m) return m[1].toLowerCase();
      if (LEAN_UNIT_RE.test(typed.trim())) return 'exec-lean';
    }
    return null;
  } catch {
    return null;
  }
}

// How long a `current-session` pointer is evidence of a live session. An explicit
// (non-auto) session used to stay "current" indefinitely: a field project still pointed
// at a session started on 17 July when it was swept on 17 September, so every ledger row
// since had inherited that session's command and phase. Mirrors SESSION_STALE_MS in
// optimize.cjs — the hooks cannot import it.
const SESSION_STALE_MS = 24 * 60 * 60 * 1000;

/**
 * When a session started: session.json's `started_at`, else (a session.json without
 * one, written before started_at was recorded) its event log's last write, else null.
 * Best-effort; never throws.
 *
 * The age is taken from started_at, NOT from trace.jsonl's mtime (PAN-20, DD-10):
 * every append refreshes the mtime, and `findings record` appends a trace event, so any
 * writer kept an explicit session "alive" for as long as the project was used.
 */
function sessionStartedMs(dir, meta) {
  const t = meta && meta.started_at ? new Date(meta.started_at).getTime() : NaN;
  if (Number.isFinite(t)) return t;
  try {
    return fs.statSync(path.join(dir, 'trace.jsonl')).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Finished, started more than SESSION_STALE_MS ago, or (when the host's session id is
 * known and the session recorded one) started under another host session.
 */
function isSessionStale(dir, meta, now = Date.now(), hostSessionId = null) {
  if (meta && meta.ended_at) return true;
  if (hostSessionId && meta && meta.host_session_id && meta.host_session_id !== hostSessionId) return true;
  const started = sessionStartedMs(dir, meta);
  return started === null || now - started > SESSION_STALE_MS;
}

function getOptimizeDir(cwd) {
  return path.join(cwd, PLANNING_DIR, OPTIMIZE_DIR);
}

function getTracesDir(cwd) {
  return path.join(getOptimizeDir(cwd), TRACES_DIR);
}

function getCurrentSessionId(cwd) {
  try {
    return fs.readFileSync(path.join(getOptimizeDir(cwd), CURRENT_SESSION_FILE), 'utf-8').trim() || null;
  } catch {
    return null;
  }
}

const TRACE_CURSOR_FILE = '.trace-cursor.json';

// Per-transcript high-water mark (see pan-cost-logger.js for the full rationale):
// sum only the transcript slice since this hook's previous SubagentStop, so a
// shared-session transcript isn't re-summed on every event (which inflates
// cumulative-per-turn cache-read into the billions — field report 2026-06).
// Trace-logger keeps its OWN cursor: cost-logger fires on the same event and the
// two must not consume each other's slice.
function traceCursorPath(cwd) { return path.join(getOptimizeDir(cwd), TRACE_CURSOR_FILE); }
function readTraceCursor(cwd) {
  try { const c = JSON.parse(fs.readFileSync(traceCursorPath(cwd), 'utf-8')); return c && typeof c === 'object' ? c : {}; }
  catch { return {}; }
}

// N17/N25-N27: reserved key in the cursor map recording, per transcript, the
// SIGNATURES of recently-seen SubagentStop events. Mirrors pan-cost-logger —
// an empty-slice event is a true re-fire / dual registration ONLY when its
// full-payload signature was already seen for that transcript; a parallel
// sibling (any payload difference) or a first-fire (missing/unreadable
// transcript) carries a new signature and must be recorded, not dropped.
// Bounded FIFO SET rather than a single slot (N25) so an interleaved sibling
// can't evict the signature identifying an earlier event's re-fire; bounded by
// COUNT, not transcript existence, so the L40 prune can't erase the live marker
// of a missing-transcript first fire (N27). See pan-cost-logger.js for the full
// design rationale (the two hooks are standalone and must stay in sync by hand).
const SEEN_EVENTS = '__seenEvents';
// Pre-N25 single-slot marker — no longer read; dropped on the next write.
const LEGACY_CONSUME_KEYS = '__consumeKeys';
// This window is the ONLY layer that recognizes a re-fire which is no longer the
// LATEST completion in the trace file: the dedup below compares against that one
// completion and nothing further. A sibling wave wider than this bound on one
// transcript therefore evicts the earliest sibling's signature, and a late
// re-fire of THAT sibling is emitted as a phantom completion. That residual is
// accepted deliberately, not overlooked — see eventSignature below for what
// widening either window was measured to cost.
const MAX_SEEN_SIGS = 8;
const MAX_SEEN_TRANSCRIPTS = 16;

// Full-payload hash: byte-identical for a dual-registration re-fire, different
// for a sibling whose payload differs in ANY field, with no hardcoding of which
// field a given runtime provides (N26).
//
// WHICH fields actually differ on real payloads is only partly established, so
// the sibling-admission benefit is CONDITIONAL. What this repo has observed:
//   • `agent_type` / `subagent_type` is supplied and does vary between siblings
//     of DIFFERENT type — the trace rows recorded under
//     experiments/*/.planning/optimization/traces/ were written by THIS hook
//     from real payloads and carry real agent names.
//   • `session_id` is SHARED with the parent, and so is the session transcript
//     (docs/FIELD-REPORT-army-2026-06.md, root cause 1).
//   • `model` and `phase` came out null in those recorded rows — the payload
//     carried neither; `usage` is absent entirely in headless mode
//     (docs/HOOKS.md, P-1805).
//   • Claude Code 2.1.280 sends `agent_id`, a per-spawn id (captured 2026-09-29 in
//     tests/fixtures/hooks/subagent-stop-claude.json); no other host's payload has
//     been captured with one.
// So for two CONCURRENT SAME-TYPE siblings a varying payload field is confirmed only
// on Claude Code: where the host supplies one, both spawns are admitted; where it
// supplies none the payloads are the same bytes, hence indistinguishable from a
// re-fire, and the second stays suppressed.
//
// What the guards promise, stated as narrowly as they hold: a re-fire is
// suppressed while it is still RECOGNIZABLE — its signature is in this
// transcript's seen-event window (MAX_SEEN_SIGS), or it is byte-identical modulo
// `ts` to the LATEST completion already in the trace file. Nothing further. A
// re-fire arriving after its signature has been evicted from the marker window,
// and no longer adjacent to the completion it duplicates, IS emitted as a phantom
// completion. That is the residual; it is documented rather than engineered away.
//
// It was engineered away once, and the cure destroyed data. The dedup was widened
// to scan a tail of recent completions, with a second prong matching on a
// repeated signature alone for completions carrying no tokens. Both prongs delete
// real spawns. Five genuine spawns X,Y,X,Y,X on one shared transcript — the
// ordinary shared-session topology of docs/FIELD-REPORT-army-2026-06.md, where
// sequential same-type subagents deliver byte-identical payloads and therefore
// one signature — collapsed to TWO completions; when their slices carried real
// usage the collapsed completions' token counts vanished with them. Deleting real
// telemetry is strictly worse than the occasional phantom completion it prevents.
// The invariant that justified the contentless prong ("an event that consumed a
// real transcript slice never looks contentless") is also false: a slice of
// records that carry no `usage` and no `timestamp` yields zero on every axis and
// a null duration. So the dedup stays adjacent-only, and this comment states the
// residual instead of an invariant the code does not hold. Pinned in
// tests/trace-logger.test.cjs — `grep -n 'no genuine spawn' tests/trace-logger.test.cjs`.
//
// The NO-transcript path carries a wider residual: it never consults the marker
// layer at all (there is no transcript to key it by), so an INTERLEAVED dual
// registration there — A, B, A′, B′ — puts A′ and B′ out of adjacency reach and
// both are emitted as phantom completions. Closing that needs a lookback, and a
// lookback is the window whose failure mode is the data loss above, so it stays
// open.
//
// Where the guards CAN distinguish two events (payloads differ, so signatures
// differ) both are emitted — that is what the completion's `event_sig` is for.
// Where they CANNOT (identical bytes), the second is suppressed. The bias falls
// on the indistinguishable case only, deliberately: an undercount beats a
// phantom completion (N29).
//
// Its cost, stated because no other comment admits it: two SEQUENTIAL genuine
// spawns whose completions coincide in every field but `ts` collapse to one,
// losing the second's real counts. Inherent to an adjacent whole-record dedup,
// identical in the pre-`event_sig` code, and the alternative (no dedup)
// reinstates the duplicate-record bug. It is the one UNDER-count residual —
// distinct from the evicted-marker phantom (over-count) and from N29.
//
// Null when unserializable → fail open. SHA-256 cut to the 40 hex characters the
// SHA-1 it replaced produced, so persisted `event_sig` values keep their shape: a
// dedup key, not a security boundary, but CodeQL rightly flags SHA-1 over a payload
// that carries a session id (2026-09-29).
function eventSignature(data) {
  try {
    return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 40);
  } catch { return null; }
}

function getSeenSigs(cursor, transcriptPath) {
  const se = cursor && cursor[SEEN_EVENTS];
  const arr = se && typeof se === 'object' ? se[transcriptPath] : null;
  return Array.isArray(arr) ? arr : [];
}
function addSeenSig(cursor, transcriptPath, sig) {
  if (!sig) return; // unhashable payload → never mark (fail open to recording)
  if (!cursor[SEEN_EVENTS] || typeof cursor[SEEN_EVENTS] !== 'object') cursor[SEEN_EVENTS] = {};
  const se = cursor[SEEN_EVENTS];
  const arr = Array.isArray(se[transcriptPath]) ? se[transcriptPath].filter((s) => s !== sig) : [];
  arr.push(sig);
  while (arr.length > MAX_SEEN_SIGS) arr.shift(); // FIFO — evict the oldest signature
  delete se[transcriptPath]; // re-insert so key order tracks recency for the transcript cap
  se[transcriptPath] = arr;
  const keys = Object.keys(se);
  for (let i = 0; i < keys.length - MAX_SEEN_TRANSCRIPTS; i++) delete se[keys[i]];
}

// Cursor path keys: with per-agent transcripts every spawn adds a key that lives as
// long as Claude Code keeps the file, so existence-pruning alone no longer bounds
// the map (L40). Keep the most recently written keys (mirrors pan-cost-logger).
const MAX_CURSOR_KEYS = 512;

function writeTraceCursor(cwd, cursor) {
  try {
    // Prune dead-transcript keys, then keep only the newest MAX_CURSOR_KEYS so the
    // cursor map stays bounded (L40, ADR audit 2026-08). Insertion order is write
    // order — a key is re-inserted when advanced.
    const pruned = {};
    const live = Object.entries(cursor).filter(([tp]) => tp !== SEEN_EVENTS && tp !== LEGACY_CONSUME_KEYS && tp && fs.existsSync(tp));
    for (const [tp, v] of live.slice(-MAX_CURSOR_KEYS)) pruned[tp] = v;
    // Preserve the seen-event marker (N17/N25-N27). Deliberately NOT pruned by
    // transcript existence — a missing-transcript first fire's marker must
    // survive this very write (N27); bounded by count instead (L40).
    const se = cursor[SEEN_EVENTS];
    if (se && typeof se === 'object') {
      const bounded = {};
      for (const tp of Object.keys(se).slice(-MAX_SEEN_TRANSCRIPTS)) {
        const arr = se[tp];
        if (Array.isArray(arr) && arr.length) bounded[tp] = arr.slice(-MAX_SEEN_SIGS);
      }
      if (Object.keys(bounded).length) pruned[SEEN_EVENTS] = bounded;
    }
    fs.mkdirSync(path.dirname(traceCursorPath(cwd)), { recursive: true });
    // Temp file + rename: a fire reading the cursor never sees half of it.
    const tmp = `${traceCursorPath(cwd)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(pruned), 'utf-8');
    try { fs.renameSync(tmp, traceCursorPath(cwd)); } catch {
      fs.writeFileSync(traceCursorPath(cwd), JSON.stringify(pruned), 'utf-8');
      try { fs.unlinkSync(tmp); } catch { /* best-effort */ }
    }
  } catch { /* best-effort — never block the agent loop */ }
}

// The cursor is read, advanced and written back by every SubagentStop fire, and
// parallel subagents fire at once: unlocked, two fires read the same cursor and the
// second write drops the first one's advance, so a slice is summed twice. The same
// best-effort copy of lock.cjs's protocol as pan-cost-logger.js (hooks cannot
// require core; tests/store-adoption.test.cjs pins both copies to lock.cjs):
// <os temp>/pan-locks-<user>/<hash>-<name>.lock by exclusive create, ~1 s of
// retries, a lock older than 10 s stolen only when its holder is gone; on timeout
// the fire goes ahead unlocked — never block the agent.
const CURSOR_LOCK_RETRIES = 40;
const CURSOR_LOCK_INTERVAL_MS = 25;
const CURSOR_LOCK_STALE_MS = 10_000;
const LOCK_OWNER = `${process.pid}@${os.hostname()}`;
// Windows answers EPERM/EBUSY/EACCES while a released lock is still being deleted.
const LOCK_CONTENTION = process.platform === 'win32' ? ['EPERM', 'EACCES', 'EBUSY'] : [];

function cursorLockPath(cwd) {
  const abs = path.resolve(traceCursorPath(cwd));
  let dir = path.dirname(abs);
  try { dir = fs.realpathSync.native(dir); } catch { /* not created yet */ }
  let id = path.join(dir, path.basename(abs));
  if (process.platform === 'win32') id = id.toLowerCase();
  let user = '';
  try { user = os.userInfo().username; } catch { /* no passwd entry */ }
  if (!user && typeof process.getuid === 'function') user = String(process.getuid());
  const hash = require('crypto').createHash('sha1').update(id).digest('hex').slice(0, 20);
  return path.join(os.tmpdir(), `pan-locks-${String(user || 'user').replace(/[^A-Za-z0-9._-]/g, '_')}`, `${hash}-${path.basename(abs)}.lock`);
}

function cursorLockHolderGone(content) {
  const m = /^(\d+)(?:@(.*))?$/.exec(String(content || '').trim());
  if (!m) return true;
  if (m[2] && m[2] !== os.hostname()) return true;
  const pid = Number(m[1]);
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return e.code !== 'EPERM'; }
}

function acquireCursorLock(cwd) {
  const lockPath = cursorLockPath(cwd);
  try { fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 }); } catch { return null; }
  const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, Math.round(CURSOR_LOCK_INTERVAL_MS * (0.5 + Math.random()))));
  for (let attempt = 0; attempt <= CURSOR_LOCK_RETRIES; attempt++) {
    try {
      fs.writeFileSync(lockPath, LOCK_OWNER, { flag: 'wx' });
      return lockPath;
    } catch (err) {
      if (LOCK_CONTENTION.includes(err.code)) { if (attempt < CURSOR_LOCK_RETRIES) wait(); continue; }
      if (err.code !== 'EEXIST') return null;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > CURSOR_LOCK_STALE_MS && cursorLockHolderGone(fs.readFileSync(lockPath, 'utf-8'))) {
          const stealPath = `${lockPath}.steal.${process.pid}.${Date.now()}`;
          try { fs.renameSync(lockPath, stealPath); fs.unlinkSync(stealPath); continue; } catch { /* another fire stole it */ }
        }
      } catch { /* vanished — retry */ }
      if (attempt < CURSOR_LOCK_RETRIES) wait();
    }
  }
  return null;
}

function releaseCursorLock(lockPath) {
  if (!lockPath) return;
  try {
    if (fs.readFileSync(lockPath, 'utf-8').trim() === LOCK_OWNER) fs.unlinkSync(lockPath);
  } catch { /* already gone */ }
}

/**
 * Ensure a trace session exists. If none is active, create a day-scoped
 * auto-session so tracing works across the whole flow without manual init.
 *
 * @param {string} cwd
 * @returns {string} The active session ID
 */
function ensureSessionId(cwd, hostSessionId = null) {
  const now = new Date();
  const stamp = dayStamp(now); // YYYYMMDD
  const existing = getCurrentSessionId(cwd);
  if (existing) {
    // Day-rollover: a stale day-scoped auto-session from a previous day must not keep
    // accumulating today's rows. Finalize it and mint a fresh one. An EXPLICIT session
    // used to stay sticky with no bound at all, which is how a field project was still
    // pointing at a 17 July session on 17 September. It then rolled over once quiet
    // for SESSION_STALE_MS by trace.jsonl's mtime — which every append refreshes, so a
    // project in daily use still never let go (PAN-20). It now rolls over
    // SESSION_STALE_MS after its started_at, or as soon as the host session changes.
    const m = /^sess_auto_(\d{8})$/.exec(existing);
    const dir = path.join(getTracesDir(cwd), existing);
    const meta = readSessionMetaById(cwd, existing);
    const host = !m && typeof hostSessionId === 'string' && hostSessionId ? hostSessionId : null;
    const stale = isSessionStale(dir, meta, now.getTime(), host);
    if ((m && m[1] !== stamp) || stale) {
      finalizeSession(cwd, existing);
      // fall through to mint a new day-scoped session below
    } else {
      // The first event an explicit session sees records the host session it runs in,
      // so a later host session (a new conversation) rolls it over.
      if (host && meta && meta.started_at && !meta.host_session_id) {
        try {
          fs.writeFileSync(path.join(dir, 'session.json'), JSON.stringify({ ...meta, host_session_id: host }, null, 2) + '\n');
        } catch { /* best effort */ }
      }
      return existing;
    }
  }

  // Create a day-scoped auto session
  const sessionId = `sess_auto_${stamp}`;
  try {
    const sessionDir = path.join(getTracesDir(cwd), sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    const meta = {
      session_id: sessionId,
      started_at: now.toISOString(),
      description: 'auto-session (day-scoped)',
      auto: true,
      event_count: 0,
    };
    fs.writeFileSync(path.join(sessionDir, 'session.json'), JSON.stringify(meta, null, 2) + '\n');
    const optimizeDir = getOptimizeDir(cwd);
    fs.mkdirSync(optimizeDir, { recursive: true });
    fs.writeFileSync(path.join(optimizeDir, CURRENT_SESSION_FILE), sessionId + '\n');
    return sessionId;
  } catch {
    return sessionId; // Return the ID even if write fails — best effort
  }
}

function extractNumber(obj, key) {
  if (!obj || typeof obj !== 'object') return 0;
  const v = obj[key];
  return typeof v === 'number' ? v : 0;
}

// Drop implausibly large per-call token counts (a cumulative counter that leaked
// through the no-transcript fallback) to 0 rather than record them. Mirrors
// pan-cost-logger's guard.
const PLAUSIBLE_MAX = 20000000;
function clampPlausible(n) {
  return typeof n === 'number' && n >= 0 && n <= PLAUSIBLE_MAX ? n : 0;
}

// Per-agent transcript resolution — mirrors pan-cost-logger.js (the hooks are
// standalone and cannot share a module; keep the two in sync by hand). On
// SubagentStop the host hands over the PARENT session transcript plus the
// subagent's `agent_id`; the subagent's own conversation lives beside it as
// `<parent dir>/<session_id>/subagents/agent-<agent_id>.jsonl`. Slicing the
// parent per event attributed the session's usage to whichever subagent stopped
// next, so the agent file is preferred whenever it exists. An explicit
// `agent_transcript_path` in the payload wins over the derivation.
const AGENT_ID_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function resolveAgentTranscript(data) {
  try {
    const explicit = data.agent_transcript_path;
    if (typeof explicit === 'string' && explicit && fs.existsSync(explicit)) return explicit;
    const agentId = data.agent_id;
    if (typeof agentId !== 'string' || !AGENT_ID_SAFE.test(agentId)) return null;
    if (typeof data.transcript_path !== 'string' || !data.transcript_path) return null;
    if (typeof data.session_id !== 'string' || !AGENT_ID_SAFE.test(data.session_id)) return null;
    const base = path.dirname(data.transcript_path);
    const subagentsDir = path.join(base, data.session_id, 'subagents');
    const resolvedBase = path.resolve(base);
    const contained = (p) => path.resolve(p).startsWith(resolvedBase + path.sep);
    const direct = path.join(subagentsDir, `agent-${agentId}.jsonl`);
    if (contained(direct) && fs.existsSync(direct)) return direct;
    // Workflow-tool subagents live one level down: subagents/workflows/<wf_id>/.
    const workflowsDir = path.join(subagentsDir, 'workflows');
    let runs = [];
    try { runs = fs.readdirSync(workflowsDir); } catch { return null; }
    for (const run of runs) {
      const nested = path.join(workflowsDir, run, `agent-${agentId}.jsonl`);
      if (contained(nested) && fs.existsSync(nested)) return nested;
    }
    return null;
  } catch {
    return null;
  }
}

// Host-internal agents (measured 2026-09-28). Claude Code runs helper agents of its own:
// the compaction summariser, and one at almost every turn end of an interactive session.
// It fires SubagentStop for them with an `agent_id`, an EMPTY `agent_type`, and an
// `agent_transcript_path` it never writes. That shape was captured from a real `/compact`
// on Claude Code 2.1.280 (tests/fixtures/hooks/subagent-stop-internal-claude.json). Both
// loggers booked each as an `unknown` zero-token spawn: 181 rows in three field projects
// in eleven days, skewing optimize learn's agent stats and the ledger's spawn counts.
// The host documents `agent_type` as present whenever a hook fires inside a subagent, so
// a named instance with no type and no transcript is not a spawn anyone asked for, and
// nothing is recorded. A NAMED spawn whose file is late or missing keeps its zero-token
// row (N17/N25); a payload with no agent instance at all keeps the parent-slice path.
// Identical in pan-cost-logger.js and pan-trace-logger.js (tests/trace-logger.test.cjs
// pins the copies).
function isHostInternalAgent(data, agentTranscript) {
  if (!data || typeof data !== 'object' || agentTranscript) return false;
  const typed = [data.agent_type, data.subagent_type].some((v) => typeof v === 'string' && v.trim() !== '');
  if (typed) return false;
  return (typeof data.agent_id === 'string' && AGENT_ID_SAFE.test(data.agent_id))
    || (typeof data.agent_transcript_path === 'string' && data.agent_transcript_path !== '');
}

// Slice ceilings — a sum over one subagent's conversation, so above a single
// call's PLAUSIBLE_MAX; cache_read and output mirror cost.cjs isSuspectRecord's
// absolute limits, input is a hook-only sanity ceiling (same values as
// pan-cost-logger's SLICE_MAX). A value past its ceiling is a session's cumulative
// usage that leaked into the slice — drop it to 0 and flag the event. The span
// is recorded as measured; the reader's six-hour rule judges it.
const SLICE_MAX = { input: 2e7, output: 1e7, cache_read: 5e8 };
function clampSlice(n, max) {
  return typeof n === 'number' && n >= 0 && n <= max ? n : 0;
}

/**
 * P-1805 (v3.7.8): extract usage totals by reading the SubagentStop transcript.
 * The hook payload from Claude Code in headless mode does NOT include
 * `data.usage` — only `transcript_path`. This function reads the transcript
 * JSONL file and sums the `usage` fields across all assistant messages
 * belonging to the just-completed subagent (its session_id is in `data.session_id`).
 *
 * Returns the SUM of input/output/cache tokens for the subagent's whole
 * conversation. Agents that finish in one Claude API call will have one
 * usage record; agents with multi-turn tool use will have several.
 *
 * Returns `{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens}`
 * with all zeros if the transcript is unreadable / missing — same fallback
 * shape as the original behavior, so callers don't break.
 *
 * @param {string} transcriptPath - Absolute path to the transcript JSONL file
 * @param {string} [sessionId] - Optional subagent session_id to filter on
 * @returns {Object} usage totals object
 */
function readUsageFromTranscript(transcriptPath, sessionId, sinceLine = 0) {
  const totals = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    model: null,
    first_ts: null,
    last_ts: null,
    lineCount: 0,
  };
  if (!transcriptPath || typeof transcriptPath !== 'string') return totals;
  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf-8');
  } catch {
    return totals;
  }
  let seen = 0; // count of non-empty JSONL records (the cursor unit)
  // One API turn, one usage: Claude Code writes an assistant turn as one record
  // per content block, each repeating the turn's `message.id` with a usage
  // snapshot (the last block's holds the final counts). Key by id, last wins;
  // records without an id are summed as they come. Mirrors pan-cost-logger.
  const byMessage = new Map();
  let unkeyed = 0;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    seen++;
    if (seen <= sinceLine) continue; // already attributed to an earlier event
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    // Filter to entries from this subagent if a session_id is provided.
    // The transcript may include parent + child traffic; session_id discriminates.
    // Claude Code names this field `sessionId`; the guard read `session_id` only, so it
    // was inert — 199 of 200 records in a real local transcript carry the camelCase
    // spelling and none carry the snake_case one (measured 2026-09-17). Harmless on the
    // per-agent path, where every record in the file belongs to the one agent, but the
    // scoping it claims to do never happened on the parent-slice fallback. Both
    // spellings are accepted rather than one guessed at.
    const entrySession = entry.sessionId || entry.session_id;
    if (sessionId && entrySession && entrySession !== sessionId) continue;
    // Span of this subagent's slice (after the session filter) for duration_ms,
    // and the model id (mirrors pan-cost-logger — keep the last model seen).
    const entryTs = typeof entry.timestamp === 'string' ? entry.timestamp : null;
    if (entryTs) {
      if (!totals.first_ts) totals.first_ts = entryTs;
      totals.last_ts = entryTs;
    }
    const entryModel = entry.message?.model || entry.model || null;
    if (typeof entryModel === 'string' && entryModel) totals.model = entryModel;
    // Usage typically lives on assistant message records.
    const usage = entry.usage
      || entry.message?.usage
      || entry.response?.usage
      || (entry.type === 'assistant' && entry.message?.usage)
      || null;
    if (!usage || typeof usage !== 'object') continue;
    const messageId = entry.message && typeof entry.message.id === 'string' && entry.message.id
      ? entry.message.id
      : `__unkeyed_${unkeyed++}`;
    byMessage.set(messageId, usage);
  }
  for (const usage of byMessage.values()) {
    totals.input_tokens += extractNumber(usage, 'input_tokens');
    totals.output_tokens += extractNumber(usage, 'output_tokens');
    totals.cache_read_input_tokens += extractNumber(usage, 'cache_read_input_tokens');
    totals.cache_creation_input_tokens += extractNumber(usage, 'cache_creation_input_tokens');
  }
  totals.lineCount = seen;
  return totals;
}

// ─── Tool-failure capture (evidence loop EL-9, ADR-0049) ─────────────────────
// The optimisation loop learns from failures, and until this capture the only
// failures it saw were the ones an agent chose to report through `optimize trace
// log`. Across the field projects that was none, while the subagents' own
// transcripts held a failed tool call in roughly one spawn in four (measured
// 2026-09-28). The hook already reads the subagent's own transcript for tokens, so
// it records the failed tool results in that same slice. It does so only on the
// agent-transcript path: a slice of the shared parent transcript would book the
// session's failures to whichever spawn stopped.

const MAX_FAILURE_EVENTS = 10;
const ERROR_MESSAGE_MAX = 160;
// First match wins; `exit_code` is decided before these, from the Bash result shape.
const ERROR_CLASSES = [
  ['permission_denied', /\bPermission (to use|for this command)\b|\bwas denied\b|\bdenied by\b/i],
  ['edit_precondition', /String to replace not found|has not been read|modified since (it was )?read|must read/i],
  ['not_found', /does not exist|no such file|\bENOENT\b|\bnot found\b/i],
  ['network_or_timeout', /getaddrinfo|ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|timed? ?out|socket hang up/i],
  ['user_rejected', /\binterrupted\b|\brejected\b|doesn't want to proceed/i],
  ['tool_input', /InputValidationError|Invalid tool parameters|invalid input/i],
];
// A line of a failed shell result that reads as the failure itself.
const ERROR_LINE_RE = /\b(?:error|fatal|failed|failure|not found|denied|refused|cannot|can't|unable to|no such file|unexpected|invalid|traceback|exception|panic|syntaxerror|enoent|eacces)\b/i;

/**
 * Whether exit 1 is the command's answer rather than a failure: its last pipeline
 * segment is a search or comparison (grep finds nothing, diff finds a difference,
 * test is false). Exit 2 and above still mean an error for these tools.
 */
function expectsNonZeroExit(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  const c = cmd.trim();
  // Only a single command, or a pipeline whose earlier steps cannot fail on their own:
  // after `&&`, `;`, `||` or a newline, or under pipefail, exit 1 may be another step's.
  if (/\r|\n|&&|\|\||;|pipefail/.test(c)) return false;
  const segs = c.split('|').map((x) => x.trim()).filter(Boolean);
  const strip = (x) => x.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').replace(/^(?:!\s*|command\s+|exec\s+)/, '');
  const BENIGN = /^(?:cat|echo|printf|ls|find|sort|uniq|head|tail|cut|tr|wc|jq|git\s+(?:log|show|status|ls-files|branch|diff|rev-parse|for-each-ref|tag))(?:\s|$)/;
  if (!segs.slice(0, -1).every((x) => BENIGN.test(strip(x)))) return false;
  const last = strip(segs[segs.length - 1] || '');
  if (/^(?:grep|egrep|fgrep|rg|zgrep|diff|cmp|test|\[\[?)(?:\s|$)/.test(last)) return true;
  return /^git\s+diff\b.*(?:--exit-code|--quiet)/.test(last);
}

/**
 * A command line as a trace may keep it: everything redactErrorText removes, plus the
 * credentials commands carry and error text rarely does (NAME_TOKEN=…, PGPASSWORD=…,
 * -u user:pass, user:pass@ in a URL, -p<password>, --password …). Redacted whole,
 * then cut, so a secret that straddles the cut is not left half-visible.
 */
function redactCommandText(cmd, home, projectDir) {
  let t = String(cmd).replace(/\s+/g, ' ').trim();
  t = t.replace(/\b([A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|KEY|AUTH|CREDENTIALS?)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, '$1=<redacted>');
  t = t.replace(/(\s(?:-u|--user)\s+)("[^"]*"|'[^']*'|\S+)/g, (m, a, v) => (v.includes(':') ? a + '<redacted>' : m));
  t = t.replace(/(:\/\/)[^\s\/@:]+:[^\s\/@]*@/g, '$1<redacted>@');
  t = t.replace(/(\s--password(?:=|\s+))("[^"]*"|'[^']*'|\S+)/gi, '$1<redacted>');
  t = t.replace(/(\s-p)(?=[^\s-])\S+/g, '$1<redacted>');
  t = redactErrorText(t, home, projectDir);
  return t.length > CMD_HEAD_MAX ? t.slice(0, CMD_HEAD_MAX - 1) + '…' : t;
}

/** What a failed call ran: a shell command, or the file an edit or read named. */
function toolCallTarget(input) {
  if (!input || typeof input !== 'object') return null;
  for (const k of ['command', 'file_path', 'notebook_path', 'path', 'pattern', 'url']) {
    if (typeof input[k] === 'string' && input[k].trim()) return input[k];
  }
  return null;
}

const CMD_HEAD_MAX = 120;

const TOKEN_RE = /\b(?:sk-ant-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,})/g;
const SECRET_KV_RE = /\b(api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|password|passwd|pwd|authorization)(["']?\s*[:=]\s*)(?!Bearer\s|<redacted>)("[^"]*"|'[^']*'|[^\s,;&]+)/gi;

/** Records of a transcript past `sinceLine` (the same record count the token cursor uses). */
function readTranscriptSlice(transcriptPath, sinceLine = 0) {
  let raw;
  try { raw = fs.readFileSync(transcriptPath, 'utf-8'); } catch { return []; }
  const out = [];
  let seen = 0;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    seen++;
    if (seen <= sinceLine) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; /* a torn line is skipped, as in the token read */ }
    // Claude Code also writes each API request's content into the transcript as an
    // `api-request-blob` record: a second copy of every tool call and tool result, with no
    // timestamp (seen 2026-12-02 in every executor transcript of the test-cadence A/B).
    // Counted, it doubles tool calls and failures, and its untimed copy of a call erased
    // the call's time. It still counts toward `seen`, so the cursor stays in record units.
    if (rec && rec.type === 'api-request-blob') continue;
    out.push(rec);
  }
  return out;
}

/**
 * Error text a trace file may hold. Trace files are committed in some projects, so
 * the message is redacted before it is stored:
 *   - bearer tokens, key/value secrets and known token prefixes;
 *   - long mixed letter-and-digit runs;
 *   - URL query strings;
 *   - the project directory, which becomes . (portable, and shorter);
 *   - the user's home directory, which becomes ~.
 * The message is also capped at ERROR_MESSAGE_MAX characters.
 */
function redactErrorText(text, home = os.homedir(), projectDir = null) {
  let t = String(text == null ? '' : text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  t = t.replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer <redacted>');
  t = t.replace(SECRET_KV_RE, '$1$2<redacted>');
  t = t.replace(TOKEN_RE, '<redacted>');
  t = t.replace(/[A-Za-z0-9+=_-]{32,}/g, (run) => (/\d/.test(run) && /[A-Za-z]/.test(run) ? '<redacted>' : run));
  t = t.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1?<redacted>');
  if (typeof projectDir === 'string' && projectDir.length > 3) {
    for (const d of new Set([projectDir, projectDir.replace(/\\/g, '/'), projectDir.replace(/\//g, '\\')])) {
      t = t.split(d).join('.');
    }
  }
  if (home && home.length > 3) {
    for (const h of new Set([home, home.replace(/\\/g, '/'), home.replace(/\//g, '\\')])) {
      t = t.split(h).join('~');
    }
  }
  t = t.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s]+/gi, '~').replace(/\/(?:home|Users)\/[^/\s]+/g, '~');
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > ERROR_MESSAGE_MAX ? t.slice(0, ERROR_MESSAGE_MAX - 1) + '…' : t;
}

/**
 * Class, exit code and the informative line of a failed tool result. A shell failure
 * (Bash, or PowerShell on Windows) opens with `Exit code <n>`, and a line after it
 * says what failed. npm/yarn/pnpm first echo the script they run (`> pkg@1.0.0 test`,
 * `> node --test`), which says nothing about the failure, so those lines are skipped.
 * The first real run on 2026-09-28 recorded exactly that echo as its message.
 */
function classifyToolError(text, cmd = null) {
  const lines = String(text == null ? '' : text).replace(/<\/?tool_use_error>/g, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const first = lines[0] || '';
  const exit = /^Exit code (\d+)$/.exec(first);
  if (exit) {
    const code = Number(exit[1]);
    const rest = lines.slice(1).filter((l) => !/^> /.test(l));
    // The first line after the exit code is often output the command meant to print (a
    // grep match, a table header, a date stamp, a lone `{`). A line that reads as an
    // error says what failed; the first line is kept only when none does.
    const said = rest.find((l) => ERROR_LINE_RE.test(l)) || rest[0];
    if (code === 1 && expectsNonZeroExit(cmd)) return { errorClass: 'no_match', exitCode: code, message: said || 'exit code 1' };
    return { errorClass: 'exit_code', exitCode: code, message: said || `exit code ${code}` };
  }
  const probe = lines.slice(0, 3).join(' ');
  for (const [cls, re] of ERROR_CLASSES) if (re.test(probe)) return { errorClass: cls, exitCode: null, message: first };
  return { errorClass: 'other', exitCode: null, message: first || '(no message)' };
}

/**
 * The failed tool calls of one transcript slice, grouped by (tool, class, message).
 * A retry loop repeating one failure is one group with a count, not a flood.
 * @returns {{toolCalls: number, toolErrors: number, groups: Object[], omitted: number}}
 */
function extractToolFailures(records, home = os.homedir(), projectDir = null) {
  const names = new Map();
  const targets = new Map();
  let toolCalls = 0;
  for (const r of records) {
    const content = r && r.message && r.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b && b.type === 'tool_use' && typeof b.id === 'string') {
        names.set(b.id, typeof b.name === 'string' && b.name ? b.name.slice(0, 64) : 'unknown');
        const target = toolCallTarget(b.input);
        if (target) targets.set(b.id, target);
        toolCalls++;
      }
    }
  }
  const groups = new Map();
  let toolErrors = 0;
  let expectedExits = 0;
  for (const r of records) {
    const content = r && r.message && r.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || b.type !== 'tool_result' || b.is_error !== true) continue;
      const text = Array.isArray(b.content)
        ? b.content.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n')
        : (typeof b.content === 'string' ? b.content : '');
      const tool = names.get(b.tool_use_id) || 'unknown';
      const target = targets.get(b.tool_use_id) || null;
      const { errorClass, exitCode, message } = classifyToolError(text, target);
      // An exit that is the command's answer (grep found nothing) is counted apart: it
      // is not a failure, and a failure count that includes it misleads every reader.
      if (errorClass === 'no_match') { expectedExits++; continue; }
      toolErrors++;
      const redacted = redactErrorText(message, home, projectDir);
      const shape = redacted.replace(/\d+/g, 'N');
      let cmdHead = null;
      if (target) cmdHead = redactCommandText(target, home, projectDir);
      const cmdShape = cmdHead ? cmdHead.replace(/\d+/g, 'N') : '';
      const key = `${tool}\u0000${errorClass}\u0000${cmdShape}\u0000${shape}`;
      const g = groups.get(key);
      if (g) g.count++;
      else groups.set(key, { tool, errorClass, exitCode, message: redacted, cmdHead, messageSig: crypto.createHash('sha256').update(shape).digest('hex').slice(0, 12), count: 1 });
    }
  }
  const all = [...groups.values()];
  return { toolCalls, toolErrors, expectedExits, groups: all.slice(0, MAX_FAILURE_EVENTS), omitted: Math.max(0, all.length - MAX_FAILURE_EVENTS) };
}

// ─── Test cadence (docs/specs/test_cadence_featureai.md, C0) ─────────────────
// How often a spawn ran a test suite, how long the runs took, how much output they
// put in its context, and how many ran again with no file edited since the last run
// (a repeat that could not change the answer). Read from the same slice of the
// agent's own transcript as the tool failures, so the numbers belong to this spawn.

// A shell command that runs a test suite. A segment that only reads (grep, sed, cat …)
// is not a run, even when it names a test file. An npm-style script named `test:<part>`
// (test:unit, test:integration) is a run too: the second cadence A/B's integration
// checks went uncounted without it.
const TEST_RUNNER_RE = /(?:^|[\s/\\])(?:npx\s+(?:--no-install\s+)?)?(?:ctest|pytest|python3?\s+-m\s+pytest|py\s+-m\s+pytest|jest|vitest|mocha|rspec|phpunit|go\s+test|cargo\s+(?:test|nextest)|dotnet\s+test|mvn\b[^\n]*?\btest|(?:\.\/)?gradlew?\b[^\n]*?\btest|make\s+(?:test|check)|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?::[\w:.-]+)?|node\s+(?:\S+\s+)*?--test|pan-tools\.cjs\s+test\s+run|terraform\s+test|Invoke-Pester)(?=\s|$)/i;
const READ_ONLY_HEAD_RE = /^(?:grep|rg|sed|awk|cat|head|tail|less|more|ls|find|echo|printf|wc|git|cd|type|which|where)\b/i;
const SHELL_TOOL_RE = /^(?:Bash|PowerShell|shell|run_shell_command)$/i;
const EDIT_TOOL_RE = /^(?:Edit|Write|MultiEdit|NotebookEdit|apply_patch|write_file|replace)$/i;

const segmentsOf = (command) => command.split(/&&|\|\||;|\||\n/).map((seg) => seg.trim().replace(/^(?:[A-Z_][A-Z0-9_]*=\S*\s+)+/, '')).filter(Boolean);

/**
 * The test segments of a shell command, or [] when it runs none. `declared` are the
 * project's own test commands (`workflow.test_command`, `workflow.test_file_command`):
 * a wrapper script such as `pwsh -File eng/ci.ps1 -Stage test` matches no runner name
 * (field reports 2026-12-23, F6).
 */
function testSegments(command, declared = []) {
  if (typeof command !== 'string' || !command) return [];
  const own = declared.filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim().replace(/\s+/g, ' '));
  return segmentsOf(command).filter((s) => !READ_ONLY_HEAD_RE.test(s)
    && (TEST_RUNNER_RE.test(s) || own.some((d) => s.replace(/\s+/g, ' ').startsWith(d.split(' {')[0]))));
}

/** Does this shell command run a test suite? */
function isTestRunCommand(command, declared) {
  return testSegments(command, declared).length > 0;
}

// A shell command that changes files in the tree counts as an edit, as an Edit call
// does: a fix made with `sed -i` and the run after it is not a rerun. A redirect into
// /dev/null or a temp directory changes nothing that a test reads.
const SHELL_EDIT_RE = /(?:^|\s)(?:sed\s+(?:-[a-zA-Z]*i|--in-place)|perl\s+-[a-zA-Z]*i|git\s+(?:checkout|restore|apply|am|cherry-pick|merge|revert|stash\s+(?:pop|apply)|reset\s+--hard)|patch\s|tee\s+(?!\/dev\/null)|(?:mv|cp|rm)\s|Set-Content\b|Out-File\b|Add-Content\b)/i;
const SCRATCH_TARGET_RE = /^(?:\/dev\/null|\$null|nul|&\d|\/tmp\/|\$TMPDIR|\$env:TEMP|.*\.log$)/i;
function isShellEditCommand(command) {
  if (typeof command !== 'string' || !command) return false;
  if (SHELL_EDIT_RE.test(command)) return true;
  const redirects = command.match(/(?:^|[^<>&\d])>>?\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g) || [];
  return redirects.some((r) => !SCRATCH_TARGET_RE.test(r.replace(/^[^>]*>>?\s*/, '').replace(/^["']|["']$/g, '')));
}

/** A test run's identity: the same runner, stage, filter and directory. */
function testRunKey(segments) {
  return segments.map((s) => s.replace(/\s+/g, ' ').replace(/\s+2>&1$/, '').trim()).join(' && ');
}

/**
 * The test runs of one transcript slice.
 * @returns {{testRuns: number, testMs: number, testOutputChars: number, rerunsWithoutEdit: number}}
 */
function extractTestRuns(records, declared = []) {
  const calls = new Map(); // tool_use id -> { kind, ts, key, edits }
  for (const r of records) {
    const content = r && r.message && r.message.content;
    if (!Array.isArray(content)) continue;
    const ts = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
    for (const b of content) {
      if (!b || b.type !== 'tool_use' || typeof b.id !== 'string') continue;
      const name = typeof b.name === 'string' ? b.name : '';
      const input = b.input && typeof b.input === 'object' ? b.input : {};
      const shell = SHELL_TOOL_RE.test(name);
      const segs = shell ? testSegments(input.command, declared) : [];
      const edits = shell && isShellEditCommand(input.command);
      const kind = segs.length ? 'test' : (EDIT_TOOL_RE.test(name) || edits ? 'edit' : 'other');
      if (kind !== 'other') calls.set(b.id, { kind, ts, key: segs.length ? testRunKey(segs) : null, edits });
    }
  }
  const out = { testRuns: 0, testMs: 0, testOutputChars: 0, rerunsWithoutEdit: 0 };
  // Per run identity: has a file changed since that run? Running the unit suite and then
  // the database suite is two runs, not a rerun; one flag for every suite made it one.
  const unchanged = new Set();
  // Results arrive in transcript order; an edit counts when its call was made.
  for (const r of records) {
    const content = r && r.message && r.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b) continue;
      if (b.type === 'tool_use' && calls.has(b.id) && (calls.get(b.id).kind === 'edit' || calls.get(b.id).edits)) {
        unchanged.clear();
        continue;
      }
      if (b.type !== 'tool_result') continue;
      const call = calls.get(b.tool_use_id);
      if (!call || call.kind !== 'test') continue;
      out.testRuns++;
      const endTs = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
      if (Number.isFinite(call.ts) && Number.isFinite(endTs) && endTs >= call.ts) out.testMs += endTs - call.ts;
      const text = Array.isArray(b.content)
        ? b.content.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n')
        : (typeof b.content === 'string' ? b.content : '');
      out.testOutputChars += text.length;
      if (unchanged.has(call.key)) out.rerunsWithoutEdit++;
      unchanged.add(call.key);
    }
  }
  return out;
}

/**
 * `execution.error_pattern_learning: false` in the project's config turns the
 * capture off. The key shipped as "reserved" and was never read; this is its
 * meaning. Default on; an unreadable config does not switch it off.
 */
/** The project's declared test commands, from config.json's `workflow` section. */
function declaredTestCommands(cwd) {
  if (!cwd) return [];
  try {
    const cfg = JSON.parse(fs.readFileSync(planningPath(cwd, 'config.json'), 'utf-8'));
    const w = cfg && cfg.workflow && typeof cfg.workflow === 'object' ? cfg.workflow : {};
    return [w.test_command, w.test_file_command, cfg['workflow.test_command']].filter((c) => typeof c === 'string' && c.trim());
  } catch {
    return [];
  }
}

function errorCaptureEnabled(cwd) {
  if (!cwd) return true;
  try {
    const cfg = JSON.parse(fs.readFileSync(planningPath(cwd, 'config.json'), 'utf-8'));
    const nested = cfg && cfg.execution && typeof cfg.execution === 'object' ? cfg.execution.error_pattern_learning : undefined;
    return !(nested === false || (cfg && cfg['execution.error_pattern_learning'] === false));
  } catch {
    return true;
  }
}

/** The agent type the host wrote beside a per-agent transcript (`agent-<id>.meta.json`). */
function agentTypeFromMeta(agentTranscriptPath) {
  try {
    const meta = JSON.parse(fs.readFileSync(agentTranscriptPath.replace(/\.jsonl$/, '.meta.json'), 'utf-8'));
    const type = meta && typeof meta.agentType === 'string' ? meta.agentType.trim() : '';
    return /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/.test(type) ? type : null;
  } catch {
    return null;
  }
}

// Copilot CLI's camelCase hook payload (docs.github.com/en/copilot/reference/hooks-reference,
// read 2026-09-28; documented, not yet observed live) names every field differently from
// Claude's snake_case one, so this hook read no session, transcript or agent from it and
// booked every Copilot spawn as `unknown`. Its `agentType` is the KIND of agent (built-in
// or custom); `agentName` is the configured name PAN's agents carry, so the name wins.
// Claude payloads carry none of these keys and pass through unchanged. Identical in
// pan-cost-logger.js and pan-trace-logger.js (tests/copilot-payload.test.cjs pins both).
function normalizeHookPayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const pick = (...keys) => {
    for (const k of keys) if (typeof data[k] === 'string' && data[k]) return data[k];
    return undefined;
  };
  const out = { ...data };
  if (out.session_id === undefined && pick('sessionId')) out.session_id = pick('sessionId');
  if (out.transcript_path === undefined && pick('transcriptPath')) out.transcript_path = pick('transcriptPath');
  if (out.agent_id === undefined && pick('agentId')) out.agent_id = pick('agentId');
  const name = pick('agent_name', 'agentName');
  if (name) out.agent_type = name;
  else if (out.agent_type === undefined && pick('agentType')) out.agent_type = pick('agentType');
  return out;
}

/**
 * Build trace event(s) from a SubagentStop payload.
 *
 * When the payload lacks usage and `cwd` is supplied, this advances a
 * per-transcript cursor (its only side effect) so each event is attributed
 * just its own transcript slice — never the whole shared-session transcript
 * re-summed every event (field report 2026-06). Without `cwd` it falls back to
 * the legacy whole-transcript read (used only when a transcript_path is given).
 *
 * @param {Object} data - SubagentStop event payload
 * @param {string} sessionId - active trace session id
 * @param {string} [cwd] - project root, enables per-transcript delta attribution
 * @returns {Object[]} Array of trace event records
 */
function buildTraceEvents(data, sessionId, cwd) {
  if (!data || typeof data !== 'object') return [];
  data = normalizeHookPayload(data);
  if (data.hook_event_name && data.hook_event_name !== 'SubagentStop') return [];

  const ts = new Date().toISOString();
  let agent = data.agent_type || data.subagent_type || 'unknown';
  // This event's per-invocation identity, hashed once and used by BOTH layers:
  // the seen-event marker below and the completion's `event_sig` context field.
  // buildTraceEvents never mutates `data`, so hoisting the hash here yields the
  // same value the marker calls used when they each computed it themselves.
  const eventSig = eventSignature(data);

  // Per-call tokens come from the transcript SLICE. The SubagentStop `data.usage`,
  // when present, is a CUMULATIVE session counter — not this subagent's delta — so
  // logging it verbatim produced impossible per-row magnitudes (see pan-cost-logger
  // for the full rationale). The slice is authoritative; data.usage is only a
  // plausibility-guarded fallback when no transcript is available.
  let model = typeof data.model === 'string' && data.model ? data.model : null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheRead = 0;
  let durationMs = null;
  // `agent-transcript` when the subagent's own conversation file was sliced,
  // `transcript` for a slice of the shared parent transcript (the fallback when
  // the host names no agent), `usage-fallback` for the payload's own counters.
  const agentTranscript = resolveAgentTranscript(data);
  if (isHostInternalAgent(data, agentTranscript)) return []; // the host's own helper, not a spawn
  // A payload without an agent type still names it in the host's meta file.
  if (agent === 'unknown' && agentTranscript) agent = agentTypeFromMeta(agentTranscript) || agent;
  const parentPath = typeof data.transcript_path === 'string' && data.transcript_path ? data.transcript_path : null;
  // A named agent whose file is not there consumes nothing (see pan-cost-logger:
  // the parent slice would be the whole session booked to one spawn).
  const agentNamed = (typeof data.agent_id === 'string' && AGENT_ID_SAFE.test(data.agent_id))
    || (typeof data.agent_transcript_path === 'string' && data.agent_transcript_path !== '');
  const agentFileMissing = !agentTranscript && agentNamed && parentPath !== null;
  const sliceSource = agentTranscript || (agentFileMissing ? null : parentPath);
  const tokenSource = agentTranscript ? 'agent-transcript'
    : agentFileMissing ? 'agent-transcript-missing'
      : sliceSource ? 'transcript' : 'usage-fallback';
  const agentId = typeof data.agent_id === 'string' && data.agent_id ? data.agent_id : null;
  let clamped = false;
  let failures = null;
  let testCadence = null;
  if (sliceSource || agentFileMissing) {
    const keyPath = sliceSource || parentPath;
    const sliceFrom = (from) => (sliceSource
      ? readUsageFromTranscript(sliceSource, data.session_id, from)
      : { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: null, first_ts: null, last_ts: null, lineCount: from });
    // The slice is read before the lock (a large transcript takes a second to parse,
    // and parallel fires would queue behind it past the lock's budget), then the
    // cursor is read again under the lock: if a sibling advanced it in between, the
    // slice is taken again from there. The lock is held from that read to the cursor
    // write below, so two fires never count the same lines or drop each other's
    // advance (mirrors pan-cost-logger.js).
    let since = readTraceCursor(cwd)[keyPath] || 0;
    let fromTranscript = sliceFrom(since);
    const cursorLock = cwd ? acquireCursorLock(cwd) : null;
    try {
    const cursor = readTraceCursor(cwd);
    if ((cursor[keyPath] || 0) !== since) {
      since = cursor[keyPath] || 0;
      fromTranscript = sliceFrom(since);
    }
    const rawIn = fromTranscript.input_tokens;
    const rawOut = fromTranscript.output_tokens;
    const rawCr = fromTranscript.cache_read_input_tokens;
    inputTokens = clampSlice(rawIn, SLICE_MAX.input);
    outputTokens = clampSlice(rawOut, SLICE_MAX.output);
    cacheRead = clampSlice(rawCr, SLICE_MAX.cache_read);
    clamped = rawIn > SLICE_MAX.input || rawOut > SLICE_MAX.output || rawCr > SLICE_MAX.cache_read;
    durationMs = durationFromSpan(fromTranscript.first_ts, fromTranscript.last_ts); // as measured
    if (!model) model = fromTranscript.model;
    // Failures come from the SAME slice the tokens did (records past the cursor), so
    // a resumed agent's earlier failures are not counted again.
    if (tokenSource === 'agent-transcript' && fromTranscript.lineCount > since) {
      const slice = readTranscriptSlice(sliceSource, since);
      testCadence = extractTestRuns(slice, declaredTestCommands(cwd));
      if (errorCaptureEnabled(cwd)) failures = extractToolFailures(slice, os.homedir(), cwd ? path.resolve(cwd) : null);
    }
    if (cwd && fromTranscript.lineCount > since) {
      // A real slice. Advance the cursor and remember this event's signature
      // (N17/N25) so a later empty-slice event can tell its re-fire from a
      // parallel sibling — even when other siblings are recorded in between (N25).
      // Re-insert so insertion order tracks write order (writeTraceCursor keeps
      // the newest keys).
      delete cursor[keyPath];
      cursor[keyPath] = fromTranscript.lineCount;
      addSeenSig(cursor, keyPath, eventSig);
      writeTraceCursor(cwd, cursor);
    } else if (cwd && fromTranscript.lineCount <= since) {
      // No transcript records past the cursor: this event consumed NO slice of its
      // own. Two situations land here (N17):
      //   • A re-fire / dual global+local hook registration — the SAME event
      //     delivered again (byte-identical payload). Its all-zero completion row
      //     is a phantom the dedup cannot catch (zeros differ from the real row
      //     it follows), so emit nothing (M61). This marker is the ONLY layer
      //     that catches that case; there is no signature-matching backstop below
      //     it, by design (see eventSignature).
      //   • A PARALLEL SIBLING (another subagent — same or different type — whose
      //     sibling already consumed the shared transcript to EOF and advanced
      //     this shared cursor) or a FIRST FIRE with a missing/unreadable
      //     transcript. These are legitimate spawns that must be RECORDED (zero
      //     tokens), not dropped.
      // The full-payload signature distinguishes them (N25/N26): emit nothing
      // ONLY when this exact payload was already seen for this transcript;
      // otherwise fall through and emit the completion.
      if (eventSig && getSeenSigs(cursor, keyPath).includes(eventSig)) {
        return []; // already-seen event → re-fire; emit nothing (M61)
      }
      // Sibling / first-fire / named-but-missing agent file: remember this
      // event's signature so its own re-fire is subsequently dropped, then fall
      // through to emit the completion.
      addSeenSig(cursor, keyPath, eventSig);
      writeTraceCursor(cwd, cursor);
    }
    } finally {
      releaseCursorLock(cursorLock);
    }
  } else {
    const rawIn = extractNumber(data.usage, 'input_tokens');
    const rawOut = extractNumber(data.usage, 'output_tokens');
    const rawCr = extractNumber(data.usage, 'cache_read_input_tokens');
    inputTokens = clampPlausible(rawIn);
    outputTokens = clampPlausible(rawOut);
    cacheRead = clampPlausible(rawCr);
    clamped = [rawIn, rawOut, rawCr].some((n) => n > PLAUSIBLE_MAX);
  }
  const totalTokens = inputTokens + outputTokens;

  // Inherit command/phase from the active session when the payload omits them
  // (mirrors optimize.cjs logTraceEvent's W3 phase-inheritance, which the hook
  // path otherwise bypasses).
  const sessionMeta = cwd ? readSessionMetaById(cwd, sessionId) : {};
  const statePhase = data.phase || sessionMeta.phase ? null : readPhaseFromState(cwd);
  const phase = data.phase || sessionMeta.phase || statePhase || null;
  const phaseSource = data.phase ? 'payload' : sessionMeta.phase ? 'session' : statePhase ? 'state' : null;
  // The day-scoped auto-session names no command (only a session opened by
  // `optimize trace init` or focus mode does); the parent transcript names it
  // instead (see readCommandFromTranscript).
  const command = data.command || sessionMeta.command || readCommandFromTranscript(data.transcript_path) || null;

  const events = [];

  // Core completion event
  events.push({
    v: SCHEMA_V,
    ts,
    session: sessionId,
    agent,
    phase,
    type: 'decision',
    category: 'agent_completion',
    description: `${agent} completed`,
    context: {
      model,
      command,
      agent_id: agentId,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheRead,
      total_tokens: totalTokens,
      duration_ms: durationMs,
      exit_code: data.exit_code || 0,
      token_source: tokenSource,
      clamped,
      // Tool calls and failed tool results in this spawn's own transcript slice;
      // null whenever the slice is not the agent's own (nothing is attributable).
      tool_calls: failures ? failures.toolCalls : null,
      phase_source: phaseSource,
      tool_errors: failures ? failures.toolErrors : null,
      // Exit 1 from a search or comparison (grep found nothing): not in tool_errors.
      expected_exits: failures ? failures.expectedExits : null,
      // Test cadence in the same slice; null under the same rule.
      test_runs: testCadence ? testCadence.testRuns : null,
      test_ms: testCadence ? testCadence.testMs : null,
      test_output_chars: testCadence ? testCadence.testOutputChars : null,
      test_reruns_without_edit: testCadence ? testCadence.rerunsWithoutEdit : null,
      // This spawn's per-invocation discriminator: the event signature,
      // persisted. The signature was already hashed for the seen-event marker
      // but never written into the event, so two parallel same-type siblings
      // produced completions byte-identical modulo `ts` and the dedup dropped the
      // second one even though the marker layer had correctly admitted it (N26).
      // Persisting it gives both layers ONE notion of event identity: siblings
      // differ here even when every other field matches, while a re-fire carries
      // the same signature and still matches the completion it duplicates.
      // It is a field the dedup COMPARES as part of whole-event identity — never
      // a key the dedup searches the trace file by. Two sequential subagents on a
      // shared growing transcript share one payload and therefore one signature
      // while holding different real token counts, so matching on the signature
      // alone deletes genuine completions (see eventSignature). Mirrors
      // pan-cost-logger's ledger-row field of the same name. null when the
      // payload could not be hashed.
      event_sig: eventSig,
    },
    impact: 'trivial',
    correction: null,
    tokens_wasted: null,
  });

  // Heuristic: if output tokens > 3000 and no cache hits, flag as potential redundancy
  // (expensive agent run that wasn't cached — may be repeated research). A zero
  // the plausibility guard produced is not a cache miss, so a clamped event never
  // trips it.
  if (outputTokens > 3000 && cacheRead === 0 && !clamped) {
    events.push({
      v: SCHEMA_V,
      ts,
      session: sessionId,
      agent,
      phase,
      type: 'redundancy',
      category: 'uncached_heavy_run',
      description: `${agent} produced ${outputTokens} output tokens with zero cache hits — possible repeated research`,
      context: { output_tokens: outputTokens, cache_read_tokens: 0 },
      impact: 'minor',
      correction: null,
      tokens_wasted: outputTokens,
    });
  }

  // One event per distinct failure (tool, class, message), with its count. The
  // completion's tool_errors keeps the total when more groups exist than are written.
  if (failures) {
    for (const g of failures.groups) {
      events.push({
        v: SCHEMA_V,
        ts,
        session: sessionId,
        agent,
        phase,
        type: 'error',
        category: 'tool_error',
        description: `${agent}: ${g.tool} failed (${g.errorClass})${g.count > 1 ? ` x${g.count}` : ''}`,
        context: { tool: g.tool, error_class: g.errorClass, exit_code: g.exitCode, message: g.message, cmd_head: g.cmdHead, message_sig: g.messageSig, count: g.count, command, agent_id: agentId },
        impact: 'minor',
        correction: null,
        tokens_wasted: null,
      });
    }
  }

  return events;
}

// Claude Code's documented Interrupt input values (code.claude.com/docs/en/hooks, read
// 2026-12-15). A value outside its list is recorded as 'other', never copied as it came.
const INTERRUPT_SOURCES = ['user', 'session', 'system'];
const INTERRUPT_REASONS = ['stop', 'permission_denied', 'rewind', 'other'];
const INTERRUPT_VIAS = ['terminal', 'client'];

/**
 * The trace event for an interrupted turn (market-ideas MI-197), or [] for any other
 * hook event. Without it an interrupted turn leaves no trace: no Stop fires for it.
 * `agent` is null because the hook fires for the main conversation, never a subagent.
 * @param {Object} data - Interrupt hook payload
 * @param {string} sessionId
 * @returns {Object[]}
 */
function buildInterruptEvents(data, sessionId) {
  if (!data || data.hook_event_name !== 'Interrupt') return [];
  const known = (value, list) => (list.includes(value) ? value : 'other');
  const source = known(data.source, INTERRUPT_SOURCES);
  const reason = known(data.reason, INTERRUPT_REASONS);
  return [{
    v: SCHEMA_V,
    ts: new Date().toISOString(),
    session: sessionId,
    type: 'interrupt',
    category: 'turn_interrupted',
    agent: null,
    description: `Turn interrupted by ${source} (${reason})`,
    context: { source, reason, via: data.via ? known(data.via, INTERRUPT_VIAS) : null },
    impact: 'trivial',
    correction: null,
    tokens_wasted: null,
  }];
}

/**
 * Append trace events to the active session.
 * Returns true if written, false if no session or write failed.
 *
 * @param {string} cwd
 * @param {Object[]} events
 * @param {string} sessionId
 */
function appendTraceEvents(cwd, events, sessionId) {
  if (!events.length) return false;
  try {
    const sessionDir = path.join(getTracesDir(cwd), sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    const file = path.join(sessionDir, TRACE_EVENT_FILE);
    // Idempotency guard: a re-fired SubagentStop must not double-log — the
    // source of the ~57% duplicate completion rows in the field (2026-07). If
    // this batch's completion event duplicates the LAST agent_completion already
    // in the file (every field but `ts`), skip the whole batch — its redundancy
    // event, if any, is derived from the same numbers. Adjacent-only on purpose;
    // see isDuplicateCompletion.
    const completion = events.find(e => e && e.category === 'agent_completion');
    if (completion && isDuplicateCompletion(file, completion)) return false;
    const lines = events.map(e => JSON.stringify(e)).join('\n') + '\n';
    fs.appendFileSync(file, lines, 'utf-8');
    return true;
  } catch {
    return false;
  }
}

/**
 * True when `completion` matches the file's LAST agent_completion, ignoring `ts`.
 *
 * Adjacent-only, and that is the design rather than an oversight. The comparison
 * covers every field including the `event_sig` discriminator in `context`, so a
 * true re-fire (same payload → same signature → same completion) still matches
 * the one it follows, while two siblings the payload can distinguish both survive
 * (N26).
 *
 * It deliberately does NOT scan back over a tail of recent completions, and does
 * not match on a repeated signature. Both of those were tried and both delete
 * real spawns: an identity scan over a window collapses genuine repeat spawns
 * whose completions coincide, and a signature prong collapses genuine spawns that
 * share a payload — the ordinary shared-transcript topology. eventSignature
 * carries the measured reproduction and the residual this leaves standing;
 * tests/trace-logger.test.cjs pins both
 * (`grep -n 'no genuine spawn' tests/trace-logger.test.cjs`).
 *
 * Completions written before the discriminator existed hold no `event_sig` and an
 * older `v`, so one written now never equals them. The bounded consequence: the
 * first append after a schema bump can land beside a pre-bump completion without
 * matching it, and the guard resumes on the following same-shape pair. Those
 * older events still parse and still analyse — optimize.cjs reads a trace event
 * field by field and requires no particular version or field to be present.
 */
function isDuplicateCompletion(file, completion) {
  let last;
  try {
    for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch { continue; } // skip malformed rows
      if (e && e.category === 'agent_completion') last = e;
    }
  } catch {
    return false;
  }
  if (!last) return false;
  const strip = (e) => { const { ts, ...rest } = e; return JSON.stringify(rest); };
  return strip(last) === strip(completion);
}

// ─── Stdin driver ────────────────────────────────────────────────────────────

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => (input += chunk));
  process.stdin.on('end', () => {
    try {
      const data = JSON.parse(input);
      const cwd = projectRoot(data.cwd || data.workspace?.current_dir || process.cwd());
      if (deferToClaudeRegistration(cwd)) return;
      // M62: a global-install hook fires in every repo; skip non-PAN projects so
      // we don't create .planning/ optimization + trace artifacts in them. The tree
      // must already exist — see hasPlanningTree (field sweep 2026-09-17).
      if (!hasPlanningTree(cwd)) return;
      // A host-internal helper agent records nothing, so it must not mint the day's
      // session either (buildTraceEvents repeats the check for direct callers).
      const normalized = normalizeHookPayload(data);
      if (isHostInternalAgent(normalized, resolveAgentTranscript(normalized))) return;
      // In a PAN project, ensure a session exists — creates a day-scoped
      // auto-session if needed.
      const sessionId = ensureSessionId(cwd, typeof normalized.session_id === 'string' ? normalized.session_id : null);
      const events = data.hook_event_name === 'Interrupt'
        ? buildInterruptEvents(data, sessionId)
        : buildTraceEvents(data, sessionId, cwd);
      appendTraceEvents(cwd, events, sessionId);
    } catch {
      // Silent fail
    }
  });
}

module.exports = {
  deferToClaudeRegistration,
  normalizeHookPayload,
  isHostInternalAgent,
  buildTraceEvents,
  buildInterruptEvents,
  appendTraceEvents,
  resolveAgentTranscript,
  getCurrentSessionId,
  ensureSessionId,
  isPanProject,
  hasPlanningTree,
  PAN_RUNTIME_DIRS,
  readCommandFromTranscript,
  isSessionStale,
  readTranscriptSlice,
  extractToolFailures,
  classifyToolError,
  readPhaseFromState,
  panSkillCommand,
  expectsNonZeroExit,
  redactErrorText,
  errorCaptureEnabled,
  isTestRunCommand,
  isShellEditCommand,
  testSegments,
  extractTestRuns,
  agentTypeFromMeta,
  MAX_FAILURE_EVENTS,
  PLANNING_DIR,
  OPTIMIZE_DIR,
  TRACE_CURSOR_FILE,
  cursorLockPath,
  TRACES_DIR,
  CURRENT_SESSION_FILE,
  TRACE_EVENT_FILE,
};

#!/usr/bin/env node

/**
 * PAN Tools — CLI utility for PAN workflow operations
 *
 * Replaces repetitive inline bash patterns across ~50 PAN command/workflow/agent files.
 * Centralizes: config parsing, model resolution, phase lookup, git commits, summary verification.
 *
 * Usage: node pan-tools.cjs <command> [args] [--raw] [--verbose]
 *
 * Atomic Commands:
 *   state load                         Load project config + state
 *   state json                         Output state.md frontmatter as JSON
 *   state update <field> <value>       Update a state.md field
 *   state get [section]                Get state.md content or section
 *   state patch --field val ...        Batch update state.md fields
 *   resolve-model <agent-type>         Get model for agent based on profile
 *   find-phase <phase>                 Find phase directory by number
 *   commit <message> [--files f1 f2]   Commit planning docs
 *   verify-summary <path>              Verify a summary.md file
 *   generate-slug <text>               Convert text to URL-safe slug
 *   current-timestamp [format]         Get timestamp (full|date|filename)
 *   list-todos [area]                  Count and enumerate pending todos
 *   verify-path-exists <path>          Check file/directory existence
 *   config-ensure-section              Initialize .planning/config.json
 *   config-set <key> <value>           Set a config.json key
 *   config-get <key>                   Get a config.json value
 *   history-digest                     Aggregate all summary.md data
 *   summary-extract <path> [--fields]  Extract structured data from summary.md
 *   state-snapshot                     Structured parse of state.md (alias: state snapshot)
 *   findings record|list|dispose|debt  Judges' verdicts and their findings ledger (evidence loop)
 *   phase-plan-index <phase>           Index plans with waves and status
 *   websearch <query>                  Search web via Brave API (if configured)
 *     [--limit N] [--freshness day|week|month|year]
 *
 * Phase Listing:
 *   phases list [--type plans|summaries]  List phases with optional type filter
 *     [--phase N] [--include-archived]
 *
 * Phase Operations:
 *   phase next-decimal <phase>         Calculate next decimal phase number
 *   phase add <description>            Append new phase to roadmap + create dir
 *   design paths <name>                Where focus-design writes its spec, ADR and checker verdict
 *   design handoff <spec> --as phase|focus  Add a phase for a design, or hand it to focus
 *   journal step --plan P --step S --event E [--commit SHA | --file F]  Record one step of a plan
 *   journal show --plan P              A plan's journal
 *   journal resume-point --plan P      The first task the journal cannot prove done
 *   delegate status                    Is local executor offload on, and is its model served
 *   delegate run --spec F --allow a,b [--verify CMD]  One task's implementation by the local model
 *   delegate setup [--model M] [--endpoint URL] [--scope machine|project] [--off] [--dry-run]
 *   delegate attribute [--staged | --ref <commit>]  Lines of a commit written by the local model
 *                                      Find the local models, pick one for coding, turn offload on
 *   pause open --kind K --question Q [--run R --step S] [--options a,b]  Open a typed pause
 *   pause answer <id> --value V [--note N] | --json J  Answer it, checked against what it expects
 *   pause list [--open] · pause cancel <id> --reason R
 *   phase insert <after> <description> Insert decimal phase after existing
 *   phase remove <phase> [--force] [--with-decimals]
 *                                      Remove phase, renumber all subsequent
 *   phase complete <phase>             Mark phase done, update state + roadmap
 *
 * Roadmap Operations:
 *   roadmap get-phase <phase>          Extract phase section from roadmap.md
 *   roadmap analyze                    Full roadmap parse with disk status
 *   roadmap update-plan-progress <N>   Update progress table row from disk (PLAN vs SUMMARY counts)
 *
 * Requirements Operations:
 *   requirements mark-complete <ids> [--release]  Mark requirement IDs as complete (--release lifts a Held ruling)
 *   requirements reopen <ids> --reason R [--phase N] [--hold]  Untick a requirement and record why
 *                                      Accepts: REQ-01,REQ-02 or REQ-01 REQ-02 or [REQ-01, REQ-02]
 *
 * Milestone Operations:
 *   milestone complete <version>       Archive milestone, create milestones.md
 *     [--name <name>]
 *     [--archive-phases]               Move phase dirs to milestones/vX.Y-phases/
 *
 * Validation:
 *   validate consistency               Check phase numbering, disk/roadmap sync
 *   validate health [--repair] [--full] Check .planning/ integrity, optionally repair or run tests+build
 *
 * Progress:
 *   progress [json|table|bar|health]   Render progress in various formats
 *   context-budget                     Estimate context utilization for current phase
 *
 * Todos:
 *   todo complete <filename>           Move todo from pending to completed
 *
 * Scaffolding:
 *   scaffold context --phase <N>       Create context.md template
 *   scaffold uat --phase <N>           Create uat.md template
 *   scaffold verification --phase <N>  Create verification.md template
 *   scaffold phase-dir --phase <N>     Create phase directory
 *     --name <name>
 *
 * Frontmatter CRUD:
 *   frontmatter get <file> [--field k] Extract frontmatter as JSON
 *   frontmatter set <file> --field k   Update single frontmatter field
 *     --value jsonVal
 *   frontmatter merge <file>           Merge JSON into frontmatter
 *     --data '{json}'
 *   frontmatter validate <file>        Validate required fields
 *     --schema plan|summary|verification
 *
 * Verification Suite:
 *   verify plan-structure <file>       Check plan.md structure + tasks
 *   verify phase-completeness <phase>  Check all plans have summaries
 *   verify references <file>           Check @-refs + paths resolve
 *   verify commits <h1> [h2] ...      Batch verify commit hashes
 *   verify artifacts <plan-file>       Check must_haves.artifacts
 *   verify key-links <plan-file>       Check must_haves.key_links
 *   verify refresh <phase> --reason R  Move a stale verification's verified_commit to
 *                                      HEAD when only comments changed since it
 *   verify red <phase>                 Each test the phase changed fails at the
 *     [--timeout <ms>]                 phase's base and passes at HEAD (V4)
 *   verify mutate --phase N            Mutation report on the phase's changed lines
 *     [--max n] [--seed n]             (V5): which mutants the suite does not kill;
 *     [--timeout <ms>]                 writes {NN}-mutation.json
 *   verify review-focus <phase>        Every plan has a Review Focus: <=5 items,
 *                                      each naming its task and test (P4)
 *   verify decisions <phase>           Plans cite only DD-N ids the design records,
 *                                      and every recorded one is cited (P2)
 *   feedback [--note <text>]           Learning report to share: counts and codes only,
 *     [--tool-errors] [--days N]       scanned before it prints; nothing is sent
 *     [--format md|json] [--self-check]
 *   usage                              Local census: installed commands and agents
 *                                      used, never used, unfinished (L9)
 *   research lint <phase|path>         Claims table: source and date on every claim,
 *     [--now YYYY-MM-DD]               stale ones per type window (P3)
 *
 * Test Gate (V2):
 *   test run [--phase N] [--baseline]  Run the project's tests, any language; with
 *     [--command "<cmd>"]              --phase, write {NN}-test-run.json (or the
 *     [--timeout <ms>] [--rebaseline]  --baseline record) to the phase directory; an
 *                                      existing baseline is kept unless --rebaseline;
 *                                      timeout: --timeout, else workflow.test_timeout_minutes
 *   test detect                        The test command the gate would run, and why
 *
 * Template Fill:
 *   template fill summary --phase N    Create pre-filled summary.md
 *     [--plan M] [--name "..."]
 *     [--fields '{json}']
 *   template fill plan --phase N       Create pre-filled plan.md
 *     [--plan M] [--type execute|tdd]
 *     [--wave N] [--fields '{json}']
 *   template fill verification         Create pre-filled verification.md
 *     --phase N [--fields '{json}']
 *
 * State Progression:
 *   state advance-plan                 Increment plan counter
 *   state record-metric --phase N      Record execution metrics
 *     --plan M --duration Xmin
 *     [--tasks N] [--files N]
 *   state update-progress [--write-counts]  Recalculate progress bar
 *   state add-decision --summary "..."  Add decision to state.md
 *     [--phase N] [--rationale "..."]
 *     [--summary-file path] [--rationale-file path]
 *   state add-blocker --text "..."     Add blocker
 *     [--text-file path]
 *   state resolve-blocker --text "..." Remove blocker
 *   state record-session               Update session continuity
 *     --stopped-at "..."
 *     [--resume-file path]
 *
 * Compound Commands (workflow-specific initialization):
 *   init execute-phase <phase>         All context for execute-phase workflow
 *   init plan-phase <phase>            All context for plan-phase workflow
 *   init new-project                   All context for new-project workflow
 *   init new-milestone                 All context for new-milestone workflow
 *   init quick <description>           All context for quick workflow
 *   init resume                        All context for resume-project workflow
 *   init verify-work <phase>           All context for verify-work workflow
 *   init phase-op <phase>              Generic phase operation context
 *   init todos [area]                  All context for todo workflows
 *   init milestone-op [--all-tracks]   All context for milestone operations
 *   init map-codebase                  All context for map-codebase workflow
 *   init progress                      All context for progress workflow
 *
 * Focus (Strategic Project Management):
 *   focus scan [--lean]                Collect, classify, and prioritize work items
 *   focus plan [--budget N]            Create capacity-budgeted execution batch
 *     [--mode bugfix|balanced|features|full]
 *     [--priority P0-P6] [--lean]
 *   focus sync [--check-only]          Check documentation staleness
 *   focus exec [--dry-run]             Load and classify batch for execution
 *   focus auto [--category CAT]        Auto-runner: init, status, update, stop
 *     [--mode MODE] [--budget N] [--max-cycles N] [--total-budget N]
 *     [--status] [--stop] [--update] [--continue] [--dry-run]
 *   focus route [--batch F]            Stamp each batch item's owner; hand phase work off
 *   focus open [--batch F] [--kind exec|docs] [--run ID]
 *                                      Register a focus cycle as a quick task
 *   focus close --dir D --status verified|partial|failed
 *     [--commit SHA] [--done ids] [--failed id=reason,...]
 *                                      Close the cycle: summary, batch results, state row
 *   focus design                       Route to 10-phase investigation workflow
 *
 * Pre-Flight & Dashboard:
 *   preflight [phase|batch]            Validate execution prerequisites
 *   dashboard                          Aggregated project status overview
 *   hud [--out f] [--open] [--stdout]  Single-page HTML army + project dashboard
 *   report phase <N>|index|all         Per-phase HTML report + project timeline index
 *
 * Session Learnings:
 *   learnings extract                  Extract patterns from session data
 *   learnings list                     List accumulated learnings
 *   learnings prune [--days N] [--id]  Remove stale learnings
 *
 * Dependency Validation:
 *   deps validate                      Cross-reference roadmap vs reality
 *
 * Standards (Industry Standards Integration):
 *   standards list [--category <cat>]  List available standards catalog
 *   standards select <id>              Add a standard to the project
 *   standards remove <id>              Remove a standard from the project
 *   standards status                   Report compliance status
 *   standards recommend                Recommend standards based on project.md
 *   standards phase-track <phase>      Show standards relevant to a phase
 *   standards tools [id]               List external scanning tools for standards
 *
 * Circular Optimization Loop:
 *   optimize trace init                Start a new trace session
 *     [--description "..."]
 *   optimize trace end                 Finalize trace session + write summary
 *   optimize trace current             Show active session ID
 *   optimize trace list                List all sessions
 *   optimize trace log                 Log a trace event to the active session
 *     --type <type> --description "..." [--agent a] [--category c] [--impact i]
 *   optimize learn [--session <id>]   Analyze session, write analysis JSON
 *   optimize apply [--report <path>]  Apply safe recommendations from report
 *   optimize list                     List optimization reports
 *   optimize stats                    Cumulative optimization statistics
 *
 * Self-Learn:
 *   learn [--session <id>]            Alias for optimize learn + invoke pan-optimizer
 */

const fs = require('fs');
const path = require('path');

// Compile cache (Node 22.1+; a no-op before): V8 reuses the compiled code of pan-tools
// and its modules across processes, which workflows start many times per phase — a
// `version` call went from 100 to 75 ms median (measured 2026-10-10, bare node 44 ms).
// The cache sits in the per-user 0700 directory the hooks already use, never Node's
// default under the shared system temp directory, where another user could plant
// compiled code. A directory that is a symlink, not ours, or open to group or other
// disables it. NODE_COMPILE_CACHE, when set, is Node's own choice and wins; any failure
// runs without a cache.
function enableCompileCache() {
  try {
    const mod = require('module');
    if (typeof mod.enableCompileCache !== 'function' || process.env.NODE_COMPILE_CACHE) return;
    const os = require('os');
    const uid = typeof process.getuid === 'function' ? process.getuid() : (process.env.USERNAME || 'win');
    const parent = path.join(os.tmpdir(), `pan-hooks-${uid}`);
    const dir = path.join(parent, 'compile-cache');
    for (const d of [parent, dir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(d);
      if (st.isSymbolicLink()) return;
      // POSIX only: Windows reports synthetic mode bits.
      if (typeof process.getuid === 'function' && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) return;
    }
    mod.enableCompileCache(dir);
  } catch { /* best effort: run uncached */ }
}
enableCompileCache();

const { error, output, buildCachedContext } = require('./lib/core.cjs');
const state = require('./lib/state.cjs');
const phase = require('./lib/phase.cjs');
const roadmap = require('./lib/roadmap.cjs');
const verify = require('./lib/verify.cjs');
const config = require('./lib/config.cjs');
const template = require('./lib/template.cjs');
const milestone = require('./lib/milestone.cjs');
const commands = require('./lib/commands.cjs');
const init = require('./lib/init.cjs');
const frontmatter = require('./lib/frontmatter.cjs');
const contextBudget = require('./lib/context-budget.cjs');
const focus = require('./lib/focus.cjs');
const codebase = require('./lib/codebase.cjs');
const memory = require('./lib/memory.cjs');
const bus = require('./lib/bus.cjs');
const cost = require('./lib/cost.cjs');
const costRebuild = require('./lib/cost-rebuild.cjs');
const preview = require('./lib/preview.cjs');
const reviewDeep = require('./lib/review-deep.cjs');
const findings = require('./lib/findings.cjs');
const verifyPlanSet = require('./lib/verify-plan-set.cjs');
const verifyIntegrity = require('./lib/verify-integrity.cjs');
const phaseGate = require('./lib/phase-gate.cjs');
const testGate = require('./lib/test-gate.cjs');
const verifyRed = require('./lib/verify-red.cjs');
const verifyScope = require('./lib/verify-scope.cjs');
const mutate = require('./lib/mutate.cjs');
const knowledge = require('./lib/knowledge.cjs');
const skillAlign = require('./lib/skill-align.cjs');
const hygiene = require('./lib/hygiene.cjs');
const whatif = require('./lib/whatif.cjs');
const optimize = require('./lib/optimize.cjs');
const git = require('./lib/git.cjs');
const distill = require('./lib/distill.cjs');
const experiment = require('./lib/experiment.cjs');
const runner = require('./lib/runner.cjs');
const docLint = require('./lib/doc-lint.cjs');
const learnLint = require('./lib/learn-lint.cjs');
const learnIndex = require('./lib/learn-index.cjs');
const links = require('./lib/links.cjs');
const { setPlanningRoot, describePlanningRoot } = require('./lib/planning-root.cjs');
const stateCompact = require('./lib/state-compact.cjs');

/**
 * Get the value following a flag in the args array.
 * @param {string[]} args - CLI arguments
 * @param {string} flag - Flag name (e.g., '--phase')
 * @param {*} [defaultVal=null] - Default if flag missing or no value follows
 * @returns {string|null} The value after the flag, or defaultVal
 */
/**
 * The usage lines this file's header gives for one command (and subcommand), or
 * null when it lists none. The header is the per-command reference that ships
 * with every install; docs/CLI-REFERENCE.md is the full one.
 * @param {string} command
 * @param {string|null} sub
 * @returns {string|null}
 */
function commandHelp(command, sub) {
  let header = '';
  try { const src = require('fs').readFileSync(__filename, 'utf8'); header = src.slice(0, src.indexOf('*/')); } catch { return null; }
  // An entry is a `*   <command> …` line plus its deeper-indented continuation lines.
  const entries = [];
  for (const l of header.split('\n')) {
    if (/^\s*\*\s{3}[a-z]/.test(l)) entries.push([l.replace(/^\s*\*\s{3}/, '').trimEnd()]);
    else if (entries.length && /^\s*\*\s{4,}\S/.test(l)) entries[entries.length - 1].push(l.replace(/^\s*\*\s{3}/, '').trimEnd());
    else if (entries.length) entries.push(null);
  }
  const listed = entries.filter(Boolean);
  const starts = (e, prefix) => e[0] === prefix || e[0].startsWith(prefix + ' ') || e[0].startsWith(prefix + '|');
  let pick = sub ? listed.filter((e) => starts(e, `${command} ${sub}`)) : [];
  const exact = pick.length > 0;
  if (!exact) pick = listed.filter((e) => starts(e, command));
  if (pick.length === 0) return null;
  return `Usage (pan-tools ${command}${exact ? ' ' + sub : ''}):\n`
    + pick.map((e) => e.map((l) => '  ' + l).join('\n')).join('\n')
    + '\n\nNothing was run. Full reference: docs/CLI-REFERENCE.md';
}

function getArgValue(args, flag, defaultVal = null) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return defaultVal;
  return args[idx + 1];
}

/**
 * Read a global `--flag value` / `--flag=value` pair and REMOVE it from args,
 * so per-command parsers never see it. Returns null when the flag is absent.
 *
 * @param {string[]} args - CLI arguments (mutated)
 * @param {string} flag - Flag name (e.g. '--track')
 * @returns {string|null} The flag's value, or null
 */
function takeFlagValue(args, flag) {
  const eqArg = args.find(a => a.startsWith(`${flag}=`));
  if (eqArg) {
    const value = eqArg.slice(flag.length + 1).trim();
    if (!value) error(`Missing value for ${flag}`);
    args.splice(args.indexOf(eqArg), 1);
    return value;
  }
  const idx = args.indexOf(flag);
  if (idx === -1) return null;
  const value = args[idx + 1];
  if (!value || value.startsWith('--')) error(`Missing value for ${flag}`);
  args.splice(idx, 2);
  return value;
}

/**
 * Parse JSON string or call error() with a descriptive message.
 * @param {string} raw - Raw JSON string
 * @param {string} flagName - Flag name for error reporting
 * @returns {*} Parsed JSON value
 */
function parseJsonOrError(raw, flagName) {
  try { return JSON.parse(raw); } catch (e) { error(`Invalid JSON for ${flagName}: ${e.message}`); }
}

// ─── CLI Router ───────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);

  // Optional cwd override for sandboxed subagents running outside project root.
  let cwd = process.cwd();
  const cwdEqArg = args.find(arg => arg.startsWith('--cwd='));
  const cwdIdx = args.indexOf('--cwd');
  if (cwdEqArg) {
    const value = cwdEqArg.slice('--cwd='.length).trim();
    if (!value) error('Missing value for --cwd');
    args.splice(args.indexOf(cwdEqArg), 1);
    cwd = path.resolve(value);
  } else if (cwdIdx !== -1) {
    const value = args[cwdIdx + 1];
    if (!value || value.startsWith('--')) error('Missing value for --cwd');
    args.splice(cwdIdx, 2);
    cwd = path.resolve(value);
  }

  try {
    if (!fs.statSync(cwd).isDirectory()) error(`Invalid --cwd: ${cwd} is not a directory`);
  } catch {
    error(`Invalid --cwd: ${cwd}`);
  }

  // Which planning tree do we act on? `--cwd` moves the PROJECT root; these
  // move the PLANNING root inside it, so a repo holding several planning trees
  // can address any of them. Parsed here, before dispatch, because the answer
  // has to be settled once for every path the command will build.
  const planningDirFlag = takeFlagValue(args, '--planning-dir');
  const trackFlag = takeFlagValue(args, '--track');
  const allTracksIndex = args.indexOf('--all-tracks');
  const allTracks = allTracksIndex !== -1;
  if (allTracks) args.splice(allTracksIndex, 1);

  try {
    setPlanningRoot({ planningDir: planningDirFlag, track: trackFlag });
  } catch (e) {
    error(e.message);
  }

  const rawIndex = args.indexOf('--raw');
  const raw = rawIndex !== -1;
  if (rawIndex !== -1) args.splice(rawIndex, 1);

  const verboseIndex = args.indexOf('--verbose');
  if (verboseIndex !== -1) {
    args.splice(verboseIndex, 1);
    process.env.PAN_VERBOSE = '1';
  }

  const command = args[0];

  const USAGE = 'Usage: pan-tools <command> [args] [--raw] [--cwd <path>] [--track <name> | --planning-dir <path>] [--all-tracks]\n'
    + '\nPlanning root (which .planning tree to act on):\n'
    + '  --track <name>         act on .planning/tracks/<name>/ instead of .planning/\n'
    + '  --planning-dir <path>  act on an arbitrary project-relative planning tree\n'
    + '  --all-tracks           (hygiene, init milestone-op) the root tree AND every discovered track\n'
    + '  env: PAN_TRACK, PAN_PLANNING_DIR (flags win)\n'
    + '\nCommands: state, resolve-model, estimate-cost, find-phase, git, distill, experiment, commit, verify-summary, template, frontmatter, verify, test, review, debug, uat, merge, delegate, research, usage, feedback, generate-slug, current-timestamp, list-todos, verify-path-exists, config-ensure-section, config-set, config-get, history-digest, phases, roadmap, requirements, phase, milestone, validate, progress, next-action, design, size, autodev, context-budget, todo, scaffold, init, phase-plan-index, state-snapshot, summary-extract, rollback-snapshot, websearch, focus, journal, pause, preflight, dashboard, hud, report, learnings, deps, drift-check, memory, whatif, knowledge, skills, hygiene, review-deep, findings, preview, cost, models, squad, worktree, campaign, bus, cache, retro, codebase, standards, optimize, doc-lint, learn, links, version';

  if (!command) {
    error(USAGE);
  }

  // P-1814 (PanLoop finding 11): `--help` was the single most frequent failed
  // probe in field transcripts — 26 sightings across 10 command docs. It is
  // the most predictable thing any agent or human tries, so it works: print
  // the usage and exit 0. A missing command stays exit 1 (the error contract);
  // an explicit request for help is a success.
  if (command === '--help' || command === '-h' || command === 'help') {
    console.log(USAGE);
    process.exit(0);
  }

  // `<command> [sub] --help` prints that command's usage and runs nothing: `test run
  // --help` used to start the whole test suite, and a writer given --help would
  // write. `-h` counts only in the subcommand slots, where it cannot be a value.
  if (args.slice(1).includes('--help') || args[1] === '-h' || args[2] === '-h') {
    console.log(commandHelp(command, args[1] && !args[1].startsWith('-') ? args[1] : null) || USAGE);
    process.exit(0);
  }

  // Durable orchestration Stage A: a command that reads planning markdown and
  // writes it back holds those files' locks for its whole run, so its read and
  // its write fall inside one hold (store.cjs COMMAND_LOCKS).
  const lockRefusal = require('./lib/store.cjs').lockCommand(cwd, command, args[1], args);
  if (lockRefusal) output(lockRefusal, raw);

  switch (command) {
    case 'state': {
      const subcommand = args[1];
      if (subcommand === 'json') {
        state.cmdStateJson(cwd, raw);
      } else if (subcommand === 'update') {
        state.cmdStateUpdate(cwd, args[2], args[3]);
      } else if (subcommand === 'get') {
        state.cmdStateGet(cwd, args[2], raw);
      } else if (subcommand === 'init' || subcommand === 'section' || subcommand === 'quick-task' || subcommand === 'apply') {
        // A7b: the wholesale and by-section writers of state.md.
        const sw = require('./lib/state-write.cjs');
        if (subcommand === 'init') {
          sw.cmdStateInit(cwd, {
            coreValue: getArgValue(args, '--core-value'), focus: getArgValue(args, '--focus'),
            phase: getArgValue(args, '--phase'), phaseName: getArgValue(args, '--phase-name'),
            totalPhases: getArgValue(args, '--total-phases'), status: getArgValue(args, '--status'),
            activity: getArgValue(args, '--activity'),
            force: args.includes('--force'), keepContext: args.includes('--keep-context'),
          }, raw);
        } else if (subcommand === 'section') {
          sw.cmdStateSection(cwd, args[2] && !args[2].startsWith('--') ? args[2] : null, {
            append: getArgValue(args, '--append'), set: getArgValue(args, '--set'), under: getArgValue(args, '--under'),
          }, raw);
        } else if (subcommand === 'quick-task') {
          sw.cmdStateQuickTask(cwd, {
            description: getArgValue(args, '--description'), commit: getArgValue(args, '--commit'),
            directory: getArgValue(args, '--directory'), status: getArgValue(args, '--status'), date: getArgValue(args, '--date'),
          }, raw);
        } else {
          sw.cmdStateApply(cwd, getArgValue(args, '--json'), raw);
        }
      } else if (subcommand === 'patch') {
        const patches = {};
        for (let i = 2; i < args.length; i += 2) {
          const key = args[i].replace(/^--/, '');
          const value = args[i + 1];
          if (key && value !== undefined) {
            patches[key] = value;
          }
        }
        state.cmdStatePatch(cwd, patches, raw);
      } else if (subcommand === 'compact') {
        stateCompact.cmdStateCompact(cwd, {
          apply: args.includes('--apply'),
          keepDays: getArgValue(args, '--keep-days'),
        }, raw);
      } else if (subcommand === 'advance-plan') {
        state.cmdStateAdvancePlan(cwd, raw);
      } else if (subcommand === 'record-metric') {
        state.cmdStateRecordMetric(cwd, {
          phase: getArgValue(args, '--phase'),
          plan: getArgValue(args, '--plan'),
          duration: getArgValue(args, '--duration'),
          tasks: getArgValue(args, '--tasks'),
          files: getArgValue(args, '--files'),
        }, raw);
      } else if (subcommand === 'update-progress') {
        state.cmdStateUpdateProgress(cwd, raw, { writeCounts: args.includes('--write-counts') });
      } else if (subcommand === 'add-decision') {
        state.cmdStateAddDecision(cwd, {
          phase: getArgValue(args, '--phase'),
          summary: getArgValue(args, '--summary'),
          summary_file: getArgValue(args, '--summary-file'),
          rationale: getArgValue(args, '--rationale', ''),
          rationale_file: getArgValue(args, '--rationale-file'),
        }, raw);
      } else if (subcommand === 'add-blocker') {
        state.cmdStateAddBlocker(cwd, {
          text: getArgValue(args, '--text'),
          text_file: getArgValue(args, '--text-file'),
        }, raw);
      } else if (subcommand === 'resolve-blocker') {
        state.cmdStateResolveBlocker(cwd, getArgValue(args, '--text'), raw);
      } else if (subcommand === 'record-session') {
        state.cmdStateRecordSession(cwd, {
          stopped_at: getArgValue(args, '--stopped-at'),
          resume_file: getArgValue(args, '--resume-file', 'None'),
        }, raw);
      } else if (subcommand === 'snapshot') {
        // Alias for the top-level `state-snapshot` (P-1813). The hyphenated
        // command reads exactly like a `state` subcommand, and a field agent
        // guessed the spaced form by analogy (PanLoop finding 10). The guess
        // is semantically right, so it lands on the real handler.
        state.cmdStateSnapshot(cwd, raw);
      } else if (subcommand === 'load' || !subcommand) {
        state.cmdStateLoad(cwd, raw);
      } else {
        error(`Unknown state subcommand: ${subcommand}. Available: json, update, get, patch, init, section, quick-task, apply, compact, advance-plan, record-metric, update-progress, add-decision, add-blocker, resolve-blocker, record-session, load, snapshot`);
      }
      break;
    }

    case 'resolve-model': {
      const metadataIdx = args.indexOf('--metadata');
      const metadataJson = metadataIdx !== -1 ? args[metadataIdx + 1] : undefined;
      const attemptRaw = getArgValue(args, '--attempt');
      let attempt;
      if (attemptRaw !== null && attemptRaw !== undefined) {
        if (!/^[1-9]\d*$/.test(String(attemptRaw))) error('--attempt must be a positive integer (1 for a first try)');
        attempt = parseInt(attemptRaw, 10);
      }
      commands.cmdResolveModel(cwd, args[1], raw, metadataJson, attempt);
      break;
    }

    case 'estimate-cost': {
      commands.cmdEstimateCost(cwd, raw);
      break;
    }

    case 'find-phase': {
      if (!args[1]) error('find-phase requires a phase number');
      phase.cmdFindPhase(cwd, args[1], raw);
      break;
    }

    case 'git': {
      const subcommand = args[1];
      if (!subcommand) { error('git subcommand required. Available: commit, branch, push, status, log, stash, diff, rollback, tag, sync'); }
      git.cmdGit(cwd, subcommand, args.slice(1), raw);
      break;
    }

    case 'distill': {
      const subcommand = args[1];
      if (!subcommand) { error('distill subcommand required. Available: scan, analyze, report'); }
      distill.cmdDistill(cwd, subcommand, args.slice(1), raw);
      break;
    }

    case 'experiment': {
      const subcommand = args[1];
      if (!subcommand) { error('experiment subcommand required. Available: new, list, manifest, run, status, stop, harvest, prune'); }
      const root = getArgValue(args, '--root');

      if (subcommand === 'new') {
        const slug = args[2];
        if (!slug || slug.startsWith('--')) { error('experiment new <slug> required'); }
        const ideaPath = getArgValue(args, '--idea');
        if (!ideaPath) { error('experiment new requires --idea <path>'); }
        const runtime = getArgValue(args, '--runtime', 'claude');
        const budgetStr = getArgValue(args, '--budget');
        const budget = budgetStr != null ? parseInt(budgetStr, 10) : null;
        const skipInstaller = args.includes('--skip-installer');
        const result = experiment.newExperiment(slug, { ideaPath, runtime, root, budget, skipInstaller });
        output(result, raw);
      } else if (subcommand === 'list') {
        const includeArchived = args.includes('--include-archived');
        const result = experiment.listExperiments({ root, includeArchived });
        output(result, raw);
      } else if (subcommand === 'manifest') {
        const slug = args[2];
        if (!slug || slug.startsWith('--')) { error('experiment manifest <slug> required'); }
        const result = experiment.getExperimentManifest(slug, { root });
        output(result, raw);
      } else if (subcommand === 'run') {
        const slug = args[2];
        if (!slug || slug.startsWith('--')) { error('experiment run <slug> required'); }
        const prompt = getArgValue(args, '--prompt');
        const timeoutStr = getArgValue(args, '--timeout');
        const timeoutMs = timeoutStr ? parseInt(timeoutStr, 10) * 1000 : undefined;
        const runtimeOverride = getArgValue(args, '--runtime-override');
        const runOpts = { root };
        if (prompt) runOpts.prompt = prompt;
        if (timeoutMs) runOpts.timeoutMs = timeoutMs;
        if (runtimeOverride) {
          // For tests/dev: override="bin:arg1,arg2" — split on first colon, args by comma
          const [bin, argsCsv] = runtimeOverride.split(':', 2);
          runOpts.runtimeOverride = {
            bin,
            buildArgs: () => (argsCsv ? argsCsv.split(',') : []),
          };
        }
        const result = runner.runExperiment(slug, runOpts);
        // Anything but a finished run exits 1, so a script can rely on the exit code.
        output(result, raw, undefined, result.status === 'done' ? 0 : 1);
      } else if (subcommand === 'status') {
        const slug = args[2];
        if (!slug || slug.startsWith('--')) { error('experiment status <slug> required'); }
        const result = runner.tailExperimentState(slug, { root });
        output(result, raw);
      } else if (subcommand === 'stop') {
        const slug = args[2];
        if (!slug || slug.startsWith('--')) { error('experiment stop <slug> required'); }
        const result = runner.stopExperiment(slug, { root });
        output(result, raw);
      } else if (subcommand === 'harvest') {
        const slug = args[2];
        if (!slug || slug.startsWith('--')) { error('experiment harvest <slug> required'); }
        const sourceRoot = getArgValue(args, '--source-root');
        const force = args.includes('--force');
        const harvestOpts = { root, force };
        if (sourceRoot) harvestOpts.sourceRoot = sourceRoot;
        const result = experiment.harvestExperiment(slug, harvestOpts);
        output(result, raw);
      } else if (subcommand === 'prune') {
        const slug = args[2];
        if (!slug || slug.startsWith('--')) { error('experiment prune <slug> required'); }
        const hard = args.includes('--hard');
        const result = experiment.pruneExperiment(slug, { root, hard });
        output(result, raw);
      } else {
        error(`unknown experiment subcommand: ${subcommand}. Available: new, list, manifest, run, status, stop, harvest, prune`);
      }
      break;
    }

    case 'commit': {
      const amend = args.includes('--amend');
      const force = args.includes('--force');
      const failOnError = args.includes('--fail-on-error');
      const message = args[1] && !args[1].startsWith('--') ? args[1] : null;
      // Parse --files flag: collect args after --files, stopping at the next flag. A
      // filter here took every later bare argument, so `--files f --type docs` staged `docs`.
      const filesIndex = args.indexOf('--files');
      const files = [];
      if (filesIndex !== -1) {
        for (const a of args.slice(filesIndex + 1)) {
          if (a.startsWith('--')) break;
          files.push(a);
        }
      }
      const commitType = getArgValue(args, '--type');
      commands.cmdCommit(cwd, message, files, raw, amend, { type: commitType, force, failOnError });
      break;
    }

    case 'verify-summary': {
      const summaryPath = args[1];
      const checkCount = Math.max(1, Math.min(parseInt(getArgValue(args, '--check-count', '2'), 10) || 2, 20));
      verify.cmdVerifySummary(cwd, summaryPath, checkCount, raw);
      break;
    }

    case 'template': {
      const subcommand = args[1];
      if (subcommand === 'select') {
        template.cmdTemplateSelect(cwd, args[2], raw);
      } else if (subcommand === 'fill') {
        const templateType = args[2];
        const fieldsRaw = getArgValue(args, '--fields');
        template.cmdTemplateFill(cwd, templateType, {
          phase: getArgValue(args, '--phase'),
          plan: getArgValue(args, '--plan'),
          name: getArgValue(args, '--name'),
          type: getArgValue(args, '--type', 'execute'),
          wave: getArgValue(args, '--wave', '1'),
          fields: fieldsRaw ? parseJsonOrError(fieldsRaw, '--fields') : {},
        }, raw);
      } else {
        error('Unknown template subcommand. Available: select, fill');
      }
      break;
    }

    case 'frontmatter': {
      const subcommand = args[1];
      const file = args[2];
      if (subcommand === 'get') {
        frontmatter.cmdFrontmatterGet(cwd, file, getArgValue(args, '--field'), raw);
      } else if (subcommand === 'set') {
        frontmatter.cmdFrontmatterSet(cwd, file, getArgValue(args, '--field'), getArgValue(args, '--value') ?? undefined, raw);
      } else if (subcommand === 'merge') {
        frontmatter.cmdFrontmatterMerge(cwd, file, getArgValue(args, '--data'), raw);
      } else if (subcommand === 'validate') {
        frontmatter.cmdFrontmatterValidate(cwd, file, getArgValue(args, '--schema'), raw);
      } else {
        error('Unknown frontmatter subcommand. Available: get, set, merge, validate');
      }
      break;
    }

    case 'test': {
      const subcommand = args[1];
      if (subcommand === 'run') {
        testGate.cmdTestRun(cwd, {
          phase: getArgValue(args, '--phase'),
          baseline: args.includes('--baseline'),
          rebaseline: args.includes('--rebaseline'),
          command: getArgValue(args, '--command'),
          timeout: getArgValue(args, '--timeout'),
          fresh: args.includes('--fresh'),
        }, raw);
      } else if (subcommand === 'detect') {
        testGate.cmdTestDetect(cwd, raw);
      } else {
        error('Unknown test subcommand. Available: run, detect');
      }
      break;
    }

    case 'verify': {
      const subcommand = args[1];
      if (subcommand === 'plan-structure') {
        verify.cmdVerifyPlanStructure(cwd, args[2], raw);
      } else if (subcommand === 'phase-completeness') {
        verify.cmdVerifyPhaseCompleteness(cwd, args[2], raw);
      } else if (subcommand === 'references') {
        verify.cmdVerifyReferences(cwd, args[2], raw);
      } else if (subcommand === 'commits') {
        verify.cmdVerifyCommits(cwd, args.slice(2), raw);
      } else if (subcommand === 'artifacts') {
        verify.cmdVerifyArtifacts(cwd, args[2], raw);
      } else if (subcommand === 'key-links') {
        verify.cmdVerifyKeyLinks(cwd, args[2], raw);
      } else if (subcommand === 'reconcile') {
        verify.cmdVerifyReconcile(cwd, args[2], raw);
      } else if (subcommand === 'stubs') {
        verify.cmdVerifyStubs(cwd, { gate: args.includes('--gate') }, raw);
      } else if (subcommand === 'scope') {
        verify.cmdVerifyScope(cwd, args[2], raw);
      } else if (subcommand === 'stale') {
        verify.cmdVerifyStale(cwd, args[2], raw);
      } else if (subcommand === 'refresh') {
        require('./lib/verify-scope.cjs').cmdVerifyRefresh(cwd, args[2] && !args[2].startsWith('--') ? args[2] : null, { reason: getArgValue(args, '--reason') }, raw);
      } else if (subcommand === 'plan-set') {
        verifyPlanSet.cmdVerifyPlanSet(cwd, args[2], raw);
      } else if (subcommand === 'test-integrity') {
        verifyIntegrity.cmdVerifyTestIntegrity(cwd, args[2], raw);
      } else if (subcommand === 'red') {
        verifyRed.cmdVerifyRed(cwd, args[2], raw, { timeout: getArgValue(args, '--timeout') });
      } else if (subcommand === 'review-focus') {
        require('./lib/plan-lint.cjs').cmdVerifyReviewFocus(cwd, args[2], raw);
      } else if (subcommand === 'decisions') {
        require('./lib/plan-lint.cjs').cmdVerifyDecisions(cwd, args[2], raw);
      } else if (subcommand === 'gates') {
        require('./lib/plan-lint.cjs').cmdVerifyGates(cwd, args[2], raw);
      } else if (subcommand === 'requirements') {
        require('./lib/requirements-lint.cjs').cmdVerifyRequirements(cwd, raw);
      } else if (subcommand === 'traceability') {
        const tracePhase = getArgValue(args, '--phase');
        const named = args.slice(2).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--phase');
        const ids = named.filter((a) => /^[A-Z][A-Z0-9]*-\d+$/.test(a));
        // A misspelt id (auth-01) must not silently trace every requirement instead.
        if (ids.length < named.length) error(`verify traceability: not a requirement id: ${named.filter((a) => !ids.includes(a)).join(', ')} (expected e.g. AUTH-01)`);
        require('./lib/requirements-lint.cjs').cmdVerifyTrace(cwd, ids, raw, { phase: tracePhase });
      } else if (subcommand === 'mutate') {
        mutate.cmdVerifyMutate(cwd, {
          phase: getArgValue(args, '--phase') || (args[2] && !args[2].startsWith('--') ? args[2] : null),
          max: getArgValue(args, '--max'),
          seed: getArgValue(args, '--seed'),
          timeout: getArgValue(args, '--timeout'),
        }, raw);
      } else {
        error('Unknown verify subcommand. Available: plan-structure, phase-completeness, references, commits, artifacts, key-links, reconcile, stubs, scope, stale, refresh, plan-set, test-integrity, red, mutate, review-focus, decisions, gates, requirements, traceability');
      }
      break;
    }

    case 'version': {
      commands.cmdVersion(cwd, { check: args.includes('--check') }, raw);
      break;
    }

    case 'generate-slug': {
      commands.cmdGenerateSlug(args[1], raw);
      break;
    }

    case 'current-timestamp': {
      commands.cmdCurrentTimestamp(args[1] || 'full', raw);
      break;
    }

    case 'list-todos': {
      commands.cmdListTodos(cwd, args[1], raw);
      break;
    }

    case 'verify-path-exists': {
      commands.cmdVerifyPathExists(cwd, args[1], raw);
      break;
    }

    case 'config-ensure-section': {
      config.cmdConfigEnsureSection(cwd, raw);
      break;
    }

    case 'config-set': {
      config.cmdConfigSet(cwd, args[1], args[2], raw);
      break;
    }

    case 'config-get': {
      config.cmdConfigGet(cwd, args[1], raw);
      break;
    }

    case 'history-digest': {
      commands.cmdHistoryDigest(cwd, raw);
      break;
    }

    case 'phases': {
      const subcommand = args[1];
      if (subcommand === 'list') {
        const options = {
          type: getArgValue(args, '--type'),
          phase: getArgValue(args, '--phase'),
          includeArchived: args.includes('--include-archived'),
        };
        phase.cmdPhasesList(cwd, options, raw);
      } else {
        error('Unknown phases subcommand. Available: list');
      }
      break;
    }

    case 'roadmap': {
      const subcommand = args[1];
      if (subcommand === 'get-phase') {
        if (!args[2]) error('roadmap get-phase requires a phase number');
        roadmap.cmdRoadmapGetPhase(cwd, args[2], raw);
      } else if (subcommand === 'analyze') {
        roadmap.cmdRoadmapAnalyze(cwd, raw);
      } else if (subcommand === 'update-plan-progress') {
        if (!args[2]) error('roadmap update-plan-progress requires a phase number');
        roadmap.cmdRoadmapUpdatePlanProgress(cwd, args[2], raw);
      } else if (subcommand === 'slice') {
        if (!args[2]) error('roadmap slice requires a phase number');
        roadmap.cmdRoadmapSlice(cwd, args[2], { write: args.includes('--write') }, raw);
      } else if (subcommand === 'compact') {
        const keepIdx = args.indexOf('--keep');
        const keep = keepIdx !== -1 ? Number(args[keepIdx + 1]) : undefined;
        if (keepIdx !== -1 && !(Number.isInteger(keep) && keep >= 0)) error('roadmap compact --keep needs a whole number of phases (0 or more)');
        require('./lib/roadmap-compact.cjs').cmdRoadmapCompact(cwd, { apply: args.includes('--apply'), keep }, raw);
      } else {
        error('Unknown roadmap subcommand. Available: get-phase, analyze, update-plan-progress, slice, compact');
      }
      break;
    }

    case 'requirements': {
      const subcommand = args[1];
      if (subcommand === 'mark-complete') {
        milestone.cmdRequirementsMarkComplete(cwd, args.slice(2).filter((a) => a !== '--release'), raw, { release: args.includes('--release') });
      } else if (subcommand === 'reopen') {
        const rest = args.slice(2);
        const ids = [];
        for (let i = 0; i < rest.length; i++) {
          if (rest[i] === '--reason' || rest[i] === '--phase') { i++; continue; }
          if (rest[i] === '--hold') continue;
          ids.push(rest[i]);
        }
        milestone.cmdRequirementsReopen(cwd, ids, {
          reason: getArgValue(args, '--reason'), phase: getArgValue(args, '--phase'), hold: args.includes('--hold'),
        }, raw);
      } else {
        error('Unknown requirements subcommand. Available: mark-complete, reopen');
      }
      break;
    }

    case 'phase': {
      const subcommand = args[1];
      if (subcommand === 'next-decimal') {
        if (!args[2]) error('phase next-decimal requires a base phase number');
        phase.cmdPhaseNextDecimal(cwd, args[2], raw);
      } else if (subcommand === 'add') {
        phase.cmdPhaseAdd(cwd, args.slice(2).join(' '), raw);
      } else if (subcommand === 'insert') {
        if (!args[2]) error('phase insert requires a phase number');
        phase.cmdPhaseInsert(cwd, args[2], args.slice(3).join(' '), raw);
      } else if (subcommand === 'remove') {
        if (!args[2]) error('phase remove requires a phase number');
        const forceFlag = args.includes('--force');
        phase.cmdPhaseRemove(cwd, args[2], { force: forceFlag, withDecimals: args.includes('--with-decimals') }, raw);
      } else if (subcommand === 'complete') {
        if (!args[2]) error('phase complete requires a phase number');
        const noCommit = args.includes('--no-commit');
        phase.cmdPhaseComplete(cwd, args[2], raw, { noCommit, force: args.includes('--force'), reason: getArgValue(args, '--reason') });
      } else if (subcommand === 'gate') {
        phaseGate.cmdPhaseGate(cwd, args[2], raw, { mode: getArgValue(args, '--mode') || undefined });
      } else {
        error('Unknown phase subcommand. Available: next-decimal, add, insert, remove, complete, gate');
      }
      break;
    }

    case 'milestone': {
      const subcommand = args[1];
      if (subcommand === 'complete') {
        const nameIndex = args.indexOf('--name');
        const archivePhases = args.includes('--archive-phases');
        // Collect --name value (everything after --name until next flag or end)
        let milestoneName = null;
        if (nameIndex !== -1) {
          const nameArgs = [];
          for (let i = nameIndex + 1; i < args.length; i++) {
            if (args[i].startsWith('--')) break;
            nameArgs.push(args[i]);
          }
          milestoneName = nameArgs.join(' ') || null;
        }
        const noCommitMilestone = args.includes('--no-commit');
        milestone.cmdMilestoneComplete(cwd, args[2], { name: milestoneName, archivePhases, noCommit: noCommitMilestone }, raw);
      } else {
        error('Unknown milestone subcommand. Available: complete');
      }
      break;
    }

    case 'validate': {
      const subcommand = args[1];
      if (subcommand === 'consistency') {
        verify.cmdValidateConsistency(cwd, raw);
      } else if (subcommand === 'health') {
        const repairFlag = args.includes('--repair');
        const standardsFlag = args.includes('--standards');
        const fullFlag = args.includes('--full');
        const driftFlag = args.includes('--drift');
        const linksFlag = args.includes('--links');
        verify.cmdValidateHealth(cwd, { repair: repairFlag, standards: standardsFlag, full: fullFlag, drift: driftFlag, links: linksFlag, only: (getArgValue(args, '--only') || '').split(',').map((s) => s.trim()).filter(Boolean) }, raw);
      } else if (subcommand === 'deployment') {
        verify.cmdValidateDeployment(cwd, raw);
      } else {
        error('Unknown validate subcommand. Available: consistency, health, deployment');
      }
      break;
    }

    case 'autodev': {
      // A1: the deterministic outer loop — a fresh host session per unit, stops in code.
      require('./lib/autodev.cjs').cmdAutodev(cwd, args[1], {
        host: getArgValue(args, '--host'), maxUsd: getArgValue(args, '--max-usd'), maxUsdDay: getArgValue(args, '--max-usd-day'),
        maxTurns: getArgValue(args, '--max-turns'), run: getArgValue(args, '--run'), worktrees: args.includes('--worktrees'), quality: args.includes('--quality'),
        ci: args.includes('--ci') ? (getArgValue(args, '--ci') === 'local' ? 'local' : 'pr') : false, ciRounds: getArgValue(args, '--ci-rounds'), ciPush: args.includes('--ci-push'), ciBase: getArgValue(args, '--ci-base'),
      }, raw);
      break;
    }

    case 'design': {
      if (args[1] !== 'paths' && args[1] !== 'handoff') error('Unknown design subcommand. Available: paths, handoff');
      require('./lib/design-handoff.cjs').cmdDesign(cwd, args[1], args.slice(2), raw);
      break;
    }

    case 'next-action': {
      require('./lib/next-action.cjs').cmdNextAction(cwd, raw);
      break;
    }

    case 'size': {
      // Right-sized ceremony: lean or full for a phase or a quick task (sizing.cjs).
      const S = require('./lib/sizing.cjs');
      const subcommand = args[1];
      const opts = { quality: args.includes('--quality'), full: args.includes('--full') };
      if (subcommand === 'phase') {
        if (!args[2] || args[2].startsWith('--')) error('Usage: size phase <N> [--quality] [--full]');
        const C = require('./lib/core.cjs');
        const rp = C.getRoadmapPhaseInternal(cwd, args[2]);
        if (!(rp && rp.found) && !C.findPhaseInternal(cwd, args[2])) {
          output({ phase: args[2], error: 'phase_not_found', reason: `phase ${args[2]} is not in roadmap.md and has no directory` }, raw, 'phase_not_found', 1);
          break;
        }
        const r = S.sizePhase(cwd, args[2], opts);
        output(r, raw, r.path);
      } else if (subcommand === 'task') {
        // --file <path>: size a document (new-project's idea or brief) instead of a description.
        const file = getArgValue(args, '--file');
        const text = file ? fs.readFileSync(require('path').resolve(cwd, file), 'utf8') : args.slice(2).filter((a) => a !== '--quality' && a !== '--full').join(' ');
        if (!text.trim()) error('Usage: size task "<description>" | --file <path> [--quality] [--full]');
        const r = S.sizeTask(cwd, text, opts);
        output(r, raw, r.path);
      } else if (subcommand === 'phase-plan') {
        // size phase-plan <N>: the lean phase's plan, checked and recorded, with no planner.
        if (!args[2] || args[2].startsWith('--')) error('Usage: size phase-plan <N> [--quality] [--full]');
        const r = S.planLeanPhase(cwd, args[2], opts);
        output(r, raw, r.ok ? r.path : (r.error || 'failed'), r.ok ? 0 : 1);
      } else if (subcommand === 'quick-plan') {
        // size quick-plan --out <file> --num <N> "<description>": the lean quick task's plan.
        const out = getArgValue(args, '--out');
        const num = getArgValue(args, '--num');
        const skip = new Set(['--out', out, '--num', num]);
        const text = args.slice(2).filter((a) => !skip.has(a)).join(' ');
        if (!out || !text.trim()) error('Usage: size quick-plan --out <file> [--num N] "<description>"');
        const outPath = require('path').resolve(cwd, out);
        fs.mkdirSync(require('path').dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, S.leanQuickPlan(cwd, text, num));
        output({ written: true, path: out }, raw, out);
      } else if (subcommand === 'plan-check') {
        if (!args[2] || args[2].startsWith('--')) error('Usage: size plan-check <N>');
        const r = S.engineCheckPlans(cwd, args[2]);
        if (r.ok) {
          const rec = S.recordEngineCheck(cwd, args[2], r);
          r.recorded = !rec.error;
          if (rec.error) r.record_error = rec.reason || rec.error;
        }
        output(r, raw, r.ok ? 'passed' : 'failed', r.ok && r.recorded ? 0 : 1);
      } else {
        error('Unknown size subcommand. Available: phase, task, phase-plan, quick-plan, plan-check');
      }
      break;
    }

    case 'progress': {
      const subcommand = args[1] || 'json';
      commands.cmdProgressRender(cwd, subcommand, raw);
      break;
    }

    case 'context-budget': {
      contextBudget.cmdContextBudget(cwd, raw);
      break;
    }

    case 'todo': {
      const subcommand = args[1];
      if (subcommand === 'complete') {
        commands.cmdTodoComplete(cwd, args[2], raw);
      } else {
        error('Unknown todo subcommand. Available: complete');
      }
      break;
    }

    case 'scaffold': {
      const scaffoldType = args[1];
      const nameIndex = args.indexOf('--name');
      const scaffoldOptions = {
        phase: getArgValue(args, '--phase'),
        name: nameIndex !== -1 ? args.slice(nameIndex + 1).filter(a => !a.startsWith('--')).join(' ') : null,
      };
      commands.cmdScaffold(cwd, scaffoldType, scaffoldOptions, raw);
      break;
    }

    case 'init': {
      const workflow = args[1];
      switch (workflow) {
        case 'execute-phase': {
          const dryRun = args.includes('--dry-run');
          init.cmdInitExecutePhase(cwd, args[2], raw, { dry_run: dryRun, budget: getArgValue(args, '--budget') ?? undefined });
          break;
        }
        case 'plan-phase':
          init.cmdInitPlanPhase(cwd, args[2], raw);
          break;
        case 'new-project':
          init.cmdInitNewProject(cwd, raw);
          break;
        case 'new-milestone':
          init.cmdInitNewMilestone(cwd, raw);
          break;
        case 'quick':
          init.cmdInitQuick(cwd, args.slice(2).join(' '), raw);
          break;
        case 'resume':
          init.cmdInitResume(cwd, raw);
          break;
        case 'verify-work':
          init.cmdInitVerifyWork(cwd, args[2], raw);
          break;
        case 'phase-op':
          init.cmdInitPhaseOp(cwd, args[2], raw);
          break;
        case 'todos':
          init.cmdInitTodos(cwd, args[2], raw);
          break;
        case 'milestone-op':
          init.cmdInitMilestoneOp(cwd, raw, { allTracks });
          break;
        case 'map-codebase':
          init.cmdInitMapCodebase(cwd, raw);
          break;
        case 'progress':
          init.cmdInitProgress(cwd, raw);
          break;
        default:
          error(`Unknown init workflow: ${workflow}\nAvailable: execute-phase, plan-phase, new-project, new-milestone, quick, resume, verify-work, phase-op, todos, milestone-op, map-codebase, progress`);
      }
      break;
    }

    case 'phase-plan-index': {
      const failedIdx = args.indexOf('--failed');
      phase.cmdPhasePlanIndex(cwd, args[1], raw, { failed: failedIdx !== -1 ? args[failedIdx + 1] : null });
      break;
    }

    case 'state-snapshot': {
      state.cmdStateSnapshot(cwd, raw);
      break;
    }

    case 'summary-extract': {
      const summaryPath = args[1];
      const fieldsIndex = args.indexOf('--fields');
      const fields = fieldsIndex !== -1 ? args.slice(fieldsIndex + 1).filter(a => !a.startsWith('--')).flatMap(a => a.split(',')) : null;
      commands.cmdSummaryExtract(cwd, summaryPath, fields, raw);
      break;
    }

    case 'rollback-snapshot': {
      commands.cmdRollbackSnapshot(cwd, args[1], raw);
      break;
    }

    case 'websearch': {
      const query = args[1];
      await commands.cmdWebsearch(query, {
        limit: parseInt(getArgValue(args, '--limit', '10'), 10),
        freshness: getArgValue(args, '--freshness'),
      }, raw);
      break;
    }

    case 'focus': {
      const subcommand = args[1];
      if (subcommand === 'scan') {
        focus.cmdFocusScan(cwd, raw, ...args.slice(2));
      } else if (subcommand === 'plan') {
        focus.cmdFocusPlan(cwd, raw, ...args.slice(2));
      } else if (subcommand === 'sync') {
        focus.cmdFocusSync(cwd, raw, ...args.slice(2));
      } else if (subcommand === 'exec') {
        focus.cmdFocusExec(cwd, raw, ...args.slice(2));
      } else if (subcommand === 'auto') {
        focus.cmdFocusAuto(cwd, raw, ...args.slice(2));
      } else if (subcommand === 'open') {
        focus.cmdFocusOpen(cwd, raw, ...args.slice(2));
      } else if (subcommand === 'close') {
        focus.cmdFocusClose(cwd, raw, ...args.slice(2));
      } else if (subcommand === 'route') {
        focus.cmdFocusRoute(cwd, raw, ...args.slice(2));
      } else if (subcommand === 'design') {
        // design is a workflow-only command (no core function)
        // The AI reads commands/pan/focus-design.md directly
        output({ command: 'focus-design', type: 'workflow', message: 'Use /pan:focus-design to invoke the 10-phase investigation pipeline' }, raw);
      } else if (subcommand === 'classify-stages') {
        const useStdin = args.includes('--stdin');
        let items;
        if (useStdin) {
          try {
            items = JSON.parse(fs.readFileSync(0, 'utf-8'));
          } catch (e) {
            error(`Failed to parse stdin JSON: ${e.message}`);
          }
        } else {
          const batch = focus.readLatestBatch(cwd);
          if (!batch) {
            output({ error: 'No batch file found. Run focus plan first.' }, raw);
            break;
          }
          if (batch.error) {
            // The newest batch is the one /pan:focus-auto --step exec runs; classifying another would
            // hand it waves for the wrong items, so an unusable newest batch is an error.
            output({ error: batch.error }, raw);
            break;
          }
          items = batch.batch;
        }
        output(focus.classifyStageDependencies(items), raw);
      } else if (subcommand === 'reflection') {
        let payload;
        try {
          payload = JSON.parse(fs.readFileSync(0, 'utf-8'));
        } catch (e) {
          error(`Failed to parse stdin JSON for focus reflection: ${e.message}`);
        }
        output(focus.determineContinuation(
          payload.run || {},
          payload.cycle || {},
          payload.batch || [],
          { tier: payload.tier }
        ), raw);
      } else {
        error('Unknown focus subcommand. Available: scan, plan, sync, exec, auto, route, open, close, design, classify-stages, reflection');
      }
      break;
    }

    case 'preflight': {
      verify.cmdPreflight(cwd, args[1] || null, raw);
      break;
    }

    case 'dashboard': {
      state.cmdDashboard(cwd, raw);
      break;
    }

    case 'hud': {
      const hud = require('./lib/hud.cjs');
      hud.cmdHud(cwd, {
        out: getArgValue(args, '--out'),
        open: args.includes('--open'),
        stdout: args.includes('--stdout'),
      }, raw);
      break;
    }

    case 'report': {
      const phaseReport = require('./lib/phase-report.cjs');
      const subcommand = args[1];
      if (subcommand === 'phase') {
        phaseReport.cmdReport(cwd, {
          action: 'phase', phase: args[2],
          out: getArgValue(args, '--out'),
          open: args.includes('--open'),
          stdout: args.includes('--stdout'),
        }, raw);
      } else if (subcommand === 'index') {
        phaseReport.cmdReport(cwd, {
          action: 'index',
          out: getArgValue(args, '--out'),
          open: args.includes('--open'),
          stdout: args.includes('--stdout'),
          bundle: args.includes('--bundle'),
        }, raw);
      } else if (subcommand === 'all') {
        phaseReport.cmdReport(cwd, { action: 'all', open: args.includes('--open') }, raw);
      } else {
        error('Unknown report subcommand. Available: phase <N>, index, all');
      }
      break;
    }

    case 'learnings': {
      const subcommand = args[1];
      if (subcommand === 'extract') {
        commands.cmdLearningsExtract(cwd, raw);
      } else if (subcommand === 'list') {
        commands.cmdLearningsList(cwd, raw);
      } else if (subcommand === 'prune') {
        const daysRaw = getArgValue(args, '--days');
        if (daysRaw !== null && !/^\d+$/.test(daysRaw)) error('learnings prune --days needs a whole number of days');
        commands.cmdLearningsPrune(cwd, {
          days: daysRaw !== null ? parseInt(daysRaw, 10) : null,
          id: getArgValue(args, '--id'),
        }, raw);
      } else {
        error('Unknown learnings subcommand. Available: extract, list, prune');
      }
      break;
    }

    case 'deps': {
      const subcommand = args[1];
      if (subcommand === 'validate') {
        verify.cmdDepsValidate(cwd, raw);
      } else {
        error('Unknown deps subcommand. Available: validate');
      }
      break;
    }

    case 'drift-check': {
      verify.cmdDriftCheck(cwd, raw, args);
      break;
    }

    case 'memory': {
      const subcommand = args[1];
      if (subcommand === 'read') {
        memory.cmdMemoryRead(cwd, args[2], raw);
      } else if (subcommand === 'append') {
        // `--cites <path[#symbol]>,...` is taken out before the entry words are joined.
        const rest = args.slice(3);
        const ci = rest.indexOf('--cites');
        const cites = ci === -1 ? undefined : rest[ci + 1];
        if (ci !== -1) rest.splice(ci, 2);
        memory.cmdMemoryAppend(cwd, args[2], rest.join(' '), raw, { cites });
      } else if (subcommand === 'list') {
        memory.cmdMemoryList(cwd, raw);
      } else if (subcommand === 'compact') {
        memory.cmdMemoryCompact(cwd, args[2], args[3], raw);
      } else if (subcommand === 'select') {
        memory.cmdMemorySelect(cwd, args[2], {
          cue: getArgValue(args, '--cue'),
          tokenBudget: getArgValue(args, '--token-budget'),
          recencyFloor: getArgValue(args, '--recency-floor'),
          all: args.includes('--all'),
          markUsed: args.includes('--mark-used'),
          expireDays: getArgValue(args, '--days'),
        }, raw);
      } else if (subcommand === 'record') {
        memory.cmdMemoryRecord(cwd, args[2] && !args[2].startsWith('--') ? args[2] : null, {
          lesson: getArgValue(args, '--lesson'),
          finding: getArgValue(args, '--finding'),
          trace: getArgValue(args, '--trace'),
          cites: getArgValue(args, '--cites'),
        }, raw);
      } else if (subcommand === 'prune') {
        const daysArg = getArgValue(args, '--days');
        if (daysArg !== null && !/^\d+$/.test(daysArg)) error('memory prune --days needs a whole number of days (0 turns expiry off)');
        const target = args[2] && !args[2].startsWith('--') ? args[2] : null;
        memory.cmdMemoryPrune(cwd, target, { apply: args.includes('--apply'), days: daysArg === null ? undefined : Number(daysArg) }, raw);
      } else if (subcommand === 'budget') {
        memory.cmdMemoryBudget(cwd, raw);
      } else if (subcommand === 'optimize') {
        const keepArg = getArgValue(args, '--keep');
        require('./lib/memory-optimize.cjs').cmdMemoryOptimize(cwd, {
          apply: args.includes('--apply'),
          keep: keepArg ? Number(keepArg) : undefined,
        }, raw);
      } else if (subcommand === 'rebuild') {
        require('./lib/memory-rebuild.cjs').cmdMemoryRebuild(cwd, {
          apply: args.includes('--apply'),
          only: getArgValue(args, '--only'),
        }, raw);
      } else {
        error('Unknown memory subcommand. Available: read, append, list, compact, select, record, prune, budget, optimize, rebuild');
      }
      break;
    }

    case 'whatif': {
      const subcommand = args[1];
      if (subcommand === 'prepare') {
        const phaseNum = args[2];
        const scenario = args.slice(3).filter(a => !a.startsWith('--')).join(' ');
        whatif.cmdWhatifPrepare(cwd, phaseNum, scenario, raw);
      } else if (subcommand === 'report') {
        const phaseNum = args[2];
        const scenarioParts = [];
        for (let i = 3; i < args.length; i++) {
          if (args[i] === '--comparison') break;
          scenarioParts.push(args[i]);
        }
        const scenario = scenarioParts.join(' ');
        const comparisonJson = getArgValue(args, '--comparison');
        whatif.cmdWhatifReport(cwd, phaseNum, scenario, comparisonJson, raw);
      } else if (subcommand === 'cleanup') {
        whatif.cmdWhatifCleanup(
          cwd,
          getArgValue(args, '--worktree'),
          getArgValue(args, '--branch'),
          args.includes('--force'),
          raw
        );
      } else {
        error('Unknown whatif subcommand. Available: prepare, report, cleanup');
      }
      break;
    }

    case 'knowledge': {
      const subcommand = args[1];
      if (subcommand === 'ask') {
        // The question is every word after `ask` that is neither a flag nor a flag's
        // value: `--recall-cue "session tokens" --max-sources 3` used to join it.
        const words = [];
        for (let i = 2; i < args.length; i++) {
          if (args[i] === '--max-sources' || args[i] === '--recall-cue') { i++; continue; }
          if (!args[i].startsWith('--')) words.push(args[i]);
        }
        const question = words.join(' ');
        const maxSources = getArgValue(args, '--max-sources');
        knowledge.cmdKnowledgeAsk(cwd, question, {
          max_sources: maxSources ? Number(maxSources) : undefined,
          recall_cue: getArgValue(args, '--recall-cue'),
        }, raw);
      } else if (subcommand === 'discuss') {
        const phaseNum = args[2];
        knowledge.cmdKnowledgeDiscuss(cwd, phaseNum, {
          subcmd: getArgValue(args, '--subcmd'),
          role: getArgValue(args, '--role'),
          content: getArgValue(args, '--content'),
          cites: getArgValue(args, '--cites'),
        }, raw);
      } else if (subcommand === 'playbook') {
        knowledge.cmdKnowledgePlaybook(cwd, {
          preview: args.includes('--preview'),
        }, raw);
      } else {
        error('Unknown knowledge subcommand. Available: ask, discuss, playbook');
      }
      break;
    }

    case 'skills': {
      const subcommand = args[1];
      const skillRoot = getArgValue(args, '--source-root') || skillAlign.resolveSkillRoot();
      if (subcommand === 'index') {
        skillAlign.cmdSkillsIndex(skillRoot, raw);
      } else if (subcommand === 'align') {
        skillAlign.cmdSkillsAlign(skillRoot, {
          draft: getArgValue(args, '--draft'),
          draftFile: getArgValue(args, '--draft-file'),
          topK: getArgValue(args, '--top'),
          minScore: getArgValue(args, '--min-score'),
          tokenBudget: getArgValue(args, '--token-budget'),
        }, raw);
      } else {
        error('Unknown skills subcommand. Available: index, align');
      }
      break;
    }

    case 'hygiene': {
      const subcommand = args[1];
      const hygieneOpts = {
        traceAgeDays: getArgValue(args, '--trace-age-days'),
        apply: args.includes('--apply'),
        allTracks,
        format: getArgValue(args, '--format') || undefined,
      };
      if (subcommand === 'scan') {
        hygiene.cmdHygieneScan(cwd, hygieneOpts, raw);
      } else if (subcommand === 'clean') {
        hygiene.cmdHygieneClean(cwd, hygieneOpts, raw);
      } else {
        error('Unknown hygiene subcommand. Available: scan [--format md], clean [--apply] [--trace-age-days N] [--all-tracks] [--track <name>]');
      }
      break;
    }

    case 'review': {
      // Program R1: the diff a reviewer reads, with the plans' intent beside it.
      const subcommand = args[1];
      if (subcommand === 'scope') {
        verifyScope.cmdReviewScope(cwd, args[2], raw);
      } else if (subcommand === 'vote') {
        // R2: merge k reviewer passes; a finding survives only with a quorum of votes.
        const valued = new Set(['--phase', '--quorum', '--out']);
        const files = args.slice(2).filter((a, i, all) => !a.startsWith('--') && !valued.has(all[i - 1]));
        require('./lib/review-vote.cjs').cmdReviewVote(cwd, { files, phase: getArgValue(args, '--phase'), quorum: getArgValue(args, '--quorum'), out: getArgValue(args, '--out') }, raw);
      } else if (subcommand === 'cross-family') {
        // R4: the review on another host's CLI, read-only; off unless the project opts in.
        require('./lib/cross-family.cjs').cmdReviewCrossFamily(cwd, args[2], {
          host: getArgValue(args, '--host'), reps: getArgValue(args, '--reps'), dryRun: args.includes('--dry-run'),
        }, raw);
      } else {
        error('Unknown review subcommand. Available: scope, vote, cross-family');
      }
      break;
    }

    case 'pause': {
      // Durable orchestration Stage D: typed pauses for a person's answer.
      if (!['open', 'answer', 'list', 'cancel'].includes(args[1])) error('Unknown pause subcommand. Available: open, answer, list, cancel');
      require('./lib/pause.cjs').cmdPause(cwd, args[1], {
        id: args[2] && !args[2].startsWith('--') ? args[2] : undefined,
        kind: getArgValue(args, '--kind'), run: getArgValue(args, '--run'), step: getArgValue(args, '--step'),
        question: getArgValue(args, '--question'), options: getArgValue(args, '--options'), expects: getArgValue(args, '--expects'),
        value: getArgValue(args, '--value'), json: getArgValue(args, '--json'), note: getArgValue(args, '--note'),
        reason: getArgValue(args, '--reason'), open: args.includes('--open'),
      }, raw);
      break;
    }

    case 'journal': {
      // Durable orchestration Stage C: the step journal a plan resumes from.
      if (!['step', 'show', 'resume-point'].includes(args[1])) error('Unknown journal subcommand. Available: step, show, resume-point');
      require('./lib/journal.cjs').cmdJournal(cwd, args[1], {
        plan: getArgValue(args, '--plan'), step: getArgValue(args, '--step'), event: getArgValue(args, '--event'),
        commit: getArgValue(args, '--commit'), file: getArgValue(args, '--file'), note: getArgValue(args, '--note'), by: getArgValue(args, '--by'),
      }, raw);
      break;
    }

    case 'merge': {
      // L6a: the human merge gate on the CLI; confirm runs only in a person's terminal.
      const subcommand = args[1];
      const M = require('./lib/merge.cjs');
      if (subcommand === 'request') {
        M.cmdMergeRequest(cwd, args[2], { phase: getArgValue(args, '--phase'), ciGreen: args.includes('--ci-green') }, raw);
      } else if (subcommand === 'confirm') {
        M.cmdMergeConfirm(cwd, args[2], raw);
      } else {
        error('Unknown merge subcommand. Available: request, confirm');
      }
      break;
    }

    case 'delegate': {
      // ADR-0053: hand one plan task's implementation to a model on the user's own
      // hardware; the executor reviews, verifies and commits.
      if (!['status', 'run', 'setup', 'attribute'].includes(args[1])) error('Unknown delegate subcommand. Available: status, run, setup, attribute');
      await require('./lib/delegate.cjs').cmdDelegate(cwd, args[1], {
        spec: getArgValue(args, '--spec'), allow: getArgValue(args, '--allow'), verify: getArgValue(args, '--verify'),
        model: getArgValue(args, '--model'), endpoint: getArgValue(args, '--endpoint'), scope: getArgValue(args, '--scope'),
        off: args.includes('--off'), dryRun: args.includes('--dry-run'),
        staged: args.includes('--staged'), ref: getArgValue(args, '--ref'),
      }, raw, { output });
      break;
    }

    case 'uat': {
      // L8: UAT results recorded through the engine, so every runtime leaves the same uat.md.
      const subcommand = args[1];
      const U = require('./lib/uat.cjs');
      if (subcommand === 'record') {
        U.cmdUatRecord(cwd, args[2], { test: getArgValue(args, '--test'), result: getArgValue(args, '--result'), reported: getArgValue(args, '--reported'), severity: getArgValue(args, '--severity'), reason: getArgValue(args, '--reason') }, raw);
      } else if (subcommand === 'status') {
        U.cmdUatStatus(cwd, args[2], raw);
      } else if (subcommand === 'evidence') {
        require('./lib/browser-evidence.cjs').cmdUatEvidence(cwd, args[2], raw);
      } else {
        error('Unknown uat subcommand. Available: record, status, evidence');
      }
      break;
    }

    case 'debug': {
      // P5: a debug session's reproduction as the closing check, and the resolved case base.
      const subcommand = args[1];
      const D = require('./lib/debug-cases.cjs');
      if (subcommand === 'repro') {
        D.cmdDebugRepro(cwd, args[2], raw, { timeout: getArgValue(args, '--timeout') });
      } else if (subcommand === 'similar') {
        D.cmdDebugSimilar(cwd, args[2], raw, { limit: getArgValue(args, '--limit') });
      } else {
        error('Unknown debug subcommand. Available: repro, similar');
      }
      break;
    }

    case 'feedback': {
      // What PAN learned here, as a report the user may share; built from counts and codes
      // only and refused rather than printed if the privacy scan matches anything.
      // A flag with no value, or followed by another of these flags, reads '' (an error),
      // so `--note --tool-errors` never prints a flag name as the user's note.
      const FEEDBACK_FLAGS = ['--note', '--tool-errors', '--days', '--format', '--self-check'];
      const flagValue = (flag) => {
        if (!args.includes(flag)) return undefined;
        const v = getArgValue(args, flag);
        return v == null || FEEDBACK_FLAGS.includes(v) ? '' : v;
      };
      require('./lib/feedback.cjs').cmdFeedback(cwd, {
        note: flagValue('--note'),
        toolErrors: args.includes('--tool-errors'),
        days: flagValue('--days'),
        format: flagValue('--format'),
        selfCheck: args.includes('--self-check'),
      }, raw);
      break;
    }

    case 'usage': {
      // Program L9: which installed commands and agents this project used, from its own files.
      require('./lib/usage.cjs').cmdUsage(cwd, raw);
      break;
    }

    case 'research': {
      // Program P3: research claims carry a source and a checked date.
      const subcommand = args[1];
      if (subcommand === 'lint') {
        require('./lib/research-lint.cjs').cmdResearchLint(cwd, args[2], { now: getArgValue(args, '--now') }, raw);
      } else if (subcommand === 'check') {
        // Research answers at most five blocking questions, each with a source or an assumption.
        require('./lib/research-lint.cjs').cmdResearchCheck(cwd, args[2], args[3], { market: args.includes('--market') }, raw);
      } else {
        error('Unknown research subcommand. Available: lint, check');
      }
      break;
    }

    case 'review-deep': {
      const subcommand = args[1];
      const phaseNum = args[2];
      const opts = {
        reviewerFile: getArgValue(args, '--reviewer-file'),
        hardenerFile: getArgValue(args, '--hardener-file'),
        metaFile: getArgValue(args, '--meta-file'),
        crossFile: getArgValue(args, '--cross-file'),
      };
      if (subcommand === 'merge') {
        reviewDeep.cmdReviewDeepMerge(cwd, phaseNum, opts, raw);
      } else if (subcommand === 'analyze') {
        reviewDeep.cmdReviewDeepAnalyze(cwd, phaseNum, opts, raw);
      } else {
        error('Unknown review-deep subcommand. Available: merge, analyze');
      }
      break;
    }

    case 'findings': {
      // Evidence loop (ADR-0049): judges' verdicts recorded from their reports, and
      // the dispositions workflows give the findings they continue past.
      const subcommand = args[1];
      const filters = {
        phase: getArgValue(args, '--phase'),
        agent: getArgValue(args, '--agent'),
        status: getArgValue(args, '--status'),
        class: getArgValue(args, '--class'),
        milestone: getArgValue(args, '--milestone'),
      };
      if (subcommand === 'record') {
        findings.cmdFindingsRecord(cwd, {
          phase: filters.phase,
          agent: filters.agent,
          file: getArgValue(args, '--file'),
          text: getArgValue(args, '--text'),
          stdin: args.includes('--stdin'),
        }, raw);
      } else if (subcommand === 'list') {
        findings.cmdFindingsList(cwd, filters, raw);
      } else if (subcommand === 'dispose') {
        findings.cmdFindingsDispose(cwd, {
          ids: findings.findingIdsIn(args.slice(2)),
          phase: filters.phase,
          agent: filters.agent,
          open: args.includes('--open'),
          severity: getArgValue(args, '--severity'),
          as: getArgValue(args, '--as'),
          reason: getArgValue(args, '--reason'),
        }, raw);
      } else if (subcommand === 'debt') {
        findings.cmdFindingsDebt(cwd, { milestone: filters.milestone }, raw);
      } else if (subcommand === 'suppressions') {
        findings.cmdFindingsSuppressions(cwd, { phase: filters.phase, agent: filters.agent }, raw);
      } else if (subcommand === 'prove') {
        findings.cmdFindingsProve(cwd, { id: findings.findingIdsIn(args.slice(2))[0], test: getArgValue(args, '--test'), timeout: getArgValue(args, '--timeout') }, raw);
      } else {
        error('Unknown findings subcommand. Available: record, list, dispose, debt, suppressions, prove');
      }
      break;
    }

    case 'preview': {
      const subcommand = args[1];
      if (subcommand === 'phase') {
        preview.cmdPreviewPhase(cwd, args[2], raw);
      } else if (subcommand === 'phases') {
        preview.cmdPreviewPhases(cwd, raw);
      } else if (subcommand === 'milestone') {
        preview.cmdPreviewMilestone(cwd, raw);
      } else {
        error('Unknown preview subcommand. Available: phase <N>, phases, milestone');
      }
      break;
    }

    case 'cost': {
      const subcommand = args[1];
      // `report` is the default, so a leading flag (`cost --format chart`) means report, as for `links`.
      if (subcommand === 'report' || !subcommand || subcommand.startsWith('--')) {
        const format = getArgValue(args, '--format', 'json');
        const since = getArgValue(args, '--since');
        const until = getArgValue(args, '--until');
        cost.cmdCostReport(cwd, { format, since, until }, raw);
      } else if (subcommand === 'append') {
        const rec = {
          agent: getArgValue(args, '--agent'),
          command: getArgValue(args, '--command'),
          model: getArgValue(args, '--model'),
          tier: getArgValue(args, '--tier'),
          input_tokens: Number(getArgValue(args, '--input-tokens', 0)),
          output_tokens: Number(getArgValue(args, '--output-tokens', 0)),
          cache_read_tokens: Number(getArgValue(args, '--cache-read-tokens', 0)),
          cache_write_tokens: Number(getArgValue(args, '--cache-write-tokens', 0)),
          phase: getArgValue(args, '--phase'),
          session: getArgValue(args, '--session'),
        };
        cost.cmdCostAppend(cwd, rec, raw);
      } else if (subcommand === 'clear') {
        cost.cmdCostClear(cwd, raw);
      } else if (subcommand === 'rebuild') {
        costRebuild.cmdCostRebuild(cwd, {
          apply: args.includes('--apply'),
          mainThread: !args.includes('--no-main-thread'),
          claudeDir: getArgValue(args, '--claude-dir'),
        }, raw);
      } else if (subcommand === 'limits') {
        cost.cmdCostLimits(cwd, raw);
      } else if (subcommand === 'budget') {
        cost.cmdCostBudget(cwd, getArgValue(args, '--phase') || (args[2] && !args[2].startsWith('--') ? args[2] : null), raw);
      } else {
        error('Unknown cost subcommand. Available: report, append, clear, rebuild, limits, budget');
      }
      break;
    }

    case 'models': {
      const subcommand = args[1];
      if (subcommand === 'check' || !subcommand) {
        cost.cmdModelsCheck(raw);
      } else {
        error('Unknown models subcommand. Available: check');
      }
      break;
    }

    case 'squad': {
      const squads = require('./lib/squads.cjs');
      const subcommand = args[1];
      if (subcommand === 'list' || !subcommand) {
        squads.cmdSquadList(raw);
      } else if (subcommand === 'show') {
        squads.cmdSquadShow(args[2], raw);
      } else {
        error('Unknown squad subcommand. Available: list, show');
      }
      break;
    }

    case 'worktree': {
      const worktree = require('./lib/worktree.cjs');
      const subcommand = args[1];
      if (subcommand === 'list' || !subcommand) {
        worktree.cmdWorktreeList(cwd, raw);
      } else if (subcommand === 'create') {
        worktree.cmdWorktreeCreate(cwd, args[2], raw, { base: getArgValue(args, '--base') });
      } else if (subcommand === 'remove') {
        worktree.cmdWorktreeRemove(cwd, args[2], getArgValue(args, '--branch'), raw, { force: args.includes('--force') });
      } else if (subcommand === 'cleanup') {
        worktree.cmdWorktreeCleanup(cwd, raw, { force: args.includes('--force') });
      } else if (subcommand === 'preflight') {
        // A3: shadow-merge branches onto the base in a throwaway worktree and run the oracle.
        worktree.cmdWorktreePreflight(cwd, {
          base: getArgValue(args, '--base'), test: getArgValue(args, '--test'),
          branches: String(getArgValue(args, '--branches') || '').split(',').map((b) => b.trim()).filter(Boolean),
        }, raw);
      } else {
        error('Unknown worktree subcommand. Available: list, create, remove, cleanup, preflight');
      }
      break;
    }

    case 'campaign': {
      const campaign = require('./lib/campaign.cjs');
      const subcommand = args[1];
      if (subcommand === 'schedule') {
        const budget = getArgValue(args, '--daily-budget');
        campaign.cmdCampaignSchedule(cwd, {
          goal: getArgValue(args, '--goal'),
          source: getArgValue(args, '--source'),
          cadence: getArgValue(args, '--cadence'),
          daily_budget: budget != null ? Number(budget) : undefined,
          enabled: args.includes('--disable') ? false : (args.includes('--resume') ? true : undefined),
          paused: args.includes('--pause') ? true : (args.includes('--resume') ? false : undefined),
          // campaign.cjs has always honoured enforce_budget; no flag reached it, so
          // making the daily budget a hard stop meant editing schedule.json by hand.
          enforce_budget: args.includes('--enforce-budget') ? true : (args.includes('--advisory-budget') ? false : undefined),
        }, raw);
      } else if (subcommand === 'status' || !subcommand) {
        campaign.cmdCampaignStatus(cwd, raw);
      } else if (subcommand === 'due') {
        campaign.cmdCampaignDue(cwd, raw);
      } else if (subcommand === 'record-run') {
        const r = campaign.recordRun(cwd, {
          items_landed: Number(getArgValue(args, '--items', 0)),
          points_used: Number(getArgValue(args, '--points', 0)),
        });
        if (r.error) { error(r.error); } else { output(r, raw, `recorded · next ${r.next_due}`); }
      } else {
        error('Unknown campaign subcommand. Available: schedule, status, due, record-run');
      }
      break;
    }

    case 'bus': {
      const subcommand = args[1];
      if (subcommand === 'publish') {
        bus.cmdBusPublish(cwd, args[2], args[3], { source: getArgValue(args, '--source') }, raw);
      } else if (subcommand === 'drain') {
        const mode = getArgValue(args, '--mode', 'peek');
        const limit = getArgValue(args, '--limit');
        const offset = getArgValue(args, '--offset');
        bus.cmdBusDrain(cwd, args[2], {
          mode,
          limit: limit ? Number(limit) : undefined,
          offset: offset ? Number(offset) : undefined,
        }, raw);
      } else if (subcommand === 'list') {
        bus.cmdBusList(cwd, raw);
      } else {
        error('Unknown bus subcommand. Available: publish, drain, list');
      }
      break;
    }

    case 'cache': {
      const subcommand = args[1];
      if (subcommand === 'prime') {
        const result = buildCachedContext(cwd);
        if (args.includes('--summary')) {
          // Metadata-only form: hide full block content so agents can decide
          // whether to request the full payload.
          const summary = {
            blocks: result.blocks.map(b => ({ path: b.path, bytes: Buffer.byteLength(b.content, 'utf-8'), cache: b.cache })),
            total_bytes: result.total_bytes,
            sha: result.sha,
          };
          output(summary, raw);
        } else {
          output(result, raw);
        }
      } else {
        error('Unknown cache subcommand. Available: prime [--summary]');
      }
      break;
    }


    case 'retro': {
      verify.cmdRetro(cwd, raw, args);
      break;
    }

    case 'codebase': {
      const subcommand = args[1];
      if (subcommand === 'analyze-imports') {
        codebase.cmdAnalyzeImports(cwd, raw, args);
      } else if (subcommand === 'detect-languages') {
        codebase.cmdDetectLanguages(cwd, raw);
      } else if (subcommand === 'best-practices') {
        codebase.cmdBestPractices(cwd, raw);
      } else if (subcommand === 'estimate-size') {
        codebase.cmdEstimateRepoSize(cwd, raw, args);
      } else {
        error('Unknown codebase subcommand. Available: analyze-imports, detect-languages, best-practices, estimate-size');
      }
      break;
    }

    case 'standards': {
      const subcommand = args[1];
      if (subcommand === 'list') {
        config.cmdStandardsList(cwd, getArgValue(args, '--category'), raw);
      } else if (subcommand === 'select') {
        config.cmdStandardsSelect(cwd, args[2], raw);
      } else if (subcommand === 'remove') {
        config.cmdStandardsRemove(cwd, args[2], raw);
      } else if (subcommand === 'status') {
        config.cmdStandardsStatus(cwd, raw);
      } else if (subcommand === 'recommend') {
        config.cmdStandardsRecommend(cwd, raw);
      } else if (subcommand === 'phase-track') {
        config.cmdStandardsPhaseTrack(cwd, args[2], raw);
      } else if (subcommand === 'tools') {
        config.cmdStandardsTools(cwd, args[2], raw);
      } else {
        error('Unknown standards subcommand. Available: list, select, remove, status, recommend, phase-track, tools');
      }
      break;
    }

    case 'optimize': {
      const subcommand = args[1];
      if (subcommand === 'trace') {
        const traceSub = args[2];
        const tokensWasted = getArgValue(args, '--tokens-wasted');
        optimize.cmdOptimizeTrace(cwd, traceSub, {
          sessionId: getArgValue(args, '--session'),
          all: args.includes('--all'),
          description: getArgValue(args, '--description'),
          command: getArgValue(args, '--command'),
          phase: getArgValue(args, '--phase'),
          // trace log opts
          agent: getArgValue(args, '--agent'),
          type: getArgValue(args, '--type'),
          category: getArgValue(args, '--category'),
          impact: getArgValue(args, '--impact'),
          correction: getArgValue(args, '--correction'),
          tokens_wasted: tokensWasted ? Number(tokensWasted) : null,
          context: (() => { const v = getArgValue(args, '--context'); if (!v) return null; try { return JSON.parse(v); } catch { return null; } })(),
        }, raw);
      } else if (subcommand === 'learn') {
        optimize.cmdOptimizeLearn(cwd, {
          sessionId: getArgValue(args, '--session'),
          sessions: getArgValue(args, '--sessions'),
        }, raw);
      } else if (subcommand === 'apply') {
        optimize.cmdOptimizeApply(cwd, {
          reportPath: getArgValue(args, '--report'),
        }, raw);
      } else if (subcommand === 'revert') {
        optimize.cmdOptimizeRevert(cwd, {
          applyId: args[2] && !args[2].startsWith('--') ? args[2] : null,
          last: args.includes('--last'),
        }, raw);
      } else if (subcommand === 'list') {
        optimize.cmdOptimizeList(cwd, raw);
      } else if (subcommand === 'stats') {
        optimize.cmdOptimizeStats(cwd, raw);
      } else {
        error('Unknown optimize subcommand. Available: trace, learn, apply, revert, list, stats');
      }
      break;
    }

    case 'doc-lint': {
      const subcommand = args[1];
      if (subcommand === 'schema-check') {
        const schemaPath = args[2];
        if (!schemaPath || schemaPath.startsWith('--')) { error('doc-lint schema-check <path> required'); }
        docLint.cmdDocLintSchemaCheck(cwd, schemaPath, { raw });
        break;
      }
      if (subcommand === 'counts') {
        const dir = args[2];
        if (!dir || dir.startsWith('--')) { error('doc-lint counts <dir> required'); }
        const exclude = [];
        for (let k = 0; k < args.length; k++) if (args[k] === '--exclude') exclude.push(args[k + 1]);
        docLint.cmdDocLintCounts(cwd, dir, { raw, exclude });
        break;
      }
      if (subcommand === 'flags') {
        const docDirs = [];
        for (let k = 0; k < args.length; k++) if (args[k] === '--doc-dir') docDirs.push(args[k + 1]);
        docLint.cmdDocLintFlags(cwd, { docDirs: docDirs.length ? docDirs : undefined }, raw);
        break;
      }
      // Default: lint a directory
      const dir = args[1];
      if (!dir || dir.startsWith('--')) { error('doc-lint <dir> required (or doc-lint schema-check <path>, doc-lint counts <dir>)'); }
      const schema = getArgValue(args, '--schema');
      const format = getArgValue(args, '--format', 'human');
      const strict = args.includes('--strict');
      const exclude = [];
      for (let k = 0; k < args.length; k++) if (args[k] === '--exclude') exclude.push(args[k + 1]);
      docLint.cmdDocLint(cwd, dir, { schema, format, strict, exclude: exclude.filter(Boolean), raw });
      break;
    }

    case 'learn': {
      const subcommand = args[1];

      // W4: pan-tools learn promote/unpromote/list-promoted (self-improvement loop)
      if (subcommand === 'promote') {
        const patternId = getArgValue(args, '--pattern');
        if (!patternId) { error('learn promote requires --pattern <id>'); }
        const scope = getArgValue(args, '--scope');
        const topic = getArgValue(args, '--topic');
        if (!scope) { error('learn promote requires --scope universal|internal'); }
        if (!topic) { error('learn promote requires --topic <name>'); }
        const summary = getArgValue(args, '--summary') || '';
        const evidence = getArgValue(args, '--evidence') || '';
        const rule = getArgValue(args, '--rule') || '';
        const appliesIn = getArgValue(args, '--applies-in') || '';
        const sourceExpsCsv = getArgValue(args, '--source-experiments') || '';
        const sourceExperiments = sourceExpsCsv
          ? sourceExpsCsv.split(',').map(s => s.trim()).filter(Boolean)
          : [];
        const sourceRoot = getArgValue(args, '--source-root') || learnLint.resolveLearningsRoot();
        const citesCsv = getArgValue(args, '--cites') || '';
        const cites = citesCsv ? citesCsv.split(',').map(s => s.trim()).filter(Boolean) : [];

        const result = optimize.promotePattern(
          { id: patternId, summary, evidence, rule, applies_in: appliesIn, source_experiments: sourceExperiments, ...(cites.length ? { cites } : {}) },
          { scope, topic, sourceRoot }
        );
        output(result, raw);
        break;
      }

      if (subcommand === 'unpromote') {
        const patternId = getArgValue(args, '--pattern');
        const scope = getArgValue(args, '--scope');
        const topic = getArgValue(args, '--topic');
        const sourceRoot = getArgValue(args, '--source-root') || learnLint.resolveLearningsRoot();
        if (!patternId || !scope || !topic) {
          error('learn unpromote requires --pattern <id> --scope <s> --topic <t>');
        }
        const result = optimize.unpromotePattern(patternId, { scope, topic, sourceRoot });
        output(result, raw);
        break;
      }

      if (subcommand === 'list-promoted') {
        const sourceRoot = getArgValue(args, '--source-root') || learnLint.resolveLearningsRoot();
        const result = optimize.listPromotedPatterns({ sourceRoot });
        output(result, raw);
        break;
      }

      if (subcommand === 'build-index') {
        const sourceRoot = getArgValue(args, '--source-root') || learnLint.resolveLearningsRoot();
        const result = learnIndex.cmdBuildIndex(sourceRoot);
        if (raw) {
          output(result, true,
            `Index written: ${result.written_to}\n` +
            `Topics: ${result.topics}\nPatterns: ${result.patterns}\n` +
            `Total tokens (est): ${result.total_tokens_est.toLocaleString()}\n` +
            `Schema version: ${result.schema_version}`);
        } else {
          output(result, false);
        }
        break;
      }

      if (subcommand === 'topics-for') {
        const sourceRoot = getArgValue(args, '--source-root') || learnLint.resolveLearningsRoot();
        const agent = getArgValue(args, '--agent');
        if (!agent) { error('learn topics-for requires --agent <name>'); }
        const minRelevance = getArgValue(args, '--min-relevance', 'medium');
        const tokenBudget = parseInt(getArgValue(args, '--token-budget', '5000'), 10);
        const cue = getArgValue(args, '--cue') || undefined;
        const result = learnIndex.cmdTopicsFor(sourceRoot, { agent, minRelevance, tokenBudget, cue });
        if (raw) {
          const head = result.mode === 'cue'
            ? `Topics for "${agent}" matching the cue (budget ${tokenBudget}):`
            : `Topics for "${agent}" (min ${minRelevance}, budget ${tokenBudget})${cue ? ' — nothing matched the cue, so by role' : ''}:`;
          const lines = [head, ``];
          for (const t of result.selected) {
            lines.push(`  [${t.relevance.padEnd(6)}] ${t.scope}/${t.name.padEnd(22)} ${t.tokens.toString().padStart(5)}t   ${t.patterns.join(', ')}`);
          }
          lines.push(``, `Selected: ${result.selected.length} topics, ${result.total_tokens} tokens`);
          if (result.dropped.length > 0) {
            lines.push(`Dropped (over budget): ${result.dropped.length} — ${result.dropped.map(d => d.name).join(', ')}`);
          }
          output(result, true, lines.join('\n'));
        } else {
          output(result, false);
        }
        break;
      }

      if (subcommand === 'lint') {
        const sourceRoot = getArgValue(args, '--source-root') || learnLint.resolveLearningsRoot();
        const scope = getArgValue(args, '--scope');
        const strict = args.includes('--strict');
        const result = learnLint.cmdLearnLint(sourceRoot, { scope, strict });
        if (raw) {
          const lines = [`Learn-Lint: ${result.summary.status.toUpperCase()}`,
            ``,
            `Patterns scanned: ${result.pattern_count} across ${result.file_count} files`,
            `Errors:   ${result.summary.errors}`,
            `Warnings: ${result.summary.warnings}`,
            ``,
          ];
          for (const v of result.violations) {
            lines.push(`[${v.severity.toUpperCase()}] ${v.code} ${v.pattern_id}: ${v.message}`);
          }
          output(result, true, lines.join('\n'), result.summary.status === 'fail' ? 1 : 0);
        } else {
          output(result, false, undefined, result.summary.status === 'fail' ? 1 : 0);
        }
        // exit code carried through output() above (it used to hard-exit 0
        // before this check, so `learn lint` never gated — M32, ADR audit 2026-08).
        break;
      }

      // BARE `learn` is the documented convenience alias for `optimize learn`
      // (docs/CLI-REFERENCE.md lists it as `learn (alias)`), so it is kept.
      //
      // An UNKNOWN subcommand, however, used to fall through to that same alias
      // and silently run trace analysis. A ledger flagged `learn` as colliding
      // with `optimize learn`; the collision turned out to be a superset rather
      // than two meanings, but this fallthrough was the real defect underneath —
      // `pan-tools learn promotee` (a typo) ran the analyser and returned a
      // trace-session error, so the caller concluded `promote` was broken.
      //
      // `learn` was also the ONLY group of the ~33 that never published an
      // "Available:" list, which made its subcommands invisible both to a user
      // and to the suggestion index that is now parsed from those strings.
      // Publishing it fixes the error AND feeds the suggester, with no second
      // list to maintain.
      //
      // A flag is not a subcommand: `learn --session <id>` and `learn --sessions N`
      // take the alias with `optimize learn`'s flags (the guard used to refuse both).
      if (subcommand && !subcommand.startsWith('--')) {
        error('Unknown learn subcommand. Available: promote, unpromote, list-promoted, build-index, topics-for, lint');
      }
      optimize.cmdOptimizeLearn(cwd, {
        sessionId: getArgValue(args, '--session'),
        sessions: getArgValue(args, '--sessions'),
      }, raw);
      break;
    }

    case 'links': {
      const subcommand = args[1];
      // `validate` is the default, flags and all: `links --strict` used to be refused
      // as an unknown subcommand while bare `links` validated.
      if (subcommand === 'validate' || !subcommand || subcommand.startsWith('--')) {
        const collectMulti = (flag) => {
          const vals = [];
          for (let i = 0; i < args.length; i++) {
            if (args[i] === flag && i + 1 < args.length) vals.push(args[i + 1]);
          }
          return vals.length ? vals : null;
        };
        const opts = {
          docRoots: collectMulti('--doc-root'),
          sourceRoots: collectMulti('--source-root'),
          strict: args.includes('--strict'),
          raw,
        };
        links.cmdLinksValidate(cwd, opts);
        break;
      }
      error(`Unknown links subcommand: ${subcommand}. Available: validate`);
    }

    default: {
      // A ledger recorded `pan-tools trace` 18 times — the most-repeated agent
      // behaviour it had seen — and every one got "unknown, go read the list".
      // But `trace` is a REAL subcommand one namespace away (`optimize trace`),
      // so naming the right form turns a dead end into a self-correction. The
      // docs were cleared as the cause, which is exactly why the fix belongs
      // here: it works whatever led the caller to type it.
      //
      // Parsed from this file's own "Available:" strings on the error path only,
      // so nothing is paid on a healthy call and no second list can drift. Fails
      // open to the original message.
      let hint = '';
      try {
        const suggest = require('./lib/suggest.cjs');
        const src = require('fs').readFileSync(__filename, 'utf8');
        const topLevel = (USAGE.split('Commands: ')[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
        hint = suggest.formatSuggestions(
          suggest.suggestCommand(command, suggest.buildSubcommandIndex(src), topLevel));
      } catch { /* suggestions are a courtesy — never let them mask the error */ }
      error(`Unknown command: ${command}.${hint} Run pan-tools --help to see available commands.`);
    }
  }
}

main();

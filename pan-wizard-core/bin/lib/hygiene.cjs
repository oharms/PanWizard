/**
 * Hygiene — project cleanup + version alignment (ADR: docs/FIELD-HARVEST-2026-07.md follow-ups).
 *
 * A PAN-managed project accumulates drift as PAN versions advance and
 * campaigns run: runtime installs fall behind the latest version, legacy
 * uppercase planning filenames linger from pre-v2.2 layouts, atomic-write
 * .tmp orphans survive crashes, per-agent memory logs grow past the cap,
 * cost ledgers carry oversum rows (a session's cumulative usage booked to one
 * subagent — pre-v3.12.4 hooks wrote nothing else, and the parent-transcript
 * slice path kept producing them up to v3.28), telemetry
 * trace sessions pile up unboundedly, and stray fragment `.planning/`
 * directories appear where a mapping step once ran.
 *
 * Two commands, one module:
 *   - scan  — detect all of the above, report findings (read-only)
 *   - clean — apply the SAFE fixes (case renames, tmp removal, memory
 *             compaction, ledger quarantine-by-rename, trace pruning);
 *             dry-run by default, `--apply` to execute. Version drift and
 *             fragment dirs are never auto-fixed — they get remediation
 *             text instead (installer re-run / manual delete).
 *
 * Nothing here deletes user content: the poisoned ledger is renamed in
 * place (quarantined-<date> suffix), and only derived/ephemeral artifacts
 * (.tmp orphans, aged trace sessions) are removed outright.
 */

const fs = require('fs');
const path = require('path');
const { output, safeReadFile, toPosix, buildCachedContext } = require('./core.cjs');
const {
  HYGIENE_TRACE_RETENTION_DAYS,
  HYGIENE_TRACE_KEEP_MIN,
  HYGIENE_LEDGER_SUSPECT_RATIO,
  HYGIENE_LEDGER_SUSPECT_MASS_RATIO,
  HYGIENE_REPORT_KEEP_MIN,
  CACHE_BLOCK_WARN_TOKENS,
  CACHE_BLOCK_CRIT_TOKENS,
  CACHE_FILE_WARN_TOKENS,
  HYGIENE_LEDGER_MIN_RECORDS,
  HYGIENE_TMP_AGE_MS,
  CHARS_PER_TOKEN,
  STATE_FILE,
  ROADMAP_FILE,
  REQUIREMENTS_FILE,
} = require('./constants.cjs');
const { planningPath, planningRel, detectPlanningModel } = require('./utils.cjs');
const { detectForeignPlanningTree } = require('./foreign-planning.cjs');
const { listMemoryAgents, readMemory, compactMemory, pruneMemory, RESERVED_MEMORY_NAMES } = require('./memory.cjs');
const { readRecords, isSuspectRecord, METRICS_DIR, TOKENS_FILE } = require('./cost.cjs');
const { assessCacheTtl } = require('./context-budget.cjs');
const { planningRootRel, planningRoots, withPlanningRoot, describePlanningRoot, TRACKS_DIR } = require('./planning-root.cjs');

/** Runtime config dirs a PAN install can live in, relative to project root. */
const RUNTIME_DIRS = [
  { runtime: 'claude', dir: '.claude' },
  { runtime: 'codex', dir: '.codex' },
  { runtime: 'gemini', dir: '.gemini' },
  { runtime: 'opencode', dir: '.opencode' },
  { runtime: 'copilot', dir: '.github' },
  { runtime: 'pi', dir: '.pi' },
];

const MANIFEST_NAME = 'pan-file-manifest.json';

/**
 * Per-transcript read cursor written beside the ledger by hooks/pan-cost-logger.js.
 * Mirrored here by name because hooks are standalone and export nothing importable
 * into the core; quarantining a ledger without clearing this leaves the fresh
 * ledger inheriting the old one's read position.
 */
const COST_CURSOR_FILE = '.cost-cursor.json';

/** Pre-v2.2 uppercase planning filenames whose canonical form is lowercase. */
const LEGACY_UPPERCASE_FILES = [
  'STATE.md', 'ROADMAP.md', 'PROJECT.md', 'REQUIREMENTS.md',
  'MILESTONES.md', 'STANDARDS.md', 'PAUSE.md',
];

const MEMORY_ENTRY_CAP = (() => {
  try { return require('./memory.cjs').DEFAULT_MAX_ENTRIES || 500; } catch { return 500; }
})();

// ─── Small helpers ──────────────────────────────────────────────────────────

/** Compare dotted versions; returns -1/0/1. Tolerates missing segments. */
function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Version of the pan-wizard-core copy executing this code (install or source root). */
function ownVersion() {
  const pkg = safeReadFile(path.resolve(__dirname, '..', '..', '..', 'package.json'));
  if (!pkg) return null;
  try { return JSON.parse(pkg).version || null; } catch { return null; }
}

function mkFinding(check, severity, relPath, detail, fix) {
  // `track` is stamped by scanHygiene once it knows which tree produced the
  // finding; null means the project root tree (or a project-wide check).
  return { check, severity, path: toPosix(relPath), detail, fix: fix || null, fixable: !!fix, track: null };
}

// ─── Checks ─────────────────────────────────────────────────────────────────

/**
 * H-1: version alignment across runtime installs. Report-only — the fix is
 * re-running the installer, which hygiene must not do on its own.
 */
function checkVersionAlignment(cwd) {
  const findings = [];
  const installs = [];
  for (const { runtime, dir } of RUNTIME_DIRS) {
    const manifestPath = path.join(cwd, dir, MANIFEST_NAME);
    const raw = safeReadFile(manifestPath);
    if (raw === null) {
      // A pan-wizard-core copy without a manifest is an untracked install.
      let hasCore = false;
      try { fs.accessSync(path.join(cwd, dir, 'pan-wizard-core')); hasCore = true; } catch { /* absent */ }
      if (hasCore) {
        findings.push(mkFinding('version-alignment', 'warn', path.join(dir),
          `${runtime}: pan-wizard-core present but no ${MANIFEST_NAME} — untracked install`,
          null));
      }
      continue;
    }
    let version = null;
    try { version = JSON.parse(raw).version || null; } catch { /* malformed */ }
    installs.push({ runtime, dir, version });
  }

  const own = ownVersion();
  const latest = [own, ...installs.map(i => i.version)]
    .filter(Boolean)
    .sort(compareVersions)
    .pop() || null;

  for (const i of installs) {
    if (i.version && latest && compareVersions(i.version, latest) < 0) {
      findings.push(mkFinding('version-alignment', 'warn', i.dir,
        `${i.runtime}: installed ${i.version}, latest ${latest} — re-run the installer to align`,
        null));
    }
    if (!i.version) {
      findings.push(mkFinding('version-alignment', 'warn', i.dir,
        `${i.runtime}: manifest has no version field — re-run the installer`,
        null));
    }
  }
  return { findings, installs, latest_version: latest };
}

/** H-2: legacy uppercase planning filenames (pre-v2.2 layout). */
function checkLegacyUppercase(cwd) {
  const findings = [];
  const dir = planningPath(cwd);
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return { findings }; }
  for (const name of entries) {
    if (!LEGACY_UPPERCASE_FILES.includes(name)) continue;
    const lower = name.toLowerCase();
    // Case-sensitive twin check via literal directory listing (existsSync is
    // case-insensitive on Windows and would always be true here).
    const twin = entries.includes(lower);
    if (twin) {
      findings.push(mkFinding('legacy-filenames', 'warn', planningRel(name),
        `legacy ${name} coexists with ${lower} — merge manually, auto-rename would clobber`,
        null));
    } else {
      findings.push(mkFinding('legacy-filenames', 'warn', planningRel(name),
        `legacy uppercase filename — canonical form is ${lower}`,
        { action: 'rename-lowercase', from: name, to: lower }));
    }
  }
  return { findings };
}

/**
 * Bounded recursive walk of the ACTIVE planning tree, collecting file paths.
 *
 * Never descends into `<root>/tracks/`: those are sibling planning trees, each
 * scanned in its own pass with its own root. Without this the root scan absorbs
 * every track's files — attributing their `.tmp` orphans and docs to `.planning`
 * — and `--all-tracks` counts them twice, once under the root and once under
 * the track they actually belong to.
 */
function walkPlanning(cwd, maxDepth = 5) {
  const root = planningPath(cwd);
  const tracksDir = path.join(root, TRACKS_DIR);
  const out = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (abs === tracksDir) continue;
        walk(abs, depth + 1);
      } else {
        out.push(abs);
      }
    }
  };
  walk(root, 0);
  return out;
}

/** H-3: orphaned atomic-write .tmp files older than the age threshold. */
function checkTmpOrphans(cwd, now = Date.now()) {
  const findings = [];
  for (const abs of walkPlanning(cwd)) {
    if (!abs.endsWith('.tmp')) continue;
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    if (now - stat.mtimeMs < HYGIENE_TMP_AGE_MS) continue;
    findings.push(mkFinding('tmp-orphans', 'info', path.relative(cwd, abs),
      `orphaned atomic-write temp file (age ${Math.round((now - stat.mtimeMs) / 3600000)}h)`,
      { action: 'delete' }));
  }
  return { findings };
}

/**
 * H-4: per-agent memory logs — past the entry cap (compaction never ran), holding
 * entries `memory select` no longer returns (O4: cited code gone, or unused past the
 * expiry window), and files in the folder that are not read as memory at all.
 */
function checkMemoryLogs(cwd) {
  const findings = [];
  const { agents } = listMemoryAgents(cwd);
  for (const a of agents) {
    const mem = readMemory(cwd, a.agent);
    if (!mem || !Array.isArray(mem.entries)) continue;
    const rel = planningRel('memory', `${a.agent}.md`);
    if (mem.entries.length > MEMORY_ENTRY_CAP) {
      findings.push(mkFinding('memory-bloat', 'warn', rel,
        `${mem.entries.length} entries exceeds cap ${MEMORY_ENTRY_CAP} — compaction keeps the newest`,
        { action: 'compact-memory', agent: a.agent }));
    }
    const prune = pruneMemory(cwd, a.agent);
    const stale = prune.agents ? prune.agents[0].archive : [];
    if (stale.length) {
      const gone = stale.filter(x => x.reason.startsWith('cited code gone')).length;
      findings.push(mkFinding('memory-stale', 'warn', rel,
        `${stale.length} entr${stale.length === 1 ? 'y is' : 'ies are'} stale or expired `
        + `(${gone} cite code that is gone, ${stale.length - gone} unused for ${prune.expire_days} days) — `
        + '`memory prune` archives them',
        { action: 'prune-memory', agent: a.agent }));
    }
  }
  // A file in the folder with no `## Entries` list is never read as memory (PAN's
  // own archives aside): say so rather than let it look like memory.
  for (const n of listMemoryAgents(cwd).not_loaded || []) {
    if (RESERVED_MEMORY_NAMES.includes(n.file.slice(0, -3).toLowerCase())) continue;
    findings.push(mkFinding('memory-format', 'info', planningRel('memory', n.file),
      `${n.reason}, so \`memory select\` and \`/pan:knowledge\` do not read it as memory — move the rules that still hold into an agent log with \`memory append <agent> "<rule>" --cites <path>\``,
      null));
  }
  return { findings };
}

// ─── Host memory (memory optimisation O10) ───────────────────────────────────
//
// Cross-session memory accumulates in the host, not in PAN (F7): Claude Code's auto
// memory keeps an index, MEMORY.md, and loads only its first 200 lines or 25 KB at
// the start of every session. PAN does not own that store (MI-010) and never writes
// it; it reads the index and reports what the host will silently cut, and index
// lines that hold content where a one-line pointer belongs.

const HOST_INDEX_MAX_LINES = 200;
const HOST_INDEX_MAX_BYTES = 25000;      // "25KB": the smaller reading, so a warning is never late
const HOST_INDEX_LINE_MAX_CHARS = 300;   // a pointer line is ~100–150 characters

/** The directory Claude Code keys a project's auto memory by: the git repository root, the main one for a worktree. */
function hostMemoryProjectRoot(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    let st = null;
    try { st = fs.statSync(dotGit); } catch { /* keep walking */ }
    if (st && st.isDirectory()) return dir;
    if (st && st.isFile()) {
      // A worktree: `.git` is a file naming <main>/.git/worktrees/<name>.
      const m = (safeReadFile(dotGit) || '').match(/^gitdir:\s*(.+?)\s*$/m);
      if (m) {
        const gitdir = path.resolve(dir, m[1]);
        const i = gitdir.split(path.sep).lastIndexOf('.git');
        if (i > 0 && gitdir.split(path.sep)[i + 1] === 'worktrees') return gitdir.split(path.sep).slice(0, i).join(path.sep);
      }
      return dir;
    }
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(cwd);
    dir = up;
  }
}

/**
 * Claude Code's auto-memory directory for a project, and how it was found.
 * `configDir` is Claude Code's user directory when CLAUDE_CONFIG_DIR moves it.
 */
function hostMemoryDir(cwd, homeDir, configDir = '') {
  const claudeDir = '.claude';
  const userDir = configDir || path.join(homeDir, claudeDir);
  for (const f of [path.join(cwd, claudeDir, 'settings.local.json'), path.join(cwd, claudeDir, 'settings.json'), path.join(userDir, 'settings.json')]) {
    let s = null;
    try { s = JSON.parse(safeReadFile(f) || 'null'); } catch { /* unreadable settings */ }
    if (s && typeof s.autoMemoryDirectory === 'string' && s.autoMemoryDirectory.trim()) {
      const v = s.autoMemoryDirectory.trim();
      return { dir: path.resolve(v.startsWith('~/') ? path.join(homeDir, v.slice(2)) : v), display: v, source: 'autoMemoryDirectory' };
    }
  }
  const key = hostMemoryProjectRoot(cwd).replace(/[^A-Za-z0-9]/g, '-');
  if (configDir) return { dir: path.join(configDir, 'projects', key, 'memory'), display: toPosix(path.join(configDir, 'projects', key, 'memory')), source: 'default' };
  return { dir: path.join(homeDir, claudeDir, 'projects', key, 'memory'), display: `~/${claudeDir}/projects/${key}/memory`, source: 'default' };
}

/**
 * H-11: Claude Code's auto-memory index. Read-only; never fixable by PAN.
 * @param {string} cwd
 * @param {{homeDir?: string, configDir?: string}} [opts] - a given homeDir (a test seam) ignores CLAUDE_CONFIG_DIR
 */
function checkHostMemory(cwd, opts = {}) {
  const findings = [];
  const home = opts.homeDir || require('os').homedir();
  const configDir = opts.configDir !== undefined ? opts.configDir : (opts.homeDir ? '' : (process.env.CLAUDE_CONFIG_DIR || ''));
  const loc = hostMemoryDir(cwd, home, configDir);
  const text = safeReadFile(path.join(loc.dir, 'MEMORY.md'));
  if (text == null) return { findings, host_memory: { dir: loc.display, index: false } };
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const bytes = Buffer.byteLength(text, 'utf8');
  const rel = `${loc.display}/MEMORY.md`;
  const overLines = lines.length > HOST_INDEX_MAX_LINES;
  const overBytes = bytes > HOST_INDEX_MAX_BYTES;
  if (overLines || overBytes) {
    findings.push(mkFinding('host-memory', 'warn', rel,
      `Claude Code's memory index is ${lines.length} lines / ${(bytes / 1024).toFixed(1)} KB; it loads only the first ${HOST_INDEX_MAX_LINES} lines or 25 KB at session start, so the rest is never seen. `
      + 'Keep one line per memory there and move detail into topic files (PAN does not edit this store)',
      null));
  } else if (lines.length >= HOST_INDEX_MAX_LINES * 0.9 || bytes >= HOST_INDEX_MAX_BYTES * 0.9) {
    findings.push(mkFinding('host-memory', 'info', rel,
      `Claude Code's memory index is ${lines.length} lines / ${(bytes / 1024).toFixed(1)} KB, near the ${HOST_INDEX_MAX_LINES}-line / 25 KB load limit`,
      null));
  }
  const long = lines.filter(l => l.length > HOST_INDEX_LINE_MAX_CHARS);
  if (long.length) {
    findings.push(mkFinding('host-memory', 'info', rel,
      `${long.length} index line${long.length === 1 ? ' holds' : 's hold'} content instead of a pointer (longest ${Math.max(...long.map(l => l.length))} characters; a pointer is one short line to a topic file)`,
      null));
  }
  return { findings, host_memory: { dir: loc.display, source: loc.source, index: true, lines: lines.length, bytes, long_lines: long.length } };
}

// H-12: phrases in a host's own memory that send work PAN owns somewhere else. A note
// like "edit .planning/state.md by hand" or "skip the plan for small fixes" outlives the
// install and quietly beats PAN's AGENTS.md section, since no host defines which wins.
const HOST_MEMORY_ROUTING_RULES = Object.freeze([
  ['planning_edit', /\b(edit|update|write|change|modify)\s+(the\s+)?[`'"]?\.planning\//i],
  ['state_edit', /\b(edit|update|write|change|modify)\s+(the\s+)?[`'"]?(state|roadmap)\.md\b/i],
  ['commit_cadence', /\bcommit\s+(directly\s+)?(after|on)\s+(each|every)\b/i],
  ['skip_step', /\bskip\s+(the\s+)?(plan|planning|verification|verifier|verify|review|phase\s+gate)\b/i],
  ['avoid_pan', /\b(without|instead\s+of|bypass(ing)?|don'?t\s+use|do\s+not\s+use|not\s+through)\s+(the\s+)?(PAN|pan-tools|\/pan[:-])/i],
]);

/**
 * H-12: notes in Claude Code's auto memory for this project that route a PAN-owned
 * action elsewhere. Read-only; reports the file and the rule ids, never the text.
 * Codex's memories are machine-wide and not read; Copilot's live on a server.
 * @param {string} cwd
 * @param {{homeDir?: string, configDir?: string}} [opts]
 */
function checkHostMemoryRouting(cwd, opts = {}) {
  const findings = [];
  const home = opts.homeDir || require('os').homedir();
  const configDir = opts.configDir !== undefined ? opts.configDir : (opts.homeDir ? '' : (process.env.CLAUDE_CONFIG_DIR || ''));
  const loc = hostMemoryDir(cwd, home, configDir);
  let names = [];
  try { names = fs.readdirSync(loc.dir).filter((n) => n.endsWith('.md')).sort(); } catch { return { findings }; }
  for (const name of names) {
    const text = safeReadFile(path.join(loc.dir, name));
    if (text == null) continue;
    const rules = HOST_MEMORY_ROUTING_RULES.filter(([, re]) => text.split(/\r?\n/).some((l) => re.test(l))).map(([id]) => id);
    if (!rules.length) continue;
    findings.push(mkFinding('host-memory-routing', 'info', `${loc.display}/${name}`,
      `Claude Code's memory note ${name} describes doing PAN's work another way (${rules.join(', ')}); `
      + 'it can outweigh AGENTS.md, so review it and delete what is out of date (PAN does not edit this store)',
      null));
  }
  return { findings };
}

// H-16: Codex runs a user hook only when its USER-level config.toml carries
// `[hooks.state."<hooks.json path>:<event>:<group>:<handler>"]` with a `trusted_hash`;
// without one Codex lists the hook and skips it, silently (codex-rs/hooks: `hook_key`,
// `hook_trust_status`, and `hook_states_from_stack`, which reads trust from the user
// layer and session flags only, read 2026-11-13). The installer prints a notice; this
// says afterwards whether it was acted on. Read-only: writing a trust entry would
// approve code on the user's behalf (MI-161).
const CODEX_PAN_HOOK_RE = /pan-(check-update|guard|context-monitor|cost-logger|trace-logger|stop-guard|state-reinject)/;

/** `SessionStart` → `session_start`, Codex's `hook_event_key_label`. */
function codexEventLabel(event) {
  return String(event).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/** Undo the escapes a TOML basic string can carry in a key (`\\`, `\"`, `\uXXXX`). */
function tomlBasicUnescape(s) {
  return s.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_, e) => {
    if (e[0] === 'u' || e[0] === 'U') return String.fromCodePoint(parseInt(e.slice(1), 16));
    return { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' }[e] || e;
  });
}

/**
 * The hook-state keys in a Codex config.toml that carry a `trusted_hash`, and those a
 * user disabled. Only what this check needs: the `[hooks.state."<key>"]` table form
 * Codex writes, plus the dotted and inline forms a person might type. Not a TOML parser.
 * @returns {{trusted: Set<string>, disabled: Set<string>}}
 */
function codexHookStates(text) {
  const trusted = new Set();
  const disabled = new Set();
  const KEY = String.raw`("(?:[^"\\]|\\.)*"|'[^']*')`;
  const decode = (k) => (k[0] === '"' ? tomlBasicUnescape(k.slice(1, -1)) : k.slice(1, -1));
  const note = (key, body) => {
    if (/(^|[\s,{])trusted_hash\s*=\s*["']/.test(body)) trusted.add(key);
    if (/(^|[\s,{])enabled\s*=\s*false\b/.test(body)) disabled.add(key);
  };
  const stateHeader = new RegExp(String.raw`^\[\s*hooks\s*\.\s*state\s*\.\s*${KEY}\s*\]\s*(#.*)?$`);
  const dotted = new RegExp(String.raw`^(?:hooks\s*\.\s*)?state\s*\.\s*${KEY}\s*(.*)$`);
  let table = '';      // the current [table] header, normalised
  let stateKey = null; // the key when inside [hooks.state."<key>"]
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const m = line.match(stateHeader);
      stateKey = m ? decode(m[1]) : null;
      table = line.replace(/\s+/g, '');
      continue;
    }
    if (stateKey !== null) { note(stateKey, line); continue; }
    // `"<key>" = { … }` under [hooks.state].
    if (table === '[hooks.state]') {
      const k = line.match(new RegExp(String.raw`^${KEY}\s*(.*)$`));
      if (k) note(decode(k[1]), k[2]);
      continue;
    }
    // `state."<key>".trusted_hash = …` or `state."<key>" = { … }` under [hooks], and the
    // same with a `hooks.` prefix at the top level.
    const m = line.match(dotted);
    if (m && (table === '[hooks]' || (table === '' && /^hooks\s*\./.test(line)))) {
      note(decode(m[1]), m[2].replace(/^\s*\.\s*/, ' '));
    }
  }
  return { trusted, disabled };
}

/** Compare two paths the way the same file would be named twice (realpath, Windows case). */
function samePath(a, b) {
  const norm = (p) => {
    let r = path.resolve(String(p).replace(/^\\\\\?\\/, ''));
    try { r = fs.realpathSync.native(r); } catch { /* keep the resolved form */ }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/**
 * H-16: PAN hooks in this project's `.codex/hooks.json` that Codex has not been told to
 * trust. Read-only; never fixable by PAN.
 * @param {string} cwd
 * @param {{homeDir?: string, codexHome?: string}} [opts] - a given homeDir (a test seam) ignores CODEX_HOME
 */
function checkCodexHookTrust(cwd, opts = {}) {
  const findings = [];
  const hooksPath = path.join(cwd, '.codex', 'hooks.json');
  const raw = safeReadFile(hooksPath);
  if (raw == null) return { findings };
  let cfg = null;
  try { cfg = JSON.parse(raw); } catch { return { findings }; }
  const events = cfg && cfg.hooks && typeof cfg.hooks === 'object' ? cfg.hooks : {};
  const pan = [];
  for (const [event, groups] of Object.entries(events)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((group, gi) => {
      if (!group || !Array.isArray(group.hooks)) return;
      group.hooks.forEach((h, hi) => {
        const m = h && typeof h.command === 'string' && h.command.match(CODEX_PAN_HOOK_RE);
        if (m) pan.push({ event, label: codexEventLabel(event), gi, hi, name: `pan-${m[1]}` });
      });
    });
  }
  if (!pan.length) return { findings };

  const home = opts.homeDir || require('os').homedir();
  const codexHome = opts.codexHome || (opts.homeDir ? '' : (process.env.CODEX_HOME || ''));
  const configPath = path.join(codexHome || path.join(home, '.codex'), 'config.toml');
  const display = codexHome ? toPosix(configPath) : '~/.codex/config.toml';
  const states = codexHookStates(safeReadFile(configPath));
  // Codex keys the state by the hooks.json path as it displays it; match on the path
  // part so a different spelling of the same file still counts.
  const byHandler = (set) => {
    const hits = new Set();
    for (const key of set) {
      const m = key.match(/^(.*):([a-z_]+):(\d+):(\d+)$/);
      if (m && samePath(m[1], hooksPath)) hits.add(`${m[2]}:${m[3]}:${m[4]}`);
    }
    return hits;
  };
  const trusted = byHandler(states.trusted);
  const disabled = byHandler(states.disabled);
  const untrusted = pan.filter((p) => {
    const id = `${p.label}:${p.gi}:${p.hi}`;
    return !trusted.has(id) && !disabled.has(id);
  });
  if (untrusted.length) {
    const names = [...new Set(untrusted.map((p) => p.name))].join(', ');
    findings.push(mkFinding('codex-hook-trust', 'warn', path.join('.codex', 'hooks.json'),
      `${untrusted.length} of ${pan.length} PAN hook${pan.length === 1 ? '' : 's'} in .codex/hooks.json ha${untrusted.length === 1 ? 's' : 've'} no trust entry in ${display} (${names}), `
      + 'so Codex lists them and does not run them. Open Codex in this project, run /hooks and trust the pan-* hooks (PAN does not write that file)',
      null));
  }
  return { findings, codex_hooks: { config: display, pan_hooks: pan.length, untrusted: untrusted.length } };
}

/** A quick task (a focus cycle included) whose plan has no summary after this long. */
const OPEN_TASK_STALE_MS = 24 * 3600000;

/**
 * H-14: focus work left behind (spec D9). A focus run that says it is live but has
 * recorded nothing for `focus.stale_hours`, and a quick task open for a day. Report-only:
 * stopping a run or closing a task is a decision about the work in it.
 */
function checkFocusStale(cwd, now = Date.now()) {
  const findings = [];
  const focus = require('./focus.cjs');
  const fa = focus.focusActivity(cwd, now);
  if (fa.run && fa.run.stale) {
    findings.push(mkFinding('focus-stale-run', 'info', planningRel('focus', 'auto-run.json'),
      `focus run ${fa.run.id} is ${fa.run.status} but recorded nothing since ${fa.run.last_at} (focus.stale_hours: ${fa.stale_hours})`
      + '; run `pan-tools focus auto --stop`, then `/pan:focus-auto --continue`', null));
  }
  const quickDir = planningPath(cwd, 'quick');
  let tasks = [];
  try { tasks = fs.readdirSync(quickDir); } catch { /* no quick tasks */ }
  for (const task of tasks) {
    let names;
    try { names = fs.readdirSync(path.join(quickDir, task)); } catch { continue; }
    // Any case: an older layout wrote -PLAN.md / -SUMMARY.md.
    const done = new Set(names.filter((n) => /-summary\.md$/i.test(n)).map((n) => n.toLowerCase().replace(/-summary\.md$/, '')));
    for (const plan of names.filter((n) => /-plan\.md$/i.test(n) && !done.has(n.toLowerCase().replace(/-plan\.md$/, '')))) {
      let st;
      try { st = fs.statSync(path.join(quickDir, task, plan)); } catch { continue; }
      if (now - st.mtimeMs < OPEN_TASK_STALE_MS) continue;
      const isFocus = /^source:\s*focus\s*$/m.test(safeReadFile(path.join(quickDir, task, plan)) || '');
      findings.push(mkFinding('open-task-stale', 'info', planningRel('quick', task, plan),
        `${isFocus ? 'focus cycle' : 'quick task'} open for ${Math.round((now - st.mtimeMs) / 3600000)}h with no summary`
        + (isFocus ? `; finish it, or close it: \`pan-tools focus close --dir ${planningRel('quick', task)} --status failed\`` : '; finish it with /pan:quick or write its summary'), null));
    }
  }
  return { findings };
}

/** A pause open this long has likely been forgotten. */
const PAUSE_STALE_MS = 7 * 24 * 3600000;
/** A journaled plan with no summary whose last step is this old was abandoned mid-run. */
const JOURNAL_STALE_MS = 24 * 3600000;

/**
 * H-15: durable state left behind (durable orchestration, spec D3/D4). A pause still
 * open after a week, and a plan whose journal stopped a day ago with no summary.
 * Report-only: answering a question or finishing a plan is the person's call.
 */
function checkDurableState(cwd, now = Date.now()) {
  const findings = [];
  for (const p of require('./pause.cjs').listPauses(cwd, { open: true })) {
    const age = now - Date.parse(p.created_at);
    if (!(age >= PAUSE_STALE_MS)) continue;
    findings.push(mkFinding('pause-open-stale', 'info', planningRel('pauses', `${p.id}.json`),
      `${p.kind} pause ${p.id} has waited ${Math.round(age / 86400000)} days for an answer (${p.question.slice(0, 120)})`
      + `; answer it (\`pan-tools pause answer ${p.id} --value <answer>\`) or cancel it (\`pan-tools pause cancel ${p.id} --reason <why>\`)`, null));
  }
  const J = require('./journal.cjs');
  let phases = [];
  try { phases = fs.readdirSync(planningPath(cwd, 'phases')); } catch { /* no phases */ }
  let idx = null;
  for (const ph of phases) {
    let names;
    try { names = fs.readdirSync(planningPath(cwd, 'phases', ph)); } catch { continue; }
    for (const planName of names.filter((n) => /-plan\.md$/i.test(n))) {
      const id = planName.replace(/-plan\.md$/i, '');
      if (names.some((n) => n.toLowerCase() === `${id}-summary.md`.toLowerCase())) continue;
      const j = `${id}${J.JOURNAL_SUFFIX}`;
      const rows = names.includes(j) ? J.readJournal(planningPath(cwd, 'phases', ph, j)) : [];
      // A task commit's PAN-Step trailer is evidence too: the plan's latest
      // evidence is the newer of its last journal row and its newest trailer.
      if (!idx) {
        idx = J.trailerIndex(cwd);
        if (idx.error) {
          findings.push(mkFinding('trailer-scan-failed', 'warn', planningRel('phases'),
            `PAN-Step task commits could not be read (${idx.reason}); resume points and abandoned-plan ages use the journals only`, null));
        }
      }
      let latest = null;
      const last = rows[rows.length - 1];
      if (last) latest = { at: Date.parse(last.ts), what: `recorded ${last.event} ${last.step}` };
      for (const [k, t] of idx.steps) {
        if (!k.startsWith(`${id}/`.toLowerCase()) || (latest && latest.at >= t.time * 1000)) continue;
        latest = { at: t.time * 1000, what: `committed ${k.slice(id.length + 1)}` };
      }
      const age = latest ? now - latest.at : NaN;
      if (!(age >= JOURNAL_STALE_MS)) continue;
      findings.push(mkFinding('journal-abandoned', 'info', planningRel('phases', ph, rows.length ? j : planName),
        `plan ${id} last ${latest.what} ${Math.round(age / 3600000)}h ago and has no summary`
        + `; resume it (\`pan-tools journal resume-point --plan ${id}\` names the task) or finish it`, null));
    }
  }
  return { findings };
}

/**
 * Thousands separator that does not depend on the host locale. `toLocaleString()`
 * emits a narrow no-break space in some locales and a comma in others, which
 * makes finding text vary by machine and any test asserting on it flaky.
 */
function fmtTokens(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Token mass of a ledger record across all four axes. */
function recordMass(r) {
  return (r.input_tokens || 0) + (r.output_tokens || 0)
    + (r.cache_read_tokens || 0) + (r.cache_write_tokens || 0);
}

/**
 * H-5: cost ledger dominated by physically implausible records — the oversum
 * signature, a session's cumulative usage booked to one subagent row.
 *
 * Gated on token MASS as well as record count. A count-only gate passes a ledger
 * whose few bad rows carry most of the tokens — field case: 24% of rows suspect
 * (under the 50% count gate, so "clean") holding 90% of the token mass, which
 * makes every aggregate read off that file wrong by an order of magnitude. Mass
 * is what `aggregate` actually sums, so mass is what the gate has to watch.
 */
function checkCostLedger(cwd) {
  const findings = [];
  let records = [];
  try { records = readRecords(cwd) || []; } catch { return { findings }; }
  if (records.length < HYGIENE_LEDGER_MIN_RECORDS) return { findings };

  const suspectRecords = records.filter(r => isSuspectRecord(r));
  const suspect = suspectRecords.length;
  const ratio = suspect / records.length;

  const totalMass = records.reduce((sum, r) => sum + recordMass(r), 0);
  const suspectMass = suspectRecords.reduce((sum, r) => sum + recordMass(r), 0);
  const massRatio = totalMass > 0 ? suspectMass / totalMass : 0;

  const byCount = ratio >= HYGIENE_LEDGER_SUSPECT_RATIO;
  const byMass = massRatio >= HYGIENE_LEDGER_SUSPECT_MASS_RATIO;
  if (!byCount && !byMass) return { findings };

  // Name whichever gate fired, so the remediation is not mistaken for a
  // false positive when the record count looks healthy.
  const basis = byCount && byMass ? 'record count and token mass'
    : byCount ? 'record count'
      : 'token mass';
  findings.push(mkFinding('poisoned-ledger', 'critical',
    planningRel(METRICS_DIR, TOKENS_FILE),
    `${suspect}/${records.length} records suspect (${Math.round(ratio * 100)}% of rows, ${Math.round(massRatio * 100)}% of token mass) — oversum signature (a session's cumulative usage booked to one subagent row), tripped on ${basis}; aggregates quarantine them but the file is dead weight. Run \`cost rebuild\` first while the session transcripts still exist — quarantining moves the whole ledger aside, and a rebuild afterwards has no rows left to keep`,
    { action: 'quarantine-ledger' }));
  return { findings };
}

/** H-6: telemetry trace sessions beyond retention (always keep the newest few). */
function checkStaleTraces(cwd, opts, now = Date.now()) {
  const findings = [];
  const retentionDays = Number(opts?.traceAgeDays) || HYGIENE_TRACE_RETENTION_DAYS;
  const tracesDir = path.join(planningPath(cwd), 'optimization', 'traces');
  let entries = [];
  try { entries = fs.readdirSync(tracesDir, { withFileTypes: true }); } catch { return { findings }; }
  const sessions = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const abs = path.join(tracesDir, e.name);
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    sessions.push({ name: e.name, abs, mtime: stat.mtimeMs });
  }
  sessions.sort((a, b) => b.mtime - a.mtime);
  const cutoff = now - retentionDays * 24 * 3600 * 1000;
  for (const s of sessions.slice(HYGIENE_TRACE_KEEP_MIN)) {
    if (s.mtime >= cutoff) continue;
    findings.push(mkFinding('stale-traces', 'info',
      path.relative(cwd, s.abs),
      `trace session older than ${retentionDays}d retention (and not among newest ${HYGIENE_TRACE_KEEP_MIN})`,
      { action: 'delete-dir' }));
  }
  return { findings };
}

/**
 * H-8: optimization reports past retention.
 *
 * `checkStaleTraces` pruned `optimization/traces/` but nothing ever pruned
 * `optimization/reports/`, which is where the analysis JSON lands — in the field
 * the single largest file in a planning tree was a 92 KB analysis report from a
 * session whose trace had long since been pruned. Same retention, same
 * keep-newest floor, so the two halves of one subsystem age together.
 */
function checkStaleReports(cwd, opts, now = Date.now()) {
  const findings = [];
  const retentionDays = Number(opts?.traceAgeDays) || HYGIENE_TRACE_RETENTION_DAYS;
  const reportsDir = planningPath(cwd, 'optimization', 'reports');
  let entries = [];
  try { entries = fs.readdirSync(reportsDir, { withFileTypes: true }); } catch { return { findings }; }

  const reports = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const abs = path.join(reportsDir, e.name);
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    reports.push({ name: e.name, abs, mtime: stat.mtimeMs, size: stat.size });
  }
  reports.sort((a, b) => b.mtime - a.mtime);

  const cutoff = now - retentionDays * 24 * 3600 * 1000;
  for (const r of reports.slice(HYGIENE_REPORT_KEEP_MIN)) {
    if (r.mtime >= cutoff) continue;
    findings.push(mkFinding('stale-reports', 'info',
      path.relative(cwd, r.abs),
      `optimization report older than ${retentionDays}d retention (and not among newest ${HYGIENE_REPORT_KEEP_MIN}) — ${(r.size / 1024).toFixed(1)} KB`,
      { action: 'delete' }));
  }
  return { findings };
}

/**
 * H-9: cached prompt context bloat.
 *
 * The files in CACHEABLE_CONTEXT_FILES are re-read into EVERY agent call, so
 * their combined size is the dominant recurring cost of a PAN project — cache
 * reads outweigh generated tokens by roughly two orders of magnitude. Nothing
 * used to watch this: `context-budget` measured the block and reported it
 * without any threshold, so a state.md that had grown to ~14k tokens of mostly
 * closed history was re-read for months without a single warning.
 *
 * Report-only for the block as a whole; the per-file finding carries the
 * `state compact` remediation because state.md is the file that actually grows.
 */
/**
 * Remove superseded quarantined ledgers, keeping only the one just written.
 *
 * Quarantine is deliberately non-destructive — the poisoned rows are evidence,
 * not garbage — but keeping EVERY quarantine forever turns the cure into the
 * disease. The newest is retained so the most recent evidence survives; older
 * ones have already been superseded by it.
 *
 * @param {string} metricsDirAbs - directory holding the ledger
 * @param {string} keepAbs - the quarantine file to preserve
 * @returns {number} how many were removed
 */
function pruneOldQuarantines(metricsDirAbs, keepAbs) {
  let removed = 0;
  let entries = [];
  try { entries = fs.readdirSync(metricsDirAbs); } catch { return 0; }
  const keepName = path.basename(keepAbs);
  for (const name of entries) {
    if (name === keepName) continue;
    if (!name.startsWith(`${TOKENS_FILE}.quarantined-`)) continue;
    try { fs.unlinkSync(path.join(metricsDirAbs, name)); removed++; } catch { /* leave it */ }
  }
  return removed;
}

/** How many markdown docs the planning tree holds — "is there anything to cache?". */
function planningDocCount(cwd) {
  return walkPlanning(cwd).filter(p => p.endsWith('.md')).length;
}

function checkCachedContext(cwd) {
  const findings = [];
  let cached;
  try { cached = buildCachedContext(cwd); } catch { return { findings }; }
  if (!cached || !Array.isArray(cached.blocks)) return { findings };

  // An empty block is not "small" — it means this check measures nothing, which
  // is worth saying rather than reporting a healthy zero. (PAN primes no cache,
  // ADR-0023 amended: the host caches each prompt prefix by itself, so this is
  // about measurement, not about caching.) But only for a tree that HAS planning
  // content: a freshly scaffolded `.planning/phases/` has nothing to measure yet,
  // and reporting that is noise on every new project.
  if (cached.blocks.length === 0) {
    if (planningDocCount(cwd) > 0) {
      findings.push(mkFinding('cache-context', 'info', planningRel(),
        'planning docs exist but none of the stable files this check measures (project.md, requirements.md, '
        + 'roadmap.md, state.md, standards.md), so it has nothing to read. List stable docs under config.json '
        + 'cache.extra_files to measure them',
        null));
    }
    return { findings };
  }

  const blockTokens = Math.ceil(cached.total_bytes / CHARS_PER_TOKEN);
  if (blockTokens >= CACHE_BLOCK_WARN_TOKENS) {
    const severity = blockTokens >= CACHE_BLOCK_CRIT_TOKENS ? 'critical' : 'warn';
    findings.push(mkFinding('cache-context', severity, planningRel(),
      `cached context block is ~${fmtTokens(blockTokens)} tokens across ${cached.blocks.length} file(s) `
      + `(warn ${fmtTokens(CACHE_BLOCK_WARN_TOKENS)}, critical ${fmtTokens(CACHE_BLOCK_CRIT_TOKENS)}) — `
      + 'state.md is re-read on every agent call; roadmap.md and requirements.md whole by the roadmapper and milestone work '
      + '(phase agents read `roadmap slice`)',
      null));
  }

  for (const b of cached.blocks) {
    const tokens = Math.ceil((b.content || '').length / CHARS_PER_TOKEN);
    if (tokens < CACHE_FILE_WARN_TOKENS) continue;
    const isState = String(b.path).endsWith(STATE_FILE);
    const isRoadmap = String(b.path).endsWith(ROADMAP_FILE);
    const isRequirements = String(b.path).endsWith(REQUIREMENTS_FILE);

    // The roadmap and requirements are read whole only by the roadmapper and the
    // milestone workflows now; phase agents get `roadmap slice` (O2). A roadmap
    // with shipped phases past the most recent ones can be compacted (O3).
    if (isRoadmap || isRequirements) {
      let fix = null;
      let detail = `~${fmtTokens(tokens)} tokens, read whole by the roadmapper and milestone work (phase agents read \`roadmap slice\`)`;
      if (isRoadmap) {
        const archivable = roadmapCompactionAvailable(cwd);
        if (archivable > 0) {
          fix = { action: 'compact-roadmap' };
          detail += ` — ${archivable} shipped phase section(s) can move to roadmap-history.md (\`roadmap compact\`)`;
        }
      } else {
        detail += ' — `/pan:milestone-done` archives a shipped milestone\'s requirements to `milestones/` and starts the next milestone\'s file fresh';
      }
      findings.push(mkFinding('cache-context', 'warn', b.path, detail, fix));
      continue;
    }

    // A finding may only advertise `auto-fixable` when running the fix would
    // actually change something. state.md stays over the threshold once its
    // settled history has already been archived — the remaining bulk is LIVE
    // content, and no amount of re-running `clean` will shrink it. Claiming
    // otherwise makes `clean --apply` report a permanent `failed: 1` and the
    // project never converges to clean.
    let fix = null;
    let suffix = '';
    if (isState) {
      suffix = ' — state.md section writers only append; closed history is still being re-read';
      const archivable = stateCompactionAvailable(cwd);
      if (archivable > 0) {
        fix = { action: 'compact-state' };
      } else {
        suffix = ' — already compacted; the remaining bulk is LIVE content, so trim it by hand'
          + ' (or widen the window with `state compact --keep-days N`)';
      }
    }

    findings.push(mkFinding('cache-context', 'warn', b.path,
      `~${fmtTokens(tokens)} tokens re-read on every agent call (warn ${fmtTokens(CACHE_FILE_WARN_TOKENS)})${suffix}`,
      fix));
  }

  // Lifetime signal (ADR-0046 D5): the ledger shows cache WRITES that followed
  // an idle gap of five to sixty minutes — misses a one-hour subagent cache
  // lifetime would have turned into hits. Informational and never fixable: the
  // remedy is a Claude Code setting the user weighs against the 2× write price.
  try {
    const ttl = assessCacheTtl(readRecords(cwd).filter(r => !isSuspectRecord(r)));
    if (ttl.recommend) {
      findings.push(mkFinding('cache-context', ttl.severity, planningRel(path.join(METRICS_DIR, TOKENS_FILE)), ttl.advice, null));
    }
  } catch { /* no ledger, or unreadable — nothing to say */ }
  return { findings };
}

/**
 * How many state.md sections `state compact` could archive right now.
 *
 * Consulted before offering the `compact-state` fix so hygiene never advertises
 * a remedy that would no-op. Returns 0 on any failure — an unavailable planner
 * must make the finding manual, never falsely fixable.
 */
function stateCompactionAvailable(cwd) {
  try {
    const { planStateCompaction } = require('./state-compact.cjs');
    return planStateCompaction(cwd).archivable.length;
  } catch {
    return 0;
  }
}

/** Same rule for roadmap.md: offer `compact-roadmap` only when it would archive something. */
function roadmapCompactionAvailable(cwd) {
  // Lazy for the same reason as state-compact: keep hygiene off a load-time cycle.
  return require('./roadmap-compact.cjs').roadmapCompactionAvailable(cwd);
}

/**
 * Phase state: every open phase (not ticked in the roadmap) the phase gate would
 * refuse, with the single command that moves it on. Report-only, never fixable:
 * planning, removing or re-verifying a phase is the user's call, so `hygiene clean`
 * never touches a phase. Field reports on 3.45.0 showed projects holding dozens of
 * unplanned or unverified phase directories, each one a gate refusal waiting.
 * A phase with no plans is `info` (it may simply not be reached yet); a planned
 * phase the gate refuses is `warn`; a phase that would pass is `info` too, naming
 * `phase complete`.
 */
function checkPhaseState(cwd) {
  const findings = [];
  let states;
  try { states = require('./phase-gate.cjs').phaseStates(cwd); } catch { return { findings }; }
  for (const s of states.phases) {
    const severity = s.state === 'blocked' ? 'warn' : 'info';
    const what = s.state === 'ready' ? 'ready to complete'
      : s.state === 'unplanned' ? 'not planned'
        : `blocked by ${s.blocked_by.join(', ')}`;
    const f = mkFinding('phase-state', severity, planningRel('phases', s.directory), `phase ${s.phase}: ${what} — next: ${s.next}`, null);
    f.phase = s.phase;
    f.state = s.state;
    f.blocked_by = s.blocked_by;
    f.next = s.next;
    findings.push(f);
  }
  return { findings };
}

/** H-7: fragment .planning — artifacts present but no project spine. Report-only. */
function checkPlanningFragment(cwd) {
  const findings = [];
  const dir = planningPath(cwd);
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return { findings, planning_exists: false }; }
  // A spine is whatever marks a deliberate PAN workflow — the phase model, the focus
  // model, or an orchestration campaign (PLANNING_MODEL_MARKERS, shared with
  // `validate health` so the two verbs cannot disagree about a tree). A dir holding
  // only generated artifacts (codebase maps, metrics, traces) is a stray fragment.
  if (detectPlanningModel(dir).model === 'fragment') {
    findings.push(mkFinding('planning-fragment', 'info', planningRootRel(),
      `.planning exists with ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} (${entries.slice(0, 5).join(', ')}) but no workflow spine (project/state/phases/focus/…) — likely a stray partial run; review and delete manually`,
      null));
  }
  return { findings, planning_exists: true };
}

// ─── Scan ───────────────────────────────────────────────────────────────────

/**
 * Run all hygiene checks. Read-only.
 *
 * @param {string} cwd - project root
 * @param {Object} [opts] - {traceAgeDays}
 * @returns {Object} {findings, installs, latest_version, planning_exists, summary}
 */
/**
 * Run every planning-tree check against one root, tagging each finding with
 * the track it came from.
 *
 * @param {string} cwd - project root
 * @param {{name: string|null, rel: string}} root - the tree to scan
 * @param {Object} [opts]
 * @returns {{findings: Array, planning_exists: boolean}}
 */
function scanOneRoot(cwd, root, opts) {
  return withPlanningRoot(root.rel, () => {
    // A .planning/ written by ANOTHER tool (gsd-core shares the directory name and
    // PAN's pre-v2.2 uppercase file names) must never be "repaired": the legacy
    // rename would rename its state files. One warn finding, nothing fixable, and
    // none of the per-tree checks run on it. Reality check R15.
    const foreign = detectForeignPlanningTree(planningPath(cwd));
    // A tool that SHARES the tree (planning-with-files) owns only its own names;
    // PAN's checks still apply to PAN's files. One info finding says so.
    const shared = foreign && foreign.coexists
      ? mkFinding('shared-planning-tree', 'info', planningRel(),
        `${foreign.tool} also writes into this planning tree (${foreign.evidence.join(', ')}) — PAN leaves its files alone and checks only its own`,
        null)
      : null;
    if (shared) shared.track = root.name;
    if (foreign && !foreign.coexists) {
      const f = mkFinding('foreign-planning-tree', 'warn', planningRel(),
        `planning tree belongs to ${foreign.tool} (${foreign.evidence.join(', ')}) — PAN will not rename or repair its files; run PAN with --planning-dir to give it a tree of its own (ADR-0043)`,
        null);
      f.track = root.name;
      return { findings: [f], planning_exists: true };
    }
    const fragment = checkPlanningFragment(cwd);
    const findings = [
      ...(shared ? [shared] : []),
      ...fragment.findings,
      ...checkLegacyUppercase(cwd).findings,
      ...checkTmpOrphans(cwd).findings,
      ...checkMemoryLogs(cwd).findings,
      ...checkCostLedger(cwd).findings,
      ...checkStaleTraces(cwd, opts).findings,
      ...checkStaleReports(cwd, opts).findings,
      ...checkCachedContext(cwd).findings,
      ...checkFocusStale(cwd).findings,
      ...checkDurableState(cwd).findings,
      ...checkPhaseState(cwd).findings,
    ];
    for (const f of findings) f.track = root.name;
    return { findings, planning_exists: fragment.planning_exists !== false };
  }, root.name);
}

function scanHygiene(cwd, opts) {
  // Version alignment is a property of the PROJECT (which runtimes are
  // installed, at what version), not of any planning tree — run it once no
  // matter how many trees we sweep, or a four-track repo reports the same
  // drift four times.
  const version = checkVersionAlignment(cwd);
  // The host's memory index is one per project too, whatever the tracks.
  const host = checkHostMemory(cwd, { homeDir: opts?.homeDir });
  const roots = planningRoots(cwd, { allTracks: !!opts?.allTracks });

  const hostRouting = checkHostMemoryRouting(cwd, { homeDir: opts?.homeDir });
  const codexTrust = checkCodexHookTrust(cwd, { homeDir: opts?.homeDir });
  const findings = [...version.findings, ...host.findings, ...hostRouting.findings, ...codexTrust.findings];
  const scanned = [];
  let planningExists = false;

  for (const root of roots) {
    const result = scanOneRoot(cwd, root, opts);
    if (result.planning_exists) planningExists = true;
    scanned.push({
      track: root.name,
      planning_root: root.rel,
      planning_exists: result.planning_exists,
      findings: result.findings.length,
    });
    findings.push(...result.findings);
  }

  const byCheck = {};
  for (const f of findings) byCheck[f.check] = (byCheck[f.check] || 0) + 1;
  const byTrack = {};
  for (const f of findings) {
    const key = f.track || '(root)';
    byTrack[key] = (byTrack[key] || 0) + 1;
  }

  return {
    findings,
    installs: version.installs,
    host_memory: host.host_memory,
    latest_version: version.latest_version,
    planning_exists: planningExists,
    // What was actually looked at. Present in every scan, not just --all-tracks:
    // a scan that reports "clean" must always say which tree it read, so a
    // wrong target is visible instead of passing for a clean bill of health.
    ...describePlanningRoot(cwd),
    all_tracks: !!opts?.allTracks,
    roots_scanned: scanned,
    summary: {
      total: findings.length,
      fixable: findings.filter(f => f.fixable).length,
      by_check: byCheck,
      by_track: byTrack,
      by_severity: findings.reduce((m, f) => { m[f.severity] = (m[f.severity] || 0) + 1; return m; }, {}),
    },
  };
}

// ─── Clean ──────────────────────────────────────────────────────────────────

function applyFix(cwd, finding) {
  const fix = finding.fix;
  const abs = path.join(cwd, finding.path);
  try {
    switch (fix.action) {
      case 'rename-lowercase': {
        // Defence in depth for R15: the scan never emits this fix for a foreign tree,
        // but a stale findings list or a hand-built one must not rename another
        // tool's files either.
        const owner = detectForeignPlanningTree(path.dirname(abs));
        if (owner && !owner.coexists) {
          return { applied: false, detail: 'refused: this planning tree belongs to another tool (see the foreign-planning-tree finding)' };
        }
        // Two-step rename: Windows treats case-only renames inconsistently
        // across fs layers, so hop through a temp name.
        const dir = path.dirname(abs);
        const hop = path.join(dir, `${fix.to}.case-hop`);
        fs.renameSync(abs, hop);
        fs.renameSync(hop, path.join(dir, fix.to));
        return { applied: true, detail: `renamed ${fix.from} -> ${fix.to}` };
      }
      case 'delete':
        fs.unlinkSync(abs);
        return { applied: true, detail: 'deleted' };
      case 'delete-dir':
        fs.rmSync(abs, { recursive: true, force: true });
        return { applied: true, detail: 'removed directory' };
      case 'compact-memory': {
        const r = compactMemory(cwd, fix.agent);
        if (r.error) return { applied: false, detail: r.error };
        return { applied: true, detail: `compacted to ${r.kept ?? r.entries ?? 'cap'} entries` };
      }
      case 'prune-memory': {
        const r = pruneMemory(cwd, fix.agent, { apply: true });
        if (r.error) return { applied: false, detail: r.error };
        if (!r.applied) return { applied: false, detail: 'nothing stale or expired any more' };
        return { applied: true, detail: `archived ${r.archivable} entr${r.archivable === 1 ? 'y' : 'ies'} to ${r.archive_dir}/` };
      }
      case 'compact-state': {
        // Required lazily: state-compact pulls in state.cjs, which pulls in core
        // — importing it at module load would put hygiene on that cycle.
        const { compactState } = require('./state-compact.cjs');
        const r = compactState(cwd, { apply: true });
        if (!r.found) return { applied: false, detail: 'state.md not found' };
        if (!r.applied) return { applied: false, detail: 'nothing past the retention window' };
        return {
          applied: true,
          detail: `archived ${r.archived.length} section(s) to ${r.history_path} — saves ~${r.tokens_saved_per_call} tokens per agent call`,
        };
      }
      case 'compact-roadmap': {
        const { compactRoadmap } = require('./roadmap-compact.cjs');
        const r = compactRoadmap(cwd, { apply: true });
        if (!r.found) return { applied: false, detail: 'roadmap.md not found' };
        if (!r.applied) return { applied: false, detail: 'no shipped phase past the most recent ones' };
        return {
          applied: true,
          detail: `archived ${r.archived.length} shipped phase section(s) to ${r.history_path} — roadmap.md ~${r.tokens_before - r.tokens_after} tokens smaller`,
        };
      }
      case 'quarantine-ledger': {
        const stamp = new Date().toISOString().slice(0, 10);
        const dest = `${abs}.quarantined-${stamp}`;
        fs.renameSync(abs, dest);

        // The cost cursor (COST_CURSOR_FILE) STAYS. It is a per-TRANSCRIPT
        // high-water mark — how many records of each session transcript the
        // hooks have already attributed — not a position in the ledger, so it
        // has nothing to do with the file being moved aside. This step used to
        // delete it as "a fresh ledger must not inherit the old read position",
        // and the next SubagentStop then re-summed every session transcript from
        // line 0: a fresh oversum row the day after each quarantine (field,
        // 2026-08-25 → 08-26). Quarantine and poison had become a loop.

        // Quarantine leaves a dated copy behind, and nothing else ever removes
        // one. Run hygiene a few times over a year and the metrics dir fills
        // with dead ledgers — the very bloat this command exists to remove.
        const pruned = pruneOldQuarantines(path.dirname(abs), dest);
        const prunedNote = pruned > 0 ? `, ${pruned} older quarantine(s) removed` : '';

        return {
          applied: true,
          detail: `renamed to ${path.basename(dest)}${prunedNote} — fresh ledger starts clean; transcript cursor kept`,
        };
      }
      default:
        return { applied: false, detail: `unknown fix action ${fix.action}` };
    }
  } catch (e) {
    return { applied: false, detail: `fix failed: ${e.message}` };
  }
}

/**
 * Apply safe fixes for fixable findings. Dry-run unless opts.apply.
 *
 * @param {string} cwd
 * @param {Object} [opts] - {apply, traceAgeDays}
 * @returns {Object} {dry_run, applied, skipped, remaining, summary}
 */
function cleanHygiene(cwd, opts) {
  const scan = scanHygiene(cwd, opts);
  const apply = !!opts?.apply;
  const applied = [];
  const skipped = [];

  // Which tree each finding came from. Most fixes act on finding.path, which is
  // already track-correct — but compact-memory delegates to memory.cjs, which
  // resolves the root itself. Without this map a track's bloated memory log
  // would be "fixed" by compacting the root tree's log instead.
  const rootByTrack = new Map();
  for (const r of scan.roots_scanned || []) rootByTrack.set(r.track, r.planning_root);

  for (const f of scan.findings) {
    if (!f.fixable) {
      skipped.push({ check: f.check, path: f.path, track: f.track, reason: 'no safe auto-fix — see detail', detail: f.detail });
      continue;
    }
    if (!apply) {
      applied.push({ check: f.check, path: f.path, track: f.track, action: f.fix.action, applied: false, detail: 'dry-run' });
      continue;
    }
    const rootRel = rootByTrack.get(f.track);
    const result = rootRel
      ? withPlanningRoot(rootRel, () => applyFix(cwd, f))
      : applyFix(cwd, f);
    applied.push({ check: f.check, path: f.path, track: f.track, action: f.fix.action, ...result });
  }

  return {
    dry_run: !apply,
    applied,
    skipped,
    planning_root: scan.planning_root,
    track: scan.track,
    planning_root_source: scan.planning_root_source,
    planning_root_exists: scan.planning_root_exists,
    all_tracks: scan.all_tracks,
    roots_scanned: scan.roots_scanned,
    summary: {
      fixable: applied.length,
      executed: applied.filter(a => a.applied).length,
      failed: apply ? applied.filter(a => !a.applied).length : 0,
      manual: skipped.length,
    },
  };
}

// ─── CLI wrappers ───────────────────────────────────────────────────────────

function renderFindings(findings) {
  const lines = [];
  for (const f of findings) {
    const where = f.track ? `[${f.track}] ` : '';
    lines.push(`  [${f.severity.toUpperCase().padEnd(8)}] ${f.check.padEnd(18)} ${where}${f.path}`);
    lines.push(`             ${f.detail}${f.fixable ? '  (auto-fixable)' : ''}`);
  }
  return lines;
}

/**
 * One line naming exactly which tree(s) were read.
 *
 * Printed on every scan, including clean ones. "Clean" is only meaningful
 * alongside "…and here is what I looked at" — the original defect was a scan
 * reporting no findings because it had read the wrong directory, which is
 * indistinguishable from a healthy project unless the target is stated.
 */
function renderScope(result) {
  if (result.all_tracks) {
    const names = (result.roots_scanned || []).map(r => r.track || '(root)');
    return `Scanned ${names.length} planning tree(s): ${names.join(', ')}`;
  }
  const via = result.planning_root_source && result.planning_root_source !== 'default'
    ? ` (via ${result.planning_root_source})` : '';
  const missing = result.planning_root_exists === false ? '  — DIRECTORY NOT FOUND' : '';
  return `Scanned planning root: ${result.planning_root}${via}${missing}`;
}

/**
 * The scan as markdown (`hygiene scan --format md`): the phase-state table first (one
 * row per open phase, with the one command that moves it on), then the other findings.
 * What `/pan:hygiene` shows.
 */
function renderScanMarkdown(result) {
  const cell = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const L = ['## PAN hygiene scan', '', renderScope(result), ''];
  const phases = result.findings.filter((f) => f.check === 'phase-state');
  const rest = result.findings.filter((f) => f.check !== 'phase-state');
  L.push('### Phase state', '');
  if (phases.length) {
    L.push('Each open phase the roadmap has not ticked, and the one command that moves it on. Nothing here is changed for you.', '');
    L.push('| Track | Phase | State | Blocked by | Next |', '|---|---|---|---|---|');
    for (const f of phases) L.push(`| ${cell(f.track || '(root)')} | ${cell(f.phase)} | ${cell(f.state)} | ${cell(f.blocked_by.join(', ') || '-')} | ${cell(f.next)} |`);
  } else {
    L.push('No open phase is waiting on anything.');
  }
  L.push('', '### Other findings', '');
  if (rest.length) {
    for (const f of rest) L.push(`- **${f.severity}** \`${f.check}\` ${f.track ? `[${f.track}] ` : ''}\`${f.path}\`: ${f.detail}${f.fixable ? ' (auto-fixable: `/pan:hygiene --apply`)' : ''}`);
  } else {
    L.push('None.');
  }
  return L.join('\n');
}

function cmdHygieneScan(cwd, opts, raw) {
  const result = scanHygiene(cwd, opts);
  if (opts && opts.format === 'md') {
    output(result, true, renderScanMarkdown(result));
    return;
  }
  if (raw) {
    const lines = [`Hygiene scan: ${result.summary.total} finding(s), ${result.summary.fixable} auto-fixable`];
    lines.push(renderScope(result));
    if (result.latest_version) {
      lines.push(`Latest version seen: ${result.latest_version}; installs: ${result.installs.map(i => `${i.runtime}@${i.version || '?'}`).join(', ') || 'none'}`);
    }
    lines.push('', ...renderFindings(result.findings));
    if (result.findings.length === 0) {
      lines.push('  Clean — nothing to do.');
      if (!result.all_tracks) {
        lines.push('  (one tree only — pass --all-tracks to include .planning/tracks/*)');
      }
    }
    output(result, true, lines.join('\n'));
  } else {
    output(result, false);
  }
}

function cmdHygieneClean(cwd, opts, raw) {
  const result = cleanHygiene(cwd, opts);
  if (raw) {
    const mode = result.dry_run ? 'DRY-RUN (pass --apply to execute)' : 'APPLIED';
    const lines = [`Hygiene clean — ${mode}`, renderScope(result), ''];
    for (const a of result.applied) {
      const where = a.track ? `[${a.track}] ` : '';
      lines.push(`  ${a.applied ? '✓' : (result.dry_run ? '·' : '✗')} ${a.action.padEnd(18)} ${where}${a.path}  ${a.detail}`);
    }
    for (const s of result.skipped) {
      const where = s.track ? `[${s.track}] ` : '';
      lines.push(`  ! manual            ${where}${s.path}  ${s.detail}`);
    }
    lines.push('', `fixable: ${result.summary.fixable}, executed: ${result.summary.executed}, failed: ${result.summary.failed}, manual: ${result.summary.manual}`);
    output(result, true, lines.join('\n'));
  } else {
    output(result, false);
  }
}

module.exports = {
  scanHygiene,
  cleanHygiene,
  checkVersionAlignment,
  checkLegacyUppercase,
  checkTmpOrphans,
  checkMemoryLogs,
  checkHostMemory,
  checkHostMemoryRouting,
  HOST_MEMORY_ROUTING_RULES,
  checkCodexHookTrust,
  codexHookStates,
  hostMemoryDir,
  checkCostLedger,
  checkStaleTraces,
  checkStaleReports,
  checkCachedContext,
  checkPlanningFragment,
  checkDurableState,
  checkPhaseState,
  renderScanMarkdown,
  compareVersions,
  cmdHygieneScan,
  cmdHygieneClean,
  RUNTIME_DIRS,
  LEGACY_UPPERCASE_FILES,
};

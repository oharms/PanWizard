/**
 * Config — Planning config CRUD operations
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { output, error, safeReadFile, toPosix, findPhaseInternal } = require('./core.cjs');
const {
  CONFIG_FILE, PROJECT_FILE, STANDARDS_FILE,
  STANDARDS_CATALOG, STANDARDS_CATEGORIES, STANDARDS_RECOMMENDATIONS,
  PHASE_KEYWORDS_TO_STANDARDS, STANDARDS_EXTERNAL_TOOLS, DEFAULT_SENSITIVE_PATTERNS,
} = require('./constants.cjs');
const { readJsonFile, planningPath, fileAccessible, hasBraveSearchKey, planningRel } = require('./utils.cjs');

/**
 * Count checked checklist items in a standards section.
 * @param {string} content - Full standards.md content
 * @param {string} sectionName - Section header name (e.g., "Code Review")
 * @returns {number} Number of checked items (- [x])
 */
function countCheckedInSection(content, sectionName) {
  const sectionStart = content.indexOf('## ' + sectionName);
  if (sectionStart === -1) return 0;
  const nextSection = content.indexOf('\n## ', sectionStart + 1);
  const section = nextSection > -1 ? content.slice(sectionStart, nextSection) : content.slice(sectionStart);
  return (section.match(/- \[x\]/gi) || []).length;
}

/**
 * Ensure .planning/config.json exists, creating it with defaults if missing.
 * @param {string} cwd - Working directory path
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
/**
 * Build default config by merging hardcoded defaults with user-level overrides.
 * @param {boolean} hasBraveSearch - Whether Brave Search API key is available
 * @param {Object} userDefaults - User-level defaults from ~/.pan-wizard/defaults.json
 * @returns {Object} Merged config defaults
 */
function buildConfigDefaults(hasBraveSearch, userDefaults) {
  const hardcoded = {
    model_profile: 'balanced',
    commit_docs: true,
    search_gitignored: false,
    branching_strategy: 'none',
    phase_branch_template: 'pan/phase-{phase}-{slug}',
    milestone_branch_template: 'pan/{milestone}-{slug}',
    workflow: {
      // Research is opt-in (2026-10-25): `--research` on new-project or plan-phase, or
      // this key set true. A config that already says true keeps it.
      research: false,
      plan_check: true,
      verifier: true,
      nyquist_validation: false,
      phase_record_compact: false,
      // V1: the phase gate. `enforce` (the default since V1E) refuses; `warn` reports
      // refusals and completes.
      phase_gate: 'enforce',
      // V5: the mutation report on a phase's diff. `report` lists surviving mutants and
      // never refuses; `off` skips it; `gate` is reserved for V5G.
      mutation_gate: 'report',
      // V5G: the score `gate` mode needs (killed / sampled, 0..1).
      mutation_floor: 0.6,
      // R2: `single` runs one reviewer pass; `lenses` runs one per lens (review-vote.cjs
      // LENSES) and keeps only the findings a quorum of passes reported. Opt-in until
      // its paired corpus run decides.
      review_mode: 'single',
      // R4: a second review on another host's CLI (another model family), read-only.
      // `off`, or a host: claude | codex | copilot | gemini | opencode | pi.
      cross_family_review: 'off',
      // A3: pan-exec-waves runs each executor in its own git worktree (Claude Code).
      worktree_isolation: false,
      // Test cadence (ADR-0054): `group` lets the executor implement up to 3 adjacent tasks
      // and verify them once; `task` verifies each task before its commit. `group` since the
      // A/B of 2026-12-02 (46% fewer test runs, no outcome lost).
      test_cadence: 'group',
      // R9a/R9b: browser evidence before UAT (a prober drives a browser MCP server the
      // user registered); off by default. Screenshots stay off even when it is on.
      browser_evidence: false,
      browser_evidence_screenshots: false,
      // Right-sized ceremony (sizing.cjs): `auto` sizes each phase and quick task and gives a
      // small, well-specified one the lean path; `full` always runs the whole ceremony. The
      // `quality` profile also means full.
      ceremony: 'auto',
      // Tasks per engine-written plan; a phase of up to three times this many
      // requirements can still be sized lean (sizing.cjs).
      lean_max_requirements: 5,
      // M2: opt-in per-phase HTML reports at the verify→complete gate.
      phase_reports: { enabled: false, open: false, theme: 'auto', index: true },
    },
    parallelization: true,
    // A7: the pre-tool guard. `report` logs to <planning>/guard.jsonl; `enforce` also
    // denies a write that puts a credential in a file; `off` disables it.
    hooks: { guard: 'report' },
    // Project memory routing: what PAN's AGENTS.md section says about which command a
    // plain request belongs to. `off` (no table), `advisory` (the table), `exclusive` (the
    // table, and the guard's unrouted_write rule; files matching `routing_exempt` globs are
    // left alone by it). Not `routing.*`: that section is model routing. `off` by default
    // (field feedback on 3.42.2): the table steered every plain request, a one-line fix
    // included, into a PAN command, so a project opts in to routing.
    instructions: { routing: 'off', routing_exempt: [] },
    // Spend per phase, in API-equivalent dollars. It only warns (80% and over); 0 = off.
    cost: { phase_budget_usd: 'auto' },
    brave_search: hasBraveSearch,
    budget: {
      default_points: 50,
      micro_threshold_tasks: 3,
      micro_threshold_files: 2,
      // Budget is ADVISORY by default: point/spend caps are tracked and surfaced
      // (HUD, telemetry) but never STOP a run. Set enforce:true (or pass
      // --enforce-budget) to make the cap a hard stop again.
      enforce: false,
      // Fraction of the spawn budget held back for re-verification (0..0.5).
      // Surfaced as an indicator always; a hard early stop only under enforce.
      verify_reserve: 0.15,
      // A6: autodev's dollar caps, per run and per day (UTC), across every run's ledger.
      // null: none set. An unattended run needs a run cap, here or as --max-usd.
      max_usd_run: null,
      max_usd_day: null,
    },
    commit: {
      safety_checks: true,
      conventional_types: true,
      sensitive_patterns: [...DEFAULT_SENSITIVE_PATTERNS],
    },
    execution: {
      default_mode: 'wave_order',
      rollback_snapshots: true,
      error_pattern_learning: true,
    },
    routing: {
      strategy: 'static',
      provider: 'auto',
      cascade_quality_gate: true,
      // Failure-tier escalation (M8): how many tiers a retry may climb.
      max_escalations: 1,
      complexity_thresholds: {
        downgrade_max: 2,
        upgrade_min: 6,
      },
    },
    // ADR-0053: the executor hands each task's implementation to a model on the user's
    // own hardware (Ollama, LM Studio, vLLM, a LiteLLM gateway) and reviews, verifies and
    // commits the result. Off until a project opts in; see delegate.cjs.
    local_executor: { ...require('./delegate.cjs').LOCAL_EXECUTOR_DEFAULTS },
  };
  return {
    ...hardcoded,
    ...userDefaults,
    workflow: { ...hardcoded.workflow, ...(userDefaults.workflow || {}) },
    budget: { ...hardcoded.budget, ...(userDefaults.budget || {}) },
    cost: { ...hardcoded.cost, ...(userDefaults.cost || {}) },
    commit: { ...hardcoded.commit, ...(userDefaults.commit || {}) },
    execution: { ...hardcoded.execution, ...(userDefaults.execution || {}) },
    routing: { ...hardcoded.routing, ...(userDefaults.routing || {}) },
    instructions: { ...hardcoded.instructions, ...(userDefaults.instructions || {}) },
    local_executor: { ...hardcoded.local_executor, ...(userDefaults.local_executor || {}) },
  };
}

// What PAN reads beyond the keys buildConfigDefaults writes (market-ideas M26). The
// rest of the known set is derived from the defaults, so a new default is known the
// day it is added. Each entry has a reader: loadConfig's flat aliases and alias
// sections (`planning.*`, `git.*`), the stop guard (`mode`, `workflow.stop_guard`),
// the roadmapper and new-project (`depth`), memory-optimize (`memory`), and the
// workflows that config-get `workflow.auto_advance`. tests/config-keys in
// tests/config.test.cjs pins this list against the keys shipped code and prose use.
const CONFIG_KEYS_BEYOND_DEFAULTS = Object.freeze({
  top: Object.freeze(['research', 'plan_checker', 'verifier', 'nyquist_validation', 'mode', 'depth', 'planning', 'git',
    'focus', 'model_overrides', 'effort_overrides', 'cost', 'cache', 'build', 'verification', 'concurrency', 'memory', 'orchestration',
    'claude']),
  sections: Object.freeze({
    // Read by the installer (bin/install-lib.cjs readUserInvokedOnly, DD-12).
    claude: Object.freeze(['user_invoked_only']),
    workflow: Object.freeze(['auto_advance', 'stop_guard', 'test_command', 'test_file_command', 'test_timeout_minutes']),
    planning: Object.freeze(['commit_docs', 'search_gitignored']),
    git: Object.freeze(['branching_strategy', 'phase_branch_template', 'milestone_branch_template']),
  }),
});
// Sections whose keys are the user's own (model ids, agent names, file lists,
// commands), so nothing below them is checked.
const OPEN_CONFIG_SECTIONS = Object.freeze(['focus', 'model_overrides', 'effort_overrides', 'cost', 'cache', 'build', 'verification', 'concurrency', 'memory', 'orchestration']);

/** The known top-level keys, and the known keys one level inside each closed section. */
function knownConfigKeys() {
  const defaults = buildConfigDefaults(false, {});
  const top = new Set([...Object.keys(defaults), ...CONFIG_KEYS_BEYOND_DEFAULTS.top]);
  const sections = new Map();
  for (const [k, v] of Object.entries(defaults)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) sections.set(k, new Set(Object.keys(v)));
  }
  for (const [k, list] of Object.entries(CONFIG_KEYS_BEYOND_DEFAULTS.sections)) {
    sections.set(k, new Set([...(sections.get(k) || []), ...list]));
  }
  for (const k of OPEN_CONFIG_SECTIONS) sections.delete(k);
  return { top, sections };
}

/**
 * Whether PAN reads a dot-notation key path: the top-level key is known, and inside a
 * closed section so is the second segment. Deeper segments are not checked.
 * @param {string} keyPath
 * @returns {boolean}
 */
// A lowercase `x-` key is the user's own metadata, never a typo (market-ideas M51,
// after OpenSpec v1.14.2): PAN ignores it at the top level and inside a section.
const USER_KEY = /^x-/;

function isKnownConfigPath(keyPath) {
  const [head, sub] = String(keyPath).split('.');
  if (USER_KEY.test(head) || (sub !== undefined && USER_KEY.test(sub))) return true;
  const { top, sections } = knownConfigKeys();
  if (!top.has(head)) return false;
  return sub === undefined || !sections.has(head) || sections.get(head).has(sub);
}

/**
 * The key paths in a parsed config.json that PAN does not read (market-ideas M26):
 * unknown top-level keys, and unknown keys one level inside a closed section.
 * @param {Object} config
 * @returns {string[]}
 */
function unknownConfigKeys(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
  const { top, sections } = knownConfigKeys();
  const unknown = [];
  for (const [k, v] of Object.entries(config)) {
    if (USER_KEY.test(k)) continue;
    if (!top.has(k)) { unknown.push(k); continue; }
    const known = sections.get(k);
    if (!known || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    for (const sub of Object.keys(v)) if (!known.has(sub) && !USER_KEY.test(sub)) unknown.push(`${k}.${sub}`);
  }
  return unknown;
}

/** The known key path nearest an unknown one (edit distance 2 or less), or null. */
function nearestConfigKey(keyPath) {
  const { top, sections } = knownConfigKeys();
  const candidates = [...top];
  for (const [k, subs] of sections) for (const s of subs) candidates.push(`${k}.${s}`);
  const want = String(keyPath).split('.').slice(0, 2).join('.');
  let best = null;
  let bestD = 3;
  for (const c of candidates) {
    const d = editDistance(want, c);
    if (d < bestD) { best = c; bestD = d; }
  }
  return best;
}

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

function cmdConfigEnsureSection(cwd, raw) {
  const configPath = path.join(planningPath(cwd), CONFIG_FILE);

  try { fs.mkdirSync(planningPath(cwd), { recursive: true }); }
  catch (err) { error('Failed to create .planning directory: ' + err.message); }

  if (fileAccessible(configPath)) {
    output({ created: false, reason: 'already_exists' }, raw, 'exists');
    return;
  }

  const hasBraveSearch = hasBraveSearchKey();

  const userDefaults = readJsonFile(path.join(os.homedir(), '.pan-wizard', 'defaults.json')) || {};
  const defaults = buildConfigDefaults(hasBraveSearch, userDefaults);

  try {
    fs.writeFileSync(configPath, JSON.stringify(defaults, null, 2), 'utf-8');
    output({ created: true, path: planningRel(CONFIG_FILE) }, raw, 'created');
  } catch (err) {
    error('Failed to create config.json: ' + err.message);
  }
}

/**
 * Set a configuration value in config.json using dot-notation key path.
 * @param {string} cwd - Working directory path
 * @param {string} keyPath - Dot-notation key path (e.g., "workflow.research")
 * @param {string} value - Value to set (auto-parsed for booleans and numbers)
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdConfigSet(cwd, keyPath, value, raw) {
  const configPath = path.join(planningPath(cwd), CONFIG_FILE);

  if (!keyPath) {
    error('Usage: config-set <key.path> <value>');
  }

  // A missing value would be assigned as `undefined`, which JSON.stringify drops
  // — so the command reported updated:true while writing nothing. Reject it.
  if (value === undefined) {
    error('Usage: config-set <key.path> <value>');
  }

  // Parse value (handle booleans and numbers)
  let parsedValue = value;
  if (value === 'true') parsedValue = true;
  else if (value === 'false') parsedValue = false;
  else if (!isNaN(value) && value !== '') parsedValue = Number(value);

  const { MODEL_PROFILE_NAMES } = require('./constants.cjs');
  if (keyPath === 'model_profile' && !MODEL_PROFILE_NAMES.includes(value)) {
    error(`model_profile is one of ${MODEL_PROFILE_NAMES.join(', ')} (got "${value}")`);
  }

  // Load existing config or start with empty object
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch (err) {
    // ENOENT means config doesn't exist yet — start fresh with empty object
    if (err.code !== 'ENOENT') {
      error('Failed to read config.json: ' + err.message);
    }
  }

  // Valid JSON of the wrong SHAPE is still unusable, and used to fail two different
  // silent ways. `null` crashed with a raw TypeError stack dump ("Cannot set
  // properties of null") because the traversal assigned straight into it. An array,
  // string or number took the assignment without complaint and then serialized
  // without the key, so the command reported {"updated": true} at exit 0 while
  // persisting nothing — the user is told their setting took effect and PAN keeps
  // using the old one forever.
  //
  // Refuse rather than overwrite: a config.json that is not an object is the user's
  // data in an unexpected state, and replacing it wholesale would be the
  // settings.json data-loss bug in another file.
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    error(
      `config.json is not a JSON object (found ${config === null ? 'null' : Array.isArray(config) ? 'an array' : typeof config})`
      + ` — refusing to overwrite it. Fix or remove ${configPath} and re-run.`
    );
  }

  // Traverse the dot-notation key path to build nested objects.
  // For a path like "workflow.research", this loop walks through each
  // segment except the last, creating intermediate objects as needed.
  // After the loop, `current` points to the parent object and the
  // final segment is used as the property key for assignment.
  const keys = keyPath.split('.');

  // Reject prototype-polluting segments up front so a key path like
  // "__proto__.x" or "constructor.prototype.y" can never walk into or mutate
  // Object.prototype. Inline literal guard (no helper) so the check is
  // unambiguous — every remaining assignment is on a vetted key.
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      error(`Invalid config key "${keyPath}": __proto__/constructor/prototype are not allowed`);
      return;
    }
  }

  // Every segment is now vetted; walk the path building intermediate objects.
  let current = config;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    if (!Object.prototype.hasOwnProperty.call(current, key) || typeof current[key] !== 'object' || current[key] === null) {
      current[key] = {};
    }
    current = current[key];
  }
  current[keys[keys.length - 1]] = parsedValue;

  // Write back
  try {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
    const result = { updated: true, key: keyPath, value: parsedValue };
    // A key PAN does not read is still written (a newer PAN, or the user's own
    // note, may want it), but never silently: a typo used to look like a setting
    // that took effect (market-ideas M26).
    if (!isKnownConfigPath(keyPath)) {
      const near = nearestConfigKey(keyPath);
      result.warning = `unknown config key "${keyPath}": PAN does not read it` + (near ? `; did you mean "${near}"?` : '');
      process.stderr.write(`pan-tools: ${result.warning}\n`);
    }
    output(result, raw, `${keyPath}=${parsedValue}`);
  } catch (err) {
    // Config file could not be written — disk full, permissions, etc.
    error('Failed to write config.json: ' + err.message);
  }
}

/**
 * Get a configuration value from config.json using dot-notation key path.
 * @param {string} cwd - Working directory path
 * @param {string} keyPath - Dot-notation key path (e.g., "workflow.auto_advance")
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdConfigGet(cwd, keyPath, raw) {
  const configPath = path.join(planningPath(cwd), CONFIG_FILE);

  if (!keyPath) {
    error('Usage: config-get <key.path>');
  }

  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch (err) {
    if (err.code === 'ENOENT') {
      error('No config.json found at ' + configPath);
    }
    error('Failed to read config.json: ' + err.message);
  }

  // Traverse dot-notation path (e.g., "workflow.auto_advance")
  const keys = keyPath.split('.');
  let current = config;
  for (const key of keys) {
    if (current === undefined || current === null || typeof current !== 'object') {
      error(`Key not found: ${keyPath}`);
    }
    current = current[key];
  }

  if (current === undefined) {
    error(`Key not found: ${keyPath}`);
  }

  // An object or array prints as JSON under --raw: String() gave "[object Object]".
  output(current, raw, current !== null && typeof current === 'object' ? JSON.stringify(current) : String(current));
}

// ─── Standards commands ─────────────────────────────────────────────────────

/**
 * List available standards from the built-in catalog.
 * @param {string} _cwd - Working directory (unused — catalog is in-memory)
 * @param {string} category - Optional category filter
 * @param {boolean} raw - If true, output raw value
 */
function cmdStandardsList(_cwd, category, raw) {
  let entries = Object.entries(STANDARDS_CATALOG);
  if (category) {
    if (!STANDARDS_CATEGORIES.includes(category)) {
      error('Unknown category: ' + category + '. Valid: ' + STANDARDS_CATEGORIES.join(', '));
    }
    entries = entries.filter(([, s]) => s.category === category);
  }
  const standards = entries.map(([id, s]) => ({
    id,
    name: s.name,
    category: s.category,
    description: s.description,
    level: s.level,
    checklist_items: s.checklist.length,
  }));
  output({ standards, count: standards.length }, raw, standards.map(s => `${s.id} — ${s.name}`).join('\n'));
}

/**
 * Parse standards.md to extract selected standard IDs.
 * @param {string} content - standards.md file content
 * @returns {string[]} Array of standard IDs found
 */
function parseStandardsFile(content) {
  const ids = [];
  for (const [id, s] of Object.entries(STANDARDS_CATALOG)) {
    if (content.includes('## ' + s.name)) ids.push(id);
  }
  return ids;
}

/**
 * Render standards.md content from selected standard IDs.
 * @param {string[]} ids - Array of standard IDs
 * @returns {string} Rendered markdown content
 */
function renderStandardsMd(ids) {
  const sections = ids.map(id => {
    const s = STANDARDS_CATALOG[id];
    if (!s) return '';
    const items = s.checklist.map(c => '- [ ] ' + c).join('\n');
    return `## ${s.name}\n\n**Category:** ${s.category} | **Level:** ${s.level}\n**Reference:** ${s.url}\n\n${s.description}\n\n### Checklist\n${items}`;
  }).filter(Boolean);

  return '# Project Standards\n\nStandards selected for this project. Agents reference this file during planning, execution, and verification.\n\n' +
    sections.join('\n\n') +
    '\n\n---\n\n> Manage standards with `pan-tools standards select|remove|status`.\n> Standards guide AI decisions — they do not replace dedicated scanning tools.\n';
}

/**
 * Add a standard to the project.
 * @param {string} cwd - Working directory
 * @param {string} standardId - Standard ID from catalog
 * @param {boolean} raw - If true, output raw value
 */
function cmdStandardsSelect(cwd, standardId, raw) {
  if (!standardId) {
    error('Usage: standards select <standard-id>. Run "standards list" to see available.');
  }
  if (!STANDARDS_CATALOG[standardId]) {
    error('Unknown standard: ' + standardId + '. Run "standards list" to see available.');
  }

  const stdPath = path.join(planningPath(cwd), STANDARDS_FILE);
  const existing = safeReadFile(stdPath) || '';
  const currentIds = parseStandardsFile(existing);

  if (currentIds.includes(standardId)) {
    error(standardId + ' already in project standards');
  }

  currentIds.push(standardId);
  const content = renderStandardsMd(currentIds);

  try {
    fs.writeFileSync(stdPath, content, 'utf-8');
  } catch (err) {
    error('Failed to write standards.md: ' + err.message);
  }

  output({
    added: standardId,
    project_standards: currentIds,
    standards_file: toPosix(planningRel(STANDARDS_FILE)),
  }, raw, 'Added ' + STANDARDS_CATALOG[standardId].name);
}

/**
 * Remove a standard from the project.
 * @param {string} cwd - Working directory
 * @param {string} standardId - Standard ID to remove
 * @param {boolean} raw - If true, output raw value
 */
function cmdStandardsRemove(cwd, standardId, raw) {
  if (!standardId) {
    error('Usage: standards remove <standard-id>');
  }

  const stdPath = path.join(planningPath(cwd), STANDARDS_FILE);
  const existing = safeReadFile(stdPath);
  if (!existing) {
    error('No standards.md found. Nothing to remove.');
  }

  const currentIds = parseStandardsFile(existing);
  if (!currentIds.includes(standardId)) {
    error(standardId + ' not in project standards. Current: ' + (currentIds.join(', ') || 'none'));
  }

  const newIds = currentIds.filter(id => id !== standardId);

  if (newIds.length === 0) {
    try { fs.unlinkSync(stdPath); } catch { /* ignore */ }
    output({ removed: standardId, project_standards: [], standards_file: null }, raw, 'Removed ' + standardId + ' (no standards remaining, file deleted)');
    return;
  }

  const content = renderStandardsMd(newIds);
  try {
    fs.writeFileSync(stdPath, content, 'utf-8');
  } catch (err) {
    error('Failed to write standards.md: ' + err.message);
  }

  output({
    removed: standardId,
    project_standards: newIds,
    standards_file: toPosix(planningRel(STANDARDS_FILE)),
  }, raw, 'Removed ' + standardId);
}

/**
 * Report compliance status for selected standards.
 * @param {string} cwd - Working directory
 * @param {boolean} raw - If true, output raw value
 */
function cmdStandardsStatus(cwd, raw) {
  const stdPath = path.join(planningPath(cwd), STANDARDS_FILE);
  const existing = safeReadFile(stdPath);

  if (!existing) {
    output({
      project_standards: [],
      checks: [],
      overall_status: 'none',
    }, raw, 'No standards selected. Run "standards select <id>" to add one.');
    return;
  }

  const currentIds = parseStandardsFile(existing);
  const checks = currentIds.map(id => {
    const s = STANDARDS_CATALOG[id];
    if (!s) return null;
    const total = s.checklist.length;
    const checked = countCheckedInSection(existing, s.name);
    return {
      standard_id: id,
      standard_name: s.name,
      category: s.category,
      status: checked === total ? 'complete' : checked > 0 ? 'partial' : 'configured',
      checklist_items: total,
      verified_items: checked,
      coverage: Math.round((checked / total) * 100) + '%',
    };
  }).filter(Boolean);

  const allComplete = checks.every(c => c.status === 'complete');
  const anyPartial = checks.some(c => c.status === 'partial');

  output({
    project_standards: currentIds,
    checks,
    overall_status: allComplete ? 'complete' : anyPartial ? 'partial' : 'configured',
  }, raw, checks.map(c => `${c.standard_id}: ${c.coverage} (${c.verified_items}/${c.checklist_items})`).join('\n'));
}

/**
 * Recommend standards based on project.md content analysis.
 * @param {string} cwd - Working directory
 * @param {boolean} raw - If true, output raw value
 */
function cmdStandardsRecommend(cwd, raw) {
  const projectPath = path.join(planningPath(cwd), PROJECT_FILE);
  const content = safeReadFile(projectPath);
  if (!content) {
    error('project.md not found. Run /pan:new-project first.');
  }

  const lower = content.toLowerCase();
  const detectedTypes = [];

  if (/\b(react|next\.?js|vue|angular|html|css|frontend|web\s*app|website|dashboard)\b/.test(lower)) detectedTypes.push('web');
  if (/\b(api|rest|graphql|endpoint|backend|server|express|fastify)\b/.test(lower)) detectedTypes.push('api');
  if (/\b(llm|gpt|claude|openai|anthropic|ai\s*model|machine\s*learning|neural|transformer)\b/.test(lower)) detectedTypes.push('ai');
  if (/\b(agent|autonomous|multi-agent|agentic|tool\s*use|tool\s*calling)\b/.test(lower)) detectedTypes.push('agent');
  if (/\b(enterprise|togaf|architecture\s*governance|compliance)\b/.test(lower)) detectedTypes.push('enterprise');
  if (/\b(cli|command.line|terminal|shell|argv)\b/.test(lower)) detectedTypes.push('cli');

  const explicitlyDetected = detectedTypes.length > 0;
  if (!explicitlyDetected) detectedTypes.push('general');

  const seen = new Set();
  const recommendations = [];
  for (const type of detectedTypes) {
    const recs = STANDARDS_RECOMMENDATIONS[type] || [];
    let perTypeIndex = 0;
    for (const id of recs) {
      if (seen.has(id)) continue;
      seen.add(id);
      const s = STANDARDS_CATALOG[id];
      const isHigh = explicitlyDetected && type !== 'general' && perTypeIndex === 0;
      recommendations.push({
        id,
        name: s.name,
        reason: type + ' project detected',
        priority: isHigh ? 'high' : 'medium',
        source_type: type,
      });
      perTypeIndex += 1;
    }
  }

  output({
    project_types: detectedTypes,
    recommendations,
  }, raw, recommendations.map(r => `[${r.priority}] ${r.id} — ${r.reason}`).join('\n'));
}

/**
 * Detect which keywords from a content string match standard-relevant keywords.
 * @param {string} content - Text content to scan
 * @returns {string[]} Unique standard IDs that match
 */
function detectStandardsFromContent(content) {
  const lower = content.toLowerCase();
  const matched = new Set();
  for (const [keyword, ids] of Object.entries(PHASE_KEYWORDS_TO_STANDARDS)) {
    if (lower.includes(keyword)) {
      for (const id of ids) matched.add(id);
    }
  }
  return Array.from(matched);
}

/**
 * Build compliance report for detected standards against selected standards.
 * @param {string[]} detectedIds - Standard IDs detected from content
 * @param {string[]} selectedIds - Standard IDs selected in standards.md
 * @param {string} stdContent - Raw standards.md content
 * @returns {Array} Compliance entries
 */
function buildComplianceReport(detectedIds, selectedIds, stdContent) {
  return detectedIds.map(id => {
    const s = STANDARDS_CATALOG[id];
    if (!s) return null;
    if (!selectedIds.includes(id)) {
      return {
        standard_id: id, standard_name: s.name, category: s.category,
        selected: false, status: 'not_selected', coverage: null,
        action: 'Consider selecting with: pan-tools standards select ' + id,
      };
    }
    const total = s.checklist.length;
    const checked = countCheckedInSection(stdContent, s.name);
    return {
      standard_id: id, standard_name: s.name, category: s.category,
      selected: true,
      status: checked === total ? 'complete' : checked > 0 ? 'partial' : 'configured',
      checklist_items: total, verified_items: checked,
      coverage: Math.round((checked / total) * 100) + '%',
    };
  }).filter(Boolean);
}

/**
 * Track which standards are relevant to a specific phase and their compliance state.
 * Analyzes phase plan.md files for keywords that map to standards.
 * @param {string} cwd - Working directory
 * @param {string} phaseNum - Phase number (e.g., "1", "2.1")
 * @param {boolean} raw - If true, output raw value
 */
function cmdStandardsPhaseTrack(cwd, phaseNum, raw) {
  if (!phaseNum) {
    error('Usage: standards phase-track <phase-number>');
  }

  // Find the phase directory
  const phase = findPhaseInternal(cwd, phaseNum);
  if (!phase) {
    error('Phase ' + phaseNum + ' not found');
  }

  // Read all plan.md files in the phase directory
  const phaseDir = path.join(cwd, phase.directory);
  let files;
  try {
    files = fs.readdirSync(phaseDir);
  } catch {
    error('Cannot read phase directory: ' + phase.directory);
  }

  const planFiles = files.filter(f => /(^|-)plan\.md$/i.test(f));
  let combinedContent = '';
  for (const pf of planFiles) {
    const content = safeReadFile(path.join(phaseDir, pf));
    if (content) combinedContent += '\n' + content;
  }

  if (!combinedContent) {
    output({
      phase: phaseNum,
      phase_name: phase.phase_name,
      relevant_standards: [],
      compliance: [],
      message: 'No plan files found in phase',
    }, raw, 'Phase ' + phaseNum + ': no plan files found');
    return;
  }

  // Detect relevant standards from phase content
  const detectedIds = detectStandardsFromContent(combinedContent);

  // Read standards.md for compliance state
  const stdPath = path.join(planningPath(cwd), STANDARDS_FILE);
  const stdContent = safeReadFile(stdPath) || '';
  const selectedIds = parseStandardsFile(stdContent);

  const compliance = buildComplianceReport(detectedIds, selectedIds, stdContent);

  output({
    phase: phaseNum,
    phase_name: phase.phase_name,
    relevant_standards: detectedIds,
    compliance,
  }, raw, compliance.map(c => `${c.standard_id}: ${c.selected ? c.coverage || 'N/A' : 'not selected'}`).join('\n'));
}

/**
 * List external tools recommended for selected or specified standards.
 * @param {string} cwd - Working directory
 * @param {string} standardId - Optional specific standard ID
 * @param {boolean} raw - If true, output raw value
 */
function cmdStandardsTools(cwd, standardId, raw) {
  let targetIds;

  if (standardId) {
    if (!STANDARDS_CATALOG[standardId]) {
      error('Unknown standard: ' + standardId + '. Run "standards list" to see available.');
    }
    targetIds = [standardId];
  } else {
    // Use project's selected standards
    const stdPath = path.join(planningPath(cwd), STANDARDS_FILE);
    const content = safeReadFile(stdPath);
    if (!content) {
      error('No standards.md found. Select standards first or specify a standard ID.');
    }
    targetIds = parseStandardsFile(content);
    if (targetIds.length === 0) {
      error('No standards in standards.md. Run "standards select <id>" first.');
    }
  }

  const recommendations = targetIds.map(id => {
    const s = STANDARDS_CATALOG[id];
    const tools = STANDARDS_EXTERNAL_TOOLS[id] || [];
    return {
      standard_id: id,
      standard_name: s.name,
      tools,
    };
  });

  const allTools = new Map();
  for (const rec of recommendations) {
    for (const tool of rec.tools) {
      if (!allTools.has(tool.name)) allTools.set(tool.name, { ...tool, standards: [] });
      allTools.get(tool.name).standards.push(rec.standard_id);
    }
  }

  output({
    standards_queried: targetIds,
    recommendations,
    unique_tools: Array.from(allTools.values()),
  }, raw, Array.from(allTools.values()).map(t => `${t.name} — ${t.description} (${t.standards.join(', ')})`).join('\n'));
}

module.exports = {
  buildConfigDefaults,
  CONFIG_KEYS_BEYOND_DEFAULTS,
  OPEN_CONFIG_SECTIONS,
  knownConfigKeys,
  isKnownConfigPath,
  unknownConfigKeys,
  nearestConfigKey,
  cmdConfigEnsureSection,
  cmdConfigSet,
  cmdConfigGet,
  cmdStandardsList,
  cmdStandardsSelect,
  cmdStandardsRemove,
  cmdStandardsStatus,
  cmdStandardsRecommend,
  cmdStandardsPhaseTrack,
  cmdStandardsTools,
  // Internal helpers exported for testing
  parseStandardsFile,
  renderStandardsMd,
  detectStandardsFromContent,
};

/**
 * Verify -- Verification suite, consistency, and health validation
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { safeReadFile, normalizePhaseName, comparePhaseNum, execGit, findPhaseInternal, getMilestoneInfo, toPosix, output, EXIT_OK, error, escapeRegex, loadConfig, isGitIgnored, isGitRepo } = require('./core.cjs');
const { extractFrontmatter, parseMustHavesBlock } = require('./frontmatter.cjs');
const { writeStateMd, readStateSafe } = require('./state.cjs');
const {
  PHASES_DIR, STATE_FILE, ROADMAP_FILE, REQUIREMENTS_FILE, CONFIG_FILE, PROJECT_FILE, PATTERNS_FILE,
  isPlanFile, isSummaryFile, getPlanId, getSummaryId, isVerificationFile, PHASE_HEADER_RE, PHASE_DIR_RE, ARCHIVE_DIR_RE, FIELD_VALUE_RE,
  PLAN_SUFFIX, SUMMARY_SUFFIX, STANDARDS_FILE, STANDARDS_CATALOG, HEALTH_STATUS,
  BUILTIN_DRIFT_RULES, DRIFT_VERDICTS, BINARY_EXTENSIONS, DRIFT_MAX_FILES, DRIFT_MAX_FILE_SIZE, DRIFT_SEVERITY_WEIGHTS,
} = require('./constants.cjs');
const { planningPath, phasesPath, filterPlanFiles, filterSummaryFiles, fileAccessible, detectPlanningModel, isPathLike } = require('./utils.cjs');
const { detectForeignPlanningTree } = require('./foreign-planning.cjs');
const { unknownConfigKeys, nearestConfigKey } = require('./config.cjs');
// Drift detection lives in verify-drift.cjs; re-exported below so consumers of
// verify.cjs are unaffected by the decomposition.
const { runDriftCheck, parseConventionRules, checkFileConventions, calculateDriftScore, getChangedFiles, cmdDriftCheck } = require('./verify-drift.cjs');
const { collectVerificationStats, countRoadmapPhases, groupGapPatterns, cmdRetro } = require('./verify-retro.cjs');
const { detectInstalledRuntimes, validateRuntimeInstall, cmdValidateDeployment } = require('./verify-deploy.cjs');
const { cmdPreflight, cmdDepsValidate } = require('./verify-preflight.cjs');
const { scopePhase, cmdVerifyScope, verificationFreshness, cmdVerifyStale } = require('./verify-scope.cjs');
const { planningRootRel } = require('./planning-root.cjs');
const { roadmapRequirementIds } = require('./roadmap.cjs');

/**
 * Spot-check files mentioned in summary content.
 * @param {string} cwd - Working directory
 * @param {string} content - Summary content
 * @param {number} checkCount - Max files to check
 * @returns {{ filesToCheck: string[], missing: string[] }}
 */
function verifyMentionedFiles(cwd, content, checkCount) {
  const mentionedFiles = new Set();
  const patterns = [
    /`([^`]+\.[a-zA-Z]+)`/g,
    /(?:Created|Modified|Added|Updated|Edited):\s*`?([^\s`]+\.[a-zA-Z]+)`?/gi,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(content)) !== null) {
      const fp = match[1];
      if (fp && !fp.startsWith('http') && fp.includes('/')) mentionedFiles.add(fp);
    }
  }
  const filesToCheck = Array.from(mentionedFiles).slice(0, checkCount);
  const missing = [];
  for (const file of filesToCheck) {
    if (!fileAccessible(path.join(cwd, file))) missing.push(file);
  }
  return { filesToCheck, missing };
}

/**
 * Check if any referenced commit hashes exist in git history.
 * @param {string} cwd - Working directory
 * @param {string} content - Summary content
 * @returns {boolean}
 */
function verifyCommitHashes(cwd, content) {
  const hashes = content.match(/\b[0-9a-f]{7,40}\b/g) || [];
  for (const hash of hashes.slice(0, 3)) {
    const result = execGit(cwd, ['cat-file', '-t', hash]);
    if (result.exitCode === 0 && result.stdout === 'commit') return true;
  }
  return false;
}

/**
 * Detect self-check section outcome in summary content.
 * @param {string} content - Summary content
 * @returns {'passed'|'failed'|'not_found'}
 */
function verifySelfCheck(content) {
  const selfCheckPattern = /##\s*(?:Self[- ]?Check|Verification|Quality Check)/i;
  if (!selfCheckPattern.test(content)) return 'not_found';
  const checkSection = content.slice(content.search(selfCheckPattern));
  if (/(?:fail|✗|❌|incomplete|blocked)/i.test(checkSection)) return 'failed';
  if (/(?:all\s+)?(?:pass|✓|✅|complete|succeeded)/i.test(checkSection)) return 'passed';
  return 'not_found';
}

function cmdVerifySummary(cwd, summaryPath, checkFileCount, raw) {
  if (!summaryPath) error('summary-path required');

  const fullPath = path.join(cwd, summaryPath);
  const checkCount = checkFileCount || 2;

  let content;
  try { content = fs.readFileSync(fullPath, 'utf-8'); }
  catch {
    output({
      passed: false,
      checks: { summary_exists: false, files_created: { checked: 0, found: 0, missing: [] }, commits_exist: false, self_check: 'not_found' },
      errors: ['summary.md not found'],
    }, raw, 'failed');
    return;
  }

  const errors = [];
  const { filesToCheck, missing } = verifyMentionedFiles(cwd, content, checkCount);
  const commitsExist = verifyCommitHashes(cwd, content);
  const selfCheck = verifySelfCheck(content);

  if (missing.length > 0) errors.push('Missing files: ' + missing.join(', '));
  if (!commitsExist && (content.match(/\b[0-9a-f]{7,40}\b/g) || []).length > 0) errors.push('Referenced commit hashes not found in git history');
  if (selfCheck === 'failed') errors.push('Self-check section indicates failure');

  const passed = missing.length === 0 && selfCheck !== 'failed';
  output({
    passed,
    checks: { summary_exists: true, files_created: { checked: filesToCheck.length, found: filesToCheck.length - missing.length, missing }, commits_exist: commitsExist, self_check: selfCheck },
    errors,
  }, raw, passed ? 'passed' : 'failed');
}

// Longer than a signature, a type or a short config snippet: an implementation body.
const MAX_ACTION_CODE_LINES = 20;

/** The line count of the longest fenced code block in a piece of markdown (0 if none). */
function longestFencedBlock(text) {
  let longest = 0;
  for (const m of String(text).matchAll(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g)) {
    longest = Math.max(longest, m[3].split('\n').length);
  }
  return longest;
}

// The elements each checkpoint type needs (references/checkpoints.md).
const CHECKPOINT_REQUIRED = {
  'checkpoint:human-verify': ['what-built', 'how-to-verify'],
  'checkpoint:decision': ['decision', 'options'],
  'checkpoint:human-action': ['action'],
};

/**
 * Check one checkpoint task against its type's shape. A decision checkpoint may
 * carry `auto_select="<option id>"`: the option auto mode takes. Without one, auto
 * mode stops for a human instead of taking whichever option is listed first
 * (market-ideas M22), and an `auto_select` naming no option is an error.
 * @returns {{name: string, type: string, auto_select?: string|null}} the task entry
 */
function checkCheckpointTask(type, attrs, body, errors, warnings) {
  const keyText = (body.match(/<(?:decision|what-built|action)>([\s\S]*?)<\/(?:decision|what-built|action)>/) || [])[1];
  const label = keyText ? keyText.trim().replace(/\s+/g, ' ').slice(0, 80) : `unnamed ${type}`;
  const required = CHECKPOINT_REQUIRED[type];
  if (!required) {
    errors.push(`Task '${label}' has unknown checkpoint type '${type}'`);
    return { name: label, type };
  }
  for (const el of required) {
    if (!body.includes(`<${el}>`)) errors.push(`Checkpoint '${label}' missing <${el}>`);
  }
  if (type !== 'checkpoint:decision') return { name: label, type };

  const optionIds = [...body.matchAll(/<option\b[^>]*\bid=["']([^"']+)["']/g)].map(m => m[1]);
  if (optionIds.length === 0) errors.push(`Decision checkpoint '${label}' has no <option id="...">`);
  const autoMatch = attrs.match(/\bauto_select=["']([^"']*)["']/);
  if (!autoMatch) {
    warnings.push(`Decision checkpoint '${label}' has no auto_select: auto mode stops here for a human`);
  } else if (!optionIds.includes(autoMatch[1])) {
    errors.push(`Decision checkpoint '${label}' auto_select="${autoMatch[1]}" names no option (options: ${optionIds.join(', ') || 'none'})`);
  }
  return { name: label, type, auto_select: autoMatch ? autoMatch[1] : null };
}

// The elements a plan nests. A file that ends with one of them still open was cut
// off: runtimes cap tool output, and a long plan has been truncated mid-tag while
// the write reported success (market-ideas M47; gsd-core v1.18.0).
const PLAN_TAGS = ['tasks', 'task', 'name', 'files', 'action', 'verify', 'done'];
const TRUNCATION_MARKER = /\[\s*\.{0,3}\s*(?:output\s+)?truncated\b|<!--\s*(?:continue|continued|truncated)\b|\(output truncated\)|\bcontinued in next (?:message|write)\b/i;

/**
 * Signs that a plan file was cut off. Pure; tags inside fenced code blocks do not count.
 * @param {string} content - plan file content
 * @returns {string[]} one message per problem, empty when the file is whole
 */
function detectPlanTruncation(content) {
  const text = String(content || '').replace(/\r\n/g, '\n').replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '');
  const out = [];
  const open = [];
  const tagRe = new RegExp(`<(/?)(${PLAN_TAGS.join('|')})\\b[^>]*?(/?)>`, 'g');
  let m;
  while ((m = tagRe.exec(text)) !== null) {
    const [, closing, tag, selfClosing] = m;
    if (selfClosing) continue;
    if (!closing) { open.push(tag); continue; }
    const at = open.lastIndexOf(tag);
    if (at >= 0) open.splice(at);
  }
  if (open.length) out.push(`Plan looks truncated: the file ends with ${open.map((t) => `<${t}>`).join(' > ')} still open`);
  const marker = text.match(TRUNCATION_MARKER);
  if (marker) out.push(`Plan looks truncated: it contains a continuation marker ("${marker[0].trim()}")`);
  return out;
}

/**
 * Validate a plan.md structure: required frontmatter, task elements, and consistency.
 * @param {string} cwd - Working directory path
 * @param {string} filePath - Path to the plan.md file
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
/**
 * Does a task's `<automated>` command parse? Syntax only, nothing is executed
 * (market-ideas M2-4, after gsd-core v1.23.0): a `node -e` body is compiled with
 * `vm.Script`, and the whole command is read by `bash -n` when bash is on this machine
 * (no bash: that check is skipped, never failed). A `MISSING —` placeholder is not a
 * command. Returns the problem, or null.
 * @param {string} command
 * @param {{bash?: boolean}} [opts]  bash: false skips the shell check (tests, no bash)
 */
function automatedParseProblem(command, opts = {}) {
  const cmd = String(command || '').trim();
  if (!cmd || /^MISSING\b/i.test(cmd)) return null;
  // A node -e "<body>" or node -e '<body>' script: compile it.
  const m = /\bnode\s+(?:--?[\w-]+\s+)*-e\s+("((?:[^"\\]|\\.)*)"|'([^']*)')/.exec(cmd);
  if (m) {
    const body = m[2] !== undefined ? m[2].replace(/\\(["\\$`])/g, '$1') : m[3];
    try {
      // eslint-disable-next-line no-new
      new (require('vm').Script)(body, { filename: 'automated-node-e.js' });
    } catch (e) {
      return `its node -e script does not compile: ${String(e && e.message || e).split('\n')[0]}`;
    }
  }
  if (opts.bash !== false) {
    const r = require('child_process').spawnSync('bash', ['-n', '-c', cmd], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    if (!r.error && r.status !== 0 && r.status !== null) {
      const why = String(r.stderr || '').trim().split('\n').pop() || 'bash -n failed';
      return `its shell syntax does not parse: ${why.replace(/^bash: -c: /, '')}`;
    }
  }
  return null;
}

function cmdVerifyPlanStructure(cwd, filePath, raw) {
  if (!filePath) { error('file path required'); }
  const fullPath = path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath);
  const content = safeReadFile(fullPath);
  if (!content) { output({ error: 'File not found', path: filePath }, raw); return; }
  const r = planStructure(content);
  output(r, raw, r.valid ? 'valid' : 'invalid');
}

/**
 * The test files a task's <files> names that the plan's files_modified (or the legacy
 * files-modified) does not list, a declared directory (trailing /) covering its files.
 * Field reports showed the pre-tool guard's undeclared_test_edit about a thousand times,
 * partly from plans that named a test in a task and nowhere in the frontmatter.
 */
function undeclaredTaskTests(taskContent, fm) {
  const { isTestFile } = require('./verify-integrity.cjs');
  const norm = (p) => toPosix(String(p).trim().replace(/^["'`]|["'`]$/g, '')).replace(/^\.\//, '');
  const raw = fm.files_modified !== undefined ? fm.files_modified : fm['files-modified'];
  const declared = (Array.isArray(raw) ? raw : (raw ? String(raw).replace(/^\[|\]$/g, '').split(',') : [])).map(norm).filter(Boolean);
  const out = [];
  for (const m of taskContent.matchAll(/<files>([\s\S]*?)<\/files>/g)) {
    for (const item of m[1].split(/[,\n]/)) {
      // `- tests/a.test.ts (extend)` → tests/a.test.ts: a bullet, then the first word.
      const word = item.trim().replace(/^[-*][ \t]+/, '').split(/\s+/)[0];
      const p = word ? norm(word) : '';
      if (!p || !/[./]/.test(p) || /[<>[\]{}]/.test(p) || !isTestFile(p)) continue;
      if (declared.some((d) => d === p || (d.endsWith('/') && p.startsWith(d)))) continue;
      if (!out.includes(p)) out.push(p);
    }
  }
  return out;
}

/** A plan's structure check (cmdVerifyPlanStructure without the output). Pure. */
function planStructure(content) {
  const fm = extractFrontmatter(content);
  const errors = [];
  const warnings = [];

  // A cut-off plan first: its task count and fields would mislead (M47).
  errors.push(...detectPlanTruncation(content));

  // Check required frontmatter fields
  const required = ['phase', 'plan', 'type', 'wave', 'depends_on', 'files_modified', 'autonomous', 'must_haves'];
  for (const field of required) {
    if (fm[field] === undefined) errors.push(`Missing required frontmatter field: ${field}`);
  }

  // Parse XML <task> elements. An auto task needs <name> and <action> and should
  // have <verify>, <done> and <files>. A checkpoint task has its own shape
  // (references/checkpoints.md) and is checked against that instead: until
  // 2026-10-03 every checkpoint failed the auto-task checks, and the `<task[^>]*>`
  // pattern also matched the `<tasks>` wrapper, so a decision's first option name
  // was read as the task's name. `\b` keeps the wrapper out.
  const taskPattern = /<task\b([^>]*)>([\s\S]*?)<\/task>/g;
  const tasks = [];
  let taskMatch;
  while ((taskMatch = taskPattern.exec(content)) !== null) {
    const attrs = taskMatch[1];
    const taskContent = taskMatch[2];
    const typeMatch = attrs.match(/\btype=["']?([\w:-]+)/);
    const taskType = typeMatch ? typeMatch[1] : 'auto';
    if (taskType.startsWith('checkpoint:')) {
      tasks.push(checkCheckpointTask(taskType, attrs, taskContent, errors, warnings));
      continue;
    }
    const nameMatch = taskContent.match(/<name>([\s\S]*?)<\/name>/);
    const taskName = nameMatch ? nameMatch[1].trim() : 'unnamed';
    const hasFiles = /<files>/.test(taskContent);
    const hasAction = /<action>/.test(taskContent);
    const hasVerify = /<verify>/.test(taskContent);
    const hasDone = /<done>/.test(taskContent);

    if (!nameMatch) errors.push('Task missing <name> element');
    if (!hasAction) errors.push(`Task '${taskName}' missing <action>`);
    // Decisions, not code (market-ideas M32): an <action> names signatures, values,
    // assertions and the verify command. A long fenced block there is an
    // implementation body the planner wrote for the executor.
    const actionText = (taskContent.match(/<action>([\s\S]*?)<\/action>/) || [])[1] || '';
    const longest = longestFencedBlock(actionText);
    if (longest > MAX_ACTION_CODE_LINES) {
      warnings.push(`Task '${taskName}' embeds a ${longest}-line code block in <action>: a plan records decisions (signatures, values, assertions, the verify command), not implementation`);
    }
    if (!hasVerify) warnings.push(`Task '${taskName}' missing <verify>`);
    for (const am of taskContent.matchAll(/<automated(?:\s[^>]*)?>([\s\S]*?)<\/automated>/g)) {
      const problem = automatedParseProblem(am[1]);
      if (problem) warnings.push(`Task '${taskName}' <automated> ${problem}`);
    }
    if (!hasDone) warnings.push(`Task '${taskName}' missing <done>`);
    if (!hasFiles) warnings.push(`Task '${taskName}' missing <files>`);
    for (const t of undeclaredTaskTests(taskContent, fm)) {
      warnings.push(`Task '${taskName}' names test file ${t} in <files> but files_modified does not list it: the executor treats a test outside files_modified as read-only, and the guard reports every edit to it`);
    }

    tasks.push({ name: taskName, type: taskType, hasFiles, hasAction, hasVerify, hasDone });
  }

  if (tasks.length === 0) warnings.push('No <task> elements found');

  // Wave/depends_on consistency
  if (fm.wave && parseInt(fm.wave, 10) > 1 && (!fm.depends_on || (Array.isArray(fm.depends_on) && fm.depends_on.length === 0))) {
    warnings.push('Wave > 1 but depends_on is empty');
  }

  // Autonomous/checkpoint consistency
  const hasCheckpoints = /<task\s+type=["']?checkpoint/.test(content);
  if (hasCheckpoints && fm.autonomous !== 'false' && fm.autonomous !== false) {
    errors.push('Has checkpoint tasks but autonomous is not false');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    task_count: tasks.length,
    tasks,
    frontmatter_fields: Object.keys(fm),
  };
}

/**
 * Check if all plans in a phase have corresponding summaries.
 * @param {string} cwd - Working directory path
 * @param {string} phase - Phase number to check completeness for
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdVerifyPhaseCompleteness(cwd, phase, raw) {
  if (!phase) { error('phase required'); }
  const phaseInfo = findPhaseInternal(cwd, phase);
  if (!phaseInfo || !phaseInfo.found) {
    output({ error: 'Phase not found', phase }, raw);
    return;
  }

  const errors = [];
  const warnings = [];
  const phaseDir = path.join(cwd, phaseInfo.directory);

  // List plans and summaries
  let files;
  try { files = fs.readdirSync(phaseDir); } catch { output({ error: 'Cannot read phase directory' }, raw); return; }

  const plans = files.filter(f => f.match(/-PLAN\.md$/i));
  const summaries = files.filter(f => f.match(/-SUMMARY\.md$/i));

  // Extract plan IDs (everything before -plan.md)
  const planIds = new Set(plans.map(p => p.replace(/-PLAN\.md$/i, '').toLowerCase()));
  const summaryIds = new Set(summaries.map(s => s.replace(/-SUMMARY\.md$/i, '').toLowerCase()));

  // Plans without summaries
  const incompletePlans = [...planIds].filter(id => !summaryIds.has(id.toLowerCase()));
  if (incompletePlans.length > 0) {
    errors.push(`Plans without summaries: ${incompletePlans.join(', ')}`);
  }

  // Summaries without plans (orphans)
  const orphanSummaries = [...summaryIds].filter(id => !planIds.has(id));
  if (orphanSummaries.length > 0) {
    warnings.push(`Summaries without plans: ${orphanSummaries.join(', ')}`);
  }

  output({
    complete: errors.length === 0,
    phase: phaseInfo.phase_number,
    plan_count: plans.length,
    summary_count: summaries.length,
    incomplete_plans: incompletePlans,
    orphan_summaries: orphanSummaries,
    errors,
    warnings,
  }, raw, errors.length === 0 ? 'complete' : 'incomplete');
}

/**
 * Verify that @-references and backtick file paths in a document resolve to existing files.
 * @param {string} cwd - Working directory path
 * @param {string} filePath - Path to the file to check references in
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdVerifyReferences(cwd, filePath, raw) {
  if (!filePath) { error('file path required'); }
  const fullPath = path.isAbsolute(filePath) ? filePath : path.join(cwd, filePath);
  const content = safeReadFile(fullPath);
  if (!content) { output({ error: 'File not found', path: filePath }, raw); return; }

  const found = [];
  const missing = [];

  // Find @-references: @path/to/file (must contain / to be a file path)
  const atRefs = content.match(/@([^\s\n,)]+\/[^\s\n,)]+)/g) || [];
  for (const ref of atRefs) {
    const cleanRef = ref.slice(1); // remove @
    const resolved = cleanRef.startsWith('~/')
      ? path.join(process.env.HOME || '', cleanRef.slice(2))
      : path.join(cwd, cleanRef);
    if (fileAccessible(resolved)) found.push(cleanRef); else missing.push(cleanRef);
  }

  // Find backtick file paths that look like real paths (contain / and have extension)
  const backtickRefs = content.match(/`([^`]+\/[^`]+\.[a-zA-Z]{1,10})`/g) || [];
  for (const ref of backtickRefs) {
    const cleanRef = ref.slice(1, -1); // remove backticks
    if (cleanRef.startsWith('http') || cleanRef.includes('${') || cleanRef.includes('{{')) continue;
    if (/\s/.test(cleanRef)) continue; // a command (`node scripts/x.cjs`), not a path
    if (found.includes(cleanRef) || missing.includes(cleanRef)) continue; // dedup
    const resolved = path.join(cwd, cleanRef);
    if (fileAccessible(resolved)) found.push(cleanRef); else missing.push(cleanRef);
  }

  output({
    valid: missing.length === 0,
    found: found.length,
    missing,
    total: found.length + missing.length,
  }, raw, missing.length === 0 ? 'valid' : 'invalid');
}

/**
 * Verify that git commit hashes exist in the repository.
 * @param {string} cwd - Working directory path
 * @param {string[]} hashes - Array of commit hashes to verify
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdVerifyCommits(cwd, hashes, raw) {
  if (!hashes || hashes.length === 0) { error('At least one commit hash required'); }

  const valid = [];
  const invalid = [];
  for (const hash of hashes) {
    const result = execGit(cwd, ['cat-file', '-t', hash]);
    if (result.exitCode === 0 && result.stdout.trim() === 'commit') {
      valid.push(hash);
    } else {
      invalid.push(hash);
    }
  }

  output({
    all_valid: invalid.length === 0,
    valid,
    invalid,
    total: hashes.length,
  }, raw, invalid.length === 0 ? 'valid' : 'invalid');
}

/**
 * Verify must_haves.artifacts from a plan.md: file existence, line counts, exports, patterns.
 * @param {string} cwd - Working directory path
 * @param {string} planFilePath - Path to the plan.md file containing artifact specs
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
/**
 * Pure substance check of must_haves.artifacts against disk — no output/exit,
 * so `verify reconcile` can compose it. Returns {all_passed, passed, total, artifacts}.
 */
function checkArtifacts(cwd, planContent) {
  const artifacts = parseMustHavesBlock(planContent, 'artifacts');
  const results = [];
  for (const artifact of artifacts) {
    if (typeof artifact === 'string') continue; // skip simple string items
    const artPath = artifact.path;
    if (!artPath) continue;
    if (!isPathLike(artPath)) {
      // Prose ("the checkout flow") names no file to read: not checked, not failed (PAN-09).
      results.push({ path: artPath, exists: null, issues: [], passed: null, skipped: PROSE_SKIP });
      continue;
    }
    const fileContent = safeReadFile(path.join(cwd, artPath));
    const exists = fileContent !== null;
    const check = { path: artPath, exists, issues: [], passed: false };
    if (exists) {
      const lineCount = fileContent.split('\n').length;
      if (artifact.min_lines && lineCount < artifact.min_lines) {
        check.issues.push(`Only ${lineCount} lines, need ${artifact.min_lines}`);
      }
      if (artifact.contains && !fileContent.includes(artifact.contains)) {
        check.issues.push(`Missing pattern: ${artifact.contains}`);
      }
      if (artifact.exports) {
        const exps = Array.isArray(artifact.exports) ? artifact.exports : [artifact.exports];
        for (const exp of exps) {
          if (!fileContent.includes(exp)) check.issues.push(`Missing export: ${exp}`);
        }
      }
      check.passed = check.issues.length === 0;
    } else {
      check.issues.push('File not found');
    }
    results.push(check);
  }
  const checked = results.filter(r => !r.skipped);
  const passed = checked.filter(r => r.passed).length;
  return { all_passed: passed === checked.length, passed, total: checked.length, unchecked: results.length - checked.length, artifacts: results };
}

const PROSE_SKIP = 'prose — not a file';

function cmdVerifyArtifacts(cwd, planFilePath, raw) {
  if (!planFilePath) { error('plan file path required'); }
  const fullPath = path.isAbsolute(planFilePath) ? planFilePath : path.join(cwd, planFilePath);
  const content = safeReadFile(fullPath);
  if (!content) { output({ error: 'File not found', path: planFilePath }, raw); return; }
  const r = checkArtifacts(cwd, content);
  if (r.total === 0 && !r.unchecked) {
    // EXIT_OK: "nothing declared to check" is a RESULT, not a failure. Two pieces of
    // shipped evidence: (1) the plan template ships `must_haves: { truths: [],
    // artifacts: [], key_links: [] }` (pan-wizard-core/templates/phase-prompt.md,
    // template.cjs generatePlanTemplate), so an empty block is the documented default
    // state of a scaffolded plan; presence of the block is enforced by
    // `verify plan-structure`, not here. (2) parseMustHavesBlock once required a
    // 4-space indent while every shipped template and agent writes 2, so this branch
    // fired for every plan in PAN's own format. It reads relative indent now
    // (frontmatter.cjs), so reaching it means the plan declares no artifacts.
    output({ error: 'No must_haves.artifacts found in frontmatter', path: planFilePath }, raw, undefined, EXIT_OK);
    return;
  }
  output(r, raw, r.all_passed ? 'valid' : 'invalid');
}

/**
 * Verify must_haves.key_links from a plan.md: source-to-target references and patterns.
 * @param {string} cwd - Working directory path
 * @param {string} planFilePath - Path to the plan.md file containing key link specs
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
/**
 * Pure wiring check of must_haves.key_links against disk — no output/exit.
 * Returns {all_verified, verified, total, links}.
 */
function checkKeyLinks(cwd, planContent) {
  const keyLinks = parseMustHavesBlock(planContent, 'key_links');
  const results = [];
  for (const link of keyLinks) {
    if (typeof link === 'string') continue;
    const check = { from: link.from, to: link.to, via: link.via || '', verified: false, detail: '' };
    // A `from` (or, with no pattern, a `to`) written as prose names no file: the link
    // is not checked rather than failed as "Source file not found" (PAN-09).
    const toIsPath = isPathLike(link.to);
    if (!isPathLike(link.from) || (!link.pattern && !toIsPath)) {
      check.verified = null;
      check.skipped = PROSE_SKIP;
      check.detail = `Not checked: ${isPathLike(link.from) ? '`to`' : '`from`'} is prose, not a file`;
      results.push(check);
      continue;
    }
    const sourceContent = safeReadFile(path.join(cwd, link.from || ''));
    if (!sourceContent) {
      check.detail = 'Source file not found';
    } else if (link.pattern) {
      try {
        const regex = new RegExp(link.pattern);
        if (regex.test(sourceContent)) {
          check.verified = true;
          check.detail = 'Pattern found in source';
        } else {
          const targetContent = toIsPath ? safeReadFile(path.join(cwd, link.to || '')) : null;
          if (targetContent && regex.test(targetContent)) {
            check.verified = true;
            check.detail = 'Pattern found in target';
          } else {
            check.detail = `Pattern "${link.pattern}" not found in source or target`;
          }
        }
      } catch {
        check.detail = `Invalid regex pattern: ${link.pattern}`;
      }
    } else if (sourceContent.includes(link.to || '')) {
      check.verified = true;
      check.detail = 'Target referenced in source';
    } else {
      check.detail = 'Target not referenced in source';
    }
    results.push(check);
  }
  const checked = results.filter(r => !r.skipped);
  const verified = checked.filter(r => r.verified).length;
  return { all_verified: verified === checked.length, verified, total: checked.length, unchecked: results.length - checked.length, links: results };
}

function cmdVerifyKeyLinks(cwd, planFilePath, raw) {
  if (!planFilePath) { error('plan file path required'); }
  const fullPath = path.isAbsolute(planFilePath) ? planFilePath : path.join(cwd, planFilePath);
  const content = safeReadFile(fullPath);
  if (!content) { output({ error: 'File not found', path: planFilePath }, raw); return; }
  const r = checkKeyLinks(cwd, content);
  if (r.total === 0 && !r.unchecked) {
    // EXIT_OK: same reasoning as cmdVerifyArtifacts above — an empty key_links block is
    // the shipped template default, so a plan that declares none is a result, not a failure.
    output({ error: 'No must_haves.key_links found in frontmatter', path: planFilePath }, raw, undefined, EXIT_OK);
    return;
  }
  output(r, raw, r.all_verified ? 'valid' : 'invalid');
}

// ─── Reconcile: cross-check a written verification verdict against the
// mechanical signals (ADR-0036 review — closes the rubber-stamp gap). ─────────

function findPhaseDir(cwd, phaseNum) {
  const base = phasesPath(cwd);
  let entries;
  try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { return null; }
  const re = new RegExp('^0*' + String(phaseNum).replace(/[^0-9A-Za-z.]/g, '') + '-');
  for (const e of entries) {
    if (e.isDirectory() && re.test(e.name)) return path.join(base, e.name);
  }
  return null;
}

/**
 * Re-derive the mechanical signals for a phase and check them against the
 * verdict written in its -verification.md. A verification that CLAIMS a pass
 * while artifacts fail substance checks or key-links are unwired is a
 * contradiction (a rubber stamp) — reported deterministically, never trusted.
 * When no must_haves are declared there are no mechanical signals to reconcile,
 * so the verdict is passed through (reconciled: true, with a note).
 *
 * Nothing to reconcile is not a pass (PAN-08): an unknown phase is
 * `phase_not_found` and a phase with no verification `verification_missing`, both
 * reconciled: false. The one exception is `workflow.verifier: false`, where no
 * verification is the configured state (the phase gate skips it the same way).
 */
function reconcilePhase(cwd, phaseNum) {
  const base = { phase: String(phaseNum), found: false, reconciled: false, contradictions: [] };
  const dir = findPhaseDir(cwd, phaseNum);
  if (!dir) return { ...base, error: 'phase_not_found', note: 'phase directory not found' };
  let files;
  try { files = fs.readdirSync(dir); } catch { return { ...base, error: 'phase_unreadable', note: 'phase directory unreadable' }; }
  const verFile = files.find(f => isVerificationFile(f));
  if (!verFile) {
    let verifierOn = true;
    try { verifierOn = loadConfig(cwd).verifier !== false; } catch { /* default: on */ }
    if (!verifierOn) return { ...base, reconciled: true, skipped: 'verifier_off', note: 'workflow.verifier is off — no verification to reconcile' };
    return { ...base, error: 'verification_missing', note: 'the phase has no verification.md; run /pan:verify-phase first' };
  }
  const verRaw = safeReadFile(path.join(dir, verFile)) || '';
  const sm = verRaw.match(/^status:\s*([A-Za-z_-]+)/m);
  const status = sm ? sm[1].toLowerCase() : 'unknown';
  const claimsPass = /^(pass|passed|verified|complete|verified_pass)$/.test(status);
  // Every plan's must_haves. Reading only the first plan let a later plan's failing
  // artifact through under a passing verdict — the rubber stamp this check exists for.
  const artifacts = { all_passed: true, passed: 0, total: 0, unchecked: 0, artifacts: [] };
  const keyLinks = { all_verified: true, verified: 0, total: 0, unchecked: 0, links: [] };
  for (const planFile of files.filter(f => isPlanFile(f)).sort()) {
    const planContent = safeReadFile(path.join(dir, planFile)) || '';
    const a = checkArtifacts(cwd, planContent);
    const k = checkKeyLinks(cwd, planContent);
    artifacts.passed += a.passed; artifacts.total += a.total; artifacts.unchecked += a.unchecked; artifacts.artifacts.push(...a.artifacts.map(x => ({ plan: planFile, ...x })));
    keyLinks.verified += k.verified; keyLinks.total += k.total; keyLinks.unchecked += k.unchecked; keyLinks.links.push(...k.links.map(x => ({ plan: planFile, ...x })));
  }
  artifacts.all_passed = artifacts.passed === artifacts.total;
  keyLinks.all_verified = keyLinks.verified === keyLinks.total;
  const signals = artifacts.total + keyLinks.total;
  const contradictions = [];
  if (claimsPass) {
    if (artifacts.total > 0 && !artifacts.all_passed) {
      contradictions.push(`verification status "${status}" but ${artifacts.total - artifacts.passed}/${artifacts.total} artifact substance check(s) FAIL`);
    }
    if (keyLinks.total > 0 && !keyLinks.all_verified) {
      contradictions.push(`verification status "${status}" but ${keyLinks.total - keyLinks.verified}/${keyLinks.total} key-link(s) UNWIRED`);
    }
  }
  // The engine's test run (V2) is the record the verifier copies its test gate from: a
  // verification that says otherwise, or passes over a failed run, contradicts it.
  const testRun = require('./test-gate.cjs').readTestRun(cwd, phaseNum);
  const writtenGate = (verRaw.match(/^test_gate:\s*([A-Za-z_]+)/m) || [])[1] || null;
  if (testRun && testRun.status) {
    const why = testRun.reason ? ` (${testRun.reason})` : '';
    if (writtenGate && writtenGate.toLowerCase() !== testRun.status) {
      contradictions.push(`verification test_gate "${writtenGate}" but the engine's test run recorded "${testRun.status}"${why}`);
    } else if (!writtenGate && claimsPass && testRun.status === 'failed') {
      contradictions.push(`verification status "${status}" but the engine's test run failed${why}`);
    }
  }
  // V5G: in gate mode, a mutation score below the floor means the tests do not pin the
  // code, so a passed verification is a contradiction until they do.
  const mutFile = files.find((f) => /-mutation\.json$/.test(f));
  if (claimsPass && mutFile) {
    let mut = null;
    try { mut = JSON.parse(safeReadFile(path.join(dir, mutFile)) || 'null'); } catch {}
    // The setting now, not only when the report was made: turning the gate off lifts the refusal.
    if (mut && mut.mode === 'gate' && require('./mutate.cjs').mutationMode(cwd) === 'gate' && mut.gate && mut.gate.failed) {
      contradictions.push(`verification status "${status}" but the mutation score ${mut.score} is below the floor ${mut.gate.floor} (workflow.mutation_gate: gate): ${mut.survived} of ${mut.sampled} mutants survived`);
    }
  }
  return {
    phase: String(phaseNum), found: true, verification_status: status, claims_pass: claimsPass,
    test_run: testRun ? { status: testRun.status, head: testRun.head || null, regressions: (testRun.regressions || []).length } : undefined,
    mechanical_signals: signals, artifacts, key_links: keyLinks, contradictions,
    reconciled: contradictions.length === 0,
    note: signals === 0 ? 'no must_haves declared — mechanical reconciliation unavailable; verdict trusted' : undefined,
  };
}

function cmdVerifyReconcile(cwd, phaseNum, raw) {
  if (!phaseNum) { error('Usage: verify reconcile <phase>'); }
  const r = reconcilePhase(cwd, phaseNum);
  // Exit non-zero on contradiction so exec-phase's auto-advance gate actually
  // stops on a rubber-stamped verification. output() previously hard-coded
  // exit 0, making the old trailing process.exit dead code (H3, ADR audit
  // 2026-08); the exitCode arg restores the gate.
  output(r, raw, r.reconciled ? 'valid' : 'invalid', r.reconciled ? 0 : 1);
}

// ─── Stub / fake-return scanner (ADR-0036 review — closes the hardcoded
// "return {ok:true}" / "not implemented" gap the old anti-pattern grep missed,
// which only blocked the literal `return {}` and `placeholder`/`coming soon`). ─
const STUB_PATTERNS = [
  { re: /\bnot[\s_-]?implemented\b/i, marker: 'not-implemented', severity: 'high' },
  { re: /\bNotImplemented(Error)?\b/, marker: 'NotImplemented', severity: 'high' },
  { re: /throw\s+new\s+\w*Error\s*\(\s*['"`][^'"`]*\b(unimplemented|not\s+implemented|stub|todo)\b/i, marker: 'throw-stub', severity: 'high' },
  { re: /\bres(ponse)?\.status\(\s*501\s*\)/, marker: 'http-501', severity: 'high' },
  { re: /\b(coming\s+soon|placeholder)\b/i, marker: 'placeholder', severity: 'medium' },
  { re: /return\s*(\{\s*\}|\[\s*\])\s*;?\s*(\/\/.*)?$/, marker: 'empty-return', severity: 'medium' },
  { re: /return\s*\{\s*ok\s*:\s*true\s*\}\s*;?\s*(\/\/.*)?$/, marker: 'fake-ok-return', severity: 'medium' },
  { re: /\b(TODO|FIXME|XXX|HACK)\b/, marker: 'todo-marker', severity: 'low' },
];
const STUB_CODE_EXT = /\.(js|cjs|mjs|jsx|ts|tsx|py|go|rb|java|php|rs|c|cc|cpp|h|hpp|cs|kt|swift|scala)$/i;

/**
 * Scan source files for stub / fake-implementation markers. Defaults to the
 * git-changed files (so it gates a handoff), or a caller-supplied file list.
 * `high`-severity markers are the blocking set; TODO markers are informational.
 * @returns {{scanned, findings: Array, blocking: number, total: number}}
 */
function scanStubs(cwd, opts = {}) {
  // includeUntracked: a stub gate that cannot see new files is not a gate. See the
  // note in verify-drift.cjs getChangedFiles for why drift does not want the same.
  let files = Array.isArray(opts.files) ? opts.files : getChangedFiles(cwd, null, { includeUntracked: true });
  files = (files || []).filter(f => STUB_CODE_EXT.test(f));
  const findings = [];
  for (const rel of files) {
    const content = safeReadFile(path.join(cwd, rel));
    if (content === null) continue;
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const { re, marker, severity } of STUB_PATTERNS) {
        if (re.test(lines[i])) {
          findings.push({ file: toPosix(rel), line: i + 1, marker, severity, text: lines[i].trim().slice(0, 160) });
          break; // one finding per line
        }
      }
    }
  }
  const blocking = findings.filter(f => f.severity === 'high').length;
  return { scanned: files.length, findings, blocking, total: findings.length };
}

function cmdVerifyStubs(cwd, opts = {}, raw) {
  const r = scanStubs(cwd, opts);
  // --gate must exit non-zero on blocking findings; output() used to hard-exit 0
  // before the gate check, so the gate was dead (M30, ADR audit 2026-08).
  output(r, raw, r.blocking === 0 ? 'valid' : 'invalid', opts.gate ? (r.blocking > 0 ? 1 : 0) : 0);
}

/**
 * Validate consistency between roadmap.md and disk: phase numbering, plan gaps, orphans.
 * @param {string} cwd - Working directory path
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */

/**
 * Check plan numbering, plan/summary pairing, and frontmatter within each phase directory.
 * @param {string} phasesDirPath - Absolute path to .planning/phases/
 * @param {string[]} warnings - Warnings array to append to
 */
function checkPhaseInternalConsistency(phasesDirPath, warnings) {
  try {
    const entries = fs.readdirSync(phasesDirPath, { withFileTypes: true });
    const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort();

    for (const dir of dirs) {
      let phaseFiles;
      try {
        phaseFiles = fs.readdirSync(path.join(phasesDirPath, dir));
      } catch {
        warnings.push(`Phase ${dir} directory unreadable`);
        continue;
      }
      const plans = phaseFiles.filter(f => /-plan\.md$/i.test(f)).sort();

      // Check plan number gaps
      const planNums = plans.map(p => {
        const planMatch = p.match(/-(\d{2})-plan\.md$/i);
        return planMatch ? parseInt(planMatch[1], 10) : null;
      }).filter(n => n !== null);

      for (let i = 1; i < planNums.length; i++) {
        if (planNums[i] !== planNums[i - 1] + 1) {
          warnings.push(`Gap in plan numbering in ${dir}: plan ${planNums[i - 1]} → ${planNums[i]}`);
        }
      }

      // Check summaries without matching plans
      const summaries = phaseFiles.filter(f => /-summary\.md$/i.test(f));
      const planIds = new Set(plans.map(p => p.toLowerCase().replace(/-plan\.md$/, '')));
      const summaryIds = new Set(summaries.map(s => s.toLowerCase().replace(/-summary\.md$/, '')));

      for (const sid of summaryIds) {
        if (!planIds.has(sid)) {
          warnings.push(`Summary ${sid}${SUMMARY_SUFFIX} in ${dir} has no matching ${PLAN_SUFFIX.slice(1)}`);
        }
      }

      // Check frontmatter in plans has required fields
      for (const plan of plans) {
        let content;
        try {
          content = fs.readFileSync(path.join(phasesDirPath, dir, plan), 'utf-8');
        } catch {
          warnings.push(`${dir}/${plan}: unreadable`);
          continue;
        }
        const fm = extractFrontmatter(content);
        if (!fm.wave) {
          warnings.push(`${dir}/${plan}: missing 'wave' in frontmatter`);
        }
      }
    }
  } catch {
    // phases/ directory may not exist or be unreadable
  }
}

function cmdValidateConsistency(cwd, raw) {
  const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);
  const phasesDirPath = phasesPath(cwd);
  const errors = [];
  const warnings = [];

  // Check for ROADMAP
  let roadmapContent;
  try {
    roadmapContent = fs.readFileSync(roadmapPath, 'utf-8');
  } catch {
    errors.push('roadmap.md not found');
    output({ passed: false, errors, warnings }, raw, 'failed');
    return;
  }

  // Extract phases from ROADMAP by matching "## Phase N:" header lines
  const roadmapPhases = new Set();
  PHASE_HEADER_RE.lastIndex = 0; // reset /g regex before each use
  let match;
  while ((match = PHASE_HEADER_RE.exec(roadmapContent)) !== null) {
    roadmapPhases.add(match[1]);
  }

  // Get phases on disk by reading phase directory names
  const diskPhases = new Set();
  try {
    const entries = fs.readdirSync(phasesDirPath, { withFileTypes: true });
    const dirs = entries.filter(e => e.isDirectory()).map(e => e.name);
    for (const dir of dirs) {
      const dirMatch = dir.match(/^(\d+[A-Z]?(?:\.\d+)*)/i);
      if (dirMatch) diskPhases.add(dirMatch[1]);
    }
  } catch {
    // phases/ directory may not exist yet in a fresh project
  }

  // Check: phases in ROADMAP but not on disk
  for (const p of roadmapPhases) {
    if (!diskPhases.has(p) && !diskPhases.has(normalizePhaseName(p))) {
      warnings.push(`Phase ${p} in roadmap.md but no directory on disk`);
    }
  }

  // Check: phases on disk but not in ROADMAP
  for (const p of diskPhases) {
    const unpadded = String(parseInt(p, 10));
    if (!roadmapPhases.has(p) && !roadmapPhases.has(unpadded)) {
      warnings.push(`Phase ${p} exists on disk but not in roadmap.md`);
    }
  }

  // Check: sequential phase numbers (integers only)
  const integerPhases = [...diskPhases]
    .filter(p => !p.includes('.'))
    .map(p => parseInt(p, 10))
    .sort((a, b) => a - b);

  for (let i = 1; i < integerPhases.length; i++) {
    if (integerPhases[i] !== integerPhases[i - 1] + 1) {
      warnings.push(`Gap in phase numbering: ${integerPhases[i - 1]} → ${integerPhases[i]}`);
    }
  }

  // Check: plan numbering, plan/summary pairing, and frontmatter within each phase directory
  checkPhaseInternalConsistency(phasesDirPath, warnings);

  const passed = errors.length === 0;
  output({ passed, errors, warnings, warning_count: warnings.length }, raw, passed ? 'passed' : 'failed');
}

// ─── Health check helper functions ────────────────────────────────────────────
// Each checker receives cwd and a shared issues object { errors, warnings, info, repairs }
// and populates it with any problems found. This keeps cmdValidateHealth() as a
// thin orchestrator.

/**
 * Check that the .planning/ directory exists.
 * @param {string} cwd - Working directory
 * @param {Function} addIssue - Issue recording callback
 * @returns {boolean} false if .planning/ is missing (fatal), true otherwise
 */
function checkPlanningDirExists(cwd, addIssue) {
  if (!fileAccessible(planningPath(cwd))) {
    addIssue('error', 'E001', planningRootRel() + '/ directory not found', 'Run /pan:new-project to initialize');
    return false;
  }
  return true;
}

/**
 * Check that project.md exists and contains expected sections.
 * @param {string} cwd - Working directory
 * @param {Function} addIssue - Issue recording callback
 */
function checkProjectFile(cwd, addIssue) {
  const projectPath = path.join(planningPath(cwd), PROJECT_FILE);
  let content;
  try {
    content = fs.readFileSync(projectPath, 'utf-8');
  } catch {
    addIssue('error', 'E002', PROJECT_FILE + ' not found', 'Run /pan:new-project to create');
    return;
  }
  const requiredSections = ['## What This Is', '## Core Value', '## Requirements'];
  for (const section of requiredSections) {
    if (!content.includes(section)) {
      addIssue('warning', 'W001', `${PROJECT_FILE} missing section: ${section}`, 'Add section manually');
    }
  }
}

/**
 * Check that roadmap.md exists.
 * @param {string} cwd - Working directory
 * @param {Function} addIssue - Issue recording callback
 */
function checkRoadmapFile(cwd, addIssue) {
  const roadmapFullPath = path.join(planningPath(cwd), ROADMAP_FILE);
  if (!fileAccessible(roadmapFullPath)) {
    addIssue('error', 'E003', ROADMAP_FILE + ' not found', 'Run /pan:milestone-new to create roadmap');
  }
}

/**
 * Check that state.md exists and its phase references match disk.
 * @param {string} cwd - Working directory
 * @param {Function} addIssue - Issue recording callback
 * @param {string[]} repairs - Mutable array of repair actions to schedule
 */
function checkStateFile(cwd, addIssue, repairs) {
  const statePath = path.join(planningPath(cwd), STATE_FILE);
  const phasesDirPath = phasesPath(cwd);

  let stateContent;
  try {
    stateContent = fs.readFileSync(statePath, 'utf-8');
  } catch {
    addIssue('error', 'E004', STATE_FILE + ' not found', 'Run /pan:health --repair to regenerate', true);
    repairs.push('regenerateState');
    stateContent = null;
  }
  if (stateContent === null) {
    // skip further state checks
  } else {
    // Extract phase references (e.g. "Phase 3" or "phase 01") from state.md,
    // deduped by normalized phase number. A real state.md mentions the same phase
    // several times -- a total, a progress line, a decisions note -- and one missing
    // directory must produce one warning, not one per mention. Keying on the
    // normalized form collapses "Phase 3" and "Phase 03"; the first spelling seen
    // is kept so the message quotes what the file actually says.
    const phaseRefs = new Map();
    for (const match of stateContent.matchAll(/[Pp]hase\s+(\d+(?:\.\d+)*)/g)) {
      const key = normalizePhaseName(match[1]);
      if (!phaseRefs.has(key)) phaseRefs.set(key, match[1]);
    }
    // Phases on disk, normalized (05.1 and 5.1 are one phase): phases/ and the
    // milestone archives. A shipped phase lives in milestones/v*-phases/, and a
    // decision recorded against it ("[Phase 1]") is history, not a bad reference.
    const diskPhases = new Set();
    const activePhases = new Set();
    const collect = (dir, into) => {
      try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const dirMatch = entry.name.match(/^(\d+(?:\.\d+)*)/);
          if (dirMatch) { into.add(normalizePhaseName(dirMatch[1])); diskPhases.add(normalizePhaseName(dirMatch[1])); }
        }
      } catch {
        // directory may not exist yet
      }
    };
    collect(phasesDirPath, activePhases);
    try {
      const milestonesDir = path.join(planningPath(cwd), 'milestones');
      for (const entry of fs.readdirSync(milestonesDir, { withFileTypes: true })) {
        if (entry.isDirectory() && ARCHIVE_DIR_RE.test(entry.name)) collect(path.join(milestonesDir, entry.name), diskPhases);
      }
    } catch {
      // no milestone archives
    }
    // Check for invalid references -- only warn if there are phases on disk. Not
    // repairable (DD-4): regenerating replaced a long state.md with a 7-line
    // template to "fix" a mention of an archived phase.
    for (const [key, ref] of phaseRefs) {
      if (!diskPhases.has(key) && activePhases.size > 0) {
        addIssue('warning', 'W002', `${STATE_FILE} references phase ${ref}, but only phases ${[...activePhases].sort(comparePhaseNum).join(', ')} exist`, `Check the phase number in ${STATE_FILE}, or add the phase with /pan:add-phase or /pan:insert-phase`, false);
      }
    }
  }
}

/**
 * Check that config.json is valid JSON with a recognized schema.
 * @param {string} cwd - Working directory
 * @param {Function} addIssue - Issue recording callback
 * @param {string[]} repairs - Mutable array of repair actions to schedule
 */
/**
 * I005: the planning tree is ignored by git while `commit_docs` is on, so every
 * `pan-tools commit` of planning docs commits nothing, silently. planning-with-files
 * adds `.planning/` to .gitignore by default (its README, read 2026-09-28), which is
 * how a PAN project ends up like this (market item M3). Info, not a warning: keeping
 * the docs out of git is a legitimate choice, and it is one config key away.
 */
function checkPlanningIgnored(cwd, addIssue) {
  try {
    if (loadConfig(cwd).commit_docs === false || !isGitRepo(cwd)) return;
    const rel = planningRootRel();
    if (!isGitIgnored(cwd, `${rel}/`)) return;
    addIssue('info', 'I005', `${rel}/ is ignored by git while commit_docs is true, so PAN's planning commits commit nothing`,
      `Remove ${rel}/ from .gitignore (planning-with-files adds it by default), or keep the docs out of git on purpose: pan-tools config-set commit_docs false`);
  } catch { /* best effort: a git failure is not a finding */ }
}

function checkConfigFile(cwd, addIssue, repairs) {
  const configFullPath = path.join(planningPath(cwd), CONFIG_FILE);
  let rawContent;
  try {
    rawContent = fs.readFileSync(configFullPath, 'utf-8');
  } catch {
    addIssue('warning', 'W003', CONFIG_FILE + ' not found', 'Run /pan:health --repair to create with defaults', true);
    repairs.push('createConfig');
    return;
  }
  try {
    const parsed = JSON.parse(rawContent);
    // Validate known fields against allowed values
    const validProfiles = require('./constants.cjs').MODEL_PROFILE_NAMES;
    if (parsed.model_profile && !validProfiles.includes(parsed.model_profile)) {
      addIssue('warning', 'W004', `${CONFIG_FILE}: invalid model_profile "${parsed.model_profile}"`, `Valid values: ${validProfiles.join(', ')}`);
    }
    // I006 (market-ideas M26): keys PAN does not read. Info, not a warning: the key
    // may be the user's own note or meant for a newer PAN, but a typo must not pass
    // as a setting that took effect.
    const unknown = unknownConfigKeys(parsed);
    if (unknown.length) {
      const hints = unknown.map((k) => { const n = nearestConfigKey(k); return n ? `${k} → ${n}?` : k; });
      addIssue('info', 'I006', `${CONFIG_FILE}: PAN does not read ${unknown.length === 1 ? 'this key' : 'these keys'}: ${unknown.join(', ')}`,
        `Check the spelling (${hints.join('; ')}), or remove the key. pan-tools config-set names an unknown key when you set it.`);
    }
    // I007 (PAN-11): the pre-3.42 sensitive-pattern defaults, stored by an older install.
    // PAN already reads them as today's basename defaults; this says so.
    if (parsed.commit && require('./core.cjs').isLegacySensitivePatterns(parsed.commit.sensitive_patterns)) {
      addIssue('info', 'I007', `${CONFIG_FILE}: commit.sensitive_patterns is the pre-3.42 default list (bare words such as "secret" and "token" anywhere in a path); PAN reads it as the current basename defaults`,
        'Remove commit.sensitive_patterns from config.json (or replace it with your own list) to make that explicit');
    }
  } catch (err) {
    // JSON parse failed -- config is corrupt and should be reset
    addIssue('error', 'E005', `${CONFIG_FILE}: JSON parse error - ${err.message}`, 'Run /pan:health --repair to reset to defaults', true);
    repairs.push('resetConfig');
  }
}

/**
 * Check that phase directories follow the NN-name naming convention.
 * @param {string} cwd - Working directory
 * @param {Function} addIssue - Issue recording callback
 */
function checkPhaseDirectories(cwd, addIssue) {
  const phasesDirPath = phasesPath(cwd);
  try {
    const entries = fs.readdirSync(phasesDirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.match(/^\d{2}(?:\.\d+)*-[\w-]+$/)) {
        addIssue('warning', 'W005', `Phase directory "${entry.name}" doesn't follow NN-name format`, 'Rename to match pattern (e.g., 01-setup)');
      }
    }
  } catch {
    // phases/ directory may not exist yet in a fresh project
  }
}

/**
 * Check each phase directory for orphaned plans (no matching summary) and
 * validate ROADMAP/disk phase consistency.
 * @param {string} cwd - Working directory
 * @param {Function} addIssue - Issue recording callback
 */
/**
 * Cross-check roadmap phases against disk directories.
 * @param {string} cwd - Working directory
 * @param {string} phasesDirPath - Path to phases directory
 * @param {Function} addIssue - Issue recorder
 */
// ─── Shipped milestones (field report on 3.42.1, item 5) ─────────────────────
// Health flagged phases 13–15 of a shipped milestone for a missing verification and
// phase 34 for a missing folder, burying the real warnings. A phase that belongs to a
// shipped milestone is history: its warnings fold into one info line each.

const SHIPPED_MARK_RE = /✅|\bshipped\b|\bcomplete[d]?\b|\bdone\b/i;
const OPEN_MARK_RE = /🚧|📋|\bcurrent\b|\bin[-\s]progress\b|\bactive\b|\bplanned\b|\bupcoming\b|\bfuture\b/i;
const PHASE_RANGE_RE = /\bPhases?\s+(\d+)(?:\s*(?:-|–|—|to|through)\s*(\d+))?/gi;
const unpadPhase = (p) => String(p).replace(/^0+(?=\d)/, '');

/**
 * Which roadmap phases belong to a shipped milestone, and which milestone. Read from
 * (a) a line naming a version, a shipped marker and a phase range (`- ✅ **v1.0 MVP**
 * - Phases 1-4 (shipped …)`, or the collapsed `<summary>` line), and (b) phase
 * headings and checklist lines inside a shipped milestone's section or `<details>`
 * block. A line that also carries an open marker (🚧, in progress, planned) is not
 * shipped. Pure.
 * @param {string} roadmap
 * @returns {(phase: string) => string|null} the shipped milestone's version, or null
 */
function shippedMilestonePhases(roadmap) {
  const { parseMilestoneHeadings } = require('./core.cjs');
  const text = String(roadmap || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const statusOf = new Map(parseMilestoneHeadings(text).map((h) => [h.version, h.status]));
  const lineStatus = (line, version) => {
    if (OPEN_MARK_RE.test(line)) return 'open';
    if (SHIPPED_MARK_RE.test(line)) return 'shipped';
    return statusOf.get(version) === 'shipped' ? 'shipped' : 'other';
  };
  const ranges = [];
  const named = new Map();
  let region = null; // {version, shipped, level|null (details), }
  for (const line of lines) {
    const v = line.match(/\bv(\d+(?:\.\d+)+)\b/);
    const isPhaseLine = /^\s*(?:#{1,6}\s*|-\s*\[[ xX]\]\s*\*{0,2})Phase\s+\d/i.test(line);
    if (v && !isPhaseLine) {
      const version = `v${v[1]}`;
      const shipped = lineStatus(line, version) === 'shipped';
      if (shipped) {
        for (const m of line.matchAll(PHASE_RANGE_RE)) {
          const from = Number(m[1]); const to = Number(m[2] || m[1]);
          if (to >= from) ranges.push({ from, to, version });
        }
      }
      const heading = line.match(/^\s{0,3}(#{1,6})\s/);
      if (/^\s*<summary>/i.test(line)) region = { version, shipped, level: null };
      else if (heading) region = { version, shipped, level: heading[1].length };
      continue;
    }
    if (region) {
      if (region.level === null && /^\s*<\/details\b/i.test(line)) { region = null; continue; }
      const h = line.match(/^\s{0,3}(#{1,6})\s/);
      if (region.level !== null && h && h[1].length <= region.level && !isPhaseLine) { region = null; continue; }
    }
    if (region && region.shipped && isPhaseLine) {
      const p = line.match(/Phase\s+(\d+[A-Z]?(?:\.\d+)*)/i);
      if (p && !named.has(unpadPhase(p[1]))) named.set(unpadPhase(p[1]), region.version);
    }
  }
  return (phase) => {
    const key = unpadPhase(phase);
    if (named.has(key)) return named.get(key);
    const whole = parseInt(key, 10);
    const r = Number.isFinite(whole) ? ranges.find((x) => whole >= x.from && whole <= x.to) : null;
    return r ? r.version : null;
  };
}

/** The message and fix of the one info line for shipped milestones' phases (I008, I009). */
function shippedPhasesLine(phases, what) {
  const list = phases.map((p) => p.phase).sort(comparePhaseNum);
  const versions = [...new Set(phases.map((p) => p.version))].sort();
  return [`${list.length} phase(s) of shipped milestones (${versions.join(', ')}) ${what}: ${list.join(', ')}; not checked`,
    `None needed for shipped work. To drop the line, move those phase folders to ${planningRootRel()}/milestones/<version>-phases/`];
}

function crossCheckRoadmapDisk(cwd, phasesDirPath, addIssue) {
  let roadmapContent;
  try { roadmapContent = fs.readFileSync(path.join(planningPath(cwd), ROADMAP_FILE), 'utf-8'); }
  catch { return; }
  const shippedIn = shippedMilestonePhases(roadmapContent);
  const shippedMissing = [];

  const roadmapPhases = new Set();
  PHASE_HEADER_RE.lastIndex = 0;
  let match;
  while ((match = PHASE_HEADER_RE.exec(roadmapContent)) !== null) roadmapPhases.add(match[1]);

  const diskPhases = new Set();
  try {
    for (const entry of fs.readdirSync(phasesDirPath, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const dm = entry.name.match(/^(\d+[A-Z]?(?:\.\d+)*)/i);
        if (dm) diskPhases.add(dm[1]);
      }
    }
  } catch { /* phases/ may not exist yet */ }

  // A roadmap phase ahead of the current position has simply not been planned yet.
  // PAN's own workflow creates the condition: /pan:new-project writes a roadmap
  // declaring every phase up front, and /pan:plan-phase creates directories one at a
  // time -- so warning on those would make `degraded` the permanent state of every
  // multi-phase project and drain the verdict of signal. Only a phase at or behind
  // the current position is genuinely suspect. With no readable current phase we
  // cannot tell ahead from behind, so fall back to warning on everything.
  let currentPhase = null;
  try {
    const stateContent = fs.readFileSync(path.join(planningPath(cwd), STATE_FILE), 'utf-8');
    const m = stateContent.match(/\*\*Current Phase:\*\*[ \t]*(\d+[A-Z]?(?:\.\d+)*)/i);
    if (m) currentPhase = m[1];
  } catch { /* no state.md -- checkStateFile reports that; stay conservative here */ }

  // A phase folder archived with its milestone (milestones/vX-phases/) is on disk too.
  const archived = new Set();
  for (const a of require('./core.cjs').getArchivedPhaseDirs(cwd)) {
    const am = a.name.match(/^(\d+[A-Z]?(?:\.\d+)*)/i);
    if (am) archived.add(unpadPhase(am[1]));
  }

  for (const p of roadmapPhases) {
    const padded = String(parseInt(p, 10)).padStart(2, '0');
    if (diskPhases.has(p) || diskPhases.has(padded) || archived.has(unpadPhase(p))) continue;
    if (currentPhase !== null && comparePhaseNum(p, currentPhase) > 0) {
      addIssue('info', 'I002', `Phase ${p} in ${ROADMAP_FILE} is not planned yet (current phase: ${currentPhase})`, `Run /pan:plan-phase ${p} when you reach it`);
    } else if (shippedIn(p)) {
      shippedMissing.push({ phase: p, version: shippedIn(p) });
    } else {
      addIssue('warning', 'W006', `Phase ${p} in ${ROADMAP_FILE} but no directory on disk`, 'Create phase directory or remove from roadmap');
    }
  }
  if (shippedMissing.length) addIssue('info', 'I009', ...shippedPhasesLine(shippedMissing, 'have no directory on disk'));
  for (const p of diskPhases) {
    const unpadded = String(parseInt(p, 10));
    if (!roadmapPhases.has(p) && !roadmapPhases.has(unpadded))
      addIssue('warning', 'W007', `Phase ${p} exists on disk but not in ${ROADMAP_FILE}`, 'Add to roadmap or remove directory');
  }
}

function checkPhaseContents(cwd, addIssue) {
  const phasesDirPath = phasesPath(cwd);

  try {
    const entries = fs.readdirSync(phasesDirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let phaseFiles;
      try {
        phaseFiles = fs.readdirSync(path.join(phasesDirPath, entry.name));
      } catch { continue; }
      const plans = phaseFiles.filter(f => isPlanFile(f));
      const summaryBases = new Set(phaseFiles.filter(f => isSummaryFile(f)).map(s => getSummaryId(s).toLowerCase()));
      for (const plan of plans) {
        const planBase = getPlanId(plan).toLowerCase();
        if (!summaryBases.has(planBase)) addIssue('info', 'I001', `${entry.name}/${plan} has no summary.md`, 'May be in progress');
      }
    }
  } catch { /* phases/ may not exist */ }

  crossCheckRoadmapDisk(cwd, phasesDirPath, addIssue);
}

/**
 * Perform auto-repair actions for issues flagged as repairable.
 * Currently supports: createConfig, resetConfig (write default config.json),
 * and regenerateState (rebuild state.md from ROADMAP structure).
 * @param {string} cwd - Working directory
 * @param {string[]} repairs - List of repair action names to perform
 * @returns {Array<{action: string, success: boolean, path?: string, error?: string}>}
 */
function repairIssues(cwd, repairs) {
  const configFullPath = path.join(planningPath(cwd), CONFIG_FILE);
  const statePath = path.join(planningPath(cwd), STATE_FILE);
  const repairActions = [];

  for (const repair of repairs) {
    try {
      switch (repair) {
        case 'createConfig':
        case 'resetConfig': {
          // Write the canonical NESTED config via buildConfigDefaults. The old
          // flat literal (research/plan_checker/verifier at top level) did NOT
          // match the schema the gate reads (config.workflow.verifier), so
          // --repair silently disabled the verification gate (M31, ADR audit
          // 2026-08; note the flat form also drifted plan_checker vs plan_check).
          const { buildConfigDefaults } = require('./config.cjs');
          const defaults = buildConfigDefaults(false, {});
          fs.writeFileSync(configFullPath, JSON.stringify(defaults, null, 2), 'utf-8');
          repairActions.push({ action: repair, success: true, path: CONFIG_FILE });
          break;
        }
        case 'recountProgress': {
          // The front matter's progress.* keys from countPlanProgress; nothing else in the file moves.
          try {
            const current = fs.readFileSync(statePath, 'utf-8');
            writeStateMd(statePath, current, cwd, { owns: [], counts: true, writeCounts: true });
            repairActions.push({ action: repair, success: true });
          } catch (e) {
            repairActions.push({ action: repair, success: false, error: e.message || 'recount_failed' });
          }
          break;
        }
        case 'syncRequirements': {
          const syncResult = syncRequirementCheckboxes(cwd);
          repairActions.push({ action: repair, success: !syncResult.error, fixed: syncResult.fixed, error: syncResult.error || undefined });
          break;
        }
        case 'syncRoadmap': {
          const syncResult = syncRoadmapPlanCheckboxes(cwd);
          repairActions.push({ action: repair, success: !syncResult.error, fixed: syncResult.fixed, error: syncResult.error || undefined });
          break;
        }
        case 'regenerateState': {
          // Only a missing state.md is regenerated (DD-4): an existing one, however
          // wrong, holds decisions and history the 7-line scaffold below does not.
          if (fs.existsSync(statePath)) {
            repairActions.push({ action: repair, success: false, skipped: true, reason: `${STATE_FILE} exists; health never rewrites it` });
            break;
          }
          // Create timestamped backup before overwriting to prevent data loss
          try {
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const backupPath = `${statePath}.bak-${timestamp}`;
            fs.copyFileSync(statePath, backupPath);
            repairActions.push({ action: 'backupState', success: true, path: backupPath });
          } catch { /* state.md absent — nothing to back up */ }
          // Generate minimal state.md scaffolding from roadmap.md structure
          const milestone = getMilestoneInfo(cwd);
          let stateContent = '# Session State\n\n';
          stateContent += '## Project Reference\n\n';
          stateContent += `See: ${planningRootRel()}/${PROJECT_FILE}\n\n`;
          stateContent += '## Position\n\n';
          stateContent += `**Milestone:** ${milestone.version} ${milestone.name}\n`;
          stateContent += '**Current phase:** (determining...)\n';
          stateContent += '**Status:** Resuming\n\n';
          stateContent += '## Session Log\n\n';
          stateContent += `- ${require('./utils.cjs').localDay()}: ${STATE_FILE} regenerated by /pan:health --repair\n`;
          writeStateMd(statePath, stateContent, cwd);
          repairActions.push({ action: repair, success: true, path: STATE_FILE });
          break;
        }
      }
    } catch (err) {
      // Repair action failed -- record the error so callers can report it
      repairActions.push({ action: repair, success: false, error: err.message || 'repair_failed' });
    }
  }

  return repairActions;
}

/**
 * Check standards compliance status (optional health check dimension).
 * Reads standards.md and reports per-standard coverage as info items.
 * @param {string} cwd - Working directory
 * @param {function} addIssue - Issue reporter (severity, code, message, fix, repairable)
 */
function checkStandardsCompliance(cwd, addIssue) {
  const stdPath = path.join(planningPath(cwd), STANDARDS_FILE);
  const content = safeReadFile(stdPath);
  if (!content) {
    addIssue('info', 'STD-000', 'No standards.md found — no standards selected', 'Run "pan-tools standards select <id>" to add standards');
    return;
  }

  // Parse which standards are in the file
  const ids = [];
  for (const [id, s] of Object.entries(STANDARDS_CATALOG)) {
    if (content.includes('## ' + s.name)) ids.push(id);
  }

  if (ids.length === 0) {
    addIssue('info', 'STD-001', 'standards.md exists but contains no recognized standards', 'Run "pan-tools standards select <id>" to add standards');
    return;
  }

  let totalChecked = 0;
  let totalItems = 0;
  for (const id of ids) {
    const s = STANDARDS_CATALOG[id];
    const total = s.checklist.length;
    const sectionStart = content.indexOf('## ' + s.name);
    const nextSection = content.indexOf('\n## ', sectionStart + 1);
    const section = nextSection > -1 ? content.slice(sectionStart, nextSection) : content.slice(sectionStart);
    const checked = (section.match(/- \[x\]/gi) || []).length;
    totalChecked += checked;
    totalItems += total;

    if (checked === 0) {
      addIssue('warning', 'STD-' + id, s.name + ': 0/' + total + ' items verified (0%)', 'Review checklist in standards.md and mark completed items');
    } else if (checked < total) {
      addIssue('info', 'STD-' + id, s.name + ': ' + checked + '/' + total + ' items verified (' + Math.round((checked / total) * 100) + '%)', 'Continue verifying remaining items');
    } else {
      addIssue('info', 'STD-' + id, s.name + ': ' + checked + '/' + total + ' items verified (100%)', null);
    }
  }

  const overallPct = totalItems > 0 ? Math.round((totalChecked / totalItems) * 100) : 0;
  addIssue('info', 'STD-SUMMARY', ids.length + ' standard(s) selected, overall coverage: ' + overallPct + '%', null);
}

/**
 * Check that completed phases with verifier enabled have verification records.
 * Reports missing verification.md as warnings for phases marked complete in roadmap.
 * @param {string} cwd - Working directory path
 * @param {Function} addIssue - Issue recording callback
 */
function checkVerificationGate(cwd, addIssue) {
  const planDir = planningPath(cwd);
  const configPath = path.join(planDir, CONFIG_FILE);
  const phasesDirPath = phasesPath(cwd);

  // Only check if verifier is enabled in config
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch { return; }
  if (!config || !config.workflow || config.workflow.verifier !== true) return;

  // Scan phase directories for those with summaries but no verification
  let phaseDirs;
  try {
    phaseDirs = fs.readdirSync(phasesDirPath, { withFileTypes: true })
      .filter(d => d.isDirectory() && /^\d/.test(d.name));
  } catch { return; }

  const shippedIn = shippedMilestonePhases(safeReadFile(path.join(planDir, ROADMAP_FILE)) || '');
  const shipped = [];
  for (const dir of phaseDirs) {
    const dirPath = path.join(phasesDirPath, dir.name);
    const files = fs.readdirSync(dirPath);
    const hasSummary = require('./utils.cjs').countSummarizedPlans(files) > 0;
    const hasVerification = files.some(f => /-verification\.md$/i.test(f));

    // Only flag phases that have summaries (executed) but no verification
    if (hasSummary && !hasVerification) {
      const phaseNum = dir.name.match(/^(\d+(?:\.\d+)?)/)?.[1] || dir.name;
      // A shipped milestone's phase (often from before the verifier) is history.
      const version = shippedIn(phaseNum);
      if (version) { shipped.push({ phase: unpadPhase(phaseNum), version }); continue; }
      addIssue('warning', 'VERIFICATION_GATE_MISSING',
        `Phase ${phaseNum} has completed plans but no verification record (verifier is enabled)`,
        `Run /pan:verify-phase ${phaseNum} to verify this phase`);
    }
  }
  if (shipped.length) addIssue('info', 'I008', ...shippedPhasesLine(shipped, 'have no verification record'));
}

/**
 * Sync REQUIREMENTS.md checkboxes — mark requirements as complete if their
 * linked phases are completed in roadmap.md. Returns count of boxes fixed.
 * @param {string} cwd
 * @returns {{ fixed: number, error?: string }}
 */
function syncRequirementCheckboxes(cwd) {
  const planDir = planningPath(cwd);
  const reqPath = path.join(planDir, REQUIREMENTS_FILE);
  const roadmapPath = path.join(planDir, ROADMAP_FILE);

  let reqContent, roadmapContent;
  try { reqContent = fs.readFileSync(reqPath, 'utf-8'); } catch { return { fixed: 0, error: 'requirements.md not found' }; }
  try { roadmapContent = fs.readFileSync(roadmapPath, 'utf-8'); } catch { return { fixed: 0, error: 'roadmap.md not found' }; }

  // Find completed phases (checkbox marked [x] in roadmap)
  const completedPhases = [];
  const phaseRe = /- \[x\]\s*.*Phase\s+(\d+(?:\.\d+)?)/gi;
  let m;
  while ((m = phaseRe.exec(roadmapContent)) !== null) {
    completedPhases.push(m[1]);
  }

  if (completedPhases.length === 0) return { fixed: 0 };

  // For each completed phase, find linked requirement IDs and check their boxes
  let fixed = 0;
  const ms = require('./milestone.cjs');
  const holds = ms.requirementHolds(reqContent);
  for (const phaseNum of completedPhases) {
    // The phase's own requirements, as `phase complete` reads them: a bare "Phase N …
    // Requirements" search took the first section's line for every phase when the
    // checklist sits above the sections, as templates/roadmap.md lays it out.
    const reqIds = roadmapRequirementIds(roadmapContent, phaseNum);
    for (const reqId of reqIds) {
      // A Held or moved ruling is the user's: the repair never ticks over it.
      if (ms.completionHold(holds, reqId, phaseNum)) continue;
      const escaped = escapeRegex(reqId);
      const re = new RegExp(`(- \\[) (\\]\\s*\\*\\*${escaped}\\*\\*)`, 'gi');
      const before = reqContent;
      reqContent = reqContent.replace(re, '$1x$2');
      if (reqContent !== before) fixed++;
    }
  }

  if (fixed > 0) {
    try { fs.writeFileSync(reqPath, reqContent, 'utf-8'); } catch (e) { return { fixed: 0, error: e.message || 'requirements_write_failed' }; }
  }
  return { fixed };
}

/**
 * Sync ROADMAP.md plan checkboxes — mark plans as checked if corresponding
 * summary files exist on disk (indicating execution completed).
 * @param {string} cwd
 * @returns {{ fixed: number, error?: string }}
 */
function syncRoadmapPlanCheckboxes(cwd) {
  const planDir = planningPath(cwd);
  const roadmapPath = path.join(planDir, ROADMAP_FILE);

  let roadmapContent;
  try { roadmapContent = fs.readFileSync(roadmapPath, 'utf-8'); } catch { return { fixed: 0, error: 'roadmap.md not found' }; }

  // Collect all summary files on disk (indicates plan was executed)
  const phasesDir = path.join(planDir, PHASES_DIR);
  const summaryFiles = new Set();
  try {
    const dirs = fs.readdirSync(phasesDir, { withFileTypes: true }).filter(d => d.isDirectory());
    for (const dir of dirs) {
      try {
        const files = fs.readdirSync(path.join(phasesDir, dir.name));
        for (const f of files) {
          if (isSummaryFile(f)) {
            // Extract plan stem: "01-02-summary.md" → "01-02"
            const stem = f.replace(/-summary\.md$/i, '');
            summaryFiles.add(stem);
          }
        }
      } catch { /* unreadable phase dir */ }
    }
  } catch { return { fixed: 0 }; }

  if (summaryFiles.size === 0) return { fixed: 0 };

  // Mark plan checkboxes: "- [ ] 01-02-plan.md" → "- [x] 01-02-plan.md"
  let fixed = 0;
  for (const stem of summaryFiles) {
    const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(- \\[) (\\]\\s*${escaped}-plan)`, 'gi');
    const before = roadmapContent;
    roadmapContent = roadmapContent.replace(re, '$1x$2');
    if (roadmapContent !== before) fixed++;
  }

  if (fixed > 0) {
    try { fs.writeFileSync(roadmapPath, roadmapContent, 'utf-8'); } catch (e) { return { fixed: 0, error: e.message || 'roadmap_write_failed' }; }
  }
  return { fixed };
}

/**
 * Cross-check STATE.md progress counts against REQUIREMENTS.md checkboxes and ROADMAP.md plan checkboxes.
 * Reports mismatches as warnings so users can run --repair or investigate.
 * @param {string} cwd - Working directory path
 * @param {Function} addIssue - Issue recording callback
 * @param {string[]} [repairs] - Repair action list (pushed to when repairable)
 */
function checkStateConsistency(cwd, addIssue, repairs) {
  const planDir = planningPath(cwd);
  const statePath = path.join(planDir, STATE_FILE);
  const reqPath = path.join(planDir, REQUIREMENTS_FILE);
  const roadmapPath = path.join(planDir, ROADMAP_FILE);

  // Read STATE.md frontmatter for progress counts
  let stateFm;
  try {
    const stateContent = fs.readFileSync(statePath, 'utf-8');
    stateFm = extractFrontmatter(stateContent);
  } catch { return; } // No state file — other checks handle this
  if (!stateFm || !stateFm.progress) return;

  // Counts no single count can produce (completed above total): an older writer
  // mixed the milestone's phases with every phase ever completed (field: total 6,
  // completed 51). The repair recounts them from disk, as update-progress does.
  const pr = stateFm.progress;
  const over = [['completed_phases', 'total_phases'], ['completed_plans', 'total_plans']]
    .filter(([c, t]) => pr[c] != null && pr[t] != null && Number(pr[c]) > Number(pr[t]));
  if (over.length > 0) {
    addIssue('warning', 'STATE_PROGRESS_IMPOSSIBLE',
      `STATE.md progress counts cannot be right: ${over.map(([c, t]) => `${c} ${pr[c]} > ${t} ${pr[t]}`).join(', ')}`,
      'Run /pan:health --repair (or pan-tools state update-progress) to recount them from the phase directories', true);
    if (repairs) repairs.push('recountProgress');
  }

  // Check REQUIREMENTS.md checkbox count vs STATE expectations
  try {
    const reqContent = fs.readFileSync(reqPath, 'utf-8');
    const checkedBoxes = (reqContent.match(/- \[x\]/gi) || []).length;
    // A requirement held or reopened on purpose is not drift.
    const ruled = require('./milestone.cjs').requirementHolds(reqContent);
    const uncheckedBoxes = [...reqContent.matchAll(/- \[ \]\s*(?:\*\*([^*\n]+)\*\*)?/g)]
      .filter((m) => !(m[1] && ruled.has(m[1].trim().toLowerCase()))).length;
    const totalBoxes = checkedBoxes + uncheckedBoxes;
    if (totalBoxes > 0 && uncheckedBoxes > 0) {
      const completedPlans = Number(stateFm.progress.completed_plans) || 0;
      const totalPlans = Number(stateFm.progress.total_plans) || 0;
      // Only warn if STATE says complete but REQUIREMENTS has unchecked items
      if (completedPlans > 0 && completedPlans >= totalPlans && uncheckedBoxes > 0) {
        addIssue('warning', 'STATE_REQ_DRIFT',
          `STATE.md shows all plans complete but REQUIREMENTS.md has ${uncheckedBoxes}/${totalBoxes} unchecked checkboxes`,
          'Run /pan:health --repair to auto-check completed requirement boxes', true);
        if (repairs) repairs.push('syncRequirements');
      }
    }
  } catch { /* no REQUIREMENTS.md — not required */ }

  // Check ROADMAP.md plan checkboxes vs STATE expectations
  try {
    const roadmapContent = fs.readFileSync(roadmapPath, 'utf-8');
    // Count checked and unchecked plan lines (lines with plan filenames)
    const planLines = roadmapContent.match(/- \[[ x]\]\s*\S+-(?:plan|PLAN)\S*/gi) || [];
    const checkedPlans = planLines.filter(l => /- \[x\]/i.test(l)).length;
    const uncheckedPlans = planLines.filter(l => /- \[ \]/.test(l)).length;
    if (uncheckedPlans > 0) {
      const completedPlans = Number(stateFm.progress.completed_plans) || 0;
      const totalPlans = Number(stateFm.progress.total_plans) || 0;
      if (completedPlans > 0 && completedPlans >= totalPlans && uncheckedPlans > 0) {
        addIssue('warning', 'STATE_ROADMAP_DRIFT',
          `STATE.md shows all plans complete but ROADMAP.md has ${uncheckedPlans} unchecked plan checkboxes`,
          'Run /pan:health --repair to auto-check completed plan boxes', true);
        if (repairs) repairs.push('syncRoadmap');
      }
    }
  } catch { /* no ROADMAP.md — other checks handle this */ }
}

/**
 * Run comprehensive health checks on .planning/ structure with optional auto-repair.
 * Delegates to individual checker functions and aggregates results.
 * @param {string} cwd - Working directory path
 * @param {Object} options - Options (repair: attempt to fix repairable issues, standards: include standards check)
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdValidateHealth(cwd, options, raw) {
  const errors = [];
  const warnings = [];
  const info = [];
  const repairs = [];

  // Helper to add issue with severity, code, message, fix suggestion, and repairability
  const addIssue = (severity, code, message, fix, repairable = false) => {
    const issue = { code, message, fix, repairable };
    if (severity === 'error') errors.push(issue);
    else if (severity === 'warning') warnings.push(issue);
    else info.push(issue);
  };

  // Check 1: .planning/ exists (fatal if missing -- skip remaining checks)
  if (!checkPlanningDirExists(cwd, addIssue)) {
    // A verdict payload carries `errors[]`, which is OUTSIDE output()'s error family
    // (plural collections are detail, not a failure signal — see CLI-REFERENCE "Error
    // Shape"), so the exit code must be set explicitly here, as `reconcile` does.
    // `broken` → 1. Reality check RC2 (2026-09-10): this site exited 0 for a missing
    // .planning/, so an orchestrator gating on the exit code read it as healthy.
    output({
      status: HEALTH_STATUS.BROKEN,
      errors,
      warnings,
      info,
      repairable_count: 0,
    }, raw, undefined, 1);
    return;
  }

  // Check 1b: the tree exists but belongs to another tool (gsd-core shares the
  // directory name and PAN's legacy uppercase file names). Report that as its own
  // error and stop: E002-E005 would describe a foreign layout as a broken PAN one,
  // and --repair must never write into it. Reality check R15.
  const foreign = detectForeignPlanningTree(planningPath(cwd));
  if (foreign && foreign.coexists) {
    addIssue('info', 'I004', `${foreign.tool} also writes into this planning tree: ${foreign.evidence.join(', ')}`, 'None needed: PAN leaves its files alone. Give PAN its own tree with --planning-dir if you prefer them apart (ADR-0043)');
  } else if (foreign) {
    addIssue('error', 'E006', `planning tree belongs to ${foreign.tool}: ${foreign.evidence.join(', ')}`, 'Run PAN with --planning-dir <dir> to use a separate tree (ADR-0043)');
    output({ status: HEALTH_STATUS.BROKEN, errors, warnings, info, repairable_count: 0 }, raw, undefined, 1);
    return;
  }

  // Check 1c: which workflow model is this tree running? Checks 2-8b below are the
  // PHASE model's — a focus-model project (`/pan:focus`, no project/roadmap/state by
  // design) and an orchestration campaign would each fail all of them and be called
  // broken, which is what eight of fourteen field projects hit (sweep 2026-09-17).
  // config.json is the one check every model shares.
  const shape = detectPlanningModel(planningPath(cwd));
  const phaseModel = shape.model === 'phase' || shape.model === 'fragment' || shape.model === 'empty';

  // Checks 2-8: individual structure and consistency checks
  if (phaseModel) {
    checkProjectFile(cwd, addIssue);
    checkRoadmapFile(cwd, addIssue);
    checkStateFile(cwd, addIssue, repairs);
  } else {
    addIssue('info', 'I003', `${shape.model}-model project (${shape.evidence.join(', ')}) — the phase-model checks (project.md, roadmap.md, state.md, phases/) do not apply`, null);
  }
  checkConfigFile(cwd, addIssue, repairs);
  checkPlanningIgnored(cwd, addIssue);
  if (phaseModel) {
    checkPhaseDirectories(cwd, addIssue);
    checkPhaseContents(cwd, addIssue);

    // Check 8b: cross-document state consistency
    checkStateConsistency(cwd, addIssue, repairs);

    // Check 8c: verification gate (phases with verifier enabled need verification.md)
    checkVerificationGate(cwd, addIssue);
  }

  // Check 9 (optional): standards compliance
  if (options.standards) {
    checkStandardsCompliance(cwd, addIssue);
  }

  // Perform repairs if requested and there are repairable issues
  // L6a: health asks per repair class. Without --repair the result lists the classes;
  // --only limits a repair to the ones the user chose.
  const only = Array.isArray(options.only) && options.only.length ? new Set(options.only) : null;
  const chosen = only ? repairs.filter((r) => only.has(r)) : repairs;
  let repairActions = [];
  if (options.repair && chosen.length > 0) {
    repairActions = repairIssues(cwd, chosen);
  }

  // Check 10 (optional): full validation — run tests and build
  let testStatus;
  let buildStatus;
  if (options.full) {
    testStatus = runFullTestCheck(cwd);
    buildStatus = runFullBuildCheck(cwd);
    if (testStatus.pass === false) {
      addIssue('error', 'TESTS_FAIL', `Tests failed (exit code ${testStatus.exitCode})`, 'Fix failing tests');
    }
    if (buildStatus.pass === false) {
      addIssue('error', 'BUILD_FAIL', `Build failed (exit code ${buildStatus.exitCode})`, 'Fix build errors');
    }
    // No memory-load check: PAN's workflows no longer load agent memory into
    // agents (ADR-0036, amended 2026-10-04), so its size costs no agent context.
    // `pan-tools memory budget` still sizes the store on request.
  }

  // Check 11 (optional): drift analysis
  let driftResult;
  if (options.drift) {
    driftResult = runDriftCheck(cwd);
    if (driftResult.verdict === 'high') {
      addIssue('warning', 'DRIFT_HIGH', `High drift score: ${driftResult.drift_score} (${driftResult.violation_count} violations)`, 'Run pan-tools drift-check for details');
    } else if (driftResult.verdict === 'medium') {
      addIssue('info', 'DRIFT_MEDIUM', `Medium drift score: ${driftResult.drift_score} (${driftResult.violation_count} violations)`, 'Run pan-tools drift-check for details');
    }
  }

  // Check 12 (optional): doc-code link graph (ADR-0027)
  let linkGraphResult;
  if (options.links) {
    const links = require('./links.cjs');
    const r = links.validateAll(cwd);
    linkGraphResult = {
      status: r.summary.status,
      errors: r.summary.errors,
      warnings: r.summary.warnings,
      doc_files_scanned: r.summary.doc_files_scanned,
      source_files_scanned: r.summary.source_files_scanned,
      anchors_found: r.summary.anchors_found,
      forward_links_found: r.summary.forward_links_found,
      backlink_contracts_checked: r.summary.backlink_contracts_checked,
    };
    if (r.summary.errors > 0) {
      addIssue('warning', 'LINKS_ERR', `Link graph has ${r.summary.errors} errors (broken refs or uncovered backlink contracts)`, 'Run pan-tools links validate for details');
    }
  }

  // Determine overall status from error/warning counts. This must run after every
  // check that can call addIssue -- computing it earlier left DRIFT_HIGH and
  // LINKS_ERR sitting in `warnings` while the verdict still read `healthy`, which
  // contradicts the documented behaviour of --links ("errors degrade health").
  let status;
  if (errors.length > 0) {
    status = HEALTH_STATUS.BROKEN;
  } else if (warnings.length > 0) {
    status = HEALTH_STATUS.DEGRADED;
  } else {
    status = HEALTH_STATUS.HEALTHY;
  }

  const repairableCount = errors.filter(e => e.repairable).length +
                         warnings.filter(w => w.repairable).length;

  const result = {
    status,
    errors,
    warnings,
    info,
    repairable_count: repairableCount,
    repairs_available: repairs.length > 0 ? [...new Set(repairs)] : undefined,
    repairs_performed: repairActions.length > 0 ? repairActions : undefined,
  };
  if (options.full) {
    result.test_status = testStatus;
    result.build_status = buildStatus;
  }
  if (options.drift) {
    result.drift_status = driftResult;
  }
  if (options.links) {
    result.link_graph = linkGraphResult;
  }

  // Explicit verdict exit: `broken` → 1; `degraded` and `healthy` → 0 (warnings are
  // not failures). The issue lists were collected before --repair ran and a repair
  // removes nothing from them, so the status and this code describe the tree as it
  // was before the repairs; `repairs_performed` says what changed, and a second run
  // shows the result. See the note at the early-return site above.
  output(result, raw, undefined, status === HEALTH_STATUS.BROKEN ? 1 : 0);
}

/**
 * Run the project's tests through the engine's test gate (V2): any language, the
 * project's own command, and a crash reads failed. `pass` is null when there was nothing
 * to run (no test command, or one that ran no tests).
 */
function runFullTestCheck(cwd) {
  const gate = require('./test-gate.cjs');
  const rec = gate.runTests(cwd, { timeoutMs: gate.configuredTimeoutMs(gate.rawConfig(cwd)) || 120000 });
  return {
    pass: rec.status === 'passed' ? true : (rec.status === 'failed' ? false : null),
    exitCode: rec.exit,
    tests: rec.total,
    passing: rec.passed,
    status: rec.status,
    command: rec.command,
    reason: rec.reason || undefined,
    failing: rec.failing && rec.failing.length ? rec.failing.slice(0, 20) : undefined,
  };
}

/**
 * Run the project's own `build` script (else PAN's `build:hooks`) and capture the result.
 */
function runFullBuildCheck(cwd) {
  const pkgPath = path.join(cwd, 'package.json');
  let script;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    script = ['build', 'build:hooks'].find((n) => pkg.scripts && pkg.scripts[n]);
    if (!script) {
      return { pass: null, exitCode: null, skipped: true };
    }
  } catch {
    return { pass: null, exitCode: null, skipped: true };
  }

  try {
    execFileSync('npm', ['run', script], {
      cwd,
      timeout: 300000,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: true,
    });
    return { pass: true, exitCode: 0, skipped: false };
  } catch (err) {
    return { pass: false, exitCode: err.status || 1, skipped: false };
  }
}

// ─── Preflight + deps validation — extracted to verify-preflight.cjs (re-exported below)

// ─── Drift detection — extracted to verify-drift.cjs (re-exported below) ─────

// ─── Retrospective analysis — extracted to verify-retro.cjs (re-exported below)
// ─── Deployment validation — extracted to verify-deploy.cjs (re-exported below)

module.exports = {
  automatedParseProblem,
  planStructure,
  cmdVerifySummary,
  cmdVerifyPlanStructure,
  detectPlanTruncation,
  cmdVerifyPhaseCompleteness,
  cmdVerifyReferences,
  cmdVerifyCommits,
  cmdVerifyArtifacts,
  cmdVerifyKeyLinks,
  checkArtifacts,
  checkKeyLinks,
  reconcilePhase,
  cmdVerifyReconcile,
  scanStubs,
  cmdVerifyStubs,
  scopePhase,
  cmdVerifyScope,
  verificationFreshness,
  cmdVerifyStale,
  cmdValidateConsistency,
  cmdValidateHealth,
  cmdPreflight,
  cmdDepsValidate,
  cmdDriftCheck,
  parseConventionRules,
  checkFileConventions,
  calculateDriftScore,
  getChangedFiles,
  cmdRetro,
  collectVerificationStats,
  countRoadmapPhases,
  groupGapPatterns,
  checkVerificationGate,
  cmdValidateDeployment,
  validateRuntimeInstall,
  detectInstalledRuntimes,
  syncRequirementCheckboxes,
  syncRoadmapPlanCheckboxes,
  shippedMilestonePhases,
};

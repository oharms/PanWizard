/**
 * Commands -- Standalone utility commands
 */
const fs = require('fs');
const path = require('path');
const { safeReadFile, loadConfig, isGitIgnored, isGitRepo, execGit, normalizePhaseName, comparePhaseNum, getArchivedPhaseDirs, generateSlugInternal, getMilestoneInfo, resolveModelInternal, resolveModelDetailed, resolveEffortInternal, detectProvider, resolveTierToModel, estimateCostMultiplier, MODEL_PROFILES, output, error, findPhaseInternal, scanPendingTodos, toPosix, toLf } = require('./core.cjs');
const { extractFrontmatter } = require('./frontmatter.cjs');
const { PHASES_DIR, MILESTONES_DIR, QUICK_DIR, STATE_FILE, ROADMAP_FILE, PROJECT_FILE, PATTERNS_FILE, SESSION_HISTORY_FILE, LEARNINGS_FILE, CONTEXT_SUFFIX, UAT_SUFFIX, VERIFICATION_SUFFIX, isPlanFile, isSummaryFile, ARCHIVE_DIR_RE, PHASE_DIR_RE, CONTEXT_WINDOW, WARNING_THRESHOLD, CRITICAL_THRESHOLD, VALID_COMMIT_TYPES, DEFAULT_SENSITIVE_PATTERNS, STATE_CONTRACT } = require('./constants.cjs');
const { planningPath, phasesPath, filterPlanFiles, filterSummaryFiles, planningRel, localDay } = require('./utils.cjs');
const { estimateTokens } = require('./context-budget.cjs');
const { collectPhaseSummaries, readErrorPatterns, appendErrorPattern, appendSessionSummary, parseLearnings, formatLearningEntry, cmdLearningsExtract, cmdLearningsList, cmdLearningsPrune } = require('./commands-learnings.cjs');
const { planningRootRel } = require('./planning-root.cjs');
const { verificationFreshness } = require('./verify-scope.cjs');
const { isVerificationFile } = require('./constants.cjs');

/**
 * Generate a URL-safe slug from text by lowercasing and replacing non-alphanumeric chars.
 * @param {string} text - Text to convert to a slug
 * @param {boolean} raw - If true, output raw slug string instead of JSON
 * @returns {void}
 */
function cmdGenerateSlug(text, raw) {
  if (!text) {
    error('text required for slug generation');
  }

  // Delegate to core's shared slug generator to avoid duplicate logic
  const slug = generateSlugInternal(text);

  const result = { slug };
  output(result, raw, slug);
}

/**
 * Output the current timestamp in the specified format (date, filename, or full ISO).
 * @param {string} format - Output format: "date", "filename", or "full" (default)
 * @param {boolean} raw - If true, output raw timestamp string instead of JSON
 * @returns {void}
 */
function cmdCurrentTimestamp(format, raw) {
  const now = new Date();
  let result;

  switch (format) {
    case 'date':
      result = localDay(now);
      break;
    case 'filename':
      result = now.toISOString().replace(/:/g, '-').replace(/\..+/, '');
      break;
    case 'full':
    default:
      result = now.toISOString();
      break;
  }

  output({ timestamp: result }, raw, result);
}

/**
 * List pending todo items with optional area filtering.
 * @param {string} cwd - Working directory path
 * @param {string} area - Optional area filter (e.g., "general", "security")
 * @param {boolean} raw - If true, output raw count string instead of JSON
 * @returns {void}
 */
function cmdListTodos(cwd, area, raw) {
  const result = scanPendingTodos(cwd, area);
  output(result, raw, result.count.toString());
}

/**
 * Check if a file or directory exists and report its type.
 * @param {string} cwd - Working directory path
 * @param {string} targetPath - Path to verify (absolute or relative to cwd)
 * @param {boolean} raw - If true, output "true" or "false" instead of JSON
 * @returns {void}
 */
function cmdVerifyPathExists(cwd, targetPath, raw) {
  if (!targetPath) {
    error('path required for verification');
  }

  const fullPath = path.isAbsolute(targetPath) ? targetPath : path.join(cwd, targetPath);

  try {
    const stats = fs.statSync(fullPath);
    const type = stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'other';
    const result = { exists: true, type };
    output(result, raw, 'true');
  } catch {
    // Path does not exist or is inaccessible
    const result = { exists: false, type: null };
    output(result, raw, 'false');
  }
}

// ---- History digest helper functions ----------------------------------------

// collectPhaseSummaries — extracted to commands-learnings.cjs (imported above)

/**
 * Aggregate tech stack entries from all summary frontmatters into a unified Set.
 *
 * Tech stack merging logic:
 * - Each summary may have a `tech-stack.added` array in its frontmatter
 * - Array entries can be plain strings ("prisma") or objects with a `name` field ({name: "prisma"})
 * - All entries are collected into a Set to deduplicate across phases
 *
 * @param {Array<{phaseNum: string, dirName: string, frontmatter: Object}>} summaries
 * @returns {Set<string>} Deduplicated set of technology names
 */
function mergeTechStack(summaries) {
  const techStack = new Set();

  for (const { frontmatter } of summaries) {
    if (frontmatter['tech-stack'] && frontmatter['tech-stack'].added) {
      frontmatter['tech-stack'].added.forEach(techEntry =>
        techStack.add(typeof techEntry === 'string' ? techEntry : techEntry.name)
      );
    }
  }

  return techStack;
}

/**
 * Assemble the final digest result from collected summaries.
 * Merges provides, affects, patterns, and decisions per phase, then converts Sets to Arrays.
 *
 * @param {Array<{phaseNum: string, dirName: string, frontmatter: Object}>} summaries
 * @param {Set<string>} techStack - Unified tech stack
 * @returns {{ phases: Object, decisions: Array, tech_stack: string[] }}
 */
function buildDigest(summaries, techStack) {
  const phases = {};
  const decisions = [];

  for (const { phaseNum, dirName, frontmatter } of summaries) {
    if (!phases[phaseNum]) {
      phases[phaseNum] = {
        name: frontmatter.name || dirName.split('-').slice(1).join(' ') || 'Unknown',
        provides: new Set(),
        affects: new Set(),
        patterns: new Set(),
      };
    }

    // Merge provides from either nested dependency-graph or flat provides field
    if (frontmatter['dependency-graph'] && Array.isArray(frontmatter['dependency-graph'].provides)) {
      frontmatter['dependency-graph'].provides.forEach(item => phases[phaseNum].provides.add(item));
    } else if (Array.isArray(frontmatter.provides)) {
      frontmatter.provides.forEach(item => phases[phaseNum].provides.add(item));
    }

    // Merge affects from either nested dependency-graph or the flat `affects:` list the
    // summary templates write (only the nested form was read, so `affects` stayed empty)
    if (frontmatter['dependency-graph'] && Array.isArray(frontmatter['dependency-graph'].affects)) {
      frontmatter['dependency-graph'].affects.forEach(item => phases[phaseNum].affects.add(item));
    } else if (Array.isArray(frontmatter.affects)) {
      frontmatter.affects.forEach(item => phases[phaseNum].affects.add(item));
    }

    // Merge established patterns
    if (Array.isArray(frontmatter['patterns-established'])) {
      frontmatter['patterns-established'].forEach(item => phases[phaseNum].patterns.add(item));
    }

    // Merge key decisions with phase attribution
    if (Array.isArray(frontmatter['key-decisions'])) {
      frontmatter['key-decisions'].forEach(decision => {
        decisions.push({ phase: phaseNum, decision });
      });
    }
  }

  // Convert Sets to Arrays for JSON serialization
  Object.keys(phases).forEach(phaseKey => {
    phases[phaseKey].provides = [...phases[phaseKey].provides];
    phases[phaseKey].affects = [...phases[phaseKey].affects];
    phases[phaseKey].patterns = [...phases[phaseKey].patterns];
  });

  return { phases, decisions, tech_stack: [...techStack] };
}

/**
 * Build a digest of project history from all summary.md files: decisions, tech stack, patterns.
 *
 * History digest algorithm overview:
 * 1. collectPhaseSummaries() scans archived + current phase dirs for summary.md frontmatter
 * 2. mergeTechStack() aggregates tech-stack.added arrays into a deduplicated Set
 * 3. buildDigest() merges provides/affects/patterns/decisions per phase, converts Sets to Arrays
 *
 * @param {string} cwd - Working directory path
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdHistoryDigest(cwd, raw) {
  const digest = { phases: {}, decisions: [], tech_stack: new Set() };

  const { allPhaseDirs, summaries } = collectPhaseSummaries(cwd);

  if (allPhaseDirs.length === 0) {
    digest.tech_stack = [];
    output(digest, raw);
    return;
  }

  try {
    const techStack = mergeTechStack(summaries);
    const result = buildDigest(summaries, techStack);

    output(result, raw);
  } catch (err) {
    error('Failed to generate history digest: ' + err.message);
  }
}

/**
 * Resolve the model name for an agent type based on the configured model profile.
 * @param {string} cwd - Working directory path
 * @param {string} agentType - Agent type identifier (e.g., "pan-executor", "pan-planner")
 * @param {boolean} raw - If true, output raw model name instead of JSON
 * @param {string} [metadataJson] - Optional JSON string with task metadata for complexity routing
 * @returns {void}
 */
function cmdResolveModel(cwd, agentType, raw, metadataJson, attempt) {
  if (!agentType) {
    error('agent-type required');
  }

  let taskMetadata = null;
  if (metadataJson) {
    try { taskMetadata = JSON.parse(metadataJson); }
    catch { /* ignore invalid metadata, use static routing */ }
  }
  // --attempt N (M8): the retry number, 1 for a first try. It rides in the
  // metadata so every resolution rule sees it; the flag wins over a metadata key.
  if (attempt !== undefined) {
    taskMetadata = { ...(taskMetadata && typeof taskMetadata === 'object' ? taskMetadata : {}), attempt };
  }

  const config = loadConfig(cwd);
  const profile = config.model_profile || 'balanced';
  const strategy = config.routing?.strategy || 'static';

  const agentModels = MODEL_PROFILES[agentType];
  if (!agentModels) {
    const model = resolveTierToModel('mid', detectProvider(cwd, config));
    const result = { model, profile, strategy, effort: resolveEffortInternal(cwd, agentType), unknown_agent: true };
    output(result, raw, model);
    return;
  }

  const resolved = resolveModelDetailed(cwd, agentType, taskMetadata);
  const model = resolved.model;
  const effort = resolveEffortInternal(cwd, agentType);
  const result = { model, profile, strategy, effort };
  if (taskMetadata && Number.isInteger(taskMetadata.attempt)) {
    result.attempt = taskMetadata.attempt;
    result.escalated_from = resolved.escalated_from;
  }
  output(result, raw, model);
}

/**
 * Estimate cost multipliers for all profiles.
 * @param {string} cwd - Working directory path
 * @param {boolean} raw - If true, output formatted text instead of JSON
 * @returns {void}
 */
function cmdEstimateCost(cwd, raw) {
  const estimates = ['quality', 'balanced', 'budget'].map(estimateCostMultiplier);
  output({ estimates }, raw, estimates.map(e =>
    `${e.profile}: ~${e.average}x baseline (${e.agentCount} agents)`
  ).join('\n'));
}


/**
 * Stage and commit planning files to git, respecting commit_docs config and gitignore.
 * @param {string} cwd - Working directory path
 * @param {string} message - Commit message
 * @param {string[]} files - Files to stage (defaults to .planning/)
 * @param {boolean} raw - If true, output raw commit hash instead of JSON
 * @param {boolean} amend - If true, amend the previous commit instead of creating new
 * @param {Object} [opts] - Additional options
 * @param {string} [opts.type] - Conventional commit type (feat, fix, docs, test, refactor, chore)
 * @param {boolean} [opts.force] - Skip deleted-file safety check
 * @returns {void}
 */
/**
 * List the paths currently in the index (staged), or [] if git says nothing.
 * @param {string} cwd - Working directory
 * @returns {string[]} Staged paths, as git reports them
 */
function stagedFiles(cwd) {
  const r = execGit(cwd, ['diff', '--cached', '--name-only']);
  if (r.exitCode !== 0 || !r.stdout) return [];
  return r.stdout.split('\n').filter(Boolean);
}

/**
 * Run commit safety checks (deleted files, sensitive patterns).
 * @param {string} cwd - Working directory
 * @param {Object} config - Loaded config
 * @param {boolean} force - If true, allow deleted files
 * @returns {{blocked: boolean, reason?: string, safetyChecks: Object, hint?: string}}
 */
function runCommitSafetyChecks(cwd, config, force) {
  const safetyChecks = { deleted_files: [], sensitive_files_blocked: [] };
  const safetyEnabled = config.commit && config.commit.safety_checks !== false;
  if (!safetyEnabled) return { blocked: false, safetyChecks };

  // Check for deleted files — the deletions this commit would make, which are the staged
  // ones (no PAN commit passes `-a`). The whole-tree scan this replaced refused a commit
  // over an unstaged deletion it would never have contained, such as the todo a focus
  // cycle moved to completed/ (spec focus_phase_integration_featureai.md, A1-C.6).
  const deletedResult = execGit(cwd, ['diff', '--cached', '--name-only', '--diff-filter=D']);
  if (deletedResult.exitCode === 0 && deletedResult.stdout) {
    for (const fileName of deletedResult.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
      safetyChecks.deleted_files.push(fileName);
    }
  }
  if (safetyChecks.deleted_files.length > 0 && !force) {
    return { blocked: true, reason: 'deleted_files_detected', safetyChecks, hint: 'Use --force to confirm deletion, or unstage the files' };
  }

  // Check for sensitive files in staging
  const stagedResult = execGit(cwd, ['diff', '--cached', '--name-only']);
  if (stagedResult.exitCode === 0 && stagedResult.stdout) {
    const patterns = (config.commit && Array.isArray(config.commit.sensitive_patterns))
      ? config.commit.sensitive_patterns
      : DEFAULT_SENSITIVE_PATTERNS;
    if (patterns.length > 0) {
      const stagedFiles = stagedResult.stdout.split('\n').filter(Boolean);
      const regexes = patterns.map(p => { try { return new RegExp(p, 'i'); } catch { return null; } }).filter(Boolean);
      // PAN's own cost ledger could match a project's custom pattern (it matched the
      // old bare `token` default, which blocked every commit that staged .planning/
      // once the cost logger had written to it). It holds token counts, never a
      // credential. The hook always writes the root tree's copy.
      const { METRICS_DIR, TOKENS_FILE } = require('./cost.cjs');
      const ownLedger = new Set([planningRel(METRICS_DIR, TOKENS_FILE), `.planning/${METRICS_DIR}/${TOKENS_FILE}`]);
      for (const f of stagedFiles) {
        if (ownLedger.has(f)) continue;
        // Each pattern is tried on the basename (the defaults are anchored to it:
        // `^\.env…$`, `^id_rsa$`) and on the whole path (a project's own pattern
        // such as `config/prod/` keeps working as it always has).
        const base = f.split('/').pop();
        if (regexes.some(re => re.test(base) || re.test(f))) safetyChecks.sensitive_files_blocked.push(f);
      }
    }
  }
  if (safetyChecks.sensitive_files_blocked.length > 0) {
    // The hint must not say "unstage them" — cmdCommit now unstages PAN's own
    // additions before returning, so that advice would describe work already done.
    return {
      blocked: true,
      reason: 'sensitive_file_detected',
      safetyChecks,
      hint: 'Matched on the file name (a .env, key, credentials or secrets file). '
        + 'If the file is safe, narrow commit.sensitive_patterns in .planning/config.json '
        + 'or commit it yourself; if it is a real secret, gitignore it.',
    };
  }

  // Staged content: a credential written into an ordinary file (DD-7). The name rules
  // cannot see `api_key = "sk-…"` in a notes file; the content rules can.
  safetyChecks.sensitive_content_blocked = scanStagedContent(cwd);
  if (safetyChecks.sensitive_content_blocked.length > 0) {
    return {
      blocked: true,
      reason: 'sensitive_content_detected',
      safetyChecks,
      hint: 'A staged file contains what looks like a credential (the rule is named, the value is not printed). '
        + 'Remove it or move it to an ignored file; if it is a placeholder or test value, commit the file yourself.',
    };
  }

  return { blocked: false, safetyChecks };
}

/** Staged files larger than this are not content-scanned (generated or vendored). */
const CONTENT_SCAN_MAX_BYTES = 512 * 1024;

/**
 * Scan the staged (index) content of each added or modified file for credentials,
 * with redact.cjs's rules: TOKEN_RE (a provider token or private key shape) and
 * SECRET_KV_RE (`api_key = …`). The key-value rule alone also matches prose and type
 * declarations (`password: string`, `token: required`), so its value must look like
 * a secret: at least 12 characters mixing letters and digits, not a placeholder
 * (`<…>`, `${…}`, `process.env…`, `xxxx`, `changeme`). Binary files (a NUL byte) and
 * files over CONTENT_SCAN_MAX_BYTES are skipped. Reports rule names, never values.
 * @param {string} cwd
 * @returns {Array<{file: string, rule: string}>}
 */
function scanStagedContent(cwd) {
  const { TOKEN_RE, SECRET_KV_RE } = require('./redact.cjs');
  const listed = execGit(cwd, ['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
  if (listed.exitCode !== 0 || !listed.stdout) return [];
  const kvGlobal = new RegExp(SECRET_KV_RE.source, 'gi');
  const placeholder = /^(?:<.*>|\$\{?.*|process\.env.*|env\[.*|x{4,}.*|.*(?:changeme|example|placeholder|your[_-]).*)$/i;
  const looksSecret = (v) => v.length >= 12 && /\d/.test(v) && /[A-Za-z]/.test(v) && !placeholder.test(v);
  const hits = [];
  for (const file of listed.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const shown = execGit(cwd, ['show', `:${file}`]);
    if (shown.exitCode !== 0) continue; // too large for the buffer, or unreadable
    const text = shown.stdout;
    if (text.length > CONTENT_SCAN_MAX_BYTES || text.includes('\0')) continue;
    if (TOKEN_RE.test(text)) { hits.push({ file, rule: 'token' }); continue; }
    kvGlobal.lastIndex = 0;
    let m;
    while ((m = kvGlobal.exec(text)) !== null) {
      const value = m[0].replace(/^[^:=]*[:=]\s*["']?/, '');
      if (looksSecret(value)) { hits.push({ file, rule: 'secret_key_value' }); break; }
    }
  }
  return hits;
}

/**
 * Commit planning documents under the planning rules: skipped when commit_docs is false
 * or the planning tree is gitignored, refused by the safety checks with PAN's own
 * additions unstaged again. Returns what `pan-tools commit` prints; cmdCommit is the
 * CLI wrapper and `focus close` commits its record through it.
 * @param {string} cwd
 * @param {{message?: string, files?: string[], amend?: boolean, type?: string, force?: boolean}} o
 * @returns {Object} `{committed, hash, reason, ...}`
 */
function commitPlanning(cwd, o = {}) {
  const { message, files, amend, force } = o;
  const commitType = o.type;
  if (!isGitRepo(cwd)) {
    // No error key, exit 0. Unlike `git commit` (an explicit git command, where a
    // missing repo IS the failure), commit-docs is an auto-commit convenience and
    // PAN fully supports non-git projects - the skip is the expected outcome of the
    // environment the caller chose, not a malfunction.
    return { committed: false, hash: null, reason: 'not_a_git_repo', hint: 'Run git init to initialize a repository' };
  }

  const config = loadConfig(cwd);

  if (!config.commit_docs) {
    // No error key, exit 0: the user set commit_docs=false. Honouring configuration
    // is a success; exiting non-zero here would break every workflow of every user
    // who opted out of doc commits.
    return { committed: false, hash: null, reason: 'skipped_commit_docs_false' };
  }
  if (isGitIgnored(cwd, planningRootRel())) {
    // No error key, exit 0: .planning/ is gitignored - also the user's choice.
    return { committed: false, hash: null, reason: 'skipped_gitignored' };
  }

  // Snapshot the index BEFORE staging so a blocked commit can put it back exactly
  // as the user left it. The safety check reads `git diff --cached`, so it can only
  // see what staging produced — `--files .planning/` is a directory, and the file
  // that trips the check is only discoverable after `git add`. So we stage, check,
  // and undo on refusal, rather than trying to predict the expansion ourselves.
  const preStaged = new Set(stagedFiles(cwd));

  // Stage files
  const filesToStage = files && files.length > 0 ? files : [planningRel() + '/'];
  for (const file of filesToStage) execGit(cwd, ['add', file]);

  // Safety checks
  const safety = runCommitSafetyChecks(cwd, config, force);
  if (safety.blocked) {
    // Unstage what WE just added. Leaving it staged was the whole harm: the check
    // that exists to keep a secret out of git was what put it INTO the index, where
    // the next `git commit` from any source — the user, an IDE, another tool — would
    // have included it. It also wedged every later `pan-tools commit`, since the
    // offending file stayed staged and kept tripping the same check, so an autonomous
    // run silently stopped persisting its plans behind a message that reads like a
    // safety success. Restore only OUR additions; anything the user had staged before
    // this call is theirs and stays untouched.
    const added = stagedFiles(cwd).filter(f => !preStaged.has(f));
    for (const f of added) execGit(cwd, ['reset', '--quiet', '--', f]);
    safety.safetyChecks.unstaged_by_pan = added;
    // error key => exit 1. A blocked commit is a refusal that protected something
    // (a staged deletion, a secret) - the docs did NOT land, which is the same harm
    // as commit_failed for an autonomous loop. The JSON body still goes to stdout,
    // so callers that parse `reason`/`safety_checks` are unaffected.
    return { committed: false, hash: null, reason: safety.reason, error: 'commit_blocked', safety_checks: safety.safetyChecks, hint: safety.hint };
  }

  // Build final message with optional conventional commit type prefix
  const finalMessage = (commitType && message) ? commitType + ': ' + message : message;

  // Commit
  const commitArgs = amend ? ['commit', '--amend', '--no-edit'] : ['commit', '-m', finalMessage];
  const commitResult = execGit(cwd, commitArgs);
  if (commitResult.exitCode !== 0) {
    // Both of git's phrasings — see the matching guard in git.cjs cmdGitCommit.
    if ((commitResult.stdout + commitResult.stderr).includes('nothing to commit')
      || (commitResult.stdout + commitResult.stderr).includes('nothing added to commit')
      // Other files are modified, none of them staged.
      || (commitResult.stdout + commitResult.stderr).includes('no changes added to commit')) {
      return { committed: false, hash: null, reason: 'nothing_to_commit' };
    }
    // `|| 'unknown git error'`: the exit code is derived from a TRUTHY error key, and
    // git does not always write to stderr — an empty string would launder this real
    // failure back into exit 0. (experiment.cjs documents the harm: an autonomous run
    // took `committed: false, reason: commit_failed` with exit 0 and kept going,
    // leaving 24 minutes of work uncommitted.)
    return { committed: false, hash: null, reason: 'commit_failed', error: commitResult.stderr || 'unknown git error' };
  }

  const hashResult = execGit(cwd, ['rev-parse', '--short', 'HEAD']);
  const hash = hashResult.exitCode === 0 ? hashResult.stdout : null;
  return { committed: true, hash, reason: 'committed', type: commitType || null, safety_checks: safety.safetyChecks };
}

const COMMIT_LABELS = {
  not_a_git_repo: 'not a git repo', skipped_commit_docs_false: 'skipped', skipped_gitignored: 'skipped',
  nothing_to_commit: 'nothing', commit_failed: 'failed',
};

function cmdCommit(cwd, message, files, raw, amend, opts) {
  const commitType = opts && opts.type;
  if (isGitRepo(cwd)) {
    if (commitType && !VALID_COMMIT_TYPES.includes(commitType)) {
      error('Invalid commit type: ' + commitType + '. Valid: ' + VALID_COMMIT_TYPES.join(', '));
    }
    if (!message && !amend) {
      error('commit message required');
    }
  }
  const r = commitPlanning(cwd, { message, files, amend, type: commitType, force: opts && opts.force });
  // P-EXP-001 follow-up (v3.7.10): when failOnError is true, commit_failed
  // exits non-zero so callers (especially autonomous loops) detect the silent-
  // failure case where git refused (e.g. missing identity) and the loop would
  // otherwise keep going thinking the artifact landed.
  if (r.reason === 'commit_failed' && opts && opts.failOnError) {
    error('commit_failed: ' + String(r.error).trim());
  }
  const label = r.committed ? (r.hash || 'committed') : r.error === 'commit_blocked' ? 'blocked' : COMMIT_LABELS[r.reason];
  output(r, raw, label);
}

/**
 * A summary's one-liner: the `one-liner` frontmatter key, else the bold line under the
 * `# Phase … Summary` title, which is where the summary templates put it (none writes
 * the key, so reading only the key gave `one_liner: null` for every summary PAN writes).
 * Read on LF: the body match failed on a CRLF summary.
 * @param {string} content - Whole summary.md
 * @returns {string|null}
 */
function summaryOneLiner(content) {
  const text = toLf(String(content || ''));
  const fm = extractFrontmatter(text);
  if (fm['one-liner']) return fm['one-liner'];
  const m = text.replace(/^﻿?---\n[\s\S]*?\n---\n/, '').match(/^#\s[^\n]*\n+\*\*([^\n*][^\n]*?)\*\*\s*$/m);
  return m ? m[1].trim() : null;
}

/**
 * Extract structured data from a summary.md frontmatter with optional field filtering.
 * @param {string} cwd - Working directory path
 * @param {string} summaryPath - Relative path to the summary.md file
 * @param {string[]} fields - Optional list of fields to extract (returns all if empty)
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdSummaryExtract(cwd, summaryPath, fields, raw) {
  if (!summaryPath) {
    error('summary-path required for summary-extract');
  }

  const fullPath = path.join(cwd, summaryPath);

  let content;
  try {
    content = fs.readFileSync(fullPath, 'utf-8');
  } catch {
    output({ error: 'File not found', path: summaryPath }, raw);
    return;
  }
  const frontmatter = extractFrontmatter(content);

  // Parse key-decisions into structured format
  const parseDecisions = (decisionsList) => {
    if (!decisionsList || !Array.isArray(decisionsList)) return [];
    return decisionsList.map(entry => {
      const colonIdx = entry.indexOf(':');
      if (colonIdx > 0) {
        return {
          summary: entry.substring(0, colonIdx).trim(),
          rationale: entry.substring(colonIdx + 1).trim(),
        };
      }
      return { summary: entry, rationale: null };
    });
  };


  // Build full result
  const fullResult = {
    path: summaryPath,
    one_liner: summaryOneLiner(content),
    key_files: frontmatter['key-files'] || [],
    tech_added: (frontmatter['tech-stack'] && frontmatter['tech-stack'].added) || [],
    patterns: frontmatter['patterns-established'] || [],
    decisions: parseDecisions(frontmatter['key-decisions']),
    requirements_completed: frontmatter['requirements-completed'] || [],
  };

  // If fields specified, filter to only those fields
  if (fields && fields.length > 0) {
    const filtered = { path: summaryPath };
    for (const field of fields) {
      if (fullResult[field] !== undefined) {
        filtered[field] = fullResult[field];
      }
    }
    output(filtered, raw);
    return;
  }

  output(fullResult, raw);
}

/**
 * Map a --freshness value to Brave's `freshness` parameter, which accepts only
 * pd/pw/pm/py or a YYYY-MM-DDtoYYYY-MM-DD range. Returns null for anything else.
 * @param {string} value - day|week|month|year, or a value Brave accepts as is
 * @returns {string|null}
 */
function braveFreshness(value) {
  const v = String(value || '').trim().toLowerCase();
  const named = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };
  if (named[v]) return named[v];
  if (/^p[dwmy]$/.test(v)) return v;
  if (/^\d{4}-\d{2}-\d{2}to\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  return null;
}

/**
 * Search the web using Brave Search API and return structured results.
 *
 * Web search API call structure:
 * - Endpoint: https://api.search.brave.com/res/v1/web/search
 * - Auth: X-Subscription-Token header with BRAVE_API_KEY
 * - Params: q (query), count (limit), country, search_lang, text_decorations, freshness (optional)
 * - Response: data.web.results[] with title, url, description, age fields
 *
 * @param {string} query - Search query string
 * @param {Object} options - Search options (limit, freshness)
 * @param {boolean} raw - If true, output raw formatted results instead of JSON
 * @returns {Promise<void>}
 */
async function cmdWebsearch(query, options, raw) {
  const apiKey = process.env.BRAVE_API_KEY;

  if (!apiKey) {
    // No key = silent skip, agent falls back to built-in WebSearch
    // No error key, exit 0: an unconfigured capability is an ANSWER ("web search is
    // unavailable") and callers degrade gracefully. Contrast the sites below - a
    // configured search that then fails (bad query, API 5xx, network) IS a failure
    // and carries `error`. Unconfigured vs broken is the distinction.
    output({ available: false, reason: 'BRAVE_API_KEY not set' }, raw, '');
    return;
  }

  if (!query) {
    output({ available: false, error: 'Query required' }, raw, '');
    return;
  }

  const freshness = options.freshness ? braveFreshness(options.freshness) : null;
  if (options.freshness && !freshness) {
    output({ available: false, error: `Invalid --freshness "${options.freshness}": use day, week, month, year, pd, pw, pm, py or YYYY-MM-DDtoYYYY-MM-DD` }, raw, '');
    return;
  }

  const params = new URLSearchParams({
    q: query,
    count: String(options.limit || 10),
    country: 'us',
    search_lang: 'en',
    text_decorations: 'false'
  });

  if (freshness) {
    params.set('freshness', freshness);
  }

  try {
    const response = await fetch(
      `https://api.search.brave.com/res/v1/web/search?${params}`,
      {
        headers: {
          'Accept': 'application/json',
          'X-Subscription-Token': apiKey
        }
      }
    );

    if (!response.ok) {
      output({ available: false, error: `API error: ${response.status}` }, raw, '');
      return;
    }

    const data = await response.json();

    const results = (data.web?.results || []).map(item => ({
      title: item.title,
      url: item.url,
      description: item.description,
      age: item.age || null
    }));

    output({
      available: true,
      query,
      count: results.length,
      results
    }, raw, results.map(item => `${item.title}\n${item.url}\n${item.description}`).join('\n\n'));
  } catch (err) {
    // Network error, DNS failure, or JSON parse error from Brave API
    output({ available: false, error: err.message || 'web_search_failed' }, raw, '');
  }
}

/**
 * Render a text progress bar of the given width.
 * @param {number} percent - Completion percentage (0-100)
 * @param {number} width - Bar width in characters
 * @returns {string} Progress bar string like "████░░░░░░"
 */
function renderProgressBar(percent, width) {
  const filled = Math.round((percent / 100) * width);
  return '\u2588'.repeat(filled) + '\u2591'.repeat(width - filled);
}

/**
 * Render milestone progress as a table, progress bar, or JSON from disk phase data.
 * @param {string} cwd - Working directory path
 * @param {string} format - Output format: "table", "bar", or default JSON
 * @param {boolean} raw - If true, output raw rendered text instead of JSON
 * @returns {void}
 */
function cmdProgressRender(cwd, format, raw) {
  const phasesDir = phasesPath(cwd);
  const roadmapPath = planningPath(cwd, ROADMAP_FILE);
  const milestone = getMilestoneInfo(cwd);

  const phases = [];
  const verifiedPhases = []; // indexes into phases[] of phases with a verification file
  let totalPlans = 0;
  let totalSummaries = 0;

  try {
    const entries = fs.readdirSync(phasesDir, { withFileTypes: true });
    const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort((a, b) => comparePhaseNum(a, b));

    for (const dirName of dirs) {
      const dirMatch = dirName.match(/^(\d+(?:\.\d+)*)-?(.*)/);
      const phaseNum = dirMatch ? dirMatch[1] : dirName;
      const phaseName = dirMatch && dirMatch[2] ? dirMatch[2].replace(/-/g, ' ') : '';
      let phaseFiles;
      try {
        phaseFiles = fs.readdirSync(path.join(phasesDir, dirName));
      } catch {
        phases.push({ number: phaseNum, name: phaseName, plans: 0, summaries: 0, status: 'Error' });
        continue;
      }
      const planCount = phaseFiles.filter(filename => isPlanFile(filename)).length;
      const summaryCount = require('./utils.cjs').countSummarizedPlans(phaseFiles);

      totalPlans += planCount;
      totalSummaries += summaryCount;

      let status;
      if (planCount === 0) status = 'Pending';
      else if (summaryCount >= planCount) status = 'Complete';
      else if (summaryCount > 0) status = 'In Progress';
      else status = 'Planned';

      if (phaseFiles.some(isVerificationFile)) verifiedPhases.push(phases.length);
      phases.push({ number: phaseNum, name: phaseName, plans: planCount, summaries: summaryCount, status });
    }
  } catch {
    // Phases directory does not exist or is unreadable; return empty progress
  }

  // A verified phase whose covered files changed since the verified commit is
  // stale (market-ideas M27). Not for the bar or the health score: the statusline
  // calls the bar, which never shows it, and each check costs a git call.
  if (format !== 'bar' && format !== 'health') {
    for (const i of verifiedPhases) {
      const f = verificationFreshness(cwd, phases[i].number);
      if (f.error) continue;
      phases[i].verification = f.state;
      if (f.state === 'stale') phases[i].changed_since_verification = f.changed_since;
    }
  }

  const percent = totalPlans > 0 ? Math.min(100, Math.round((totalSummaries / totalPlans) * 100)) : 0;

  if (format === 'health') {
    renderHealthReport(cwd, { phasesDir, phases, totalPlans, totalSummaries, percent }, raw);
    return;
  }

  if (format === 'table') {
    // Render markdown table
    const progressBar = renderProgressBar(percent, 10);
    let rendered = `# ${milestone.version} ${milestone.name}\n\n`;
    rendered += `**Progress:** [${progressBar}] ${totalSummaries}/${totalPlans} plans (${percent}%)\n\n`;
    rendered += '| Phase | Name | Plans | Status |\n';
    rendered += '|-------|------|-------|--------|\n';
    for (const phase of phases) {
      rendered += `| ${phase.number} | ${phase.name} | ${phase.summaries}/${phase.plans} | ${phase.status}${phase.verification === 'stale' ? ' (verification stale)' : ''} |\n`;
    }
    output({ rendered }, raw, rendered);
  } else if (format === 'bar') {
    const progressBar = renderProgressBar(percent, 20);
    const text = `[${progressBar}] ${totalSummaries}/${totalPlans} plans (${percent}%)`;
    output({ bar: text, percent, completed: totalSummaries, total: totalPlans }, raw, text);
  } else {
    // JSON format
    output({
      contract: STATE_CONTRACT,
      milestone_version: milestone.version,
      milestone_name: milestone.name,
      phases,
      total_plans: totalPlans,
      total_summaries: totalSummaries,
      percent,
    }, raw);
  }
}

/**
 * Compute and output a composite health score from progress, context budget, and staleness.
 */
function renderHealthReport(cwd, { phasesDir, phases, totalPlans, totalSummaries, percent }, raw) {
  const stateContent = safeReadFile(planningPath(cwd, STATE_FILE));
  const roadmapContent = safeReadFile(planningPath(cwd, ROADMAP_FILE));
  const projectContent = safeReadFile(planningPath(cwd, PROJECT_FILE));

  const stateTokens = estimateTokens(stateContent);
  const roadmapTokens = estimateTokens(roadmapContent);
  const projectTokens = estimateTokens(projectContent);
  let planTokens = 0;

  let phaseDirEntries;
  try { phaseDirEntries = fs.readdirSync(phasesDir); } catch { phaseDirEntries = []; }

  for (const phase of phases) {
    // Normalize first — roadmap headings are unpadded ("Phase 1") while phase
    // directories are zero-padded ("01-foundation"), so the raw number never
    // matched. Same defect as focus.cjs collectWorkItems; see the note there.
    const normalizedNum = normalizePhaseName(phase.number);
    const match = phaseDirEntries.find(d => d.startsWith(normalizedNum + '-') || d === normalizedNum);
    if (!match) continue;
    const phaseDir = path.join(phasesDir, match);
    try {
      const files = fs.readdirSync(phaseDir);
      for (const f of files) {
        if (isPlanFile(f)) planTokens += estimateTokens(safeReadFile(path.join(phaseDir, f)));
      }
    } catch { /* skip */ }
  }

  const totalTokens = stateTokens + roadmapTokens + projectTokens + planTokens;
  const utilization = totalTokens / CONTEXT_WINDOW;

  const progressScore = percent;
  const contextScore = utilization >= CRITICAL_THRESHOLD ? 20 : utilization >= WARNING_THRESHOLD ? 60 : 100;
  const stalePhasesCount = phases.filter(p => p.status === 'Planned' && p.plans > 0 && p.summaries === 0).length;
  const stalenessScore = phases.length > 0 ? Math.max(0, 100 - (stalePhasesCount / phases.length) * 100) : 100;

  const composite = Math.round((progressScore + contextScore + stalenessScore) / 3);
  let grade;
  if (composite >= 80) grade = 'A';
  else if (composite >= 60) grade = 'B';
  else if (composite >= 40) grade = 'C';
  else grade = 'D';

  // Read error patterns count
  const patternsCount = readErrorPatterns(cwd).length;

  // Read session history count
  let sessionCount = 0;
  try {
    const sessionContent = fs.readFileSync(planningPath(cwd, SESSION_HISTORY_FILE), 'utf-8');
    sessionCount = (sessionContent.match(/^### Session — /gm) || []).length;
  } catch { /* file doesn't exist */ }

  const healthResult = {
    grade,
    composite,
    progress: { score: progressScore, completed: totalSummaries, total: totalPlans },
    context: { score: contextScore, utilization: Math.round(utilization * 1000) / 1000, tokens: totalTokens },
    staleness: { score: Math.round(stalenessScore), stalePlans: stalePhasesCount, totalPhases: phases.length },
    patterns_count: patternsCount,
    session_count: sessionCount,
  };

  if (raw) {
    const lines = [
      `Project Health: ${grade} (${composite}/100)`,
      ``,
      `Progress:  ${progressScore}%  (${totalSummaries}/${totalPlans} plans complete)`,
      `Context:   ${contextScore}/100  (${(utilization * 100).toFixed(1)}% utilization)`,
      `Staleness: ${Math.round(stalenessScore)}/100  (${stalePhasesCount} stale phases)`,
    ];
    output(healthResult, true, lines.join('\n'));
  } else {
    output(healthResult, false);
  }
}

/**
 * Move a todo from pending to completed, adding a completion timestamp.
 * Returns an error instead of exiting, so a caller that completes todos as one
 * step of a larger write (`focus close`) can report a failure and carry on.
 * @param {string} cwd - Working directory path
 * @param {string} filename - Filename of the todo in the pending directory
 * @returns {{completed: true, file: string, date: string}|{error: string}}
 */
function completeTodo(cwd, filename) {
  if (!filename) return { error: 'filename required for todo complete' };
  // A name only: `../x` would move and delete a file outside todos/pending/.
  if (filename === '.' || filename === '..' || /[\\/]/.test(filename)) return { error: `Not a todo file name: ${filename}` };

  const pendingDir = planningPath(cwd, 'todos', 'pending');
  const completedDir = planningPath(cwd, 'todos', 'completed');
  const sourcePath = path.join(pendingDir, filename);

  let content;
  try {
    content = fs.readFileSync(sourcePath, 'utf-8');
  } catch {
    return { error: `Todo not found: ${filename}` };
  }

  try {
    fs.mkdirSync(completedDir, { recursive: true });
  } catch (e) {
    return { error: `Failed to create completed directory: ${e.message}` };
  }

  const today = localDay();
  // /pan:todo-add writes YAML frontmatter; the date goes inside it. Prepending it
  // put `completed:` above the opening `---` and broke the block. A file with no
  // frontmatter keeps the old first-line form.
  const fm = content.match(/^---\r?\n/);
  content = fm
    ? fm[0] + `completed: ${today}` + fm[0].slice(3) + content.slice(fm[0].length)
    : `completed: ${today}\n` + content;

  try {
    fs.writeFileSync(path.join(completedDir, filename), content, 'utf-8');
  } catch (e) {
    return { error: `Failed to write completed todo: ${e.message}` };
  }
  try {
    fs.unlinkSync(sourcePath);
  } catch (e) {
    return { error: `Failed to remove pending todo: ${e.message}` };
  }
  return { completed: true, file: filename, date: today };
}

/**
 * `todo complete <file>`: completeTodo, exiting non-zero on an error.
 * @param {string} cwd - Working directory path
 * @param {string} filename - Filename of the todo in the pending directory
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdTodoComplete(cwd, filename, raw) {
  const r = completeTodo(cwd, filename);
  if (r.error) error(r.error);
  output(r, raw, 'completed');
}

/**
 * Scaffold a planning artifact file (context, uat, verification, or phase-dir).
 * @param {string} cwd - Working directory path
 * @param {string} type - Scaffold type: "context", "uat", "verification", or "phase-dir"
 * @param {Object} options - Options (phase, name)
 * @param {boolean} raw - If true, output raw path instead of JSON
 * @returns {void}
 */
function cmdScaffold(cwd, type, options, raw) {
  let uatEvidence = null;
  const { phase, name } = options;
  const padded = phase ? normalizePhaseName(phase) : '00';
  const today = localDay();

  // Find phase directory
  const phaseInfo = phase ? findPhaseInternal(cwd, phase) : null;
  const phaseDir = phaseInfo ? path.join(cwd, phaseInfo.directory) : null;

  if (phase && !phaseDir && type !== 'phase-dir') {
    error(`Phase ${phase} directory not found`);
  }

  // Every artifact type except phase-dir writes into a resolved phase directory.
  // Without --phase there is no directory to write to, so guard before the
  // switch — otherwise path.join(phaseDir, …) below crashes with a raw
  // TypeError instead of a usage error.
  if (!phaseDir && type !== 'phase-dir') {
    error(`--phase required for ${type} scaffold`);
  }

  let filePath, content;

  switch (type) {
    case 'context': {
      filePath = path.join(phaseDir, `${padded}${CONTEXT_SUFFIX}`);
      content = `---\nphase: "${padded}"\nname: "${name || phaseInfo?.phase_name || 'Unnamed'}"\ncreated: ${today}\n---\n\n# Phase ${phase}: ${name || phaseInfo?.phase_name || 'Unnamed'} -- Context\n\n## Decisions\n\n_Decisions will be captured during /pan:discuss-phase ${phase}_\n\n## Discretion Areas\n\n_Areas where the executor can use judgment_\n\n## Deferred Ideas\n\n_Ideas to consider later_\n`;
      break;
    }
    case 'uat': {
      filePath = path.join(phaseDir, `${padded}${UAT_SUFFIX}`);
      content = `---\nphase: "${padded}"\nname: "${name || phaseInfo?.phase_name || 'Unnamed'}"\ncreated: ${today}\nstatus: pending\n---\n\n# Phase ${phase}: ${name || phaseInfo?.phase_name || 'Unnamed'} -- User Acceptance Testing\n\n## Tests\n\n_One \`### N. <name>\` per user-observable truth, with \`expected:\` and \`result: [pending]\` (the walkthrough writes them; \`uat record\` fills the results)_\n\n## Gaps\n\n## Summary\n\n_Pending UAT_\n`;
      // R9a: browser evidence, when the setting is on and the record is valid and current,
      // turns into tests (judgment, failed, not checked) and a machine-checked list.
      {
        const BE = require('./browser-evidence.cjs');
        let cfg = {};
        try { cfg = JSON.parse(fs.readFileSync(planningPath(cwd, 'config.json'), 'utf8')); } catch { /* defaults */ }
        const head = execGit(cwd, ['rev-parse', 'HEAD']);
        const got = BE.readBrowserEvidence(phaseDir, padded, { head: head.exitCode === 0 ? head.stdout.trim() : null, settings: BE.browserEvidenceSettings(cfg) });
        uatEvidence = got.evidence ? { used: true } : { used: false, ignored: got.ignored, ...(got.errors ? { errors: got.errors } : {}) };
        if (got.evidence) {
          const u = BE.evidenceForUat(got.evidence);
          content = content.replace(/## Tests\n\n_One [^\n]*_\n/, () => `## Tests\n\n${u.testsBody ? `${u.testsBody}\n` : ''}`);
          if (u.checkedSection) content = content.replace('\n## Gaps\n', () => `\n${u.checkedSection}\n## Gaps\n`);
          uatEvidence = { used: true, tests: u.tests, machine_checked: u.checked };
        }
      }
      break;
    }
    case 'verification': {
      filePath = path.join(phaseDir, `${padded}${VERIFICATION_SUFFIX}`);
      content = `---\nphase: "${padded}"\nname: "${name || phaseInfo?.phase_name || 'Unnamed'}"\ncreated: ${today}\nstatus: pending\n---\n\n# Phase ${phase}: ${name || phaseInfo?.phase_name || 'Unnamed'} -- Verification\n\n## Goal-Backward Verification\n\n**Phase Goal:** [From roadmap.md]\n\n## Checks\n\n| # | Requirement | Status | Evidence |\n|---|------------|--------|----------|\n\n## Result\n\n_Pending verification_\n`;
      break;
    }
    case 'phase-dir': {
      if (!phase || !name) {
        error('phase and name required for phase-dir scaffold');
      }
      const slug = generateSlugInternal(name);
      const dirName = `${padded}-${slug}`;
      const phasesParent = planningPath(cwd, PHASES_DIR);
      try {
        fs.mkdirSync(phasesParent, { recursive: true });
        fs.mkdirSync(path.join(phasesParent, dirName), { recursive: true });
      } catch (e) {
        error(`Failed to create phase directory: ${e.message}`);
      }
      output({ created: true, directory: planningRel(PHASES_DIR, dirName) }, raw, planningRel(PHASES_DIR, dirName));
      return;
    }
    default:
      error(`Unknown scaffold type: ${type}. Available: context, uat, verification, phase-dir`);
  }

  const relPath = toPosix(path.relative(cwd, filePath));
  try {
    fs.writeFileSync(filePath, content, { encoding: 'utf-8', flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') {
      // No error key, exit 0: scaffolding is idempotent - the file the caller asked
      // for exists, which is the state it wanted. `created:false` reports only that
      // this call was not the one that made it.
      output({ created: false, reason: 'already_exists', path: relPath }, raw, 'exists');
      return;
    }
    error(`Failed to write scaffold: ${e.message}`);
  }
  output({ created: true, path: relPath, ...(uatEvidence ? { browser_evidence: uatEvidence } : {}) }, raw, relPath);
}

/**
 * Create a git rollback snapshot tag before execution.
 * @param {string} cwd - Working directory path
 * @param {string} phase - Phase identifier (e.g., "05" or "05.1")
 * @param {boolean} raw - If true, output raw tag name instead of JSON
 * @returns {void}
 */
function cmdRollbackSnapshot(cwd, phase, raw) {
  if (!phase) {
    error('phase required for rollback-snapshot');
  }

  // Sanitize phase for tag name (replace dots with dashes)
  const sanitizedPhase = String(phase).replace(/\./g, '-');
  const now = new Date();
  const timestamp = now.toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  let tagName = `pan-rollback-${sanitizedPhase}-${timestamp}`;

  // Get current HEAD hash
  const headResult = execGit(cwd, ['rev-parse', '--short', 'HEAD']);
  if (headResult.exitCode !== 0) {
    const result = { tag: null, hash: null, phase, warning: 'Not a git repository or no commits' };
    output(result, raw, '');
    return;
  }
  const hash = headResult.stdout;

  // Create tag. tag.gpgsign=true in user config turns plain `git tag` into a
  // sign-or-fail operation ("fatal: no tag message?") in non-interactive runs —
  // PAN snapshot tags are automation markers, so signing is explicitly disabled.
  let tagResult = execGit(cwd, ['-c', 'tag.gpgsign=false', 'tag', tagName]);
  if (tagResult.exitCode !== 0) {
    // Tag might already exist — try with suffix
    tagName = tagName + '-1';
    tagResult = execGit(cwd, ['-c', 'tag.gpgsign=false', 'tag', tagName]);
    if (tagResult.exitCode !== 0) {
      const result = { tag: null, hash, phase, warning: 'Failed to create tag: ' + tagResult.stderr };
      output(result, raw, '');
      return;
    }
  }

  const result = { tag: tagName, hash, phase };
  output(result, raw, tagName);
}

/**
 * Check if all modified files are markdown (.md) — used to skip test verification.
 * @param {string[]} files - List of file paths
 * @returns {boolean} true if ALL files are .md (or list is empty)
 */
function shouldSkipTests(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return true;
  }
  return files.every(f => /\.md$/i.test(f));
}

// ─── version (market-ideas M29) ──────────────────────────────────────────────
// The version of the PAN core that is running, where it lives, and, with --check,
// the update state the SessionStart update check last recorded. Reads only local
// files: the check itself (`npm view`, up to 10 s) stays in the hook's background
// child, so `version --check` never waits on the network and never throws offline.

// Where each install directory's update-check hook writes its cache: the hook's
// `join(homeDir, '.claude', 'cache')` is rewritten to the runtime's GLOBAL config dir
// (getConfigDirFromHome(runtime, true) in the installer).
const UPDATE_CACHE_HOME_DIR = {
  '.claude': ['.claude'], '.codex': ['.codex'], '.gemini': ['.gemini'],
  '.opencode': ['.config', 'opencode'], opencode: ['.config', 'opencode'],
  '.github': ['.copilot'], '.copilot': ['.copilot'],
  '.pi': ['.pi', 'agent'], agent: ['.pi', 'agent'],
};

/** The running core's version, its directory, and the install directory holding it. */
function panVersionInfo(coreDir = path.resolve(__dirname, '..', '..')) {
  let version = null;
  // VERSION is written by the installer; a source checkout has the package.json instead.
  try { version = fs.readFileSync(path.join(coreDir, 'VERSION'), 'utf8').trim() || null; } catch { /* not an install */ }
  if (!version) {
    try { version = JSON.parse(fs.readFileSync(path.join(coreDir, '..', 'package.json'), 'utf8')).version || null; } catch { /* neither */ }
  }
  return { version, core: toPosix(coreDir), install_dir: path.basename(path.dirname(coreDir)) };
}

/** The update-check cache for this install's runtime, else the newest one any runtime wrote. */
function readUpdateCache(homeDir, installDir) {
  const read = (segments) => {
    const file = path.join(homeDir, ...segments, 'cache', 'pan-update-check.json');
    try { return { file: toPosix(file), data: JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { return null; }
  };
  const own = UPDATE_CACHE_HOME_DIR[installDir] ? read(UPDATE_CACHE_HOME_DIR[installDir]) : null;
  if (own) return own;
  const seen = new Set();
  const all = [];
  for (const segs of Object.values(UPDATE_CACHE_HOME_DIR)) {
    const key = segs.join('/');
    if (seen.has(key)) continue;
    seen.add(key);
    const c = read(segs);
    if (c) all.push(c);
  }
  all.sort((a, b) => (Number(b.data.checked) || 0) - (Number(a.data.checked) || 0));
  return all[0] || null;
}

/**
 * The update state from a cache record: `unchecked` (no check has run), `offline`
 * (the last check could not reach npm), `available`, `current`, or `ahead` (this
 * core is newer than npm's latest, e.g. a prerelease or a source checkout).
 */
function updateState(version, cache) {
  if (!cache) return { state: 'unchecked', latest: null, checked_at: null, cache: null };
  const checkedAt = Number(cache.data.checked) ? new Date(Number(cache.data.checked) * 1000).toISOString() : null;
  const latest = cache.data.latest && cache.data.latest !== 'unknown' ? String(cache.data.latest) : null;
  if (!latest) return { state: 'offline', latest: null, checked_at: checkedAt, cache: cache.file };
  const { compareVersions } = require('./hygiene.cjs');
  const cmp = version ? compareVersions(version, latest) : -1;
  return { state: cmp < 0 ? 'available' : cmp > 0 ? 'ahead' : 'current', latest, checked_at: checkedAt, cache: cache.file };
}

function cmdVersion(_cwd, opts, raw) {
  const info = panVersionInfo();
  const result = { version: info.version, core: info.core, install_dir: info.install_dir, node: process.version };
  if (opts.check) result.update = updateState(info.version, readUpdateCache(require('os').homedir(), info.install_dir));
  const text = opts.check
    ? `${info.version || 'unknown'} (${result.update.state}${result.update.latest ? `, npm latest ${result.update.latest}` : ''})`
    : String(info.version || 'unknown');
  output(result, raw, text);
}

// ---- Error patterns, session history, learnings — extracted to commands-learnings.cjs (re-exported below)

module.exports = {
  cmdVersion,
  panVersionInfo,
  readUpdateCache,
  updateState,
  cmdGenerateSlug,
  cmdCurrentTimestamp,
  cmdListTodos,
  cmdVerifyPathExists,
  cmdHistoryDigest,
  cmdResolveModel,
  cmdEstimateCost,
  cmdCommit,
  cmdSummaryExtract,
  summaryOneLiner,
  cmdWebsearch,
  braveFreshness,
  cmdProgressRender,
  cmdTodoComplete,
  completeTodo,
  commitPlanning,
  cmdScaffold,
  cmdRollbackSnapshot,
  shouldSkipTests,
  readErrorPatterns,
  appendErrorPattern,
  appendSessionSummary,
  cmdLearningsExtract,
  cmdLearningsList,
  cmdLearningsPrune,
  runCommitSafetyChecks,
  VALID_COMMIT_TYPES,
};

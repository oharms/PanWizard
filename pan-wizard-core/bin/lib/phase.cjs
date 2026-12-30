/**
 * Phase — Phase CRUD, query, and lifecycle operations
 */

const fs = require('fs');
const path = require('path');
const { escapeRegex, normalizePhaseName, comparePhaseNum, findPhaseInternal, getArchivedPhaseDirs, generateSlugInternal, phaseSlug, loadConfig, output, error, toPosix, isGitRepo, isGitIgnored, execGit } = require('./core.cjs');
const { extractFrontmatter } = require('./frontmatter.cjs');
const { writeStateMd, readStateSafe } = require('./state.cjs');
const { enumerateRoadmapPhases, roadmapRequirementIds, insertProgressTableRow } = require('./roadmap.cjs');
const { PHASES_DIR, ROADMAP_FILE, REQUIREMENTS_FILE, STATE_FILE, isPlanFile, isSummaryFile, getPlanId, getSummaryId, PHASE_DIR_RE, ARCHIVE_DIR_RE } = require('./constants.cjs');
const { planningPath, phasesPath, filterPlanFiles, filterSummaryFiles, parsePhaseDir, fileAccessible, planningRel } = require('./utils.cjs');
// Phase removal lives in phase-remove.cjs; re-exported below so consumers of
// phase.cjs are unaffected by the decomposition.
const { removePhaseFromDisk, renumberDecimalPhases, renumberIntegerPhases, updateRoadmapAfterRemoval, cmdPhaseRemove, adjustStatePhaseCount } = require('./phase-remove.cjs');

/**
 * List phase directories or files within phases, with optional type and archive filtering.
 * @param {string} cwd - Working directory path
 * @param {Object} options - Filter options (type, phase, includeArchived)
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdPhasesList(cwd, options, raw) {
  const phasesDir = phasesPath(cwd);
  const { type, phase, includeArchived } = options;

  let entries;
  try {
    entries = fs.readdirSync(phasesDir, { withFileTypes: true });
  } catch {
    if (phase) {
      output({ files: [], count: 0, phase_dir: null, error: 'Phase not found' }, raw, '');
    } else if (type) {
      output({ files: [], count: 0 }, raw, '');
    } else {
      output({ directories: [], count: 0 }, raw, '');
    }
    return;
  }

  try {
    // Get all phase directories
    let dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);

    // Include archived phases if requested. Archived entries are DECORATED
    // display strings ("<name> [<milestone>]") that do not exist under
    // phasesDir — their real location is getArchivedPhaseDirs()'s fullPath
    // (under .planning/milestones/). M24: track that real path so a later
    // --type read opens the archive dir instead of crashing with ENOENT on the
    // decorated name joined to phasesDir.
    const archivedPaths = new Map();
    if (includeArchived) {
      const archived = getArchivedPhaseDirs(cwd);
      for (const arch of archived) {
        const decorated = `${arch.name} [${arch.milestone}]`;
        dirs.push(decorated);
        archivedPaths.set(decorated, arch.fullPath);
      }
    }

    // Sort numerically (handles integers, decimals, letter-suffix, hybrids)
    dirs.sort((left, right) => comparePhaseNum(left, right));

    // If filtering by phase number
    if (phase) {
      const normalized = normalizePhaseName(phase);
      const match = dirs.find(dir => dir === normalized || dir.startsWith(normalized + '-'));
      if (!match) {
        output({ files: [], count: 0, phase_dir: null, error: 'Phase not found' }, raw, '');
        return;
      }
      dirs = [match];
    }

    // If listing files of a specific type
    if (type) {
      const files = [];
      for (const dir of dirs) {
        const dirPath = archivedPaths.get(dir) || path.join(phasesDir, dir);
        const dirFiles = fs.readdirSync(dirPath);

        let filtered;
        if (type === 'plans') {
          filtered = dirFiles.filter(isPlanFile);
        } else if (type === 'summaries') {
          filtered = dirFiles.filter(isSummaryFile);
        } else {
          error(`Unknown type: ${type}. Expected 'plans' or 'summaries'`);
        }

        files.push(...filtered.sort());
      }

      const result = {
        files,
        count: files.length,
        phase_dir: phase ? dirs[0].replace(/^\d+(?:\.\d+)*-?/, '') : null,
      };
      output(result, raw, files.join('\n'));
      return;
    }

    // Default: list directories
    output({ directories: dirs, count: dirs.length }, raw, dirs.join('\n'));
  } catch (err) {
    error('Failed to list phases: ' + err.message);
  }
}

/**
 * Calculate the next available decimal phase number for inserting after a base phase.
 * @param {string} cwd - Working directory path
 * @param {string} basePhase - Base phase number to derive decimal from (e.g., "06")
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdPhaseNextDecimal(cwd, basePhase, raw) {
  const phasesDir = phasesPath(cwd);
  const normalized = normalizePhaseName(basePhase);

  let nextDecEntries;
  try {
    nextDecEntries = fs.readdirSync(phasesDir, { withFileTypes: true });
  } catch {
    output(
      {
        found: false,
        base_phase: normalized,
        next: `${normalized}.1`,
        existing: [],
      },
      raw,
      `${normalized}.1`
    );
    return;
  }

  try {
    const dirs = nextDecEntries.filter(entry => entry.isDirectory()).map(entry => entry.name);

    // Check if base phase exists
    const baseExists = dirs.some(dir => dir.startsWith(normalized + '-') || dir === normalized);

    // Find existing decimal phases for this base
    const decimalPattern = new RegExp(`^${escapeRegex(normalized)}\\.(\\d+)`);
    const existingDecimals = [];

    for (const dir of dirs) {
      const match = dir.match(decimalPattern);
      if (match) {
        existingDecimals.push(`${normalized}.${match[1]}`);
      }
    }

    // Sort numerically
    existingDecimals.sort((left, right) => comparePhaseNum(left, right));

    // The same number `phase insert` would give (PAN-23): after a decimal such as 29.4,
    // the next sibling (29.5) unless taken; it used to nest under its argument (29.4.1).
    let roadmap = '';
    try { roadmap = fs.readFileSync(path.join(planningPath(cwd), ROADMAP_FILE), 'utf-8'); } catch { /* no roadmap yet */ }
    const { number: nextDecimal, nested } = nextInsertNumber(roadmap, phasesDir, normalized);

    output(
      {
        found: baseExists,
        base_phase: normalized,
        next: nextDecimal,
        nested,
        existing: existingDecimals,
      },
      raw,
      nextDecimal
    );
  } catch (err) {
    error('Failed to calculate next decimal phase: ' + err.message);
  }
}

/**
 * Find a phase directory by number and return its metadata, plans, and summaries.
 * @param {string} cwd - Working directory path
 * @param {string} phase - Phase number or identifier to find
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdFindPhase(cwd, phase, raw) {
  if (!phase) {
    error('phase identifier required');
  }

  const phasesDir = phasesPath(cwd);
  const normalized = normalizePhaseName(phase);

  const notFound = { found: false, directory: null, phase_number: null, phase_name: null, plans: [], summaries: [] };

  try {
    const entries = fs.readdirSync(phasesDir, { withFileTypes: true });
    const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort((left, right) => comparePhaseNum(left, right));

    const match = dirs.find(dir => dir === normalized || dir.startsWith(normalized + '-'));
    if (!match) {
      output(notFound, raw, '');
      return;
    }

    // Parse phase number and name from directory name (e.g. "01-setup-auth")
    const dirMatch = match.match(PHASE_DIR_RE);
    const phaseNumber = dirMatch ? dirMatch[1] : normalized;
    const phaseName = dirMatch && dirMatch[2] ? dirMatch[2] : null;

    const phaseDir = path.join(phasesDir, match);
    const phaseFiles = fs.readdirSync(phaseDir);
    const plans = filterPlanFiles(phaseFiles);
    const summaries = filterSummaryFiles(phaseFiles);
    // The plans with no summary of their own (PAN-02): the workflows route on this rather than
    // on file counts, so an orphan summary (a research summary) finishes nothing.
    const summarized = new Set(summaries.map((f) => getSummaryId(f).toLowerCase()));
    const incomplete_plans = plans.filter((f) => !summarized.has(getPlanId(f).toLowerCase()));

    const result = {
      found: true,
      directory: planningRel(PHASES_DIR, match),
      phase_number: phaseNumber,
      phase_name: phaseName,
      plans,
      summaries,
      incomplete_plans,
    };

    output(result, raw, result.directory);
  } catch {
    // Phase directory does not exist or is unreadable
    output(notFound, raw, '');
  }
}

/**
 * Build an index of all plans in a phase with wave grouping, frontmatter, and completion status.
 * @param {string} cwd - Working directory path
 * @param {string} phase - Phase number to index
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdPhasePlanIndex(cwd, phase, raw, opts = {}) {
  if (!phase) {
    error('phase required for phase-plan-index');
  }

  const phasesDir = phasesPath(cwd);
  const normalized = normalizePhaseName(phase);

  // Find phase directory
  let phaseDir = null;
  let phaseDirName = null;
  try {
    const entries = fs.readdirSync(phasesDir, { withFileTypes: true });
    const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort((left, right) => comparePhaseNum(left, right));
    const match = dirs.find(dir => dir === normalized || dir.startsWith(normalized + '-'));
    if (match) {
      phaseDir = path.join(phasesDir, match);
      phaseDirName = match;
    }
  } catch {
    // Phases directory does not exist or is unreadable
  }

  if (!phaseDir) {
    output({ phase: normalized, error: 'Phase not found', plans: [], waves: {}, incomplete: [], has_checkpoints: false }, raw);
    return;
  }

  // Get all files in phase directory
  let phaseFiles;
  try {
    phaseFiles = fs.readdirSync(phaseDir);
  } catch (e) {
    output({ phase: normalized, error: 'Cannot read phase directory: ' + e.message, plans: [], waves: {}, incomplete: [], has_checkpoints: false }, raw);
    return;
  }
  const planFiles = filterPlanFiles(phaseFiles);
  const summaryFiles = filterSummaryFiles(phaseFiles);

  const { plans, waves, subWaves, incomplete, hasCheckpoints } = buildPlanIndex(phaseDir, planFiles, summaryFiles);

  const result = { phase: normalized, plans, waves, sub_waves: subWaves, incomplete, has_checkpoints: hasCheckpoints };
  // `--failed <ids>` (market-ideas M28): the plans that must not run after those
  // failed, because a dependency, direct or transitive, is among them.
  if (opts.failed) {
    const failed = String(opts.failed).split(',').map((s) => s.trim()).filter(Boolean);
    result.failed = failed;
    result.blocked = blockedPlans(plans, failed);
  }
  output(result, raw);
}

/** Whether a `depends_on` entry names this plan: its full id ("03-02") or its plan number ("02", "2"). */
function dependencyNames(dep, planId) {
  const d = String(dep).trim();
  if (d === planId) return true;
  const own = planId.split('-').pop();
  const strip = (s) => s.replace(/^0+(?=\d)/, '');
  return /^\d+$/.test(d) && /^\d+$/.test(own) && strip(d) === strip(own);
}

/**
 * The plans that must not run because a plan they depend on failed (market-ideas
 * M28). Transitive: a plan waiting on a blocked plan is blocked too. Plans that
 * already have a summary are done and never blocked.
 * @param {Array<{id: string, depends_on: string[], has_summary: boolean}>} plans
 * @param {string[]} failedIds
 * @returns {Array<{id: string, blocked_by: string[]}>} in plan order; blocked_by names the failed plans
 */
function blockedPlans(plans, failedIds) {
  const failed = new Set(failedIds);
  const blockedBy = new Map(); // plan id → Set of failed ids behind it
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of plans) {
      if (p.has_summary || failed.has(p.id)) continue;
      const roots = blockedBy.get(p.id) || new Set();
      const before = roots.size;
      for (const dep of p.depends_on || []) {
        for (const f of failed) if (dependencyNames(dep, f)) roots.add(f);
        for (const [b, bRoots] of blockedBy) if (dependencyNames(dep, b)) for (const r of bRoots) roots.add(r);
      }
      if (roots.size > before) { blockedBy.set(p.id, roots); changed = true; }
    }
  }
  return plans.filter((p) => blockedBy.has(p.id)).map((p) => ({ id: p.id, blocked_by: [...blockedBy.get(p.id)].sort() }));
}

/**
 * Build a plan index from plan and summary file lists within a phase directory.
 * Reads each plan file, extracts frontmatter, and builds plan detail objects.
 * @param {string} phaseDir - Absolute path to the phase directory
 * @param {string[]} planFiles - List of plan filenames
 * @param {string[]} summaryFiles - List of summary filenames
 * @returns {{plans: Array, waves: Object, incomplete: string[], hasCheckpoints: boolean}}
 */
/**
 * Split one wave's plans into sub-waves so no two plans in a sub-wave modify the same
 * file (program A3). Greedy, in plan order: each plan joins the first sub-wave it does
 * not overlap. A plan that declares no files may touch anything, so it runs alone.
 * @param {Array<{id: string, files_modified?: string[]}>} plans
 * @returns {string[][]} plan ids per sub-wave
 */
function partitionWave(plans) {
  const subs = [];
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '');
  for (const p of plans) {
    const files = (p.files_modified || []).map(norm);
    const solo = files.length === 0;
    let placed = false;
    if (!solo) {
      for (const sub of subs) {
        if (sub.solo) continue;
        if (files.some((x) => sub.files.has(x))) continue;
        sub.ids.push(p.id);
        for (const x of files) sub.files.add(x);
        placed = true;
        break;
      }
    }
    if (!placed) subs.push({ ids: [p.id], files: new Set(files), solo });
  }
  return subs.map((x) => x.ids);
}

function buildPlanIndex(phaseDir, planFiles, summaryFiles) {
  const completedPlanIds = new Set(
    summaryFiles.map(summaryFile => getSummaryId(summaryFile).toLowerCase())
  );

  const plans = [];
  const waves = {};
  const incomplete = [];
  let hasCheckpoints = false;

  for (const planFile of planFiles) {
    const planId = getPlanId(planFile);
    const planFilePath = path.join(phaseDir, planFile);
    let content, frontmatter;
    try {
      content = fs.readFileSync(planFilePath, 'utf-8');
      frontmatter = extractFrontmatter(content);
    } catch { continue; }

    // Count tasks: XML <task> tags (current format) or legacy ## Task N headings
    const taskCount = require('./utils.cjs').countPlanTasks(content);
    const wave = parseInt(frontmatter.wave, 10) || 1;

    let autonomous = true;
    if (frontmatter.autonomous !== undefined) {
      autonomous = frontmatter.autonomous === 'true' || frontmatter.autonomous === true;
    }
    if (!autonomous) hasCheckpoints = true;

    // files_modified supports both underscore (YAML standard) and hyphen (legacy) key
    const rawFiles = frontmatter.files_modified || frontmatter['files-modified'];
    let filesModified = [];
    if (rawFiles) {
      filesModified = Array.isArray(rawFiles) ? rawFiles : [rawFiles];
    }

    // Objective: prefer frontmatter field, fall back to <objective> XML body tag
    let objective = frontmatter.objective || null;
    if (!objective) {
      const objMatch = content.match(/<objective>\s*([\s\S]*?)\s*<\/objective>/i);
      if (objMatch) objective = objMatch[1].split('\n')[0].trim();
    }

    const hasSummary = completedPlanIds.has(planId.toLowerCase());
    if (!hasSummary) incomplete.push(planId);

    const rawDeps = frontmatter.depends_on || frontmatter['depends-on'];
    const dependsOn = (Array.isArray(rawDeps) ? rawDeps : (rawDeps ? [rawDeps] : [])).map(String).filter((d) => d.trim());

    plans.push({
      id: planId, wave, autonomous,
      objective,
      files_modified: filesModified,
      depends_on: dependsOn,
      task_count: taskCount,
      has_summary: hasSummary,
    });

    const waveKey = String(wave);
    if (!waves[waveKey]) waves[waveKey] = [];
    waves[waveKey].push(planId);
  }

  // A3: within a wave, plans that share a file run in different sub-waves.
  const subWaves = {};
  for (const [w, ids] of Object.entries(waves)) {
    subWaves[w] = partitionWave(ids.map((id) => plans.find((p) => p.id === id)));
    subWaves[w].forEach((sub, i) => { for (const id of sub) plans.find((p) => p.id === id).sub_wave = i; });
  }

  return { plans, waves, subWaves, incomplete, hasCheckpoints };
}

/**
 * Add a `- [ ] **Phase N: name**` entry to the roadmap's checklist, after the last
 * existing entry.
 *
 * Returns the content unchanged when the roadmap has no checklist at all — some
 * roadmaps only carry detail sections, and inventing a list there would be a bigger
 * surprise than omitting one entry. Format matches templates/roadmap.md exactly, so
 * the entry is picked up by the same parsers that read the template's own output.
 *
 * @param {string} content - Full roadmap.md content
 * @param {string|number} phaseNum - Phase number as it should appear
 * @param {string} name - Phase name/description
 * @returns {string} Updated content
 */
function appendPhaseChecklistEntry(content, phaseNum, name) {
  const lines = content.split('\n');
  const isChecklistLine = (l) => /^\s*- \[[ x]\]\s*(?:\*\*)?Phase\s+\d/i.test(l);
  let lastIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (isChecklistLine(lines[i])) lastIdx = i;
  }
  if (lastIdx === -1) return content; // no checklist to extend
  lines.splice(lastIdx + 1, 0, `- [ ] **Phase ${phaseNum}: ${name}**`);
  return lines.join('\n');
}

/**
 * Add an inserted phase's "## Phases" checklist entry after its base phase's entry and
 * that phase's existing decimals, so the list stays in numeric order (appending put 3.1
 * after Phase 4; found by H7's property test). Falls back to appending when the base
 * phase has no checklist entry.
 *
 * @param {string} content - Full roadmap.md content
 * @param {string} basePhase - The integer phase inserted after, without leading zeros
 * @param {string} phaseNum - The inserted phase's number as it should appear
 * @param {string} name - Phase name/description
 * @returns {string} Updated content
 */
function insertPhaseChecklistEntry(content, basePhase, phaseNum, name) {
  const lines = content.split('\n');
  const own = new RegExp(`^\\s*- \\[[ x]\\]\\s*(?:\\*\\*)?Phase\\s+0*${escapeRegex(basePhase)}(?:\\.\\d+)*:`, 'i');
  let lastIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (own.test(lines[i])) lastIdx = i;
  }
  if (lastIdx === -1) return appendPhaseChecklistEntry(content, phaseNum, name);
  lines.splice(lastIdx + 1, 0, `- [ ] **Phase ${phaseNum}: ${name}**`);
  return lines.join('\n');
}

/**
 * The decimal numbers used one level under `parent` (29 → [1, 2, 4] for 29.1, 29.2,
 * 29.4.3), from both the phase directories and the roadmap's phase headings.
 * @param {string} content - Full roadmap.md content
 * @param {string} phasesDir - Absolute path of .planning/phases
 * @param {string} parent - The parent phase number, padded or not
 * @returns {number[]}
 */
function childPhaseNumbers(content, phasesDir, parent) {
  const base = escapeRegex(String(parent).replace(/^0+(?=\d)/, ''));
  const found = new Set();
  try {
    const dirRe = new RegExp(`^0*${base}\\.(\\d+)(?=[.-]|$)`, 'i');
    for (const entry of fs.readdirSync(phasesDir, { withFileTypes: true })) {
      const m = entry.isDirectory() && entry.name.match(dirRe);
      if (m) found.add(parseInt(m[1], 10));
    }
  } catch {
    // no phases directory yet
  }
  const headRe = new RegExp(`^#{2,4}\\s*Phase\\s+0*${base}\\.(\\d+)(?=[.:\\s]|$)`, 'gim');
  for (const m of String(content).matchAll(headRe)) found.add(parseInt(m[1], 10));
  return [...found];
}

/**
 * The number a phase inserted after `after` gets (PAN-23), shared by `phase insert` and
 * `phase next-decimal`. After an integer phase N: N.(highest child + 1). After a decimal
 * such as 29.4: the next sibling, 29.5, when no phase has that number; else it nests
 * (29.4.1, `nested: true`). Numbers come from the phase directories and the roadmap headings.
 * @param {string} content - roadmap.md content ('' when there is none)
 * @param {string} phasesDir
 * @param {string} after - the normalized after-phase
 * @returns {{number: string, nested: boolean}}
 */
function nextInsertNumber(content, phasesDir, after) {
  const segments = after.split('.');
  const childOf = (base) => {
    const children = childPhaseNumbers(content, phasesDir, base);
    return `${base}.${children.length ? Math.max(...children) + 1 : 1}`;
  };
  if (segments.length === 1) return { number: childOf(after), nested: false };
  const parent = segments.slice(0, -1).join('.');
  const nextSibling = parseInt(segments[segments.length - 1], 10) + 1;
  if (!childPhaseNumbers(content, phasesDir, parent).includes(nextSibling)) return { number: `${parent}.${nextSibling}`, nested: false };
  return { number: childOf(after), nested: true };
}

/**
 * The highest phase number among the roadmap's phase headings, unpadded (5.2 when 5
 * and 5.2 exist), or null when there is none.
 * @param {string} content - Full roadmap.md content
 * @returns {string|null}
 */
function lastRoadmapPhase(content) {
  const nums = [...String(content).matchAll(/^#{2,4}\s*Phase\s+(\d+[A-Z]?(?:\.\d+)*)[:\s]/gim)]
    .map((m) => m[1].replace(/^0+(?=\d)/, ''));
  if (nums.length === 0) return null;
  return nums.sort(comparePhaseNum)[nums.length - 1];
}

/**
 * Append a new phase to the end of the roadmap and create its directory. Returns the
 * result or `{error, reason}`; cmdPhaseAdd is the CLI wrapper and `design handoff`
 * adds a designed phase through it.
 * @param {string} cwd - Working directory path
 * @param {string} description - Human-readable phase description
 * @param {{goal?: string, design?: string}} [opts] - the Goal line (else "[To be planned]"),
 *   and a design spec to name under it (`**Design:** <path>`)
 * @returns {Object}
 */
function phaseAdd(cwd, description, opts = {}) {
  if (!description) return { error: 'description_required', reason: 'description required for phase add' };

  const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);
  let content;
  try {
    content = fs.readFileSync(roadmapPath, 'utf-8');
  } catch {
    return { error: 'roadmap_not_found', reason: 'roadmap.md not found' };
  }
  const slug = phaseSlug(description);

  // Find highest integer phase number
  const phasePattern = /#{2,4}\s*Phase\s+(\d+)[A-Z]?(?:\.\d+)*:/gi;
  let maxPhase = 0;
  let phaseMatch;
  while ((phaseMatch = phasePattern.exec(content)) !== null) {
    const num = parseInt(phaseMatch[1], 10);
    if (num > maxPhase) maxPhase = num;
  }

  const newPhaseNum = maxPhase + 1;
  const paddedNum = String(newPhaseNum).padStart(2, '0');
  const dirName = `${paddedNum}-${slug}`;
  const dirPath = path.join(phasesPath(cwd), dirName);

  // No placeholder file: the phase's context and plans fill the directory, and the
  // `.gitkeep` left in every phase was noise in later commits (PAN-14).
  try {
    fs.mkdirSync(dirPath, { recursive: true });
  } catch (e) {
    return { error: 'mkdir_failed', reason: `Failed to create phase directory: ${e.message}` };
  }

  // Build phase entry. It depends on the phase immediately before it in roadmap
  // order — a decimal included (5.2 after 5) — not the bare highest integer.
  const lastPhase = lastRoadmapPhase(content);
  const oneLine = (t) => String(t).replace(/\r?\n+/g, ' ').trim();
  const goal = opts.goal ? oneLine(opts.goal) : '[To be planned]';
  const design = opts.design ? `**Design:** ${oneLine(opts.design)}\n` : '';
  const phaseEntry = `\n### Phase ${newPhaseNum}: ${description}\n\n**Goal:** ${goal}\n${design}**Requirements**: TBD\n**Depends on:** Phase ${lastPhase || maxPhase}\n**Plans:** 0 plans\n\nPlans:\n- [ ] TBD (run /pan:plan-phase ${newPhaseNum} to break down)\n`;

  // Find insertion point: before last "---" or at end
  let updatedContent;
  const lastSeparator = content.lastIndexOf('\n---');
  if (lastSeparator > 0) {
    updatedContent = content.slice(0, lastSeparator) + phaseEntry + content.slice(lastSeparator);
  } else {
    updatedContent = content + phaseEntry;
  }

  // Also add the checklist entry. Only the detail section was written before, so a
  // phase created by `phase add` was permanently absent from the roadmap's "## Phases"
  // list — the surface users read, and the one preview/progress consumers parse. Worse,
  // `phase complete` then reported roadmap_updated:true having changed nothing, because
  // it ticks a checklist line that was never there.
  updatedContent = appendPhaseChecklistEntry(updatedContent, newPhaseNum, description);
  // And its Progress-table row, so `roadmap update-plan-progress` has one to update (PAN-05).
  updatedContent = insertProgressTableRow(updatedContent, lastPhase, String(newPhaseNum), description).content;

  try {
    fs.writeFileSync(roadmapPath, updatedContent, 'utf-8');
  } catch (e) {
    return { error: 'write_failed', reason: `Failed to write roadmap.md: ${e.message}` };
  }
  adjustStatePhaseCount(cwd, 1);

  return {
    phase_number: newPhaseNum,
    padded: paddedNum,
    name: description,
    slug,
    directory: planningRel(PHASES_DIR, dirName),
  };
}

/**
 * `phase add <description>`: phaseAdd, exiting non-zero on an error.
 * @param {string} cwd - Working directory path
 * @param {string} description - Human-readable phase description
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdPhaseAdd(cwd, description, raw) {
  const r = phaseAdd(cwd, description);
  if (r.error) error(r.reason);
  output(r, raw, r.padded);
}

/**
 * Insert a decimal phase after an existing phase (e.g., 06.1) and update the roadmap.
 * @param {string} cwd - Working directory path
 * @param {string} afterPhase - Phase number to insert after
 * @param {string} description - Human-readable phase description
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdPhaseInsert(cwd, afterPhase, description, raw) {
  if (!afterPhase || !description) {
    error('after-phase and description required for phase insert');
  }

  const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);
  let content;
  try {
    content = fs.readFileSync(roadmapPath, 'utf-8');
  } catch {
    error('roadmap.md not found');
  }
  const slug = phaseSlug(description);

  // Normalize input then strip leading zeros for flexible matching
  const normalizedAfter = normalizePhaseName(afterPhase);
  const unpadded = normalizedAfter.replace(/^0+/, '');
  const afterPhaseEscaped = escapeRegex(unpadded);
  const targetPattern = new RegExp(`#{2,4}\\s*Phase\\s+0*${afterPhaseEscaped}:`, 'i');
  if (!targetPattern.test(content)) {
    error(`Phase ${afterPhase} not found in roadmap.md`);
  }

  // The new phase's number (PAN-23). After an integer phase N: N.(highest child + 1).
  // After a decimal such as 29.4: the next sibling, 29.5, when no phase has that
  // number; only when 29.5 is taken does it nest (29.4.1, reported as `nested`).
  // Before, the whole decimal was the base, so every decimal insert nested. Numbers
  // are taken from the phase directories AND the roadmap's headings, so a decimal
  // the roadmap names but no directory holds yet is never handed out twice.
  const phasesDir = phasesPath(cwd);
  const { number: decimalPhase, nested } = nextInsertNumber(content, phasesDir, normalizedAfter);
  const dirName = `${decimalPhase}-${slug}`;
  const dirPath = path.join(phasesDir, dirName);

  // No placeholder `.gitkeep` (PAN-14) — see phaseAdd.
  try {
    fs.mkdirSync(dirPath, { recursive: true });
  } catch (e) {
    error(`Failed to create phase directory: ${e.message}`);
  }

  // Insert after the target phase section
  const headerPattern = new RegExp(`(#{2,4}\\s*Phase\\s+0*${afterPhaseEscaped}:[^\\n]*\\n)`, 'i'); // afterPhaseEscaped already run through escapeRegex above
  const headerMatch = content.match(headerPattern);
  if (!headerMatch) {
    error(`Could not find Phase ${afterPhase} header`);
  }

  const headerIdx = content.indexOf(headerMatch[0]);
  const bodyStart = headerIdx + headerMatch[0].length;
  const afterHeader = content.slice(bodyStart);
  // The new section goes before the next phase that is not one of this phase's decimals:
  // after 06.1 and 06.2, not straight after Phase 6, or the roadmap (and `roadmap analyze`,
  // which lists phases in roadmap order) would read 6, 6.3, 6.2, 6.1 (found by H7's
  // property test).
  const ownDecimal = new RegExp(`^#{2,4}\\s*Phase\\s+0*${afterPhaseEscaped}\\.\\d`, 'i');
  const headingRe = /\n(#{2,4}\s+Phase\s+\d[^\n]*)/gi;
  let insertIdx = content.length;
  let heading;
  // The phase immediately before the new one: the last of the after-phase's own
  // decimals passed over, else the after-phase itself. It is the dependency (PAN-14:
  // the raw argument was written before, "Phase 06" after `insert 06`, and after
  // 29 with 29.1-29.4 present the new 29.5 claimed to depend on 29).
  let predecessor = unpadded;
  while ((heading = headingRe.exec(afterHeader)) !== null) {
    if (!ownDecimal.test(heading[1])) { insertIdx = bodyStart + heading.index; break; }
    const num = heading[1].match(/Phase\s+(\d+[A-Z]?(?:\.\d+)*)/i);
    if (num) predecessor = num[1].replace(/^0+(?=\d)/, '');
  }

  const phaseEntry = `\n### Phase ${decimalPhase}: ${description} (INSERTED)\n\n**Goal:** [Urgent work - to be planned]\n**Requirements**: TBD\n**Depends on:** Phase ${predecessor}\n**Plans:** 0 plans\n\nPlans:\n- [ ] TBD (run /pan:plan-phase ${decimalPhase} to break down)\n`;

  // Insert the detail section, then the matching checklist entry — same reason as
  // cmdPhaseAdd: without it the inserted phase never appears in the "## Phases" list —
  // and the Progress-table row (PAN-05).
  const withEntry = content.slice(0, insertIdx) + phaseEntry + content.slice(insertIdx);
  let updatedContent = insertPhaseChecklistEntry(withEntry, unpadded, decimalPhase, description);
  updatedContent = insertProgressTableRow(updatedContent, unpadded, decimalPhase, description).content;
  try {
    fs.writeFileSync(roadmapPath, updatedContent, 'utf-8');
  } catch (e) {
    error(`Failed to write roadmap.md: ${e.message}`);
  }
  adjustStatePhaseCount(cwd, 1);

  const result = {
    phase_number: decimalPhase,
    after_phase: afterPhase,
    nested,
    name: description,
    slug,
    directory: planningRel(PHASES_DIR, dirName),
  };

  output(result, raw, decimalPhase);
}

// ─── Phase removal — extracted to phase-remove.cjs (re-exported below) ──────

// ─── cmdPhaseComplete helpers ───────────────────────────────────────────────

/**
 * Update roadmap.md and requirements.md to mark a phase as complete.
 * Checks the phase checkbox, updates the progress table, sets the plan count,
 * and marks any linked requirements as complete.
 *
 * @param {string} cwd - Working directory path
 * @param {string} phaseNum - Phase number being completed
 * @param {string} _phaseName - Human-readable phase name (reserved for future use)
 * @param {number} planCount - Total number of plans in the phase
 * @param {number} summaryCount - Number of completed summaries
 */
function markPhaseCompleteInRoadmap(cwd, phaseNum, _phaseName, planCount, summaryCount) {
  const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);
  const today = require('./utils.cjs').localDay();

  let roadmapContent;
  try {
    roadmapContent = fs.readFileSync(roadmapPath, 'utf-8');
  } catch {
    return { roadmap_warning: `${ROADMAP_FILE} unreadable — phase completion was not recorded in the roadmap` };
  }

  // Match the phase number the way the roadmap spells it, not the way the
  // caller spelled it. Callers pass "01" (the dir/state spelling) as often as
  // "1", while the template checklist says "Phase 1:" — matching on the raw
  // argument made the tick a silent no-op for padded calls: state advanced,
  // checkbox stayed unticked (PanLoop finding 8). `0*` on the unpadded form
  // accepts both spellings; decimals ("1.1") survive the strip.
  const unpadded = String(phaseNum).replace(/^0+(?=\d)/, '');
  const numPat = `0*${escapeRegex(unpadded)}`;

  // A tick that silently misses is indistinguishable from one that landed, so
  // detect up front whether ANY checklist entry (ticked or not) names this
  // phase — if none does, say so instead of best-effort-ing past it.
  const hasChecklistEntry = new RegExp(`-\\s*\\[[ xX]\\]\\s*.*Phase\\s+${numPat}[:\\s]`, 'i').test(roadmapContent);

  // The status comes from the counts (DD-6): a phase closed with --force, or past
  // a gate in warn mode, at 1 of 2 plans was written "1/2 | Complete" and ticked.
  const done = summaryCount >= planCount;

  // Checkbox: - [ ] Phase N: -> - [x] Phase N: (...completed DATE)
  const checkboxPattern = new RegExp(
    `(-\\s*\\[)[ ](\\]\\s*.*Phase\\s+${numPat}[:\\s][^\\n]*)`,
    'i'
  );
  if (done) roadmapContent = roadmapContent.replace(checkboxPattern, `$1x$2 (completed ${today})`);

  // Progress table: the Plans, Status and Completed cells, found by their headers (a
  // positional regex wrote `N/M` into the Milestone column of the milestone template's table).
  roadmapContent = require('./roadmap.cjs').updateProgressTableRow(roadmapContent, phaseNum, {
    plans: `${summaryCount}/${planCount}`,
    status: done ? 'Complete' : 'In Progress',
    completed: done ? today : '-',
  }).content;

  // Update plan count in phase section
  const planCountPattern = new RegExp(
    `(#{2,4}\\s*Phase\\s+${numPat}[\\s\\S]*?(?:\\*\\*Plans:\\*\\*|\\*\\*Plans\\*\\*:)\\s*)[^\\n]+`,
    'i'
  );
  roadmapContent = roadmapContent.replace(
    planCountPattern,
    `$1${summaryCount}/${planCount} plans complete`
  );

  let roadmapWarning = hasChecklistEntry
    ? null
    : `no roadmap checklist entry found for Phase ${phaseNum} — checkbox not ticked; check the "- [ ] **Phase N:" line in ${ROADMAP_FILE}`;

  try {
    fs.writeFileSync(roadmapPath, roadmapContent, 'utf-8');
  } catch {
    roadmapWarning = `${ROADMAP_FILE} could not be written — phase completion was not recorded in the roadmap`;
  }

  const reqResult = markRequirementsCompleteForPhase(cwd, phaseNum, roadmapContent);
  return {
    requirements_warning: reqResult && reqResult.error ? reqResult.error : null,
    requirements_held: reqResult && reqResult.held && reqResult.held.length ? reqResult.held : null,
    roadmap_warning: roadmapWarning,
    roadmap_status: done ? 'Complete' : 'In Progress',
  };
}

/**
 * Mark requirements as complete in requirements.md for a given phase.
 * Reads the **Requirements:** field from the roadmap section, then updates
 * checkboxes and traceability table rows in requirements.md.
 * @param {string} cwd - Working directory path
 * @param {string} phaseNum - Phase number being completed
 * @param {string} roadmapContent - Current roadmap.md content (to extract req IDs)
 */
function markRequirementsCompleteForPhase(cwd, phaseNum, roadmapContent) {
  const reqPath = path.join(planningPath(cwd), REQUIREMENTS_FILE);
  try {
    const reqReadContent = fs.readFileSync(reqPath, 'utf-8');
    // The phase's own requirements, matched padded or not (roadmapRequirementIds): a
    // bare `Phase N … Requirements` search ticked phase 1's when completing phase 5.
    // A requirement reopened onto this phase (`requirements reopen --phase`) is
    // ticked by its completion even when the roadmap line does not name it.
    const ms = require('./milestone.cjs');
    const holds = ms.requirementHolds(reqReadContent);
    const reqIds = [...new Set([...roadmapRequirementIds(roadmapContent, phaseNum), ...ms.reopenedForPhase(holds, phaseNum)])];
    if (reqIds.length === 0) return;
    let reqContent = reqReadContent;
    // V8: a requirement with EARS criteria is ticked only when its mapped tests pass;
    // a legacy one (no criteria) keeps the old tick. Held ones are reported.
    // With the phase: a test no per-file command can run (shell, or Go behind a custom
    // suite command) counts on the phase's passed engine test run (field report on 3.42.1).
    const decisions = require('./requirements-lint.cjs').tickDecisions(cwd, reqIds, { phase: phaseNum });
    const held = [];

    for (const reqId of reqIds) {
      // A ruling recorded in the traceability Status (Held, or Reopened onto
      // another phase) outranks the roadmap line: completion never ticks it.
      const ruling = ms.completionHold(holds, reqId, phaseNum);
      if (ruling) { held.push({ id: reqId, status: ruling.reason, ...(ruling.phases ? { phases: ruling.phases } : {}) }); continue; }
      const d = decisions.get(reqId);
      if (d && !d.allowed) { held.push({ id: reqId, status: d.status, ...(d.not_checked ? { not_checked: d.not_checked } : {}) }); continue; }
      const reqEscaped = escapeRegex(reqId);
      reqContent = reqContent.replace(
        new RegExp(`(-\\s*\\[)[ ](\\]\\s*\\*\\*${reqEscaped}\\*\\*)`, 'gi'),
        '$1x$2'
      );
      // PAN-03: the Status column is found by its header, so a traceability table of any
      // layout is updated (a three-column `Pending` regex left a five-column table stale).
      reqContent = ms.markTraceabilityRows(reqContent, reqId).content;
    }

    try {
      fs.writeFileSync(reqPath, reqContent, 'utf-8');
    } catch (e) {
      return { updated: false, error: 'Failed to write requirements.md: ' + e.message };
    }
    return { updated: true, held };
  } catch {
    // requirements.md not found or unreadable — skip
    return { updated: false };
  }
}

/**
 * Update state.md fields after marking a phase as complete.
 * Advances to the next phase, updates status, resets plan counter.
 *
 * @param {string} cwd - Working directory path
 * @param {string} phaseNum - Phase number just completed
 * @param {number} _totalPhases - Total number of phases (reserved for future use)
 * @param {string|null} nextPhaseNum - The next phase number, or null if last phase
 * @param {string|null} nextPhaseName - The next phase name, or null
 * @param {boolean} isLastPhase - Whether this was the last phase
 */
function updateStateAfterPhaseComplete(cwd, { phaseNum, totalPhases: _totalPhases, nextPhaseNum, nextPhaseName, isLastPhase }) {
  const statePath = path.join(planningPath(cwd), STATE_FILE);
  const today = require('./utils.cjs').localDay();

  let stateContent;
  try {
    stateContent = fs.readFileSync(statePath, 'utf-8');
  } catch {
    return;
  }

  // Update Current Phase
  stateContent = stateContent.replace(
    /(\*\*Current Phase:\*\*[ \t]*).*/,
    `$1${nextPhaseNum || phaseNum}`
  );

  // Update Current Phase Name
  if (nextPhaseName) {
    stateContent = stateContent.replace(
      /(\*\*Current Phase Name:\*\*[ \t]*).*/,
      `$1${nextPhaseName.replace(/-/g, ' ')}`
    );
  }

  // Update Status
  stateContent = stateContent.replace(
    /(\*\*Status:\*\*[ \t]*).*/,
    `$1${isLastPhase ? 'Milestone complete' : 'Ready to plan'}`
  );

  // Update Current Plan
  stateContent = stateContent.replace(
    /(\*\*Current Plan:\*\*[ \t]*).*/,
    '$1Not started'
  );

  // Update Last Activity
  stateContent = stateContent.replace(
    /(\*\*Last Activity:\*\*[ \t]*).*/,
    `$1${today}`
  );

  // Update Last Activity Description
  stateContent = stateContent.replace(
    /(\*\*Last Activity Description:\*\*[ \t]*).*/,
    `$1Phase ${phaseNum} complete${nextPhaseNum ? `, transitioned to Phase ${nextPhaseNum}` : ''}`
  );

  // Recount (DD-2): the Progress bar and the frontmatter's progress keys stayed
  // at their old values after every phase complete.
  const { countPlanProgress, calculateProgressBar, FM_KEYS } = require('./state.cjs');
  const counts = countPlanProgress(cwd);
  const bar = calculateProgressBar(counts.completed_plans, counts.total_plans);
  stateContent = stateContent.replace(/(\*\*Progress:\*\*[ \t]*).*/i, (_m, prefix) => `${prefix}${bar}`);

  writeStateMd(statePath, stateContent, cwd, { owns: FM_KEYS.position, counts: true });
}

/**
 * Mark a phase complete, update ROADMAP checkboxes/tables, advance STATE to next phase.
 * @param {string} cwd - Working directory path
 * @param {string} phaseNum - Phase number to mark complete
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdPhaseComplete(cwd, phaseNum, raw, opts) {
  if (!phaseNum) {
    error('phase number required for phase complete');
  }

  const phasesDir = phasesPath(cwd);
  const normalized = normalizePhaseName(phaseNum);
  const today = require('./utils.cjs').localDay();

  // Verify phase info
  const phaseInfo = findPhaseInternal(cwd, phaseNum);
  if (!phaseInfo) {
    error(`Phase ${phaseNum} not found`);
  }

  // The phase gate (V1). In `enforce` mode a refusal stops here unless --force
  // --reason, which records a decision; in `warn` mode the reasons travel with the
  // result. A --force without a reason is refused in either mode.
  const { phaseGate, recordGateOverride } = require('./phase-gate.cjs');
  const force = !!(opts && opts.force);
  const forceReason = opts && typeof opts.reason === 'string' ? opts.reason.trim() : '';
  if (force && !forceReason) {
    output({ error: 'reason_required', reason: 'phase complete --force needs --reason "<why the gate is being overridden>"' }, raw);
    return;
  }
  const gate = phaseGate(cwd, phaseNum);
  let gateOverride = null;
  if (!gate.error && !gate.ok) {
    if (gate.mode === 'enforce' && !force) {
      // `next` is the one command that moves the phase on; running `phase complete`
      // again before it only meets the same refusal.
      output({ error: 'phase_gate_refused', reason: `${gate.reasons.map((r) => `${r.code}: ${r.detail}`).join(' | ')} — next: ${gate.next}`, next: gate.next, gate }, raw);
      return;
    }
    if (force) gateOverride = recordGateOverride(cwd, gate, forceReason);
  }

  // Plans paired with their own summaries (DD-2): a summary with no plan, such
  // as a research summary, no longer counts towards completion.
  const paired = require('./state.cjs').countPhaseDirPlans(path.join(cwd, phaseInfo.directory));
  const planCount = paired.plans;
  const summaryCount = paired.completed;

  // Update roadmap.md and requirements.md
  const roadmapResult = markPhaseCompleteInRoadmap(cwd, phaseNum, phaseInfo.phase_name, planCount, summaryCount);

  // Find next phase — check disk directories first, fall back to roadmap
  let nextPhaseNum = null;
  let nextPhaseName = null;
  let isLastPhase = true;

  try {
    const entries = fs.readdirSync(phasesDir, { withFileTypes: true });
    const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort((left, right) => comparePhaseNum(left, right));

    // Find the next phase directory after current by comparing phase numbers
    for (const dir of dirs) {
      const dirMatch = dir.match(PHASE_DIR_RE);
      if (dirMatch) {
        if (comparePhaseNum(dirMatch[1], phaseNum) > 0) {
          nextPhaseNum = dirMatch[1];
          nextPhaseName = dirMatch[2] || null;
          isLastPhase = false;
          break;
        }
      }
    }
  } catch {
    // Phases directory unreadable; fall through to roadmap lookup
  }

  // If no next directory found, look in roadmap for the next planned phase
  if (isLastPhase) {
    try {
      const roadmapContent = fs.readFileSync(path.join(planningPath(cwd), ROADMAP_FILE), 'utf-8');
      const roadmapPhases = enumerateRoadmapPhases(roadmapContent);
      for (const rp of roadmapPhases) {
        if (comparePhaseNum(rp.number, phaseNum) > 0) {
          nextPhaseNum = rp.number;
          nextPhaseName = rp.name || null;
          isLastPhase = false;
          break;
        }
      }
    } catch { /* roadmap unreadable; this truly is the last phase */ }
  }

  // Update state.md
  updateStateAfterPhaseComplete(cwd, { phaseNum, totalPhases: 0, nextPhaseNum, nextPhaseName, isLastPhase });

  const statePath = path.join(planningPath(cwd), STATE_FILE);
  const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);

  const result = {
    completed_phase: phaseNum,
    phase_name: phaseInfo.phase_name,
    plans_executed: `${summaryCount}/${planCount}`,
    next_phase: nextPhaseNum,
    next_phase_name: nextPhaseName,
    is_last_phase: isLastPhase,
    date: today,
    roadmap_updated: fileAccessible(roadmapPath),
    state_updated: fileAccessible(statePath),
    gate: gate.error ? { error: gate.error } : { ok: gate.ok, mode: gate.mode, reasons: gate.reasons, not_checked: gate.not_checked },
    ...(gateOverride ? { gate_override: gateOverride } : {}),
  };
  if (roadmapResult && roadmapResult.roadmap_status) result.roadmap_status = roadmapResult.roadmap_status;
  if (roadmapResult && roadmapResult.requirements_warning) {
    result.requirements_warning = roadmapResult.requirements_warning;
  }
  // Requirements this completion left open: a Held or moved ruling, or mapped tests not passing.
  if (roadmapResult && roadmapResult.requirements_held) result.requirements_held = roadmapResult.requirements_held;
  if (roadmapResult && roadmapResult.roadmap_warning) {
    // roadmap_updated previously meant "roadmap.md exists", which reads as
    // "the tick landed" and masked a silently missed checkbox (finding 8).
    // When the tick did not land, say so on both fields.
    result.roadmap_warning = roadmapResult.roadmap_warning;
    result.roadmap_updated = false;
  }

  // Auto-commit .planning/ metadata unless --no-commit, not a git repo, or the project
  // keeps planning files out of git: `commit_docs: false` or a gitignored planning
  // tree, the same rules `pan-tools commit` follows (this commit used to ignore both).
  const noCommit = (opts && opts.noCommit)
    || loadConfig(cwd).commit_docs === false
    || isGitIgnored(cwd, planningRel());
  if (!noCommit && isGitRepo(cwd)) {
    const commitMsg = `docs(${normalized}): complete phase — ${phaseInfo.phase_name}`;
    // Only what this command wrote (DD-6): `git add .planning/` swept every stray
    // untracked planning file into the phase commit.
    const toStage = [ROADMAP_FILE, REQUIREMENTS_FILE, STATE_FILE].map((f) => planningRel(f)).concat(phaseInfo.directory)
      .filter((rel) => fs.existsSync(path.join(cwd, rel)));
    if (toStage.length > 0) execGit(cwd, ['add', '--', ...toStage]);
    const commitResult = execGit(cwd, ['commit', '-m', commitMsg]);
    if (commitResult.exitCode === 0) {
      const hashResult = execGit(cwd, ['rev-parse', '--short', 'HEAD']);
      result.commit_hash = hashResult.exitCode === 0 ? hashResult.stdout : null;
    }
  }

  output(result, raw);
}

/**
 * Classify a plan as MICRO, STANDARD, or FULL based on complexity.
 * @param {Object} frontmatter - Parsed plan.md frontmatter
 * @param {Object} [config] - Optional config with budget.micro_threshold_tasks/files
 * @returns {string} 'micro' | 'standard' | 'full'
 */
function classifyPlanTier(frontmatter, config) {
  if (!frontmatter || typeof frontmatter !== 'object') {
    return 'standard';
  }

  // Explicit tier in frontmatter always wins
  if (frontmatter.tier && ['micro', 'standard', 'full'].includes(frontmatter.tier)) {
    return frontmatter.tier;
  }

  // autonomous=false forces FULL (handle both boolean and string from YAML)
  if (frontmatter.autonomous === false || frontmatter.autonomous === 'false') {
    return 'full';
  }

  // Get thresholds from config or use defaults
  const thresholdTasks = (config && config.budget && config.budget.micro_threshold_tasks) || 3;
  const thresholdFiles = (config && config.budget && config.budget.micro_threshold_files) || 2;

  // Count tasks — check task_count (number or numeric string) or fall back to tasks array
  let taskCount = null;
  if (frontmatter.task_count !== undefined && frontmatter.task_count !== null) {
    const parsed = Number(frontmatter.task_count);
    if (!isNaN(parsed)) taskCount = parsed;
  }
  if (taskCount === null && Array.isArray(frontmatter.tasks)) {
    taskCount = frontmatter.tasks.length;
  }

  // Count files modified
  const filesCount = Array.isArray(frontmatter.files_modified)
    ? frontmatter.files_modified.length
    : 0;

  // If we can't determine task count, default to STANDARD
  if (taskCount === null) {
    return 'standard';
  }

  // MICRO: small task count AND small file count
  if (taskCount <= thresholdTasks && filesCount <= thresholdFiles) {
    return 'micro';
  }

  // STANDARD: up to 8 tasks
  if (taskCount <= 8) {
    return 'standard';
  }

  // FULL: everything else
  return 'full';
}

module.exports = {
  partitionWave,
  cmdPhasesList,
  cmdPhaseNextDecimal,
  cmdFindPhase,
  cmdPhasePlanIndex,
  blockedPlans,
  buildPlanIndex,
  dependencyNames,
  cmdPhaseAdd,
  phaseAdd,
  cmdPhaseInsert,
  cmdPhaseRemove,
  cmdPhaseComplete,
  // Exported for testability (helpers)
  removePhaseFromDisk,
  renumberDecimalPhases,
  renumberIntegerPhases,
  updateRoadmapAfterRemoval,
  markPhaseCompleteInRoadmap,
  markRequirementsCompleteForPhase,
  updateStateAfterPhaseComplete,
  classifyPlanTier,
};

/**
 * Roadmap — Roadmap parsing and update operations
 */

const fs = require('fs');
const path = require('path');
const { PHASES_DIR, ROADMAP_FILE, REQUIREMENTS_FILE, ROADMAP_SLICE_SUFFIX, isPlanFile, isSummaryFile, isContextFile, isResearchFile, PHASE_HEADER_RE, getPlanId, getSummaryId } = require('./constants.cjs');
const { planningPath, planningRel, phasesPath, filterPlanFiles, filterSummaryFiles, classifyPhaseStatus, extractField, extractListField } = require('./utils.cjs');
const { escapeRegex, normalizePhaseName, comparePhaseNum, output, error, findPhaseInternal, safeReadFile, toLf, dominantEol, withEol } = require('./core.cjs');

/**
 * Extract a single phase section from roadmap.md including goal and success criteria.
 * @param {string} cwd - Working directory path
 * @param {string} phaseNum - Phase number to retrieve
 * @param {boolean} raw - If true, output raw section text instead of JSON
 * @returns {void}
 */
function cmdRoadmapGetPhase(cwd, phaseNum, raw) {
  const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);

  try {
    const content = fs.readFileSync(roadmapPath, 'utf-8');

    // Padded or not: `init` hands workflows "05", roadmaps write "Phase 5:".
    const escapedPhase = phaseNumRe(phaseNum);

    // Match "## Phase X:", "### Phase X:", or "#### Phase X:" with optional name
    const phasePattern = new RegExp(
      `#{2,4}\\s*Phase\\s+${escapedPhase}:\\s*([^\\n]+)`,
      'i'
    );
    const headerMatch = content.match(phasePattern);

    if (!headerMatch) {
      // Fallback: check if phase exists in summary list but missing detail section
      const checklistPattern = new RegExp(
        `-\\s*\\[[ x]\\]\\s*\\*\\*Phase\\s+${escapedPhase}:\\s*([^*]+)\\*\\*`,
        'i'
      );
      const checklistMatch = content.match(checklistPattern);

      if (checklistMatch) {
        // Phase exists in summary but missing detail section - malformed ROADMAP
        output({
          found: false,
          phase_number: phaseNum,
          phase_name: checklistMatch[1].trim(),
          error: 'malformed_roadmap',
          message: `Phase ${phaseNum} exists in summary list but missing "### Phase ${phaseNum}:" detail section. roadmap.md needs both formats.`
        }, raw, '');
        return;
      }

      output({ found: false, phase_number: phaseNum }, raw, '');
      return;
    }

    const phaseName = headerMatch[1].trim();
    const headerIndex = headerMatch.index;

    // Find the end of this section (next ## or ### phase header, or end of file)
    const restOfContent = content.slice(headerIndex);
    const nextHeaderMatch = restOfContent.match(/\n#{2,4}\s+Phase\s+\d/i);
    const sectionEnd = nextHeaderMatch
      ? headerIndex + nextHeaderMatch.index
      : content.length;

    let section = content.slice(headerIndex, sectionEnd).trim();

    // A phase moved out by `roadmap compact` leaves a stub here; its success
    // criteria and the rest of its section are in roadmap-history.md.
    const compacted = require('./roadmap-compact.cjs').compactedPhaseSection(cwd, phaseNum, section);
    if (compacted && compacted.section) section = compacted.section;

    // Goal and success criteria, wrapped lines and bullets included (PAN-15).
    const goal = extractField(section, 'Goal');
    const success_criteria = extractListField(section, 'Success Criteria');

    output(
      {
        found: true,
        phase_number: phaseNum,
        phase_name: phaseName,
        goal,
        success_criteria,
        section,
        ...(compacted ? { compacted: true, history_path: compacted.history_path, history_found: compacted.history_found } : {}),
      },
      raw,
      section
    );
  } catch {
    output({ found: false, error: 'roadmap.md not found' }, raw, '');
  }
}

// ─── Helper functions extracted from cmdRoadmapAnalyze ──────────────────────

/**
 * Parse all phase sections from roadmap.md content.
 * Returns an array of phase objects with number, name, goal, depends_on,
 * and the raw section text.
 * @param {string} content - Full roadmap.md content
 * @returns {Array<{number: string, name: string, goal: string|null, depends_on: string|null, sectionStart: number}>}
 */
function enumerateRoadmapPhases(content) {
  const phases = [];

  // Reset lastIndex since PHASE_HEADER_RE is a global regex
  PHASE_HEADER_RE.lastIndex = 0;
  let match;

  while ((match = PHASE_HEADER_RE.exec(content)) !== null) {
    const phaseNum = match[1];
    const phaseName = match[2].replace(/\(INSERTED\)/i, '').trim();

    // Extract the section text between this header and the next phase header
    const sectionStart = match.index;
    const restOfContent = content.slice(sectionStart);
    const nextHeader = restOfContent.match(/\n#{2,4}\s+Phase\s+\d/i);
    const sectionEnd = nextHeader ? sectionStart + nextHeader.index : content.length;
    const section = content.slice(sectionStart, sectionEnd);

    // Goal and dependency, wrapped lines included (PAN-15).
    const goal = extractField(section, 'Goal');
    const dependsOn = extractField(section, 'Depends on');

    phases.push({
      number: phaseNum,
      name: phaseName,
      goal,
      depends_on: dependsOn,
    });
  }

  return phases;
}

/**
 * Enrich a phase object with disk status by reading the phases directory.
 * Adds plan_count, summary_count, has_context, has_research, and disk_status.
 * @param {string} cwd - Working directory path
 * @param {Object} phase - Phase object with at least a `number` field
 * @returns {Object} Phase object enriched with disk status fields
 */
function enrichPhaseWithDiskStatus(cwd, phase) {
  const phasesDirPath = phasesPath(cwd);
  const normalized = normalizePhaseName(phase.number);
  let diskStatus = 'no_directory';
  let planCount = 0;
  let summaryCount = 0;
  let hasContext = false;
  let hasResearch = false;

  try {
    const entries = fs.readdirSync(phasesDirPath, { withFileTypes: true });
    const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
    const dirMatch = dirs.find(dirName => dirName.startsWith(normalized + '-') || dirName === normalized);

    if (dirMatch) {
      const phaseFiles = fs.readdirSync(path.join(phasesDirPath, dirMatch));
      planCount = filterPlanFiles(phaseFiles).length;
      summaryCount = require('./utils.cjs').countSummarizedPlans(phaseFiles);
      hasContext = phaseFiles.some(isContextFile);
      hasResearch = phaseFiles.some(isResearchFile);

      diskStatus = classifyPhaseStatus(planCount, summaryCount, { hasResearch, hasContext });
    }
  } catch {
    // Phase directory may not exist yet
  }

  return {
    ...phase,
    plan_count: planCount,
    summary_count: summaryCount,
    has_context: hasContext,
    has_research: hasResearch,
    disk_status: diskStatus,
  };
}

/**
 * Extract milestone headings from roadmap.md content.
 * Looks for ## headers containing version numbers (e.g., "## v1.0 MVP").
 * @param {string} content - Full roadmap.md content
 * @returns {Array<{heading: string, version: string}>}
 */
function extractMilestones(content) {
  const milestones = [];
  const milestonePattern = /##\s*(.*v(\d+\.\d+)[^(\n]*)/gi;
  let milestoneMatch;

  while ((milestoneMatch = milestonePattern.exec(content)) !== null) {
    milestones.push({
      heading: milestoneMatch[1].trim(),
      version: 'v' + milestoneMatch[2],
    });
  }

  return milestones;
}

/**
 * Compute aggregate statistics from an array of enriched phase objects.
 * Identifies current phase (in progress), next phase (not yet started),
 * and computes progress percentage.
 * @param {Array} phases - Array of phase objects with disk_status, plan_count, summary_count
 * @returns {{currentPhase: string|null, nextPhase: string|null, totalPlans: number, totalSummaries: number, completedPhases: number, progressPercent: number}}
 */
function computeRoadmapStats(phases) {
  const totalPlans = phases.reduce((sum, phase) => sum + phase.plan_count, 0);
  const totalSummaries = phases.reduce((sum, phase) => sum + phase.summary_count, 0);
  const completedPhases = phases.filter(phase => phase.disk_status === 'complete').length;

  // Current phase: first phase that is in-progress (planned or partial)
  const currentPhase = phases.find(
    phase => phase.disk_status === 'planned' || phase.disk_status === 'partial'
  ) || null;

  // Next phase: first phase that hasn't been started yet
  const nextPhase = phases.find(
    phase => phase.disk_status === 'empty' ||
             phase.disk_status === 'no_directory' ||
             phase.disk_status === 'discussed' ||
             phase.disk_status === 'researched'
  ) || null;

  const progressPercent = totalPlans > 0
    ? Math.min(100, Math.round((totalSummaries / totalPlans) * 100))
    : 0;

  return {
    currentPhase: currentPhase ? currentPhase.number : null,
    nextPhase: nextPhase ? nextPhase.number : null,
    totalPlans,
    totalSummaries,
    completedPhases,
    progressPercent,
  };
}

/**
 * Analyze entire roadmap.md: extract all phases, disk status, milestones, and progress stats.
 * Orchestrates enumerateRoadmapPhases, enrichPhaseWithDiskStatus,
 * extractMilestones, and computeRoadmapStats.
 * @param {string} cwd - Working directory path
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdRoadmapAnalyze(cwd, raw) {
  const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);

  let content;
  try {
    content = fs.readFileSync(roadmapPath, 'utf-8');
  } catch {
    output({ error: 'roadmap.md not found', milestones: [], phases: [], current_phase: null }, raw);
    return;
  }

  // Parse phase sections from ROADMAP content
  const rawPhases = enumerateRoadmapPhases(content);

  // Enrich each phase with disk status (plan/summary counts)
  const phases = rawPhases.map(phase => {
    const enriched = enrichPhaseWithDiskStatus(cwd, phase);

    // Check ROADMAP checkbox status for this phase
    const checkboxPattern = new RegExp(
      // The boundary keeps Phase 1 from matching Phase 10, 1.1 or 1A.
      `-\\s*\\[(x| )\\]\\s*.*Phase\\s+${escapeRegex(phase.number)}(?![0-9A-Z]|\\.\\d)`,
      'i'
    );
    const checkboxMatch = content.match(checkboxPattern);
    const roadmapComplete = checkboxMatch ? checkboxMatch[1].toLowerCase() === 'x' : false;

    return { ...enriched, roadmap_complete: roadmapComplete };
  });

  // Extract milestone headings
  const milestones = extractMilestones(content);

  // Compute aggregate stats
  const stats = computeRoadmapStats(phases);

  // Detect phases in summary list without detail sections (malformed ROADMAP)
  const checklistPattern = /-\s*\[[ x]\]\s*\*\*Phase\s+(\d+[A-Z]?(?:\.\d+)*)/gi;
  const checklistPhases = new Set();
  let checklistMatch;
  while ((checklistMatch = checklistPattern.exec(content)) !== null) {
    checklistPhases.add(checklistMatch[1]);
  }
  const detailPhases = new Set(phases.map(phase => phase.number));
  const missingDetails = [...checklistPhases].filter(phaseNum => !detailPhases.has(phaseNum));

  const result = {
    milestones,
    phases,
    phase_count: phases.length,
    completed_phases: stats.completedPhases,
    total_plans: stats.totalPlans,
    total_summaries: stats.totalSummaries,
    progress_percent: stats.progressPercent,
    current_phase: stats.currentPhase,
    next_phase: stats.nextPhase,
    missing_phase_details: missingDetails.length > 0 ? missingDetails : null,
  };

  output(result, raw);
}

/**
 * Update roadmap.md progress table and plan counts for a specific phase from disk state.
 * @param {string} cwd - Working directory path
 * @param {string} phaseNum - Phase number to update progress for
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
// ─── Progress table and Plans line, located by name ─────────────────────────
//
// `roadmap update-plan-progress` used to rewrite the phase's table row by column
// POSITION — cells 2 to 4, whatever the header said. On PAN's own milestone
// variant (`| Phase | Milestone | Plans Complete | Status | Completed |`) that put
// the plan count in the Milestone column; on a roadmap with other columns it
// destroyed the phase's goal and requirement ids. And the `**Plans:**` update was a
// lazy match from the phase heading onward, so a phase without its own Plans line
// had the NEXT phase's rewritten. Both are now located by name, and a table without
// Plans and Status columns is left alone and reported.

const splitRow = (line) => {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map((c) => c.trim());
};
const isTableLine = (line) => /^\s*\|.*\|\s*$/.test(line);
const isSeparator = (line) => /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(line);

/**
 * Set the Plans / Status / Completed cells of the phase's row in any table whose
 * header names Plans and Status columns. Pure.
 * @returns {{content: string, updated: boolean, reason: string|null}}
 */
function updateProgressTableRow(content, phaseNum, values) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const phaseRe = new RegExp(`^(?:phase\\s+)?${phaseNumRe(phaseNum)}\\.?(?=\\s|:|$)`, 'i');
  let reason = null;
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!isTableLine(lines[i]) || !isSeparator(lines[i + 1])) continue;
    const header = splitRow(lines[i]);
    const col = (re) => header.findIndex((h) => re.test(h));
    const plansIdx = col(/\bplans?\b/i);
    const statusIdx = col(/^status$/i);
    const doneIdx = col(/^completed?(?:\s+on|\s+date)?$/i);
    for (let r = i + 2; r < lines.length && isTableLine(lines[r]); r++) {
      const cells = splitRow(lines[r]);
      if (!phaseRe.test(cells[0] || '')) continue;
      if (plansIdx < 0 || statusIdx < 0) {
        reason = `the table holding phase ${phaseNum} has no Plans and Status columns (${header.join(' | ')}) — left unchanged`;
        continue;
      }
      while (cells.length < header.length) cells.push('');
      cells[plansIdx] = values.plans;
      cells[statusIdx] = values.status;
      // `completed: undefined` keeps the cell: a phase already completed keeps its date.
      if (doneIdx >= 0 && values.completed !== undefined) cells[doneIdx] = values.completed || '';
      const indent = lines[r].match(/^\s*/)[0];
      lines[r] = `${indent}| ${cells.join(' | ')} |`;
      return { content: lines.join(eol), updated: true, reason: null };
    }
  }
  return { content, updated: false, reason: reason || `no progress-table row for phase ${phaseNum}` };
}

/** Rewrite `**Plans:**` inside the phase's own section only. Pure. */
function updatePhasePlansLine(content, phaseNum, text) {
  const lines = content.split(/(?<=\n)/);
  const headRe = new RegExp(`^(#{2,4})\\s*Phase\\s+${phaseNumRe(phaseNum)}(?=[\\s:.]|$)`, 'i');
  const start = lines.findIndex((l) => headRe.test(l));
  if (start < 0) return { content, updated: false };
  const level = lines[start].match(headRe)[1].length;
  const nextHead = new RegExp(`^#{1,${level}}\\s`);
  for (let i = start + 1; i < lines.length && !nextHead.test(lines[i]); i++) {
    const m = lines[i].match(/^(.*?(?:\*\*Plans:\*\*|\*\*Plans\*\*:)\s*)[^\r\n]*(\r?\n?)$/);
    if (m) {
      lines[i] = `${m[1]}${text}${m[2]}`;
      return { content: lines.join(''), updated: true };
    }
  }
  return { content, updated: false };
}

/**
 * Add a Progress-table row for a phase `phase insert` or `phase add` just created.
 * The table is the first whose header names Plans and Status columns (the same rule
 * updateProgressTableRow uses, so `roadmap update-plan-progress <new>` finds the row
 * afterwards). The row copies the after-phase row's number format ("5. Name",
 * "Phase 5: Name", "05") and its Milestone cell, and goes after the after-phase row
 * and its decimals — before the first row that numbers higher. Plans `0/0`, Status
 * `Not started`, everything else `-`. Before this, insert and add wrote no row and
 * update-plan-progress reported `updated: false` for the new phase. Pure.
 * @param {string} content - Full roadmap.md content
 * @param {string|null} afterPhase - The phase the new one follows (null: none)
 * @param {string} newPhase - The new phase's number
 * @param {string} name - Its name
 * @returns {{content: string, updated: boolean}}
 */
function insertProgressTableRow(content, afterPhase, newPhase, name) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const rowNum = (cells) => {
    const m = String(cells[0] || '').match(/^(?:phase\s+)?(\d+[A-Z]?(?:\.\d+)*)/i);
    return m ? m[1] : null;
  };
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!isTableLine(lines[i]) || !isSeparator(lines[i + 1])) continue;
    const header = splitRow(lines[i]);
    const col = (re) => header.findIndex((h) => re.test(h));
    const plansIdx = col(/\bplans?\b/i);
    const statusIdx = col(/^status$/i);
    if (plansIdx < 0 || statusIdx < 0) continue;
    const milestoneIdx = col(/^milestone$/i);
    let end = i + 2;
    while (end < lines.length && isTableLine(lines[end])) end++;
    const rows = [];
    for (let r = i + 2; r < end; r++) rows.push({ r, cells: splitRow(lines[r]), num: rowNum(splitRow(lines[r])) });
    if (rows.some((x) => x.num && unpadPhase(x.num) === unpadPhase(newPhase))) return { content, updated: false };
    const afterRow = afterPhase ? rows.find((x) => x.num && unpadPhase(x.num) === unpadPhase(afterPhase)) : null;
    const higher = rows.find((x) => x.num && comparePhaseNum(unpadPhase(x.num), unpadPhase(newPhase)) > 0);
    const at = higher ? higher.r : end;
    const preceding = rows.filter((x) => x.r < at && x.num);
    const model = afterRow || preceding[preceding.length - 1] || rows.find((x) => x.num) || null;
    // Number cell in the model row's format: its prefix, padding and separator.
    let first = `${unpadPhase(newPhase)}. ${name}`;
    if (model) {
      const m = model.cells[0].match(/^((?:phase\s+)?)(\d+)([A-Z]?(?:\.\d+)*)(.*)$/i);
      const padded = m && m[2].length > 1 && m[2].startsWith('0');
      const num = padded ? normalizePhaseName(unpadPhase(newPhase)) : unpadPhase(newPhase);
      const sep = m ? (m[4].match(/^\s*[.:\-–]?\s*/) || [''])[0] : '. ';
      first = m && m[4].trim() === '' ? `${m[1]}${num}` : `${m ? m[1] : ''}${num}${sep || ' '}${name}`;
    }
    const cells = header.map(() => '-');
    cells[0] = first;
    cells[plansIdx] = '0/0';
    cells[statusIdx] = 'Not started';
    if (milestoneIdx > 0 && model && model.cells[milestoneIdx]) cells[milestoneIdx] = model.cells[milestoneIdx];
    const indent = (model ? lines[model.r] : lines[i]).match(/^\s*/)[0];
    lines.splice(at, 0, `${indent}| ${cells.join(' | ')} |`);
    return { content: lines.join(eol), updated: true };
  }
  return { content, updated: false };
}

function cmdRoadmapUpdatePlanProgress(cwd, phaseNum, raw) {
  if (!phaseNum) {
    error('phase number required for roadmap update-plan-progress');
  }

  const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);

  const phaseInfo = findPhaseInternal(cwd, phaseNum);
  if (!phaseInfo) {
    error(`Phase ${phaseNum} not found`);
  }

  // PAN-02: the same count as state.md (countPlanProgress): a summary counts only when it
  // belongs to one of the phase's plans, upper-case -PLAN.md files included, so an orphan
  // (e.g. a research summary) can no longer make completed exceed total.
  const counted = require('./state.cjs').countPlanProgress(cwd).phases.find((p) => p.dir === path.basename(phaseInfo.directory));
  const planCount = counted ? counted.plans : phaseInfo.plans.length;
  const summaryCount = counted ? counted.completed : require('./utils.cjs').countSummarizedPlans([...phaseInfo.plans, ...phaseInfo.summaries]);

  if (planCount === 0) {
    // No error key, exit 0: a phase with no plans has nothing to sync. The roadmap
    // already says what it should say.
    output({ updated: false, reason: 'No plans found', plan_count: 0, summary_count: 0 }, raw, 'no plans');
    return;
  }

  const allExecuted = summaryCount >= planCount;

  let roadmapContent;
  try {
    roadmapContent = fs.readFileSync(roadmapPath, 'utf-8');
  } catch {
    // error key => exit 1: there are plans to record and nowhere to record them.
    output({ updated: false, reason: 'roadmap.md not found', error: 'roadmap_not_found', plan_count: planCount, summary_count: summaryCount }, raw, 'no roadmap');
    return;
  }
  // Padded or not: the executor passes init's "05" for a `Phase 5` roadmap, and
  // every lookup below used to miss it while the result still said `updated: true`.
  const phaseEscaped = phaseNumRe(phaseNum);

  // Executed is not complete (field report on 3.42.1): every plan having a summary
  // used to tick the phase "(completed DATE)" before it was verified. Only `phase
  // complete`, past the gate, ticks it and dates it; this command records `Executed`.
  // A phase already ticked stays Complete, with its own date.
  const alreadyComplete = new RegExp(`-\\s*\\[[xX]\\]\\s*.*Phase\\s+${phaseEscaped}[:\\s]`, 'i').test(roadmapContent);
  const isComplete = allExecuted && alreadyComplete;
  const status = isComplete ? 'Complete' : allExecuted ? 'Executed' : summaryCount > 0 ? 'In Progress' : 'Planned';

  // Progress table row: the Plans, Status and Completed cells, found by header.
  const table = updateProgressTableRow(roadmapContent, phaseNum, {
    plans: `${summaryCount}/${planCount}`,
    status,
    completed: isComplete ? undefined : '',
  });
  roadmapContent = table.content;

  // Update plan count in the phase's own detail section
  const planCountText = isComplete
    ? `${summaryCount}/${planCount} plans complete`
    : `${summaryCount}/${planCount} plans executed`;
  roadmapContent = updatePhasePlansLine(roadmapContent, phaseNum, planCountText).content;

  // Check individual plan checkboxes for plans that have matching summaries
  const completedPlanIds = new Set(phaseInfo.summaries.map(s => getSummaryId(s).toLowerCase()));
  for (const plan of phaseInfo.plans) {
    const planId = getPlanId(plan);
    if (completedPlanIds.has(planId.toLowerCase())) {
      const planEscaped = escapeRegex(plan);
      const planCheckbox = new RegExp(
        `(-\\s*\\[) (\\]\\s*${planEscaped})`,
        'i'
      );
      roadmapContent = roadmapContent.replace(planCheckbox, '$1x$2');
    }
  }

  try {
    fs.writeFileSync(roadmapPath, roadmapContent, 'utf-8');
    // Read back: report success only for the file this command produced.
    if (fs.readFileSync(roadmapPath, 'utf-8') !== roadmapContent) throw new Error('roadmap.md did not read back as written');
  } catch (err) {
    // error key => exit 1: the write failed, so progress was computed and then lost.
    output({ updated: false, reason: 'Failed to write roadmap.md: ' + err.message, error: err.message || 'roadmap_write_failed' }, raw, 'write error');
    return;
  }

  output({
    updated: true,
    phase: phaseNum,
    plan_count: planCount,
    summary_count: summaryCount,
    status,
    complete: isComplete,
    all_plans_executed: allExecuted,
    ...(allExecuted && !isComplete ? { next: 'verify the phase; `phase complete` ticks it and dates it' } : {}),
    table_updated: table.updated,
    ...(table.updated ? {} : { table_reason: table.reason }),
  }, raw, `${summaryCount}/${planCount} ${status}${table.updated ? '' : ' (progress table not updated)'}`);
}

/**
 * Check requirement checkboxes in REQUIREMENTS.md for the given requirement IDs.
 * Called after plan/phase completion to keep requirements in sync with STATE.md.
 * @param {string} cwd - Working directory path
 * @param {string[]} requirementIds - Array of requirement IDs to check (e.g., ['CONN-01', 'DISC-02'])
 * @returns {{ updated: boolean, checked: number, total: number }}
 */
function syncRequirementCheckboxes(cwd, requirementIds) {
  if (!requirementIds || requirementIds.length === 0) {
    return { updated: false, checked: 0, total: 0 };
  }

  const reqPath = path.join(planningPath(cwd), REQUIREMENTS_FILE);
  let content;
  try {
    content = fs.readFileSync(reqPath, 'utf-8');
  } catch {
    return { updated: false, checked: 0, total: requirementIds.length, reason: 'REQUIREMENTS.md not found' };
  }

  let checked = 0;
  for (const id of requirementIds) {
    const idEscaped = escapeRegex(id);
    // Match unchecked checkbox followed by the requirement ID (possibly bold)
    const pattern = new RegExp(`(- \\[) (\\]\\s*\\*{0,2}${idEscaped})`, 'g');
    const newContent = content.replace(pattern, '$1x$2');
    if (newContent !== content) {
      checked++;
      content = newContent;
    }
  }

  if (checked > 0) {
    try {
      fs.writeFileSync(reqPath, content, 'utf-8');
    } catch {
      return { updated: false, checked: 0, total: requirementIds.length, reason: 'Failed to write REQUIREMENTS.md' };
    }
  }

  return { updated: checked > 0, checked, total: requirementIds.length };
}

// ─── Phase slice (memory optimisation O2) ────────────────────────────────────
//
// What work on ONE phase needs from roadmap.md and requirements.md: a one-line
// index of every phase, this phase's section, the goals of the phases it depends
// on, and the requirement lines it names. The planner, the plan checker, the
// researcher, the executors (through the plan's <context>) and the verifier read
// this instead of the whole files. Measured on the field installs (2026-10-04):
// 89–98% smaller; a 54-phase project went from ~146k tokens to ~3k, and those
// whole files had been re-read on every turn of every spawn that listed them.

/** Phase numbers compare without zero padding: "03" and "3" are one phase. */
const unpadPhase = (n) => String(n).trim().replace(/^0+(?=\d)/, '');

/** A phase number as a regex source matching it padded or not ("05" finds `Phase 5:` and `Phase 05:`). */
const phaseNumRe = (n) => `0*${escapeRegex(unpadPhase(n))}`;

/**
 * Requirement ids on a phase section's `**Requirements**:` line. Taken by shape,
 * not by splitting on commas: field roadmaps write prose there ("none of its own;
 * pulled forward from Phase 45 (`CI-01`)…", "seeding (replace …), TEST-01 (…)").
 * An id is a `CAT-01`-style token anywhere on the line, or a comma-separated item
 * that is a single token carrying a digit (`R1`, `REQ001`).
 */
function phaseRequirementIds(section) {
  const m = String(section || '').match(/^\*\*Requirements\*\*:[^\S\n]*([^\n]*)$/m)
    || String(section || '').match(/^\*\*Requirements:\*\*[^\S\n]*([^\n]*)$/m);
  if (!m) return [];
  const line = m[1].replace(/[[\]`]/g, ' ');
  const shaped = line.match(/\b[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-\d+[A-Za-z]?\b/g) || [];
  const tokens = line.split(',').map(s => s.trim()).filter(s => /^[A-Za-z][A-Za-z0-9._-]*\d[A-Za-z0-9._-]*$/.test(s));
  return [...new Set([...shaped, ...tokens])];
}

/** Phase numbers on a section's `**Depends on**:` line ("Phase 2, Phase 2.1" → ['2', '2.1']). */
function phaseDependencies(section) {
  const m = String(section || '').match(/(?:\*\*Depends on:\*\*|\*\*Depends on\*\*:)\s*([^\n]+)/i);
  if (!m) return [];
  return [...new Set([...m[1].matchAll(/\bPhase\s+(\d+[A-Z]?(?:\.\d+)*)/gi)].map(x => unpadPhase(x[1])))];
}

/** A phase's section in roadmap.md content, or null. Mirrors getRoadmapPhaseInternal. */
function roadmapPhaseSection(content, phaseNum) {
  const escaped = escapeRegex(unpadPhase(phaseNum));
  const header = content.match(new RegExp(`#{2,4}\\s*Phase\\s+0*${escaped}:\\s*([^\\n]+)`, 'i'));
  if (!header) return null;
  const rest = content.slice(header.index);
  const next = rest.match(/\n#{2,4}\s+Phase\s+\d/i);
  const section = content.slice(header.index, next ? header.index + next.index : content.length).trim();
  return { name: header[1].trim(), section };
}

/**
 * The requirement ids roadmap.md names for one phase: from its own `### Phase N:`
 * section, else from a `**Requirements:**` line under its checklist entry, before
 * the next "Phase <n>" (the layout older roadmaps use). `phase complete` and
 * `validate health --repair` read them here: their own search took the first
 * Requirements line after the first "Phase N" anywhere, which on the template's
 * layout (checklist above the sections) was phase 1's, and matched "05" to nothing.
 */
function roadmapRequirementIds(content, phaseNum) {
  const text = String(content || '');
  const sec = roadmapPhaseSection(text, phaseNum);
  if (sec) return phaseRequirementIds(sec.section);
  const start = text.search(new RegExp(`Phase\\s+${phaseNumRe(phaseNum)}(?![\\d.])`, 'i'));
  if (start < 0) return [];
  const rest = text.slice(start);
  const next = rest.slice(1).search(/Phase\s+\d/i);
  const span = next < 0 ? rest : rest.slice(0, next + 1);
  return phaseRequirementIds(span.replace(/^[ \t]+(?=\*\*Requirements)/gm, ''));
}

/** Lines of requirements.md that name one of `ids`, each with its indented continuation. */
function requirementLines(requirements, ids) {
  const lines = String(requirements || '').split('\n');
  const pick = new Set();
  const found = new Set();
  const patterns = ids.map(id => ({ id, re: new RegExp(`(^|[^A-Za-z0-9_-])${escapeRegex(id)}(?![A-Za-z0-9_-])`) }));
  lines.forEach((line, i) => {
    const hits = patterns.filter(p => p.re.test(line));
    if (!hits.length) return;
    for (const h of hits) found.add(h.id);
    pick.add(i);
    // A list item keeps its detail: the lines after it indented deeper than it.
    if (/^\s*[-*]\s/.test(line)) {
      const indent = line.length - line.trimStart().length;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (!l.trim() || l.length - l.trimStart().length <= indent) break;
        pick.add(j);
      }
    }
  });
  // A picked table row keeps its table's header and separator, so it still reads as a table.
  for (const i of [...pick]) {
    if (!/^\s*\|/.test(lines[i])) continue;
    let top = i;
    while (top > 0 && /^\s*\|/.test(lines[top - 1])) top--;
    if (top < i) pick.add(top);
    if (top + 1 < i && /^\s*\|[\s:|-]+\|\s*$/.test(lines[top + 1])) pick.add(top + 1);
  }
  return { lines: [...pick].sort((a, b) => a - b).map(i => lines[i]), missing: ids.filter(id => !found.has(id)) };
}

/**
 * Pure: the slice of `roadmap` and `requirements` for one phase.
 * `history` (roadmap-history.md text, or a function returning it) is consulted only
 * when the phase's section is a `roadmap compact` stub, to put its full section back.
 * @param {{roadmap: string, requirements: string|null, phase: string, planningRel?: string,
 *   history?: string|null|(() => string|null)}} args
 * @returns {{found: boolean, phase_number: string, phase_name?: string, content?: string,
 *   requirement_ids?: string[], missing_requirement_ids?: string[], depends_on?: string[],
 *   tokens?: number, whole_tokens?: number}}
 */
function buildRoadmapSlice({ roadmap, requirements, phase, planningRel = '.planning', history = null }) {
  const rm = toLf(roadmap);
  const req = requirements == null ? null : toLf(requirements);
  const target = roadmapPhaseSection(rm, phase);
  if (!target) return { found: false, phase_number: String(phase) };
  const { isCompactedSection, archivedPhaseSection } = require('./roadmap-compact.cjs');
  if (isCompactedSection(target.section)) {
    const full = archivedPhaseSection(typeof history === 'function' ? history() : history, phase);
    if (full) target.section = full;
  }

  const num = unpadPhase(phase);
  const phases = enumerateRoadmapPhases(rm);
  // Any one-character box: roadmaps mark work in flight `[~]` or `[-]` as well as `[ ]` / `[x]`.
  const checklist = rm.split('\n').filter(l => /^\s*-\s*\[[^\]]\]\s*\*\*Phase\s+\d/i.test(l)).map(l => l.trim());
  const thisLine = new RegExp(`\\*\\*Phase\\s+0*${escapeRegex(num)}\\s*:`, 'i');
  const index = (checklist.length ? checklist : phases.map(p => `- Phase ${p.number}: ${p.name}`))
    .map(l => (thisLine.test(l) || new RegExp(`^- Phase 0*${escapeRegex(num)}:`).test(l) ? `${l}  ← this phase` : l));

  const deps = phaseDependencies(target.section);
  const depLines = deps.map(d => {
    const p = phases.find(x => unpadPhase(x.number) === d);
    return p ? `- **Phase ${p.number}: ${p.name}** — ${p.goal || 'no goal line in roadmap.md'}` : `- **Phase ${d}** — not found in roadmap.md`;
  });

  const ids = phaseRequirementIds(target.section);
  let reqBody;
  let missing = [];
  if (req == null) reqBody = `_There is no \`${planningRel}/requirements.md\`._`;
  else if (!ids.length) reqBody = '_The roadmap names no requirement ids for this phase._';
  else {
    const r = requirementLines(req, ids);
    missing = r.missing;
    reqBody = (r.lines.length ? r.lines.join('\n') : '') + (missing.length ? `${r.lines.length ? '\n\n' : ''}_Not found in requirements.md: ${missing.join(', ')}._` : '');
  }

  const content = [
    `# Roadmap slice — Phase ${num}: ${target.name}`,
    '',
    `Generated by \`pan-tools roadmap slice ${num}\` from \`${planningRel}/roadmap.md\` and \`${planningRel}/requirements.md\`. It holds what work on this phase needs from those files; read the whole files only for something it leaves out.`,
    '',
    '## Every phase',
    '',
    ...index,
    '',
    '## This phase',
    '',
    target.section,
    '',
    '## Phases it depends on',
    '',
    ...(depLines.length ? depLines : ['_None._']),
    '',
    '## Its requirements',
    '',
    reqBody,
    '',
  ].join('\n');

  return {
    found: true,
    phase_number: num,
    phase_name: target.name,
    requirement_ids: ids,
    missing_requirement_ids: missing,
    depends_on: deps,
    content,
    tokens: Math.ceil(content.length / 4),
    whole_tokens: Math.ceil((rm.length + (req || '').length) / 4),
  };
}

/**
 * `roadmap slice <phase> [--write]` — the phase's slice; `--write` puts it at
 * `<phase dir>/<NN>-roadmap-slice.md` (the path the plan template's <context> names)
 * and prints the path and sizes.
 */
function cmdRoadmapSlice(cwd, phase, opts, raw) {
  const roadmap = safeReadFile(path.join(planningPath(cwd), ROADMAP_FILE));
  if (roadmap == null) { output({ found: false, error: 'roadmap.md not found' }, raw, ''); return; }
  const requirements = safeReadFile(path.join(planningPath(cwd), REQUIREMENTS_FILE));
  const history = () => safeReadFile(path.join(planningPath(cwd), require('./roadmap-compact.cjs').ROADMAP_HISTORY_FILE));
  const slice = buildRoadmapSlice({ roadmap, requirements, phase, planningRel: planningRel(), history });
  if (!slice.found) { output(slice, raw, ''); return; }
  const summary = {
    found: true, phase_number: slice.phase_number, phase_name: slice.phase_name,
    requirement_ids: slice.requirement_ids, missing_requirement_ids: slice.missing_requirement_ids,
    depends_on: slice.depends_on, tokens: slice.tokens, whole_tokens: slice.whole_tokens,
    smaller_pct: slice.whole_tokens ? Math.round(100 * (1 - slice.tokens / slice.whole_tokens)) : 0,
  };
  if (!opts || !opts.write) { output({ ...summary, content: slice.content }, raw, slice.content); return; }

  const dir = findPhaseInternal(cwd, phase);
  if (!dir || !dir.directory) {
    output({ ...summary, written: false, reason: 'no phase directory yet — create it first, or read the whole files' }, raw, '');
    return;
  }
  const rel = `${dir.directory}/${normalizePhaseName(phase)}${ROADMAP_SLICE_SUFFIX}`;
  const abs = path.join(cwd, rel);
  // Same bytes in the file's own line ending, and no write when nothing changed,
  // so regenerating at each workflow start leaves git alone.
  const existing = safeReadFile(abs);
  const next = withEol(slice.content, existing == null ? '\n' : dominantEol(existing));
  if (existing !== next) fs.writeFileSync(abs, next, 'utf-8');
  output({ ...summary, written: true, changed: existing !== next, path: rel }, raw, rel);
}

module.exports = {
  cmdRoadmapGetPhase,
  cmdRoadmapAnalyze,
  cmdRoadmapUpdatePlanProgress,
  cmdRoadmapSlice,
  syncRequirementCheckboxes,
  // Exported for testability
  enumerateRoadmapPhases,
  enrichPhaseWithDiskStatus,
  extractMilestones,
  computeRoadmapStats,
  buildRoadmapSlice,
  roadmapRequirementIds,
  roadmapPhaseSection,
  phaseRequirementIds,
  phaseDependencies,
  requirementLines,
  updateProgressTableRow,
  insertProgressTableRow,
  ROADMAP_SLICE_SUFFIX,
};

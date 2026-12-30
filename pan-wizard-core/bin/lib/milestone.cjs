/**
 * Milestone — Milestone and requirements lifecycle operations
 */

const fs = require('fs');
const path = require('path');
const { PHASES_DIR, MILESTONES_DIR, ROADMAP_FILE, REQUIREMENTS_FILE, STATE_FILE, isPlanFile } = require('./constants.cjs');
const { planningPath, phasesPath, filterPlanFiles, filterSummaryFiles, fileAccessible, planningRel, readMarkdownTables, tableCellText, replaceTableCell, localDay } = require('./utils.cjs');
const { output, error, isGitRepo, isGitIgnored, execGit, escapeRegex, loadConfig } = require('./core.cjs');
const { writeStateMd } = require('./state.cjs');

/**
 * Mark requirement IDs as complete in requirements.md checkboxes and traceability table.
 * @param {string} cwd - Working directory path
 * @param {string[]} reqIdsRaw - Array of requirement ID strings (e.g., ["REQ-01", "REQ-02"])
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @param {{release?: boolean}} [opts] - release: tick a requirement whose Status says Held
 * @returns {void}
 */
function cmdRequirementsMarkComplete(cwd, reqIdsRaw, raw, opts = {}) {
  if (!reqIdsRaw || reqIdsRaw.length === 0) {
    error('requirement IDs required. Usage: requirements mark-complete REQ-01,REQ-02 or REQ-01 REQ-02');
  }

  // Accept comma-separated, space-separated, or bracket-wrapped: [REQ-01, REQ-02]
  const reqIds = reqIdsRaw
    .join(' ')
    .replace(/[\[\]]/g, '')
    .split(/[,\s]+/)
    .map(id => id.trim())
    .filter(Boolean);

  if (reqIds.length === 0) {
    error('no valid requirement IDs found');
  }

  const reqPath = path.join(planningPath(cwd), REQUIREMENTS_FILE);
  let reqContent;
  try {
    reqContent = fs.readFileSync(reqPath, 'utf-8');
  } catch {
    // error key => exit 1: the caller asked to mark requirements complete and no
    // requirement was marked - the milestone record does not reflect the work.
    output({ updated: false, reason: 'requirements.md not found', error: 'requirements_not_found', ids: reqIds }, raw, 'no requirements file');
    return;
  }
  const updated = [];
  const notFound = [];
  const tableUpdated = [];
  const warnings = [];
  // A Held ruling (requirements reopen --hold) is not lifted by a plan that lists
  // the id: the executor calls this after every plan. --release lifts it.
  const holds = requirementHolds(reqContent);
  const held = [];

  for (const reqId of reqIds) {
    const h = holds.get(reqId.toLowerCase());
    if (h && h.kind === 'hold' && !opts.release) { held.push({ id: reqId, status: h.status }); continue; }
    let found = false;
    // Escape the requirement ID before interpolating into RegExp — an ID with
    // regex metacharacters otherwise crashes or mis-matches (M22, ADR audit
    // 2026-08). Matches the escapeRegex convention in phase-remove.cjs/knowledge.cjs.
    const reqEsc = escapeRegex(reqId);

    // Update checkbox: - [ ] **REQ-ID** -> - [x] **REQ-ID**
    const checkboxPattern = new RegExp(`(-\\s*\\[)[ ](\\]\\s*\\*\\*${reqEsc}\\*\\*)`, 'gi');
    if (checkboxPattern.test(reqContent)) {
      reqContent = reqContent.replace(checkboxPattern, '$1x$2');
      found = true;
    }

    // Update the traceability table: the Status column is found by its header, not
    // assumed to be the third (PAN-03), and a table PAN did not change is not
    // reported as updated.
    const row = markTraceabilityRows(reqContent, reqId);
    reqContent = row.content;
    if (row.changed) { found = true; tableUpdated.push(reqId); }
    if (row.noStatusColumn) warnings.push(`${reqId}: its traceability table has no Status column; the table was left unchanged`);
    else if (!row.rowFound && checkboxFound(reqContent, reqEsc)) warnings.push(`${reqId}: checked in the list but has no traceability table row`);

    if (found) {
      updated.push(reqId);
    } else {
      notFound.push(reqId);
    }
  }

  if (updated.length > 0) {
    try {
      fs.writeFileSync(reqPath, reqContent, 'utf-8');
    } catch (err) {
      output({ error: 'Failed to write requirements.md: ' + err.message }, raw);
      return;
    }
  }

  output({
    updated: updated.length > 0,
    marked_complete: updated,
    not_found: notFound,
    total: reqIds.length,
    table_updated: tableUpdated.length > 0,
    table_marked: tableUpdated,
    ...(held.length ? { held } : {}),
    ...(warnings.length ? { warnings } : {}),
  }, raw, `${updated.length}/${reqIds.length} requirements marked complete`);
}

/** A traceability Status value that already says done. */
const DONE_STATUS_RE = /^(?:complete[d]?|done|satisfied|shipped|verified|✅|✓)\b/i;

function checkboxFound(content, reqEsc) {
  return new RegExp(`-\\s*\\[[xX ]\\]\\s*\\*\\*${reqEsc}\\*\\*`, 'i').test(content);
}

/**
 * Set a requirement's Status cell to Complete in every traceability table that
 * lists it. The ID column is the one headed Req/Requirement/ID (else the first),
 * the Status column the one headed Status; a table without one is left alone.
 * @param {string} content - requirements.md
 * @param {string} reqId
 * @returns {{content: string, rowFound: boolean, changed: boolean, noStatusColumn: boolean}}
 */
function markTraceabilityRows(content, reqId) {
  const lines = content.split('\n');
  let rowFound = false, changed = false, noStatusColumn = false;
  for (const table of readMarkdownTables(content)) {
    let idCol = table.headers.findIndex((h) => /^(?:req(?:uirement)?s?(?:[\s-]*id)?|id)$/i.test(h));
    if (idCol < 0) idCol = 0;
    const statusCol = table.headers.findIndex((h) => /^status$/i.test(h));
    for (const row of table.rows) {
      if (tableCellText(row.cells[idCol]).toLowerCase() !== reqId.toLowerCase()) continue;
      rowFound = true;
      if (statusCol < 0) { noStatusColumn = true; continue; }
      if (DONE_STATUS_RE.test(tableCellText(row.cells[statusCol]))) continue;
      const next = replaceTableCell(lines[row.line], statusCol, 'Complete');
      if (next !== lines[row.line]) { lines[row.line] = next; changed = true; }
    }
  }
  return { content: changed ? lines.join('\n') : content, rowFound, changed, noStatusColumn };
}

// --- Requirement holds and reopening -----------------------------------------
//
// The traceability Status cell is the record of a ruling: `Held: <reason>` keeps a
// requirement open whatever completes, `Reopened: <reason>` with a Phase cell
// naming another phase keeps it open until that phase completes. `phase complete`
// and `validate health --repair` read these before they tick anything; an explicit
// `requirements mark-complete` still ticks (that is how a hold is released).

/** A Status value that keeps a requirement open whatever completes. */
const HOLD_STATUS_RE = /^(?:held|on[\s-]*hold|deferred|blocked)\b/i;
/** A Status value that hands a requirement to the phase its Phase cell names. */
const REOPEN_STATUS_RE = /^(?:reopened|moved)\b/i;

const unpadPhaseId = (n) => String(n).trim().replace(/^0+(?=\d)/, '').toLowerCase();

/** The column indexes of a traceability table: id, status and phase (-1 when absent). */
function traceabilityColumns(table) {
  let idCol = table.headers.findIndex((h) => /^(?:req(?:uirement)?s?(?:[\s-]*id)?|id)$/i.test(h));
  if (idCol < 0) idCol = 0;
  return {
    idCol,
    statusCol: table.headers.findIndex((h) => /^status$/i.test(h)),
    phaseCol: table.headers.findIndex((h) => /^phases?$/i.test(h)),
  };
}

/**
 * The phase numbers a Phase cell names ("Phase 3" → ['3'], "03, 5.1" → ['3', '5.1']),
 * unpadded and lower-cased, or null when it names none or a range ("3-5"), which
 * is never read as a move.
 */
function phaseCellNumbers(cell) {
  const text = tableCellText(cell);
  if (/\d\s*[-–]\s*\d/.test(text)) return null;
  const nums = [...text.matchAll(/(?<![A-Za-z0-9.])(\d+[A-Za-z]?(?:\.\d+)*)(?![\d])/g)].map((m) => unpadPhaseId(m[1]));
  return nums.length ? [...new Set(nums)] : null;
}

/**
 * Every requirement whose traceability Status records a hold or a reopening.
 * @param {string} content - requirements.md
 * @returns {Map<string, {id: string, kind: 'hold'|'reopened', status: string, phases: string[]|null}>} keyed by lower-cased id
 */
function requirementHolds(content) {
  const holds = new Map();
  for (const table of readMarkdownTables(String(content || ''))) {
    const { idCol, statusCol, phaseCol } = traceabilityColumns(table);
    if (statusCol < 0) continue;
    for (const row of table.rows) {
      const id = tableCellText(row.cells[idCol]);
      const status = tableCellText(row.cells[statusCol]);
      if (!id) continue;
      const kind = HOLD_STATUS_RE.test(status) ? 'hold' : REOPEN_STATUS_RE.test(status) ? 'reopened' : null;
      if (!kind) continue;
      holds.set(id.toLowerCase(), { id, kind, status, phases: phaseCol >= 0 ? phaseCellNumbers(row.cells[phaseCol]) : null });
    }
  }
  return holds;
}

/**
 * Why completing `phaseNum` must not tick `reqId`, or null when it may.
 * @returns {null|{reason: 'on_hold'|'moved', status: string, phases?: string[]}}
 */
function completionHold(holds, reqId, phaseNum) {
  const h = holds.get(String(reqId).toLowerCase());
  if (!h) return null;
  if (h.kind === 'hold') return { reason: 'on_hold', status: h.status };
  if (h.phases && !h.phases.includes(unpadPhaseId(phaseNum))) return { reason: 'moved', status: h.status, phases: h.phases };
  return null;
}

/** The reopened requirements whose Phase cell names `phaseNum`: completing it ticks them too. */
function reopenedForPhase(holds, phaseNum) {
  const want = unpadPhaseId(phaseNum);
  return [...holds.values()].filter((h) => h.kind === 'reopened' && h.phases && h.phases.includes(want)).map((h) => h.id);
}

/** A cell value from free text: one line, no unescaped pipe. */
const cellSafe = (s) => String(s).replace(/\s+/g, ' ').trim().replace(/\|/g, '/');

/**
 * Add `reqId` to the `**Requirements:**` line of phase `phaseNum`'s roadmap section.
 * @returns {{content: string, updated: boolean, reason?: string}}
 */
function addRequirementToRoadmapPhase(roadmap, phaseNum, reqId) {
  const { roadmapPhaseSection, phaseRequirementIds } = require('./roadmap.cjs');
  const sec = roadmapPhaseSection(roadmap, phaseNum);
  if (!sec) return { content: roadmap, updated: false, reason: 'phase_section_not_found' };
  if (phaseRequirementIds(sec.section).some((x) => x.toLowerCase() === reqId.toLowerCase())) return { content: roadmap, updated: false, reason: 'already_listed' };
  const at = roadmap.indexOf(sec.section);
  const lineRe = /^(\*\*Requirements(?::\*\*|\*\*:))([^\S\r\n]*)([^\r\n]*)/m;
  const m = sec.section.match(lineRe);
  if (at < 0 || !m) return { content: roadmap, updated: false, reason: 'no_requirements_line' };
  const value = m[3].trim();
  const empty = !value || /^(?:none|n\/a|tbd|-+|—)\.?$/i.test(value);
  const nextLine = m[1] + ' ' + (empty ? reqId : value.replace(/[,\s]+$/, '') + ', ' + reqId);
  const start = at + m.index;
  return { content: roadmap.slice(0, start) + nextLine + roadmap.slice(start + m[0].length), updated: true };
}

/**
 * `requirements reopen <ids> --reason R [--phase N] [--hold]`: untick a requirement
 * and record why. The checkbox is cleared; the traceability Status becomes
 * `Reopened: R` (or `Held: R`), the Phase cell names N, and N's roadmap section
 * lists the id, so its planner sees it and completing N ticks it again. A held
 * requirement stays open until `requirements mark-complete` ticks it.
 * @param {string} cwd
 * @param {string[]} idArgs - Requirement ids (comma- or space-separated)
 * @param {{reason?: string|null, phase?: string|null, hold?: boolean}} opts
 * @param {boolean} raw
 */
function cmdRequirementsReopen(cwd, idArgs, opts, raw) {
  const ids = (idArgs || []).join(' ').replace(/[[\]]/g, '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) error('requirement ID required. Usage: requirements reopen <id> --reason "..." [--phase N] [--hold]');
  const reason = opts.reason == null ? '' : cellSafe(opts.reason);
  if (!reason) error('--reason is required: requirements.md records why a requirement was reopened');
  const phase = opts.phase ? unpadPhaseId(String(opts.phase).replace(/^phase\s+/i, '')).toUpperCase() : null;
  if (opts.phase && !/^\d+[A-Za-z]?(?:\.\d+)*$/.test(phase)) error(`--phase must be a phase number, got "${opts.phase}"`);

  const reqPath = path.join(planningPath(cwd), REQUIREMENTS_FILE);
  let content;
  try { content = fs.readFileSync(reqPath, 'utf-8'); } catch {
    output({ updated: false, error: 'requirements_not_found', ids }, raw, 'no requirements file');
    return;
  }
  const label = opts.hold ? 'Held' : 'Reopened';
  const status = `${label}: ${reason}`;
  const reopened = [], unchecked = [], tableUpdated = [], notFound = [], warnings = [];
  for (const id of ids) {
    const esc = escapeRegex(id);
    let found = false;
    const box = new RegExp(`(-\\s*\\[)[xX](\\]\\s*\\*\\*${esc}\\*\\*)`, 'g');
    if (box.test(content)) { content = content.replace(box, '$1 $2'); unchecked.push(id); found = true; }
    else if (checkboxFound(content, esc)) found = true;

    const lines = content.split('\n');
    let rowFound = false, statusWritten = false;
    for (const table of readMarkdownTables(content)) {
      const { idCol, statusCol, phaseCol } = traceabilityColumns(table);
      for (const row of table.rows) {
        if (tableCellText(row.cells[idCol]).toLowerCase() !== id.toLowerCase()) continue;
        rowFound = true;
        if (statusCol < 0) continue;
        let line = replaceTableCell(lines[row.line], statusCol, status);
        if (phase && phaseCol >= 0) {
          const was = tableCellText(row.cells[phaseCol]);
          line = replaceTableCell(line, phaseCol, /^phase\b/i.test(was) || !was ? `Phase ${phase}` : phase);
        } else if (phase) {
          warnings.push(`${id}: its traceability table has no Phase column, so the move to phase ${phase} is not recorded and completing its old phase ticks it again; use --hold to keep it open`);
        }
        lines[row.line] = line;
        statusWritten = true;
      }
    }
    if (statusWritten) { content = lines.join('\n'); tableUpdated.push(id); found = true; }
    else if (rowFound) warnings.push(`${id}: its traceability table has no Status column, so the ${label.toLowerCase()} ruling is not recorded and \`phase complete\` may tick it again`);
    else if (found) warnings.push(`${id}: no traceability table row, so the ${label.toLowerCase()} ruling is not recorded and \`phase complete\` may tick it again`);
    if (found) reopened.push(id); else notFound.push(id);
  }

  let roadmapUpdated = [];
  if (phase && reopened.length > 0) {
    const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);
    let roadmap = null;
    try { roadmap = fs.readFileSync(roadmapPath, 'utf-8'); } catch { warnings.push(`${ROADMAP_FILE} not found: phase ${phase} does not list ${reopened.join(', ')}`); }
    if (roadmap !== null) {
      for (const id of reopened) {
        const r = addRequirementToRoadmapPhase(roadmap, phase, id);
        roadmap = r.content;
        if (r.updated) roadmapUpdated.push(id);
        else if (r.reason !== 'already_listed') warnings.push(`${id}: phase ${phase} has no ${r.reason === 'phase_section_not_found' ? 'section' : '**Requirements:** line'} in ${ROADMAP_FILE}; add the id there so its planner sees it`);
      }
      if (roadmapUpdated.length > 0) {
        try { fs.writeFileSync(roadmapPath, roadmap, 'utf-8'); } catch (e) { warnings.push(`${ROADMAP_FILE} could not be written: ${e.message}`); roadmapUpdated = []; }
      }
    }
  }

  if (reopened.length > 0) {
    try { fs.writeFileSync(reqPath, content, 'utf-8'); } catch (e) {
      output({ updated: false, error: 'Failed to write requirements.md: ' + e.message }, raw);
      return;
    }
  }
  output({
    updated: reopened.length > 0,
    reopened,
    held: !!opts.hold,
    status,
    phase,
    unchecked,
    table_updated: tableUpdated,
    roadmap_updated: roadmapUpdated,
    not_found: notFound,
    ...(reopened.length === 0 ? { error: 'requirement_not_found' } : {}),
    ...(warnings.length ? { warnings } : {}),
  }, raw, `${reopened.length}/${ids.length} requirements ${label.toLowerCase()}`);
}

/**
 * Gather phase/plan/task stats and accomplishments from all phase directories.
 * @param {string} cwd - Working directory path
 * @returns {{phaseCount: number, totalPlans: number, totalTasks: number, accomplishments: string[]}}
 */
function gatherMilestoneStats(cwd) {
  const phasesDirPath = phasesPath(cwd);
  let phaseCount = 0, totalPlans = 0, totalTasks = 0;
  const accomplishments = [];

  try {
    const entries = fs.readdirSync(phasesDirPath, { withFileTypes: true });
    const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort();

    for (const dirName of dirs) {
      phaseCount++;
      let phaseFiles;
      try {
        phaseFiles = fs.readdirSync(path.join(phasesDirPath, dirName));
      } catch {
        continue;
      }
      totalPlans += filterPlanFiles(phaseFiles).length;

      for (const sf of filterSummaryFiles(phaseFiles)) {
        try {
          const content = fs.readFileSync(path.join(phasesDirPath, dirName, sf), 'utf-8');
          const oneLiner = require('./commands.cjs').summaryOneLiner(content);
          if (oneLiner) accomplishments.push(oneLiner);
          // The templates' `- **Tasks:** N`; older summaries have a `## Task N` heading each.
          const tasks = content.match(/^-\s*\*\*Tasks:\*\*\s*(\d+)/m);
          totalTasks += tasks ? Number(tasks[1]) : (content.match(/##\s*Task\s*\d+/gi) || []).length;
        } catch { /* skip unreadable */ }
      }
    }
  } catch { /* phases dir missing */ }

  return { phaseCount, totalPlans, totalTasks, accomplishments };
}

/**
 * Archive milestone files (ROADMAP, REQUIREMENTS, audit) into the milestones directory.
 * @param {string} planningDir - Absolute path to .planning/
 * @param {string} version - Milestone version (e.g., "v1.0")
 * @param {string} archiveDir - Absolute path to milestones archive directory
 * @param {string} today - Date string (YYYY-MM-DD)
 * @param {string} milestoneName - Human-readable milestone name
 */
function archiveMilestoneFiles(planningDir, version, archiveDir, today, milestoneName) {
  const warnings = [];

  try {
    const roadmap = fs.readFileSync(path.join(planningDir, ROADMAP_FILE), 'utf-8');
    fs.writeFileSync(path.join(archiveDir, `${version}-roadmap.md`), roadmap, 'utf-8');
  } catch (e) {
    if (e.code !== 'ENOENT') warnings.push('roadmap: ' + e.message);
  }

  try {
    const req = fs.readFileSync(path.join(planningDir, REQUIREMENTS_FILE), 'utf-8');
    const header = `# Requirements Archive: ${version} ${milestoneName}\n\n**Archived:** ${today}\n**Status:** SHIPPED\n\nFor current requirements, see \`.planning/${REQUIREMENTS_FILE}\`.\n\n---\n\n`;
    fs.writeFileSync(path.join(archiveDir, `${version}-${REQUIREMENTS_FILE}`), header + req, 'utf-8');
  } catch (e) {
    if (e.code !== 'ENOENT') warnings.push('requirements: ' + e.message);
  }

  try {
    fs.renameSync(path.join(planningDir, `${version}-milestone-audit.md`), path.join(archiveDir, `${version}-milestone-audit.md`));
  } catch (e) {
    if (e.code !== 'ENOENT') warnings.push('audit: ' + e.message);
  }

  return { warnings };
}

/**
 * Build a milestone entry string for milestones.md.
 * @param {string} version - Milestone version
 * @param {string} name - Milestone name
 * @param {string} today - Date string
 * @param {{phaseCount: number, totalPlans: number, totalTasks: number, accomplishments: string[]}} stats
 * @returns {string}
 */
function createMilestoneEntry(version, name, today, stats) {
  const list = stats.accomplishments.map(item => `- ${item}`).join('\n');
  return `## ${version} ${name} (Shipped: ${today})\n\n**Phases completed:** ${stats.phaseCount} phases, ${stats.totalPlans} plans, ${stats.totalTasks} tasks\n\n**Key accomplishments:**\n${list || '- (none recorded)'}\n\n---\n\n`;
}

function cmdMilestoneComplete(cwd, version, options, raw) {
  if (!version || version.startsWith('-')) {
    error('version required for milestone complete (e.g., v1.0)');
  }

  const planningDir = planningPath(cwd);
  const statePath = path.join(planningDir, STATE_FILE);
  const milestonesPath = path.join(planningDir, 'milestones.md');
  const archiveDir = path.join(planningDir, MILESTONES_DIR);
  const today = localDay();
  const milestoneName = options.name || version;

  try {
    fs.mkdirSync(archiveDir, { recursive: true });
  } catch (e) {
    error(`Failed to create archive directory: ${e.message}`);
  }

  const stats = gatherMilestoneStats(cwd);
  const archiveResult = archiveMilestoneFiles(planningDir, version, archiveDir, today, milestoneName);

  // Create or extend the milestone entry in milestones.md
  const milestoneEntry = createMilestoneEntry(version, milestoneName, today, stats);
  try {
    let existing;
    try { existing = fs.readFileSync(milestonesPath, 'utf-8'); } catch { existing = null; }
    if (existing !== null) {
      // Newest first, as templates/milestone.md has it: before the first entry.
      const at = existing.search(/^## /m);
      fs.writeFileSync(milestonesPath, at === -1 ? existing + '\n' + milestoneEntry : `${existing.slice(0, at)}${milestoneEntry.trimEnd()}\n\n${existing.slice(at)}`, 'utf-8');
    } else {
      fs.writeFileSync(milestonesPath, `# Milestones\n\n${milestoneEntry}`, 'utf-8');
    }
  } catch (e) {
    error(`Failed to update milestones.md: ${e.message}`);
  }

  // Update state.md with milestone completion info
  try {
    let stateContent = fs.readFileSync(statePath, 'utf-8');
    stateContent = stateContent.replace(/(\*\*Status:\*\*[ \t]*).*/, `$1${version} milestone complete`);
    stateContent = stateContent.replace(/(\*\*Last Activity:\*\*[ \t]*).*/, `$1${today}`);
    stateContent = stateContent.replace(/(\*\*Last Activity Description:\*\*[ \t]*).*/, `$1${version} milestone completed and archived`);
    // The one writer that records the milestone (DD-3): generic state writes leave it alone.
    const { FM_KEYS } = require('./state.cjs');
    writeStateMd(statePath, stateContent, cwd, { owns: [...FM_KEYS.position, ...FM_KEYS.milestone], set: { milestone: version, milestone_name: milestoneName } });
  } catch { /* best-effort */ }

  // Archive phase directories if explicitly requested
  let phasesArchived = false;
  if (options.archivePhases) {
    try {
      const phaseArchiveDir = path.join(archiveDir, `${version}-${PHASES_DIR}`);
      fs.mkdirSync(phaseArchiveDir, { recursive: true });
      const phaseEntries = fs.readdirSync(phasesPath(cwd), { withFileTypes: true });
      const dirs = phaseEntries.filter(e => e.isDirectory()).map(e => e.name);
      for (const dirName of dirs) {
        fs.renameSync(path.join(phasesPath(cwd), dirName), path.join(phaseArchiveDir, dirName));
      }
      phasesArchived = dirs.length > 0;
    } catch { /* locked or missing */ }
  }

  const result = {
    version, name: milestoneName, date: today,
    phases: stats.phaseCount, plans: stats.totalPlans, tasks: stats.totalTasks,
    accomplishments: stats.accomplishments,
    archived: {
      roadmap: fileAccessible(path.join(archiveDir, `${version}-roadmap.md`)),
      requirements: fileAccessible(path.join(archiveDir, `${version}-${REQUIREMENTS_FILE}`)),
      audit: fileAccessible(path.join(archiveDir, `${version}-milestone-audit.md`)),
      phases: phasesArchived,
    },
    milestones_updated: true,
    state_updated: fileAccessible(statePath),
  };
  if (archiveResult.warnings.length > 0) {
    result.archive_warnings = archiveResult.warnings;
  }

  // Auto-commit + tag unless --no-commit, not a git repo, or the project keeps planning
  // files out of git (`commit_docs: false` or a gitignored planning tree), the rules
  // `phase complete` and `pan-tools commit` follow (this commit used to ignore both).
  const noCommit = options.noCommit
    || loadConfig(cwd).commit_docs === false
    || isGitIgnored(cwd, planningRel());
  if (!noCommit && isGitRepo(cwd)) {
    execGit(cwd, ['add', planningRel() + '/']);
    const commitMsg = `docs: milestone ${version} complete`;
    const commitResult = execGit(cwd, ['commit', '-m', commitMsg]);
    if (commitResult.exitCode === 0) {
      const hashResult = execGit(cwd, ['rev-parse', '--short', 'HEAD']);
      result.commit_hash = hashResult.exitCode === 0 ? hashResult.stdout : null;
      // Create tag. Signing is explicitly disabled: tag.gpgsign=true in user
      // config turns plain `git tag` into sign-or-fail in non-interactive runs.
      const tagName = `milestone-${version}`;
      const tagResult = execGit(cwd, ['-c', 'tag.gpgsign=false', 'tag', tagName]);
      result.tag = tagResult.exitCode === 0 ? tagName : null;
    }
  }

  output(result, raw);
}

module.exports = {
  cmdRequirementsMarkComplete,
  cmdMilestoneComplete,
  cmdRequirementsReopen,
  markTraceabilityRows,
  requirementHolds,
  completionHold,
  reopenedForPhase,
  addRequirementToRoadmapPhase,
};

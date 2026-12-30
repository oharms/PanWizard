/**
 * Phase / Remove — phase removal with renumbering cascade (directories, files,
 * roadmap references, state counts).
 * Extracted from phase.cjs (IMPROVEMENT-TODO P2 module decomposition);
 * phase.cjs re-exports the public pieces, so consumers are unaffected.
 */

const fs = require('fs');
const path = require('path');
const { escapeRegex, normalizePhaseName, comparePhaseNum, output, error } = require('./core.cjs');
const { writeStateMd, readStateSafe } = require('./state.cjs');
const { ROADMAP_FILE, STATE_FILE, isSummaryFile } = require('./constants.cjs');
const { planningPath, phasesPath, fileAccessible } = require('./utils.cjs');

/**
 * A regex source matching a phase number as any roadmap writes it: `phase insert` writes
 * padded decimals (`Phase 01.1`) and `phase add` unpadded integers (`Phase 3`), so "1.1"
 * must match both `1.1` and `01.1` (found by H7's property test: removing 1.1 deleted its
 * directory and left its roadmap section behind).
 * @param {string} num - a phase number, padded or not ("1.1", "01.1", "3")
 */
function phaseNumPattern(num) {
  const [int, ...rest] = String(num).split('.');
  return `0*${escapeRegex(String(parseInt(int, 10)))}${rest.map((d) => `\\.${escapeRegex(d)}`).join('')}`;
}

/** Write `next` in the style `matched` was written in: padded to two digits, or not. */
const samePadding = (matched, next) => (/^0\d/.test(matched) ? String(next).padStart(2, '0') : String(next));

/**
 * Delete a phase directory from disk.
 * @param {string} phaseDir - Absolute path to the phase directory to remove
 */
function removePhaseFromDisk(phaseDir) {
  try {
    fs.rmSync(phaseDir, { recursive: true, force: true });
  } catch (e) {
    return { removed: false, error: e.message || 'remove_failed' };
  }
  return { removed: true };
}

/**
 * Renumber sibling decimal phases after one is removed.
 *
 * Algorithm: When a decimal phase like 06.2 is removed, all higher-numbered
 * siblings under the same base integer (06.3, 06.4, ...) must be decremented
 * by 1 to fill the gap. We process in descending order to avoid directory
 * name collisions during rename (e.g. rename 06.4 -> 06.3 before 06.3 -> 06.2).
 *
 * @param {string} phasesDir - Absolute path to the phases directory
 * @param {string} baseInt - The integer portion of the removed phase (e.g. "06")
 * @param {number} removedDecimal - The decimal portion that was removed (e.g. 2)
 * @returns {{ renamedDirs: Array, renamedFiles: Array }}
 */
function renumberDecimalPhases(phasesDir, baseInt, removedDecimal) {
  const renamedDirs = [];
  const renamedFiles = [];

  try {
    const entries = fs.readdirSync(phasesDir, { withFileTypes: true });
    const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort((left, right) => comparePhaseNum(left, right));

    // Find sibling decimals with higher numbers than the removed one
    const decPattern = new RegExp(`^${escapeRegex(String(baseInt))}\\.(\\d+)((?:\\.\\d+)*)-(.+)$`);
    const toRename = [];
    for (const dir of dirs) {
      const decMatch = dir.match(decPattern);
      if (decMatch && parseInt(decMatch[1], 10) > removedDecimal) {
        toRename.push({ dir, oldDecimal: parseInt(decMatch[1], 10), nested: decMatch[2], slug: decMatch[3] });
      }
    }

    // Sort descending so higher-numbered dirs are renamed first,
    // preventing collisions (e.g. 06.4 -> 06.3 before 06.3 -> 06.2)
    toRename.sort((left, right) => right.oldDecimal - left.oldDecimal);

    for (const item of toRename) {
      const newDecimal = item.oldDecimal - 1;
      const oldPhaseId = `${baseInt}.${item.oldDecimal}`;
      const newPhaseId = `${baseInt}.${newDecimal}`;
      const newDirName = `${newPhaseId}${item.nested}-${item.slug}`;

      // Rename the directory itself (e.g. 06.3-foo -> 06.2-foo)
      fs.renameSync(path.join(phasesDir, item.dir), path.join(phasesDir, newDirName));
      renamedDirs.push({ from: item.dir, to: newDirName });

      // Rename files inside that contain the old phase ID prefix
      const dirFiles = fs.readdirSync(path.join(phasesDir, newDirName));
      for (const file of dirFiles) {
        // Files may have phase prefix like "06.2-01-plan.md"
        if (file.includes(oldPhaseId)) {
          const newFileName = file.replace(oldPhaseId, newPhaseId);
          fs.renameSync(
            path.join(phasesDir, newDirName, file),
            path.join(phasesDir, newDirName, newFileName)
          );
          renamedFiles.push({ from: file, to: newFileName });
        }
      }
    }
  } catch (e) {
    return { renamedDirs, renamedFiles, error: `Partial rename: ${e.message}` };
  }

  return { renamedDirs, renamedFiles };
}

/**
 * Collect phase directories that need renumbering (integer > removedInt).
 * @param {string[]} dirs - Sorted directory names
 * @param {number} removedInt - Removed phase integer
 * @returns {Array} Items to rename, sorted descending to avoid collisions
 */
function collectDirsToRenumber(dirs, removedInt) {
  const toRename = [];
  for (const dir of dirs) {
    const dirMatch = dir.match(/^(\d+)([A-Z])?(?:\.(\d+))?-(.+)$/i);
    if (!dirMatch) continue;
    const dirInt = parseInt(dirMatch[1], 10);
    if (dirInt > removedInt) {
      toRename.push({
        dir, oldInt: dirInt,
        letter: dirMatch[2] ? dirMatch[2].toUpperCase() : '',
        decimal: dirMatch[3] ? parseInt(dirMatch[3], 10) : null,
        slug: dirMatch[4],
      });
    }
  }
  toRename.sort((left, right) => {
    if (left.oldInt !== right.oldInt) return right.oldInt - left.oldInt;
    return (right.decimal || 0) - (left.decimal || 0);
  });
  return toRename;
}

/**
 * Rename a single phase directory and its internal files.
 * @param {string} phasesDir - Phases directory path
 * @param {Object} item - Rename item from collectDirsToRenumber
 * @param {Array} renamedDirs - Accumulator for renamed dirs
 * @param {Array} renamedFiles - Accumulator for renamed files
 */
function renamePhaseDir(phasesDir, item, renamedDirs, renamedFiles) {
  const newPadded = String(item.oldInt - 1).padStart(2, '0');
  const oldPadded = String(item.oldInt).padStart(2, '0');
  const suffix = (item.letter || '') + (item.decimal !== null ? `.${item.decimal}` : '');
  const oldPrefix = oldPadded + suffix;
  const newPrefix = newPadded + suffix;
  const newDirName = `${newPrefix}-${item.slug}`;

  fs.renameSync(path.join(phasesDir, item.dir), path.join(phasesDir, newDirName));
  renamedDirs.push({ from: item.dir, to: newDirName });

  for (const file of fs.readdirSync(path.join(phasesDir, newDirName))) {
    if (file.startsWith(oldPrefix)) {
      const newFileName = newPrefix + file.slice(oldPrefix.length);
      fs.renameSync(path.join(phasesDir, newDirName, file), path.join(phasesDir, newDirName, newFileName));
      renamedFiles.push({ from: file, to: newFileName });
    }
  }
}

/**
 * Renumber integer phases (and their decimal/letter children) after one is removed.
 *
 * Algorithm: When an integer phase like 05 is removed, all phases with a higher
 * integer base (06, 06.1, 06A, 07, ...) must be decremented by 1. We process
 * in descending order to avoid directory name collisions during the rename
 * cascade (e.g. rename 07 -> 06 before 06 -> 05). Each directory and its
 * contained files with the old phase prefix are renamed to reflect the new number.
 *
 * @param {string} phasesDir - Absolute path to the phases directory
 * @param {number} removedInt - The integer phase number that was removed
 * @returns {{ renamedDirs: Array, renamedFiles: Array }}
 */
function renumberIntegerPhases(phasesDir, removedInt) {
  const renamedDirs = [];
  const renamedFiles = [];
  try {
    const entries = fs.readdirSync(phasesDir, { withFileTypes: true });
    const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort((a, b) => comparePhaseNum(a, b));
    const toRename = collectDirsToRenumber(dirs, removedInt);
    for (const item of toRename) renamePhaseDir(phasesDir, item, renamedDirs, renamedFiles);
  } catch (e) {
    return { renamedDirs, renamedFiles, error: `Partial rename: ${e.message}` };
  }
  return { renamedDirs, renamedFiles };
}

/**
 * Remove one phase's section from roadmap text. The section runs from its `Phase N:` heading
 * to the first line outside a code fence that is another phase heading, a heading at the
 * section's own level or above (`## Progress`, a milestone group), a `</details>` that closes
 * an enclosing block, or a collapsed milestone's `<details>` (its `<summary>` names a version
 * or a phase range). Any other `<details>` block the section opens and closes itself is part
 * of it. Running to the end of the file deleted `## Progress` with the last phase and the next
 * milestone group's heading with a group's last phase; a line-blind bound stopped at a
 * `# comment` or `## Usage` inside a fenced block.
 * @param {string} content - roadmap.md text (LF or CRLF; line endings are kept)
 * @param {string} phaseNum - the phase number as written in its heading
 * @returns {string} the text without that section (unchanged when no heading matches)
 */
function removePhaseSection(content, phaseNum) {
  const lines = content.split('\n');
  const fenced = new Array(lines.length).fill(false);
  // A fence line with an info string opens a block, even inside another (a nested example);
  // a bare one closes the innermost block it can close. A block never closed stays unfenced.
  for (let i = 0, stack = []; i < lines.length; i++) {
    const f = lines[i].match(/^\s{0,3}(`{3,}|~{3,})(.*)/);
    if (!f) continue;
    const top = stack[stack.length - 1];
    if (top && !f[2].trim() && f[1][0] === top.fence[0] && f[1].length >= top.fence.length) {
      stack.pop();
      fenced.fill(true, top.open, i + 1);
    } else if (!top || f[2].trim()) stack.push({ fence: f[1], open: i });
  }
  const headRe = new RegExp(`^(#{2,4})\\s*Phase\\s+${phaseNumPattern(phaseNum)}\\s*:`, 'i');
  const start = lines.findIndex((l, i) => !fenced[i] && headRe.test(l));
  if (start === -1) return content;
  const levelEndRe = new RegExp(`^#{1,${lines[start].match(headRe)[1].length}}\\s`);
  const endsSection = (i) => !fenced[i] && (/^#{2,4}\s*Phase\s+\d/i.test(lines[i]) || levelEndRe.test(lines[i]));
  const opens = (i) => !fenced[i] && /^\s*<details\b/i.test(lines[i]);
  const closes = (i) => !fenced[i] && /^\s*<\/details\b/i.test(lines[i]);
  const oneLine = (i) => /<\/details\s*>/i.test(lines[i]);
  // A collapsed milestone's <summary> names its version or phase range ("v1.0 MVP (Phases 1-4)").
  const milestone = (i) => /<summary>[^<]*\b(?:v\d+\.\d+|phases\s+\d)/i.test(`${lines[i]} ${lines[i + 1] || ''}`);
  // A <details> closed before anything that ends the section is the section's own block.
  const ownBlock = (at) => {
    for (let i = at + 1, d = 0; i < lines.length; i++) {
      if (endsSection(i)) return false;
      if (opens(i) && !oneLine(i)) d++;
      else if (closes(i)) { if (d === 0) return true; d--; }
    }
    return false;
  };
  let end = start + 1;
  for (let depth = 0; end < lines.length; end++) {
    if (endsSection(end)) break;
    if (opens(end)) {
      if (depth === 0 && milestone(end)) break;
      if (oneLine(end)) continue;
      if (depth > 0 || ownBlock(end)) { depth++; continue; }
      break;
    }
    if (closes(end)) { if (depth > 0) { depth--; continue; } break; }
  }
  const toEof = end === lines.length;
  lines.splice(start, end - start);
  let out = lines.join('\n');
  // A section that ran to the end of the file took the final line ending with it.
  if (toEof && content.endsWith('\n')) {
    out = out.replace(/\r$/, '');
    if (!out.endsWith('\n')) out += content.endsWith('\r\n') ? '\r\n' : '\n';
  }
  return out;
}

/**
 * Rewrite roadmap.md after a phase is removed: delete the target section,
 * remove checkbox/table references, and renumber subsequent phase references.
 *
 * @param {string} cwd - Working directory path
 * @param {string} phaseNum - The phase number that was removed (as originally specified)
 * @param {boolean} isDecimal - Whether the removed phase was a decimal phase
 * @param {string} normalized - The zero-padded normalized phase number
 */
function updateRoadmapAfterRemoval(cwd, phaseNum, isDecimal, normalized) {
  const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);
  let roadmapContent;
  try {
    roadmapContent = fs.readFileSync(roadmapPath, 'utf-8');
  } catch { return; }

  roadmapContent = removePhaseSection(roadmapContent, phaseNum);
  const targetEscaped = phaseNumPattern(phaseNum);

  // Remove checkbox list items referencing this phase
  const checkboxPattern = new RegExp(`\\n?-\\s*\\[[ x]\\]\\s*.*Phase\\s+${targetEscaped}[:\\s][^\\n]*`, 'gi');
  roadmapContent = roadmapContent.replace(checkboxPattern, '');

  // Remove progress table rows referencing this phase
  const tableRowPattern = new RegExp(`\\n?\\|\\s*${targetEscaped}\\.?\\s[^|]*\\|[^\\n]*`, 'gi');
  roadmapContent = roadmapContent.replace(tableRowPattern, '');

  // For integer phase removal, renumber all references to subsequent phases.
  // Walk UP from removedInt+1, decrementing each by 1. A downward walk re-hits its
  // own output (10->9, then that 9 and the real 9 ->8), so every later phase
  // collapsed onto the removed number.
  if (!isDecimal) {
    const removedInt = parseInt(normalized, 10);

    // Reasonable upper bound for phase numbers
    const maxPhase = 99;
    // Floor the loop independently of removedInt. cmdPhaseRemove rejects a phase
    // below 1 before we get here, but this function is also reachable directly,
    // and an unbounded lower end is how `phase remove -1234567890` turned into
    // ~1.2 billion regex passes. The loop can now never exceed maxPhase steps.
    const stopAt = Math.max(removedInt, 0);
    for (let oldNum = stopAt + 1; oldNum <= maxPhase; oldNum++) {
      const newNum = oldNum - 1;
      const oldStr = String(oldNum);
      const newStr = String(newNum);
      const oldPad = oldStr.padStart(2, '0');
      const newPad = newStr.padStart(2, '0');

      // Phase headings: ## Phase 18: or ### Phase 18.1: -> ## Phase 17: / ### Phase 17.1:
      roadmapContent = roadmapContent.replace(
        new RegExp(`(#{2,4}\\s*Phase\\s+)(0*)${oldStr}((?:\\.\\d+)?\\s*:)`, 'gi'),
        (_, head, zeros, tail) => `${head}${samePadding(zeros + oldStr, newNum)}${tail}`
      );

      // Inline phase references: "Phase 18:", "Phase 18 " or "Phase 18.1:" -> "Phase 17..."
      roadmapContent = roadmapContent.replace(
        new RegExp(`(Phase\\s+)(0*)${oldStr}((?:\\.\\d+)?[:\\s])`, 'g'),
        (_, head, zeros, tail) => `${head}${samePadding(zeros + oldStr, newNum)}${tail}`
      );

      // Plan references in padded form: 18-01 / 18.1-01 -> 17-01 / 17.1-01, never inside a date (2026-10-01)
      roadmapContent = roadmapContent.replace(
        new RegExp(`(?<![\\d.-])${oldPad}((?:\\.\\d+)?)-(\\d{2})(?!\\d)`, 'g'),
        `${newPad}$1-$2`
      );

      // Progress table row numbers: | 18. or | 18.1. -> | 17. / | 17.1.
      roadmapContent = roadmapContent.replace(
        new RegExp(`(\\|\\s*)(0*)${oldStr}((?:\\.\\d+)?)\\.\\s`, 'g'),
        (_, head, zeros, dec) => `${head}${samePadding(zeros + oldStr, newNum)}${dec}. `
      );

      // Depends-on references: "Depends on:** Phase 18" -> "Phase 17"
      roadmapContent = roadmapContent.replace(
        new RegExp(`(Depends on:\\*\\*\\s*Phase\\s+)(0*)${oldStr}\\b`, 'gi'),
        (_, head, zeros) => `${head}${samePadding(zeros + oldStr, newNum)}`
      );
    }
  } else {
    // Decimal removal: the siblings above it move down one (06.3 -> 06.2), as their
    // directories already did. Upward, so a renamed reference is never renamed twice.
    const cut = normalized.lastIndexOf('.');
    const base = escapeRegex(normalized.slice(0, cut).replace(/^0+(?=\d)/, ''));
    for (let dec = parseInt(normalized.slice(cut + 1), 10) + 1; dec <= 99; dec++) {
      const was = `(0*${base})\\.${dec}`;
      roadmapContent = roadmapContent
        .replace(new RegExp(`(Phase\\s+)${was}((?:\\.\\d+)*[:\\s])`, 'gi'), (_, head, int, tail) => `${head}${int}.${dec - 1}${tail}`)
        .replace(new RegExp(`(\\|\\s*)${was}((?:\\.\\d+)*)\\.\\s`, 'g'), (_, head, int, nested) => `${head}${int}.${dec - 1}${nested}. `)
        .replace(new RegExp(`(?<![\\d.-])${was}((?:\\.\\d+)*)-(\\d{2})(?!\\d)`, 'g'), (_, int, nested, plan) => `${int}.${dec - 1}${nested}-${plan}`);
    }
  }

  try { fs.writeFileSync(roadmapPath, roadmapContent, 'utf-8'); } catch { /* best-effort */ }
}

/** The phases nested under a decimal one (5.1.1 under 5.1), from directories and roadmap headings. */
function findNestedPhases(phasesDir, roadmapPath, num) {
  const esc = escapeRegex(num);
  const found = new Set();
  try {
    for (const name of fs.readdirSync(phasesDir)) {
      const m = name.match(new RegExp(`^0*(${esc}(?:\\.\\d+)+)(?:-|$)`));
      if (m) found.add(m[1]);
    }
  } catch { /* no phases directory */ }
  let text = '';
  try { text = fs.readFileSync(roadmapPath, 'utf8'); } catch { /* unreadable: directories alone */ }
  for (const m of text.matchAll(new RegExp(`^#{2,4}\\s*Phase\\s+0*(${esc}(?:\\.\\d+)+)\\s*:`, 'gim'))) found.add(m[1]);
  return [...found].sort(comparePhaseNum);
}

/**
 * The decimal phases inserted after an integer phase, from its directories and its
 * roadmap headings (a phase can be in the roadmap before it has a directory).
 * @param {string} phasesDir - the phases directory
 * @param {string} roadmapPath - roadmap.md
 * @param {number} baseInt - the integer phase
 * @returns {{num: string, dir: string|null}[]} in numeric order, e.g. [{num: '3.1', dir: '03.1-fix'}]
 */
function findDecimalPhases(phasesDir, roadmapPath, baseInt) {
  const found = new Map();
  const dirRe = new RegExp(`^0*${baseInt}\\.(\\d+)(?:-|$)`);
  try {
    for (const entry of fs.readdirSync(phasesDir, { withFileTypes: true })) {
      const m = entry.isDirectory() && entry.name.match(dirRe);
      if (m) found.set(Number(m[1]), entry.name);
    }
  } catch { /* no phases directory: the roadmap alone decides */ }
  let text = '';
  try { text = fs.readFileSync(roadmapPath, 'utf8'); } catch { /* unreadable: directories alone */ }
  for (const m of text.matchAll(new RegExp(`^#{2,4}\\s*Phase\\s+0*${baseInt}\\.(\\d+)\\s*:`, 'gim'))) {
    if (!found.has(Number(m[1]))) found.set(Number(m[1]), null);
  }
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([dec, dir]) => ({ num: `${baseInt}.${dec}`, dir }));
}

/**
 * Remove a phase directory, renumber subsequent phases, and update ROADMAP/STATE.
 * An integer phase that still has decimal phases is refused unless `withDecimals`.
 * @param {string} cwd - Working directory path
 * @param {string} targetPhase - Phase number to remove
 * @param {Object} options - Options (force: skip executed-work check; withDecimals: remove
 *   the integer phase's decimal phases with it)
 * @param {boolean} raw - If true, output raw value instead of JSON
 * @returns {void}
 */
function cmdPhaseRemove(cwd, targetPhase, options, raw) {
  if (!targetPhase) {
    error('phase number required for phase remove');
  }

  // Validate the identifier BEFORE touching the roadmap or any directory.
  // normalizePhaseName does not validate — it returns its input unchanged when
  // PHASE_NUM_RE does not match — so a bad argument used to reach the renumber
  // logic and do real damage, in both cases reporting success and exiting 0:
  //   `phase remove 0`      renumbered EVERY roadmap heading down to "Phase 0"
  //                         (the renumber loop then ran down from 99 and re-hit
  //                         its own output, collapsing 3->2->1->0) and renamed
  //                         every phase directory one lower.
  //   `phase remove -1e9`   spun that same loop ~1.2 billion times, each pass
  //                         running several regex replaces over the roadmap —
  //                         hours of CPU, no output, no way to tell it was stuck.
  // Phases are numbered from 1, so anything below that is a typo, never a target.
  const phaseIdent = String(targetPhase).trim();
  if (!/^\d+[A-Za-z]?(?:\.\d+)*$/.test(phaseIdent) || parseInt(phaseIdent, 10) < 1) {
    error(`invalid phase number: ${targetPhase} (expected a phase numbered from 1, e.g. 3, 3A or 3.1)`);
  }

  const roadmapPath = path.join(planningPath(cwd), ROADMAP_FILE);
  const phasesDir = phasesPath(cwd);
  const force = options.force || false;

  if (!fileAccessible(roadmapPath)) {
    error('roadmap.md not found');
  }

  // Normalize the target
  const normalized = normalizePhaseName(targetPhase);
  const isDecimal = targetPhase.includes('.');

  // Find and validate target directory
  let targetDir = null;
  try {
    const entries = fs.readdirSync(phasesDir, { withFileTypes: true });
    const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort((left, right) => comparePhaseNum(left, right));
    targetDir = dirs.find(dir => dir.startsWith(normalized + '-') || dir === normalized);
  } catch {
    // Phases directory does not exist; targetDir remains null
  }

  // Refuse a phase that exists nowhere. A phase CAN legitimately have a roadmap
  // entry and no directory yet (planned, not scaffolded), so only refuse when it
  // is in neither place. Previously this reported {removed: <n>} with exit 0 for
  // a phase that was never there, and claimed roadmap.md and state.md had been
  // rewritten — an orchestrator reads that as "it is gone" and moves on.
  if (!targetDir) {
    let roadmapText = '';
    try {
      roadmapText = fs.readFileSync(roadmapPath, 'utf8');
    } catch { /* unreadable roadmap is reported below as not-found */ }
    const displayNum = escapeRegex(String(parseInt(phaseIdent, 10)) + (phaseIdent.includes('.') ? '.' + phaseIdent.split('.').slice(1).join('.') : ''));
    const inRoadmap = new RegExp(`^#{2,4}\\s*Phase\\s+0*${displayNum}(\\D|$)`, 'im').test(roadmapText);
    if (!inRoadmap) {
      error(`Phase ${targetPhase} not found — no phase directory and no roadmap entry`);
    }
  }

  // An integer phase's decimal phases (3.1, 3.2 …) were inserted after it. Removing the
  // integer alone orphaned them: they stayed on disk and in the roadmap and, once the
  // phases above were renumbered, read as decimals of a different phase, listed before
  // their new base. So they go with it only when asked; otherwise refuse, naming them.
  if (isDecimal) {
    const child = findNestedPhases(phasesDir, roadmapPath, normalized.replace(/^0+(?=\d)/, ''));
    if (child.length) error(`Phase ${targetPhase} has phases ${child.join(', ')} inserted after it. Remove them first.`);
  }
  const decimals = isDecimal ? [] : findDecimalPhases(phasesDir, roadmapPath, parseInt(normalized, 10));
  if (decimals.length && !options.withDecimals) {
    error(`Phase ${targetPhase} has decimal phases ${decimals.map((d) => d.num).join(', ')} inserted after it. Remove them first, or pass --with-decimals to remove them with it.`);
  }
  if (!force) {
    for (const d of decimals) {
      const executed = d.dir ? require('./utils.cjs').countSummarizedPlans(fs.readdirSync(path.join(phasesDir, d.dir))) : 0;
      if (executed) error(`Phase ${d.num} has ${executed} executed plan(s). Use --force to remove anyway.`);
    }
  }

  // Check for executed work (summary.md files)
  if (targetDir && !force) {
    const targetPath = path.join(phasesDir, targetDir);
    const files = fs.readdirSync(targetPath);
    const executed = require('./utils.cjs').countSummarizedPlans(files);
    if (executed > 0) {
      error(`Phase ${targetPhase} has ${executed} executed plan(s). Use --force to remove anyway.`);
    }
  }

  // --with-decimals: every check has passed, so remove the decimals first, highest first,
  // which leaves no sibling above any of them to renumber.
  const removedDecimals = [];
  for (const d of decimals.slice().reverse()) {
    if (d.dir) removePhaseFromDisk(path.join(phasesDir, d.dir));
    updateRoadmapAfterRemoval(cwd, d.num, true, normalizePhaseName(d.num));
    updateStateAfterPhaseRemoval(cwd);
    removedDecimals.unshift(d.num);
  }

  // Delete target directory
  let removeWarning = null;
  if (targetDir) {
    const removeResult = removePhaseFromDisk(path.join(phasesDir, targetDir));
    if (!removeResult.removed) {
      removeWarning = removeResult.error;
    }
  }

  // Renumber subsequent phases using the appropriate strategy
  let renamedDirs = [];
  let renamedFiles = [];

  let renameError = null;
  if (isDecimal) {
    // Decimal removal: renumber sibling decimals (e.g., removing 06.2 -> 06.3 becomes 06.2)
    // The last part is the one that moves: removing 5.1.1 renumbers 5.1.2, never 5.2.
    const cut = normalized.lastIndexOf('.');
    const result = renumberDecimalPhases(phasesDir, normalized.slice(0, cut), parseInt(normalized.slice(cut + 1), 10));
    renamedDirs = result.renamedDirs;
    renamedFiles = result.renamedFiles;
    renameError = result.error || null;
  } else {
    // Integer removal: renumber all subsequent integer phases
    const removedInt = parseInt(normalized, 10);
    const result = renumberIntegerPhases(phasesDir, removedInt);
    renamedDirs = result.renamedDirs;
    renamedFiles = result.renamedFiles;
    renameError = result.error || null;
  }

  // Update roadmap.md: remove section and renumber references
  updateRoadmapAfterRemoval(cwd, targetPhase, isDecimal, normalized);

  // Update state.md phase count
  const stateUpdated = updateStateAfterPhaseRemoval(cwd);

  const result = {
    removed: targetPhase,
    directory_deleted: targetDir || null,
    renamed_directories: renamedDirs,
    renamed_files: renamedFiles,
    roadmap_updated: true,
    state_updated: stateUpdated,
  };
  if (removedDecimals.length) result.removed_decimals = removedDecimals;
  if (renameError) result.rename_warning = renameError;
  if (removeWarning) result.remove_warning = removeWarning;

  output(result, raw);
}

/**
 * Decrement phase count in state.md after a phase is removed.
 * @param {string} cwd - Working directory path
 * @returns {boolean} true if state.md was updated
 */
function updateStateAfterPhaseRemoval(cwd) {
  return adjustStatePhaseCount(cwd, -1);
}

/**
 * Move state.md's phase count (`Total Phases`, and the Y of `Phase: X of Y`) by `delta`,
 * never below zero. `phase add` and `phase insert` pass 1: only removal used to count, so
 * adding a phase and removing it again ended one short.
 */
function adjustStatePhaseCount(cwd, delta) {
  const statePath = path.join(planningPath(cwd), STATE_FILE);
  const content = readStateSafe(statePath);
  if (content === null) return false;

  let updated = content;
  const moved = (n) => Math.max(0, parseInt(n, 10) + delta);
  const totalPattern = /(\*\*Total Phases:\*\*[ \t]*)(\d+)/;
  const totalMatch = updated.match(totalPattern);
  if (totalMatch) {
    updated = updated.replace(totalPattern, `$1${moved(totalMatch[2])}`);
  }
  // The "Phase: X of Y" line
  const ofPattern = /(\bof\s+)(\d+)(\s*(?:\(|phases?))/i;
  const ofMatch = updated.match(ofPattern);
  if (ofMatch) {
    updated = updated.replace(ofPattern, `$1${moved(ofMatch[2])}$3`);
  }
  if (delta > 0 && updated === content) return false;
  writeStateMd(statePath, updated, cwd);
  return true;
}

module.exports = {
  removePhaseFromDisk,
  renumberDecimalPhases,
  collectDirsToRenumber,
  renamePhaseDir,
  renumberIntegerPhases,
  removePhaseSection,
  updateRoadmapAfterRemoval,
  cmdPhaseRemove,
  updateStateAfterPhaseRemoval,
  adjustStatePhaseCount,
};

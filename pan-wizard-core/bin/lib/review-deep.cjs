/**
 * Review-Deep — security + cross-check review data layer (Spec B v2 Y-2, v3.2).
 *
 * Orchestration sequence:
 *   1. pan-reviewer (already shipped)   — convention/style findings
 *   2. pan-hardener  (new, this wave)   — OWASP Top 10 + STRIDE audit
 *   3. pan-meta-reviewer (new)          — flags things (1) and (2) missed
 *
 * This module provides the DATA LAYER only:
 *   - parseReviewFindings(markdown) — extract structured findings from
 *     either a reviewer/hardener/meta-reviewer markdown output
 *   - mergeReviews(reviewer, hardener, meta) — merge the three findings
 *     sets into one consolidated list + conflict table
 *   - writeDeepReview(cwd, phaseNum, payload) — serialize the merged output
 *     to .planning/reviews/<N>/deep-review.md
 *
 * It used to publish each merge to a `review-handoff` bus channel that nothing read;
 * deep-review.md is the record (program L7).
 */

const fs = require('fs');
const path = require('path');
const { output, error, safeReadFile, toPosix, escapeTableCell } = require('./core.cjs');
const { planningPath } = require('./utils.cjs');
const { findVerdictBlocks, validateVerdict } = require('./verdict.cjs');

const REVIEWS_DIR = 'reviews';
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const SEVERITY_WEIGHT = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

function reviewsDir(cwd) {
  return path.join(planningPath(cwd), REVIEWS_DIR);
}

/**
 * Parse structured findings from reviewer/hardener/meta-reviewer markdown.
 *
 * Expected format: each finding is a bullet under a `## Findings` heading
 * with the shape:
 *   - **[SEVERITY] category** — description. File: `path:line` — rationale.
 *
 * Recognized severities (case-insensitive): critical, high, medium, low, info.
 * Missing severity defaults to `info`.
 *
 * A report that ends with a valid `pan-verdict` block (verdict.cjs) is read from
 * the block instead. pan-reviewer's report puts its findings in tables under
 * `### Findings`, which the bullet grammar above never matched, so before the
 * block existed the reviewer half of every deep review merged as zero findings.
 *
 * @param {string} content - Full markdown content
 * @param {string} source - Label for finding.source (e.g. "reviewer", "hardener")
 * @returns {Array<Object>}
 */
function parseReviewFindings(content, source) {
  if (typeof content !== 'string' || !content) return [];
  const fromBlock = findingsFromVerdictBlock(content, source);
  if (fromBlock) return fromBlock;
  const findings = [];
  const lines = content.split('\n');
  let inFindings = false;
  for (const line of lines) {
    if (/^##\s+Findings\s*$/i.test(line)) { inFindings = true; continue; }
    if (inFindings && /^##\s+/.test(line)) { inFindings = false; continue; }
    if (!inFindings) continue;

    const m = line.match(/^-\s+(?:\*\*\[(critical|high|medium|low|info)\]\s*([^*]*?)\*\*\s*[-—:]\s*)?(.+)$/i);
    if (!m) continue;
    const severity = (m[1] || 'info').toLowerCase();
    const category = (m[2] || 'general').trim();
    const rest = m[3].trim();

    // Optional `File: path:line — rationale.`
    const fileMatch = rest.match(/File:\s*`?([^:`\s]+)(?::(\d+))?`?\s*[-—]?\s*(.*)$/i);
    const description = fileMatch ? rest.slice(0, fileMatch.index).trim().replace(/[.\s]+$/, '') : rest;
    const file = fileMatch ? fileMatch[1] : null;
    const lineNum = fileMatch && fileMatch[2] ? Number(fileMatch[2]) : null;
    const rationale = fileMatch ? (fileMatch[3] || null) : null;

    findings.push({
      source,
      severity,
      category,
      description,
      file,
      line: lineNum,
      rationale,
    });
  }
  return findings;
}

/**
 * The findings of a report's last `pan-verdict` block, in this module's finding
 * shape; null when the report has no usable block (then the bullet grammar runs).
 * `where` is `path[:line]`; the class becomes the category.
 */
function findingsFromVerdictBlock(content, source) {
  const blocks = findVerdictBlocks(content);
  if (!blocks.length) return null;
  const last = blocks[blocks.length - 1];
  if (!last.closed) return null;
  let parsed;
  try { parsed = JSON.parse(last.body); } catch { return null; }
  const r = validateVerdict(parsed);
  if (!r.ok) return null;
  return r.verdict.findings.map((f) => {
    const m = f.where ? /^(.*?)(?::(\d+))?$/.exec(f.where) : null;
    return {
      source,
      severity: f.severity,
      category: f.class,
      description: f.summary,
      file: m ? m[1] : null,
      line: m && m[2] ? Number(m[2]) : null,
      rationale: null,
    };
  });
}

/**
 * Merge findings from the three reviewers into a consolidated list plus
 * a conflict table. A "conflict" is when the meta-reviewer explicitly
 * disputes a reviewer/hardener finding (meta source mentions `dispute` or
 * `overstated`) or adds a finding that reviewer/hardener missed.
 *
 * @param {Array|string} reviewer - reviewer findings array OR markdown content
 * @param {Array|string} hardener - hardener findings array OR markdown content
 * @param {Array|string} [meta]   - optional meta-reviewer findings
 * @param {Array|string} [cross]  - optional cross-family lane findings (R4)
 * @returns {Object} Merged payload
 */
function mergeReviews(reviewer, hardener, meta, cross) {
  const r = Array.isArray(reviewer) ? reviewer : parseReviewFindings(reviewer || '', 'reviewer');
  const h = Array.isArray(hardener) ? hardener : parseReviewFindings(hardener || '', 'hardener');
  const m = Array.isArray(meta) ? meta : parseReviewFindings(meta || '', 'meta-reviewer');
  const x = Array.isArray(cross) ? cross : parseReviewFindings(cross || '', 'cross-family');

  const findings = [...r, ...h, ...m, ...x].sort((a, b) => {
    const wa = SEVERITY_WEIGHT[a.severity] ?? 0;
    const wb = SEVERITY_WEIGHT[b.severity] ?? 0;
    if (wa !== wb) return wb - wa;
    return (a.file || '').localeCompare(b.file || '');
  });

  // Conflicts: any meta-reviewer finding whose description contains keywords
  // suggesting disagreement, OR any meta finding on a file+line the other
  // sources didn't flag.
  const conflicts = [];
  for (const mf of m) {
    // "missed" is genuinely ambiguous — a meta describing a finding as
    // "missed issue" is an addition, not a dispute. Restrict dispute keywords
    // to ones that explicitly signal disagreement with a prior finding.
    const kw = /\b(dispute|overstated|incorrectly|false\s*positive|overrated|underrated)\b/i;
    if (kw.test(mf.description)) {
      conflicts.push({
        type: 'meta_dispute',
        finding: mf,
      });
      continue;
    }
    // Missed: meta raises something reviewer+hardener didn't on same file.
    if (mf.file) {
      const othersFoundThisFile = [...r, ...h].some(x => x.file === mf.file && x.line === mf.line);
      if (!othersFoundThisFile) {
        conflicts.push({
          type: 'meta_addition',
          finding: mf,
        });
      }
    }
  }

  const coverage = {
    total: findings.length,
    by_source: {
      reviewer: r.length,
      hardener: h.length,
      meta_reviewer: m.length,
      cross_family: x.length,
    },
    by_severity: SEVERITIES.reduce((acc, s) => { acc[s] = findings.filter(f => f.severity === s).length; return acc; }, {}),
  };

  // Verdict: highest-severity finding drives the verdict.
  let verdict;
  if (coverage.by_severity.critical > 0) verdict = 'block';
  else if (coverage.by_severity.high > 0) verdict = 'review_required';
  else if (coverage.by_severity.medium > 0) verdict = 'fix_before_merge';
  else if (coverage.by_severity.low > 0) verdict = 'ok_with_minor';
  else verdict = 'ok';

  return { findings, conflicts, coverage, verdict };
}

/**
 * Write the merged deep-review report to .planning/reviews/<phase>/deep-review.md.
 * Returns the written path.
 *
 * @param {string} cwd - Project root
 * @param {string} phaseNum - Phase number (e.g. "07")
 * @param {Object} payload - mergeReviews() output
 * @param {Object} [opts] - {timestamp, audit_channel}
 * @returns {{written: true, file: string}|{error: string}}
 */
function writeDeepReview(cwd, phaseNum, payload, opts) {
  if (!phaseNum) return { error: 'phaseNum required' };
  const targetDir = path.join(reviewsDir(cwd), String(phaseNum));
  try {
    fs.mkdirSync(targetDir, { recursive: true });
  } catch (e) {
    return { error: `Failed to create ${targetDir}: ${e.message}` };
  }

  const lines = [];
  lines.push('---');
  lines.push('type: deep-review');
  lines.push(`phase: ${phaseNum}`);
  lines.push(`generated: ${opts?.timestamp || new Date().toISOString()}`);
  lines.push(`verdict: ${payload.verdict}`);
  lines.push('---');
  lines.push('');
  lines.push(`# Deep Review — Phase ${phaseNum}`);
  lines.push('');
  lines.push(`**Verdict:** ${payload.verdict}`);
  lines.push('');
  lines.push('## Coverage');
  lines.push(`- Total findings: ${payload.coverage.total}`);
  lines.push(`- By source: reviewer=${payload.coverage.by_source.reviewer}, hardener=${payload.coverage.by_source.hardener}, meta=${payload.coverage.by_source.meta_reviewer}`);
  lines.push(`- By severity: ${SEVERITIES.map(s => `${s}=${payload.coverage.by_severity[s]}`).join(', ')}`);
  lines.push('');

  if (payload.findings.length > 0) {
    lines.push('## Findings');
    lines.push('');
    lines.push('| Severity | Source | Category | Description | File |');
    lines.push('|----------|--------|----------|-------------|------|');
    for (const f of payload.findings) {
      const loc = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`` : '—';
      // Neutralize markdown-table-breaking chars: escape pipes and flatten any
      // newlines so a finding description can't corrupt the table structure.
      const desc = escapeTableCell(f.description);
      lines.push(`| ${f.severity} | ${f.source} | ${f.category} | ${desc} | ${loc} |`);
    }
    lines.push('');
  } else {
    lines.push('## Findings');
    lines.push('');
    lines.push('_No findings — all three reviewers returned clean._');
    lines.push('');
  }

  if (payload.conflicts.length > 0) {
    lines.push('## Conflicts & additions from meta-reviewer');
    lines.push('');
    for (const c of payload.conflicts) {
      const locLine = c.finding.file ? ` at \`${c.finding.file}${c.finding.line ? `:${c.finding.line}` : ''}\`` : '';
      lines.push(`- **${c.type}** — ${c.finding.description}${locLine}`);
    }
    lines.push('');
  }

  const file = path.join(targetDir, 'deep-review.md');
  try {
    fs.writeFileSync(file, lines.join('\n'), 'utf-8');
  } catch (e) {
    return { error: `Failed to write ${file}: ${e.message}` };
  }

  return { written: true, file: toPosix(path.relative(cwd, file)) };
}

// ─── CLI wrappers ───────────────────────────────────────────────────────────

// M25: input files must resolve against the passed cwd, not process.cwd().
// A relative --reviewer-file/--hardener-file/--meta-file was read from the
// process working directory, silently missing the file when --cwd differed.
function resolveAgainstCwd(cwd, p) {
  if (!p) return p;
  return path.isAbsolute(p) ? p : path.join(cwd, p);
}

function cmdReviewDeepMerge(cwd, phaseNum, opts, raw) {
  if (!phaseNum) error('Usage: review-deep merge <phase> --reviewer-file X --hardener-file Y [--meta-file Z] [--cross-file W]');
  const reviewerContent = opts.reviewerFile ? safeReadFile(resolveAgainstCwd(cwd, opts.reviewerFile)) : '';
  const hardenerContent = opts.hardenerFile ? safeReadFile(resolveAgainstCwd(cwd, opts.hardenerFile)) : '';
  const metaContent = opts.metaFile ? safeReadFile(resolveAgainstCwd(cwd, opts.metaFile)) : '';
  const crossContent = opts.crossFile ? safeReadFile(resolveAgainstCwd(cwd, opts.crossFile)) : '';
  if (!reviewerContent && !hardenerContent && !metaContent && !crossContent) {
    output({ error: 'No input files provided or readable' }, raw);
    return;
  }
  const payload = mergeReviews(reviewerContent, hardenerContent, metaContent, crossContent);
  const result = writeDeepReview(cwd, phaseNum, payload);
  if (result.error) { output(result, raw); return; }
  output({ ...result, verdict: payload.verdict, coverage: payload.coverage, conflicts: payload.conflicts.length }, raw);
}

function cmdReviewDeepAnalyze(cwd, phaseNum, opts, raw) {
  // Returns the merged payload WITHOUT writing a file. Useful for piping.
  if (!phaseNum) error('Usage: review-deep analyze <phase> --reviewer-file X --hardener-file Y [--meta-file Z] [--cross-file W]');
  const reviewerContent = opts.reviewerFile ? safeReadFile(resolveAgainstCwd(cwd, opts.reviewerFile)) : '';
  const hardenerContent = opts.hardenerFile ? safeReadFile(resolveAgainstCwd(cwd, opts.hardenerFile)) : '';
  const metaContent = opts.metaFile ? safeReadFile(resolveAgainstCwd(cwd, opts.metaFile)) : '';
  const crossContent = opts.crossFile ? safeReadFile(resolveAgainstCwd(cwd, opts.crossFile)) : '';
  // An empty merge reads as a clean review: refuse it, as `merge` does.
  if (!reviewerContent && !hardenerContent && !metaContent && !crossContent) {
    output({ error: 'No input files provided or readable' }, raw);
    return;
  }
  output(mergeReviews(reviewerContent, hardenerContent, metaContent, crossContent), raw);
}

module.exports = {
  parseReviewFindings,
  mergeReviews,
  writeDeepReview,
  cmdReviewDeepMerge,
  cmdReviewDeepAnalyze,
  SEVERITIES,
  SEVERITY_WEIGHT,
  REVIEWS_DIR,
};

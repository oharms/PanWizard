'use strict';

const { output, error, isGitRepo, execGit, loadConfig } = require('./core.cjs');
const { runCommitSafetyChecks, VALID_COMMIT_TYPES } = require('./commands.cjs');

// ─── Failure reporting ────────────────────────────────────────────────────────
//
// Every subcommand here asks git to DO something. When git refuses, the payload
// says `<verb>: false` — a shape output() cannot classify on its own, because the
// same shape also carries legitimate negative answers elsewhere in PAN (see the
// exit-code contract in core.cjs). So each failure site names itself with an
// error-family key, which is what output() derives a non-zero exit from.
//
// Whatever the value is, it must never be able to come out EMPTY: git does not
// always write to stderr, and an empty string is falsy — it would launder the
// failure back into exit 0. Two safe forms are used here:
//   • a stable code (`error: 'push_failed'`) — the form the query subcommands in
//     this file already used (`error: 'status_failed', detail: r.stderr`);
//   • stderr with a fallback (`error: r.stderr || 'unknown git error'`) — used by
//     `commit` only, so both of PAN's commit paths (this one and cmdCommit in
//     commands.cjs) report a refused commit identically.
// The stderr text stays in `detail` where it always was, so existing consumers
// keep reading the same field.

// ─── Helpers ──────────────────────────────────────────────────────────────────

function getCurrentBranch(cwd) {
  const r = execGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return r.exitCode === 0 ? r.stdout : null;
}

function getBranchList(cwd, remote) {
  const args = remote
    ? ['branch', '-r', '--format=%(refname:short)']
    : ['branch', '--format=%(refname:short)'];
  const r = execGit(cwd, args);
  if (r.exitCode !== 0) return [];
  return r.stdout.split('\n').map(s => s.trim()).filter(Boolean);
}

function getTagList(cwd, pattern) {
  const args = pattern ? ['tag', '-l', pattern] : ['tag', '-l'];
  const r = execGit(cwd, args);
  if (r.exitCode !== 0) return [];
  return r.stdout.split('\n').map(s => s.trim()).filter(Boolean);
}

function _notGitRepo(raw) {
  output({ error: 'not_a_git_repo', hint: 'Run git init to initialize a repository' }, raw, 'not a git repo');
}

function _noRemote(remote, raw) {
  output({ error: 'no_remote', remote, hint: 'Add a remote with: git remote add origin <url>' }, raw, 'no remote');
}

// ─── Subcommands ─────────────────────────────────────────────────────────────

/**
 * Stage and commit source paths, whatever commit_docs says (that key governs planning
 * documents). Returns what `git commit` prints; cmdGitCommit is the CLI wrapper and
 * `focus close --files` commits a cycle's source through it.
 * @param {string} cwd
 * @param {{message?: string, type?: string, files?: string[], all?: boolean, amend?: boolean, force?: boolean, unstageOnBlock?: boolean}} o
 *   unstageOnBlock: put back what this call staged when the safety checks refuse, so
 *   a refused secret is not left in the index for the next commit to take
 * @returns {Object}
 */
function commitPaths(cwd, o = {}) {
  const { type, message, all, amend, force, files } = o;
  if (!isGitRepo(cwd)) return { error: 'not_a_git_repo', hint: 'Run git init to initialize a repository' };
  const staged = () => execGit(cwd, ['diff', '--cached', '--name-only']).stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const before = o.unstageOnBlock ? new Set(staged()) : null;

  if (all) execGit(cwd, ['add', '.']);
  else if (files && files.length > 0) {
    for (const f of files) execGit(cwd, ['add', f]);
  }

  const config = loadConfig(cwd);
  const safety = runCommitSafetyChecks(cwd, config, force);
  if (safety.blocked) {
    if (before) {
      const added = staged().filter((f) => !before.has(f));
      for (const f of added) execGit(cwd, ['reset', '--quiet', '--', f]);
      safety.safetyChecks.unstaged_by_pan = added;
    }
    // A blocked commit is a refusal that protected something (staged deletions, a
    // secret) — the commit did NOT happen, so the caller must be able to stop. Same
    // classification CLI-REFERENCE already documents for `dirty_working_tree`.
    return { committed: false, reason: safety.reason, error: 'commit_blocked', safety_checks: safety.safetyChecks, hint: safety.hint };
  }

  const finalMessage = type ? type + ': ' + message : message;
  const commitArgs = amend ? ['commit', '--amend', '--no-edit'] : ['commit', '-m', finalMessage];
  const r = execGit(cwd, commitArgs);
  if (r.exitCode !== 0) {
    // Git says "nothing to commit" for a clean tree and "nothing added to commit but
    // untracked files present" when the only changes are untracked. Both mean no change
    // was NEEDED; only the first was recognised, so the second was reported as a failed
    // commit with "unknown git error" (measured 2026-09-17).
    if ((r.stdout + r.stderr).includes('nothing to commit') || (r.stdout + r.stderr).includes('nothing added to commit')
      // Other files are modified, none of them staged.
      || (r.stdout + r.stderr).includes('no changes added to commit')) {
      // No error key, exit 0: nothing to commit means no change was NEEDED, not that
      // a change failed. Pinned as a success in CLI-REFERENCE ("Error Shape").
      return { committed: false, reason: 'nothing_to_commit' };
    }
    // `|| 'unknown git error'` is load-bearing: the exit code is derived from a
    // TRUTHY error key and git does not always write to stderr, so an empty string
    // would launder this real failure back into exit 0. Same shape as the
    // sibling commit path in commands.cjs (cmdCommit).
    return { committed: false, reason: 'commit_failed', error: r.stderr || 'unknown git error', detail: r.stderr };
  }
  const hash = execGit(cwd, ['rev-parse', '--short', 'HEAD']).stdout || null;
  return { committed: true, hash, type: type || null, safety_checks: safety.safetyChecks };
}

function cmdGitCommit(cwd, opts, raw) {
  if (!isGitRepo(cwd)) { _notGitRepo(raw); return; }
  const { type, message, amend } = opts || {};
  if (type && !VALID_COMMIT_TYPES.includes(type)) {
    error('Invalid commit type: ' + type + '. Valid: ' + VALID_COMMIT_TYPES.join(', '));
  }
  if (!message && !amend) { error('--message required (or use --amend)'); }
  const r = commitPaths(cwd, opts || {});
  const label = r.committed ? r.hash : r.error === 'commit_blocked' ? 'blocked' : r.reason === 'nothing_to_commit' ? 'nothing to commit' : 'commit failed';
  output(r, raw, label);
}

function cmdGitBranch(cwd, sub, opts, raw) {
  if (!isGitRepo(cwd)) { _notGitRepo(raw); return; }
  const { name, phase, force } = opts || {};

  if (sub === 'current') {
    const branch = getCurrentBranch(cwd);
    output({ branch }, raw, branch || 'unknown');
    return;
  }
  if (sub === 'list') {
    const branches = getBranchList(cwd, false);
    output({ branches, count: branches.length }, raw, branches.join('\n'));
    return;
  }
  if (sub === 'create') {
    const branchName = name || (phase ? 'pan/phase-' + phase : null);
    if (!branchName) { error('--name or --phase required for branch create'); }
    const r = execGit(cwd, ['checkout', '-b', branchName]);
    if (r.exitCode !== 0) {
      output({ created: false, branch: branchName, error: 'branch_create_failed', detail: r.stderr }, raw, 'failed');
      return;
    }
    output({ created: true, branch: branchName }, raw, branchName);
    return;
  }
  if (sub === 'switch') {
    if (!name) { error('--name required for branch switch'); }
    const r = execGit(cwd, ['checkout', name]);
    if (r.exitCode !== 0) {
      output({ switched: false, branch: name, error: 'branch_switch_failed', detail: r.stderr }, raw, 'failed');
      return;
    }
    output({ switched: true, branch: name }, raw, name);
    return;
  }
  if (sub === 'delete') {
    if (!name) { error('--name required for branch delete'); }
    const flag = force ? '-D' : '-d';
    const r = execGit(cwd, ['branch', flag, name]);
    if (r.exitCode !== 0) {
      output({ deleted: false, branch: name, error: 'branch_delete_failed', detail: r.stderr, hint: force ? null : 'Use --force to delete unmerged branches' }, raw, 'failed');
      return;
    }
    output({ deleted: true, branch: name }, raw, name);
    return;
  }
  error('Unknown branch subcommand. Available: create, switch, list, delete, current');
}

function cmdGitPush(cwd, opts, raw) {
  if (!isGitRepo(cwd)) { _notGitRepo(raw); return; }
  const remote = (opts && opts.remote) || 'origin';
  const branch = (opts && opts.branch) || getCurrentBranch(cwd);
  const force = opts && opts.force;

  const remotes = execGit(cwd, ['remote']).stdout.split('\n').map(s => s.trim()).filter(Boolean);
  if (!remotes.includes(remote)) { _noRemote(remote, raw); return; }

  const pushArgs = ['push', remote, branch];
  if (force) pushArgs.splice(1, 0, '--force');

  const r = execGit(cwd, pushArgs);
  if (r.exitCode !== 0) {
    output({ pushed: false, remote, branch, error: 'push_failed', detail: r.stderr }, raw, 'push failed');
    return;
  }
  output({ pushed: true, remote, branch, force: !!force }, raw, remote + '/' + branch);
}

function cmdGitStatus(cwd, opts, raw) {
  if (!isGitRepo(cwd)) { _notGitRepo(raw); return; }
  const branch = getCurrentBranch(cwd);
  const r = execGit(cwd, ['status', '--porcelain'], { keepLeading: true });
  if (r.exitCode !== 0) {
    output({ error: 'status_failed', detail: r.stderr }, raw, 'status failed');
    return;
  }
  const lines = r.stdout ? r.stdout.split('\n').filter(Boolean) : [];
  let staged = 0, unstaged = 0, untracked = 0;
  for (const line of lines) {
    const xy = line.slice(0, 2);
    if (xy[0] !== ' ' && xy[0] !== '?') staged++;
    if (xy[1] !== ' ' && xy[1] !== '?') unstaged++;
    if (xy === '??') untracked++;
  }
  output({ branch, clean: lines.length === 0, staged_count: staged, unstaged_count: unstaged, untracked_count: untracked, files: lines }, raw, branch + (lines.length === 0 ? ' (clean)' : ' (' + lines.length + ' changes)'));
}

function cmdGitLog(cwd, opts, raw) {
  if (!isGitRepo(cwd)) { _notGitRepo(raw); return; }
  const count = (opts && opts.count) ? parseInt(opts.count, 10) : 10;
  const r = execGit(cwd, ['log', '--oneline', '-' + count]);
  if (r.exitCode !== 0) {
    output({ error: 'log_failed', detail: r.stderr }, raw, 'log failed');
    return;
  }
  const commits = (r.stdout || '').split('\n').filter(Boolean).map(line => {
    const spaceIdx = line.indexOf(' ');
    return { hash: line.slice(0, spaceIdx), message: line.slice(spaceIdx + 1) };
  });
  output({ commits, total: commits.length }, raw, commits.map(c => c.hash + ' ' + c.message).join('\n'));
}

function cmdGitStash(cwd, sub, opts, raw) {
  if (!isGitRepo(cwd)) { _notGitRepo(raw); return; }
  const name = opts && opts.name;
  const index = opts && opts.index;

  if (sub === 'save') {
    const args = name ? ['stash', 'push', '-m', name] : ['stash', 'push'];
    const r = execGit(cwd, args);
    if (r.exitCode !== 0) { output({ stashed: false, error: 'stash_save_failed', detail: r.stderr }, raw, 'stash failed'); return; }
    output({ stashed: true, name: name || null }, raw, 'stashed');
    return;
  }
  if (sub === 'pop') {
    const args = index != null ? ['stash', 'pop', 'stash@{' + index + '}'] : ['stash', 'pop'];
    const r = execGit(cwd, args);
    if (r.exitCode !== 0) { output({ popped: false, error: 'stash_pop_failed', detail: r.stderr }, raw, 'pop failed'); return; }
    output({ popped: true }, raw, 'popped');
    return;
  }
  if (sub === 'list') {
    const r = execGit(cwd, ['stash', 'list']);
    const entries = (r.stdout || '').split('\n').filter(Boolean);
    output({ stashes: entries, count: entries.length }, raw, entries.join('\n') || 'no stashes');
    return;
  }
  if (sub === 'drop') {
    const args = index != null ? ['stash', 'drop', 'stash@{' + index + '}'] : ['stash', 'drop'];
    const r = execGit(cwd, args);
    if (r.exitCode !== 0) { output({ dropped: false, error: 'stash_drop_failed', detail: r.stderr }, raw, 'drop failed'); return; }
    output({ dropped: true }, raw, 'dropped');
    return;
  }
  error('Unknown stash subcommand. Available: save, pop, list, drop');
}

function cmdGitDiff(cwd, opts, raw) {
  if (!isGitRepo(cwd)) { _notGitRepo(raw); return; }
  const staged = opts && opts.staged;
  const file = opts && opts.file;
  const args = ['diff'];
  if (staged) args.push('--cached');
  if (file) args.push('--', file);
  const r = execGit(cwd, args);
  if (r.exitCode !== 0) { output({ error: 'diff_failed', detail: r.stderr }, raw, 'diff failed'); return; }
  const diff = r.stdout || '';
  const added = (diff.match(/^\+[^+]/gm) || []).length;
  const removed = (diff.match(/^-[^-]/gm) || []).length;
  const filesChanged = (diff.match(/^diff --git/gm) || []).length;
  output({ diff, lines_added: added, lines_removed: removed, files_changed: filesChanged }, raw, '+' + added + '/-' + removed + ' in ' + filesChanged + ' file(s)');
}

function cmdGitRollback(cwd, opts, raw) {
  if (!isGitRepo(cwd)) { _notGitRepo(raw); return; }
  const dryRun = opts && opts.dryRun;
  const requestedTag = opts && opts.tag;

  const tags = getTagList(cwd, 'pan-rollback-*');
  if (tags.length === 0) {
    output({ error: 'no_rollback_tags', hint: 'Create a snapshot with: pan-tools rollback-snapshot' }, raw, 'no rollback tags found');
    return;
  }

  const targetTag = requestedTag || tags[tags.length - 1];
  if (!tags.includes(targetTag)) {
    output({ error: 'tag_not_found', tag: targetTag, available: tags }, raw, 'tag not found');
    return;
  }

  if (!dryRun) {
    const statusR = execGit(cwd, ['status', '--porcelain']);
    if (statusR.stdout) {
      output({ error: 'dirty_working_tree', hint: 'Commit or stash changes before rollback, or use --dry-run' }, raw, 'dirty working tree');
      return;
    }
    const r = execGit(cwd, ['reset', '--hard', targetTag]);
    if (r.exitCode !== 0) {
      output({ rolled_back: false, tag: targetTag, error: 'rollback_failed', detail: r.stderr }, raw, 'rollback failed');
      return;
    }
  }

  const hash = execGit(cwd, ['rev-parse', '--short', targetTag]).stdout || null;
  output({ rolled_back: !dryRun, tag: targetTag, hash, dry_run: !!dryRun }, raw, (dryRun ? '[dry-run] would reset to ' : 'rolled back to ') + targetTag);
}

function cmdGitTag(cwd, sub, opts, raw) {
  if (!isGitRepo(cwd)) { _notGitRepo(raw); return; }
  const name = opts && opts.name;
  const message = opts && opts.message;
  const pattern = opts && opts.pattern;

  if (sub === 'list') {
    const tags = getTagList(cwd, pattern || null);
    output({ tags, count: tags.length }, raw, tags.join('\n') || 'no tags');
    return;
  }
  if (sub === 'create') {
    if (!name) { error('--name required for tag create'); }
    // tag.gpgsign=true in user config would force signing (and fail outright
    // for lightweight tags) in non-interactive runs — PAN tags are automation
    // markers, so signing is explicitly disabled.
    const args = message
      ? ['-c', 'tag.gpgsign=false', 'tag', '-m', message, name]
      : ['-c', 'tag.gpgsign=false', 'tag', name];
    const r = execGit(cwd, args);
    if (r.exitCode !== 0) {
      output({ created: false, tag: name, error: 'tag_create_failed', detail: r.stderr }, raw, 'tag create failed');
      return;
    }
    output({ created: true, tag: name }, raw, name);
    return;
  }
  if (sub === 'delete') {
    if (!name) { error('--name required for tag delete'); }
    const r = execGit(cwd, ['tag', '-d', name]);
    if (r.exitCode !== 0) {
      output({ deleted: false, tag: name, error: 'tag_delete_failed', detail: r.stderr }, raw, 'tag delete failed');
      return;
    }
    output({ deleted: true, tag: name }, raw, name);
    return;
  }
  error('Unknown tag subcommand. Available: list, create, delete');
}

function cmdGitSync(cwd, opts, raw) {
  if (!isGitRepo(cwd)) { _notGitRepo(raw); return; }
  const remote = (opts && opts.remote) || 'origin';
  const branch = (opts && opts.branch) || getCurrentBranch(cwd);
  const rebase = opts && opts.rebase;

  const remotes = execGit(cwd, ['remote']).stdout.split('\n').map(s => s.trim()).filter(Boolean);
  if (!remotes.includes(remote)) { _noRemote(remote, raw); return; }

  const fetchR = execGit(cwd, ['fetch', remote]);
  if (fetchR.exitCode !== 0) {
    output({ synced: false, error: 'fetch_failed', detail: fetchR.stderr }, raw, 'fetch failed');
    return;
  }

  const pullArgs = rebase ? ['pull', '--rebase', remote, branch] : ['pull', remote, branch];
  const pullR = execGit(cwd, pullArgs);
  if (pullR.exitCode !== 0) {
    output({ synced: false, error: 'pull_failed', detail: pullR.stderr }, raw, 'pull failed');
    return;
  }

  const logR = execGit(cwd, ['log', 'HEAD@{1}..HEAD', '--oneline']);
  const newCommits = (logR.stdout || '').split('\n').filter(Boolean);
  output({ synced: true, remote, branch, rebase: !!rebase, commits_received: newCommits.length }, raw, 'synced ' + newCommits.length + ' commit(s) from ' + remote + '/' + branch);
}

// ─── Top-level dispatcher ─────────────────────────────────────────────────────

function cmdGit(cwd, subcommand, args, raw) {
  const sub2 = args[1];
  const getOpt = (flag, def) => {
    const i = args.indexOf(flag);
    return i !== -1 && i + 1 < args.length ? args[i + 1] : def;
  };
  const hasFlag = flag => args.includes(flag);

  switch (subcommand) {
    case 'commit': {
      // M20: filter positional file paths from args AFTER dropping the leading
      // subcommand token ('commit'). Operating on the full args left 'commit'
      // itself in the files list, so a path literally named 'commit' got staged.
      // Also drop the value that follows --type / --message so a flag's argument
      // is never mistaken for a file path.
      const commitArgs = args.slice(1);
      return cmdGitCommit(cwd, {
        type: getOpt('--type', null),
        message: getOpt('--message', null),
        all: hasFlag('--all'),
        amend: hasFlag('--amend'),
        force: hasFlag('--force'),
        files: commitArgs.filter((a, i) => !a.startsWith('--') && commitArgs[i - 1] !== '--type' && commitArgs[i - 1] !== '--message'),
      }, raw);
    }
    case 'branch':
      return cmdGitBranch(cwd, sub2, {
        name: getOpt('--name', null),
        phase: getOpt('--phase', null),
        force: hasFlag('--force'),
      }, raw);
    case 'push':
      return cmdGitPush(cwd, {
        remote: getOpt('--remote', null),
        branch: getOpt('--branch', null),
        force: hasFlag('--force'),
      }, raw);
    case 'status':
      return cmdGitStatus(cwd, {}, raw);
    case 'log':
      return cmdGitLog(cwd, { count: getOpt('--count', null) }, raw);
    case 'stash':
      return cmdGitStash(cwd, sub2, {
        name: getOpt('--name', null),
        index: getOpt('--index', null),
      }, raw);
    case 'diff':
      return cmdGitDiff(cwd, {
        staged: hasFlag('--staged'),
        file: getOpt('--file', null),
      }, raw);
    case 'rollback':
      return cmdGitRollback(cwd, {
        tag: getOpt('--tag', null),
        dryRun: hasFlag('--dry-run'),
      }, raw);
    case 'tag':
      return cmdGitTag(cwd, sub2, {
        name: getOpt('--name', null),
        message: getOpt('--message', null),
        pattern: getOpt('--pattern', null),
      }, raw);
    case 'sync':
      return cmdGitSync(cwd, {
        remote: getOpt('--remote', null),
        branch: getOpt('--branch', null),
        rebase: hasFlag('--rebase'),
      }, raw);
    default:
      error('Unknown git subcommand: ' + subcommand + '. Available: commit, branch, push, status, log, stash, diff, rollback, tag, sync');
  }
}

module.exports = {
  cmdGit,
  cmdGitCommit,
  commitPaths,
  cmdGitBranch,
  cmdGitPush,
  cmdGitStatus,
  cmdGitLog,
  cmdGitStash,
  cmdGitDiff,
  cmdGitRollback,
  cmdGitTag,
  cmdGitSync,
  getCurrentBranch,
  getBranchList,
  getTagList,
};

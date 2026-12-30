#!/usr/bin/env node
// Claude Code Statusline - PAN Edition
// Shows: model | current task | directory | context | cache | thinking

const fs = require('fs');
const path = require('path');
const os = require('os');

// The host compacts this far short of its window (see pan-context-monitor.js, which
// holds the measurement; tests/statusline.test.cjs keeps the two equal).
const COMPACT_MARGIN = 33000;

/**
 * Pure: the window the host compacts against, in tokens, or null when the payload
 * does not say. Since Claude Code 2.1.336 `remaining_percentage` counts against the
 * auto-compact window, so with the token count it gives that window: on 2.1.346, 290,380
 * tokens with 27% left is a 400K window, and 914,979 with 9% left the full 1M
 * (2026-12-14). Older hosts count against the model window, which says nothing about
 * compaction. The percentage is a whole number, so the result is approximate: a few
 * percent off early in a session, under 1% by the time a warning could matter.
 */
function hostCompactWindow(data) {
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(String((data && data.version) || ''));
  if (!v) return null;
  const [major, minor, patch] = v.slice(1).map(Number);
  if (major < 2 || (major === 2 && minor < 1) || (major === 2 && minor === 1 && patch < 336)) return null;
  const cw = data.context_window || {};
  const used = cw.total_input_tokens;
  const remaining = cw.remaining_percentage;
  if (!Number.isFinite(used) || used <= 0 || !Number.isFinite(remaining)) return null;
  // At 100% left nothing is measured yet; at 0% the count may be past the window.
  if (remaining <= 0 || remaining >= 100) return null;
  let window = used / (1 - remaining / 100);
  if (Number.isFinite(cw.context_window_size) && cw.context_window_size > 0) window = Math.min(window, cw.context_window_size);
  return window > COMPACT_MARGIN ? Math.round(window) : null;
}

/**
 * Pure: the token count the bar shows as 100%, by the rules of compactTrigger() in
 * pan-context-monitor.js: the window less COMPACT_MARGIN, or
 * CLAUDE_AUTOCOMPACT_PCT_OVERRIDE's share of it when that is lower. With compaction
 * off nothing compacts, so it is the model window.
 */
function barEnd({ window, modelWindow, env = {}, settings = [] }) {
  if (env.DISABLE_AUTO_COMPACT === '1' || settings.some((s) => s && s.autoCompactEnabled === false)) {
    return Number.isFinite(modelWindow) && modelWindow > 0 ? modelWindow : window;
  }
  const pct = Number(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE);
  const end = window - COMPACT_MARGIN;
  return Number.isInteger(pct) && pct >= 1 && pct < 100 ? Math.min(end, Math.floor(window * pct / 100)) : end;
}

/**
 * Build the statusline output string from the JSON payload Claude Code pipes
 * to stdin. Pure function — no stdin, no stdout, no process exit. Safe to
 * call from tests.
 *
 * @param {Object} data - Parsed stdin JSON from Claude Code.
 * @param {Object} [deps] - Optional dep injection for testing.
 *   {fs, path, homeDir, tmpDir, configDir} — defaults to real modules + OS paths (configDir: CLAUDE_CONFIG_DIR, ignored when homeDir is given).
 * @returns {string} The statusline content.
 */
function buildStatuslineOutput(data, deps) {
  const d = deps || {};
  const fsMod = d.fs || fs;
  const pathMod = d.path || path;
  const homeDir = d.homeDir || os.homedir();
  const tmpDir = d.tmpDir || os.tmpdir();

  if (!data || typeof data !== 'object') return '';

  const model = data.model?.display_name || 'Claude';
  const dir = data.workspace?.current_dir || process.cwd();
  const session = data.session_id || '';
  const remaining = data.context_window?.remaining_percentage;

  // The per-user 0700 bridge directory, or null when it is not safe to write into.
  // Mirrors bridgeDir() in pan-context-monitor.js (the reader).
  let bridgeSubdirMemo;
  const secureBridgeDir = () => {
    if (bridgeSubdirMemo !== undefined) return bridgeSubdirMemo;
    bridgeSubdirMemo = null;
    const uid = (typeof process.getuid === 'function' ? process.getuid() : process.env.USERNAME || 'win');
    const sub = pathMod.join(tmpDir, `pan-hooks-${uid}`);
    // Fail CLOSED if the per-user dir is pre-planted/symlinked/owned by someone
    // else: mkdirSync{recursive} silently no-ops on an existing dir, so verify
    // ownership+mode before writing (M60).
    try {
      fsMod.mkdirSync(sub, { recursive: true, mode: 0o700 });
      const st = fsMod.lstatSync(sub);
      // Symlink check is cross-platform; POSIX ownership/mode checks apply only
      // where getuid exists (Windows fakes mode bits; gating on them there
      // disabled the bridge entirely, N15).
      let secure = !st.isSymbolicLink();
      if (secure && typeof process.getuid === 'function') {
        secure = st.uid === process.getuid() && (st.mode & 0o077) === 0;
      }
      if (secure) bridgeSubdirMemo = sub;
    } catch { /* not safe */ }
    return bridgeSubdirMemo;
  };

  // Usage limits (Claude Code subscriptions: `rate_limits.five_hour` / `seven_day`).
  // Account-wide, so one file for every session; `pan-tools cost limits` and the
  // focus-auto weekly stop read it. Written only when the host sent the block.
  const limits = data.rate_limits && typeof data.rate_limits === 'object' ? data.rate_limits : null;
  const limitWin = (w) => (w && Number.isFinite(Number(w.used_percentage))
    ? { used_percentage: Number(w.used_percentage), ...(Number.isFinite(Number(w.resets_at)) ? { resets_at: Number(w.resets_at) } : {}) }
    : null);
  const fiveHour = limits ? limitWin(limits.five_hour) : null;
  const sevenDay = limits ? limitWin(limits.seven_day) : null;
  if ((fiveHour || sevenDay) && d.skipBridge !== true) {
    try {
      const sub = secureBridgeDir();
      if (sub) {
        fsMod.writeFileSync(pathMod.join(sub, 'claude-limits.json'), JSON.stringify({
          ...(fiveHour ? { five_hour: fiveHour } : {}),
          ...(sevenDay ? { seven_day: sevenDay } : {}),
          timestamp: Math.floor(Date.now() / 1000),
        }), { mode: 0o600 });
      }
    } catch { /* best-effort */ }
  }

  // Context window bar: 100% shown = the point where the host compacts. When the host
  // says which window it counts against, that is the window less COMPACT_MARGIN; on an
  // older host, the bar is scaled so 80% real = 100% shown.
  let ctx = '';
  if (remaining != null) {
    const rem = Math.round(remaining);
    const rawUsed = Math.max(0, Math.min(100, 100 - rem));
    const window = hostCompactWindow(data);
    const env = d.env || process.env;
    const compactSettings = [];
    if (window) {
      // Claude Code's settings files: local, project, user.
      const claudeDir = ['.', 'claude'].join('');
      const userDir = (d.configDir !== undefined ? d.configDir : (!d.homeDir && env.CLAUDE_CONFIG_DIR)) || pathMod.join(homeDir, claudeDir);
      const root = data.workspace?.project_dir || dir;
      for (const f of [pathMod.join(root, claudeDir, 'settings.local.json'), pathMod.join(root, claudeDir, 'settings.json'), pathMod.join(userDir, 'settings.json')]) {
        try { compactSettings.push(JSON.parse(fsMod.readFileSync(f, 'utf8'))); } catch { /* absent or unreadable */ }
      }
    }
    const used = window
      ? Math.max(0, Math.min(100, Math.round((data.context_window.total_input_tokens / barEnd({ window, modelWindow: data.context_window.context_window_size, env, settings: compactSettings })) * 100)))
      : Math.min(100, Math.round((rawUsed / 80) * 100));

    if (session && d.skipBridge !== true) {
      try {
        // The session bridge goes into the per-user 0700 subdir so another user on
        // a shared host can't symlink-attack the predictable session path.
        const bridgeSubdir = secureBridgeDir();
        if (bridgeSubdir) {
          const bridgePath = pathMod.join(bridgeSubdir, `claude-ctx-${session}.json`);
          // Token counts and the model id let the context monitor measure against
          // the window the host compacts at, not the model window (O7).
          const cw = data.context_window || {};
          fsMod.writeFileSync(bridgePath, JSON.stringify({
            session_id: session,
            remaining_percentage: remaining,
            used_pct: used,
            ...(Number.isFinite(cw.total_input_tokens) ? { total_input_tokens: cw.total_input_tokens } : {}),
            ...(Number.isFinite(cw.context_window_size) ? { context_window_size: cw.context_window_size } : {}),
            ...(window ? { compact_window: window } : {}),
            ...(data.model && data.model.id ? { model_id: data.model.id } : {}),
            timestamp: Math.floor(Date.now() / 1000),
          }), { mode: 0o600 });
        }
      } catch { /* bridge is best-effort */ }
    }

    const filled = Math.floor(used / 10);
    const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);

    if (used < 63) {
      ctx = ` \x1b[32m${bar} ${used}%\x1b[0m`;
    } else if (used < 81) {
      ctx = ` \x1b[33m${bar} ${used}%\x1b[0m`;
    } else if (used < 95) {
      ctx = ` \x1b[38;5;208m${bar} ${used}%\x1b[0m`;
    } else {
      ctx = ` \x1b[5;31m💀 ${bar} ${used}%\x1b[0m`;
    }
  }

  // E-8: Opus 4.7 indicators. Read from stdin data first (if present),
  // else merge from optional bridge file `claude-pan-<session>.json` that
  // an agent or external process can write.
  let panExtras = null;
  if (session) {
    try {
      const extrasPath = pathMod.join(tmpDir, `claude-pan-${session}.json`);
      const extrasRaw = fsMod.readFileSync(extrasPath, 'utf8');
      panExtras = JSON.parse(extrasRaw);
    } catch { /* no extras is fine */ }
  }

  const thinkingActive = (data.thinking && data.thinking.active === true)
    || (panExtras && panExtras.thinking_active === true);
  const cacheHitRate = (data.cache && typeof data.cache.hit_rate_pct === 'number')
    ? data.cache.hit_rate_pct
    : (panExtras && typeof panExtras.cache_hit_rate_pct === 'number'
      ? panExtras.cache_hit_rate_pct
      : null);

  let thinkingBadge = '';
  if (thinkingActive) thinkingBadge = ' \x1b[35m🧠\x1b[0m';

  let cacheBadge = '';
  if (cacheHitRate != null) {
    const pct = Math.max(0, Math.min(100, Math.round(cacheHitRate)));
    // Color: green ≥70%, yellow 30-70%, dim <30% (warmup).
    const color = pct >= 70 ? '\x1b[32m' : pct >= 30 ? '\x1b[33m' : '\x1b[2m';
    cacheBadge = ` ${color}⚡${pct}%\x1b[0m`;
  }

  // Current task from todos
  let task = '';
  // Claude Code keeps its todos in CLAUDE_CONFIG_DIR when that is set (a given
  // homeDir is a test seam and ignores it).
  const configDir = d.configDir !== undefined ? d.configDir : (d.homeDir ? '' : (process.env.CLAUDE_CONFIG_DIR || ''));
  const todosDir = configDir ? pathMod.join(configDir, 'todos') : pathMod.join(homeDir, '.claude', 'todos');
  let todosExists = false;
  try { todosExists = fsMod.statSync(todosDir).isDirectory(); } catch { /* missing */ }
  if (session && todosExists) {
    try {
      const files = fsMod.readdirSync(todosDir)
        .filter(f => f.startsWith(session) && f.includes('-agent-') && f.endsWith('.json'))
        .map(f => {
          try { return { name: f, mtime: fsMod.statSync(pathMod.join(todosDir, f)).mtime }; }
          catch { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);

      if (files.length > 0) {
        try {
          const todos = JSON.parse(fsMod.readFileSync(pathMod.join(todosDir, files[0].name), 'utf8'));
          const inProgress = todos.find(t => t.status === 'in_progress');
          if (inProgress) task = inProgress.activeForm || '';
        } catch { /* malformed todos file — skip */ }
      }
    } catch { /* fs errors — silent */ }
  }

  // PAN update available?
  let panUpdate = '';
  const cacheFile = pathMod.join(homeDir, '.claude', 'cache', 'pan-update-check.json');
  try {
    const cache = JSON.parse(fsMod.readFileSync(cacheFile, 'utf8'));
    if (cache.update_available) panUpdate = '\x1b[33m⬆ /pan:update\x1b[0m │ ';
  } catch { /* no update cache — silent */ }

  const dirname = pathMod.basename(dir);
  const head = `${panUpdate}\x1b[2m${model}\x1b[0m`;
  const taskSegment = task ? ` │ \x1b[1m${task}\x1b[0m` : '';
  const dirSegment = ` │ \x1b[2m${dirname}\x1b[0m`;
  // Usage-limit badge: the window closer to its cap, green below 70%, yellow below
  // 90%, red from 90% (focus-auto's default weekly stop).
  let limitBadge = '';
  const shown = [fiveHour && ['5h', fiveHour.used_percentage], sevenDay && ['7d', sevenDay.used_percentage]].filter(Boolean);
  if (shown.length) {
    const worst = Math.max(...shown.map(([, v]) => v));
    const color = worst >= 90 ? '[31m' : worst >= 70 ? '[33m' : '[32m';
    limitBadge = ` ${color}${shown.map(([k, v]) => `${k} ${Math.round(v)}%`).join(' · ')}[0m`;
  }
  // Local executor offload (ADR-0053): show the local coding model when offload is on —
  // the project's `local_executor` section wins over this computer's
  // ~/.pan-wizard/local-executor.json, as in delegate.cjs. Two small file reads, no
  // network: whether the model answers is `/pan:local status`'s job.
  let localBadge = '';
  const readObj = (p) => { try { const v = JSON.parse(fsMod.readFileSync(p, 'utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; } };
  const machineLocal = readObj(pathMod.join(homeDir, '.pan-wizard', 'local-executor.json')) || {};
  const projectLocal = (readObj(pathMod.join(data.workspace?.project_dir || dir, '.planning', 'config.json')) || {}).local_executor || {};
  const local = { ...machineLocal, ...projectLocal };
  if (local.enabled === true && typeof local.model === 'string' && local.model.trim()) {
    const name = local.model.trim();
    localBadge = ` \x1b[36m⌂ ${name.length > 24 ? name.slice(0, 23) + '…' : name}\x1b[0m`;
  }
  return `${head}${taskSegment}${dirSegment}${ctx}${cacheBadge}${thinkingBadge}${localBadge}${limitBadge}`;
}

// ─── Stdin driver ───────────────────────────────────────────────────────────

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => input += chunk);
  process.stdin.on('end', () => {
    try {
      const data = JSON.parse(input);
      process.stdout.write(buildStatuslineOutput(data));
    } catch {
      // Silent fail — don't break statusline on parse errors.
    }
  });
}

module.exports = { buildStatuslineOutput, hostCompactWindow, barEnd, COMPACT_MARGIN };

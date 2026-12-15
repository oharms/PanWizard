/**
 * Tests for hooks/pan-statusline.js — E-8 Opus 4.7 indicators plus baseline
 * context rendering, and the statusline → context-monitor bridge (N24).
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fsReal = require('fs');
const pathReal = require('path');

const { buildStatuslineOutput } = require('../hooks/pan-statusline.js');
const { bridgeDir, buildContextWarning } = require('../hooks/pan-context-monitor.js');

// Fake fs with no todos / no update cache / no bridge writes.
function mockDeps(overrides = {}) {
  const fakeFs = {
    writeFileSync: () => { /* swallow bridge writes so tests don't touch disk */ },
    readFileSync: (p) => { throw new Error('ENOENT ' + p); },
    readdirSync: () => { throw new Error('ENOENT'); },
    statSync: () => { throw new Error('ENOENT'); },
  };
  return {
    fs: { ...fakeFs, ...(overrides.fs || {}) },
    path: overrides.path || require('path'),
    homeDir: overrides.homeDir || '/tmp/home',
    tmpDir: overrides.tmpDir || '/tmp',
    skipBridge: true,
  };
}

function strip(s) {
  // Strip ANSI for easier assertions.
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

describe('pan-statusline (E-8)', () => {
  test('returns empty string for non-object data', () => {
    assert.equal(buildStatuslineOutput(null, mockDeps()), '');
    assert.equal(buildStatuslineOutput('not-an-object', mockDeps()), '');
  });

  test('renders model + directory with no extras', () => {
    const out = buildStatuslineOutput({
      model: { display_name: 'Opus 4.7' },
      workspace: { current_dir: '/Users/x/projects/repo' },
    }, mockDeps());
    const plain = strip(out);
    assert.ok(plain.includes('Opus 4.7'));
    assert.ok(plain.includes('repo'));
  });

  test('renders thinking badge when data.thinking.active is true', () => {
    const out = buildStatuslineOutput({
      model: { display_name: 'Opus' },
      workspace: { current_dir: '/x' },
      thinking: { active: true },
    }, mockDeps());
    assert.ok(out.includes('🧠'));
  });

  test('no thinking badge when not active', () => {
    const out = buildStatuslineOutput({
      model: { display_name: 'Opus' },
      workspace: { current_dir: '/x' },
      thinking: { active: false },
    }, mockDeps());
    assert.equal(out.includes('🧠'), false);
  });

  test('renders cache badge with green color at ≥70% hit rate', () => {
    const out = buildStatuslineOutput({
      model: { display_name: 'Opus' },
      workspace: { current_dir: '/x' },
      cache: { hit_rate_pct: 85 },
    }, mockDeps());
    assert.match(out, /⚡85%/);
    // Green ANSI: \x1b[32m
    assert.ok(out.includes('\x1b[32m⚡85%'));
  });

  test('renders cache badge with yellow color at 30-70%', () => {
    const out = buildStatuslineOutput({
      model: { display_name: 'Opus' },
      workspace: { current_dir: '/x' },
      cache: { hit_rate_pct: 45 },
    }, mockDeps());
    assert.match(out, /⚡45%/);
    assert.ok(out.includes('\x1b[33m⚡45%'));
  });

  test('renders cache badge with dim color below 30% (warmup)', () => {
    const out = buildStatuslineOutput({
      model: { display_name: 'Opus' },
      workspace: { current_dir: '/x' },
      cache: { hit_rate_pct: 5 },
    }, mockDeps());
    assert.ok(out.includes('\x1b[2m⚡5%'));
  });

  test('clamps cache hit rate to 0-100', () => {
    const high = buildStatuslineOutput({
      model: { display_name: 'x' }, workspace: { current_dir: '/x' },
      cache: { hit_rate_pct: 150 },
    }, mockDeps());
    assert.match(high, /⚡100%/);
    const low = buildStatuslineOutput({
      model: { display_name: 'x' }, workspace: { current_dir: '/x' },
      cache: { hit_rate_pct: -20 },
    }, mockDeps());
    assert.match(low, /⚡0%/);
  });

  test('no cache badge when hit_rate_pct absent', () => {
    const out = buildStatuslineOutput({
      model: { display_name: 'x' }, workspace: { current_dir: '/x' },
    }, mockDeps());
    assert.equal(out.includes('⚡'), false);
  });

  test('bridge file fills in cache/thinking when stdin data lacks them', () => {
    const bridge = {
      thinking_active: true,
      cache_hit_rate_pct: 72,
    };
    const deps = mockDeps({
      fs: {
        readFileSync: (p) => {
          if (p.endsWith('claude-pan-SES123.json')) return JSON.stringify(bridge);
          throw new Error('ENOENT');
        },
      },
    });
    const out = buildStatuslineOutput({
      model: { display_name: 'x' },
      workspace: { current_dir: '/x' },
      session_id: 'SES123',
    }, deps);
    assert.ok(out.includes('🧠'));
    assert.match(out, /⚡72%/);
  });

  test('stdin data takes precedence over bridge file', () => {
    const deps = mockDeps({
      fs: {
        readFileSync: () => JSON.stringify({ cache_hit_rate_pct: 10 }),
      },
    });
    const out = buildStatuslineOutput({
      model: { display_name: 'x' }, workspace: { current_dir: '/x' },
      session_id: 'S', cache: { hit_rate_pct: 90 },
    }, deps);
    assert.match(out, /⚡90%/);
    assert.equal(/⚡10%/.test(out), false);
  });

  test('context bar renders when remaining_percentage present', () => {
    const out = buildStatuslineOutput({
      model: { display_name: 'x' }, workspace: { current_dir: '/x' },
      context_window: { remaining_percentage: 50 },
    }, mockDeps());
    assert.match(out, /\d+%/);
    assert.ok(out.includes('█') || out.includes('░'));
  });

  test('update arrow appears when update cache says so', () => {
    const deps = mockDeps({
      fs: {
        readFileSync: (p) => {
          if (p.endsWith('pan-update-check.json')) return JSON.stringify({ update_available: true });
          throw new Error('ENOENT');
        },
      },
    });
    const out = buildStatuslineOutput({
      model: { display_name: 'x' }, workspace: { current_dir: '/x' },
    }, deps);
    assert.ok(out.includes('/pan:update'));
  });
});

describe('pan-statusline ↔ pan-context-monitor bridge (N24: pins the N15 win32 fix)', () => {
  // Platform-aware regression pin for the statusline → context-monitor IPC
  // channel. At b1fa91f an UNCONDITIONAL POSIX uid/mode gate in both hooks
  // returned null / secure=false on Windows (mode bits lstat as 0o666 there),
  // killing the bridge — and the whole suite stayed green because every
  // statusline test mocked fs with skipBridge:true (N15/N24). This test runs
  // the REAL write path and the REAL reader dir-derivation against a fresh
  // temp dir on the CURRENT platform:
  //   - win32: fails if the POSIX mode/uid gate is ever re-applied
  //     unconditionally (bridgeDir() → null, statusline write skipped);
  //   - POSIX: stays green — the fresh dir is self-owned with mode 0o700, so
  //     the retained uid/mode checks pass (and still guard shared hosts, M60).
  test('bridgeDir() returns a usable dir on this platform and the bridge file round-trips', () => {
    // os.tmpdir() reads the env on every call, so pointing TMPDIR/TEMP/TMP at
    // a scratch dir makes BOTH hooks derive a bridge dir that is created fresh
    // by this very test — no dependency on the real temp dir's state.
    const scratch = fsReal.mkdtempSync(pathReal.join(os.tmpdir(), 'pan-n24-'));
    const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
    try {
      process.env.TMPDIR = scratch;
      process.env.TEMP = scratch;
      process.env.TMP = scratch;

      // (a) The reader's dir derivation yields a usable (non-null) dir.
      const dir = bridgeDir();
      assert.ok(dir, 'bridgeDir() must return a usable bridge dir for a freshly created per-user dir on this platform');
      assert.ok(fsReal.existsSync(dir), 'the per-user bridge dir was created');
      assert.equal(pathReal.dirname(dir), scratch, 'bridge dir lives in the (redirected) tmpdir');

      // (b) Round-trip: the statusline WRITER (real fs, bridge enabled — no
      // skipBridge) and the context-monitor READER agree on the same file.
      const session = `n24-${process.pid}-${Date.now()}`;
      const out = buildStatuslineOutput({
        model: { display_name: 'x' },
        workspace: { current_dir: scratch },
        session_id: session,
        context_window: { remaining_percentage: 30 },
      }, { fs: fsReal, path: pathReal, homeDir: scratch, tmpDir: scratch });
      assert.ok(out.includes('%'), 'statusline still renders the context bar');

      const bridgeFile = pathReal.join(dir, `claude-ctx-${session}.json`);
      assert.ok(fsReal.existsSync(bridgeFile),
        'the statusline wrote the bridge file into the exact dir the context-monitor reads');
      const metrics = JSON.parse(fsReal.readFileSync(bridgeFile, 'utf8'));
      assert.equal(metrics.session_id, session);
      assert.equal(metrics.remaining_percentage, 30);

      // (b2) With token counts from the host, the bridge carries what the monitor
      // needs to measure against the compaction point, not the model window (O7).
      const session2 = `${session}-tokens`;
      buildStatuslineOutput({
        model: { display_name: 'x', id: 'claude-x' },
        workspace: { current_dir: scratch },
        session_id: session2,
        context_window: { remaining_percentage: 60, total_input_tokens: 400000, context_window_size: 1000000 },
      }, { fs: fsReal, path: pathReal, homeDir: scratch, tmpDir: scratch });
      const m2 = JSON.parse(fsReal.readFileSync(pathReal.join(dir, `claude-ctx-${session2}.json`), 'utf8'));
      assert.deepEqual([m2.total_input_tokens, m2.context_window_size, m2.model_id], [400000, 1000000, 'claude-x']);
      const d2 = buildContextWarning(m2, null, Math.floor(Date.now() / 1000), { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' } });
      assert.deepEqual([d2.action, d2.level, d2.basis], ['emit', 'critical', 'compact-window']);

      // (c) The bridged metrics drive the monitor's decision logic end-to-end:
      // 30% remaining is inside the WARNING band.
      const decision = buildContextWarning(metrics, null, Math.floor(Date.now() / 1000));
      assert.equal(decision.action, 'emit', 'the monitor warns from the bridged metrics');
      assert.equal(decision.level, 'warning');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fsReal.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

// Claude Code writes its todos under CLAUDE_CONFIG_DIR when that is set; the status
// line read only ~/.claude/todos, so the current-task segment went blank (doc audit
// 2026-10-11, verifier).
describe('statusline reads todos from CLAUDE_CONFIG_DIR', () => {
  test('the in-progress task comes from <configDir>/todos, not the home directory', () => {
    const scratch = fsReal.mkdtempSync(pathReal.join(os.tmpdir(), 'pan-sl-cfg-'));
    try {
      const cfg = pathReal.join(scratch, 'cfg');
      fsReal.mkdirSync(pathReal.join(cfg, 'todos'), { recursive: true });
      fsReal.writeFileSync(pathReal.join(cfg, 'todos', 'sess1-agent-sess1.json'),
        JSON.stringify([{ status: 'in_progress', activeForm: 'Wiring the config dir' }]));
      const out = buildStatuslineOutput({ model: { display_name: 'x' }, workspace: { current_dir: scratch }, session_id: 'sess1' },
        { fs: fsReal, path: pathReal, homeDir: pathReal.join(scratch, 'home'), tmpDir: scratch, configDir: cfg, skipBridge: true });
      assert.match(out, /Wiring the config dir/);
    } finally { fsReal.rmSync(scratch, { recursive: true, force: true }); }
  });
});

describe('pan-statusline — local executor offload (ADR-0053)', () => {
  // POSIX paths on every OS: the map keys are '/h/...' and '/proj/...'.
  const files = (map) => mockDeps({
    path: require('path').posix,
    homeDir: '/h',
    fs: { readFileSync: (p) => { if (p in map) return map[p]; throw new Error('ENOENT ' + p); } },
  });
  const run = (deps) => strip(buildStatuslineOutput({ model: { display_name: 'M' }, workspace: { current_dir: '/proj' } }, deps));
  const machine = '/h/.pan-wizard/local-executor.json';
  const project = '/proj/.planning/config.json';

  test('shows the local coding model this computer turned on', () => {
    assert.match(run(files({ [machine]: JSON.stringify({ enabled: true, model: 'qwen-coder-64k' }) })), /⌂ qwen-coder-64k/);
  });

  test('a project local_executor section overrides the computer: off hides it, a model replaces it', () => {
    const on = JSON.stringify({ enabled: true, model: 'qwen-coder-64k' });
    assert.doesNotMatch(run(files({ [machine]: on, [project]: JSON.stringify({ local_executor: { enabled: false } }) })), /⌂/);
    assert.match(run(files({ [machine]: on, [project]: JSON.stringify({ local_executor: { model: 'devstral:24b' } }) })), /⌂ devstral:24b/);
  });

  test('nothing is shown when offload is off, unset or has no model, and a long name is shortened', () => {
    assert.doesNotMatch(run(files({})), /⌂/);
    assert.doesNotMatch(run(files({ [machine]: JSON.stringify({ enabled: false, model: 'x' }) })), /⌂/);
    assert.doesNotMatch(run(files({ [machine]: JSON.stringify({ enabled: true, model: '' }) })), /⌂/);
    assert.match(run(files({ [machine]: JSON.stringify({ enabled: true, model: 'a-very-long-local-model-name:latest' }) })), /⌂ a-very-long-local-model…/);
  });
});

describe('pan-statusline — the percentage counts against the auto-compact window since Claude Code 2.1.336', () => {
  const { hostCompactWindow, COMPACT_MARGIN } = require('../hooks/pan-statusline.js');
  const payload = (version, used, remaining, size = 1000000) => ({
    version, model: { display_name: 'x' }, workspace: { current_dir: '/x' },
    context_window: { total_input_tokens: used, remaining_percentage: remaining, context_window_size: size },
  });
  const shown = (data) => Number(buildStatuslineOutput(data, { ...mockDeps(), env: {} }).match(/[█░] (\d+)%/)[1]);

  test('readings taken on 2.1.346 (2026-12-14) give the window the host uses', () => {
    for (const [used, remaining, window] of [[290380, 27, 400000], [230896, 42, 400000], [914979, 9, 1000000], [267521, 73, 1000000]]) {
      const w = hostCompactWindow(payload('2.1.346', used, remaining));
      assert.ok(Math.abs(w - window) / window < 0.02, `${used} tokens, ${remaining}% left: ${w}, expected about ${window}`);
    }
  });

  test('the bar reaches 100% where the host compacts, not at 80% of its window', () => {
    assert.equal(shown(payload('2.1.346', 290380, 27)), 80, '290K of about 365K; the 80% scale showed 91%');
    assert.equal(shown(payload('2.1.346', 914979, 9)), 95, '915K of about 967K; the 80% scale showed 100%');
    assert.equal(shown(payload('2.1.346', 367000, 8)), 100);
  });

  test('an older host, or a payload with no token count or version, keeps the 80% scale', () => {
    assert.equal(shown(payload('2.1.335', 290380, 71)), 36);
    assert.equal(shown(payload(undefined, 290380, 71)), 36);
    assert.equal(shown(payload('2.1.346', undefined, 28.5)), 89);
    assert.equal(hostCompactWindow(payload('2.1.336', 100000, 50)), 200000);
    assert.equal(hostCompactWindow(payload('2.2.0', 100000, 50)), 200000);
    for (const remaining of [0, 100, null]) assert.equal(hostCompactWindow(payload('2.1.346', 400000, remaining)), null, `${remaining}% left`);
  });

  test('the bar ends where the monitor says the host compacts, whatever the override; at the model window when compaction is off', () => {
    const { barEnd } = require('../hooks/pan-statusline.js');
    const { compactTrigger } = require('../hooks/pan-context-monitor.js');
    for (const [window, modelWindow] of [[200000, 200000], [400000, 1000000], [1000000, 1000000]]) {
      for (const pct of [undefined, '50', '90', '99', '0', '100', 'x']) {
        const env = pct === undefined ? {} : { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: pct };
        assert.equal(barEnd({ window, modelWindow, env }), compactTrigger({ modelWindow, hostWindow: window, env }), `${window}, override ${pct}`);
      }
      assert.equal(barEnd({ window, modelWindow, env: { DISABLE_AUTO_COMPACT: '1' } }), modelWindow);
      assert.equal(barEnd({ window, modelWindow, settings: [{}, { autoCompactEnabled: false }] }), modelWindow);
    }
  });

  test('the status line applies the override and the compaction setting it finds', () => {
    const data = payload('2.1.346', 100000, 50, 200000);
    const bar = (out) => Number(out.match(/[█░] (\d+)%/)[1]);
    assert.equal(bar(buildStatuslineOutput(data, { ...mockDeps(), env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' } })), 100);
    const scratch = fsReal.mkdtempSync(pathReal.join(os.tmpdir(), 'pan-w1off-'));
    try {
      const deps = { ...mockDeps(), fs: fsReal, path: pathReal, homeDir: scratch, tmpDir: scratch, skipBridge: true, env: {} };
      assert.equal(bar(buildStatuslineOutput(data, deps)), 60);
      fsReal.mkdirSync(pathReal.join(scratch, '.claude'));
      fsReal.writeFileSync(pathReal.join(scratch, '.claude', 'settings.json'), '{"autoCompactEnabled": false}');
      assert.equal(bar(buildStatuslineOutput(data, deps)), 50);
    } finally { fsReal.rmSync(scratch, { recursive: true, force: true }); }
  });

  test('both hooks hold the same compaction margin', () => {
    assert.equal(COMPACT_MARGIN, require('../hooks/pan-context-monitor.js').COMPACT_MARGIN);
  });

  test('the bridge carries the window, and the monitor says nothing in a 1M session at 267K', () => {
    const scratch = fsReal.mkdtempSync(pathReal.join(os.tmpdir(), 'pan-w1-'));
    try {
      buildStatuslineOutput({ ...payload('2.1.346', 267521, 73), session_id: 'w1' }, { fs: fsReal, path: pathReal, homeDir: scratch, tmpDir: scratch });
      const sub = fsReal.readdirSync(scratch).find(f => f.startsWith('pan-hooks-'));
      const m = JSON.parse(fsReal.readFileSync(pathReal.join(scratch, sub, 'claude-ctx-w1.json'), 'utf8'));
      assert.equal(m.compact_window, 990819);
      assert.equal(buildContextWarning(m, null, m.timestamp, { env: {}, settings: [] }).action, 'exit');
    } finally { fsReal.rmSync(scratch, { recursive: true, force: true }); }
  });
});

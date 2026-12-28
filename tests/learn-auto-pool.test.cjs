/**
 * `optimize learn` pools a thin latest session with the ones before it (field reports
 * 2026-12-23, F23): eleven projects' default analysis covered 1 to 8 events, and each
 * report then advised `--sessions N` by hand.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { createTempProject, cleanup } = require('./helpers.cjs');

const TOOLS = path.join(__dirname, '..', 'pan-wizard-core', 'bin', 'pan-tools.cjs');
const learn = (cwd, ...args) => JSON.parse(execFileSync(process.execPath, [TOOLS, 'optimize', 'learn', ...args], { cwd, encoding: 'utf-8' }));

let dir;
beforeEach(() => { dir = createTempProject(); });
afterEach(() => cleanup(dir));

function session(day, events) {
  const sid = `sess_auto_202612${String(day).padStart(2, '0')}`;
  const d = path.join(dir, '.planning', 'optimization', 'traces', sid);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'session.json'), JSON.stringify({ session_id: sid, started_at: `2026-12-${String(day).padStart(2, '0')}T08:00:00Z` }));
  const rows = Array.from({ length: events }, (_, i) => JSON.stringify({ v: 2, ts: `2026-12-${String(day).padStart(2, '0')}T09:00:${String(i).padStart(2, '0')}Z`, session: sid, agent: 'pan-executor', type: 'error', category: 'tool_error', description: 'x', context: { tool: 'Bash', error_class: 'exit_code', message: 'boom', message_sig: 'abc' } }));
  fs.writeFileSync(path.join(d, 'trace.jsonl'), rows.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, '.planning', 'optimization', 'current-session'), sid);
  return sid;
}

describe('optimize learn --session with an id that has no trace', () => {
  test('is refused and writes no report', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-learn-ghost-'));
    try {
      const r = spawnSync(process.execPath, [TOOLS, 'optimize', 'learn', '--session', 'ghost'], { cwd: dir, encoding: 'utf-8' });
      assert.equal(r.status, 1);
      assert.equal(JSON.parse(r.stdout).error, 'No trace session named ghost');
      assert.equal(fs.existsSync(path.join(dir, '.planning')), false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('optimize learn on a thin latest session', () => {
  test('seven sessions of two events each: the default analysis pools them and says so', () => {
    for (let d = 10; d <= 16; d++) session(d, 2);
    const r = learn(dir);
    assert.equal(r.pooled_sessions.length, 7);
    assert.match(r.analysis_path, /pooled-7-sess_auto_20261216-analysis\.json$/);
    assert.match(r.pooled_auto.reason, /2 events/);
    assert.equal(r.summary.total_events, 14);
  });

  test('a session of 10 or more events is analysed alone, and --session is never widened', () => {
    session(10, 4);
    session(11, 12);
    assert.equal(learn(dir).pooled_sessions, undefined);
    session(12, 3);
    const named = learn(dir, '--session', 'sess_auto_20261212');
    assert.equal(named.pooled_sessions, undefined);
    assert.equal(named.summary.total_events, 3);
  });

  test('one thin session and nothing before it is analysed alone', () => {
    session(10, 2);
    const r = learn(dir);
    assert.equal(r.pooled_auto, undefined);
    assert.equal(r.summary.total_events, 2);
  });
});

/**
 * Test cadence in the trace hook (docs/specs/test_cadence_featureai.md, C0).
 *
 * The completion event of a spawn counts the test suites it ran, how long they took,
 * how much output they put in its context, and how many ran again with no file
 * edited since the run before. Read from the agent's own transcript slice only, like
 * the tool failures; the optimizer's analysis sums it per agent type.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildTraceEvents, isTestRunCommand, extractTestRuns, extractToolFailures, readTranscriptSlice } = require('../hooks/pan-trace-logger.js');
const { analyzeEvents } = require('../pan-wizard-core/bin/lib/optimize.cjs');
const { cleanup } = require('./helpers.cjs');

const FIXTURES = path.join(__dirname, 'fixtures', 'hooks');
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
function substitute(value, map) {
  if (typeof value === 'string') return value.replace(/\{\{[A-Z_]+\}\}/g, (m) => (m in map ? map[m] : m));
  if (Array.isArray(value)) return value.map((v) => substitute(v, map));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, map)]));
  return value;
}

describe('isTestRunCommand: a command that runs a suite, not one that reads a test file', () => {
  const runs = [
    'npm test', 'npm run test -- --grep a', 'pnpm test', 'yarn test', 'bun test', 'npm run test:integration', 'pnpm run test:unit -- -x', 'yarn test:e2e',
    'node --test tests/a.test.cjs', 'node --test', 'npx --no-install jest a', 'node_modules/.bin/jest x', 'vitest run', 'npx vitest run src', 'mocha',
    'pytest', 'python -m pytest tests/x.py', 'py -m pytest -x',
    'go test ./...', 'cargo test', 'cargo nextest run', 'dotnet test', 'mvn -q test', './gradlew test', 'make test', 'make check',
    'cd build && ctest -C Release -R foo', 'FOO=1 npx jest', 'rspec', 'phpunit',
    'node ~/.claude/pan-wizard-core/bin/pan-tools.cjs test run --phase 3',
    'C:\\Users\\me\\.claude\\pan-wizard-core\\bin\\pan-tools.cjs test run',
  ];
  const notRuns = [
    'grep -n x tests/a.test.js', 'sed -n 1,5p test.js | head', 'cat tests/jest.config.js', 'git log --grep test', 'echo npm test',
    'code /tmp/jest.md', 'ls src/jest', 'npm install', 'node build.js', 'npm run testing', 'npm run tests', 'grep pan-tools.cjs test run x', '', null, 42,
  ];
  for (const c of runs) test(`runs: ${c}`, () => assert.equal(isTestRunCommand(c), true));
  for (const c of notRuns) test(`not a run: ${JSON.stringify(c)}`, () => assert.equal(isTestRunCommand(c), false));
});

/** A small transcript: tool calls and their results, one second apart unless told. */
function transcript(steps) {
  const out = [];
  let t = Date.parse('2026-12-02T10:00:00.000Z');
  let n = 0;
  for (const s of steps) {
    const id = `toolu_${++n}`;
    out.push({ type: 'assistant', timestamp: new Date(t).toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: s.tool, input: s.input || {} }] } });
    t += s.ms || 1000;
    out.push({ type: 'user', timestamp: new Date(t).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: s.out || 'ok', ...(s.error ? { is_error: true } : {}) }] } });
    t += 500;
  }
  return out;
}
const bash = (command, extra = {}) => ({ tool: 'Bash', input: { command }, ...extra });
const editStep = { tool: 'Edit', input: { file_path: 'a.js', old_string: 'a', new_string: 'b' } };

describe('extractTestRuns: counts, time, output and repeats without an edit', () => {
  test('a run, an edit, a run, then a run with nothing changed between', () => {
    const r = extractTestRuns(transcript([
      bash('npm test', { ms: 4000, out: 'x'.repeat(100) }),
      editStep,
      bash('npm test', { ms: 3000, out: 'y'.repeat(50) }),
      bash('npm test', { ms: 2000, out: 'z'.repeat(10) }),
    ]));
    assert.deepEqual(r, { testRuns: 3, testMs: 9000, testOutputChars: 160, rerunsWithoutEdit: 1 });
  });

  test('a failed run is a run; reads and greps in between are not edits', () => {
    const r = extractTestRuns(transcript([
      bash('pytest -x', { error: true, out: 'Exit code 1\n1 failed' }),
      { tool: 'Read', input: { file_path: 'a.py' } },
      bash('grep -n def a.py'),
      bash('pytest -x'),
    ]));
    assert.equal(r.testRuns, 2);
    assert.equal(r.rerunsWithoutEdit, 1, 'nothing was written between the two runs');
  });

  test('every kind of write counts as an edit: Write, MultiEdit, NotebookEdit', () => {
    for (const tool of ['Write', 'MultiEdit', 'NotebookEdit']) {
      const r = extractTestRuns(transcript([bash('go test ./...'), { tool, input: {} }, bash('go test ./...')]));
      assert.equal(r.rerunsWithoutEdit, 0, tool);
    }
  });

  test('the first run is never a repeat, and a spawn with no runs reports zeros', () => {
    assert.deepEqual(extractTestRuns(transcript([bash('cargo test')])).rerunsWithoutEdit, 0);
    assert.deepEqual(extractTestRuns(transcript([editStep, bash('ls')])), { testRuns: 0, testMs: 0, testOutputChars: 0, rerunsWithoutEdit: 0 });
    assert.deepEqual(extractTestRuns([]), { testRuns: 0, testMs: 0, testOutputChars: 0, rerunsWithoutEdit: 0 });
  });

  test('PowerShell runs count; array-shaped results are measured by their text', () => {
    const recs = transcript([{ tool: 'PowerShell', input: { command: 'npm test' } }]);
    recs[1].message.content[0].content = [{ type: 'text', text: 'abcd' }, { type: 'image', source: {} }];
    assert.deepEqual(extractTestRuns(recs), { testRuns: 1, testMs: 1000, testOutputChars: 4, rerunsWithoutEdit: 0 });
  });

  test('a call with no result yet, or a malformed record, is not counted', () => {
    const recs = transcript([bash('npm test')]).slice(0, 1);
    recs.push(null, { message: { content: 'text' } }, { message: { content: [null, { type: 'tool_result', tool_use_id: 'nope' }] } });
    assert.equal(extractTestRuns(recs).testRuns, 0);
  });

  test("the host's api-request-blob copies are not read: no doubled calls, no lost time", () => {
    // Claude Code writes each API request's content into the transcript again as an
    // untimed `api-request-blob` record (seen 2026-12-02 in every executor transcript of the
    // test-cadence A/B): read, it doubled tool_calls and erased each run's duration.
    const recs = transcript([bash('npm test', { ms: 4000 }), editStep, bash('npm test', { ms: 3000 })]);
    const withBlobs = [];
    for (const r of recs) {
      withBlobs.push(r);
      withBlobs.push({ type: 'api-request-blob', sessionId: 's', agentId: 'a', hash: 'h', message: r.message });
    }
    const file = path.join(os.tmpdir(), `pan-blob-${process.pid}-${Date.now()}.jsonl`);
    try {
      fs.writeFileSync(file, withBlobs.map((r) => JSON.stringify(r)).join('\n') + '\n');
      const slice = readTranscriptSlice(file, 0);
      assert.equal(slice.length, recs.length, 'the blob records are skipped');
      assert.deepEqual(extractTestRuns(slice), { testRuns: 2, testMs: 7000, testOutputChars: 4, rerunsWithoutEdit: 0 });
      assert.equal(extractToolFailures(slice).toolCalls, 3, 'tool calls counted once');
      // The cursor counts every record, blobs included, so a later slice starts after them.
      assert.equal(readTranscriptSlice(file, withBlobs.length).length, 0);
      assert.equal(readTranscriptSlice(file, 2).length, recs.length - 1);
    } finally { fs.rmSync(file, { force: true }); }
  });

  test('an unparseable timestamp leaves the time out, not the run', () => {
    const recs = transcript([bash('npm test')]);
    recs[1].timestamp = 'not a date';
    assert.deepEqual([extractTestRuns(recs).testRuns, extractTestRuns(recs).testMs], [1, 0]);
  });
});

describe('the completion event carries the cadence, from the agent\'s own transcript only', () => {
  const SESSION = 'c0ffee00-0000-4000-8000-000000001202';
  const AGENT = 'afixture0000cad1';
  let project;
  beforeEach(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pan-test-cadence-')));
    fs.mkdirSync(path.join(project, '.planning'), { recursive: true });
  });
  afterEach(() => cleanup(project));

  function seed() {
    const dir = path.join(project, 'transcripts');
    const sub = path.join(dir, SESSION, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const parent = path.join(dir, `${SESSION}.jsonl`);
    const agentFile = path.join(sub, `agent-${AGENT}.jsonl`);
    const map = {
      '{{PROJECT_DIR}}': project, '{{SESSION_ID}}': SESSION, '{{AGENT_ID}}': AGENT, '{{TRANSCRIPT_PATH}}': parent,
      '{{AGENT_TRANSCRIPT_PATH}}': agentFile, '{{SCRATCHPAD_DIR}}': path.join(project, 'scratchpad'), '{{FAKE_SECRET}}': 'redacted',
    };
    const fx = substitute(fixture('subagent-tool-errors-claude.json'), map);
    fs.writeFileSync(parent, JSON.stringify({ type: 'user', sessionId: SESSION, message: { role: 'user', content: 'parent' } }) + '\n');
    fs.writeFileSync(agentFile, fx.agent.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(agentFile.replace(/\.jsonl$/, '.meta.json'), JSON.stringify(fx.meta));
    return { payload: substitute(fixture('subagent-stop-claude.json'), map), records: fx.agent };
  }
  const completionOf = (events) => events.find((e) => e.category === 'agent_completion');

  test('the fixture spawn ran npm test twice, 4 s each, the second with no edit between', () => {
    const { payload } = seed();
    const c = completionOf(buildTraceEvents(payload, 'sess1', project));
    assert.equal(c.v, 6);
    assert.equal(c.context.token_source, 'agent-transcript');
    assert.deepEqual(
      [c.context.test_runs, c.context.test_ms, c.context.test_reruns_without_edit],
      [2, 8000, 1],
    );
    assert.ok(c.context.test_output_chars > 0);
  });

  test('a slice of the shared parent transcript records no cadence', () => {
    const { records } = seed();
    const parentOnly = path.join(project, 'parent-only.jsonl');
    fs.writeFileSync(parentOnly, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const events = buildTraceEvents({ hook_event_name: 'SubagentStop', agent_type: 'pan-executor', transcript_path: parentOnly, session_id: SESSION }, 'sess1', project);
    const c = completionOf(events);
    assert.equal(c.context.token_source, 'transcript');
    assert.deepEqual([c.context.test_runs, c.context.test_ms, c.context.test_output_chars, c.context.test_reruns_without_edit], [null, null, null, null]);
  });

  test('turning error capture off does not turn the cadence off', () => {
    const { payload } = seed();
    fs.writeFileSync(path.join(project, '.planning', 'config.json'), JSON.stringify({ execution: { error_pattern_learning: false } }));
    const c = completionOf(buildTraceEvents(payload, 'sess1', project));
    assert.equal(c.context.tool_errors, null, 'positive control: the capture is off');
    assert.equal(c.context.test_runs, 2);
  });
});

describe('optimize analysis: test cadence per agent type', () => {
  const completion = (agent, ctx) => ({ v: 6, ts: '2026-12-02T10:00:00.000Z', session: 's', agent, type: 'decision', category: 'agent_completion', context: ctx });

  test('sums runs, minutes, output and repeats; ignores completions that did not measure', () => {
    const events = [
      completion('pan-executor', { test_runs: 4, test_ms: 120000, test_output_chars: 2000, test_reruns_without_edit: 1 }),
      completion('pan-executor', { test_runs: 2, test_ms: 60000, test_output_chars: 1000, test_reruns_without_edit: 0 }),
      completion('pan-verifier', { test_runs: 1, test_ms: 30000, test_output_chars: 500, test_reruns_without_edit: 0 }),
      completion('pan-executor', { test_runs: null, test_ms: null }),
      completion('pan-executor', { tool_calls: 3 }),
      { v: 6, ts: '2026-12-02T10:00:00.000Z', session: 's', agent: 'pan-executor', type: 'error', category: 'tool_error', context: { test_runs: 9 } },
    ];
    const { test_cadence: tc } = analyzeEvents(events, {});
    assert.deepEqual(tc['pan-executor'], { spawns: 2, test_runs: 6, test_minutes: 3, test_output_chars: 3000, reruns_without_edit: 1, runs_per_spawn: 3 });
    assert.deepEqual(tc['pan-verifier'], { spawns: 1, test_runs: 1, test_minutes: 0.5, test_output_chars: 500, reruns_without_edit: 0, runs_per_spawn: 1 });
  });

  test('no measured completions: an empty map', () => {
    assert.deepEqual(analyzeEvents([completion('pan-executor', { tool_calls: 1 })], {}).test_cadence, {});
  });
});

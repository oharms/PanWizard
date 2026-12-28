// PAN's Pi extension (ADR-0055): the Task and AskUserQuestion tools and the hook wiring,
// against a stand-in for Pi's extension API and a scripted `pi` process. The same paths
// ran on real Pi 1.2.0 and 1.12.0, with and without oppi, on 2026-12-28.

const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let base;
let ext;       // the extension as installed: <base>/home/extensions/pan-wizard.js
let project;
let argv1;

/** A stand-in for the `pi` executable: records how it was started and plays FAKE_PI. */
const FAKE_PI = `
const fs = require('fs');
let prompt = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { prompt += d; }).on('end', () => {
  const plan = JSON.parse(process.env.FAKE_PI || '{}');
  fs.appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify({ args: process.argv.slice(2), prompt, command: process.env.PAN_PI_COMMAND, depth: process.env.PAN_PI_DEPTH, agent: process.env.PAN_PI_AGENT, cwd: process.cwd() }) + '\\n');
  const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  const usage = { input: 100, output: 7, cacheRead: 50, cacheWrite: 3 };
  say({ type: 'session', id: 'child' });
  process.stdout.write('not json\\n');
  if (plan.tool) {
    say({ type: 'message_end', message: { role: 'assistant', model: 'm1', provider: 'p', usage, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'false' } }] } });
    say({ type: 'message_end', message: { role: 'toolResult', toolCallId: 't1', isError: true, content: [{ type: 'text', text: 'Exit code 1' }] } });
  }
  if (!plan.silent) say({ type: 'message_end', message: { role: 'assistant', model: 'm1', provider: 'p', usage, stopReason: plan.stop || 'stop', errorMessage: plan.error, content: [{ type: 'text', text: plan.text || 'the result' }] } });
  if (plan.stderr) process.stderr.write(plan.stderr);
  if (plan.hang) setInterval(() => {}, 1000); else process.exitCode = plan.code || 0;
});
`;

before(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-pi-ext-'));
  const home = path.join(base, 'home');
  for (const d of ['extensions', 'hooks', 'agents']) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.writeFileSync(path.join(home, 'package.json'), '{"type":"commonjs"}');
  fs.copyFileSync(path.join(ROOT, 'pan-wizard-core', 'pi', 'pan-wizard.js'), path.join(home, 'extensions', 'pan-wizard.js'));
  for (const f of fs.readdirSync(path.join(ROOT, 'hooks')).filter((n) => n.endsWith('.js'))) fs.copyFileSync(path.join(ROOT, 'hooks', f), path.join(home, 'hooks', f));
  fs.rmSync(path.join(home, 'hooks', 'pan-check-update.js')); // it would ask the npm registry
  fs.writeFileSync(path.join(home, 'agents', 'pan-reviewer.md'), '---\r\nname: pan-reviewer\r\ndescription: "x"\r\ntools: read, bash\r\n---\r\n\r\nYou review.\r\n');
  fs.writeFileSync(path.join(base, 'fake-pi.cjs'), FAKE_PI);
  ext = require(path.join(home, 'extensions', 'pan-wizard.js'));
  argv1 = process.argv[1];
});
after(() => { fs.rmSync(base, { recursive: true, force: true }); });

beforeEach(() => {
  project = fs.mkdtempSync(path.join(base, 'project-'));
  fs.mkdirSync(path.join(project, '.planning'));
  process.env.FAKE_PI_LOG = path.join(project, 'pi.log');
  process.argv[1] = path.join(base, 'fake-pi.cjs');
});
afterEach(() => {
  process.argv[1] = argv1;
  for (const k of ['FAKE_PI', 'FAKE_PI_LOG', 'PAN_PI_DEPTH', 'PAN_PI_AGENT', 'PAN_PI_COMMAND']) delete process.env[k];
});

/** Load the extension into a stand-in Pi. */
function load(overrides = {}) {
  const tools = {};
  const handlers = {};
  const sent = [];
  const usage = [];
  const pi = {
    on: (name, fn) => { handlers[name] = fn; },
    registerTool: (t) => { tools[t.name] = t; },
    sendMessage: (m) => sent.push(m),
    getThinkingLevel: () => 'high',
    appendUsage: (u) => usage.push(u),
    ...overrides.pi,
  };
  ext(pi);
  const ctx = {
    cwd: project, hasUI: false, model: { provider: 'hf', id: 'org/model' },
    isProjectTrusted: () => true, sessionManager: { getSessionId: () => 's1' }, ...overrides.ctx,
  };
  return { tools, handlers, sent, usage, ctx, fire: (name, event = {}) => handlers[name]({ type: name, ...event }, ctx) };
}
const started = () => fs.readFileSync(path.join(project, 'pi.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const plan = (name, text) => fs.writeFileSync(path.join(project, '.planning', name), text);
const rows = (...p) => fs.readFileSync(path.join(project, '.planning', ...p), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('when the tools appear', () => {
  test('at session start in a PAN project', async () => {
    const p = load();
    await p.fire('session_start');
    assert.deepEqual(Object.keys(p.tools).sort(), ['AskUserQuestion', 'Task']);
  });

  test('elsewhere only once a /pan- command is typed', async () => {
    fs.rmSync(path.join(project, '.planning'), { recursive: true });
    const p = load();
    await p.fire('session_start');
    await p.fire('input', { text: 'hello /pan-quick', source: 'interactive' });
    assert.deepEqual(Object.keys(p.tools), []);
    assert.deepEqual(await p.fire('input', { text: '/pan-new-project', source: 'interactive' }), { action: 'continue' });
    assert.deepEqual(Object.keys(p.tools).sort(), ['AskUserQuestion', 'Task']);
    const skill = load();
    await skill.fire('input', { text: '/skill:pan-new-project', source: 'interactive' });
    assert.deepEqual(Object.keys(skill.tools).sort(), ['AskUserQuestion', 'Task'], 'a --unified-skills install');
  });

  test('a global copy leaves a trusted project that has its own copy to that copy', async () => {
    fs.mkdirSync(path.join(project, '.pi', 'extensions'), { recursive: true });
    fs.writeFileSync(path.join(project, '.pi', 'extensions', 'pan-wizard.js'), '');
    const own = load();
    await own.fire('session_start');
    await own.fire('input', { text: '/pan-quick x', source: 'interactive' });
    assert.deepEqual(Object.keys(own.tools), []);
    const untrusted = load({ ctx: { isProjectTrusted: () => false } });
    await untrusted.fire('session_start');
    assert.equal(Object.keys(untrusted.tools).length, 2, 'an untrusted project\'s copy never loads, so the global one serves');
  });
});

describe('Task', () => {
  const run = async (p, params, signal) => {
    await p.fire('session_start');
    return p.tools.Task.execute('c1', params, signal, undefined, p.ctx);
  };

  test('starts a fresh pi with the agent\'s instructions, tools and the caller\'s model', async () => {
    const p = load();
    const r = await run(p, { subagent_type: 'pan-reviewer', prompt: 'Review phase 2', model: 'sonnet' });
    assert.equal(r.content[0].text, 'the result');
    const [s] = started();
    assert.deepEqual(s.args, ['--mode', 'json', '--print', '--no-session', '--approve', '--model', 'hf/org/model', '--thinking', 'high', '--tools', 'read,bash', '--no-mcp']);
    assert.match(s.prompt, /You are the PAN agent "pan-reviewer"[\s\S]*You review\.[\s\S]*<task>\nReview phase 2\n<\/task>/);
    assert.equal(s.depth, '1');
    assert.equal(s.agent, 'pan-reviewer');
    assert.equal(fs.realpathSync(s.cwd), fs.realpathSync(project));
  });

  test('a prompt longer than a Windows command line arrives whole', async () => {
    const p = load();
    const long = 'é'.repeat(60000);
    await run(p, { prompt: long });
    assert.ok(started()[0].prompt.includes(long));
  });

  test('general-purpose has no tool limit; an unknown pan- agent is an error, not a guess', async () => {
    const p = load();
    await run(p, { subagent_type: 'general-purpose', prompt: 'x' });
    assert.equal(started()[0].args.includes('--tools'), false);
    await assert.rejects(run(p, { subagent_type: 'pan-nope', prompt: 'x' }), /no agent "pan-nope"/);
    assert.equal(ext.readAgent('../../secret'), null);
  });

  test('an untrusted project is not trusted on the agent\'s behalf', async () => {
    const p = load({ ctx: { isProjectTrusted: () => false } });
    await run(p, { prompt: 'x' });
    assert.ok(started()[0].args.includes('--no-approve'));
    assert.equal(started()[0].args.includes('--approve'), false);
  });

  test('a failed run is an error that carries the reason', async () => {
    for (const [fake, want] of [
      [{ stop: 'error', error: 'rate limited' }, /rate limited/],
      [{ code: 3, stderr: 'boom' }, /exited with code 3[\s\S]*boom/],
      [{ silent: true }, /returned nothing/],
    ]) {
      process.env.FAKE_PI = JSON.stringify(fake);
      await assert.rejects(run(load(), { prompt: 'x' }), want);
    }
  });

  test('stopping the caller stops the agent', async () => {
    process.env.FAKE_PI = JSON.stringify({ hang: true });
    const p = load();
    const stop = new AbortController();
    const going = run(p, { prompt: 'x' }, stop.signal);
    const log = path.join(project, 'pi.log');
    while (!fs.existsSync(log)) await new Promise((r) => setTimeout(r, 20));
    stop.abort();
    await assert.rejects(going, /was stopped/);
  });

  test('agents nest three deep and no further', async () => {
    process.env.PAN_PI_DEPTH = '3';
    await assert.rejects(run(load(), { prompt: 'x' }), /3 levels deep/);
  });

  test('each run is a ledger row with its own tokens, the command, and a traced tool error', async () => {
    process.env.FAKE_PI = JSON.stringify({ tool: true });
    const p = load();
    await p.fire('input', { text: '/pan-exec-phase 2', source: 'interactive' });
    await run(p, { subagent_type: 'pan-reviewer', prompt: 'x' });
    const [row] = rows('metrics', 'tokens.jsonl');
    assert.equal(row.agent, 'pan-reviewer');
    assert.equal(row.command, 'exec-phase');
    assert.equal(row.model, 'm1');
    assert.deepEqual([row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens], [200, 14, 100, 6]);
    const traces = path.join(project, '.planning', 'optimization', 'traces');
    const events = fs.readFileSync(path.join(traces, fs.readdirSync(traces)[0], 'trace.jsonl'), 'utf8');
    assert.match(events, /pan-reviewer/);
    assert.match(events, /tool_error/);
    assert.equal(p.usage.length, 2, 'Pi\'s own cost display counts both calls');
  });

  test('an agent\'s own agents are filed under the command the user typed', async () => {
    process.env.PAN_PI_DEPTH = '1';
    process.env.PAN_PI_COMMAND = 'exec-phase';
    const p = load();
    await p.fire('input', { text: 'You are the PAN agent', source: 'interactive' });
    await run(p, { subagent_type: 'pan-reviewer', prompt: 'x' });
    assert.equal(rows('metrics', 'tokens.jsonl')[0].command, 'exec-phase');
    assert.equal(started()[0].command, 'exec-phase');
  });

  test('works on a Pi without appendUsage (1.2.0)', async () => {
    const p = load({ pi: { appendUsage: undefined } });
    assert.equal((await run(p, { prompt: 'x' })).content[0].text, 'the result');
  });
});

describe('what a child is started with', () => {
  test('only a provider/model id changes the model', () => {
    const parent = { provider: 'hf', id: 'org/m' };
    for (const alias of ['sonnet', 'haiku', 'opus', 'inherit', '', undefined, 'a b/c']) assert.equal(ext.modelFor(alias, parent), 'hf/org/m');
    assert.equal(ext.modelFor('openai/gpt', parent), 'openai/gpt');
    assert.equal(ext.modelFor('sonnet', null), null);
  });

  test('an agent keeps MCP tools only when its file names some', () => {
    const args = (tools) => ext.childArgs({ agent: { tools }, trusted: true });
    assert.ok(args(['read']).includes('--no-mcp'));
    assert.equal(args(['read', 'mcp__context7__*']).includes('--no-mcp'), false);
  });

  test('oppi stays oppi: extensions from the command line are passed on, prompt text is not', () => {
    assert.deepEqual(ext.extensionArgs(['--extension', '/o/oppi.ts', '--print', '-e', 'git:x', '--', '-e', 'text']), ['--extension', '/o/oppi.ts', '--extension', 'git:x']);
  });

  test('a long result keeps its start and its end', () => {
    const r = ext.capResult(`START${'x'.repeat(200000)}END`);
    assert.ok(r.length < 60000 && r.startsWith('START') && r.endsWith('END'));
  });

  test('no more than the limit run at once, and a failure frees its place', async () => {
    const slot = ext.limiter(2);
    let now = 0;
    let most = 0;
    const job = (fail) => slot(async () => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 5)); now--; if (fail) throw new Error('x'); });
    await Promise.allSettled([job(true), job(), job(true), job(), job(), job()]);
    assert.equal(most, 2);
    assert.equal(now, 0);
  });
});

describe('AskUserQuestion', () => {
  const ask = (ui, q) => ext.askOne(ui, { question: 'Which?', header: 'DB', options: [{ label: 'A (Recommended)', description: 'fast' }, { label: 'B' }], ...q });
  const scripted = (picks, inputs = []) => ({ seen: [], async select(t, o) { this.seen.push([t, o]); return picks.shift(); }, async input() { return inputs.shift(); } });

  test('returns the option\'s label, or what the user typed', async () => {
    assert.equal(await ask(scripted(['A (Recommended): fast'])), 'A (Recommended)');
    assert.equal(await ask(scripted(['Other (type an answer)'], ['Postgres'])), 'Postgres');
    assert.equal(await ask(scripted([undefined])), undefined);
  });

  test('several answers are collected until Done', async () => {
    const ui = scripted(['B', 'A (Recommended): fast', 'Done']);
    assert.equal(await ask(ui, { multiSelect: true }), 'B, A (Recommended)');
    assert.equal(ui.seen[1][1].includes('B'), false, 'a chosen option is not offered again');
  });

  test('with nobody there it says so instead of waiting', async () => {
    const p = load();
    await p.fire('session_start');
    const r = await p.tools.AskUserQuestion.execute('c', { questions: [{ question: 'q', options: [] }] }, null, null, p.ctx);
    assert.equal(r.content[0].text, ext.NOBODY);
    const ui = scripted(['B']);
    const seen = await p.tools.AskUserQuestion.execute('c', { questions: [{ question: 'q', options: [{ label: 'B' }] }] }, null, null, { ...p.ctx, hasUI: true, ui });
    assert.equal(seen.content[0].text, 'q\n→ B');
  });
});

describe('hooks', () => {
  test('the guard sees Pi\'s writes, edits and shell writes, and blocks only under enforce', async () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const calls = [
      { toolName: 'write', input: { path: 'a.txt', content: secret } },
      { toolName: 'edit', input: { path: 'a.txt', edits: [{ oldText: 'x', newText: secret }] } },
      { toolName: 'bash', input: { command: `echo ${secret} > a.txt` } },
    ];
    for (const mode of ['report', 'enforce']) {
      plan('config.json', JSON.stringify({ hooks: { guard: mode } }));
      const p = load();
      for (const c of calls) {
        const r = await p.fire('tool_call', c);
        if (mode === 'report') assert.equal(r, undefined);
        else { assert.equal(r.block, true); assert.match(r.reason, /credential/); }
      }
    }
    const logged = rows('guard.jsonl');
    assert.equal(logged.length, 6);
    assert.ok(logged.every((r) => r.host === 'pi' && r.rule === 'secret_write'));
  });

  test('a judge agent\'s own session is held to its role', async () => {
    plan('config.json', '{"hooks":{"guard":"enforce"}}');
    process.env.PAN_PI_AGENT = 'pan-verifier';
    const r = await load().fire('tool_call', { toolName: 'write', input: { path: 'src/a.js', content: 'x' } });
    assert.match(r.reason, /pan-verifier is a judge/);
  });

  test('a call that cannot write starts no process', () => {
    assert.equal(ext.guardPayload({ toolName: 'read', input: { path: 'a' } }, project, 's'), null);
    assert.equal(ext.guardPayload({ toolName: 'bash', input: { command: 'npm test' } }, project, 's'), null);
  });

  test('after a compaction the position comes back', async () => {
    plan('state.md', '# State\n\n**Current Phase:** 3\n**Status:** Building\n');
    plan('roadmap.md', '- [ ] **Phase 3: Payments**\n');
    const p = load();
    const messages = [{ role: 'compactionSummary', summary: 's', timestamp: 1 }, { role: 'user', content: 'next' }];
    assert.equal(await p.fire('context', { messages: [messages[1]] }), undefined, 'nothing before a compaction');
    await p.fire('session_compact');
    const seen = (await p.fire('context', { messages })).messages;
    assert.deepEqual(seen.map((m) => m.role), ['compactionSummary', 'user', 'user']);
    assert.match(seen[1].content[0].text, /Current phase: 3/);
    assert.equal(seen[2], messages[1]);
    plan('state.md', '# State\n\n**Current Phase:** 4\n**Status:** Building\n');
    plan('roadmap.md', '- [x] **Phase 3: Payments**\n- [ ] **Phase 4: Reports**\n');
    const again = async () => (await p.fire('context', { messages })).messages[1].content[0].text;
    assert.match(await again(), /Current phase: 3/, 'the same text within a prompt keeps the provider\'s cache');
    await p.fire('input', { text: 'go on', source: 'interactive' });
    assert.match(await again(), /Current phase: 4/, 'the next prompt sees where the project is now');
    const resumed = load();
    assert.match((await resumed.fire('context', { messages })).messages[1].content[0].text, /Current phase: 4/, 'a resumed session gets it too');
    assert.equal(p.sent.length, 0, 'a sent message makes Pi start a turn nobody asked for');
    assert.equal(await p.fire('context', { messages: [messages[1]] }), undefined, 'no summary, no position');
  });

  test('auto-advance continues a finished turn once, and logs the command', async () => {
    plan('config.json', '{"mode":"yolo","workflow":{"auto_advance":true}}');
    plan('state.md', '# State\n\n**Current Phase:** 1\n**Status:** Building\n');
    plan('roadmap.md', '- [ ] **Phase 1: Test**\n');
    const p = load();
    await p.fire('input', { text: '/pan-exec-phase 1', source: 'interactive' });
    const event = { outcome: 'completed', entries: [{ type: 'custom', customType: 'theirs' }], continue: false };
    assert.equal(await p.fire('agent_before_settle', { ...event, outcome: 'aborted' }), undefined);
    const r = await p.fire('agent_before_settle', event);
    assert.equal(r.continue, true);
    assert.equal(r.entries.length, 2, 'another extension\'s entry is kept');
    assert.match(r.entries[1].content, /auto-advance/);
    assert.equal(await p.fire('agent_before_settle', event), undefined, 'one continuation per prompt');
    assert.equal(rows('metrics', 'commands.jsonl')[0].command, 'exec-phase');
    process.env.PAN_PI_DEPTH = '1';
    const child = load();
    assert.equal(await child.fire('agent_before_settle', event), undefined, 'an agent\'s session ends when its task does');
  });

  test('outside a PAN project no hook runs', async () => {
    fs.rmSync(path.join(project, '.planning'), { recursive: true });
    const p = load();
    assert.equal(await p.fire('tool_call', { toolName: 'write', input: { path: '.env', content: `ghp_${'a1B2'.repeat(9)}` } }), undefined);
    await p.fire('session_compact');
    assert.equal(await p.fire('context', { messages: [{ role: 'compactionSummary' }] }), undefined);
    assert.equal(fs.existsSync(path.join(project, '.planning')), false);
  });
});

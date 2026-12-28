'use strict';
// PAN Wizard extension for Pi (and oppi, Hugging Face's Pi extension) — ADR-0055
//
// Pi has no subagents, no question tool and no command hooks: its extensions add them.
// This one gives PAN's commands, agents and hook scripts what they rely on elsewhere:
//
//   Task              a tool with the parameters PAN's workflows already use
//                     (subagent_type, prompt, description, model). Each call runs in a
//                     fresh `pi` process, so every agent starts with a clean context.
//   AskUserQuestion   a tool over Pi's select and input dialogs. In a run with nobody
//                     there (print, JSON, a subagent) it says so, and the model takes
//                     the recommended option.
//   hooks             PAN's own hook scripts, installed beside this file in hooks/, run
//                     as child processes with the payload Claude Code sends them:
//                       tool_call            pan-guard            (can block the call)
//                       context              pan-state-reinject   (position after a compaction)
//                       agent_before_settle  pan-stop-guard       (auto-advance)
//                       a finished Task      pan-cost-logger, pan-trace-logger
//                       session_start        pan-check-update
//
// Installed by the PAN installer as <pi config dir>/extensions/pan-wizard.js, below the
// `{"type":"commonjs"}` package.json PAN writes there. It imports nothing from Pi, so it
// is not tied to one Pi version: read against the extension types of 1.2.0 (the version
// oppi pins) and 1.12.0 on 2026-12-28.
//
// The agent's instructions travel in the prompt, never as an appended system prompt:
// oppi replaces the system prompt and passes on context files only.
//
// Inert outside a PAN project: nothing is registered until the project has a planning
// tree or a /pan-* command is typed. Hooks fail open; a matched guard denial blocks.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const CONFIG_ROOT = path.resolve(__dirname, '..');
// `/skill:pan-<name>` is the form after a `--unified-skills` install.
const PAN_COMMAND_RE = /^\s*\/(?:skill:)?pan-([a-z0-9][a-z0-9-]*)/i;
const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_DEPTH = 3;
const MAX_PARALLEL = 4;
const RESULT_MAX = 50 * 1024;
const HOOK_TIMEOUT_MS = 15000;
// Shell commands that may write a file: the guard's own quick test, so that a command
// that cannot match does not cost a process.
const SHELL_WRITE_RE = />|\btee\b|\bsed\b|\bcp\b|\bmv\b|-content\b|out-file\b/i;

/** Claude tool names in an agent's frontmatter, as Pi names them. The rest have no Pi tool. */
const PI_TOOL_NAMES = Object.freeze({ bash: 'Bash', read: 'Read', edit: 'Edit', write: 'Write', grep: 'Grep', find: 'Glob', ls: 'LS' });

/** Same rule as planningDirName() in the hooks and in pan-wizard-core/opencode/pan-wizard.js. */
function planningDirName() {
  const raw = process.env.PAN_PLANNING_DIR || '';
  if (raw.trim()) {
    const rel = raw.trim().replace(/\\/g, '/');
    const bad = rel.startsWith('/') || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..');
    if (!bad) return rel;
  }
  const track = (process.env.PAN_TRACK || '').trim();
  if (track && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(track)) return `.planning/tracks/${track}`;
  return '.planning';
}

function hasPlanningTree(cwd) {
  try { return fs.existsSync(path.join(cwd, ...planningDirName().split('/'))); } catch { return false; }
}

function depth() {
  const n = Number.parseInt(process.env.PAN_PI_DEPTH || '0', 10);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

// ─── Agents ──────────────────────────────────────────────────────────────────

/** `{name, tools, body}` of an installed agent file, or null. */
function readAgent(name, roots = [CONFIG_ROOT]) {
  if (!AGENT_NAME_RE.test(String(name || ''))) return null;
  for (const root of roots) {
    let text;
    try { text = fs.readFileSync(path.join(root, 'agents', `${name}.md`), 'utf8').replace(/\r\n/g, '\n'); } catch { continue; }
    const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    const tools = m ? (m[1].match(/^tools:[ \t]*(.+)$/m) || [])[1] : null;
    return {
      name,
      tools: tools ? tools.split(',').map((t) => t.trim()).filter(Boolean) : null,
      body: (m ? m[2] : text).trim(),
    };
  }
  return null;
}

/** The text a subagent starts from. */
function composePrompt(agent, task) {
  const role = agent && agent.body
    ? `You are the PAN agent "${agent.name}". Follow these role instructions:\n\n<agent_role>\n${agent.body}\n</agent_role>\n\n`
    : '';
  return `${role}<task>\n${String(task || '').trim()}\n</task>\n\nWork in this session until the task is done. Nobody can answer questions here. Your last message is returned to the agent that started you, so end with the result it asked for.`;
}

/**
 * The model for a subagent. PAN's profiles name Claude tiers (`sonnet`, `haiku`) or
 * `inherit`; Pi runs whatever provider the user logged in to, so only a full
 * `provider/model` id is passed on and anything else keeps the caller's model.
 */
function modelFor(requested, parent) {
  if (typeof requested === 'string' && /^[\w.-]+\/\S+$/.test(requested.trim())) return requested.trim();
  return parent && parent.provider && parent.id ? `${parent.provider}/${parent.id}` : null;
}

/** Extensions named on the command line (`bin/oppi` is `pi --extension oppi.ts`) go to the child too. */
function extensionArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') break;
    if ((argv[i] === '-e' || argv[i] === '--extension') && argv[i + 1]) { out.push('--extension', argv[i + 1]); i++; }
  }
  return out;
}

function childArgs({ agent, model, thinking, trusted, argv }) {
  const args = ['--mode', 'json', '--print', '--no-session', trusted ? '--approve' : '--no-approve', ...extensionArgs(argv || [])];
  if (model) args.push('--model', model);
  if (thinking) args.push('--thinking', thinking);
  if (agent && agent.tools && agent.tools.length) {
    args.push('--tools', agent.tools.join(','));
    // Pi's --tools keeps every MCP tool unless one is named: an agent gets only what its file lists.
    if (!agent.tools.some((t) => t.startsWith('mcp__'))) args.push('--no-mcp');
  }
  return args;
}

/** How to start another copy of the running Pi. */
function piInvocation(args) {
  const script = process.argv[1];
  if (script && !script.startsWith('/$bunfs/') && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] };
  if (!/^(node|bun)(\.exe)?$/i.test(path.basename(process.execPath))) return { command: process.execPath, args };
  return { command: 'pi', args };
}

function killTree(child) {
  if (process.platform === 'win32' && child.pid) {
    try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {}); return; } catch { /* below */ }
  }
  child.kill('SIGTERM');
  setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 5000).unref();
}

function textOf(message) {
  const c = message && message.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n') : '';
}

/** Keep the start and the end of an oversized result. */
function capResult(text) {
  if (text.length <= RESULT_MAX) return text;
  const head = Math.floor(RESULT_MAX / 3);
  return `${text.slice(0, head)}\n\n[… ${text.length - RESULT_MAX} characters left out …]\n\n${text.slice(-(RESULT_MAX - head))}`;
}

/** Run one subagent: `{messages, text, error}`. Never rejects. */
function runAgent({ prompt, args, cwd, env, signal, onText }) {
  return new Promise((resolve) => {
    const messages = [];
    let stderr = '';
    let buffer = '';
    let aborted = false;
    let settled = false;
    const inv = piInvocation(args);
    let child;
    try {
      child = spawn(inv.command, inv.args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      resolve({ messages, text: '', error: `could not start pi: ${e.message}` });
      return;
    }
    const line = (raw) => {
      let event;
      try { event = JSON.parse(raw); } catch { return; }
      if (!event || event.type !== 'message_end' || !event.message) return;
      messages.push(event.message);
      if (event.message.role === 'assistant' && onText) onText(textOf(event.message));
    };
    const stop = () => { aborted = true; killTree(child); };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', stop);
      const last = messages.filter((m) => m.role === 'assistant').pop();
      let err = error;
      if (aborted) err = 'the subagent was stopped';
      else if (!err && last && (last.stopReason === 'error' || last.stopReason === 'aborted')) err = last.errorMessage || `the model call ended with ${last.stopReason}`;
      else if (!err && !last) err = 'the subagent returned nothing';
      if (err && stderr.trim()) err += `\n${stderr.trim().slice(-2000)}`;
      resolve({ messages, text: last ? textOf(last) : '', error: err || null });
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buffer += d;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach(line);
    });
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000); });
    child.on('error', (e) => finish(`could not start pi: ${e.message}`));
    child.on('close', (code) => {
      if (buffer.trim()) line(buffer);
      finish(code === 0 ? null : `pi exited with code ${code}`);
    });
    // Through stdin: an agent's instructions are longer than Windows allows on a command line.
    child.stdin.on('error', () => { /* the child ended first; close reports it */ });
    child.stdin.end(prompt);
    if (signal) {
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }
  });
}

// ─── Hooks ───────────────────────────────────────────────────────────────────

/** Run one PAN hook script with a payload on stdin: `{code, stdout, stderr}`. Fails open. */
function runHook(script, args, payload, cwd) {
  return new Promise((resolve) => {
    const file = path.join(CONFIG_ROOT, 'hooks', script);
    const none = { code: 0, stdout: '', stderr: '' };
    if (!fs.existsSync(file)) { resolve(none); return; }
    // Pi can be a compiled binary, which cannot run a script: then `node` from PATH.
    const node = /^node(\.exe)?$/i.test(path.basename(process.execPath)) ? process.execPath : 'node';
    let stdout = '';
    let stderr = '';
    try {
      const child = spawn(node, [file, ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const timer = setTimeout(() => { child.kill(); resolve(none); }, HOOK_TIMEOUT_MS);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', () => { clearTimeout(timer); resolve(none); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code: code || 0, stdout, stderr }); });
      child.stdin.on('error', () => {});
      child.stdin.end(JSON.stringify(payload));
    } catch { resolve(none); }
  });
}

/** A Pi tool call's input in the field names PAN's hooks read. */
function claudeInput(tool, input) {
  const i = input && typeof input === 'object' ? input : {};
  if (tool === 'bash') return { command: String(i.command || i.cmd || '') };
  const out = { ...i, file_path: i.path || i.file_path };
  if (Array.isArray(i.edits)) out.edits = i.edits.map((e) => ({ old_string: e && (e.oldText || e.old_string), new_string: e && (e.newText || e.new_string) }));
  const added = i.newText || i.new_string;
  if (typeof added === 'string') out.new_string = added;
  return out;
}

/** The PreToolUse payload for a Pi tool call that may write a file, or null. */
function guardPayload(event, cwd, sessionId) {
  const tool = String((event && event.toolName) || '').toLowerCase();
  if (tool !== 'write' && tool !== 'edit' && tool !== 'bash') return null;
  const input = claudeInput(tool, event.input);
  if (tool === 'bash' && !SHELL_WRITE_RE.test(input.command)) return null;
  const agent = process.env.PAN_PI_AGENT;
  return { hook_event_name: 'PreToolUse', tool_name: PI_TOOL_NAMES[tool], tool_input: input, cwd, session_id: sessionId, ...(agent ? { agent_type: agent } : {}) };
}

/** A subagent's messages as the transcript lines the cost and trace loggers read. */
function claudeTranscript(messages, sessionId) {
  return messages.map((m, n) => {
    const base = { sessionId, uuid: `pi-${n}`, timestamp: new Date(m.timestamp || Date.now()).toISOString() };
    if (m.role === 'assistant') {
      const u = m.usage || {};
      const content = (Array.isArray(m.content) ? m.content : []).map((b) => {
        if (b.type === 'toolCall') return { type: 'tool_use', id: b.id, name: PI_TOOL_NAMES[b.name] || b.name, input: claudeInput(b.name, b.arguments) };
        return b.type === 'text' ? { type: 'text', text: b.text } : null;
      }).filter(Boolean);
      return {
        ...base,
        type: 'assistant',
        requestId: `pi-${n}`,
        message: {
          id: `pi-${n}`, role: 'assistant', model: m.model, content,
          usage: { input_tokens: u.input || 0, output_tokens: u.output || 0, cache_read_input_tokens: u.cacheRead || 0, cache_creation_input_tokens: u.cacheWrite || 0 },
        },
      };
    }
    if (m.role === 'toolResult') {
      return { ...base, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: m.toolCallId, is_error: m.isError === true, content: textOf(m) }] } };
    }
    return { ...base, type: 'user', message: { role: 'user', content: textOf(m) } };
  }).map((r) => JSON.stringify(r)).join('\n') + '\n';
}

/** Write text to a private temporary file for the duration of `fn`. */
async function withTempFile(name, text, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-pi-'));
  try {
    const file = path.join(dir, name);
    fs.writeFileSync(file, text, { mode: 0o600 });
    return await fn(file);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the system's temp cleanup has it */ }
  }
}

async function logAgentRun({ name, id, messages, cwd, sessionId, command }) {
  if (!hasPlanningTree(cwd) || !messages.length) return;
  try {
    await withTempFile(`agent-${id}.jsonl`, claudeTranscript(messages, sessionId), async (file) => {
      const payload = { hook_event_name: 'SubagentStop', session_id: sessionId, cwd, agent_type: name, agent_id: id, agent_transcript_path: file, ...(command ? { command } : {}) };
      await runHook('pan-cost-logger.js', [], payload, cwd);
      await runHook('pan-trace-logger.js', [], payload, cwd);
    });
  } catch { /* telemetry never fails a run */ }
}

// ─── Tools ───────────────────────────────────────────────────────────────────

const TASK_PARAMETERS = {
  type: 'object',
  properties: {
    subagent_type: { type: 'string', description: 'The agent to run, for example pan-executor, or general-purpose' },
    prompt: { type: 'string', description: 'The whole task. The agent sees nothing of this conversation' },
    description: { type: 'string', description: 'A few words naming the task' },
    model: { type: 'string', description: 'Optional provider/model id. Any other value keeps the current model' },
  },
  required: ['prompt'],
};

const QUESTION_PARAMETERS = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          header: { type: 'string' },
          multiSelect: { type: 'boolean' },
          options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } }, required: ['label'] } },
        },
        required: ['question', 'options'],
      },
    },
  },
  required: ['questions'],
};

const OTHER = 'Other (type an answer)';
const DONE = 'Done';
const NOBODY = 'Nobody can answer in this run. For each question take the option marked (Recommended), or the first one, carry on, and say in your result what you assumed.';

async function askOne(ui, q) {
  const options = (Array.isArray(q.options) ? q.options : []).filter((o) => o && o.label);
  const rows = new Map(options.map((o) => [o.description ? `${o.label}: ${o.description}` : o.label, o.label]));
  const title = q.header ? `${q.header}: ${q.question}` : q.question;
  const typed = () => ui.input(title, 'Your answer');
  if (!q.multiSelect) {
    const pick = await ui.select(title, [...rows.keys(), OTHER]);
    return pick === OTHER ? typed() : rows.get(pick);
  }
  const chosen = [];
  for (;;) {
    const left = [...rows.keys()].filter((r) => !chosen.includes(rows.get(r)));
    const pick = await ui.select(chosen.length ? `${title} (chosen: ${chosen.join(', ')})` : title, [...left, OTHER, DONE]);
    if (pick === undefined && !chosen.length) return undefined;
    if (pick === undefined || pick === DONE) return chosen.join(', ') || 'none of them';
    const answer = pick === OTHER ? await typed() : rows.get(pick);
    if (answer) chosen.push(answer);
  }
}

/** Run at most `max` at a time. */
function limiter(max) {
  let running = 0;
  const waiting = [];
  return async (fn) => {
    if (running >= max) await new Promise((go) => waiting.push(go));
    else running++;
    try { return await fn(); } finally {
      const next = waiting.shift();
      if (next) next(); else running--;
    }
  };
}

// ─── Extension ───────────────────────────────────────────────────────────────

function panExtension(pi) {
  let registered = false;
  let command = (depth() > 0 && process.env.PAN_PI_COMMAND) || null; // the PAN command the user last typed
  let commandTurn = 0;     // which command turn that is, for the command log
  let continued = false;   // the stop guard has sent this turn back once
  let position;            // PAN's position for a compacted session: undefined until it is read
  let spawned = 0;
  const slot = limiter(MAX_PARALLEL);

  const sessionOf = (ctx) => {
    try { return ctx.sessionManager.getSessionId() || 'pi'; } catch { return 'pi'; }
  };
  const trusted = (ctx) => {
    try { return ctx.isProjectTrusted() === true; } catch { return false; }
  };
  /** A global copy leaves a project that has its own, loaded, copy to that one. */
  const standsAside = (ctx) => {
    const own = path.join(ctx.cwd, '.pi');
    if (path.resolve(own) === CONFIG_ROOT) return false;
    return fs.existsSync(path.join(own, 'extensions', path.basename(__filename))) && trusted(ctx);
  };
  const active = (ctx) => !standsAside(ctx) && hasPlanningTree(ctx.cwd);

  function registerTools() {
    if (registered) return;
    registered = true;
    pi.registerTool({
      name: 'Task',
      label: 'Task',
      description: 'Run a PAN agent on a task in its own fresh Pi session and return its result. Several Task calls in one message run in parallel.',
      parameters: TASK_PARAMETERS,
      async execute(callId, params, signal, onUpdate, ctx) {
        const level = depth();
        if (level >= MAX_DEPTH) throw new Error(`Task: agents may start agents ${MAX_DEPTH} levels deep, and this is the last level. Do the work here.`);
        const name = String(params.subagent_type || 'general-purpose');
        const agent = readAgent(name, trusted(ctx) ? [path.join(ctx.cwd, '.pi'), CONFIG_ROOT] : [CONFIG_ROOT]);
        if (!agent && /^pan-/.test(name)) throw new Error(`Task: there is no agent "${name}" in ${path.join(CONFIG_ROOT, 'agents')}.`);
        let thinking = null;
        try { thinking = pi.getThinkingLevel(); } catch { /* the child uses its default */ }
        const id = `pi-${process.pid}-${Date.now().toString(36)}-${++spawned}`;
        const run = await slot(() => runAgent({
          prompt: composePrompt(agent, params.prompt),
          args: childArgs({ agent, model: modelFor(params.model, ctx.model), thinking, trusted: trusted(ctx), argv: process.argv.slice(2) }),
          cwd: ctx.cwd,
          env: { PAN_PI_DEPTH: String(level + 1), PAN_PI_AGENT: name, PAN_PI_COMMAND: command || '' },
          signal,
          onText: (text) => { if (onUpdate && text) onUpdate({ content: [{ type: 'text', text: capResult(text) }], details: { agent: name } }); },
        }));
        for (const m of run.messages) {
          // Pi's own cost display counts the agents too, from the version that can.
          if (m.role === 'assistant' && m.usage && typeof pi.appendUsage === 'function') {
            try { pi.appendUsage({ kind: 'subagent', provider: m.provider, model: m.model, usage: m.usage, note: name }); } catch { /* display only */ }
          }
        }
        await logAgentRun({ name, id, messages: run.messages, cwd: ctx.cwd, sessionId: sessionOf(ctx), command });
        if (run.error) throw new Error(`Task: ${name} failed: ${run.error}${run.text ? `\n\nIts last message:\n${capResult(run.text)}` : ''}`);
        return { content: [{ type: 'text', text: capResult(run.text) || '(the agent finished without a message)' }], details: { agent: name } };
      },
    });
    pi.registerTool({
      name: 'AskUserQuestion',
      label: 'Question',
      description: 'Ask the user one to four questions, each with options to choose from, and return the answers.',
      parameters: QUESTION_PARAMETERS,
      executionMode: 'sequential',
      async execute(callId, params, signal, onUpdate, ctx) {
        const questions = Array.isArray(params.questions) ? params.questions : [];
        if (!ctx.hasUI) return { content: [{ type: 'text', text: NOBODY }], details: { answered: false } };
        const lines = [];
        for (const q of questions) {
          const answer = await askOne(ctx.ui, q);
          lines.push(`${q.question}\n→ ${answer === undefined ? '(the user closed the question without an answer)' : answer}`);
        }
        return { content: [{ type: 'text', text: lines.join('\n\n') || 'No question was given.' }], details: { answered: true } };
      },
    });
  }

  pi.on('session_start', async (event, ctx) => {
    if (!active(ctx)) return;
    registerTools();
    if (depth() === 0) runHook('pan-check-update.js', [], {}, ctx.cwd); // not awaited: it only refreshes a cache
  });

  pi.on('input', async (event, ctx) => {
    if (event.source !== 'extension') { continued = false; position = undefined; }
    const m = String(event.text || '').match(PAN_COMMAND_RE);
    if (event.source !== 'extension' && (m || depth() === 0)) command = m ? m[1].toLowerCase() : null;
    if (m) commandTurn++;
    if (m && !standsAside(ctx)) registerTools();
    return { action: 'continue' };
  });

  pi.on('tool_call', async (event, ctx) => {
    if (!active(ctx)) return undefined;
    const payload = guardPayload(event, ctx.cwd, sessionOf(ctx));
    if (!payload) return undefined;
    const r = await runHook('pan-guard.js', ['--host', 'pi'], payload, ctx.cwd);
    return r.code === 2 ? { block: true, reason: r.stderr.trim() || 'PAN guard blocked this write.' } : undefined;
  });

  pi.on('session_compact', () => { position = undefined; });

  // A compacted session's requests carry the position right after the summary, read again
  // after each compaction and each prompt, so it follows the project. pi.sendMessage() would
  // queue it instead: after an automatic compaction Pi then starts a turn nobody asked for,
  // which can fill the window and compact again (measured on 1.2.0 and 1.12.0, 2026-12-28).
  pi.on('context', async (event, ctx) => {
    const at = event.messages.findIndex((m) => m.role === 'compactionSummary');
    if (at < 0 || !active(ctx)) return undefined;
    if (position === undefined) {
      position = null;
      const r = await runHook('pan-state-reinject.js', [], { hook_event_name: 'SessionStart', source: 'compact', cwd: ctx.cwd, session_id: sessionOf(ctx) }, ctx.cwd);
      try { position = JSON.parse(r.stdout).hookSpecificOutput.additionalContext || null; } catch { /* nothing in flight */ }
    }
    if (!position) return undefined;
    const note = { role: 'user', content: [{ type: 'text', text: position }], timestamp: event.messages[at].timestamp };
    return { messages: [...event.messages.slice(0, at + 1), note, ...event.messages.slice(at + 1)] };
  });

  pi.on('agent_before_settle', async (event, ctx) => {
    if (depth() > 0 || event.continue || event.outcome !== 'completed' || !active(ctx)) return undefined;
    const sessionId = sessionOf(ctx);
    const payload = { hook_event_name: 'Stop', stop_hook_active: continued, cwd: ctx.cwd, session_id: sessionId };
    // The guard also logs the turn's PAN command, which it reads from a transcript.
    const typed = command ? `${JSON.stringify({ type: 'user', uuid: `pi-${commandTurn}`, message: { role: 'user', content: `<command-name>/pan-${command}</command-name>` } })}\n` : '';
    const r = await withTempFile('session.jsonl', typed, (file) => runHook('pan-stop-guard.js', [], { ...payload, transcript_path: file }, ctx.cwd));
    let decision = null;
    try { decision = JSON.parse(r.stdout); } catch { /* the stop stands */ }
    if (!decision || decision.decision !== 'block' || !decision.reason) return undefined;
    continued = true;
    return { entries: [...(event.entries || []), { type: 'custom_message', customType: 'pan-stop-guard', content: decision.reason, display: true }], continue: true };
  });
}

module.exports = panExtension;
module.exports.default = panExtension;
Object.assign(module.exports, { readAgent, composePrompt, modelFor, extensionArgs, childArgs, guardPayload, claudeInput, claudeTranscript, capResult, askOne, limiter, runHook, NOBODY });

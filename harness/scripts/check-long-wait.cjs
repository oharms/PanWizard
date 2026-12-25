#!/usr/bin/env node
'use strict';
/**
 * Harness `sh` step: how the executor waited on a test run longer than the host's default
 * Bash timeout. Read from the pan-executor transcripts: every tool call in order, each with
 * its result. Prints JSON and exits 1 when the executor did not wait on its runs in one
 * command:
 *
 *   - it polled: it looked at one run more than once, with no new run or commit between
 *     the looks. A look is a shell call that sleeps outside a loop and reads (`sleep 30;
 *     tail run.log`), a bare sleep and the read after it (a shell read, Read or Grep), a
 *     loop that sleeps, or, once the host has moved the run or a wait on it to the
 *     background at its timeout, a read of the run's output;
 *   - or it never waited in one command: no call with a timeout above two minutes ran to
 *     its end, and no loop slept until a run was done.
 *
 *   node check-long-wait.cjs <workspace>
 *
 * Reported: polls (looks that sleep and then read outside a loop), waits_in_one_command
 * (loops that sleep until a condition holds and ran to their end), long_foreground (calls
 * with a timeout above two minutes that ran to their end), background_runs
 * (run_in_background), timed_out (calls the host moved to the background at their
 * timeout), repeat_looks (looks at a run after its first: what the rule forbids),
 * shell_calls, transcripts. A loop counts only when the sleep sits inside it (shell
 * comments ignored) and the loop ends on a condition: `while`/`until`, or `for` with a
 * `break`. Field reports 2026-12-23 (F12); agents/pan-executor.md <test_cadence>,
 * "Waiting on a long run".
 */
const path = require('path');
const fs = require('fs');
const { projectDir, agentTranscripts } = require('./context-reads.cjs');

const SLEEP_G = /(^|[;&|(){}\s"'`/])(sleep\s+[\d.$]|Start-Sleep\b|timeout\s+\/t\s+\d)/gi;
// A read of a run's output or state. POSIX tools are matched case-sensitively, so git's
// `HEAD` is not `head`; PowerShell's names are not case-sensitive.
const READ_SH_RE = /(^|[;&|(){}\s"'`])(tail|cat|head|grep|egrep|rg|wc|less|more|jobs|ps|pgrep)(?=\s|$)|\bkill\s+-0\b|(^|[;&|(\s])test\s+-[efs]\s|\[\s+!?\s*-[efs]\s/;
const READ_PS_RE = /(^|[;&|(){}\s"'`])(Get-Content|gc|type|Select-String|sls|Receive-Job|Get-Job|Test-Path|Get-Process)(?=\s|$|\))/i;
// A call that starts a test run, in the foreground or with `&`.
const TEST_RUN_RE = /\b(npm\s+(run\s+[\w:-]*)?test|npm\s+t|node\s+--test|npx\s+(jest|vitest|mocha|playwright\s+test)|pnpm\s+test|yarn\s+test|bun\s+test|deno\s+test|pytest|go\s+test|cargo\s+test|dotnet\s+test|make\s+test)\b|\b(mvn|gradlew?)\b[^;&|\n]*\stest\b|pan-tools(\.cjs)?["']?\s+test\s+run\b/;
const COMMIT_RE = /\bgit\b[^;&|\n]*\scommit\b/;
// Claude Code's result for a call it moved to the background at its timeout: "Command did not
// complete within its 120s timeout and was moved to the background (ID: …)", "Command was
// moved to the background (ID: …) after running for 180s", with `toolUseResult.timedOutAfterMs`.
const MOVED_RE = /\bwas moved to the background\b/i;
const EDGE = 120000;

/**
 * Tool calls in a transcript's lines, in order, each with what its result says: `timedOut`
 * when the host moved it to the background, and the `outputPath` it writes. Torn lines are
 * skipped; a tool_use written twice under one id counts once (context-reads.cjs toolCalls).
 */
function callsWithResults(lines) {
  const out = [];
  const byId = new Map();
  for (const l of lines) {
    if (!l.trim()) continue;
    let j;
    try { j = JSON.parse(l); } catch { continue; }
    const content = j && j.message && j.message.content;
    if (!Array.isArray(content)) continue;
    for (const p of content) {
      if (!p) continue;
      if (p.type === 'tool_use') {
        if (p.id && byId.has(p.id)) continue;
        const call = { name: p.name, input: p.input || {}, timedOut: false, outputPath: null };
        if (p.id) byId.set(p.id, call);
        out.push(call);
      } else if (p.type === 'tool_result' && byId.has(p.tool_use_id)) {
        const call = byId.get(p.tool_use_id);
        const text = typeof p.content === 'string' ? p.content
          : Array.isArray(p.content) ? p.content.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n') : '';
        const r = j.toolUseResult && typeof j.toolUseResult === 'object' ? j.toolUseResult : {};
        if (typeof r.timedOutAfterMs === 'number' || MOVED_RE.test(text)) call.timedOut = true;
        const m = /Output is being written to:\s*(\S+)/.exec(text);
        call.outputPath = r.backgroundOutputPath || (m ? m[1] : null) || call.outputPath;
      }
    }
  }
  return out;
}

/** The command without its shell comments: from a `#` at a word start, outside quotes, to the line's end. */
function stripComments(cmd) {
  let out = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) out += cmd[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(cmd[i - 1]))) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Where each sleep starts in the text. */
function sleepPositions(text) {
  return [...text.matchAll(SLEEP_G)].map((m) => m.index + m[1].length);
}

/**
 * Pure: whether the sleep at `pos` sits in a loop that ends on a condition. POSIX shells:
 * between a `while`/`until` at a statement's start and its `done`, or in a `for` loop whose
 * body breaks. PowerShell: in the braces of `while (…)`, `do { … } while|until (…)`, or a
 * `for`/`foreach` that breaks. Quoted scripts (`bash -c '…'`) and loops over lines count.
 */
function inWaitingLoop(text, pos) {
  const tokens = [];
  for (const m of text.matchAll(/\b(do|done)\b/g)) {
    if (m[1] === 'do' && /^\s*\{/.test(text.slice(m.index + 2))) continue; // `do {` is PowerShell's
    tokens.push({ t: m[1], i: m.index });
  }
  const stack = [];
  for (let k = 0; k < tokens.length; k++) {
    if (tokens[k].t === 'do') { stack.push(k); continue; }
    const ko = stack.pop();
    if (ko === undefined) continue;
    const open = tokens[ko].i;
    const close = tokens[k].i;
    // The loop's keyword starts a statement between the token before its `do` and the `do`:
    // `while ! grep -q "for" r.log; do` is a while loop, whatever its pattern says.
    const from = ko > 0 ? tokens[ko - 1].i + tokens[ko - 1].t.length : 0;
    const heads = [...text.slice(from, open).matchAll(/(^|[;&|(){}\n"'`])\s*(while|until|for|select)\b/g)];
    if (!heads.length) continue;
    const cond = heads.find((h) => h[2] === 'while' || h[2] === 'until');
    const head = cond || heads[0];
    const start = from + head.index + head[0].length - head[2].length;
    if (pos <= start || pos >= close) continue;
    if (cond || /\bbreak\b/.test(text.slice(open, close))) return true;
  }
  const opens = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') { opens.push(i); continue; }
    if (text[i] !== '}') continue;
    const o = opens.pop();
    if (o === undefined || pos <= o || pos >= i) continue;
    const before = text.slice(0, o);
    if (/\b(while|until)\s*\([\s\S]*\)\s*$/i.test(before)) return true;
    if (/\bdo\s*$/i.test(before) && /^\}\s*(while|until)\b/i.test(text.slice(i))) return true;
    if (/\b(for|foreach)\s*\([\s\S]*\)\s*$/i.test(before) && /\bbreak\b/i.test(text.slice(o, i))) return true;
  }
  return false;
}

const baseName = (p) => String(p || '').replace(/\\/g, '/').split('/').pop().toLowerCase();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whether a command names one of the files: as a path's last part, not inside another name. */
const names = (text, files) => [...files].some((o) => new RegExp(`(^|[\\s/\\\\"'=:])${escapeRe(o)}(?=$|[\\s"';|&)])`, 'i').test(text));

/** The files a command writes its output to: `> run.log`, `&> run.log`, `| tee run.log`. */
function outputTargets(text) {
  const out = [];
  for (const m of text.matchAll(/(?:^|[\s;|(])(?:&|1)?>>?\s*(["']?)([^\s"'&|;<>]+)\1/g)) out.push(baseName(m[2]));
  for (const m of text.matchAll(/\|\s*tee\s+(?:-a\s+)?(["']?)([^\s"'&|;<>]+)\1/g)) out.push(baseName(m[2]));
  return out.filter((b) => b && b !== 'null' && b !== 'nul');
}

/**
 * Pure: classify one agent's tool calls, in order. Each call is `{ name, input }`, with
 * `timedOut` (and `outputPath`) when its result is known (callsWithResults).
 */
function classifyWaits(calls) {
  const c = { shell_calls: 0, polls: 0, waits_in_one_command: 0, long_foreground: 0, background_runs: 0, timed_out: 0, repeat_looks: 0 };
  let looks = 0; // looks at the current run
  let cutOff = false; // the current run, or a wait on it, went on in the background
  let pendingSleep = false; // a bare sleep: the read after it is a look
  const outputs = new Set(); // what the current run writes: its log, the host's output file
  const newRun = () => { looks = 0; cutOff = false; pendingSleep = false; outputs.clear(); };
  const look = () => { looks++; if (looks > 1) c.repeat_looks++; pendingSleep = false; };
  for (const call of calls) {
    const { name } = call;
    const input = call.input || {};
    if (name === 'Bash' || name === 'PowerShell') {
      c.shell_calls++;
      const text = stripComments(String(input.command || ''));
      const bg = input.run_in_background === true;
      const sleeps = sleepPositions(text);
      const loopWait = sleeps.some((p) => inWaitingLoop(text, p));
      const reads = READ_SH_RE.test(text) || READ_PS_RE.test(text);
      if (bg) c.background_runs++;
      if (call.timedOut) c.timed_out++;
      if (bg || (!loopWait && TEST_RUN_RE.test(text)) || COMMIT_RE.test(text)) newRun();
      for (const o of outputTargets(text)) outputs.add(o);
      if (call.outputPath) outputs.add(baseName(call.outputPath));
      const longDone = Number(input.timeout) > EDGE && !bg && !call.timedOut;
      if (longDone) c.long_foreground++;
      const before = looks;
      if (loopWait) {
        look();
        if (!call.timedOut) c.waits_in_one_command++;
      } else if (sleeps.length && reads) {
        c.polls++;
        look();
      } else if (sleeps.length) {
        pendingSleep = true;
      } else if (reads && (pendingSleep || (cutOff && names(text, outputs)))) {
        if (pendingSleep) c.polls++;
        look();
      }
      if (call.timedOut) cutOff = true;
      else if (loopWait) cutOff = false; // the loop ran until its condition held
      // A long call that ran to its end without looking at the run was a run of its own.
      else if (longDone && looks === before) newRun();
    } else if (name === 'Read' || name === 'Grep') {
      const target = baseName(input.file_path || input.path);
      if (pendingSleep || (cutOff && outputs.has(target))) {
        if (pendingSleep) c.polls++;
        look();
      }
    }
  }
  return c;
}

function measure(ws, home, env = process.env) {
  const problems = [];
  const transcripts = agentTranscripts(projectDir(ws, home, env)).filter((t) => t.agentType === 'pan-executor');
  if (!transcripts.length) problems.push('no pan-executor transcript: the model step must set persistSession: true');
  const total = { shell_calls: 0, polls: 0, waits_in_one_command: 0, long_foreground: 0, background_runs: 0, timed_out: 0, repeat_looks: 0 };
  for (const t of transcripts) {
    const c = classifyWaits(callsWithResults(fs.readFileSync(t.file, 'utf8').split('\n')));
    for (const k of Object.keys(total)) total[k] += c[k];
  }
  if (total.repeat_looks > 0) {
    problems.push(`the executor polled a run instead of waiting in one command: ${total.repeat_looks} look(s) after the first (sleep and a read, a read after a separate sleep, or another wait after the host moved one to the background)`);
  }
  if (transcripts.length && total.long_foreground + total.waits_in_one_command === 0) {
    problems.push('the executor never waited on a run in one command: no call with a timeout above two minutes ran to its end, and no loop slept until a run was done');
  }
  return { transcripts: transcripts.length, ...total, problems };
}

if (require.main === module) {
  const ws = process.argv[2];
  if (!ws) { process.stderr.write('usage: check-long-wait.cjs <workspace>\n'); process.exit(2); }
  const r = measure(path.resolve(ws));
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  process.exit(r.transcripts && !r.problems.length ? 0 : 1);
}

module.exports = { classifyWaits, callsWithResults, inWaitingLoop, stripComments, measure };

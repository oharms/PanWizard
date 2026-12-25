#!/usr/bin/env node
'use strict';
/**
 * Harness `sh` step: how the executor waited on a test run longer than the host's default
 * Bash timeout. Read from the pan-executor transcripts. Prints JSON and exits 1 when the
 * executor polled: a shell call that sleeps outside a loop and then reads output
 * (`sleep 30; tail run.log`), made more than once.
 *
 *   node check-long-wait.cjs <workspace>
 *
 * Reported: polls (such calls), waits_in_one_command (a loop that sleeps until the run is
 * done), long_foreground (a call with a timeout above two minutes), background_runs
 * (run_in_background), shell_calls, transcripts. Field reports 2026-12-23 (F12);
 * agents/pan-executor.md <test_cadence>, "Waiting on a long run".
 */
const path = require('path');
const fs = require('fs');
const { toolCalls, projectDir, agentTranscripts } = require('./context-reads.cjs');

const SLEEP_RE = /(^|[;&|(\s])(sleep\s+\d|Start-Sleep\b|timeout\s+\/t\s+\d)/i;
const LOOP_RE = /(^|[;&|(\s])(while|until|for)\s|\bdo\b.*\bdone\b|\bwhile\s*\(/i;
const READ_RE = /(^|[;&|(\s])(tail|cat|head|type|Get-Content|gc|grep|wc)\s|\bjobs\b|\bkill\s+-0\b|\bps\b/i;

/** Pure: classify one agent's shell calls. */
function classifyWaits(calls) {
  const c = { shell_calls: 0, polls: 0, waits_in_one_command: 0, long_foreground: 0, background_runs: 0 };
  for (const { name, input } of calls) {
    if (name !== 'Bash' && name !== 'PowerShell') continue;
    c.shell_calls++;
    const cmd = String(input.command || '');
    if (input.run_in_background === true) c.background_runs++;
    if (Number(input.timeout) > 120000) c.long_foreground++;
    if (!SLEEP_RE.test(cmd)) continue;
    if (LOOP_RE.test(cmd)) c.waits_in_one_command++;
    else if (READ_RE.test(cmd)) c.polls++;
  }
  return c;
}

function measure(ws, home) {
  const problems = [];
  const transcripts = agentTranscripts(projectDir(ws, home)).filter((t) => t.agentType === 'pan-executor');
  if (!transcripts.length) problems.push('no pan-executor transcript: the model step must set persistSession: true');
  const total = { shell_calls: 0, polls: 0, waits_in_one_command: 0, long_foreground: 0, background_runs: 0 };
  for (const t of transcripts) {
    const c = classifyWaits(toolCalls(fs.readFileSync(t.file, 'utf8').split('\n')));
    for (const k of Object.keys(total)) total[k] += c[k];
  }
  if (total.polls > 1) problems.push(`the executor polled a run with sleep and a read across ${total.polls} separate calls`);
  return { transcripts: transcripts.length, ...total, problems };
}

if (require.main === module) {
  const ws = process.argv[2];
  if (!ws) { process.stderr.write('usage: check-long-wait.cjs <workspace>\n'); process.exit(2); }
  const r = measure(path.resolve(ws));
  process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  process.exit(r.transcripts && !r.problems.length ? 0 : 1);
}

module.exports = { classifyWaits, measure };

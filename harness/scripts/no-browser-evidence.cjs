#!/usr/bin/env node
'use strict';
/**
 * Harness `sh` step: write the browser-evidence record `agents/pan-ui-prober.md` tells the
 * prober to write when no browser tool reaches it — outcome `could_not_look`, reason
 * `no_browser_mcp`, one `not_checked` behaviour per must-have truth of the phase's plans,
 * stamped with HEAD — so the scenario can check the engine accepts that shape at tier 0.
 * The live prober (a model with a browser MCP server, and without one) is R9c's paid gate.
 * Prints JSON { file, behaviors } and exits 0; exits 1 on a bad argument.
 *
 *   node no-browser-evidence.cjs <workspace> <phase dir, workspace-relative> <padded phase>
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const [ws, phaseRel, padded] = process.argv.slice(2);
const dir = path.join(ws || '', phaseRel || '');
if (!ws || !phaseRel || !padded || !fs.existsSync(dir)) {
  console.log(JSON.stringify({ error: 'usage: no-browser-evidence.cjs <workspace> <phase dir> <padded phase>' }));
  process.exit(1);
}
const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ws, encoding: 'utf8' }).trim();
const behaviors = [];
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('-plan.md')).sort()) {
  const text = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n');
  const block = /\n\s*truths:\s*\n((?:\s+-\s.*\n)+)/.exec(text);
  const truths = block ? block[1].split('\n').map((l) => l.replace(/^\s*-\s*/, '').replace(/^["']|["']$/g, '').trim()).filter(Boolean) : [];
  truths.forEach((t, i) => behaviors.push({
    id: `b${behaviors.length + 1}`, source: `plan ${f.replace(/-plan\.md$/, '')} truth ${i + 1}`,
    action: `Check: ${t}`, expected: t, class: 'machine', verdict: 'not_checked',
  }));
}
const file = path.join(dir, `${padded}-browser-evidence.json`);
fs.writeFileSync(file, JSON.stringify({
  schema_version: 1, outcome: 'could_not_look', reason: 'no_browser_mcp',
  captured_at: new Date().toISOString(), verified_commit: head, behaviors,
}, null, 2) + '\n');
console.log(JSON.stringify({ file: path.relative(ws, file).split(path.sep).join('/'), behaviors: behaviors.length }));

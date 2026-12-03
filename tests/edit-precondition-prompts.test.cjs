// Field defect F1 (2026-12-03): across 25 `/pan:feedback` reports the trace hook
// recorded about 1,900 failed Edit and 200 failed Write calls of class
// `edit_precondition`, nearly all inside PAN subagents. By signature, about four in
// five were Claude Code's "File has not been read yet" — the agent located the text
// with Grep or a Bash `grep`/`sed`/`cat` and went straight to Edit, which Claude Code
// refuses until the Read tool has opened the file in that session — and the rest
// "String to replace not found" and "modified since read" (a Bash step rewrote the
// file after the Read). A hook cannot catch these: Claude Code rejects them in the
// Edit tool's input validation, before PreToolUse, and fires neither PostToolUse nor
// PostToolUseFailure for them (checked on Claude Code 2.1.335, where a failed Bash
// call fires PostToolUseFailure and a failed Edit fires nothing). So the fix lives in
// the prompts of the agents that edit files, and these tests pin it.

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const AGENTS = path.join(ROOT, 'agents');

/** The tools an agent's frontmatter grants. */
function toolsOf(text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const line = fm && /^tools:\s*(.*)$/m.exec(fm[1]);
  return line ? line[1].split(',').map((t) => t.trim()) : [];
}

const editors = fs.readdirSync(AGENTS)
  .filter((f) => f.endsWith('.md'))
  .map((f) => ({ file: `agents/${f}`, text: fs.readFileSync(path.join(AGENTS, f), 'utf8') }))
  .filter((a) => toolsOf(a.text).includes('Edit'));

describe('agents that Edit read the file with the Read tool first (F1)', () => {
  test('the agents granted Edit are found (the check is not vacuous)', () => {
    const names = editors.map((a) => a.file).sort();
    for (const expected of ['agents/pan-debugger.md', 'agents/pan-executor.md', 'agents/pan-planner.md']) {
      assert.ok(names.includes(expected), `${expected} is granted Edit`);
    }
  });

  for (const { file, text } of editors) {
    test(`${file} says Edit needs a Read-tool read, that a search is not one, and to Read again after a failed Edit`, () => {
      const flat = text.replace(/\s+/g, ' ');
      assert.match(flat, /Edit works only on a file the Read tool opened in this session|Edit, and Write over a file that exists, work only on a file you opened with the Read tool in this session/,
        `${file}: Edit needs a Read-tool read of the file`);
      assert.match(flat, /(?:Grep|search) hit or a Bash `(?:cat|sed)[^`]*`[^.]*is not a Read/,
        `${file}: a Grep or Bash view of the file is not a Read`);
      assert.match(flat, /After a failed Edit, Read the (?:file|section) again before retrying/,
        `${file}: Read again after a failed Edit`);
    });
  }

  test('pan-planner reads its roadmap section with the Read tool, not a shell excerpt, before editing it', () => {
    const planner = fs.readFileSync(path.join(AGENTS, 'pan-planner.md'), 'utf8');
    const step = /<step name="update_roadmap">([\s\S]*?)<\/step>/.exec(planner);
    assert.ok(step, 'update_roadmap step present');
    assert.match(step[1], /Read it with the Read tool \(`offset` and `limit`\)/);
  });
});

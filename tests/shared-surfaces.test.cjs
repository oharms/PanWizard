// Three places that named one runtime, or one file, where several exist.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lib = require('../bin/install-lib.cjs');

const ROOT = path.join(__dirname, '..');
const TOOLS = path.join(ROOT, 'pan-wizard-core', 'bin', 'pan-tools.cjs');
const commands = path.join(ROOT, 'commands', 'pan');

test('a shared skill is the same whichever runtime installed it', () => {
  for (const name of fs.readdirSync(commands)) {
    const source = fs.readFileSync(path.join(commands, name), 'utf8').replace(/\r\n/g, '\n');
    const from = (dir) => lib.rewriteUnifiedSkillCommandContent(source, { corePrefix: './.agents/', pathPrefix: `./${dir}/`, projectDirPrefix: `./${dir}/` });
    assert.equal(from('.pi'), from('.claude'), name);
  }
});

function inProject(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-shared-'));
  const tool = (...args) => spawnSync(process.execPath, [TOOLS, ...args, '--cwd', dir], { encoding: 'utf8' });
  try { fs.mkdirSync(path.join(dir, '.planning')); fn(dir, tool); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('learnings prune refuses a --days that is no number, and deletes nothing', () => {
  inProject((dir, tool) => {
    const file = path.join(dir, '.planning', 'learnings.md');
    fs.writeFileSync(file, '# Learnings\n\n## LEARN-001: keep me\n**Date:** 2020-01-01\n**Type:** pattern\n**Detail:** x\n');
    const before = fs.readFileSync(file, 'utf8');
    const r = tool('learnings', 'prune', '--days', 'abc');
    assert.equal(r.status, 1);
    assert.match(r.stderr + r.stdout, /whole number of days/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });
});

test('distill scan leaves a shared .agents install out', () => {
  inProject((dir, tool) => {
    fs.mkdirSync(path.join(dir, '.agents'));
    const smelly = `function a(x) {\n${'  if (x) { x += 1; }\n'.repeat(80)}  return x;\n}\nmodule.exports = { a };\n`;
    fs.writeFileSync(path.join(dir, '.agents', 'pan.js'), smelly);
    fs.writeFileSync(path.join(dir, 'mine.js'), smelly);
    const r = tool('distill', 'scan');
    assert.match(r.stdout, /mine\.js/);
    assert.doesNotMatch(r.stdout, /\.agents/);
  });
});

test('the HUD shows the conductor\'s abort file', () => {
  inProject((dir) => {
    const { collectHudData } = require('../pan-wizard-core/bin/lib/hud.cjs');
    fs.mkdirSync(path.join(dir, '.planning', 'orchestration'));
    fs.writeFileSync(path.join(dir, '.planning', 'orchestration', 'abort'), '');
    assert.equal(collectHudData(dir).harness.abort, 'abort');
  });
});

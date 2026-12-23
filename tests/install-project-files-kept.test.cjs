/**
 * An update leaves project files alone when PAN's part of them is already current
 * (field reports 2026-12-23, F8, F9, F18).
 *
 * F8: every update rewrote a relative `.mcp.json` PAN entry with absolute paths.
 * F9: a CRLF AGENTS.md was rewritten with only its line endings changed, and the
 * installer said "Updated". F18: a project that tracks `.claude/` in git is told which
 * .gitignore lines would keep PAN's files out of it.
 */

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const lib = require('../bin/install-lib.cjs');
const { installInto } = require('./helpers.cjs');

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-kept-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const install = () => {
  const r = installInto(dir, ['--claude', '--local']);
  assert.equal(r.success, true, r.error);
  return r.output;
};

describe('.mcp.json: an equivalent PAN entry is kept as it is', () => {
  test('a relative entry pointing at the same files survives an update byte-identical', () => {
    install();
    const file = path.join(dir, '.mcp.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.mcpServers.pan = { command: 'node', args: ['.claude/pan-wizard-core/mcp/server.cjs'], env: { PAN_TOOLS_PATH: '.claude/pan-wizard-core/bin/pan-tools.cjs', PAN_PROJECT_ROOT: '.' } };
    cfg.mcpServers.other = { command: 'other-server' };
    const relative = JSON.stringify(cfg, null, 4) + '\n';
    fs.writeFileSync(file, relative);
    const out = install();
    assert.equal(fs.readFileSync(file, 'utf8'), relative);
    assert.match(out, /MCP server already registered/);
  });

  test('an entry pointing elsewhere is replaced', () => {
    install();
    const file = path.join(dir, '.mcp.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.mcpServers.pan = { command: 'node', args: ['old/place/server.cjs'], env: { PAN_TOOLS_PATH: 'old/place/pan-tools.cjs', PAN_PROJECT_ROOT: '.' } };
    fs.writeFileSync(file, JSON.stringify(cfg));
    install();
    const after = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.pan;
    assert.match(after.args[0], /pan-wizard-core[\\/]mcp[\\/]server\.cjs$/);
    assert.ok(path.isAbsolute(after.args[0]));
  });

  test('isEquivalentMcpEntry compares resolved paths and every other key', () => {
    const base = path.join(os.tmpdir(), 'proj');
    const wanted = lib.buildMcpServerEntry('claude', path.join(base, '.claude', 'pan-wizard-core', 'mcp', 'server.cjs'), path.join(base, '.claude', 'pan-wizard-core', 'bin', 'pan-tools.cjs'), base);
    const rel = { command: 'node', args: ['.claude/pan-wizard-core/mcp/server.cjs'], env: { PAN_TOOLS_PATH: '.claude/pan-wizard-core/bin/pan-tools.cjs', PAN_PROJECT_ROOT: '.' } };
    assert.equal(lib.isEquivalentMcpEntry(rel, wanted, base), true);
    assert.equal(lib.isEquivalentMcpEntry({ ...rel, env: { ...rel.env, EXTRA: '1' } }, wanted, base), false);
    assert.equal(lib.isEquivalentMcpEntry({ ...rel, command: 'nodejs' }, wanted, base), false);
    assert.equal(lib.isEquivalentMcpEntry({ ...rel, env: { PAN_TOOLS_PATH: rel.env.PAN_TOOLS_PATH } }, wanted, base), false, 'a missing project root is a difference');
    assert.equal(lib.isEquivalentMcpEntry(null, wanted, base), false);
  });
});

describe('AGENTS.md keeps its line endings', () => {
  test('a CRLF AGENTS.md with a current PAN section is byte-identical after an update', () => {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Project rules\r\n\r\nUse tabs.\r\n');
    install();
    const first = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
    assert.ok(!/[^\r]\n/.test(first), 'every line ends CRLF');
    const out = install();
    assert.equal(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), first);
    assert.match(out, /AGENTS\.md \(PAN section\) is current/);
    assert.doesNotMatch(out, /Updated AGENTS\.md/);
  });

  test('upsert into LF text stays LF', () => {
    const section = lib.buildAgentsMdSection({ mode: 'advisory' });
    const once = lib.upsertAgentsMdSection('# Rules\n', section);
    assert.equal(lib.upsertAgentsMdSection(once, section), once);
    assert.ok(!once.includes('\r'));
  });
});

describe('a tracked runtime directory gets a .gitignore hint', () => {
  test('the hint names the manifest and the core, and is absent when nothing is tracked', () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const first = install();
    assert.doesNotMatch(first, /is tracked in git/);
    execFileSync('git', ['add', '.claude'], { cwd: dir });
    const second = install();
    assert.match(second, /\.claude\/ is tracked in git/);
    assert.match(second, /\.claude\/pan-wizard-core\//);
    assert.match(second, /\.claude\/pan-file-manifest\.json/);
  });

  test('gitignoreLinesFor folds files into their directories', () => {
    assert.deepEqual(lib.gitignoreLinesFor('.claude', ['pan-wizard-core/bin/pan-tools.cjs', 'pan-wizard-core/VERSION', 'commands/pan/quick.md', 'agents/pan-executor.md', 'hooks/pan-statusline.js'], 'pan-file-manifest.json'),
      ['.claude/agents/pan-*', '.claude/commands/pan/', '.claude/hooks/pan-*', '.claude/pan-file-manifest.json', '.claude/pan-wizard-core/']);
  });
});

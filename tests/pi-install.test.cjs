// Pi (and oppi) as an install target (ADR-0055): layout, conversion, registration, uninstall.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const INSTALLER = path.join(ROOT, 'bin', 'install.js');
const lib = require('../bin/install-lib.cjs');
const core = require('../pan-wizard-core/bin/lib/core.cjs');
const { HOSTS } = require('../pan-wizard-core/bin/lib/hosts.cjs');
const { unitPrompt } = require('../pan-wizard-core/bin/lib/autodev.cjs');

const install = (cwd, ...flags) => execFileSync('node', [INSTALLER, ...flags], { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));
const names = (dir) => fs.readdirSync(dir).sort();

describe('Pi: local install', () => {
  let dir;
  let pi;
  let output;
  before(() => {
    dir = tmp('pan-pi-');
    pi = path.join(dir, '.pi');
    output = install(dir, '--pi', '--local');
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('every command is a prompt template, /pan-<name>', () => {
    const commands = names(path.join(ROOT, 'commands', 'pan')).filter((f) => f.endsWith('.md')).map((f) => `pan-${f}`);
    const installed = names(path.join(pi, 'prompts'));
    for (const c of commands) assert.ok(installed.includes(c), `${c} is missing`);
    assert.equal(fs.existsSync(path.join(pi, 'commands')), false, 'Pi reads no commands/ directory');
  });

  test('a prompt template keeps its arguments and names PAN and Pi by their Pi paths', () => {
    const text = fs.readFileSync(path.join(pi, 'prompts', 'pan-exec-phase.md'), 'utf8');
    assert.match(text, /^---\ndescription: ".+"\nargument-hint: ".+"\n---\n\n<pi_adapter>/);
    assert.match(text, /^Phase: \$ARGUMENTS$/m);
    assert.match(text, /^@\.\/\.pi\/pan-wizard-core\/workflows\/exec-phase\.md$/m);
    assert.doesNotMatch(text, /\/pan:|~\/\.claude|allowed-tools/);
  });

  test('no installed prompt or agent holds a placeholder Pi would substitute by accident', () => {
    // Pi replaces $1, $@ and ${1:-x} in a template; PAN means only $ARGUMENTS.
    for (const f of names(path.join(pi, 'prompts'))) {
      assert.doesNotMatch(fs.readFileSync(path.join(pi, 'prompts', f), 'utf8'), /\$[0-9@]|\$\{[0-9@]/, f);
    }
  });

  test('agents carry name, description and Pi tool names, and no model alias', () => {
    const reviewer = fs.readFileSync(path.join(pi, 'agents', 'pan-reviewer.md'), 'utf8');
    assert.match(reviewer, /^---\nname: pan-reviewer\ndescription: ".+"\ntools: read, grep, find, bash\n---/);
    const known = new Set(['read', 'write', 'edit', 'bash', 'grep', 'find', 'Task']);
    for (const f of names(path.join(pi, 'agents'))) {
      const head = fs.readFileSync(path.join(pi, 'agents', f), 'utf8').split('\n---')[0];
      assert.doesNotMatch(head, /^model:/m, f);
      for (const t of (head.match(/^tools: (.+)$/m) || ['', ''])[1].split(', ')) {
        assert.ok(known.has(t) || t.startsWith('mcp__'), `${f}: Pi has no tool "${t}"`);
      }
    }
  });

  test('the extension, the hook scripts and the MCP server are in place', () => {
    assert.equal(
      fs.readFileSync(path.join(pi, 'extensions', 'pan-wizard.js'), 'utf8'),
      fs.readFileSync(path.join(ROOT, 'pan-wizard-core', 'pi', 'pan-wizard.js'), 'utf8'));
    for (const h of ['pan-guard', 'pan-state-reinject', 'pan-stop-guard', 'pan-cost-logger', 'pan-trace-logger', 'pan-check-update']) {
      assert.ok(fs.existsSync(path.join(pi, 'hooks', `${h}.js`)), h);
    }
    const mcp = JSON.parse(fs.readFileSync(path.join(pi, 'mcp.json'), 'utf8')).mcpServers.pan;
    assert.equal(mcp.command, 'node');
    assert.equal(fs.existsSync(mcp.args[0]), true);
    assert.equal('type' in mcp, false, 'Pi rejects the type "local"');
    assert.equal(fs.existsSync(path.join(pi, 'settings.json')), false, 'PAN writes no Pi settings');
  });

  test('the update check caches under the Pi home, not Claude\'s', () => {
    const hook = fs.readFileSync(path.join(pi, 'hooks', 'pan-check-update.js'), 'utf8');
    assert.match(hook, /join\(\s*homeDir\s*,\s*'\.pi', 'agent'/);
  });

  test('the installed engine finds the install clean, and leaves the model to Pi', () => {
    const tools = path.join(pi, 'pan-wizard-core', 'bin', 'pan-tools.cjs');
    const run = (...a) => JSON.parse(execFileSync('node', [tools, ...a], { cwd: dir, encoding: 'utf8' }));
    const deployed = run('validate', 'deployment');
    assert.equal(deployed.runtimes.pi.status, 'clean');
    assert.equal(deployed.runtimes.pi.mcp.registered, true);
    assert.equal(run('resolve-model', 'pan-executor').model, 'inherit');
    fs.mkdirSync(path.join(dir, '.planning'));
    fs.writeFileSync(path.join(dir, '.planning', 'config.json'), '{"model_overrides":{"pan-executor":"openai/some-model","pan-planner":"haiku"}}');
    assert.equal(run('resolve-model', 'pan-executor').model, 'openai/some-model');
    assert.equal(run('resolve-model', 'pan-planner').model, 'inherit');
    fs.rmSync(path.join(dir, '.planning'), { recursive: true });
  });

  test('it says how a project\'s .pi/ gets loaded', () => {
    assert.match(output, /\/trust/);
    assert.match(output, /--approve/);
  });

  test('uninstall takes PAN out and leaves the user\'s own files', () => {
    fs.writeFileSync(path.join(pi, 'prompts', 'mine.md'), 'mine');
    fs.writeFileSync(path.join(pi, 'extensions', 'mine.js'), 'module.exports = () => {};');
    const cfg = JSON.parse(fs.readFileSync(path.join(pi, 'mcp.json'), 'utf8'));
    cfg.mcpServers.other = { command: 'other' };
    fs.writeFileSync(path.join(pi, 'mcp.json'), JSON.stringify(cfg));
    install(dir, '--pi', '--local', '--uninstall');
    assert.deepEqual(names(pi), ['extensions', 'mcp.json', 'prompts']);
    assert.deepEqual(names(path.join(pi, 'prompts')), ['mine.md']);
    assert.deepEqual(names(path.join(pi, 'extensions')), ['mine.js']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pi, 'mcp.json'), 'utf8')), { mcpServers: { other: { command: 'other' } } });
    assert.equal(fs.existsSync(path.join(dir, 'AGENTS.md')), false);
  });
});

describe('Pi: global install and flags', () => {
  test('--oppi is --pi; a global install keeps a package.json the user wrote', () => {
    const dir = tmp('pan-pi-global-');
    try {
      const agent = path.join(dir, 'agent');
      fs.mkdirSync(agent);
      const refused = spawnSync('node', [INSTALLER, '--pi', '--config-dir', path.join(dir, 'x')], { cwd: dir, encoding: 'utf8' });
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /add --global/);
      const own = '{"type":"module","dependencies":{"ms":"*"}}';
      fs.writeFileSync(path.join(agent, 'package.json'), own);
      install(dir, '--oppi', '--global', '--config-dir', agent);
      const version = spawnSync('node', [path.join(agent, 'pan-wizard-core', 'bin', 'pan-tools.cjs'), 'version'], { cwd: dir, encoding: 'utf8' });
      assert.equal(version.status, 0, `the engine must run beside it too: ${version.stderr}`);
      const hooksPkg = path.join(agent, 'hooks', 'package.json');
      assert.equal(fs.readFileSync(hooksPkg, 'utf8').trim(), '{"type":"commonjs"}');
      const guard = spawnSync('node', [path.join(agent, 'hooks', 'pan-guard.js'), '--host', 'pi'], { cwd: dir, input: '{}', encoding: 'utf8' });
      assert.equal(guard.status, 0, `a hook must run beside the user's "type": "module": ${guard.stderr}`);
      const prefix = agent.replace(/\\/g, '/');
      assert.ok(fs.readFileSync(path.join(agent, 'prompts', 'pan-quick.md'), 'utf8').includes(`@${prefix}/pan-wizard-core/workflows/quick.md`));
      assert.equal(fs.readFileSync(path.join(agent, 'package.json'), 'utf8'), own);
      assert.equal(core.hostRuntime(path.join(agent, 'pan-wizard-core', 'bin', 'lib')), 'pi', 'a relocated Pi directory is still Pi');
      assert.equal('PAN_PROJECT_ROOT' in JSON.parse(fs.readFileSync(path.join(agent, 'mcp.json'), 'utf8')).mcpServers.pan.env, false);
      install(dir, '--pi', '--global', '--config-dir', agent, '--uninstall');
      assert.deepEqual(names(agent), ['package.json']);
      fs.mkdirSync(path.join(agent, 'hooks'));
      fs.writeFileSync(hooksPkg, '{"name":"mine"}');
      install(dir, '--pi', '--global', '--config-dir', agent);
      install(dir, '--pi', '--global', '--config-dir', agent, '--uninstall');
      assert.deepEqual(JSON.parse(fs.readFileSync(hooksPkg, 'utf8')), { name: 'mine', type: 'commonjs' }, 'the user\'s own file stays');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('--unified-skills replaces the prompt templates and keeps the extension', () => {
    const dir = tmp('pan-pi-unified-');
    try {
      install(dir, '--pi', '--local');
      install(dir, '--pi', '--local', '--unified-skills');
      const prompts = path.join(dir, '.pi', 'prompts');
      assert.deepEqual(fs.existsSync(prompts) ? names(prompts) : [], []);
      assert.ok(fs.existsSync(path.join(dir, '.agents', 'skills', 'pan-quick', 'SKILL.md')));
      assert.ok(fs.existsSync(path.join(dir, '.pi', 'extensions', 'pan-wizard.js')));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Pi: shared tables', () => {
  test('the engine knows a Pi core by its path, local and global', () => {
    assert.equal(core.hostRuntime('/work/app/.pi/pan-wizard-core/bin/lib'), 'pi');
    assert.equal(core.hostRuntime('C:\\Users\\me\\.pi\\agent\\pan-wizard-core\\bin\\lib'), 'pi');
    assert.equal(core.hostRuntime('/work/api/pan-wizard-core/bin/lib'), null);
    for (const tier of ['reasoning', 'mid', 'fast']) assert.equal(core.resolveTierToModel(tier, 'openai', 'pi'), 'inherit');
  });

  test('an unattended run trusts the project; the review lane neither trusts nor writes', () => {
    assert.deepEqual(HOSTS.pi.runner.buildArgs('go'), ['--print', '--approve', 'go']);
    const review = HOSTS.pi.review.args();
    assert.ok(review.includes('--no-approve') && review.includes('--no-extensions') && review.includes('--no-mcp'));
    assert.equal(review[review.indexOf('--tools') + 1], 'read,grep,find,ls');
  });

  test('autodev types Pi\'s command form', () => {
    assert.match(unitPrompt('pi', { action: 'execute', phase: '2' }), /^\/pan-exec-phase 2/);
  });

  test('Pi registers no command hooks and a conversion survives a file without frontmatter', () => {
    assert.equal(lib.HOOK_EVENT_MAP.pi, null);
    assert.equal(lib.convertClaudeToPiAgent('plain /pan:help'), 'plain /pan:help');
    assert.ok(lib.convertClaudeCommandToPiPrompt('Run /pan:help').endsWith('Run /pan-help'));
  });
});

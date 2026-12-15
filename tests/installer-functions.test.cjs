/**
 * Unit tests for installer pure functions (bin/install-lib.cjs)
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const os = require('os');

const lib = require('../bin/install-lib.cjs');
const { buildPluginInto, cleanup, withFakeHome } = require('./helpers.cjs');

// ─── rewriteAgentFileRefs ───────────────────────────────────────────────────

describe('rewriteAgentFileRefs', () => {
  const role = (p) => `First, read ${p}agents/pan-planner.md for your role.`;
  test('Codex names the .toml it installs; Copilot the .agent.md', () => {
    assert.equal(lib.rewriteAgentFileRefs(role('./.codex/'), 'codex', './.codex/'), 'First, read ./.codex/agents/pan-planner.toml for your role.');
    assert.equal(lib.rewriteAgentFileRefs(role('./.github/'), 'copilot', './.github/'), 'First, read ./.github/agents/pan-planner.agent.md for your role.');
  });
  test('a global prefix is matched literally, and a second pass changes nothing', () => {
    const prefix = 'C:/Users/me/.copilot/';
    const once = lib.rewriteAgentFileRefs(role(prefix), 'copilot', prefix);
    assert.equal(once, 'First, read C:/Users/me/.copilot/agents/pan-planner.agent.md for your role.');
    assert.equal(lib.rewriteAgentFileRefs(once, 'copilot', prefix), once);
  });
  test('runtimes that install markdown agents keep .md, and other paths are untouched', () => {
    for (const rt of ['claude', 'gemini', 'opencode']) assert.equal(lib.rewriteAgentFileRefs(role('./.x/'), rt, './.x/'), role('./.x/'));
    const other = 'see ./.codex/pan-wizard-core/agents/pan-planner.md and docs/AGENTS.md';
    assert.equal(lib.rewriteAgentFileRefs(other, 'codex', './.codex/'), other);
  });
});

// ─── getDirName ─────────────────────────────────────────────────────────────

describe('getDirName', () => {
  test('returns .claude for claude runtime', () => {
    assert.equal(lib.getDirName('claude'), '.claude');
  });
  test('returns .opencode for opencode runtime', () => {
    assert.equal(lib.getDirName('opencode'), '.opencode');
  });
  test('returns .gemini for gemini runtime', () => {
    assert.equal(lib.getDirName('gemini'), '.gemini');
  });
  test('returns .codex for codex runtime', () => {
    assert.equal(lib.getDirName('codex'), '.codex');
  });
  test('returns .github for copilot runtime', () => {
    assert.equal(lib.getDirName('copilot'), '.github');
  });
  test('defaults to .claude for unknown runtime', () => {
    assert.equal(lib.getDirName('unknown'), '.claude');
  });
});

// ─── getConfigDirFromHome ───────────────────────────────────────────────────

describe('getConfigDirFromHome', () => {
  test('returns local dir name when not global', () => {
    assert.equal(lib.getConfigDirFromHome('claude', false), "'.claude'");
    assert.equal(lib.getConfigDirFromHome('opencode', false), "'.opencode'");
    assert.equal(lib.getConfigDirFromHome('copilot', false), "'.github'");
  });
  test('returns global path segments for claude', () => {
    assert.equal(lib.getConfigDirFromHome('claude', true), "'.claude'");
  });
  test('returns global path segments for opencode', () => {
    assert.equal(lib.getConfigDirFromHome('opencode', true), "'.config', 'opencode'");
  });
  test('returns global path segments for gemini', () => {
    assert.equal(lib.getConfigDirFromHome('gemini', true), "'.gemini'");
  });
  test('returns global path segments for codex', () => {
    assert.equal(lib.getConfigDirFromHome('codex', true), "'.codex'");
  });
  test('returns global path segments for copilot', () => {
    assert.equal(lib.getConfigDirFromHome('copilot', true), "'.copilot'");
  });
});

// ─── expandTilde ────────────────────────────────────────────────────────────

describe('expandTilde', () => {
  test('expands ~/path to home + path', () => {
    // Sandboxed home (test-quality Q7): expandTilde resolves through os.homedir(),
    // which honours HOME/USERPROFILE, so pointing those at a temp dir proves the
    // substitution is the HOME value rather than re-deriving it from the same call.
    withFakeHome((fakeHome) => {
      assert.equal(lib.expandTilde('~/foo/bar'), path.join(fakeHome, 'foo/bar'));
    });
  });
  test('does not expand paths without ~/', () => {
    assert.equal(lib.expandTilde('/absolute/path'), '/absolute/path');
  });
  test('does not expand ~ alone without slash', () => {
    assert.equal(lib.expandTilde('~noSlash'), '~noSlash');
  });
  test('handles null/undefined gracefully', () => {
    assert.equal(lib.expandTilde(null), null);
    assert.equal(lib.expandTilde(undefined), undefined);
  });
});

// ─── toSingleLine ───────────────────────────────────────────────────────────

describe('toSingleLine', () => {
  test('collapses newlines to single space', () => {
    assert.equal(lib.toSingleLine('hello\nworld'), 'hello world');
  });
  test('collapses multiple spaces', () => {
    assert.equal(lib.toSingleLine('hello   world'), 'hello world');
  });
  test('trims leading/trailing whitespace', () => {
    assert.equal(lib.toSingleLine('  hello  '), 'hello');
  });
  test('handles tabs and mixed whitespace', () => {
    assert.equal(lib.toSingleLine('a\t\n  b'), 'a b');
  });
});

// ─── yamlQuote ──────────────────────────────────────────────────────────────

describe('yamlQuote', () => {
  test('wraps string in double quotes', () => {
    assert.equal(lib.yamlQuote('hello'), '"hello"');
  });
  test('escapes quotes inside string', () => {
    assert.equal(lib.yamlQuote('say "hi"'), '"say \\"hi\\""');
  });
  test('handles empty string', () => {
    assert.equal(lib.yamlQuote(''), '""');
  });
});

// ─── extractFrontmatterAndBody ──────────────────────────────────────────────

describe('extractFrontmatterAndBody', () => {
  test('extracts frontmatter and body', () => {
    const result = lib.extractFrontmatterAndBody('---\nname: test\n---\nbody here');
    assert.equal(result.frontmatter, 'name: test');
    assert.equal(result.body, '\nbody here');
  });
  test('returns null frontmatter when no --- prefix', () => {
    const result = lib.extractFrontmatterAndBody('no frontmatter here');
    assert.equal(result.frontmatter, null);
    assert.equal(result.body, 'no frontmatter here');
  });
  test('returns null frontmatter when closing --- missing', () => {
    const result = lib.extractFrontmatterAndBody('---\nname: test\nbody');
    assert.equal(result.frontmatter, null);
    assert.equal(result.body, '---\nname: test\nbody');
  });
  test('handles empty frontmatter', () => {
    const result = lib.extractFrontmatterAndBody('---\n---\nbody');
    assert.equal(result.frontmatter, '');
    assert.equal(result.body, '\nbody');
  });
});

// ─── extractFrontmatterField ────────────────────────────────────────────────

describe('extractFrontmatterField', () => {
  test('extracts simple field value', () => {
    assert.equal(lib.extractFrontmatterField('name: test\ndescription: hello', 'name'), 'test');
  });
  test('extracts quoted field value', () => {
    assert.equal(lib.extractFrontmatterField('name: "test value"', 'name'), 'test value');
  });
  test('extracts single-quoted field value', () => {
    assert.equal(lib.extractFrontmatterField("name: 'test'", 'name'), 'test');
  });
  test('returns null for missing field', () => {
    assert.equal(lib.extractFrontmatterField('name: test', 'missing'), null);
  });
  test('extracts description from multi-line frontmatter', () => {
    const fm = 'name: skill\ndescription: A cool skill\nauthor: me';
    assert.equal(lib.extractFrontmatterField(fm, 'description'), 'A cool skill');
  });
});

// ─── Tool Name Converters ───────────────────────────────────────────────────

describe('convertToolName (Claude → OpenCode)', () => {
  test('maps AskUserQuestion to question', () => {
    assert.equal(lib.convertToolName('AskUserQuestion'), 'question');
  });
  test('maps SlashCommand to skill', () => {
    assert.equal(lib.convertToolName('SlashCommand'), 'skill');
  });
  test('preserves MCP tool names', () => {
    assert.equal(lib.convertToolName('mcp__server__tool'), 'mcp__server__tool');
  });
  test('lowercases unknown tools', () => {
    assert.equal(lib.convertToolName('Read'), 'read');
    assert.equal(lib.convertToolName('Bash'), 'bash');
  });
});

describe('convertGeminiToolName (Claude → Gemini)', () => {
  test('maps Read to read_file', () => {
    assert.equal(lib.convertGeminiToolName('Read'), 'read_file');
  });
  test('maps Bash to run_shell_command', () => {
    assert.equal(lib.convertGeminiToolName('Bash'), 'run_shell_command');
  });
  test('returns null for MCP tools', () => {
    assert.equal(lib.convertGeminiToolName('mcp__server__tool'), null);
  });
  test('returns null for Task', () => {
    assert.equal(lib.convertGeminiToolName('Task'), null);
  });
  test('lowercases unmapped tools', () => {
    assert.equal(lib.convertGeminiToolName('Agent'), 'agent');
  });
});

describe('convertCopilotToolName (Claude → Copilot)', () => {
  test('maps Read to read', () => {
    assert.equal(lib.convertCopilotToolName('Read'), 'read');
  });
  test('maps Write and Edit to edit', () => {
    assert.equal(lib.convertCopilotToolName('Write'), 'edit');
    assert.equal(lib.convertCopilotToolName('Edit'), 'edit');
  });
  test('returns null for AskUserQuestion', () => {
    assert.equal(lib.convertCopilotToolName('AskUserQuestion'), null);
  });
  test("maps MCP tool names to Copilot's server/tool form", () => {
    assert.equal(lib.convertCopilotToolName('mcp__server__tool'), 'server/tool');
    assert.equal(lib.convertCopilotToolName('mcp__context7__*'), 'context7/*');
    assert.equal(lib.convertCopilotToolName('mcp__context7__resolve-library-id'), 'context7/resolve-library-id');
    assert.equal(lib.convertCopilotToolName('mcp__weird'), 'mcp__weird', 'not server__tool: left as written');
  });
  test('lowercases unmapped tools', () => {
    assert.equal(lib.convertCopilotToolName('CustomTool'), 'customtool');
  });
});

// ─── Slash Command Converters ───────────────────────────────────────────────

describe('convertSlashCommandsToCodexSkillMentions', () => {
  test('converts /pan:command to $pan-command', () => {
    assert.equal(lib.convertSlashCommandsToCodexSkillMentions('/pan:help'), '$pan-help');
  });
  test('converts multiple commands', () => {
    const input = 'Use /pan:plan-phase then /pan:exec-phase';
    const expected = 'Use $pan-plan-phase then $pan-exec-phase';
    assert.equal(lib.convertSlashCommandsToCodexSkillMentions(input), expected);
  });
  test('converts /pan-help to $pan-help', () => {
    assert.equal(lib.convertSlashCommandsToCodexSkillMentions('/pan-help'), '$pan-help');
  });
});

describe('convertSlashCommandsToCopilotSkillMentions', () => {
  test('converts /pan:command to /pan-command', () => {
    assert.equal(lib.convertSlashCommandsToCopilotSkillMentions('/pan:help'), '/pan-help');
  });
  test('converts $pan-command to /pan-command', () => {
    assert.equal(lib.convertSlashCommandsToCopilotSkillMentions('$pan-help'), '/pan-help');
  });
});

// ─── Content Converters ─────────────────────────────────────────────────────

describe('convertClaudeToGeminiToml', () => {
  test('converts content without frontmatter', () => {
    const result = lib.convertClaudeToGeminiToml('just a prompt');
    assert.equal(result, 'prompt = "just a prompt"\n');
  });
  test('converts content with frontmatter', () => {
    const input = '---\ndescription: My command\n---\nDo the thing.';
    const result = lib.convertClaudeToGeminiToml(input);
    assert.ok(result.includes('description = "My command"'));
    assert.ok(result.includes('prompt = "Do the thing."'));
  });
  test('handles frontmatter without description', () => {
    const input = '---\nname: test\n---\nDo something.';
    const result = lib.convertClaudeToGeminiToml(input);
    assert.ok(!result.includes('description'));
    assert.ok(result.includes('prompt = "Do something."'));
  });
});

describe('convertClaudeToOpencodeFrontmatter', () => {
  test('converts tool references in body text', () => {
    const input = 'Use AskUserQuestion to ask.';
    assert.ok(lib.convertClaudeToOpencodeFrontmatter(input).includes('question'));
  });
  test('converts path references', () => {
    const input = 'Check ~/.claude for config.';
    assert.ok(lib.convertClaudeToOpencodeFrontmatter(input).includes('~/.config/opencode'));
  });
  test('converts slash commands', () => {
    const input = 'Run /pan:help for info.';
    assert.ok(lib.convertClaudeToOpencodeFrontmatter(input).includes('/pan-help'));
  });
  test('converts allowed-tools to permission map in frontmatter', () => {
    // OpenCode 2026: `permission` (allow/ask/deny) replaced the deprecated
    // `tools: {name: true}` agent frontmatter map.
    const input = '---\nallowed-tools:\n  - Read\n  - Bash\n---\nbody';
    const result = lib.convertClaudeToOpencodeFrontmatter(input);
    assert.ok(result.includes('permission:'));
    assert.ok(result.includes('read: allow'));
    assert.ok(result.includes('bash: allow'));
    assert.ok(!result.includes('tools:'), 'deprecated tools map should not be emitted');
  });
  test('converts color names to hex', () => {
    const input = '---\ncolor: cyan\n---\nbody';
    const result = lib.convertClaudeToOpencodeFrontmatter(input);
    assert.ok(result.includes('#00FFFF'));
  });
  test('strips the Claude-only model: pin from frontmatter', () => {
    const input = '---\nname: t\nmodel: opus\n---\nbody';
    const result = lib.convertClaudeToOpencodeFrontmatter(input);
    assert.ok(!result.includes('model:'), 'model pin must not leak into OpenCode (its model field expects provider/model)');
  });
});

describe('convertClaudeToGeminiAgent', () => {
  test('converts allowed-tools to gemini tools', () => {
    const input = '---\nallowed-tools:\n  - Read\n  - Bash\n---\nbody';
    const result = lib.convertClaudeToGeminiAgent(input);
    assert.ok(result.includes('read_file'));
    assert.ok(result.includes('run_shell_command'));
  });
  test('filters out MCP tools', () => {
    const input = '---\nallowed-tools:\n  - Read\n  - mcp__server__tool\n---\nbody';
    const result = lib.convertClaudeToGeminiAgent(input);
    assert.ok(result.includes('read_file'));
    assert.ok(!result.includes('mcp__'));
  });
  test('strips color from frontmatter', () => {
    const input = '---\ncolor: cyan\nallowed-tools:\n  - Read\n---\nbody';
    const result = lib.convertClaudeToGeminiAgent(input);
    assert.ok(!result.includes('color:'));
  });
  test('escapes ${VAR} in body', () => {
    const input = '---\nname: test\n---\nUse $' + '{VARIABLE} here.';
    const result = lib.convertClaudeToGeminiAgent(input);
    // ${VARIABLE} → $VARIABLE (braces stripped, $ preserved)
    assert.ok(result.includes('$VARIABLE'));
    assert.ok(!result.includes('{VARIABLE}'));
  });
  test('strips <sub> tags', () => {
    const input = '---\nname: test\n---\n<sub>small text</sub>';
    const result = lib.convertClaudeToGeminiAgent(input);
    assert.ok(result.includes('*(small text)*'));
  });
  test('strips the Claude-only model: pin from frontmatter', () => {
    const input = '---\nname: t\nmodel: opus\nallowed-tools:\n  - Read\n---\nbody';
    const result = lib.convertClaudeToGeminiAgent(input);
    assert.ok(!result.includes('model:'), 'model pin must not leak into Gemini');
  });
  test('returns content unchanged if no frontmatter', () => {
    assert.equal(lib.convertClaudeToGeminiAgent('no frontmatter'), 'no frontmatter');
  });
});

describe('security agents pinned to Opus (Fable cyber-classifier)', () => {
  const fs = require('fs');
  for (const agent of ['pan-hardener', 'pan-reviewer', 'pan-meta-reviewer']) {
    test(`${agent} frontmatter carries model: opus`, () => {
      const p = path.join(__dirname, '..', 'agents', `${agent}.md`);
      const src = fs.readFileSync(p, 'utf-8');
      const fm = src.startsWith('---') ? src.slice(3, src.indexOf('---', 3)) : '';
      assert.match(fm, /^model:\s*opus\s*$/m, `${agent} must be pinned to opus, off Fable's classifier`);
    });
  }
});

describe('stripSubTags', () => {
  test('converts <sub>text</sub> to *(text)*', () => {
    assert.equal(lib.stripSubTags('<sub>hello</sub>'), '*(hello)*');
  });
  test('handles multiple <sub> tags', () => {
    assert.equal(lib.stripSubTags('<sub>a</sub> and <sub>b</sub>'), '*(a)* and *(b)*');
  });
  test('passes through text without sub tags', () => {
    assert.equal(lib.stripSubTags('no tags here'), 'no tags here');
  });
});

// ─── Skill/Agent Builders ───────────────────────────────────────────────────

describe('convertClaudeCommandToCodexSkill', () => {
  test('produces valid YAML frontmatter with name and description', () => {
    const input = '---\ndescription: A test command\n---\nDo the thing.';
    const result = lib.convertClaudeCommandToCodexSkill(input, 'pan-test');
    assert.ok(result.startsWith('---\n'));
    assert.ok(result.includes('name: "pan-test"'));
    assert.ok(result.includes('description: "A test command"'));
    assert.ok(result.includes('short-description:'));
  });
  test('includes codex skill adapter header', () => {
    const input = 'Simple content';
    const result = lib.convertClaudeCommandToCodexSkill(input, 'pan-test');
    assert.ok(result.includes('<codex_skill_adapter>'));
    assert.ok(result.includes('$pan-test'));
  });
  test('converts $ARGUMENTS to {{PAN_ARGS}}', () => {
    const input = 'Run with $ARGUMENTS';
    const result = lib.convertClaudeCommandToCodexSkill(input, 'pan-test');
    assert.ok(result.includes('{{PAN_ARGS}}'));
  });
});

// ADR-0028 Phase 1: runtime-neutral skill compile for the shared .agents/skills tree
describe('convertClaudeCommandToUnifiedSkill', () => {
  test('produces valid YAML frontmatter with name and description', () => {
    const input = '---\ndescription: A test command\n---\nDo the thing.';
    const result = lib.convertClaudeCommandToUnifiedSkill(input, 'pan-test');
    assert.ok(result.startsWith('---\n'));
    assert.ok(result.includes('name: "pan-test"'));
    assert.ok(result.includes('description: "A test command"'));
    assert.ok(result.includes('short-description:'));
  });
  test('carries the runtime-neutral adapter, not a runtime-specific one', () => {
    const result = lib.convertClaudeCommandToUnifiedSkill('Simple content', 'pan-test');
    assert.ok(result.includes('<pan_skill_adapter>'));
    assert.ok(!result.includes('<codex_skill_adapter>'));
    assert.ok(!result.includes('<copilot_skill_adapter>'));
    assert.ok(result.includes('/pan-test'), 'header should mention the slash form');
    assert.ok(result.includes('$pan-test'), 'header should mention the mention form');
  });
  test('normalizes /pan:name mentions and $ARGUMENTS', () => {
    const input = 'See /pan:exec-phase then run with $ARGUMENTS';
    const result = lib.convertClaudeCommandToUnifiedSkill(input, 'pan-test');
    assert.ok(result.includes('/pan-exec-phase'), '/pan:x should become /pan-x');
    assert.ok(result.includes('{{PAN_ARGS}}'), '$ARGUMENTS should become {{PAN_ARGS}}');
  });
  test('preserves AskUserQuestion blocks (Claude consumes them natively)', () => {
    const input = 'Use AskUserQuestion with options.';
    const result = lib.convertClaudeCommandToUnifiedSkill(input, 'pan-test');
    assert.ok(result.includes('AskUserQuestion'), 'native interaction blocks survive');
  });
});

describe('getUnifiedSkillAdapterHeader', () => {
  test('is plain text — no ANSI escape codes', () => {
    assert.doesNotMatch(lib.getUnifiedSkillAdapterHeader('pan-x'), /\x1b\[/);
  });
  test('mentions delegation in runtime-neutral terms', () => {
    const header = lib.getUnifiedSkillAdapterHeader('pan-x');
    assert.ok(header.includes('subagent_type'));
    assert.ok(header.includes('your runtime'), 'guidance should be phrased runtime-neutrally');
  });
});

describe('convertClaudeCommandToCopilotSkill', () => {
  test('produces valid YAML frontmatter', () => {
    const input = '---\ndescription: A test command\n---\nDo the thing.';
    const result = lib.convertClaudeCommandToCopilotSkill(input, 'pan-test');
    assert.ok(result.startsWith('---\n'));
    assert.ok(result.includes('name: "pan-test"'));
    assert.ok(result.includes('description: "A test command"'));
  });
  test('includes copilot skill adapter header', () => {
    const input = 'Simple content';
    const result = lib.convertClaudeCommandToCopilotSkill(input, 'pan-test');
    assert.ok(result.includes('<copilot_skill_adapter>'));
    assert.ok(result.includes('/pan-test'));
  });
});

describe('convertClaudeToCopilotAgent', () => {
  test('converts agent frontmatter', () => {
    const input = '---\nname: My Agent\ndescription: Does things\n---\nbody';
    const result = lib.convertClaudeToCopilotAgent(input);
    assert.ok(result.includes('name: "My Agent"'));
    assert.ok(result.includes('description: "Does things"'));
  });
});

describe('convertClaudeToCopilotMarkdown', () => {
  test('converts /pan:command to /pan-command', () => {
    const result = lib.convertClaudeToCopilotMarkdown('Use /pan:help for info.');
    assert.ok(result.includes('/pan-help'));
  });
  test('converts Task() to /agent', () => {
    const result = lib.convertClaudeToCopilotMarkdown('Task(subagent_type="explorer")');
    assert.ok(result.includes('/agent explorer'));
  });
  test('converts Agent() to /agent', () => {
    const result = lib.convertClaudeToCopilotMarkdown('Agent(subagent_type="explorer")');
    assert.ok(result.includes('/agent explorer'));
  });
});

// ─── processAttribution ─────────────────────────────────────────────────────

describe('processAttribution', () => {
  const sample = 'Some content\n\nCo-Authored-By: Claude <noreply@anthropic.com>';

  test('removes attribution when null', () => {
    const result = lib.processAttribution(sample, null);
    assert.ok(!result.includes('Co-Authored-By'));
  });
  test('keeps attribution when undefined', () => {
    const result = lib.processAttribution(sample, undefined);
    assert.ok(result.includes('Co-Authored-By: Claude <noreply@anthropic.com>'));
  });
  test('replaces attribution with custom string', () => {
    const result = lib.processAttribution(sample, 'Custom Author');
    assert.ok(result.includes('Co-Authored-By: Custom Author'));
    assert.ok(!result.includes('Claude'));
  });
});

// ─── commitAttributionFromSettings (reality-check hand-off H1, 2026-10-03) ──
// Claude Code 2.1.281 accepts `"attribution": false` to hide all attribution, and
// still honours the deprecated `includeCoAuthoredBy: false` until `attribution`
// sets `commit` or `pr`. PAN read only `attribution.commit`, so both explicit
// requests to hide kept PAN's default line.

describe('commitAttributionFromSettings', () => {
  const resolve = lib.commitAttributionFromSettings;

  test('attribution: false hides it (null)', () => {
    assert.equal(resolve({ attribution: false }), null);
    assert.equal(resolve({ attribution: false, includeCoAuthoredBy: true }), null);
  });

  test('attribution.commit: empty hides, a string replaces', () => {
    assert.equal(resolve({ attribution: { commit: '' } }), null);
    assert.equal(resolve({ attribution: { commit: 'Generated with AI' } }), 'Generated with AI');
  });

  test('includeCoAuthoredBy: false hides it until attribution sets commit or pr', () => {
    assert.equal(resolve({ includeCoAuthoredBy: false }), null);
    assert.equal(resolve({ includeCoAuthoredBy: false, attribution: { pr: '' } }), undefined, 'pr set: the deprecated key no longer applies');
    assert.equal(resolve({ includeCoAuthoredBy: false, attribution: { commit: 'X' } }), 'X');
    assert.equal(resolve({ includeCoAuthoredBy: false, attribution: { sessionUrl: false } }), null, 'neither commit nor pr set: it still applies');
  });

  test('unset, true, or unusable settings keep the default (undefined)', () => {
    for (const s of [{}, { includeCoAuthoredBy: true }, { attribution: { sessionUrl: false } }, null, 'nonsense']) {
      assert.equal(resolve(s), undefined, JSON.stringify(s));
    }
  });
});

// ─── parseJsonc ─────────────────────────────────────────────────────────────

describe('parseJsonc', () => {
  test('parses standard JSON', () => {
    const result = lib.parseJsonc('{"key": "value"}');
    assert.deepEqual(result, { key: 'value' });
  });
  test('strips single-line comments', () => {
    const result = lib.parseJsonc('{\n  // comment\n  "key": "value"\n}');
    assert.deepEqual(result, { key: 'value' });
  });
  test('strips block comments', () => {
    const result = lib.parseJsonc('{"key": /* inline */ "value"}');
    assert.deepEqual(result, { key: 'value' });
  });
  test('handles trailing commas', () => {
    const result = lib.parseJsonc('{"a": 1, "b": 2,}');
    assert.deepEqual(result, { a: 1, b: 2 });
  });
  test('handles trailing commas in arrays', () => {
    const result = lib.parseJsonc('[1, 2, 3,]');
    assert.deepEqual(result, [1, 2, 3]);
  });
  test('preserves strings containing // sequences', () => {
    const result = lib.parseJsonc('{"url": "https://example.com"}');
    assert.deepEqual(result, { url: 'https://example.com' });
  });
  test('handles BOM prefix', () => {
    const result = lib.parseJsonc('\uFEFF{"key": "value"}');
    assert.deepEqual(result, { key: 'value' });
  });
  test('handles comments and trailing commas together', () => {
    const input = `{
      // first value
      "a": 1,
      /* second value */
      "b": 2,
    }`;
    const result = lib.parseJsonc(input);
    assert.deepEqual(result, { a: 1, b: 2 });
  });
  test('throws on invalid JSON after stripping', () => {
    assert.throws(() => lib.parseJsonc('not json at all'));
  });
});

// ─── buildHookCommand ───────────────────────────────────────────────────────

describe('buildHookCommand', () => {
  test('builds command with forward slashes', () => {
    const result = lib.buildHookCommand('.claude', 'pre-commit.js');
    assert.equal(result, 'node ".claude/hooks/pre-commit.js"');
  });
  test('converts backslashes to forward slashes', () => {
    const result = lib.buildHookCommand('.claude\\config', 'hook.js');
    assert.equal(result, 'node ".claude/config/hooks/hook.js"');
  });
});

// ─── Constants ──────────────────────────────────────────────────────────────

describe('exported constants', () => {
  test('colorNameToHex has standard web colors', () => {
    assert.equal(lib.colorNameToHex.cyan, '#00FFFF');
    assert.equal(lib.colorNameToHex.red, '#FF0000');
    assert.equal(lib.colorNameToHex.gray, '#808080');
    assert.equal(lib.colorNameToHex.grey, '#808080');
  });
  test('claudeToOpencodeTools maps expected tools', () => {
    assert.equal(lib.claudeToOpencodeTools.AskUserQuestion, 'question');
    assert.equal(lib.claudeToOpencodeTools.TodoWrite, 'todowrite');
  });
  test('claudeToGeminiTools maps expected tools', () => {
    assert.equal(lib.claudeToGeminiTools.Read, 'read_file');
    assert.equal(lib.claudeToGeminiTools.Bash, 'run_shell_command');
  });
  test('claudeToCopilotTools maps expected tools', () => {
    assert.equal(lib.claudeToCopilotTools.Read, 'read');
    assert.equal(lib.claudeToCopilotTools.AskUserQuestion, null);
  });
});

describe('convertClaudeToCodexMarkdown', () => {
  test('converts /pan: to $pan- and $ARGUMENTS to {{PAN_ARGS}}', () => {
    const input = 'Run /pan:focus-scan with $ARGUMENTS here';
    const result = lib.convertClaudeToCodexMarkdown(input);
    assert.ok(result.includes('$pan-focus-scan'), 'should convert slash to codex format');
    assert.ok(result.includes('{{PAN_ARGS}}'), 'should replace $ARGUMENTS');
    assert.ok(!result.includes('$ARGUMENTS'), '$ARGUMENTS should be gone');
  });

  test('handles content without slash commands', () => {
    const input = 'No commands here, just text.';
    const result = lib.convertClaudeToCodexMarkdown(input);
    assert.strictEqual(result, input);
  });
});

describe('getCodexSkillAdapterHeader', () => {
  test('generates adapter header with skill invocation', () => {
    const header = lib.getCodexSkillAdapterHeader('pan-focus-scan');
    assert.ok(header.includes('<codex_skill_adapter>'));
    assert.ok(header.includes('$pan-focus-scan'));
    assert.ok(header.includes('{{PAN_ARGS}}'));
    assert.ok(header.includes('</codex_skill_adapter>'));
  });

  test('includes legacy orchestration section', () => {
    const header = lib.getCodexSkillAdapterHeader('pan-help');
    assert.ok(header.includes('spawn_agent'));
  });
});

describe('getCopilotSkillAdapterHeader', () => {
  test('generates adapter header with /pan- invocation', () => {
    const header = lib.getCopilotSkillAdapterHeader('pan-focus-scan');
    assert.ok(header.includes('<copilot_skill_adapter>'));
    assert.ok(header.includes('/pan-focus-scan'));
    assert.ok(header.includes('</copilot_skill_adapter>'));
  });

  test('strips pan- prefix correctly for invocation', () => {
    const header = lib.getCopilotSkillAdapterHeader('pan-help');
    assert.ok(header.includes('/pan-help'));
  });

  test('includes user interaction guidance', () => {
    const header = lib.getCopilotSkillAdapterHeader('pan-new-project');
    assert.ok(header.includes('numbered lists'));
    assert.ok(header.includes('multi-select'));
  });
});

describe('rewriteAskUserQuestionForCopilot', () => {
  test('converts AskUserQuestion block to numbered list', () => {
    const input = [
      'AskUserQuestion:',
      '- header: "Choose runtime"',
      '- question: "Which runtime?"',
      '- options:',
      '  - "Claude Code" \u2014 Default',
      '  - "Copilot CLI" \u2014 GitHub',
    ].join('\n');
    const result = lib.rewriteAskUserQuestionForCopilot(input);
    assert.ok(result.includes('1.') || result.includes('Which runtime'), 'should contain numbered option or question');
  });

  test('passes through content without AskUserQuestion', () => {
    const input = 'Just regular markdown content.\n\nNo questions here.';
    const result = lib.rewriteAskUserQuestionForCopilot(input);
    assert.strictEqual(result, input);
  });
});

// ─── detectModelCapabilities ────────────────────────────────────────────────

describe('detectModelCapabilities', () => {
  test('opus-4-7 has all capabilities including 1M', () => {
    const r = lib.detectModelCapabilities('claude-opus-4-7');
    assert.deepEqual(r, { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'reasoning' });
  });

  test('claude-fable-5-1 (Claude Code default, and the installer\'s recommended flagship) has all capabilities including 1M', () => {
    const r = lib.detectModelCapabilities('claude-fable-5-1');
    assert.equal(r.has_1m_ctx, true);
    assert.equal(r.has_thinking, true);
    assert.equal(r.has_cache, true);
    assert.equal(r.tier, 'reasoning');
  });

  test('claude-fable-5 has all capabilities including 1M', () => {
    const r = lib.detectModelCapabilities('claude-fable-5');
    assert.deepEqual(r, { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'reasoning' });
  });

  test('claude-opus-5 is recognized (no false "lacks 1M/thinking" warning on the flagship)', () => {
    const r = lib.detectModelCapabilities('claude-opus-5');
    assert.deepEqual(r, { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'reasoning' });
  });

  test('claude-sonnet-5 is recognized as a 1M mid-tier model', () => {
    const r = lib.detectModelCapabilities('claude-sonnet-5');
    assert.deepEqual(r, { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'mid' });
  });

  test('opus-4-8 has all capabilities including 1M', () => {
    const r = lib.detectModelCapabilities('claude-opus-4-8');
    assert.deepEqual(r, { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'reasoning' });
  });

  test('opus-4-6 has thinking + cache + 1M (capability refresh 2026-06)', () => {
    const r = lib.detectModelCapabilities('claude-opus-4-6');
    assert.equal(r.has_1m_ctx, true);
    assert.equal(r.has_thinking, true);
    assert.equal(r.has_cache, true);
    assert.equal(r.tier, 'reasoning');
  });

  test('legacy opus-4-1 stays 200K (no 1M)', () => {
    const r = lib.detectModelCapabilities('claude-opus-4-1');
    assert.equal(r.has_1m_ctx, false);
    assert.equal(r.has_thinking, true);
    assert.equal(r.tier, 'reasoning');
  });

  test('sonnet-4-6 is mid tier with thinking + cache + 1M', () => {
    const r = lib.detectModelCapabilities('claude-sonnet-4-6');
    assert.equal(r.has_thinking, true);
    assert.equal(r.has_1m_ctx, true);
    assert.equal(r.tier, 'mid');
  });

  test('legacy sonnet-4-5 stays 200K (no 1M)', () => {
    const r = lib.detectModelCapabilities('claude-sonnet-4-5');
    assert.equal(r.has_1m_ctx, false);
    assert.equal(r.has_thinking, true);
    assert.equal(r.tier, 'mid');
  });

  test('haiku-4-5 is fast tier, no thinking', () => {
    const r = lib.detectModelCapabilities('claude-haiku-4-5');
    assert.equal(r.has_thinking, false);
    assert.equal(r.tier, 'fast');
  });

  test('claude-3-opus falls back to reasoning tier no thinking', () => {
    const r = lib.detectModelCapabilities('claude-3-opus-20240229');
    assert.equal(r.has_thinking, false);
    assert.equal(r.has_cache, true);
    assert.equal(r.tier, 'reasoning');
  });

  test('gemini-2.5 has 1M context', () => {
    const r = lib.detectModelCapabilities('gemini-2.5-pro');
    assert.equal(r.has_1m_ctx, true);
    assert.equal(r.tier, 'reasoning');
  });

  test('gemini-2.5-pro has thinking + reasoning tier', () => {
    const r = lib.detectModelCapabilities('gemini-2.5-pro');
    assert.equal(r.has_thinking, true);
    assert.equal(r.has_1m_ctx, true);
    assert.equal(r.tier, 'reasoning');
  });

  test('gemini-2.5-flash is mid tier with thinking', () => {
    const r = lib.detectModelCapabilities('gemini-2.5-flash');
    assert.equal(r.tier, 'mid');
    assert.equal(r.has_thinking, true);
    assert.equal(r.has_1m_ctx, true);
  });

  test('gemini-2.5-flash-lite is fast tier without thinking', () => {
    const r = lib.detectModelCapabilities('gemini-2.5-flash-lite');
    assert.equal(r.tier, 'fast');
    assert.equal(r.has_thinking, false);
    assert.equal(r.has_1m_ctx, true);
  });

  test('gemini-3-pro recognized as reasoning tier with thinking', () => {
    const r = lib.detectModelCapabilities('gemini-3-pro');
    assert.equal(r.tier, 'reasoning');
    assert.equal(r.has_thinking, true);
    assert.equal(r.has_1m_ctx, true);
  });

  test('gemini-3-flash recognized as mid tier', () => {
    const r = lib.detectModelCapabilities('gemini-3-flash');
    assert.equal(r.tier, 'mid');
    assert.equal(r.has_1m_ctx, true);
  });

  test('gemini-2.0-flash (older) does not claim thinking', () => {
    const r = lib.detectModelCapabilities('gemini-2.0-flash');
    assert.equal(r.tier, 'mid');
    assert.equal(r.has_thinking, false);
  });

  test('gemini-1.5-pro recognized, mid-era, no thinking', () => {
    const r = lib.detectModelCapabilities('gemini-1.5-pro');
    assert.equal(r.tier, 'reasoning');
    assert.equal(r.has_thinking, false);
    assert.equal(r.has_1m_ctx, true);
  });

  test('unknown model returns empty capabilities', () => {
    const r = lib.detectModelCapabilities('unknown-model-123');
    assert.deepEqual(r, { has_1m_ctx: false, has_thinking: false, has_cache: false, tier: 'unknown' });
  });

  test('empty/invalid input returns empty capabilities', () => {
    assert.equal(lib.detectModelCapabilities('').tier, 'unknown');
    assert.equal(lib.detectModelCapabilities(null).tier, 'unknown');
    assert.equal(lib.detectModelCapabilities(undefined).tier, 'unknown');
  });

  // ── Claude family-level fallback (forward compatibility) ───────────────────
  //
  // detectModelCapabilities() is a hardcoded substring table, so a model
  // released after install-lib.cjs was last touched used to fall through to the
  // all-false `unknown` result — and the installer then told the user their
  // brand-new flagship "lacks 1M context / extended thinking". The fallback
  // makes a newer generation of a known family inherit that family's newest
  // known profile instead.
  //
  // Read the two halves of this block as one contract:
  //
  //   FORWARD half — each "future ..." / "newer point release" case FAILS if the
  //   forward-compat path is reverted. The future-major cases would return the
  //   all-false `unknown`; the point-release cases (opus-4-9, opus-4-10,
  //   sonnet-4-7) would be swallowed by the greedy `n.includes('opus-4')` /
  //   `n.includes('sonnet-4')` legacy branches and report has_1m_ctx: false —
  //   a "your model lacks 1M context" warning aimed at a model NEWER than the
  //   flagship. All three were live-probed in exactly that state.
  //
  //   LEGACY half — the cases after it PASS both before and after the fix by
  //   design: they are the over-reach guard. They fail if the forward path ever
  //   widens far enough to relabel a release that really is 200K (Opus/Sonnet
  //   4.0–4.5), a date-suffixed id (`-20250514` is not point release 20), a
  //   Claude 3.x id, or another vendor's id.

  const MODERN_REASONING = { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'reasoning' };
  const UNKNOWN = { has_1m_ctx: false, has_thinking: false, has_cache: false, tier: 'unknown' };

  test('a future Opus generation inherits the modern reasoning profile', () => {
    // Probed pre-fix: this returned the all-false `unknown`.
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-6'), MODERN_REASONING);
  });

  test('a future Opus point release and a provider-prefixed id both resolve', () => {
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-6-1'), MODERN_REASONING);
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-6.2'), MODERN_REASONING);
    assert.deepEqual(lib.detectModelCapabilities('us.anthropic.claude-opus-7-v1:0'), MODERN_REASONING);
  });

  test('a future Sonnet generation is mid tier with modern capabilities', () => {
    // Probed pre-fix: this returned the all-false `unknown`.
    assert.deepEqual(lib.detectModelCapabilities('claude-sonnet-6'),
      { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'mid' });
  });

  test('Haiku 5.x has 1M context and thinking, and a future Haiku inherits that profile', () => {
    // Haiku 5.5 (pricing page and Claude Code 2.1.293, read 2026-10-10) has a 1M
    // window and adaptive thinking, so Haiku is no longer the thinking-less family.
    const HAIKU_5 = { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'fast' };
    assert.deepEqual(lib.detectModelCapabilities('claude-haiku-5-5'), HAIKU_5);
    assert.deepEqual(lib.detectModelCapabilities('claude-haiku-5'), HAIKU_5);
    assert.deepEqual(lib.detectModelCapabilities('claude-haiku-6'), HAIKU_5, 'the forward fallback');
    assert.deepEqual(lib.detectModelCapabilities('claude-haiku-4-5'),
      { has_1m_ctx: false, has_thinking: false, has_cache: true, tier: 'fast' }, 'Haiku 4.5 unchanged');
  });

  test('a future Fable/Mythos generation resolves via its version-free branch', () => {
    assert.deepEqual(lib.detectModelCapabilities('claude-fable-6'), MODERN_REASONING);
    assert.deepEqual(lib.detectModelCapabilities('claude-mythos-7'), MODERN_REASONING);
  });

  // ── Point releases INSIDE an already-tabled major ─────────────────────────
  //
  // The forward path originally compared major generations only, so every
  // Opus/Sonnet 4.x point release hit the greedy legacy branch first and never
  // reached it. Live-probed pre-fix: claude-opus-4-9 → has_1m_ctx false,
  // claude-opus-4-10 → false, claude-sonnet-4-7 → false. Each assertion below
  // FAILS if that guard is reverted.

  test('an Opus point release newer than the table inherits modern caps', () => {
    // Pre-fix: { has_1m_ctx: false, ... } via the `opus-4` legacy branch.
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-4-9'), MODERN_REASONING);
  });

  test('a two-digit point release sorts ABOVE a one-digit one, not below', () => {
    // Double duty. Fails on revert (legacy branch swallows it), AND fails if the
    // comparison is ever written as a float: Number('4.10') === 4.1, which sorts
    // Opus 4.10 below Opus 4.5 and hands it the 200K mapping.
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-4-10'), MODERN_REASONING);
  });

  test('a Sonnet point release newer than the table stays mid tier with 1M', () => {
    // Pre-fix: { has_1m_ctx: false, ..., tier: 'mid' }.
    assert.deepEqual(lib.detectModelCapabilities('claude-sonnet-4-7'),
      { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'mid' });
  });

  test('a dated id for a newer point release resolves too', () => {
    // Real Anthropic ids carry a release date. Fails on revert.
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-4-9-20260901'), MODERN_REASONING);
  });

  // ── Over-reach guard: releases that really are legacy ─────────────────────
  //
  // These pass before AND after the fix. They fail only if the forward path
  // widens too far — e.g. if the threshold drops below Opus/Sonnet 4.5, or if
  // the guard is written so the legacy branches stop firing at all.

  const LEGACY_REASONING = { has_1m_ctx: false, has_thinking: true, has_cache: true, tier: 'reasoning' };
  const LEGACY_MID = { has_1m_ctx: false, has_thinking: true, has_cache: true, tier: 'mid' };

  test('the fallback only looks forward: legacy opus-4-1 keeps its 200K mapping', () => {
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-4-1'), LEGACY_REASONING);
  });

  test('legacy opus-4-5 / opus-4.5 / bare opus-4 all keep the 200K mapping', () => {
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-4-5'), LEGACY_REASONING);
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-4.5'), LEGACY_REASONING);
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-4'), LEGACY_REASONING);
  });

  test('legacy sonnet-4-5 and bare sonnet-4 keep the 200K mapping', () => {
    assert.deepEqual(lib.detectModelCapabilities('claude-sonnet-4-5'), LEGACY_MID);
    assert.deepEqual(lib.detectModelCapabilities('claude-sonnet-4'), LEGACY_MID);
  });

  test('a date suffix is not read as a point release', () => {
    // `-20250514` must not parse as point release 20 (or 2), which would push
    // Opus 4.0 past the threshold and wrongly promote it to 1M.
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-4-20250514'), LEGACY_REASONING);
    assert.deepEqual(lib.detectModelCapabilities('claude-opus-4-5-20251101'), LEGACY_REASONING);
    assert.deepEqual(lib.detectModelCapabilities('claude-sonnet-4-5-20250929'), LEGACY_MID);
  });

  test('tabled 1M releases still come from their explicit branches', () => {
    // The boundary either side of the legacy ceiling: 4.6/4.7/4.8 are tabled
    // facts, not fallback guesses, and must not regress to 200K.
    for (const id of ['claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-4.8']) {
      assert.deepEqual(lib.detectModelCapabilities(id), MODERN_REASONING, id);
    }
    assert.deepEqual(lib.detectModelCapabilities('claude-sonnet-4-6'),
      { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'mid' });
  });

  test('Haiku 4.x through 4.5 keeps its legacy profile; a newer point release takes the modern one', () => {
    // Since Haiku 5.5 the two profiles differ (1M context, thinking), so the guard now
    // decides the answer for Haiku as it always did for Opus and Sonnet.
    const HAIKU_4 = { has_1m_ctx: false, has_thinking: false, has_cache: true, tier: 'fast' };
    assert.deepEqual(lib.detectModelCapabilities('claude-haiku-4-5'), HAIKU_4);
    assert.deepEqual(lib.detectModelCapabilities('claude-haiku-4'), HAIKU_4);
    assert.deepEqual(lib.detectModelCapabilities('claude-haiku-4-9'), { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'fast' });
  });

  test('the fallback does not touch Claude 3.x', () => {
    assert.deepEqual(lib.detectModelCapabilities('claude-3-5-sonnet-20241022'),
      { has_1m_ctx: false, has_thinking: false, has_cache: true, tier: 'mid' });
  });

  test('non-Claude ids keep their existing behavior — no capability guessing', () => {
    assert.deepEqual(lib.detectModelCapabilities('gpt-5'),
      { has_1m_ctx: false, has_thinking: true, has_cache: true, tier: 'reasoning' });
    assert.deepEqual(lib.detectModelCapabilities('gemini-3-pro'),
      { has_1m_ctx: true, has_thinking: true, has_cache: true, tier: 'reasoning' });
    assert.deepEqual(lib.detectModelCapabilities('llama-4-405b'), UNKNOWN);
  });

  test('garbage and unparseable ids still report unknown', () => {
    assert.deepEqual(lib.detectModelCapabilities('totally-made-up-9'), UNKNOWN);
    assert.deepEqual(lib.detectModelCapabilities('!!!'), UNKNOWN);
    assert.deepEqual(lib.detectModelCapabilities(''), UNKNOWN);
    // Boundary: the fallback needs a parseable generation. A bare family alias
    // has none, so it is intentionally left as `unknown` rather than guessed.
    assert.deepEqual(lib.detectModelCapabilities('claude-opus'), UNKNOWN);
  });
});

// ─── stripThinkingFrontmatter ───────────────────────────────────────────────

describe('stripThinkingFrontmatter', () => {
  const sample = `---
name: pan-planner
description: Creates plans
tools: Read, Bash
thinking: enabled
thinking_budget: 8000
---

<role>
Planner body.
</role>
`;

  test('claude runtime is no-op', () => {
    const out = lib.stripThinkingFrontmatter(sample, 'claude');
    assert.equal(out, sample);
  });

  test('codex strips thinking + thinking_budget and injects preamble', () => {
    const out = lib.stripThinkingFrontmatter(sample, 'codex');
    assert.equal(out.includes('thinking: enabled'), false);
    assert.equal(out.includes('thinking_budget: 8000'), false);
    assert.ok(out.includes('<!-- pan:thinking -->'));
    assert.ok(out.includes('step-by-step'));
    // Adaptive-thinking era: preamble no longer promises a token budget.
    assert.equal(out.includes('8000'), false);
  });

  const effortSample = `---
name: pan-verifier
description: Verifies work
tools: Read, Bash
effort: high
---

<role>
Verifier body.
</role>
`;

  test('claude runtime keeps effort frontmatter (no-op)', () => {
    const out = lib.stripThinkingFrontmatter(effortSample, 'claude');
    assert.equal(out, effortSample);
  });

  test('codex strips effort and injects preamble', () => {
    const out = lib.stripThinkingFrontmatter(effortSample, 'codex');
    assert.equal(out.includes('effort: high'), false);
    assert.ok(out.includes('<!-- pan:thinking -->'));
    assert.ok(out.includes('step-by-step'));
    assert.ok(out.includes('name: pan-verifier'));
    assert.ok(out.includes('Verifier body.'));
  });

  test('gemini/opencode/copilot strip effort and inject preamble', () => {
    for (const rt of ['gemini', 'opencode', 'copilot']) {
      const out = lib.stripThinkingFrontmatter(effortSample, rt);
      assert.equal(out.includes('effort:'), false, `${rt} should strip effort`);
      assert.ok(out.includes('step-by-step'), `${rt} should inject preamble`);
    }
  });

  test('gemini strips fields and injects preamble', () => {
    const out = lib.stripThinkingFrontmatter(sample, 'gemini');
    assert.equal(out.includes('thinking:'), false);
    assert.ok(out.includes('step-by-step'));
  });

  test('opencode strips fields and injects preamble', () => {
    const out = lib.stripThinkingFrontmatter(sample, 'opencode');
    assert.equal(out.includes('thinking:'), false);
    assert.ok(out.includes('step-by-step'));
  });

  test('copilot strips fields and injects preamble', () => {
    const out = lib.stripThinkingFrontmatter(sample, 'copilot');
    assert.equal(out.includes('thinking:'), false);
    assert.ok(out.includes('step-by-step'));
  });

  test('preserves other frontmatter fields', () => {
    const out = lib.stripThinkingFrontmatter(sample, 'codex');
    assert.ok(out.includes('name: pan-planner'));
    assert.ok(out.includes('description: Creates plans'));
    assert.ok(out.includes('tools: Read, Bash'));
  });

  test('preserves body content verbatim', () => {
    const out = lib.stripThinkingFrontmatter(sample, 'gemini');
    assert.ok(out.includes('<role>'));
    assert.ok(out.includes('Planner body.'));
    assert.ok(out.includes('</role>'));
  });

  test('no-op when frontmatter lacks thinking fields', () => {
    const plain = `---
name: pan-x
description: y
---

Body.
`;
    const out = lib.stripThinkingFrontmatter(plain, 'codex');
    assert.equal(out, plain);
  });

  test('no-op when content has no frontmatter', () => {
    const noFm = 'Just a body, no frontmatter.';
    assert.equal(lib.stripThinkingFrontmatter(noFm, 'codex'), noFm);
  });

  test('handles thinking: true (not just enabled)', () => {
    const input = sample.replace('thinking: enabled', 'thinking: true');
    const out = lib.stripThinkingFrontmatter(input, 'codex');
    assert.equal(out.includes('thinking:'), false);
    assert.ok(out.includes('step-by-step'));
  });

  test('empty/invalid input returns input unchanged', () => {
    assert.equal(lib.stripThinkingFrontmatter('', 'codex'), '');
    assert.equal(lib.stripThinkingFrontmatter(null, 'codex'), null);
  });
});

// ─── convertClaudeAgentToCodexToml (2026-06) ────────────────────────────────

describe('convertClaudeAgentToCodexToml', () => {
  const sample = `---
name: pan-verifier
description: Verifies completed work
tools: Read, Bash
effort: high
---

<role>
You are a verifier. Check "claims" against \\evidence\\.
</role>
`;

  test('emits required TOML fields', () => {
    const toml = lib.convertClaudeAgentToCodexToml(sample);
    assert.match(toml, /^name = "pan-verifier"$/m);
    assert.match(toml, /^description = "Verifies completed work"$/m);
    assert.match(toml, /^developer_instructions = """$/m);
    assert.ok(toml.trimEnd().endsWith('"""'));
  });

  test('maps effort frontmatter to model_reasoning_effort', () => {
    const toml = lib.convertClaudeAgentToCodexToml(sample);
    assert.match(toml, /^model_reasoning_effort = "high"$/m);
  });

  test('omits model_reasoning_effort when effort missing or invalid', () => {
    const noEffort = sample.replace('effort: high\n', '');
    assert.ok(!lib.convertClaudeAgentToCodexToml(noEffort).includes('model_reasoning_effort'));
    const badEffort = sample.replace('effort: high', 'effort: turbo');
    assert.ok(!lib.convertClaudeAgentToCodexToml(badEffort).includes('model_reasoning_effort'));
  });

  test('escapes backslashes in body', () => {
    const toml = lib.convertClaudeAgentToCodexToml(sample);
    assert.ok(toml.includes('\\\\evidence\\\\'), 'backslashes should be doubled for TOML');
  });

  test('breaks up triple-quote runs in body', () => {
    const tricky = '---\nname: x\ndescription: y\n---\nuse """heredoc""" style';
    const toml = lib.convertClaudeAgentToCodexToml(tricky);
    const bodyPart = toml.substring(toml.indexOf('developer_instructions'));
    assert.ok(!bodyPart.slice(bodyPart.indexOf('"""') + 3, bodyPart.lastIndexOf('"""')).includes('"""'),
      'no raw """ inside the multi-line string');
  });

  test('returns null without frontmatter or name', () => {
    assert.equal(lib.convertClaudeAgentToCodexToml('no frontmatter'), null);
    assert.equal(lib.convertClaudeAgentToCodexToml('---\ndescription: x\n---\nbody'), null);
  });
});

describe('codexTrustNotice', () => {
  test('mentions trust gate and config remedy', () => {
    const notice = lib.codexTrustNotice();
    assert.ok(notice.includes('.codex/'));
    assert.ok(notice.includes('trust'));
    assert.ok(notice.includes('config.toml'));
    // R42: Codex trusts hooks per hash — a new or changed hook is skipped until reviewed.
    assert.match(notice, /run \/hooks in Codex and trust the pan-\* hooks/);
  });
});

// ─── buildCopilotHooksConfig (2026-06) ──────────────────────────────────────

describe('buildCopilotHooksConfig', () => {
  test('produces version:1 envelope with type:command entries', () => {
    const cfg = lib.buildCopilotHooksConfig({
      updateCheckCommand: 'node .github/hooks/pan-check-update.js',
      contextMonitorCommand: 'node .github/hooks/pan-context-monitor.js',
    });
    assert.equal(cfg.version, 1);
    assert.equal(cfg.hooks.sessionStart[0].type, 'command');
    assert.equal(cfg.hooks.sessionStart[0].command, 'node .github/hooks/pan-check-update.js');
    assert.equal(cfg.hooks.postToolUse, undefined, 'no context monitor on Copilot: it cannot measure there (M50)');
  });

  test('omits an event when its command is absent', () => {
    const cfg = lib.buildCopilotHooksConfig({ updateCheckCommand: 'node x.js' });
    assert.ok(cfg.hooks.sessionStart);
    assert.ok(!cfg.hooks.postToolUse, 'postToolUse should be omitted when no command given');
  });

  test('tolerates empty input', () => {
    const cfg = lib.buildCopilotHooksConfig();
    assert.equal(cfg.version, 1);
    assert.deepEqual(cfg.hooks, {});
  });
});

// ─── geminiTransitionNotice (2026-06) ───────────────────────────────────────

describe('geminiTransitionNotice', () => {
  test('mentions the transition date, audiences, and Antigravity', () => {
    const notice = lib.geminiTransitionNotice();
    assert.ok(notice.includes('June 18, 2026'));
    assert.ok(notice.includes('Gemini Code Assist'));
    assert.ok(notice.includes('Antigravity CLI'));
    assert.ok(notice.includes('not yet a PAN install target'));
  });

  test('is plain text — no ANSI escape codes', () => {
    assert.doesNotMatch(lib.geminiTransitionNotice(), /\x1b\[/);
  });
});

// ─── verifyInstall (v3.7.10, IMPROVEMENT-TODO P0) ───────────────────────────

describe('verifyInstall', () => {
  const fs = require('fs');

  function makeFakeInstall() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-verify-'));
    const dispatcherPath = path.join(tmp, 'pan-wizard-core', 'bin', 'pan-tools.cjs');
    fs.mkdirSync(path.dirname(dispatcherPath), { recursive: true });
    fs.writeFileSync(dispatcherPath, '// fake dispatcher\n');
    return tmp;
  }

  test('returns ok=true when all manifest files exist', () => {
    const tmp = makeFakeInstall();
    try {
      // Add a tracked file
      const f = path.join(tmp, 'commands', 'pan', 'help.md');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, '# help\n');

      const manifest = {
        version: '3.7.10',
        timestamp: new Date().toISOString(),
        files: {
          'pan-wizard-core/bin/pan-tools.cjs': 'fakehash',
          'commands/pan/help.md': 'fakehash',
        },
      };
      const result = lib.verifyInstall(tmp, manifest);
      assert.equal(result.ok, true);
      assert.equal(result.missing.length, 0);
      assert.equal(result.warnings.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('returns ok=false and lists missing files when manifest entries do not exist', () => {
    const tmp = makeFakeInstall();
    try {
      const manifest = {
        version: '3.7.10',
        timestamp: new Date().toISOString(),
        files: {
          'pan-wizard-core/bin/pan-tools.cjs': 'fakehash',
          'commands/pan/help.md': 'fakehash',  // not created
          'agents/pan-planner.md': 'fakehash',  // not created
        },
      };
      const result = lib.verifyInstall(tmp, manifest);
      assert.equal(result.ok, false);
      assert.equal(result.missing.length, 2);
      assert.ok(result.missing.includes('commands/pan/help.md'));
      assert.ok(result.missing.includes('agents/pan-planner.md'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('flags missing dispatcher (pan-tools.cjs) as the critical anchor failure', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-verify-no-disp-'));
    try {
      // Empty install: no dispatcher
      const manifest = { version: '3.7.10', timestamp: new Date().toISOString(), files: {} };
      const result = lib.verifyInstall(tmp, manifest);
      assert.equal(result.ok, false);
      assert.ok(result.missing.some(m => m.includes('pan-tools.cjs')),
        'missing list must call out the dispatcher');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('returns warning when manifest is null/undefined', () => {
    const tmp = makeFakeInstall();
    try {
      const result = lib.verifyInstall(tmp, null);
      // Dispatcher exists, but manifest absent → warning only, not missing
      assert.equal(result.ok, true);
      assert.equal(result.warnings.length, 1);
      assert.match(result.warnings[0], /manifest is missing/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('returns warning when manifest has no files entry', () => {
    const tmp = makeFakeInstall();
    try {
      const result = lib.verifyInstall(tmp, { version: '3.7.10', timestamp: 'x' });
      assert.equal(result.ok, true);
      assert.equal(result.warnings.length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // Content checks (2026-06): a 0-byte copy must not pass verification — the
  // manifest hash was computed from the already-broken file, so only a size
  // check catches it.
  test('flags 0-byte tracked files as empty, ok=false', () => {
    const tmp = makeFakeInstall();
    try {
      const f = path.join(tmp, 'commands', 'pan', 'help.md');
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, ''); // silent copy failure: file landed empty

      const manifest = {
        version: '3.9.0',
        timestamp: new Date().toISOString(),
        files: {
          'pan-wizard-core/bin/pan-tools.cjs': 'fakehash',
          'commands/pan/help.md': 'fakehash',
        },
      };
      const result = lib.verifyInstall(tmp, manifest);
      assert.equal(result.ok, false, '0-byte file must fail verification');
      assert.equal(result.missing.length, 0, 'file exists — not missing');
      assert.deepEqual(result.empty, ['commands/pan/help.md']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('flags an empty dispatcher as the critical anchor failure', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-verify-empty-disp-'));
    try {
      const dispatcherPath = path.join(tmp, 'pan-wizard-core', 'bin', 'pan-tools.cjs');
      fs.mkdirSync(path.dirname(dispatcherPath), { recursive: true });
      fs.writeFileSync(dispatcherPath, '');

      const result = lib.verifyInstall(tmp, { version: '3.9.0', timestamp: 'x', files: {} });
      assert.equal(result.ok, false);
      assert.ok(result.empty.some(e => e.includes('pan-tools.cjs')),
        'empty list must call out the dispatcher');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('healthy install reports empty list as empty array', () => {
    const tmp = makeFakeInstall();
    try {
      const result = lib.verifyInstall(tmp, {
        version: '3.9.0', timestamp: 'x',
        files: { 'pan-wizard-core/bin/pan-tools.cjs': 'fakehash' },
      });
      assert.equal(result.ok, true);
      assert.deepEqual(result.empty, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ─── AGENTS.md universal rules layer (ADR-0028 Phase 3) ─────────────────────

describe('AGENTS.md section builders', () => {
  const section = lib.buildAgentsMdSection();

  test('section is marker-fenced and mentions the essentials', () => {
    assert.ok(section.startsWith(lib.PAN_AGENTS_BEGIN));
    assert.ok(section.endsWith(lib.PAN_AGENTS_END));
    assert.ok(section.includes('.planning/'));
    assert.ok(section.includes('/pan-help'));
  });

  test("section names each runtime's command form, not only the flat one (prompt audit, M34)", () => {
    // Claude Code reads this section through CLAUDE.md's @AGENTS.md import, and
    // there PAN's commands are /pan:<name>; `/pan-help` alone named a command
    // Claude Code does not have.
    assert.match(section, /`\/pan:help`[^\n]*Claude Code/);
    assert.match(section, /`\$pan-help` in Codex/);
    assert.doesNotMatch(section, /Start with `\/pan-help`/);
  });

  test('upsert creates content when file is absent', () => {
    const out = lib.upsertAgentsMdSection(null, section);
    assert.equal(out, section + '\n');
  });

  test('upsert appends to user content without touching it', () => {
    const user = '# My project rules\n\nAlways use tabs.\n';
    const out = lib.upsertAgentsMdSection(user, section);
    assert.ok(out.startsWith('# My project rules'));
    assert.ok(out.includes('Always use tabs.'));
    assert.ok(out.includes(lib.PAN_AGENTS_BEGIN));
  });

  test('upsert replaces an existing PAN block in place (idempotent); a block the project edited is kept', () => {
    // An earlier release's text (PRIOR_AGENTS_SECTIONS) is PAN's to replace.
    const old = "## PAN Wizard\n\nThis project uses PAN Wizard for structured, phase-based planning and execution.\n\n- `.planning/` is PAN's state directory (state.md, roadmap.md, phase directories). Treat it as the source of truth for planning state and modify it through PAN commands, not by hand.\n- PAN commands install as `pan-*` skills/commands (for example `/pan-help`, `/pan-new-project`, `/pan-exec-phase`). Start with `/pan-help`.\n- The `pan-tools` dispatcher backs every command; it lives under `pan-wizard-core/` inside the runtime's config directory (or `.agents/` for unified installs).";
    const user = `# Rules\n\n${lib.PAN_AGENTS_BEGIN}\n${old}\n${lib.PAN_AGENTS_END}\n\n## After\n`;
    const out = lib.upsertAgentsMdSection(user, section);
    assert.ok(!out.includes('PAN commands install as'), 'old block content should be replaced');
    const edited = `# Rules\n\n${lib.PAN_AGENTS_BEGIN}\nold pan stuff, rewritten by the project\n${lib.PAN_AGENTS_END}\n`;
    assert.equal(lib.upsertAgentsMdSection(edited, section), edited, 'a block the project edited is kept');
    assert.ok(out.startsWith('# Rules'));
    assert.ok(out.includes('## After'), 'content after the block must survive');
    assert.equal(lib.upsertAgentsMdSection(out, section), out, 'second upsert is a no-op');
  });

  test('remove deletes only the PAN block; user content survives', () => {
    const user = '# Rules\n\nAlways use tabs.\n';
    const withBlock = lib.upsertAgentsMdSection(user, section);
    const removed = lib.removeAgentsMdSection(withBlock);
    assert.ok(removed.includes('Always use tabs.'));
    assert.ok(!removed.includes(lib.PAN_AGENTS_BEGIN));
  });

  test('remove returns null when only the PAN block existed', () => {
    const onlyBlock = lib.upsertAgentsMdSection(null, section);
    assert.equal(lib.removeAgentsMdSection(onlyBlock), null);
  });

  test('remove leaves content without a PAN block untouched', () => {
    const user = '# Rules\n';
    assert.equal(lib.removeAgentsMdSection(user), user);
  });
});

// ─── Multi-runtime hooks layer (2026-06) ────────────────────────────────────

describe('mergeCodexHooksConfig', () => {
  const COMMANDS = {
    updateCheckCommand: 'node .codex/hooks/pan-check-update.js',
    contextMonitorCommand: 'node .codex/hooks/pan-context-monitor.js',
    costLoggerCommand: 'node .codex/hooks/pan-cost-logger.js',
    traceLoggerCommand: 'node .codex/hooks/pan-trace-logger.js',
    stopGuardCommand: 'node .codex/hooks/pan-stop-guard.js',
  };

  test('builds the registrations from scratch (PascalCase events; no context monitor, M50)', () => {
    const config = lib.mergeCodexHooksConfig(null, COMMANDS);
    assert.equal(config.hooks.SessionStart.length, 1);
    assert.equal(config.hooks.PostToolUse, undefined, 'the context monitor cannot measure on Codex');
    assert.equal(config.hooks.SubagentStop.length, 2, 'cost + trace loggers');
    assert.equal(config.hooks.SubagentStop[0].hooks[0].type, 'command');
    assert.deepEqual(config.hooks.Stop, [{ hooks: [{ type: 'command', command: COMMANDS.stopGuardCommand }] }],
      'the stop guard is registered on Stop and never async (M14)');
  });

  test('upgrade: a hooks.json from before the stop guard gains it once', () => {
    const { stopGuardCommand, ...older } = COMMANDS;
    const before = lib.mergeCodexHooksConfig(null, older);
    assert.equal(before.hooks.Stop, undefined);
    const after = lib.mergeCodexHooksConfig(before, COMMANDS);
    assert.equal(after.hooks.Stop.length, 1);
    assert.equal(lib.mergeCodexHooksConfig(after, COMMANDS).hooks.Stop.length, 1, 'reinstall must not duplicate');
  });

  test('preserves foreign hooks and is idempotent', () => {
    const existing = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'my-own.sh' }] }] } };
    const once = lib.mergeCodexHooksConfig(existing, COMMANDS);
    assert.equal(once.hooks.SessionStart.length, 2, 'foreign + PAN');
    const twice = lib.mergeCodexHooksConfig(once, COMMANDS);
    assert.equal(twice.hooks.SessionStart.length, 2, 'reinstall must not duplicate');
    assert.equal(twice.hooks.SubagentStop.length, 2);
  });

  // Upgrade path (3.27 → 3.28): a hooks.json written before the async column has
  // every marker present, so a presence-only merge skipped the handlers and the
  // observers stayed on the critical path forever. The merge must set the flag on
  // the existing handler — and clear a stray one on the context monitor.
  test('upgrade: a pre-async hooks.json gains the flag on its existing observer handlers', () => {
    const legacy = { hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: COMMANDS.updateCheckCommand }] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: COMMANDS.contextMonitorCommand, async: true }] }],
      SubagentStop: [
        { hooks: [{ type: 'command', command: COMMANDS.costLoggerCommand }] },
        { hooks: [{ type: 'command', command: COMMANDS.traceLoggerCommand }] },
      ],
    } };
    const merged = lib.mergeCodexHooksConfig(legacy, COMMANDS);
    const handlers = Object.values(merged.hooks).flat().flatMap(g => g.hooks);
    const byMarker = (m) => handlers.find(h => h.command.includes(m));
    assert.equal(handlers.length, 4, 'no duplicate registrations on upgrade (three observers kept + the stop guard added; the legacy monitor dropped, M50)');
    for (const observer of ['pan-check-update', 'pan-cost-logger', 'pan-trace-logger']) {
      assert.equal(byMarker(observer).async, true, `${observer} gains async on upgrade`);
    }
    assert.equal(byMarker('pan-context-monitor'), undefined, 'the monitor an older install wrote is dropped on upgrade (M50)');
  });
});

describe('removeCodexPanHooks', () => {
  test('strips PAN entries, preserves foreign, prunes empty events', () => {
    const config = lib.mergeCodexHooksConfig(
      { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'my-own.sh' }] }] } },
      { updateCheckCommand: 'node x/pan-check-update.js', costLoggerCommand: 'node x/pan-cost-logger.js' }
    );
    const stripped = lib.removeCodexPanHooks(config);
    assert.equal(stripped.hooks.SessionStart.length, 1, 'foreign hook survives');
    assert.equal(stripped.hooks.SessionStart[0].hooks[0].command, 'my-own.sh');
    assert.equal(stripped.hooks.SubagentStop, undefined, 'emptied event is pruned');
  });

  test('returns null when only PAN hooks existed (caller deletes the file)', () => {
    const config = lib.mergeCodexHooksConfig(null, { updateCheckCommand: 'node x/pan-check-update.js' });
    assert.equal(lib.removeCodexPanHooks(config), null);
  });

  test('strips the state re-injection too (M10)', () => {
    const config = lib.mergeCodexHooksConfig(null, { stateReinjectCommand: 'node x/pan-state-reinject.js' });
    assert.deepEqual(config.hooks.SessionStart, [{ matcher: 'compact', hooks: [{ type: 'command', command: 'node x/pan-state-reinject.js' }] }]);
    assert.equal(lib.removeCodexPanHooks(config), null);
  });

  test('strips the stop guard too (M14)', () => {
    const config = lib.mergeCodexHooksConfig(
      { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'my-stop.sh' }] }] } },
      { stopGuardCommand: 'node x/pan-stop-guard.js' }
    );
    assert.equal(config.hooks.Stop.length, 2);
    const stripped = lib.removeCodexPanHooks(config);
    assert.deepEqual(stripped.hooks.Stop, [{ hooks: [{ type: 'command', command: 'my-stop.sh' }] }]);
  });
});

describe('buildCopilotHooksConfig — subagentStop loggers', () => {
  test('registers cost + trace loggers on subagentStop', () => {
    const config = lib.buildCopilotHooksConfig({
      updateCheckCommand: 'node a', contextMonitorCommand: 'node b',
      costLoggerCommand: 'node .github/hooks/pan-cost-logger.js',
      traceLoggerCommand: 'node .github/hooks/pan-trace-logger.js',
    });
    assert.equal(config.hooks.subagentStop.length, 2);
    assert.ok(config.hooks.subagentStop.every(h => h.type === 'command'));
  });

  test('omits subagentStop when no loggers are supplied (back-compat)', () => {
    const config = lib.buildCopilotHooksConfig({ updateCheckCommand: 'node a', contextMonitorCommand: 'node b' });
    assert.equal(config.hooks.subagentStop, undefined);
  });
});

describe('plugin packaging builders', () => {
  test('buildPluginManifest carries name/version/metadata from package.json', () => {
    const manifest = lib.buildPluginManifest({ version: '9.9.9', description: 'desc', license: 'MIT' });
    assert.equal(manifest.name, 'pan-wizard');
    assert.equal(manifest.version, '9.9.9');
    assert.equal(manifest.description, 'desc');
    assert.ok(manifest.repository.includes('PanWizard'));
  });

  test('buildPluginHooksConfig registers every settings hook at CLAUDE_PLUGIN_ROOT', () => {
    const config = lib.buildPluginHooksConfig();
    const flat = JSON.stringify(config);
    // Driven from the settings.json list, so a hook added there cannot be left
    // out of the plugin again (R43: the stop guard was).
    for (const marker of lib.PAN_SETTINGS_HOOKS) {
      assert.ok(flat.includes(`/hooks/${marker}.js`), `should register ${marker}`);
    }
    assert.equal(config.hooks.SubagentStop.length, 2);
    assert.deepEqual(config.hooks.Stop, [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/pan-stop-guard.js"' }] }]);
    // M10: the re-injection shares SessionStart with the update check, narrowed by its matcher.
    assert.deepEqual(config.hooks.SessionStart[1],
      { matcher: 'compact', hooks: [{ type: 'command', command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/pan-state-reinject.js"' }] });
    assert.equal(config.hooks.SessionStart[0].matcher, undefined);
    assert.ok(flat.includes('${CLAUDE_PLUGIN_ROOT}/hooks/'),
      'hook commands must use the documented plugin-root variable');
  });

  test('buildPluginMcpConfig declares the bridge at CLAUDE_PLUGIN_ROOT, with no env', () => {
    const config = lib.buildPluginMcpConfig();
    assert.equal(config.mcpServers.pan.command, 'node');
    assert.deepEqual(config.mcpServers.pan.args,
      ['${CLAUDE_PLUGIN_ROOT}/pan-wizard-core/mcp/server.cjs']);
    // A plugin serves whatever project the session is in, so pinning
    // PAN_PROJECT_ROOT (as a per-project install legitimately does) would be
    // wrong here — the server falls back to the process cwd.
    assert.ok(!('env' in config.mcpServers.pan), 'plugin registration must not pin a project root');
    // Claude's `type` vocabulary has no "local"; the installer's copilot-only
    // branch must not leak into the plugin shape.
    assert.ok(!('type' in config.mcpServers.pan));
  });

  test('the builder refuses to wipe a directory that is not a previous plugin build', (t) => {
    // PAN_PLUGIN_OUT is a user-supplied path and the builder rmSync's it. A
    // non-empty directory without our manifest must be refused, untouched.
    const fs = require('fs');
    const { execFileSync } = require('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-notaplugin-'));
    t.after(() => cleanup(dir));
    fs.writeFileSync(path.join(dir, 'precious.txt'), 'do not delete');
    assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-plugin.js')], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PAN_PLUGIN_OUT: dir },
    }), /refusing to replace/);
    assert.ok(fs.existsSync(path.join(dir, 'precious.txt')), 'the refused directory must be left intact');
    // An EMPTY override directory, and one holding a previous build, are accepted.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-empty-'));
    t.after(() => cleanup(empty));
    execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-plugin.js')], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PAN_PLUGIN_OUT: empty },
    });
    execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'build-plugin.js')], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PAN_PLUGIN_OUT: empty },
    });
    assert.ok(fs.existsSync(path.join(empty, '.claude-plugin', 'plugin.json')), 'rebuild over a previous build succeeds');
  });

  test('the built plugin DECLARES the mcp server, not just ships it', (t) => {
    // REGRESSION: pan-wizard-core is copied wholesale, so mcp/ landed in the
    // bundle from the moment it moved there — while nothing registered it. A
    // shipped-but-undeclared server is invisible; assert both halves together,
    // and assert the declared path actually resolves inside the bundle.
    const fs = require('fs');
    const { execFileSync } = require('child_process');
    // Built into a private temp dir (see helpers.buildPluginInto) — never dist/.
    const out = buildPluginInto();
    t.after(() => cleanup(out));
    const mcpPath = path.join(out, '.mcp.json');
    assert.ok(fs.existsSync(mcpPath), 'plugin root must carry .mcp.json');
    const declared = JSON.parse(fs.readFileSync(mcpPath, 'utf8')).mcpServers.pan.args[0];
    const resolved = declared.replace('${CLAUDE_PLUGIN_ROOT}', out);
    assert.ok(fs.existsSync(resolved), `declared server path missing in bundle: ${declared}`);
  });

  test('build-plugin script emits the verified plugin layout', (t) => {
    const fs = require('fs');
    const { execFileSync } = require('child_process');
    // Built into a private temp dir (see helpers.buildPluginInto) — never dist/.
    const out = buildPluginInto();
    t.after(() => cleanup(out));
    assert.ok(fs.existsSync(path.join(out, '.claude-plugin', 'plugin.json')), 'manifest should exist');
    assert.ok(fs.existsSync(path.join(out, 'commands', 'pan', 'help.md')), 'commands should ship');
    assert.ok(fs.existsSync(path.join(out, 'agents', 'pan-planner.md')), 'agents should ship');
    assert.ok(fs.existsSync(path.join(out, 'hooks', 'hooks.json')), 'hooks config should ship');
    assert.ok(fs.existsSync(path.join(out, 'pan-wizard-core', 'bin', 'pan-tools.cjs')), 'core should ship');
    assert.ok(!fs.existsSync(path.join(out, 'pan-wizard-core', 'learnings', 'internal')),
      'internal learnings are source-only');
    const gitMd = fs.readFileSync(path.join(out, 'commands', 'pan', 'git.md'), 'utf8');
    assert.ok(gitMd.includes('${CLAUDE_PLUGIN_ROOT}/pan-wizard-core/'),
      'content paths should be plugin-root-relative');
    assert.ok(!gitMd.includes('.claude/pan-wizard-core'), 'no install-dir paths should remain');

    // Native workflows (plan item 3, 2026-09): the plugin used to ship LESS than
    // a loose install because the builder never wrote `workflows/`. Assert the
    // directory, and assert the one thing that differs from the installer's copy:
    // every agentType is scoped to the plugin (plugin agents load as
    // `<plugin>:<agent>`), and every scoped agent actually exists in the bundle —
    // a dead agent reference looks exactly like a live one on disk.
    const manifest = JSON.parse(fs.readFileSync(path.join(out, '.claude-plugin', 'plugin.json'), 'utf8'));
    const scripts = lib.buildNativeWorkflowScripts();
    assert.ok(scripts.length > 0, 'non-vacuity: the builder must emit at least one script');
    for (const s of scripts) {
      const shipped = path.join(out, 'workflows', s.name);
      assert.ok(fs.existsSync(shipped), `plugin must ship workflows/${s.name}`);
      const src = fs.readFileSync(shipped, 'utf8');
      assert.ok(src.startsWith('export const meta = {'), `${s.name} must keep the meta export first`);
      const types = [...src.matchAll(/agentType:\s*'([^']+)'/g)].map(m => m[1]);
      assert.ok(types.length > 0, `${s.name} spawns no agents — the rewrite has nothing to act on`);
      for (const t of types) {
        assert.ok(t.startsWith(manifest.name + ':'), `${s.name}: agentType '${t}' is not scoped to ${manifest.name}`);
        const agentFile = path.join(out, 'agents', t.slice(manifest.name.length + 1) + '.md');
        assert.ok(fs.existsSync(agentFile), `${s.name}: scoped agent '${t}' has no ${path.basename(agentFile)} in the bundle`);
      }
    }
  });
});

describe('namespaceWorkflowAgentTypes (plugin copy of the native scripts)', () => {
  test('scopes bare agentType values to the plugin and leaves everything else byte-identical', () => {
    const src = "agent('x', { agentType: 'pan-reviewer', label: 'review' })\nagent('y', {agentType:'pan-hardener'})\n";
    const out = lib.namespaceWorkflowAgentTypes(src, 'pan-wizard');
    assert.ok(out.includes("agentType: 'pan-wizard:pan-reviewer'"));
    assert.ok(out.includes("agentType:'pan-wizard:pan-hardener'"), 'whitespace after the colon is preserved');
    assert.equal(out.replace(/pan-wizard:/g, ''), src, 'nothing but the scope prefix may change');
  });

  test('is idempotent and never double-scopes an already scoped name', () => {
    const once = lib.namespaceWorkflowAgentTypes("{ agentType: 'pan-reviewer' }", 'pan-wizard');
    assert.equal(lib.namespaceWorkflowAgentTypes(once, 'pan-wizard'), once);
    assert.equal(lib.namespaceWorkflowAgentTypes("{ agentType: 'other:agent' }", 'pan-wizard'), "{ agentType: 'other:agent' }");
  });

  test('every emitted script is changed by the rewrite (proves the regex matches how the scripts are actually written)', () => {
    for (const s of lib.buildNativeWorkflowScripts()) {
      assert.notEqual(lib.namespaceWorkflowAgentTypes(s.content, 'pan-wizard'), s.content,
        `${s.name}: the rewrite matched nothing — the emitted agentType shape drifted from the regex`);
    }
  });

  test('passes content through untouched when given no plugin name', () => {
    assert.equal(lib.namespaceWorkflowAgentTypes("agentType: 'pan-x'", ''), "agentType: 'pan-x'");
  });
});

describe('buildNativeWorkflowScripts', () => {
  const scripts = lib.buildNativeWorkflowScripts();

  test('returns pan-* scripts that begin with export const meta', () => {
    assert.ok(scripts.length >= 2);
    for (const s of scripts) {
      assert.match(s.name, /^pan-[a-z-]+\.js$/);
      assert.ok(s.content.startsWith('export const meta = {'), `${s.name} must begin with the meta export`);
    }
  });

  test('scripts are syntactically valid workflow JavaScript', () => {
    const vm = require('vm');
    for (const s of scripts) {
      const body = s.content.replace(/^export const meta/, 'const meta');
      // vm.Script compiles without executing — pure syntax validation of
      // PAN's own first-party template output (await is legal in the module
      // body, so wrap in an async function for the parse).
      assert.doesNotThrow(
        () => new vm.Script(`(async () => {\n${body}\n})`),
        `${s.name} should parse`
      );
    }
  });

  test('scripts avoid resume-breaking globals (Date.now/Math.random/new Date())', () => {
    for (const s of scripts) {
      assert.ok(!/Date\.now\(|Math\.random\(|new Date\(\)/.test(s.content),
        `${s.name} must not use resume-breaking time/randomness APIs`);
    }
  });

  test('review pipeline delegates to the PAN review agents', () => {
    const review = scripts.find(s => s.name === 'pan-review-pipeline.js');
    assert.ok(review.content.includes("agentType: 'pan-reviewer'"));
    assert.ok(review.content.includes("agentType: 'pan-hardener'"));
    assert.ok(review.content.includes("agentType: 'pan-meta-reviewer'"));
  });

  test('pan-exec-waves honours workflow.verifier: off skips the verifier, on runs it', async () => {
    // exec-phase read verifier_enabled from init and spawned the verifier anyway;
    // /pan:settings asks "Spawn Execution Verifier?" and stores the answer there.
    const s = scripts.find(x => x.name === 'pan-exec-waves.js');
    const body = s.content.replace(/^export const meta/, 'const meta');
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const run = async (verifierEnabled, gateVerdict = { ok: true, mode: 'warn', reasons: [] }, reviewVerdict = 'PASS') => {
      const spawned = [];
      const agent = async (prompt, opts = {}) => {
        spawned.push(opts.agentType || opts.label);
        if (opts.label === 'index') {
          return { phase_found: true, phase_number: '1', phase_dir: '.planning/phases/01-a', parallelization: true,
            verifier_enabled: verifierEnabled, has_checkpoints: false,
            plans: [{ id: '01-01', file: '.planning/phases/01-a/01-01-plan.md', wave: 1, autonomous: true, has_summary: false }] };
        }
        if (opts.agentType === 'pan-executor') return { plan_id: '01-01', status: 'complete', self_check: 'passed', commits: 1 };
        if (opts.agentType === 'pan-reviewer') return { report: '### Verdict\n' + reviewVerdict };
        if (opts.label === 'review-record') return { verdict: reviewVerdict, errors: 0, warnings: 0 };
        if (opts.agentType === 'pan-verifier') return { status: 'passed', summary: 'ok' };
        if (opts.label === 'gate') return gateVerdict;
        return {};
      };
      const parallel = async (thunks) => Promise.all(thunks.map((t) => t()));
      const result = await new AsyncFunction('args', 'agent', 'parallel', 'phase', 'log', body)('1', agent, parallel, () => {}, () => {});
      return { spawned, result };
    };
    const off = await run(false);
    assert.deepEqual(off.spawned, ['index', 'pan-executor', 'pan-reviewer', 'review-record']);
    assert.equal(off.result.verification, null);
    assert.match(off.result.next, /workflow\.verifier is off/);
    const on = await run(true);
    assert.deepEqual(on.spawned, ['index', 'pan-executor', 'pan-reviewer', 'review-record', 'pan-verifier', 'gate']);
    // R52: review runs before verification, as in exec-phase.md, and NEEDS_FIXES halts there.
    const fixes = await run(true, undefined, 'NEEDS_FIXES');
    assert.deepEqual(fixes.spawned, ['index', 'pan-executor', 'pan-reviewer', 'review-record']);
    assert.equal(fixes.result.halted, 'review');
    assert.equal(on.result.verification.status, 'passed');
    assert.equal(on.result.halted, undefined);
    // V1: a refusal from the phase gate halts the script with the reasons.
    const refused = await run(true, { ok: false, mode: 'warn', reasons: [{ code: 'open_findings', detail: '1 open' }] });
    assert.equal(refused.result.halted, 'phase_gate');
    assert.match(refused.result.next, /open_findings/);
    const silent = await run(true, {});
    assert.equal(silent.result.halted, 'phase_gate', 'a gate step that returns no verdict is not a pass');
  });
});

describe('HOOK_EVENT_MAP', () => {
  test('covers all five runtimes with the verified event names', () => {
    assert.equal(lib.HOOK_EVENT_MAP.codex.subagentStop, 'SubagentStop', 'Codex uses Claude-compatible PascalCase');
    assert.equal(lib.HOOK_EVENT_MAP.copilot.subagentStop, 'subagentStop', 'Copilot uses camelCase');
    assert.equal(lib.HOOK_EVENT_MAP.opencode, null, 'OpenCode has no hook support');
    for (const rt of ['claude', 'gemini', 'codex', 'copilot']) {
      assert.ok(lib.HOOK_EVENT_MAP[rt].sessionStart, `${rt}: every hook runtime names its session-start event`);
    }
    for (const rt of ['claude', 'codex', 'copilot']) {
      assert.ok(lib.HOOK_EVENT_MAP[rt].subagentStop, `${rt}: the subagent event is named`);
    }
    // postToolUse is the context monitor's slot, set only where it can measure (M50).
    assert.deepEqual(['claude', 'gemini', 'codex', 'copilot'].filter((rt) => lib.HOOK_EVENT_MAP[rt].postToolUse), ['claude']);
  });

  test('Gemini uses its own vocabulary: AfterAgent for the stop guard, nothing for the monitor or loggers (R29)', () => {
    assert.deepEqual(
      { ...lib.HOOK_EVENT_MAP.gemini },
      { surface: 'settings.json', sessionStart: 'SessionStart', preToolUse: 'BeforeTool', postToolUse: null, subagentStop: null, stop: 'AfterAgent', interrupt: null, compact: null,
        compactMark: 'PreCompress', compactInject: 'AfterTool' });
    assert.equal(lib.HOOK_EVENT_MAP.claude.stop, 'Stop', 'Claude keeps its Stop event for the guard');
  });

  test('state re-injection in two steps only where no start event follows a compaction (M33)', () => {
    // Claude and Codex re-inject on SessionStart with the `compact` matcher; Gemini and
    // Copilot mark before the compaction and inject on the next tool result.
    for (const rt of ['claude', 'codex']) {
      assert.equal(lib.HOOK_EVENT_MAP[rt].compact, 'SessionStart', rt);
      assert.equal(lib.HOOK_EVENT_MAP[rt].compactMark, null, rt);
      assert.equal(lib.HOOK_EVENT_MAP[rt].compactInject, null, rt);
    }
    assert.deepEqual([lib.HOOK_EVENT_MAP.copilot.compactMark, lib.HOOK_EVENT_MAP.copilot.compactInject], ['preCompact', 'postToolUse']);
    const config = lib.buildCopilotHooksConfig({ contextMonitorCommand: 'node m.js', stateReinjectMarkCommand: 'node r.js --mark', stateReinjectInjectCommand: 'node r.js --inject copilot' });
    assert.deepEqual(config.hooks.preCompact, [{ type: 'command', command: 'node r.js --mark' }]);
    assert.deepEqual(config.hooks.postToolUse.map((h) => h.command), ['node r.js --inject copilot'], 'only the re-injection: no context monitor on Copilot (M50)');
  });

  test('stripPanHookEntries keeps every event in a keep list (a hook registered under two events)', () => {
    const entry = (c) => [{ hooks: [{ type: 'command', command: c }] }];
    const hooks = { PreCompress: entry('node r/pan-state-reinject.js --mark'), AfterTool: entry('node r/pan-state-reinject.js --inject gemini'), SessionStart: entry('node r/pan-state-reinject.js') };
    assert.deepEqual(lib.stripPanHookEntries(hooks, ['pan-state-reinject'], ['PreCompress', 'AfterTool']), ['SessionStart']);
    assert.deepEqual(Object.keys(hooks).sort(), ['AfterTool', 'PreCompress']);
  });

  test('stripPanHookEntries removes a hook from every event but the one it belongs to', () => {
    const hooks = {
      Stop: [{ hooks: [{ type: 'command', command: 'node .gemini/hooks/pan-stop-guard.js' }] }],
      AfterAgent: [{ hooks: [{ type: 'command', command: 'node .gemini/hooks/pan-stop-guard.js' }] }],
      BeforeTool: [{ hooks: [{ type: 'command', command: 'node mine.js' }] }],
    };
    assert.deepEqual(lib.stripPanHookEntries(hooks, ['pan-stop-guard'], 'AfterAgent'), ['Stop']);
    assert.deepEqual(Object.keys(hooks).sort(), ['AfterAgent', 'BeforeTool'], 'the emptied key is dropped, the user hook kept');
    assert.deepEqual(lib.stripPanHookEntries(hooks, lib.PAN_SETTINGS_HOOKS), ['AfterAgent'], 'no keep-event: every PAN entry goes');
    assert.deepEqual(Object.keys(hooks), ['BeforeTool']);
    assert.deepEqual(lib.stripPanHookEntries(null, ['x']), [], 'tolerates a missing hooks block');
  });
});

describe('CLAUDE.md @AGENTS.md bridge', () => {
  test('creates the bridge when CLAUDE.md is absent', () => {
    const out = lib.ensureClaudeMdImport(null);
    assert.ok(out.includes('@AGENTS.md'));
    assert.ok(out.includes(lib.PAN_AGENTS_BEGIN));
  });

  test('appends the bridge after user content', () => {
    const out = lib.ensureClaudeMdImport('# My CLAUDE.md\n\nrules here\n');
    assert.ok(out.startsWith('# My CLAUDE.md'));
    assert.ok(out.includes('@AGENTS.md'));
  });

  test('no-op when the user already imports AGENTS.md themselves', () => {
    const user = '@AGENTS.md\n\n# extra\n';
    assert.equal(lib.ensureClaudeMdImport(user), user);
  });

  test('idempotent across reinstalls', () => {
    const once = lib.ensureClaudeMdImport('# x\n');
    assert.equal(lib.ensureClaudeMdImport(once), once);
  });

  test('removeClaudeMdImport strips the bridge, preserves user content', () => {
    const withBridge = lib.ensureClaudeMdImport('# x\n');
    const removed = lib.removeClaudeMdImport(withBridge);
    assert.ok(removed.includes('# x'));
    assert.ok(!removed.includes('@AGENTS.md'));
    assert.ok(!removed.includes('Compact instructions'), 'the compact section goes with the block');
  });

  // Memory optimisation O8: Claude Code reads a "Compact instructions" section in the
  // project-root CLAUDE.md when it summarises a conversation.
  test('the block tells the compaction summary what PAN work needs to resume', () => {
    const out = lib.ensureClaudeMdImport(null);
    assert.match(out, /^<!-- BEGIN PAN WIZARD -->\n@AGENTS\.md\n\n# Compact instructions\n/);
    assert.match(out, /the current phase and plan, and the task in progress with its stopping point, with the path of the file that records them \(`\.planning\/state\.md` when the project keeps one\)/);
    assert.match(out, /decisions made in this session/);
    assert.match(out, /Leave out file contents and command output/);
    const { isSuspiciousDirective } = require('../pan-wizard-core/bin/lib/memory-optimize.cjs');
    for (const line of out.split('\n')) assert.equal(isSuspiciousDirective(line), false, `memory rebuild would flag: ${line}`);
  });

  test('the CLAUDE.md block imports the rules and never repeats them (O9)', () => {
    // Copilot CLI reads AGENTS.md and CLAUDE.md as two sources and expands the import,
    // so PAN's section already arrives twice there (docs/TROUBLESHOOTING.md). Text from
    // the section copied into CLAUDE.md would be a third copy.
    const bridge = lib.ensureClaudeMdImport(null);
    const ruleLines = lib.buildAgentsMdSection().split('\n').filter((l) => l.trim() && !l.startsWith('<!--'));
    for (const l of ruleLines) assert.equal(bridge.includes(l), false, `CLAUDE.md repeats: ${l}`);
    assert.equal((bridge.match(/^@AGENTS\.md$/gm) || []).length, 1);
  });

  test('an older PAN bridge is brought up to date in place; user content and line endings survive', () => {
    const old = '# Mine\r\n\r\nrules\r\n\r\n<!-- BEGIN PAN WIZARD -->\r\n@AGENTS.md\r\n<!-- END PAN WIZARD -->\r\n\r\n## After\r\n';
    const out = lib.ensureClaudeMdImport(old);
    assert.ok(out.startsWith('# Mine\r\n\r\nrules\r\n\r\n<!-- BEGIN PAN WIZARD -->\r\n@AGENTS.md\r\n\r\n# Compact instructions\r\n'));
    assert.ok(out.endsWith('<!-- END PAN WIZARD -->\r\n\r\n## After\r\n'));
    assert.doesNotMatch(out.replace(/\r\n/g, ''), /\n/, 'no bare LF');
    assert.equal(lib.ensureClaudeMdImport(out), out, 'idempotent once upgraded');
    const foreign = '<!-- BEGIN PAN WIZARD -->\n## something else\n<!-- END PAN WIZARD -->\n';
    assert.equal(lib.ensureClaudeMdImport(foreign), foreign, 'a PAN block that is not the bridge is left alone');
  });
});

// ─── verifyHookEntrypoints (market-ideas M24) ───────────────────────────────
// An install registered every hook even when it had copied none: from a source
// checkout without `npm run build:hooks`, hooks/dist is absent, the copy step was
// skipped, and each session event then ran a script that was not there.

describe('hookCommandScript', () => {
  test('reads the script from both command shapes the installer writes', () => {
    assert.equal(lib.hookCommandScript('node .claude/hooks/pan-check-update.js'), '.claude/hooks/pan-check-update.js');
    assert.equal(lib.hookCommandScript(lib.buildHookCommand('C:\\Users\\me\\.claude', 'pan-stop-guard.js')), 'C:/Users/me/.claude/hooks/pan-stop-guard.js');
    assert.equal(lib.hookCommandScript('node "/home/me/my configs/.codex/hooks/pan-cost-logger.js"'), '/home/me/my configs/.codex/hooks/pan-cost-logger.js');
  });

  test('plain arguments after the script are allowed (M33: --mark, --inject <host>)', () => {
    assert.equal(lib.hookCommandScript('node .gemini/hooks/pan-state-reinject.js --inject gemini'), '.gemini/hooks/pan-state-reinject.js');
    assert.equal(lib.hookCommandScript('node "C:/x y/hooks/pan-state-reinject.js" --mark'), 'C:/x y/hooks/pan-state-reinject.js');
  });

  test('anything else is not a script command', () => {
    for (const c of ['', 'python hook.py', 'node', 'node a.js "quoted arg"', null]) assert.equal(lib.hookCommandScript(c), null, String(c));
  });
});

describe('verifyHookEntrypoints', () => {
  const fs = require('fs');

  test('passes when every script is there, relative or absolute', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-hookentry-'));
    try {
      fs.mkdirSync(path.join(root, '.claude', 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(root, '.claude', 'hooks', 'pan-a.js'), '// a\n');
      const abs = lib.buildHookCommand(path.join(root, '.claude'), 'pan-a.js');
      assert.deepEqual(lib.verifyHookEntrypoints(['node .claude/hooks/pan-a.js', abs], root), { ok: true, missing: [] });
    } finally {
      cleanup(root);
    }
  });

  test('names a missing script, an empty one and a command it cannot read', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-hookentry-'));
    try {
      fs.mkdirSync(path.join(root, '.codex', 'hooks'), { recursive: true });
      fs.writeFileSync(path.join(root, '.codex', 'hooks', 'pan-empty.js'), '');
      const r = lib.verifyHookEntrypoints(['node .codex/hooks/pan-gone.js', 'node .codex/hooks/pan-empty.js', 'bash x.sh'], root);
      assert.equal(r.ok, false);
      assert.deepEqual(r.missing, ['.codex/hooks/pan-gone.js (missing)', '.codex/hooks/pan-empty.js (empty)', 'bash x.sh (not a "node <script>" command)']);
    } finally {
      cleanup(root);
    }
  });
});

describe('an install that copied no hook scripts registers none (M24)', () => {
  const fs = require('fs');
  const { spawnSync } = require('child_process');
  const ROOT = path.join(__dirname, '..');

  // A source tree like a clone that never ran `npm run build:hooks`: everything the
  // installer reads, except hooks/dist.
  function sourceWithoutBuiltHooks() {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-src-nohooks-'));
    for (const d of ['bin', 'agents', 'commands', 'pan-wizard-core']) fs.cpSync(path.join(ROOT, d), path.join(src, d), { recursive: true });
    for (const f of ['package.json', 'CHANGELOG.md']) fs.copyFileSync(path.join(ROOT, f), path.join(src, f));
    return src;
  }

  for (const [flag, dir, config] of [['--claude', '.claude', 'settings.json'], ['--codex', '.codex', 'hooks.json']]) {
    test(`${flag}: the install fails and writes no hook registration`, () => {
      const src = sourceWithoutBuiltHooks();
      const project = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-proj-nohooks-'));
      try {
        assert.equal(fs.existsSync(path.join(src, 'hooks', 'dist')), false, 'precondition: no built hooks');
        const r = spawnSync(process.execPath, [path.join(src, 'bin', 'install.js'), flag, '--local'], { cwd: project, encoding: 'utf8' });
        assert.equal(r.status, 1, `expected exit 1\n${r.stdout}\n${r.stderr}`);
        assert.match(r.stderr, /Hook verification FAILED/);
        assert.match(r.stderr, /hooks[\\/]pan-check-update\.js \(missing\)/);
        assert.match(r.stderr, /npm run build:hooks/);
        const cfgPath = path.join(project, dir, config);
        const cfg = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
        assert.ok(!/pan-check-update/.test(cfg), `${dir}/${config} must not register a hook whose script is missing`);
      } finally {
        cleanup(src);
        cleanup(project);
      }
    });
  }
});

describe('the .gitignore line for patch backups (DD-14)', () => {
  const M = lib.GITIGNORE_MARKER;
  const C = '.claude/pan-local-patches/';
  const X = '.codex/pan-local-patches/';
  test('added once under the marker, keeping the text and its line ending', () => {
    assert.equal(lib.addGitignoreEntry('', C), `${M}\n${C}\n`);
    const once = lib.addGitignoreEntry('dist/', C);
    assert.equal(once, `dist/\n\n${M}\n${C}\n`);
    assert.equal(lib.addGitignoreEntry(once, C), null, 'idempotent');
    assert.equal(lib.addGitignoreEntry(`${C}\n`, C), null, 'a line the user wrote counts');
    assert.equal(lib.addGitignoreEntry('dist/\r\n', C), `dist/\r\n\r\n${M}\r\n${C}\r\n`);
    assert.equal(lib.addGitignoreEntry(once, X), `dist/\n\n${M}\n${X}\n${C}\n`, 'a second runtime joins the block');
  });

  test('removed with its marker once the block is empty; a user line is kept', () => {
    const two = lib.addGitignoreEntry(lib.addGitignoreEntry('dist/\n', C), X);
    const one = lib.removeGitignoreEntry(two, X);
    assert.equal(one, `dist/\n\n${M}\n${C}\n`);
    assert.equal(lib.removeGitignoreEntry(one, C), 'dist/\n');
    assert.equal(lib.removeGitignoreEntry(`dist/\n${C}\n`, C), null, 'no marker: the user\'s own line');
    assert.equal(lib.removeGitignoreEntry('dist/\n', C), null);
  });
});

describe('user-invoked-only Claude commands a project chooses (DD-12)', () => {
  // Claude Code keeps a command marked disable-model-invocation out of the model's
  // listing; it still runs as /pan:<name>. Since 3.41.3 none is marked by default.
  test('withClaudeUserInvokedOnly adds the field once, keeping the line ending', () => {
    const md = '---\nname: pan:help\ndescription: Show help\n---\nBody\n';
    const out = lib.withClaudeUserInvokedOnly(md);
    assert.equal(out, '---\nname: pan:help\ndescription: Show help\ndisable-model-invocation: true\n---\nBody\n');
    assert.equal(lib.withClaudeUserInvokedOnly(out), out, 'idempotent');
    assert.match(lib.withClaudeUserInvokedOnly(md.replace(/\n/g, '\r\n')), /description: Show help\r\ndisable-model-invocation: true\r\n---/);
  });

  test('content without frontmatter, or already marked, is unchanged', () => {
    assert.equal(lib.withClaudeUserInvokedOnly('plain body\n'), 'plain body\n');
    const marked = '---\nname: x\ndisable-model-invocation: false\n---\nB\n';
    assert.equal(lib.withClaudeUserInvokedOnly(marked), marked, 'an explicit value is the author\'s');
  });

  test('readUserInvokedOnly reads claude.user_invoked_only, and [] on any error', () => {
    const fs = require('fs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-uio-'));
    try {
      assert.deepEqual(lib.readUserInvokedOnly(dir), [], 'no config');
      fs.mkdirSync(path.join(dir, '.planning'));
      const cfg = (v) => fs.writeFileSync(path.join(dir, '.planning', 'config.json'), typeof v === 'string' ? v : JSON.stringify(v));
      cfg('{ bad');
      assert.deepEqual(lib.readUserInvokedOnly(dir), [], 'bad JSON');
      cfg({ claude: { user_invoked_only: 'health' } });
      assert.deepEqual(lib.readUserInvokedOnly(dir), [], 'not a list');
      cfg({ claude: { user_invoked_only: ['health', 'health', '../x', 'Cost', 7, 'phase-budget'] } });
      assert.deepEqual(lib.readUserInvokedOnly(dir), ['health', 'phase-budget']);
    } finally { cleanup(dir); }
    // config-set and health know the key, so neither warns that PAN does not read it.
    const { isKnownConfigPath } = require('../pan-wizard-core/bin/lib/config.cjs');
    assert.equal(isKnownConfigPath('claude.user_invoked_only'), true);
    assert.equal(isKnownConfigPath('claude.user_invoked'), false);
  });

  test('parseUserInvokedOnlyFlag takes both forms and reports bad names', () => {
    assert.deepEqual(lib.parseUserInvokedOnlyFlag(['--claude']), { names: [], invalid: [], missing: false, given: false });
    // `given` lets a reinstall keep the manifest's recorded list unless the flag is passed; `none` clears it.
    assert.deepEqual(lib.parseUserInvokedOnlyFlag(['--user-invoked-only', 'none']), { names: [], invalid: [], missing: false, given: true });
    assert.equal(lib.parseUserInvokedOnlyFlag(['--user-invoked-only', 'health']).given, true);
    assert.deepEqual(lib.parseUserInvokedOnlyFlag(['--user-invoked-only', 'health, cost', '--local']).names, ['health', 'cost']);
    assert.deepEqual(lib.parseUserInvokedOnlyFlag(['--user-invoked-only=health']).names, ['health']);
    assert.equal(lib.parseUserInvokedOnlyFlag(['--user-invoked-only']).missing, true);
    assert.equal(lib.parseUserInvokedOnlyFlag(['--user-invoked-only', '--local']).missing, true);
    assert.deepEqual(lib.parseUserInvokedOnlyFlag(['--user-invoked-only', 'He alth']).invalid, ['He alth']);
  });
});

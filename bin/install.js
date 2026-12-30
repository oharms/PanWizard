#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const crypto = require('crypto');

// Extracted pure functions (testable independently)
const lib = require('./install-lib.cjs');
const {
  colorNameToHex, claudeToOpencodeTools, claudeToGeminiTools, claudeToCopilotTools,
  getDirName, getConfigDirFromHome, expandTilde, toSingleLine, yamlQuote, buildHookCommand,
  extractFrontmatterAndBody, extractFrontmatterField,
  convertToolName, convertGeminiToolName, convertCopilotToolName,
  convertSlashCommandsToCodexSkillMentions, convertSlashCommandsToCopilotSkillMentions,
  convertClaudeToCodexMarkdown, convertClaudeToCopilotMarkdown,
  convertClaudeToOpencodeFrontmatter, convertClaudeToGeminiToml, convertClaudeToGeminiAgent,
  rewriteAskUserQuestionForCopilot, stripSubTags,
  getCodexSkillAdapterHeader, convertClaudeCommandToCodexSkill,
  convertClaudeCommandToUnifiedSkill,
  getCopilotSkillAdapterHeader, convertClaudeCommandToCopilotSkill, convertClaudeToCopilotAgent,
  processAttribution, parseJsonc,
  detectModelCapabilities, stripThinkingFrontmatter,
  geminiTransitionNotice,
  convertClaudeAgentToCodexToml, codexTrustNotice,
  buildCopilotHooksConfig,
} = lib;

// Colors
const cyan = '\x1b[36m';
const green = '\x1b[32m';
const yellow = '\x1b[33m';
const red = '\x1b[31m';
const dim = '\x1b[2m';
const reset = '\x1b[0m';

// Get version from package.json
const pkg = require('../package.json');

// Concrete model ids the E-9 capability advisory (see finishInstall) names to
// the user. Kept here so the next lineup move is an edit to this object rather
// than a hunt through printed strings — the printed recommendation has already
// had to be re-pointed as the lineup moved (docs/ECOSYSTEM-REVIEW-2026-06.md,
// "Stale capability detection"; B4.1, audit 2026-08). The advisory itself is
// phrased by capability, not by name; these are the "switch to this" examples
// that keep the advice actionable. Nothing in PAN gates on these values.
const RECOMMENDED_MODELS = {
  flagship: 'claude-fable-5-2',
  reasoningTier: 'claude-opus-5-6',
};

// Source repo root — prevent installing PAN into its own source directory
const PAN_SOURCE_ROOT = path.resolve(__dirname, '..');
// Windows paths are case-insensitive; normalize for comparison
const normPath = p => process.platform === 'win32' ? p.toLowerCase() : p;

/**
 * Render a path for console output: relative to cwd when it is inside the project,
 * absolute otherwise, always with forward slashes.
 *
 * Messages used to hardcode literals like '.codex/hooks.json'. That was only true
 * for a local install — a --global or --config-dir install writes elsewhere, so the
 * installer told users to inspect a file that did not exist while the real one sat
 * somewhere they were never shown.
 */
const displayPath = (p) => {
  const rel = path.relative(process.cwd(), p);
  const use = (rel && !rel.startsWith('..')) ? rel : p;
  return use.split(path.sep).join('/');
};

/**
 * True when `cwd` is the PAN source repo root OR any subdirectory of it — a
 * containment check, not an exact match, so `cd docs && node ../bin/install.js`
 * is also refused (a subdir install plants un-ignored .claude/AGENTS.md/etc.
 * because .gitignore's self-install patterns are root-anchored). Uses
 * fs.realpathSync on both sides so a symlink/junction into the repo can't bypass
 * the guard (path.resolve alone does not canonicalize). Mirrors the
 * memory-rebuild module's isInsideSourceRepo() helper.
 */
function isInsideSourceRepo(cwd) {
  const realOr = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const abs = normPath(realOr(cwd));
  const src = normPath(realOr(PAN_SOURCE_ROOT));
  return abs === src || abs.startsWith(src + path.sep) || abs.startsWith(src + '/');
}

// IMPROVEMENT-TODO P0 (v3.7.10): warning collector for non-fatal install
// failures. Replaces silent `catch {}` blocks in copy paths. Surfaced at end
// of install if non-empty. Required failures still throw / exit non-zero.
const INSTALL_WARNINGS = [];
function pushInstallWarning(stage, file, err) {
  INSTALL_WARNINGS.push({ stage, file, error: err && (err.message || String(err)) });
}

// Parse args
const args = process.argv.slice(2);
const hasGlobal = args.includes('--global') || args.includes('-g');
const hasLocal = args.includes('--local') || args.includes('-l');
const hasOpencode = args.includes('--opencode');
const hasClaude = args.includes('--claude');
const hasGemini = args.includes('--gemini');
const hasCodex = args.includes('--codex');
const hasCopilot = args.includes('--copilot');
const hasPi = args.includes('--pi') || args.includes('--oppi'); // oppi is Pi with one extension: the same install
const hasBoth = args.includes('--both'); // Legacy flag, keeps working
const hasAll = args.includes('--all');
const hasUninstall = args.includes('--uninstall') || args.includes('-u');

// A reader that closes early (`--json | head`) ends the output, not in a stack trace.
process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); throw e; });

if (args.includes('--version') || args.includes('-v')) {
  console.log(pkg.version);
  process.exit(0);
}
const unknownArgs = lib.unknownInstallerArgs(args, ['--global', '-g', '--local', '-l', '--opencode', '--claude', '--gemini',
  '--codex', '--copilot', '--pi', '--oppi', '--both', '--all', '--uninstall', '-u', '--help', '-h', '--force-statusline',
  '--unified-skills', '--dry-run', '--json', '--skip-warnings']);
if (unknownArgs.length > 0) {
  console.error(`  ${yellow}Unknown option: ${unknownArgs.join(', ')}. Nothing was installed or removed; --help lists the options.${reset}`);
  process.exit(1);
}

// Runtime selection - can be set by flags or interactive prompt
let selectedRuntimes = [];
if (hasAll) {
  selectedRuntimes = ['claude', 'opencode', 'gemini', 'codex', 'copilot', 'pi'];
} else if (hasBoth) {
  selectedRuntimes = ['claude', 'opencode'];
} else {
  if (hasOpencode) selectedRuntimes.push('opencode');
  if (hasClaude) selectedRuntimes.push('claude');
  if (hasGemini) selectedRuntimes.push('gemini');
  if (hasCodex) selectedRuntimes.push('codex');
  if (hasCopilot) selectedRuntimes.push('copilot');
  if (hasPi) selectedRuntimes.push('pi');
}

/**
 * Get the global config directory for OpenCode
 * OpenCode follows XDG Base Directory spec and uses ~/.config/opencode/
 * Priority: OPENCODE_CONFIG_DIR > dirname(OPENCODE_CONFIG) > XDG_CONFIG_HOME/opencode > ~/.config/opencode
 */
function getOpencodeGlobalDir() {
  // 1. Explicit OPENCODE_CONFIG_DIR env var
  if (process.env.OPENCODE_CONFIG_DIR) {
    return expandTilde(process.env.OPENCODE_CONFIG_DIR);
  }
  
  // 2. OPENCODE_CONFIG env var (use its directory)
  if (process.env.OPENCODE_CONFIG) {
    return path.dirname(expandTilde(process.env.OPENCODE_CONFIG));
  }
  
  // 3. XDG_CONFIG_HOME/opencode
  if (process.env.XDG_CONFIG_HOME) {
    return path.join(expandTilde(process.env.XDG_CONFIG_HOME), 'opencode');
  }
  
  // 4. Default: ~/.config/opencode (XDG default)
  return path.join(os.homedir(), '.config', 'opencode');
}

/**
 * Get the global config directory for a runtime
 * @param {string} runtime - 'claude', 'opencode', 'gemini', 'codex', 'copilot' or 'pi'
 * @param {string|null} explicitDir - Explicit directory from --config-dir flag
 */
/**
 * Codex skills root. Codex reads skills from the shared `.agents/skills/`
 * tree — repo scope `$REPO_ROOT/.agents/skills`, user scope `~/.agents/skills`.
 * `$CODEX_HOME/skills` is NOT a documented read location (verified against
 * developers.openai.com/codex/skills, 2026-06).
 */
function getCodexSkillsRoot(isGlobal) {
  return isGlobal
    ? path.join(os.homedir(), '.agents', 'skills')
    : path.join(process.cwd(), '.agents', 'skills');
}

function getGlobalDir(runtime, explicitDir = null) {
  if (runtime === 'opencode') {
    // For OpenCode, --config-dir overrides env vars
    if (explicitDir) {
      return expandTilde(explicitDir);
    }
    return getOpencodeGlobalDir();
  }
  
  if (runtime === 'gemini') {
    // Gemini: --config-dir > GEMINI_CONFIG_DIR > ~/.gemini
    if (explicitDir) {
      return expandTilde(explicitDir);
    }
    if (process.env.GEMINI_CONFIG_DIR) {
      return expandTilde(process.env.GEMINI_CONFIG_DIR);
    }
    return path.join(os.homedir(), '.gemini');
  }

  if (runtime === 'codex') {
    // Codex: --config-dir > CODEX_HOME > ~/.codex
    if (explicitDir) {
      return expandTilde(explicitDir);
    }
    if (process.env.CODEX_HOME) {
      return expandTilde(process.env.CODEX_HOME);
    }
    return path.join(os.homedir(), '.codex');
  }

  if (runtime === 'copilot') {
    // Copilot CLI: --config-dir > COPILOT_CONFIG_DIR > ~/.copilot
    if (explicitDir) {
      return expandTilde(explicitDir);
    }
    if (process.env.COPILOT_CONFIG_DIR) {
      return expandTilde(process.env.COPILOT_CONFIG_DIR);
    }
    return path.join(os.homedir(), '.copilot');
  }

  if (runtime === 'pi') {
    // Pi: --config-dir > PI_CODING_AGENT_DIR > ~/.pi/agent
    if (explicitDir) {
      return expandTilde(explicitDir);
    }
    if (process.env.PI_CODING_AGENT_DIR) {
      return expandTilde(process.env.PI_CODING_AGENT_DIR);
    }
    return path.join(os.homedir(), '.pi', 'agent');
  }

  // Claude Code: --config-dir > CLAUDE_CONFIG_DIR > ~/.claude
  if (explicitDir) {
    return expandTilde(explicitDir);
  }
  if (process.env.CLAUDE_CONFIG_DIR) {
    return expandTilde(process.env.CLAUDE_CONFIG_DIR);
  }
  return path.join(os.homedir(), '.claude');
}

const banner = '\n' +
  cyan + '  ██████╗  █████╗ ███╗   ██╗\n' +
  '  ██╔══██╗██╔══██╗████╗  ██║\n' +
  '  ██████╔╝███████║██╔██╗ ██║\n' +
  '  ██╔═══╝ ██╔══██║██║╚██╗██║\n' +
  '  ██║     ██║  ██║██║ ╚████║\n' +
  '  ╚═╝     ╚═╝  ╚═╝╚═╝  ╚═══╝' + reset + '\n' +
  '\n' +
  '  PAN Wizard ' + dim + 'v' + pkg.version + reset + '\n' +
  '  A lightweight workflow automation and context engineering\n' +
  '  system for Claude Code, OpenCode, Gemini, Codex, Copilot CLI, and Pi.\n';

// Parse --config-dir argument
function parseConfigDirArg() {
  const configDirIndex = args.findIndex(arg => arg === '--config-dir' || arg === '-c');
  if (configDirIndex !== -1) {
    const nextArg = args[configDirIndex + 1];
    // Error if --config-dir is provided without a value or next arg is another flag
    if (!nextArg || nextArg.startsWith('-')) {
      console.error(`  ${yellow}--config-dir requires a path argument${reset}`);
      process.exit(1);
    }
    return nextArg;
  }
  // Also handle --config-dir=value format
  const configDirArg = args.find(arg => arg.startsWith('--config-dir=') || arg.startsWith('-c='));
  if (configDirArg) {
    const value = configDirArg.slice(configDirArg.indexOf('=') + 1);
    if (!value) {
      console.error(`  ${yellow}--config-dir requires a non-empty path${reset}`);
      process.exit(1);
    }
    return value;
  }
  return null;
}
const explicitConfigDir = parseConfigDirArg();
const hasHelp = args.includes('--help') || args.includes('-h');
const forceStatusline = args.includes('--force-statusline');
// ADR-0028 Phase 1 (opt-in): compile commands once into the shared
// .agents/skills/ tree for every runtime instead of per-runtime command trees.
const unifiedSkills = args.includes('--unified-skills');
// DD-12: Claude commands kept user-invoked only (`--user-invoked-only health,ship`).
const userInvokedOnlyFlag = lib.parseUserInvokedOnlyFlag(args, '--user-invoked-only');
if (userInvokedOnlyFlag.missing || userInvokedOnlyFlag.invalid.length > 0) {
  console.error(`  ${yellow}--user-invoked-only takes a comma-separated list of command names (a-z, 0-9, -)${userInvokedOnlyFlag.invalid.length ? `; not a name: ${userInvokedOnlyFlag.invalid.join(', ')}` : ''}${reset}`);
  process.exit(1);
}
/** The names install() marks for the runtime it is installing (set per install). */
let claudeUserInvokedOnly = new Set();
// The names that came from the flag (this run's, or the manifest's from an earlier run).
let claudeUserInvokedOnlyFlagNames = [];

/** The `--user-invoked-only` names an earlier install recorded in its manifest, or []. */
function recordedUserInvokedOnly(dir) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'pan-file-manifest.json'), 'utf8'));
    return Array.isArray(m.user_invoked_only) ? m.user_invoked_only.filter((n) => typeof n === 'string' && /^[a-z0-9-]+$/.test(n)) : [];
  } catch { return []; }
}

if (!(args.includes('--dry-run') && args.includes('--json'))) console.log(banner);

// Show help if requested
if (hasHelp) {
  console.log(`  ${yellow}Usage:${reset} npx pan-wizard [options]\n\n  ${yellow}Options:${reset}\n    ${cyan}-l, --local${reset}               Install locally to current directory (default)\n    ${cyan}-g, --global${reset}              Install globally to config directory\n    ${cyan}--claude${reset}                  Install for Claude Code only\n    ${cyan}--opencode${reset}                Install for OpenCode only\n    ${cyan}--gemini${reset}                  Install for Gemini only\n    ${cyan}--codex${reset}                   Install for Codex only\n    ${cyan}--copilot${reset}                 Install for GitHub Copilot CLI only\n    ${cyan}--pi${reset}                      Install for Pi only, oppi included (--oppi means the same)\n    ${cyan}--all${reset}                     Install for all runtimes\n    ${cyan}-u, --uninstall${reset}           Uninstall PAN (remove all PAN files)\n    ${cyan}-c, --config-dir <path>${reset}   Specify custom config directory\n    ${cyan}-h, --help${reset}                Show this help message\n    ${cyan}-v, --version${reset}             Print the version\n    ${cyan}--force-statusline${reset}        Replace existing statusline config\n    ${cyan}--skip-warnings${reset}           Leave out the closing advice about models, Gemini CLI, and Codex and Pi trust\n    ${cyan}--both${reset}                    Legacy: install for Claude Code and OpenCode\n    ${cyan}--unified-skills${reset}          Install commands as one shared .agents/skills/ tree, mirrored to .claude/skills/ for Claude Code (ADR-0028 alpha)\n    ${cyan}--user-invoked-only <a,b>${reset} Keep these Claude commands user-invoked only (the model cannot start them); remembered for updates, "none" clears. A local install also reads .planning/config.json claude.user_invoked_only\n    ${cyan}--dry-run${reset}                 List the files a local install or uninstall would add, change or delete, and write nothing (add --json for JSON)\n\n  ${yellow}Examples:${reset}\n    ${dim}# Interactive install (prompts for runtime; installs project-level)${reset}\n    npx pan-wizard\n\n    ${dim}# Install for Claude Code in current project (default, --local implied)${reset}\n    npx pan-wizard --claude\n\n    ${dim}# Install for all runtimes in current project${reset}\n    npx pan-wizard --all --local\n\n    ${dim}# Install globally (available in all projects)${reset}\n    npx pan-wizard --claude --global\n\n    ${dim}# Install for Gemini globally${reset}\n    npx pan-wizard --gemini --global\n\n    ${dim}# Install to custom config directory${reset}\n    npx pan-wizard --codex --global --config-dir ~/.codex-work\n\n    ${dim}# Uninstall PAN from Codex globally${reset}\n    npx pan-wizard --codex --global --uninstall\n\n  ${yellow}Notes:${reset}\n    By default, PAN installs into the current project directory only.\n    Use --global to install system-wide (writes to ~/.claude, ~/.gemini, etc.).\n    The --config-dir option takes priority over the tool's own variable: CLAUDE_CONFIG_DIR, OPENCODE_CONFIG_DIR,\n    GEMINI_CONFIG_DIR, CODEX_HOME, COPILOT_CONFIG_DIR or PI_CODING_AGENT_DIR.\n`);
  process.exit(0);
}

/**
 * Read and parse settings.json.
 *
 * Returns `{}` when there is nothing to preserve — the file is absent or empty.
 * Returns `null` when the file EXISTS but cannot be used: unreadable, not valid
 * JSON, or valid JSON of the wrong shape (an array, a string, `null`). Callers
 * MUST treat `null` as "leave this file alone" — see settingsUnusable().
 *
 * Why the distinction is load-bearing: every caller merges PAN's keys into the
 * object this returns and writes the result back. While parse failure also
 * returned `{}`, an unparseable settings.json — a `//` comment is the common
 * case, since people write them even though the format is strict JSON — came
 * back as empty and was overwritten with PAN's keys alone. The user's model
 * choice, permissions and auth settings were destroyed with no warning, no
 * backup, and exit 0. Returning `null` makes that outcome unreachable: a caller
 * that forgets to check throws instead of silently discarding user data.
 *
 * Comments are deliberately NOT tolerated via parseJsonc here. Parsing JSONC
 * and writing strict JSON back would drop the comments — a quieter version of
 * the same data loss. Warn and skip instead, exactly as configureOpencodePermissions
 * already does for opencode.json.
 */
function readSettings(settingsPath) {
  if (!fs.existsSync(settingsPath)) return {};
  let content;
  try {
    content = fs.readFileSync(settingsPath, 'utf8');
  } catch {
    return null; // exists but unreadable (locked, permissions) — do not touch
  }
  if (content.trim() === '') return {}; // empty file: nothing to preserve
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  // Valid JSON of the wrong shape is still unusable: merging PAN's keys into an
  // array or a primitive and writing it back would corrupt the file.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

/**
 * Report an unusable settings file and tell the user we left it alone.
 * Returns true when the caller must skip (i.e. readSettings returned null),
 * so call sites read: `if (settingsUnusable(settings, p, 'hook config')) return;`
 */
function settingsUnusable(settings, settingsPath, whatWasSkipped) {
  if (settings !== null) return false;
  const name = path.basename(settingsPath);
  console.log(`  ${yellow}⚠${reset} Could not parse ${name} - skipping ${whatWasSkipped}`);
  console.log(`    ${dim}${settingsPath}${reset}`);
  console.log(`    ${dim}Your file was NOT modified. Fix the syntax (strict JSON — no comments or trailing commas) and re-run.${reset}`);
  return true;
}

/**
 * Write settings.json with proper formatting
 */
function writeSettings(settingsPath, settings) {
  try {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  } catch (e) {
    console.error(`  ${yellow}⚠${reset} Failed to write settings: ${e.message}`);
  }
}

// Cache for attribution settings (populated once per runtime during install)
const attributionCache = new Map();

/**
 * Get commit attribution setting for a runtime
 * @param {string} runtime - 'claude', 'opencode', 'gemini', 'codex', 'copilot' or 'pi'
 * @returns {null|undefined|string} null = remove, undefined = keep default, string = custom
 */
function getCommitAttribution(runtime) {
  // Return cached value if available
  if (attributionCache.has(runtime)) {
    return attributionCache.get(runtime);
  }

  let result;

  if (runtime === 'opencode') {
    const config = readSettings(path.join(getGlobalDir('opencode', null), 'opencode.json')) || {}; // unusable file = no info (read-only probe)
    result = config.disable_ai_attribution === true ? null : undefined;
  } else if (runtime === 'gemini') {
    // Gemini: check gemini settings.json for attribution config
    const settings = readSettings(path.join(getGlobalDir('gemini', explicitConfigDir), 'settings.json')) || {}; // unusable file = no info (read-only probe)
    if (!settings.attribution || settings.attribution.commit === undefined) {
      result = undefined;
    } else if (settings.attribution.commit === '') {
      result = null;
    } else {
      result = settings.attribution.commit;
    }
  } else if (runtime === 'claude') {
    // Claude Code: `attribution: false`, `attribution.commit` and the deprecated
    // `includeCoAuthoredBy`, resolved in the documented order (install-lib).
    const settings = readSettings(path.join(getGlobalDir('claude', explicitConfigDir), 'settings.json')) || {}; // unusable file = no info (read-only probe)
    result = lib.commitAttributionFromSettings(settings);
  } else if (runtime === 'copilot') {
    // Copilot CLI: user settings live in settings.json only. config.json is the CLI's
    // internal state, and Copilot 1.0.93 ignores user settings there (R48), so a
    // stale `attribution` left in it must not decide PAN's attribution.
    const copilotDir = getGlobalDir('copilot', explicitConfigDir);
    const config = readSettings(path.join(copilotDir, 'settings.json')) || {}; // unusable file = no info (read-only probe)
    if (!config.attribution || config.attribution.commit === undefined) {
      result = undefined;
    } else if (config.attribution.commit === '') {
      result = null;
    } else {
      result = config.attribution.commit;
    }
  } else {
    // Codex currently has no attribution setting equivalent
    result = undefined;
  }

  // Cache and return
  attributionCache.set(runtime, result);
  return result;
}

// processAttribution, parseJsonc, and all pure converter functions
// are provided by install-lib.cjs (see require at top of file).

/**
 * Copy commands to a flat structure for OpenCode
 * OpenCode expects: commands/pan-help.md (invoked as /pan-help)
 * Source structure: commands/pan/help.md
 *
 * @param {string} srcDir - Source directory (e.g., commands/pan/)
 * @param {string} destDir - Destination directory (e.g., commands/)
 * @param {string} prefix - Prefix for filenames (e.g., 'pan')
 * @param {string} pathPrefix - Path prefix for file references
 * @param {string} runtime - Target runtime ('opencode', or 'pi' for its prompts/ directory)
 */
function copyFlattenedCommands(srcDir, destDir, prefix, pathPrefix, runtime) {
  if (!fs.existsSync(srcDir)) {
    return;
  }
  
  // Remove old pan-*.md files before copying new ones
  if (fs.existsSync(destDir)) {
    for (const file of fs.readdirSync(destDir)) {
      if (file.startsWith(`${prefix}-`) && file.endsWith('.md')) {
        try { fs.unlinkSync(path.join(destDir, file)); } catch (err) { pushInstallWarning('staleCleanup', file, err); }
      }
    }
  } else {
    try { fs.mkdirSync(destDir, { recursive: true }); } catch (err) { pushInstallWarning('mkdir', destDir, err); }
  }
  
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    
    if (entry.isDirectory()) {
      // Recurse into subdirectories, adding to prefix
      // e.g., commands/pan/debug/start.md -> command/pan-debug-start.md
      copyFlattenedCommands(srcPath, destDir, `${prefix}-${entry.name}`, pathPrefix, runtime);
    } else if (entry.name.endsWith('.md')) {
      // Flatten: help.md -> pan-help.md
      const baseName = entry.name.replace('.md', '');
      const destName = `${prefix}-${baseName}.md`;
      const destPath = path.join(destDir, destName);

      let content = fs.readFileSync(srcPath, 'utf8');
      const globalClaudeRegex = /~\/\.claude\//g;
      const localClaudeRegex = /\.\/\.claude\//g;
      const opencodeDirRegex = /~\/\.opencode\//g;
      content = content.replace(globalClaudeRegex, pathPrefix);
      content = content.replace(localClaudeRegex, `./${getDirName(runtime)}/`);
      content = content.replace(opencodeDirRegex, pathPrefix);
      // As in copyWithPathReplacement: no `pan-tools` bin is on PATH.
      content = content.replace(/\bpan-tools\b(?=\s+[a-z])/g, `node ${pathPrefix}pan-wizard-core/bin/pan-tools.cjs`);
      content = processAttribution(content, getCommitAttribution(runtime));
      content = runtime === 'pi' ? lib.convertClaudeCommandToPiPrompt(content) : convertClaudeToOpencodeFrontmatter(content);

      fs.writeFileSync(destPath, content);
    }
  }
}

function listCodexSkillNames(skillsDir, prefix = 'pan-') {
  if (!fs.existsSync(skillsDir)) return [];
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  return entries
    .filter(entry => entry.isDirectory() && entry.name.startsWith(prefix))
    .filter(entry => fs.existsSync(path.join(skillsDir, entry.name, 'SKILL.md')))
    .map(entry => entry.name)
    .sort();
}

function copyCommandsAsCodexSkills(srcDir, skillsDir, prefix, pathPrefix, runtime) {
  if (!fs.existsSync(srcDir)) {
    return;
  }

  try { fs.mkdirSync(skillsDir, { recursive: true }); } catch (err) { pushInstallWarning('mkdir', skillsDir, err); }

  // Remove previous PAN Codex skills to avoid stale command skills.
  const existing = fs.readdirSync(skillsDir, { withFileTypes: true });
  for (const entry of existing) {
    if (entry.isDirectory() && entry.name.startsWith(`${prefix}-`)) {
      try { fs.rmSync(path.join(skillsDir, entry.name), { recursive: true }); } catch (err) { pushInstallWarning('staleCleanup', entry.name, err); }
    }
  }

  function recurse(currentSrcDir, currentPrefix) {
    const entries = fs.readdirSync(currentSrcDir, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(currentSrcDir, entry.name);
      if (entry.isDirectory()) {
        recurse(srcPath, `${currentPrefix}-${entry.name}`);
        continue;
      }

      if (!entry.name.endsWith('.md')) {
        continue;
      }

      const baseName = entry.name.replace('.md', '');
      const skillName = `${currentPrefix}-${baseName}`;
      const skillDir = path.join(skillsDir, skillName);
      fs.mkdirSync(skillDir, { recursive: true });

      let content = fs.readFileSync(srcPath, 'utf8');
      const globalClaudeRegex = /~\/\.claude\//g;
      const localClaudeRegex = /\.\/\.claude\//g;
      const codexDirRegex = /~\/\.codex\//g;
      content = content.replace(globalClaudeRegex, pathPrefix);
      content = content.replace(localClaudeRegex, `./${getDirName(runtime)}/`);
      content = content.replace(codexDirRegex, pathPrefix);
      content = lib.rewriteAgentFileRefs(content, runtime, pathPrefix);
      // Codex executes commands literally; no `pan-tools` bin on PATH.
      const panToolsPath = `${pathPrefix}pan-wizard-core/bin/pan-tools.cjs`;
      content = content.replace(/\bpan-tools\b(?=\s+[a-z])/g, `node ${panToolsPath}`);
      content = processAttribution(content, getCommitAttribution(runtime));
      content = convertClaudeCommandToCodexSkill(content, skillName);

      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content);
    }
  }

  recurse(srcDir, prefix);
}

/**
 * Copy PAN commands as runtime-neutral unified skills (ADR-0028 Phase 1).
 * Same tree layout as the Codex path (.agents/skills/pan-{name}/SKILL.md) but
 * the content carries the runtime-neutral adapter so every runtime can consume it.
 * Core references resolve against the shared .agents/pan-wizard-core/ copy
 * (Phase 2), so the compiled skills are identical regardless of which runtime
 * installed them — only the rare agent-file references stay runtime-local.
 */
function copyCommandsAsUnifiedSkills(srcDir, skillsDir, prefix, pathPrefix, corePrefix, runtime) {
  if (!fs.existsSync(srcDir)) {
    return;
  }

  try { fs.mkdirSync(skillsDir, { recursive: true }); } catch (err) { pushInstallWarning('mkdir', skillsDir, err); }

  // Remove previous PAN skills to avoid stale command skills.
  const existing = fs.readdirSync(skillsDir, { withFileTypes: true });
  for (const entry of existing) {
    if (entry.isDirectory() && entry.name.startsWith(`${prefix}-`)) {
      try { fs.rmSync(path.join(skillsDir, entry.name), { recursive: true }); } catch (err) { pushInstallWarning('staleCleanup', entry.name, err); }
    }
  }

  function recurse(currentSrcDir, currentPrefix) {
    const entries = fs.readdirSync(currentSrcDir, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(currentSrcDir, entry.name);
      if (entry.isDirectory()) {
        recurse(srcPath, `${currentPrefix}-${entry.name}`);
        continue;
      }

      if (!entry.name.endsWith('.md')) {
        continue;
      }

      const baseName = entry.name.replace('.md', '');
      const skillName = `${currentPrefix}-${baseName}`;
      const skillDir = path.join(skillsDir, skillName);
      fs.mkdirSync(skillDir, { recursive: true });

      let content = fs.readFileSync(srcPath, 'utf8');
      // The path rewrite lives in install-lib (rewriteUnifiedSkillCommandContent)
      // because the Agent Plugins bundle builder runs the SAME function — one
      // converter, several call sites, never a second copy (ADR-0028, ADR-0045).
      content = lib.rewriteUnifiedSkillCommandContent(content, {
        corePrefix,
        pathPrefix,
        projectDirPrefix: `./${getDirName(runtime)}/`,
        attribution: getCommitAttribution(runtime),
      });
      content = convertClaudeCommandToUnifiedSkill(content, skillName);

      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content);
    }
  }

  recurse(srcDir, prefix);
}

/**
 * Remove a runtime's proprietary command surface after a --unified-skills
 * install so commands don't resolve twice (ADR-0028 Phase 1 sweep).
 */
function sweepProprietaryCommandSurfaces(targetDir, runtime) {
  if (runtime === 'opencode' || runtime === 'pi') {
    for (const dirName of runtime === 'pi' ? ['prompts'] : ['commands', 'command']) {
      const commandDir = path.join(targetDir, dirName);
      try {
        for (const file of fs.readdirSync(commandDir)) {
          if (file.startsWith('pan-') && file.endsWith('.md')) {
            try { fs.unlinkSync(path.join(commandDir, file)); } catch {}
          }
        }
      } catch { /* dir absent — nothing to sweep */ }
    }
  } else if (runtime === 'copilot') {
    const skillsDir = path.join(targetDir, 'skills');
    try {
      for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('pan-')) {
          try { fs.rmSync(path.join(skillsDir, entry.name), { recursive: true }); } catch {}
        }
      }
    } catch { /* dir absent — nothing to sweep */ }
  } else if (runtime === 'codex') {
    // Legacy .codex/skills location (dead read path; swept on upgrade anyway)
    const legacySkillsDir = path.join(targetDir, 'skills');
    try {
      for (const entry of fs.readdirSync(legacySkillsDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('pan-')) {
          try { fs.rmSync(path.join(legacySkillsDir, entry.name), { recursive: true }); } catch {}
        }
      }
    } catch { /* dir absent — nothing to sweep */ }
  } else {
    // Claude Code & Gemini: nested commands/pan tree (+ legacy Claude skill shims)
    try { fs.rmSync(path.join(targetDir, 'commands', 'pan'), { recursive: true }); } catch {}
    if (runtime === 'claude') sweepClaudePanSkills(targetDir, { pruneEmpty: false });
  }
}

/**
 * Remove every PAN-owned entry from a Claude Code `skills/` directory: the flat
 * `pan-*.md` shims v2.10.0 (E-5) wrote, and the `pan-*` SKILL.md directories a
 * --unified-skills install mirrors there. The `pan-` prefix is PAN's namespace
 * here exactly as it is in the Codex and Copilot skill sweeps. Non-PAN skills are
 * never touched, and the directory itself is removed only when PAN's entries were
 * all it held. Returns the number of entries removed.
 */
function sweepClaudePanSkills(targetDir, { pruneEmpty = true } = {}) {
  const skillsDir = path.join(targetDir, 'skills');
  let entries;
  try { entries = fs.readdirSync(skillsDir, { withFileTypes: true }); } catch { return 0; }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.name.startsWith('pan-')) continue;
    const entryPath = path.join(skillsDir, entry.name);
    try {
      if (entry.isDirectory()) {
        fs.rmSync(entryPath, { recursive: true });
        removed++;
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        fs.unlinkSync(entryPath);
        removed++;
      }
    } catch (err) { pushInstallWarning('staleCleanup', `skills/${entry.name}`, err); }
  }
  if (pruneEmpty) {
    try { if (fs.readdirSync(skillsDir).length === 0) fs.rmdirSync(skillsDir); } catch { /* keep it */ }
  }
  return removed;
}

/**
 * Claude Code does not read the shared `.agents/skills/` tree: its skills
 * documentation lists `.claude/skills/<name>/SKILL.md` (personal, project, nested,
 * managed, --add-dir), plugin skills, synced skills and legacy `.claude/commands/`
 * files — and no `.agents/` location. Every other target runtime lists the shared
 * tree. So a --unified-skills install for Claude copies each compiled skill into
 * the runtime's own `skills/`, byte-identical to the shared copy: one compiler, two
 * placements (ADR-0028), and the tree's content still does not depend on which
 * runtime installed it. Returns the number of skills copied.
 */
function mirrorUnifiedSkillsForClaude(sharedSkillsDir, targetDir, prefix) {
  sweepClaudePanSkills(targetDir, { pruneEmpty: false });
  const claudeSkillsDir = path.join(targetDir, 'skills');
  let copied = 0;
  for (const name of listCodexSkillNames(sharedSkillsDir, `${prefix}-`)) {
    const srcDir = path.join(sharedSkillsDir, name);
    const destDir = path.join(claudeSkillsDir, name);
    try {
      fs.mkdirSync(destDir, { recursive: true });
      for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        // A skill the project keeps user-invoked only (DD-12) is marked in the Claude
        // copy; the shared tree keeps the plain file.
        if (entry.name === 'SKILL.md' && claudeUserInvokedOnly.has(name.slice(prefix.length + 1))) {
          fs.writeFileSync(path.join(destDir, entry.name), lib.withClaudeUserInvokedOnly(fs.readFileSync(path.join(srcDir, entry.name), 'utf8')));
        } else {
          fs.copyFileSync(path.join(srcDir, entry.name), path.join(destDir, entry.name));
        }
      }
      copied++;
    } catch (err) { pushInstallWarning('claudeSkillMirror', `skills/${name}`, err); }
  }
  return copied;
}

/**
 * Copy pan-wizard-core into the shared .agents/ root for unified installs
 * (ADR-0028 Phase 2). Core-internal references resolve against the shared
 * prefix, so the copy is runtime-neutral and rewrites across runtimes are
 * idempotent; the few non-core references (agent files, cache paths) resolve
 * against the installing runtime. Skill mentions are normalized to the
 * neutral /pan-{name} form to match the unified SKILL.md content.
 */
function copySharedCore(srcDir, destDir, corePrefix, runtimePathPrefix, runtime) {
  try {
    if (fs.existsSync(destDir)) {
      fs.rmSync(destDir, { recursive: true });
    }
    fs.mkdirSync(destDir, { recursive: true });
  } catch (err) {
    throw new Error(`copySharedCore: cannot prepare ${destDir}: ${err.message}`);
  }

  const dirName = getDirName(runtime);

  (function recurse(currentSrc, currentDest) {
    for (const entry of fs.readdirSync(currentSrc, { withFileTypes: true })) {
      const srcPath = path.join(currentSrc, entry.name);
      const destPath = path.join(currentDest, entry.name);

      if (entry.isDirectory()) {
        try { fs.mkdirSync(destPath, { recursive: true }); } catch (err) { pushInstallWarning('copySharedCore(mkdir)', destPath, err); }
        recurse(srcPath, destPath);
      } else if (entry.name.endsWith('.md')) {
        try {
          // Shared with the Agent Plugins bundle builder (install-lib) — see
          // rewriteSharedCoreMarkdown for the rewrite order and rationale.
          // The shared core is read by every runtime of the project, and each runtime's
          // install rewrites it again: a runtime's own prefix here made the last
          // installer's paths win for all of them (`./.github/settings.json` for Claude).
          // Residual config-dir paths become the runtime-neutral tokens the Agent
          // Plugins bundle already uses; the unified skill header defines them.
          const content = lib.rewriteSharedCoreMarkdown(fs.readFileSync(srcPath, 'utf8'), {
            corePrefix,
            pathPrefix: `${lib.AGENT_PLUGIN_RUNTIME_HOME_TOKEN}/`,
            projectDirPrefix: `${lib.AGENT_PLUGIN_RUNTIME_DIR_TOKEN}/`,
            attribution: undefined,
          });
          fs.writeFileSync(destPath, content);
        } catch (err) {
          pushInstallWarning('copySharedCore(md)', destPath, err);
        }
      } else {
        try {
          fs.copyFileSync(srcPath, destPath);
        } catch (err) {
          pushInstallWarning('copySharedCore(copy)', destPath, err);
        }
      }
    }
  })(srcDir, destDir);

  // learnings/internal is source-only — strip it like the per-runtime copy does
  try {
    fs.rmSync(path.join(destDir, 'learnings', 'internal'), { recursive: true, force: true });
  } catch (err) {
    if (err.code !== 'ENOENT') pushInstallWarning('stripInternalLearnings', 'learnings/internal', err);
  }
  stripInternalFromLearningsIndex(path.join(destDir, 'learnings', 'index.json'));
}

/**
 * Drop internal-scoped topics from an installed learnings/index.json and recompute
 * its totals.
 *
 * Deleting learnings/internal/ from disk is only half the strip: the index still
 * listed those topics, so every install shipped file paths that do not exist —
 * dangling references for any consumer that resolves them — along with the internal
 * topic names, their pattern ids, and totals counting content the package
 * deliberately withholds. Each topic entry carries its own size_bytes and
 * size_tokens_est, so the totals are recomputed exactly rather than estimated.
 *
 * Best-effort by design: a malformed or absent index is not worth failing an install
 * over, and the strip of the files themselves has already happened.
 *
 * @param {string} indexPath - Path to the installed learnings/index.json
 */
function stripInternalFromLearningsIndex(indexPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') pushInstallWarning('stripInternalLearnings', 'learnings/index.json', err);
    return;
  }
  // The transform is pure and shared with the bundle builders (install-lib):
  // null means "not an index" or "nothing internal to drop" — both no-ops here.
  const stripped = lib.stripInternalLearningsTopics(parsed);
  if (!stripped) return;

  try {
    fs.writeFileSync(indexPath, JSON.stringify(stripped, null, 2) + '\n');
  } catch (err) {
    pushInstallWarning('stripInternalLearnings', 'learnings/index.json', err);
  }
}

/**
 * Copy PAN commands as Copilot CLI skills.
 * Creates skills/pan-{name}/SKILL.md directory structure.
 * Similar to copyCommandsAsCodexSkills but uses Copilot CLI converters.
 */
function copyCommandsAsCopilotSkills(srcDir, skillsDir, prefix, pathPrefix, runtime) {
  if (!fs.existsSync(srcDir)) {
    return;
  }

  try { fs.mkdirSync(skillsDir, { recursive: true }); } catch (err) { pushInstallWarning('mkdir', skillsDir, err); }

  // Remove previous PAN Copilot skills to avoid stale command skills
  const existing = fs.readdirSync(skillsDir, { withFileTypes: true });
  for (const entry of existing) {
    if (entry.isDirectory() && entry.name.startsWith(`${prefix}-`)) {
      try { fs.rmSync(path.join(skillsDir, entry.name), { recursive: true }); } catch (err) { pushInstallWarning('staleCleanup', entry.name, err); }
    }
  }

  function recurse(currentSrcDir, currentPrefix) {
    const entries = fs.readdirSync(currentSrcDir, { withFileTypes: true });

    for (const entry of entries) {
      const srcPath = path.join(currentSrcDir, entry.name);
      if (entry.isDirectory()) {
        recurse(srcPath, `${currentPrefix}-${entry.name}`);
        continue;
      }

      if (!entry.name.endsWith('.md')) {
        continue;
      }

      const baseName = entry.name.replace('.md', '');
      const skillName = `${currentPrefix}-${baseName}`;
      const skillDir = path.join(skillsDir, skillName);
      fs.mkdirSync(skillDir, { recursive: true });

      let content = fs.readFileSync(srcPath, 'utf8');
      const globalClaudeRegex = /~\/\.claude\//g;
      const localClaudeRegex = /\.\/\.claude\//g;
      content = content.replace(globalClaudeRegex, pathPrefix);
      content = content.replace(localClaudeRegex, `./${getDirName(runtime)}/`);
      content = lib.rewriteAgentFileRefs(content, runtime, pathPrefix);
      // Copilot CLI executes commands literally; there's no `pan-tools` bin on PATH.
      // Replace bare `pan-tools` invocations with the explicit node + .cjs path.
      const panToolsPath = `${pathPrefix}pan-wizard-core/bin/pan-tools.cjs`;
      content = content.replace(/\bpan-tools\b(?=\s+[a-z])/g, `node ${panToolsPath}`);
      content = processAttribution(content, getCommitAttribution(runtime));
      content = convertClaudeCommandToCopilotSkill(content, skillName);

      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content);
    }
  }

  recurse(srcDir, prefix);
}

/**
 * Recursively copy directory, replacing paths in .md files
 * Deletes existing destDir first to remove orphaned files from previous versions
 * @param {string} srcDir - Source directory
 * @param {string} destDir - Destination directory
 * @param {string} pathPrefix - Path prefix for file references
 * @param {string} runtime - Target runtime ('claude', 'opencode', 'gemini', 'codex', 'copilot', 'pi')
 */
/**
 * The command source every runtime installs from: commands/pan/ plus an alias command
 * for each renamed command (COMMAND_ALIASES, program L7), so an old name keeps working
 * on all six runtimes. The aliases are generated into a staging copy in the OS temp
 * directory, removed when the installer exits; with no aliases it is commands/pan/.
 */
let stagedCommandSource = null;
function stageCommandSource(src) {
  const panSrc = path.join(src, 'commands', 'pan');
  if (stagedCommandSource && stagedCommandSource.src === src) return stagedCommandSource.dir;
  let aliases = {};
  try { aliases = require(path.join(src, 'pan-wizard-core', 'bin', 'lib', 'constants.cjs')).COMMAND_ALIASES || {}; } catch {}
  if (Object.keys(aliases).length === 0) return panSrc;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-commands-'));
  for (const f of fs.readdirSync(panSrc)) {
    if (f.endsWith('.md')) fs.copyFileSync(path.join(panSrc, f), path.join(dir, f));
  }
  for (const [oldName, alias] of Object.entries(aliases)) {
    const target = path.join(panSrc, `${alias.to}.md`);
    if (!fs.existsSync(target) || fs.existsSync(path.join(panSrc, `${oldName}.md`))) continue;
    fs.writeFileSync(path.join(dir, `${oldName}.md`), lib.renderCommandAlias(fs.readFileSync(target, 'utf8'), oldName, alias));
  }
  stagedCommandSource = { src, dir };
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

function copyWithPathReplacement(srcDir, destDir, pathPrefix, runtime, isCommand = false) {
  const isOpencode = runtime === 'opencode';
  const isCodex = runtime === 'codex';
  const dirName = getDirName(runtime);

  // Clean install: remove existing destination to prevent orphaned files.
  // mkdirSync failure is FATAL — without destDir, every subsequent file write
  // would fail too. We throw instead of silent-swallowing.
  try {
    if (fs.existsSync(destDir)) {
      fs.rmSync(destDir, { recursive: true });
    }
    fs.mkdirSync(destDir, { recursive: true });
  } catch (err) {
    throw new Error(`copyWithPathReplacement: cannot prepare ${destDir}: ${err.message}`);
  }

  const entries = fs.readdirSync(srcDir, { withFileTypes: true });

  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);

    if (entry.isDirectory()) {
      copyWithPathReplacement(srcPath, destPath, pathPrefix, runtime, isCommand);
    } else if (entry.name.endsWith('.md')) {
      try {
        // Replace ~/.claude/ and ./.claude/ with runtime-appropriate paths
        let content = fs.readFileSync(srcPath, 'utf8');
        const globalClaudeRegex = /~\/\.claude\//g;
        const localClaudeRegex = /\.\/\.claude\//g;
        content = content.replace(globalClaudeRegex, pathPrefix);
        content = content.replace(localClaudeRegex, `./${dirName}/`);
        // No runtime puts a `pan-tools` bin on PATH: invoke it via node, as the Codex
        // and Copilot converters already did. A bare `pan-tools <verb>` in an installed
        // Claude, Gemini or OpenCode command or workflow was a call that could not run.
        content = content.replace(/\bpan-tools\b(?=\s+[a-z])/g, `node ${pathPrefix}pan-wizard-core/bin/pan-tools.cjs`);
        content = lib.rewriteAgentFileRefs(content, runtime, pathPrefix);
        content = processAttribution(content, getCommitAttribution(runtime));

        // Convert frontmatter for opencode compatibility
        if (isOpencode) {
          content = convertClaudeToOpencodeFrontmatter(content);
          fs.writeFileSync(destPath, content);
        } else if (runtime === 'gemini') {
          if (isCommand) {
            // Convert to TOML for Gemini (strip <sub> tags — terminals can't render subscript)
            content = stripSubTags(content);
            const tomlContent = convertClaudeToGeminiToml(content);
            // Replace extension with .toml
            const tomlPath = destPath.replace(/\.md$/, '.toml');
            fs.writeFileSync(tomlPath, tomlContent);
          } else {
            fs.writeFileSync(destPath, content);
          }
        } else if (isCodex) {
          content = convertClaudeToCodexMarkdown(content);
          fs.writeFileSync(destPath, content);
        } else if (runtime === 'copilot') {
          content = convertClaudeToCopilotMarkdown(content);
          fs.writeFileSync(destPath, content);
        } else if (runtime === 'pi') {
          fs.writeFileSync(destPath, lib.convertClaudeToPiMarkdown(content));
        } else {
          // Claude Code: a command the project named stays user-invoked only (DD-12).
          if (runtime === 'claude' && isCommand && claudeUserInvokedOnly.has(entry.name.replace(/\.md$/, ''))) {
            content = lib.withClaudeUserInvokedOnly(content);
          }
          fs.writeFileSync(destPath, content);
        }
      } catch (err) {
        // Per-file write failure: collect warning. verifyInstall() at end of
        // install will catch the missing file and fail the install if it was
        // required. This stops the silent-failure surface that bit whoocache.
        pushInstallWarning('copyWithPathReplacement(md)', destPath, err);
      }
    } else {
      try {
        fs.copyFileSync(srcPath, destPath);
      } catch (err) {
        pushInstallWarning('copyWithPathReplacement(copy)', destPath, err);
      }
    }
  }
}

/**
 * Clean up orphaned files from previous PAN versions
 */
function cleanupOrphanedFiles(configDir) {
  const orphanedFiles = [
    'hooks/pan-notify.sh',  // Removed in v1.6.x
    'hooks/statusline.js',  // Renamed to pan-statusline.js in v1.9.0
  ];

  for (const relPath of orphanedFiles) {
    const fullPath = path.join(configDir, relPath);
    if (fs.existsSync(fullPath)) {
      // A locked/permission-denied legacy file must not abort the whole install
      // with an unhandled exception — surface it as a warning (M3, ADR audit 2026-08).
      try {
        fs.unlinkSync(fullPath);
        console.log(`  ${green}✓${reset} Removed orphaned ${relPath}`);
      } catch (err) {
        pushInstallWarning('staleCleanup', relPath, err);
      }
    }
  }
}

/**
 * Clean up orphaned hook registrations from settings.json
 */
function cleanupOrphanedHooks(settings) {
  const orphanedHookPatterns = [
    'pan-notify.sh',  // Removed in v1.6.x
    'hooks/statusline.js',  // Renamed to pan-statusline.js in v1.9.0
    'pan-intel-index.js',  // Removed in v1.9.2
    'pan-intel-session.js',  // Removed in v1.9.2
    'pan-intel-prune.js',  // Removed in v1.9.2
  ];

  let cleanedHooks = false;

  // Check all hook event types (Stop, SessionStart, etc.)
  if (settings.hooks) {
    for (const eventType of Object.keys(settings.hooks)) {
      const hookEntries = settings.hooks[eventType];
      if (Array.isArray(hookEntries)) {
        // Filter out entries that contain orphaned hooks
        const filtered = hookEntries.filter(entry => {
          if (entry.hooks && Array.isArray(entry.hooks)) {
            // Check if any hook in this entry matches orphaned patterns
            const hasOrphaned = entry.hooks.some(h =>
              h.command && orphanedHookPatterns.some(pattern => h.command.includes(pattern))
            );
            if (hasOrphaned) {
              cleanedHooks = true;
              return false;  // Remove this entry
            }
          }
          return true;  // Keep this entry
        });
        settings.hooks[eventType] = filtered;
      }
    }
  }

  if (cleanedHooks) {
    console.log(`  ${green}✓${reset} Removed orphaned hook registrations`);
  }

  // Fix #330: migrate PAN's OWN legacy hooks/statusline.js path to
  // pan-statusline.js. Anchor on the `hooks/` PREFIX plus the file basename —
  // PAN's legacy hook was only ever registered under a hooks/ directory — so a
  // user's custom command like `my-custom-statusline.js` or a script literally
  // named `statusline.js` (e.g. `node ./statusline.js`) is NOT rewritten. The
  // old looser matches corrupted such names to nonexistent pan-statusline.js
  // paths and then made the M6/N4 statusline guard misclassify them as
  // PAN-owned and stand down (M6 residual). Both slash directions are kept:
  // Windows settings.json may carry escaped backslashes.
  const legacyStatusline = /(^|[\\/])hooks([\\/])statusline\.js\b/;
  if (settings.statusLine && settings.statusLine.command &&
      legacyStatusline.test(settings.statusLine.command) &&
      !settings.statusLine.command.includes('pan-statusline.js')) {
    settings.statusLine.command = settings.statusLine.command.replace(
      legacyStatusline,
      '$1hooks$2pan-statusline.js'
    );
    console.log(`  ${green}✓${reset} Updated statusline path (statusline.js → pan-statusline.js)`);
  }

  return settings;
}

/**
 * Uninstall PAN from the specified directory for a specific runtime
 * Removes only PAN-specific files/directories, preserves user content
 * @param {boolean} isGlobal - Whether to uninstall from global or local
 * @param {string} runtime - Target runtime ('claude', 'opencode', 'gemini', 'codex', 'copilot', 'pi')
 */
function uninstall(isGlobal, runtime = 'claude') {
  const isOpencode = runtime === 'opencode';
  const isCodex = runtime === 'codex';
  const isCopilot = runtime === 'copilot';
  const isPi = runtime === 'pi';
  const dirName = getDirName(runtime);

  // Get the target directory based on runtime and install type
  const targetDir = isGlobal
    ? getGlobalDir(runtime, explicitConfigDir)
    : path.join(process.cwd(), dirName);

  const locationLabel = isGlobal
    ? targetDir.replace(os.homedir(), '~')
    : targetDir.replace(process.cwd(), '.');

  let runtimeLabel = 'Claude Code';
  if (runtime === 'opencode') runtimeLabel = 'OpenCode';
  if (runtime === 'gemini') runtimeLabel = 'Gemini';
  if (runtime === 'codex') runtimeLabel = 'Codex';
  if (runtime === 'copilot') runtimeLabel = 'GitHub Copilot CLI';
  if (isPi) runtimeLabel = 'Pi';

  // Guard: never uninstall from the PAN source repository itself (or any subdir)
  if (isInsideSourceRepo(process.cwd())) {
    console.error(`\n  ${red}✗${reset} Refusing to uninstall from PAN's own source repository.`);
    console.error(`  Run from your target project directory instead.\n`);
    process.exit(1);
  }

  console.log(`  Uninstalling PAN from ${cyan}${runtimeLabel}${reset} at ${cyan}${locationLabel}${reset}\n`);

  // Check if target directory exists
  if (!fs.existsSync(targetDir)) {
    console.log(`  ${yellow}⚠${reset} Directory does not exist: ${locationLabel}`);
    console.log(`  Nothing to uninstall.\n`);
    return;
  }

  let removedCount = 0;

  // ADR-0028 Phase 2 ref-counting: another runtime still tracking the shared
  // .agents tree (manifest keys reaching outside its config dir) keeps the
  // tree alive when this runtime uninstalls.
  function otherRuntimeTrackingShared(currentRuntime) {
    const others = ['claude', 'codex', 'gemini', 'opencode', 'copilot', 'pi']
      .filter(r => r !== currentRuntime);
    for (const rt of others) {
      const dir = isGlobal
        ? getGlobalDir(rt, null)
        : path.join(process.cwd(), getDirName(rt));
      try {
        const m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_NAME), 'utf8'));
        if (Object.keys(m.files || {}).some(k => k.startsWith('../'))) return rt;
      } catch { /* no manifest for that runtime */ }
    }
    return null;
  }

  // 1. Remove PAN commands/skills
  if (isOpencode || isPi) {
    // OpenCode: remove commands/pan-*.md files (plus legacy singular command/
    // left by pre-plural installs). Pi: prompts/pan-*.md.
    for (const dirName of isPi ? ['prompts'] : ['commands', 'command']) {
      const commandDir = path.join(targetDir, dirName);
      if (fs.existsSync(commandDir)) {
        const files = fs.readdirSync(commandDir);
        let removedHere = 0;
        for (const file of files) {
          if (file.startsWith('pan-') && file.endsWith('.md')) {
            try { fs.unlinkSync(path.join(commandDir, file)); } catch {}
            removedCount++;
            removedHere++;
          }
        }
        if (removedHere > 0) {
          console.log(`  ${green}✓${reset} Removed PAN commands from ${dirName}/`);
        }
      }
    }
  } else if (isCodex || isCopilot) {
    // Codex & Copilot CLI: remove skills/pan-*/SKILL.md skill directories from
    // the runtime-local locations. The shared .agents/skills tree (Codex's
    // primary surface, plus any --unified-skills install) is handled by the
    // ref-counted sweep below.
    const skillDirs = [path.join(targetDir, 'skills')];
    let skillCount = 0;
    for (const skillsDir of skillDirs) {
      if (!fs.existsSync(skillsDir)) continue;
      const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory() && entry.name.startsWith('pan-')) {
          try { fs.rmSync(path.join(skillsDir, entry.name), { recursive: true }); } catch {}
          skillCount++;
        }
      }
    }
    if (skillCount > 0) {
      removedCount++;
      console.log(`  ${green}✓${reset} Removed ${skillCount} ${isCopilot ? 'Copilot CLI' : 'Codex'} skills`);
    }
  } else {
    // Claude Code & Gemini: remove commands/pan/ directory
    const panCommandsDir = path.join(targetDir, 'commands', 'pan');
    if (fs.existsSync(panCommandsDir)) {
      try { fs.rmSync(panCommandsDir, { recursive: true }); } catch {}
      removedCount++;
      console.log(`  ${green}✓${reset} Removed commands/pan/`);
    }

    // Claude-only: remove PAN's entries from skills/ — the SKILL.md directories a
    // --unified-skills install mirrors there (R32) and the flat pan-*.md shims
    // installs before R33 wrote. The skills/ dir goes only if nothing else is in
    // it (the user may keep their own skills there).
    if (runtime === 'claude') {
      const skillCount = sweepClaudePanSkills(targetDir);
      if (skillCount > 0) {
        removedCount++;
        console.log(`  ${green}✓${reset} Removed ${skillCount} PAN entries from skills/`);
      }
    }
  }

  // ADR-0028 unified tree: sweep the shared .agents tree when this runtime
  // tracks it (manifest ../ keys; Codex always uses it) AND no other runtime
  // still does (Phase 2 ref-counting). The last tracker also removes the
  // shared core and prunes empty .agents directories.
  {
    let manifestHasShared = false;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(targetDir, MANIFEST_NAME), 'utf8'));
      manifestHasShared = Object.keys(m.files || {}).some(k => k.startsWith('../'));
    } catch { /* no manifest — nothing tracked out-of-tree */ }

    if (isCodex || manifestHasShared) {
      const stillTracking = otherRuntimeTrackingShared(runtime);
      if (stillTracking) {
        console.log(`  ${dim}ℹ Shared .agents/skills left in place — still tracked by ${stillTracking}${reset}`);
      } else {
        const sharedDir = getCodexSkillsRoot(isGlobal);
        let sharedCount = 0;
        try {
          for (const entry of fs.readdirSync(sharedDir, { withFileTypes: true })) {
            if (entry.isDirectory() && entry.name.startsWith('pan-')) {
              try { fs.rmSync(path.join(sharedDir, entry.name), { recursive: true }); } catch {}
              sharedCount++;
            }
          }
        } catch { /* shared tree absent */ }
        if (sharedCount > 0) {
          removedCount++;
          console.log(`  ${green}✓${reset} Removed ${sharedCount} unified skills from .agents/skills/`);
        }
        // Shared core ships only with --unified-skills installs; remove it
        // alongside the last tracked skills sweep.
        const agentsRoot = path.dirname(sharedDir);
        const sharedCore = path.join(agentsRoot, 'pan-wizard-core');
        if (fs.existsSync(sharedCore)) {
          try {
            fs.rmSync(sharedCore, { recursive: true });
            removedCount++;
            console.log(`  ${green}✓${reset} Removed shared pan-wizard-core from .agents/`);
          } catch { /* best-effort */ }
        }
        // Prune now-empty shared directories (never directories with foreign content)
        for (const dir of [sharedDir, agentsRoot]) {
          try {
            if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
          } catch { /* non-empty or absent — keep */ }
        }
      }
    }
  }

  // 2. Remove pan-wizard-core directory
  const panDir = path.join(targetDir, 'pan-wizard-core');
  if (fs.existsSync(panDir)) {
    try { fs.rmSync(panDir, { recursive: true }); } catch {}
    removedCount++;
    console.log(`  ${green}✓${reset} Removed pan-wizard-core/`);
  }

  // 3. Remove PAN agents (pan-*.md / pan-*.agent.md / pan-*.toml files only)
  const agentsDir = path.join(targetDir, 'agents');
  if (fs.existsSync(agentsDir)) {
    const files = fs.readdirSync(agentsDir);
    let agentCount = 0;
    for (const file of files) {
      if (file.startsWith('pan-') && (file.endsWith('.md') || file.endsWith('.toml'))) {
        try { fs.unlinkSync(path.join(agentsDir, file)); } catch {}
        agentCount++;
      }
    }
    if (agentCount > 0) {
      removedCount++;
      console.log(`  ${green}✓${reset} Removed ${agentCount} PAN agents`);
    }
  }

  // 4. Remove PAN hooks (scripts + Copilot CLI hooks config file)
  const hooksDir = path.join(targetDir, 'hooks');
  if (fs.existsSync(hooksDir)) {
    const panHooks = ['pan-statusline.js', 'pan-check-update.js', 'pan-check-update.sh', 'pan-guard.js', 'pan-context-monitor.js', 'pan-cost-logger.js', 'pan-trace-logger.js', 'pan-stop-guard.js', 'pan-state-reinject.js', 'pan.json'];
    let hookCount = 0;
    for (const hook of panHooks) {
      const hookPath = path.join(hooksDir, hook);
      if (fs.existsSync(hookPath)) {
        try { fs.unlinkSync(hookPath); } catch {}
        hookCount++;
      }
    }
    if (hookCount > 0) {
      removedCount++;
      console.log(`  ${green}✓${reset} Removed ${hookCount} PAN hooks`);
    }
  }

  // 4a. Remove native workflow scripts (Claude-only surface)
  const workflowsDir = path.join(targetDir, 'workflows');
  if (fs.existsSync(workflowsDir)) {
    let wfCount = 0;
    for (const file of fs.readdirSync(workflowsDir)) {
      if (file.startsWith('pan-') && file.endsWith('.js')) {
        try { fs.unlinkSync(path.join(workflowsDir, file)); } catch {}
        wfCount++;
      }
    }
    if (wfCount > 0) {
      removedCount++;
      console.log(`  ${green}✓${reset} Removed ${wfCount} native workflows`);
    }
  }

  // 4a'. Remove the OpenCode plugin (O12); the plugins directory goes too when
  // nothing else is in it.
  const opencodePlugin = path.join(targetDir, 'plugins', OPENCODE_PLUGIN_FILE);
  if (fs.existsSync(opencodePlugin)) {
    try { fs.unlinkSync(opencodePlugin); } catch {}
    try { fs.rmdirSync(path.dirname(opencodePlugin)); } catch { /* not empty: the user's own plugins stay */ }
    removedCount++;
    console.log(`  ${green}✓${reset} Removed the PAN plugin`);
  }

  // 4a''. Remove the Pi extension; the user's own extensions stay.
  const piExtension = path.join(targetDir, 'extensions', PI_EXTENSION_FILE);
  if (isPi && fs.existsSync(piExtension)) {
    try { fs.unlinkSync(piExtension); } catch {}
    removedCount++;
    console.log(`  ${green}✓${reset} Removed the PAN extension`);
  }

  // 4b. Codex: strip PAN entries from the shared .codex/hooks.json (foreign
  // hook registrations are preserved; the file is deleted only when nothing
  // but PAN content remained).
  if (isCodex) {
    const hooksJsonPath = path.join(targetDir, 'hooks.json');
    try {
      const rawText = fs.readFileSync(hooksJsonPath, 'utf8');
      const before = JSON.stringify(JSON.parse(rawText));
      // removeCodexPanHooks mutates its argument — parse a fresh copy for it.
      const stripped = lib.removeCodexPanHooks(JSON.parse(rawText));
      if (stripped === null) {
        fs.unlinkSync(hooksJsonPath);
        removedCount++;
        console.log(`  ${green}✓${reset} Removed hooks.json (only PAN hooks remained)`);
      } else if (JSON.stringify(stripped) !== before) {
        fs.writeFileSync(hooksJsonPath, JSON.stringify(stripped, null, 2) + '\n');
        removedCount++;
        console.log(`  ${green}✓${reset} Removed PAN hooks from hooks.json`);
      }
    } catch { /* absent or unparseable — nothing to strip */ }
  }

  // 5. Remove PAN package.json (CommonJS mode marker)
  for (const pkgJsonPath of [path.join(targetDir, 'package.json'), ...(isPi ? [path.join(targetDir, 'hooks', 'package.json')] : [])]) {
    if (!fs.existsSync(pkgJsonPath)) continue;
    try {
      const content = fs.readFileSync(pkgJsonPath, 'utf8').trim();
      // Only remove if it's our minimal CommonJS marker (handle formatting variations)
      const normalized = content.replace(/\s+/g, '');
      if (normalized === '{"type":"commonjs"}') {
        fs.unlinkSync(pkgJsonPath);
        removedCount++;
        console.log(`  ${green}✓${reset} Removed PAN package.json`);
      }
    } catch (e) {
      // Ignore read errors
    }
  }

  // 6a. Clean up Copilot CLI config.json
  if (isCopilot) {
    const configPath = path.join(targetDir, 'config.json');
    if (fs.existsSync(configPath)) {
      try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        let configModified = false;

        // Remove PAN statusline
        if (config.statusLine && config.statusLine.command &&
            config.statusLine.command.includes('pan-statusline')) {
          delete config.statusLine;
          configModified = true;
          console.log(`  ${green}✓${reset} Removed PAN statusline from config`);
        }

        // Remove PAN hooks from sessionStart
        if (config.hooks && config.hooks.sessionStart) {
          const before = config.hooks.sessionStart.length;
          config.hooks.sessionStart = config.hooks.sessionStart.filter(h =>
            !(h.command && h.command.includes('pan-check-update'))
          );
          if (config.hooks.sessionStart.length < before) {
            configModified = true;
            console.log(`  ${green}✓${reset} Removed PAN hooks from config`);
          }
          if (config.hooks.sessionStart.length === 0) {
            delete config.hooks.sessionStart;
          }
        }

        // Remove PAN hooks from postToolUse
        if (config.hooks && config.hooks.postToolUse) {
          const before = config.hooks.postToolUse.length;
          config.hooks.postToolUse = config.hooks.postToolUse.filter(h =>
            !(h.command && h.command.includes('pan-context-monitor'))
          );
          if (config.hooks.postToolUse.length < before) {
            configModified = true;
            console.log(`  ${green}✓${reset} Removed context monitor from config`);
          }
          if (config.hooks.postToolUse.length === 0) {
            delete config.hooks.postToolUse;
          }
        }

        if (config.hooks && Object.keys(config.hooks).length === 0) {
          delete config.hooks;
        }

        if (configModified) {
          if (Object.keys(config).length === 0) {
            fs.unlinkSync(configPath);
            console.log(`  ${green}✓${reset} Removed empty config.json`);
          } else {
            fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
          }
          removedCount++;
        }
      } catch (e) {
        // Ignore JSON parse errors
      }
    }

    // Clean PAN statusline from the documented settings read paths:
    // settings.json (global ~/.copilot/) and copilot/settings.json (.github/).
    for (const { settingsPath, removableDir } of [
      { settingsPath: path.join(targetDir, 'settings.json'), removableDir: false },
      { settingsPath: path.join(targetDir, 'copilot', 'settings.json'), removableDir: true },
    ]) {
      try {
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        if (settings.statusLine && settings.statusLine.command &&
            settings.statusLine.command.includes('pan-statusline')) {
          delete settings.statusLine;
          if (Object.keys(settings).length === 0) {
            fs.unlinkSync(settingsPath);
            if (removableDir) {
              // Only the nested .github/copilot/ dir PAN may have created —
              // never the user's ~/.copilot home.
              try { fs.rmdirSync(path.dirname(settingsPath)); } catch { /* non-empty — keep */ }
            }
          } else {
            fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
          }
          console.log(`  ${green}✓${reset} Removed PAN statusline from settings`);
          removedCount++;
        }
      } catch {
        // Missing file or parse error — nothing to clean
      }
    }
  }

  // 6b. Clean up settings.json (remove PAN hooks and statusline)
  const settingsPath = path.join(targetDir, 'settings.json');
  // Unparseable on the way OUT too: stripping PAN's keys means writing the file
  // back, which would replace the user's content. Skip just this step — NOT the
  // whole uninstall, which still has the opencode permission cleanup and the
  // manifest removal to do. The raw-bytes guard further down still deletes a
  // settings.json that is literally PAN's own empty `{}`.
  const existingSettings = fs.existsSync(settingsPath) ? readSettings(settingsPath) : null;
  const skipSettingsCleanup = fs.existsSync(settingsPath)
    && settingsUnusable(existingSettings, settingsPath, 'settings.json cleanup');
  if (fs.existsSync(settingsPath) && !skipSettingsCleanup) {
    let settings = existingSettings;
    let settingsModified = false;

    // Remove PAN statusline if it references our hook
    if (settings.statusLine && settings.statusLine.command &&
        settings.statusLine.command.includes('pan-statusline')) {
      delete settings.statusLine;
      settingsModified = true;
      console.log(`  ${green}✓${reset} Removed PAN statusline from settings`);
    }

    // Remove PAN hooks from SessionStart
    if (settings.hooks && settings.hooks.SessionStart) {
      const before = settings.hooks.SessionStart.length;
      settings.hooks.SessionStart = settings.hooks.SessionStart.filter(entry => {
        if (entry.hooks && Array.isArray(entry.hooks)) {
          // Filter out PAN hooks
          const hasPanHook = entry.hooks.some(h =>
            h.command && (h.command.includes('pan-check-update') || h.command.includes('pan-statusline'))
          );
          return !hasPanHook;
        }
        return true;
      });
      if (settings.hooks.SessionStart.length < before) {
        settingsModified = true;
        console.log(`  ${green}✓${reset} Removed PAN hooks from settings`);
      }
      // Clean up empty array
      if (settings.hooks.SessionStart.length === 0) {
        delete settings.hooks.SessionStart;
      }
    }

    // Remove PAN hooks from PostToolUse
    if (settings.hooks && settings.hooks.PostToolUse) {
      const before = settings.hooks.PostToolUse.length;
      settings.hooks.PostToolUse = settings.hooks.PostToolUse.filter(entry => {
        if (entry.hooks && Array.isArray(entry.hooks)) {
          const hasPanHook = entry.hooks.some(h =>
            h.command && h.command.includes('pan-context-monitor')
          );
          return !hasPanHook;
        }
        return true;
      });
      if (settings.hooks.PostToolUse.length < before) {
        settingsModified = true;
        console.log(`  ${green}✓${reset} Removed context monitor hook from settings`);
      }
      if (settings.hooks.PostToolUse.length === 0) {
        delete settings.hooks.PostToolUse;
      }
    }

    // Remove PAN hooks from SubagentStop (cost logger v3.4+, trace logger v3.5+)
    if (settings.hooks && settings.hooks.SubagentStop) {
      const before = settings.hooks.SubagentStop.length;
      settings.hooks.SubagentStop = settings.hooks.SubagentStop.filter(entry => {
        if (entry.hooks && Array.isArray(entry.hooks)) {
          const hasPanHook = entry.hooks.some(h =>
            h.command && (h.command.includes('pan-cost-logger') || h.command.includes('pan-trace-logger'))
          );
          return !hasPanHook;
        }
        return true;
      });
      if (settings.hooks.SubagentStop.length < before) {
        settingsModified = true;
        console.log(`  ${green}✓${reset} Removed cost/trace logger hooks from settings`);
      }
      if (settings.hooks.SubagentStop.length === 0) {
        delete settings.hooks.SubagentStop;
      }
    }

    // Remove PAN stop guard from Stop (P-1809, v3.24+)
    if (settings.hooks && settings.hooks.Stop) {
      const before = settings.hooks.Stop.length;
      settings.hooks.Stop = settings.hooks.Stop.filter(entry => {
        if (entry.hooks && Array.isArray(entry.hooks)) {
          const hasPanHook = entry.hooks.some(h =>
            h.command && h.command.includes('pan-stop-guard')
          );
          return !hasPanHook;
        }
        return true;
      });
      if (settings.hooks.Stop.length < before) {
        settingsModified = true;
        console.log(`  ${green}✓${reset} Removed auto-advance stop guard hook from settings`);
      }
      if (settings.hooks.Stop.length === 0) {
        delete settings.hooks.Stop;
      }
    }

    // Any other event still running a PAN script: Gemini's AfterAgent stop guard
    // (R29), or an entry an older install left under a key it has since moved
    // off. Keyed on the script, so no event list can go stale here again.
    if (settings.hooks) {
      const sweptEvents = lib.stripPanHookEntries(settings.hooks, lib.PAN_SETTINGS_HOOKS);
      if (sweptEvents.length > 0) {
        settingsModified = true;
        console.log(`  ${green}✓${reset} Removed PAN hooks from ${sweptEvents.join(', ')}`);
      }
    }

    // Clean up empty hooks object
    if (settings.hooks && Object.keys(settings.hooks).length === 0) {
      delete settings.hooks;
    }

    // Remove AGENTS.md from Gemini's context.fileName when PAN put it there.
    const editsPath = path.join(targetDir, CONFIG_EDITS_NAME);
    let edits = null;
    try { edits = JSON.parse(fs.readFileSync(editsPath, 'utf8')); } catch { /* none recorded */ }
    if (edits && lib.stripGeminiContextFileName(settings, edits['context.fileName'])) {
      settingsModified = true;
      console.log(`  ${green}✓${reset} Removed AGENTS.md from Gemini's context.fileName`);
    }

    // Remove Gemini experimental.enableAgents if PAN set it (a value found at the first install is put back)
    const agentsBefore = edits && edits['experimental.enableAgents'] ? edits['experimental.enableAgents'].before : undefined;
    if (settings.experimental && settings.experimental.enableAgents === true && agentsBefore !== true) {
      if (agentsBefore === undefined) delete settings.experimental.enableAgents;
      else settings.experimental.enableAgents = agentsBefore;
      if (Object.keys(settings.experimental).length === 0) {
        delete settings.experimental;
      }
      settingsModified = true;
      console.log(`  ${green}✓${reset} Removed experimental agents flag from settings`);
    }

    if (settingsModified) {
      // If settings is now empty (only PAN entries existed), remove the file
      if (Object.keys(settings).length === 0) {
        fs.unlinkSync(settingsPath);
        console.log(`  ${green}✓${reset} Removed empty settings.json`);
      } else {
        writeSettings(settingsPath, settings);
      }
      removedCount++;
    } else if (Object.keys(settings).length === 0) {
      // No PAN entries and the parsed object is empty — but readSettings()
      // returns {} on ANY parse failure (BOM, comments, trailing comma), so an
      // empty object does NOT prove the file holds no user data. Only remove it
      // when the RAW bytes are literally an empty object; otherwise leave the
      // user's (unparseable) file untouched (N1 regression fix, ADR audit 2026-08).
      let rawIsEmptyObject = false;
      try {
        rawIsEmptyObject = fs.readFileSync(settingsPath, 'utf8').replace(/^﻿/, '').trim() === '{}';
      } catch { /* unreadable — never delete */ }
      if (rawIsEmptyObject) {
        try {
          fs.unlinkSync(settingsPath);
          console.log(`  ${green}✓${reset} Removed empty settings.json`);
          removedCount++;
        } catch (err) { pushInstallWarning('staleCleanup', settingsPath, err); }
      }
    }
  }

  // 6. For OpenCode, clean up permissions from opencode.json
  if (isOpencode) {
    // For local uninstalls, clean up ./.opencode/opencode.json
    // For global uninstalls, clean up the resolved global dir — via getGlobalDir so
    // --config-dir is honoured here as well. Otherwise `--opencode --global
    // --config-dir <path> --uninstall` looked in ~/.config/opencode and left the
    // real config untouched, which is half of how this became residue.
    const opencodeConfigDir = isGlobal
      ? getGlobalDir('opencode', explicitConfigDir)
      : path.join(process.cwd(), '.opencode');
    const configPath = path.join(opencodeConfigDir, 'opencode.json');
    {
      // Read straight through instead of existsSync-then-read: absence and a corrupt
      // file both mean "nothing of ours to strip", and the check-then-use gap was a
      // CodeQL js/file-system-race. Same idiom as the hooks' metrics read.
      try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        let modified;

        // Remove PAN permission entries, v1 `permission` keys and OpenCode 2
        // `permissions[]` rules alike (R47). Keys matching `pan-wizard` rather than
        // `pan-wizard-core` also clean the malformed key earlier versions wrote.
        ({ modified } = lib.stripOpencodePermissions(config));

        if (modified) {
          // If stripping PAN permissions emptied the config, remove the file
          // rather than leaving a spurious {} behind — PAN created it via
          // configureOpencodePermissions, so an empty result is not a user file.
          if (Object.keys(config).length === 0) {
            fs.unlinkSync(configPath);
            console.log(`  ${green}✓${reset} Removed empty opencode.json`);
          } else {
            fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
            console.log(`  ${green}✓${reset} Removed PAN permissions from opencode.json`);
          }
          removedCount++;
        }
      } catch (e) {
        // Missing file (ENOENT) or unparseable JSON — nothing for us to remove.
      }
    }
  }

  // 7. Remove pan-file-manifest.json
  const manifestPath = path.join(targetDir, MANIFEST_NAME);
  if (fs.existsSync(manifestPath)) {
    try { fs.unlinkSync(manifestPath); } catch {}
    removedCount++;
    console.log(`  ${green}✓${reset} Removed ${MANIFEST_NAME}`);
  }
  // Its record of shared settings edits goes too, unless the settings could not be read
  // (then the edit is still in them, and a later uninstall needs the record).
  const configEditsPath = path.join(targetDir, CONFIG_EDITS_NAME);
  if (fs.existsSync(configEditsPath) && !skipSettingsCleanup) {
    try { fs.unlinkSync(configEditsPath); removedCount++; } catch {}
  }

  // 7b. AGENTS.md / CLAUDE.md rules layer (ADR-0028 Phase 3): strip the PAN
  // marker block when this was the last PAN runtime in the project (the
  // manifest scan runs AFTER this runtime's manifest was removed above, so
  // any hit means another runtime still needs the section). Local only.
  if (!isGlobal) {
    const anotherRuntimeInstalled = ['.claude', '.codex', '.gemini', '.opencode', '.github', '.pi']
      .some(d => fs.existsSync(path.join(process.cwd(), d, MANIFEST_NAME)));
    if (!anotherRuntimeInstalled) {
      for (const fileName of ['AGENTS.md', 'CLAUDE.md']) {
        const filePath = path.join(process.cwd(), fileName);
        try {
          const existing = fs.readFileSync(filePath, 'utf8');
          const stripped = lib.removeAgentsMdSection(existing);
          if (stripped === existing) continue; // no PAN block — leave untouched
          if (stripped === null) {
            fs.unlinkSync(filePath);
            console.log(`  ${green}✓${reset} Removed ${fileName} (only the PAN section remained)`);
          } else {
            fs.writeFileSync(filePath, stripped);
            console.log(`  ${green}✓${reset} Removed PAN section from ${fileName}`);
          }
          removedCount++;
        } catch { /* file absent — nothing to strip */ }
      }
    }
  }

  // 7b. Strip the MCP registration. Foreign servers and every other key in the
  // file are preserved; a file PAN created and that holds nothing else is
  // removed rather than left as `{}`. An unparseable config is left ALONE —
  // never rewrite JSON we could not read (the readSettings null-vs-{} contract).
  {
    const mcpPath = mcpConfigPathFor(runtime, isGlobal, targetDir);
    if (mcpPath) {
      const existing = readSettings(mcpPath);
      if (existing === null) {
        try {
          if (fs.existsSync(mcpPath)) {
            console.log(`  ${yellow}✗${reset} ${displayPath(mcpPath)} is not valid JSON — left untouched (remove the "pan" server by hand)`);
          }
        } catch { /* stat failed — nothing to report */ }
      } else {
        try {
          const { config, removed } = lib.stripMcpRegistration(existing, runtime);
          if (removed) {
            if (Object.keys(config).length === 0) {
              fs.unlinkSync(mcpPath);
              console.log(`  ${green}✓${reset} Removed ${displayPath(mcpPath)} (only the PAN server remained)`);
            } else {
              fs.writeFileSync(mcpPath, JSON.stringify(config, null, 2) + '\n');
              console.log(`  ${green}✓${reset} Removed PAN MCP server from ${displayPath(mcpPath)}`);
            }
          }
        } catch (e) {
          console.error(`  ${yellow}✗${reset} Failed to strip MCP registration from ${displayPath(mcpPath)}: ${e.message}`);
        }
      }
    }
  }

  // 8. Clean up empty PAN directories
  const dirsToClean = [
    path.join(targetDir, 'agents'),
    path.join(targetDir, 'hooks'),
    path.join(targetDir, 'skills'),
    path.join(targetDir, 'workflows'),
    path.join(targetDir, 'commands', 'pan'),
    path.join(targetDir, 'commands'),
    path.join(targetDir, 'command'), // legacy OpenCode singular dir
    ...(isPi ? [path.join(targetDir, 'prompts'), path.join(targetDir, 'extensions')] : []),
  ];
  for (const dir of dirsToClean) {
    try {
      if (fs.existsSync(dir)) {
        const remaining = fs.readdirSync(dir);
        if (remaining.length === 0) {
          fs.rmdirSync(dir);
        }
      }
    } catch {}
  }

  if (removedCount === 0) {
    console.log(`  ${yellow}⚠${reset} No PAN files found to remove.`);
  }

  // A local install's runtime directory that the removal left empty goes too (X1).
  // Never a global one (~/.claude and the like are the host's own homes), and never a
  // directory that still holds anything: `.github` usually holds the project's files.
  if (!isGlobal) {
    // The .gitignore line the install added for the patch backups (DD-14).
    if (unignoreLocalPatchesDir(process.cwd(), dirName)) {
      console.log(`  ${green}✓${reset} Removed ${dirName}/${PATCHES_DIR_NAME}/ from .gitignore`);
    }
    try {
      if (fs.readdirSync(targetDir).length === 0) {
        fs.rmdirSync(targetDir);
        console.log(`  ${green}✓${reset} Removed empty ${locationLabel}`);
      }
    } catch { /* already gone or unreadable: leave it */ }
  }

  console.log(`
  ${green}Done!${reset} PAN has been uninstalled from ${runtimeLabel}.
  Your other files and settings have been preserved.
`);
}


/**
 * Configure OpenCode permissions to allow reading PAN reference docs
 * This prevents permission prompts when PAN accesses the pan-wizard-core directory
 * @param {boolean} isGlobal - Whether this is a global or local install
 */
function configureOpencodePermissions(isGlobal = true) {
  // For local installs, use ./.opencode/opencode.json
  // For global installs, use the resolved global dir — via getGlobalDir so that
  // --config-dir is honoured. Calling getOpencodeGlobalDir() directly ignored the
  // flag, so `--opencode --global --config-dir <path>` installed the core into
  // <path> but wrote its permissions into ~/.config/opencode: the real install had
  // no permission config at all, and an unrelated directory got a stray one.
  const opencodeConfigDir = isGlobal
    ? getGlobalDir('opencode', explicitConfigDir)
    : path.join(process.cwd(), '.opencode');
  const configPath = path.join(opencodeConfigDir, 'opencode.json');

  // Ensure config directory exists
  fs.mkdirSync(opencodeConfigDir, { recursive: true });

  // Read existing config or create empty object
  let config = {};
  if (fs.existsSync(configPath)) {
    try {
      const content = fs.readFileSync(configPath, 'utf8');
      config = parseJsonc(content);
    } catch (e) {
      // Cannot parse - DO NOT overwrite user's config
      console.log(`  ${yellow}⚠${reset} Could not parse opencode.json - skipping permission config`);
      console.log(`    ${dim}Reason: ${e.message}${reset}`);
      console.log(`    ${dim}Your config was NOT modified. Fix the syntax manually if needed.${reset}`);
      return;
    }
  }


  // Build the PAN path using the actual config directory
  // Use ~ shorthand if it's in the default location, otherwise use full path
  // The directory PAN's core actually lands in is `pan-wizard-core`. The
  // default-location branch used to emit `~/.config/opencode/pan-wizard/*`, which
  // matches nothing — so every default global OpenCode install granted read access
  // to a path that does not exist while PAN's real core stayed un-allow-listed. It
  // also became permanent residue: the uninstaller only removed keys containing
  // `pan-wizard-core`, so the wrong key could never be matched or cleaned.
  // Keep the ~ form for the default location (portable, and what a user expects to
  // see in their own config) and an absolute path otherwise.
  const defaultConfigDir = path.join(os.homedir(), '.config', 'opencode');
  const panPath = opencodeConfigDir === defaultConfigDir
    ? '~/.config/opencode/pan-wizard-core/*'
    : `${opencodeConfigDir.replace(/\\/g, '/')}/pan-wizard-core/*`;
  
  // v1 `permission` object in a new or v1 file; the native `permissions[]` array
  // in a file the user already converted to OpenCode 2, never both (R47).
  const { modified } = lib.addOpencodePermissions(config, panPath);

  if (!modified) {
    return; // Already configured
  }

  // Write config back
  try {
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
    console.log(`  ${green}✓${reset} Configured read permission for PAN docs`);
  } catch (e) {
    console.error(`  ${yellow}⚠${reset} Failed to write config: ${e.message}`);
  }
}

/**
 * Verify a directory exists and contains files
 */
function verifyInstalled(dirPath, description) {
  if (!fs.existsSync(dirPath)) {
    console.error(`  ${yellow}✗${reset} Failed to install ${description}: directory not created`);
    return false;
  }
  try {
    const entries = fs.readdirSync(dirPath);
    if (entries.length === 0) {
      console.error(`  ${yellow}✗${reset} Failed to install ${description}: directory is empty`);
      return false;
    }
  } catch (e) {
    console.error(`  ${yellow}✗${reset} Failed to install ${description}: ${e.message}`);
    return false;
  }
  return true;
}

/**
 * Verify a file exists
 */
function verifyFileInstalled(filePath, description) {
  if (!fs.existsSync(filePath)) {
    console.error(`  ${yellow}✗${reset} Failed to install ${description}: file not created`);
    return false;
  }
  return true;
}

/**
 * Install to the specified directory for a specific runtime
 * @param {boolean} isGlobal - Whether to install globally or locally
 * @param {string} runtime - Target runtime ('claude', 'opencode', 'gemini', 'codex', 'copilot', 'pi')
 */

// ──────────────────────────────────────────────────────
// Local Patch Persistence
// ──────────────────────────────────────────────────────

const PATCHES_DIR_NAME = 'pan-local-patches';
// Backups of manifest entries that live OUTSIDE the runtime's config dir (Codex's
// skills at ../.agents/skills/) land here, with the traversal segments stripped, so
// the patches tree stays self-contained.
const EXTERNAL_PATCHES_SUBDIR = '_external';
const MANIFEST_NAME = 'pan-file-manifest.json';
// What PAN changed in a settings value it shares with the user (Gemini's context.fileName),
// as PAN found it, so uninstall restores exactly that. Beside the manifest, in the config dir.
const CONFIG_EDITS_NAME = 'pan-config-edits.json';
// PAN's OpenCode plugin, installed as <opencode dir>/plugins/pan-wizard.js (O12).
const OPENCODE_PLUGIN_FILE = 'pan-wizard.js';
// PAN's Pi extension, installed as <pi dir>/extensions/pan-wizard.js (ADR-0055).
const PI_EXTENSION_FILE = 'pan-wizard.js';

/**
 * Compute SHA256 hash of file contents
 */
function fileHash(filePath) {
  try {
    const content = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch (e) {
    return null;
  }
}

/**
 * Recursively collect all files in dir with their hashes
 */
function generateManifest(dir, baseDir) {
  if (!baseDir) baseDir = dir;
  const manifest = {};
  if (!fs.existsSync(dir)) return manifest;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      Object.assign(manifest, generateManifest(fullPath, baseDir));
    } else {
      manifest[relPath] = fileHash(fullPath);
    }
  }
  return manifest;
}

/**
 * Write file manifest after installation for future modification detection
 */
function writeManifest(configDir, runtime = 'claude', isGlobal = false) {
  const isOpencode = runtime === 'opencode';
  const isCodex = runtime === 'codex';
  const isCopilot = runtime === 'copilot';
  const panDir = path.join(configDir, 'pan-wizard-core');
  const commandsDir = path.join(configDir, 'commands', 'pan');
  const opencodeCommandDir = path.join(configDir, 'commands');
  // Codex skills (and every runtime under --unified-skills, ADR-0028) live in
  // the shared .agents/skills tree (outside configDir); Copilot otherwise uses
  // configDir/skills. Out-of-tree manifest keys are stored relative to
  // configDir (e.g. "../.agents/skills/...") so existing
  // path.join(configDir, key) consumers resolve them.
  const skillsShared = isCodex || unifiedSkills;
  const codexSkillsDir = skillsShared ? getCodexSkillsRoot(isGlobal) : path.join(configDir, 'skills');
  const codexSkillsPrefix = skillsShared
    ? path.relative(configDir, codexSkillsDir).replace(/\\/g, '/')
    : 'skills';
  const agentsDir = path.join(configDir, 'agents');
  const manifest = { version: pkg.version, timestamp: new Date().toISOString(), files: {} };

  const panHashes = generateManifest(panDir);
  for (const [rel, hash] of Object.entries(panHashes)) {
    manifest.files['pan-wizard-core/' + rel] = hash;
  }
  if (!isOpencode && !isCodex && !unifiedSkills && fs.existsSync(commandsDir)) {
    const cmdHashes = generateManifest(commandsDir);
    for (const [rel, hash] of Object.entries(cmdHashes)) {
      manifest.files['commands/pan/' + rel] = hash;
    }
  }
  if (isOpencode && !unifiedSkills && fs.existsSync(opencodeCommandDir)) {
    for (const file of fs.readdirSync(opencodeCommandDir)) {
      if (file.startsWith('pan-') && file.endsWith('.md')) {
        manifest.files['commands/' + file] = fileHash(path.join(opencodeCommandDir, file));
      }
    }
  }
  if ((isCodex || isCopilot || unifiedSkills) && fs.existsSync(codexSkillsDir)) {
    for (const skillName of listCodexSkillNames(codexSkillsDir)) {
      const skillRoot = path.join(codexSkillsDir, skillName);
      const skillHashes = generateManifest(skillRoot);
      for (const [rel, hash] of Object.entries(skillHashes)) {
        manifest.files[`${codexSkillsPrefix}/${skillName}/${rel}`] = hash;
      }
    }
  }
  // Claude Code cannot read the shared tree, so a --unified-skills install copies
  // each compiled skill into the runtime's own skills/ (R32). Tracking the copies
  // lets verifyInstall catch a failed copy and saveLocalPatches back up a user
  // edit. A default install writes nothing under skills/ (the E-5 flat shims were
  // retired as never-loaded, R33), so there is nothing to track there.
  if (runtime === 'claude' && unifiedSkills) {
    const claudeSkillsDir = path.join(configDir, 'skills');
    for (const skillName of listCodexSkillNames(claudeSkillsDir)) {
      const skillHashes = generateManifest(path.join(claudeSkillsDir, skillName));
      for (const [rel, hash] of Object.entries(skillHashes)) {
        manifest.files[`skills/${skillName}/${rel}`] = hash;
      }
    }
  }
  if (fs.existsSync(agentsDir)) {
    for (const file of fs.readdirSync(agentsDir)) {
      if (file.startsWith('pan-') && (file.endsWith('.md') || file.endsWith('.toml'))) {
        manifest.files['agents/' + file] = fileHash(path.join(agentsDir, file));
      }
    }
  }
  // Track hook scripts in manifest for modification detection during upgrades
  const hooksDir = path.join(configDir, 'hooks');
  if (fs.existsSync(hooksDir)) {
    for (const file of fs.readdirSync(hooksDir)) {
      if (file.startsWith('pan-') && file.endsWith('.js')) {
        manifest.files['hooks/' + file] = fileHash(path.join(hooksDir, file));
      }
    }
  }
  // Track native workflow scripts (Claude-only surface)
  const workflowsDir = path.join(configDir, 'workflows');
  if (fs.existsSync(workflowsDir)) {
    for (const file of fs.readdirSync(workflowsDir)) {
      if (file.startsWith('pan-') && file.endsWith('.js')) {
        manifest.files['workflows/' + file] = fileHash(path.join(workflowsDir, file));
      }
    }
  }
  // The OpenCode plugin (O12)
  const opencodePlugin = path.join(configDir, 'plugins', OPENCODE_PLUGIN_FILE);
  if (isOpencode && fs.existsSync(opencodePlugin)) {
    manifest.files[`plugins/${OPENCODE_PLUGIN_FILE}`] = fileHash(opencodePlugin);
  }

  // Pi: prompt templates, and the extension that runs the agents and hooks (ADR-0055)
  if (runtime === 'pi') {
    const promptsDir = path.join(configDir, 'prompts');
    for (const file of fs.existsSync(promptsDir) ? fs.readdirSync(promptsDir) : []) {
      if (file.startsWith('pan-') && file.endsWith('.md')) manifest.files['prompts/' + file] = fileHash(path.join(promptsDir, file));
    }
    const piExtension = path.join(configDir, 'extensions', PI_EXTENSION_FILE);
    if (fs.existsSync(piExtension)) manifest.files[`extensions/${PI_EXTENSION_FILE}`] = fileHash(piExtension);
  }

  // DD-12: the flag's names outlive this run, so /pan:update (which does not repeat the flag) keeps them.
  if (runtime === 'claude' && claudeUserInvokedOnlyFlagNames.length > 0) manifest.user_invoked_only = [...claudeUserInvokedOnlyFlagNames].sort();
  try {
    fs.writeFileSync(path.join(configDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2));
  } catch (e) {
    console.error(`  ${yellow}⚠${reset} Failed to write manifest: ${e.message}`);
  }
  return manifest;
}

/**
 * A local install's .gitignore line for its patch backups (DD-14):
 * `<runtime dir>/pan-local-patches/` under PAN's marker comment, added once. A
 * project with no .gitignore gets one only when it is a git repository (`.git`
 * directory or worktree file), since elsewhere the file would mean nothing.
 * Journals and pause files stay committable: they are durable project state.
 */
/**
 * The git repository to ask about a project's .gitignore. A dry run installs into a
 * sandbox that holds no .git, so its parent names the real project in
 * PAN_DRY_RUN_GIT_ROOT and the preview makes the same .gitignore decisions as a real run.
 */
function gitRootFor(projectRoot) {
  const fromDryRun = process.env.PAN_DRY_RUN_GIT_ROOT;
  return fromDryRun && fs.existsSync(path.join(fromDryRun, '.git')) ? fromDryRun : projectRoot;
}

function ignoreLocalPatchesDir(projectRoot, dirName) {
  const file = path.join(projectRoot, '.gitignore');
  try {
    const exists = fs.existsSync(file);
    if (!exists && !fs.existsSync(path.join(gitRootFor(projectRoot), '.git'))) return false;
    const next = lib.addGitignoreEntry(exists ? fs.readFileSync(file, 'utf8') : '', `${dirName}/${PATCHES_DIR_NAME}/`);
    if (next === null) return false;
    fs.writeFileSync(file, next);
    console.log(`  ${green}✓${reset} Added ${dirName}/${PATCHES_DIR_NAME}/ to .gitignore (machine-local backups)`);
    return true;
  } catch (err) {
    pushInstallWarning('gitignore', '.gitignore', err);
    return false;
  }
}

/** Uninstall: remove the .gitignore line ignoreLocalPatchesDir added. */
function unignoreLocalPatchesDir(projectRoot, dirName) {
  const file = path.join(projectRoot, '.gitignore');
  try {
    if (!fs.existsSync(file)) return false;
    const next = lib.removeGitignoreEntry(fs.readFileSync(file, 'utf8'), `${dirName}/${PATCHES_DIR_NAME}/`);
    if (next === null) return false;
    // Nothing left but PAN's block, and git does not track the file: the install
    // created it (a project with no .gitignore gets one), so remove it rather than
    // leave an empty file behind.
    if (next.trim() === '' && gitTrackedFiles(gitRootFor(projectRoot), ['.gitignore']).size === 0) {
      fs.rmSync(file, { force: true });
    } else {
      fs.writeFileSync(file, next);
    }
    return true;
  } catch { return false; }
}

/**
 * A project that tracks PAN's installed files in git sees each update as a large
 * tracked diff. When the manifest itself is tracked, say so and print the .gitignore
 * lines that would stop it; whether to track them stays the project's choice.
 */
function printGitignoreHint(targetDir, manifest) {
  const posixPath = (p) => String(p).split(path.sep).join('/');
  try {
    const cwd = process.cwd();
    const rt = path.relative(cwd, targetDir);
    if (!rt || rt.startsWith('..') || path.isAbsolute(rt)) return;
    const manifestRel = posixPath(path.join(rt, MANIFEST_NAME));
    if (!gitTrackedFiles(cwd, [manifestRel]).size) return;
    const lines = lib.gitignoreLinesFor(posixPath(rt), Object.keys((manifest && manifest.files) || {}), MANIFEST_NAME);
    console.log(`  ${cyan}i${reset} ${posixPath(rt)}/ is tracked in git, so this update shows as tracked changes. To keep PAN's files out of git, add to .gitignore (then ${cyan}git rm -r --cached${reset} them):`);
    console.log(lines.map((l) => `      ${dim}${l}${reset}`).join('\n'));
  } catch { /* a hint only */ }
}

/**
 * Which of these files (paths relative to dir) git tracks: one `git ls-files` call
 * for the batch. Not a repository, or no git: none.
 * @returns {Set<string>} the tracked ones, as given
 */
function gitTrackedFiles(dir, relPaths) {
  const tracked = new Set();
  if (relPaths.length === 0) return tracked;
  try {
    const out = require('child_process').execFileSync('git', ['ls-files', '-z', '--', ...relPaths], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
    });
    const listed = new Set(out.split('\0').filter(Boolean).map((p) => path.resolve(dir, p)));
    for (const rel of relPaths) if (listed.has(path.resolve(dir, rel))) tracked.add(rel);
  } catch { /* not a repository, or git missing */ }
  return tracked;
}

/**
 * Detect user-modified PAN files by comparing against install manifest.
 * Backs up modified files to pan-local-patches/ for reapply after update.
 */
function saveLocalPatches(configDir) {
  const manifestPath = path.join(configDir, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) return [];

  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { return []; }

  const patchesDir = path.join(configDir, PATCHES_DIR_NAME);
  const modified = [];
  const externalBackups = {};

  for (const [relPath, originalHash] of Object.entries(manifest.files || {})) {
    // Keys reaching outside configDir — Codex's skills live in ../.agents/skills/ —
    // used to be SKIPPED here, because joining a `..` path under patchesDir would
    // collapse the `..` and write outside the patches tree.
    //
    // Skipping was the wrong half of that trade: those keys are Codex's ONLY command
    // surface, so a Codex user who tuned a skill silently lost the edit on the next
    // upgrade, with no mention in the output and no backup to recover from — while
    // docs/USER-GUIDE.md and docs/AGENTS.md both promise, unqualified, that the
    // installer backs up locally modified files.
    //
    // Back them up under `_external/` with the traversal segments stripped instead.
    // That keeps the containment the guard existed for (the final path cannot escape
    // patchesDir — asserted below) while honouring the promise.
    const segments = relPath.split(/[\\/]/).filter(Boolean);
    const escapes = segments.some(s => s === '..');
    const safeRel = escapes
      ? path.join(EXTERNAL_PATCHES_SUBDIR, ...segments.filter(s => s !== '..' && s !== '.'))
      : relPath;

    const fullPath = path.join(configDir, relPath);
    if (!fs.existsSync(fullPath)) continue;
    // A line-ending-only difference is not a user edit (git autocrlf, editors).
    let current;
    try { current = fs.readFileSync(fullPath); } catch { continue; }
    if (!lib.bytesMatchHashIgnoringEol(current, originalHash)) {
      const backupPath = path.join(patchesDir, safeRel);
      // Defence in depth: never write outside patchesDir, whatever the manifest says.
      const resolvedPatches = path.resolve(patchesDir);
      const resolvedBackup = path.resolve(backupPath);
      if (resolvedBackup !== resolvedPatches && !resolvedBackup.startsWith(resolvedPatches + path.sep)) {
        pushInstallWarning('saveLocalPatches', relPath, new Error('backup path escaped the patches directory — skipped'));
        continue;
      }
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      fs.copyFileSync(fullPath, backupPath);
      modified.push(relPath);
      if (escapes) externalBackups[relPath] = safeRel.split(path.sep).join("/");
    }
  }

  if (modified.length > 0) {
    // A tracked file the project changed is the project's own code: the install is
    // about to replace it in the working tree, so the report names it (DD-15).
    const tracked = gitTrackedFiles(configDir, modified);
    const meta = {
      backed_up_at: new Date().toISOString(),
      from_version: manifest.version,
      files: modified,
      ...(tracked.size > 0 ? { tracked: Object.fromEntries([...tracked].map((f) => [f, true])) } : {}),
      // Files whose manifest key points outside the config dir are stored under
      // _external/ with the traversal stripped, so `files` alone would not locate
      // them. Map logical key -> path within pan-local-patches/ for the restore flow.
      ...(Object.keys(externalBackups).length > 0 ? { external_files: externalBackups } : {}),
    };
    fs.writeFileSync(path.join(patchesDir, 'backup-meta.json'), JSON.stringify(meta, null, 2));
    console.log('  ' + yellow + 'i' + reset + '  Found ' + modified.length + ' locally modified PAN file(s) — backed up to ' + PATCHES_DIR_NAME + '/');
    for (const f of modified) {
      console.log('     ' + dim + f + reset);
    }
  }
  return modified;
}

/**
 * After install, report backed-up patches for user to reapply.
 */
/** Remove `dir` and its subdirectories when they hold no files; a directory with a file stays. */
function removeEmptyDirs(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) if (e.isDirectory()) removeEmptyDirs(path.join(dir, e.name));
  try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* non-fatal */ }
}

function reportLocalPatches(configDir, runtime = 'claude', opts = {}) {
  const patchesDir = path.join(configDir, PATCHES_DIR_NAME);
  const metaPath = path.join(patchesDir, 'backup-meta.json');
  if (!fs.existsSync(metaPath)) return [];

  let meta;
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { return []; }

  // A backup whose changes this version already has is cleared, and one an earlier
  // update made is reported as old, not as a fresh merge to run (field: a 3.27.0
  // backup announced on every install since, its changes long upstream).
  const read = (p) => { try { return fs.readFileSync(p); } catch { return null; } };
  const sorted = lib.classifyPatchBackups(meta,
    (rel) => read(path.join(patchesDir, rel)),
    (rel) => read(path.join(configDir, rel)),
    { savedThisRun: !!opts.savedThisRun });
  if (sorted.resolved.length > 0) {
    for (const f of sorted.resolved) {
      const rel = (meta.external_files && meta.external_files[f]) || f;
      const target = path.resolve(patchesDir, rel);
      if (target.startsWith(path.resolve(patchesDir) + path.sep)) { try { fs.rmSync(target, { force: true }); } catch { /* left in place */ } }
    }
    const keep = new Set(sorted.pending);
    meta.files = sorted.pending;
    if (meta.tracked) meta.tracked = Object.fromEntries(Object.entries(meta.tracked).filter(([f]) => keep.has(f)));
    if (meta.external_files) meta.external_files = Object.fromEntries(Object.entries(meta.external_files).filter(([f]) => keep.has(f)));
  }
  if (sorted.pending.length === 0) {
    try { fs.rmSync(metaPath, { force: true }); } catch { /* non-fatal */ }
    removeEmptyDirs(patchesDir);
    if (sorted.resolved.length > 0) {
      console.log('  ' + green + '✓' + reset + ' Cleared the patch backup from v' + meta.from_version + ': this version already has its changes');
    }
    return [];
  }
  if (sorted.stale) { meta.stale = true; meta.stale_checked_by = pkg.version; }
  if (sorted.resolved.length > 0 || sorted.stale) {
    try { fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2)); } catch { /* non-fatal */ }
  }

  if (meta.files && meta.files.length > 0) {
    // Copilot uses the same flat /pan-<name> form as OpenCode; it previously fell
    // through to Claude's '/pan:patches', a command form that does not exist there.
    const reapplyCommand = (runtime === 'opencode' || runtime === 'copilot' || runtime === 'pi')
      ? '/pan-patches'
      : runtime === 'codex'
        ? '$pan-patches'
        : '/pan:patches';
    if (sorted.stale) {
      const saved = meta.backed_up_at ? ' on ' + String(meta.backed_up_at).slice(0, 10) : '';
      console.log('');
      console.log('  ' + yellow + 'Old patch backup' + reset + ' (from v' + meta.from_version + ', saved' + saved + ' by an earlier update, never cleared):');
      for (const f of meta.files) console.log('     ' + dim + f + reset);
      console.log('  These differ from v' + pkg.version + '. If you merged them by hand or no longer want them,');
      console.log('  delete ' + cyan + PATCHES_DIR_NAME + '/' + reset + ' and this note stops. Merging v' + meta.from_version + ' copies into');
      console.log('  this version can undo fixes made since; compare first (' + reapplyCommand + ' shows each diff).');
      console.log('');
      return meta.files;
    }
    console.log('');
    console.log('  ' + yellow + 'Local patches detected' + reset + ' (from v' + meta.from_version + '):');
    for (const f of meta.files) {
      console.log('     ' + cyan + f + reset);
    }
    console.log('');
    console.log('  Your modifications are saved in ' + cyan + PATCHES_DIR_NAME + '/' + reset);
    console.log('  Run ' + cyan + reapplyCommand + reset + ' to merge them into the new version.');
    console.log('  Or manually compare and merge the files.');
    console.log('');
    const trackedFiles = meta.files.filter((f) => meta.tracked && meta.tracked[f] === true);
    if (trackedFiles.length > 0) {
      console.log('  ' + red + '⚠ WARNING: PAN replaced ' + trackedFiles.length + ' file(s) git tracks that this project had changed:' + reset);
      for (const f of trackedFiles) console.log('     ' + red + f + reset);
      console.log('  ' + red + 'Your working tree now differs from your commits there. Run ' + reapplyCommand + ' before you commit,' + reset);
      console.log('  ' + red + 'or keep the new version and commit it on purpose (git diff shows what changed).' + reset);
      console.log('');
    }
  }
  return meta.files || [];
}

/**
 * Resolve where a runtime's MCP registration file lives, per MCP_REGISTRATION.
 *
 * Returns null when this runtime/scope combination is deliberately not written
 * (see the table's `register` flag and the claude-global note). `targetDir` is
 * the runtime's config dir (.claude/, .github/, .gemini/, .opencode/ …).
 *
 * The important asymmetry: Claude's project surface is `.mcp.json` at the REPO
 * ROOT, not inside `.claude/`. Every other runtime keeps its MCP config inside
 * its own config dir, so only Claude escapes targetDir.
 */
function mcpConfigPathFor(runtime, isGlobal, targetDir) {
  const spec = lib.MCP_REGISTRATION[runtime];
  if (!spec || !spec.register) return null;
  if (runtime === 'claude') {
    // No global path by design — ~/.claude.json is a per-project-keyed user file.
    return isGlobal ? null : path.join(process.cwd(), spec.localPath);
  }
  const rel = isGlobal ? spec.globalPath : spec.localPath;
  if (!rel) return null;
  return path.join(targetDir, rel);
}

/**
 * Register PAN's MCP bridge for one runtime, non-destructively.
 *
 * Reuses readSettings() so an existing-but-unusable config is distinguished from
 * an absent one (null vs {}) — the distinction that exists because an earlier
 * installer destroyed unparseable settings files. An unusable file is left
 * ALONE and reported; PAN never rewrites JSON it could not parse.
 *
 * Codex gets a printed TOML snippet rather than a write (MCP_REGISTRATION.codex
 * records why). Gemini/OpenCode share a settings file PAN already writes, so the
 * merge preserves everything else in it.
 */
function registerMcpServer(runtime, isGlobal, targetDir) {
  const spec = lib.MCP_REGISTRATION[runtime];
  if (!spec) return;

  // Absolute paths into the core copy this install just wrote.
  const coreDir = path.join(targetDir, 'pan-wizard-core');
  const serverPath = path.join(coreDir, 'mcp', 'server.cjs');
  const enginePath = path.join(coreDir, 'bin', 'pan-tools.cjs');
  // A global install serves many projects, so it must NOT pin PAN_PROJECT_ROOT;
  // the server falls back to process.cwd() per project. Local installs pin it.
  const projectRoot = isGlobal ? null : process.cwd();

  if (!fs.existsSync(serverPath)) {
    pushInstallWarning('mcpRegister', serverPath, new Error('MCP server missing; skipped registration'));
    return;
  }

  if (!spec.register) {
    const snippet = lib.buildCodexMcpSnippet(serverPath, enginePath, projectRoot);
    const where = displayPath(path.join(targetDir, 'config.toml'));
    console.log(`  ${cyan}i${reset} MCP: add PAN to ${where} by hand (TOML is not safely mergeable):`);
    console.log(snippet.split('\n').map((l) => `      ${dim}${l}${reset}`).join('\n'));
    return;
  }

  const configPath = mcpConfigPathFor(runtime, isGlobal, targetDir);
  if (!configPath) {
    if (runtime === 'claude' && isGlobal) {
      console.log(`  ${cyan}i${reset} MCP: run ${cyan}claude mcp add pan --scope user -- node "${serverPath}"${reset} to register globally`);
    }
    return;
  }

  const existing = readSettings(configPath);
  if (existing === null) {
    // Exists but unparseable — do not touch it.
    pushInstallWarning('mcpRegister', configPath, new Error('config exists but is not valid JSON; left untouched'));
    console.log(`  ${yellow}✗${reset} MCP: ${displayPath(configPath)} is not valid JSON — left untouched, register PAN by hand`);
    return;
  }

  try {
    const entry = lib.buildMcpServerEntry(runtime, serverPath, enginePath, projectRoot);
    // An entry that already starts this server is kept as the project wrote it: the
    // file stays byte-identical (relative paths are not rewritten to absolute ones).
    if (lib.isEquivalentMcpEntry(lib.currentMcpEntry(existing, runtime), entry, isGlobal ? targetDir : process.cwd())) {
      console.log(`  ${green}✓${reset} MCP server already registered (${displayPath(configPath)}, kept as it is)`);
      return;
    }
    const merged = lib.mergeMcpRegistration(existing, runtime, entry);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(merged, null, 2) + '\n');
    console.log(`  ${green}✓${reset} Registered MCP server (${displayPath(configPath)})`);
    if (runtime === 'claude') {
      console.log(`      ${dim}Claude prompts once to approve a project-scoped server.${reset}`);
    }
  } catch (e) {
    pushInstallWarning('mcpRegister', configPath, e);
  }
}

function install(isGlobal, runtime = 'claude') {
  const isOpencode = runtime === 'opencode';
  const isGemini = runtime === 'gemini';
  const isCodex = runtime === 'codex';
  const isCopilot = runtime === 'copilot';
  const isPi = runtime === 'pi';
  const dirName = getDirName(runtime);
  const src = path.join(__dirname, '..');

  // Get the target directory based on runtime and install type
  const targetDir = isGlobal
    ? getGlobalDir(runtime, explicitConfigDir)
    : path.join(process.cwd(), dirName);
  // Read before this install writes its own: on an update the settings hold PAN's edits.
  const isUpdate = fs.existsSync(path.join(targetDir, MANIFEST_NAME));

  const locationLabel = isGlobal
    ? targetDir.replace(os.homedir(), '~')
    : targetDir.replace(process.cwd(), '.');

  // Path prefix for file references in markdown content
  // For global installs: use full path
  // For local installs: use relative
  const pathPrefix = isGlobal
    ? `${targetDir.replace(/\\/g, '/')}/`
    : `./${dirName}/`;

  let runtimeLabel = 'Claude Code';
  if (isOpencode) runtimeLabel = 'OpenCode';
  if (isGemini) runtimeLabel = 'Gemini';
  if (isCodex) runtimeLabel = 'Codex';
  if (isCopilot) runtimeLabel = 'GitHub Copilot CLI';
  if (isPi) runtimeLabel = 'Pi';

  // Guard: never install into the PAN source repository itself (or any subdir)
  if (isInsideSourceRepo(process.cwd())) {
    console.error(`\n  ${red}✗${reset} Refusing to install PAN into its own source repository.`);
    console.error(`  Run the installer from your target project directory instead.\n`);
    console.error(`  Example: cd /path/to/my-project && node ${path.resolve(__dirname, 'install.js')} --claude --local\n`);
    process.exit(1);
  }

  console.log(`  Installing for ${cyan}${runtimeLabel}${reset} to ${cyan}${locationLabel}${reset}\n`);

  // Claude commands the project keeps user-invoked only (DD-12): the flag, plus the
  // project's .planning/config.json for a local install (a global install serves
  // every project, so it takes the flag only). Default: none. The flag's names are
  // recorded in the manifest, so a reinstall without the flag (as /pan:update runs it)
  // keeps them; `--user-invoked-only none` clears them.
  claudeUserInvokedOnlyFlagNames = runtime !== 'claude' ? []
    : userInvokedOnlyFlag.given ? userInvokedOnlyFlag.names
      : recordedUserInvokedOnly(targetDir);
  claudeUserInvokedOnly = new Set(runtime === 'claude'
    ? [...claudeUserInvokedOnlyFlagNames, ...(isGlobal ? [] : lib.readUserInvokedOnly(process.cwd()))]
    : []);
  if (claudeUserInvokedOnly.size > 0) {
    console.log(`  ${dim}User-invoked only (the model cannot start them): ${[...claudeUserInvokedOnly].sort().map((n) => `/pan:${n}`).join(', ')}${reset}\n`);
  }

  // Early writability check — fail fast before any file operations
  try {
    fs.mkdirSync(targetDir, { recursive: true });
    const probe = path.join(targetDir, '.pan-write-test');
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
  } catch (e) {
    console.error(`  ${red}✗${reset} Cannot write to ${locationLabel}: ${e.message}`);
    console.error(`  Check directory permissions and try again.`);
    process.exit(1);
  }

  // Track installation failures
  const failures = [];

  // Save any locally modified PAN files before they get wiped
  const patchesSavedThisRun = saveLocalPatches(targetDir).length > 0;

  // Clean up orphaned files from previous versions
  cleanupOrphanedFiles(targetDir);

  // OpenCode uses commands/ (flat), Codex uses skills/, Claude/Gemini use commands/pan/
  try {
    if (unifiedSkills) {
      // ADR-0028 Phase 1: every runtime consumes one runtime-neutral (Claude via the skills/ mirror below)
      // .agents/skills/ tree; the proprietary command surface is swept so
      // commands don't resolve twice.
      const skillsDir = getCodexSkillsRoot(isGlobal);
      const agentsRoot = path.dirname(skillsDir);
      const corePrefix = isGlobal
        ? `${agentsRoot.replace(/\\/g, '/')}/`
        : './.agents/';

      // ADR-0028 Phase 2: shared runtime-neutral core. Skills resolve
      // pan-tools against this copy regardless of which runtime installed
      // last; the per-runtime core remains for agents/hooks.
      const sharedCoreDest = path.join(agentsRoot, 'pan-wizard-core');
      copySharedCore(path.join(src, 'pan-wizard-core'), sharedCoreDest, corePrefix, pathPrefix, runtime);
      // With its newline, as the per-runtime core writes it: `/pan:update` cats the file
      // and prints the runtime flag next, which glued onto a bare version.
      try { fs.writeFileSync(path.join(sharedCoreDest, 'VERSION'), pkg.version + '\n'); } catch { /* non-fatal */ }
      // `/pan:update` points at the changelog beside VERSION, so the shared core carries it too.
      try { fs.copyFileSync(path.join(src, 'CHANGELOG.md'), path.join(sharedCoreDest, 'CHANGELOG.md')); } catch { /* non-fatal */ }

      // Canonical agent-definition reference copies (ADR-0028 agent-ref
      // canonicalization): shared content references these instead of the
      // runtime's agents dir, whose files carry runtime-specific formats.
      // These are reading material for agents, not runtime registrations —
      // the per-runtime installed agents still drive subagent spawning.
      try {
        const agentsRefDir = path.join(sharedCoreDest, 'agents');
        fs.mkdirSync(agentsRefDir, { recursive: true });
        const agentsSrc = path.join(src, 'agents');
        for (const f of fs.readdirSync(agentsSrc).filter(n => n.endsWith('.md'))) {
          // Shared with the Agent Plugins bundle builder (install-lib).
          const content = lib.rewriteAgentReferenceCopy(fs.readFileSync(path.join(agentsSrc, f), 'utf8'), corePrefix);
          fs.writeFileSync(path.join(agentsRefDir, f), content);
        }
      } catch (e) {
        pushInstallWarning('unifiedAgentRefs', 'pan-wizard-core/agents', e);
      }
      console.log(`  ${green}✓${reset} Installed shared pan-wizard-core to ${isGlobal ? '~/.agents/' : '.agents/'}`);

      const panSrc = stageCommandSource(src);
      copyCommandsAsUnifiedSkills(panSrc, skillsDir, 'pan', pathPrefix, corePrefix, runtime);
      sweepProprietaryCommandSurfaces(targetDir, runtime);

      const installedSkillNames = listCodexSkillNames(skillsDir);
      if (installedSkillNames.length > 0) {
        const label = isGlobal ? '~/.agents/skills/' : '.agents/skills/';
        console.log(`  ${green}✓${reset} Installed ${installedSkillNames.length} unified skills to ${label} (ADR-0028)`);
      } else {
        failures.push('.agents/skills/pan-* (unified)');
      }

      // Claude Code is the one target runtime that does not read the shared tree
      // (R32): without this copy the sweep above leaves it with no PAN commands.
      if (runtime === 'claude') {
        const mirrored = mirrorUnifiedSkillsForClaude(skillsDir, targetDir, 'pan');
        if (mirrored > 0 && mirrored === installedSkillNames.length) {
          console.log(`  ${green}✓${reset} Mirrored ${mirrored} unified skills to skills/ (Claude Code does not read .agents/skills/)`);
        } else {
          failures.push('skills/pan-* (Claude copy of the unified tree)');
        }
      }
    } else if (isOpencode) {
      // OpenCode: flat structure in commands/ directory. Plural since
      // OpenCode 2026 releases — singular command/ is back-compat only.
      const commandDir = path.join(targetDir, 'commands');
      fs.mkdirSync(commandDir, { recursive: true });

      // Copy commands/pan/*.md as commands/pan-*.md (flatten structure)
      const panSrc = stageCommandSource(src);
      copyFlattenedCommands(panSrc, commandDir, 'pan', pathPrefix, runtime);

      // Upgrade path: remove PAN files left in the legacy singular command/
      // directory by older installs so commands don't resolve twice.
      const legacyCommandDir = path.join(targetDir, 'command');
      if (fs.existsSync(legacyCommandDir)) {
        for (const file of fs.readdirSync(legacyCommandDir)) {
          if (file.startsWith('pan-') && file.endsWith('.md')) {
            try { fs.unlinkSync(path.join(legacyCommandDir, file)); } catch {}
          }
        }
      }

      if (verifyInstalled(commandDir, 'commands/pan-*')) {
        const count = fs.readdirSync(commandDir).filter(f => f.startsWith('pan-')).length;
        console.log(`  ${green}✓${reset} Installed ${count} commands to commands/`);
      } else {
        failures.push('commands/pan-*');
      }
    } else if (isPi) {
      // Pi: each prompts/pan-<name>.md is the command /pan-<name>. Prompt templates and
      // not skills: oppi's system prompt leaves Pi's skill list out.
      const promptsDir = path.join(targetDir, 'prompts');
      copyFlattenedCommands(stageCommandSource(src), promptsDir, 'pan', pathPrefix, runtime);
      if (verifyInstalled(promptsDir, 'prompts/pan-*')) {
        const count = fs.readdirSync(promptsDir).filter(f => f.startsWith('pan-')).length;
        console.log(`  ${green}✓${reset} Installed ${count} commands to prompts/`);
      } else {
        failures.push('prompts/pan-*');
      }
    } else if (isCodex) {
      // Codex reads skills from the shared .agents/skills tree (repo or user
      // scope) — $CODEX_HOME/skills is no longer a read location (2026-06).
      const skillsDir = getCodexSkillsRoot(isGlobal);
      const panSrc = stageCommandSource(src);
      copyCommandsAsCodexSkills(panSrc, skillsDir, 'pan', pathPrefix, runtime);

      // Upgrade path: remove pan-* skills left in the legacy .codex/skills/
      // location by older installs (dead directory for current Codex).
      const legacySkillsDir = path.join(targetDir, 'skills');
      if (fs.existsSync(legacySkillsDir)) {
        for (const entry of fs.readdirSync(legacySkillsDir, { withFileTypes: true })) {
          if (entry.isDirectory() && entry.name.startsWith('pan-')) {
            try { fs.rmSync(path.join(legacySkillsDir, entry.name), { recursive: true }); } catch {}
          }
        }
      }

      const installedSkillNames = listCodexSkillNames(skillsDir);
      if (installedSkillNames.length > 0) {
        const label = isGlobal ? '~/.agents/skills/' : '.agents/skills/';
        console.log(`  ${green}✓${reset} Installed ${installedSkillNames.length} skills to ${label}`);
      } else {
        failures.push('.agents/skills/pan-*');
      }
    } else if (isCopilot) {
      const skillsDir = path.join(targetDir, 'skills');
      const panSrc = stageCommandSource(src);
      copyCommandsAsCopilotSkills(panSrc, skillsDir, 'pan', pathPrefix, runtime);
      const installedSkills = fs.readdirSync(skillsDir, { withFileTypes: true })
        .filter(e => e.isDirectory() && e.name.startsWith('pan-'));
      if (installedSkills.length > 0) {
        console.log(`  ${green}✓${reset} Installed ${installedSkills.length} skills to skills/`);
      } else {
        failures.push('skills/pan-*');
      }
    } else {
      // Claude Code & Gemini: nested structure in commands/ directory
      const commandsDir = path.join(targetDir, 'commands');
      fs.mkdirSync(commandsDir, { recursive: true });

      const panSrc = stageCommandSource(src);
      const panDest = path.join(commandsDir, 'pan');
      copyWithPathReplacement(panSrc, panDest, pathPrefix, runtime, true);
      if (verifyInstalled(panDest, 'commands/pan')) {
        console.log(`  ${green}✓${reset} Installed commands/pan`);
      } else {
        failures.push('commands/pan');
      }

      // Claude Code discovers a skill only as a skills/<name>/SKILL.md directory:
      // its skills documentation lists no flat-file form, and the loader it ships
      // (2.1.280, read 2026-09-23) reads <skills>/<entry>/SKILL.md for every entry
      // and drops anything else. So the flat skills/pan-*.md shims v2.10.0 (E-5)
      // wrote here were never loaded. Nothing replaces them: the commands above
      // already reach the model the way skills do (a command file and a skill
      // "both create /deploy and work the same way", code.claude.com/docs/en/skills).
      // The sweep removes the shims older installs left, and the skill
      // directories a previous --unified-skills install mirrored, so no command
      // resolves twice (reality check 2026-09-22, R33).
      if (runtime === 'claude') {
        const swept = sweepClaudePanSkills(targetDir);
        if (swept > 0) {
          console.log(`  ${green}✓${reset} Removed ${swept} legacy PAN entries from skills/`);
        }
      }
    }
  } catch (e) {
    console.error(`  ${yellow}✗${reset} Commands install failed: ${e.message}`);
    failures.push('commands');
  }

  // Copy pan-wizard-core skill with path replacement
  try {
    const skillSrc = path.join(src, 'pan-wizard-core');
    const skillDest = path.join(targetDir, 'pan-wizard-core');
    copyWithPathReplacement(skillSrc, skillDest, pathPrefix, runtime);

    // v3.7.0+ self-improvement loop two-tier delivery:
    // learnings/universal/ ships to all 6 runtimes (consumed by user-project workflows).
    // learnings/internal/ stays source-only — strip it from the installed copy.
    // Spec: docs/specs/self_improvement_loop_featureai.md §3.6
    const internalLearningsDir = path.join(skillDest, 'learnings', 'internal');
    if (fs.existsSync(internalLearningsDir)) {
      try {
        fs.rmSync(internalLearningsDir, { recursive: true, force: true });
      } catch (err) {
        // Surface it: a failed strip would ship source-only internal learnings.
        if (err.code !== 'ENOENT') pushInstallWarning('stripInternalLearnings', 'learnings/internal', err);
      }
    }
    // The index lists those topics too — strip it here as well, or the metadata
    // ships even though the files did not.
    stripInternalFromLearningsIndex(path.join(skillDest, 'learnings', 'index.json'));

    if (verifyInstalled(skillDest, 'pan-wizard-core')) {
      console.log(`  ${green}✓${reset} Installed pan-wizard-core`);
    } else {
      failures.push('pan-wizard-core');
    }
  } catch (e) {
    console.error(`  ${yellow}✗${reset} pan-wizard-core install failed: ${e.message}`);
    failures.push('pan-wizard-core');
  }

  // Register the MCP bridge now that pan-wizard-core (which contains mcp/) has
  // landed — the registration points at files inside it, so it must come after.
  registerMcpServer(runtime, isGlobal, targetDir);

  // Copy agents to agents directory
  try {
    const agentsSrc = path.join(src, 'agents');
    if (fs.existsSync(agentsSrc)) {
      const agentsDest = path.join(targetDir, 'agents');
      fs.mkdirSync(agentsDest, { recursive: true });

      // Remove old PAN agents (pan-*.md, pan-*.agent.md, pan-*.toml) before copying new ones
      if (fs.existsSync(agentsDest)) {
        for (const file of fs.readdirSync(agentsDest)) {
          if (file.startsWith('pan-') && (file.endsWith('.md') || file.endsWith('.toml'))) {
            fs.unlinkSync(path.join(agentsDest, file));
          }
        }
      }

      // Copy new agents
      const agentEntries = fs.readdirSync(agentsSrc, { withFileTypes: true });
      for (const entry of agentEntries) {
        if (entry.isFile() && entry.name.endsWith('.md')) {
          let content = fs.readFileSync(path.join(agentsSrc, entry.name), 'utf8');
          // Always replace ~/.claude/ as it is the source of truth in the repo
          const dirRegex = /~\/\.claude\//g;
          content = content.replace(dirRegex, pathPrefix);
          // As in copyWithPathReplacement: no `pan-tools` bin is on PATH.
          content = content.replace(/\bpan-tools\b(?=\s+[a-z])/g, `node ${pathPrefix}pan-wizard-core/bin/pan-tools.cjs`);
          content = lib.rewriteAgentFileRefs(content, runtime, pathPrefix);
          content = processAttribution(content, getCommitAttribution(runtime));
          // Codex custom agents are standalone TOML files (2026-06 format);
          // markdown in .codex/agents/ is not recognized. Handle before
          // stripThinkingFrontmatter so `effort:` survives to be mapped to
          // Codex's native model_reasoning_effort field.
          if (isCodex) {
            // Rewrite /pan:command mentions to Codex's $pan-command syntax before
            // TOML conversion — the command/skill path already does this, but the
            // agent path previously shipped invalid /pan: invocations in
            // developer_instructions (audit L3).
            const toml = convertClaudeAgentToCodexToml(
              convertSlashCommandsToCodexSkillMentions(stripSubTags(content))
            );
            if (toml) {
              const tomlName = entry.name.replace(/\.md$/, '.toml');
              fs.writeFileSync(path.join(agentsDest, tomlName), toml);
            }
            continue;
          }
          // E-3 (per-runtime): strip unsupported thinking frontmatter and inject
          // prose preamble for runtimes without native extended thinking.
          content = stripThinkingFrontmatter(content, runtime);
          // Convert frontmatter for runtime compatibility
          if (isOpencode) {
            content = convertClaudeToOpencodeFrontmatter(content);
          } else if (isGemini) {
            content = convertClaudeToGeminiAgent(content);
          } else if (isCopilot) {
            content = convertClaudeToCopilotAgent(content);
          } else if (isPi) {
            content = lib.convertClaudeToPiAgent(content);
          }
          // Copilot CLI uses .agent.md extension; others use .md
          const destName = isCopilot
            ? entry.name.replace(/\.md$/, '.agent.md')
            : entry.name;
          fs.writeFileSync(path.join(agentsDest, destName), content);
        }
      }
      if (verifyInstalled(agentsDest, 'agents')) {
        console.log(`  ${green}✓${reset} Installed agents`);
      } else {
        failures.push('agents');
      }
    }
  } catch (e) {
    console.error(`  ${yellow}✗${reset} Agents install failed: ${e.message}`);
    failures.push('agents');
  }

  // Copy CHANGELOG.md
  try {
    const changelogSrc = path.join(src, 'CHANGELOG.md');
    const changelogDest = path.join(targetDir, 'pan-wizard-core', 'CHANGELOG.md');
    if (fs.existsSync(changelogSrc)) {
      fs.copyFileSync(changelogSrc, changelogDest);
      if (verifyFileInstalled(changelogDest, 'CHANGELOG.md')) {
        console.log(`  ${green}✓${reset} Installed CHANGELOG.md`);
      } else {
        failures.push('CHANGELOG.md');
      }
    }
  } catch (e) {
    console.error(`  ${yellow}✗${reset} CHANGELOG install failed: ${e.message}`);
    failures.push('CHANGELOG.md');
  }

  // Write VERSION file (with upgrade/same/downgrade detection)
  try {
    const versionDest = path.join(targetDir, 'pan-wizard-core', 'VERSION');
    let versionMsg = `${pkg.version}`;
    try {
      const prev = fs.readFileSync(versionDest, 'utf8').trim();
      if (prev && prev !== pkg.version) {
        versionMsg = `${prev} → ${pkg.version}`;
      } else if (prev === pkg.version) {
        versionMsg = `${pkg.version} (reinstall)`;
      }
    } catch (_) { /* first install */ }
    fs.writeFileSync(versionDest, pkg.version + '\n');
    if (verifyFileInstalled(versionDest, 'VERSION')) {
      console.log(`  ${green}✓${reset} Wrote VERSION (${versionMsg})`);
    } else {
      failures.push('VERSION');
    }
  } catch (e) {
    console.error(`  ${yellow}✗${reset} VERSION write failed: ${e.message}`);
    failures.push('VERSION');
  }

  {
    // Write package.json to force CommonJS mode for PAN scripts — for ALL
    // runtimes, INCLUDING Codex. The shipped hooks use require(); without this
    // marker Node walks up to the project's package.json and, in a
    // "type":"module" project, crashes every hook with "require is not defined"
    // (H1, ADR audit 2026-08). The uninstall step (see "Remove PAN package.json")
    // removes this marker for any runtime, so writing it for Codex is symmetric.
    try {
      const pkgJsonDest = path.join(targetDir, 'package.json');
      if (isPi && fs.existsSync(pkgJsonDest) && fs.readFileSync(pkgJsonDest, 'utf8').replace(/\s+/g, '') !== '{"type":"commonjs"}') {
        // Pi's agent directory is also where a user keeps extensions with dependencies.
        // PAN's core and hook scripts get the marker in their own directories, where it wins.
        fs.writeFileSync(path.join(targetDir, 'pan-wizard-core', 'package.json'), '{"type":"commonjs"}\n');
        fs.mkdirSync(path.join(targetDir, 'hooks'), { recursive: true });
        const hooksPkg = path.join(targetDir, 'hooks', 'package.json');
        let mine = {};
        try { mine = JSON.parse(fs.readFileSync(hooksPkg, 'utf8')); } catch { /* absent or unreadable */ }
        fs.writeFileSync(hooksPkg, Object.keys(mine).some((k) => k !== 'type') ? JSON.stringify({ ...mine, type: 'commonjs' }, null, 2) + '\n' : '{"type":"commonjs"}\n');
        console.log(`  ${green}✓${reset} Kept your package.json; wrote one beside PAN's core and one beside its hooks (CommonJS mode)`);
      } else {
        fs.writeFileSync(pkgJsonDest, '{"type":"commonjs"}\n');
        console.log(`  ${green}✓${reset} Wrote package.json (CommonJS mode)`);
      }
    } catch (e) {
      console.error(`  ${yellow}✗${reset} package.json write failed: ${e.message}`);
      failures.push('package.json');
    }
  }

  if (!isOpencode) {
    // Copy hooks from dist/ (bundled with dependencies)
    // Hooks are supported by Claude Code, Gemini, Copilot CLI, and (since
    // 2026-06) Codex via .codex/hooks.json. OpenCode has no hook support; Pi's are run by PAN's extension.
    // Template paths for the target runtime (replaces '.claude' with correct config dir)
    try {
      const hooksSrc = path.join(src, 'hooks', 'dist');
      if (fs.existsSync(hooksSrc)) {
        const hooksDest = path.join(targetDir, 'hooks');
        fs.mkdirSync(hooksDest, { recursive: true });
        const hookEntries = fs.readdirSync(hooksSrc);
        const configDirReplacement = getConfigDirFromHome(runtime, isGlobal);
        for (const entry of hookEntries) {
          const srcFile = path.join(hooksSrc, entry);
          const destFile = path.join(hooksDest, entry);
          // Read straight through rather than statSync-then-read. hooks/dist is flat,
          // so "not a regular file" is a skip, and letting the read itself report that
          // closes the check-then-use gap CodeQL flagged (js/file-system-race).
          try {
            // Template .js files to replace '.claude' with runtime-specific config dir.
            // '.claude' plays two roles in the hooks: home-anchored (cache dir,
            // global VERSION → machine-global config dir) and project-anchored
            // (project VERSION → per-project config dir). Templating both with a
            // single token planted a stray ~/.github (Copilot --local) and a dead
            // project VERSION check (Copilot --global), since Copilot's global dir
            // is .copilot but its project dir is .github (audit L37). Resolve each
            // role independently and context-anchored so it's correct in both modes.
            if (entry.endsWith('.js')) {
              let content = fs.readFileSync(srcFile, 'utf8');
              const homeDirToken = getConfigDirFromHome(runtime, true); // machine-global config dir
              const projectDirToken = `'${getDirName(runtime)}'`;        // per-project config dir
              content = content.replace(/(join\(\s*homeDir\s*,\s*)'\.claude'/g, `$1${homeDirToken}`);
              content = content.replace(/(join\(\s*cwd\s*,\s*)'\.claude'/g, `$1${projectDirToken}`);
              // Fallback for any unanchored '.claude' occurrences.
              content = content.replace(/'\.claude'/g, configDirReplacement);
              fs.writeFileSync(destFile, content);
            } else {
              fs.copyFileSync(srcFile, destFile);
            }
          } catch (e) {
            // A directory (EISDIR, or EPERM for a copy on Windows) or an entry that
            // vanished between readdir and read (ENOENT) is simply not a hook — skip
            // it. Anything else is a real failure and belongs to the outer handler.
            if (e.code !== 'EISDIR' && e.code !== 'ENOENT' && e.code !== 'EPERM') throw e;
          }
        }
        if (verifyInstalled(hooksDest, 'hooks')) {
          console.log(`  ${green}✓${reset} Installed hooks (bundled)`);
        } else {
          failures.push('hooks');
        }
      }
    } catch (e) {
      console.error(`  ${yellow}✗${reset} Hooks install failed: ${e.message}`);
      failures.push('hooks');
    }
  }

  // Native Claude Code workflows (2026-06): deterministic orchestration
  // scripts for PAN's fan-out-shaped protocols. Claude-only — no other
  // runtime has an equivalent discovery surface.
  if (runtime === 'claude') {
    try {
      const workflowsDir = path.join(targetDir, 'workflows');
      fs.mkdirSync(workflowsDir, { recursive: true });
      // Upgrade path: a script renamed or removed since the last install would
      // otherwise survive the rewrite below. (This sweep used to sit inside the
      // retired skill-shim step, so --unified-skills installs never ran it.)
      for (const file of fs.readdirSync(workflowsDir)) {
        if (file.startsWith('pan-') && file.endsWith('.js')) {
          try { fs.unlinkSync(path.join(workflowsDir, file)); } catch (err) { pushInstallWarning('staleCleanup', file, err); }
        }
      }
      const scripts = lib.buildNativeWorkflowScripts();
      for (const { name, content } of scripts) {
        fs.writeFileSync(path.join(workflowsDir, name), content);
      }
      console.log(`  ${green}✓${reset} Installed ${scripts.length} native workflows to workflows/`);
    } catch (e) {
      pushInstallWarning('nativeWorkflows', 'workflows/pan-*', e);
    }
  }

  // OpenCode plugin (memory optimisation O12). OpenCode runs no command hooks, but a
  // plugin can add to the prompt it compacts a session with; PAN's keeps the phase
  // in flight through a compaction, as hooks/pan-state-reinject.js does on the other
  // hosts. CommonJS, beside the package.json written above.
  if (isOpencode) {
    try {
      const pluginsDir = path.join(targetDir, 'plugins');
      fs.mkdirSync(pluginsDir, { recursive: true });
      fs.copyFileSync(path.join(src, 'pan-wizard-core', 'opencode', OPENCODE_PLUGIN_FILE), path.join(pluginsDir, OPENCODE_PLUGIN_FILE));
      console.log(`  ${green}✓${reset} Installed the PAN plugin to plugins/ (keeps PAN's position through compaction)`);
    } catch (e) {
      pushInstallWarning('opencodePlugin', `plugins/${OPENCODE_PLUGIN_FILE}`, e);
    }
  }

  // Pi extension (ADR-0055): the Task and AskUserQuestion tools PAN's workflows call,
  // and Pi's events wired to the hook scripts installed above. A failed copy is a failed
  // install: without it no PAN command can start an agent.
  if (isPi) {
    try {
      const extensionsDir = path.join(targetDir, 'extensions');
      fs.mkdirSync(extensionsDir, { recursive: true });
      fs.copyFileSync(path.join(src, 'pan-wizard-core', 'pi', PI_EXTENSION_FILE), path.join(extensionsDir, PI_EXTENSION_FILE));
      console.log(`  ${green}✓${reset} Installed the PAN extension to extensions/ (agents, questions, hooks)`);
    } catch (e) {
      console.error(`  ${yellow}✗${reset} Extension install failed: ${e.message}`);
      failures.push(`extensions/${PI_EXTENSION_FILE}`);
    }
  }

  if (failures.length > 0) {
    console.error(`\n  ${yellow}Installation incomplete!${reset} Failed: ${failures.join(', ')}`);
    process.exit(1);
  }

  // Write file manifest for future modification detection
  const manifest = writeManifest(targetDir, runtime, isGlobal);
  console.log(`  ${green}✓${reset} Wrote file manifest (${MANIFEST_NAME})`);
  if (!isGlobal) printGitignoreHint(targetDir, manifest);

  // AGENTS.md universal rules layer (ADR-0028 Phase 3): contribute one
  // marker-fenced PAN section to the project's AGENTS.md (read natively by
  // Codex, OpenCode and Copilot), and bridge CLAUDE.md to it via @AGENTS.md for the
  // Claude runtime. Project-scoped — local installs only; user content
  // outside the markers is never touched.
  if (!isGlobal) {
    try {
      const agentsMdPath = path.join(process.cwd(), 'AGENTS.md');
      let agentsExisting = null;
      try { agentsExisting = fs.readFileSync(agentsMdPath, 'utf8'); } catch { /* absent */ }
      if (lib.sectionState(agentsExisting, 'agents') === 'edited') {
        // The project rewrote PAN's section for itself: an update must not put PAN's
        // generic text back over it (field report, 2026-10-21).
        console.log(`  ${yellow}!${reset} AGENTS.md: kept the PAN section this project edited. To take PAN's current text, delete the section between the PAN WIZARD markers and run the installer again.`);
      } else {
        const agentsNext = lib.upsertAgentsMdSection(agentsExisting, lib.buildAgentsMdSection({ mode: lib.readRoutingMode(process.cwd()) }));
        if (agentsNext === agentsExisting) {
          console.log(`  ${green}✓${reset} AGENTS.md (PAN section) is current`);
        } else {
          fs.writeFileSync(agentsMdPath, agentsNext);
          console.log(`  ${green}✓${reset} ${agentsExisting === null ? 'Created' : 'Updated'} AGENTS.md (PAN section)`);
        }
      }

      if (runtime === 'claude') {
        const claudeMdPath = path.join(process.cwd(), 'CLAUDE.md');
        let claudeExisting = null;
        try { claudeExisting = fs.readFileSync(claudeMdPath, 'utf8'); } catch { /* absent */ }
        const bridged = lib.ensureClaudeMdImport(claudeExisting);
        if (lib.sectionState(claudeExisting, 'claude') === 'edited') {
          console.log(`  ${yellow}!${reset} CLAUDE.md: kept the PAN block this project edited (the @AGENTS.md import and compact instructions).`);
        } else if (bridged !== claudeExisting) {
          fs.writeFileSync(claudeMdPath, bridged);
          console.log(`  ${green}✓${reset} Bridged CLAUDE.md to AGENTS.md (@AGENTS.md import)`);
        }
      }
    } catch (e) {
      pushInstallWarning('agentsMd', 'AGENTS.md', e);
    }
  }

  // The patch backups are machine-local: keep them out of the project's commits (DD-14).
  if (!isGlobal) ignoreLocalPatchesDir(process.cwd(), dirName);

  // Report any backed-up local patches
  reportLocalPatches(targetDir, runtime, { savedThisRun: patchesSavedThisRun });

  // Post-install verification: walk every manifest entry, assert file present.
  // Catches silent copy/write failures from earlier stages (IMPROVEMENT-TODO P0).
  // Missing files = exit 1; warnings = log but continue.
  const verifyResult = lib.verifyInstall(targetDir, manifest);
  if (verifyResult.warnings.length > 0) {
    console.error(`\n  ${yellow}⚠ Install verification warnings:${reset}`);
    for (const w of verifyResult.warnings) console.error(`    - ${w}`);
  }
  if (!verifyResult.ok) {
    const emptyFiles = verifyResult.empty || [];
    const problems = [
      ...verifyResult.missing.map(m => `${m} (missing)`),
      ...emptyFiles.map(e => `${e} (empty — copy failed)`),
    ];
    console.error(`\n  ${red}✖ Install verification FAILED — ${verifyResult.missing.length} missing, ${emptyFiles.length} empty:${reset}`);
    // Limit output to first 20 to avoid screen-flooding
    const sample = problems.slice(0, 20);
    for (const m of sample) console.error(`    - ${m}`);
    if (problems.length > sample.length) {
      console.error(`    ... and ${problems.length - sample.length} more`);
    }
    console.error(`\n  Run ${cyan}pan-tools validate deployment${reset} for full diagnostics, then re-run the installer.\n`);
    process.exit(1);
  }
  console.log(`  ${green}✓${reset} Verified ${Object.keys(manifest.files || {}).length} installed files`);

  // Surface non-fatal install warnings collected during copy/write phases.
  // verifyInstall above already exited 1 on missing required files; warnings
  // here are for partial failures that didn't ultimately leave gaps.
  if (INSTALL_WARNINGS.length > 0) {
    console.error(`\n  ${yellow}⚠ ${INSTALL_WARNINGS.length} non-fatal install warning(s):${reset}`);
    for (const w of INSTALL_WARNINGS.slice(0, 10)) {
      console.error(`    [${w.stage}] ${w.file}: ${w.error}`);
    }
    if (INSTALL_WARNINGS.length > 10) {
      console.error(`    ... and ${INSTALL_WARNINGS.length - 10} more`);
    }
  }

  const updateCheckCommand = isGlobal
    ? buildHookCommand(targetDir, 'pan-check-update.js')
    : lib.buildLocalHookCommand(dirName, 'pan-check-update.js');
  const contextMonitorCommand = isGlobal
    ? buildHookCommand(targetDir, 'pan-context-monitor.js')
    : lib.buildLocalHookCommand(dirName, 'pan-context-monitor.js');
  const statuslineCommand = isGlobal
    ? buildHookCommand(targetDir, 'pan-statusline.js')
    : lib.buildLocalHookCommand(dirName, 'pan-statusline.js');
  const costLoggerCommand = isGlobal
    ? buildHookCommand(targetDir, 'pan-cost-logger.js')
    : lib.buildLocalHookCommand(dirName, 'pan-cost-logger.js');
  const traceLoggerCommand = isGlobal
    ? buildHookCommand(targetDir, 'pan-trace-logger.js')
    : lib.buildLocalHookCommand(dirName, 'pan-trace-logger.js');
  const stopGuardCommand = isGlobal
    ? buildHookCommand(targetDir, 'pan-stop-guard.js')
    : lib.buildLocalHookCommand(dirName, 'pan-stop-guard.js');
  const stateReinjectCommand = isGlobal
    ? buildHookCommand(targetDir, 'pan-state-reinject.js')
    : lib.buildLocalHookCommand(dirName, 'pan-state-reinject.js');
  // The guard names its host: payloads and the way to deny differ per runtime (A7).
  const guardCommand = (isGlobal
    ? buildHookCommand(targetDir, 'pan-guard.js')
    : lib.buildLocalHookCommand(dirName, 'pan-guard.js')) + ` --host ${runtime}`;
  // Gemini and Copilot (M33): a marker before the compaction, the block on the next
  // tool result. The inject mode names the host, whose output shapes differ.
  const stateReinjectMarkCommand = `${stateReinjectCommand} --mark`;
  const stateReinjectInjectCommand = `${stateReinjectCommand} --inject ${isCopilot ? 'copilot' : 'gemini'}`;

  // Every hook command about to be registered must run a script that is there
  // (market-ideas M24). The copy above skips the hooks when hooks/dist is absent (a
  // source checkout without `npm run build:hooks`), and every hook was registered
  // anyway, so each session event then ran a missing file. Fail before writing any
  // runtime config. OpenCode registers no hooks.
  if (!isOpencode) {
    const entrypoints = lib.verifyHookEntrypoints([
      updateCheckCommand, contextMonitorCommand, statuslineCommand, costLoggerCommand,
      traceLoggerCommand, stopGuardCommand, stateReinjectCommand, stateReinjectMarkCommand, stateReinjectInjectCommand, guardCommand,
    ], process.cwd());
    if (!entrypoints.ok) {
      console.error(`\n  ${red}✖ Hook verification FAILED — these hook commands would run a script that is not there:${reset}`);
      for (const m of entrypoints.missing) console.error(`    - ${m}`);
      console.error(`\n  No hooks were registered. In a source checkout, run ${cyan}npm run build:hooks${reset} first, then re-run the installer.\n`);
      process.exit(1);
    }
  }

  // Pi: the extension runs the hook scripts; there is no settings file to write.
  if (isPi) return { settingsPath: null, settings: {}, statuslineCommand: null, runtime };

  if (isCodex) {
    // Codex hooks (2026-06): Claude-compatible PascalCase events in the shared
    // .codex/hooks.json — merge PAN entries non-destructively (foreign hooks
    // preserved, reinstall idempotent). Project-scoped hooks load once the
    // project is trusted; codexTrustNotice() already covers that.
    try {
      const hooksJsonPath = path.join(targetDir, 'hooks.json');
      const existing = readSettings(hooksJsonPath);
      if (settingsUnusable(existing, hooksJsonPath, 'hook registration')) {
        return { settingsPath: null, settings: {}, statuslineCommand: null, runtime };
      }
      const merged = lib.mergeCodexHooksConfig(existing, {
        updateCheckCommand, contextMonitorCommand, costLoggerCommand, traceLoggerCommand, stopGuardCommand, stateReinjectCommand, guardCommand,
      });
      fs.writeFileSync(hooksJsonPath, JSON.stringify(merged, null, 2) + '\n');
      // Print the path we actually wrote. The hardcoded '.codex/hooks.json' was
      // wrong for --global and for --config-dir, telling users to inspect a file
      // that does not exist while the real one sat elsewhere.
      console.log(`  ${green}✓${reset} Configured hooks (${displayPath(hooksJsonPath)}: update check, guard, cost + trace loggers, stop guard, state re-injection)`);
    } catch (e) {
      pushInstallWarning('codexHooks', 'hooks.json', e);
    }
    return { settingsPath: null, settings: {}, statuslineCommand: null, runtime };
  }

  // Copilot CLI reads hook config from .github/hooks/*.json (version:1 schema),
  // NOT from config.json. Write a dedicated PAN hooks file and migrate away
  // from any legacy config.json registration.
  if (isCopilot) {
    const hooksConfigPath = path.join(targetDir, 'hooks', 'pan.json');
    const hooksConfig = buildCopilotHooksConfig({ updateCheckCommand, contextMonitorCommand, costLoggerCommand, traceLoggerCommand, stopGuardCommand, stateReinjectMarkCommand, stateReinjectInjectCommand, guardCommand });
    try {
      fs.mkdirSync(path.dirname(hooksConfigPath), { recursive: true });
      fs.writeFileSync(hooksConfigPath, JSON.stringify(hooksConfig, null, 2) + '\n');
      // Same as the Codex case: a global Copilot install writes to ~/.copilot/, not .github/.
      console.log(`  ${green}✓${reset} Configured hooks (${displayPath(hooksConfigPath)}: update check, guard, cost + trace loggers, stop guard, state re-injection)`);
    } catch (e) {
      console.error(`  ${yellow}✗${reset} Failed to write Copilot hooks config: ${e.message}`);
    }

    // Upgrade cleanup: strip PAN hook + statusline registrations left in
    // config.json by pre-2026-06 installs. Copilot CLI never read them there —
    // user-editable settings live in settings.json (~/.copilot/ global,
    // .github/copilot/ repo-level); config.json is internal CLI state.
    const configPath = path.join(targetDir, 'config.json');
    const config = readSettings(configPath);
    // Unusable legacy config: skip the migration rather than rewrite the file.
    // Silent here (no warn) — config.json is internal CLI state the user did not
    // author, and settings.json is the surface that gets the warning.
    let legacyModified = false;
    if (config && config.hooks) {
      for (const evt of ['sessionStart', 'postToolUse']) {
        if (Array.isArray(config.hooks[evt])) {
          config.hooks[evt] = config.hooks[evt].filter(h =>
            !(h.command && (h.command.includes('pan-check-update') || h.command.includes('pan-context-monitor')))
          );
          if (config.hooks[evt].length === 0) delete config.hooks[evt];
        }
      }
      if (Object.keys(config.hooks).length === 0) delete config.hooks;
      legacyModified = true;
    }
    if (config && config.statusLine && config.statusLine.command &&
        config.statusLine.command.includes('pan-statusline')) {
      delete config.statusLine;
      legacyModified = true;
    }
    if (legacyModified) {
      writeSettings(configPath, config);
    }

    // Documented Copilot CLI settings read paths: ~/.copilot/settings.json
    // (global) or .github/copilot/settings.json (repo-level, committed).
    const copilotSettingsPath = isGlobal
      ? path.join(targetDir, 'settings.json')
      : path.join(targetDir, 'copilot', 'settings.json');
    const copilotSettings = readSettings(copilotSettingsPath);
    if (settingsUnusable(copilotSettings, copilotSettingsPath, 'statusline configuration')) {
      return { settingsPath: copilotSettingsPath, settings: null, statuslineCommand, runtime };
    }

    return { settingsPath: copilotSettingsPath, settings: copilotSettings, statuslineCommand, runtime };
  }

  // Configure statusline and hooks in settings.json
  // Claude Code and Gemini use settings.json (OpenCode's is unused; its config is opencode.json)
  const settingsPath = path.join(targetDir, 'settings.json');
  const rawSettings = readSettings(settingsPath);
  if (settingsUnusable(rawSettings, settingsPath, 'statusline and hook configuration')) {
    // Returning the path with settings:null tells finishInstall to skip every
    // write. Overwriting would destroy whatever the user has in there.
    return { settingsPath, settings: null, statuslineCommand, runtime };
  }
  const settings = cleanupOrphanedHooks(rawSettings);

  // Enable experimental agents for Gemini CLI (required for custom sub-agents)
  if (isGemini) {
    if (!settings.experimental) {
      settings.experimental = {};
    }
    const recordEdit = (key, before) => {
      const file = path.join(targetDir, CONFIG_EDITS_NAME);
      try {
        let edits = {};
        try { edits = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* none recorded */ }
        fs.writeFileSync(file, JSON.stringify({ ...edits, [key]: { before } }, null, 2) + '\n');
        return true;
      } catch (e) {
        pushInstallWarning('geminiContext', CONFIG_EDITS_NAME, e);
        return false;
      }
    };
    if (!isUpdate && settings.experimental.enableAgents !== undefined) recordEdit('experimental.enableAgents', settings.experimental.enableAgents);
    if (!settings.experimental.enableAgents) {
      settings.experimental.enableAgents = true;
      console.log(`  ${green}✓${reset} Enabled experimental agents`);
    }
    // Gemini CLI loads GEMINI.md, not AGENTS.md where PAN's section is: name AGENTS.md
    // in context.fileName. What PAN found is recorded beside the manifest, so uninstall
    // takes out PAN's entry and nothing else; a reinstall that changes nothing keeps the
    // first record.
    const merged = lib.mergeGeminiContextFileName(settings);
    if (merged.changed) {
      if (recordEdit('context.fileName', merged.before)) console.log(`  ${green}✓${reset} Gemini CLI now loads AGENTS.md (context.fileName)`);
    }
  }

  // Hooks in settings.json (Claude Code, Gemini CLI; OpenCode has no hook system).
  // Every event name comes from HOOK_EVENT_MAP, which carries each runtime's own
  // vocabulary. Until 2026-09-23 these blocks wrote Claude's names for both
  // runtimes, and Gemini CLI skips every key outside its own set with an "Invalid
  // hook event name" warning — so on Gemini only SessionStart ever ran (R29).
  if (!isOpencode) {
    if (!settings.hooks) {
      settings.hooks = {};
    }
    const events = lib.HOOK_EVENT_MAP[runtime] || {};
    // One row per PAN hook: the table slot it serves, its command, the log label.
    // The SubagentStop pair stays two separate entries so a host can run them
    // independently; P-1809's stop guard blocks a stop ONCE when workflow
    // autonomy is armed, state.md records no failure, and the roadmap has
    // unbuilt phases — fail-open and inert outside PAN projects.
    const registrations = [
      { slot: 'sessionStart', hook: 'pan-check-update', command: updateCheckCommand, label: 'update check hook' },
      { slot: 'preToolUse', hook: 'pan-guard', command: guardCommand, label: 'pre-tool guard hook' },
      { slot: 'postToolUse', hook: 'pan-context-monitor', command: contextMonitorCommand, label: 'context window monitor hook' },
      { slot: 'subagentStop', hook: 'pan-cost-logger', command: costLoggerCommand, label: 'cost logger hook' },
      { slot: 'subagentStop', hook: 'pan-trace-logger', command: traceLoggerCommand, label: 'trace logger hook' },
      { slot: 'stop', hook: 'pan-stop-guard', command: stopGuardCommand, label: 'auto-advance stop guard hook' },
      { slot: 'interrupt', hook: 'pan-trace-logger', command: traceLoggerCommand, label: 'trace logger hook (interrupted turns)' },
      { slot: 'compact', hook: 'pan-state-reinject', command: stateReinjectCommand, label: 'state re-injection hook (after compaction)' },
      // Gemini (M33): no start event follows a compaction, so a marker before it and
      // the block on the next tool result.
      { slot: 'compactMark', hook: 'pan-state-reinject', command: stateReinjectMarkCommand, label: 'state re-injection marker (before compaction)' },
      { slot: 'compactInject', hook: 'pan-state-reinject', command: stateReinjectInjectCommand, label: 'state re-injection (first tool result after compaction)' },
    ];
    // Every event a hook registers under on this runtime: a hook may have more than
    // one (pan-state-reinject on Gemini), and the upgrade sweep must leave all of them.
    const eventsOf = (hook) => registrations.filter((x) => x.hook === hook).map((x) => events[x.slot]).filter(Boolean);
    const unsupported = [];
    for (const r of registrations) {
      const event = events[r.slot] || null;
      // Upgrade path: an entry for this hook under any other event is dead (a key
      // the runtime does not have) or a stale duplicate. Keyed on the script, so a
      // hook that moved event is cleaned wherever an older install put it.
      const keep = eventsOf(r.hook);
      const removedFrom = lib.stripPanHookEntries(settings.hooks, [r.hook], keep);
      if (removedFrom.length > 0) {
        console.log(`  ${green}✓${reset} Removed the ${r.label} from ${removedFrom.join(', ')}${keep.length ? '' : ` (${runtime} has no event for it)`}`);
      }
      if (!event) {
        if (keep.length === 0 && !unsupported.includes(r.hook)) unsupported.push(r.hook);
        continue;
      }
      if (!Array.isArray(settings.hooks[event])) {
        settings.hooks[event] = [];
      }
      const handlers = settings.hooks[event].flatMap(entry => (entry && Array.isArray(entry.hooks) ? entry.hooks : []))
        .filter(h => h && h.command && h.command.includes(r.hook));
      const registered = handlers.length > 0;
      if (handlers.filter(h => lib.refreshLocalHookCommand(h, r.command)).length > 0) {
        console.log(`  ${green}✓${reset} Updated the ${r.label}: it now runs from any folder of the project`);
      }
      if (!registered) {
        const matcher = lib.HOOK_SLOT_MATCHERS[r.slot];
        settings.hooks[event].push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: r.command }] });
        console.log(`  ${green}✓${reset} Configured ${r.label}`);
      }
    }
    if (Object.keys(settings.hooks).length === 0) {
      delete settings.hooks;
    }
    if (isGemini && unsupported.length > 0) {
      console.log(`  ${dim}ℹ Gemini CLI has no context-window metric for hooks and no subagent-completion event, so ${unsupported.join(', ')} ${unsupported.length === 1 ? 'is' : 'are'} not registered there${reset}`);
    }
  }

  return { settingsPath, settings, statuslineCommand, runtime };
}

/**
 * Apply statusline config, then print completion message
 */
function finishInstall(settingsPath, settings, statuslineCommand, shouldInstallStatusline, runtime = 'claude', isGlobal = true, isPrimaryStatusline = true) {
  // settings === null means the existing file could not be parsed and the caller
  // already warned. Every branch below merges into `settings` and writes it back,
  // so proceeding would replace the user's file with PAN's keys alone. Skip, and
  // do NOT print the "Configured …" ticks — an install that silently reports
  // success while configuring nothing was its own finding in the 2026-08 test.
  if (settings === null) return;
  const isOpencode = runtime === 'opencode';
  const isCodex = runtime === 'codex';
  const isCopilot = runtime === 'copilot';

  // Gemini CLI has no statusline command: its footer shows built-in items only
  // (gemini-cli packages/cli/src/config/settingsSchema.ts, read 2026-09-23), so the
  // `statusLine` block PAN wrote into .gemini/settings.json was never read — and
  // without it the context monitor has no metrics there either (R29). Remove
  // PAN's own copy on upgrade; a user's custom block is not PAN's to touch.
  if (runtime === 'gemini' && settings.statusLine && typeof settings.statusLine.command === 'string'
      && /pan-statusline/.test(settings.statusLine.command)) {
    delete settings.statusLine;
    console.log(`  ${green}✓${reset} Removed the statusline block from Gemini settings (Gemini CLI has no statusline command)`);
  }

  // PAN's own statusline from an older install gets the command that runs from any
  // folder; a reinstall without a prompt keeps the block and would keep the old path.
  if (settings.statusLine && statuslineCommand && lib.refreshLocalHookCommand(settings.statusLine, statuslineCommand)) {
    console.log(`  ${green}✓${reset} Updated the statusline: it now runs from any folder of the project`);
  }

  if (shouldInstallStatusline && !isOpencode && !isCodex && runtime !== 'gemini') {
    // Preserve a user's EXISTING custom statusline in THIS runtime's settings.
    // finishInstall runs per runtime, so this is the per-runtime check the old
    // primary-only guard skipped — it clobbered custom Gemini/Copilot
    // statuslines (M6, ADR audit 2026-08). PAN's own statusline is replaceable.
    const existingCmd = settings.statusLine && settings.statusLine.command;
    const isPanStatusline = typeof existingCmd === 'string' && /pan-statusline/.test(existingCmd);
    // Preserve an existing custom statusline only for SECONDARY runtimes (not
    // prompted). The primary runtime's shouldInstallStatusline already carries
    // the user's interactive answer, so don't second-guess it (N4 fix).
    if (settings.statusLine && !isPanStatusline && !isPrimaryStatusline && !args.includes('--force-statusline')) {
      console.log(`  ${dim}ℹ Kept your existing statusline (pass --force-statusline to replace it)${reset}`);
    } else {
      // Same schema everywhere — Copilot CLI also uses {type: "command", command}
      // in settings.json (statusline is experimental there as of 2026-05).
      settings.statusLine = {
        type: 'command',
        command: statuslineCommand
      };
      console.log(`  ${green}✓${reset} Configured statusline`);
      if (isCopilot) {
        console.log(`  ${dim}ℹ Copilot CLI statusline is experimental — if it doesn't render, start with 'copilot --experimental'${reset}`);
      }
    }
  }

  // Write settings/config when runtime supports it. Skip the write entirely when
  // there is nothing to persist — avoids creating a spurious empty settings.json
  // (Copilot's .github/copilot/settings.json and, notably, OpenCode's .opencode/
  // settings.json, which OpenCode doesn't even use — its config is opencode.json).
  if (!isCodex && Object.keys(settings).length > 0) {
    if (isCopilot) {
      try { fs.mkdirSync(path.dirname(settingsPath), { recursive: true }); } catch { /* surfaced by writeSettings */ }
    }
    writeSettings(settingsPath, settings);
  }

  // Configure OpenCode permissions
  if (isOpencode) {
    configureOpencodePermissions(isGlobal);
  }

  // E-9 Model-capability integration (the name docs/ARCHITECTURE.md uses for
  // this mechanism) — warn if user's default model lacks features Spec A relies
  // on (1M ctx, extended thinking, prompt caching). Advisory only — there is no
  // runtime capability gate, and as of this writing this notice is the whole
  // reason detectModelCapabilities exists in the shipped path.
  if (!args.includes('--skip-warnings')) {
    try {
      // Use the `settings` param already resolved for this install. The prior
      // re-derivation read a nonexistent `targetDir`, throwing a ReferenceError
      // that the bare catch swallowed — so this warning could never fire (M5,
      // ADR audit 2026-08).
      const modelField = settings && settings.model;
      if (typeof modelField === 'string' && modelField.trim()) {
        const caps = detectModelCapabilities(modelField);
        if (!caps.has_1m_ctx || !caps.has_thinking) {
          const missing = [
            !caps.has_1m_ctx ? '1M context (E-2 map-codebase single-shot)' : null,
            !caps.has_thinking ? 'extended thinking (E-3, E-10, E-11)' : null,
          ].filter(Boolean).join(', ');
          console.log(`
  ${yellow}ℹ${reset} PAN's multi-agent workflows are tuned for frontier reasoning models. Default model "${modelField}" lacks: ${missing}.
     Features degrade gracefully, but for best results set your default model to one with a 1M-token context window
     and extended thinking — ${RECOMMENDED_MODELS.flagship} is PAN's recommended flagship (deepest long-horizon
     reasoning for the bot army), or an Opus-tier model (${RECOMMENDED_MODELS.reasoningTier}) at lower cost.`);
        }
      }
    } catch {
      // No settings.json, no model field, or JSON parse error — skip silently.
    }
  }

  // Gemini CLI → Antigravity transition (2026-06): informational, non-blocking.
  if (runtime === 'gemini' && !args.includes('--skip-warnings')) {
    console.log(`\n  ${yellow}ℹ${reset} ${geminiTransitionNotice().split('\n').join('\n     ')}`);
  }

  // Codex project-trust gate (2026-06): project-scoped .codex/ config only
  // loads once the project is trusted. Local installs only — personal
  // ~/.codex/ config is not gated.
  if (runtime === 'codex' && !isGlobal && !args.includes('--skip-warnings')) {
    console.log(`\n  ${yellow}ℹ${reset} ${codexTrustNotice().split('\n').join('\n     ')}`);
  }

  if (runtime === 'pi' && !isGlobal && !args.includes('--skip-warnings')) {
    console.log(`\n  ${yellow}ℹ${reset} Pi loads a project's .pi/ only once you trust the project: answer yes when it asks, or type ${cyan}/trust${reset}.\n     A run without a terminal (pi --print) cannot ask: trust the project first, or add ${cyan}--approve${reset}.`);
  }

  let program = 'Claude Code';
  if (runtime === 'opencode') program = 'OpenCode';
  if (runtime === 'gemini') program = 'Gemini';
  if (runtime === 'codex') program = 'Codex';
  if (runtime === 'copilot') program = 'GitHub Copilot CLI';
  if (runtime === 'pi') program = 'Pi (or oppi)';

  let command = '/pan:new-project';
  if (runtime === 'opencode') command = '/pan-new-project';
  if (runtime === 'codex') command = '$pan-new-project';
  if (runtime === 'copilot' || runtime === 'pi') command = '/pan-new-project';
  // Under --unified-skills the nested /pan:<name> tree is swept: Claude Code gets
  // the hyphenated skill names from its skills/ copy (R32), and Gemini CLI has no
  // per-skill slash command at all — the model activates a skill when a request
  // matches its description (geminicli.com/docs/cli/skills, read 2026-09-23).
  if (unifiedSkills && runtime === 'claude') command = '/pan-new-project';
  let nextStep = `run ${cyan}${command}${reset}`;
  if (unifiedSkills && runtime === 'pi') nextStep = `run ${cyan}/skill:pan-new-project${reset}`;
  if (unifiedSkills && runtime === 'gemini') {
    nextStep = `ask it to start a new PAN project (skills activate on request; ${cyan}/skills list${reset} shows them)`;
  }
  console.log(`
  ${green}Done!${reset} Open ${isGlobal ? 'your project folder' : 'this folder'} in ${program} and ${nextStep}.

  ${cyan}Join the community:${reset} https://discord.gg/pan-wizard
`);
}

/**
 * Handle statusline configuration with optional prompt
 */
function handleStatusline(settings, isInteractive, callback) {
  // settings === null means readSettings could not use the existing file and the
  // caller already warned. There is nothing to prompt about and nothing we may
  // write, so decline the statusline without asking.
  if (settings === null) {
    callback(false);
    return;
  }
  const hasExisting = settings.statusLine != null;

  if (!hasExisting) {
    callback(true);
    return;
  }

  if (forceStatusline) {
    callback(true);
    return;
  }

  // PAN's own statusline is nothing to ask or warn about: finishInstall() updates it.
  if (/\bhooks[\\/]pan-statusline\.js/.test(settings.statusLine.command || '')) {
    callback(false);
    return;
  }

  if (!isInteractive) {
    console.log(`  ${yellow}⚠${reset} Skipping statusline (already configured)`);
    console.log(`    Use ${cyan}--force-statusline${reset} to replace\n`);
    callback(false);
    return;
  }

  const existingCmd = settings.statusLine.command || settings.statusLine.url || '(custom)';

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  console.log(`
  ${yellow}⚠${reset} Existing statusline detected\n
  Your current statusline:
    ${dim}command: ${existingCmd}${reset}

  PAN includes a statusline showing:
    • Model name
    • Current task (from todo list)
    • Context window usage (color-coded)

  ${cyan}1${reset}) Keep existing
  ${cyan}2${reset}) Replace with PAN statusline
`);

  rl.question(`  Choice ${dim}[1]${reset}: `, (answer) => {
    rl.close();
    const choice = answer.trim() || '1';
    callback(choice === '2');
  });
}

/**
 * Prompt for runtime selection
 */
function promptRuntime(callback) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  let answered = false;

  rl.on('close', () => {
    if (!answered) {
      answered = true;
      console.log(`\n  ${yellow}Installation cancelled${reset}\n`);
      process.exit(0);
    }
  });

  console.log(`  ${yellow}Which runtime(s) would you like to install for?${reset}\n\n  ${cyan}1${reset}) Claude Code  ${dim}(.claude/)${reset}
  ${cyan}2${reset}) OpenCode     ${dim}(.opencode/)${reset} - open source, free models
  ${cyan}3${reset}) Gemini       ${dim}(.gemini/)${reset}
  ${cyan}4${reset}) Codex        ${dim}(.codex/)${reset}
  ${cyan}5${reset}) Copilot CLI  ${dim}(.github/)${reset} - GitHub's terminal agent
  ${cyan}6${reset}) Pi / oppi    ${dim}(.pi/)${reset}
  ${cyan}7${reset}) All
`);

  rl.question(`  Choice ${dim}[1]${reset}: `, (answer) => {
    answered = true;
    rl.close();
    const choice = answer.trim() || '1';
    if (choice === '7') {
      callback(['claude', 'opencode', 'gemini', 'codex', 'copilot', 'pi']);
    } else if (choice === '6') {
      callback(['pi']);
    } else if (choice === '5') {
      callback(['copilot']);
    } else if (choice === '4') {
      callback(['codex']);
    } else if (choice === '3') {
      callback(['gemini']);
    } else if (choice === '2') {
      callback(['opencode']);
    } else {
      callback(['claude']);
    }
  });
}

/**
 * Install PAN for all selected runtimes
 */
function installAllRuntimes(runtimes, isGlobal, isInteractive) {
  const results = [];

  for (const runtime of runtimes) {
    const result = install(isGlobal, runtime);
    results.push(result);
  }

  // Gemini CLI has no statusline command (see finishInstall), so it is not offered one.
  const statuslineRuntimes = ['claude', 'copilot'];
  const primaryStatuslineResult = results.find(r => statuslineRuntimes.includes(r.runtime));

  const finalize = (shouldInstallStatusline) => {
    for (const result of results) {
      const useStatusline = statuslineRuntimes.includes(result.runtime) && shouldInstallStatusline;
      // The primary runtime is the one handleStatusline actually prompted about,
      // so its shouldInstallStatusline reflects explicit user consent — honor it
      // even over an existing custom statusline. Secondary runtimes were NOT
      // prompted, so their existing custom statuslines are preserved (N4 fix keeps
      // the interactive "replace" working; M6 still protects the others).
      const isPrimaryStatusline = !!primaryStatuslineResult && result.runtime === primaryStatuslineResult.runtime;
      finishInstall(
        result.settingsPath,
        result.settings,
        result.statuslineCommand,
        useStatusline,
        result.runtime,
        isGlobal,
        isPrimaryStatusline
      );
    }
  };

  if (primaryStatuslineResult) {
    handleStatusline(primaryStatuslineResult.settings, isInteractive, finalize);
  } else {
    finalize(false);
  }
}

/**
 * --dry-run (M54): install into a throwaway copy of the paths a local install can
 * touch (lib.DRY_RUN_PATHS), under a throwaway home, and report what differs from
 * the project. The project itself is only read. Exits with the copy's exit code.
 */
function runDryRun() {
  const asJson = args.includes('--json');
  if (hasGlobal || explicitConfigDir) {
    console.error(`  ${yellow}--dry-run previews a local install or uninstall; drop --global / --config-dir${reset}`);
    process.exit(1);
  }
  const project = process.cwd();
  if (isInsideSourceRepo(project)) {
    console.error(`  ${yellow}Refusing: this is the PAN source repository. Preview an install in a test directory instead.${reset}`);
    process.exit(1);
  }
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-dry-run-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-dry-run-home-'));
  let code = 1;
  try {
    for (const rel of lib.DRY_RUN_PATHS) {
      const from = path.join(project, ...rel.split('/'));
      if (!fs.existsSync(from)) continue;
      const to = path.join(sandbox, ...rel.split('/'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    }
    const childArgs = lib.dryRunArgs(args);
    if (!childArgs.includes('--local') && !childArgs.includes('-l') && !hasUninstall) childArgs.push('--local');
    const gitRoot = fs.existsSync(path.join(project, '.git')) ? { PAN_DRY_RUN_GIT_ROOT: project } : {};
    const r = require('child_process').spawnSync(process.execPath, [__filename, ...childArgs], {
      cwd: sandbox,
      env: { ...process.env, HOME: home, USERPROFILE: home, ...gitRoot },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    code = r.status === null ? 1 : r.status;
    const diff = lib.diffSnapshots(lib.snapshotPaths(project, lib.DRY_RUN_PATHS), lib.snapshotPaths(sandbox, lib.DRY_RUN_PATHS));
    const outside = [...lib.snapshotPaths(home, ['.']).keys()].map((p) => `~/${p.replace(/^\.\//, '')}`);
    if (asJson) {
      process.stdout.write(JSON.stringify({ dry_run: true, exit_code: code, ...diff, outside_project: outside }, null, 2) + '\n');
    } else {
      if (code !== 0) {
        console.log(`  ${yellow}The install would fail (exit ${code}):${reset}`);
        console.log(((r.stderr || '') + (r.stdout || '')).trim().split('\n').slice(-20).map((l) => `    ${l}`).join('\n'));
      }
      const list = (label, items, mark) => {
        console.log(`  ${label}: ${items.length}`);
        for (const p of items) console.log(`    ${mark} ${p}`);
      };
      console.log(`  ${cyan}Dry run${reset} — nothing was written. A real run would:`);
      list('add', diff.added, '+');
      list('change', diff.changed, '~');
      list('delete', diff.deleted, '-');
      if (outside.length) list('write outside the project', outside, '+');
    }
  } finally {
    try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch { /* temp */ }
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* temp */ }
  }
  // Set the exit code rather than exiting: on macOS stdout to a pipe is written
  // asynchronously, and exiting at once cut the JSON short (CI, Node 18 and 20).
  // Nothing runs after this call, so the process ends when the output has drained.
  process.exitCode = code;
}

// Main logic
if (args.includes('--dry-run')) {
  runDryRun();
} else if (hasGlobal && hasLocal) {
  console.error(`  ${yellow}Cannot specify both --global and --local${reset}`);
  process.exit(1);
} else if (explicitConfigDir && hasLocal) {
  console.error(`  ${yellow}Cannot use --config-dir with --local${reset}`);
  process.exit(1);
} else if (explicitConfigDir && !hasGlobal) {
  console.error(`  ${yellow}--config-dir names a user-level directory: add --global${reset}`);
  process.exit(1);
} else if (explicitConfigDir && selectedRuntimes.length > 1) {
  // Every runtime would resolve to the same directory and overwrite the others'
  // core, manifest and settings there.
  console.error(`  ${yellow}--config-dir names one runtime's directory: pass a single runtime flag (got ${selectedRuntimes.join(', ')})${reset}`);
  process.exit(1);
} else if (hasUninstall) {
  if (!hasGlobal && !hasLocal) {
    console.error(`  ${yellow}--uninstall requires --global or --local${reset}`);
    process.exit(1);
  }
  const runtimes = selectedRuntimes.length > 0 ? selectedRuntimes : ['claude'];
  for (const runtime of runtimes) {
    uninstall(hasGlobal, runtime);
  }
} else if (selectedRuntimes.length > 0) {
  if (!hasGlobal && !hasLocal) {
    // Default: project-level install. Use --global to install for all projects.
    console.log(`  ${dim}Defaulting to project-level install (use --global for user-level).${reset}\n`);
    installAllRuntimes(selectedRuntimes, false, false);
  } else {
    installAllRuntimes(selectedRuntimes, hasGlobal, false);
  }
} else if (hasGlobal || hasLocal) {
  // Default to Claude if no runtime specified but location is
  installAllRuntimes(['claude'], hasGlobal, false);
} else {
  // Interactive
  if (!process.stdin.isTTY) {
    console.log(`  ${yellow}Non-interactive terminal detected, defaulting to Claude Code project-level install${reset}\n`);
    installAllRuntimes(['claude'], false, false);
  } else {
    promptRuntime((runtimes) => {
      // Default: project-level install. Pass --global on CLI for user-level.
      console.log(`  ${dim}Defaulting to project-level install (use --global for user-level).${reset}\n`);
      installAllRuntimes(runtimes, false, true);
    });
  }
}

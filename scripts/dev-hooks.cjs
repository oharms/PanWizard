#!/usr/bin/env node
'use strict';
/**
 * `npm run dev:hooks` — give this clone the hook scripts its own Claude Code settings run.
 *
 * The tracked `.claude/settings.json` registers PAN hooks (update check, context monitor,
 * status line) as `node .claude/hooks/pan-*.js`. `.claude/hooks/` is gitignored, so a fresh
 * clone has none of them and every Claude Code session here reports a hook error on each
 * tool call. This builds the hooks (`scripts/build-hooks.js`) and copies exactly the
 * scripts the settings name from `hooks/dist/` into `.claude/hooks/`. It installs nothing
 * else: never run `bin/install.js` in this repository.
 *
 *   node scripts/dev-hooks.cjs            build, then copy (prints what it copied)
 *   node scripts/dev-hooks.cjs --check    write nothing; exit 1 when a copy is missing or stale
 *   --root <dir>   act on another checkout (tests);  --no-build   skip the build step
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const HOOK_RE = /\.claude[\\/]hooks[\\/](pan-[a-z0-9-]+\.js)/g;

/** The hook scripts `.claude/settings.json` (and settings.local.json) run from .claude/hooks/. */
function registeredHooks(root) {
  const names = new Set();
  for (const file of ['settings.json', 'settings.local.json']) {
    let text;
    try { text = fs.readFileSync(path.join(root, '.claude', file), 'utf8'); } catch { continue; }
    // Match the parsed strings, not the raw text: in JSON a Windows path's backslash is
    // written escaped (two characters), which a path pattern would not see as a separator.
    let strings = [text];
    try {
      strings = [];
      const walk = (v) => {
        if (typeof v === 'string') strings.push(v);
        else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x);
      };
      walk(JSON.parse(text));
    } catch { /* not JSON: scan the text as written */ }
    for (const s of strings) for (const m of s.matchAll(HOOK_RE)) names.add(m[1]);
  }
  return [...names].sort();
}

/** For each registered hook: `ok`, `missing` (no copy), `stale` (differs from dist) or `no_source`. */
function hookStates(root) {
  return registeredHooks(root).map((name) => {
    const src = path.join(root, 'hooks', 'dist', name);
    const dst = path.join(root, '.claude', 'hooks', name);
    if (!fs.existsSync(src)) return { name, state: 'no_source' };
    if (!fs.existsSync(dst)) return { name, state: 'missing' };
    return { name, state: fs.readFileSync(src).equals(fs.readFileSync(dst)) ? 'ok' : 'stale' };
  });
}

function main(argv) {
  const rootAt = argv.indexOf('--root');
  const root = path.resolve(rootAt >= 0 ? argv[rootAt + 1] : path.join(__dirname, '..'));
  const check = argv.includes('--check');
  if (!check && !argv.includes('--no-build')) {
    const b = spawnSync(process.execPath, [path.join(root, 'scripts', 'build-hooks.js')], { cwd: root, stdio: 'inherit' });
    if (b.status !== 0) { console.error('dev-hooks: the hook build failed'); return 1; }
  }
  const states = hookStates(root);
  if (!states.length) { console.log('dev-hooks: .claude/settings.json registers no .claude/hooks/ script'); return 0; }
  if (check) {
    for (const s of states) console.log(`  ${s.state.padEnd(9)} .claude/hooks/${s.name}`);
    return states.every((s) => s.state === 'ok') ? 0 : 1;
  }
  let failed = 0;
  fs.mkdirSync(path.join(root, '.claude', 'hooks'), { recursive: true });
  for (const s of states) {
    if (s.state === 'no_source') { console.error(`  missing   hooks/dist/${s.name} (is it in HOOKS_TO_COPY?)`); failed++; continue; }
    fs.copyFileSync(path.join(root, 'hooks', 'dist', s.name), path.join(root, '.claude', 'hooks', s.name));
    console.log(`  ${s.state === 'ok' ? 'current' : 'copied '}   .claude/hooks/${s.name}`);
  }
  return failed ? 1 : 0;
}

module.exports = { registeredHooks, hookStates, main };
if (require.main === module) process.exitCode = main(process.argv.slice(2));

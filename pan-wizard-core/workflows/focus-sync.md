# /pan:focus-docs --sync — Documentation Synchronization

Synchronize project documentation across all files. $ARGUMENTS

**Goal:** Detect stale documentation (wrong counts, missing commands, outdated references) and optionally fix it. Documentation should reflect the actual codebase at all times.

---

## Project Scope Boundary

This command synchronizes the **host project's documentation** — NOT PAN Wizard's own infrastructure files.

**NEVER sync, modify, or report staleness in these PAN directories:**
- `.claude/`, `.codex/`, `.gemini/`, `.opencode/`, `.pi/`, `.agents/`, and the Copilot runtime paths PAN installs into under `.github/` (`agents/`, `skills/`, `hooks/`, `copilot/`, `pan-wizard-core/`, `pan-local-patches/`, `mcp.json`, `package.json`, `pan-file-manifest.json`) — PAN runtime directories
- Any `pan-wizard-core/`, `pan-tools`, agent `.md`, or command `.md` files within PAN runtime directories

**These directories are PAN's own tooling.** Documentation sync applies to the project's README, docs, guides, and code comments — not to PAN's installed agents or command definitions.

---

## Usage

```
/pan:focus-docs --sync                  # Full sync check: report staleness
/pan:focus-docs --sync --readme         # Check README.md only
/pan:focus-docs --sync --docs           # Verify documentation matches implementations
/pan:focus-docs --sync --arch           # Verify architecture docs match actual structure
/pan:focus-docs --sync --all            # Full sync of everything + auto-fix
```

Only `--all` edits files. Before its first edit, open a docs cycle, which registers the run as a quick task so state.md and resume see it and exclusive routing allows the edits:
```bash
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs focus open --kind docs
```
After the last edit, close it, naming the files you changed so the close commits them: `node ~/.claude/pan-wizard-core/bin/pan-tools.cjs focus close --dir <dir from focus open> --status verified|partial|failed --files <files changed>` (`partial` when some stale entries were left for manual review). If the close refuses with `commit_blocked` (a named file matched `commit.sensitive_patterns`, a staged file holds a credential (`sensitive_content_detected`), or the commit would delete a file), it wrote nothing and the cycle stays open: fix the cause (for a file name, rename the file or narrow the pattern in `.planning/config.json`; for `sensitive_content_detected`, remove the credential from the file) and close again, or commit exactly the reported paths yourself and close with `--commit <sha>` in place of `--files`. The report-only modes open nothing.

---

## Sync Operations

### README Sync
1. Read `README.md`
2. Cross-reference with `package.json` (or equivalent) for version, description
3. Verify counts mentioned in README match actual project artifacts (e.g., source modules, API endpoints, components, commands)
4. Update any stale counts or descriptions

### Documentation Sync
1. Read the project's primary documentation files (e.g., docs/, wiki, guides)
2. Verify all public features/APIs are documented
3. Verify descriptions match actual implementations
4. Flag any missing or outdated entries

### Source-to-Docs Cross-Reference
1. List the project's main source modules/components
2. Cross-reference with documentation references
3. Verify each documented feature has a corresponding implementation
4. Report orphaned documentation or undocumented features

### Architecture Sync
1. Read architecture documentation (if it exists)
2. Verify component/module/service counts match actual
3. Verify described patterns match implemented patterns
4. Flag structural drift

### CHANGELOG Sync
1. Verify latest version entry matches `package.json` (or equivalent) version
2. Check all recent features are documented

---

## Source of Truth Hierarchy

```
package.json              <- Version, description, entry points
  |
README.md                 <- Public documentation
  |
docs/USER-GUIDE.md        <- Detailed user guide
  |
CHANGELOG.md              <- Version history
```

---

## Report

Report in this shape (`pan-tools focus sync` itself returns only JSON — `actuals` (counts of commands, agents and modules), `stale` / `current` entries for those counts, any `--tests` / `--suites` counts, renamed `/pan:` commands and the package.json-vs-CHANGELOG version, plus `stale_count` and `needs_sync`):

```
| Area | Status | Finding |
|------|--------|---------|
| README | stale | Components: documented 12, actual 15 |
| Docs | stale | Missing 3 recently added features |
| Architecture | stale | Modules: documented 8, actual 10 |
| CHANGELOG | current | Version matches |
| Source-Docs | current | All features documented |
```

# /check - Verify PAN Wizard Implementations

Verify that PAN Wizard features actually work, not just exist.

## ⛔ Self-Protection Gate

This is the PAN Wizard SOURCE REPOSITORY. NEVER install PAN here.
Installation verification goes to `C:\Project\pantesting`.

---

## Usage

```
/check                       # Verify current feature (auto-detect from context)
/check --verify <feature>    # Deep implementation verification
/check --install             # Verify installer works end-to-end
/check --all                 # Full verification (tests + install)
```

---

## --verify: Implementation Verification

### Steps

1. **Identify** what to validate (from argument or recent changes)
2. **Find** implementation files (installer, core libs, commands, agents)
3. **Read the code** to understand what it claims to do
4. **Run unit tests** that cover this feature:
   ```powershell
   npm test
   ```
5. **Run scenario tests** — they cover the installer and also the `pan-tools` contracts and workflows, so run them for any engine change too:
   ```powershell
   npm run test:scenarios
   ```
6. **Run learn-lint** to catch learnings-store integrity drift (duplicate IDs, dangling refs, scope leaks):
   ```powershell
   node pan-wizard-core/bin/pan-tools.cjs learn lint --raw
   ```
   Exits non-zero on errors; warnings are advisory.
7. **Manual verification** if needed — install to test directory:
   ```powershell
   cd C:\Project\pantesting && node d:\PanWizard\bin\install.js --all --local
   ```
8. **Report** verified vs. failing features with evidence

### Severity Levels

| Level | Meaning | Action |
|-------|---------|--------|
| VERIFIED ✅ | Feature works as claimed | None |
| PARTIAL ⚠️ | Works for some runtimes or partial functionality | Fix gaps |
| BROKEN ❌ | Claimed but doesn't work | Fix or mark as in-progress |
| MISSING 🔴 | Not implemented at all | Remove false claim |

---

## --install: Installer Verification

Verify all 6 runtimes install correctly:

```powershell
# Clean slate
Remove-Item C:\Project\pantesting\.claude, C:\Project\pantesting\.codex, C:\Project\pantesting\.gemini, C:\Project\pantesting\.opencode, C:\Project\pantesting\.pi, C:\Project\pantesting\.github, C:\Project\pantesting\.agents, C:\Project\pantesting\AGENTS.md, C:\Project\pantesting\.mcp.json -Recurse -Force -ErrorAction SilentlyContinue

# Install each runtime
cd C:\Project\pantesting
node d:\PanWizard\bin\install.js --claude --local
node d:\PanWizard\bin\install.js --codex --local
node d:\PanWizard\bin\install.js --gemini --local
node d:\PanWizard\bin\install.js --opencode --local
node d:\PanWizard\bin\install.js --copilot --local
node d:\PanWizard\bin\install.js --pi --local
```

Verify each installed correctly:
- Commands present: `commands/pan/` for Claude (`.md`) and Gemini (`.toml`), flat `commands/pan-*.md` for OpenCode, `prompts/pan-*.md` for Pi, `skills/pan-*/` for Copilot, and `.agents/skills/pan-*/` at the project root for Codex
- Agents present in `agents/` (Codex writes `.toml`, Copilot `.agent.md`)
- Core modules present (`pan-wizard-core/bin/`)
- Hooks present in `hooks/` for every runtime except OpenCode, which gets `plugins/pan-wizard.js` instead
- Manifest present (`pan-file-manifest.json`)

---

## --all: Combined Check

Runs `--verify` (tests) then `--install` (end-to-end).

---

## Never Do

- Report "VERIFIED" without running tests or checking actual behavior
- Skip installer verification (all 6 runtimes must be checked)
- Change test expectations to match broken behavior
- Trust documentation claims without execution evidence

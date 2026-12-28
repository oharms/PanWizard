# /test - Run PAN Wizard Tests

Run PAN Wizard tests with configurable scope.

## ⛔ Self-Protection Gate

This is the PAN Wizard SOURCE REPOSITORY. NEVER run `node bin/install.js` from here.
Unit/scenario tests are safe to run here. Installation testing goes to `C:\Project\pantesting`.

---

## Usage

```
/test                    # Standard: unit tests (default)
/test unit               # Unit tests only (tests/*.test.cjs)
/test scenarios          # Scenario tests only (tests/scenarios/*.test.cjs)
/test all                # All tests (unit + scenarios)
/test install            # Integration: install to C:\Project\pantesting and verify
/test <pattern>          # Run tests matching pattern
```

## Quick Reference

| Scope | Command | Tests | Time |
|-------|---------|-------|------|
| Unit | `npm test` | `tests/*.test.cjs` | ~1–1.5 min on Linux CI, 3–4 min on Windows CI |
| Scenarios | `npm run test:scenarios` | tests/scenarios/ | 10–20s on Linux CI, ~1 min on Windows CI |
| All | `npm run test:all` | Everything | the two combined |
| Install | See integration section | Manual verification | ~20s |

---

## Unit Tests (default)

```powershell
npm test
```

This runs all `tests/*.test.cjs` files via Node.js test runner.

**Expected:** all tests passing, 0 failures.

## Scenario Tests

```powershell
npm run test:scenarios
```

Tests in `tests/scenarios/*.test.cjs` — installer, integration and workflow scenarios (CLI contracts, the phase/milestone/git workflows, runtime parity) using temp directories.

## All Tests

```powershell
npm run test:all
```

## Integration Testing (Install Verification)

**Always use the external test directory:**

```powershell
# Clean and test fresh install (all 6 runtimes)
Remove-Item C:\Project\pantesting\.claude, C:\Project\pantesting\.codex, C:\Project\pantesting\.gemini, C:\Project\pantesting\.opencode, C:\Project\pantesting\.pi, C:\Project\pantesting\.github, C:\Project\pantesting\.agents, C:\Project\pantesting\AGENTS.md, C:\Project\pantesting\.mcp.json -Recurse -Force -ErrorAction SilentlyContinue
cd C:\Project\pantesting
node d:\PanWizard\bin\install.js --all --local
```

Then verify:
```powershell
# Check installed files
Get-ChildItem C:\Project\pantesting\.claude\commands\pan\*.md | Measure-Object | Select-Object Count
Get-ChildItem C:\Project\pantesting\.claude\agents\*.md | Measure-Object | Select-Object Count
Test-Path C:\Project\pantesting\.claude\pan-wizard-core\bin\pan-tools.cjs
```

## Running Specific Tests

```powershell
# By filename pattern
node --test tests/installer*.test.cjs   # Node 22+ expands the glob itself; on older Node under PowerShell, list the files
node --test tests/config.test.cjs

# By test name
node --test --test-name-pattern "toPosix" tests/core.test.cjs
```

## If Tests Fail

1. Note which test file and test name failed
2. Read the test to understand what it verifies
3. Fix the root cause — NEVER change test expectations to match bugs
4. Re-run to confirm the fix
5. Run `npm run test:all` to check for regressions

**NEVER:** Skip failing tests or proceed with broken tests.

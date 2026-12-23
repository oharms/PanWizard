# Market Ideas — December 2026

**Scan:** `2026-12-02`, window `2026-11-07` → `2026-12-02` (delta only), three scouts in parallel (host tools · direct peers · entrants and standards) plus `harness/autopilot/market-watch.cjs`.
**Tree:** `main` @ `10902de` (`3.46.0` released, plus unreleased fixes).
**Ledger:** `docs/specs/market-ideas-ledger.md`, rows MI-183 to MI-194 and the dated notes on MI-014, MI-025, MI-026, MI-027, MI-043, MI-045, MI-050, MI-082, MI-161, MI-162, MI-163.

## Baseline

| Item | Value |
|---|---|
| Version | `3.46.0` (npm `latest`), tag `v3.46.0` |
| Host tool on this machine | Claude Code `2.1.334` |
| Rate table verified at | `RATES_VERIFIED_AT` in `cost.cjs` (`2026-10-10`); the pricing page still matches it (scout A) |
| Watcher | fired MI-040 (Claude Code `2.1.334`) and MI-042 (Codex `0.173.0`): version bumps; neither trigger's substance changed |

## Findings

**The window moved toward PAN's thesis.** The peers that shipped most converged on what PAN already does: gsd-core added checkable plan baselines, plan-time command validation, unattended review convergence and per-session pause/resume; BMAD 7 rebuilt on Agent Skills with worktree-aware config and review-depth levers; OpenSpec 2 moved to `.agents/skills/` and a router skill; Spec Kit hardened resume and rollback. The host tools absorbed two things PAN had planned to build (OTel GenAI spans in Claude Code and Codex, so MI-050 is skipped), and MCP put Tasks and Elicitation into general availability on Claude Code. The `2026-09-10` read ("converged on the thesis; the gap is publication and positioning") holds, and GitHub's plugin-only enterprise policy sharpens the publication half of it (MI-025).

**One change breaks a file PAN reads** (MI-183): Claude Code `2.1.334` added `cacheWrite5m`, `cacheWrite1h` and `longPrompt` to `modelPricing`. PAN's ledger reads only the old keys and drops a row that uses only the new ones.

## Items

| ID | Pri | Size | Pts | Title | Files | Gate / verify | Status |
|---|---|---|---|---|---|---|---|
| M2-1 | P1 | S | 2 | **Read the new `modelPricing` keys** (MI-183): accept `cacheWrite5m` / `cacheWrite1h` (each falls back to `cacheWrite`), keep the old keys, record a separate 1-hour rate; `longPrompt` noted, not priced, until PAN prices long-context tiers | `pan-wizard-core/bin/lib/cost.cjs`, `tests/cost*.test.cjs`, `docs/CLI-REFERENCE.md` | unit tests: old keys only, new keys only, both, a partial row refused, 1h rate distinct | DONE `2026-12-02` |
| M2-2 | P2 | XS | 1 | **Recommend the current flagship** (MI-184) | `bin/install.js` | installer test reads `RECOMMENDED_MODELS` against the rate table's newest Fable-tier row | DONE `2026-12-02` |
| M2-3 | P2 | S | 2 | **Codex guard blocks on failure under enforce** (MI-186): `onFailure: "block"` on the pan-guard registration when `hooks.guard` is `enforce` | `bin/install-lib.cjs` (`mergeCodexHooksConfig`), `tests/` | unit tests on the merged hooks config: enforce writes it, report does not, uninstall strips it | SKIPPED `2026-12-02` (see the superplan) |
| M2-4 | P2 | M | 4 | **Plan-time check that `<automated>` commands parse** (MI-185): `verify plan-structure` warns on a command whose shell syntax fails `bash -n` (when bash exists) or whose `node -e` body fails `node --check`; nothing is executed | `pan-wizard-core/bin/lib/verify-plan-set.cjs` or `verify.cjs`, `agents/pan-plan-checker.md`, tests | unit tests: valid, broken quote, broken `node -e`, no bash on the machine (skipped, not failed) | DONE `2026-12-02` |

### Hand-offs to `/reality-check` (paths PAN writes or depends on)

1. Claude Code `2.1.334`: auto-compact near 400K on most 1M models — context-monitor thresholds and state re-inject cadence.
2. OpenCode `2.3.1`: background compaction on by default — does the PAN plugin's compaction hook still fire and when; OpenCode reads `CLAUDE.md` again where no `AGENTS.md` exists.
3. Copilot CLI `1.0.115`: Claude Code hooks with an empty matcher run for every event — re-measure the hook step-aside (measured on `1.0.88`); `1.0.117` explicit tool exposure for custom agents — the emitted `.github/agents` tool lists.
4. Codex `0.169.0`: `codex exec` ignores project config and MCP servers in untrusted directories — headless runs of local installs and the harness on Codex (MI-104).
5. Gemini CLI: changelog stops at `v0.64`, "replaced by Antigravity CLI" for unpaid tiers (MI-082); Antigravity `2.36.0` reads `~/.agents/skills` (MI-026).

## Session queue

| Session | Items | Pts | Why this order |
|---|---|---|---|
| 1 | M2-1, M2-2, M2-3, M2-4 | 9 | Correctness first (a file PAN reads changed), then the two small runtime adaptations, then the plan-time check |

## What not to do — re-affirmed `2026-12-02`

The inherited list holds. Added: do not build an OTel GenAI export (MI-050): the hosts now emit it. Do not replace the nonce merge gate with Elicitation while only one runtime supports it (MI-187). Do not link one skills copy into each runtime directory (MI-014): `--unified-skills` already shares the tree, and links break on Windows.

## Sources read

Scout A: Claude Code raw `CHANGELOG.md` with versions dated from `npm view @anthropic-ai/claude-code time`; Codex, Gemini CLI, OpenCode (`anomalyco/opencode`) and Copilot CLI releases API (`per_page` 50–100); `antigravity.google/docs/changelog`; Anthropic pricing page. Scout B: releases API and README/CHANGELOG for Spec Kit, OpenSpec, gsd-core, BMAD, Superpowers, Taskmaster; the official Claude plugin marketplace JSON parsed with `gh api`. Scout C: the entrants' READMEs and releases API; `agent-plugins-spec` PRs #89 and #96; `modelcontextprotocol` PRs #3415, #3466, #3510, #3588 and the release-cycle post; `claude.com/resources/articles/skills-over-mcp-tasks-and-more` (`2026-11-24`); Anthropic "Building strong safety evaluations" and "Building always-on agents" (`2026-11-13`); OpenAI "Rethinking skills and prompts for GPT-6 Astra" (undated); GitHub changelog `2026-11-16` and `2026-11-18`. All read `2026-12-02`.

### Verification caveats

- The OpenAI post carries no date on the page; MI-188 rests on it and stays WATCH.
- Entrant star counts are secondary and were not used for any verdict.
- Codex releases API returned HTTP 502 at `per_page=100`; three pages of 50 were read instead.

## Addendum `2026-12-07` (weekly scan)

Window `2026-12-02` → `2026-12-07`, delta only. Ledger rows MI-195 to MI-201. Nothing small enough to build in the same run with a mechanical gate; four items queued. No release: each lands in `[Unreleased]`.

| ID | Pri | Size | Pts | Title | Files | Gate / verify | Status |
|---|---|---|---|---|---|---|---|
| W1 | P1 | M | 4 | Context % meaning since Claude Code 2.1.336 (MI-195) | `hooks/pan-statusline.js`, `hooks/pan-context-monitor.js` | fixture test feeding both meanings; a live statusline sample on the current Claude Code | done `2026-12-14` |
| W2 | P3 | S | 2 | `omitClaudeMd` on read-only judges (MI-040) | `agents/pan-plan-checker.md` and the other judges, `bin/install-lib.cjs` frontmatter emission | MI-022 live check, install test per runtime (Claude only) | dropped `2026-12-15`, owner decision (ADR-0046 D7) |
| W3 | P2 | S | 2 | Codex guard fails closed with `onFailure: block` (MI-196) | `bin/install-lib.cjs` Codex hook merge | Codex docs read first; `tests/fixtures/hook-vocabulary.json`; Codex hook test | open |
| W4 | P3 | S | 2 | Record interrupted turns from the `Interrupt` event (MI-197) | `hooks/pan-trace-logger.js`, `HOOK_EVENT_MAP` | hook-vocabulary fixture from the docs; trace-logger test | built `2026-12-15`, `[Unreleased]` |

Hand-offs to `/reality-check`: hooks and statusline can now come from Claude Code managed settings (2.1.336), which can override PAN's registrations; cloud sessions refuse plugin hooks that reach outside the plugin with `../` (2.1.335); OpenCode also loads `~/.config/opencode/.opencode` (2.4.5) and its repository moved to `anomalyco/opencode`.

Convergence: the window's peer releases (BMAD's coverage audit and verbatim requirement IDs) move further toward PAN's traceable, gated loop; OpenSpec's unenforced lifecycle actions move the other way. The read from `2026-12-02` holds.

Sources: Claude Code CHANGELOG and npm publish times; Codex, OpenCode, Copilot CLI and Gemini CLI releases APIs; code.claude.com sub-agents and agent-teams pages; spec-kit, BMAD-METHOD and OpenSpec releases APIs; anthropics/claude-plugins-official commits; MCP, Agent Skills and AGENTS.md repository commits. All read `2026-12-07`. Not read: Codex docs (hooks shape unverified), Antigravity, github.blog/changelog.

## Addendum `2026-12-14` (weekly scan)

Window `2026-12-07` → `2026-12-14`, delta only. Ledger rows MI-202 to MI-205. W1 was built in this run. W2 to W4 stay queued: W4's event is now documented, and W3's `onFailure` is still not on the Codex hooks page. No release: each lands in `[Unreleased]`.

| ID | Pri | Size | Pts | Title | Files | Gate / verify | Status |
|---|---|---|---|---|---|---|---|
| W5 | P2 | S | 2 | The context monitor reads the window from the hook payload (MI-202) | `hooks/pan-context-monitor.js` | captured main, subagent and headless payloads as fixtures; the model table stays as the fallback | built `2026-12-15`, `[Unreleased]`; main and subagent payloads captured, headless not |
| W6 | P2 | S | 2 | Codex default model follow-up (MI-203) | `pan-wizard-core/bin/lib/core.cjs`, `cost.cjs`, `tests/fixtures/documented-default-models.json` | Codex docs and the OpenAI pricing page re-read the same day; the default-models test | built `2026-12-16`, `[Unreleased]` |

Hand-offs to `/reality-check`: Claude Code skips a skill, command or agent whose frontmatter is over 64 KB (2.1.340), and `claude plugin validate --strict` no longer fails on a plugin's `bin/` folder (2.1.346).

Convergence: peers keep adding isolation for parallel agents (OpenSpec's dedicated checkouts) and host tools keep exposing context accounting to hooks. Both move toward PAN's thesis; the read from `2026-12-02` holds.

Not read: GitHub's changelog blog, Antigravity docs, OpenAI's pricing page.

## Addendum `2026-12-21` (weekly scan)

Window `2026-12-14` → `2026-12-21`, delta only. Ledger rows MI-206 and MI-207; MI-043 re-opened. Nothing was built: the only new item needs an owner decision. W3 stays queued (Codex has not documented `onFailure` on its hooks page, and the Codex CLI here is not logged in). No release: everything since `3.49.0` waits in `[Unreleased]`.

| ID | Pri | Size | Pts | Title | Files | Gate / verify | Status |
|---|---|---|---|---|---|---|---|
| W7 | P3 | M | 4 | Serve PAN's skills over MCP for clients that have the server but no install (MI-043) | `pan-wizard-core/mcp/` | the bridge lists skills only where the runtime has no native copy; a test that a full install never lists a skill twice | WATCH — owner, `2026-12-23`: watch longer (ledger MI-043) |

Hand-offs to `/reality-check`: Copilot CLI 1.0.129 also reads project skills and MCP servers from `.copilot/` (PAN writes `.github/`, still read), and Copilot ignores a directory's `.github/mcp.json` when the same directory has a `.mcp.json`, so a project with both Claude and Copilot installed serves PAN to Copilot from Claude's entry (MI-206).

Convergence: two host tools now load skills over MCP, and Copilot loads Agent Plugins 1.1. Packaging keeps converging on the standards PAN already emits; the read from `2026-12-02` holds.

Not read: GitHub's changelog blog, Antigravity docs, the Codex hooks page, the MCP specification.

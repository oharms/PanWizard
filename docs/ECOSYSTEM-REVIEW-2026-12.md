# Ecosystem Review — December 2026

**Date:** `2026-12-02` · **Tree:** `main` @ `10902de` (`3.46.0` released on npm, plus unreleased fixes; clean) · **Predecessor:** [ECOSYSTEM-REVIEW-2026-08.md](ECOSYSTEM-REVIEW-2026-08.md) and its dated sections through §13 (`2026-11-07`), whose full re-run was due around `2026-11-22`.

**Companion:** the market idea scan of the same day, [specs/market-ideas-2026-12.md](specs/market-ideas-2026-12.md), and the combined work plan [specs/market-delta-2026-12-superplan.md](specs/market-delta-2026-12-superplan.md).

## 1. Verdict

The suite, the release gates, local CI and GitHub CI are green on `main`, and a packed build installs and runs on all five runtimes. The market kept converging on PAN's thesis: the peers that shipped most in the window (gsd-core, BMAD 7, OpenSpec 2, Spec Kit) built what PAN already has (checkable plan baselines, worktree-aware state, Agent Skills packaging, hardened resume), and the host tools absorbed one thing PAN had planned to build (OpenTelemetry GenAI usage spans). The highest-leverage move is a correctness sweep against three host-tool changes that degrade PAN today without failing anything visibly: Claude Code now compacts 1M-context sessions near 400K tokens (PAN's checkpoint note never fires), its per-model pricing gained cache-write keys PAN does not read, and Copilot now enforces custom agents' tool lists, which drops a tool name PAN emits in the wrong syntax.

## 2. What changed in the window (`2026-11-07` → `2026-12-02`)

### 2.1 Host tools — surfaces PAN writes or reads

| Runtime | Change (version · date) | Bearing on PAN | Verdict | Source |
|---|---|---|---|---|
| Claude Code | Auto-compact near 400K on Fable, Sonnet 5+, Haiku 5.5 and Opus 4.7+ 1M models, `-p` and SDK included, rolling out (`2.1.334` · `2026-12-01`) | `hooks/pan-context-monitor.js` takes `auto` as the full 1M window and computes its trigger near 967K; the 35% and 25% notes need far more context than a session reaches before compaction | DEGRADES — fix R1 | CHANGELOG + `code.claude.com/docs/en/model-config` · `2026-12-02` |
| Claude Code | `modelPricing` gains `cacheWrite5m`, `cacheWrite1h`, `longPrompt` (`2.1.334`) | `cost.cjs` `ratesFromModelPricing` requires the old `cacheWrite`, so a row written with only the new keys is dropped and the ledger bills list price; the 1-hour rate is never distinct | DEGRADES — fix M2-1 | CHANGELOG (the settings reference still lists the old keys) · `2026-12-02` |
| Claude Code | Fable 5.2 is the default Fable model (`2.1.321` · `2026-11-09`) | `bin/install.js` still recommends the previous Fable model | WRONG (minor) — M2-2 | CHANGELOG + pricing page |
| Claude Code | `PreSkillShellCommand` hook event (`2.1.332`); `/status` lists broken agent and skill files (`2.1.327`); `engines` gate in `plugin.json` (`2.1.323`) | Usable additions; the hook event needs a version gate | WATCH (MI-190, MI-194) | CHANGELOG |
| Codex | `codex exec` keeps project config and MCP off in untrusted directories (`0.169.0` · `2026-11-13`) | `autodev`'s Codex runner works in the project directory and relies on the local `.codex` install | NEEDS LIVE CHECK — R6 | releases API, PR #60041 |
| Codex | hooks `onFailure: "block"` (`0.173.0` · `2026-12-02`); statusline usage fields; native USD turn-cost telemetry | The guard can fail closed under `enforce` | USE — M2-3 | releases API |
| Copilot CLI | Subagents respect a custom agent's tool list (`1.0.117` · `2026-11-27`); Claude-format hooks with an empty matcher run for every event (`1.0.115`) | `convertCopilotToolName` passes `mcp__context7__*` through, which is not Copilot's `server/*` syntax, so the four research and planning agents that list it lose it; the hook step-aside keys on the script name and is unaffected | DEGRADES — fix R3; step-aside NO EFFECT | releases API + Copilot custom-agents reference |
| OpenCode | Background compaction on by default (`2.3.1` · `2026-11-18`) | The plugin's `session.hook('compaction')` is called from the background path too (OpenCode source `compaction.ts` → `model-request.ts`); the block is built when the summary starts | NO EFFECT | releases API + source |
| Gemini CLI / Antigravity | Gemini CLI releases are fixes only; its docs changelog says it was replaced by Antigravity CLI for unpaid tiers. Antigravity `2.36.0` reads user-level `~/.agents/skills` | Roster question (MI-082) and the shared-tree consumer (MI-026) | WATCH | releases API, `antigravity.google/docs/changelog` |

### 2.2 Standards

| Standard | Change | Bearing on PAN |
|---|---|---|
| MCP | No spec release; releases move to twice a year (next `2027-03-30`, SEP-3398). Skills over MCP is Beta and Claude Code `2.1.331`+ consumes it; Tasks and Elicitation are GA in Claude and Claude Code (`2026-11-24`); an Events extension merged with no SDK yet | New facts for MI-043 (skills over MCP) and MI-027 / MI-187 (elicitation for the merge gate); both stay WATCH while one runtime supports them |
| Agent Plugins | Portable lifecycle hooks (`hooks.json`) merged for 1.1.0, unreleased; privacy and terms URLs | MI-191 WATCH until 1.1.0 is tagged |
| Agent Skills, AGENTS.md | No change (governance moved to the Agentic AI Foundation just before the window) | — |
| GitHub Copilot policy | Enterprise `strictPluginOnlyCustomization` blocks standalone skills, agents, hooks and MCP from user and project sources; team-default Agent Plugins GA | A `.github/` install can be blocked where this is on; only a plugin passes. Raises the value of publishing the Agent Plugins bundle (MI-025) |

### 2.3 Models and pricing

Every `claude-*` row in the rate table was re-read against `platform.claude.com/docs/en/about-claude/pricing` on `2026-12-02` (input, five-minute and one-hour cache writes, cache hits, output, and Haiku 5.5's long-context tier): no mismatch. The table's verified-at date is a week from its staleness threshold; re-dating it is R5. Codex's catalogue default moved to GPT-6.2 Sol (`0.171.0`); Antigravity's default is Gemini 4 Neon.

## 3. The mapping — PAN against the market

| Dimension | PAN today (evidence) | Best peer or native | Verdict | Trend |
|---|---|---|---|---|
| Durable planning state | `.planning/` with typed records, journal, pauses | BMAD 7 `_bmad/` follows worktrees; gsd-core STATE.md size budget | AHEAD | converging |
| Plan verification | plan-checker, `verify plan-set`, phase gate | gsd-core plan-time command validation and checkable baselines | PARITY — M2-4 closes the parse check | converging |
| Post-execution verification + UAT | engine-run test gate, verifier, UAT, reconcile | gsd-core deep verify through a browser before UAT | BEHIND on browser evidence (MI-045) | peers moving |
| Context-rot prevention | fresh-context subagents, state re-inject after compaction | host compaction changes (Claude Code 400K, OpenCode background) | PARITY — the checkpoint note needs R1 | host-driven |
| Test cadence | `group` default, measured twice (ADR-0054) | OpenAI guidance against over-prompted testing | AHEAD on measurement | new |
| Cross-runtime portability | five runtimes, markdown workflows, shared `.agents/` tree | gsd-core cross-runtime plan execution; OpenSpec single skills copy | AHEAD | converging |
| Cost ledger accuracy | dated rate table, cache economics | hosts now emit OTel GenAI usage themselves | AHEAD; MI-050 dropped as redundant | host-driven |
| Plugin / marketplace distribution | Claude plugin and Agent Plugins bundle built, npm only | Copilot team-default plugins; plugin-only enterprise policy | BEHIND — published nowhere but npm (MI-025) | widening |
| Behavioural evals against deployed installs | harness tiers, paid A/B scenarios | entrants run skill evals with and without the plugin | AHEAD | — |
| Install footprint | the core is copied per runtime plus once more under `--unified-skills` (measure: `du -sk` per runtime directory in a five-runtime install) | single shared copies (OpenSpec 2) | BEHIND on size (RC18 open) | — |

## 4. Planned moves

1. **Correctness against the host changes** (R1, M2-1, R3, M2-2, R5, M2-3): small, measurable, and each degrades users today. Gate: unit tests per fix; the context monitor checked against Claude Code's documented 400K behaviour; a live check where a CLI is present.
2. **Close the plan-verification parity gap** (M2-4) and correct the stale plan statuses this run refuted (R4).
3. **Footprint and publication** — share one core across runtimes where the runtime allows it (RC18, R7) and decide publication of the Agent Plugins bundle (MI-025), which GitHub's plugin-only policy made more valuable. Design first; neither is a one-session change.

## 5. What not to do — carried forward

All inherited entries hold: do not derive a runtime-integration test from the installer's own table alone · do not retire the markdown workflows · do not chase a sixth runtime · do not standardise `.planning/` · do not soften the behavioural harness · do not list on a skills marketplace on quality grounds alone · do not fork the skills compiler · do not emit frontmatter a runtime has not been seen to read · do not add a model rate without a primary citation. Added on `2026-12-02`: do not build an OTel GenAI export (the hosts emit it) · do not replace the nonce merge gate with elicitation while one runtime supports it · do not link one skills copy into each runtime directory (links break on Windows; `--unified-skills` already shares the tree).

## 6. Verification caveats

- The 400K compaction is rolling out; whether this account has it is a live check (`/autocompact` with no value in Claude Code `2.1.334`).
- The `modelPricing` key names rest on the CHANGELOG; the settings reference had not caught up on `2026-12-02`. `longPrompt`'s shape is undocumented, so it is noted, not priced.
- Codex, Gemini CLI, OpenCode, Copilot CLI and Antigravity are not installed on this machine: R6 (Codex trust), the Copilot context7 effect, and the Antigravity reads are code-and-source findings, not live runs. Commands for each are in the plan.
- The OpenAI skills guidance carries no date on its page.

## 7. Cadence

Next full run around `2027-01-15`, or earlier on: a Claude Code change to compaction or `modelPricing`, a Copilot change to custom-agent tool syntax, Agent Plugins 1.1.0 being tagged, or the rate table's verified-at date passing its staleness threshold.

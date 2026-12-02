# Market Delta — December 2026 Superplan

**Date:** `2026-12-02` · **Tree:** `main` @ `10902de` (`3.46.0` + unreleased fixes)
**Inputs:** [market-ideas-2026-12.md](market-ideas-2026-12.md) (the idea scan, items M2-1 to M2-4) and the reality check written up in [../ECOSYSTEM-REVIEW-2026-12.md](../ECOSYSTEM-REVIEW-2026-12.md). This file is the one plan built from both; `/execplan` consumes its session queue.

## Baseline

| Item | Value |
|---|---|
| Suite and gates | green: `npm run test:all`, `npm run release:check`, `npm run ci:local` on the last landed commit; GitHub CI green on `main` |
| Deployed install | a packed build installs on all five runtimes and its engine, hooks and MCP bridge answer (checked `2026-12-02` in `C:\Project\pantesting\reality-check-1202`) |
| Rate table | every `claude-*` row matches the pricing page read `2026-12-02`; `RATES_VERIFIED_AT` is a week from stale |
| Harness ledger | no open findings (`harness/ledger.jsonl`) |
| Inherited plan statuses | every Done claim re-verified and holds; four Open/Blocked/Parked statuses are stale (Corrections below) |

## Findings

| # | Finding (verified `2026-12-02`) | Source | Class |
|---|---|---|---|
| RC1 | On a Claude Code session using a native 1M model with the default `auto` window, the context monitor sets its trigger near 967K while Claude Code `2.1.334` compacts near 367K: the 35% and 25% checkpoint notes never fire before compaction. The window variable's `k`/`M` suffixes are also ignored | `hooks/pan-context-monitor.js` (window resolution and `COMPACT_MARGIN`); Claude Code CHANGELOG `2.1.334`, `model-config` docs | P1 WRONG |
| RC2 | A `modelPricing` row using only `cacheWrite5m`/`cacheWrite1h` is dropped, so the ledger bills list price; the one-hour write rate is never distinct (= M2-1) | `pan-wizard-core/bin/lib/cost.cjs` `ratesFromModelPricing` | P1 WRONG |
| RC3 | Copilot CLI `1.0.117` enforces custom agents' tool lists; PAN emits `mcp__context7__*`, which is not Copilot's `server/*` syntax, so the four agents that list context7 lose it there | `bin/install-lib.cjs` `convertCopilotToolName`; `tests/installer-functions.test.cjs` pins the passthrough | P1 WRONG |
| RC4 | Four inherited statuses are stale: 2026-09 superplan item 5c (Blocked → Done, measured on both chains), item 11 (Parked → Closed by RC25), item 13 (Blocked → blocker gone: the rows exist in `cost.cjs`), and `OUTSTANDING-2026-08` L2 (Open → Resolved) | the two plan files | P1 WRONG (docs) |
| RC5 | `RATES_VERIFIED_AT` will pass its staleness threshold around `2026-12-09` though the rows were re-verified today | `cost.cjs`; `pan-tools models check` | P2 STABILITY |
| RC6 | `codex exec` keeps project config and MCP off in untrusted directories (`0.169.0`); autodev's Codex runner runs in the project directory and relies on the local install | `pan-wizard-core/bin/lib/hosts.cjs`, `autodev.cjs` | P4 FEATURE GAP (needs a live check) |
| RC7 | The install footprint: the core is copied once per runtime and once more under `--unified-skills` (measure with `du -sk` over the runtime directories of a five-runtime install) | RC18 of the September plan, still open | P4 FEATURE GAP |
| RC8 | The alias skills of `/pan:focus-*` each carry a near-full copy of the focus workflow body; they are the only emitted skills far over the body budget (measure: bytes/4 over `.agents/skills/*/SKILL.md` after a `--unified-skills` install) | R61 alias design | P7 POLISH |
| RC9 | The Agent Plugins bundle is published nowhere but npm while Copilot added plugin-only enterprise policy and team-default plugins (MI-025) | GitHub changelog `2026-11-16`, `2026-11-18` | P5 NEW FEATURES (decision) |
| RC10 | Live-DOM verification before UAT shipped in a direct peer (gsd-core `v1.23.0`, MI-045) | releases API | P5 NEW FEATURES |

## Items

| ID | Pri | Size | Pts | Title | Files | Gate / verify | Status |
|---|---|---|---|---|---|---|---|
| R1 | P1 | S | 2 | **Context monitor follows Claude Code's 400K compaction**: unset or `auto` on a native 1M Anthropic model uses a 400K window; fall back to the full window once usage passes it with no compaction seen; parse `k`/`M` suffixes; header comment and `docs/HOOKS.md` | `hooks/pan-context-monitor.js`, `tests/context-monitor-hook.test.cjs`, `docs/HOOKS.md` | unit tests: 1M model with `auto` warns at the 400K-based thresholds; explicit window wins; `400k` parsed; fallback past 400K; live `/autocompact` check when the rollout reaches this account | DONE `2026-12-02` |
| M2-1 | P1 | S | 2 | Read the new `modelPricing` keys (RC2) | see market-ideas-2026-12 | see there | DONE `2026-12-02` |
| R3 | P1 | XS | 1 | **Copilot tool names for MCP tools**: map `mcp__<server>__<tool or *>` to `<server>/<tool or *>` | `bin/install-lib.cjs` `convertCopilotToolName`, `tests/installer-functions.test.cjs` | unit test of the mapping; the emitted `.github/agents/pan-planner.agent.md` lists `context7/*`; live `copilot -p` check where the CLI exists | DONE `2026-12-02` |
| R4 | P1 | XS | 1 | **Correct the stale statuses** (RC4) in the September superplan and `OUTSTANDING-2026-08` | `docs/specs/market-delta-2026-09-superplan.md`, `docs/audits/OUTSTANDING-2026-08.md` | each corrected row cites its evidence | DONE `2026-12-02` (this run) |
| R5 | P2 | XS | 1 | **Re-date the rate table** after today's full row check | `pan-wizard-core/bin/lib/cost.cjs` | `pan-tools models check` reports not stale; the commit cites the pricing page read | DONE `2026-12-02` |
| M2-2 | P2 | XS | 1 | Recommend the current flagship | see market-ideas-2026-12 | see there | DONE `2026-12-02` |
| M2-3 | P2 | S | 2 | Codex guard blocks on failure under `enforce` | see market-ideas-2026-12 | see there | SKIPPED `2026-12-02` — `hooks.guard` is read when the hook runs, and the guard handles its own errors in both modes; `onFailure: "block"` would fire only when the guard cannot run at all, and then block every tool call even in the default `report` mode |
| M2-4 | P2 | M | 4 | Plan-time check that `<automated>` commands parse | see market-ideas-2026-12 | see there | DONE `2026-12-02` |
| R6 | P4 | S | 2 | **Codex trust before an autodev run**: refuse with the `codex exec --trust` hint when `$CODEX_HOME/config.toml` holds no trust entry for the project | `pan-wizard-core/bin/lib/autodev.cjs` or `hosts.cjs`, tests | live check first: in a fresh `--codex --local` project never opened interactively, `codex exec` with and without `--trust` lists different skills or MCP servers | BLOCKED — no Codex CLI on this machine |
| R7 | P4 | L | 10 | **One shared core per project** where a runtime allows it (RC7): design note first (which runtimes resolve a core outside their own directory, how the manifest and `/pan:update` track it), then the installer change | `bin/install.js`, `bin/install-lib.cjs`, an ADR | five-runtime install footprint measured before and after; every runtime's engine, hooks and MCP bridge answer from the packed install | OPEN — design first |
| R8 | P7 | M | 4 | **Thin alias skills** (RC8): an alias skill points at its target instead of repeating the body | `bin/install-lib.cjs` skill emission, tests | emitted alias skills under the body budget; the alias still resolves the same command | OPEN |
| R9 | P5 | L | 10 | **Browser evidence before UAT** (RC10, MI-045): an optional verifier step that drives a browser MCP server for interaction-level truths and records the evidence | `agents/pan-verifier.md`, `pan-wizard-core/workflows/verify-phase.md`, a harness scenario | a tier-2 scenario on a seed with a web UI; off by default; no new dependency | OPEN — design first (`/featureAI`) |
| R10 | P5 | — | — | **Publish the Agent Plugins bundle** (RC9, MI-025): owner decision on which marketplace(s) | — | — | DECISION — owner |

## Session queue

| Session | Items | Pts | Why this order |
|---|---|---|---|
| 1 | R1, M2-1, R3, R5, M2-2, M2-3, M2-4 | 13 | Every item corrects or adapts to a host change that degrades users today; all are small and independently gated. Release `3.46.1` (or `3.47.0`) after it |
| 2 | R8, then the R7 design note and R9 design (`/featureAI`) | 4 + design | Polish that is safe, then the two larger changes designed before they are built |
| 3 | R7, R9 | 20 | Behaviour and packaging changes, each behind its design and a paid or live gate |
| — | R6 | 2 | When a Codex CLI is available on a test machine |
| — | R10 | — | When the owner decides |

## Corrections to inherited plans (applied `2026-12-02`)

- `market-delta-2026-09-superplan.md` item 5c: Blocked → Done (both chains measured, ECOSYSTEM-REVIEW-2026-08 §9).
- `market-delta-2026-09-superplan.md` item 11: Parked → Closed (RC25: splitting the body made it worse).
- `market-delta-2026-09-superplan.md` item 13: Blocked on sources → unblocked (the rows exist in `cost.cjs`).
- `OUTSTANDING-2026-08` L2: Open → Resolved (no "200K" left in the branding drafts).

## What not to do

As listed in §5 of [../ECOSYSTEM-REVIEW-2026-12.md](../ECOSYSTEM-REVIEW-2026-12.md): every inherited entry holds; added are no OTel GenAI export, no elicitation-only merge gate while one runtime supports it, and no per-runtime links to one skills copy.

## Sources

The market scan's sources are listed in [market-ideas-2026-12.md](market-ideas-2026-12.md). The reality check read, on `2026-12-02`: Claude Code `CHANGELOG.md` (`2.1.334`) and `code.claude.com/docs/en/model-config` and `/settings-reference`; `platform.claude.com/docs/en/about-claude/pricing`; the Codex release notes and PR #60041; the Copilot CLI release notes and its custom-agents configuration reference; OpenCode `v2.3.1` release notes, PR #64290 and `packages/core/src/session/compaction.ts` / `model-request.ts`.

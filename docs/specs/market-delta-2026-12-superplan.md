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
| R7 | P4 | L | 10 | **One shared core per project** where a runtime allows it (RC7): design note first (which runtimes resolve a core outside their own directory, how the manifest and `/pan:update` track it), then the installer change | `bin/install.js`, `bin/install-lib.cjs`, an ADR | five-runtime install footprint measured before and after; every runtime's engine, hooks and MCP bridge answer from the packed install | CLOSED `2026-12-02` — design reaffirms one core per runtime (Session 2 plan below); its defect is R11 |
| R8 | P7 | M | 4 | **Thin alias skills** (RC8): an alias skill points at its target instead of repeating the body | `bin/install-lib.cjs` skill emission, tests | emitted alias skills under the body budget; the alias still resolves the same command | DONE `2026-12-03` |
| R9 | P5 | L | 10 | **Browser evidence before UAT** (RC10, MI-045): an optional verifier step that drives a browser MCP server for interaction-level truths and records the evidence | `agents/pan-verifier.md`, `pan-wizard-core/workflows/verify-phase.md`, a harness scenario | a tier-2 scenario on a seed with a web UI; off by default; no new dependency | DONE `2026-12-04`: built as R9a (engine, `d299c98`, released `3.47.0`), R9b (agent, `966d322`) and R9c (live gate, `a4e4632`), both released `3.48.0` |
| R10 | P5 | — | — | **Publish the Agent Plugins bundle** (RC9, MI-025): owner decision on which marketplace(s) | — | — | DECISION — owner |

## Session queue

| Session | Items | Pts | Why this order |
|---|---|---|---|
| 1 | R1, M2-1, R3, R5, M2-2, M2-3, M2-4 | 13 | Every item corrects or adapts to a host change that degrades users today; all are small and independently gated. Release `3.46.1` (or `3.47.0`) after it. *Released (`2026-12-05` note): sessions 1 and 2 and field fixes F1–F5 in `3.47.0` (`2026-12-03`); F6 in `3.47.1` (`2026-12-04`); session 3 (R9b, R9c) in `3.48.0` (`2026-12-05`).* |
| 2 | R8, then the R7 design note and R9 design (`/featureAI`) | 4 + design | Polish that is safe, then the two larger changes designed before they are built |
| 3 | R7, R9 | 20 | Behaviour and packaging changes, each behind its design and a paid or live gate |
| — | R6 | 2 | When a Codex CLI is available on a test machine |
| — | R10 | — | When the owner decides |

## Corrections to inherited plans (applied `2026-12-02`)

- `market-delta-2026-09-superplan.md` item 5c: Blocked → Done (both chains measured, ECOSYSTEM-REVIEW-2026-08 §9).
- `market-delta-2026-09-superplan.md` item 11: Parked → Closed (RC25: splitting the body made it worse).
- `market-delta-2026-09-superplan.md` item 13: Blocked on sources → unblocked (the rows exist in `cost.cjs`).
- `OUTSTANDING-2026-08` L2: Open → Resolved (no "200K" left in the branding drafts).


## Session 2 plan — `2026-12-02`

Three read-only investigations (alias rendering measured on a packed `--unified-skills` install; the core layout measured on five-runtime installs with and without `--unified-skills`; gsd-core `v1.23.0`'s deep verify read from its source and PR #6378) turned R7, R8 and R9 into the items below.

### Findings

| # | Finding (verified `2026-12-02`) | Evidence | Class |
|---|---|---|---|
| RC11 | The four `/pan:focus-*` step aliases each carry a full copy of the `/pan:focus-auto` command (`renderCommandAlias` copies the target body on purpose), yet the target's own `<routes>` block tells the model to follow one named workflow and ignore the rest. The routed aliases are a large share of the emitted `SKILL.md` bytes (measure: bytes of `.agents/skills/pan-focus-*/SKILL.md` against the rest), doubled by the Claude mirror, and they fall over Codex's per-skill byte budget | `bin/install-lib.cjs` `renderCommandAlias`; `commands/pan/focus-auto.md` `<routes>` | P7 POLISH |
| RC12 | Under `--unified-skills`, `copySharedCore` rewrites the shared `.agents/pan-wizard-core` with the path prefix of whichever runtime installed last, so its workflows point every runtime at another runtime's directory (for example `./.github/settings.json` in `workflows/learn.md`) | `bin/install.js` `copySharedCore`; probe install | P1 WRONG |
| RC13 | A single shared core is not a byte saving the installer can take cheaply: most `.md` files in each core differ per runtime (path prefix, attribution, converters), runtime detection reads the core's own path (`hostRuntime()`), OpenCode's permission grant and every MCP registration name the per-runtime core, and global installs cannot share. The non-`.md` files are identical across runtimes, but linking them is the trap ADR-0048 and MI-014 already rejected | `core.cjs` `hostRuntime`, `install.js` OpenCode grants and MCP registration, ADR-0048, MI-014 | decision input |
| RC14 | Browser evidence before UAT: gsd-core runs a separate behaviour verifier (off by default, tries the browser MCP tools rather than scanning config, never starts a server, classes each behaviour `machine` or `judgment`, rewrites its checkpoint file each run, takes no screenshots). PAN's verifier marks visual and user-flow truths as always needing a person, and its T4 check only asks whether Playwright tests exist | gsd-core `v1.23.0`; `agents/pan-verifier.md`, `workflows/verify-phase.md`, `uat.cjs` | P5 NEW FEATURES |

### Decisions

- **R7 closed — one core per runtime stays** (RC13). Write a dated note on ADR-0048 with the measurements and blockers; MI-014 stays DECLINED. Re-open only on its recorded triggers (a user complaint about install size, a runtime refusing the nested core path, a second runtime-neutral consumer). If it fires, the work is XL, not L: the core's `.md` files must become runtime-neutral first.
- **R9 adopted as a design** (RC14), built in PAN's idiom rather than gsd's: evidence is a JSON record the engine validates, not free markdown; only the person marks a UAT test passed; off by default; PAN never ships or installs a browser server.

### Items

| ID | Pri | Size | Pts | Title | Files | Gate / verify | Status |
|---|---|---|---|---|---|---|---|
| R11 | P1 | S | 2 | **Runtime-neutral shared core under `--unified-skills`** (RC12): `copySharedCore` writes runtime-neutral wording instead of the last installer's prefix (the approach `rewriteAgentReferenceCopy` already uses) | `bin/install.js`, `tests/unified-skills-install.test.cjs` | five-runtime `--unified-skills` install: no file under `.agents/pan-wizard-core` names `./.claude/`, `./.codex/`, `./.gemini/`, `./.opencode/` or `./.github/`; the test fails on the current code | DONE `2026-12-03` |
| R8 | P7 | S | 2 | **Thin routed aliases** (RC11): when an alias's preset arguments match a `<routes>` line of the target, `renderCommandAlias` emits the frontmatter, the "is now" note and that one route line (its workflow `@`-path, rewritten per runtime as today); an alias with no matching route keeps the full copy | `bin/install-lib.cjs` `renderCommandAlias`, `tests/consolidate-surfaces.test.cjs`, `tests/scenarios/command-aliases.test.cjs` | a routed-alias unit case; every runtime's routed alias stays under the Agent Plugins skill byte cap and its workflow path resolves; the existing alias scenario still passes on all five runtimes | DONE `2026-12-03` (`26a85d0`, released `3.47.0`) |
| R12 | P6 | XS | 1 | **ADR-0048 dated note** (RC13) and MI-014's ledger row | `docs/decisions/ADR-0048-*.md`, `docs/specs/market-ideas-ledger.md` | links validate | DONE `2026-12-03` |
| R9a | P5 | M | 4 | **Browser evidence, engine half**: `{phase}-browser-evidence.json` schema and a validate verb; `scaffold uat` turns judgment, failed and not-checked items into tests (a failed one carries what was observed), lists passed items in a read-only "machine-checked" section that is not a test, and ignores evidence whose recorded commit is not `HEAD`; config `workflow.browser_evidence` and `workflow.browser_evidence_screenshots`, both off | `pan-wizard-core/bin/lib/uat.cjs` (or a new module), `pan-tools.cjs`, `templates/config.json`, `config.cjs`, tests | unit tests: schema rejects bad verdicts, a missing source and oversized observed text; UAT with evidence; stale commit ignored; no evidence behaves as today; CRLF parity; `uat record` unaffected by the new section | DONE `2026-12-03` (`d299c98`, released `3.47.0`) |
| R9b | P5 | M | 4 | **Browser evidence, agent half**: a `pan-ui-prober` agent (no shell; never starts a server; tries the browser tools and records `no_browser_mcp` as not checked, never a failure; page text untrusted; one attempt, no retries) spawned by `verify-phase.md` after the verifier only when the setting is on and the plan has visual truths; target URL from an optional `ui_target:` in the plan frontmatter; per-runtime tool grants (Claude, Copilot via R3's mapping, OpenCode; Gemini and Codex record not checked until a live gate shows the tools reach the agent) | `agents/pan-ui-prober.md`, `workflows/verify-phase.md`, `bin/install-lib.cjs`, prompt-rules, surface | prompt-lint and the surface/liveness registry pass; `prompt-rules.cjs --write` | DONE `2026-12-04`: spawned by `workflows/uat-walkthrough.md` just before `scaffold uat` (not after the verifier, so the record's commit is the one UAT reads); granted Bash for `git rev-parse HEAD` and its own `uat evidence` check, held to those two by the prompt and to the planning tree by the guard's `judge_write`; the existing converters gave the per-runtime grants, no `install-lib.cjs` change; tier-0 `ui-prober-no-browser` |
| R9c | P5 | S | 2 | **Browser evidence gate**: seed `ui-tiny` (one page, a tiny server, one visual truth with a planted defect) and a tier-2 scenario that registers a headless browser MCP server at run time; a second arm with no server must record `no_browser_mcp` and exit 0 | `harness/seeds/ui-tiny/`, `harness/scenarios/` | paid: the owner sets `--max-usd`; MI-045 → ADOPTED when it passes | DONE `2026-12-04`: `ui-prober-live-browser` and `ui-prober-live-no-browser` (two scenarios, since a harness arm shares its assertions), both green on Claude Code at the first run for $0.43 and $0.39 (runs `run-20261204-224455-EqFTCS`, `run-20261204-224327-vKukT9`); Playwright MCP `0.0.86` reached the subagent through its `mcp__playwright__*` grant. Codex, Gemini and OpenCode not run |

### Session queue (continues the one above)

| Session | Items | Pts | Why this order |
|---|---|---|---|
| 2 | R11, R8, R12, R9a | 9 | A defect first (R11), then the safe size cut (R8), the closed design written down (R12), and the engine half of browser evidence, which is useful and testable on its own |
| 3 | R9b, R9c | 6 + a paid run | The agent and its live gate, behind the setting that keeps them off by default |

### What not to do (added `2026-12-02`)

Do not move to one shared core by linking files (ADR-0048, MI-014; RC13). Do not let the browser prober mark a UAT test passed, start a server, or take screenshots by default.

## What not to do

As listed in §5 of [../ECOSYSTEM-REVIEW-2026-12.md](../ECOSYSTEM-REVIEW-2026-12.md): every inherited entry holds; added are no OTel GenAI export, no elicitation-only merge gate while one runtime supports it, and no per-runtime links to one skills copy.

## Sources

The market scan's sources are listed in [market-ideas-2026-12.md](market-ideas-2026-12.md). The reality check read, on `2026-12-02`: Claude Code `CHANGELOG.md` (`2.1.334`) and `code.claude.com/docs/en/model-config` and `/settings-reference`; `platform.claude.com/docs/en/about-claude/pricing`; the Codex release notes and PR #60041; the Copilot CLI release notes and its custom-agents configuration reference; OpenCode `v2.3.1` release notes, PR #64290 and `packages/core/src/session/compaction.ts` / `model-request.ts`.

## Field fixes F1–F6 (added `2026-12-05`)

Source: 25 `/pan:feedback --tool-errors --days 90` learning reports from four machines (`2026-12-03`), most on `3.45.0`, read with `harness/scripts/feedback-intake.cjs`; F6 from a post-update report the same day. These ids are local to this plan (the September superplan and the October memory spec use F-numbers for other things).

| ID | Finding (evidence) | Fix | Commit | Released | Status |
|---|---|---|---|---|---|
| F1 | Most failed edits were "File has not been read yet": agents found text with a search and edited without the Read tool | Read-before-Edit rule in every agent granted Edit, and the planner's roadmap step reads with the Read tool | `737235e` | `3.47.0` | DONE `2026-12-03` |
| F2 | The learning report ran the phase gate over every phase directory, so unplanned future phases counted as refusals | Gate refusals name the next command (`next`); the report counts open, planned phases only | `737235e` | `3.47.0` | DONE `2026-12-03` |
| F3 | `undeclared_test_edit` fired on new tests, a plan's own RED tests and tests declared in `<files>` | Guard reports only edits to existing, undeclared tests; `verify plan-structure` warns when a task's test file is missing from `files_modified` | `737235e` | `3.47.0` | DONE `2026-12-03` |
| F4 | `verification_stale` without a cheap remedy | The refusal names `verify refresh` when only committed comment changes followed verification | `737235e` | `3.47.0` | DONE `2026-12-03` |
| F5 | The field ran `3.45.0` with stuck phases | Release, plus `hygiene scan --format md`: each open phase with the one command that unblocks it | `737235e` | `3.47.0` | DONE `2026-12-03`; field update is the owner's |
| F6 | "Commands used: none" after `/pan:update`, `/pan:hygiene` and `/pan:feedback` ran (they spawn no subagent) | The stop hook records each turn's PAN command in `.planning/metrics/commands.jsonl`; `usage` and the report read it (OpenCode: subagent commands only) | `61f1938` | `3.47.1` | DONE `2026-12-04` |

Not yet measured: whether the field numbers dropped. That needs `/pan:feedback --tool-errors --days 3` reports from projects on `3.47.1` or later.

The design record for browser evidence (R9) is this plan's "Session 2 plan" section and the R9a–R9c rows; no separate ADR was written.

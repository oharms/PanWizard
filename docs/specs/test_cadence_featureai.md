# Test Cadence — Code Longer Before Testing — Feature Specification

**Generated:** 2026-12-02
**Version:** 1.0
**Status:** Proposed
**Source:** Owner request (2026-12-02): PAN's executing agents should code longer before testing. Started on the owner's other machine; nothing reached `origin` and nothing in the repository covered it, so this is the research and the plan.

---

## Phase 0 — Problem framing

### 0.1 Problem statement

PAN verifies at a fine grain, by design: every task carries an `<automated>` command (the Nyquist rule in `agents/pan-planner.md`), and the executor's loop is *implement → run the task's verification → commit*, task by task (`agents/pan-executor.md`, `execute_tasks`). On top of that a phase runs a full-suite baseline, the TDD red/green/refactor runs, the executor's overall verification, the generated-tests run and the engine's full-suite test gate. `/pan:focus-auto` runs the **full suite after every item** at its STANDARD and FULL tiers (`workflows/focus-exec.md`, Rule 3). A local-offload round may run `run_verify` any number of times.

Each run costs wall-clock time and, more expensively, a model turn: the agent re-reads its whole context to act on the result, and a verbose runner's output lands in that context. In long sessions the cost driver is that re-read context, not the new tokens (see Phase 2). Running verification less often, at the points where its result can change a decision, cuts both, provided the guarantee holds that **no task is committed unverified and no phase completes on a failing suite**.

### 0.2 Scope

| In scope | Out of scope |
|---|---|
| Executor cadence: verify a group of adjacent tasks once instead of after each | Dropping per-task `<automated>` commands from plans (the Nyquist rule stays) |
| Engine: reuse a test run whose working tree has not changed (`pan-tools test run`) | Test impact analysis inside PAN (choosing which tests a change affects); the project's own runner flags may be used through `workflow.test_file_command` |
| `/pan:focus-auto` STANDARD/FULL: full suite at the batch end, targeted tests per item | Changing the phase gate, the baseline or the verifier's verdict rules |
| Local offload: no `run_verify` without a write since the last one | Removing the executor's own re-run of a local model's verification (that is the trust boundary, ADR-0053) |
| Measurement: test runs per spawn in the trace log; a harness A/B | Parallelising test suites |
| Config key, docs, ADR | A change to TDD's red/green/refactor runs (each one answers a different question) |

### 0.3 Success criteria

```
SC-1: All 5 runtimes: the cadence rules are prompt-level and the reuse is in pan-tools, so every runtime gets both; measurement works where the trace logger runs (Claude, Codex, Copilot)
SC-2: On the harness fixture phase, `group` cadence cuts executor test runs per plan by at least 40% and time spent in tests by at least 30% against `task`
SC-3: ...with no loss of outcome: the same phase-gate result and no extra verification gaps across the A/B's reps (non-inferior at the harness's usual margin)
SC-4: `pan-tools test run` never reuses a record when anything in the working tree (tracked or untracked, not ignored) differs; tests cover each way the tree can change
SC-5: Every task still has a passing run of its own <automated> command on a tree containing its change before its commit; no commit lands while that run is failing
SC-6: Unit tests for every engine change; prompt-rule ids registered; docs and CHANGELOG updated; ADR written
SC-7: No regression in existing tests; `task` cadence behaves exactly as today
```

### 0.4 User stories

```
As a PAN user running /pan:exec-phase on a project with a slow suite, I want the executor
to finish a run of related tasks before testing, so that a phase takes less time and fewer
tokens, instead of paying a test run and a full-context turn after every small task.

As a PAN user, I want a suite that already passed on this exact tree not to run again,
so that the verifier, autodev and the test gate do not repeat each other.

As the owner, I want test runs per spawn in the trace log, so that I can see the cadence
a model actually followed and prove the change paid for itself.
```

---

## Phase 1 — Internal reconnaissance

### 1.1 Where tests run today, per phase (exec-phase, standard path)

| # | Run | Where it is required | Scope | Can change a decision? |
|---|---|---|---|---|
| 1 | Baseline | `workflows/exec-phase.md` (`test run --baseline`, kept on resume) | full suite, once | yes: separates inherited failures |
| 2 | Task verification | `agents/pan-executor.md` `execute_tasks` step 1 | the task's `<automated>` (planner aims < 30 s) | yes, but adjacent tasks' runs often answer the same question |
| 3 | Deviation re-verification | executor deviation rules 1–3 ("verify fix") | targeted | yes |
| 4 | TDD RED / GREEN / REFACTOR | executor TDD flow | targeted, 2–3 runs | yes, each a different question; out of scope |
| 5 | Local offload | `delegate.cjs` `run_verify` (model, unbounded per round) + executor re-run | the task's verify | the model's repeats without a write cannot |
| 6 | Overall verification | executor step 3, after all tasks | plan-level | yes |
| 7 | Generated tests | exec-phase `generate_tests` (skipped on the lean path) | new tests | yes |
| 8 | Test gate | `workflows/verify-phase.md` `run_test_suite`, `pan-tools test run --phase N` | full suite | yes; repeats when nothing changed since 6 or 7 cannot |
| 9 | Verifier | `agents/pan-verifier.md`: records the engine's run; told not to re-run when given one | — | prose only, not enforced |

`/pan:focus-auto` (`focus-exec.md` Rule 3): MICRO batches up to 3 items before a smoke run; STANDARD runs the full suite after each item; FULL adds the build. `/pan:quick` runs the executor, so rows 2–6 apply.

### 1.2 Relevant code

- `pan-wizard-core/bin/lib/test-gate.cjs`: `runTests` already stores `head` in each record, but `cmdTestRun` never reuses a record. A dirty tree and a clean one at the same HEAD are indistinguishable to it today.
- `pan-wizard-core/bin/lib/delegate.cjs`: counts `verify_runs`; the system prompt says "When your change is written, call run_verify. If it fails, … run it again", which permits back-to-back runs with no write between them.
- `hooks/pan-trace-logger.js`: reads each subagent's transcript slice at SubagentStop (tool calls, failures, `tool_error` events). Nothing counts test runs yet.
- `agents/pan-executor.md` `task_commit_protocol`: P-1605 already coalesces trivial adjacent *commits*; the cadence change is the verification counterpart and reuses its adjacency rules.

### 1.3 Measurement on this machine

The only session transcript here (`C:\Ockert\montyhall`, a C++/CMake project) is a main session with no PAN executor spawns in it, so it says nothing about executor cadence. Its main thread spent a small share of a long session in build and test commands, and most of the run-to-run gaps contained no edit. That is weak, single-session evidence; C0 below exists to replace it with per-spawn numbers.

### 1.4 Runtime compatibility

The cadence rules live in shipped prompts (executor, focus-exec, delegate system prompt) and `pan-tools`, so all 5 runtimes receive them through the installer unchanged. Instrumentation rides on the SubagentStop trace logger, registered for Claude, Codex and Copilot; Gemini and OpenCode get the behaviour but not the per-spawn numbers.

---

## Phase 2 — Competitive analysis

| Tool | Cadence | Note |
|---|---|---|
| Aider | `--auto-test` (off by default) runs `--test-cmd` after **every** edit and asks the model to fix a failure; `/test` on demand | The finest grain; the cost is a run per edit |
| Practitioner guidance (long agent sessions) | batch related edits before expensive verification; keep command output bounded; avoid repeated status checks that do not change a decision | Cost is dominated by replaying cached context each turn, so fewer test-and-fix turns save the most |
| Same guidance, the counterweight | never let an agent claim a fix without running the tests; judge any token saving against the real suite's pass rate, not token counts | Why SC-3 and SC-5 exist |
| Test impact analysis (pytest-testmon, pytest-impacted, pytest-picked; .NET TIA) | run only the tests a change can affect | The project's own tools; PAN can call them through `workflow.test_file_command`, out of scope to build |

No source found measures test frequency's effect on agent cost or pass rate directly, so PAN measures it itself (C0, C6).

Differentiation: PAN can make the saving mechanical, not a model's discretion. The engine knows the tree a suite last passed on, so a repeat is refused in code (C1, C4).

Sources: [What I learned after burning 3.3B tokens on a long refactor](https://baarse.substack.com/p/what-i-learned-after-burning-33b) · [Coding-agent patterns](https://tonyx1998.github.io/modern-ai-engineer-guide/docs/patterns/pattern-coding-agents) · [Token optimization stack](https://dzone.com/articles/token-optimization-stack) · [How we make AI coding more cost efficient](https://github.blog/engineering/how-we-make-ai-coding-more-cost-efficient-without-sacrificing-task-quality/) · [Aider cheat sheet](https://computingforgeeks.com/aider-cheat-sheet/) · [How to test code you write with Aider](https://helpmetest.com/blog/aider-testing/) · [pytest-impacted](https://pypi.org/project/pytest-impacted) · [The rise of test impact analysis](https://martinfowler.com/articles/rise-test-impact-analysis.html)

---

## Phase 3 — Design

### Decisions

- **DD-1: cadence is a config switch, `workflow.test_cadence: task | group`.** `task` is today's behaviour, exactly. `group` lets the executor implement a run of adjacent tasks, then run their verifications once. The default stays `task` until the A/B (C6) shows `group` is non-inferior, then flips in a release that says so.
- **DD-2: a group ends at anything that needs its own answer.** That means a checkpoint, a TDD task, a task handed to local offload, a task whose `<automated>` is tier T2 or above, a deviation, a task whose files overlap a later task's in a way that would hide which one broke, or a fourth task. Groups never cross plans.
- **DD-3: one run per distinct command.** At a group end the executor runs the group's distinct `<automated>` commands, one each (two tasks with the same command run it once). On a failure it runs the failing command's tasks' checks one by one to find the task, fixes it, and re-runs only what failed.
- **DD-4: commits stay per task.** After the group passes, each task is committed on its own with its `PAN-Step` line, staged by its own files. The commit body says `Verified with tasks N–M` so a reader knows the check ran on the combined change. P-1605's coalescing rules are unchanged. This is the one weakening: a commit inside a group was verified together with its later neighbours, not alone. `task` cadence keeps the stronger property for anyone who needs it.
- **DD-5: the engine refuses a pointless repeat.** `pan-tools test run` records a **tree id**, the git tree of the whole working tree including untracked, non-ignored files, built in a temporary index so the user's index is never touched. A run whose command and tree id match the phase's latest record returns that record with `reused: true` instead of running. `--fresh` forces a run. Outside a git repository there is no tree id and nothing is reused. Failed records are reused too: the same tree fails the same way. `--fresh` is the escape for a flaky suite.
- **DD-6: no re-run without a write.** This is one rule in three places. The executor prompt says never run the same verification twice with no file changed between. Local offload's `run_verify` returns the previous result, marked as repeated, when no `write_file` happened since. `focus-exec` keeps a targeted check per item and moves the full suite to the batch end.
- **DD-7: bounded output.** The executor runs suites quietly (the runner's summary reporter, or the last lines). Better still it calls `pan-tools test run --command "<cmd>"`, which already returns a 4,000-character tail and parsed counts instead of the full log.

### Architecture

```
executor (group cadence)                    engine
  task 1 ─ implement ┐                       pan-tools test run --phase N [--command c] [--fresh]
  task 2 ─ implement ├─ group end ─────────►   tree id = write-tree(temp index of worktree)
  task 3 ─ implement ┘   run distinct verifies  same command + tree id as last record?
                         fail → per-task bisect   → yes: return it, reused: true
                         pass → commit 1, 2, 3    → no:  run, record tree id
                                                  
trace logger (SubagentStop): test_runs, test_secs, test_output_chars, edits_between, reruns_without_edit
```

No new module: the tree id goes in `test-gate.cjs`, the delegate rule in `delegate.cjs`, and the counting in `pan-trace-logger.js` (and its twin `pan-cost-logger.js` if the shared transcript reader lives there). No installer or manifest change: every file touched is already shipped and hashed.

---

## Phase 4 — Specification

### Work items (sized)

| ID | Pri | Size | Item | Files | Gate / verify |
|---|---|---|---|---|---|
| C0 | P1 | M | **Built `2026-12-02`.** **Measure first.** The trace logger counts, per spawn, Bash calls that run a test or build command (`test_runs`, `test_secs`, `test_output_chars`, the edits between runs, and `reruns_without_edit`). `pan-tools learn` / cost report shows them per agent type | `hooks/pan-trace-logger.js`, the learn/cost reader, `docs/INTERNALS.md` | unit tests on fixture transcripts: runner detection for node, jest, vitest, pytest, go, cargo, ctest, make; `grep`/`sed`/`cat` on a test file is not a run; edits counted between runs; sidechain slices only |
| C1 | P1 | M | **Tree-id reuse in `test run`** (DD-5). **Built `2026-12-02`** (`.planning/` left out of the tree id: PAN's own records change on every run) | `pan-wizard-core/bin/lib/test-gate.cjs`, `pan-tools.cjs` (`--fresh`), `docs/CLI-REFERENCE.md` | unit tests: same tree reused; reused for a failed record; tracked edit, new untracked file, deleted file, staged-only change, mode change each force a run; ignored file does not; different command runs; `--fresh` runs; non-git never reuses; the user's index is byte-identical before and after |
| C2 | P1 | M | **Built `2026-12-02`** (default `task`; no enum validation exists for `workflow` keys, so any other value reads as `task`). **Executor `group` cadence** (DD-1–DD-4, DD-6, DD-7) | `agents/pan-executor.md`, `templates/config.json`, `references/planning-config.md`, `bin/lib/config.cjs` (key + validation) | prompt-lint passes; prompt-rules registered (`--write`); config tests for the key's values and default; tier-0 harness scenario that the executor body states the group boundaries |
| C3 | P2 | S | **Built `2026-12-02`.** **focus-exec batch-end suite**: STANDARD = targeted per item + full suite at batch end; FULL = build per item + full suite at batch end; on a batch-end failure, bisect by item before Rule 6's revert | `pan-wizard-core/workflows/focus-exec.md`, `help.md` tier table (generated: `scripts/build-help.cjs --write` if the source moved) | prompt-rules registered; help-generated test |
| C4 | P2 | S | **Built `2026-12-02`** (also: the final check reuses the model's last run when nothing was written after it; a timed-out run is never reused). **Local offload: no `run_verify` without a write** (DD-6) | `pan-wizard-core/bin/lib/delegate.cjs` (`executeTool` run_verify; system prompt line) | unit tests: second run with no write returns the cached result marked repeated and does not spawn; a write in between runs again; `verify_runs` counts only real runs |
| C5 | P2 | S | **Built `2026-12-02`** (ADR-0054). **Docs + decision**: ADR "Test cadence"; USER-GUIDE (config key, the DD-4 trade); CHANGELOG | `docs/decisions/ADR-NNNN-test-cadence.md`, `docs/USER-GUIDE.md`, `CHANGELOG.md`, `CLAUDE.md` counts | links validate; docs CLI truth lint |
| C6 | P1 | M | **Run `2026-12-02`** (3 reps per arm, $4.06 of a $20 cap; result below): `test-cadence-task-live` / `test-cadence-group-live` on the `cadence-plan` seed. **A/B before the default flips**: a tier-2 harness scenario runs one fixture phase with `task` and with `group`, reps per arm, recording C0's numbers, tokens, wall time and the phase-gate result; flip the default only if SC-2 and SC-3 hold | `harness/scenarios/`, a fixture project with a deliberately slow suite | paid: owner approves `--max-usd`; result row in `harness/ledger.jsonl` |

### Session queue

| Session | Items | Why this order |
|---|---|---|
| 1 | C0, C1 | Measurement and the engine's mechanical saving first. Both are free of model behaviour, safe on by default, and C0 gives the baseline every later claim needs |
| 2 | C2, C4, C3 | The cadence change itself, behind `workflow.test_cadence` (default `task`), plus the two small loops |
| 3 | C6, C5 | The paid A/B, then the default decision written up in the ADR and CHANGELOG |

### Tests required

- `tests/test-gate-reuse.test.cjs` (C1): the cases in the C1 row; at least 3 happy paths, 3 edge cases, 2 error cases (not a repository, a `git` failure while building the tree id falls back to running).
- `tests/trace-logger-test-runs.test.cjs` (C0): fixture transcripts per runner; detection false positives; Windows paths and `cmd /c` forms.
- `tests/delegate.test.cjs` additions (C4).
- Config tests for `workflow.test_cadence` (C2): `task`, `group`, an invalid value is rejected with the allowed list, the default.
- Runtime-specific: the installed executor prompt on each runtime carries the cadence section (covered by the existing per-runtime install scenario tests through the shipped-content checks); the trace-logger counting runs on the Claude and Copilot hook payload shapes.

### Documentation updates

`docs/USER-GUIDE.md` (the key, what `group` trades), `docs/CLI-REFERENCE.md` (`test run --fresh`, `reused`), `docs/INTERNALS.md` (trace fields), `references/planning-config.md`, ADR, CHANGELOG. No counts in any of them.

### Runtime matrix

| Runtime | Cadence (prompt) | Reuse (engine) | Measurement (trace) | Notes |
|---|---|---|---|---|
| Claude | ✅ | ✅ | ✅ | |
| Codex | ✅ | ✅ | ✅ | trace logger via `.codex/hooks.json` |
| Gemini | ✅ | ✅ | — | no SubagentStop trace logger registered |
| OpenCode | ✅ | ✅ | — | plugin does not run the trace logger |
| Copilot | ✅ | ✅ | ✅ | `.github/hooks/pan.json` |

---

## C6 result — `2026-12-02`

Run `run-20261202-095236-a8UGwF`: `test-cadence-task-live` and `test-cadence-group-live`, 3 interleaved reps each, on PAN 3.45.0 at `8384714`, Claude Code on Windows, the `balanced` profile. Every rep passed: suite green, four tasks, four `PAN-Step` commits, a summary. Cadence read from each executor's own transcript with the C0 extractor (after the `api-request-blob` fix the run itself surfaced; before it, every duration read 0 and tool calls doubled).

| Per rep (mean of 3) | `task` | `group` | Change |
|---|---|---|---|
| Executor test runs | 4.33 (4, 4, 5) | 2.33 (3, 2, 2) | −46% |
| Time in tests | 17.8 s | 9.5 s | −47% |
| Test output into context | 1,976 chars | 1,053 chars | −47% |
| Runs with no edit since the last | 1.67 | 0.33 | −80% |
| Executor step, wall clock | 113.4 s | 97.1 s | −14% |
| Executor step, cost | $0.687 | $0.666 | −3% |
| Outcome (suite, commits, summary) | 3 / 3 | 3 / 3 | no loss |

SC-2 (≥40% fewer runs, ≥30% less time in tests) and SC-3 (no outcome lost) hold on this seed. Every `group` rep grouped tasks 1–3 and verified task 4 alone (the plan's last task), as specified. Caveats: three reps per arm, one seed of four independent tasks whose checks are all `npm test`, so this is the case `group` is built for; plans with mixed or T2 checks group less. The cost saving is small because a tiny suite is cheap; it scales with suite time and output.

**Second A/B `2026-12-02`** (`test-cadence-mixed-*`, the `cadence-mixed` seed: a shared file, an integration-tier check, a last task; 3 reps per arm, $4.40): every rep green; `group` formed the four groups its rules give and ran 4 checks against 5 (−20%), 14.1 s in tests against 17.4 s (−19%), with no change in cost or wall clock. Recorded in ADR-0054.

**Decision `2026-12-02` (owner):** `group` becomes the default for every profile. Recorded in ADR-0054 (C5).

## Phase 5 — Risks

| Risk | Impact | Mitigation |
|---|---|---|
| A task in a group is committed although alone it would fail (DD-4) | Medium: bisect or revert of a single commit inside a group can land a broken state | Group size cap 3, no T2+ or TDD tasks in a group, commit body names the group; `task` cadence keeps the old property; the ADR states the trade |
| A model ignores the cadence (runs more, or fewer) | Medium | C0 shows what each spawn actually did; C1 and C4 enforce the mechanical part in code whatever the model does; a run before every commit stays a must-rule covered by a harness scenario |
| Tree id misses a change, so a stale pass is reused | High: a regression could pass the gate | Tree built from a temp index with `git add -A` semantics (tracked, untracked, deletions, mode); the C1 tests cover each kind; `--fresh` exists; a reused record is labelled `reused: true` in the verification so a reader sees it |
| Flaky suite: a reused failure hides a pass that would have come | Low | `--fresh`; the record says reused |
| Failure attribution costs more than the saved runs on suites that fail often | Low–Medium | Bisect only the failing command's tasks; C6 measures net effect including failure rounds |
| Prompt growth in the executor | Low | The cadence section replaces step-1 wording rather than adding a parallel flow; prompt-rules registry tracks every new MUST/NEVER |
| Builder's machine sets `CLAUDE_CONFIG_DIR` / runs tests in hooks | Low (fixed in `4df0e6f`) | — |

---

## Open questions for the owner

1. The owner's other machine started this. If a branch or notes exist there, they should be pushed so this spec can absorb them instead of diverging.
2. ~~Should the eventual `group` default apply to every model profile, or only to the higher tiers?~~ **Decided `2026-12-02` (owner): every profile.** One behaviour everywhere; whether `group` becomes the default at all is still C6's call.

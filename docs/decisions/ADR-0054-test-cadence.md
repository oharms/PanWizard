# ADR-0054: Test cadence — the executor verifies a group of adjacent tasks once

## Status

Accepted — 2026-12-02, by the maintainer, on the result of the paid A/B (C6 of `docs/specs/test_cadence_featureai.md`). `workflow.test_cadence` defaults to `group` for every model profile; `task` stays available.

## Context

PAN verified at the finest grain it could: every task carries an `<automated>` check (the planner's Nyquist rule), and the executor's loop was implement, run that check, commit, task by task. A phase also runs a full-suite baseline, the TDD runs, the executor's overall verification, the generated-tests run and the engine's test gate; `/pan:focus-auto` ran the whole suite after every STANDARD and FULL item; a local-offload round could run its check any number of times.

Every run costs wall-clock time and, more expensively, a model turn that re-reads the agent's whole context, with the runner's output added to it. Many runs answered the same question again: adjacent tasks share a check, and a check re-run with no file changed cannot change its answer. The guarantee worth keeping is narrower than "a test run after every task": no task is committed while its check fails, and no phase completes on a failing suite.

## Decision

1. **`workflow.test_cadence: task | group`, default `group`.** Under `group` the executor implements up to three adjacent `type="auto"` tasks of a plan, runs each distinct `<automated>` command once, and commits each task on its own, with `Verified with tasks N-M` in the message. Under `task` it verifies after every task, as before. Any value other than `task` reads as `group`.
2. **A group ends where a task needs its own answer:** a checkpoint, a TDD task, a task handed to local offload, a check at tier T2 or higher, a task that edits a file an earlier task of the group edited (each task's commit holds only its files), any deviation, and the plan's last task.
3. **A failure is traced to its task** by running the failing tasks' checks one at a time; the fix and re-run touch only what failed. No task is committed while a check of its group fails.
4. **Under either cadence:** no verification re-run on unchanged files, short test output (a summary reporter, the tail, or `pan-tools test run --command`), and the cadence stated in the plan summary.
5. **The engine refuses the repeats it can see.** `pan-tools test run --phase N` reuses the phase's latest run when the command and the working tree (its git tree, `.planning/` and ignored files left out) are unchanged (`reused: true`; `--fresh` runs anyway). Local offload's `run_verify` returns its previous result when nothing was written since, and the final check reuses the model's last run when nothing was written after it; a timed-out run is never reused. The executor still runs the check itself before it commits.
6. **`/pan:focus-auto`** runs each STANDARD and FULL item's own tests and the full suite once at the batch end, tracing a batch-end failure to its item before Rule 6 reverts.
7. **Measured, not assumed.** The trace hook records each spawn's `test_runs`, `test_ms`, `test_output_chars` and `test_reruns_without_edit` from its own transcript, and `optimize learn` sums them per agent type, so a project can see the cadence its executors actually followed.

## Evidence

Run `run-20261202-095236-a8UGwF`: `test-cadence-task-live` against `test-cadence-group-live`, three interleaved reps each, one plan of four independent tasks whose checks are all `npm test`, on a suite that takes three seconds a run. Every rep of both arms passed (suite green, one `PAN-Step` commit per task, a summary).

| Per rep (mean of 3) | `task` | `group` | Change |
|---|---|---|---|
| Executor test runs | 4.33 | 2.33 | −46% |
| Time in tests | 17.8 s | 9.5 s | −47% |
| Test output into context | 1,976 chars | 1,053 chars | −47% |
| Runs with no edit since the last | 1.67 | 0.33 | −80% |
| Executor step, wall clock | 113.4 s | 97.1 s | −14% |
| Executor step, cost | $0.687 | $0.666 | −3% |

The bar set in advance was at least 40% fewer runs and 30% less time in tests with no outcome lost; both held. The same run found that Claude Code writes an untimed `api-request-blob` copy of every tool call into subagent transcripts, which had doubled the trace's tool counts; the hook now skips those records.

### Second run: the case `group` serves least (2026-12-02)

Run `run-20261202-182427-qMWJc9`, `test-cadence-mixed-task-live` against `test-cadence-mixed-group-live`, three interleaved reps each, on PAN 3.46.0 plus the credential-write fix: one plan of five tasks built to break groups up (two independent tasks sharing `npm test`, a task that changes the file the first wrote, an integration-tier task with its own check, and the plan's last task). Every rep of both arms passed (both suites green, five `PAN-Step` commits, every artifact present). Every `group` rep formed the four groups the rules give: tasks 1 and 2 together, then 3, 4 and 5 each alone.

| Per rep (mean of 3) | `task` | `group` | Change |
|---|---|---|---|
| Executor test runs | 5.00 | 4.00 | −20% |
| Time in tests | 17.4 s | 14.1 s | −19% |
| Test output into context | 2,239 chars | 2,183 chars | −2% |
| Runs with no edit since the last | 0 | 0 | — |
| Executor step, wall clock | 130.0 s | 129.4 s | none |
| Executor step, cost | $0.733 | $0.733 | none |

`group` still saved what it could, one run in five, and lost nothing; with its boundaries this tight, cost and wall clock did not move. The decision stands: the saving scales with how many adjacent tasks share a check, and the cost of `group` where they do not is nil. This run also found that the trace counted no `npm run test:<name>` script (the integration checks); the detector now does.

## Consequences

**Positive.** Fewer test runs and fewer full-context turns per plan, less test output in the executor's context, and the saving grows with the suite's run time and output. The repeat-refusal in the engine applies whatever the model does.

**Negative.** A commit inside a group was verified together with its later neighbours, not alone, so reverting or bisecting to a single commit inside a group can land a state no check ran on. The commit message names the group, and `task` keeps the stronger property for a project that needs it (`config-set workflow.test_cadence task`).

**Limits of the evidence.** Three reps per arm on each of two seeds: one built for the case `group` serves best (independent tasks, one shared fast unit check: −46% runs) and one for the case it serves least (a shared file and an integration-tier check end groups: −20% runs, no cost change). Both small; neither had a flaky test or a long suite. The cost saving on a tiny suite was small. The trace fields let any project measure its own cadence after the switch.

## Alternatives considered

- **Keep `task` and make `group` opt-in.** Safe, but leaves the measured saving off for nearly everyone; the guarantee that matters (no commit on a failing check, no phase on a failing suite) holds under `group`.
- **Coalesce grouped tasks into one commit.** Fewer commits, but it loses the per-task `PAN-Step` trail that resume and attribution read, and P-1605 already reserves coalescing for trivial, unverified changes.
- **Test impact analysis inside PAN.** Choosing which tests a change affects is the project runner's job (`jest --findRelatedTests`, pytest-testmon); `workflow.test_file_command` already lets a project use one.

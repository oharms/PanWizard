---
name: pan:autodev
group: Phase Lifecycle
description: Run the roadmap unattended — a deterministic loop that plans, executes, verifies and completes phase after phase, each step in a fresh host session, and stops in code
argument-hint: "[run | resume | status | report | replay] [--host claude|codex|gemini|opencode|pi] [--max-usd N] [--max-usd-day N] [--max-turns N] [--worktrees] [--quality] [--ci [local] [--ci-rounds N] [--ci-push] [--ci-base B]] [--run <id>]"
allowed-tools:
  - Read
  - Bash
---

<objective>
Drive the project's roadmap with no model in the control loop. `pan-tools autodev` is a foreground Node process: each turn it reads `.planning/` from disk, asks the next-action router for the next unit (plan, execute or verify a phase, or complete a verified one), and runs it. Plan, execute and verify units each get a fresh headless session on the host; `phase complete` runs in the engine, so the phase gate decides.

It stops in code, with one of these reasons:

| Stop | Meaning |
|------|---------|
| `done` | Every phase is finished; the milestone audit is next |
| `human_needed` | A verifier asked for a human check, or there is no roadmap |
| `gate_failed` | The phase gate refused to complete a phase |
| `ci_failed` | With `--ci`: the pull request checks (or, with `--ci local`, the project's own gate) still failed after the fix rounds |
| `forecast_exceeded` | An execute unit cost more than the project's p90 forecast for it |
| `budget_usd` | Spend reached `--max-usd` (the run) or `--max-usd-day` (today, across runs) |
| `turns` | `--max-turns` units have run (20 when not given) |
| `no_progress` | A unit ran and changed nothing on disk |

Two options change how units run:

- `--worktrees`: a phase with two or more plans runs each plan in its own git worktree and session (`/pan:exec-phase N --plan <id>`). Plans of a wave that share a file run one after the other. Before a group of plans is merged back, `pan-tools worktree preflight` merges them onto HEAD in a throwaway worktree and runs the tests: branches that pass alone but break together, or conflict, stop the run for a human.
- `--ci`: after each completed phase, the pull request's checks (GitHub's `gh` CLI) are the oracle. A check that already fails on the base branch is ignored. A failure starts a fix round, a fresh session given the failing checks and log; after `--ci-rounds` rounds (3) the run stops with `ci_failed`. The checks must be for HEAD: push the branch yourself, or pass `--ci-push` to have autodev push after each phase.
- `--ci local`: the same rounds with no pull request: the oracle is the project's own gate, run here after each completed phase — `npm run ci:local` when `package.json` has that script, else `npm test`. Its exit code decides, and its output is the fix round's feedback.

A failed session is classified before anything else happens: a compile or assertion failure is retried with its error in the prompt, then once more at a higher tier; a timeout or an unknown failure is restarted once; a missing CLI or login, a merge conflict, the guard's deny or an undeclared file stops for a human.
</objective>

<process>
1. **Check the subcommand** in `$ARGUMENTS`: `run` (the default), `resume`, `status`, `report` or `replay`.

2. **Status** only reports the latest run (or `--run <id>`):

   ```bash
   node ~/.claude/pan-wizard-core/bin/pan-tools.cjs autodev status
   ```

3. **Run or resume.** Say what will happen first: which host runs the sessions (`--host`, Claude Code by default; Copilot CLI has no unattended adapter yet), and the spend and unit caps. Each session spends on that host, so a run needs a spend cap: `--max-usd`, or `budget.max_usd_run` in `.planning/config.json` (and optionally a day cap, `--max-usd-day` or `budget.max_usd_day`). Ask the user for the cap if neither is set; it is their approval. Then run it in the foreground and wait; a run can take hours:

   ```bash
   node ~/.claude/pan-wizard-core/bin/pan-tools.cjs autodev run --host claude --max-usd 20 --max-turns 12
   ```

   Add `--worktrees` or `--ci` only when the user asked for them; `--ci-push` pushes the branch, so name that before running it.

   After an interrupted run, resume it: the unit that was in flight runs again first.

   ```bash
   node ~/.claude/pan-wizard-core/bin/pan-tools.cjs autodev resume
   ```

4. **Write the dossier** and check the record:

   ```bash
   node ~/.claude/pan-wizard-core/bin/pan-tools.cjs autodev report
   node ~/.claude/pan-wizard-core/bin/pan-tools.cjs autodev replay
   ```

   `report` writes `dossier.md` (a PR body) and `dossier.html` beside the ledger: per phase, the requirements, plans, units and commits, test gate, verdict, findings and cost. `replay` re-runs the stop logic over the recorded decisions and says whether it decides the same; `identical: false` means the record and the code disagree, so say so.

   A run that does not start returns `error` instead of `stop`: `pause_open` (an earlier `human_needed` stop is still waiting for the user's answer: show its question and the answer command, and let the user run it), `run_busy` (another process is driving an autodev run: say which, and wait for it), `focus_active` (focus is working the project: show its next step).

5. **Report** the result: `stop.reason` and `stop.detail`, the units run, `spent_usd`, and the ledger path (`.planning/autodev/<run>/ledger.jsonl`, one `started` and one `finished` row per unit with its argv, exit, cost and commits). Then route on the reason:
   - `done` → `/pan:milestone-audit`
   - `human_needed` → show the phase's verification and the human checks it lists. The stop opened an `autodev-human` pause: no run starts until the user says what they did, and the user answers it, not you (`pan-tools pause answer <id> --value "<what they did>"`, the id from `pan-tools pause list --open`)
   - `ci_failed` → show the failing checks and the last fix round from the ledger
   - `gate_failed` → show the gate's reasons (`pan-tools phase gate <N>`), then `/pan:plan-phase <N> --gaps`
   - `budget_usd`, `turns` → offer `autodev resume` with a higher cap
   - `forecast_exceeded` → show the unit's cost and forecast from the ledger; offer `autodev resume` once the user has looked
   - `no_progress` → show the last unit's `stderr_tail` from the ledger; the session likely could not run the command
</process>

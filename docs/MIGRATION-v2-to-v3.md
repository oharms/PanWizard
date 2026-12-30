# Migration Guide: PAN Wizard v2.x → v3.x

**Target release:** v3.5.0
**Upgrade difficulty:** Low — zero breaking changes, additive only.
**Expected time:** ~5 minutes (install + verify).

This guide covers upgrading from any v2.x release (v2.10.0 is the most common starting point) to v3.5.0. Every v3.x release is fully backwards-compatible with v2.x project state — your existing `.planning/` directory, phase files, state, and workflows continue working unchanged.

## TL;DR

```bash
cd <your-project>
node <path-to-PanWizard>/bin/install.js --claude --local
# (or --codex, --gemini, --opencode, --copilot, --pi, --all)
```

That's it. Your project keeps working. You now have access to several new commands if you want them.

## What Changed

### New commands

| Command | Release | Purpose |
|---------|---------|---------|
| `/pan:cost` | v3.0 | Token usage + cost aggregation (json/table/chart output) |
| `/pan:preview` | v3.1 | Foresight: phase blast radius / cross-phase graph / milestone ETA |
| `/pan:review-deep` | v3.2 | Security audit (OWASP + STRIDE) + cross-check review |
| `/pan:knowledge` | v3.2 | Grounded Q&A / multi-turn discussion / playbook generation |
| `/pan:what-if` | v3.3 | Counterfactual phase replay in isolated git worktree |
| `/pan:mcp-bridge` | v3.3 | Discover available MCP tools + recommend for a phase (retired in a later release, with no replacement) |
| `/pan:learn` | v3.5 | Analyze trace events, generate optimization report |
| `/pan:optimize` (now `/pan:learn --optimize`) | v3.5 | Record an optimizer report's suggestions (`apply`), undo them (`revert`), manage trace sessions, view stats |
| `/pan:git` | v3.5 | Phase-aware git workflow with safety guardrails (multiple subcommands) |

All are opt-in. Default PAN workflow (`/pan:new-project`, `/pan:plan-phase`, `/pan:exec-phase`, `/pan:verify-phase`, etc.) is unchanged.

### New focus-auto categories (v3.5)

- `security` — OWASP Top 10 + STRIDE audit campaigns (P0–P2)
- `distill` — AI code-bloat optimizer with 5-pass pipeline (P1–P5)

### New flags on existing commands

- `/pan:exec-phase <N> --hierarchical` (v3.4) — spawn `pan-conductor` as top-level orchestrator. Claude Code only, because it needs native sub-agent spawning; that is a runtime constraint, not a model one — the conductor runs on whatever model you launched the session with. On the other runtimes the flag is a no-op that warns and falls back to flat exec.
- `/pan:exec-phase <N> --deep-review` (v3.4) — auto-invoke `/pan:review-deep` after the normal reviewer step.
- `/pan:focus-auto --step exec --deep-review` (v3.4) — for focus campaigns: after each high-stakes item, runs `pan-hardener` and `pan-meta-reviewer` on that item's changed files and merges their reports with `pan-tools review-deep merge` (no first-pass reviewer; `/pan:review-deep` itself needs a phase).

### New agents

- `pan-previewer` (v3.1) — foresight synthesis
- `pan-hardener` (v3.2) — OWASP + STRIDE security audit
- `pan-meta-reviewer` (v3.2) — cross-check of reviewer + hardener
- `pan-knowledge` (v3.2) — retrieval + multi-turn + playbook (3 modes)
- `pan-counterfactual` (v3.3) — worktree replay
- `pan-conductor` (v3.4) — hierarchical orchestrator
- `pan-optimizer` (v3.5) — circular optimization analyst
- `pan-distiller` (v3.5) — AI code-bloat judgment (span-only contract)

### New `.planning/` subdirectories

The following are auto-created on first use. **None of them conflict with existing v2.x data.** You don't need to create them manually.

| Path | Created by | Purpose |
|------|-----------|---------|
| `.planning/metrics/` | cost hook + `/pan:cost append` | Token usage log (`tokens.jsonl`) |
| `.planning/bus/` | `pan-tools bus publish` + agent audit trails | Message channels (one file per channel) |
| `.planning/bridge/` | the retired `/pan:mcp-bridge` (its `bridge` verb is gone too; nothing reads or writes the directory now) | MCP tool discovery cache |
| `.planning/counterfactuals/` | `/pan:what-if` | Counterfactual comparison reports |
| `.planning/conversations/` | `/pan:knowledge discuss` | Multi-turn session state per phase |
| `.planning/memory/` | `/pan:retro --write-memory` (v2.10+), `pan-tools memory append` / `record`, `memory optimize` (its quarantine and state archive) | Agent memory store (also a v2.10 addition); no workflow loads it into agents |
| `.planning/architecture/` | `/pan:preview phases` | Generated dependency graph |
| `.planning/orchestration/` | `/pan:exec-phase --hierarchical` | Conductor trace + abort kill-switch |
| `.planning/reviews/` | `/pan:review-deep` | Consolidated deep-review reports |
| `.planning/optimization/` | `pan-trace-logger.js` hook + `/pan:learn` + `/pan:learn --optimize` | Trace sessions, optimization reports, recorded suggestions and the apply log |

New top-level files: `.planning/playbook.md` (from `/pan:knowledge playbook`), `.planning/milestones/preview-*.md` (from `/pan:preview milestone`).

If you ever want to reset: these directories rebuild on next use, but deleting one loses what it holds — `optimize revert` undoes an apply from `.planning/optimization/applied.jsonl`, and see the note on `.planning/memory/` under Rollback. If you've been logging cost for billing reconciliation, back up `.planning/metrics/tokens.jsonl` before deleting.

### New hook registration

The installer adds `SubagentStop` entries for `pan-cost-logger.js` and `pan-trace-logger.js`, and (since v3.24) a `Stop` entry for `pan-stop-guard.js`, to `.claude/settings.json`. The v3.4 cost-logger entry looked like this:

```json
{
  "hooks": {
    "SubagentStop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node .claude/hooks/pan-cost-logger.js"
          }
        ]
      }
    ]
  }
}
```

The hook is non-blocking and is registered on Claude Code, Codex and Copilot CLI; Gemini CLI (no subagent-completion event) and OpenCode (no command hooks; its plugin only adds compaction context) get no cost logger; on Pi, PAN's extension runs it. Today's installer also writes the trace-logger and stop-guard entries described above, an `Interrupt` entry for `pan-trace-logger.js` on Claude Code, a `SessionStart` entry with the `compact` matcher for `pan-state-reinject.js`, and a `PreToolUse` entry for `pan-guard.js`, alongside the status line, `pan-check-update.js` and `pan-context-monitor.js` entries it already wrote. Since 3.53.1 a project install writes each command as `node -e "<launcher>" .claude/hooks/pan-<name>.js`, so the hook is found from any folder of the project; re-running the installer updates entries in the older form shown above.

### Shipped hooks

- `pan-statusline.js` (Claude Code and Copilot CLI; Gemini CLI has no statusline command)
- `pan-context-monitor.js` (reads the session transcript when no status line runs, as in headless `claude -p`; registered on Claude Code only: Gemini CLI gives hooks no context metric, and the Codex and Copilot CLI installs register no post-tool event for it)
- `pan-check-update.js` (unchanged)
- `pan-guard.js` (pre-tool guard — `PreToolUse` on Claude Code and Codex, `BeforeTool` on Gemini CLI, `preToolUse` on Copilot CLI, PAN's extension on Pi; reports a credential written into a file, a direct write to PAN's state, a judge agent writing outside the planning tree, an undeclared test edit, and (under `instructions.routing: exclusive`) a write while no PAN work is in flight; under `hooks.guard: enforce` it denies all of these except the test edit)
- `pan-cost-logger.js` (new in v3.4)
- `pan-trace-logger.js` (new in v3.5 — circular optimization tracing)
- `pan-stop-guard.js` (Stop hook — `AfterAgent` on Gemini CLI, PAN's extension on Pi — added in v3.24; blocks the auto-advance boundary drop once)
- `pan-state-reinject.js` (after a context compaction it re-injects the current phase and plan from `.planning/state.md`. Claude Code and Codex run it as a `SessionStart` hook with the `compact` matcher. Gemini CLI and Copilot CLI run it in two steps: a marker before the compaction, the block on the next tool result. OpenCode runs no command hooks; its install writes the `.opencode/plugins/pan-wizard.js` plugin, which adds the same position to the compaction prompt. On Pi, PAN's extension adds the position to each request once the session was compacted)

### New core modules

New modules in `pan-wizard-core/bin/lib/`. See [ARCHITECTURE.md](ARCHITECTURE.md#layer-4-core-library) for per-module descriptions:

- `bus.cjs` (v3.0)
- `cost.cjs` (v3.0)
- `preview.cjs` (v3.1)
- `review-deep.cjs` (v3.2)
- `knowledge.cjs` (v3.2)
- `whatif.cjs` (v3.3)
- `bridge.cjs` (v3.3; removed with `/pan:mcp-bridge`)
- `optimize.cjs` (v3.5 — circular optimization loop)
- `git.cjs` (v3.5 — phase-aware git workflow)
- `distill.cjs` (v3.5 — AI code-bloat 5-pass optimizer)

## What Didn't Change

- `.planning/state.md` schema
- `.planning/roadmap.md` format
- `.planning/project.md` format
- `.planning/requirements.md` format
- Phase directory structure (`.planning/phases/NN-slug/`)
- Milestone archival flow (`/pan:milestone-done` → `.planning/milestones/vX.Y-roadmap.md` + `vX.Y-requirements.md`)
- Focus system commands (`/pan:focus-auto --step scan`, `/pan:focus-auto --step plan`, `/pan:focus-auto --step exec`, `/pan:focus-auto`, `/pan:focus-design`, `/pan:focus-docs`, `/pan:focus-auto --step drift`, `/pan:focus-docs --sync`) — all behave identically
- Workflow command behavior (`/pan:new-project`, `/pan:plan-phase`, `/pan:exec-phase`, `/pan:verify-phase`, `/pan:debug`)
- Install CLI contracts (flags, runtimes, uninstall)

## Upgrade Steps

### 1. Back up your `.planning/` directory (optional but recommended)

```bash
cp -r .planning .planning.backup-$(date +%F)
```

v3.x doesn't touch existing `.planning/` files, but a backup is cheap insurance.

### 2. Re-run the installer

For each runtime you use:

```bash
node <PanWizard-repo>/bin/install.js --claude --local
# repeat with --codex --gemini --opencode --copilot --pi for other runtimes
```

The installer:
- Removes the old `pan-wizard-core/` and re-copies the updated core modules, agents, commands, and hooks
- Updates `pan-file-manifest.json` with the new file hashes
- Adds any missing PAN hook entries to settings.json (`SubagentStop`, `Stop`, `Interrupt`, `SessionStart` with the `compact` matcher, `PreToolUse`)

### 3. Verify

```bash
# Check version
cat .claude/pan-wizard-core/VERSION
# Should show the version you installed (v3.5 or later)

# Smoke-test a new command
node .claude/pan-wizard-core/bin/pan-tools.cjs cost report --format table --raw

# Smoke-test the CLI still loads (prints usage and the command list, exits 1 — no side effects)
node .claude/pan-wizard-core/bin/pan-tools.cjs
```

### 4. Optional: enable the auto cost logger

It's enabled by default on a fresh install. If you're upgrading a long-lived project, verify:

```bash
grep -A2 SubagentStop .claude/settings.json
```

If missing, re-run the installer — the idempotent flow adds the entry.

## Rollback

Every v3.x feature is additive. Rollback options:

### Full rollback (uninstall)

Rolling back means uninstalling PAN. v2.10.0, the usual starting point, was never published to npm (the registry's only v2.x builds are 2.8.1, 2.9.0 and 2.9.1, older than it), and the public repository's tags begin at v3.13.1.

```bash
# Uninstall PAN entirely
node <PanWizard-repo>/bin/install.js --uninstall --claude --local
```

Your `.planning/` data survives the uninstall. New directories (`metrics/`, `bus/`, etc.) remain on disk but are inert once PAN is removed.

### Partial rollback (keep v3.5 but disable specific features)

- **Disable auto cost logging:** remove the `pan-cost-logger.js` entry under `SubagentStop` in `.claude/settings.json` (the `pan-trace-logger.js` entry beside it is the trace logger); re-running the installer adds it back
- **Disable `--hierarchical`:** don't pass the flag; there's no global setting
- **Disable `--deep-review`:** same — flag-controlled
- **Stop using a specific command:** don't invoke it; no uninstall needed

### Clean up new `.planning/` subdirectories

Safe to delete if you don't use the features:

```bash
rm -rf .planning/metrics .planning/bus .planning/bridge .planning/counterfactuals .planning/conversations .planning/orchestration .planning/reviews .planning/architecture
```

(Don't delete `.planning/memory/` without understanding — it holds any lessons recorded with `/pan:retro --write-memory` (since v2.10), `memory append` or `memory record`, plus the ADR-0040 quarantine, the state archive `memory optimize` writes, and the patterns `distill report` records for `/pan:focus-auto`'s distill category.)

## FAQ

### Do I need to migrate my phase files?

No. Phase directories, plan.md, summary.md, state.md — all unchanged.

### Will my focus-auto campaigns break?

No. `/pan:focus-*` commands are identical. They may opportunistically integrate with new v3.x features via flags (e.g. `--deep-review`), but default behavior is unchanged. Later releases (after v3.39.0, ADR-0051) record each focus cycle as a quick task and hand roadmap phases and phase-mapped requirements to the phase commands instead of implementing them; a campaign still runs the same way.

### Does `/pan:cost` see historical data?

Partly. The hook appends from the moment you upgrade, and on Claude Code `pan-tools cost rebuild` (a dry run; `--apply` writes) also rebuilds rows from the session transcripts Claude Code still keeps. Anything older must come from your provider's billing API (Anthropic console, etc.). Going forward, the hook records each sub-agent spawn on the runtimes where it runs (Claude Code, Codex, Copilot CLI, and Pi through PAN's extension).

### Can I use Spec B v2 features on runtimes other than Claude Code?

Partially:
- `/pan:cost`, `/pan:preview` (phase/milestone modes), `/pan:knowledge`, `/pan:review-deep`: **yes** on every runtime (`/pan:cost` records spawns automatically only where the cost logger runs — Claude Code, Codex, Copilot CLI, Pi; elsewhere `pan-tools cost append` or an external script adds them). Agent quality varies with model capability.
- `/pan:what-if`: full on Claude Code; partial on the others — the worktree and report layers work everywhere git does, and spawning the counterfactual agent depends on the runtime's task support.
- `/pan:preview phases` (single-shot whole-repo pass): the fast path needs a model with a 1M-context window; smaller-context models skip the cross-reference bonus and rely on the data-layer output alone.
- `/pan:mcp-bridge`: ran on all five runtimes as a cache reader; retired in a later release.
- `/pan:exec-phase --hierarchical`: Claude Code only — it needs native sub-agent spawning, which is a runtime limit rather than a model one. Elsewhere the flag is a no-op that warns and falls back to flat exec.

### What if I want to skip v3.0-v3.4 and go straight to v3.5?

Each release is additive, so installing v3.5.0 directly is fine — you get all prior waves' functionality too. There's no staged migration path.

### My installer didn't print "Configured cost logger hook". Is that bad?

No. On Claude Code the installer is idempotent: an entry left by a previous install is kept and nothing is printed for it, unless it has the older form that ran only from the project's root, which the installer rewrites (`Updated the cost logger hook: it now runs from any folder of the project`). Codex and Copilot CLI report all their hooks on one `Configured hooks (…)` line, Gemini CLI and OpenCode get no cost logger, and on Pi PAN's extension runs it.

## Related

- [CHANGELOG.md](../CHANGELOG.md) — per-release changelog with every new file + test count
- [ADR-0024](decisions/ADR-0024-spec-b-v2-completion.md) — design decisions behind Spec B v2
- [ARCHITECTURE.md](ARCHITECTURE.md) — full system design
- [CLI-REFERENCE.md](CLI-REFERENCE.md) — every new CLI subcommand with examples
- [USER-GUIDE.md](USER-GUIDE.md) — Spec B v2 user-facing features walkthrough

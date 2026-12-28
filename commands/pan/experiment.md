---
name: experiment
group: Self-Improvement
description: Manage external experiments — scaffold, run, harvest, promote findings back to PAN
argument-hint: "new <slug> --idea <path> [--runtime r] [--root path] [--budget n] | list [--root path] | manifest <slug> | run <slug> [--timeout sec] [--prompt text] | status <slug> | stop <slug> | harvest <slug> [--source-root path] [--force] | prune <slug> [--hard]"
allowed-tools:
  - Read
  - Write
  - Edit
  - Bash
  - Grep
  - Glob
  - Agent
---

# /pan:experiment — Cross-Project Self-Improvement Loop

> **Self-protection:** This command **scaffolds external project folders OUTSIDE the PAN source repo** to drive autonomous AI coding sessions against fresh ideas, then harvests the resulting telemetry back into `pan-wizard-core/learnings/`. It is a **PAN-development tool**, not a feature for end-users of PAN to invoke on their own projects.

**Spec:** `docs/specs/self_improvement_loop_featureai.md`
**ADR:** ADR-0026 (Accepted — shipped W1-W4 in v3.7.0)
**Status:** v3.7.0 — scaffolding (`new`/`list`/`manifest`) + external runner (`run`/`status`/`stop`) + harvest (`harvest`/`prune`) + promote integration with `/pan:learn` (`learn promote`/`unpromote`/`list-promoted`).

---

## When to use this

- You have an idea for a small project. You want to know **how PAN drives that build** — what shortcuts the AI takes, where verification fails, which guardrails fire.
- You want the resulting telemetry to **flow back into PAN's shipped artifacts** so the next release is smarter.
- You're testing a behavioral change (new `references/` doc, new workflow rule) by running it against a real, isolated build.

## When NOT to use this

- Building production user features. Use `/pan:new-project` and `/pan:exec-phase` directly.
- Validating a single-file change. The experiment loop is heavy — use `npm test` and `/pan:quick`.
- Inside the PAN source repo. The command **refuses** to scaffold experiments inside PAN's source repository, wherever it is cloned. The experiment root defaults to `~/pan-experiments/`.

---

## Subcommands (W1 shipped)

### `/pan:experiment new <slug> --idea <path>`

Scaffold a new experiment folder. Creates:

```
<root>/<slug>/
├── .planning/
│   ├── idea.md              ← copied from --idea path
│   └── experiment.json      ← manifest (slug, runtime, created_at, etc.)
└── .claude/ (or .codex/, .gemini/, .opencode/, .github/, .pi/)   ← PAN install for chosen runtime — only when pan-tools runs from a source checkout (beside `bin/install.js`); the installed copy skips it and records `installer_skipped` in experiment.json
```

**Flags:**

| Flag | Default | Purpose |
|------|---------|---------|
| `--idea <path>` | required | Path to the idea.md doc; copied into the experiment |
| `--runtime <r>` | `claude` | Which AI coding runtime to install: claude / codex / gemini / opencode / copilot / pi |
| `--root <path>` | `~/pan-experiments/` | Override the experiment root directory |
| `--budget <pts>` | none | Optional budget cap, saved to the manifest (the runner does not enforce it) |
| `--skip-installer` | `false` | Don't run the PAN installer (dev-only) |

**Slug rules:** lowercase letters, digits, hyphens. Max 40 chars. No leading/trailing hyphen.

**Returns:** JSON with `experiment_id`, `path`, `runtime`, `idea_path`, `created_at`. On failure, returns `{ error: "..." }`.

### `/pan:experiment list`

Enumerate all experiments under the root. Returns `{ experiments: [...], count }` sorted newest-first.

**Flags:**

| Flag | Default | Purpose |
|------|---------|---------|
| `--root <path>` | `~/pan-experiments/` | Override the root |
| `--raw` | `false` | No effect: `list` always prints JSON |

### `/pan:experiment manifest <slug>`

Read the manifest for a single experiment. Returns the JSON shape written by `new`.

**Flags:**

| Flag | Default | Purpose |
|------|---------|---------|
| `--root <path>` | `~/pan-experiments/` | Override the root |

---

## Subcommands (W2 shipped)

### `/pan:experiment run <slug>`

Spawn the external AI runtime against the experiment folder. **Synchronous** — blocks until the external session exits, hits the timeout, or is stopped.

**Flags:**

| Flag | Default | Purpose |
|------|---------|---------|
| `--timeout <sec>` | `3600` (60 min) | Hard timeout in seconds; runner sends SIGTERM at deadline |
| `--prompt <text>` | `/pan:new-project --auto @.planning/idea.md` — the Claude Code / Gemini form; pass the runtime's own for Codex (`$pan-new-project …`) or OpenCode and Pi (`/pan-new-project …`) | Prompt passed to the external runtime |
| `--root <path>` | `~/pan-experiments/` | Override the experiment root |

**Returns:** `{ experiment_id, status: "done"\|"incomplete"\|"failed", stop_reason: "success"\|"incomplete"\|"error"\|"timeout", exit_code, elapsed_ms, started_at, ended_at }` — `incomplete` is an exit 0 whose state.md does not show the milestone completed. Run-state is also persisted to `<experiment>/.planning/run-state.json`.

**Runtime support:** claude / codex / gemini / opencode / pi (via `RUNTIME_RUNNERS` adapter map in `runner.cjs`). GitHub Copilot CLI is **unsupported** for the `run` subcommand — the runner has no Copilot adapter yet (`copilot -p` does run a prompt headless). Copilot users can still scaffold and harvest manually.

**Billing note (Claude runtime):** headless `claude -p` runs bill against the **Claude Agent SDK credit pool** — a monthly allotment separate from your interactive subscription limits (Anthropic split the two effective June 15, 2026). Experiment runs do not consume interactive-session quota, but heavy experimentation can exhaust the SDK pool independently. Note: the CLI `experiment run` does not capture a metrics envelope — the `billing_pool: "agent_sdk"` tagging is produced only via the runner module's capture-metrics API, not from the command line, so CLI run-state has no `metrics` key to reconcile against.

### `/pan:experiment status <slug>`

Read the current `run-state.json` snapshot. Returns the full state object (`status`, `stop_reason`, `exit_code`, `elapsed_ms`, `events`).

### `/pan:experiment stop <slug>`

Finalize and record a stopped experiment. This **cannot** terminate an already-running synchronous experiment: while a run is in flight the runner blocks and no pid is available to signal, so `stop` only reconciles the run-state after the fact. If a completed run left the state un-finalized, it records `status: failed, stop_reason: manual` and returns the updated state. If no pid is recorded (an in-flight run), it returns an error and writes nothing.

If the experiment has already finished, returns the existing run state without error.

## Subcommands (W3 shipped)

### `/pan:experiment harvest <slug>`

Copy the experiment's telemetry into `<source-repo>/experiments/<slug>/` so it can be analyzed and promoted into shipped artifacts.

**What gets harvested** (skipped silently if absent):

- `.planning/idea.md` — the original idea doc
- `.planning/experiment.json` — scaffold manifest
- `.planning/state.md` — final project state
- `.planning/run-state.json` — runner result (status, exit_code, elapsed_ms)
- `.planning/agent-history.json` — every agent spawn during the build
- `.planning/optimization/` — full trace data (sessions, reports)
- `.planning/phases/` — phases the external session created

A `harvest.json` manifest is written at the destination capturing source path, timestamp, total bytes, and the list of harvested paths.

**Flags:**

| Flag | Default | Purpose |
|------|---------|---------|
| `--root <path>` | `~/pan-experiments/` | Override the experiment root |
| `--source-root <path>` | the root of the PAN copy running pan-tools: a source checkout, or the runtime's config dir (e.g. `.claude/`) for an installed copy | Override harvest destination |
| `--force` | `false` | Overwrite an existing harvest at the destination |

**Returns:** `{ experiment_id, harvest_path, harvested_paths: [...], total_bytes, harvested_at, pan_version }`. On conflict without `--force`, returns `{ error }`.

### `/pan:experiment prune <slug>`

Remove the experiment folder after harvest.

**Modes:**

- **Soft** (default): rename to `<root>/<slug>-archived-<ISO-timestamp>` so the data is retained but the slug is freed for reuse
- **Hard** (`--hard` flag): permanently delete

**Flags:**

| Flag | Default | Purpose |
|------|---------|---------|
| `--root <path>` | `~/pan-experiments/` | Override the experiment root |
| `--hard` | `false` | Permanent deletion (irreversible) |

**Returns:** `{ pruned: <slug>, mode: "soft"|"hard", archive_path? }`.

## Promote integration (shipped, W4)

The self-improvement loop closes via `/pan:learn` and the `learn` CLI:
- `/pan:learn --experiment <slug>` — runs pan-optimizer over harvested data
- `pan-tools learn promote --pattern <id> --scope universal --topic <name>` — extracts a finding into `pan-wizard-core/learnings/{universal,internal}/<topic>.md`
- `pan-tools learn unpromote` / `learn list-promoted` — rollback and inventory

## Not yet shipped

| Subcommand | Purpose |
|------------|---------|
| `archive <slug>` | Alias for `prune` (kept for clarity in scripts) |
| `delete <slug> --confirm` | Alias for `prune --hard` with confirmation prompt |

Until these land, use `prune` / `prune --hard` directly.

---

## CLI mapping (`pan-tools experiment <sub>`)

```bash
pan-tools experiment new <slug> --idea <path> [--runtime r] [--root path] [--budget n]
pan-tools experiment list [--root path] [--raw]
pan-tools experiment manifest <slug> [--root path]
```

Examples:

```bash
# Scaffold a new experiment
echo "# Idea: Build a markdown linter CLI" > my-idea.md
# (fill in problem, success, scope, constraints — see template at pan-wizard-core/templates/idea.md)
pan-tools experiment new md-lint --idea my-idea.md --runtime claude --budget 60

# List all experiments
pan-tools experiment list

# Inspect one
pan-tools experiment manifest md-lint
```

---

## Safety guards

- **Never inside source repo.** `newExperiment` refuses to write inside PAN's source repository, wherever it is cloned. Mirrors `bin/install.js` `PAN_SOURCE_ROOT` guard.
- **No clobber.** Refuses to scaffold over an existing experiment folder of the same slug.
- **Slug validation.** Lowercase + digits + hyphens, max 40 chars. Rejects uppercase, spaces, special characters.
- **Idea path validation.** Errors if the `--idea` file doesn't exist.

## Related

- `pan-wizard-core/templates/idea.md` — idea doc template
- `pan-wizard-core/bin/lib/experiment.cjs` — implementation
- `pan-wizard-core/learnings/README.md` — where harvested findings go
- `docs/specs/self_improvement_loop_featureai.md` — full design

## Runtime support

Works in all 6 runtimes (Claude / Codex / Gemini / OpenCode / Copilot / Pi). The W2 external runner (subprocess invocation of the external session) supports Claude / Codex / Gemini / OpenCode / Pi; GitHub Copilot CLI has no runner adapter yet and is opt-out for the `run` subcommand.

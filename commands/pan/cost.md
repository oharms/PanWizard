---
name: pan:cost
group: Observability
description: Show token usage and estimated cost across PAN commands and agents
argument-hint: "[report|append|clear|rebuild|limits|budget] [--format json|table|chart] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--apply] [--no-main-thread]"
allowed-tools:
  - Read
  - Bash
---

<objective>
Report token usage and estimated cost across all PAN invocations in this project.

Reads `.planning/metrics/tokens.jsonl` — an append-only log where each line is one call (agent or command) with token counts and model. Cost is computed from a built-in rate table (overridable via `.planning/config.json` → `cost.rates`).

Default output is JSON for piping. Use `--format table` for human-readable tables or `--format chart` for an ASCII bar chart of daily spend; both print text, with or without `--raw`.
</objective>

<subcommands>

### `report` (default)

Aggregate all records into totals + breakdowns by agent, command, tier, and day.

```
pan-tools cost report [--format json|table|chart] [--since YYYY-MM-DD] [--until YYYY-MM-DD]
```

**Flags:**
- `--format` — `json` (default, for tools) | `table` (aligned text columns) | `chart` (per-day ASCII bars).
- `--since` — ISO date lower bound (inclusive). Records without `ts` always pass.
- `--until` — ISO upper bound (inclusive): a bare date covers that whole day.

**JSON output shape:**
```json
{
  "totals": {
    "calls": 42,
    "input_tokens": 123456,
    "output_tokens": 4567,
    "cache_read_tokens": 50000,
    "cache_write_tokens": 5000,
    "cost_usd": 2.1234,
    "cost_unknown": 0,
    "suspect_excluded": 0,
    "empty_excluded": 0,
    "malformed_skipped": 0
  },
  "cache_hit_rate_pct": 40.5,
  "by_agent": { "pan-planner": { "calls": 8, "input": 50000, ... } },
  "by_command": { ... },
  "by_tier": { ... },
  "by_day": { "2026-04-18": { ... } },
  "window": { "since": null, "until": null }
}
```

### `append`

Append a single cost record. Normally called by instrumented agent spawns; users rarely invoke directly.

```
pan-tools cost append \
  [--agent <name>] [--command <name>] [--model <id>] [--tier reasoning|mid|fast] \
  [--input-tokens N] [--output-tokens N] \
  [--cache-read-tokens N] [--cache-write-tokens N] \
  [--phase <num>] [--session <id>]
```

Missing fields are stored as `null` / `0`. Cost is auto-computed when `model` or `tier` resolves to a known rate.

### `clear`

Delete the cost log. Useful at the start of a billing cycle.

```
pan-tools cost clear
```

### `budget`

A phase's spend against its budget: `cost.phase_budget_usd` in `.planning/config.json`, **`"auto"` by default**: no budget until the project has five other phases with recorded spend, then the p90 of those phases' totals. A number of dollars sets it, `0` turns it off. Change it with `/pan:settings` or `pan-tools config-set cost.phase_budget_usd 50`. It only warns: `near` from 80% of the budget, `over` once spend reaches it; nothing ever stops on it. exec-phase reports it after each wave and plan-phase in its final status. On a subscription the dollars are API-equivalent (the tokens priced at the rate table).

```
pan-tools cost budget --phase <N> [--raw]
```

Prints `{phase, budget_usd, spent_usd, pct, status, mode, warn_at_pct, unpriced}`; `status` is `off`, `ok`, `near` or `over`, and `--raw` prints it. `unpriced` counts the phase's rows with no known rate (not added to the spend).

### `usage` (census)

Which of the installed PAN commands and agents this project has used, from its own files only: the cost ledger and the trace sessions. Nothing is sent anywhere.

```
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs usage [--raw]
```

Prints `{local_only, commands: {used, never_used, unfinished, installed}, agents: {used, never_used, installed}, sources}`. Each used entry has `calls` and `last_used`, and a command also has `sessions` and `finished`. `unfinished` lists commands that were started but never finished: every trace session for them stopped without ending, the newest more than six hours ago. `--raw` prints a one-line summary. Use it to see which parts of PAN this project actually runs.

### `limits`

`pan-tools cost limits` shows Claude Code's 5-hour and 7-day usage windows as the status line last saw them, and whether the 7-day one has reached `cost.weekly_limit_stop_pct` (default 90%), where `/pan:focus-auto` and `/pan:army` stop. Interactive Claude Code sessions on a subscription only: headless runs and other runtimes have no reading.

### `rebuild`

Rebuild the ledger from Claude Code's own transcripts (session file plus the per-agent files under `<session>/subagents/`, Workflow-tool subagents one level down). Rows written by hooks before v3.29 booked a slice of the parent session to whichever subagent stopped and counted turns once per content block; the rebuild replaces them with one exact row per agent transcript, typed from the main thread's `Agent` calls, plus one row per session for the main thread's own usage (`--no-main-thread` omits it). Rows whose session transcript is gone, and caller-appended rows, are kept. Dry-run by default — show the user the per-session before → after (and any `warnings`), then apply only on their say-so; the previous ledger is kept beside the new one as `tokens.jsonl.rebuilt-<date>` (a later copy never overwrites an earlier one). Run it **before** `/pan:hygiene --apply` on a poisoned ledger: quarantine moves the whole file aside, and a rebuild afterwards has no rows left to keep. The main-thread row is dated to the session's last record, so `--since`/`--until` windows and the per-day view see a session's own usage on its final day.

```
pan-tools cost rebuild              # dry run
pan-tools cost rebuild --apply      # write the rebuilt ledger
```

</subcommands>

<rate_table>
PAN ships a built-in rate table (USD per million tokens) covering the current Claude, GPT and Gemini families, with a per-tier fallback for anything it doesn't recognize. Override it in `.planning/config.json` — key on a PAN tier (`reasoning` / `mid` / `fast`), on a model family (longest-prefix match, so a family key also covers the dated ids the hooks record), or on an exact model id:

```json
{
  "cost": {
    "rates": {
      "reasoning": { "input": 5.0, "output": 25.0, "cache_read": 0.5, "cache_write": 6.25 },
      "my-custom-model": { "input": 1.0, "output": 2.0, "cache_read": 0.1, "cache_write": 1.25 }
    }
  }
}
```

When a record has neither a known model nor a known tier, its cost is `null` and it counts toward `totals.cost_unknown`.
</rate_table>

<workflow>

**Daily check:** run `/pan:cost --format chart` at the end of a working day to see the spend shape.

**Before shipping:** run `/pan:cost --since 2026-04-01 --format table` to get a total for the billing period.

**After an expensive run:** check `by_agent` and `by_command` to see which stage drove the spend.

**To reconcile with provider bill:** providers report total tokens; PAN's log is append-only and in ISO-8601, so `--since / --until` should match the provider's billing window.

</workflow>

<instrumentation_note>

Token records are written by any caller that knows its usage — typically the host runtime or a wrapper. PAN ships the log format, this aggregator, and the `pan-cost-logger` capture hook, which the installer registers on Claude Code, Codex and Copilot CLI and PAN's extension runs on Pi. Elsewhere, records can be appended manually via `pan-tools cost append` or by external scripts reading the provider API.

If `.planning/metrics/tokens.jsonl` is empty, `/pan:cost` returns zero totals — the feature is inert, not broken.

</instrumentation_note>

<runtime_compatibility>

| Runtime | Support |
|---------|---------|
| Claude Code | Full — data format + aggregation + all output formats |
| OpenCode | Full aggregator; PAN's only OpenCode hook is its plugin's compaction hook (`plugins/pan-wizard.js`), so cost records come from `pan-tools cost append` or an external script |
| Gemini | Full aggregator; PAN registers no cost hook on Gemini CLI (no subagent-completion event), so records come from `pan-tools cost append` or an external script |
| Codex | Full — `pan-cost-logger` registered on `SubagentStop` in `.codex/hooks.json` |
| Copilot CLI | Full aggregator; `pan-cost-logger` registered on `subagentStop` in `.github/hooks/pan.json` (token counts depend on what the payload carries) |
| Pi, oppi | Full — PAN's extension runs `pan-cost-logger` after every agent |

The aggregator is runtime-agnostic. What varies across runtimes is how records *get into* `tokens.jsonl` in the first place.

</runtime_compatibility>

<div align="center">
<img src="../assets/pan-avatar.png" alt="PanWizard" width="90" />
</div>

# Frequently Asked Questions

## General

### What runtimes does PAN support?

| Runtime | Command prefix | Config location | Status |
|---------|---------------|-----------------|--------|
| Claude Code | `/pan:*` | `~/.claude/` or `./.claude/` | Full support |
| OpenCode | `/pan-*` | `~/.config/opencode/` or `./.opencode/` | Commands; no hooks (a plugin keeps the phase through compaction) |
| Gemini CLI | `/pan:*` | `~/.gemini/` or `./.gemini/` | Commands; no context monitor, cost or trace capture |
| Codex | `$pan-*` | `~/.codex/` or `./.codex/` | Skills-based |
| Copilot CLI | `/pan-*` | `~/.copilot/` or `./.github/` | Skills-based |
| Pi, oppi | `/pan-*` | `~/.pi/agent/` or `./.pi/` | Commands, with agents, questions and hooks through PAN's extension; no context monitor. New: checked with a scripted model and one small local model |

### How much does PAN cost?

PAN itself is free and open source. Token costs depend on your Claude/model usage:

| Profile | Model resolution | Best for |
|---------|----------------------|----------|
| `quality` | Every agent at the session model (reasoning tier); the full ceremony on every phase | Critical architecture work |
| `balanced` (default) | The session model for planning, design, orchestration and final review; the mid tier for every other agent (execution, research, debugging, the routine checkers), with a fix round after failed verification climbing the executor back to the session model; the ceremony is sized (a precisely specified phase is planned and checked by the engine) | Normal development |
| `budget` | Down-tiers every agent: mid for the planning, orchestration and code-writing agents, fast for research, review, verification and utility agents | High-volume work, prototyping |

Reduce costs further by disabling optional agents:
```text
/pan:settings
```
Research is off by default; toggle off `plan_check` or `verifier` for familiar domains.

### How do I estimate token costs for a phase?

Ask PAN, once your project has some history: `/pan:preview phase <N>` forecasts a planned phase in dollars (p10, p50 and p90, from at least five past runs in your own cost ledger), and `/pan:cost` reports what your phases used. What a phase spends depends on which agents run:

| Stage | Agents spawned | Skippable? |
|-------|---------------|------------|
| Research (new-project) | 1 project researcher, at most 5 questions | Off by default: runs only with `--research` (or `--research market`), idea frontmatter `research_enabled: true`, or when you choose it at new-project's research question |
| Research (plan-phase) | 1 phase researcher, at most 5 questions | Off by default: runs only with `--research` or `workflow.research: true` |
| Planning | 1 planner + 1 plan-checker (2 checks on the sized ceremony, 3 under `quality`); a precisely specified small phase is planned and checked by the engine, with neither | Checker skippable (`plan_check: false`) |
| Execution | 1 executor per plan (fresh context each) | No |
| Verification | 1 verifier | Yes (`verifier: false`) |

**Profile multiplier:** under the default `balanced` profile, planning, design, orchestration and the final review agents are on the reasoning tier and inherit the model you launched with (the review agents also pin their own), while every other agent — the executor, the researchers, the debugger, the verifier and the routine checkers — runs on the mid tier and the ceremony is sized. `quality` keeps every agent on the reasoning tier and runs the full ceremony on everything. `budget` is the only profile that down-tiers the rest: mid for the planning, orchestration and code-writing agents, fast for research, review, verification and the utility agents. On PAN's relative cost scale (`pan-tools estimate-cost`, reasoning = 15×, mid = 3×, fast = 1×) that puts `quality` at ~15× baseline, `balanced` at ~6×, and `budget` at ~1.6×.

**Optimization tips:**
- Leave research off for familiar domains (it is off by default; `/pan:plan-phase N --research` turns it on for one phase)
- Disable plan-checker for trusted plans: `workflow.plan_check: false`
- Disable verifier for prototyping: `workflow.verifier: false`
- Use `budget` profile for high-volume phases: `/pan:settings --profile budget`
- Use `--prd <file>` to skip discuss-phase when you have specs ready

### Can PAN search the web?

Yes. PAN research agents can use Brave Search API for domain research. Setup:

1. Get a free API key from the [Brave Search API](https://brave.com/search/api/)
2. Set the `BRAVE_API_KEY` environment variable — the `websearch` verb reads only the env var. Optionally also create `~/.pan-wizard/brave_api_key`, which pre-sets `brave_search: true` in a config `config-ensure-section` creates (`/pan:new-project` does not set `brave_search`)
3. Set `brave_search: true` with `pan-tools config-set brave_search true` (`/pan:settings` has no Brave question)

When enabled, the phase researcher (`/pan:plan-phase`, `/pan:plan-phase --research-only`) uses Brave Search; it reads the setting from `init`. `/pan:new-project` and `/pan:milestone-new` do not pass the setting to their researchers, so those use the built-in web search.

### Is my code sent anywhere?

No. PAN runs entirely within your local Claude Code (or other runtime) session. It uses standard tool calls — no PAN servers, no telemetry, no data collection. Your code stays on your machine and in your Claude session. The only network calls PAN itself makes are the periodic update check, which runs `npm view pan-wizard version` against the npm registry and sends nothing about your project, `/pan:update` when you run it (it checks npm, fetches the changelog from GitHub and reinstalls from npm), `/pan:git push` and `/pan:git sync` when you run them, `/pan:army --push` after you approve a merge, `/pan:autodev --ci-push` and the tag push `/pan:milestone-done` offers (all to your own git remote), the pull request checks `/pan:autodev --ci` reads through GitHub's `gh` CLI, and web research through the Brave Search API — only after you opt in with `brave_search: true` and a key, and then only the research queries. Some opt-in features start another AI tool's CLI, which sends what it works on to its own provider: `workflow.cross_family_review`, `/pan:autodev` and `/pan:experiment run`. The MCP bridge PAN registers is a local stdio process; it opens no sockets. With `/pan:local` on, the executor also sends each delegated task's spec and the files the local model reads to the local model server you configured, which must be on this machine unless you set `allow_remote` for a server on your network. If you want to tell the PAN developers what happened on your project, `/pan:feedback` prints a report into the chat for you to paste into a GitHub issue yourself: it is built from counts, codes and PAN's own command and agent names, never your code, file names, paths, plan or finding text, project or branch names, git identity, credentials or e-mail addresses, and it refuses to print if its privacy scan matches anything.

### Can a model on my own machine write the code?

Yes, since 3.45. Run `/pan:local`: it asks your local server (Ollama by default, or LM Studio, llama.cpp, vLLM, a LiteLLM gateway) which models it serves, picks the best coding model and turns local offload on for this computer. From then on, in `/pan:quick`, `/pan:exec-phase` and `/pan:army`, the executor writes a spec for each task, the local model writes the code, and the executor reviews it, re-runs the tests itself and commits. Claude still does the planning, the review and the decisions, so you trade Claude tokens on the typing for time on your own hardware.

The local model gets five tools and no shell, writes only the files named for its task, and cannot reach `.git`, secrets or PAN's own files. Authentication, payments, cryptography, secrets and security fixes are never handed off. Each run is recorded in `.planning/delegations/`, and the commit's `PAN-Delegated` line says how many of its lines came verbatim from the local model, counted by `pan-tools delegate attribute` rather than claimed. `/pan:local off` turns it off; `/pan:local status` shows what is set. A model with a context window under 32K tokens struggles; the User Guide's [Local Executor Offload](USER-GUIDE.md#local-executor-offload) section has the settings.

### How do I uninstall PAN?

```bash
# Global installs
npx pan-wizard --claude --global --uninstall
npx pan-wizard --opencode --global --uninstall
npx pan-wizard --gemini --global --uninstall
npx pan-wizard --codex --global --uninstall
npx pan-wizard --copilot --global --uninstall
npx pan-wizard --pi --global --uninstall

# Local installs
npx pan-wizard --claude --local --uninstall
npx pan-wizard --opencode --local --uninstall
npx pan-wizard --gemini --local --uninstall
npx pan-wizard --codex --local --uninstall
npx pan-wizard --copilot --local --uninstall
npx pan-wizard --pi --local --uninstall
```

This removes all PAN commands, agents, hooks, and settings while preserving your other configurations. Two things stay for you to remove: backups of PAN files you edited (`<runtime dir>/pan-local-patches/`, no longer git-ignored), and an MCP entry you added by hand (`[mcp_servers.pan]` in Codex's `config.toml`, or `claude mcp remove pan --scope user` after a global Claude install). Your project's `.planning/` and PAN's settings in `~/.pan-wizard/` are kept too. An install made with `--config-dir <path>` needs the same flag to uninstall.

## Workflow

### Can I use PAN with an existing project?

Yes. Run `/pan:map-codebase` first — it maps your stack, architecture, conventions, and concerns (one agent for small repos, several in parallel above the size threshold). Then `/pan:new-project` will focus questions on what you're *adding* rather than what already exists.

### Does PAN commit to git automatically?

Yes. Each task gets its own atomic commit immediately after completion; consecutive trivial tasks of one type may share one (never `feat` or `fix`). Commit messages follow conventional format with phase numbers (e.g., `feat(03-02): add login endpoint`).

`commit_docs: false` (plus gitignoring `.planning/`) stops only the planning-doc commits; the per-task code commits are always made.

### What happens when context runs out?

The host compacts the session on its own before the window fills, and PAN restores the planning position afterwards (on Claude Code, Codex, Gemini CLI, Copilot CLI, OpenCode and Pi). Before that, on Claude Code, PAN's context monitor tells the agent compaction is coming: it reads PAN's status line, or the session transcript where no status line runs (headless `claude -p`). PAN registers the monitor on Claude Code only. Gemini CLI, OpenCode and Pi do not run it, and on Codex and Copilot CLI it could not measure, so PAN registers none there: Codex gets no PAN status line and its transcript has another shape than the Claude Code records the monitor reads, and Copilot's hook payload names the session `sessionId` where the monitor reads only `session_id`. In a project that also has the Claude Code install, Copilot can load that install's hooks from `.claude/settings.json`, and what Copilot passes them has not been observed. The monitor measures the room left before the host compacts, not before the window is full:
- At **35% of that room left**: a note asking for a checkpoint in `.planning/state.md` at the next natural stopping point
- At **25% left**: the same, before the next step

The note carries no countdown and asks the agent to keep working at full quality: compaction is safe, because the state is restored afterwards. Between sessions, use `/pan:resume` to restore full context.

### Can I skip steps in the workflow?

Yes. The full workflow is `discuss → plan → execute → verify`, but:
- Skip `discuss-phase` if you're fine with Claude's defaults
- Skip `/pan:verify-phase` unless you want a re-check: `/pan:exec-phase` already runs the verifier (turn it off with `workflow.verifier: false`)
- Use `/pan:quick` for one-off tasks that don't need full planning (the project still needs a roadmap, which `/pan:new-project` writes)
- Research is off by default; `/pan:plan-phase N --research` adds it for one phase, and `--skip-research` leaves it out when `workflow.research` is `true`

### Why won't PAN mark my phase complete?

The phase gate refused. `phase complete` checks the phase first (a summary for every plan, a passing and fresh verification, no open critical or high finding, among other checks), and `workflow.phase_gate` defaults to `enforce`, so a failed check stops the completion and lists each reason. `pan-tools phase gate <N>` runs the check alone. Fix the reasons, complete once anyway with `pan-tools phase complete <N> --force --reason "<why>"` (the override is recorded), or make the gate advisory with `pan-tools config-set workflow.phase_gate warn`. See [Phase gate refuses to complete a phase](TROUBLESHOOTING.md#phase-gate-refuses-to-complete-a-phase).

### How do I fix a plan that doesn't match my vision?

Run `/pan:discuss-phase [N]` before planning. Most misalignment comes from Claude making assumptions that your preferences (captured in context.md) would prevent.

You can also run `/pan:assumptions [N]` to preview Claude's intended approach before committing to a plan.

### Can I use PAN without `--dangerously-skip-permissions`?

Yes. Add granular permissions to `.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "Bash(date:*)", "Bash(echo:*)", "Bash(cat:*)", "Bash(ls:*)",
      "Bash(mkdir:*)", "Bash(wc:*)", "Bash(head:*)", "Bash(tail:*)",
      "Bash(sort:*)", "Bash(grep:*)", "Bash(tr:*)", "Bash(git add:*)",
      "Bash(git commit:*)", "Bash(git status:*)", "Bash(git log:*)",
      "Bash(git diff:*)", "Bash(git tag:*)"
    ]
  }
}
```

Note: you can still be prompted to approve agent spawning and other operations, which can slow down automated workflows. The list does not cover `node`, which runs every `pan-tools` call, or your project's own test command.

## Spec B v2 and Later Features

### How do I see what PAN is costing me?

Run `/pan:cost report`. Since v3.4, on Claude Code, Codex and Copilot CLI (Gemini CLI has no subagent-completion event, and PAN registers no hooks on OpenCode; on Pi, PAN's extension does it), a SubagentStop hook auto-captures every sub-agent completion into `.planning/metrics/tokens.jsonl` — so `/pan:cost` works without any manual instrumentation. Use `--format table` for human-readable output, `--format chart` for a daily bar chart, or `--since YYYY-MM-DD --until YYYY-MM-DD` to scope to a billing window.

Each phase also has a spend budget, `cost.phase_budget_usd` (in API-equivalent dollars; by default `auto`: no budget until five other phases have recorded spend, then the p90 of those phases' totals): `/pan:exec-phase` notes in its wave report when a phase reaches 80% of it and again when it reaches the whole of it, and `/pan:plan-phase` ends with the spend so far and, once the ledger holds enough runs, a p10/p50/p90 forecast. It only warns and never stops a run. Change it with `/pan:settings` (`0` turns it off); `pan-tools cost budget --phase N` shows the figures.

### What's the difference between `pan-reviewer` and `/pan:review-deep`?

`pan-reviewer` runs by default during `/pan:exec-phase` (skip it with `--skip-review` or `--fast`) — it flags convention, security-pattern and code-quality issues on changed files. `/pan:review-deep` is opt-in (run standalone or with `--deep-review`) and adds two more agents: `pan-hardener` runs an OWASP Top 10 + STRIDE security audit, and `pan-meta-reviewer` cross-checks the reviewer + hardener output for missed issues or overstated severities. Costs roughly 3× a normal review; recommended for auth/payment/PII/migration phases.

### When should I use `/pan:exec-phase --hierarchical`?

Only when the phase has ≥4 autonomous plans that genuinely parallelize and the total work is large enough to amortize the ~20-30% orchestration overhead. `pan-conductor` spawns sub-agents in waves with a strict safety harness (2-level nesting cap, 12-spawn cap, budget ceiling, `.planning/orchestration/abort` kill-switch). Claude Code only — it needs native sub-agent spawning; the other five runtimes fall back to flat exec with a warning. There's no model gate, so switching models won't turn it on or off. For single-plan or checkpoint-heavy phases, skip the flag — flat exec is cheaper and more predictable.

### What is `/pan:army` and how is it different from a normal phase?

**It's the difference between building a feature and shipping a project.** `/pan:army` runs a whole-project goal as a coordinated bot army, where `/pan:exec-phase` runs one phase. `pan-conductor` becomes Mission Control — it plans and delegates rather than implementing — handing work to role-scoped squads: Architecture (design), Build (code, one `army/<task>` git worktree per agent so parallel builders never collide), Quality (adversarial review), and Release (`pan-release`, always-ask). Each cycle is plan → delegate → execute → review → integrate → learn, looping until the goal ships or a stop condition fires. Nothing reaches a protected branch without green checks and a human's approval; recovery is `git revert` / previous tag. It runs under the same safety harness as hierarchical exec. It is built for Claude Code, because the squads are spawned as native sub-agents; unlike `--hierarchical`, which warns and runs flat on the other runtimes, `/pan:army` has no runtime check or fallback, so use the flat phase commands there. That's a runtime limit, not a model one — Mission Control runs on whatever model you launched the session with. Inspect the roster with `pan-tools squad list`; start with `/pan:army "<goal>" --dry-run` to preview the plan and delegation before anything runs.

### Can the army run on a schedule / unattended?

Within a run, yes — it self-drives the loop. Across days, `/pan:army --schedule daily --daily-budget 200` arms a self-resuming campaign. PAN isn't a daemon, so it doesn't wake itself: it writes a schedule descriptor and you point an external trigger at it — a host scheduler (Claude Code routines / cron / scheduled tasks) or a `/loop` — which polls `pan-tools campaign due` and runs `/pan:army --continue` when due. Each day's spend is tracked against `--daily-budget`, which counts PAN's effort points, not dollars (advisory — `campaign due` reports `budget_exhausted_today` only when the schedule is armed with `pan-tools campaign schedule --enforce-budget`, which `/pan:army --schedule … --enforce-budget` does for you; `--advisory-budget` turns it back off. Otherwise only the `/pan:army --continue` prompt tells the conductor to stop once the day's spend is used up) and the campaign resumes the next day; `pan-tools campaign status` shows where it stands. Crucially, scheduling changes nothing about safety: the merge to a protected branch is still an `always-ask` human gate, so a scheduled campaign burns the backlog down to staged, reviewed, green merge requests (local records, not GitHub pull requests) and waits for you at every merge.

### Is `/pan:army` safe to let loose on my repo?

It's bounded by design, but treat it like hierarchical exec with a longer leash. Be precise about which rails are which. **Tool-enforced:** squad agents cannot spawn further agents, because the Agent/`Task` tool is granted to the coordinator alone — `grep -l '^tools:.*Task' agents/*.md` shows who has it. **Instructed, not enforced:** Mission Control is told to delegate rather than implement, but its frontmatter grants `Write` and `Bash`, so nothing at the tool level stops it editing a file; the same goes for the per-squad `access` labels, which `squads.cjs` publishes as advisory metadata ("modifies no agent and changes no execution path"). **Harness rails the conductor re-checks before every spawn:** per-cycle spawn and budget ceilings, and the `.planning/orchestration/abort` kill-switch. **Human-gated:** the Release agent surfaces an `always-ask` request rather than merging — and branch protection on your repo is what turns that convention into something a bot cannot bypass. Parallel builders are isolated in separate git worktrees, and recovery is always revert / previous tag — never a force-push or history rewrite. Set protected-branch rules on your repo and configure `build` / `verification` in `.planning/config.json` so the release gate runs your real checks. Live multi-agent battle-testing on a real project is still recommended before relying on it unattended.

### How do I watch what the army is doing?

Run `/pan:hud` (or its old name `/pan:dashboard`) — it renders a single self-contained HTML page at `.planning/hud.html` and opens it with `/pan:hud --open`. The dashboard is a *view*, not a new source of truth: every panel aggregates state PAN already tracks. Army campaigns light up extra panels — a command stack (Mission Control over the four squads with per-squad token/call drill-down), the campaign cadence + daily-budget bar, the safety harness (merge gate, abort switch, active worktrees), and the live `army/*` worktree list — alongside the always-present roadmap, telemetry, requirements, and recent-commits panels. The army panels appear only when a campaign is scheduled or army worktrees exist; a plain project still gets a complete page. The file has no server, network, or external dependencies, so you can send `.planning/hud.html` to anyone. Re-run after each cycle for a fresh snapshot. (ADR-0035)

### How do I ask PAN a question about my project?

Run `/pan:knowledge ask "why does phase 4 have a race condition fix?"`. The command retrieves candidate files from `.planning/` + `docs/` + top-level docs, scores them by keyword frequency, and the `pan-knowledge` agent answers with inline citations. For multi-turn design discussions, use `/pan:knowledge discuss <phase> "topic"` — session state persists to `.planning/conversations/<phase>/session.json`.

### Can I preview a phase before running it?

Yes. `/pan:preview phase <N>` analyzes the phase's plan files, extracts mentioned file paths, checks for risk keywords (drop / delete / migrate / rename / breaking / auth), and scores the phase 1-10. For cross-phase planning, `/pan:preview phases` emits a mermaid dependency graph + parallelizable-batches recommendation. For milestone-level forecasting, `/pan:preview milestone` projects an ETA with a confidence percentage from historical phase durations.

### Does PAN have an MCP server of its own?

Yes. Every install registers PAN's **MCP bridge** where the runtime's config can be merged safely (a Claude `--global` install prints the `claude mcp add` command for you to run instead, and Codex always gets a printed TOML snippet), a zero-dependency stdio server under `pan-wizard-core/mcp/` that exposes the `pan-tools` engine to any MCP client as tools and read-only resources (`pan://…`). Registration is automatic and non-destructive — `.mcp.json` at the project root for Claude Code, the runtime's own config for Copilot, Gemini, OpenCode and Pi, a printed TOML snippet for Codex — and every tool takes an optional `cwd`, so a client that launches the server somewhere else (Agent Plugins hosts start it in the plugin root) still operates on your project. History-rewriting git verbs are refused in code, and the merge gate needs a human-supplied token an agent cannot produce. Details: the "MCP server registration" section of the [User Guide](USER-GUIDE.md) and the bridge section of [ARCHITECTURE.md](ARCHITECTURE.md).

## v3.5 Features

### How does the circular optimization loop work?

`/pan:learn` and `/pan:learn --optimize` form a self-improvement cycle. The `pan-trace-logger.js` SubagentStop hook (Claude Code, Codex, Copilot CLI and, through PAN's extension, Pi — not Gemini CLI or OpenCode) auto-captures every sub-agent completion into `.planning/optimization/traces/<session>/trace.jsonl` with zero setup — it creates day-scoped sessions automatically. After a phase or campaign, run `/pan:learn` to invoke the `pan-optimizer` agent which clusters error/gap/redundancy patterns and produces a structured report at `.planning/optimization/reports/`. Run `/pan:learn --optimize apply` to record its suggestions in `.planning/optimization/suggestions.md`. Each names where it belongs: the project's instructions (`CLAUDE.md` or `AGENTS.md`, outside PAN's section), a test, or the code. Once a person puts it there, the next session's agents read it. PAN's workflows do not load agent memory into agents (ADR-0036, amended `2026-10-04`). `/pan:plan-phase`, `/pan:design-phase`, `/pan:exec-phase` and `/pan:verify-phase` also record each judge's verdict with `pan-tools findings record`, which logs `verdict_passed`, `verdict_failed` or `verdict_needs_human` (and `verdict_retry` after a failed attempt) to the trace, so the optimizer can track real quality signal — not just "tasks completed."

### What does `/pan:focus-auto --category distill` do?

The `distill` focus-auto category targets **AI-generated code bloat** via a 5-pass pipeline (deterministic-first, LLM-on-narrow-spans). Pass 1 deterministically catches phantom try/catch (a try around a call the matcher treats as non-throwing, such as `Number()` or `parseInt()`, flagged `review_required` because both throw on a Symbol or an object whose `toString` throws; a try around `JSON.parse` is load-bearing and is not flagged), unused imports, magic numbers, long functions, wide param lists. Pass 2 detects single-instance factory classes and deep nesting via AST-style analysis. Pass 3 finds repeated 5+ line blocks and unreferenced exports across files. Pass 4 spawns the `pan-distiller` agent with **only the flagged spans** (not full files) — it validates each pattern, refines the safety tier (`safe` / `review_required` / `risky`), and proposes a minimal diff. Pass 5 writes findings to `.planning/memory/distill-patterns.md` so the next session's `distill analyze` flags recurring patterns (its `regressed` list: findings already recorded in an earlier session; the file records detections, not fixes). A bloat budget (touched_LOC / essential_LOC, default 2.0×) flags a cycle for review when its ratio exceeds the threshold (`bloat_budget.over_budget` in `distill analyze`).

### What does `/pan:git` give me that raw `git` doesn't?

Phase-aware naming + safety guardrails. `/pan:git commit --type feat --message "..."` runs deleted-file detection and sensitive-file checks on the staged file names (`.env`, `*.pem`, `*.key`, `id_rsa`, `credentials.*`, `.npmrc`, `secrets.yaml` and the like by default; `commit.sensitive_patterns` replaces the list) and a credential scan of the staged content before allowing the commit. `/pan:git branch create --phase 3` auto-names the branch `pan/phase-3`. `/pan:git push` validates the remote exists and requires explicit `--force` for force-push. `/pan:git rollback` lists `pan-rollback-*` snapshot tags and resets to one (with `--dry-run` preview); the tags come from `pan-tools rollback-snapshot <phase>`, which no workflow runs for you. Subcommands: commit, branch, push, status, log, stash, diff, rollback, tag, sync. Works on any git repo regardless of whether `.planning/` exists.

## Customization

### Can I customize agent behavior?

Yes. Agent files are Markdown in `~/.claude/agents/` (global) or `.claude/agents/` (local). Edit them directly. Changes take effect on next agent spawn.

After a PAN update, your local modifications may be overwritten. Use `/pan:patches` to restore them.

### Can I add my own commands?

Yes. Create a `.md` file in `.claude/commands/` (or `~/.claude/commands/` for a global install) following the existing pattern — not inside `commands/pan/`, which every PAN update deletes and rewrites without backing up files it did not install. The filename becomes the slash command. Commands should be thin orchestrators — read state via `pan-tools.cjs`, spawn agents for heavy work.

### How do I change which model each agent uses?

Switch profiles globally:
```text
/pan:settings --profile budget
```

Or override specific agents in `.planning/config.json`. The values are tiers, not model ids: `opus` (or `reasoning`) is the model you launched with, `sonnet`/`mid` and `haiku`/`fast` the provider's mid and fast models, and anything else falls back to `mid`:
```json
{
  "model_profile": "balanced",
  "model_overrides": {
    "pan-executor": "opus",
    "pan-planner": "haiku"
  }
}
```

On Pi a tier keeps the session's model; name another as `provider/model` (not in a `--unified-skills` install).

## Troubleshooting

### Commands not found after install

1. Restart your runtime to reload commands
2. Verify files exist in `~/.claude/commands/pan/` (global) or `.claude/commands/pan/` (local) — after a `--unified-skills` install, in `~/.claude/skills/pan-*/SKILL.md` (global) or `.claude/skills/pan-*/SKILL.md` (local) (commands are then `/pan-<name>`)
3. For Codex, check `~/.agents/skills/pan-*/SKILL.md` (global) or `./.agents/skills/pan-*/SKILL.md` (local); for Copilot CLI, `~/.copilot/skills/pan-*/SKILL.md` (global) or `.github/skills/pan-*/SKILL.md` (local); for OpenCode, `pan-*.md` in its `commands/` directory; for Pi, `pan-*.md` in its `prompts/` directory (a project's `.pi/` loads only once the project is trusted)
4. Re-run `npx pan-wizard` with the flags you installed with (the runtime, `--global`/`--local`, and any `--config-dir` or `--unified-skills`) to reinstall

### Context degradation during long sessions

Clear context between major commands: `/clear` in Claude Code. PAN is designed around fresh contexts — every subagent gets a clean context window. Use `/pan:resume` or `/pan:progress` to restore state after clearing.

### Docker or containerized environments

If Claude Code in the container reads its config from somewhere other than the installing user's `~/.claude`, set `CLAUDE_CONFIG_DIR` to that directory before installing (a global install writes absolute paths either way):
```bash
CLAUDE_CONFIG_DIR=/home/youruser/.claude npx pan-wizard --global
```

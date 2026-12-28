# PAN Wizard vs The Competition

**Last verified:** `2026-09-10` (PAN's own rows re-checked against the source tree `2026-10-19`) — matrix columns refreshed from each product's own changelog or release feed; PAN's rows from the source tree; the direct-peer table from the projects' releases pages. Dated statements below say which check they rest on.

> **Verification note (`2026-09-10`).** Three statements were false against the sources read that day and were corrected in place: the MCP row, and "Where PAN Wizard Leads" items 3 and 4. The same pass refreshed the matrix: Continue.dev's repository has been read-only since June 2026, Windsurf is now Devin Desktop and removed the Cascade agent in September 2026, Aider has had no release in over a year, Cline and Cursor shipped subagents. PAN's rows now describe what ships. This matrix compares PAN with IDE and agent *products*; the spec-driven *layers* PAN actually competes with are in the direct-peer table below.

PAN Wizard sits in a different place from the products in this matrix: it's an **orchestration layer** that works WITH your AI coding tool (Claude Code, OpenCode, Gemini CLI, Codex, Copilot CLI, and Pi), not a replacement for it. While most tools try to be the smartest single agent, PAN makes any agent reliable through structured workflows, context management, and verification.

---

## Full Comparison Matrix

| Dimension | PAN Wizard | Aider (dormant) | Cursor | Continue.dev (read-only) | Cline | Devin Desktop (ex-Windsurf) | GitHub Copilot | Devin |
|-----------|:---------:|:-----:|:------:|:--------:|:-----:|:--------:|:-------:|:-----:|
| **Form Factor** | CLI overlay | CLI | IDE (VS Code fork) | IDE extension | VS Code extension | IDE (VS Code fork) | Extension + CLI | Cloud IDE |
| **Architecture** | Orchestration layer | Single agent | Single + background + cloud agents | Single + CI agents (unmaintained) | Single agent + subagents | Devin Local agent (Cascade removed) | Extension + agents | Cloud sandbox |
| **Multi-Agent** | Specialized agents (planner, executor, verifier, researchers); `/pan:army` squads with a worktree per builder; native workflow scripts for waves, review, mapping and diagnosis on Claude Code | None | Parallel agents in worktrees, best-of-n, cloud subagents | CI/CD agents | Delegated subagents (4.1) | Subagents, individually stoppable | Custom agents run as subagents | Nested sub-Devins |
| **Context Management** | Phase-scoped fresh context windows; statusline and context-monitor hooks; scoped learnings (`learn topics-for`) | Repo map (auto) | Embeddings-based index | Embeddings + re-ranking | On-demand + condensing | RAG + AST indexing | Repository-level | Sandboxed env |
| **Context Rot Prevention** | Yes (core feature) | No | No | No | Partial (condensing) | No | No | No |
| **Planning** | Research → Plan → Verify loop, right-sized in code: a phase whose requirements already say what to build skips research and the planner (the engine writes its plans), the `quality` profile or `--quality` keeps the full ceremony | Architect mode | Agent generates plan | Plan mode (read-only) | Plan mode | Implicit planning | Plan step with markdown | Interactive planning |
| **Plan Verification** | Dedicated plan-checker agent (a multi-dimension check; one revision round by default, two under `quality`) or, for a lean phase, the engine's own plan check in code | None | None | None | None | Plan-file review gate before implementation | None | None |
| **Post-Execution Verification** | Auto verifier with a test-suite gate the engine runs and the phase gate enforces; a UAT walkthrough on every runtime (`/pan:verify-phase N --uat`, each answer recorded through the engine); native diagnosis of a UAT file's failed truths on Claude Code; planner-generated fix plans (`plan-phase --gaps`) | None | Iterative error-fix | None | Run tests manually | Run tests manually | Auto-fix loop | Auto-fix loop |
| **Git Integration** | Commit per task (trivial tasks coalesced); `/pan:git` subcommands; branching strategies; worktree isolation; revert-only recovery on the MCP path (outside it, `/pan:git rollback` hard-resets to a snapshot tag) | Auto-commit per edit | Basic | Basic | None built-in | Basic | Basic | Basic |
| **Session Persistence** | state.md + pause/resume + handoff; stop-guard hook; `hygiene` and `health --repair`; scheduled campaigns | None | Memory tool, `/goal` objectives | None | Checkpoints with rewind | Transcripts, session duplication | Copilot Memory, CLI session recovery | Cloud state, playbooks |
| **Cross-Platform Runtime** | Claude Code, OpenCode, Gemini CLI, Codex, Copilot CLI, Pi / oppi — hooks on every runtime except OpenCode (Gemini's event names corrected `2026-09-23`), a shared `.agents/` tree, a Claude plugin and an Agent Plugins bundle | Any LLM (BYOK) | Cursor IDE only | VS Code, JetBrains | VS Code + CLI + desktop | Devin Desktop only | VS Code, JetBrains, CLI | Cloud only |
| **Model Flexibility** | Multi-model routing (tier aliases + provider mapping); since 3.45, `/pan:local` hands each task's coding to a model on your own hardware (any OpenAI-compatible server) while the host model plans, reviews and commits | Any model (BYOK) | Multi-model + BYOK | Any model + local | Any provider | Multi-model | OpenAI + Anthropic + Google | Proprietary |
| **Open Source** | Yes (MIT) | Yes (Apache 2.0) | No | Yes (Apache 2.0) | Yes (Apache 2.0) | No | No | No |
| **Zero Dependencies** | Yes (only Node builtins) | No (Python + deps) | No (Electron) | No (Node + deps) | No (Node + deps) | No (Electron) | No | No |
| **Cost Control** | Model profiles + per-agent overrides; token ledger with a dated rate table; advisory point budgets for `/pan:army` and `/pan:focus-auto` runs and scheduled campaigns (hard stop with `--enforce-budget`); a per-phase spend budget (`cost.phase_budget_usd`) that warns and never stops, and a p10/p50/p90 cost forecast in `preview phase` | BYOK direct pricing | Subscription + limits | BYOK | BYOK | Subscription tiers | Subscription | ACU credits |
| **Codebase Awareness** | map-codebase: single-shot below the sharding threshold, sharded across parallel mapper agents above; native workflow on Claude Code | Repo map (auto) | Auto-index (embeddings) | Auto-index | On-demand reads | Auto-index (RAG + AST) | Auto-index | Auto-analyze |
| **Browser Testing** | No browser of its own; opt-in (`workflow.browser_evidence`, off by default), a prober checks a phase's UI behaviours before UAT through a browser MCP server you registered | No | No | No | Yes (Puppeteer) | No | No | Yes |
| **Autocomplete** | Via host tool | No | Best-in-class (Tab) | Good | No | Good | Good | No |
| **IDE Integration** | Via host tool | Terminal only | Native (is the IDE) | Plugin | Plugin | Native (is the IDE) | Plugin + web | Cloud IDE |
| **MCP Support** | Own MCP server (engine exposed as tools and resources, registered by the installer on every runtime except Codex and a Claude Code global install, where a paste-in snippet or `claude mcp add` command is printed, checked `2026-09-10`) plus the host tool's | No | Limited | No | Deep (native) | Limited | No | No |

---

## Direct Peers — Spec-Driven Layers (checked `2026-09-10`)

The tools PAN actually competes with are not IDEs but orchestration layers that install into the same runtimes. Cells summarise each project's own README, docs and releases page as read on the date above; Y = present, P = partial, N = not found, — = not assessed.

| Dimension | PAN Wizard | GitHub Spec Kit | BMAD Method | gsd-core | Superpowers | OpenSpec |
|---|---|---|---|---|---|---|
| **Durable planning state on disk** | Y `.planning/` | Y `specs/`, `.specify/memory/` | Y `stories.yaml`, render snapshots | Y `.planning/` (same core file names as PAN) | P design scratch | Y `openspec/` |
| **Research before planning** | Y, opt-in (`--research`): one researcher answers at most five blocking questions with sources | P clarify step | Y deep-recon packs | Y research step | P brainstorm | — |
| **Plan verification** | Y plan-checker agent | Y analyze + checklist | Y review lenses | Y plan-checker gate | Y pre-flight checks | — |
| **Post-execution verification / UAT** | Y verifier with a test-suite gate; a UAT walkthrough on every runtime (`verify-phase --uat`), and diagnosing a UAT file is a native Claude Code workflow | P converge, no UAT | Y verification-gap review, no UAT | Y verifier + manual UAT | Y two-stage review, no UAT | — |
| **Deterministic orchestration** | Y native Claude Code workflow scripts; markdown elsewhere | P declarative YAML workflows, Python CLI | P Python sprint script | P hooks and seam | N markdown | — |
| **Behavioural eval harness** | Y against packed installs, findings ledger | N | N | P test suites | Y Drill (tmux sessions, not in CI) | — |
| **Plugin / marketplace distribution** | P built for Claude and Agent Plugins from a checkout (or the npm package's build scripts); in no public marketplace and not in the npm tarball | P own extension catalog | Y Claude + Codex marketplaces | Y Claude plugin + npm | Y many marketplaces | P npm |
| **MCP server exposing the engine** | Y with forbidden-verb list and human merge gate | N | N | Y | N | — |
| **Runtimes targeted** | 6 | 30+ agents | 40+ platforms | 10+ | 13 harnesses | 30+ tools |
| **Cost / model routing** | Y profiles, ledger, dated rate table | N | P handoff routing | Y model profiles | P per-subagent effort | — |
| **Release activity, Aug–Sep 2026** | steady | steady (1.0.0 on `2026-08-21`) | active | active (fork of the archived original) | one release | steady |

## Where PAN Wizard Leads

These are the capabilities where PAN led when checked on `2026-09-10`; each item names the peers that have since caught up:

1. **Context Rot Prevention** — Every plan executes in a fresh context window (native sub-agent spawning on Claude Code; the other runtimes delegate through their own agent mechanism). No accumulated garbage, no quality degradation. Checked `2026-09-10` against the products in this matrix: none isolates each unit of work in a fresh window by design. Not re-verified against the spec-driven peers below, which share PAN's lineage and may share the design
2. **Research-Before-Planning** — When asked for (`--research` or `workflow.research: true`; off by default since a well-specified phase needs none), a researcher answers the open questions that block building, each with a source, before the planner starts. Cursor, Cline, and Copilot all plan without research
3. **Plan Verification Loop** — A dedicated plan-checker agent verifies plans achieve phase goals before execution begins. Checked `2026-09-10`: gsd-core ships a plan-checker gate and Spec Kit ships cross-artifact analysis, so this is now a shared strength rather than a unique one; PAN's checker covers more dimensions (spec sufficiency and decision trace among them)
4. **Verification and UAT** — Goal-backward verification with a test-suite gate enforced in code (the engine runs the project's tests in any language, a failed gate lowers `passed` to `gaps_found`, and `phase complete` refuses an unfinished phase by default; re-checked `2026-10-19`), a UAT walkthrough on every runtime (`/pan:verify-phase N --uat` asks the user each acceptance test and records the answer through `pan-tools uat record`, which rebuilds the summary and the gaps), and — on Claude Code — the native `/pan-diagnose-issues` workflow that diagnoses each failed truth; fix plans come from `/pan:plan-phase --gaps`. Checked `2026-09-10`: gsd-core offers a manual UAT walkthrough; PAN's own arrived after that check (`pan-tools scaffold uat` writes only the file's frontmatter and empty sections, no tests; the walkthrough writes the tests from the phase's summaries and plans, and the engine records each result)
5. **6-Runtime Support** — Installs into Claude Code, OpenCode, Gemini CLI, Codex, Copilot CLI, and Pi (with oppi), and the harness checks each install and its discovery. Model-run behaviour is proven on Claude Code; on Pi and oppi it has run against a scripted model and, once each, a small local model; on Gemini CLI it is unproven (live checks need an API key, and Google replaced Gemini CLI with Antigravity CLI for unpaid and Google One accounts on `2026-06-18`). Checked `2026-09-10`: the IDE products in this matrix are each tied to one surface, but the spec-driven peers (gsd-core, Spec Kit, Superpowers) also install into many runtimes
6. **Zero Runtime Dependencies** — Only uses Node.js builtins (`fs`, `path`, `child_process`, `os`, `crypto`, `readline`, `module`, `http`, `https`, `vm`). No Python, no Electron, no npm install
7. **Atomic Git Commits** — The executor's protocol commits every substantive task on its own with a descriptive message; consecutive trivial tasks are coalesced into one. It is a rule the executor follows, not a git hook. Checked `2026-09-10`: among the products in this matrix only Aider commits automatically, per edit rather than per task
8. **Hybrid local execution with measured attribution** (3.45) — `/pan:local` splits one task between two models: the host model (Claude on Claude Code) writes the spec, reviews the diff, re-runs the tests and commits; a model on the user's own hardware writes the code through five confined tools with no shell. Every run is recorded and each commit's `PAN-Delegated` line counts the lines that came verbatim from the local model. Aider, Continue.dev and Cline run local models, but as the whole agent rather than as a confined typist under a reviewing model; we know of no product in this matrix that records which model wrote which committed lines, but this row has not yet been re-checked against their latest releases

---

## Where PAN Wizard Matches

PAN is competitive but not uniquely differentiated:

- **Multi-Agent Orchestration** — PAN has specialized agents with wave-based parallel execution. Cursor and Cline ship sub-agents (checked `2026-09-10`), and Claude Code, Codex and Copilot CLI now run agents in isolated worktrees natively (checked `2026-09-21`). Parallel agents are no longer a differentiator; PAN's difference is the planning state and verification around them
- **Session Persistence** — state.md + pause/resume. Cursor has Notepad and Devin has cloud state; Codex keeps its own cross-session memories and Copilot CLI imports session memory (checked `2026-09-21`)
- **Model Profiles** — PAN's quality/balanced/budget profiles with provider-agnostic tier routing, per-agent overrides and cost estimation. Per-phase tiers apply only to a manual `pan-tools resolve-model --metadata`, and complexity-based adjustment (off unless `routing.strategy` is `complexity`) changes a workflow's model only on a `/pan:exec-phase --gaps-only` retry under `balanced` or `budget`, where it cancels the escalation. Cursor offers model selection per request

---

## Where PAN Wizard Intentionally Doesn't Compete

These are out of scope by design — they belong to the host tool layer:

- **Autocomplete/Tab Completion** — Use Cursor, Copilot, or your IDE's native autocomplete. PAN orchestrates work, not keystrokes
- **Codebase Indexing** — PAN has `map-codebase` for analysis, but real-time semantic indexing is the domain of Cursor and Devin Desktop (ex-Windsurf)
- **Browser Testing** — Cline's Puppeteer integration is purpose-built for this. PAN focuses on code verification; its opt-in browser evidence before UAT relies on a browser MCP server you register
- **IDE-level UX** — Inline editing, hover suggestions, and visual diff review are IDE features. PAN works through CLI commands

---

## When to Use What

| Scenario | Best Tool | Why |
|----------|-----------|-----|
| Building a feature from scratch (multi-phase) | **PAN Wizard** | Structured planning, research, execution, verification across sessions |
| Quick inline code edit | **Cursor** or **Copilot** | Tab completion and Cmd+K are faster for small changes |
| Exploring/understanding code | **Claude Code** or **Cursor** | Direct chat with codebase context |
| One-off bug fix | **PAN `/pan:quick`** or **Aider** | Quick mode for PAN, or Aider's direct terminal editing |
| Frontend visual debugging | **Cline** | Browser use for visual inspection |
| Delegating autonomous tasks | **Devin** | Cloud sandbox for fire-and-forget delegation |
| CI/CD automation | **Devin** or **Cursor cloud agents** | Background and cloud agents (Continue.dev's CI agents are unmaintained since mid-2026) |
| Cost-conscious development | **PAN (budget profile + per-agent overrides)** + **Aider** | PAN's model profiles with per-agent overrides + Aider's BYOK transparency |

---

## The Layering Insight

The most effective workflow in 2026 isn't picking one tool — it's layering them. PAN Wizard is designed for this:

```text
Your IDE (Cursor, VS Code, etc.)     ← autocomplete, inline edits
  └── Your AI Agent (Claude Code)    ← autonomous coding, chat
        └── PAN Wizard               ← orchestration, planning, verification
```

PAN handles the macro-level workflow (what to build, in what order, with what verification). Your AI agent handles the micro-level coding. Your IDE handles the keystroke-level editing. Each layer does what it's best at.

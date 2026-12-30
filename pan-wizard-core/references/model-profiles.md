# Model Profiles & Routing

Model profiles control which model tier each PAN agent uses. The routing system maps abstract tiers to provider-specific models, allowing PAN to work across Anthropic, OpenAI, and Google providers.

---

## Tier System

PAN uses three abstract tiers instead of hardcoded model names:

| Tier | Purpose | Anthropic | OpenAI | Google |
|------|---------|-----------|--------|--------|
| `reasoning` | Architecture, planning, complex decisions | inherit (your session's top-tier model) | inherit | inherit |
| `mid` | Execution, research, verification | Sonnet | gpt-6.2-sol | gemini-3.8-flash |
| `fast` | Read-only extraction, budget tasks | Haiku | gpt-6-luna | gemini-3.5-flash-lite |

**Why `inherit` for reasoning?** Host runtimes map "opus" to a specific model version. PAN returns `inherit` for reasoning-tier agents, so they use whatever top-tier model the user has configured. This avoids version conflicts and silent fallbacks.

### Legacy Aliases

For backward compatibility, legacy Anthropic model names still work:

| Legacy Name | Maps To | Tier |
|-------------|---------|------|
| `opus` | `reasoning` | Top-tier |
| `sonnet` | `mid` | Mid-tier |
| `haiku` | `fast` | Budget |

---

## Choosing a Reasoning-Tier Model (Claude)

PAN never selects your host model — it recommends a *class*. Because the `reasoning` tier is `inherit`, whichever top-tier model you configure in your runtime (Claude Code, etc.) runs the reasoning-tier agents. Under `quality` that is *every* agent; under `balanced` (the default) it is the planning, design, orchestration and final-review agents (planner, designer, conductor, reviewer, hardener, meta-reviewer), and the rest run on `mid`. Agents that pin a model in their own frontmatter are the exception — `grep -l '^model: opus' agents/*.md` lists those, and the pin wins on Claude Code where a spawn passes no model. `mid` and `fast` map to Sonnet/Haiku on Anthropic.

The IDs below are *examples* of what you can configure in each class — not an exhaustive or only-valid list. A newer release in the same class behaves the same way here.

At install time PAN also runs a **best-effort, advisory** capability check on the model ID you have configured (`detectModelCapabilities` in `bin/install-lib.cjs`). It recognizes the current Claude generations by name, and its forward threshold per family is the last reduced-capability release it records rather than the newest release it lists: any Claude ID newer than that boundary — a new major, or a later point release inside a major it already lists — inherits that family's modern profile instead of reporting no capabilities at all. "That family's profile" is the point: a newer Haiku inherits the newest Haiku profile the table records (1M context and thinking, at the fast tier), not Opus's. An ID resolves either by matching an explicit branch in the table or — for Claude names — by carrying a family plus a readable release number strictly newer than that family's last reduced-capability release; anything that resolves neither way reads as `tier: 'unknown'` with every capability flag false. It is a name-matching heuristic, not a live probe of the model, so it can still be imprecise about something released after this table — read it as a hint, not a contract. Either way it decides one thing only: whether the installer prints a capability *warning*. No routing, mode-selection, or feature gate in PAN reads it, so a wrong guess costs you a misleading install-time line and nothing else.

| Class | Example model IDs | Role in PAN | Context | Relative cost | Notes |
|-------|-------------------|-------------|---------|---------------|-------|
| Fable / Mythos | `claude-fable-5` | **Recommended flagship** — deepest long-horizon reasoning; best for the bot army's Mission Control + planning | 1M | ~2× Opus | Runs input safety classifiers (see caveat below); requires 30-day data retention |
| Opus | `claude-opus-5-5`, `claude-opus-5`, `claude-opus-4-8` | **Cost-conscious pick** — same 1M context + thinking, about half the cost, no cyber classifier | 1M | 1× | The safe pick when you want Opus behavior without Fable's refusal surface |

**Why the Fable class is the recommended flagship.** It is Anthropic's deepest class for demanding, long-horizon agentic work — exactly what PAN's hierarchical bot army (Mission Control → squads → workers) asks of its reasoning tier. Select the current release in that class in your host runtime and `inherit` routes the reasoning-tier agents to it automatically.

**Fable caveat — the cyber-classifier refusal, and how PAN handles it.** Fable-class models run input safety classifiers targeting cybersecurity and biology content, and benign *defensive* security tooling can trigger false positives — a successful response with `stop_reason: "refusal"` and `stop_details.category: "cyber"`. In PAN this hits every security path: `/pan:review-deep`, `exec-phase --deep-review`, **and the `focus-auto`/army `security` category** (which was observed refusing in a real project). Two mitigations, in order of reliability:

1. **Opus pin (the durable fix).** PAN's security-review agents carry `model: opus` in their frontmatter — `grep -l '^model: opus' agents/*.md` lists the current set — so on **Claude Code** they run on the default Opus model regardless of your session model and never reach Fable's classifier. The `focus-auto` security category routes its vulnerability *assessment* through the Opus-pinned `pan-hardener` for the same reason. This pin is **Claude-Code-only** — it is stripped from the Gemini/OpenCode/Codex/Copilot/Pi outputs by the installer, so on the other runtimes run security campaigns on a non-Fable model.
2. **Defensive framing.** Those agents and the `focus-auto` security prose are written as *authorized, defensive review* (no exploit-path narration), which lowers the trigger rate but cannot eliminate it — a security scanner must name injection, auth bypass, and RCE by definition. Framing is the backstop; the Opus pin is the fix.

**Fable data-retention requirement.** Fable is not available under zero data retention; an org whose retention is below 30 days gets a hard `400` on every request. If Fable 400s on every call with an otherwise-valid request, check the org's retention setting before debugging anything else.

**Prompting note for Fable.** Fable-class models prefer *less-prescriptive* prompts than earlier generations and run longer per turn. PAN's autonomous-loop guidance (anti-overplanning, grounded progress claims, act-when-you-have-enough) already aligns with this; avoid piling on `CRITICAL: YOU MUST` scaffolding, which can reduce Fable's output quality.

---

## Profile Definitions

Since the 2026-11-13 rebalance, `quality` routes every agent to the `reasoning` tier, `balanced` keeps planning, design, orchestration and final review on `reasoning` and runs every other agent on `mid`, and `budget` steps every agent to `mid`/`fast` (per the last column). The table below shows the core agents; `core.cjs` `MODEL_PROFILES` is the source of truth and covers the full agent roster.

| Agent | `quality` | `balanced` | `budget` |
|-------|-----------|------------|----------|
| pan-planner | reasoning | reasoning | mid |
| pan-roadmapper | reasoning | mid | mid |
| pan-executor | reasoning | mid | mid |
| pan-phase-researcher | reasoning | mid | fast |
| pan-project-researcher | reasoning | mid | fast |
| pan-debugger | reasoning | mid | mid |
| pan-document_code | reasoning | mid | fast |
| pan-verifier | reasoning | mid | fast |
| pan-plan-checker | reasoning | mid | fast |
| pan-integration-checker | reasoning | mid | fast |
| pan-reviewer | reasoning | reasoning | fast |

### Profile Philosophy

`balanced` follows the shape published middle profiles share: plan on the top model, execute on the mid tier (Claude Code's `opusplan` alias, an orchestrator with mid-tier subagents). `quality` buys the top model everywhere; `budget` cuts further.

**quality** — Maximum reasoning power
- Reasoning tier for ALL agents. Use when quota is available, critical architecture work, or maximum quality is desired.

**balanced** (default) — Reasoning where it decides, mid where it executes
- Reasoning tier for pan-planner, pan-designer, pan-conductor and the final review layer (pan-reviewer, pan-hardener, pan-meta-reviewer); mid tier for every other agent (execution, research, debugging, the routine checkers, the utility agents). No balanced agent runs on `fast`. A fix round after a failed verification resolves the executor with `--attempt 2`, which climbs it from mid back to reasoning. Switch to `quality` for every agent on your session model, or to `budget` to cut token spend further.

**budget** — Minimal token spend
- Mid for anything that writes code, fast for research and verification (see the `budget` column) — the only profile that puts agents on `fast`. Use for high-volume work or less critical phases.

### Cost Multipliers

Relative cost per tier (fast = 1× baseline):

| Tier | Multiplier |
|------|------------|
| reasoning | 15× |
| mid | 3× |
| fast | 1× |

Run `pan-tools estimate-cost` to compare the profiles before switching; `/pan:settings --profile <profile>` shows the same estimate once it has switched.

---

## Routing Pipeline

Model resolution follows this priority chain:

```
1. Per-agent override (model_overrides in config.json)     ← highest priority; used as-is
2. Per-phase override (<!-- model_tier: X --> in roadmap)   ← used as-is
3. Profile lookup (MODEL_PROFILES[agent][profile])          ← the base tier
4. Complexity routing (if strategy = "complexity")          ← moves that tier ±1
5. Capability hints (context_estimate / needs_thinking / cache_warm)
6. Failure escalation (attempt > 1, capped by routing.max_escalations)
7. Provider resolution (tier → model id)
```

### Provider Detection

PAN auto-detects the LLM provider to map tiers to the right model names:

1. **Explicit config** — `routing.provider` in config.json (if not `"auto"`)
2. **Environment variable** — `PAN_PROVIDER` env var
3. **OpenCode's configured model** — on an OpenCode install, the provider prefix (anthropic, openai or google) of `model` in `opencode.json` or `.opencode/opencode.json`
4. **Runtime directory** — `.claude/` → Anthropic, `.codex/` → OpenAI, `.gemini/` → Google, `.opencode/` → OpenAI, `.github/` → default (first match wins)
5. **Fallback** — Default provider map (Anthropic-style names)

On **Pi and oppi** none of this applies: every tier resolves to `inherit`, the model the session runs on, because Pi runs whatever provider you logged in to. To give an agent another model there, name it as `provider/model` in `model_overrides`.

---

## Routing Strategies

Set in `.planning/config.json` under the `routing` section:

### Static (default)

```json
{
  "routing": {
    "strategy": "static"
  }
}
```

Every agent gets the tier its profile assigns, with no complexity scoring; only capability hints and failure escalation (steps 5–6 above) can still move it, when the caller passes them. Predictable and simple.

### Complexity

```json
{
  "routing": {
    "strategy": "complexity",
    "complexity_thresholds": {
      "downgrade_max": 2,
      "upgrade_min": 6
    }
  }
}
```

Adjusts tiers up or down based on task metadata:

| Factor | Score 0 | Score 1 | Score 2 | Score 3 |
|--------|---------|---------|---------|---------|
| fileCount | ≤5 | 6–15 | >15 | — |
| waveCount | ≤1 | 2–3 | >3 | — |
| requirementCount | ≤2 | 3–5 | >5 | — |
| isArchitectural | false | — | — | true |

- Score ≤ `downgrade_max` (default 2): tier steps down one level (e.g., mid → fast)
- Score ≥ `upgrade_min` (default 6): tier steps up one level (e.g., mid → reasoning)
- Otherwise: tier stays as assigned by profile

---

## Per-Agent Overrides

Override specific agents without changing the entire profile:

```json
{
  "model_profile": "balanced",
  "model_overrides": {
    "pan-executor": "opus",
    "pan-planner": "haiku"
  }
}
```

Overrides accept tier names (`reasoning`, `mid`, `fast`) or legacy names (`opus`, `sonnet`, `haiku`). They take highest priority — above per-phase overrides, complexity routing, and profile lookup.

---

## Per-Phase Overrides

Override the model tier for all agents within a specific roadmap phase by adding an HTML comment to the phase section:

```markdown
## Phase 3: Quick UI polish
**Goal:** Style cleanup
<!-- model_tier: fast -->
```

When an orchestrator passes `phaseNum` in task metadata, the routing pipeline checks the roadmap phase for a `model_tier` comment. This lets you use a cheaper tier for simple phases without changing the global profile.

Valid values: `reasoning`, `mid`, `fast`, `opus`, `sonnet`, `haiku`.

---

## Configuration Reference

Full routing config in `.planning/config.json`:

```json
{
  "model_profile": "balanced",
  "model_overrides": {
    "pan-executor": "opus"
  },
  "routing": {
    "strategy": "static",
    "provider": "auto",
    "cascade_quality_gate": true,
    "complexity_thresholds": {
      "downgrade_max": 2,
      "upgrade_min": 6
    }
  }
}
```

| Field | Values | Default | Description |
|-------|--------|---------|-------------|
| `model_profile` | `quality`, `balanced`, `budget` | `balanced` | Base tier assignment for all agents |
| `model_overrides` | `{ agent: tier }` | `{}` | Per-agent tier override |
| `routing.strategy` | `static`, `complexity` | `static` | How tiers are adjusted at runtime |
| `routing.provider` | `auto`, `anthropic`, `openai`, `google` | `auto` | LLM provider for tier→model mapping |
| `routing.cascade_quality_gate` | `true`, `false` | `true` | Reserved for future cascade routing |
| `routing.complexity_thresholds.downgrade_max` | number | `2` | Max complexity score to downgrade tier |
| `routing.complexity_thresholds.upgrade_min` | number | `6` | Min complexity score to upgrade tier |
| `routing.max_escalations` | integer | `1` | How many tiers a retry may climb (failure escalation) |

---

## Switching Profiles

Runtime: `/pan:settings --profile <profile>`

### Downgrade Confirmation

| Direction | Example | Behavior |
|-----------|---------|----------|
| Downgrade | quality → balanced | Confirmation required |
| Downgrade | balanced → budget | Confirmation required |
| Upgrade | budget → balanced | Proceeds silently |
| Same | balanced → balanced | Proceeds silently |

**Tier Order:** `quality` (3) > `balanced` (2) > `budget` (1)

---

## Design Rationale

`quality` puts every agent on the `reasoning` tier; the notes below explain where `balanced` and `budget` step agents down.

**Why reasoning for pan-planner, pan-designer and pan-conductor (under quality and balanced)?**
Planning, design and orchestration involve architecture decisions, goal decomposition, and task design — where model quality has the highest impact.

**Why reasoning for the final review layer under balanced?**
pan-reviewer, pan-hardener and pan-meta-reviewer are the last check before work lands; they stay on the top model (and pin `model: opus` in their frontmatter).

**Why mid for pan-executor under balanced and budget?**
Executors follow explicit PLAN.md instructions. The plan already contains the reasoning; execution is implementation, so the mid tier carries it. A fix round after a failed verification escalates the executor back to reasoning.

**Why fast for verifiers under budget?**
Verification ideally uses goal-backward reasoning, but under `budget` the check degrades gracefully to fast pattern-matching to save tokens.

**Why fast for pan-document_code under budget?**
Read-only exploration and pattern extraction. No reasoning required, just structured output from file contents.

**Why fast for pan-reviewer under budget?**
Code review is pattern-matching against known conventions and security rules. Fast handles checklist-style verification efficiently when budget is engaged.

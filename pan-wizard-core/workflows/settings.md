<purpose>
Interactive configuration of PAN workflow agents (research, plan_check, verifier) and model profile selection via multi-question prompt. Updates .planning/config.json with user preferences. Optionally saves settings as global defaults (~/.pan-wizard/defaults.json) for future projects.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<process>

<step name="ensure_and_load_config">
Ensure config exists and load current state:

```bash
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs config-ensure-section
INIT=$(node ~/.claude/pan-wizard-core/bin/pan-tools.cjs state load)
```

Creates `.planning/config.json` with defaults if missing and loads current config values.
</step>

<step name="read_current">
```bash
cat .planning/config.json
```

Parse current values (when a key is absent, use PAN's default: `false` for research and nyquist_validation; `true` for plan_check and verifier):
- `workflow.research` — spawn researcher during plan-phase (off by default: research is opt-in, and when on it answers at most 5 open questions per phase)
- `workflow.plan_check` — spawn plan checker during plan-phase
- `workflow.verifier` — spawn verifier during execute-phase
- `workflow.nyquist_validation` — validation architecture research during plan-phase
- `model_profile` — how much ceremony and which model each agent uses (default: `balanced`; `quality` keeps the full ceremony everywhere)
- `routing.strategy` — not asked here (default: `static`). The `complexity` strategy reaches no workflow, so offering it would be a choice that changes nothing; `config-set routing.strategy complexity` still sets it for `resolve-model --metadata` callers.
- `instructions.routing` — how PAN's AGENTS.md section steers plain requests to PAN commands (default: `off`, no table; `advisory`, a table naming the PAN command for common requests; `exclusive`, PAN-only)
- `cost.phase_budget_usd` — spend per phase PAN warns about, in API-equivalent dollars (default: `auto`, the p90 of the project's own earlier phases once five have spend, off before that; a number sets it; `0` = off). It never stops a run
- `branching_strategy` — branching approach (default: `"none"`; a top-level key — a nested `git.branching_strategy` is ignored when the top-level key exists, as it does in every config `config-ensure-section` creates — write the top-level key)
</step>

<step name="present_settings">
Use AskUserQuestion with current values pre-selected:

```
AskUserQuestion([
  {
    question: "Which model profile for agents?",
    header: "Model",
    multiSelect: false,
    options: [
      { label: "Balanced (Recommended)", description: "right-sized: a small, well-specified phase or quick task skips research and the planner/checker loop; planning and final review on the reasoning tier, execution, research and checkers on the mid tier; one plan revision" },
      { label: "Quality", description: "the full ceremony on every piece of work, every agent on the reasoning tier (the behaviour before right-sizing; costs several times more)" },
      { label: "Budget", description: "right-sized like balanced, plus mid tier for writing and fast tier for research/verification (lowest cost)" }
    ]
  },
  {
    question: "Spawn Plan Researcher? (off by default; answers up to 5 open questions before planning)",
    header: "Research",
    multiSelect: false,
    options: [
      { label: "No (default)", description: "Plan directly from requirements; /pan:plan-phase N --research researches one phase" },
      { label: "Yes", description: "Before each phase, answer up to 5 open questions that block building, each with a source" }
    ]
  },
  {
    question: "Spawn Plan Checker? (verifies plans before execution)",
    header: "Plan Check",
    multiSelect: false,
    options: [
      { label: "Yes", description: "Verify plans meet phase goals" },
      { label: "No", description: "Skip plan verification" }
    ]
  },
  {
    question: "Spawn Execution Verifier? (verifies phase completion)",
    header: "Verifier",
    multiSelect: false,
    options: [
      { label: "Yes", description: "Verify must-haves after execution" },
      { label: "No", description: "Skip post-execution verification" }
    ]
  }
])
```

Then the next batch (the host takes at most four questions per call):

```
AskUserQuestion([
  {
    question: "Auto-advance pipeline? (discuss → plan → execute automatically)",
    header: "Auto",
    multiSelect: false,
    options: [
      { label: "No (Recommended)", description: "Manual /clear + paste between stages" },
      { label: "Yes", description: "Chain stages via Task() subagents (same isolation)" }
    ]
  },
  {
    question: "Enable Nyquist Validation? (researches test coverage during planning)",
    header: "Nyquist",
    multiSelect: false,
    options: [
      { label: "Yes", description: "Research automated test coverage during plan-phase. Adds validation requirements to plans. Blocks approval if tasks lack automated verify." },
      { label: "No (default)", description: "Skip validation research. Good for rapid prototyping or no-test phases." }
    ]
  },
  {
    question: "Git branching strategy?",
    header: "Branching",
    multiSelect: false,
    options: [
      { label: "None (Recommended)", description: "Commit directly to current branch" },
      { label: "Per Phase", description: "Create branch for each phase (pan/phase-{N}-{name})" },
      { label: "Per Milestone", description: "Create branch for entire milestone (pan/{version}-{name})" }
    ]
  },
  {
    question: "Warn when a phase's spend passes how much? (API-equivalent dollars; warns only, never stops)",
    header: "Phase budget",
    multiSelect: false,
    options: [
      { label: "Automatic (Recommended)", description: "Set from this project's own phases (their p90) once five have spend; no warning before that" },
      { label: "$20 per phase", description: "Warn at $16 (80%) and again once a phase passes $20" },
      { label: "$50 per phase", description: "For larger phases or the quality profile" },
      { label: "Off", description: "No spend warnings; /pan:cost still reports spend" }
    ]
  }
])
```

A dollar amount typed under Other is used as given.

Then one more question:

```
AskUserQuestion([
  {
    question: "How strongly should this project's AGENTS.md steer plain requests to PAN commands?",
    header: "Routing",
    multiSelect: false,
    options: [
      { label: "Off (Recommended)", description: "No table; the section only says the project uses PAN, and plain requests are handled the tool's own way" },
      { label: "Advisory", description: "A short table maps requests (fix a bug, small change, plan, build, check) to PAN commands, so even a small fix goes through PAN" },
      { label: "Exclusive", description: "The table, plus: this project does that work only through PAN; with hooks.guard enforce, a source edit outside any PAN task is refused" }
    ]
  }
])
```
</step>

<step name="update_config">
Write each answer with `config-set`, which keeps every other key in the `workflow` and `routing` objects:

```bash
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs config-set model_profile <balanced|quality|budget>
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs config-set workflow.research <true|false>
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs config-set workflow.plan_check <true|false>
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs config-set workflow.verifier <true|false>
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs config-set workflow.auto_advance <true|false>
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs config-set workflow.nyquist_validation <true|false>
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs config-set branching_strategy <none|phase|milestone>
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs config-set cost.phase_budget_usd <auto|20|50|0|amount>
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs config-set instructions.routing <advisory|exclusive|off>
```

When the routing answer changed, rewrite PAN's section of AGENTS.md to match (a section the project edited is kept and reported):

```bash
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs memory rebuild --apply --only agents-md
```

When the answer is Exclusive, tell the user once that the host tools also keep memory of their own, which PAN does not edit: Claude Code's auto memory can be turned off for this project with `"autoMemoryEnabled": false` in `.claude/settings.json`, and Copilot's with `/memory off`. Leave both to the user.
</step>

<step name="save_as_defaults">
Ask whether to save these settings as global defaults for future projects:

```
AskUserQuestion([
  {
    question: "Save these as default settings for all new projects?",
    header: "Defaults",
    multiSelect: false,
    options: [
      { label: "Yes", description: "New projects start with these settings (saved to ~/.pan-wizard/defaults.json)" },
      { label: "No", description: "Only apply to this project" }
    ]
  }
])
```

If "Yes": write the same config object (minus project-specific fields like `brave_search`) to `~/.pan-wizard/defaults.json`:

```bash
mkdir -p ~/.pan-wizard
```

Write `~/.pan-wizard/defaults.json` with:
```json
{
  "mode": <current>,
  "depth": <current>,
  "model_profile": <current>,
  "commit_docs": <current>,
  "parallelization": <current>,
  "branching_strategy": <current>,
  "workflow": {
    "research": <current>,
    "plan_check": <current>,
    "verifier": <current>,
    "auto_advance": <current>,
    "nyquist_validation": <current>
  },
  "routing": { "strategy": <current> }
}
```
</step>

<step name="confirm">
Display:

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 PAN ► SETTINGS UPDATED
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

| Setting              | Value |
|----------------------|-------|
| Model Profile        | {quality/balanced/budget} |
| Plan Researcher      | {On/Off} |
| Plan Checker         | {On/Off} |
| Execution Verifier   | {On/Off} |
| Auto-Advance         | {On/Off} |
| Nyquist Validation   | {On/Off} |
| Git Branching        | {None/Per Phase/Per Milestone} |
| Routing Strategy     | {Static/Complexity} |
| Phase Budget         | {Automatic/$N per phase (warn only)/Off} |
| Request Routing      | {Advisory/Exclusive/Off} |
| Local Coding Model   | {<model> (this computer / this project) / Off} |
| Saved as Defaults    | {Yes/No} |

These settings apply to future /pan:plan-phase and /pan:exec-phase runs.

Read the Local Coding Model row from `node ~/.claude/pan-wizard-core/bin/pan-tools.cjs delegate status` (`enabled`, `model`, and `source`: `machine` is this computer, `project` this project). This command does not change it.

Quick commands:
- /pan:local — use a coding model on this computer for PAN's code-writing (`/pan:local off` to stop)
- /pan:settings --profile <profile> — switch model profile
- /pan:plan-phase --research — research one phase (up to 5 open questions)
- /pan:plan-phase --skip-research — skip research
- /pan:plan-phase --skip-verify — skip plan check
```
</step>

</process>

<success_criteria>
- [ ] Current config read
- [ ] User presented with the settings above (model profile, workflow toggles, git branching, plain-request routing, phase budget)
- [ ] Config updated with model_profile, workflow, branching_strategy and routing
- [ ] User offered to save as global defaults (~/.pan-wizard/defaults.json)
- [ ] Changes confirmed to user
</success_criteria>

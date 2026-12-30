<trigger>
Use this workflow when:
- Starting a new session on an existing project
- User says "continue", "what's next", "where were we", "resume"
- Any planning operation when .planning/ already exists
- User returns after time away from project
</trigger>

<purpose>
Instantly restore full project context so "Where were we?" has an immediate, complete answer.
</purpose>

<required_reading>
@~/.claude/pan-wizard-core/references/continuation-format.md
</required_reading>

<process>

<step name="initialize">
Load all context in one call:

```bash
INIT=$(node ~/.claude/pan-wizard-core/bin/pan-tools.cjs init resume)
```

Parse JSON for: `state_exists`, `roadmap_exists`, `project_exists`, `planning_exists`, `has_interrupted_agent`, `interrupted_agent_id`, `commit_docs`, `open_work`.

**If `state_exists` is true:** Proceed to load_state
**If `state_exists` is false but `roadmap_exists` or `project_exists` is true:** Offer to reconstruct state.md
**If `planning_exists` is false:** This is a new project - route to /pan:new-project
</step>

<step name="load_state">

Read and parse state.md, then project.md:

```bash
cat .planning/state.md
cat .planning/project.md
```

**From state.md extract:**

- **Project Reference**: Core value and current focus
- **Current Position**: Phase X of Y, Plan A of B, Status
- **Progress**: Visual progress bar
- **Recent Decisions**: Key decisions affecting current work
- **Pending Todos**: Ideas captured during sessions
- **Blockers/Concerns**: Issues carried forward
- **Session Continuity**: Where we left off, any resume files

**From project.md extract:**

- **What This Is**: Current accurate description
- **Requirements**: Validated, Active, Out of Scope
- **Key Decisions**: Full decision log with outcomes
- **Constraints**: Hard limits on implementation

</step>

<step name="check_incomplete_work">
Read the incomplete work from `open_work` in the init JSON. It is the same list the guard uses to decide whether PAN work is in flight, so resume and the guard never disagree:

- `pauses`: questions a session asked a person and never got answered (`id`, `kind`, `question`, `expects`). Show each and offer to answer it, with the answers its `expects` suggests, and record a reply with `pan-tools pause answer <id> --value <answer>`, in the user's own words when they answer differently. When the user asked to resume something specific, do that: an open question never blocks their request; `next-action` returns `answer_pause` for the oldest one
- `continue_here`: `.continue-here` checkpoints inside phase directories
- `phase_plans`: phase plans with no summary (`current: true` for the phase state.md names). A plan with a step journal adds `resume_at` (the first task the journal cannot prove done), `completed_steps` (with their commits) and `unverified_steps` (recorded done, but the commit or file no longer checks out)
- `quick`: quick tasks with a plan and no summary. `source: focus` is a focus cycle (`kind`, `run_id`); `source: quick` is a `/pan:quick` task
- `debug`: open debug sessions
- `in_flight`: whether any of these counts as work in flight

Interrupted agents come from `has_interrupted_agent` and `interrupted_agent_id`.

**If .continue-here file exists:**

- This is a mid-plan resumption point
- Read the file for specific resumption context
- Flag: "Found mid-plan checkpoint"

**If PLAN without SUMMARY exists:**

- Execution was started but not completed
- Flag: "Found incomplete plan execution"
- If the entry has `resume_at`, say where it resumes: "tasks done: <completed_steps>, resumes at <resume_at>". An `unverified_steps` entry is redone, not skipped

**If an open focus cycle exists (`quick` entry with `source: focus`):**

- A focus run edited code and stopped before `focus close`
- Flag: "Found open focus cycle <dir>"
- With a `run_id`, the run continues with `/pan:focus-auto --continue`; otherwise end it with `pan-tools focus close --dir <dir> --status failed` after reverting or committing its edits

**If an open quick task exists (`source: quick`):**

- A `/pan:quick` task was planned and not finished
- Flag: "Found open quick task <dir>"

**If a debug session exists:**

- Flag: "Found open debug session <file>" — continue it with `/pan:debug`

**If interrupted agent found:**

- Subagent was spawned but session ended before completion
- Read agent-history.json for task details
- Flag: "Found interrupted agent"
  </step>

<step name="present_status">
Present complete project status to user:

```
╔══════════════════════════════════════════════════════════════╗
║  PROJECT STATUS                                               ║
╠══════════════════════════════════════════════════════════════╣
║  Building: [one-liner from project.md "What This Is"]         ║
║                                                               ║
║  Phase: [X] of [Y] - [Phase name]                            ║
║  Plan:  [A] of [B] - [Status]                                ║
║  Progress: [██████░░░░] XX%                                  ║
║                                                               ║
║  Last activity: [date] - [what happened]                     ║
╚══════════════════════════════════════════════════════════════╝

[If incomplete work found:]
⚠️  Incomplete work detected:
    - [.continue-here file, incomplete plan, open focus cycle, open quick task or debug session]

[If interrupted agent found:]
⚠️  Interrupted agent detected:
    Agent ID: [id]
    Task: [task description from agent-history.json]
    Interrupted: [timestamp]

    Resume with: Task tool (resume parameter with agent ID)

[If pending todos exist:]
📋 [N] pending todos — /pan:todo-check to review

[If blockers exist:]
⚠️  Carried concerns:
    - [blocker 1]
    - [blocker 2]

[If alignment is not ✓:]
⚠️  Brief alignment: [status] - [assessment]
```

</step>

<step name="determine_next_action">
An interrupted agent or a `.continue-here` checkpoint comes first (below). Otherwise ask the router:

```bash
NEXT=$(node ~/.claude/pan-wizard-core/bin/pan-tools.cjs next-action)
```

It returns `{action, phase, reason, command}`, read from roadmap.md and the phase directories by the same state machine the MCP `pan_next_action` tool uses, so progress, resume and transition never disagree about what comes next. `action` is one of `answer_pause`, `focus`, `plan`, `execute`, `verify`, `complete_phase`, `plan_gaps`, `audit_milestone`, `new_milestone`, `new_project` or `stop`, and `command` is the command that carries it out.

When `action` is `focus`, focus work comes first: a focus cycle is open or a focus run went stale. `reason` says which (`focus_cycle_in_progress`, `focus_cycle_open`, `focus_run_stale`), `detail` says what to do, `focus` names the run and the cycle, and `command` carries it out. Show it above the phase position, and offer its `command` before any phase route.

Offer its `command` as the primary option.

Based on project state, determine the most logical next action:

**If interrupted agent exists:**
→ Primary: Resume interrupted agent (Task tool with resume parameter)
→ Option: Start fresh (abandon agent work)

**If .continue-here file exists:**
→ Primary: Resume from checkpoint
→ Option: Start fresh on current plan

**If incomplete plan (PLAN without SUMMARY):**
→ Primary: Complete the incomplete plan (from `resume_at` when it has one: the executor gets `completed_steps` as its completed tasks)
→ Option: Abandon and move on

**If an open focus cycle:**
→ Primary: Continue its run (`/pan:focus-auto --continue`) when it has a `run_id`
→ Option: Close it as failed (`pan-tools focus close --dir <dir> --status failed`), so the next `focus open` is not refused

**If phase in progress, all plans complete:**
→ Primary: the router's `command` (verify the phase, or complete it once verified), then transition to the next phase
→ Option: Review completed work

**If phase ready to plan:**
→ Check if context.md exists for this phase:

- If context.md missing:
  → Primary: Discuss phase vision (how user imagines it working)
  → Secondary: Plan directly (skip context gathering)
- If context.md exists:
  → Primary: Plan the phase
  → Option: Review roadmap

**If phase ready to execute:**
→ Primary: Execute next plan
→ Option: Review the plan first
</step>

<step name="offer_options">
Present contextual options based on project state:

```
What would you like to do?

[Primary action based on state - e.g.:]
1. Resume interrupted agent [if interrupted agent found]
   OR
1. Execute phase (/pan:exec-phase {phase})
   OR
1. Discuss Phase 3 context (/pan:discuss-phase 3) [if context.md missing]
   OR
1. Plan Phase 3 (/pan:plan-phase 3) [if context.md exists or discuss option declined]

[Secondary options:]
2. Review current phase status
3. Check pending todos ([N] pending)
4. Review brief alignment
5. Something else
```

**Note:** When offering phase planning, check for context.md existence first:

```bash
ls .planning/phases/XX-name/*-context.md 2>/dev/null
```

If missing, suggest discuss-phase before plan. If exists, offer plan directly.

Wait for user selection.
</step>

<step name="route_to_workflow">
Based on user selection, route to appropriate workflow:

- **Execute plan** → Show command for user to run after clearing:
  ```
  ---

  ## ▶ Next Up

  **{phase}-{plan}: [Plan Name]** — [objective from plan.md]

  `/pan:exec-phase {phase}`

  <sub>`/clear` first → fresh context window</sub>

  ---
  ```
- **Plan phase** → Show command for user to run after clearing:
  ```
  ---

  ## ▶ Next Up

  **Phase [N]: [Name]** — [Goal from roadmap.md]

  `/pan:plan-phase [phase-number]`

  <sub>`/clear` first → fresh context window</sub>

  ---

  **Also available:**
  - `/pan:discuss-phase [N]` — gather context first
  - `/pan:plan-phase --research-only [N]` — investigate unknowns

  ---
  ```
- **Transition** → ./transition.md
- **Check todos** → Read .planning/todos/pending/, present summary
- **Review alignment** → Read project.md, compare to current state
- **Something else** → Ask what they need
</step>

<step name="update_session">
Before proceeding to routed workflow, update session continuity:

Update state.md:

```bash
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs state record-session \
  --stopped-at "Session resumed, proceeding to [action]" \
  --resume-file "[updated if applicable, else None]"
```

This ensures if session ends unexpectedly, next resume knows the state.
</step>

</process>

<reconstruction>
If state.md is missing but other artifacts exist:

"state.md missing. Reconstructing from artifacts..."

1. Read project.md → Extract "What This Is" and Core Value
2. Read roadmap.md → Determine phases, find current position
3. Scan \*-summary.md files → Extract decisions, concerns
4. Count pending todos in .planning/todos/pending/
5. Check for .continue-here files → Session continuity

Reconstruct state.md through the engine, never with the Write tool:

```bash
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs state init --core-value "<from project.md>" --focus "<current phase name>" --phase <current phase> --phase-name "<its name>" --total-phases <N> --activity "Reconstructed from artifacts"
```

Then add what the summaries and todos hold, one section at a time: `state section "Decisions" --append "- [Phase X]: ..."`, `state section "Blockers/Concerns" --append "..."`, `state section "Pending Todos" --set "<N> pending"`. Proceed normally.

This handles cases where:

- Project predates state.md introduction
- File was accidentally deleted
- Cloning repo without full .planning/ state
  </reconstruction>

<quick_resume>
If user says "continue" or "go":
- Load state silently
- Determine primary action
- Execute immediately without presenting options

"Continuing from [state]... [action]"
</quick_resume>

<success_criteria>
Resume is complete when:

- [ ] state.md loaded (or reconstructed)
- [ ] Incomplete work detected and flagged
- [ ] Clear status presented to user
- [ ] Contextual next actions offered
- [ ] User knows exactly where project stands
- [ ] Session continuity updated
      </success_criteria>

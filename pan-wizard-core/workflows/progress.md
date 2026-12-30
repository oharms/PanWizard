<purpose>
Check project progress, summarize recent work and what's ahead, then intelligently route to the next action — either executing an existing plan or creating the next one. Provides situational awareness before continuing work.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<process>

<step name="init_context">
**Load progress context (paths only):**

```bash
INIT=$(node ~/.claude/pan-wizard-core/bin/pan-tools.cjs init progress)
```

Extract from init JSON: `project_exists`, `roadmap_exists`, `state_exists`, `phases`, `current_phase`, `next_phase`, `milestone_version`, `completed_count`, `phase_count`, `paused_at`, `state_path`, `roadmap_path`, `project_path`, `config_path`.

If `project_exists` is false (no `.planning/project.md`):

```
No planning structure found.

Run /pan:new-project to start a new project.
```

Exit.

If missing state.md: suggest `/pan:new-project`.

**If `.planning/requirements.md` is missing but roadmap.md and project.md exist:**

This means a milestone was completed and archived (`/pan:milestone-done` deletes requirements.md and keeps roadmap.md with the milestone collapsed). Go to **Route F** (between milestones).

If missing both roadmap.md and project.md: suggest `/pan:new-project`.
</step>

<step name="load">
**Use structured extraction from pan-tools:**

Instead of reading full files, use targeted tools to get only the data needed for the report:
- `ROADMAP=$(node ~/.claude/pan-wizard-core/bin/pan-tools.cjs roadmap analyze)`
- `STATE=$(node ~/.claude/pan-wizard-core/bin/pan-tools.cjs state-snapshot)`

This minimizes orchestrator context usage.
</step>

<step name="analyze_roadmap">
**Get comprehensive roadmap analysis (replaces manual parsing):**

```bash
ROADMAP=$(node ~/.claude/pan-wizard-core/bin/pan-tools.cjs roadmap analyze)
```

This returns structured JSON with:
- All phases with disk status (complete/partial/planned/researched/discussed/empty/no_directory)
- Goal and dependencies per phase
- Plan and summary counts per phase
- Aggregated stats: total plans, summaries, progress percent
- Current and next phase identification

Use this instead of manually reading/parsing roadmap.md.
</step>

<step name="recent">
**Gather recent work context:**

- Find the 2-3 most recent summary.md files
- Use `summary-extract` for efficient parsing:
  ```bash
  node ~/.claude/pan-wizard-core/bin/pan-tools.cjs summary-extract <path> --fields one_liner
  ```
- This shows "what we've been working on"
  </step>

<step name="position">
**Parse current position from init context and roadmap analysis:**

- Use `current_phase` and `next_phase` from `$ROADMAP`
- Note `paused_at` if work was paused (from `$STATE`)
- Count pending todos: use `init todos` or `list-todos`
- Check for active debug sessions: `ls .planning/debug/*.md 2>/dev/null | grep -v resolved | wc -l`
  </step>

<step name="report">
**Generate progress bar from pan-tools, then present rich status report:**

```bash
# Get formatted progress bar
PROGRESS_BAR=$(node ~/.claude/pan-wizard-core/bin/pan-tools.cjs progress bar --raw)
```

Present:

```
# [Project Name]

**Progress:** {PROGRESS_BAR}
**Profile:** [quality/balanced/budget]

## Recent Work
- [Phase X, Plan Y]: [what was accomplished - 1 line from summary-extract]
- [Phase X, Plan Z]: [what was accomplished - 1 line from summary-extract]

## Current Position
Phase [N] of [total]: [phase-name]
Plan [M] of [phase-total]: [status]
CONTEXT: [✓ if has_context | - if not]

## Key Decisions Made
- [extract from $STATE.decisions[]: each entry's summary]

## Blockers/Concerns
- [extract from $STATE.blockers[]]

## Pending Todos
- [count] pending — /pan:todo-check to review

## Active Debug Sessions
- [count] active — /pan:debug to continue
(Only show this section if count > 0)

## What's Next
[Next phase/plan objective from roadmap analyze]
```

</step>

<step name="route">
**Ask the router first.** One verb decides the next step:

```bash
NEXT=$(node ~/.claude/pan-wizard-core/bin/pan-tools.cjs next-action)
```

It returns `{action, phase, reason, command}`, read from roadmap.md and the phase directories by the same state machine the MCP `pan_next_action` tool uses, so progress, resume and transition never disagree about what comes next. `action` is one of `answer_pause`, `focus`, `plan`, `execute`, `verify`, `complete_phase`, `plan_gaps`, `audit_milestone`, `new_milestone`, `new_project` or `stop`, and `command` is the command that carries it out.

When `action` is `answer_pause`, a question asked in an earlier session is still open: `pause` holds its `id`, `question` and `expects`. Show it above the routes and offer to answer it, with the answers `expects` suggests; record a reply with `command` (`pan-tools pause answer <id> --value <answer>`), in the user's own words when they answer differently. When the user asked for something else, do that: an open question never blocks their request.

When `action` is `focus`, focus work comes first: a focus cycle is open or a focus run went stale. `reason` says which (`focus_cycle_in_progress`, `focus_cycle_open`, `focus_run_stale`), `detail` says what to do, `focus` names the run and the cycle, and `command` carries it out. Show it above the phase position, and offer its `command` before any phase route.

Its `action` picks the route below: `execute` → **Route A**, `plan` → **Route B**, `plan_gaps` → **Route E**, `verify` → offer `/pan:verify-phase {phase}`, `complete_phase` → run `command`, then Step 3, `audit_milestone` → **Route D** (audit before `/pan:milestone-done`), `new_milestone` → **Route F**. The `action` is the router's, and it pairs each plan with its own summary; the plan lists in Step 1 come from `find-phase`. Use them to explain the route, not to pick a different one.

**Determine next action based on verified counts.**

**Step 1: Read the phase's plans, unfinished plans and UAT files**

List files in the current phase directory:

```bash
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs find-phase "{current phase}"
ls -1 .planning/phases/[current-phase-dir]/*-uat.md 2>/dev/null | wc -l
```

`plans` lists the phase's plans and `incomplete_plans` the ones with no summary of their own; never count summary files, since a summary with no plan (a research summary) finishes nothing. State: "This phase has {X} plans, {Z} without a summary."

**Step 1.5: Check for unaddressed UAT gaps**

Check for uat.md files with status "diagnosed" (has gaps needing fixes).

```bash
# Check for diagnosed UAT with gaps
grep -l "status: diagnosed" .planning/phases/[current-phase-dir]/*-uat.md 2>/dev/null
```

Track:
- `uat_with_gaps`: uat.md files with status "diagnosed" (gaps need fixing)

**Step 2: What the route means** (route on the router's `action` above, never on this table; it explains the action to the user)

| Router `action` | What Step 1 shows | Route |
|-----------|---------|--------|
| `plan_gaps` | a UAT file with status `diagnosed`, or a verification with status `gaps_found` | **Route E** |
| `execute` | `incomplete_plans` not empty | **Route A** |
| `verify` | `incomplete_plans` empty, no verification yet | offer `/pan:verify-phase {phase}` |
| `complete_phase` | `incomplete_plans` empty and verified | run `command`, then Step 3 |
| `plan` | no plans yet | **Route B** |

---

**Route A: Unexecuted plan exists**

Take the first entry of `incomplete_plans` from Step 1.
Read its `<objective>` section.

```
---

## ▶ Next Up

**{phase}-{plan}: [Plan Name]** — [objective summary from plan.md]

`/pan:exec-phase {phase}`

<sub>`/clear` first → fresh context window</sub>

---
```

---

**Route B: Phase needs planning**

Check if `{phase_num}-context.md` exists in phase directory.

**If context.md exists:**

```
---

## ▶ Next Up

**Phase {N}: {Name}** — {Goal from roadmap.md}
<sub>✓ Context gathered, ready to plan</sub>

`/pan:plan-phase {phase-number}`

<sub>`/clear` first → fresh context window</sub>

---
```

**If context.md does NOT exist:**

```
---

## ▶ Next Up

**Phase {N}: {Name}** — {Goal from roadmap.md}

`/pan:discuss-phase {phase}` — gather context and clarify approach

<sub>`/clear` first → fresh context window</sub>

---

**Also available:**
- `/pan:plan-phase {phase}` — skip discussion, plan directly
- `/pan:assumptions {phase}` — see Claude's assumptions

---
```

---

**Route E: UAT gaps need fix plans**

uat.md (diagnosed issues) or verification.md (`gaps_found`) has gaps; name the file that has them. User needs to plan fixes.

```
---

## ⚠ UAT Gaps Found

**{phase_num}-uat.md** has {N} gaps requiring fixes.

`/pan:plan-phase {phase} --gaps`

<sub>`/clear` first → fresh context window</sub>

---

**Also available:**
- `/pan:exec-phase {phase}` — execute phase plans
- `/pan:verify-phase {phase}` — re-run goal-backward verification

---
```

---

**Step 3: Check milestone status (only when phase complete)**

Read roadmap.md and identify:
1. Current phase number
2. All phase numbers in the current milestone section

Count total phases and identify the highest phase number.

State: "Current phase is {X}. Milestone has {N} phases (highest: {Y})."

**Route based on milestone status:**

| Condition | Meaning | Action |
|-----------|---------|--------|
| current phase < highest phase | More phases remain | Go to **Route C** |
| current phase = highest phase | Milestone complete | Go to **Route D** |

---

**Route C: Phase complete, more phases remain**

Take the next phase's name and goal from `$ROADMAP` (`roadmap analyze` lists every phase's `name` and `goal`).

```
---

## ✓ Phase {Z} Complete

## ▶ Next Up

**Phase {Z+1}: {Name}** — {Goal from roadmap.md}

`/pan:discuss-phase {Z+1}` — gather context and clarify approach

<sub>`/clear` first → fresh context window</sub>

---

**Also available:**
- `/pan:plan-phase {Z+1}` — skip discussion, plan directly
- `/pan:verify-phase {Z} --uat` — user acceptance test before continuing

---
```

---

**Route D: Milestone complete**

```
---

## 🎉 Milestone Complete

All {N} phases finished!

## ▶ Next Up

**Audit, then complete the milestone** — archive and prepare for next

`/pan:milestone-audit`, then `/pan:milestone-done`

<sub>`/clear` first → fresh context window</sub>

---

**Also available:**
- `/pan:verify-phase {phase} --uat` — user acceptance test before completing milestone

---
```

---

**Route F: Between milestones (requirements.md missing, roadmap.md and project.md exist)**

A milestone was completed and archived. Ready to start the next milestone cycle.

Read milestones.md to find the last completed milestone version.

```
---

## ✓ Milestone v{X.Y} Complete

Ready to plan the next milestone.

## ▶ Next Up

**Start Next Milestone** — questioning → research → requirements → roadmap

`/pan:milestone-new`

<sub>`/clear` first → fresh context window</sub>

---
```

</step>

<step name="edge_cases">
**Handle edge cases:**

- Phase complete but next phase not planned → offer `/pan:plan-phase [next]`
- All work complete → offer milestone completion
- Blockers present → highlight before offering to continue
- Handoff file exists → mention it, offer `/pan:resume`
  </step>

</process>

<success_criteria>

- [ ] Rich context provided (recent work, decisions, issues)
- [ ] Current position clear with visual progress
- [ ] What's next clearly explained
- [ ] Smart routing: /pan:exec-phase if plans exist, /pan:plan-phase if not
- [ ] User confirms before any action
- [ ] Seamless handoff to appropriate pan command
      </success_criteria>

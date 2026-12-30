---
name: pan:plan-phase
group: Phase Lifecycle
description: Create detailed phase plan (plan.md) with verification loop
route: plan the next phase
argument-hint: "[phase] [--auto] [--research] [--skip-research] [--gaps] [--skip-verify] [--prd <file>] [--research-only] [--quality]"
agent: pan-planner
allowed-tools:
  - Read
  - Write
  - Bash
  - Glob
  - Grep
  - Task
  - AskUserQuestion
  - WebFetch
  - mcp__context7__*
---
<routes>
These flags select another mode of this command. Each was a separate command, and its old name still runs this one as an alias. When one is present, follow the named workflow instead of the steps below, with the rest of the arguments as its `$ARGUMENTS`, and stop when it ends.

- `--research-only <phase>` — research the phase without planning it (or re-research a planned one): @~/.claude/pan-wizard-core/workflows/research-phase.md, with the phase as its argument (formerly `research-phase`)
</routes>

<objective>
Create executable phase prompts (plan.md files) for a roadmap phase with verification, and research only when asked for.

**Default flow:** Plan → Verify → Done. Research is opt-in (`--research`, or `workflow.research: true`): it answers at most 5 open questions that block building, with one researcher, and never adds scope

**Design input (ADR-0042):** if `{phase}-design.md` exists (from `/pan:design-phase`, verified by `pan-design-checker`), it is an authoritative upstream input — `pan-planner` implements its approved architecture/decisions and `pan-plan-checker` verifies conformance (Design Conformance dimension). It is optional: a phase without a design.md plans exactly as before. The plan-phase workflow does not list it in the planner's or checker's `<files_to_read>`, so they use it only when they find it in the phase directory themselves.

**Orchestrator role:** Parse arguments, validate phase, answer open questions (only when research was asked for), spawn pan-planner, verify with pan-plan-checker, iterate until pass or max iterations, present results.
</objective>

<execution_context>
@~/.claude/pan-wizard-core/workflows/plan-phase.md
@~/.claude/pan-wizard-core/references/ui-brand.md
</execution_context>

<context>
Phase number: $ARGUMENTS (optional — auto-detects next unplanned phase if omitted)

**Flags:**
- `--research` — Research this phase (off by default): write at most 5 blocking questions, one researcher answers them, `pan-tools research check` verifies; re-researches even if research.md exists
- `--skip-research` — Skip research, go straight to planning
- `--gaps` — Gap closure mode (reads verification.md and a diagnosed uat.md, skips research)
- `--skip-verify` — Skip verification loop
- `--prd <file>` — Use a PRD/acceptance criteria file instead of discuss-phase. Parses requirements into context.md automatically. Skips discuss-phase entirely.
- `--auto` — Autonomous mode: sets `workflow.auto_advance` and asks nothing (with no context.md it plans from the project-level research, requirements and idea.md); after planning it runs `/pan:exec-phase N --auto --no-transition` and, once the phase completes, prints `Next: /pan:discuss-phase <next phase> --auto` and stops.

Normalize phase input in step 2 before any directory lookups.
</context>

<reflexion_loop>
During the plan-checker verification iteration:
1. Read the plan-checker's critique carefully
2. For each identified gap: verify it is a genuine gap by re-reading the relevant requirement
3. Do not blindly accept all critiques — some may be false positives from missing context
4. Revise the plan to address genuine gaps only
5. Bounded revisions: by default (sized ceremony) the workflow checks twice (plan → check → revise → check), and under the full ceremony (`quality`, `workflow.ceremony: full`, `--quality`) three times; after the last check the user chooses force proceed, guidance or abandon. A lean phase is planned and checked by the engine, with no planner or checker
This prevents over-revision while ensuring real gaps are closed.
</reflexion_loop>

<completion_contract>
Planning is complete when ALL conditions are met:
1. At least one plan.md file created in the phase directory
2. Plan-checker passed (or the revision limit reached, one by default and two under the full ceremony, with final approval), or the engine's plan check recorded for a lean phase
3. Each plan contains: objective, task breakdown with estimates, dependency ordering, and key file links
4. Research.md exists only when research was asked for (`--research` or `workflow.research: true`) and a question blocked building
5. User presented with results and next-step options

Planning FAILS if: phase not found in roadmap, or planner agent returns empty/malformed output after retries.
</completion_contract>

<common_mistakes>
Avoid these planning anti-patterns:
```
BAD:  Plan has 25 tasks for a single phase → too granular, executor loses context
GOOD: 2-3 tasks per plan, each with clear scope and testable outcome (more work means more plans)

BAD:  Task says "Implement the feature" with no file links or acceptance criteria
      → Executor guesses at scope, misses edge cases
GOOD: Task says "Add retry logic to api/client.ts:fetchData() — 3 retries with exponential backoff, tested by tests/client.test.ts"

BAD:  Plan-checker flags a gap → blindly add a task without re-reading the requirement
      → False positive becomes unnecessary work
GOOD: Re-read the requirement → confirm the gap is real → then add the task
```
</common_mistakes>

<routing_decision_tree>
Use this decision tree to select the correct path. Evaluate conditions top-to-bottom; take the FIRST match.

```
IF --gaps flag is set:
  → SKIP research (gap closure uses verification.md and uat.md instead)
  → READ verification.md, and uat.md when it is diagnosed, for the phase
  → PLAN with gap context
  → VERIFY (unless --skip-verify)

ELSE IF --prd <file> flag is set:
  → SKIP discuss-phase entirely
  → PARSE PRD file into context.md
  → RESEARCH only when asked for, as in the default path (step 3.5 writes context.md from the PRD, then continues to step 5)
  → PLAN from parsed requirements
  → VERIFY (unless --skip-verify)

ELSE IF --skip-research flag is set:
  → SKIP research
  → PLAN directly (must have roadmap context)
  → VERIFY (unless --skip-verify)

ELSE IF research.md already exists AND --research NOT set:
  → SKIP research (reuse existing)
  → PLAN using existing research.md
  → VERIFY (unless --skip-verify)

ELSE (default path):
  → RESEARCH only with --research or `workflow.research: true` (spawn pan-phase-researcher when a question blocks building); otherwise skip it
  → PLAN from the requirements, context.md and any research results
  → VERIFY (unless --skip-verify)
```

**Verification loop routing:**
```
IF --skip-verify:
  → Present plan, done

ELSE:
  → Spawn pan-plan-checker
  → IF checker PASSES: done
  → IF checker finds gaps before the last check: revise plan, re-check
  → IF checker finds gaps at the last check: stop revising; the user chooses force proceed (open issues recorded as deferred), guidance and retry, or abandon
  → One revision by default (two checks), two under the full ceremony (three checks)
```
</routing_decision_tree>

<process>
Execute the plan-phase workflow from @~/.claude/pan-wizard-core/workflows/plan-phase.md end-to-end.
Preserve all workflow gates (validation, research, planning, verification loop, routing).
</process>

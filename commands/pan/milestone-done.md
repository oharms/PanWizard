---
type: prompt
name: pan:milestone-done
group: Milestone
description: Archive completed milestone and prepare for next version
argument-hint: "<version> [--cleanup]"
allowed-tools:
  - Read
  - Write
  - Bash
  - AskUserQuestion
---
<routes>
These flags select another mode of this command. Each was a separate command, and its old name still runs this one as an alias. When one is present, follow the named workflow instead of the steps below, with the rest of the arguments as its `$ARGUMENTS`, and stop when it ends.

- `--cleanup` — archive the phase directories of completed milestones into `.planning/milestones/v{X.Y}-phases/`, with a dry-run summary first: @~/.claude/pan-wizard-core/workflows/milestone-cleanup.md (formerly `milestone-cleanup`)
</routes>

<objective>
Mark milestone {{version}} complete, archive to milestones/, and update roadmap.md and requirements.md.

Purpose: Create historical record of shipped version, archive milestone artifacts (roadmap + requirements), and prepare for next milestone.
Output: Milestone archived (roadmap + requirements), project.md evolved, git tagged.
</objective>

<execution_context>
**Load these files NOW (before proceeding):**

- @~/.claude/pan-wizard-core/templates/milestone-archive.md (archive template)

The full milestone-done workflow is inlined in <process> below — there is no separate workflow file.
  </execution_context>

<context>
**Project files:**
- `.planning/roadmap.md`
- `.planning/requirements.md`
- `.planning/state.md`
- `.planning/project.md`

**User input:**

- Version: $ARGUMENTS (e.g., "1.0", "1.1", "2.0"); `{{version}}` below stands for this value
  </context>

<process>

**Follow this workflow:**

0. **Check for audit:**

   - Look for `.planning/v{{version}}-milestone-audit.md`
   - If missing or stale: recommend `/pan:milestone-audit` first
   - If audit status is `gaps_found`: recommend `/pan:milestone-audit --gaps` first
   - If audit status is `tech_debt`: present the debt; proceed on the user's say-so (it becomes accepted debt), or recommend `/pan:milestone-audit --gaps` for a cleanup phase
   - If audit status is `passed`: proceed to step 1

   ```markdown
   ## Pre-flight Check

   {If no v{{version}}-milestone-audit.md:}
   ⚠ No milestone audit found. Run `/pan:milestone-audit` first to verify
   requirements coverage, cross-phase integration, and E2E flows.

   {If audit has gaps:}
   ⚠ Milestone audit found gaps. Run `/pan:milestone-audit --gaps` to create
   phases that close the gaps, or proceed anyway to accept as tech debt.

   {If audit passed:}
   ✓ Milestone audit passed. Proceeding with completion.
   ```

1. **Verify readiness:**

   - Check all phases in milestone have completed plans: `pan-tools roadmap analyze` gives each phase's `disk_status` (`complete` only when every plan has its own summary); never decide it by looking for summary files yourself
   - Present milestone scope and stats
   - Wait for confirmation

2. **Gather stats:**

   - Count phases, plans, tasks
   - Calculate git range, file changes, LOC
   - Extract timeline from git log
   - Present summary, confirm

3. **Extract accomplishments:**

   - Read all phase summary.md files in milestone range
   - Extract 4-6 key accomplishments
   - Present for approval

4. **Archive milestone:**

   - Create `.planning/milestones/v{{version}}-roadmap.md`
   - Extract full phase details from roadmap.md
   - Fill milestone-archive.md template
   - Add this milestone's entry to `.planning/milestones.md` from @~/.claude/pan-wizard-core/templates/milestone.md (create the file with that template's header if it does not exist)
   - Update roadmap.md to one-line summary with link

5. **Archive requirements:**

   - Create `.planning/milestones/v{{version}}-requirements.md`
   - Mark all v1 requirements as complete (checkboxes checked)
   - Note requirement outcomes (validated, adjusted, dropped)
   - Delete `.planning/requirements.md` (fresh one created for next milestone)

6. **Update project.md:**

   - Add "Current State" section with shipped version
   - Add "Next Milestone Goals" section
   - Archive previous content in `<details>` (if v1.1+)

7. **Commit and tag:**

   - Stage: milestones.md, project.md, roadmap.md, state.md, archive files, and the deleted requirements.md, and commit with `--force` (the user confirmed the milestone in step 1): `pan-tools commit` refuses any pending deletion, staged or not (`deleted_files_detected`), unless git pairs it with the archive as a rename
   - Commit: `chore: archive v{{version}} milestone`
   - Tag: `git tag -a v{{version}} -m "[milestone summary]"`
   - Ask about pushing tag

8. **Offer next steps:**
   - `/pan:milestone-new` — start next milestone (questioning → research → requirements → roadmap)

9. **Circular optimization — summarize what was learned this milestone:**

   ```bash
   node ~/.claude/pan-wizard-core/bin/pan-tools.cjs optimize trace end 2>/dev/null || true
   # trace end cleared the active-session pointer, so pool the recent sessions
   node ~/.claude/pan-wizard-core/bin/pan-tools.cjs optimize learn --sessions 5 2>/dev/null || true
   ```

   Present the optimization summary to the user and suggest `/pan:learn --optimize apply` to record its suggestions, each naming where a person should make the change.

</process>

<success_criteria>

- Milestone archived to `.planning/milestones/v{{version}}-roadmap.md`
- Requirements archived to `.planning/milestones/v{{version}}-requirements.md`
- `.planning/requirements.md` deleted (fresh for next milestone)
- roadmap.md collapsed to one-line entry
- project.md updated with current state
- Git tag v{{version}} created
- Commit successful
- User knows next steps (including need for fresh requirements)
  </success_criteria>

<critical_rules>

- **Verify completion:** every phase's `disk_status` from `pan-tools roadmap analyze` is `complete` (every plan has its own summary)
- **User confirmation:** Wait for approval at verification gates
- **Archive before deleting:** Always create archive files before updating/deleting originals
- **One-line summary:** Collapsed milestone in roadmap.md should be single line with link
- **Context efficiency:** Archive keeps roadmap.md and requirements.md constant size per milestone
- **Fresh requirements:** Next milestone starts with `/pan:milestone-new` which includes requirements definition
  </critical_rules>

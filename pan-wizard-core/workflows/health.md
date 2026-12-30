<purpose>
Validate `.planning/` directory integrity and report actionable issues. Checks for missing files, invalid configurations, inconsistent state, and orphaned plans. Optionally repairs auto-fixable issues.
</purpose>

<required_reading>
Read all files referenced by the invoking prompt's execution_context before starting.
</required_reading>

<process>

<step name="parse_args">
**Parse arguments:**

Check which of `--repair`, `--standards`, `--full`, `--drift` and `--links` are present in the command arguments; `validate health` reads all five. Leave `--repair` out of `HEALTH_FLAGS`: repairs run only after the per-class question in format_output.

```
HEALTH_FLAGS=""
for flag in --standards --full --drift --links; do
  if arguments contain "$flag"; then HEALTH_FLAGS="$HEALTH_FLAGS $flag"; fi
done
```
</step>

<step name="run_health_check">
**Run health validation:**

```bash
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs validate health $HEALTH_FLAGS
```

Parse JSON output:
- `status`: "healthy" | "degraded" | "broken"
- `errors[]`: Critical issues (code, message, fix, repairable)
- `warnings[]`: Non-critical issues
- `info[]`: Informational notes
- `repairable_count`: Number of auto-fixable issues
- `repairs_performed[]`: Actions taken if --repair was used
</step>

<step name="run_doc_lint">
**Run frontmatter doc-lint (v3.7.1+):**

Lints the project's markdown files (commands, agents, workflows) against
the PAN command schema. Catches frontmatter drift at author time —
missing `name`, wrong types, malformed YAML — before they cause runtime
issues during install or dispatch.

```bash
# Lint commands/pan/ if it exists in the host project (PAN-source dogfood)
if [ -d commands/pan ]; then
  node ~/.claude/pan-wizard-core/bin/pan-tools.cjs doc-lint commands/pan --raw 2>&1
fi
```

A clean run prints `Linted N file(s): 0 error(s), 0 warning(s)`. Any errors
get folded into the health report's `warnings[]` section as
`code: doc-lint-frontmatter` entries — they're non-blocking but actionable.

Skip silently if `commands/pan/` doesn't exist (most user projects).
Pattern source: P-201 + P-202 + P-301 (whooo experiment, ADR-0026).
</step>

<step name="format_output">
**Format and display results:**

```
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
 PAN Health Check
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Status: HEALTHY | DEGRADED | BROKEN
Errors: N | Warnings: N | Info: N
```

**Ask per repair class before repairing.** With `--repair`, run `validate health` without it first and read `repairs_available` (for example `resetConfig`, `regenerateState`, `recountProgress`, `syncRequirements`, `syncRoadmap`). Ask about each class on its own, saying what it rewrites (state.md is created only when it is missing; config.json is reset to defaults). Then repair only the classes the user accepted:
```bash
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs validate health --repair --only <class>,<class>
```
A class the user declines is not touched.

**If repairs were performed:**
```
## Repairs Performed

- ✓ config.json: Created with defaults
- ✓ state.md: Regenerated from roadmap
```

**If errors exist:**
```
## Errors

- [E005] config.json: JSON parse error - <parser message>
  Fix: Run /pan:health --repair to reset to defaults

- [E002] project.md not found
  Fix: Run /pan:new-project to create
```

**If warnings exist:**
```
## Warnings

- [W002] state.md references phase 5, but only phases 01, 02, 03 exist
  Fix: Check the phase number in state.md, or add the phase with /pan:add-phase or /pan:insert-phase (never create its directory by hand)

- [W005] Phase directory "1-setup" doesn't follow NN-name format
  Fix: Rename to match pattern (e.g., 01-setup)
```

**If info exists:**
```
## Info

- [I001] 02-implementation/02-01-plan.md has no summary.md
  Note: May be in progress
```

**Footer (if repairable issues exist and --repair was NOT used):**
```
---
N issues can be auto-repaired. Run: /pan:health --repair
```
</step>

<step name="offer_repair">
**If repairable issues exist and --repair was NOT used:**

Ask about each repair class in `repairs_available` on its own, as the per-class rule above says, then repair only the classes the user accepted (`validate health --repair --only <class>,<class>`) and display the results.
</step>

<step name="verify_repairs">
**If repairs were performed:**

Re-run health check without --repair to confirm issues are resolved:

```bash
node ~/.claude/pan-wizard-core/bin/pan-tools.cjs validate health
```

Report final status.
</step>

</process>

<error_codes>

| Code | Severity | Description | Repairable |
|------|----------|-------------|------------|
| E001 | error | .planning/ directory not found | No |
| E002 | error | project.md not found | No |
| E003 | error | roadmap.md not found | No |
| E004 | error | state.md not found | Yes |
| E005 | error | config.json parse error | Yes |
| E006 | error | `.planning/` belongs to another tool (gsd-core markers found); PAN stops before E002-E005 and `--repair` writes nothing | No |
| W001 | warning | project.md missing required section | No |
| W002 | warning | state.md references a phase in neither phases/ nor a milestone archive | No |
| W003 | warning | config.json not found | Yes |
| W004 | warning | config.json invalid field value | No |
| W005 | warning | Phase directory naming mismatch | No |
| W006 | warning | Phase in ROADMAP at or behind current phase, but no directory | No |
| W007 | warning | Phase on disk but not in ROADMAP | No |
| I001 | info | Plan without SUMMARY (may be in progress) | No |
| I002 | info | Phase in ROADMAP ahead of current phase, not planned yet | No |
| I003 | info | Focus-model or campaign tree — the phase-model checks do not apply | No |
| I004 | info | planning-with-files shares the tree — PAN leaves its files alone | No |
| I005 | info | The planning tree is gitignored while commit_docs is true — planning commits commit nothing | No |
| I006 | info | config.json holds keys PAN's code does not read (usually a typo); the fix names the nearest known key. It also lists `gates` and `safety` from templates/config.json: the `custom`-mode conditions in transition.md and execute-plan.md read `gates`; nothing reads `safety` (transition.md asks before skipping plans in every mode) | No |
| I007 | info | config.json stores the pre-3.42 default `commit.sensitive_patterns`; PAN already reads it as the current basename defaults, so this only says so. Fix: remove the key or set your own list | No |
| I008 | info | Phases of a shipped milestone with no verification record, in one line (they warned as VERIFICATION_GATE_MISSING before) | No |
| I009 | info | Phases of a shipped milestone in ROADMAP with no directory, in one line (they warned as W006 before; a folder under milestones/vX-phases/ counts as on disk) | No |
| STATE_PROGRESS_IMPOSSIBLE | warning | state.md progress counts completed above total (an older writer mixed this milestone with all-time counts) | Yes |
| STATE_REQ_DRIFT | warning | state.md complete but requirements.md has unchecked boxes (a requirement whose traceability Status says Held or Reopened is not counted) | Yes |
| STATE_ROADMAP_DRIFT | warning | state.md complete but roadmap.md has unchecked plan boxes | Yes |
| VERIFICATION_GATE_MISSING | warning | Phase has completed plans but no verification record | No |

Flag-gated codes:

| Code | Severity | Flag | Description | Repairable |
|------|----------|------|-------------|------------|
| TESTS_FAIL | error | --full | Test run exited non-zero | No |
| BUILD_FAIL | error | --full | Build exited non-zero | No |
| DRIFT_HIGH | warning | --drift | Drift verdict is high | No |
| DRIFT_MEDIUM | info | --drift | Drift verdict is medium | No |
| LINKS_ERR | warning | --links | Link graph has errors | No |
| STD-000 | info | --standards | No standards.md found | No |
| STD-001 | info | --standards | standards.md has no recognized standards | No |
| STD-*id* | warning / info | --standards | Per-standard coverage (warning at 0%) | No |
| STD-SUMMARY | info | --standards | Overall coverage across standards | No |

**I002 vs W006:** a roadmap phase the project has not reached yet is normal progress,
not a defect — it reports as info and does not degrade health. Only a missing phase at
or behind the current position warns.

**Shipped milestones:** a phase belongs to a shipped milestone when a line names its
version, a shipped marker (✅, shipped, complete) and its phase range (`- ✅ **v1.0 MVP** -
Phases 1-4`), or when its heading sits in a shipped milestone's section or `<details>`
block. Those phases report as I008 and I009, not as warnings.

</error_codes>

<repair_actions>

| Action | Effect | Risk |
|--------|--------|------|
| createConfig | Create config.json with defaults | None |
| resetConfig | Delete + recreate config.json | Loses custom settings |
| regenerateState | Create a missing state.md from ROADMAP structure; an existing state.md is never rewritten | None |
| recountProgress | Recount state.md's progress.* front-matter keys from the phase directories (STATE_PROGRESS_IMPOSSIBLE) | Edits those keys only |
| syncRequirements | Tick requirements.md boxes when state.md says every plan is done (STATE_REQ_DRIFT); never one whose Status says Held, or Reopened onto another phase | Edits requirements.md checkboxes |
| syncRoadmap | Tick roadmap.md plan boxes when state.md says every plan is done (STATE_ROADMAP_DRIFT) | Edits roadmap.md checkboxes |

**Not repairable (too risky):**
- project.md, roadmap.md content
- Phase directory renaming
- Orphaned plan cleanup

</repair_actions>

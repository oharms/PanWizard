---
name: pan:review-deep
group: Review
description: Security audit + cross-reviewer check. OWASP/STRIDE pass by pan-hardener, then pan-meta-reviewer catches what the first pass missed. Writes consolidated deep-review.md.
argument-hint: "<phase-number>"
allowed-tools:
  - Read
  - Write
  - Bash
  - Glob
  - Grep
  - Task
---

<objective>
Run a deeper review pass on a phase than `pan-reviewer` alone provides. Two new agents:

1. **pan-hardener** — OWASP Top 10 (2025) + STRIDE threat model on files changed in the phase.
2. **pan-meta-reviewer** — reads both the reviewer's and hardener's output, flags things both missed, disputes overstated severities.

Outputs are merged by `review-deep.cjs` into a single `.planning/reviews/<phase>/deep-review.md` with verdict, coverage stats, and conflict table.

Consolidates Spec B v1's X-4 (self-review) + X-12 (harden) into a single command.
</objective>

<execution_context>
@~/.claude/agents/pan-hardener.md
@~/.claude/agents/pan-meta-reviewer.md
</execution_context>

<invocation_modes>

### Standalone

```
/pan:review-deep 07
```

Run after `/pan:exec-phase 07` completes. It reads the review that exec-phase's code-review step saved in the phase directory (`.planning/phases/07-<slug>/07-review.md`). The reviewer is read-only, so it is exec-phase that writes the review there.

### Integrated with exec-phase

```
/pan:exec-phase 07 --deep-review
```

Runs the normal exec → reviewer pipeline, then runs this command's process inline, before the verifier. Recommended for phases touching auth, payment, PII, migrations, or public APIs.

### Integrated with focus-exec

```
/pan:focus-auto --step exec --deep-review
```

Per-item deep review during focus campaigns: focus-exec runs the hardener and meta-reviewer on the item's changed files and merges them under the item's id (`review-deep merge <item-id>` with no `--reviewer-file`), since an item has no phase or first-pass review. Useful for high-stakes batches.

</invocation_modes>

<process>

1. **Load reviewer output.** Resolve the phase with `pan-tools find-phase <N>`, then read `{directory}/{phase_number}-review.md`, which exec-phase's code-review step wrote. If it is missing, warn and offer to run `pan-reviewer` first. Its findings come from the report's closing `pan-verdict` block.

2. **Spawn pan-hardener** (parallel-safe with step 3 isolation below, but recommended sequential for audit clarity):
   - Prompt includes: `<files_to_read>` with phase plan + diff + reviewer output; `<output_path>` = `.planning/reviews/<N>/hardener.md`; `<framework_scope>` block reminding of OWASP/STRIDE coverage.
   - Agent writes its findings to the output path, returns confirmation.

3. **Spawn pan-meta-reviewer**:
   - Prompt includes: `<files_to_read>` with both `{directory}/{phase_number}-review.md` AND `.planning/reviews/<N>/hardener.md` (and representative diff snippets); `<output_path>` = `.planning/reviews/<N>/meta.md`.
   - Agent reads both first-pass reports, identifies missed patterns, disputes overstated severities, writes to output path.

3b. **Cross-family lane (only when the project turned it on).** A reviewer from the author's own model family shares its blind spots. Run:
   ```
   pan-tools review cross-family <N>
   ```
   With `workflow.cross_family_review: off` (the default) it returns `enabled: false` and runs nothing: skip to the merge. With a host set, it runs the review on that host's CLI, read-only, and writes `.planning/reviews/<N>/cross-family-<host>.md`; pass that file to the merge as `--cross-file`. If the host's CLI is missing or fails, say so and merge without it.

4. **Merge** — call:
   ```
   pan-tools review-deep merge <N> \
     --reviewer-file {directory}/{phase_number}-review.md \
     --hardener-file .planning/reviews/<N>/hardener.md \
     --meta-file .planning/reviews/<N>/meta.md \
     [--cross-file .planning/reviews/<N>/cross-family-<host>.md]
   ```
   The merger parses every input, sorts by severity, computes verdict (`ok` | `ok_with_minor` | `fix_before_merge` | `review_required` | `block`), and writes `.planning/reviews/<N>/deep-review.md`.

5. **Report back** — echo verdict + finding count + conflict count. If verdict is `block` or `review_required`, recommend the user review `deep-review.md` before proceeding.

</process>

<verdict_semantics>

| Verdict | Meaning | Action |
|---------|---------|--------|
| `ok` | No findings, or info findings only | Merge freely |
| `ok_with_minor` | Only low findings (info alone gives `ok`) | Merge with noted follow-ups |
| `fix_before_merge` | Medium findings present | Fix or document before merge |
| `review_required` | High findings present | Human sign-off required |
| `block` | At least one critical | Do not merge |

Verdict is driven by the highest-severity finding across all three sources. Meta-reviewer disputes are listed in the conflict table but change no severity, so they never lower the headline verdict; the meta-reviewer's own findings count toward it like the other two sources'.

</verdict_semantics>

<output_files>

- `{phase_dir}/{phase_number}-review.md` — pan-reviewer output (written by exec-phase's code-review step)
- `.planning/reviews/<N>/hardener.md` — pan-hardener output (new)
- `.planning/reviews/<N>/meta.md` — pan-meta-reviewer output (new)
- `.planning/reviews/<N>/deep-review.md` — merged consolidated report (final deliverable)

</output_files>

<runtime_compatibility>

| Runtime | hardener | meta-reviewer | merge |
|---------|----------|---------------|-------|
| Claude Code | Full; reasoning depth from the agent's `effort:` frontmatter | Full | Full |
| OpenCode | Prose "think step-by-step" preamble substitutes for thinking | Same | Full (runtime-agnostic CLI) |
| Gemini | Same | Same | Full |
| Codex | Native — `effort:` becomes the agent TOML's `model_reasoning_effort` | Same | Full |
| Copilot | Prose "think step-by-step" preamble, as on OpenCode | Same | Full |
| Pi, oppi | The same preamble; the agent also runs at the session's thinking level | Same | Full |

The merger CLI (`pan-tools review-deep merge`) is pure Node.js and works identically across runtimes. Only the *quality* of the hardener and meta-reviewer outputs varies with model capability.

</runtime_compatibility>

<calibration_note>

Deep review is opt-in for a reason: it costs roughly 3× a normal review (hardener + meta + merge adds two agent spawns per phase). Use it for high-stakes phases, not every phase.

</calibration_note>

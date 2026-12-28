# ADR-0055: Pi as a runtime, serving oppi

## Status

Accepted — 2026-12-28, at the maintainer's request ("research oppi and add it as a new harness like opencode and claude"). Overturns the ledger's skip of a sixth runtime (MI-017) for Pi only.

## Context

oppi (`huggingface/oppi`, Apache-2.0, 0.1.0) is not a program of its own: `bin/oppi` starts the Pi coding agent (`@earendil-works/pi-coding-agent`, pinned at 1.2.0; the latest is 1.12.0) with one extension, which replaces four file tools and the whole system prompt. It reads Pi's directories. Supporting oppi means supporting Pi.

Pi differs from the other runtimes in three ways that matter to PAN:

- It has no subagents, no question tool and no command hooks. Its extensions, JavaScript modules in `extensions/`, add such things.
- It loads a project's `.pi/` only after the user trusts the project. A headless run needs `--approve`.
- It runs any provider, so a tier cannot be mapped to a model id.

oppi's own system prompt passes on context files only. Skills and appended system prompts do not reach the model.

## Decision

1. **One runtime, `pi`.** The flag is `--pi`, with `--oppi` as an alias; the directories are `.pi/` and `~/.pi/agent/`.
2. **Commands are prompt templates** (`prompts/pan-<name>.md`), not skills, because oppi hides skills from the model. Pi substitutes `$ARGUMENTS` as Claude Code does.
3. **PAN ships an extension**, `pan-wizard-core/pi/pan-wizard.js`, that registers `Task` and `AskUserQuestion` with the parameters PAN's workflows already use, so the workflows need no Pi branch. A `Task` is a fresh `pi` process: a clean context per unit of work, as on every runtime.
4. **An agent's instructions travel in the prompt**, over stdin: oppi drops an appended system prompt, and a Windows command line is too short for them.
5. **The extension runs PAN's existing hook scripts** with Claude-shaped payloads. The rules stay in one place; the Pi file holds only the translation. `HOOK_EVENT_MAP.pi` is `null`: nothing is registered in a Pi config.
6. **Every tier resolves to `inherit`.** Only a `provider/model` id changes an agent's model.
7. **An agent inherits the user's trust decision** (`--approve` or `--no-approve`). PAN never trusts a project for the user, except in an unattended run the user started (`/pan:autodev --host pi`, `experiment run --runtime pi`).
8. **The extension imports nothing from Pi** and is inert outside a PAN project.

## Consequences

**Positive.** Parallel agents, the guard, the stop guard, the position after a compaction and the cost ledger work on Pi and oppi with the same markdown and the same hook scripts as elsewhere.

**Negative.** PAN now depends on Pi's extension interface, which has no stability promise. The interface was read in 1.2.0 and 1.12.0, and the same install ran on both.

**Limits.** No context monitor, status line or model profiles. The checks used a scripted model; behaviour with a real model is unproven until a paid run. Pi also reads `.agents/skills/`, so a project with a Codex install shows PAN twice there, as skills and as commands.

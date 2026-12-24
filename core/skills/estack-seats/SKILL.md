---
name: estack-seats
description: Use when a estack skill dispatches a subagent, when choosing which estack seat or plugin subagent to delegate to, when running /arena, /swarm, /interrogate, or /setup-models, or when reporting which model actually ran.
---
# estack seats

estack routes work to plugin subagents by role. Each role is a seat, each seat is one agent file under the plugin's `agents/`, and Claude Code registers each as `{{estack:ns}}:<seat>`. Pick the seat by the job, then dispatch it with the `Agent` tool and `subagent_type: "{{estack:ns}}:<seat>"`. A bare seat name does not resolve.

This skill loads on demand by its description, so the catalog costs nothing on turns that do not delegate. Copy it into `~/.claude/rules/` if you want the catalog in context on every turn.

| Seat | Agent | Use it for | Default model | Effort |
|---|---|---|---|---|
| Implementation | `{{estack:ns}}:poteto-agent` | code writing, bug fixes, features, refactors, any delegate inside a playbook | `opus` | high |
| Architecture and planning | `{{estack:ns}}:estack-architect` | types, signatures, module boundaries, before code crosses a function boundary | `opus` | xhigh |
| Review and design panel | `{{estack:ns}}:estack-panel-1`, `{{estack:ns}}:estack-panel-2`, `{{estack:ns}}:estack-panel-3` | arena bakeoffs and interrogate adversaries. Dispatch all three in one message or there is no panel | `opus`, `sonnet`, `inherit` | high |
| Independent judgment | `{{estack:ns}}:estack-judge` | scoring candidates against a rubric it did not write, re-running claimed findings | `inherit` | high |
| Verification | `{{estack:ns}}:estack-verifier` | swarm workers, proving a PR before it lands, checking a claimed fix | `sonnet` | high |
| Read-only understanding | `{{estack:ns}}:estack-explorer` | how does X work, why was X built this way, investigation playbooks | `haiku` | medium |
| Mechanical bulk edits | `{{estack:ns}}:estack-mechanic` | renames, codemod sweeps, edits that need no design judgment | `sonnet` | medium |
| Independent code review | `{{estack:ns}}:estack-code-reviewer` | a diff it did not write, read-only. Every code change needs its review before the task closes | `opus` | xhigh |
| Comment review | `{{estack:ns}}:comment-sicko` | the comment pass behind `/no-comments` | `sonnet` | high |

## Rules for picking a seat

- The chat that receives `/poteto-mode` runs the playbook itself. It never dispatches `{{estack:ns}}:poteto-agent` to run the playbook.
- A panel is three seats dispatched in one message. One seat is not a panel and gives no diversity.
- The verifier is never the author. A seat that wrote the change does not prove it.
- `{{estack:ns}}:estack-judge`, `{{estack:ns}}:estack-explorer`, `{{estack:ns}}:estack-code-reviewer` and `{{estack:ns}}:comment-sicko` are read-only. Do not ask them to fix anything.
- A seat has no `tools:` list. It inherits this session's tools, the engine's included, minus its `disallowedTools`: `AskUserQuestion` for every seat, `Agent` for every seat but `{{estack:ns}}:poteto-agent`, `Write`, `Edit` and `NotebookEdit` for the reviewing seats, and whatever else it never had.
- In an estack repository every seat can call the sixteen engine tools (`mcp__plugin_estack_estack__<name>`, with `ToolSearch` to load them). The engine refuses `start_task`, `plan_tasks`, `accept_overlap`, `allow_edit` and `withdraw_task` to a subagent with `OWNER_ONLY`, so only the orchestrator runs those. A worker records `reuse_check`, its commits and its `test` run. A verifier or reviewer runs `run_check` with `verify` and records `review`, naming the commit it read. The engine refuses a review from the session that runs the task and from an agent that edited or committed in its worktree. The orchestrator records `plan` or `reproduce`, `merge` and `pr`. The brief gives each its task id. A `quick` task (the light path in poteto-mode) has only `verify` and `pr`, and a `review` between them when it changes code: focused tests while working, then one `run_check` `verify`.
- A field of work is a guide, not a seat. Name the one the job needs from `skills/specialist-guides/SKILL.md` in the brief.
- Every seat reports the model it ran on in its first line. Cite that in your summary rather than the configured default.

## Dispatching a seat

Every `Agent` call that dispatches a seat follows the same three steps.

1. Find the seat's line in `{{estack:models_file}}`, written by `/{{estack:ns}}:setup-models` as `<seat>: <model> <effort>`. Claude Code loads that file into every new session, so the line is usually already in context. If it is not, read the file.
2. With a line, pass its model as `model` and its effort as `effort` on the call. `inherit` means the chat's model: pass the alias of the model this chat runs on, or omit `model` when you do not know it and say so. With no line, pass neither, and the seat's frontmatter decides.
3. Add `isolation: "worktree"` on the call when the work writes or runs in parallel and the repository is not an estack repository. In one, the engine makes the worktree (see poteto-mode's `references/parallel-work.md`).

Subagents run in the background by default and notify the dispatcher when they finish. Dispatch independent seats in one message so they run concurrently, then wait for every notification before reading results.

## Changing a seat's model

A seat's defaults live in its agent frontmatter. A line in `{{estack:models_file}}` overrides both on each call. Run `/{{estack:ns}}:setup-models` to write the lines, or edit one by hand:

```
estack-judge: sonnet high
```

The `Agent` tool takes `opus`, `sonnet`, `haiku`, or `fable` as `model`, and `low`, `medium`, `high`, `xhigh`, or `max` as `effort`. It takes no full model id and no `inherit`. Two environment variables beat this file: `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` ignores both the frontmatter and the per-call model, and `CLAUDE_CODE_EFFORT_LEVEL` overrides every per-call effort. The per-call `effort` parameter needs Claude Code v2.1.292 or later.

Copying a seat to `~/.claude/agents/` creates a second agent with the bare name rather than replacing `{{estack:ns}}:<seat>`, so it changes nothing estack dispatches. Use the rule file.

Every seat still reports the model it ran on in its first line. Cite that report, not this file, because a dispatch that skipped the lookup ran on the frontmatter default.

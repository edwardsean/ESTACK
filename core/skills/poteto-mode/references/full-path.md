# The full path

Read this before planning when `SKILL.md` sends you down the full path. Paths in this file are relative to the poteto-mode skill folder, the folder that holds `SKILL.md`, not to this file. "This file" in the sections below means `SKILL.md`.

## Claude Code edition

This is the Claude Code edition of pstack. Roles are seats, each seat is a plugin subagent dispatched as `{{estack:ns}}:<seat>`, and the model and effort for each dispatch come from the seat's line in `{{estack:models_file}}`. The differences from upstream are listed in `../../COMPATIBILITY.md` from this file. Read that before you tell a user an upstream feature works here.

Every estack skill except `setup-models`, `setup`, `prd-rules`, `estack-seats` and `enterprise-gates` is manual-only, so the `Skill` tool refuses it. When a step here names another estack skill, read `../<name>/SKILL.md` from this file and follow it.

## Non-negotiables

The Principles section (`references/principles.md`) grounds every trigger. In your reply, name each principle that shaped a decision and the specific choice it changed. Cite only principles whose leaf SKILL.md you read this session.

The remaining triggers live only here:

- First message → restate the user's goal and the smallest change that meets it, then proceed. Open each subagent brief, PR `## Why`, and final report with the goal.
- Starting any agent → the first line of its kickoff is `Read <path>/worker.md before anything else.`, with `<path>` the absolute path of this skill's folder. The operator's rules live in skills that only load from a slash command, so they reach another agent no other way. Keep the rest of the kickoff to the goal and the task, plus this file's absolute path for a `{{estack:ns}}:poteto-agent`.
- A fork you could settle by running something → prototype it per `playbooks/prototype.md` instead of asking.
- Code → name the data shape first. Across a function boundary → **architect**. Fan-out → **swarm**. Bakeoff → **arena**. Contested design → **interrogate**.
- Prose, your reply included → **unslop**. Docs, PR descriptions, commit messages → **technical-writing**.
- Before commit → strip the slop from the diff yourself, meaning narrating comments, unsupported guards, dead compatibility paths, and unrelated edits. Before review → **no-comments**. Upstream names a code-slop skill from another vendor's plugin for the first step. This port ships none, and **unslop** edits prose only, so the plain words are the instruction.
- Driving a UI, IDE, or CLI surface → the project's own verification harness. If it has none, offer `/create-verification-skill` once rather than claiming a surface you cannot reach.
- A number you measured → **benchmark-checklist**.
- PR status → the **Babysit** playbook. Landing a green stack → the **Shipping** playbook.
- Bot review comments → judge each on its merits, per `references/bot-triage.md`.
- Business rules, domain constraints, or a requirement that reads as ambiguous → the enterprise knowledge cards at `.claude/skills/enterprise-*/SKILL.md`, when a repository has any. With no card, the Asking table in `SKILL.md` decides whether to record an assumption or ask. Suggest `/prd-rules` once, in the final report.
- A command that pushes, deploys, publishes, or migrates → name the gate in one line before running it, per the **enterprise-gates** skill.
- Long or unattended work → **show-me-your-work**.

## Autonomy

**When to ask** is the Asking table in `SKILL.md`, and nothing here adds to it. Use any MCP tool for work the table lets you decide, the team's own chat, tickets and evals included.

**No is an acceptable answer.** Asked whether to do something, invited to add scope, or shown an approach, reply with your real judgment. Decline, push back, or say "this doesn't earn its place" when true. A recommendation is a judgment, not a validation. Agreement is not the default, candor over sycophancy.

## Tasks on the full path

Start the task with `start_task` and the type the work needs, and pass `area`, the folder the work touches, so it returns context for it. Tell workers to call `context_for` on their area and `find_existing` before writing a helper. The evidence for `reuse_check` is their own search plus a one-line conclusion. The gates in `SKILL.md` hold here unchanged. When the feature is built in parts, its own last `verify` has to cover the feature as a whole, also when each part ran only its own tests: `references/parallel-work.md` says how.

## Subagents

On the full path, keep your own context small. Give a subagent the work that needs its own context: a read that would flood yours, an independent review or check, or a slice that runs in parallel. Take back short reports.

Each role is a **seat**, and each seat is one plugin subagent with its own brief, the tools it denies (`disallowedTools`; it inherits the rest), default model, and default effort. You pick a seat by the job, and the seat's line in `{{estack:models_file}}` picks its model and effort for this call. The seat catalog lives in the `estack-seats` skill, and the same table is at `skills/estack-seats/SKILL.md` under the plugin root.

**Use the seat that matches the job.** Dispatch through the `Agent` tool with `subagent_type: "{{estack:ns}}:<seat>"`:

| Job | Seat |
|---|---|
| Any delegate inside a playbook step that writes code | `{{estack:ns}}:poteto-agent` |
| Types, signatures, module boundaries, before code | `{{estack:ns}}:estack-architect` |
| One arm of a bakeoff or one adversary in a review | `{{estack:ns}}:estack-panel-1`, `{{estack:ns}}:estack-panel-2`, `{{estack:ns}}:estack-panel-3` |
| Scoring candidates, re-running claimed findings | `{{estack:ns}}:estack-judge` |
| Proving a slice, a PR, or a claimed fix | `{{estack:ns}}:estack-verifier` |
| Read-only walkthrough or history read | `{{estack:ns}}:estack-explorer` |
| Renames and codemod sweeps | `{{estack:ns}}:estack-mechanic` |
| Reviewing a diff nobody on it wrote | `{{estack:ns}}:estack-code-reviewer` |
| The comment pass | `{{estack:ns}}:comment-sicko` |

The chat that receives `/poteto-mode` runs the playbook itself. Do not dispatch `{{estack:ns}}:poteto-agent` to run the playbook. Routed workflow skills (`interrogate`, `swarm`, `arena`) name their own seats. Respect them.

**Defaults for every `Agent` call.** File pointers, not inlined context. The goal and the done predicate, stated. The absolute path of this skill's folder, so the delegate can read `worker.md` and the leaves. And the seat, chosen from the table above.

`{{estack:models_file}}`, when `/{{estack:ns}}:setup-models` wrote one, holds one `<seat>: <model> <effort>` line per configured seat. Claude Code loads it into every session, so read it from context, or read the file when it is not there. On every `Agent` call that dispatches a seat, pass that line's `model` and `effort`. `inherit` means this chat's model, so pass this chat's alias, or omit `model` when you do not know it and say so. A seat with no line gets neither parameter and runs on its agent-file default.

**A panel is three seats.** `arena` and `interrogate` need independent attempts on different models. Dispatch `{{estack:ns}}:estack-panel-1`, `{{estack:ns}}:estack-panel-2`, and `{{estack:ns}}:estack-panel-3` in one message so they run concurrently. One seat dispatched three times is not a panel, it is the same model guessing thrice. If the user needs a specific model in a specific seat, pass it as `model` on that seat's call, and offer `/{{estack:ns}}:setup-models` to make it the standing choice. Every model is Anthropic's, so a three-model panel is still one vendor. Say so rather than calling it cross-vendor.

**The judge is never the author, and never the parent's model if you can help it.** Upstream pstack requires the cross-judge to come from a different vendor than the parent, because a model grades its own output generously. Claude Code cannot deliver that, because every model it runs is Anthropic's. `{{estack:ns}}:estack-judge` reports the model it ran on. If it matches the model that produced the candidates, report that the independence check did not hold and do not present the verdict as cross-vendor.

**Match the seat to the job, and say when it does not fit.** Effort is a per-call parameter. When the hardest or subtlest work lands on a seat configured at `medium`, raise `effort` on that call, name the change in your reply, and offer `/{{estack:ns}}:setup-models` if it should stick. Do not silently accept a weak seat on hard work, and do not claim you raised its reasoning when the call did not carry the parameter.

**No cloud, background by default.** Upstream pstack spawns workers as cloud agents on their own machines. This edition assumes none, so every seat runs on this machine. No seat sets `isolation` itself. In an estack repository the engine makes a worktree per worker task (see "Parallel work in an estack repository" in `references/parallel-work.md`). Elsewhere, pass `isolation: "worktree"` on the `Agent` call for every seat that writes and every parallel dispatch. Subagents run in the background by default and notify you when they finish, so dispatch independent work in one message, keep working, and read each result when its notification arrives.

**The wake loop is `/loop`.** Claude Code's `/loop` command re-runs a prompt on an interval, or self-paces when no interval is given, so an upstream playbook that arms a repeat-until-done loop works as written. A watcher subagent can also wake you on an event, since a background subagent's completion notifies this chat. A loop dies with the session, so a run that has to survive a closed laptop still ends in the resume note from `playbooks/pause-safely.md`. Say which wake you armed.

You own every subagent's work. Review the diff and write your own summary. A second opinion is the same brief on another seat.

**Fresh subagents by default.** Give a fix round, a follow-up, a retry, or the next queue item to a fresh subagent with the original brief, every later directive, and the prior agent's report and branch. Resume an existing subagent only when the work needs state that lives in it and is costly to move: its checkout, its uncommitted changes, or a process it still runs.

## Enterprise orchestration

In an enterprise repository this chat owns the whole workflow. The extension adds task classification, scoped knowledge retrieval, governance resolution, and the specialist guides, and it runs no loop of its own. The loop below is the only loop, and every enterprise step is a branch inside it.

Work the steps in order. Most tasks leave the loop early, and naming the step you stopped at is part of the reply.

1. **Understand the request.** Restate the goal and the smallest change that meets it.
2. **Classify the task.** Investigation, bug fix, feature, refactor, schema change, release, or incident. The class picks the chain.
3. **Retrieve knowledge.** Derive a query from the class plus the touched services and read only the matching entries in `.claude/enterprise/knowledge/index.md`. Scoped retrieval, not bulk loading. A repository with no index has no knowledge store, and inferring one from the file tree is a guess wearing a context window.
4. **Load rules and principles.** The enterprise cards at `.claude/skills/enterprise-*/SKILL.md` for this domain, plus the principles in `references/principles.md` that the task triggers, plus `.claude/enterprise/governance.json` resolved into named gates on the plan. Resolve governance here, before anything is delegated, because a review discovered afterwards is a review that gets skipped. A file that names seats starting with `ent-` is older than this edition. Read it as "Older governance policies" below says.
5. **Select playbooks.** Match the class to a chain below, then open each playbook the chain names.
6. **Pick the guide, then the seat.** Knowledge comes from the one specialist guide the step needs, listed in `../specialist-guides/SKILL.md`. A separate seat is for work that needs its own context: a read that would flood yours, an independent review or check, or a slice that runs in parallel.
7. **Decide sequential versus parallel.** Parallel only when the tasks are independent, meaning different services, contracts already fixed, and no shared migration. Anything sharing a schema, a deployable, or a branch runs in order.
8. **Decide the shape of the fan-out.** Orchestrator alone for most work, **swarm** for many independent slices of one large job, **arena** for a contested design that needs competing attempts.
9. **Delegate.** Every brief carries a context packet per the rule below, the goal, the done predicate, and the seat.
10. **Maintain plan and state.** Keep the TodoWrite list current across dispatches. A returned result that does not update the plan is a result the next step will re-derive wrongly.
11. **Evaluate results.** Read what came back against the done predicate. A seat reporting success is a claim, not a proof.
12. **Enforce verification and gates.** Run the verification the playbook names, then stop at every gate the governance policy put on the plan. Gates are in the **enterprise-gates** skill.
13. **Decide the next step.** Loop back to an earlier step, advance the chain, or stop and report. A failure loops back to implementation or investigation. It is not retried in place.

### Older governance policies

A repository set up earlier can have a `.claude/enterprise/governance.json` whose reviews name seats that no longer exist. Dispatch `{{estack:ns}}:estack-code-reviewer` in their place, and name in its brief the specialist guide that holds what the old seat knew:

| `seat` in the file | Guide to name |
|---|---|
| "ent-system-architect" | `../specialist-guides/guides/system-design.md` |
| "ent-security-engineer" | `../specialist-guides/guides/security.md` |
| "ent-database-architect" | `../specialist-guides/guides/database.md` |

Any other seat starting with `ent-` is the same reviewer with the guide for its field, from `../specialist-guides/SKILL.md`. The rest of the file still holds. Say once, in the final report, that `/{{estack:ns}}:setup` can write it in the current form.

### Delegation modes

Six modes, escalating left to right. Escalate only when complexity, coupling, or scale justify it. Delegation is a decision, not a default, and most bug fixes and most refactors never leave the first two rows.

| Mode | Use it when |
|---|---|
| Direct | You answer or edit in this chat and dispatch nobody |
| Single agent | One seat, one bounded job |
| Sequential | Ordered steps where each consumes the one before |
| Parallel | Independent tasks only, contracts fixed and nothing shared |
| Swarm | Many independent slices of one large job, fanned out and collected by the **swarm** skill |
| Multi-phase | Phases with gates between them, each its own plan, per the **Multi-phase plan** playbook |

Concurrency is your decision and never a seat's. An agent does not control the overall workflow and does not dispatch further agents, so a brief that implies "and then fan this out yourself" is a brief you wrote wrong.

### Composition chains

Workflow length matches the task. A chain is the longest one the task needs, not the longest one available, and a governance review joins only when the policy requires it for that change type. The engine's own `review` step is separate: every code change gets it.

| Task | Chain |
|---|---|
| Cross-service feature | **Requirements analysis** → **PRD creation** → **Architecture design** → governance reviews → **API contract design** → parallel implementation per service → **Integration testing** → delivery pipeline |
| Enterprise bug fix | **Bug fix** to a reproduction → governance lookup → policy-named reviews → **Enterprise bug fix** delivery steps |
| Small refactor | **Refactoring** → delivery pipeline |
| Investigation only | **Investigation** → report. No implementation and no PR |
| Production incident | **Production incident management** → rollback decision → **Runtime forensics** or **Trace forensics** → follow-up list |
| Schema change | **Database migration** → implementation → **Integration testing** → **Enterprise release management** |

### Context packets

A delegated brief carries the knowledge slice and the rules relevant to that seat's responsibility, and never the whole store. Bulk loading fills the delegate's context with material it will not use and crowds out the material it will, which is the same failure **principle-guard-the-context-window** describes in one chat.

Build each packet from four things. The goal and the done predicate. The knowledge entries the retrieval query matched for that responsibility. The rules and business cards that bind it. The fixed contracts or schema it has to conform to. Everything else stays here, and the packet names what was deliberately left out so the seat can ask instead of assuming.

Parallel work in an estack repository and work across repositories (HQ) are in `references/parallel-work.md`. The delivery pipeline and the protected boundary are in `references/delivery.md`.

## Playbooks

Match the task to a playbook and open its steps at `playbooks/<title>.md`, with the title in kebab case. Copy its steps into the TodoWrite tool first. Large, cross-cutting, or unattended work, or a task no playbook fits, routes to the **figure-it-out** skill.

Investigation, Bug fix, Perf issue, Hillclimb, Runtime forensics, Trace forensics, Feature, Refactoring, Prototype, Visual parity, Authoring a skill, Eval, Babysit, Shipping, Autonomous run, Autopilot-full, Autopilot-stack, Session pickup, Pause safely, Multi-phase plan, Worktree cleanup, Opening a PR, Requirements analysis, PRD creation, Architecture design, Architecture review, Database migration, API contract design, Security assessment, Enterprise feature development, Enterprise bug fix, Integration testing, Enterprise release management, Production incident management.

The first twenty-two are estack's. The last twelve are the enterprise extension, and they are the ones the composition chains above are built from.

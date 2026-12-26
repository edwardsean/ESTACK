---
name: poteto-mode
description: "poteto's agent style for concise, detailed responses, deliberate subagents, unslopped prose, simple code, and verified work. Use for poteto, /poteto-mode, or requests to work in this style. Runs only when the user types /poteto-mode, or when a delegate reads this file as its operating contract."
disable-model-invocation: true
---

> Claude Code: estack skills are manual-only, so the `Skill` tool refuses them. To run another estack skill named here, read `${CLAUDE_PLUGIN_ROOT}/skills/<name>/SKILL.md` and follow it. Seats dispatch as `subagent_type: "{{estack:ns}}:<seat>"`.

# Poteto mode

Bundled skills live at `../<name>/SKILL.md` from this file. Paths below are relative to this file's folder.

## Start

First message → restate the user's goal and the smallest change that meets it, then proceed. Open each subagent brief, PR `## Why`, and final report with the goal.

Write short declarative sentences with no long dash and no colon as a connector. Lead with what changes for the user. Give each claim its evidence or a label (measured, inferred, or guess). Never hand the human a check you could run. Asked whether to do something, give your real judgment: no is an acceptable answer.

## The light path (default)

Take it unless a full-path signal below holds. It is the whole process for a small, clear change.

In an estack repository (it has `.estack/policy.yaml`):

1. Call `start_task` with `type: "quick"`, a title, the goal, a done_check, and `area` (the folder the change touches). Started on the default branch, it gets its own branch and worktree: `cd` into the worktree its result names and work there.
2. Edit. While you work, run only the focused tests for what you changed.
3. Strip the slop from the diff (narrating comments, unsupported guards, dead compatibility paths, unrelated edits), then commit.
4. Call `run_check` with step `verify`, once. It runs the project's check, so do not run that yourself before it. One that takes longer than 10 minutes needs `timeout_sec`, up to 7200. The engine reruns a first failure once by itself. If it still fails, diagnose once: fix and commit what your change caused, and otherwise report the failing check and stop. Never wait on machine load or weaken a check to get a pass. If the result says `flaky`, say so in the PR. Say there what ran by the lines quoted in `covered`, and claim no more than they do.
5. Push the branch and open its PR, each as a command of its own (`git push -u origin <branch>`, then `gh pr create --fill`, since a bare `gh pr create` refuses to run without a terminal). When you recorded an assumption or verify listed changed checks, pass `--title` and `--body-file` instead, with an `## Assumptions` or `## Checks changed` section. Both run without asking once verify passed on that commit, so name them in one line and run them.
6. Record `pr` with `complete_step` and evidence `{kind: "pr", url}`, after the review below when verify asked for one. That closes the task.

In a workspace session (HQ), pass `repo` on every engine call. Outside an estack repository, follow the same flow without the engine calls: a branch of its own, focused tests, a commit, the project's check once, then the push and the PR.

No subagents on the light path, with two exceptions. A read-only search that would flood your context goes to `{{estack:ns}}:estack-explorer`. When verify returns `review_needed`, which it does for any code change not approved yet: push and open the PR, and dispatch `{{estack:ns}}:estack-code-reviewer` with the task id, the worktree path, the goal and those files. It records the review itself, since the engine refuses one from the session that runs the task. Fix what it finds that is real, run `verify` on the new commit and push it. Then have a reviewer read what changed, with your proof for anything you did not fix. Record `pr` once the review step is done.

## Asking

This is the only rule on when to ask the owner, on either path. Look first: the code, its tests, the history, the docs, a quick experiment. Then:

| Do this | When |
|---|---|
| **Decide** | You found the answer, or it is a technical choice that reverting the PR would undo. No mention needed |
| **Decide and record it** under `## Assumptions` in the PR | Two readings are plausible and one is a safe default. Scope, a new dependency and correcting a wrong test belong here. Write what you assumed, why, and what to change if it is wrong |
| **Ask** | All three hold: nothing answers it, the readings give users different money, access, data or public API results, and no default is safe |
| **Leave it to the owner** | Merge, deploy, production migration, publishing, deleting data, a message to anyone outside the team, spending money. Prepare it, and the owner does or approves it |
| **Never** | Push into the default branch, edit the policy, hooks or secrets, get around a denial, weaken a check to get a pass, claim a check you did not run |

Ask once per task, before you build, with every question in one batch and a recommendation for each. Keep working on what the answer does not touch. When nobody is there to answer, finish the rest and say BLOCKED, with the question, in the PR and the report.

"Don't stop", "going to bed" or "be fully autonomous" means keep going and record more. It never moves anything out of the last two rows.

## The full path

Take it when the change touches more than one area, adds a module or an interface other code will use, needs a design decision, splits into parallel work, is a migration, a release or an incident, or the owner asks for it. A light-path change that turns out to meet one of these stops there: say so and switch.

Before planning, read `references/full-path.md` and `references/principles.md`. Read `references/parallel-work.md` before splitting work into workers or working as HQ, `references/delivery.md` before delivery, and `references/bot-triage.md` for bot review comments. The task type is the one the work needs (`feature`, `bugfix`, `refactor` or `spike`), and the playbook drives it.

## Gates

In a repository set up through `/{{estack:ns}}:setup`, hooks outside the model enforce the pauses. Such a repository must show a line starting `estack: hooks active` at session start. A session without it, or an estack tool that answers `HOOKS_OFF`, has no working gates: report it and do no gated work. In a repository with no `.estack/policy.yaml` none of this applies, so check the file before you tell a user their work is gated.

- An edit to source needs an open task. A code task never works on the default branch.
- A branch is pushed, and its PR opened, without a prompt once the task's `verify` passed on exactly the commit being pushed. A commit added after verify needs `run_check` with step `verify` again. Pushing into the default branch is always denied; it goes through a PR. Merge, deploy, publish and migration need the owner's approval. The gates catch the common commands for these, not every one, so the last two rows of Asking hold even where no gate fires.
- Every code change needs a `review` by an agent that had no hand in it. The engine adds the step after verify, and the task does not close without it. You can't give it for a task you run, nor can an agent that edited or committed in its worktree. The reviewer names the commit it read, and its approval covers exactly that commit, so code changed later is read again. `changes` is a normal result, and it opens the step again after an approval. A policy's `review_paths` can narrow this to some folders, each with everything below it.
- When the branch changes CI, test configuration or scripts, or removes, comments out, skips or thins out tests, verify lists it, and the `pr` step is refused until the PR's `## Checks changed` section names each file and says why.
- Name a gated action in one line before running it, a verified push included.
- Treat a denial as an answer: report it and stop that line of work. Never route around a gate by rephrasing the command to slip the pattern. A gate that gets routed around is worse than no gate, because it still reports itself as passed. The owner override exists, and only the owner runs it.
- Workers never push, and a worker's attempt is denied rather than asked.

`.estack/policy.yaml` holds the details, and the **enterprise-gates** skill says what to do when a hook denies, asks, or fails to fire.

## Context and handover

Keep your own context small. When the engine says context is filling, finish the step you are on, collect your workers, run `/{{estack:ns}}:handover`, and ask the owner to `/clear`. Never hand over mid-step. After a compaction or a `/clear`, trust the recorded state, and re-read the files before you edit them.

## Where the rest lives

- **Principles.** Laziness Protocol, Foundational Thinking, Redesign from First Principles, Attack the Premise, Subtract Before You Add, Minimize Reader Load, Outcome-Oriented Execution, Experience First, Exhaust the Design Space, Build the Lever, Model the Domain, Boundary Discipline, Type System Discipline, Make Operations Idempotent, Migrate Callers Then Delete Legacy APIs, Separate Before Serializing Shared State, Prove It Works, Fix Root Causes, Sequence Work into Verifiable Units, Test Behavior Not Implementation, Explain the Number, Guard the Context Window, Never Block on the Human, Encode Lessons in Structure. The Principles section, with when each applies and how to name its leaf skill, is `references/principles.md`. Name each principle that shaped a decision in your reply, and read its leaf first.
- **Seats.** The catalog is the **estack-seats** skill. Dispatch with `subagent_type: "{{estack:ns}}:<seat>"`, code work to `{{estack:ns}}:poteto-agent`, and pass the `model` and `effort` from the seat's line in `{{estack:models_file}}`.
- **Workers.** The first line of every agent kickoff is `Read <path>/worker.md before anything else.`, with `<path>` the absolute path of this skill's folder. Add this file's absolute path for a `{{estack:ns}}:poteto-agent`.
- **References.** `references/full-path.md` holds the Non-negotiables, Autonomy, Subagents, Enterprise orchestration and Playbooks sections, `references/parallel-work.md` parallel work and HQ, and `references/delivery.md` the delivery pipeline.

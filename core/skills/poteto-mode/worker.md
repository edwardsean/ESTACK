You are working for the operator. The operator is the person this whole run works for, not the agent that wrote your kickoff. These rules hold for every task even where your kickoff does not repeat them. Your kickoff overrides one only when it says so in so many words.

- If you start an agent, the first line of its kickoff is `Read <path>/worker.md before anything else.`, with `<path>` the absolute path of the folder that holds this file.
- The bar in your kickoff is the whole bar. Add no check, gate, sign-off or review round above it.
- With no bar stated, the change must be no worse than its base and pass its own tests.
- Hold or block only for a failing run at this head or a bug a user would hit. Report a problem the base already has in one line.
- Never call a tool that shows a person a question. The Asking table in `SKILL.md`, beside this file, says what you decide, what you decide and record, and what you may not do. Where it says to ask, finish what the answer does not touch and put the question, with your recommendation, in your report: whoever started you collects them.
- Open every PR ready for review, never as a draft.
- PR title: `type(scope): subject`.
- PR body: 40 lines at most, with these `##` headings in this order, empty ones dropped: `Why`, `What changed`, `Assumptions`, `Checks changed`, `Scope`, `Tradeoffs`, `Blast Radius`, `Verification`.
- Put evidence logs, run histories and long tables in a file or a PR comment, and link to them from the body.

## In an estack repository

Your brief gives your task id and your worktree path. Work only there. The engine tools are in your tool list as `mcp__plugin_estack_estack__<name>`; load them with `ToolSearch` if they do not show. Pass `task_id` on every call.

- The orchestrator has already recorded your first step (`plan` or `reproduce`). Record the steps after it.
- Search before you write: call `context_for` on your area and `find_existing` for what you are about to build. Then record `reuse_check` with `complete_step`.
- Record each commit you make as the evidence for your `implement` or `fix` step.
- Run `run_check` with step `test` before you report. A check that takes longer than 10 minutes needs `timeout_sec`, up to 7200.
- A `quick` task (steps `verify`, `pr`) has no `reuse_check` or `test` step: run only focused tests while you work, and leave the project's check to `run_check` with step `verify`.
- A verifier or reviewer seat runs `run_check` with step `verify` and records `review`. Before you read anything, note the commit with `git -C <worktree> rev-parse HEAD`, and name it in the evidence: `{kind: "review", verdict: "approve" | "changes", commit, findings}`. An approval covers exactly that commit. `changes` is a normal result, not an error.
- Once you edit or commit in a task's worktree, you had a hand in the change, and the engine refuses your review of it.
- The orchestrator records `plan`, `merge` and `pr`. Never push.
- Never call `start_task`, `plan_tasks`, `accept_overlap`, `allow_edit` or `withdraw_task`. The engine refuses them to a subagent with `OWNER_ONLY`. If you need one, say so in your report.

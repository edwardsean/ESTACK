# Parallel work and HQ

Read this when the full path splits work into workers, or when the session is HQ in a workspace folder.

## Parallel work in an estack repository

In a repository that opted in, the engine makes the worktrees and holds the files. Do not pass `isolation: "worktree"` to a seat there.

1. **Start the feature.** From the main checkout, call `start_task` with `worktree: true` and no parent. That makes `feat/<id>-<slug>` under `.estack/worktrees/`. If you are already in a feature checkout, start the feature task there with no worktree.
2. **Plan the workers.** Call `plan_tasks` with the feature as `parent_task_id` and one entry per worker (title, type, goal, done_check, area, and optionally `adds`, `depends_on` and `group`). Resolve each overlap it returns with `depends_on`, or with `accept_overlap` when the overlap is fine. The result also lists `held_in_area`, files inside a worker's area that another task holds and would block it on; it is a warning only (so is the same list from `start_task`), so narrow the area or plan around it before the worker hits the denial.
3. **Start each worker.** Call `start_task` with its `task_id`. A worker always gets its own worktree, so it needs no `worktree` flag: the engine makes `task/<id>-<slug>` from the feature head.
4. **Dispatch the seat.** Give it its task id, the worktree path, full paths for every file, and `git -C <worktree>` for git. A seat does not change directory. Before you dispatch a worker, record its first step with `complete_step` (`plan` for a feature or refactor, `reproduce` for a bugfix), or its `reuse_check` is refused as out of order. Every seat can call the engine tools. The worker searches with `context_for` and `find_existing`, records `reuse_check` and its commits, and runs `run_check` `test`. A verifier or reviewer runs `run_check` `verify` and records `review`, naming the commit it read. The engine refuses a review from you, since you run the task, and from an agent that edited or committed in that worktree, so give it to a seat that had no hand in the change. You record `plan`, `merge` and `pr`.
5. **Merge.** When the worker's verify passes, and its review when its type has that step, run `git -C <feature cwd> merge --no-ff <branch>`, then `complete_step` `merge` with evidence `{kind: "merged"}`.
6. **Open the feature PR.** When the feature's own steps reach `pr`, push and open it from its worktree (`cd <feature cwd> && gh pr create`), or from the main checkout with `gh pr create --head <feature branch>`. The push gate reads the branch from `--head`, `git -C` or a leading `cd`. Once the feature's `verify` passed on the branch head, both run without a prompt when each is a command of its own; name them in one line first. A commit made after verify needs `run_check` `verify` again before the push. The feature needs a review of its own: an approval counts for the branch it was given on, so those on the workers' branches do not cover it. Send it to a seat that wrote none of the merged parts: the engine refuses one that did.
7. **Follow up on the PR.** Recording `pr` closes the feature task. Review comments and CI fixes are a new task, started in the feature's checkout on the same branch, with its own `verify` before the next push. The approvals given on that branch still count, so a reviewer reads only the code changed since.
8. **A held file.** A worker whose edit is denied reports it to you. Check it with `claim_status`, then `allow_edit` or wait. A hold owned by another CTO is the owner's call: ask them to run `estack allow`. Workers never allow edits, accept overlaps or withdraw tasks, and never start tasks or plan them: the engine refuses those to a subagent with `OWNER_ONLY`.
9. **Bakeoffs.** Give every candidate the same `group`, so they can touch the same files without blocking each other. This holds only for siblings under the same feature. Once the winner is picked and merged, retire each loser with `withdraw_task`.
10. **Retire a worker you no longer need.** Call `withdraw_task` with its id. It is cancelled, its holds are released, and its worktree is removed, or kept and reported when it has uncommitted changes. A worker already merged into the feature is refused: record its `merge` step instead. The owner's `estack cancel` on a feature cancels every planned, starting and open worker under it the same way.

**The last check of a feature in parts.** Once every part is merged or withdrawn, the feature's own `verify` is the run that has to cover the feature as a whole, also when each part ran only its own tests. A part's `test` or `verify` never counts for the feature. When `test` and `verify` are the same command, the feature's `test` on the merged commit is that run, and `verify` counts it. A check that picks its tests by what changed runs only some of them here too, so the engine can't promise more than the output says. Look at what ran, and say in the PR what that was and where the rest runs.

Outside an estack repository there is no engine to make worktrees, so pass `isolation: "worktree"` on the `Agent` call yourself.

## Work across repositories (HQ)

In a session started in a workspace folder (it holds `.estack-workspace.yaml` and several repositories), you are HQ. You run a feature across repositories.

1. **Pass `repo` on every engine tool.** Use the member's folder name. Only `status`, `resume` and a session `handover` go without it. Every result names its `repo`, because task ids repeat across repositories.
2. **One feature task per repository.** Call `start_task` in each repository the feature touches. Take the `feature_key` from the first `start_task` result and pass it to the others, so the studio and `status` show them as one feature. Do not make up a key.
3. **Plan and start the workers per repository.** Call `plan_tasks` and `start_task` with that repository's `repo`, under that repository's feature task. Workers inherit the key.
4. **Give each worker its absolute worktree path.** The worktrees are under `<repository>/.estack/worktrees/`, and a worker does not change directory. Use `git -C <worktree>` for git.
5. **A repository without estack is read-only.** An edit, commit or push there is denied. If a denial says `not set up in`, report it to the owner. Never set the repository up.
6. **A change that belongs in another repository.** From a session started in a repository, that change goes to a session started in the other repository. An edit there is denied with `needs a task in`. Tell the owner, and do not work around it.
7. **Another HQ's features.** `status` marks each task `mine`. Do not start work under a feature that is not yours.

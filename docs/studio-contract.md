# estack studio contract

What estack studio relies on from estack. If a change touches anything listed here, estack messages the studio before the PR and updates this file in the same PR.

State as of amendment 8 (every change reviewed). Schema version 6, reader version 1: amendments 4 to 8 have no migration, and nothing they change alters the meaning of an existing column or value, so neither version moves. Everything they add (event kinds, an error code, a policy key, CLI output) is listed below as new. `estack capabilities --json` tells an old engine from a new one.

The same holds for `check-fingerprint` (what a check's row says about the run): new payload fields only, no migration, both versions as before. Two fields that were there keep their meaning and can hold something they held less often. `output_tail` is still the end of what the run printed, now of each output by itself, and `head_sha` is still null when nobody can say which commit a run stands for, now also when a pass began on one commit and ended on another. An older engine can write into the same database: its rows lack the new fields, and that is never read as "the same" or as "changed".

## Rules for both sides

- The studio opens `state.db` read-only. It never writes to it.
- The studio changes estack state only through the CLI commands listed below.
- Any change to an item in this file is announced to the studio before the PR. Adding a column, an event kind or a payload field is announced too, even though `SELECT *` readers should survive it.
- Renaming or removing anything here, or changing what a value means, also bumps `meta.reader_version`. `meta.schema_version` counts every migration, including ones that only add.
- Disagreements go to the owner.

## When the hooks act

- The session's start folder is `CLAUDE_PROJECT_DIR`, then the hook input's `cwd` when that is not set. Claude Code also passes each hook a `cwd`, which can differ from the start folder; it is where a command or tool call runs.
- A session is active in a repository when the start folder resolves, through `git rev-parse --git-common-dir`, to a main checkout that has `.estack/policy.yaml`.
- A linked worktree resolves to its main checkout, wherever it sits. The studio starts floors in `<repo>-wt/<slug>`, and estack checks them like any other worktree.
- A workspace is a folder that is not inside a git repository and holds `.estack-workspace.yaml`. The marker wakes the hooks for a session started in the workspace folder (an HQ session) and for a session started anywhere inside it: a member repository, a floor in `<repo>-wt/<slug>`, or a folder that is not a repository, such as `<workspace>/docs`. The hook script looks for the marker in the start folder and up to 3 folders above it. When several of those folders hold one, the outermost is the workspace, so a marker made inside a workspace changes nothing.
- A workspace's members are the folders one level below it whose `.git` is a folder (main checkouts). A linked worktree, a submodule or a separate git dir has a `.git` file instead and is not a member; a linked worktree belongs to its main checkout's member.
- A session started inside a workspace in a folder that is not a repository has no repository of its own and can't start tasks. Its edits in a set-up repository get the `needs a task` denial and in a member without estack the `not set up` denial (below); its Bash commands meet the built-in denies and the rules of the set-up repository their folder names; its other session hooks say nothing; and the estack MCP tools refuse its calls (`NOT_A_REPO`).
- In an active session, each call is checked against the repository it touches (the file's repository for an edit, the command's folder for Bash), whichever repository the session started in.
- Anywhere else (not a git repository and no marker, or a repository without estack), every hook does nothing, with one exception: when the start folder is such a place, each call falls back to its own `cwd`, and is checked as from a session started in the `cwd`'s repository when that repository is set up or inside a workspace. For a set-up repository, that is what the hooks did before workspaces.

- **A floor whose checkout lacks the policy is gated.** The policy is read from the main checkout, so a studio floor (a linked worktree) is covered even when `.estack/policy.yaml` is not committed in the floor's own checkout, and so is a session started in a subfolder. The studio's pre-flight refusal for that case is no longer needed. Without a hook-able repository nothing starts Node; the cost there is one git call.
- **Fail closed.** The PreToolUse entries for file tools, Bash and the estack MCP tools block the call when the hook times out or errors (`onFailure: "block"`, Claude Code 2.1.295 or later). Every hook has 120 seconds, and one git call inside it 20: a call that takes longer is ended, and at a gate that is a refusal. A busy `state.db` gets one bounded retry; if it is still busy the denial says the database is busy and to retry the call (wording not fixed). `Read` and `Grep` still fail open.

## The session-start lines

SessionStart's context (`additionalContext`) starts with one fixed line, on every source (startup, resume, clear, compact), and it is always the first line:

- `estack: hooks active in <main checkout path>` in a repository session. A subfolder, a linked worktree or a studio floor names its main checkout.
- `estack: hooks active in workspace <workspace path>` in an HQ session, and in a session started inside a workspace in no repository. For the second kind of session it is the only line of the context (it printed nothing before).

The studio reads the line's presence as "the gates are live". The agent is told that in a repository with `.estack/policy.yaml`, a session without the line has no working gates; it reports that and does no gated work. A repository that is not set up prints nothing.

## Where things are

- The database is `<main checkout>/.estack/state.db`. One per repository. Linked worktrees share the main checkout's database. The main checkout is the parent of `git rev-parse --git-common-dir`.
- A repository has estack set up when `<main checkout>/.estack/policy.yaml` exists.
- The policy's `task_types` maps each task type to its ordered list of step names. `estack init` writes `feature`, `bugfix`, `refactor`, `spike` and, since amendment 5, `quick: [verify, pr]` (a small, clear change, checked once). The engine supplies that `quick` when a policy has no `quick` key, so a repository set up earlier has it too; a policy's own `quick` wins.
- Engine worktrees sit under `<checkout>/.estack/worktrees/<id>-<slug>`. `<checkout>` is the CTO session's checkout: a studio floor when the studio started that session. From an HQ session, `<checkout>` is the member's main checkout, because HQ has no checkout of its own in a member. Only paths with `/.estack/worktrees/` in them are estack's; `estack status` reports no others as stray. The studio's own `<repo>-wt/` and `<userData>/plans/` are never touched.
- The studio treats two places as part of a floor, so editing in them never raises its "Edit outside this floor" card:
  - `<floor checkout>/.estack/worktrees/`, where phase 6 workers live;
  - `<main checkout>/.claude/worktrees/`, used by Claude Code's `isolation: worktree`. That location is Claude Code's choice, not estack's.

  Any change to where estack puts workers is announced.

## Schema version

`SELECT value FROM meta WHERE key = 'schema_version'` returns a text number. It is `'6'` after phase 7 (migration 6 adds `tasks.feature_key`) and was `'5'` before it. It keeps counting migrations, including ones that only add a column, so the studio does not gate on it.

`SELECT value FROM meta WHERE key = 'reader_version'` returns `'1'`. It is bumped only when a change would mislead a read-only reader: a rename, a removal, or a changed meaning. The studio refuses a newer `reader_version`, not a newer `schema_version`: a studio that finds a higher `reader_version` than it knows should say "this estack is newer than this studio" instead of guessing.

## Tables

Times are ISO 8601 text. `*_json` columns hold JSON text. Booleans are 0 or 1.

**tasks**
- Columns: `id`, `title`, `type`, `goal`, `done_check`, `status`, `branch`, `cwd`, `base_sha`, `created_by`, `created_at`, `parent_id`, `task_group`, `feature_key`.
- `status`, all values:
  - `planned`: made by `plan_tasks`; `cwd` and `branch` are empty, and there is no worktree yet;
  - `starting`: `start_task` is making the worktree. A crash can leave it; the engine recovers it as stale;
  - `open`;
  - `done`;
  - `cancelled`.
- `parent_id`: set on a worker task and pointing at its feature task; null on a feature task. Use it to build the tree.
- A worker is `done` once its `merge` step is done. That means merged into the feature branch, not into main.
- `cwd` is the absolute path of the task's checkout.
- `task_group` is the bakeoff group. It is null otherwise.
- `feature_key` links the tasks of one feature across repositories. It is null on tasks made before schema 6.
  - Format: `^[a-z0-9][a-z0-9-]{2,63}$`.
  - A feature task takes the key it was started with, or one the engine makes from the title plus six hex digits. A worker has its feature's key.
  - It links tasks only and enforces nothing. A key already used by another session's feature in any member is refused (`KEY_TAKEN`), so two HQ sessions' features never merge in the studio's view.

**task_bindings**
- Columns: `task_id`, `session_id`, `agent_id`, `role`, `bound_at`.
- Rows are only ever appended. The studio reads them in rowid order.
- `role` is `cto` or `worker`.
- A CTO has a `cto` row on every task it starts, workers included, not on the feature task only (this corrects the earlier wording; the engine always did this). Recognise a worker task by its `parent_id`, not by its binding role. An HQ session is bound as `cto` in each member's `state.db` where it starts a feature.
- `resume` with a feature's `task_id` also binds the caller to that feature's open workers (a `cto` row on each, as a session handover's resume does), so a fresh session recovering a feature needs one call. Bindings still only append: the old session keeps its rows.
- A worker's `worker` row has the CTO's `session_id` (a worker is a subagent in that session) plus its `agent_id`. It is written the first time that agent acts on the task, so a worker task can have no binding yet.

**steps**
- Columns: `task_id`, `name`, `ordinal`, `status`, `done_at`.
- `status`: `pending`, `in_progress`, `done` or `skipped`.
- A worker's step list ends in `merge`, where a feature ends in `pr`.
- A task's steps can change while it is open (amendment 8): the engine adds a `review` step, opens a `done` one again, and deletes one it added. See `review_required` and `review_dropped`.

**evidence**
- Columns: `id`, `task_id`, `step`, `kind`, `ok`, `payload_json`, `recorded_by`, `recorded_at`.
- `kind` is fixed by the step:
  - `note`: plan, explore, report, reproduce, reuse_check;
  - `commit`: implement, fix;
  - `command`: test, verify;
  - `review`: review;
  - `pr`: pr;
  - `merged`: merge.
- `ok` is 0 for evidence recorded as failed, for example a failed check or a review with `changes`. An `ok` of 1 does not say that the step is done: an approval of a commit the branch has moved on from is `ok` 1, and its step stays open. `steps.status` says whether a step is done.
- Payload by kind:
  - `note`: `{text}`. A `reuse_check` note made while the code map is on also has `queries[]`, the ids of the `code_queries` rows it cites.
  - `commit`: `{sha}`.
  - `command`: `{command, ok, exit_code, timed_out, duration_ms, output_tail, covered, head_sha, scripts, script_changed, uncommitted}`, and on some rows `flaky`, `changed_while_it_ran`, `limit_ms`, `printed_too_much` or `counted_run`. The new ones are absent on rows of an older engine.
    - `verify` can have several `command` rows after its step is `done`: while the task is open, `run_check` with `verify` may run again after new commits. A passing row records the new `head_sha`; a failing one is `ok` 0 and leaves the step `done`. The push gate uses the newest passing row, and (amendment 6) denies the push when a newer row failed on that same `head_sha`: `gate_denied` with reason `unverified`. So a failed newest `verify` row matters even when its step is `done`. One `run_check` can write two rows (amendment 6): the first failed verify on a commit is run once more. A passing row whose commit also failed carries `flaky: true` in its payload. New: a failure of the same command counts from every task on that commit, as `verify` or as a `test` that began with nothing uncommitted, and also when it came while the passing run was still at work. A run that a time limit cut off counts only when it had more time than the passing one took. One that printed too much counts only when it ran the same `scripts`: a check that was made quieter since then has not failed. A `pr` row carries `checks_changed: [{file, why}]` when the branch changed its own checks (amendment 7); the `pr` step is refused with `BAD_EVIDENCE`, and no row is written, until the PR's "Checks changed" section names each file. Read the newest `verify` evidence, not the only one. A new commit that changes code opens `review` again (amendment 8), at the next passing `verify` or at the `pr` step.
    - Two runs of one step can be at work at the same time. New: each leaves its row, also when the other one finished the step first, so `test` can have rows after its step is `done` too. The newest run decides. So when `test` and `verify` are the same command, a `test` that began on exactly the commit on which `verify` has passed, and then ended later without a pass, is written as a `verify` row: the push is denied until `verify` passes again. Only a task that was closed meanwhile, or a step the owner skipped, takes no row; the refusal then says how the run ended.
    - `verify` refuses to run (`BAD_EVIDENCE`) while tracked files in the task's worktree have uncommitted changes, or (amendment 6) while git lists an untracked file it does not ignore, files under `.estack/` aside, so every row's `head_sha` is the commit that was tested.
    - `exit_code` is a number, or null when the process was killed.
    - `counted_run`: New (`check-fingerprint`). The id of an earlier evidence row. This `verify` did not run: when `test` and `verify` are the same command, a `test` of the same task that passed on this very commit, with nothing uncommitted from its start to its end and with the same scripts, stands for it. The row has everything a real one has, with the marks of that test. Its `duration_ms` is null, since those minutes stand in the row of the test: a reader that says how long the check takes, or adds minutes up, passes over it. Asked for once more on the same commit, `verify` runs. Absent: the check ran.
    - `timed_out`: a time limit cut the run off, so it neither passed nor failed. The row then has `limit_ms`, that limit (New, absent on rows of an older engine).
    - `printed_too_much`: New (`check-fingerprint`). `true` when the run was stopped because one of its outputs passed 64 MB, the most the engine reads. It neither passed nor failed either, although `timed_out` is false. Absent on every other row. An older engine wrote such a run down like a failure, with `exit_code` null.
    - `output_tail` is one text of at most 4000 characters: the end of stdout, then the end of stderr. When both printed something, a line `--- stderr ---` stands between them, and a part that was cut begins with `[<n> letters cut]`. Rows of an older engine hold the last 4000 characters of the two joined.
    - `covered`: New (`check-fingerprint`). The lines in which the run's own output says how many tests ran, failed or were left out, word for word and in their order, also when it passed (`["3 failed", "409 passed (1.2m)"]`). Empty: the output gives no number, so it doesn't tell what was covered. Absent: an older engine, nobody looked. It never says what the check should have covered. Of more than 12 such lines the ones that name a failure stay, and the last entry says how many are missing.
    - `head_sha` is the commit the check ran on, or null when git couldn't say. New: it is null too on a run that passed while the branch moved to another commit, since that pass is proof for neither. The row stays `ok` 1, and `changed_while_it_ran` names both commits. A run that failed keeps the commit it began on.
    - `scripts`: New (`check-fingerprint`). The fingerprint of the check, together with `command`: `[{file, sha256, after?}]`, each script the command starts by itself, as the run in the task's own folder found it, also after a `cd` and through links. `file` is its path from that folder, or the whole path of a script that lies outside of it. `sha256` is its content right before the start, null when nobody could read it, or when it is a compiled program. `after` is there only when its content was another one after the end (null: gone by then). What a script starts in turn is not seen. Neither is what stands behind `npm test`, `make` or a module, an installed tool, a file that a build writes, or one that `source` reads in from outside the folder: such a command has an empty list.
    - `script_changed`: New (`check-fingerprint`). Three answers. `true`: the run was made with a content of a script that the owner doesn't know yet, or a script changed while it ran, or one that could be read before can't be read any more. `false`: each script has a content the owner knows. `null`, or absent on a row of an older engine: nobody looked, or nobody could: the command starts no script by itself, or it can't be read. So only `false` says that the check is the same. The owner knows the content that was written down first in this repository, and each one they said yes to (`approved`, below). Every row of a run with another content has the mark, in whatever task, part or session, until they do. A row without `scripts` is never compared with. The policy's command for `verify` counts like a script, under the name `commands.verify in .estack/policy.yaml`: another one than the first, or than one they said yes to, is a change. It isn't in `scripts`, since the row has its `command`.
    - `uncommitted`: New (`check-fingerprint`). How many files were changed and not committed, or untracked and not ignored, when the run began (untracked ones under `.estack/` aside). 0: the folder held exactly the commit. It is always 0 for `verify`; a `test` may run on uncommitted work and still names the commit below it as `head_sha`. Null: git gave no answer. Absent: an older engine, nobody looked.
    - `changed_while_it_ran`: New (`check-fingerprint`). `{files, names[], from?, to?}`: how many files changed between the start and the end, each counted by itself, the first ten by name; `from` and `to` are the two commits when the branch moved. Absent on a row with `uncommitted`: nothing changed. Null: nobody could look. It says only what is known. It is no failure, refuses nothing and makes no later pass flaky. Files that git ignores are never in it, although the check may use them.
  - `pr`: `{url, head_ref}`. `url` is the pull request's https URL; `head_ref` is its head branch, as gh reports it.
  - `review`: `{verdict: "approve" | "changes", findings, head_sha}`. `head_sha` is the commit the reviewer says it read (amendment 8). An approval always has one and covers exactly that commit. A `changes` review may name none: then it is the branch's head at that time, or absent when git can't read it. Several rows are normal. `changes` can come at any time while the task is open, also after an approval, and it opens the step again. Approvals count for the branch, so a later task on it can close with no `review` step of its own.
  - `merged`: `{head, into}`. `head` is the worker's merged commit; `into` is the feature branch.

**events**
- Columns: `id`, `at`, `actor`, `kind`, `task_id`, `payload_json`.
- `actor` is `<session_id>/<agent_id>`, or `<session_id>/main` for the session itself. The engine's own entries use `engine`, `hook`, `owner` or the map actor as the session_id part.
- Kinds and payloads are listed below.

**handovers**
- Columns: `id`, `kind`, `task_id`, `from_session`, `created_at`, `auto`, `body_json`, `consumed_by`, `consumed_at`, `checkout`.
- `kind` is `task` or `session`.
- `checkout` is the worktree top level the handover was saved from. It is null on rows saved before schema 4.
- A session handover from an HQ session has `checkout` set to the workspace root. It is written into each set-up member where the session holds tasks, or into every set-up member when it holds none. Each row has the same goal, plan, decisions and questions, and that member's tasks. `handover_saved` is logged in every member a row is written to, with that member's row id.
- An older waiting HQ row of the same session is superseded by a newer save: it is marked consumed, with `consumed_by` set to the saving session (`<session_id>/main`, as for any consume).
- **Offers.** What SessionStart tells a session about waiting rows (`auto` is the column):
  - An automatic row (`auto` = 1, written by PreCompact) is offered only to the session that was compacted, through SessionStart with source `compact`. It is never offered to another session and never put in a "call the resume tool now" line. `estack handovers` lists it marked `auto`; the owner or the studio can still resume it by `handover_id`.
  - In a repository session, one waiting manual row for its own checkout from a session quiet for 10 minutes is offered with "call the resume tool now" (the `/clear` flow). Several, or one whose session was active in the last 10 minutes, are listed by id and the agent is told to ask the owner which, then resume with `handover_id`.
  - In an HQ session, waiting workspace rows are only listed (each group as `<repo> #<id>` per member row, the saving session, age and goal), ending with this fixed line: `estack: workspace handovers are waiting; resume one only when the owner or the studio names it (resume with repo and handover_id).` The agent is never told to resume on its own.
  - A quiet manual handover saved in a repository is still offered; only automatic rows and HQ rows lost the "resume now" wording.
- `body_json`:
  - all bodies have `kind`, `auto`, `created_at`, `from_session`, `decisions[{what, why}]` and `open_questions[]`;
  - a task body adds `task{id, title, type, goal, done_check, branch, cwd, base_sha}`, `steps[{name, status, evidence[{kind, ok, summary}]}]`, `next_step`, `commits[]`, `files[]` and `git_error?`;
  - a session body adds `goal`, `plan[]`, `files[]` and `tasks[]` (task bodies).

**approvals**
- Columns: `id`, `task_id`, `action`, `command`, `decision`, `by`, `at`.
- `decision` is `approved` or `override`.

**claims**
- Columns: `id`, `task_id`, `kind`, `target`, `status`, `at`, `released_at`.
- `kind` is `file` or `new_symbol`. `target` is a repository-relative path for a file, or the helper's name.
- `status` is `active` or `released`.
- A `new_symbol` claim (a name taken with `claim_symbol`) is freed only by `release --task <id>` or when its holder closes. `allow --task <a> --with <b>` accepts an overlap and does not free a name.

**claim_grants**
- Columns: `id`, `claim_id`, `task_id`, `path`, `reason`, `by`, `at`, `outcome`, `outcome_at`.
- `outcome` is null until it is known. Then it is `conflict`, `holder_failed` or `clean`.

**Also present, not yet relied on by the studio:** `task_areas`, `task_deps`, `plan_items`, `overlap_accepts`, `code_queries`, `duplicates`. They are listed so a change to them is still announced.

## Event kinds and payloads

In every row, `task_id` is the event's own column. Payloads:

**Tasks**
- `task_planned`: `{title, area[], adds[]}`
- `task_started`: `{type, title, branch, feature_key, workspace}`. `workspace` is the HQ session's workspace folder, or null.
- `task_claimed`: `{from: "new" | "planned"}`
- `task_released`: `{}`, or `{from: "new", stale: true}` when a stale start is recovered
- `task_withdrawn`: `{}` or `{from: "open"}`
- `task_merged`: `{into}`. For a worker it is logged when its `merge` step is recorded. For a feature it is also logged when the engine learns the feature's PR is merged into the default branch (`into` is that branch). That is lazy: it happens during `status` (any path that refreshes status) or `start_task`, so there is no promise about timing. It applies only to a feature that is `done` and still has active claims or an engine worktree, so a feature with no claims and no engine worktree may never get one.
- `task_cancelled`: `{reason}`, plus `feature` (the feature's id) on a worker cancelled by the feature's cascade
- `dependency_finished`: `{depends_on}`

**Steps and evidence**
- `evidence`: `{step, kind, ok}`. A check logs it on every run. A review logs it when the step stays open: `ok` is false for `changes`, and true for an approval of a commit the branch has moved on from.
- `review_required`: `{files[], reopened}`. New (amendment 8). The branch changes code (narrowed by the policy's `review_paths`, all of it by default) that no reviewer has approved yet, or a reviewer asked for changes after an approval (`files` is then empty). The task now has a pending `review` step before `pr`: added when its type has none, or moved there when its type puts it later (`reopened` false; later steps move up one `ordinal`), or a done one set back to `pending` (`reopened` true). `files` holds at most 50 names. So a task's steps can grow, and a `done` review can become `pending`.
- `review_dropped`: `{}`. New (amendment 8). Nothing on the branch needs a review any more, so the engine deleted the open `review` step it had added, and the row is gone from `steps`. A task type's own `review` step stays. When the task has an approval to show, the step is set back to `done` instead, with a `step_done` whose `kind` is `review`.
- `wrote_code`: `{}`. New (amendment 8). The event's `actor` had a hand in the task's change, so the engine refuses its review, on this task, on a later one on the same branch and on the feature it is a part of. Logged once per task and actor, on every open task in that checkout, when an edit in the task's worktree is let through (one to an exempt path aside) or a command that commits there (`git commit`, `am`, `apply`, `cherry-pick`, `revert`) is about to run. It does not prove that a file changed.
- `step_done`: `{step, closed}`, plus `kind` when the evidence wasn't a check run
- `step_skipped`: `{step, reason, closed}`

**Worktrees**
- `worktree_created`: `{path, branch, base, reused?}`
- `worktree_setup_failed`: `{output_tail}`
- `worktree_failed`: `{error}`
- `worktree_removed`: `{path, branch, branch_deleted}`
- `worktree_kept`: `{path, reason}`

**Claims**
- `claim_taken`: `{path, claim_id, from_grant?}`
- `claim_denied`, for a file: `{path, holder, claim_id, holder_feature_key, requester_feature_key, tool_use_id}`. The requesting task is the event's `task_id`; `holder` is the holding task's id. `tool_use_id` is null when the denial didn't come from a hook call. The feature keys are null for a task without one.
- `claim_denied`, for a symbol (`claim_symbol` found another task's claim): `{symbol, file, holder, claim_id, holder_feature_key, requester_feature_key, tool_use_id}` with `tool_use_id` null, in place of `path`.
- `claim_granted`: `{path, holder, by}`
- `claim_passed`: `{claim_id, kind, path, from, to}`
- `claim_released`: `{claim_id, kind, path, reason?}`
- `symbol_claimed`: `{name, file, claim_id}`
- `grant_outcome`: `{grant_id, outcome}`
- `overlap_found`: `{a, b, ...}` (the overlap record)
- `overlap_accepted`: `{a, b, reason, by, owner}`

**Approvals and overrides**
- `ask`: `{tool_use_id, action, command}`. `tool_use_id` can be null. The studio matches it to the SDK's tool_use_id to tell estack's asks apart from other prompts.
- `approved`: `{tool_use_id, action, scripts?}`
- `scripts` on `ask` and `approved`: New (`check-fingerprint`). Only on a push whose question named a changed check: `[{file, sha256, after?}]`, as in the evidence, also for a script that only the task's `test` runs. `commands.verify in .estack/policy.yaml` as a `file` is the policy's command, with the sha256 of its text. On `ask` it says what the owner is being asked about, on `approved` what they said yes to. Exactly these contents are known from then on. An `ask` without its `approved` (a no, a question that was interrupted, a push that failed) changes nothing, and neither does a yes to a question that didn't name the check.
- `override`: `{action, reason}`
- `auto_allowed`: `{tool_use_id, action, command, task_id, head_sha}`. New. A push or `gh pr create` the PreToolUse hook let through with no prompt because the task's newest passing `verify` ran on exactly the commit being pushed (`head_sha`). It writes no `ask` event. `task_id` is also the event's own column. Logged once per tool call.
- `gate_denied`: `{tool_use_id, action, command, reason}`. New. A push the hook denied under the verified-push rules. `reason` is one of `unverified` (no verify evidence, or no task on the branch), `changed_commit` (a commit was added after verify) or `default_branch` (a push into the default branch). `task_id` is the task on the branch, or null when there is none and always null for `default_branch`. Logged once per tool call. A denial for another reason (a worker's push, a built-in deny) is not a `gate_denied`.
- `edit_denied`: `{path, reason, checkout}`. New. An edit the PreToolUse hook refused. `reason` is `no_task` or `protected`; `path` is relative to the checkout (at most 500 characters), `checkout` is relative to the main checkout (`.` for the main one). `task_id` is always null. The same refusal by the same agent within ten minutes is one row. It is left out when the database is busy, and it doesn't count as activity of its session.
- `git_denied`: `{hook, reason, checkout}`. New. What estack's git hooks refused. `hook` is `pre-commit` or `pre-push`; `reason` is `no_task`, `protected`, `held`, `default_branch`, `other_name`, `changed_commit` or `unverified` (also for a commit that passed with a changed check when no question named it, as a branch or under a tag, such as a push inside a script). The actor is `git/main`, `task_id` is null, and the ten minutes apply here too.
- `override_used`: `{approval_id, ref}`. Unlike `override`, it carries no `action` and no `reason`.
  - The `approvals` row that `approval_id` names gives the `action`.
  - The reason is stored only on the `override` event written when the owner recorded that override. That approvals row has `command` = ''.

**How an ask reaches the studio.** The studio relies on this order and wording.
- When the PreToolUse hook answers "ask", it writes the `ask` event, with the call's `tool_use_id`, before it returns. By the time the SDK's `canUseTool` fires for that `tool_use_id`, the event is in `state.db`.
- **A verified push no longer produces an `ask`, so no approval card appears for it.** When `git_push` (which covers `gh pr create`) is in `actions.auto_when_verified` (the default `estack init` writes) and the task's newest passing `verify` ran on the pushed commit with a check the owner knows (`scripts`, above), the hook allows the call and writes `auto_allowed`. A push of unverified or changed code is denied (`gate_denied`), and an agent's push into the default branch is always denied, whether it names the branch, uses `HEAD:main` or runs from a task that sits on it. Only a command that sends the one verified branch, under its own name and without forcing, runs on its own: a second refspec or push, `--tags`, `--follow-tags`, `--all`, `--mirror` or `--prune`, a force (`--force`, `-f`, `--force-with-lease`, `--force-if-includes`, a `+` refspec) or a remote branch of another name (`feat/x:production`, `HEAD:production`), asks. Still asks: a tag push (including one by a `refs/tags/` destination), a remote branch deletion, a force push, a push into a branch other than its own, a verified push in a repository with no default branch to check against (origin/HEAD not set, and no `main` or `master`), a task whose `verify` the owner skipped, merge, deploy, publish and migration, and a verified push of `git_push` kept under `ask` in an older policy. The git pre-push hook refuses an agent push of a local branch into a remote branch of another name (a refspec or the branch's upstream config), unless an owner override is in place. An unverified or changed push is denied, whatever the policy lists. An owner override turns any push denial into a prompt. Workers never push (they merge into their feature).
- The reason text the hook returns with "ask" has one of these shapes (the studio's fallback match; the tail of the push ones is not fixed):
  - `<action> needs the owner's approval (pattern <p>)`;
  - `<action> (pattern <p>) allowed once by an owner override (approval #<n>); the owner must confirm`;
  - `<action> (pattern <p>) for task #<n> "<title>": <why>`, where `<why>` is `verify passed on <sha>, the owner must confirm`, `verify passed on <sha>, but the command sends more than that branch, so the owner must confirm` or `the owner skipped verify, so the owner must confirm`;
  - New (`check-fingerprint`): when the pushed commit passed with a check the owner doesn't know, `<why>` begins with `the check itself was changed (<files>), and the owner hasn't said yes to that yet. It passed on <sha> in that form`, in place of `verify passed on <sha>`, so that a reader who looks for those words doesn't show a green line. A script that only the task's `test` runs is told apart, since that test may have run on an earlier commit: beside a change of `verify`'s own check, `. The task's test passed with a changed script too (<files>)` follows, and without one the second sentence is `Commit <sha> passed verify, and the task's test passed in that form`. In the two shapes without a task the first sentence stands right behind the pattern, followed by `; `. Such a push asks under every policy that lists `git_push`, also where a verified one runs without a question;
  - `<action> (pattern <p>) pushes a tag; the owner must confirm` and `<action> (pattern <p>) deletes the remote branch <name>; the owner must confirm`.
  The old tail `verify is settled, the owner must confirm` is gone.
- The studio falls back to matching these when no event is found. Changing them is announced.
- An ask for a command run from the workspace folder is checked against every set-up member. It is recorded as an `ask` event in each member whose own verdict was that ask, all with the same `tool_use_id`, and PostToolUse records the approval (`approved`) in each of those members.
- A worker (a call with an `agent_id`) never gets "ask". It is denied with a note to report back to the orchestrator.

**When a stop is blocked.** The `Stop` hook (and `SubagentStop`, for a worker's own tasks) blocks once; the next stop, with `stop_hook_active`, goes through. A main session's `Stop` skips tasks a worker agent is bound to. From HQ each reason names the repository (`task <repo> #N`). Its reasons, one line per task:
- `task #N has <n> new commit(s) on <branch> but its <implement|fix> step has no evidence; record it with complete_step (kind commit) or say why not.`
- `task #N has uncommitted changes in <cwd> and its verify step is not done; commit them and run run_check with step verify, or say why not.` New (ruling L1). At `SubagentStop` (a worker's own task) the text is `task #N has uncommitted changes in <cwd>; commit them, or say why not.`, since a verifier runs verify, and it is not given beside the `run run_check with step test` reason for the same task. For a task with a `verify` step that is neither done nor skipped, when `git status --porcelain` in the task's checkout shows a tracked change or an untracked file that is not ignored. A task the commit reason already names is not named again. A git call that times out lets the stop through.
- `task #N: run run_check with step test before finishing.` (`SubagentStop` only.)

**Handovers**
- `handover_saved`: `{id, kind, auto}`. From HQ it is logged in every member a row is written to, each with that member's own row `id`.
- `handover_suggested`: `{session_id, task_id, step, ratio}`
- `context_unknown`: `{session_id, reason}`. The session's transcript did not say how full its context is, so no handover can be suggested. Logged once per session.
- `resumed`: `{handover, tasks[]}`

**Code map**
- `map_built`: `{checkout, ok, duration_ms, nodes, error?}`
- `map_first_denied`: `{tool, path}`
- `possible_duplicate`: `{new, existing, symbol}`
- `duplicate_dismissed`: `{id, reason}`
- `duplicate_check_done`: `{head}`

## MCP tools

- The server's name is `estack`.
- Each call's `actor` (`{session_id, agent_id?}`) must be stamped by the adapter's hook, as the Claude Code PreToolUse hook does for every estack tool. An unstamped call runs as session `unknown`, which owns no task. In a repository that is set up, an unstamped call means the PreToolUse hook did not run, so the gates are not live:
  - the tools that change a task (`start_task`, `complete_step`, `run_check`, `plan_tasks`, `accept_overlap`, `withdraw_task`, `allow_edit`, `claim_symbol`, `dismiss_duplicate`, `handover`, `resume`) fail with the new error code `HOOKS_OFF`, naming the likely causes (the plugin's hooks are not loaded, the session runs outside the plugin, a Claude Code change);
  - the read tools (`status`, `context_for`, `find_existing`, `who_uses`, `claim_status`) still answer, with a `warning` field in the result object saying the same (`hooks may be off: ...`). In an HQ session this holds for the whole-workspace path too: `status` without `repo` returns `{workspace, repos, warning}` once any member is set up. A reader of `status` results should treat `warning` as "the gates are not live".
- Tools the studio's prompts rely on: `start_task`, `handover`, `resume`.
- `resume` with a feature's `task_id` also binds the caller to that feature's open workers (see `task_bindings`).
- `start_task` for a task type with a `pr` step, called in a checkout that is on the default branch without `worktree`, makes the feature's branch and worktree as if `worktree: true` had been passed, and says so: its result carries `auto_worktree: true`. With `worktree: false` it is refused. In a repository whose default branch cannot be found (origin/HEAD not set, and no local `main` or `master`), `start_task` for a task type with a `pr` step is refused with `POLICY_INVALID`, naming `git remote set-head origin --auto` or creating `main`. A spike (no `pr` step) may still run on the default branch.
- **Subagents.** A call carrying an `agent_id` is refused with `OWNER_ONLY` ("report to your orchestrator") for `start_task`, `plan_tasks`, `accept_overlap`, `allow_edit` and `withdraw_task`. Every seat can reach the other eleven tools.
- **`estack tool <name>`** is internal: the MCP server's child process for one tool call, run with a token only the server holds. It is not for the studio, and fails outside the server. An agent's Bash is denied it, like `skip`, `cancel`, `override`, `allow` and `release`.
- Every tool takes `repo`: a member's folder name, or a path inside it.
  - In an HQ session (started in the workspace folder) `repo` is required, except for `status` (all members), `resume` without `task_id` (scans the members) and a session `handover` without `task_id` (written into the members the session works in).
  - In a repository session `repo` must be absent or name the session's own repository; anything else is `WRONG_REPO`.
- In an HQ session every result carries `repo`, since task ids repeat across repositories.
- `status` from HQ without `repo` or `task_id` returns `{workspace, repos: [...]}`. Each entry is `{repo, path, set_up: true, tasks, claims, kept_worktrees, stray_worktrees}`, or `{repo, path, set_up: false}` for a member without estack.
- Every task `status` returns has `mine`: true when the calling session owns it (bound as `cto` to it or its parent). This holds in any session.
- New error codes, in an error result of the form `<CODE>: <message>`:
  - `NO_REPO`: `repo` is missing in an HQ session, or names no member;
  - `NOT_SET_UP`: the named member has no estack;
  - `WRONG_REPO`: a repository session named another repository;
  - `HOOKS_OFF`: a task-changing tool was called with no stamped actor in a set-up repository (above);
  - `OWNER_ONLY`: also what a subagent gets for the five orchestrator-only tools above, besides the owner-only CLI refusals;
  - `NOT_YOURS`: `complete_step`, `run_check`, `claim_symbol` or a task `handover` on a task the session isn't bound to and doesn't own through its parent;
  - `KEY_TAKEN`: the `feature_key` belongs to another session's feature;
  - `BAD_INPUT`: includes a malformed `feature_key`, and (New) a `timeout_sec` of `run_check` over 7200, the longest check it takes. Left out, a run is cut off after 600 seconds. The server's `timeout` in the plugin's `.mcp.json` is 16200000 ms, more than twice the longest check, since a failed `verify` runs twice in one call: so long can one tool call stay silent.
- The other tools exist but no studio prompt names them yet: `status`, `plan_tasks`, `accept_overlap`, `withdraw_task`, `claim_status`, `allow_edit`, `claim_symbol`, `complete_step`, `run_check`, `dismiss_duplicate`, `context_for`, `find_existing`, `who_uses`.

## CLI commands the studio runs

**`estack allow --task <id> --path <path> --reason <text>`** (planned for the studio's W2). It:
- returns exit code 0 when it succeeds, 1 when refused (the message goes to stderr), and 2 for bad usage;
- prints plain text, or JSON with `--json` (below);
- works from any folder in the repository;
- refuses when `CLAUDECODE=1`. The studio unsets `CLAUDECODE` when it runs this command for an owner click, in case the app itself was started from inside Claude Code.

**`estack workspace init [folder] [--json]`**
- Marks `folder` (default: the current folder) as a workspace by writing `.estack-workspace.yaml`, and lists the members, set up or not. Run again on a workspace, it leaves the marker as it is and reports the members.
- It needs no owner check and runs even when `CLAUDECODE=1`: it only writes the marker. The marker is still the owner's decision, since it changes which rules apply to every session in and below the folder. It refuses a folder already inside another workspace (`<folder> is already inside the workspace <root>`); on a workspace's own folder it stays idempotent.
- It also refuses (`BAD_INPUT`) a folder holding a workspace up to 3 folders below it, since the new marker, as the outermost, would take that workspace over: `<folder> contains the workspace <inner>; a marker here would take it over. Remove <inner>'s marker first, or choose another folder`. The "Make it an estack workspace" click can get this refusal, so the studio shows its message. The scan does not look inside git repositories, dot-folders or `node_modules`. A folder that is already a workspace is not scanned.
- Hook rules, not the command's: an agent may run it only for its own start folder, and not when that folder is inside another workspace. Agents can't write, edit or remove `.estack-workspace.yaml` itself: file tools on it are denied, and so is any Bash command that names it or holds `.estack-w` (so a glob such as `cp .estack-w* ..` is denied too).
- Exit codes: 0 when the folder is a workspace afterwards; 1 when refused (inside a git repository, inside another workspace, holding a workspace, or no such folder), with the message on stderr; 2 for bad usage.
- With `--json` it prints one object on stdout. On success: `{"ok": true, "workspace", "created", "members": [{"name", "path", "set_up"}]}`. `workspace` is the folder's real path, `created` is true when this run wrote the marker, and `path` is a member's main checkout. On failure: `{"ok": false, "code", "message"}` on stdout (not stderr), and exit code 1. `code` is the engine's error code (`BAD_INPUT` for a refusal), or `INTERNAL` for a failure that isn't the engine's, such as a folder the marker can't be written to.
- Without `--json` it also prints Claude Code `permissions.deny` rules the owner can add to keep members without estack unreadable, for example `Read(./<repository>/**)`. It writes none of them.

**`estack allow` and `estack release`**
- `--json` prints one object on stdout. On success it is `{"ok": true, ...}`:
  - `allow --task <id> --path <path>`: `{"ok": true, "task_id", "path"}`;
  - `allow --task <a> --with <b>`: `{"ok": true, "task_id", "with"}`;
  - `release --task <id>`: `{"ok": true, "task_id", "released"}`, where `released` is the number of claims freed;
  - `release --path <path>`: `{"ok": true, "path"}`.
- On an engine refusal it is `{"ok": false, "code", "message"}`, still on stdout. Exit codes are unchanged: 0 on success, 1 when refused, 2 for bad usage.

**`estack cancel` and `estack skip`**
- `--json` prints one object on stdout, as `allow` and `release` do.
  - `cancel --task <id> --reason <text> --json`: `{"ok": true, "task_id", "cancelled": [ids], "kept_worktrees": [{"task_id", "title", "path", "reason"}]}`. `cancelled` holds the task and, for a feature, its cancelled workers; `kept_worktrees` lists worktrees kept because they have uncommitted changes.
  - `skip --task <id> --step <name> --reason <text> --json`: `{"ok": true, "task_id", "step", "closed"}`, where `closed` is true when the skip finished the task.
  - On an engine refusal: `{"ok": false, "code", "message"}` on stdout, exit 1. Exit codes are unchanged: 0 on success, 1 when refused, 2 for bad usage. Both stay owner-only and refuse when `CLAUDECODE=1`.

**`estack capabilities [--json]`**
- Prints what this engine supports; `--json` prints `{"ok": true, "capabilities": [...]}`. It writes nothing, opens no `state.db`, works from any folder and runs even with `CLAUDECODE=1`. An engine that predates the command exits 2 (unknown command); the studio reads that as "no capabilities".
- The eight names: `hooks-main-checkout` (the hooks find the policy from the main checkout), `hooks-active-line` (the session-start lines), `auto-when-verified` (the policy key and the no-ask verified push), `json-cancel-skip` (`--json` on cancel and skip), `resume-binds-workers` (`resume` with a feature's `task_id` binds its open workers), `gate-events` (`auto_allowed` and `gate_denied`), `refusal-notes` (`edit_denied` and `git_denied`, and `harness.json` in the plugin folder) and `check-fingerprint` (a check's row says with which scripts it ran and whether the owner knows them, what was uncommitted or changed meanwhile, what its output says it covered, and which run it counts; the question at a push names a changed check). New names may be added later; the studio should test for the ones it needs.

**`harness.json`** in the plugin folder
- The steps and gates in plain words, for a program that shows them: `{version: 1, steps: [{id, name, does, more}], gates: [{id, name, owner, before, stops, blind}]}`. The ids are fixed; `before` is the step a gate stands in front of. The words can change. A reader that doesn't know the `version` shows none of it.

**Policy key `actions.auto_when_verified`**
- A list of action names in `.estack/policy.yaml`, beside `auto`, `ask` and `deny`. An action in it runs without asking when the task's newest passing `verify` ran on exactly the commit being pushed, and is denied otherwise. It defaults to empty when absent (an older policy still loads). `estack init` now writes `git_push` there instead of under `ask`; a policy that keeps `git_push` under `ask` behaves as before (asks on a verified push), except that a push of a commit other than the verified one, a push with no verify evidence and a push from a branch with no task are denied either way.
- Also in the policy `estack init` writes: `exempt_paths` adds `.claude/enterprise/**`, and `handover.window_tokens` defaults to 1000000.

**`--repo <name|path>`** on `allow`, `release`, `skip`, `cancel` and `override`
- Run from a workspace folder, these commands need `--repo`: a member's folder name, or a path inside it. Run inside a repository, they work as before. `estack status` in the workspace folder covers every member, set up or not.

## Fixed deny reasons

Two reasons are fixed byte for byte. The studio matches the start of each one, up to and including the path, so only the path varies. `<main checkout path>` is the absolute path of that repository's main checkout.

- `estack: not set up in <main checkout path>. Agents can't change this repository from this session; setting it up is the owner's decision.`
  - Denies an edit aimed at another member of the session's workspace that has no estack, and a `git commit`, `git push` or `gh pr create` that runs in one, in any part of the command.
- `estack: needs a task in <main checkout path>. This session can't start one there; do this work in a session started in that repository.`
  - Denies an edit in a set-up repository other than the session's own, from a repository session, or from a session started in a workspace folder that is not a repository (it has none of its own). The studio shows its "Start a feature in <repo>" button for it.
  - An HQ session gets a member's usual denial instead, telling it to call `start_task` with that `repo`. For a set-up repository outside its workspace, where it can't start a task, an HQ session gets this denial too.

Other new wording is not fixed and may change without notice:
- the push denials (`commit <sha> was added after verify; run run_check with step verify again`, `the newest verify of task #<n> failed on <sha>, after one that passed; ...` (amendment 6), `no estack task for branch <b>; ...`, `task #<n> has no verify evidence; ...`, `pushing into <main> goes through a PR; ...`), the `git clean -x` denial (it would delete `.estack/state.db`; exclude `.estack`), the denial of a git command that sets by hand what the remote's branches are (`git update-ref refs/remotes/...`, `git remote set-head origin <branch>`), the busy-database denial (`estack: the state database is busy (another estack call is writing); retry the call`) and a worker's refusals (`<action> runs only from the main session, with the owner's approval; report back to the orchestrator instead`, `OWNER_ONLY` for the orchestrator tools);
- a setup refusal for an agent's `estack init` (or `estack workspace init` for a folder that isn't the session's start folder): `setting up estack in <folder> is the owner's decision: start Claude Code there and run /estack:setup, or run it in a terminal`. A command that mentions either anywhere, even in quotes, also gets it when the hook can't follow the command (a shell, `eval`, an interpreter such as `python3 -c` or a program named by a variable run on a string, `env -C`, a command substitution outside single quotes, a `CDPATH=`, a `case` inside `$(...)`, an unterminated quote) or can't place the mention in the session's own repository (or, for `workspace init`, its start folder). A here-document body is data and isn't read, unless a shell, an interpreter given code or its input (`python3 -`, a pipe into `node`), or a program named by a variable or substitution in the command may run it;
- the push refusal for a `git push` from the workspace folder itself: `name the repository: git -C <checkout> push, or cd into the checkout first`;
- an agent's `estack workspace init` for a start folder already inside a workspace: `<folder> is already inside the workspace <root>; marking it is not allowed, and the workspace marker is the owner's`;
- a file tool on the marker: `the workspace marker is the owner's: run estack workspace init in a terminal`, and a Bash command naming it: `workspace_marker: blocked by estack (pattern *.estack-w*)`;
- a `git init` in the workspace folder, or a folder above it, from any session inside a workspace: `git init in <folder> would turn the workspace <root> off; create the new repository in a folder of its own inside the workspace`. A marker inside a git repository is ignored, so the git init would switch the workspace off. `<folder>` is the directory the init names, or the command's folder after a `cd` or `git -C`. Only `git` as the command's program counts, past wrappers such as `sudo`, `env`, `nice` or `timeout` (so `echo git init` and `git init --help` pass). A `git init` after or in something the hook can't follow (a substitution, a folder named by a variable, a shell or `eval` run on a string) is denied with `git init here can't be checked (its folder isn't plain); run it on its own, as git init <folder>`; what can't be followed after it doesn't count. A `git init` for a new folder inside the workspace passes.

## Fixed for the studio's W2 (agreed 2026-11-28)

- The studio runs `estack allow` with `CLAUDECODE` unset, only for an owner click. estack's owner check refuses only when `CLAUDECODE=1`; that rule stays.
- The two deny-reason prefixes above stay byte for byte.
- The two session-start lines and the HQ handover closing line above are fixed byte for byte, as are the error code `HOOKS_OFF`, the event kinds `auto_allowed` and `gate_denied` with their `reason` values, and the first six capability names.

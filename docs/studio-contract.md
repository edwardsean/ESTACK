# estack studio contract

What estack studio relies on from estack. If a change touches anything listed here, estack messages the studio before the PR and updates this file in the same PR.

State as of phase 6 (PR #12 and #13). Schema version 5.

## Rules for both sides

- The studio opens `state.db` read-only. It never writes to it.
- The studio changes estack state only through the CLI commands listed below.
- Any change to an item in this file is announced to the studio before the PR. Adding a column, an event kind or a payload field is announced too, even though `SELECT *` readers should survive it.
- Renaming or removing anything here, or changing what a value means, also bumps `meta.schema_version`.
- Disagreements go to the owner.

## When the hooks act

- Claude Code passes each hook a `cwd`. estack's hooks act only when that folder resolves, through `git rev-parse --git-common-dir`, to a main checkout that has `.estack/policy.yaml`.
- A linked worktree resolves to its main checkout, wherever it sits. The studio starts floors in `<repo>-wt/<slug>`, and estack checks them like any other worktree.
- Anywhere else (not a git repository, or a repository without estack), every hook does nothing.

## Where things are

- The database is `<main checkout>/.estack/state.db`. One per repository. Linked worktrees share the main checkout's database. The main checkout is the parent of `git rev-parse --git-common-dir`.
- A repository has estack set up when `<main checkout>/.estack/policy.yaml` exists.
- The policy's `task_types` maps each task type to its ordered list of step names.
- Engine worktrees sit under `<checkout>/.estack/worktrees/<id>-<slug>`. `<checkout>` is the feature's checkout, which can be a studio floor. Only paths with `/.estack/worktrees/` in them are estack's; `estack status` reports no others as stray. The studio's own `<repo>-wt/` and `<userData>/plans/` are never touched.
- The studio treats two places as part of a floor, so editing in them never raises its "Edit outside this floor" card:
  - `<floor checkout>/.estack/worktrees/`, where phase 6 workers live;
  - `<main checkout>/.claude/worktrees/`, used by Claude Code's `isolation: worktree`. That location is Claude Code's choice, not estack's.

  Any change to where estack puts workers is announced.

## Schema version

`SELECT value FROM meta WHERE key = 'schema_version'` returns a text number. It is `'5'` after phase 6 and was `'4'` before it. A studio that finds a higher number than it knows should say "this estack is newer than this studio" instead of guessing.

## Tables

Times are ISO 8601 text. `*_json` columns hold JSON text. Booleans are 0 or 1.

**tasks**
- Columns: `id`, `title`, `type`, `goal`, `done_check`, `status`, `branch`, `cwd`, `base_sha`, `created_by`, `created_at`, `parent_id`, `task_group`.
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

**task_bindings**
- Columns: `task_id`, `session_id`, `agent_id`, `role`, `bound_at`.
- Rows are only ever appended. The studio reads them in rowid order.
- `role` is `cto` or `worker`.
- The CTO session has one `cto` row, on the feature task only.
- A worker's row has the CTO's `session_id` (a worker is a subagent in that session) plus its `agent_id`. It is written the first time that agent acts on the task, so a worker task can have no binding yet.

**steps**
- Columns: `task_id`, `name`, `ordinal`, `status`, `done_at`.
- `status`: `pending`, `in_progress`, `done` or `skipped`.
- A worker's step list ends in `merge`, where a feature ends in `pr`.

**evidence**
- Columns: `id`, `task_id`, `step`, `kind`, `ok`, `payload_json`, `recorded_by`, `recorded_at`.
- `kind` is fixed by the step:
  - `note`: plan, explore, report, reproduce, reuse_check;
  - `commit`: implement, fix;
  - `command`: test, verify;
  - `review`: review;
  - `pr`: pr;
  - `merged`: merge.
- `ok` is 0 for evidence recorded as failed, for example a failed check or a review with `changes`.
- Payload by kind:
  - `note`: `{text}`. A `reuse_check` note made while the code map is on also has `queries[]`, the ids of the `code_queries` rows it cites.
  - `commit`: `{sha}`.
  - `command`: `{command, ok, exit_code, timed_out, duration_ms, output_tail, head_sha}`.
    - `exit_code` is a number, or null when the process was killed.
    - `output_tail` is the last 4000 characters of stdout plus stderr.
    - `head_sha` is the commit the check ran on, or null.
  - `pr`: `{url, head_ref}`. `url` is the pull request's https URL; `head_ref` is its head branch, as gh reports it.
  - `review`: `{verdict: "approve" | "changes", findings}`.
  - `merged`: `{head, into}`. `head` is the worker's merged commit; `into` is the feature branch.

**events**
- Columns: `id`, `at`, `actor`, `kind`, `task_id`, `payload_json`.
- `actor` is `<session_id>/<agent_id>`, or `<session_id>/main` for the session itself. The engine's own entries use `engine`, `hook`, `owner` or the map actor as the session_id part.
- Kinds and payloads are listed below.

**handovers**
- Columns: `id`, `kind`, `task_id`, `from_session`, `created_at`, `auto`, `body_json`, `consumed_by`, `consumed_at`, `checkout`.
- `kind` is `task` or `session`.
- `checkout` is the worktree top level the handover was saved from. It is null on rows saved before schema 4.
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

**claim_grants**
- Columns: `id`, `claim_id`, `task_id`, `path`, `reason`, `by`, `at`, `outcome`, `outcome_at`.
- `outcome` is null until it is known. Then it is `conflict`, `holder_failed` or `clean`.

**Also present, not yet relied on by the studio:** `task_areas`, `task_deps`, `plan_items`, `overlap_accepts`, `code_queries`, `duplicates`. They are listed so a change to them is still announced.

## Event kinds and payloads

In every row, `task_id` is the event's own column. Payloads:

**Tasks**
- `task_planned`: `{title, area[], adds[]}`
- `task_started`: `{type, title, branch}`
- `task_claimed`: `{from: "new" | "planned"}`
- `task_released`: `{}`, or `{from: "new", stale: true}` when a stale start is recovered
- `task_withdrawn`: `{}` or `{from: "open"}`
- `task_merged`: `{into}`
- `task_cancelled`: `{reason}`, plus `feature` (the feature's id) on a worker cancelled by the feature's cascade
- `dependency_finished`: `{depends_on}`

**Steps and evidence**
- `evidence`: `{step, kind, ok}`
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
- `claim_denied`: `{path, holder, claim_id}`. The requesting task is the event's `task_id`; `holder` is the holding task's id.
- `claim_granted`: `{path, holder, by}`
- `claim_passed`: `{claim_id, kind, path, from, to}`
- `claim_released`: `{claim_id, kind, path, reason?}`
- `symbol_claimed`: `{name, file, claim_id}`
- `grant_outcome`: `{grant_id, outcome}`
- `overlap_found`: `{a, b, ...}` (the overlap record)
- `overlap_accepted`: `{a, b, reason, by, owner}`

**Approvals and overrides**
- `ask`: `{tool_use_id, action, command}`. `tool_use_id` can be null. The studio matches it to the SDK's tool_use_id to tell estack's asks apart from other prompts.
- `approved`: `{tool_use_id, action}`
- `override`: `{action, reason}`
- `override_used`: `{approval_id, ref}`. Unlike `override`, it carries no `action` and no `reason`.
  - The `approvals` row that `approval_id` names gives the `action`.
  - The reason is stored only on the `override` event written when the owner recorded that override. That approvals row has `command` = ''.

**How an ask reaches the studio.** The studio relies on this order and wording.
- When the PreToolUse hook answers "ask", it writes the `ask` event, with the call's `tool_use_id`, before it returns. By the time the SDK's `canUseTool` fires for that `tool_use_id`, the event is in `state.db`.
- The reason text the hook returns with "ask" has one of three shapes:
  - `<action> needs the owner's approval (pattern <p>)`;
  - `<action> (pattern <p>) allowed once by an owner override (approval #<n>); the owner must confirm`;
  - `<action> (pattern <p>) for task #<n> "<title>": verify is settled, the owner must confirm`.
- The studio falls back to matching these when no event is found. Changing them is announced.
- A worker (a call with an `agent_id`) never gets "ask". It is denied with a note to report back to the orchestrator.

**Handovers**
- `handover_saved`: `{id, kind, auto}`
- `handover_suggested`: `{session_id, task_id, step, ratio}`
- `resumed`: `{handover, tasks[]}`

**Code map**
- `map_built`: `{checkout, ok, duration_ms, nodes, error?}`
- `map_first_denied`: `{tool, path}`
- `possible_duplicate`: `{new, existing, symbol}`
- `duplicate_dismissed`: `{id, reason}`
- `duplicate_check_done`: `{head}`

## MCP tools

- The server's name is `estack`.
- Tools the studio's prompts rely on: `start_task`, `handover`, `resume`.
- The other tools exist but no studio prompt names them yet: `status`, `plan_tasks`, `accept_overlap`, `withdraw_task`, `claim_status`, `allow_edit`, `claim_symbol`, `complete_step`, `run_check`, `dismiss_duplicate`, `context_for`, `find_existing`, `who_uses`.

## CLI commands the studio runs

None yet.

Planned for W2: `estack allow --task <id> --path <path> --reason <text>`. Today it:
- returns exit code 0 when it succeeds, 1 when refused (the message goes to stderr), and 2 for bad usage;
- prints plain text;
- works from any folder in the repository;
- refuses when `CLAUDECODE=1`. The studio unsets `CLAUDECODE` when it runs this command for an owner click, in case the app itself was started from inside Claude Code.

## Coming in phase 7 (workspace mode)

estack sends these with amendment 3 for review, and they join this file when they land:
- `tasks.feature_key`;
- the CTO binding, with the workspace session_id, written in each repository;
- `task_started` gaining `feature_key` and the workspace folder;
- `claim_denied` gaining `holder_feature_key`, `requester_feature_key`, `tool_use_id` and `symbol`;
- `--json` on `allow` and `release`;
- a fixed deny reason when a repository has no estack. It starts with exactly `estack: not set up in <repo path>`, where `<repo path>` is the absolute path of that repository's main checkout. The studio matches this prefix, so it is fixed like any other item here.

## Fixed for the studio's W2 (agreed 2026-11-28)

- The studio runs `estack allow` with `CLAUDECODE` unset, only for an owner click. estack's owner check refuses only when `CLAUDECODE=1`; that rule stays.
- The deny-reason prefix above stays byte for byte.

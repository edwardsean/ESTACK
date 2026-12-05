# Make it work (amendment 4) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Repair estack so every hook and gate works in a real Claude Code session, and build in the owner's decision that a verified branch is pushed and its PR opened without asking.

**Architecture:** The engine, MCP server, CLI and hook script stay as they are; each task fixes one part of what the 2026-12-04 audit found. Tests run the shipped hook script, not only the engine functions, and a live check in real headless Claude Code sessions closes the PR.

**Tech Stack:** TypeScript on Node 22.5+ (`node:sqlite`), vitest, esbuild bundle, POSIX sh hook script, Claude Code 2.1.336 plugin format.

**Spec:** `docs/superpowers/specs/2026-11-25-estack-engine-design.md`, section 17 (amendment 4). Read it first; this plan argues from it.

## Global Constraints

- Work in the worktree `../estack-repair` on branch `make-it-work`. One PR into `main`.
- Never `npm install` (package-lock.json has hand-restored platform bindings); use `npm ci`.
- Edit `core/` and `engine/`, never `adapters/claude-code/` by hand. After any change to either, run `npm run build:claude` and commit the regenerated `adapters/claude-code/` with the task.
- No em or en dashes in `core/` or `README.md` (the content gate fails the build).
- Every change to an item in `docs/studio-contract.md` is written into it in this PR (Task 11), and the studio session gets the diff before the PR opens.
- Run one test file with `NODE_OPTIONS=--no-warnings npx vitest run engine/test/<file>`; the whole suite with `npm test`.
- Hook timeouts in `hooks.json` stay as they are (10 s, 30 s for Stop and PreCompact).
- Fixed strings from the spec, byte for byte:
  - `estack: hooks active in <main checkout path>`
  - `estack: hooks active in workspace <workspace path>`
  - event kinds `auto_allowed` {tool_use_id, action, command, task_id, head_sha} and `gate_denied` {tool_use_id, action, command, reason}, reason one of `unverified`, `changed_commit`, `default_branch`
  - error code `HOOKS_OFF`
  - policy key `actions.auto_when_verified`
  - capabilities `hooks-main-checkout`, `hooks-active-line`, `auto-when-verified`, `json-cancel-skip`, `resume-binds-workers`, `gate-events`
  - `--json` shapes for cancel and skip as in spec 17.8.

## Review Focus

1. **A session in a folder that is no repository and no workspace.** The hook script must stay silent and start no Node, and the new git lookup must print nothing to stdout. Test in Task 4.
2. **A push named from another folder** (`git -C <worktree> push origin feat/x`, or `cd <worktree> && git push`). The pushed commit is the branch ref's head, not the session cwd's HEAD. Test in Task 8.
3. **Commands that chain or pipe** (`echo hi; git commit --no-verify`, `cd sub && git push`, `git log | head`). Each part is judged on its own and the strictest wins. Test in Task 9.
4. **Two `run_check verify` calls on one task at once.** Both are recorded, neither throws, and the step stays done. Test in Task 7.
5. **A policy written before this PR** (`git_push` under `ask`, no `auto_when_verified` key). It parses, pushes ask as before, and a changed commit is denied. Test in Task 8.

---

### Task 1: The hook script runs the engine once, tested as shipped

Spec 17.1, first two bullets.

**Files:**
- Modify: `core/hooks/scripts/estack-hook.sh:34-36`
- Create: `engine/test/hookscript.test.ts`

**Interfaces:**
- Produces: a test helper `runScript(hook: string, event: object, env?: Record<string,string>): { status: number; stdout: string; stderr: string }` in `engine/test/hookscript.test.ts`, spawning `/bin/sh core/hooks/scripts/estack-hook.sh <hook>` with the event on stdin. Tasks 3, 4 and 5 add cases to this file.

- [ ] **Step 1: Write the failing tests** in `engine/test/hookscript.test.ts`, one per hook name in `core/hooks/hooks.json` (`pre-tool-use`, `post-tool-use`, `session-start`, `user-prompt-submit`, `stop`, `pre-compact`, `subagent-stop`), each in an opted-in repo (`makeRepo` + `initRepo`):
  - `every hook prints at most one JSON object`: `stdout.trim()` is `""` or `JSON.parse` succeeds on the whole of it.
  - `an approved Bash call is recorded once`: an open task; `pre-tool-use` for Bash `npm run deploy` (ask), then `post-tool-use` with the same `tool_use_id`; `SELECT COUNT(*) FROM approvals` is 1 and `SELECT COUNT(*) FROM events WHERE kind='approved'` is 1.
  - `a Stop block is one valid object`: an open bugfix task with one commit past its base and no `fix` evidence; `JSON.parse(stdout).decision === "block"`.
  - `pre-compact writes one handover`: session with an open task; after the hook, `SELECT COUNT(*) FROM handovers` is 1.
- [ ] **Step 2: Run** `NODE_OPTIONS=--no-warnings npx vitest run engine/test/hookscript.test.ts`. Expected: FAIL (two objects; counts of 2).
- [ ] **Step 3: Fix the script.** Line 35 becomes a plain pipeline into node followed by `exit $?`, no `exec`.
- [ ] **Step 4: Run** the same command. Expected: PASS. Then `npm test`. Expected: all pass.
- [ ] **Step 5: Build and commit.** `npm run build:claude`, then commit `core/hooks/scripts/estack-hook.sh engine/test/hookscript.test.ts adapters/claude-code` as `hooks: the hook script runs the engine once for every hook`.

### Task 2: Handover offers go only where they belong; resume binds workers

Spec 17.2. Must be in the same PR as Task 1 (it is: one PR).

**Files:**
- Modify: `engine/src/handover.ts` (`pendingHandovers`, `workspaceHandovers`, `consumeWorkspaceHandover`, `consumeHandover`)
- Modify: `engine/src/hooks.ts` (`handoverLines`), `engine/src/hqhooks.ts` (`offerLines`), `engine/src/cli.ts` (`handovers`)
- Test: `engine/test/handover.test.ts`

**Interfaces:**
- Produces: `pendingHandovers(e: Engine, checkout?: string, opts?: { includeAuto?: boolean }): Handover[]`. Default `includeAuto: false` drops rows with `auto === true`. `workspaceHandovers(ws, deps, unreadable?, opts?: { includeAuto?: boolean })` passes it on.

- [ ] **Step 1: Write the failing tests** in `engine/test/handover.test.ts`:
  - `an automatic handover is not offered to another session`: session s1 with an open task runs `preCompact`; `sessionStart` for s2 (source `startup`, same checkout) has no line containing `call the resume tool`, and no `#<id>` line for that row.
  - `an automatic handover still restores its own session`: `sessionStart` for s1 with source `compact` contains `context was compacted`.
  - `estack handovers lists automatic rows`: CLI `handovers` output contains `auto`.
  - `an automatic row resumes by id`: `consumeHandover(e, {session_id:"s2"}, { handover_id })` binds s2 to the task.
  - `HQ is never told to resume on its own`: workspace with one quiet group from hq1 (manual handover, no activity for 11 minutes via `now`); `hqHook("session-start", ...)` for hq2 has no `Call the resume tool now`, lists `<repo> #<id>`, and says to resume only when the owner or the studio names it.
  - `a quiet manual handover in a repository is still offered`: today's `call the resume tool now` line for one manual row whose session is quiet.
  - `resume with a feature's task_id binds its open workers`: a feature with two open workers and one done worker; `consumeHandover(e, {session_id:"s9"}, { task_id: feature })` returns views for the feature and both open workers, and `task_bindings` has s9 rows for those three only.
- [ ] **Step 2: Run** `NODE_OPTIONS=--no-warnings npx vitest run engine/test/handover.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** `includeAuto` as above; the offer paths (`handoverLines`, the `elsewhere` count, `offerLines`, `consumeHandover` with no selector, `pickGroup` with no selector) use the default; `estack handovers` and any call with a `handover_id` use `includeAuto: true`. `offerLines` always lists and ends with: `estack: workspace handovers are waiting; resume one only when the owner or the studio names it (resume with repo and handover_id).` In `consumeHandover`'s `task_id` branch, `ids` is the task plus `SELECT id FROM tasks WHERE parent_id = ? AND status = 'open'`.
- [ ] **Step 4: Run** the file, then `npm test`. Expected: PASS. Fix any older test that relied on an HQ "Call the resume tool now".
- [ ] **Step 5: Build and commit** as `engine: automatic handovers only restore their own session; HQ lists and never resumes on its own; resume binds a feature's workers`.

### Task 3: The hooks-active line and the HOOKS_OFF self-check

Spec 17.1, the self-check bullet.

**Files:**
- Modify: `engine/src/hooks.ts` (`sessionStart`, `runHook` for place `inside`), `engine/src/hqhooks.ts` (`sessionStart`), `engine/src/mcp.ts` (`tool`), `engine/src/types.ts` (`ErrorCode`)
- Modify: `core/skills/poteto-mode/SKILL.md` (Gates section)
- Test: `engine/test/hooks.test.ts`, `engine/test/mcp.test.ts`, `engine/test/hookscript.test.ts`

**Interfaces:**
- Produces: `hooksActiveLine(root: string): string` and `workspaceActiveLine(root: string): string` exported from `engine/src/hooks.ts`; `ErrorCode` gains `"HOOKS_OFF"`; MCP results of read tools may carry `warning: string`.

- [ ] **Step 1: Write the failing tests.**
  - hooks.test.ts `the session-start context starts with the hooks-active line on every source`: for each source in `startup`, `resume`, `clear`, `compact`, `additionalContext.split("\n")[0] === "estack: hooks active in " + <realpath of main checkout>`; also when the event cwd is a linked worktree of it.
  - hooks.test.ts: HQ session first line `estack: hooks active in workspace <ws>`; a session started in `<ws>/docs` (place `inside`) gets exactly that one line.
  - mcp.test.ts `an unstamped task-changing call is HOOKS_OFF`: in a set-up repo, `complete_step` with no `actor` returns an error starting `HOOKS_OFF:`; `status` with no `actor` succeeds and its JSON has a `warning` string; the same calls with an actor behave as before.
  - hookscript.test.ts: `session-start` through the script prints JSON whose context's first line is the hooks-active line.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement.** The line is prepended in `sessionStart` (repository), HQ `sessionStart`, and a new branch for place `inside` on `session-start` only. In `mcp.ts`'s `tool()`, when `args.actor` is undefined and the engine opened: the task-changing tools (`start_task`, `complete_step`, `run_check`, `plan_tasks`, `accept_overlap`, `withdraw_task`, `allow_edit`, `claim_symbol`, `dismiss_duplicate`, `handover`, `resume`) throw `HOOKS_OFF` with a message naming the causes in spec 17.1; the others add `warning`. Existing tests that call without an actor pass one.
- [ ] **Step 4: Edit poteto-mode** Gates section: replace "Where a gated action ran and nothing asked or denied, the hooks are not firing" with the spec's rule (repository has `.estack/policy.yaml` but no `estack: hooks active` line at session start, or a `HOOKS_OFF` error: report it, do no gated work).
- [ ] **Step 5: Run** `npm test` and `npm run build:claude`. Expected: PASS, content gate clean. Commit as `engine: a hooks-active line at every session start, HOOKS_OFF for unstamped calls`.

### Task 4: The gates hold wherever the session starts

Spec 17.3.

**Files:**
- Modify: `core/hooks/scripts/estack-hook.sh`, `core/hooks/hooks.json`
- Modify: `engine/src/repo.ts:12`, `engine/src/workspace.ts:30`, `engine/src/hooks.ts` (`runHook`)
- Test: `engine/test/hookscript.test.ts`, `engine/test/hooks.test.ts`

**Interfaces:**
- Consumes: `runScript` (Task 1).
- Produces: hooks.json with two PreToolUse groups: matcher `Edit|Write|MultiEdit|NotebookEdit|Bash|mcp__plugin_estack_estack__.*` whose handler has `"onFailure": "block"`, and matcher `Read|Grep` without it.

- [ ] **Step 1: Write the failing tests** in hookscript.test.ts:
  - `a session started in a subfolder is gated`: `CLAUDE_PROJECT_DIR=<repo>/packages/api`, event cwd the same, Edit with no task: `permissionDecision === "deny"`.
  - `a linked worktree without the uncommitted policy is gated`: `estack init` in the main checkout, policy not committed, `git worktree add ../wt -b feat/x HEAD`; `CLAUDE_PROJECT_DIR=<wt>`, Bash `git push --force origin main`: deny.
  - `outside any repository the script starts no node and prints nothing`: a plain temp folder, fake `node` on PATH that touches a marker (as in hooks.test.ts:690); stdout `""`, marker absent.
  - `the map-on check finds the main checkout's policy`: Read in a subfolder with `code_map.enabled: true` starts node (marker present).
  - hooks.test.ts `a busy database is retried, then denied as temporary`: hold `BEGIN IMMEDIATE` on state.db in another connection for longer than the retry budget; the Edit gate denies with a reason containing `busy` and `retry`; held for less than the budget, the Edit passes.
  - a json test that `core/hooks/hooks.json` has the two PreToolUse groups above.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Script.** When the quick checks find no policy and no workspace, run `git -C "<start folder>" rev-parse --path-format=absolute --git-common-dir 2>/dev/null`, take its parent as the main checkout, and test `<main checkout>/.estack/policy.yaml`; do the same for `cwd` when it differs. Add that path to the map-on grep at line 27.
- [ ] **Step 4: Engine.** `findRepo`'s `execFileSync` and the `spawnSync` at `workspace.ts:30` get `timeout: HOOK_GIT_TIMEOUT_MS`; a timeout throws `GitInterrupted` so the gate fails closed. `runHook` retries once when the error message matches `database is locked`, after a wait that keeps the hook under 8 s in total; if it fails again the gate denies with `estack: the state database is busy (another estack call is writing); retry the call`.
- [ ] **Step 5: hooks.json** as in Interfaces. Run `npm test`, `npm run build:claude`, `npm run check:claude`, `(cd adapters/claude-code && bash scripts/selftest.sh)`. Expected: PASS (the selftest accepts `onFailure`; extend its known hook fields if it does not). Commit as `hooks: find the policy from the main checkout, fail closed on timeout, retry a busy database once`.

### Task 5: Hook events of any size

Spec 17.3, "Large events".

**Files:**
- Modify: `engine/src/cli.ts` (`hook` and `git-hook` stdin reads; `mcp` command)
- Test: `engine/test/hookscript.test.ts`, `engine/test/cli.test.ts`

**Interfaces:**
- Produces: `readStdin(): string` in `engine/src/cli.ts`, reading fd 0 to EOF and retrying on `EAGAIN`.

- [ ] **Step 1: Write the failing tests.** hookscript.test.ts `large writes are judged, not rejected`: a Write event with 70 KB, 300 KB and 1 MB of content and an open task passes (empty stdout); the same without a task is denied with the `start_task` reason, not `invalid hook event`.
- [ ] **Step 2: Run.** Expected: FAIL at 70 KB and up.
- [ ] **Step 3: Implement** `readStdin()` and use it for `hook` and `git-hook`. Load `./mcp` only inside the `mcp` command through a dynamic `import()`. Check the bundle: `node --no-warnings adapters/claude-code/engine/estack.mjs hook session-start </dev/null` must not load the MCP SDK; if esbuild inlines it eagerly, keep `readStdin` as the fix and note it in the commit.
- [ ] **Step 4: Run** the file and `npm test`. Expected: PASS. Build and commit as `cli: read hook events of any size; load the MCP server only for mcp`.

### Task 6: Long commands do not block the engine

Spec 17.4.

**Files:**
- Modify: `engine/src/exec.ts` (`shell`), `engine/src/mcp.ts`, `engine/src/cli.ts`
- Test: `engine/test/checks.test.ts`, `engine/test/mcp.test.ts`

**Interfaces:**
- Produces:
  - `realExec.shell` starts the command in its own process group (`detached: true`) and, on timeout, kills the group (`process.kill(-pid, "SIGKILL")`).
  - A CLI command `estack tool <name>`: reads the tool's JSON arguments from stdin, runs the same handler the MCP server runs, prints `{"isError": boolean, "text": string}` and exits 0.
  - `createServer(cwd, deps)` serves `run_check` and `start_task` by spawning `estack tool <name>` asynchronously (the running bundle's path, `process.execPath --no-warnings`), unless `deps.exec` is given (tests with fakes stay in-process).
  - The MCP handlers move into `toolHandlers(cwd, deps): Record<string, (args) => Result>`, shared by the server and `estack tool`.

- [ ] **Step 1: Write the failing tests.**
  - checks.test.ts `a timed-out check leaves nothing running`: policy `test` is `sleep 37 & sleep 37; wait`, `run_check` with `timeout_ms: 1000`; afterwards `pgrep -f "sleep 37"` finds nothing.
  - mcp.test.ts `a slow check does not hold other calls`: a real stdio server (`StdioClientTransport` on the built bundle) in a repo whose policy `test` is `sleep 4`; `run_check` and, 300 ms later, `status`; `status` is answered at least 2 s before `run_check`.
- [ ] **Step 2: Run** both. Expected: FAIL.
- [ ] **Step 3: Implement** as in Interfaces. The child gets the server's cwd and environment.
- [ ] **Step 4: Run** `npm run build:claude` (the stdio test uses the bundle), then the files and `npm test`. Expected: PASS. Commit as `engine: long commands run outside the MCP server's thread and are killed with their children`.

### Task 7: Seats reach the engine; only the orchestrator runs it

Spec 17.5.

**Files:**
- Modify: `core/agents/*.md` (28 files, `tools:` lists), `core/scripts/selftest.py` (`KNOWN_TOOLS` gains `ToolSearch`)
- Modify: `engine/src/mcp.ts` (refusals for agent callers)
- Modify: `core/skills/poteto-mode/worker.md`, `core/skills/poteto-mode/SKILL.md` ("Parallel work in an estack repository"), `core/skills/estack-seats/SKILL.md`
- Test: `engine/test/mcp.test.ts`, `adapters/build-claude-code.test.ts` if it pins agent output

**Interfaces:**
- Produces: each seat's `tools:` list is today's list plus `ToolSearch` and the sixteen tools `mcp__plugin_estack_estack__{start_task,status,complete_step,run_check,handover,resume,context_for,find_existing,who_uses,dismiss_duplicate,plan_tasks,accept_overlap,withdraw_task,claim_status,allow_edit,claim_symbol}`.

- [ ] **Step 1: Write the failing tests** in mcp.test.ts `orchestrator tools refuse a subagent`: with actor `{session_id: "s", agent_id: "a1"}`, `start_task`, `plan_tasks`, `accept_overlap` and `allow_edit` return errors starting `OWNER_ONLY:` and containing `report to your orchestrator`; `status`, `complete_step` on its bound task and `run_check` are not refused for that reason.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** the refusals in `mcp.ts` (a set of orchestrator tools checked in `tool()` before the handler). Edit the 28 agent files. Write worker.md's engine section from spec 17.5 (task id and worktree come in the brief; the worker searches with `context_for` and `find_existing` and records `reuse_check`, records its commit, runs `run_check test`; the verifier or reviewer runs `run_check verify` and records `review`; the orchestrator records `plan`, `merge`, `pr`; never push; never call orchestrator tools). Update the matching lines in SKILL.md and estack-seats.
- [ ] **Step 4: Run** `npm test`, `npm run build:claude`, `npm run check:claude`, the selftest. Expected: PASS. Commit as `seats: reach the engine's tools; the engine refuses orchestrator tools to subagents`.

### Task 8: Pushes (owner decision)

Spec 17.6.

**Files:**
- Modify: `engine/src/tasks.ts` (`pushReadiness`, `startTask`), `engine/src/checks.ts` (`runCheck`), `engine/src/hooks.ts` (`preBash`, `pushedBranch`), `engine/src/githooks.ts` (`prePush`), `engine/src/match.ts` (`CommandVerdict`, `classifyCommand`), `engine/src/policy.ts` (`Policy`, schema, `defaultPolicyYaml`)
- Modify: `core/skills/enterprise-gates/SKILL.md`, `core/skills/poteto-mode/SKILL.md` (push and PR follow-up wording), `README.md` (Hooks table, push rows)
- Test: `engine/test/tasks.test.ts`, `engine/test/checks.test.ts`, `engine/test/hooks.test.ts`, `engine/test/githooks.test.ts`, `engine/test/foundation.test.ts` (policy)

**Interfaces:**
- Produces:
  - `pushReadiness(e, branch): { task: Task | null; verify: "none" | "skipped" | "verified"; verified_head: string | null }`. `verified_head` is `payload.head_sha` of the newest `ok = 1` evidence of step `verify`.
  - `Policy.actions.auto_when_verified: string[]` (schema default `[]`); the template moves `git_push` from `ask` to it.
  - `CommandVerdict` gains `{ kind: "verified"; action: string; pattern: string }` for actions in `auto_when_verified`.
  - `pushedBranch` returns `{ branch, pr, dest?, kind: "branch" | "tag" | "delete" }`.
  - `startTask` result gains `auto_worktree?: true`.

- [ ] **Step 1: Write the failing tests.**
  - checks.test.ts `verify runs again after its step is done`: after a passing `verify`, a new commit, `run_check verify` passes and adds a second evidence row with the new `head_sha`; the step stays `done`; a failing re-run adds an `ok = 0` row and the step stays `done`; on a `done` task it is `TASK_CLOSED`. And Review Focus 4: two concurrent `run_check verify` calls both add rows and neither throws.
  - hooks.test.ts, under the template policy:
    - verified branch, head unchanged: `git push origin <branch>` returns `allow` and logs `auto_allowed` with `head_sha`; `gh pr create --head <branch>` returns `allow`.
    - one commit after verify: deny, reason contains `was added after verify` and `run_check with step verify again`; logs `gate_denied` with `reason: "changed_commit"`.
    - no verify: deny with `gate_denied` `unverified`; with an owner override present: `ask`.
    - owner-skipped verify: `ask`.
    - `git push origin HEAD:main`, and `git push` from a task sitting on `main`: deny, `gate_denied` `default_branch`.
    - `git push origin v1.2.3` (an existing tag) and `git push origin --delete old`: `ask`.
    - Review Focus 2: `git -C <worktree> push origin feat/x` and `cd <worktree> && git push` judge the `feat/x` ref's head.
    - a subagent push: denied as today.
  - hooks.test.ts, Review Focus 5: a policy file with `git_push` under `ask` and no `auto_when_verified` key: verified and unchanged asks; changed is denied with `changed_commit`.
  - githooks.test.ts: pre-push refuses an agent push whose remote ref is `refs/heads/main`; refuses a local sha different from `verified_head`; passes when equal; passes a skipped verify.
  - tasks.test.ts `a code task on the default branch gets its own worktree`: `start_task` type `bugfix` in a checkout on `main`, no `worktree`: result has `auto_worktree: true`, `worktree_path` under `.estack/worktrees/`, branch `feat/<id>-<slug>`; with `worktree: false` it is `POLICY_INVALID`; type `spike` on `main` starts in place.
- [ ] **Step 2: Run** the five files. Expected: FAIL.
- [ ] **Step 3: Implement** per spec 17.6, in this order: `pushReadiness`; `runCheck` re-run (`verify` allowed when its step is `done` and the task `open`; success records evidence without `finishStep`); `policy.ts`; `classifyCommand`; `preBash`; `prePush`; `startTask`. The pushed commit is `git rev-parse --verify refs/heads/<branch>` in the checkout the command names. A tag is a positional that resolves under `refs/tags/` or `--tags`; a delete is `--delete`, `-d` or `:<ref>`.
- [ ] **Step 4: Docs.** enterprise-gates and poteto-mode: a verified branch is pushed and its PR opened without a prompt (still name it in one line); a changed commit needs `run_check verify` again; PR follow-up is a new task on the same branch; pushes into the default branch go through a PR. README Hooks table to match.
- [ ] **Step 5: Run** `npm test`, build, `check:claude`, selftest. Expected: PASS. Commit as `engine: verified pushes run without asking; the verified commit must be the pushed one; no agent push to the default branch`.

### Task 9: The command gate reads commands, not text

Spec 17.7.

**Files:**
- Modify: `engine/src/match.ts` (`classifyCommand`, `builtinDeny`, `HARDCODED_DENY`, `COMMIT_NO_VERIFY`), `engine/src/hooks.ts` (callers), `engine/src/policy.ts` (default `deploy` and `db_migration` patterns)
- Fixture: `engine/test/fixtures/gate-commands.mjs` (the audit's 162 commands with the verdict each should get; already in the branch)
- Test: `engine/test/match.test.ts`, `engine/test/route.test.ts`, new `engine/test/gate-commands.test.ts`

**Interfaces:**
- Consumes: `parseCommand(cwd, command, bodies?)` and `Segment` from match.ts (unchanged).
- Produces: `classifyParsed(parsed: ParsedCommand, raw: string, policy: Policy): CommandVerdict` and `builtinDenyParsed(parsed: ParsedCommand, raw: string): Extract<CommandVerdict, {kind: "deny"}> | null`. `classifyCommand(command, policy)` stays as a wrapper so callers keep working.

- [ ] **Step 1: Write the failing tests.**
  - gate-commands.test.ts: for every entry of `COMMANDS` in the fixture, the main-session verdict through `routeBash` equals `want`. Where this design deliberately differs from the fixture (pushes are allowed when verified; a read-only form the builder chose to keep asking), edit that entry's `want` and add a `why` field; the commit message lists every edited entry.
  - match.test.ts word rules: `git commit -m "explain --no-verify"` none; `git commit --no-verify` deny; `git commit -anm x` deny; `git push -n origin x` not denied as no-verify; `git -c core.hooksPath=/x commit` deny; `git config core.hooksPath .husky` deny; `grep core.hooksPath docs` none; `CLAUDECODE= estack skip --task 1` deny; `env -u CLAUDECODE node x` deny; `echo $CLAUDECODE` none; `sqlite3 .estack/state.db .tables` deny; `sqlite3 dev-state.db .tables` none; `rm -rf .estack` deny; `rm -rf .estack/worktrees/3-x/build` none; `ls -la .estack/state.db` none; `cp x .estack-workspace.yaml` deny; `cat .estack-workspace.yaml` none; `git clean -fdx` deny with a reason naming `.estack/state.db` and `-e .estack`; `git clean -fdx -e .estack` none.
  - route.test.ts runners still caught: `bash -c "git push origin main"` and `eval "git commit --no-verify"` deny; `sh -c 'grep "git push" docs'` none.
  - Review Focus 3: `echo hi; git commit --no-verify` deny; `git log | head -5` none; `cd sub && npm run deploy` ask.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement** per spec 17.7. A pattern matches a segment when its leading words (after wrapper programs and git's global options) match the pattern's leading words, the rest by glob. A runner's string (`bash -c`, `sh -c`, `eval`, a here-document fed to a shell, `ssh <host> '<cmd>'`) is parsed as a command and its segments judged too; when `parsed.opaque` is set, today's text match also runs and the strictest verdict wins. Readers that may name the marker or the database: `cat`, `ls`, `stat`, `test`, `[`, `head`, `tail`, `less`, `grep`, `rg`, `file`, `wc`.
- [ ] **Step 4: Run** `npm test`, build, selftest. Expected: PASS. Update README "What the gates do not catch" (mentions are no longer denied; runner strings are parsed). Commit as `engine: the command gate judges each command's own words`.

### Task 10: Smaller fixes and new commands

Spec 17.8.

**Files:**
- Modify: `engine/src/policy.ts` (`exempt_paths`, handover window default, template comment), `engine/src/context.ts`, `engine/src/hooks.ts` (`promptLines`), `engine/src/cli.ts` (`cancel`, `skip`, `capabilities`, USAGE)
- Test: `engine/test/cli.test.ts`, `engine/test/context.test.ts`, `engine/test/foundation.test.ts`

**Interfaces:**
- Produces: `estack capabilities [--json]`; `cancel` and `skip` accept `--json` with the spec's shapes; `contextRatio` returns null for entries with no usage and walks back to the newest entry that has usage.

- [ ] **Step 1: Write the failing tests.**
  - cli.test.ts: `capabilities --json` with `CLAUDECODE=1` prints `{"ok":true,"capabilities":[...]}` containing the six names, writes nothing (state.db mtime unchanged or absent); `cancel --json` and `skip --json` print the spec's shapes; a refusal prints `{"ok":false,"code","message"}` and exits 1.
  - foundation.test.ts: the template's `exempt_paths` includes `.claude/enterprise/**`; `handover.window_tokens` defaults to 1000000 when the key is absent.
  - context.test.ts: a transcript whose newest assistant entry has no `usage` reads the one before it; with none readable, `promptLines` logs `context_unknown` once per session.
  - hooks.test.ts: `/estack:setup`'s governance write (`.claude/enterprise/governance.json`) with no task is not denied.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Use `reported()` (cli.ts:97) for the two `--json` forms.
- [ ] **Step 4: Run** `npm test`, build. Expected: PASS. Commit as `engine: capabilities, --json on cancel and skip, setup's files exempt, a 1M handover window`.

### Task 11: The studio contract and the README

**Files:**
- Modify: `docs/studio-contract.md`, `README.md` (Engine, Handover and Hooks sections), `core/README.md` if it repeats them

- [ ] **Step 1:** Write every item of spec 17 "For the studio" into the contract: the two session-start lines; `HOOKS_OFF` with the read-tool `warning`; handover offers; `auto_when_verified`; several `verify` evidence rows; `auto_allowed` and `gate_denied`; `resume` binding workers; `capabilities`; `--json` on cancel and skip; the corrected `task_bindings` wording (a CTO has a `cto` row on every task it starts; workers are recognised by `parent_id`); names are freed only by `release --task` or the holder closing. Bump "State as of" to amendment 4; schema and reader versions are unchanged (no migration in this PR).
- [ ] **Step 2:** README: the push flow, the hooks-active line, `estack capabilities`, the 1M handover default.
- [ ] **Step 3:** `npm run build:claude` and the selftest (content gate). Commit as `docs: studio contract and README for amendment 4`. Send the contract diff to the studio session.

## Live check (the controller, after the final review's fix wave)

In throwaway repositories with a local bare remote, `claude -p --plugin-dir <worktree>/adapters/claude-code --output-format stream-json --verbose --include-hook-events --debug hooks --debug-file <file>`, with `CLAUDECODE` and the `CLAUDE_CODE_*` session variables unset. Check spec 17 "Done when" items 1 to 9 one by one from the stream and the debug log, and record the evidence in the PR description.

# Phase 7: Workspaces Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Claude Code session in a folder of service repositories gets estack's checks for every set-up repository it touches. An orchestrator there (HQ) runs a feature across repositories, several HQ sessions can run at once, and repositories without estack can't be changed by agents.

**Architecture:**
- **Workspaces.** A marker file declares a workspace. Its members are the git main checkouts one level down. No workspace database exists; each member keeps its own `.estack/`.
- **Routing.** Every hook works out which repository a call touches (a file's repository, a Bash command's named folder, an engine tool's `repo`) and opens that repository's engine. A session is placed once per call from its start folder: a repository session, an HQ session, or dormant.
- **HQ.** The MCP server in a workspace folder takes `repo` on every tool, tags each result with it, and links one feature's tasks across repositories by `feature_key`. Handovers are written into each member and resumed together.

**Tech Stack:** Existing engine (TypeScript, `node:sqlite`, MCP SDK, zod, vitest), git, the POSIX hook script.

**Spec:** `docs/superpowers/specs/2026-11-25-estack-engine-design.md`, amendment 3, approved 2026-11-29. Section 16 is the binding text. The relevant changes are in sections 6, 7 (the paragraph after the hook table), 8, 11, 12, 13 (the phase 7 row), 14 and 15.

## Global Constraints

- **Dependencies and generated files:** no new npm dependencies. Use `npm ci`, never `npm install`; `package-lock.json` must not change. Edit `core/` and `engine/`, never `adapters/claude-code/` by hand. Regenerate it with `npm run build:claude`; `npm run check:claude` must pass.
- **Migration:** `MIGRATION_6` and `SCHEMA_VERSION = 6`. It adds `tasks.feature_key TEXT` and the meta row `reader_version` = `'1'`. Version-5 databases upgrade in place, and existing tasks read as `feature_key` null.
- **Marker:** the file is `.estack-workspace.yaml`. Its content is `# This folder is an estack workspace (estack engine design, section 16).\nversion: 1\n`. A marker inside a git repository is ignored. The engine and the hook script both look for it in the start folder and up to 3 folders above it, and no further.
- **Members:** each folder one level below the workspace whose git common directory's parent (realpath) is that folder itself. A linked worktree folder whose main checkout is a member belongs to that member. A member is set up when `<root>/.estack/policy.yaml` exists. Members are sorted by name. Every path compared is a realpath.
- **The start folder** is `deps.projectDir`, else `process.env.CLAUDE_PROJECT_DIR`, else the hook input's `cwd`.
- **Fixed deny prefixes, byte for byte:** `estack: not set up in <root>` and `estack: needs a task in <root>`, where `<root>` is the realpath of that repository's main checkout. The full reasons:
  - `estack: not set up in <root>. Agents can't change this repository from this session; setting it up is the owner's decision.`
  - `estack: needs a task in <root>. This session can't start one there; do this work in a session started in that repository.`
- **`feature_key`:** it matches `^[a-z0-9][a-z0-9-]{2,63}$`. A generated key is `<slug>-<6 lowercase hex>`, where `<slug>` is the branch slug of the title (phase 6 rules), or `feature` when that is empty.
- **Error codes added:** `NO_REPO` (no such member), `NOT_SET_UP` (a member without estack), `WRONG_REPO` (a repository session naming another repository), `NOT_YOURS` (a task the calling session doesn't own), `KEY_TAKEN` (a `feature_key` another session's task uses). The `NOT_SET_UP` message is the not-set-up reason above.
- **HQ results:** every MCP result in an HQ session is the tool's normal result plus `repo` (the member's name). For `status` it is `workspaceStatus` (Task 2).
- **Never cached across calls:** members and set-up state are read fresh on every hook and tool call.
- **Content rules:** no em or en dashes in `core/` or `README.md`.

## Review Focus

1. **Symlinked temp paths** (macOS `/var` and `/private/var`). A workspace reached through a symlink must find the same members and route the same way. Owner: Task 1 (`a workspace reached through a symlinked path finds the same members`).
2. **A Write that creates a new folder inside a member.** The file and its folder don't exist yet; it must still route to that member. Owner: Task 3 (`a Write creating a new folder in a member is routed to that member`).
3. **An HQ session after a persistent `cd shop-api`.** The hook's `cwd` is now inside a member, but the start folder is still the workspace. A bare `git push` is checked against that member; the session stays HQ. Owner: Task 4 (`after a cd into a member, a bare git push is that member's push`).
4. **Two HQ sessions' handovers waiting at once.** A fresh HQ session is shown both and never resumes one by itself. Owner: Task 7 (`two HQ sessions' handovers are listed, never auto-resumed`).
5. **A marked workspace with no set-up member yet**, which is shop-workspace today. HQ tools give the not-set-up error naming the member, edits to members are denied with the prefix, and nothing crashes. Owner: Task 5 (`an HQ session with no set-up member gets NOT_SET_UP from start_task`).

---

### Task 1: Storage and workspace discovery

**Files:**
- Create: `engine/src/workspace.ts`
- Modify: `engine/src/db.ts`, `engine/src/types.ts`, `engine/src/tasks.ts` (row mapping only)
- Test: `engine/test/workspace.test.ts`, `engine/test/foundation.test.ts`, and every test asserting the schema version (grep `toBe(5)` and `value: "5"`)

**Interfaces:**
- Produces:
  ```ts
  // db.ts
  export const SCHEMA_VERSION = 6;
  export const READER_VERSION = 1;
  // MIGRATION_6: ALTER TABLE tasks ADD COLUMN feature_key TEXT; INSERT OR REPLACE INTO meta (key, value) VALUES ('reader_version', '1');
  // types.ts
  // Task gains feature_key: string | null; ErrorCode gains "NO_REPO" | "NOT_SET_UP" | "WRONG_REPO" | "NOT_YOURS" | "KEY_TAKEN"
  // workspace.ts
  export const WORKSPACE_MARKER = ".estack-workspace.yaml";
  export const MARKER_LEVELS = 3;
  export interface Member { name: string; root: string; set_up: boolean }
  export interface Workspace { root: string; members: Member[] }
  export type Target = { kind: "repo"; root: string; set_up: boolean } | { kind: "outside" };
  export function findWorkspace(start: string): Workspace | null;
  export function listMembers(root: string): Member[];
  export function targetOf(path: string): Target;            // nearest existing folder, then its git common dir's parent
  export function memberOf(ws: Workspace, root: string): Member | null;
  export function resolveRepo(ws: Workspace, repo: string): Member;   // a name, or any path inside a member; NO_REPO, NOT_SET_UP
  export function initWorkspace(folder: string): { workspace: string; created: boolean; members: Member[] };
  export function notSetUpReason(root: string): string;
  export function needsTaskReason(root: string): string;
  export function suggestedDenyRules(ws: Workspace): string[];        // e.g. Read(./id-scans/**), one per member not set up
  ```

Behaviour to pin:
- `targetOf` runs git with the hook git timeout and never throws for "not a git repository". It returns `outside` for those paths.
- `initWorkspace` refuses with `NOT_A_REPO`-style wording when the folder is inside a git repository or doesn't exist ("a workspace is a folder that isn't inside a git repository"). It leaves an existing marker as it is (`created: false`).

- [ ] **Step 1: Write failing tests:**
  - `a version-5 database upgrades to 6 with feature_key null and reader_version 1`
  - `members are the main checkouts one level down; a linked worktree folder belongs to its main checkout`
  - `a folder that isn't a repository, and a marker inside a repository, are not members or workspaces`
  - `findWorkspace finds the marker up to three folders above the start, and not four`
  - `a workspace reached through a symlinked path finds the same members`
  - `resolveRepo takes a member's name or a path inside it, and gives NO_REPO and NOT_SET_UP with the exact reason`
  - `initWorkspace writes the marker once, refuses inside a repository, and lists members`
  - `suggestedDenyRules names each member without estack`
- [ ] **Step 2: Run** `npm test -- workspace foundation`; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`; expect PASS.
- [ ] **Step 5: Commit** `engine: workspace marker, members, migration 6`.

### Task 2: Where a session sits, and the owner's CLI in a workspace

**Files:**
- Create: `engine/src/place.ts`
- Modify: `engine/src/cli.ts`
- Test: `engine/test/place.test.ts`, `engine/test/cli.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces:
  ```ts
  export type Place =
    | { kind: "repo"; root: string; set_up: boolean; workspace: Workspace | null }
    | { kind: "hq"; workspace: Workspace }
    | { kind: "dormant" };
  export function placeOf(start: string): Place;
  export function startFolder(ev: { cwd: string }, deps: { projectDir?: string }): string;
  export type EngineDeps = { exec?: Exec; now?: () => Date };
  export function withEngine<T>(root: string, deps: EngineDeps, fn: (e: Engine) => T): T;   // opens, runs, always closes the db
  export type RepoStatus =
    | { repo: string; path: string; set_up: true; tasks: TaskView[]; claims: ActiveClaim[]; kept_worktrees: KeptWorktree[]; stray_worktrees: string[] }
    | { repo: string; path: string; set_up: false };
  export function workspaceStatus(ws: Workspace, deps: EngineDeps, session_id?: string): { workspace: string; repos: RepoStatus[] };
  // with session_id, each task view in it gains mine: boolean (ownsTask for that session); the owner's CLI passes none
  ```
- CLI:
  - `estack workspace init [folder] [--json]`. Exit codes are 0, 1 or 2 as in section 16. The `--json` shape is `{"ok": true, "workspace", "created", "members": [{"name","path","set_up"}]}` or `{"ok": false, "code", "message"}`. The text output lists the members and the suggested deny rules, and says that opting a repository in is the owner's call.
  - `--repo <name|path>` on `allow`, `release`, `skip`, `cancel` and `override`. It is required when the CLI's folder is a workspace root and not inside a repository, and it resolves through `resolveRepo`.
  - `--json` on `allow` and `release`, with the same ok/error shape. Exit codes are unchanged.
  - `estack status` in a workspace root covers every member: text grouped by member, and `--json` is `workspaceStatus`.

Behaviour to pin:
- **`placeOf`:**
  - A start folder inside a git repository is a repository session. It is active when that repository is set up or `workspace` isn't null.
  - The workspace root itself is `hq`.
  - Anything else, and a repository session that isn't active, is `dormant`.

- [ ] **Step 1: Write failing tests:**
  - `placeOf: a set-up repo, a member without estack inside a workspace, the workspace root, and an unmarked folder`
  - `estack workspace init prints members and deny rules, and --json gives the fixed shape`
  - `estack allow from a workspace root needs --repo and acts in that member`
  - `estack allow --json prints ok true, and a refusal prints ok false with exit 1`
  - `estack status in a workspace root covers set-up and not-set-up members`
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`; expect PASS.
- [ ] **Step 5: Commit** `engine: session place; workspace init, --repo and --json in the CLI`.

### Task 3: File tools and reads follow the repository they touch

**Files:**
- Modify: `engine/src/hooks.ts` (`runHook`, `preToolUse`, `preEdit`), `engine/src/mapfirst.ts` (`preRead` signature only if needed)
- Test: `engine/test/route.test.ts`, `engine/test/hooks.test.ts`

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces: `runHook(name, ev, deps: { exec?: Exec; now?: () => Date; projectDir?: string })`. The other hooks keep their current behaviour in a repository session; Task 7 adds HQ.

Behaviour to pin (section 16, "File tools" and "Read and Grep"):
- `runHook` computes `placeOf(startFolder(ev, deps))`. A dormant place returns null for every hook.
- **Edit tools.** The target is `targetOf(file)`.
  - A set-up target runs today's `preEdit` against `withEngine(target.root)`.
  - When the target isn't the session's own repository and the session is a repository session, the no-task denial is `needsTaskReason(target.root)` instead of today's text. The held-file denial is unchanged.
  - A not-set-up target that is another member of the session's workspace is denied with `notSetUpReason`.
  - A not-set-up target that is the session's own repository, or outside the workspace, is null. So is `outside`.
- **Read and Grep.** A set-up target runs `preRead` against that repository's engine. Everything else is null.
- **MCP tool stamping** no longer needs an engine: an HQ session's estack tool calls are stamped the same way.

- [ ] **Step 1: Write failing tests**, using a fixture workspace (two set-up members A and B, one member C without estack, the marker) and `projectDir`:
  - `an HQ edit in a set-up member with no task is denied by that member's rules`
  - `an edit in a member without estack is denied with the not-set-up prefix, and a Read there passes`
  - `a session started in A editing B gets the needs-a-task prefix, with or without the marker`
  - `a session started in A editing C passes without the marker and is denied with it`
  - `a session started in C (no estack) editing its own files passes`
  - `a Write creating a new folder in a member is routed to that member`
  - `a file outside every repository passes; a repository outside the workspace passes`
  - `the held-file denial in B is unchanged when the edit comes from HQ`
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`; expect PASS.
- [ ] **Step 5: Commit** `engine: file tools and reads follow the repository they touch`.

### Task 4: Bash follows its named folder

**Files:**
- Modify: `engine/src/hooks.ts` (`preBash`, `postToolUse`, `pushedBranch`), `engine/src/match.ts`
- Test: `engine/test/route.test.ts`, `engine/test/match.test.ts`

**Interfaces:**
- Consumes: Tasks 1 to 3.
- Produces:
  ```ts
  // match.ts
  export function commandFolder(cwd: string, command: string): string;   // the folder of the first non-cd segment, after leading cd's; that segment's git -C wins
  export function setupTarget(cwd: string, command: string): { kind: "init" | "workspace_init"; folder: string } | null;
  export function strictest(verdicts: CommandVerdict[]): CommandVerdict;  // deny, then ask, then none; the first of a kind wins
  ```
  `pushedBranch` reuses `commandFolder`'s cd handling, so `cd -` keeps working.

Behaviour to pin (section 16, "Bash"):
- The target is `targetOf(commandFolder(ev.cwd, command))`.
- **Set-up target:** today's `preBash` against that repository's engine.
- **Another member without estack:** a command that classifies as `git commit`, `git push` or `gh pr create` is denied with `notSetUpReason`. Everything else is null.
- **Outside every repository, HQ session:**
  - the result is `strictest` of `classifyCommand` against every set-up member's policy;
  - an ask writes an `ask` event, with the same `tool_use_id`, in each member whose own verdict was that ask;
  - a `git push` is denied with `name the repository: git -C <checkout> push, or cd into the checkout first`.
- **`setupTarget`:**
  - matches `estack init`, `*estack.mjs init`, `estack workspace init [folder]` and `*estack.mjs workspace init [folder]`;
  - an `init` whose folder's repository isn't the session's own repository is denied;
  - a `workspace_init` whose folder isn't the session's start folder is denied;
  - the reason: `setting up estack in <folder> is the owner's decision: start Claude Code there and run /estack:setup, or run it in a terminal`.
- **`PostToolUse`** looks up the `ask` by `tool_use_id` in the same target, or in every set-up member for an HQ command outside every repository, and records each approval there.

- [ ] **Step 1: Write failing tests:**
  - `commandFolder: cd chains, cd -, git -C, quoted paths, and no cd at all`
  - `a push from a feature worktree in a member needs that member's verify evidence`
  - `git commit, git push and gh pr create into a member without estack are denied; git log there passes`
  - `a deploy pattern in one member's policy asks for a command run from the workspace folder, recorded in that member only`
  - `a pattern two members ask for records one ask in each, with the same tool_use_id, and PostToolUse approves both`
  - `a bare git push from the workspace folder is denied, naming how to point it at a checkout`
  - `after a cd into a member, a bare git push is that member's push`
  - `an agent's estack init in another repository is denied; in the session's own repository it passes`
  - `estack workspace init is allowed for the start folder only`
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`; expect PASS.
- [ ] **Step 5: Commit** `engine: Bash follows its named folder; the strictest rule from the workspace folder`.

### Task 5: Engine tools in a workspace, and feature_key

**Files:**
- Modify: `engine/src/mcp.ts`, `engine/src/tasks.ts` (`startTask`)
- Test: `engine/test/mcp.test.ts`, `engine/test/workspace.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 2 and 3.
- Produces:
  ```ts
  // tasks.ts
  export const FEATURE_KEY_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
  export function makeFeatureKey(title: string, random?: () => string): string;
  export function keyHolders(e: Engine, key: string): string[];     // cto session ids of tasks with that key
  // startTask input gains: feature_key?: string; workspace?: string | null
  // task_started payload: { type, title, branch, feature_key, workspace }
  // HQ status result: workspaceStatus (Task 2)
  ```

Behaviour to pin (section 16, "Engine tools and owner commands"):
- **`createServer(cwd)`** computes `placeOf(cwd)` on every call.
  - Every tool's input schema gains `repo: z.string().optional()`.
  - **HQ:** `repo` is required except for `status`, `resume`, and `handover` without `task_id`. A missing `repo` gives `NO_REPO`, naming the members. The engine is `withEngine(resolveRepo(ws, repo).root)`, and the result gains `repo`.
  - **Repository session:** a `repo` that resolves to another root gives `WRONG_REPO`: `this session works in <own root>; work in <repo> from a session started there`.
- **`start_task` from HQ:** it always makes a worktree, and its caller's checkout is the member's main checkout (`cwd: member.root`). The HQ session is bound as `cto` in that member, as `startTask` already does.
- **`feature_key`:**
  - A feature (no parent) uses the given key, or makes one. A bad format gives `BAD_INPUT`.
  - A worker always takes its parent's key. A different given key gives `BAD_INPUT`.
  - Before starting, the MCP layer checks `keyHolders` in every set-up member (HQ), or in the session's own repository. A holder other than the calling session gives `KEY_TAKEN`.
  - The result includes `feature_key`.
- `task_started` carries `feature_key`, and `workspace` (the workspace root for HQ, else null).
- An HQ session with no set-up member gets `NOT_SET_UP` from `start_task`, naming the member it was given.
- **`mine`:** the `status` tool, in every session, adds `mine: boolean` to each task (`ownsTask` for the caller). In HQ that comes through `workspaceStatus` with the caller's session.

- [ ] **Step 1: Write failing tests:**
  - `HQ start_task in member A makes the feature worktree under A's .estack/worktrees and binds the session as cto there`
  - `HQ tool calls need repo, and every result carries it`
  - `a feature key is made when left out, kept across repositories when passed, inherited by workers`
  - `a key another session's feature uses is refused with KEY_TAKEN`
  - `a repository session naming another repository gets WRONG_REPO`
  - `HQ status covers every member`
  - `status marks each task mine for its own CTO and not for another session's`
  - `task_started carries feature_key and workspace`
  - `an HQ session with no set-up member gets NOT_SET_UP from start_task`
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`; expect PASS.
- [ ] **Step 5: Commit** `engine: repo on engine tools in a workspace; feature_key`.

### Task 6: Only a task's own session changes it; claim_denied for the studio

**Files:**
- Modify: `engine/src/mcp.ts`, `engine/src/tasks.ts`, `engine/src/claims.ts` (`checkEdit`, `claimSymbol`, `syncMerged`), `engine/src/hooks.ts` (pass `tool_use_id`), `engine/src/githooks.ts` (passes null)
- Test: `engine/test/mcp.test.ts`, `engine/test/claims.test.ts`

**Interfaces:**
- Consumes: Task 5.
- Produces:
  ```ts
  // tasks.ts
  export function assertMayChange(e: Engine, session_id: string, task_id: number, repo: string): void;   // NOT_YOURS
  // claims.ts
  export function checkEdit(e: Engine, task: Task, path: string, actor?: Actor, take?: boolean, tool_use_id?: string | null): EditVerdict;
  // claim_denied payload: { path, holder, claim_id, holder_feature_key, requester_feature_key, tool_use_id }
  //   or, from claim_symbol: { symbol, file, holder, claim_id, holder_feature_key, requester_feature_key, tool_use_id: null }
  ```

Behaviour to pin (section 16, "Only a task's own session changes it"):
- `assertMayChange` passes when the session has any binding to the task, or owns it or its parent (`ownsTask`). Otherwise it gives `NOT_YOURS`: `task #<id> in <repo> belongs to another session; check the repo and task id`.
- It runs in the MCP wrappers of `complete_step`, `run_check`, `claim_symbol` and `handover` with `task_id`, in every session. The owner's CLI never calls it.
- A worker or verifier of the CTO's session passes, and so does a session bound through `resume`.
- **`syncMerged`** logs `task_merged {into: <default branch>}` for a feature the first time it finds the feature merged into the default branch, once per feature. It is lazy, as `syncMerged` already is.

- [ ] **Step 1: Write failing tests:**
  - `complete_step, run_check, claim_symbol and a task handover refuse another session's task with NOT_YOURS`
  - `the CTO's workers and verifier, and a resumed session, still pass`
  - `the owner's CLI skip and cancel are unaffected`
  - `claim_denied from an edit carries both feature keys and the tool_use_id`
  - `claim_symbol finding another task's claim logs claim_denied with symbol and file`
  - `a feature found merged into main logs task_merged once, with into set to main`
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`; expect PASS.
- [ ] **Step 5: Commit** `engine: task tools check the caller owns the task; claim_denied carries feature keys; task_merged for features`.

### Task 7: HQ handover, resume, and the session hooks

**Files:**
- Modify: `engine/src/handover.ts`, `engine/src/hooks.ts` (`sessionStart`, `userPromptSubmit`, `stop`, `preCompact`, and `runHook` for HQ), `engine/src/mcp.ts` (`handover`, `resume` in HQ)
- Test: `engine/test/handover.test.ts`, `engine/test/route.test.ts`

**Interfaces:**
- Consumes: Tasks 2, 3 and 5.
- Produces:
  ```ts
  export interface MemberHandover { repo: string; handover: Handover }
  export function saveWorkspaceHandover(ws: Workspace, deps: EngineDeps, input: HandoverInput, actor: Actor, auto: boolean): MemberHandover[];
  export function workspaceHandovers(ws: Workspace, deps: EngineDeps): MemberHandover[];   // waiting rows with checkout = ws.root, every member
  export function consumeWorkspaceHandover(ws: Workspace, deps: EngineDeps, actor: Actor, sel: { repo?: string; handover_id?: number }):
    { handovers: MemberHandover[]; views: { repo: string; view: TaskView }[] };
  ```

Behaviour to pin (section 16, "Handover and resume from HQ" and "Other hooks in an HQ session"):
- **Saving:**
  - Rows go into every set-up member where the session holds tasks, or into every set-up member when it holds none.
  - Each row has `checkout = ws.root`, the shared goal, plan, decisions and questions, and that member's tasks.
  - `handover_saved` is logged in each member with its own row id.
- **Waiting rows** are grouped by `from_session`.
- **Resuming:**
  - With `repo` and `handover_id`, it consumes every waiting row of that row's session across members, and binds the new session to all their tasks.
  - With no selector, it does the same only when exactly one group is waiting; otherwise it gives `BAD_INPUT`, listing the groups.
- **SessionStart in HQ** shows:
  - the workspace path;
  - each set-up member with its open features and `feature_key`, each marked `(yours)` or `(another session)`;
  - members without estack, with "agents can't change these here";
  - the waiting groups: one group from a session that isn't still running gets "call resume now", several get a list and "ask the owner which";
  - member briefs by path only.
- **`UserPromptSubmit`, `Stop`, `SubagentStop` and `PreCompact` in HQ** run in each set-up member where the session or agent has bindings, and join their lines or reasons. `PreCompact` calls `saveWorkspaceHandover` with `auto: true` when the session holds tasks.

- [ ] **Step 1: Write failing tests:**
  - `an HQ session handover is written into each member it works in, with handover_saved in each`
  - `with no tasks, an HQ handover goes into every set-up member`
  - `resume with one member's handover id picks up the whole session's tasks in both members`
  - `two HQ sessions' handovers are listed, never auto-resumed`
  - `a repository session in a member is not offered an HQ handover`
  - `HQ SessionStart lists members, not-set-up members, features with keys marked yours or another session's, and waiting handovers`
  - `HQ Stop blocks on a member task with commits and no implement evidence`
  - `HQ PreCompact saves an automatic workspace handover`
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`; expect PASS.
- [ ] **Step 5: Commit** `engine: HQ handover and resume; session hooks across members`.

### Task 8: The hook script wakes up in a workspace

**Files:**
- Modify: `core/hooks/scripts/estack-hook.sh`, then regenerate `adapters/claude-code/` with `npm run build:claude`
- Test: `engine/test/hooks.test.ts` (the script tests)

**Interfaces:**
- Consumes: the marker rule (Global Constraints).

Behaviour to pin:
- **Wake rules:**
  - As today, the script starts Node when `$dir/.estack/policy.yaml` or `$cwd/.estack/policy.yaml` exists.
  - It also starts Node when `.estack-workspace.yaml` is in `$dir` or in one of the 3 folders above it.
  - Otherwise it exits 0 with no output and without starting Node.
- **The Read and Grep skip:** in a workspace, the script greps every `<workspace>/*/.estack/policy.yaml` for the map's `enabled: true`. With no member's map on, Read and Grep don't start Node.
- **Shell limits:** no new external tools; POSIX `sh` only. The walk up uses `dirname` in a loop of at most 3 steps.

- [ ] **Step 1: Write failing tests:**
  - `the script starts the engine for a session in a marked workspace, and one in a member without estack`
  - `the script stays dormant in an unmarked folder of repositories`
  - `the script looks no more than three folders up`
  - `Read in a workspace with no member's map on does not start Node`
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement**, then `npm run build:claude`.
- [ ] **Step 4: Run** `npm test` and `npm run check:claude`; expect PASS.
- [ ] **Step 5: Commit** `hooks: wake up inside a marked workspace`.

### Task 9: Orchestrator, setup, guide and the studio contract

**Files:**
- Modify:
  - `core/skills/setup/SKILL.md`: in a folder that isn't a repository, offer `estack workspace init`, show the members and deny rules, and say opting each repository in is the owner's call, run there;
  - `core/skills/poteto-mode/SKILL.md`: a new "Work across repositories (HQ)" section after "Parallel work in an estack repository", covering:
    - pass `repo` on every engine tool;
    - one feature task per repository with the same `feature_key` (take it from the first `start_task` result);
    - workers per repository under that repository's feature;
    - repositories without estack are read-only;
  - `core/skills/enterprise-gates/SKILL.md`: what to do on `not set up in` (report it; never set it up) and on `needs a task in` (tell the owner the change belongs in a session started there);
  - `core/docs/guide/`: the page on estack studio and parallel work gains a short "Workspaces" part;
  - `README.md`: the roadmap. Phase 7 is workspaces, phase 8 the second adapter;
  - `docs/studio-contract.md`: every item in section 16's "For estack studio" list (with the note that `task_merged` on a feature is lazy), `estack workspace init` under CLI commands, both prefixes, schema version 6 and `reader_version`, and the worktree wording fix (engine worktrees go under the CTO session's checkout, a studio floor when the studio started it).
- Then run `npm run build:claude`.
- Test: the existing content gate and `npm run check:claude`.

- [ ] **Step 1: Edit the files above.** Keep the content rules: no em or en dashes.
- [ ] **Step 2: Run** `npm test` and `npm run check:claude`; expect PASS.
- [ ] **Step 3: Commit** `docs: workspaces in the orchestrator, setup, gates, guide and the studio contract`.

### Task 10: Done-when, end to end

**Files:**
- Create: `engine/test/workspace.e2e.test.ts`

**Interfaces:**
- Consumes: everything above, driven through `createServer` (MCP, with the workspace root as its folder), `runHook` (with `projectDir`) and `main` (the CLI), as agents and the owner would. Fixture: a marked workspace holding set-up members A and B (each with a bare `origin`) and member C without estack. HQ 1 is `{session_id: "h1"}` and HQ 2 is `{session_id: "h2"}`; workers are agents of their session. `gh` is scripted.

- [ ] **Step 1: Write the test**, one `it` per sentence of the phase 7 done-when (section 13):
  - `HQ 1 runs one feature across A and B with one feature_key, and HQ 2 runs another in A`
  - `an edit with no task in A or B is denied by that repository's rules`
  - `every edit in C is denied with the not-set-up prefix, reads there pass, and an agent's estack init there is denied with no code map built`
  - `a complete_step naming HQ 1's task from HQ 2 is refused`
  - `a bare git push from the workspace folder is denied; a feature branch push needs that repository's verify evidence`
  - `HQ 2's worker editing a file HQ 1's feature holds is denied until estack allow --repo; claim_denied carries both keys`
  - `HQ 1 hands over; a fresh workspace session resumes HQ 1's tasks in A and B and not HQ 2's`
  - `a session started in A editing B gets the needs-a-task prefix, with or without the marker`
  - `without the marker, a session in the folder is dormant and an edit from A into C passes`
- [ ] **Step 2: Run**; expect PASS. Fix anything that fails in the module that owns it.
- [ ] **Step 3: Run** `npm test` and `npm run check:claude`; expect PASS.
- [ ] **Step 4: Commit** `test: phase 7 done-when, end to end`.

---

## Controller live check (after the final review)

1. Install the branch's plugin.
2. Make a fixture workspace in the scratchpad, never in shop-workspace: two repositories set up with `estack init` (code map off), one without, and `estack workspace init`.
3. Confirm in a real Claude Code hook that `CLAUDE_PROJECT_DIR` is the start folder and stays so after a `cd` (section 15).
4. Run one headless `claude -p` HQ session in the workspace folder that:
   - starts a feature in both set-up repositories with one key;
   - edits a file in each feature worktree;
   - tries an edit in the repository without estack, and reports the denial text;
   - runs `git push` from the workspace folder, and reports the denial;
   - saves a handover.
5. Run a second headless session in the same folder and confirm it resumes both repositories' tasks.
6. Measure hook latency per call in the workspace and in an unmarked folder.
7. Confirm the events, bindings and `feature_key` in both `state.db` files, then remove the plugin.

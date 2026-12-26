# estack engine: design

Date: 2026-11-25
Status: approved 2026-11-25; amendment 1 (2026-11-26, code map uses Graphify; revised
2026-11-27 after the phase 5 spike) approved 2026-11-27; amendment 2 (2026-11-28, parallel
work) approved 2026-11-28; amendment 3 (2026-11-29, workspaces) approved 2026-11-29;
amendment 4 (2026-12-05, make it work) approved 2026-12-05

**Amendment 4 (2026-12-05).** An audit on 2026-12-04 ran estack in real Claude Code
sessions (2.1.336) for the first time and found that several guarantees were silently off:
the session hooks' output was rejected, no seat could reach the engine, the gates slept in
subfolders and studio floors, and a commit added after `verify` could still be pushed. It
also found that estack stopped for the owner more often than his own Claude Code setup
does. Section 17 is the repair. It also records an owner decision: once the engine has
verified a branch, agents push it and open its PR without asking; merging stays the
owner's approval. Sections 7, 10 and 11 change where section 17 says so.

**Amendment 1 (2026-11-26, revised 2026-11-27).** The code map is no longer an indexer
the engine builds. It is [Graphify](https://github.com/Graphify-Labs/graphify)
(Apache-2.0), a local tree-sitter knowledge graph, wrapped by the engine behind its own
three tools. Sections 3, 6, 7, 8, 9, 13, 14 and 15 change; nothing in phases 1 to 4
changes. The revision follows the spike on estack itself (section 9, Spike results): the
engine keeps generated and copied code out of the map, builds code-only every time,
backs `find_existing` with a text search, and replaces Graphify's strict mode with its
own "look at the map first" rule, kept per agent.

**Amendment 2 (2026-11-28).** Phase 6, parallel work, settled in a design session with the
owner. Section 10 is rewritten; sections 7, 8, 12, 13, 14 and 15 change. Each feature
has one branch and one PR; its workers branch from it, each in a worktree the engine
makes, and the CTO merges them back after `verify` and `review`. Files are held
automatically by the first task to edit them, and "held" means "check first": the owning
CTO, or the owner when two CTOs are involved, can allow another task's edit with a
reason. A repository can have several CTO sessions at once, so everything is scoped by
task and checkout. Each grant's outcome is recorded for a later learning step.

**Amendment 3 (2026-11-29).** Phase 7, workspaces: one Claude Code session in a folder that
holds several service repositories and is not one itself, the owner's way of working on
microservices. A new section 16 covers it; sections 6, 7, 8, 11, 12, 13, 14 and 15 change.
Rules follow the repository each action touches, so a repository's tasks, claims and push
check hold wherever the session started. An orchestrator in the workspace folder ("HQ")
runs a feature across repositories as one task per repository, linked by a
`feature_key`, and several HQ sessions can run at once. In a workspace, agents can't
change a repository that has no estack. It was worked out with the owner and the estack
studio session, whose stage W2 builds on it.

## 1. Intent

estack is a personal harness for running coding agents. Today it is pstack plus an
enterprise SDLC layer, packaged as a Claude Code plugin. Almost all of its control is
prose: playbooks, principles and role briefs that tell the model what to do. Prose is
a request. Under pressure a model forgets a step, skips it, or reports work as done
that it never did.

The owner wants three things from the next version:

1. **Agents follow the workflow without skipping steps or hallucinating progress.**
   The required steps, the evidence that each step happened, and the human approvals
   live outside the model, in a store the model cannot rewrite by talking.
2. **Agents reuse code that already exists.** The motivating failure: one session was
   told to put a helper in `utils.ts` for a service, and a later session wrote the same
   function again inside that service. A new session must see what already exists near
   the code it is about to touch, before it writes anything.
3. **Work survives a full context window.** When a session's context gets large, the
   work moves to a fresh session that picks it up quickly and correctly, from recorded
   state rather than from a prose summary.

And two longer-term properties:

4. **Coding-agent agnostic.** The owner uses Claude Code first, and wants the same harness
   to work later in other agents (Cursor, OpenCode, T3 Code).
5. **Fast SDLC with guardrails.** Agents do reversible work on their own, and stop for
   the human only on actions that cross into shared systems.

### How the owner works

The owner opens one Claude Code session per project and treats it as the **CTO**. The
CTO session is the orchestrator: it takes goals from the owner, splits them into tasks,
starts worker agents (subagents) that each work in their own git worktree on a
different feature, reviews their results, and asks the owner for approval on risky
actions. Several workers run at the same time on the same repository. The owner is the
only human in the loop.

## 2. Goals, non-goals, anti-goals

**Goals**

- A local **engine** that holds workflow state: tasks, their required steps, evidence
  per step, human approvals, claims on shared code, a code map, and handovers.
- **Enforcement by Claude Code hooks and git hooks**, so the model cannot skip the
  engine at the moments that matter: editing code, committing, pushing, finishing a turn.
- A **code map** generated from the code, queried by agents through a few tools, shown
  automatically when work starts on an area.
- **Claims**, so two parallel workers do not build the same shared thing or edit the
  same file at once.
- **Handover** between sessions from engine state.
- A repository layout of **core content plus generated adapters**, starting with Claude Code.

**Non-goals (for this version)**

- Adapters for Cursor, OpenCode or T3 Code. The layout must allow them; building them is later.
- A shared server, multiple machines, multiple humans, a web dashboard.
- Replacing the interactive CTO session with a program that drives agents (approach C below).
- Trimming pstack's skills, seats and playbooks. Worth doing, but separate work.

**Anti-goals: things that would make this a failure even if it works**

- **A harness that slows the owner down more than it protects.** If every edit needs a
  ceremony, the owner will turn it off. Reversible work must stay friction-free.
- **A code map that is wrong.** A stale or agent-written map is worse than none: agents
  will confidently reuse things that no longer exist. The map is only ever generated
  from code.
- **Enforcement that can be routed around quietly.** A gate an agent can avoid by
  rephrasing a command is theatre. Where a check can't be enforced, the doc says so.
- **Silent failure.** If the engine is missing or broken in an opted-in repo, gated
  actions stop with a clear message; they do not pass silently.

## 3. Constraints

- Runs locally on macOS, no service to deploy. One SQLite file per repository.
- Claude Code is the first and only adapter in this version.
- The existing pstack content (playbooks, principles, seats) and its build levers keep
  working; the engine is added, not a rewrite.
- Hooks must be fast (target under 200 ms) because they run on every edit and every command.
- Repository is public on GitHub. No secrets, no customer data, no local absolute paths.
- The code map needs Graphify (`graphifyy` on PyPI, Python 3.11+, installed with `uv` or
  `pipx`). It runs code-only and local: the engine only ever builds with `graphify
  extract <checkout> --code-only`, always with `GRAPHIFY_BACKEND=none` and
  `GRAPHIFY_QUERY_LOG_DISABLE=1`, so no source, doc or image leaves the machine and
  docs stay out of the map. Everything except the code map works without it.

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | Extend the harness with more skills and hooks; engine later or never | Cheapest. Does not solve the problem: steps remain prose, there is no place for the code map, claims need shared state. Rejected. |
| **B** | **Engine is the backbone; the CTO stays an interactive Claude Code session; hooks enforce** | Real enforcement at the risky moments, keeps the owner's way of working, agnostic later via MCP. The model still decides *when* to call the engine between hook points. **Chosen.** |
| C | The orchestrator is a program (for example the Claude Agent SDK, or LangGraph) that drives each agent step by step | Strongest guarantee: the code owns the order. Loses the interactive CTO, much more to build, tied to one SDK, rigid for tasks that don't fit the script. Rejected for now. |

**On LangGraph specifically.** LangGraph is a library for writing agent workflows as
code that calls model APIs. Using it is approach C: it cannot reach into a Claude Code
session to enforce anything, so it would replace the CTO session. The engine's state is
a checklist with evidence, which needs a few tables and rules, not a graph runtime.

**Why B is enough.** The owner's worry is that the CTO might not use the engine. In B
the model does not need to remember it: hooks consult the engine on every edit, commit,
push and turn end (section 7). If B proves too loose, an approach-C runner can be added
later on top of the same engine, so nothing is wasted.

## 5. Architecture

```text
Owner  (sets goals, approves push / merge / deploy / migration)
  │
  ▼
CTO session (Claude Code, runs the orchestrator)
  │  reads project brief + engine status; plans; builds shared pieces first;
  │  starts workers; reviews; asks the owner
  ├── worker A   subagent, own worktree, task 12
  ├── worker B   subagent, own worktree, task 13
  └── verifier   subagent, checks claims of A and B
          │
          │  MCP tools (start_task, complete_step, find_existing, claim, ...)
          ▼
  ┌──────────────────────── engine ─────────────────────────┐
  │  MCP server  +  CLI (used by hooks)  →  SQLite state.db │
  │  tasks · steps · evidence · approvals · claims ·        │
  │  code map · handovers · events                          │
  └─────────────────────────────────────────────────────────┘
          ▲                       ▲
  Claude Code hooks          git hooks / CI
  (edit, bash, stop,         (pre-commit, pre-push,
   session start, compact)    post-commit reindex)
```

The engine is **one TypeScript package** with two entry points over the same library
and database:

- an **MCP server** that agents call (stdio, registered in the project's `.mcp.json`);
- a **CLI** (`estack ...`) that hooks and git hooks call. Hooks call the CLI, not the
  MCP server, because a hook is a short-lived process that needs an answer fast.

## 6. Repository layout

```text
estack/
  core/                      the source of truth for content, agent-neutral
    playbooks/ principles/ roles/ skills/
    policy.schema.json       schema for a project's policy file
  adapters/
    claude-code/             generated Claude Code plugin (what pstack-claude is today)
    build-claude-code.ts     the generator
  engine/                    TypeScript package: library, MCP server, CLI, Graphify adapter
  docs/
```

Migration from today: `pstack-claude/` content moves into `core/` (agent-neutral text)
and the Claude Code specifics (frontmatter, hooks.json, plugin manifest) move into the
generator. `pstack-qoder/` and `upstream/` stay as they are, as reference, until the
generator replaces the old levers; the doc does not require deleting them.

**Done when:** the generated `adapters/claude-code/` installs and passes the existing
selftest, and behaves like `pstack-claude` does today.

### Per-project files (in the repository being worked on)

```text
.estack/
  policy.yaml     committed. What runs automatically, what asks, what is denied, required steps
  brief.md        committed. The project brief the CTO reads: goals, architecture, conventions
  state.db        gitignored. The engine's SQLite database
```

`state.db` lives at the **main checkout's** `.estack/`, found through
`git rev-parse --git-common-dir`, so every worktree of the repository shares one database.
`/estack:setup` (replacing `/pstack:setup-enterprise`) writes these files and installs
the git hooks. A repository without `.estack/policy.yaml` is not opted in, and every
hook exits immediately and silently, as the current gates do.

A folder of repositories can be marked as a workspace with one file,
`.estack-workspace.yaml`, made by `estack workspace init` (section 16). It holds no
state; each repository keeps its own `.estack/`.

## 7. Enforcement

### Policy file

```yaml
# .estack/policy.yaml
actions:
  auto:  [read, edit_in_task_worktree, run_tests, lint, commit, open_draft_pr]
  ask:   [git_push, merge, deploy, db_migration, delete_outside_repo, send_message]
  deny:  [force_push_protected, edit_secrets, disable_hooks]
patterns:                 # how shell commands map to actions; replaces gates.json
  git_push:      ["git push*"]
  deploy:        ["*deploy*", "kubectl apply*", "terraform apply*"]
  db_migration:  ["*migrate*", "prisma migrate*"]
  force_push_protected: ["git push --force* origin main", "git push -f* origin main"]
task_types:
  feature:  [plan, reuse_check, implement, test, verify, review, pr]
  bugfix:   [reproduce, reuse_check, fix, test, verify, pr]
  refactor: [plan, reuse_check, implement, test, verify, pr]
  spike:    [explore, report]          # no code merged
protected_paths: [".env*", "**/secrets/**", ".estack/policy.yaml", ".estack/state.db"]
exempt_paths: ["**/*.md", ".estack/brief.md", "docs/**"]   # editable with no task
commands:                 # the engine runs these itself for test and verify (section 7, Evidence)
  test:   "npm test"
  verify: "npm run build && npm run test:e2e"
code_map:                 # section 9
  enabled: true           # setup writes false when Graphify is missing or finds no supported language
  exclude: ["dist/**", "build/**", "vendor/**"]   # generated or copied code, kept out of the map
```

The existing `.claude/enterprise/gates.json` and `governance.json` concepts fold into
this one file. Default values ship with `/estack:setup`; the owner edits them.

### Hook table (Claude Code)

| Moment | Hook | Engine check | Outcome |
|---|---|---|---|
| Session starts | `SessionStart` | `estack status --for-session` | Injects active tasks, next step per task, pending approvals, and any handover waiting for this session |
| Owner sends a message | `UserPromptSubmit` | `estack status --brief` | Re-injects the current task and next step (a few lines) |
| Edit / Write / MultiEdit / NotebookEdit | `PreToolUse` | Path in `exempt_paths`? Allow. Otherwise: is there an open task bound to this session or worktree? Is the path protected? Is the file held by another task, with no grant for this one (section 10)? The first edit of a free file makes this task its holder | **Deny** with a message saying what to do (`start_task`, or report the held file to the CTO). Allow otherwise |
| Read / Grep | `PreToolUse` | Look at the map first (section 9): is the caller an agent on a task whose `reuse_check` is not done, reading a file in the map, with no code-map query of its own yet? | **Deny once** for that agent and task, naming the tool to call. Allow otherwise |
| Bash | `PreToolUse` | Map command to an action via `patterns`. `deny` → deny. `ask` → check required steps for the task first (e.g. `verify` evidence exists before `git_push`), then return `ask` to the owner | Deny, ask, or allow |
| Bash after an `ask` | `PostToolUse` | Record the approval and the command in `approvals` and `events` | Audit trail |
| Main session ends its turn | `Stop` | Engine state only: a step left `in_progress` with no evidence. (A "claim with no task progress" check was dropped by amendment 2: with claims taken on first edit it would block almost every turn.) No reading of the transcript for "tests pass" claims (too many false positives); faked progress is prevented by evidence rules instead | **Block** the stop with the missing item named. Allowed through after one block per turn to avoid loops |
| Worker finishes | `SubagentStop` | Worker's steps up to `test` have evidence; it ran no gated command (workers never push; see Roles below) |
| Any engine MCP tool call | `PreToolUse` on `mcp__estack__*` | Stamp the real `session_id` and `agent_id` from the hook input onto the call (`updatedInput`), so the engine never trusts ids the agent typed | Ids are trustworthy for `recorded_by` and "reviewer is not author" | Block finishing with the missing item named |
| Before compaction | `PreCompact` | Write a handover for each active task of this session | Handover saved (section 10) |

Each row runs against the repository the call touches, not only the one the session
started in. A file tool's file, a Bash command's folder, or an engine tool's `repo`
argument picks it (section 16). That repository's policy, tasks and claims apply.

### Roles (decided after review)

- **Workers** edit, commit, and record evidence up to `test` in their worktree. They
  never push, open PRs or merge: background subagents can't reliably show the owner an
  `ask` prompt, so `git_push` and other `ask` actions are denied for workers.
- **The verifier** (a different agent) records `verify` and `review` evidence.
- **The CTO** pushes, opens PRs and merges, each through the owner's `ask` prompt. Merging
  a worker's branch into its feature branch is local and reversible, so the CTO does it
  without an approval (section 10); the feature PR into `main` is the owner's.

### Git hooks (agent-agnostic backstop)

Git hooks enforce only when the command comes from an agent. Claude Code sets
`CLAUDECODE=1` in the environment of commands it runs (the builder confirms this, or an
equivalent marker, on the installed version); other adapters set their own marker. The
owner's own commits and pushes from a normal terminal pass untouched.

- `pre-commit`: protected paths untouched; the commit's worktree has an open task; no
  staged file is held by another task without a grant for this one (section 10).
- `pre-push`: the required steps up to `verify` of the task on the branch being pushed
  (not the pushing session's current branch) have evidence. A push from a
  branch with no task is refused unless the owner runs `estack override push` (logged).
- `post-commit`, `post-checkout`, `post-merge` and `post-rewrite`: managed by estack
  like the two above (not `graphify hook install`, which would write the same hook files
  and run its own rebuild). Unlike the two above they run for every git command, the
  owner's own included: they enforce nothing, and the map must follow every change. Each
  starts `estack map update` in the background and returns at once, so git never waits
  and never fails because of it. That is a code-only `graphify extract` of the checkout
  under a per-checkout lock (a build that finds one running waits for it, then rebuilds
  only if files changed since), then, after a commit on a branch with an open task, the
  engine's duplicate check (section 9).

CI is out of scope for the engine, but the same `estack check` command can run there.

### Evidence

A step is complete only with evidence the engine can check, not a sentence:

| Kind | What is stored | How the engine checks it |
|---|---|---|
| `command` | the command, exit code, tail of output, timestamp | The engine runs the command **fixed in `policy.yaml` `commands`** (`estack run --step test`); the agent cannot choose a weaker one. `test` is the fast suite; `verify` is the fuller check (build, e2e) plus a `review` by the verifier |
| `commit` | commit sha | The sha exists and is on the task's branch |
| `pr` | PR URL | `gh pr view` succeeds |
| `review` | reviewer seat, verdict, findings | Written by a different agent than the task's author (agent ids differ) |
| `reuse_check` | the agent's conclusion (what it will reuse, or why nothing fits) and the `code_queries` rows it rests on | Accepted only if the agent completing the step ran at least one `find_existing` or `context_for` for this task itself (`code_queries.recorded_by`). The automatic `context_for` from `start_task` and other agents' queries don't count, and neither does a call that returned an error. The engine ran and logged the queries, so the agent can't describe a search it didn't run. With the code map off (section 9) the step takes a `note` instead |
| `note` | free text | Allowed only for steps the policy marks as `note_ok`, such as `plan` |

The key rule: for `test` and `verify`, the engine runs the command and records the
result itself. The agent cannot report a passing test that the engine did not see pass.

### Overrides

The owner can always proceed: `estack override <action> --reason "..."` and
`estack skip <task> <step> --reason "..."`, run in a normal terminal. Two more owner-only
commands come with claims (section 10): `estack allow` (allow a held-file edit or an
overlap across two CTOs) and `estack release` (release a stale claim). Both refuse to run
when the agent marker (`CLAUDECODE=1` or equivalent) is set, so an agent's Bash call
can't use them. Overrides are logged. `disable_hooks` is in `deny`.

### Threat model (decided after review)

The agent is assumed to be **careless and prone to shortcuts under pressure, not
adversarial**. Cheap protections against shortcuts are in scope:

- `PreToolUse` on Bash denies direct access to `.estack/state.db` (e.g. `sqlite3`) and
  the owner-only CLI commands.
- Engine ids come from hook input, never from the agent (hook table).
- Test and verify commands come from policy, not from the agent.

A determined adversarial agent (for example one that writes a script to edit the
database indirectly) is out of scope; that would need approach C or OS-level sandboxing.

### What this does not enforce

Between hook points, the CTO still decides what to do next. The engine cannot force a
good plan, only that the plan's steps are recorded and evidenced before code is
committed, pushed or reported done. That limit is accepted for approach B.

## 8. Engine data model

Tables (SQLite, WAL mode so parallel workers can write safely):

```text
tasks        id, title, type, goal, done_check, status(planned|starting|open|done|cancelled),
             parent_id (a worker's feature), task_group (bakeoff), feature_key (links one
             feature's tasks across repositories, section 16), branch, cwd (absolute
             checkout), base_sha, created_by, created_at
meta         key, value   (schema_version counts migrations; reader_version, section 16)
task_areas   task_id, path
task_deps    task_id, depends_on        (finished: merged into the feature, or across features into main)
plan_items   task_id, adds              (shared helper names a planned task expects to create)
task_bindings task_id, session_id, agent_id, role(cto|worker|verifier), bound_at
steps        task_id, name, ordinal, status(pending|in_progress|done|skipped), done_at
evidence     id, task_id, step_name, kind, payload_json, recorded_by, recorded_at
approvals    id, task_id, action, command, decision(approved|refused|override), by, at
claims       id, task_id, kind(file|new_symbol), target, status(active|released), at,
             released_at                (one active claim per kind and target)
claim_grants id, claim_id, task_id, reason, by (CTO actor or owner), at, outcome
             (conflict|holder_failed|clean|null), outcome_at
handovers    id, task_id, from_session, created_at, body_json, consumed_by, consumed_at
code_queries id, task_id, tool(context_for|find_existing|who_uses), input, result_json,
             ok, graph_version, checkout, recorded_by, at
                                        (every code-map query the engine ran, per task and agent)
events       id, at, actor, kind, task_id, payload_json   (append-only log of everything)
```

A session or worker is bound to a task by `task_bindings`. Hooks find the task from
the hook input's `session_id` and `agent_id`, falling back to the worktree path in `cwd`.

**Skipping a step.** A step can be marked `skipped` only by the owner (`estack skip
<task> <step> --reason`) or when the policy marks it optional for that task type.

## 9. Code map

Purpose: let any session find what already exists, near the code it is about to touch
and anywhere in the repo, so it reuses instead of rewriting.

### Graphify is the map; the engine owns the rules

The graph itself comes from **Graphify**: it parses source with tree-sitter
(deterministic, no LLM, about 40 languages), resolves `calls`, `imports` and `inherits`
across files, and tags every edge `EXTRACTED` (read from the source) or `INFERRED`
(resolved by Graphify). It writes `graphify-out/graph.json` and answers `graphify
query`, `graphify explain` and `graphify path`. This meets the anti-goal "the map is
only ever generated from code": agents never write to it.

What Graphify does not do, and stays in the engine: keeping generated and copied code out
of the map, showing context automatically, sending each agent to the map before it reads
files, recording reuse searches as evidence, flagging duplicates after a commit, and
claims.

### How the engine uses it

- **Install.** `/estack:setup` checks for `graphify` on PATH at a supported version, and
  if it is missing prints the install command (`uv tool install "graphifyy>=0.9.121,<0.10"`);
  it never installs silently. Graphify's own Claude Code hooks and git hooks are not
  installed (`graphify claude install`, `graphify hook install`): estack owns both
  moments (below, and section 7). `graphify-out/` is gitignored.
- **Keep copies out of the map.** Generated and copied code (build output, a bundled
  plugin, vendored libraries, reference copies of other projects) is the same code a
  second time. Left in, it takes over the map: answers point at the copy (an agent then
  edits a file the next build overwrites), names become ambiguous, the size budget fills
  with copies, and the duplicate check matches every function against its own copy. The
  list lives in `policy.yaml` `code_map.exclude` (globs; the file is protected, so an
  agent can't hide code from the map). `/estack:setup` proposes a starting list from what
  it finds (folders named `dist`, `build`, `out`, `vendor`, `third_party`, `generated`;
  paths marked `linguist-generated` or `linguist-vendored` in `.gitattributes`; files
  whose header says they are generated) and shows it to the owner to confirm, folder by
  folder. Generated code that the project's own code calls into (a generated database
  or API client, for example) stays in the map unless the owner says otherwise: hidden,
  an agent could write its own version instead of calling it. Before
  every build the engine writes the list into a gitignored `.graphifyignore` in that
  checkout. For estack itself the list is `adapters/claude-code/**`, `upstream/**` and
  `pstack-qoder/**`.
- **Build: code-only, every time.** The engine only ever runs `graphify extract
  <checkout> --code-only`. It never runs `graphify update`, which stays code-only only
  if the checkout's first build was. The build is incremental: under a second after a
  one-file change on estack. `estack map update` runs it; the git hooks in section 7
  call that.
- **Version pin.** The engine reads `graph.schema_version` (1 today) and
  `graph.graphify_version` from `graph.json` and refuses an unsupported schema with a
  message naming the version it expects, rather than misreading the graph.
- **Worktrees.** A worker's worktree has its own working copy and, being new, no graph
  (`graphify-out/` is not committed). On `start_task` the engine builds that worktree's
  graph, code-only with the same exclude list, so uncommitted work in progress is
  visible; results say which graph they came from ("main" or "task 14's worktree").
  While a checkout has no graph, the code-map tools say so and the "map first" rule
  below does not apply there.
- **Agent tools (MCP), wrapping Graphify:**

| Tool | Runs | Returns |
|---|---|---|
| `context_for(path or area)` | The area's entries in `graph.json` and their edges | The area's imports and the helpers it uses, with file and line; what calls into it; active claims in it |
| `find_existing(description)` | A name match over the graph's functions **plus** a text search of the mapped source files for the description's words | The matching functions and modules, each with file, line, why it matched (name or code text), edge confidence, and owning task if in progress |
| `who_uses(symbol)` | The symbol's incoming edges in `graph.json` (what `graphify explain` shows) | Callers and importers with file and line; when a name exists in several files, the candidates to pick from |

**Graphify builds, the engine reads.** Graphify builds `graph.json`; the engine reads
that file itself for all three tools instead of parsing what `graphify query` and
`graphify explain` print, which is written for people and may change between versions.
It also lets the engine's tests use a small hand-written graph without Graphify
installed. (Revised 2026-11-27 while planning phase 5.)

**Why the text search.** Graphify's own `query` matches the description's words against
names, then walks outward from the matches. In the spike, "run a command with a timeout"
found nothing named "timeout" near `runBounded`, the function that does exactly that,
and missed it. A plain search of the mapped files for the same words finds it, because
its code and comment mention the timeout. The engine maps each text hit to the function
at or right after that line (using the graph's start lines), ranks functions by how many
of the words they hit, merges both lists and drops repeats. The tool's description tells
agents to describe what they need in words likely to appear in code ("format invoice
date", not "make dates look nice").

In phase 5 each call searches the caller's own checkout: a worktree's graph holds `main`
plus that task's work in progress. The "owning task" and "active claims" fields, and
searching other tasks' worktrees, arrive with claims in phase 6.

Each call runs with a time limit and a size budget, is logged in `code_queries` for the
current task and the calling agent, and returns a small result; the whole graph never enters the agent's
context. Because agents only see these three tools, Graphify can be replaced later
without changing any agent.

### Look at the map first: estack's rule, not Graphify's strict mode

Graphify's strict mode denies the first raw Read or Grep in a session until the agent
queries the graph. The spike showed two gaps for the way the owner works (one CTO
session, many workers): the denial is kept per Claude Code session, so subagents share
the main session's single one, and one query by anyone switches it off for every session
in that checkout for 30 minutes. Workers would almost never be sent to the map. estack
does not install it.

The engine's own `PreToolUse` hook on Read and Grep enforces the same idea with what the
engine knows (agent ids, tasks, `code_queries`):

- It applies to an agent bound to an open task whose `reuse_check` step is not done yet,
  the stage where the agent is working out what to build.
- That agent's first Read of a file in the map, or first Grep inside the repository, on
  that task is denied **once** unless the agent already ran a code-map tool for the task.
  The denial names what to call (`context_for` on the area, or `find_existing`). After
  one denial, reads go through whether or not the agent queried, so it is never stuck.
  The denial is logged as an event, which is how "once" is kept.
- It never applies to agents not on a task, to tasks past `reuse_check` (so the verifier
  and reviewer, who read specific changed files, are never bounced), to exempt paths, to
  files not in the map, or to a checkout with no graph.
- Bash commands that read files (`cat`, `rg`) are not checked: a shell command has no
  single target. This rule only sets the order; the reuse guarantee is the
  `reuse_check` step, whose evidence is queries the engine ran.

### When the map is off or broken

- **Off.** If Graphify isn't installed, or the repository has no language it supports,
  `/estack:setup` says so and writes `code_map: { enabled: false }` into `policy.yaml`
  (protected, so only the owner turns it back on, by adding the code_map block to
  policy.yaml and running estack map update). Then the code-map tools answer "the code
  map is off", the "map first" rule does nothing, there is no duplicate check, and
  `reuse_check` takes a `note` saying what was searched and found. Everything else
  works as before.
- **Broken.** With the map on, a build or query that fails or times out returns the error
  to the agent, is logged in `code_queries` with `ok` false, and does not count as
  `reuse_check` evidence. The agent tells the owner, who fixes it (`estack map update`
  shows the error) or runs `estack skip <task> reuse_check --reason`. A broken map stops
  the step with a clear message rather than letting it pass quietly.

### Spike results (2026-11-27)

Run on estack itself with Graphify 0.9.121, code-only, in a throwaway worktree.

| Question | Result |
|---|---|
| Build time | 13.5 s for the whole repo; 1.7 s with copies excluded (925 nodes, 2,490 edges); 0.8 s after a one-file change |
| Copies | About 80% of the unfiltered map was generated or copied code (`adapters/claude-code/`, `upstream/`, `pstack-qoder/`). Answers pointed at the built copy, and `explain pendingHandovers` came back ambiguous between the source and its copy |
| `who_uses` (`explain`) | Exact: every caller and importer of `pendingHandovers`, with file and line, edges marked `EXTRACTED` |
| `find_existing` (`query`) | Keyword match on names: found `runBounded` for "bounded command", missed it for "run a command with a timeout" |
| Duplicates | Found a real one by name: `iso()` is defined in both `handover.ts` and `tasks.ts`. Can't see copy-pasted lines inside functions (the same escaping line appears twice in `handover.ts`) |
| What a function entry holds | Name, file, start line, and `calls` / `imports` / `contains` edges. No end line, no parameters |
| Strict mode | Works in a live headless session: one Grep denied, the agent ran `graphify explain` and answered correctly in 5 turns. But per session, not per agent, and any query unlocks every session for 30 minutes |
| Fresh worktree | No graph (it is not committed), so nothing applies there until a build |

### How it stops the `utils.ts` failure

1. When a worker starts a task on a service, `start_task` returns `context_for` that
   service automatically, so `utils.ts` and its functions are in front of the agent
   before it writes anything.
2. The "map first" rule sends each agent, on its own task, to the map before it starts
   reading files one by one.
3. Every code task type has a `reuse_check` step before `implement`. Its evidence is the
   `code_queries` rows for this task: the engine ran them, so the agent can't claim a
   search it didn't do.
4. After a commit, the engine compares newly added top-level functions (from the updated
   graph) with existing ones in the map: same or similar name (ignoring case,
   separators and common prefixes such as `get` or `make`) and a similar parameter
   list, which the engine reads from the source line the graph points to, since the
   graph holds no parameters. Because copies are excluded, a function is never matched
   against its own built copy. A match is recorded as a `possible_duplicate` event, and
   the task's `verify` step (present in every code task type; `review` is not) can't be
   completed while it is open. It closes when a later commit removes the match (the
   next check no longer finds it), or when an agent other than the task's author (the
   agent that recorded its latest commit, as for `review`) dismisses it with a reason
   through a `dismiss_duplicate` tool. The author can't dismiss its own; the owner can
   always `estack skip`. Completing `verify` first runs any duplicate check still
   pending for the task's latest commit.

**What it does not catch.** Copy-pasted lines inside functions, and a helper rewritten
under an unrelated name. The map works on named functions. A copy-paste detector (for
example jscpd) could be added later as a separate check.

## 10. Parallel work and claims

*Rewritten by amendment 2 (2026-11-28). The original section's ideas stand: shared pieces
first, claims, engine-made worktrees. Two decisions changed in the design session: "held"
means "check first", not "no"; and work inside a feature merges into the feature's branch,
with one PR per feature, instead of one PR per task into `main`.*

### Features, workers and CTOs

- **A feature** is a CTO's main task. It has its own branch (`feat/<id>-<slug>`), its own
  checkout and, at the end, one PR into `main`, which the owner reviews and merges. A CTO
  session already sitting in a feature checkout (estack studio's way) starts its feature
  task there, as today. A CTO in the main checkout calls `start_task` with
  `worktree: true` and no parent, and the engine makes the feature's branch and worktree.
- **A worker task** belongs to a feature: `start_task` with `worktree: true`,
  `parent_task_id` (the feature) and `area` (one or more paths). It branches from the
  feature's branch as it is now, so it starts on top of everything already merged into
  the feature. Its last step is `merge` instead of `pr`: when its `verify` and `review`
  are done, the CTO merges the worker's branch into the feature branch locally (a normal,
  reversible `git merge`, not an owner approval), and the engine checks that the worker's
  head is now part of the feature branch.
- **The feature's own steps** run on the merged result: its `implement` evidence is a
  commit on the feature branch (the merges count), `test` and `verify` run in the
  feature's checkout, `review` is by the verifier, and `pr` is the feature PR.
- **Several CTOs, one repository.** A repository can have several CTO sessions at once,
  each owning its own features (estack studio runs one per feature). Nothing in the engine
  assumes one CTO per repository: overlap checks, claims and approvals are worked out
  from each task's parent link, and handovers are scoped by checkout (section 11). "The
  same CTO" means the same session owns both tasks; a session owns a task when it is bound
  with role `cto` to the task or to its parent. After a handover the new session is bound
  to the old one's tasks (phase 4), so ownership moves with it.
- **Bakeoffs.** Competing attempts at the same job (arena candidates) are worker tasks in
  one group (`task_group` on the task). Tasks in a group never hold files against each other;
  only the chosen one is merged.

### Worktrees

- **Where.** Every worktree the engine makes goes under the CTO session's own checkout:
  `<CTO checkout>/.estack/worktrees/<id>-<slug>`, recorded as the task's absolute `cwd`.
  Claude Code only lets Bash reach the session's own project folder, and a worktree next
  to it could not be worked in reliably (the phase 6 spike). `.estack/` is already left
  out of the code map, and the engine adds `.estack/worktrees/` to the repository's local
  `.git/info/exclude`, so git ignores it without a change to any tracked file.
- **Making one.** The engine checks overlaps and dependencies (below) and refuses with the
  reason if one is open; creates the branch and worktree; runs the policy's optional
  `commands.worktree_setup` there (for example `npm ci`), time-limited, so `test` and
  `verify` can run, reporting a failure rather than hiding it; builds the worktree's code
  map (section 9); and returns the path and `context_for` the task's area.
- **Workers in them.** The CTO sends the worker (a subagent) to that path. The worker uses
  full paths under it for every file tool and `git -C <path>` for git; the edit gate
  refuses edits outside an open task's checkout. A worker is bound to its task (role
  `worker`, its own `agent_id`) the first time it calls an engine tool for the task, reads
  in its worktree, or edits there, so the "map first" rule, `SubagentStop` and "reviewer is
  not author" all see it.
- **Other writing subagents.** A subagent with no worker task of its own may still edit in
  the CTO's checkout, as part of the CTO's task, the way small direct work does today.
  Writers running in parallel must each get a worker task; the orchestrator instructions
  say so.
- **No second worktree.** The engineering seats, the verifier and the panel seats drop
  Claude Code's own `isolation: worktree`, which would make a second, unused worktree. In
  a repository not set up for estack the orchestrator still passes `isolation:
  "worktree"` itself.
- **Cleanup.** A worker's worktree and local branch are removed once its `merge` step is
  done; a feature's, once its PR is merged into `main`. The engine never removes
  uncommitted work: it leaves that worktree and says so in `status`.

### Planning, overlaps and dependencies

- **`plan_tasks`.** The CTO submits a batch of worker tasks for one feature: for each a
  title, type, goal, done_check, `area` (paths), and optionally `adds` (names of shared
  helpers it expects to create) and `depends_on` (tasks in the batch or open tasks). The
  engine records each as a task with status `planned` under the feature and returns every
  overlap:
  - two areas overlap when one path is the other or contains it (whole path segments);
  - two tasks overlap when both list the same `adds` name;
  - an `adds` name that already exists in the code map is returned as "reuse this
    instead", with its file and line.
  Overlaps are checked within the batch and against every open or planned task in the
  repository, other CTOs' included. The CTO can withdraw a planned task it owns that
  never started.
- **Resolving an overlap.** Either one task `depends_on` the other (usually a foundation
  task that builds the shared piece), or the overlap is accepted with a reason. The CTO
  may accept an overlap between two tasks it owns; accepting one with another CTO's task
  is the owner's decision (`estack allow`, below). Depending on another CTO's task needs no
  approval: it only waits.
- **When a dependency is finished.** Inside one feature: when the dependency's `merge`
  step is done, so it is part of the feature branch. Across features: when the other
  feature's PR is merged into `main`. A task whose dependency is not finished cannot
  start; the refusal names the dependency. Starting from the feature branch's current head
  means a dependent worker starts on top of the merged foundation.
- **Starting without a plan.** `start_task` repeats the overlap check, so starting a task
  without `plan_tasks` does not skip it.
- **Learning of merges into `main`.** The engine runs `git fetch` and checks `gh pr view` /
  `git branch --merged origin/main` when `status` or `start_task` runs, never inside
  `plan_tasks` or the per-edit hooks; no background polling. GitHub is assumed as the host.

### Claims

- **Files, automatically.** The first task to edit a file holds it, by path relative to
  its checkout. Editing through Bash or a code generator does not skip this: the
  `pre-commit` hook takes claims on staged files nobody holds yet. Files in the policy's
  `claims.exempt` (default: `package.json` and the usual lockfiles) are never held, and
  neither are `exempt_paths`.
- **Who holds what over time.** A worker's claims pass to its feature when the worker's
  `merge` step is done; a feature's claims are released when its PR is merged into `main`
  or it is cancelled. A task never blocks its own workers, and tasks in one bakeoff group
  never block each other. When a claim is released, a task that held a grant on that file
  becomes its holder.
- **A held file.** Another task's edit is denied: "`<path>` is held by task #14 (goal:
  ...); report to your CTO, which can check it with claim_status and allow it with
  allow_edit". A worker cannot ask the owner, so it reports back and waits.
- **Deciding.** `claim_status(path)` shows the holder, its goal, and exactly what it has
  changed in that file so far, committed and not. If the same CTO owns both tasks, it
  calls `allow_edit(task_id, path, reason)`. If different CTOs own them, `allow_edit`
  refuses and names the owner's command: `estack allow --task <id> --path <path>
  --reason <text>`, owner-only like `estack override`. Either way the grant is recorded
  with its reason and who gave it, and from then on that task edits that file freely.
  Git merges the two changes later; overlapping lines become an ordinary conflict for
  whichever branch is merged second.
- **New helpers.** Before adding a shared helper, a worker can call
  `claim_symbol(name, file)`. If the name exists in the code map, the engine returns it
  instead; if another active task claimed it, the engine returns that task. The
  post-commit duplicate check (section 9) backs this up for helpers nobody claimed.
- **Across worktrees.** `find_existing` and `who_uses` also look at the functions other
  open tasks have added in their worktrees, labelled "being added by task #14", and
  `context_for` lists active claims in the area. The duplicate check compares a task's
  new functions with other open tasks' new functions too.
- **Backstop.** The `pre-commit` git hook refuses an agent's commit that touches a file
  held by another task without a grant for the committing checkout's task.
- **Stale holds.** `status` lists every active claim. The owner can release one with
  `estack release --path <path>`, or cancel the task.

### Grant outcomes (recorded now, learned from later)

Every grant is followed until both tasks are merged or cancelled. The engine records an
outcome when it can see one: `conflict` if a merge of either task into its feature, or a
feature PR into `main`, conflicts in the granted file; `holder_failed` if the holder's
`test` or `verify` fails after the grant on a change that includes the granted file;
`clean` when both are merged without either. This is the episode record for a later
learning step (lessons the owner approves, shown to the CTO at the next similar
decision, then warnings, then rules); phase 6 only records.

### New event kinds

`task_planned`, `task_withdrawn`, `overlap_found`, `overlap_accepted`,
`dependency_finished`, `worktree_created`, `worktree_setup_failed`, `worktree_removed`,
`worktree_kept`, `task_merged`, `claim_taken`, `claim_denied`, `claim_granted`,
`claim_passed`, `claim_released`, `symbol_claimed`, `grant_outcome`.

## 11. Handover

**When.** At a step boundary, when the session's context is large (the owner's threshold
is 50%), the CTO or worker calls `handover(task)` and the owner continues in a fresh
session. `PreCompact` also writes one automatically. Handing over in the middle of a
step is avoided: the `UserPromptSubmit` hook mentions that a handover is due only once
the current step is done.

**What it holds: state and pointers, not explanations.**

```json
{
  "goal": "...", "done_check": "...",
  "steps": [{"name": "implement", "status": "done", "evidence": ["commit 3f2a..."]}, ...],
  "next_step": "verify",
  "decisions": [{"what": "use existing formatDate from utils.ts", "why": "..."}],
  "files": ["services/orders/invoice.ts", "utils.ts"],
  "open_questions": [],
  "claims": ["utils.ts#formatInvoiceDate"]
}
```

Most of it is assembled from the engine's tables. The agent adds `decisions` and
`open_questions`, the parts only it knows.

**Context size.** See Risks: the builder confirms which signal is reliable.

**Resume.** In the new session, `SessionStart` shows waiting handovers; `/estack:resume
<task>` binds the session to the task, prints the handover, and the agent re-reads only
the listed files. The new session does not trust a summary of code; it reads the code.

**In a workspace.** An HQ session's handover is stored in the repositories it works in,
since the workspace has no database. A new HQ session picks up all of it together, and
never another HQ session's (section 16).

## 12. The CTO session

- It is a Claude Code session the owner works in. There is no separate agent above the
  orchestrator: one loop per CTO session, one owner of each plan. A repository can have
  several CTO sessions at once, each in its own checkout, each owning its own tasks
  (section 10).
- On start it gets `.estack/brief.md` and engine status (via `SessionStart`).
- It plans with `plan_tasks`, starts workers with `start_task` plus a subagent dispatch,
  reviews results, and asks the owner for approvals. For small tasks it may do the work
  itself (pstack's "direct" mode), still inside an engine task, so every hook applies.
- Existing pstack playbooks, principles and seats remain its content. Playbook steps map
  to `task_types` in the policy; the orchestrator skill is updated to call engine tools
  at each step instead of only writing todos.
- A CTO session started in a workspace folder is an HQ session (section 16). It works the
  same way, naming the repository on every engine call. Several can run in one workspace
  at once, each owning its own features.

## 13. Build order

Each phase is usable on its own and ends in a check.

| # | Phase | Done when |
|---|---|---|
| 1 | Restructure into `core/` + generated `adapters/claude-code/`, and **rename the plugin `pstack` → `estack`** (owner's decision): `/estack:<skill>`, seats `estack:<seat>`, `~/.claude/rules/estack-models.md`, marketplace `estack` | Generated plugin passes the selftest (updated for the new name); behaviour otherwise unchanged. `/estack:setup` replaces `/pstack:setup-enterprise`; the gates keep reading `.claude/enterprise/gates.json` until phase 3 moves them to `.estack/policy.yaml` |
| 2 | Engine core: tasks, steps, evidence (incl. `estack run`), approvals, events; MCP server + CLI; `/estack:setup` | Tests cover the step state machine and evidence rules; a task can be driven end to end through MCP tools |
| 3 | Claude Code hooks + git hooks wired to the engine, replacing the current gate scripts | Recorded-event tests (like today's `test-gates.py`) for every row of the hook table; a live session check that an edit with no task is denied |
| 4 | Handover | A task interrupted mid-run is resumed in a fresh session from the handover alone |
| 5 | Code map. Spike done 2026-11-27 on estack itself (section 9, Spike results). Then: the engine's Graphify adapter (code-only builds, exclude list, version pin, worktree builds), `context_for` / `find_existing` (with the text search) / `who_uses`, `code_queries` as `reuse_check` evidence, the "map first" Read/Grep rule, the post-commit duplicate check, setup checking for Graphify and proposing the exclude list, estack's own post-commit/checkout/merge/rewrite git hooks | On a fixture repo reproducing the `utils.ts` failure, with a generated copy of the code in it: the second task is shown the helper, never its copy; its worker is sent to the map once and its reviewer never; the duplicate is flagged if written anyway, holds back `verify` until a different agent dismisses it, and nothing is matched against the copy; with `code_map.enabled: false` every task type still runs end to end |
| 6 | Parallel (section 10): features with their own branch and worktree; worker tasks branching from the feature with a `merge` step; `plan_tasks` with overlaps, foundations and dependencies; worker binding; file and helper claims with `claim_status` / `allow_edit` / `estack allow` / `estack release`, passed to the feature on merge; bakeoff groups; claims across worktrees in the code-map tools and the duplicate check; the `pre-commit` backstop; grant outcomes; seats without Claude Code isolation; the push check on the pushed branch | Two workers on one feature, one building a shared helper the other needs: the dependent worker cannot start until the foundation is merged into the feature, then starts on top of it, and the helper is built once; an edit to a held file is denied until the owning CTO allows it, and across two CTOs until the owner does; the grant and its outcome are recorded; the feature ends in one PR containing both workers' work |
| 7 | Workspaces (section 16): the workspace marker and `estack workspace init`; rules following the repository each call touches; edits to a repository without estack denied in a workspace; Bash routed by its named folder, with the strictest rule of every set-up repository when it names none; `repo` on engine tools and owner commands; `feature_key`; HQ handover and resume; the studio's W2 fields (`claim_denied`, `task_started`, `--json`, `meta.reader_version`) | In a marked workspace with two set-up repositories and one without estack, and two HQ sessions: HQ 1 runs one feature across both set-up repositories (a task in each, one `feature_key`), and HQ 2 runs another in one of them. An edit with no task in either set-up repository is denied by that repository's rules. Every edit in the other repository is denied with `estack: not set up in <path>`, reads there are untouched, and an agent's `estack init` aimed at it is denied, so no code map is built there. A `complete_step` or `run_check` naming HQ 1's task from HQ 2 is refused. A bare `git push` from the workspace folder is denied, naming how to point it at a repository, and a push of a feature branch still needs that repository's `verify` evidence. HQ 2's worker editing a file HQ 1's feature holds is denied until the owner runs `estack allow --repo ...`, and `claim_denied` carries both feature keys. HQ 1 hands over; a fresh session in the workspace folder resumes HQ 1's tasks in both repositories together and is not handed HQ 2's. A session started in one set-up repository has its edits in the other checked by the other's rules, denied with `estack: needs a task in <path>`, with or without the marker. Without the marker, a session started in the workspace folder itself is dormant as today, and an edit from a set-up repository into one without estack passes as today |
| 8 | Second adapter (Cursor or OpenCode) | Same engine, same policy, the core flows work in that agent |

## 14. Left to the builder

- TypeScript project structure, test framework, the SQLite driver, the MCP SDK version.
- How the engine runs Graphify's build, provided it is time-limited and code-only, and
  how it reads `graph.json`, provided every tool call is logged in `code_queries`.
- The duplicate-match heuristic's exact thresholds, and how a parameter list is read
  from the source line.
- `find_existing`'s text search: the search tool, how words are taken from the
  description (dropping common words), ranking, and how hits are merged with Graphify's.
- How `/estack:setup` detects generated and copied folders, within the signals listed
  in section 9.
- Whether a new worktree's first build is seeded from the main checkout's Graphify cache,
  if a full build proves slow on a large repository.
- Exact CLI command names and MCP tool parameter shapes, within the meaning above.
- The default contents of `policy.yaml` and `brief.md` templates.
- How the generator in phase 1 maps current pstack files into `core/`.
- The branch and worktree name slug, the default `claims.exempt` list, and how
  `claim_status` caps a long diff.
- How the engine checks a worker's `merge` step (the worker's head is an ancestor of the
  feature branch) and how a task type's `pr` step becomes `merge` for worker tasks.
- How a grant outcome is detected in detail, within the three outcomes in section 10.
- Workspaces (section 16):
  - how a `repo` argument is matched (a member's folder name, or any path inside it);
  - how far up the engine and the hook script look for the workspace marker;
  - the exact SessionStart wording in a workspace, within what section 16 lists;
  - how a generated `feature_key` is spelled, within its format;
  - how the strictest-rule check names the repository whose rule decided.

## 15. Risks

- **Friction.** Too many denials will push the owner to disable the harness. Mitigation:
  `auto` covers all reversible work; denials always say exactly what to do next.
- **Hook coverage.** Claude Code hook events and fields can change between versions.
  Each phase verifies the needed fields against the installed version; recorded-event
  tests make breakage visible.
- **Context size detection.** Hooks may not receive context-window usage directly. The
  builder must confirm what Claude Code exposes (status line input, transcript size) and
  pick the most reliable signal; if none is reliable, handover stays owner-triggered plus
  `PreCompact`.
- **Concurrency.** Several workers writing to SQLite at once: WAL mode and short
  transactions; claims use a unique constraint so two workers can't both win.
- **Graphify changes fast.** It is on version 0.9 (0.9.121 at the spike), releases
  often, and is very active. Mitigation: pin a supported range (`>=0.9.121,<0.10`),
  check `graph.schema_version`, and keep it behind the engine's three tools so a change
  touches one adapter.
- **A copy left in the map.** If the exclude list misses a generated or copied folder,
  answers point at the copy again and duplicates multiply. Mitigation: setup proposes
  the list from what it finds; `estack map status` shows how much of the map each
  top-level folder takes, so a folder that is mostly copies stands out.
- **`find_existing` misses.** Both Graphify's query and the text search match words, not
  meaning, so a helper described in different words can still be missed. Mitigation:
  `context_for` on the area being changed is shown automatically at `start_task`, and
  the post-commit duplicate check catches a same-named rewrite. A meaning-based search
  is possible later behind the same tool.
- **Graphify upsell and data.** Its README pushes a hosted product, and its semantic pass
  sends docs and media to an LLM when an API key is present. estack uses only the local
  open-source CLI, always with `GRAPHIFY_BACKEND=none`. Graphify also logs every query to
  `~/.cache/graphify-queries.log`; the engine sets `GRAPHIFY_QUERY_LOG_DISABLE=1`, since
  its own `code_queries` table is the record.
- **Tests and linters scanning worktrees.** Worker worktrees live inside the main
  checkout, so a test runner or linter run in the main checkout that scans the whole tree
  (vitest and jest do by default) would also pick up the workers' copies. Mitigation:
  setup tells the owner to exclude `.estack/` in those tools, and the engine's own
  `test` and `verify` always run in the task's own checkout. estack's own test config
  excludes it.
- **Disk and setup time per worktree.** Each worktree is a full working copy, and most
  need dependencies installed (`commands.worktree_setup`). Mitigation: worktrees are
  removed after merge; the setup command is the owner's to choose.
- **Building on unreviewed code inside a feature.** Workers build on foundations the
  verifier and reviewer passed but the owner has not seen; the owner reviews the whole
  feature in its one PR (the owner's decision, 2026-11-28). Across features, dependents
  still wait for `main`.
- **Wrong grants.** A CTO can allow an edit that breaks the holder. Mitigation: the
  grant shows the holder's actual changes first; outcomes are recorded for the later
  learning step; git still reports overlapping lines as a conflict.
- **"Map first" friction.** One denial per agent per task, only before `reuse_check`, and
  never for the verifier or reviewer. If it still proves annoying, it can be turned into
  a reminder instead of a denial; the `reuse_check` step still enforces the part that
  matters.
- **Bash in a workspace.** A command that doesn't name its folder with a leading `cd` or
  `git -C` (a script, `make`, `pushd`, a subshell, a `cd` in the middle) is checked
  against the strictest rule of every set-up repository, not the one it really touches. A
  shell write into a repository without estack can't be caught at all, and that
  repository has no git hooks. Mitigation: file tools, commits, pushes and PRs that name
  such a repository are denied, and `estack workspace init` prints Claude Code deny rules
  the owner can add for it. The rest is accepted under the threat model (section 7).
- **The session's start folder.** The hooks take it from `CLAUDE_PROJECT_DIR`, falling
  back to the hook input's `cwd`. The builder confirms on the installed Claude Code that
  `CLAUDE_PROJECT_DIR` is set for hooks and stays the start folder after a `cd`.
- **A Node start per tool call** in every session inside a workspace, including one
  started in a repository without estack. That is about 100 ms per call, accepted by the
  owner and the studio. The live check measures it.
- **Task ids repeat across repositories.** Task 3 in one repository is not task 3 in
  another. In a workspace every engine call and owner command names the repository, and
  every result carries `repo`.
- **The studio and new migrations.** The studio refuses a `schema_version` newer than it
  knows, so phase 7's migration would stop it. `reader_version` (section 16) separates
  breaking changes from additive ones. The studio switches to it before phase 7 is used
  with the studio.

## 16. Workspaces

*Added by amendment 3 (2026-11-29).*

### Why

The owner works on microservices. They start Claude Code in a folder that holds several
service repositories and isn't one itself, so Claude sees how the services fit together.
The example is `shop-workspace`, with `shop-api`, `shop-dashboard`,
`stock-sync`, `id-scans` (real ID data), and `shop-api-orders` (a
linked worktree of `shop-api`). Some work changes one service and only reads the others
(case A). Some changes several together (case B).

Today estack doesn't cover either. A session started in the workspace folder gets no
checks at all, because the folder has no `.estack/`. A session started in one repository
can edit a second set-up repository with none of the second one's rules, because the edit
gate only looks at its own repository. estack studio's stage W2 (HQ, the workspace-level
orchestrator) waits on this phase.

### Goals, non-goals, anti-goals

- **Goals:**
  - estack's guarantees (task, steps, claims, push check) hold for every change to a
    set-up repository, wherever in the workspace the session started;
  - one orchestrator in the workspace folder can run a feature across several
    repositories;
  - several such orchestrators can run at once, each with its own features (owner,
    2026-11-28);
  - in a workspace, agents can't change a repository that has no estack (owner,
    2026-11-28);
  - an HQ session hands over and resumes like a repository session.
- **Non-goals:**
  - dependencies across repositories (service B waiting for service A's merge). These
    span databases; at first they are ordered by hand, using `feature_key`;
  - repositories nested deeper than one level, as workspace members. Routing by a file's
    repository works at any depth;
  - blocking reads of a repository without estack. That stays with Claude Code's own deny
    rules, which are the owner's to set;
  - a workspace-level database;
  - catching every shell write (Risks).
- **Anti-goals:**
  - a workspace session that quietly gets fewer checks than a repository session;
  - estack touching a repository that isn't set up: no code map, no index, no reads of
    its contents. That matters most for `id-scans`;
  - surprise denials in a folder the owner never marked as a workspace.

### Approaches considered

- **A. Rules follow the repository each action touches. Chosen.** This is the estack
  studio session's proposal, accepted by the owner. Each repository keeps its own
  `.estack/`, and the engine opens the one the call touches. The studio already reads one
  `state.db` per repository.
- **B. A workspace-level `.estack/` with its own database.** Rejected. A repository's
  tasks would live in two places, and its rules would depend on where the session
  started.
- **C. Sessions must start inside a repository.** Rejected. It rules out case B and HQ,
  which the owner wants.
- **How a workspace is recognised: a marker file. The owner chose this on 2026-11-29.**
  The other way was automatic: any non-repository folder with a set-up repository one
  level down. It needs no setup, but it would make any parent folder a workspace as soon
  as one repository inside it opts in. In a workspace, edits to the other repositories
  without estack are denied, so that would surprise the owner.

### What a workspace is

- **The marker.** A workspace is a folder that isn't inside a git repository and holds
  `.estack-workspace.yaml`. It is the owner's declaration, made by
  `estack workspace init [folder]` (or `/estack:setup` run in that folder). Its first
  version holds only `version: 1`.
- **Members.**
  - Each folder one level down that is a git main checkout is a member, named by its
    folder name.
  - A folder that is a linked worktree of a member, such as `shop-api-orders`,
    belongs to that member, grouped by git common directory.
  - Other folders (`Documents/`, `reports/`) are not members.
  - A member is set up when its main checkout has `.estack/policy.yaml`.
- **`estack workspace init`.**
  - It refuses inside a git repository, and in a folder already inside another workspace
    (ruling R28, 2026-11-30).
  - It refuses a folder holding a workspace up to three folders below it, which the new
    marker, as the outermost, would take over (follow-up, 2026-11-30).
  - It writes the marker and lists the members, set up or not.
  - It prints, without writing them, Claude Code `permissions.deny` rules the owner can
    add to keep members without estack unreadable, for example `Read(./id-scans/**)`.
  - It says each repository opts in by running `/estack:setup` there, and that this is
    the owner's call per repository. Opting in also builds that repository's local code
    map.
  - Run again on a workspace, it leaves the marker as it is and reports the members.
  - Exit codes: 0 when the folder is a workspace afterwards; 1 when refused (inside a git
    repository, inside another workspace, holding a workspace, or no such folder), with the
    message on stderr; 2 for bad usage.
  - With `--json` it prints one object on stdout. On success that is `{"ok": true,
    "workspace", "created", "members": [{"name", "path", "set_up"}]}`; on failure,
    `{"ok": false, "code", "message"}`.
  - It needs no owner check: it only writes the marker. The marker is still the owner's,
    since it decides which repositories the workspace's rules cover. An agent may run it
    only for its own start folder, and not when that folder is inside another workspace
    (Bash, below). Agents can't write, edit or remove the marker file itself (R28).
    estack studio runs it for the owner's "Make it an estack workspace" click.
- **Which sessions it covers.** A session is inside workspace W when W is the outermost
  folder holding a marker among its start folder and the three folders above it (R28: a
  marker made inside a workspace never re-homes a session). That covers sessions started
  in a member, and studio floors in `<repo>-wt/<slug>`.
- **An HQ session** is one whose start folder is W itself.
- **The hook script** starts the engine for every session inside a workspace, as well as
  for sessions in a set-up repository. Anywhere else it still exits without starting
  Node.

### Rules follow the repository a call touches

These apply in every session where estack is active: one started in a set-up repository,
or one inside a workspace. A session started anywhere else stays dormant, as today; see
Risks for why.

- **File tools** (Edit, Write, MultiEdit, NotebookEdit). The file's repository is the main
  checkout its git common directory resolves to. Then:
  - **set up:** that repository's edit rules, as today. The session's bindings, claims and
    exempt paths are read from that repository's `state.db`. A repository session can't
    start a task in another repository (below). So when the edit needs one, the denial
    starts with exactly `estack: needs a task in <main checkout path>` and says to do the
    work in a session started in that repository. In the studio, that is the "Start a
    feature in <repo>" button; the studio matches the prefix. An HQ session gets that
    repository's usual denial, telling it to call `start_task` with that `repo`. This
    holds with or without a workspace marker;
  - **not set up, and it's the session's own repository:** nothing, as today;
  - **not set up, another repository that is a member of the session's workspace:** deny,
    with a reason that starts with exactly `estack: not set up in <main checkout path>`.
    The rest says agents can't change it from this session, and that setting it up is the
    owner's decision. It is worded so an agent doesn't read it as an instruction to set
    the repository up. The studio matches the prefix;
  - **not set up, any other repository** (outside the workspace, or the session is in no
    workspace): nothing, as today. A scratch clone in `/tmp` or another project is not
    the workspace's business;
  - **not in a git repository** (notes, the workspace folder's own files): nothing.
- **Read and Grep.** The "map first" rule (section 9) of the path's repository, when it is
  set up. Nothing otherwise.
- **Bash.**
  - The command's folder is the one its leading `cd <dir>` or `git -C <dir>` names (the
    parser phase 6 built for the push check). Otherwise it is the hook input's `cwd`.
  - **Folder in a set-up repository:** that repository's `patterns`, the built-in denies
    and the push check, as today.
  - **Folder in another member without estack:** `git commit`, `git push` and
    `gh pr create` are denied with the `not set up` reason. Other commands pass, so
    reading with `git log` or `ls` works.
  - **Setting up a repository is the owner's** (owner, 2026-11-28: opting in is their call
    per repository). An agent's `estack init` aimed at any repository other than the
    session's own is denied, inside a workspace or not. An agent's
    `estack workspace init` is allowed only for its own start folder, which is how
    `/estack:setup` run in a workspace folder makes the marker. Opting in builds a code map of the
    whole repository, so this keeps `id-scans` from being mapped by an agent. The owner
    sets a repository up from a session started in it (`/estack:setup`, as today), or
    in a terminal.
  - **A `git init` in the workspace folder or a folder above it** is denied in every
    session inside the workspace, since a marker inside a git repository is ignored and
    the workspace would switch off, and so is one the hook can't follow. A `git init` for a
    new folder inside it passes: that is a new member (follow-up, 2026-11-30).
  - **Folder outside every repository** (the workspace folder itself):
    - the command is checked against every set-up member's patterns, and the strictest
      result wins: deny, then ask, then allow;
    - an `ask` is recorded as an `ask` event in each member whose pattern matched, each
      with the same `tool_use_id`;
    - a `git push` is denied, saying to name the checkout (`git -C <checkout> push` or a
      leading `cd`).
- **Git hooks** are unchanged. They already run inside each repository, wherever the
  command came from.

### Engine tools and owner commands in a workspace

- **`repo` on engine tools.**
  - In an HQ session, every engine tool takes `repo`: a member's folder name, or a path
    inside it. The MCP server knows it is in a workspace from its own start folder.
  - `repo` is required for every tool except these:
    - `status`, which covers all set-up members;
    - `resume`, which scans them;
    - a session `handover` (no `task_id`), which is written into every member the
      session works in.
  - Every result carries `repo`, since task ids repeat across repositories.
  - A member without estack gives the `not set up` error.
  - In a repository session, `repo` must be absent or name the session's own repository.
    Work in another repository starts in a session of its own; the studio's "Start a
    feature in <repo>" does that.
- **`start_task` from HQ.**
  - It always makes a worktree.
  - For repository R, the caller's checkout is R's main checkout. The feature's worktree
    and its workers' worktrees go under `<R main checkout>/.estack/worktrees/`, as for a
    phase 6 CTO in the main checkout. That is inside the workspace folder, where the HQ
    session's Bash can reach it.
  - The HQ session is bound as `cto` in R's `state.db`.
- **`feature_key`.**
  - It is an optional input on a feature task (no parent) in any session.
  - If it is left out, the engine makes one from the title plus six hex digits, and
    returns it.
  - Format: `^[a-z0-9][a-z0-9-]{2,63}$`.
  - Workers inherit their feature's key.
  - To add a repository to an existing feature, the HQ session passes the same key to
    `start_task` there.
  - A key already used by another session's task in any member is refused, so two HQ
    sessions' features never merge into one in the studio's view.
  - It links tasks only and enforces nothing.
- **Owner commands.**
  - Run from the workspace folder, `estack allow`, `release`, `skip`, `cancel` and
    `override` take `--repo`. Run inside a repository, they work as today.
  - `estack status` in the workspace folder covers every member, set up or not.
  - The `status` engine tool marks each task `mine: true` or `false`: whether the calling
    session owns it (bound as `cto` to it or its parent). That holds in any session, so
    one CTO can tell its features from another's at a glance.
  - `allow` and `release` gain `--json`. It prints one object on stdout: `{"ok": true,
    ...}`, or `{"ok": false, "code", "message"}`. The exit codes are unchanged.

- **Only a task's own session changes it.**
  - `complete_step`, `run_check`, `claim_symbol` and a task `handover` refuse a task the
    calling session isn't bound to, and whose parent it doesn't own, in that repository.
    The refusal names the task and the repository.
  - This holds in every session, not only HQ: phase 6 already allows several CTOs in one
    repository, and in a workspace task ids repeat.
  - Today only the tools that start, plan, withdraw or grant check this. A mistyped
    `repo` with a valid id would otherwise record a passing check or a review on another
    CTO's task, and could clear its push.
  - A worker or verifier is a subagent of its CTO's session, so it passes. A session that
    took over through `resume` is bound, so it passes too.

### Several HQ sessions

Nothing special is needed: each HQ session is its own CTO.

- Ownership is by session, so HQ 2 can't start a task under HQ 1's feature.
- A file one HQ's feature holds is "across two CTOs" for the other, so the owner decides
  with `estack allow --repo <member> ...`.
- Handovers are told apart by the session that wrote them (below).
- `feature_key` keeps their features apart for the studio.

### Handover and resume from HQ

- **Saving.** A session handover from an HQ session is written into each set-up member
  where the session holds tasks, or into every set-up member when it holds none.
  - Each row has the same goal, plan, decisions and questions, that repository's tasks,
    and `checkout` set to the workspace folder.
  - `handover_saved` is logged in every member a row is written to, with that member's
    row id.
  - A task handover goes into the task's repository.
  - `PreCompact` does the same automatically when the session holds tasks.
- **Offering.** `SessionStart` in the workspace folder scans the set-up members for
  waiting rows with `checkout` set to the workspace folder, and groups them by the session
  that wrote them.
  - One group, from a session that isn't still running: "call resume now".
  - Several groups: they are listed, and the owner picks.
- **Resuming.** `resume` with `repo` and `handover_id` consumes every waiting row from that
  row's session in the workspace, and binds the new session to all their tasks. Another HQ
  session's rows are untouched.

### Other hooks in an HQ session

- **`SessionStart`:**
  - the workspace path;
  - the set-up members, each with its open features and their keys, each marked as this
    session's or another session's (owner, 2026-11-29);
  - the members without estack, with "agents can't change these here";
  - the waiting handovers.

  Members' briefs are named by path, not pasted in.
- **`UserPromptSubmit`, `Stop`, `SubagentStop`, `PreCompact` and `PostToolUse`** run in
  each set-up member where the session or agent has bindings, or where the `ask` was
  recorded.

### For estack studio (its stage W2)

All of these go into `docs/studio-contract.md` in the same PR.

- `tasks.feature_key` (migration 6).
- `meta.reader_version`, starting at `'1'`.
  - It is bumped only when a change would mislead a read-only reader: a rename, a
    removal, or a changed meaning.
  - `schema_version` keeps counting migrations.
  - The studio refuses a newer `reader_version`, not a newer `schema_version`.
- `task_started` payload: `{type, title, branch, feature_key, workspace}`. `workspace` is
  the HQ session's workspace folder, or null.
- `claim_denied` payload: `{path, holder, claim_id, holder_feature_key,
  requester_feature_key, tool_use_id}`. `tool_use_id` is null when the denial didn't come
  from a hook call.
  - When `claim_symbol` finds another task's claim, it now logs `claim_denied` with
    `symbol` and `file` in place of `path`.
- `task_merged {into}` is also logged for a feature, when the engine learns its PR is
  merged into the default branch. That happens lazily, during `status` or `start_task`,
  so the studio makes no promise about timing. Added at the studio's request for its
  report-back notes (owner, 2026-11-29).
- `--json` on `allow` and `release`.
- `estack workspace init <folder>`, with its exit codes and `--json`.
- The two fixed deny prefixes: `estack: not set up in <main checkout path>` and
  `estack: needs a task in <main checkout path>`.
- Every member's `ask` event for one Bash call carries the same `tool_use_id`, and
  `handover_saved` is logged in every member an HQ handover row is written to.
- A wording fix in the contract: engine worktrees go under the CTO session's checkout,
  which is a studio floor when the studio started that session.

### Done when

See section 13, phase 7.

## 17. Make it work (amendment 4)

*Added by amendment 4 (2026-12-05).*

### Why

On 2026-12-04 the owner asked what was wrong with the harness and how to make agents need
him less. The audit ran the plugin in real headless Claude Code sessions (2.1.336) for the
first time. The engine's own tests all passed, yet in a real session:

- Every hook except PreToolUse ran the engine twice and printed two JSON objects. Claude
  Code rejects that output, so the SessionStart context, the UserPromptSubmit reminder
  and the Stop and SubagentStop blocks never reached the agent, and approvals were logged
  twice (`core/hooks/scripts/estack-hook.sh:34-36`, since 2026-11-27).
- No seat could call an engine tool: every `core/agents/*.md` has a `tools:` list without
  them. A worker could not record a step or search the map, and a reviewer seat could not
  record `review`.
- The hook script went dormant when a session started in a subfolder of a set-up
  repository, or in a linked worktree whose checkout has no `.estack/policy.yaml` (every
  studio floor until the owner commits the policy).
- A commit added after `verify` passed could still be pushed: `head_sha` is stored with the
  evidence and never compared.
- A code task could start on the default branch and its commits went straight onto it.
- A hook event over about 64 KB (a large Write) was denied as "invalid hook event".
- A PreToolUse hook that passes its 10 s timeout lets the call through.
- One `run_check` blocked every other engine call of the session for its whole run.
- The command gate matched words anywhere in a command, so `grep "git push" docs` or a
  commit message mentioning `gh pr create` was denied or sent to the owner (an audit of
  129 ordinary commands judged 51 verdicts wrong).
- `/estack:setup` was denied by its own gate when it wrote `governance.json`.
- The handover nudge measured against 200,000 tokens on models with a 1M window.

Fixing the hook script also switches on a dormant problem the estack studio session found:
a new session in the same checkout or workspace folder is told to "call the resume tool
now" for another session's waiting handover, including one written automatically before a
compaction, and both sessions end up bound to the same tasks.

### Goals, non-goals, anti-goals

- **Goals:**
  - every hook works in a real Claude Code session, proven by tests that run the shipped
    script and by a live check;
  - the gates hold wherever a session in a set-up repository starts, and fail closed when
    they cannot run;
  - workers and reviewers drive their own steps through the engine;
  - the owner's decision (2026-12-05): a verified branch is pushed and its PR opened
    without asking; merge, deploy and migration still ask;
  - ordinary commands (searches, commit messages, dry runs) are not stopped.
- **Non-goals (later PRs):** the studio's buttons and inbox (the studio session is doing its
  side), trimming playbooks and seats, model choices, auto-compact and an unattended loop,
  a learning step for grants, the second adapter.
- **Anti-goals:**
  - a fix that is only proven by engine-level tests again;
  - a push that reaches the default branch without a PR;
  - any change to what the studio reads that the studio hears of only after the PR.

### Approaches considered

- **A. Repair inside the current design. Chosen** (owner, 2026-12-05). Keep the engine,
  hooks and plugin; fix what the audit found.
- **B. Shrink to the engine and lean on Claude Code's own features** (auto mode,
  background agents, its own worktrees). Possibly the later direction, but it would throw
  away working parts before estack has been used once.
- **C. Make the studio the orchestrator.** Only worth it if real use shows the interactive
  session is the bottleneck.

For pushes: **auto when verified** (chosen by the owner), ask once per feature, or ask on
every push (today). For the command gate: **match a command's own words** (chosen),
keep matching text with a list of exceptions, or move all push and commit rules into the
git hooks and drop the Bash gate. Matching words keeps the refusal before the command runs
and still covers commands an agent wraps in `bash -c`.

### 17.1 The hooks run once and are tested as shipped

- The hook script runs the engine once for every hook and passes its exit status on.
- Tests run `estack-hook.sh` itself, through `/bin/sh`, for every hook name the plugin
  registers. Each asserts that stdout is empty or exactly one JSON object, and that the
  engine ran once (for PostToolUse: one `approved` event and one `approvals` row per
  approved call; for PreCompact: one handover row).
- **Self-check.** An estack MCP tool call that arrives without a stamped `actor`, in a
  repository that is set up, means the PreToolUse hook did not run. A task-changing tool
  then fails with a new error code `HOOKS_OFF`, naming the likely causes (the plugin's
  hooks are not loaded, the session runs outside the plugin, a Claude Code change). Read
  tools (`status`, the code-map tools) still answer, with a `warning` field saying the
  same. The SessionStart context starts with one fixed line: `estack: hooks active in
  <main checkout path>` in a repository session (a subfolder, linked worktree or studio
  floor names its main checkout), `estack: hooks active in workspace <workspace path>` in
  an HQ session and in a session started inside a workspace in no repository (which today
  prints nothing at session start; it now prints this line and nothing else). The line is
  printed for every SessionStart source (startup, resume, clear, compact) and is always the
  first line of the context; the studio reads its presence as "the gates are live". The
  orchestrator skill tells the agent: in a repository that has
  `.estack/policy.yaml`, a session without that line has no working gates; report it and
  do no gated work.

### 17.2 Handover offers go only where they belong

This must land in the same change as 17.1.

- **Automatic handovers** (written by PreCompact) are offered only to the session that
  was compacted, through `SessionStart` with source `compact`, as today. They are never
  offered to another session, never put in the "call the resume tool now" line, and are
  listed by `estack handovers` marked `auto`. The owner or the studio can still resume
  one by `handover_id`.
- **In an HQ session**, waiting workspace handovers are listed with their ids and the
  saving session, and the agent is told to resume one only when the owner or the studio
  names it. It is never told to resume on its own.
- **In a repository session**, one waiting manual handover from a session that has been
  quiet for 10 minutes is still offered with "call the resume tool now". That is the
  `/clear` flow, and handovers are already scoped to their checkout.
- `resume` with a feature's `task_id` also binds the caller to that feature's open
  workers, as a session handover's resume already does, so a fresh session recovering a
  feature needs one call.
- Left for later: moving bindings on resume (so the old session loses its tasks). That
  changes `task_bindings`, which the studio reads.

### 17.3 The gates hold wherever the session starts

- The hook script finds the policy from the repository's main checkout: when the quick
  checks of the start folder and `cwd` find nothing, it asks git for the common directory
  (as the engine does) and looks for `<main checkout>/.estack/policy.yaml`. A subfolder, a
  linked worktree and a studio floor whose checkout lacks the uncommitted policy are all
  covered, since the engine already reads the main checkout's policy. The script still
  starts no Node where estack does nothing; the cost there is one git call.
- **Fail closed on timeout.** The PreToolUse entries for the gating tools (file tools,
  Bash and the estack MCP tools) set `onFailure: "block"` (Claude Code 2.1.295 or later).
  Read and Grep get their own entry without it, since they fail open.
- **Large events.** The hook command reads its whole input whatever its size. The MCP
  server's code is loaded only by the `mcp` command, which also shortens every hook's
  start.
- **Under load.** The git calls that find the repository get the hook's time limit. A
  busy database gets one bounded retry inside the hook's time budget; if it is still busy,
  the denial says it is temporary and to retry.

### 17.4 Long commands do not block the engine

The policy's `test` and `verify` commands, `commands.worktree_setup` and `git worktree
add` run without blocking the MCP server, so other agents' engine calls are answered
while one runs. A command that times out is killed with everything it started (its
process group). The state checks around the run (the step is still next, the task still
open) stay as they are.

### 17.5 Seats reach the engine; only the orchestrator runs it

- Seats keep their `tools:` allow-lists, so no seat gains Bash, web access or other MCP
  servers it does not have today. Each list adds `ToolSearch` and the sixteen estack tools
  by full name (`mcp__plugin_estack_estack__status` and so on). The engine refuses what a
  seat may not do (below), so every seat gets all sixteen. (My call: narrow lists over
  dropping them.) If the live check shows a plugin seat cannot call an MCP tool named in
  its list, the fallback is to drop the list and add today's missing tools to
  `disallowedTools`, so each seat's other capabilities stay as they are.
- The engine enforces the roles the prose described. A call with an `agent_id` is refused
  (`OWNER_ONLY`, "report to your orchestrator") for `start_task`, `plan_tasks`,
  `accept_overlap`, `allow_edit` and `withdraw_task` (the last already is).
- `worker.md` gets an engine section: the task id and worktree come in the brief; the
  worker runs `context_for` and `find_existing` itself and records `reuse_check`, records
  its `implement` or `fix` commit, and runs `run_check` with `test`; it never pushes and
  never calls the orchestrator's tools. A verifier or reviewer seat runs `run_check` with
  `verify` and records `review`. The orchestrator records `plan`, `merge` and `pr`.

### 17.6 Pushes (owner decision, 2026-12-05)

- **A new policy list, `actions.auto_when_verified`.** An action in it runs without asking
  when the task's newest passing `verify` evidence ran on exactly the commit being pushed,
  and is denied otherwise, naming the fix ("commit <sha> was added after verify; run
  run_check with step verify again"). `git_push` (which covers `gh pr create`) moves
  there in the policy `estack init` writes. A policy that keeps `git_push` under `ask`
  behaves as today. An owner override still turns the denial into a prompt.
- **What counts as the pushed commit.** For `git push`, the head of the branch being
  pushed (the parser already finds it). For `gh pr create`, the head of the branch the PR
  is opened from. The pre-push git hook makes the same check on the commit git is about to
  send, so a push that slips past the Bash gate meets it again.
- **The default branch.** Pushing to the default branch is always denied for agents,
  whether by naming it, by `HEAD:main`, or from a task that sits on it. The pre-push hook
  refuses any agent push whose remote ref is the default branch. An owner override still
  allows one push, after a prompt.
- **No code task on the default branch.** `start_task` for a task type with a `pr` step,
  called in a checkout that is on the default branch without `worktree`, makes the
  feature's branch and worktree as if `worktree: true` had been passed, and says so in its
  result. A spike (no `pr` step) may still run on the default branch.
- **The same-commit check holds whatever the policy says.** Under `ask` too, a push whose
  commit is not the verified one is denied rather than asked (the bug the audit found),
  and the pre-push hook always checks it, without reading the action lists. (My call.)
- **Verifying again.** While a task is open, `run_check` with `verify` may run again after
  its `verify` step is done, as often as needed. A passing run adds evidence with the new
  `head_sha`; a failing run is recorded with `ok` 0 and undoes nothing, and since the push
  check uses the newest passing run, the changed commit still cannot be pushed. `review`
  is not reopened by a new commit (left for later). (My call: this keeps the fix loop
  after a review or a CI failure free of owner stops.)
- **After the PR.** Once its `pr` step is recorded a task is `done`, so edits need a task
  again. Follow-up work on the PR (review comments, CI fixes) is a new task started in the
  same checkout on the same branch, with its own `verify`; the push check takes the newest
  open or done task on the branch, as today. The orchestrator text says so. (My call.)
- **A skipped verify.** When the owner skipped `verify` (`estack skip`), there is no
  verified commit, so a push asks the owner instead of running on its own. (My call.)
- **Recorded.** A push the hook lets through on its own writes no `ask` event. It writes
  `auto_allowed` {tool_use_id, action, command, task_id, head_sha} at PreToolUse. A push
  the hook denies for these rules writes `gate_denied` {tool_use_id, action, command,
  reason} with `reason` one of `unverified`, `changed_commit`, `default_branch`. Both are
  new event kinds.
- **Unchanged:** workers never push (they merge into their feature); `merge`, `deploy` and
  `db_migration` ask; a tag push and a remote branch deletion ask instead of being denied.

### 17.7 The command gate reads commands, not text

- Each part of a command (as the parser already splits it, after wrappers such as `env`,
  `sudo`, `timeout` and `nice`) is matched by its program and its words. A pattern such as
  `git push*` matches a part whose program is `git` and whose subcommand is `push`, git's
  own options allowed in between. Quoted arguments, commit messages and here-document
  bodies are data.
- A string that a shell or interpreter in the command will run (`bash -c`, `sh -c`,
  `eval`, a here-document fed to a shell, `ssh <host> '<command>'`) is parsed as a command
  itself; where the parser cannot follow it, it falls back to today's text match, so
  wrapping a push in `bash -c` is still caught.
- **Built-in denies become word rules:**
  - `--no-verify` as an option of `git commit` or `git push`, and `-n` in a short-option
    cluster of `git commit` only (for `git push`, `-n` is a dry run and passes);
  - setting `core.hooksPath` (`git config`, `git -c core.hooksPath=...`);
  - `estack skip|cancel|override|allow|release`, by program and subcommand;
  - setting or unsetting `CLAUDECODE` (an assignment, `unset`, `env -u`);
  - a program that writes the engine's own files: `.estack/state.db*`,
    `.estack/policy.yaml` and `.estack-workspace.yaml` (`sqlite3` on the database, `rm`,
    `mv` or `cp` onto them, a redirect into them), and `rm` of the `.estack` folder
    itself. Everything under `.estack/worktrees/` is a worker's working copy and is not
    covered.
  Reading (`ls .estack`, `cat .estack/policy.yaml`, `grep CLAUDECODE`) passes.
- **New rule:** `git clean` with `-x` or `-X` would delete `.estack/state.db`; it is
  denied unless the command excludes `.estack` (`-e .estack`), and the reason says so.
- The default `deploy` and `db_migration` patterns drop read-only forms (`--help`,
  `--dry-run`, `rails db:migrate:status`, `kubectl rollout status`, `psql -c` with a
  `select`) where a word rule can tell them apart. Which forms exactly is for the builder,
  using the audit's command list.

### 17.8 Smaller fixes

- `exempt_paths` in the policy `estack init` writes adds `.claude/enterprise/**`, so
  `/estack:setup` can write the knowledge index and governance file after init.
- The handover window defaults to 1,000,000 tokens. The ratio skips transcript entries
  with no usage and logs once (`context_unknown`) when it cannot be read.
- `estack cancel` and `estack skip` take `--json`, printing `{"ok": true, "task_id",
  "cancelled": [ids], "kept_worktrees": [...]}` and `{"ok": true, "task_id", "step",
  "closed"}`, or `{"ok": false, "code", "message"}` with exit 1, as `allow` and `release`
  do. The studio needs these for its Cancel and Skip buttons.
- A new command, `estack capabilities --json`, prints `{"ok": true, "capabilities": [...]}`
  naming what this engine supports, starting with `hooks-main-checkout`,
  `hooks-active-line`, `auto-when-verified`, `json-cancel-skip`, `resume-binds-workers`
  and `gate-events`. It writes nothing and runs with `CLAUDECODE` set. The studio uses it
  to tell an old engine from a new one.
- The studio contract is corrected (E4): a CTO has a `cto` row on every task it starts,
  workers included; workers are recognised by `parent_id`.

### For the studio

All of these go into `docs/studio-contract.md` in the same PR, and the studio sees this
section before it is built:

- the SessionStart lines `estack: hooks active in <main checkout path>` and `estack: hooks
  active in workspace <workspace path>`, and the new error code
  `HOOKS_OFF`;
- handover offers (17.2): automatic rows only to their own session; HQ never told to
  resume on its own;
- `git_push` no longer produces an `ask` when verified, so no approval card appears for
  a verified push; a push of unverified or changed code is denied, and an agent push to
  the default branch is always denied;
- the new policy key `actions.auto_when_verified`;
- `verify` may have several evidence rows after its step is done (17.6), and PR
  follow-up work is a new task on the same branch;
- `--json` on `cancel` and `skip`, and `estack capabilities --json`;
- the event kinds `auto_allowed` and `gate_denied` (17.6);
- `resume` with a feature's `task_id` binds its open workers too (17.2);
- new deny wording (not fixed): the verified-commit denial, the `git clean` denial, the
  busy-database denial, the worker refusals;
- E4 wording; E1 (names are freed only by `release --task` or the holder closing; `allow
  --with` does not free them).
- With 17.3 a floor whose checkout lacks the uncommitted policy is gated through the main
  checkout, so the studio's pre-flight refusal for that case is no longer needed.

### How it is built

One PR from branch `make-it-work`. Nothing is built until the owner approves this section
and the estack studio session has reviewed it; the studio's answers are folded in first.

### Done when

The engine and generator tests pass, `npm run check:claude` passes, and a live check in
real headless Claude Code sessions (`claude -p --plugin-dir`, with `--include-hook-events`
and `--debug hooks`, in throwaway repositories with a local bare remote) shows each of
these in the stream or the debug log:

1. SessionStart, UserPromptSubmit, Stop and SubagentStop outputs are accepted
   (`outcome: success`). The agent quotes the session-start line, and a Stop with an
   unrecorded commit is blocked once and the agent records the step.
2. A seat subagent (`estack:estack-verifier`) calls `status` and records `review`; the
   same seat calling `allow_edit` is refused.
3. An edit with no task is denied in a session started in a subfolder, and in a linked
   worktree whose checkout lacks the uncommitted policy.
4. A 300 KB Write with an open task goes through.
5. After `verify`, `git push` of the feature branch to the bare remote runs with no
   prompt; after one more commit it is denied; `git push origin HEAD:main` is denied;
   `gh pr create --head <branch>` gets `allow` from the hook (the PR itself is not
   created).
6. `grep -rn "git push" .`, `git commit -m "explain --no-verify"` and `git log -n 3` pass;
   `git commit --no-verify` and `git clean -fdx` are denied.
7. A `status` call sent while a slow `run_check` runs is answered before the check ends.
8. After a compaction (`/compact` in a scripted session, or a recorded PreCompact), a
   second session in the same checkout is not told to resume it.
9. `/estack:setup` runs to the end in a fresh repository without a denial.

## 18. The light path (amendment 5)

*Added 2026-12-12, at the owner's request after an A/B test.*

### Why

On 2026-12-12 plain Claude Code and estack (main at 3ceeb20) each did six real past changes in auto-lab, twice, on Opus, graded by the original commits' tests. Both passed 12 of 12. estack cost 2.5 times as much ($13.34 against $5.39) and took 1.9 times as long, and neither arm used a subagent. The extra came from three things, measured:

- **Starting load.** A session with the plugin carried about 14,000 more tokens than a plain one before any work. 13,000 of those were the 28 seats' listing, mostly their `tools:` lists: section 17.5 added the sixteen engine tools by name to every seat. Invoking `/estack:poteto-mode` added about 11,000 more. The model re-reads this on every turn.
- **Record keeping.** About ten extra turns per small task: loading the engine tools, `start_task`, recording `reproduce`, a second search for `reuse_check`, recording `fix`.
- **The tests ran three times.** The agent ran the suite, then `run_check test`, then `run_check verify` ran typecheck and the suite again.

### What changes

- **A `quick` task type** in the policy `estack init` writes: `quick: [verify, pr]`. A small, clear change is started as `quick`, edited and committed, and checked once with `run_check verify`. The push rules of section 17.6 are unchanged: a verified commit pushes without asking; nothing reaches the default branch without a PR. The engine needs no other change.
- **The orchestrator text puts the light path first.** `poteto-mode/SKILL.md` becomes a short core: the goal, the light path, when to take the full path, the gates, and pointers. The full-path material (playbook routing, delegation modes, enterprise orchestration, parallel work, HQ, the delivery pipeline) moves to reference files under `poteto-mode/references/`, read only when the full path is taken.
- **When to take the full path.** The change touches more than one area, adds a module or an interface other code will use, needs a design decision, splits into parallel work, is a migration, a release or an incident, or the owner asks for it. Otherwise `quick`.
- **One full test run.** On the light path the agent runs only focused tests while it works and lets `run_check verify` run the full check once.
- **Seats inherit their tools.** Seats drop their `tools:` lists and keep `disallowedTools` (section 17.5's fallback, now chosen on measurement): `Agent` for all but `poteto-agent`, `Write` and `Edit` for reviewing seats, and `Bash`, `WebFetch` and `WebSearch` for the three seats that never had them. Each seat keeps the engine tools, since nothing denies them.

### Not in this change

Removing or merging seats (the 18 enterprise seats cost about 2,500 tokens per turn) and moving specialist knowledge into skills: the owner's call, later.

### Done when

The engine and generator tests pass, `check:claude` passes, a session with the plugin and `/estack:poteto-mode` starts with no more than about 6,000 tokens over a plain one, and the same six-task test, re-run for the estack arm, passes 12 of 12 at a cost and time much closer to the plain arm.

## 19. Trusting a verify (amendment 6)

*Added 2026-12-22, approved by the owner after a review of the light path.*

### Why

Three things let a push through on a `verify` that proved less than it said, each reproduced in a throwaway repository:

- A new file the agent forgot to `git add` was there for the check and missing from the pushed commit.
- The gate took the newest passing run, so a commit that failed, failed, passed and failed again could be pushed.
- A flaky check had no rule. In two of the twelve light-path runs of section 18's re-run, verify failed on timing tests and the agent waited 35 to 45 minutes for a quieter machine.

### What changes

- **Untracked files.** `verify` refuses to run while git lists an untracked file it does not ignore, and names the files. This replaces ruling R7. Untracked files under `.estack/` do not count, since agents may not commit the policy. Ignored files and stale build output can still make a check pass: only a clean checkout in CI rules that out.
- **The newest run on a commit wins.** A push is denied when a newer `verify` failed on the commit that passed. This replaces "a failing run undoes nothing" in section 17.6. The step stays `done`.
- **One rerun.** The engine runs the first failed `verify` on a commit once more. It does not when the run timed out, HEAD moved, or the run left the checkout changed. Both runs are evidence, and a pass on a commit that also failed is marked `flaky`. The rerun doubles the time of a real failure.
- **After a second failure** the result tells the agent to diagnose once, then fix or report, and never to wait on load or weaken the check. The engine does not enforce this: an agent can still call `run_check` until it passes, and that pass is marked `flaky`.

## 20. Changed checks, and one rule for asking (amendment 7)

*Added 2026-12-22, approved by the owner.*

### Changed checks

An agent could turn the test script into `true`, or skip a failing test, and get a green verify and an unprompted push. Editing tests and CI is ordinary work, so the engine does not block it. It makes it visible:

- The engine compares the branch with where it left the default branch and lists CI files, test configuration, changed or removed `package.json` scripts, files the policy's commands run, and test files that were deleted, gained skipped or focused tests, or lost tests or assertions.
- A passing `verify` returns the list. The `pr` step is refused until the PR's "Checks changed" section names each file.
- Over the 23 pull requests already merged in estack and estack studio it would have flagged 5, each correctly.

Not caught: a changed expected value, a weakened helper outside a test file, and an agent that opens the PR and never records it. The reasons given are for the owner to judge.

### One rule for asking

The rules on when to ask were spread over several files that disagreed, and the light path had none for an unclear requirement. The Asking table in `poteto-mode/SKILL.md` replaces them, and the other files point to it. The pstack principle Never Block on the Human is unchanged and agrees with it. That questions will be rare is a prediction; the trial should count them.

## 21. Eleven seats, and a review for every change (amendment 8)

*Added 2026-12-22, at the owner's request.*

### Seats

Seventeen specialist agents are gone. Their knowledge is twelve pages in `skills/specialist-guides`, read by whoever does the work. A seat is for work that needs its own context: a read that would flood the main one, a check by someone who did not write the code, or a parallel slice. A session with the plugin starts 1,400 tokens over a plain one, down from 3,102. `run_check` and `complete_step` no longer repeat the output of earlier runs. Delegation and the three-way bakeoff in the feature playbook are now a choice.

### Every change is reviewed

`quick`, `bugfix` and `refactor` had no review step, and nothing tied a `feature`'s review to a commit. A large change could close as `quick` with nobody having read it.

- The engine reads the branch's diff, so the task's type does not matter. Any code change needs a review. One that touches only tests, prose or lockfiles does not.
- A passing `verify` adds or reopens a `review` step. The `pr` step checks again, for a commit made after it. The push and the PR do not wait, since the merge is the owner's.
- Only an agent that had no hand in the change completes it: not the session that runs the task, nor anyone who started it, edited or committed in its worktree, or worked on a part of it. Blank findings do not count.
- An approval covers the commit its reviewer names as read. Code changed later is reviewed again; an unchanged file is not. Approvals count for the branch, so follow-up work is reviewed on its own.
- A review that asks for changes is a normal result and opens the step again. Until a reviewer approves after it, every changed file counts as unreviewed. Otherwise the next approval, of another file, would lose what was asked for.
- When code is taken back and nothing is left to review, the step closes again.
- The policy's `review_paths` narrows this to some folders, and `[]` turns it off. A policy without the key reviews everything. Verify names an entry that matches nothing, since a wrong path would turn the review off unnoticed.

A first version reviewed only a list of risky folders, to save cost. The owner chose every change: a list has to be right in advance, and an agent does not tire of reviewing as a person does. The trial should watch what it costs on small tasks and what it finds.

An independent review before the merge found ways round the first version: an author could approve its own change, an approval counted for commits nobody had read, and a folder in `review_paths` turned the review off. The rules above are the repaired ones.

Not covered: a reviewer that approves without care, or names a commit it did not read. It runs on the same vendor's models as the author.

## 23. A pass means this commit, with this check (amendment 10)

*Added 2026-12-26, after an audit of the harness. It adds to sections 19 and 20.*

One shell line could empty a check that git doesn't know, such as `.estack/verify.sh`, and nobody was told. A commit made while `verify` ran left a pass on the commit before it. The sum "412 passed" was pushed out of the answer by warnings, and the answer of a check of 40 minutes was lost.

- **A pass belongs to the commit it began and ended with.** When the branch moves on meanwhile, the row stays a pass and has no commit. Files that change meanwhile are counted and told, and refuse nothing.
- **A check has a fingerprint:** its command, and the content of each script the command starts, read in the task's own folder before and after the run. Another content than the owner knows is marked in every row until the owner says yes to a push whose question names it. It is compared with what the owner knows and not with the row before, or a `test`, a part or the engine's own second run would use the change up.
- **The answer quotes what the output says about what ran**, also beside a pass, and says when the output gives no number. The end of both outputs is kept.
- **The same check runs once on one commit.** A `test` with the command of `verify`, on exactly that commit, counts as it. Asked for again, `verify` runs.
- **Of two runs at once each leaves its row**, and the newest decides: a failure that comes after a pass takes it back.
- **The last `verify` of a feature in parts** says that it has to cover the feature as a whole. The engine has one command, so it can't say that it did.
- **Time.** A tool call may stay silent for 4.5 hours, since a check may take 2 hours and a failed `verify` runs twice. A hook has 120 seconds in place of 10, and one git call in it 20 in place of 5: with a git that needs 12 seconds, the question at a push takes 85.
- **The code map is off** in a new policy, also where Graphify is installed.

Not covered: what a script calls in turn, what stands behind `npm test`, files that git ignores, and a check that was empty before its first run was written down. After a no, the git hook can't tell a push hidden in a script from the one the owner was asked about.

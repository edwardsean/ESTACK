# estack

My agentic engineering harness for Claude Code. It starts from
[pstack](https://github.com/cursor/plugins/tree/main/pstack) by Lauren Tan, a
disciplined workflow system for coding agents, and adds an enterprise SDLC layer
on top: specialist guides, governance, business-rule cards, and approval gates on
risky commands.

The short version: you give it a goal and a way to check it's done. One
orchestrator picks the right playbook, hands pieces of work to subagents with one
job each, makes independent reviewers check the result, and stops for a human
before anything that touches shared systems (merge, deploy, migration). A branch
is pushed and its PR opened without a stop only once the engine has verified
that exact commit.

What makes it a harness rather than a set of instructions: a small **engine**
outside the model records every task, its required steps and the evidence for
each step, and **hooks** check that engine before every code edit, risky command,
agent commit, push and end of turn. An agent can't skip a step or claim a test
passed: the engine runs the tests itself, and the hooks block what isn't proven.

## Install

Inside a Claude Code session:

```text
/plugin marketplace add edwardsean/ESTACK
/plugin install estack@estack
/estack:setup-models          # pick a model and effort for each seat, once
```

You need Node 22.5 or newer (the engine uses `node:sqlite`).

In a repository where you want the engine and its guards (plus the knowledge
index and governance policy), run once:

```text
/estack:setup
```

Then commit the policy yourself, from your own terminal. Agents aren't allowed
to commit `.estack/policy.yaml`, so the git hook refuses if they try:

```bash
git add .estack && git commit -m "Add estack policy"
```

Then start real work:

```text
/estack:poteto-mode add CSV export to the orders page. done means the export
test passes and the file opens in Excel.
```

## How it works

![How estack works: your goal goes to one orchestrator, which records the task in the engine, picks a playbook and a delegation mode, and dispatches seats behind an edit guard; each step is proven and recorded by the engine, and a push gate lets a branch out only on the commit its verify passed on, never into the default branch. The engine sits outside the model and the hooks check it at every edit, command, commit, push and end of turn](docs/images/how-it-works.png)

### The pieces, in plain words

**One orchestrator.** `/estack:poteto-mode` is the brain. It reads your goal
and takes the light path for a small, clear change: a `quick` task, focused
tests while it works, one `run_check verify`, then the push, the PR and an independent review. Bigger
work (more than one area, a new interface, a design decision, parallel work, a
migration, a release or an incident) takes the full path, which classifies the
task and matches it to a playbook, a written recipe for that kind
of work (bug fix, feature, refactor, migration, incident, release, and so on).
The enterprise layer runs inside this same loop, so there is never a second
planner arguing about what happens next.

**Playbooks.** 34 of them: 22 from pstack and 12 enterprise ones (requirements
analysis, PRD creation, architecture design and review, database migration, API
contract design, security assessment, enterprise feature and bug fix,
integration testing, release management, production incident). Composition
chains string several together for bigger jobs, and are only as long as the task
needs.

**Seats.** A seat is a subagent with one job, its own tools, and its own model
and effort. A seat inherits the session's tools, the engine's included, minus
what its `disallowedTools` denies. Ten come from pstack (architect, three review panels, judge,
verifier, explorer, mechanic, comment pass, general worker), and one is estack's: an
independent, read-only code reviewer.

A separate agent is for work that needs its own context: a read that would flood
the main one, a check by someone who did not write the code, or a slice that runs
in parallel. Knowledge is not a reason. What a security, database, API or
operations specialist would insist on sits in twelve short **specialist guides**,
and whoever does the work reads the one it needs.

Two rules hold for every seat: a seat never runs the workflow and never approves
its own work, and the orchestrator alone decides what runs in parallel.
Reviewing seats can't edit files.

**Independent checking.** Nothing is "done" because it compiles. Arena runs three
independent attempts on different models and a judge scores them. Interrogate
runs three adversarial reviewers. A separate verifier re-checks every claimed fix
against the real artifact. Failures loop back to implementation, not a blind
retry.

**Knowledge and rules, scoped.** Per repository, `/estack:setup`
writes a knowledge index (pointers to architecture docs, service catalog, ADRs,
schemas), a governance policy (which change types need architecture, security, or
DBA review), and `/estack:prd-rules` turns a PRD into business-rule cards. Each
subagent only gets the slice relevant to its job.

**The engine and its guards.** The green panel in the diagram. Before any code
is written the orchestrator calls `start_task`, and the engine records the task
and the steps its type requires (for a feature: plan, reuse check, implement,
test, verify, review, PR; for a `quick` change: verify, PR; the engine supplies `quick` to a policy written before it had one). Each step needs real proof: a commit made after the
task started, a test run the engine did itself, a review by an agent that had no hand
in the change. A task that changes code gets that review whatever its type.
Claude Code hooks and git hooks, outside the model, check the engine at every
edit, risky command, agent commit, push and end of turn: no task means no code
edit, and a branch is pushed only on the commit its verify passed on. A verified
push and its PR go ahead without asking; merges, deploys, publishing and migrations wait for
your approval, and nothing reaches the default branch without a PR. Workers never
push. In a repo that didn't opt
in, the hooks do nothing. See [Engine](#engine) and [Hooks](#hooks).

**The code map.** Off, unless you turn it on: `code_map.enabled: true` in
`.estack/policy.yaml`, then `estack map update`. It is a map of your code's
files, functions and who calls what, made with
[Graphify](https://github.com/Graphify-Labs/graphify). With it on, an agent that
starts a task with an `area` gets that part of the map, and `find_existing`,
`context_for` and `who_uses` search it, so a reuse check rests on a real search. A copy of existing
code that slips in holds back verify until it is removed or a reviewer dismisses
it. The map leaves out `.estack/` and anything in `code_map.exclude` in the
policy (`estack map suggest` proposes build output, vendored and generated code).

**24 principles.** Short rules the agent cites when they change a decision: fix
root causes, prove it works, subtract before you add, make illegal states
unrepresentable, build the tool instead of doing it by hand, and so on.

## Engine

A small state engine tracks tasks and steps so the orchestrator cannot claim
progress it has not earned. It ships bundled inside the plugin as
`engine/estack.mjs` and needs Node 22.5 or newer (it uses `node:sqlite`).

**What it stores, and where.** State lives in `.estack/state.db` in the main
checkout (worktrees share it). A repository is opted in only when
`.estack/policy.yaml` exists; `/estack:setup` runs `estack init` to create it,
along with `.estack/brief.md`, which the owner fills in. Every change appends a
row to an events log.

**MCP tools.** The plugin registers an `estack` MCP server (`core/.mcp.json`)
that exposes sixteen tools: `start_task`, `status`, `complete_step`,
`run_check`, `handover` and `resume`, for the code map `context_for`,
`find_existing`, `who_uses` and `dismiss_duplicate`, and for parallel work
`plan_tasks`, `accept_overlap`, `withdraw_task`, `claim_status`, `allow_edit`
and `claim_symbol`. For `test` and `verify` the engine runs the command fixed in
`policy.yaml` itself, in the task's worktree, and never trusts evidence
described in words.

**CLI.** Run `npm link` once in the estack clone to get `estack` on your PATH,
or call `node --no-warnings adapters/claude-code/engine/estack.mjs`. Commands:
`init`, `status [--json]`, `handovers`, `capabilities [--json]` (what this engine supports, for tools such as estack studio), `run --task <id> --step <test|verify>`, `skip`,
`cancel` (both take `--json`), `override`, `allow` and `release` (owner only: let a task into a held
file, accept an overlap across CTOs, free a stale hold with `--path`, or every claim of an abandoned task with `--task`), `map update|status|suggest` (build the code map, show it,
suggest what to exclude), and `mcp`, plus `git-hook` and `map-hook`, which the
installed git hooks call, and `hook` and `tool`, which Claude Code's hooks and the MCP server call (not for you to run). Exit codes: 0 on success, 1 for an engine or
internal error, 2 for a usage error, and 3 when `run` ran the check but it
failed.

**Owner-only commands.** `skip`, `cancel`, `override`, `allow` and `release` refuse to run inside
an agent session (when `CLAUDECODE=1`), as a guard against accidental use; it
is not a security boundary. Run them from a normal terminal.

**Features and workers.** A feature is a task with `worktree: true` and no parent:
the engine makes `feat/<id>-<slug>` under `.estack/worktrees/`. A task that ends in
a PR, started in a checkout on the default branch without `worktree`, gets the same
(its result says `auto_worktree: true`); with `worktree: false` it is refused. A
spike may still run on the default branch. A CTO already in
a feature checkout starts its feature there without a worktree. The CTO splits it
with `plan_tasks`, which reports overlaps to resolve with `depends_on` or
`accept_overlap`, then starts each worker (`start_task` with its `task_id`;
a worker always gets its own worktree, and the stored parent wins) on `task/<id>-<slug>`. A worker's last step is `merge`, which the CTO does into the
feature. Editing a file another task holds is denied, and the CTO sees it with
`claim_status` and allows it with `allow_edit`. A task whose steps have neither `pr` nor `merge` (a spike) gives up its holds when it closes, since it never reaches main. A CTO retires an open worker it will not merge (a bakeoff loser) with `withdraw_task`. `status` lists planned, starting
and kept items, and stray worktrees: folders under `.estack/worktrees/` that git still lists but no task uses, left by a failed start or a crash (listed only, never removed). Its JSON form (`estack status --json`, and the MCP `status` tool without `task_id`) is `{tasks, claims, kept_worktrees, stray_worktrees}`. `estack cancel` takes planned and starting tasks too; on a feature it also cancels the feature's planned, starting and open workers. Both release the holds and remove the worktrees, keeping any with uncommitted changes. Policy
keys: `commands.worktree_setup` (for example `npm ci`) and `claims.exempt`.

### Handover

Long sessions fill their context. The engine measures it and, past
`handover.threshold` (default 0.5 of `handover.window_tokens`, default 1000000),
suggests a handover. The default suits a 1M-token model; on a smaller one set
`window_tokens` in `.estack/policy.yaml` (for example 200000). If the context
grows past `window_tokens` anyway, the engine measures it against 1000000
instead.

1. Finish the step you are on and let the workers report.
2. Run `/estack:handover`. It records the goal, the remaining plan, decisions,
   open questions, and the state of every open task.
3. Run `/clear`. With one handover waiting, the new session is told to load it and
   does so on its own. If several are waiting, it lists each one by id (`#12
   session from 1a2b3c4d 5m ago goal: ...`) and asks you which; the session then
   resumes that one with `handover_id`. You can also run `/estack:resume <task>`.
   It re-reads the files before it changes anything.

A handover is not loaded on its own when its session logged any activity in
the last 10 minutes after saving it: that session may still be running, for
example a second CTO session in another terminal. The new session lists it
with "it may still be running" and asks you first. A session handover whose
session has no open task left is not offered at all when it has no plan left,
when its session kept working after saving it, or when it is more than 24 hours
old: that is finished or abandoned work.

An automatic handover (saved before a compaction) is only restored to the session
that was compacted; no other session is offered it, though `estack handovers` lists
it as `auto` and you can resume it by id. A session started in a workspace folder
(HQ) is shown the waiting handovers and never told to resume one on its own.
`/estack:resume` with a feature's task id also takes over that feature's open
workers.

Handovers stay in the worktree they were saved from. A new session is only
offered, and a plain resume only takes, a handover saved from its own
worktree, so a session for one feature never picks up another feature's work.
It is told when handovers are waiting in other worktrees; `estack handovers`
lists every one with its worktree, and you can resume any of them by id.

Use `/compact` only when the conversation itself must be kept. The engine saves
state before compaction and restores it afterward. A handover from the CTO
moves every task bound to the old session to the new session, including tasks
started after the handover was saved. `/estack:resume` picks one up by hand,
and `estack handovers` lists what is waiting, each line starting with its id.

## Hooks

Every hook goes through `hooks/scripts/estack-hook.sh`, which runs the bundled engine. Without `.estack/policy.yaml` the script exits at once without starting Node, and with the code map off it does the same for `Read` and `Grep`. In an opted-in repository:

| Hook | What it does |
|---|---|
| `PreToolUse` (edit tools, `Bash`, estack MCP tools) | Denies an edit with no open task, an edit to a protected path, any `ask` or push action from a worker, and the hard-coded set (writing `.estack/state.db` or the policy, `estack skip`/`cancel`/`override`, `--no-verify` or `git commit -n`, `core.hooksPath` in any case, a command that names Claude Code's own settings (`.claude/settings.json`, `settings.local.json`) or a workspace's (`.estack-hq/settings.json`, `rules.md`) and writes them in one of the usual ways (a redirect, an editor, `tee`, `sed -i`, `perl -pi`, `curl -o`, a copy or move onto them, deleting their folder), switching the hooks or the estack plugin off in them with a file tool, setting or unsetting `CLAUDECODE`, setting by hand what the remote's branches are; read by a command's own words, so a mention in data passes). Lets a push or `gh pr create` run without asking when the task on its branch passed `verify` on exactly the commit being pushed, and logs `auto_allowed`. Denies a push with no verify evidence, a push of a commit added after verify, and any push into the default branch, and logs `gate_denied`. Asks the owner when verify was skipped, for a tag push or a remote branch deletion, a force push, a push into a branch other than its own, a verified push in a repository with no default branch to check against, for merge, deploy, publish and migration, and when a file tool changes `hooks`, `env` or `enabledPlugins` in Claude Code's settings, or anything in a workspace's. Notes who edits or commits in a task's worktree, since that agent can't review the change. Fails closed if the engine errors |
| `PreToolUse` (`Read`, `Grep`) | With the code map on, "look at the map first": an agent on a task whose `reuse_check` is not done is denied once on its first read of mapped code, until it has run a code-map tool (`context_for`, `find_existing` or `who_uses`) itself. The `reuse_check` step itself still needs a `context_for` or `find_existing` search. Fails open: any error lets the read through |
| `PostToolUse` (`Bash`) | Records an approved command in the events log. Never blocks |
| `SessionStart` | Starts with one fixed line, `estack: hooks active in <main checkout path>` (in a workspace, `estack: hooks active in workspace <workspace path>`), on every start including a compaction; a session without it has no working gates and is told to report that and do no gated work. If a task-changing engine tool is called without the hook's stamp it fails with `HOOKS_OFF`, and the read tools answer with a `warning`. Then tells the session the repository is opted in and lists open tasks. On every start that is not a compaction (startup, `/clear`, resume) it hints at waiting handovers; it tells the session to load one on its own only when exactly one is waiting for its own worktree and that handover's session has not been active in the last 10 minutes, and otherwise lists them by id and asks the owner. After a compaction it restores the state saved for that compaction, or shows the session's open tasks as they are now |
| `UserPromptSubmit` | Every prompt: reminds the session of its task's next step. Once per task step, and only past `handover.threshold` of the context window: suggests a handover |
| `PreCompact` | Saves a session handover before the conversation is compacted, only when the main session (not a worker) has open tasks. Never blocks |
| `Stop` | Blocks once when a session task has commits made after the task started but no evidence on its implement or fix step, or when a session task whose verify step is not done has uncommitted changes (tracked files changed, or untracked files git does not ignore) in its checkout |
| `SubagentStop` | The same checks for the worker's own tasks, and also blocks when implement or fix is settled but the test step is not |

`estack init` also installs git `pre-commit` and `pre-push` hooks that run the same engine against agents that run git (the owner's own terminal is never checked), unless `core.hooksPath` is set. The `pre-push` hook refuses any agent push into the default branch, and a branch whose commit is not the one its verify passed on, whatever the policy's action lists say. Its four map hooks (`post-commit`, `post-checkout`, `post-merge`, `post-rewrite`) run a background Graphify build on every commit and checkout, the owner's own included, so the code map stays current; they never make git wait or fail, and do nothing with the map off. If the recorded engine path disappears after a plugin update, the hooks fall back to the newest copy in the plugin cache.

**What is written down about a refusal**, in the repository's events log: `edit_denied` (an edit without a task, or to a protected path; the same one once in ten minutes), `claim_denied` (a file another feature holds), `gate_denied` (a push that hasn't passed), `git_denied` (what the git hooks refused) and an `ask` for every question to you. Commands that are always refused, and a worker's push or deploy, leave no event yet. `edit_denied` and `git_denied` never hold up a refusal: when the database is busy, the note is left out. `core/harness.json` has the steps and gates in plain words, for a program that shows them.

`git_push` (which covers `gh pr create`) sits under `actions.auto_when_verified` in the policy `estack init` writes. A policy that keeps it under `ask` asks on a verified push instead, and still denies a changed commit and a push into the default branch. Only a command that sends that one branch, under its own name and without forcing, runs on its own: a second refspec or push, `--tags`, `--follow-tags`, `--all`, `--mirror` or `--prune`, a force (`--force`, `-f`, `--force-with-lease`, `--force-if-includes`, a `+` refspec) or a remote branch of another name (`feat/x:production`) makes it ask, and so does a repository with no default branch to check against. A code task (one with a `pr` step) does not start in such a repository: set it with `git remote set-head origin --auto`, or create `main`. While a task is open, `run_check` with `verify` can run again after new commits; a passing run records the new commit, and a failing one leaves the step done but stops a push of the commit it failed on until a newer run passes there. Verify refuses to run while tracked files have uncommitted changes or git lists an untracked file it does not ignore (files under `.estack/` aside), since it records the commit it tested and a push would leave those out. The first failed verify on a commit is run once more, unless it timed out or changed the checkout; a pass after a failure on the same commit is recorded as `flaky`, with both runs kept. The `pre-push` hook checks the commit sent to every branch, whether the push names a branch, `HEAD` or a commit, and refuses an agent push of a local branch into a remote branch of another name, whether a refspec or the branch's upstream config names it. Follow-up work on an open PR (review comments, CI fixes) is a new task on the same branch, with its own verify.

**Changed checks.** When the branch changes CI, test configuration, a `package.json` script or a file the policy's commands run, or weakens its tests, a passing verify lists each file, and `complete_step` refuses the `pr` step until the PR has a `## Checks changed` section naming them. Weakened means a test file that is deleted or no longer named as one, fewer tests, fewer assertions, or more skipped or focused tests. The engine compares each test file before and after without its comments, so a test that is commented out counts as gone. It knows the usual ways to skip: `.skip`, `.only` or `.todo` on a test or a suite, `xit`, a `{ skip: true }` option, `t.skip()`, `@pytest.mark.skip`, `t.Skip()`, `@Disabled`, `#[ignore]`. A changed expected value is not caught, and the section's reasons are for you to judge.

**What a passed check stands for.** The commit it began and ended with. When the branch moves on while verify runs, the pass counts for neither commit. Files that change meanwhile are counted and told, and refuse nothing. The result quotes the lines in which the run itself says how many tests ran, failed or were left out, and says so when the output gives no number: a check that picks its tests by what changed proves no more than that. When `test` and `verify` are the same command, a test that passed on exactly this commit stands for verify, so the same check doesn't run twice.

**A check script that was changed.** Often the check is a script that git doesn't know, such as `.estack/verify.sh`, and one shell line could empty it. Each run writes down the content of the scripts its command starts, as it finds them in the task's own folder. When one isn't the content you know, or the policy has another command for `verify`, the result says so, and a push of that commit asks you first and names the file, also under a policy that lets a verified push run. Your yes counts for exactly that content, so you are asked once. What such a script calls by itself is not seen, and neither is what stands behind `npm test`.

**How long a check may take.** 10 minutes, or up to 2 hours with `timeout_sec`; a run that is cut off says by which limit. A longer one runs in your terminal: `estack run --task <id> --step verify --timeout <seconds>`.

**Review.** When the branch changes code, a passing verify adds a `review` step to a task whose type has none, and the task does not close without it. The review comes from an agent that had no hand in the change: not the session that runs the task, and not an agent that edited or committed in its worktree, in this task, in an earlier one on the branch, or as a worker on a part of it. The reviewer notes the commit before it starts reading, names it, and says what it checked. An approval covers exactly that commit. When code changed since, the approval is recorded and the step stays open for the rest. `changes` is a normal result, not an error: it is taken for as long as the task is open, and it opens the step again after an approval. Until a reviewer approves after it, every changed file counts as unreviewed, so what was asked for can't get lost. Approvals count for the branch, so follow-up work is reviewed on its own. When code is taken back and nothing is left to review, the step closes again, and one the engine added goes away.

Everything is code except tests, prose, images, PDFs and lockfiles. A test is known by its name (`*.test.*`, `*.spec.*`, `*_test.*`, `*_spec.*`, `test_*.py`) or its folder (`test/`, `tests/`, `__tests__/`), but an `openapi.spec.yaml` is code. Prose is `.md`, `.rst` and `.txt`, but an `.mdx` file, a `requirements.txt`, a `constraints.txt` or a `CMakeLists.txt` is code. An SVG counts as an image only under `docs/`. `review_paths` in the policy narrows the review to some files and folders, a folder with everything below it, and `[]` turns it off. An entry that names nothing in the repository is reported by every passing verify. On a stacked PR, verify also lists what the PR below it changes, since it compares with the default branch; the `pr` step knows the PR's own base and asks only about what this PR changes.

An owner override (`estack override git_push --reason ...`, run in the owner's terminal) lasts 30 minutes and is used up by the git `pre-push` hook when the push actually runs. It turns any of the push denials into a prompt: the `Bash` gate only checks that one exists and then asks, so declining the prompt does not spend it.

What the gates do not catch:

- An agent works with your rights on your computer. In a terminal session it can still put another `node` first on the PATH through a settings file, or change a settings file or estack's own files with a script. estack studio pins the PATH, keeps a session on the settings it started with, and asks you when estack's own files change.
- Shell writes (`echo > file`, `sed -i`, `tee`, a script) are not seen by the edit gate, which only watches the edit tools. The git `pre-commit` hook still checks what an agent commits. An agent that writes only this way and leaves the commit to another is not noted as having a hand in the change, so its review is not refused.
- `gh pr create` counts as a push: it is judged like `git push`, on the head of the branch the PR is opened from.
- The command gate judges each part of a command by its own words: its program and subcommand, past wrappers such as `env`, `sudo` and `timeout`, a launcher and its version (`npx wrangler@latest deploy`) and options in between (`aws --profile prod ecs update-service`). A mention is data where the program is known to treat its arguments so: readers such as `cat` and `ls`, `echo` and `printf`, searches such as `grep` and `rg`, file commands such as `cp`, `mv` and `rm`, test runners and linters such as `vitest` and `eslint`, a `sed` that only prints, git's own commands (a commit message included), the title and body `gh pr create`, `gh pr comment`, `gh issue create` and `gh issue comment` post, and a here-document no shell runs. So grepping for `--no-verify`, printing `$CLAUDECODE` or a commit message that names `git push` passes. The arguments of any other program (`setsid`, `find -exec`, `npx`, a shell function) are still matched as text. Reading estack's files (`cat .estack/policy.yaml`, `ls -la .estack/state.db`) passes too; writing, moving or deleting them is denied.
- A string a shell runs (`bash -c`, `sh -c`, `eval`, a here-document fed to a shell, `ssh <host> '<command>'`) is read as a command too; a push `ssh` sends (as its command or in a here-document) runs on another machine, so it never runs without asking. What the gate cannot read (a script piped into a shell, code given to `python3 -c` or `node -e`, a command substitution such as `$(...)`) is matched as plain text, so a mention there is still denied or asked about. Run such commands yourself in a terminal.
- Deploy, publish and migration patterns match the common tools (`gh workflow run`, `gh release create`, `wrangler deploy`, `npm publish`, `terraform apply`, `prisma migrate deploy`, and so on) and deploy scripts (`npm run deploy`, `make deploy`, `./scripts/deploy-prod.sh`). A policy written before a default was added keeps its own list, so compare it with the one `estack init` writes in an empty repository. Any other command passes, so a deploy behind a script with another name is not asked about until you add its pattern to `policy.yaml`. Read-only forms (`--help` and `--dry-run` of a deploy tool or a publish, though not of an `npm`, `pnpm` or `yarn` script, `ansible-playbook --check`, `rails db:migrate:status`, `kubectl rollout status`, `psql -c` with one `select`) are not asked about.

## Repository layout

```text
estack/
  .claude-plugin/marketplace.json   the "estack" marketplace, points at adapters/claude-code/
  core/                             the harness content: you edit this
  engine/                           the engine: tasks, evidence, MCP server, CLI, hooks, git hooks
  adapters/claude-code/             the Claude Code plugin, generated from core/ (what you install)
  adapters/*.ts                     the generator and its tests
  pstack-qoder/                     the Qoder edition, kept for reference
  upstream/pstack/                  pinned upstream pstack 0.15.43, kept for reference
  upstream/claude-code/             upstream's own Claude Code edition, kept for reference
  docs/                             diagrams, design docs and plans
```

**Edit `core/` and `engine/`, never `adapters/claude-code/`.** The generator copies
`core/` into each adapter, filling in that coding agent's names and paths, and
bundles the engine into one file inside it, so one set of content can serve
several coding agents. Claude Code is the first adapter.

![How the plugin is built: you edit core/, the generator writes adapters/claude-code/](docs/images/build-chain.png)

Rebuild and check everything:

```bash
npm ci
npm run build:claude          # regenerate adapters/claude-code/ from core/ and engine/
npm test                      # generator and engine tests
(cd adapters/claude-code && bash scripts/selftest.sh)
```

The self-test runs static conformance, an engine hook smoke test,
`claude plugin validate`, and fails if `adapters/claude-code/` differs from what
`core/` generates.

## Status and roadmap

estack is being built in phases, each one usable on its own
([design](docs/superpowers/specs/2026-11-25-estack-engine-design.md)).

| Phase | What it adds | Status |
|---|---|---|
| 1 | `core/` plus a generated Claude Code plugin; renamed from pstack to estack | Done |
| 2 | The engine: tasks, required steps, evidence, MCP tools, CLI | Done |
| 3 | Hooks and git hooks that enforce the engine | Done |
| 4 | Handover: continue a task in a fresh session from recorded state | Done |
| 5 | Code map on [Graphify](https://github.com/Graphify-Labs/graphify): agents see existing code before writing new code, and reuse searches count as evidence | Done |
| 6 | Parallel workers in their own worktrees, with claims so two never build the same thing | Done |
| 7 | Workspaces: one session works in a folder of several repositories, with each repository's rules applied to what it touches, and an HQ session runs a feature across them | Done |
| 8 | A second coding agent (Cursor or OpenCode) from the same `core/` | Planned |

## More detail

- [adapters/claude-code/README.md](adapters/claude-code/README.md): every command, seat, and default model
- [core/docs/ENTERPRISE-ARCHITECTURE.md](core/docs/ENTERPRISE-ARCHITECTURE.md): the six-layer enterprise design
- [core/docs/MODEL-ROUTING.md](core/docs/MODEL-ROUTING.md): how each seat gets its model and effort
- [core/COMPATIBILITY.md](core/COMPATIBILITY.md): what works, what differs from upstream, what's unproven
- [core/docs/guide/](core/docs/guide/README.md): the 10-page user guide
- [docs/superpowers/specs/2026-11-25-estack-engine-design.md](docs/superpowers/specs/2026-11-25-estack-engine-design.md): the engine design, including the Graphify code map (amendment 1)
- [docs/superpowers/plans/](docs/superpowers/plans/): the step-by-step plan for each phase

## Credits

pstack is by Lauren Tan, MIT licensed, from
[cursor/plugins](https://github.com/cursor/plugins). Each edition carries the
upstream `LICENSE` unchanged. estack is a personal fork and is not endorsed by or
affiliated with the upstream author.

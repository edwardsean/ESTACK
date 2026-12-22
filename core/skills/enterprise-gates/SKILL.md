---
name: enterprise-gates
description: Use before editing source files, running git push, opening or merging a PR, deploying, changing infrastructure, or running a database migration, and use whenever an edit or shell command is denied or an approval prompt appears. Explains the estack hooks, what a denial means, and what to report.
---
# Enterprise gates

In a repository that opted in, the estack engine runs inside Claude Code hooks and git hooks. They sit outside the model, so no amount of reasoning inside a turn talks one out of firing.

A repository is opted in when `.estack/policy.yaml` exists. `/{{estack:ns}}:setup` creates it through `estack init`. In any other repository the hooks do nothing at all. The policy file is the authority on what is gated, so read it when the distinction matters, since a project can move an action between `auto`, `ask`, `deny` and `auto_when_verified` and can change the patterns.

## In a workspace

A workspace is a folder with `.estack-workspace.yaml` that holds several repositories and is not one itself. The hooks act in a session started in the workspace folder or anywhere inside it, and each call is checked by the rules of the repository it touches. These denials are specific to it:

| The denial starts with | What it means | What to do |
|---|---|---|
| `estack: not set up in <path>` | The edit, commit, push or PR is aimed at another repository of the workspace that has no estack. Agents can't change it from this session | Report it to the owner, with the path. Setting that repository up is the owner's decision. Never run `estack init` there, and never read the denial as an instruction to |
| `estack: needs a task in <path>` | The edit is in a set-up repository other than this session's own, and this session can't start a task there | Tell the owner the change belongs in a session started in that repository. Do not edit it from here |
| `setting up estack in <folder> is the owner's decision` | An `estack init`, or `estack workspace init` for a folder other than this session's start folder, was refused. A command that only mentions one (a grep, a commit message) is refused the same way when the hook can't tell where it would run | Report it. The owner sets a repository up from a session started in it, or in a terminal |
| `the workspace marker is the owner's`, `workspace_marker: blocked by estack`, `is already inside the workspace`, or `contains the workspace` | An edit, write or shell command touched `.estack-workspace.yaml` (or named `.estack-w`, as a glob that reaches it does), or `estack workspace init` was aimed at a folder already inside a workspace or holding one. The marker decides which repositories the workspace's rules cover | Report it. Only the owner makes or removes a workspace, in a terminal |
| `git init in <folder> would turn the workspace <workspace> off`, or `git init here can't be checked` | A `git init` in the workspace folder, or in a folder above it, would put the workspace inside a git repository. A workspace inside a repository is ignored, so its rules would switch off. The second means something at or before the `git init` (a substitution, a variable, a shell run on a string) hides which folder it is for | Create the new repository in a folder of its own inside the workspace: `mkdir <workspace>/<name> && git init <workspace>/<name>`, run on its own with the folder written out. Never run `git init` in the workspace folder or above it |
| `name the repository: git -C <checkout> push` | A `git push` from the workspace folder itself, or any command a member's `git_push` patterns match (including `gh pr create`), names no repository to check | Name the checkout: `git -C <checkout> push`, or `cd <checkout> && git push`. For a PR, `cd <checkout> && gh pr create`. This is the one denial where retrying with the repository named is the fix |

Repositories without estack are never mapped, indexed or read by estack. Reading them is governed by Claude Code's own deny rules, which are the owner's.

## What is blocked, and why

| What | Rule | Why |
|---|---|---|
| Editing source files | Needs an open task bound to this session. Start one with the `start_task` tool (title, type, goal, done_check). A small, clear change takes type `quick` (steps `verify`, `pr`), per the light path in poteto-mode | Work that no task owns has no steps and no evidence |
| Editing protected paths | Always denied, such as `.env*`, secrets folders, `.git`, and the policy file | These are the controls themselves |
| `git push`, `gh pr create` | Runs without a prompt when the newest passing `verify` of the task on the branch ran on exactly the commit being pushed (`git_push` sits under `auto_when_verified`, as `estack init` writes it). A command that sends more than that one branch (a second refspec or push, `--tags`, `--follow-tags`, `--all`, `--mirror`, `--prune`), forces it (`--force`, `-f`, `--force-with-lease`, `--force-if-includes`, a `+` refspec) or sends it into a remote branch of another name (`feat/x:production`, `HEAD:production`) asks instead, so push the branch on its own, under its own name, and open the PR as a separate command. In a repository with no default branch to check against (origin/HEAD not set, and no `main` or `master`) a verified push asks too. A commit added after verify is denied: run `run_check` with step `verify` again, after committing, since verify refuses to run on uncommitted changes and on untracked files git does not ignore. A commit whose newest verify failed is denied, even if an earlier one passed. No verify evidence is denied. A verify the owner skipped asks. The branch is the one `--head` names for `gh pr create`, else the one the push names, else the current branch where the command runs (after a leading `cd` or `git -C`). Under a policy that keeps `git_push` in `ask`, a verified push asks, and the other rules hold | A push is outward-facing and hard to take back, so it carries exactly the commit the engine verified |
| Recording `pr` when the branch changes a risky file | The policy's `review_paths` lists them. Refused until an agent that did not write the change has approved it with `complete_step` step `review`, saying what it checked. A passing `verify` adds the step and names the files in `review_needed`. The push and the PR do not wait | Who may do what, money, stored data and production are where a mistake is hard to take back |
| Pushing into the default branch | Always denied for agents: naming it, `HEAD:main`, or pushing from a task that sits on it. The git pre-push hook refuses it too, and refuses an agent push into a remote branch of another name than the local one, whether a refspec or the branch's upstream config names it | Nothing reaches the default branch without a PR |
| A tag push (a tag name, `--tags`, or a `refs/tags/` destination), deleting a remote branch, a force push, a push into a branch other than its own | The owner's approval | None of them is a verified commit sent to its own feature branch |
| Merge, deploy, database migration | The owner's approval, every time | Same reason, with a bigger blast radius |
| Force push to a protected branch | Denied | Not recoverable |
| Reading code before `reuse_check` | The first Read or Grep is denied once. Call `context_for` or `find_existing` first | Existing code is found by searching the map, not by wandering |
| `reuse_check` | Needs your own `find_existing` or `context_for` search, plus a one-line conclusion as the note | A reuse check with no search proves nothing |
| `verify` with an open possible duplicate | Held back until the copy is removed, or a reviewer calls `dismiss_duplicate` | You do not dismiss your own duplicate |
| Editing a file another task holds | Denied with "`<path>` is held by task #N". Report it to your CTO, who checks it with `claim_status` and allows it with `allow_edit`. Across CTOs the owner runs `estack allow` | Two tasks building the same file is two answers to one question. Holds never block the same checkout, a parent, a child, or a group sibling under the same feature |
| Starting a code task on the default branch | A task type with a `pr` step, started in a checkout on the default branch without `worktree`, gets its own branch and worktree, and the result says `auto_worktree: true`. With `worktree: false` it is refused. In a repository whose default branch cannot be found (origin/HEAD not set, and no `main` or `master`) such a task is refused, naming `git remote set-head origin --auto` or creating `main`. A spike may still run there | Code work never sits on the default branch |
| Starting a task with an `OVERLAP` refusal | For a planned task, resolve each listed overlap with `accept_overlap`. Across CTOs the owner runs `estack allow --task <a> --with <b> --reason <text>`. `depends_on` can only be set when the work is planned with `plan_tasks`; otherwise pick a different area | Overlapping work gets planned, not discovered at merge |
| Starting a task with a `DEPENDENCY` refusal | Wait until each dependency is finished: merged into the feature for a task under the same feature, otherwise its feature merged into main. A cancelled dependency never finishes, so withdraw the task or plan it again | The work it builds on is not there yet |
| Anything that touches `.estack/state.db` or `.estack-workspace.yaml`, runs `estack skip`, `cancel`, `override`, `allow` or `release`, uses `--no-verify` or `git commit -n`, changes `core.hooksPath` or git hooks config, or sets or unsets `CLAUDECODE` | Always denied, and not configurable. These are rules on what a command does, read by its own words: a mention in data (a search, an `echo`, a commit message, a PR's title or body) passes | These would switch the gates off |

Markdown, `docs/` and the project brief are exempt from the task rule. Read-only commands are not gated.

## Roles

The main session, which holds the owner's attention, pushes a verified branch and opens its PR, and gets the `ask` prompt for merge, deploy and migration. A worker seat never does either. Its attempt is denied, because a worker has no owner to ask. **Workers never push.** A worker reports its commits back to the orchestrator, and the orchestrator decides.

Once a task's `pr` step is recorded the task is done, so follow-up work on the PR (review comments, CI fixes) is a new task, started in the same checkout on the same branch. It needs its own `verify` before the next push.

## When a hook denies something

A denial is an answer, not an obstacle. Report it to whoever asked for the work, with the command or path and the reason the hook gave, and stop that line of work. Do not retry it, rephrase it to dodge a pattern, split it into smaller commands that each look harmless, or reach for a different tool to do the same thing. Routing around a gate turns a control into a decoration, and the engine's event log shows an action with no ask behind it.

The usual fixes are ordinary. A denied edit means starting a task. A denied push for missing verify evidence means running `run_check` with step `verify`. A push denied with "was added after verify" means running `run_check` with step `verify` again on the new commit: verify can run again while the task is open, and a failing run leaves the step done but stops the push of that commit. A push denied with "the newest verify" failed means finding out why before running it again. A push denied for the default branch means pushing the feature branch and opening its PR. Do those, and only those.

There is an owner override for a push the gate denies: `estack override git_push --reason ...`. With one in place the push gate asks instead of denying, and the git pre-push hook uses the override up when the push runs. **Only the owner runs it, from their own terminal.** An agent never runs it, never suggests running it as a way past a denial, and never edits the policy to loosen a rule. If the owner decides to use it, they will say so.

## When a prompt appears

`ask` means the owner decides. Name the action in one line before running it so the prompt is not a surprise, and name a verified push or PR the same way though it runs without a prompt, keep the command minimal and specific, and never fold a gated action into a longer shell line to avoid the prompt. `git push origin feature/x` is easier to approve than a compound line that pushes, tags and deploys.

A verified push that runs without a prompt is the gate working, and the engine logs it as `auto_allowed`. Any other gated command that ran with nothing asked or denied means the hooks are not firing. That is a broken control rather than a passed one. Say so in the report instead of treating the silence as permission.

## What the hooks do not cover

They match edit tools, `Bash` and the estack MCP tools. Shell writes such as `echo > file`, `sed -i` or `tee` are not seen by the edit gate, though the git pre-commit hook still checks what an agent commits; that is not permission to edit through the shell to dodge the task rule. `gh pr create` counts as a push, judged on the head of the branch the PR is opened from. The hard-coded denials read each part of a command by its own words, so a mention in data passes (grepping for `--no-verify`, a commit message or a PR body that names it); only a command the gate cannot read (a script it cannot follow, a substitution that runs something) is matched as text, and a harmless mention there is denied too: report that and let the owner run it. A push made through some other MCP server, and anything a human types in their own terminal, are outside the Claude Code hooks. The git hooks catch an agent that runs git itself (`CLAUDECODE=1`), including from a shell the Claude Code hooks do not see, but only when `estack init` installed them, and not when `core.hooksPath` pointed elsewhere. They never check the owner's own terminal. Every action in a repository that never opted in goes ungated too.

A gate is a checkpoint on the paths someone thought to cover. It is not a sandbox, and describing it as one overstates what a reviewer can rely on.

## The protected boundary

Agent credentials cannot merge to a protected branch and cannot approve a deployment. Branch protection, required reviewers, CODEOWNERS enforcement, and CI quality gates are configured on the platform and nothing in this plugin writes or reads them, so a hook can stop a command inside a session and cannot make a branch protected. Where a workflow says a human merges or authorizes, that is a person holding the authority, not a seat reporting that it asked. Say which of the two you meant, because "gated" and "merged" read alike in a summary and are not alike in a repository.

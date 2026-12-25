import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkEdit, heldMessage } from "./claims";
import { contextRatio } from "./context";
import { checkoutOf } from "./graph";
import {
  activityAfter, buildTaskBody, handoverGoal, latestSessionHandover, pendingHandovers, saveSessionHandover, sessionTasks,
  type Handover, type SessionHandoverBody, type TaskHandoverBody,
} from "./handover";
import { busy } from "./db";
import { openEngine, ownerCommand, type Engine } from "./engine";
import { hqHook } from "./hqhooks";
import { READ_TOOLS, preRead, readPath } from "./mapfirst";
import {
  SETUP_MENTION, builtinDenyParsed, classifyParsed, commandFolder, gitCall, gitInits, isExempt, isProtected, parseCommand, positionals, programOf,
  readCommand, readingMatches, segmentsFolder, setupTargets, strictest, type CommandVerdict, type ParsedCommand, type Reading, type Segment, type SetupTarget,
} from "./match";
import { placeOf, startFolder, withMember, withRoot, type EngineDeps, type Place } from "./place";
import { noteAuthor } from "./review";
import { HOOK_GIT_TIMEOUT_MS, bindWorker, checkoutName, defaultBranch, listOpen, pushReadiness, noteRefusal, runBounded, logEvent, tx, type TaskView } from "./tasks";
import { EngineError, type Actor, type Task } from "./types";
import { WORKSPACE_MARKER, enclosingWorkspace, memberOf, needsTaskReason, notSetUpReason, targetOf, type Workspace } from "./workspace";

export interface HookEvent {
  hook_event_name: string; session_id: string; cwd: string; agent_id?: string; agent_type?: string;
  tool_name?: string; tool_input?: Record<string, unknown>; tool_use_id?: string;
  stop_hook_active?: boolean; prompt?: string; source?: string; transcript_path?: string; trigger?: string;
}
export type HookOutput = Record<string, unknown> | null;

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const MCP_PREFIX = "mcp__plugin_estack_estack__";
const OVERRIDE_WINDOW_MS = 30 * 60 * 1000;

function pre(decision: "allow" | "ask" | "deny", reason: string, updatedInput?: Record<string, unknown>): HookOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason,
      ...(updatedInput ? { updatedInput } : {}),
    },
  };
}
export const deny = (reason: string) => pre("deny", reason);

export const actorOf = (ev: HookEvent): Actor => ({ session_id: ev.session_id, ...(ev.agent_id ? { agent_id: ev.agent_id } : {}) });

const OVERRIDE_SQL = `SELECT id FROM approvals WHERE decision = 'override' AND action = ? AND at >= ?
  AND id NOT IN (SELECT json_extract(payload_json, '$.approval_id') FROM events
                 WHERE kind = 'override_used' AND json_extract(payload_json, '$.approval_id') IS NOT NULL)
  ORDER BY id DESC LIMIT 1`;

/** The newest unused owner override for `action` from the last 30 minutes, without using it up. */
export function findOverride(e: Engine, action: string): number | null {
  const cutoff = new Date(e.now().getTime() - OVERRIDE_WINDOW_MS).toISOString();
  const row = e.db.prepare(OVERRIDE_SQL).get(action, cutoff) as { id: number } | undefined;
  return row ? row.id : null;
}

/**
 * Use up the newest owner override for `action` from the last 30 minutes that no override_used event
 * references. Logs override_used {approval_id, ref} and returns the approval id, or null.
 */
export function consumeOverride(e: Engine, action: string, ref: string): number | null {
  return tx(e, () => {
    const id = findOverride(e, action);
    if (id === null) return null;
    logEvent(e, { session_id: "hook" }, "override_used", null, { approval_id: id, ref });
    return id;
  });
}

/** Resolve a path against cwd, following symlinks through the nearest existing parent. */
export function resolveReal(cwd: string, p: string): string {
  const abs = resolve(cwd, p);
  let d = abs;
  const rest: string[] = [];
  while (!existsSync(d)) {
    const up = dirname(d);
    if (up === d) return abs;
    rest.unshift(d.slice(up.length + 1));
    d = up;
  }
  return join(realpathSync(d), ...rest);
}

export function nearestDir(p: string): string {
  let d = dirname(p);
  while (!existsSync(d)) {
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return d;
}

/** The file a file tool writes, as the call gives it. */
function editedFile(ev: HookEvent): string | null {
  const input = ev.tool_input ?? {};
  const raw = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : null;
  return raw || null;
}

/** The denial for an edit that needs a task the session doesn't hold in that worktree. */
type NoTask = (worktree: string, rel: string) => string;
const startTaskHint: NoTask = (worktree, rel) =>
  `No open estack task for this session in ${worktree}. Start one with the start_task tool (title, type, goal, done_check) before editing ${rel}.`;

/** Refuse an edit, and note its path, the reason and the checkout for whoever asks later what the gate stops. Never what was to be written. */
function denyEdit(e: Engine, ev: HookEvent, checkout: string, path: string, reason: "no_task" | "protected", message: string): HookOutput {
  noteRefusal(e, actorOf(ev), "edit_denied", { path: path.slice(0, 500), reason, checkout: checkoutName(e, checkout) });
  return deny(message);
}

/**
 * The edit rules of `e`'s repository for the file the call writes. routeEdit has already placed the file in that
 * repository (targetOf), so only its worktree is looked up here.
 */
function preEdit(e: Engine, ev: HookEvent, noTask: NoTask): HookOutput {
  const raw = editedFile(ev);
  if (!raw) return null;
  const abs = resolveReal(ev.cwd, raw);
  const dir = nearestDir(abs);
  const failed = (r: { code: number | null; stderr: string }) =>
    new EngineError("NOT_A_REPO", `git failed while checking ${raw}: ${r.stderr.trim() || `exit ${r.code}`}`);
  const top = runBounded(e, dir, "git", ["rev-parse", "--show-toplevel"], HOOK_GIT_TIMEOUT_MS);
  if (top.code !== 0) {
    if (top.code !== 128 || !/work ?tree/i.test(top.stderr)) throw failed(top);
    // Inside a git directory (.git, .git/hooks, .git/worktrees/<n>/...): hooks and config live here.
    const common = runBounded(e, dir, "git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], HOOK_GIT_TIMEOUT_MS);
    if (common.code !== 0) throw failed(common);
    const commonReal = realpathSync(common.stdout.trim());
    // A disk that doesn't tell .GIT from .git opens the same folder under either name.
    const inGit = `${abs}${sep}`.toLowerCase().startsWith(`${commonReal}${sep}`.toLowerCase());
    const path = relative(e.repo.root, abs).split(sep).join("/");
    return inGit ? denyEdit(e, ev, e.repo.root, path, "protected", `${path} is protected (git directory)`) : null;
  }
  const worktree = top.stdout.trim();
  const rel = relative(worktree, abs).split(sep).join("/");
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  if (/^\.git(\/|$)/i.test(rel)) return denyEdit(e, ev, worktree, rel, "protected", `${rel} is protected (git directory)`);
  if (isProtected(rel, e.policy)) return denyEdit(e, ev, worktree, rel, "protected", `${rel} is protected by .estack/policy.yaml`);
  if (isExempt(rel, e.policy)) return null;
  const bound = e.db.prepare(
    `SELECT t.id FROM tasks t JOIN task_bindings b ON b.task_id = t.id
     WHERE t.status = 'open' AND t.cwd = ? AND b.session_id = ? LIMIT 1`,
  ).get(worktree, ev.session_id);
  if (bound) {
    bindWorker(e, Number(bound.id), actorOf(ev));
    const task = e.db.prepare("SELECT * FROM tasks WHERE id = ?").get(Number(bound.id)) as unknown as Task;
    const verdict = checkEdit(e, task, rel, actorOf(ev), true, ev.tool_use_id ?? null);
    if (!verdict.ok) return deny(heldMessage(rel, verdict.holder));
    // Several open tasks can share a checkout, each on its own branch: the edit is on whichever is checked out.
    for (const t of e.db.prepare("SELECT id FROM tasks WHERE status = 'open' AND cwd = ?").all(worktree)) noteAuthor(e, Number(t.id), actorOf(ev));
    return null;
  }
  return denyEdit(e, ev, worktree, rel, "no_task", noTask(worktree, rel));
}

/** Record a call's ask once: a busy database re-runs the whole hook, and the call's first run may already have written it. */
function recordAsk(e: Engine, ev: HookEvent, taskId: number | null, action: string, command: string): void {
  const id = ev.tool_use_id;
  if (id && e.db.prepare("SELECT 1 FROM events WHERE kind = 'ask' AND json_extract(payload_json, '$.tool_use_id') = ? LIMIT 1").get(id)) return;
  logEvent(e, actorOf(ev), "ask", taskId, { tool_use_id: id ?? null, action, command });
}

/**
 * What a `git push` or `gh pr create` command pushes, judged on its first push part (among the parts of the strings it
 * runs too, readCommand). `branch` is the local branch: the
 * ref `git push` names (the source side of `src:dst`) or the `--head`/`-H` `gh pr create` names, else the current branch
 * of the checkout it runs in. A leading `cd <dir>` moves that checkout for the later segments, as `git -C <dir>` does for
 * its own; `dir` is that checkout, where the branch's head is read. `dest` is the remote branch a refspec or a delete
 * names. `kind` is `tag` for a ref that resolves under refs/tags/ (or `--tags` with no ref), `delete` for `--delete`, `-d`
 * or `:<ref>`, or a destination under refs/tags/, else `branch`. `pr` says which command it was. `single` is true only
 * when the command has that one push part, with at most one refspec and none of the options that send more refs, sent
 * from this machine (no part `ssh` sends, ruling R9b), and no push the gate only sees as text (Reading.texts, ruling R8),
 * that does not force (forces, or a `+` refspec) and sends the branch under its own name (no other `dest`): only then
 * can it send no more than the one branch judged, where it already goes.
 */
function pushedBranch(e: Engine, cwd: string, command: string): Pushed {
  const current = (dir: string) =>
    runBounded(e, dir, "git", ["branch", "--show-current"], HOOK_GIT_TIMEOUT_MS).stdout.trim();
  const read = readCommand(parseCommand(cwd, command));
  const parts = read.segments;
  const pushes = parts.filter((p) => !p.cd && pushPart(p.words) !== null);
  const first = pushes[0];
  const alone = pushes.length === 1 && first.remote !== true
    && !readingMatches({ segments: [], texts: read.texts }, [...PUSH_FORMS, ...(e.policy.patterns.git_push ?? [])]);
  if (first === undefined) {
    const dir = parts.at(-1)?.dir ?? cwd;
    return { branch: current(dir), pr: false, kind: "branch", dir, single: false };
  }
  const { words, dir: here, git: gitDir } = first;
  const part = pushPart(words)!;
  const args = part.args;
  if (part.pr) {
    const single = alone;
    for (const [i, w] of args.entries()) {
      const head = w === "--head" || w === "-H" ? args[i + 1] : /^--head=(.+)$/.exec(w)?.[1] ?? /^-H(.+)$/.exec(w)?.[1];
      // A fork head is owner:branch; the branch is the part after the colon.
      if (head) return { branch: head.split(":").at(-1)!, pr: true, kind: "branch", dir: here, single };
    }
    return { branch: current(here), pr: true, kind: "branch", dir: here, single };
  }
  const refs = positionals(args).slice(1);
  const ref = refs[0];
  const forced = args.some(forces) || ref?.startsWith("+") === true;
  let single = alone && refs.length <= 1 && !args.some((w) => MORE_REFS.has(w)) && !forced;
  if (args.some((w) => w === "--delete" || w === "-d")) {
    return { branch: current(gitDir), pr: false, kind: "delete", dir: gitDir, dest: ref?.replace(/^refs\/heads\//, ""), single };
  }
  if (ref === undefined && args.includes("--tags")) return { branch: current(gitDir), pr: false, kind: "tag", dir: gitDir, single };
  // pre-push checks the local branch being pushed, so the source side of `src:dst`; an empty source (a delete) names none.
  // A substitution that prints the current branch (Claude Code's `git push -u origin "$(git branch --show-current)"`) names
  // it: the branch of the folder the shell runs it in, not the one `git -C` names.
  const named = ref !== undefined && CURRENT_BRANCH.test(ref) ? current(here) : ref;
  const [from, to] = named === undefined ? [] : named.replace(/^\+/, "").split(":").map((x) => x.replace(/^refs\/heads\//, ""));
  const dest = to !== undefined && to !== "" && to !== "HEAD" ? to : undefined;
  if (from === "" && dest !== undefined) return { branch: current(gitDir), pr: false, kind: "delete", dir: gitDir, dest, single };
  const branch = from !== undefined && from !== "" && from !== "HEAD" ? from : current(gitDir);
  // Into a remote branch of another name, only the owner says where a verified branch goes.
  if (dest !== undefined && dest !== branch) single = false;
  if (dest?.startsWith("refs/tags/")) return { branch, pr: false, kind: "tag", dir: gitDir, dest, single };
  if (branch === from) {
    const tag = runBounded(e, gitDir, "git", ["rev-parse", "--verify", "--quiet", `refs/tags/${from.replace(/^refs\/tags\//, "")}`], HOOK_GIT_TIMEOUT_MS);
    return { branch, pr: false, kind: tag.code === 0 ? "tag" : "branch", dir: gitDir, dest, single };
  }
  return { branch, pr: false, kind: "branch", dir: gitDir, dest, single };
}
type Pushed = { branch: string; pr: boolean; dest?: string; kind: "branch" | "tag" | "delete"; dir: string; single: boolean };

/** A ref that is a substitution printing the current branch. */
const CURRENT_BRANCH = /^\$\(\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|symbolic-ref\s+--short\s+HEAD)\s*\)$/;
/** The commands that push, as patterns. */
const PUSH_FORMS = ["git push*", "gh pr create*"];
/** `git push` options that send refs beyond the ones named. */
const MORE_REFS = new Set(["--tags", "--follow-tags", "--all", "--branches", "--mirror", "--prune"]);
/**
 * Whether a `git push` word forces the push: --force, --force-with-lease (with or without its value), --force-if-includes,
 * or -f in a short-option cluster (before -o, whose value is the rest of the word).
 */
function forces(w: string): boolean {
  if (/^--force(?:-with-lease(?:=.*)?|-if-includes)?$/.test(w)) return true;
  const short = /^-([a-zA-Z]+)$/.exec(w)?.[1] ?? "";
  return short.split("o")[0].includes("f");
}

/**
 * A part's push, by its program and subcommand (past wrappers): `gh pr create` (args after it) or `git push` (args after
 * `push`, git's global options allowed before it), else null.
 */
function pushPart(words: string[]): { pr: boolean; args: string[] } | null {
  const at = programOf(words);
  if (/(^|\/)gh$/.test(words[at] ?? "") && words[at + 1] === "pr" && words[at + 2] === "create") return { pr: true, args: words.slice(at + 3) };
  const git = gitCall(words);
  return git?.sub === "push" ? { pr: false, args: git.args } : null;
}

const bashCommand = (ev: HookEvent): string => (typeof ev.tool_input?.command === "string" ? ev.tool_input.command : "");
const blocked = (v: Extract<CommandVerdict, { kind: "deny" }>) =>
  `${v.action}: blocked by ${v.hardcoded ? "estack" : ".estack/policy.yaml"} (pattern ${v.pattern})${v.why ? `: ${v.why}` : ""}`;
const mainSessionOnly = (action: string) =>
  `${action} runs only from the main session, with the owner's approval; report back to the orchestrator instead`;

/** The message both push gates give for a commit other than the verified one (spec 17.6). */
export const changedCommit = (sha: string) => `commit ${sha} was added after verify; run run_check with step verify again`;
export const failedVerify = (id: number, sha: string) =>
  `the newest verify of task #${id} failed on ${sha}, after one that passed; find out why, then run run_check with step verify again`;
/** The message both push gates give for a push into the default branch. */
export const intoDefault = (main: string) => `pushing into ${main} goes through a PR; push the feature branch and open its PR`;

/**
 * Log a gate event once per tool call: a busy database re-runs the whole hook, and the call's first run may already have
 * written it.
 */
function logOnce(e: Engine, ev: HookEvent, kind: "auto_allowed" | "gate_denied", taskId: number | null, payload: Record<string, unknown>): void {
  const id = ev.tool_use_id;
  if (id && e.db.prepare("SELECT 1 FROM events WHERE kind = ? AND json_extract(payload_json, '$.tool_use_id') = ? LIMIT 1").get(kind, id)) return;
  logEvent(e, actorOf(ev), kind, taskId, { tool_use_id: id ?? null, ...payload });
}

function preBash(e: Engine, ev: HookEvent, parsed: ParsedCommand): HookOutput {
  const command = bashCommand(ev);
  const v = classifyParsed(parsed, command, e.policy);
  if (v.kind === "none") return null;
  if (v.kind === "deny") return deny(blocked(v));
  if (ev.agent_id) return deny(mainSessionOnly(v.action));
  if (v.kind === "ask" && v.action !== "git_push") {
    recordAsk(e, ev, null, v.action, command);
    return pre("ask", `${v.action} needs the owner's approval (pattern ${v.pattern})`);
  }
  return pushGate(e, ev, command, v);
}

/**
 * A push, or another action that runs only on a verified commit (spec 17.6). Nothing goes into the default branch; a tag
 * push or a remote branch deletion asks; otherwise the newest open or done task on the pushed branch must have passed
 * verify on exactly the branch's head, whatever the policy lists. Then an auto_when_verified action runs without asking
 * when the command sends only that branch, under its own name and without forcing (Pushed.single), and the repository's
 * default branch is known; it asks otherwise. One under `ask` asks. A skipped verify asks. An owner override turns any of
 * the denials into a prompt.
 */
function pushGate(e: Engine, ev: HookEvent, command: string, v: Extract<CommandVerdict, { kind: "ask" | "verified" }>): HookOutput {
  const { branch, pr, dest, kind, dir, single } = pushedBranch(e, ev.cwd, command);
  const where = pr
    ? "open the feature PR from its worktree (cd <feature cwd> && gh pr create) or pass --head <feature branch>"
    : "push the feature branch from its worktree (git -C <feature cwd> push) or name it (git push origin <feature branch>)";
  const ask = (taskId: number | null, why: string) => {
    recordAsk(e, ev, taskId, v.action, command);
    return pre("ask", `${v.action} (pattern ${v.pattern}) ${why}`);
  };
  const denied = (reason: "unverified" | "changed_commit" | "default_branch", taskId: number | null, message: string) => {
    // Only peek: the git pre-push hook uses the override up, so a declined ask does not spend it.
    const found = findOverride(e, v.action);
    if (found !== null) return ask(taskId, `allowed once by an owner override (approval #${found}); the owner must confirm`);
    logOnce(e, ev, "gate_denied", taskId, { action: v.action, command, reason });
    return deny(message);
  };
  let main: string | null = null;
  try { main = defaultBranch(e, e.cwd); } catch (x) { if (!(x instanceof EngineError)) throw x; }
  if (main !== null && dest === main) return denied("default_branch", null, intoDefault(main));
  if (main !== null && kind === "branch" && branch === main) {
    return denied("default_branch", null, pr ? `a PR from ${main} is not opened; ${where}` : `${intoDefault(main)}; ${where}`);
  }
  if (kind === "tag") return ask(null, "pushes a tag; the owner must confirm");
  if (kind === "delete") return ask(null, `deletes the remote branch ${dest ?? "named"}; the owner must confirm`);
  const r = pushReadiness(e, branch);
  const t = r.task;
  if (!t) {
    return denied("unverified", null,
      `no estack task for branch ${branch}; ${where}; or the owner can run \`${ownerCommand(e, "estack override git_push --reason …")}\` in a terminal`);
  }
  if (r.verify === "skipped") return ask(t.id, `for task #${t.id} "${t.title}": the owner skipped verify, so the owner must confirm`);
  if (r.verify === "none") return denied("unverified", t.id, `task #${t.id} has no verify evidence; run run_check with step verify first`);
  const head = runBounded(e, dir, "git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], HOOK_GIT_TIMEOUT_MS);
  const sha = head.code === 0 ? head.stdout.trim() : null;
  if (sha === null) return denied("changed_commit", t.id, `no branch ${branch} in ${dir}; push the branch task #${t.id} verified`);
  if (sha !== r.verified_head) return denied("changed_commit", t.id, changedCommit(sha));
  if (r.verify === "failed") return denied("unverified", t.id, failedVerify(t.id, sha));
  if (v.kind === "ask") return ask(t.id, `for task #${t.id} "${t.title}": verify passed on ${sha}, the owner must confirm`);
  // Only a command that sends the one branch judged runs on its own; one that may send more refs asks.
  if (!single) return ask(t.id, `for task #${t.id} "${t.title}": verify passed on ${sha}, but the command sends more than that branch, forces it or sends it under another name, so the owner must confirm`);
  // With no default branch to check against, a push could be going into it: the owner confirms.
  if (main === null) return ask(t.id, `for task #${t.id} "${t.title}": verify passed on ${sha}, but the repository has no default branch to check the push against (origin/HEAD is not set and there is no main or master), so the owner must confirm`);
  logOnce(e, ev, "auto_allowed", t.id, { action: v.action, command, task_id: t.id, head_sha: sha });
  return pre("allow", `${v.action} for task #${t.id} "${t.title}": verify passed on ${sha}`);
}

const STAMP_CWD = new Set(["start_task", "context_for", "find_existing", "who_uses", "handover", "resume"]);

/** A session estack acts in: one started in a repository, an HQ session, or one started in another folder of a workspace. */
type ActivePlace = Exclude<Place, { kind: "dormant" }>;

/** Run `fn` on the engine of the event cwd's repository, as every hook did before workspaces; nothing when it has no estack. */
function inCwdRepo(ev: HookEvent, deps: EngineDeps, fn: (e: Engine) => HookOutput): HookOutput {
  let e: Engine;
  try {
    e = openEngine(ev.cwd, deps);
  } catch (x) {
    if (x instanceof EngineError && (x.code === "NOT_OPTED_IN" || x.code === "NOT_A_REPO")) return null;
    throw x;
  }
  try {
    return fn(e);
  } finally {
    try { e.db.close(); } catch { /* ignore */ }
  }
}

/**
 * A file tool follows the file's repository (section 16): that repository's rules when it is set up, a denial when it is
 * another member of the session's workspace without estack, nothing otherwise. The no-task denial says how this session
 * can get a task there: in its own repository as before, from HQ with `repo`, from any other session (one started inside
 * the workspace but in no repository among them) not at all.
 */
function routeEdit(place: ActivePlace, ev: HookEvent, deps: EngineDeps): HookOutput {
  const raw = editedFile(ev);
  if (!raw) return null;
  const t = targetOf(resolveReal(ev.cwd, raw));
  if (t.kind === "outside") return null;
  const own = place.kind === "repo" && place.root === t.root;
  const member = place.workspace ? memberOf(place.workspace, t.root) : null;
  if (!t.set_up) return !own && member ? deny(notSetUpReason(t.root)) : null;
  const noTask: NoTask = own ? startTaskHint
    : place.kind === "hq" && member ? (worktree, rel) => `${startTaskHint(worktree, rel)} Pass repo "${member.name}" to start_task.`
    : () => needsTaskReason(t.root);
  return withRoot(t.root, deps, (e) => preEdit(e, ev, noTask));
}

/** Read and Grep: the map-first rule of the path's repository when it is set up; nothing otherwise. */
function routeRead(ev: HookEvent, deps: EngineDeps): HookOutput {
  const path = readPath(ev);
  const t = path === null ? null : targetOf(path);
  return t?.kind === "repo" && t.set_up ? withRoot(t.root, deps, (e) => preRead(e, ev)) : null;
}

/** What agents can't do in another member of the workspace that has no estack. */
const REPO_CHANGES = ["git commit*", "git push*", "gh pr create*"];
const NAME_THE_REPO = "name the repository: git -C <checkout> push, or cd into the checkout first";
const ownersCall = (folder: string) =>
  `setting up estack in ${folder} is the owner's decision: start Claude Code there and run /estack:setup, or run it in a terminal`;
const nestedMarker = (folder: string, root: string) =>
  `${folder} is already inside the workspace ${root}; marking it is not allowed, and the workspace marker is the owner's`;
const MARKER_OWNERS = "the workspace marker is the owner's: run estack workspace init in a terminal";

const HOOKS_OWNERS = "this would switch estack's checks off (disableAllHooks, or estack under enabledPlugins), so only the owner sets it, in an editor of their own";
/** Claude Code's own settings, in a project or the owner's home. */
const SETTINGS_FILE = /(^|\/)\.claude\/settings(\.local)?\.json$/i;
/** What in them decides which programs run beside an agent's own calls. */
const RUNS_PROGRAMS = ["hooks", "env", "enabledPlugins"];

/**
 * What a file tool's call would do to those files: `off` when estack's checks would no longer run, `asks` when it changes
 * which programs run with every call, null when neither, or when it writes another file. Judged by what the file would hold.
 */
function settingsChange(ev: HookEvent): "off" | "asks" | null {
  const raw = editedFile(ev);
  if (!raw) return null;
  const file = resolveReal(ev.cwd, raw), input = ev.tool_input ?? {};
  if (!SETTINGS_FILE.test(raw) && !SETTINGS_FILE.test(file)) return null;
  let was = "";
  try { was = readFileSync(file, "utf8"); } catch { /* a new file */ }
  let text = was;
  if (typeof input.content === "string") text = input.content;
  else {
    const edits = (Array.isArray(input.edits) ? input.edits : [input]) as { old_string?: unknown; new_string?: unknown; replace_all?: unknown }[];
    for (const { old_string: a, new_string: b, replace_all } of edits) if (typeof a === "string" && typeof b === "string") text = replace_all === true && a !== "" ? text.split(a).join(b) : text.replace(a, () => b);
  }
  const read = (t: string): Record<string, unknown> | null => { try { const v = JSON.parse(t || "{}"); return v && typeof v === "object" ? v as Record<string, unknown> : null; } catch { return null; } };
  const now = read(text), before = read(was);
  // With comments in it a file doesn't parse, so its text is searched instead.
  if (now === null) return /disableAllHooks["']?\s*:\s*(?!false\b)/.test(text) || /"estack@[^"]*"\s*:\s*(?!true\b)/.test(text) ? "off" : "asks";
  const plugins = now.enabledPlugins && typeof now.enabledPlugins === "object" ? Object.entries(now.enabledPlugins) : [];
  if (now.disableAllHooks !== undefined && now.disableAllHooks !== false || plugins.some(([k, v]) => k.startsWith("estack@") && v !== true)) return "off";
  return before === null || RUNS_PROGRAMS.some((k) => JSON.stringify(now[k]) !== JSON.stringify(before[k])) ? "asks" : null;
}

/** The edit gate, with Claude Code's own settings looked at first. */
function editGate(place: ActivePlace, ev: HookEvent, deps: EngineDeps): HookOutput {
  if (isMarker(ev)) return deny(MARKER_OWNERS);
  const change = settingsChange(ev);
  if (change === "off") return deny(HOOKS_OWNERS);
  return routeEdit(place, ev, deps) ?? (change === "asks" ? pre("ask", "claude_settings needs the owner's approval (pattern .claude/settings*.json): it changes which programs run with every call") : null);
}

/** Whether a file tool's path is a workspace marker, by its name or (through a symlink) the file it reaches. */
function isMarker(ev: HookEvent): boolean {
  const raw = editedFile(ev);
  if (!raw) return false;
  return [raw, resolveReal(ev.cwd, raw)].some((p) => basename(p).toLowerCase() === WORKSPACE_MARKER);
}

type HookDeps = EngineDeps & { projectDir?: string; busyMs?: number; retryWaitMs?: number };

/** A busy database is waited on for this long, then once more after a short pause: 3.5 s + 0.5 s + 3.5 s stays under 8 s. */
const HOOK_BUSY_MS = 3500;
const HOOK_RETRY_WAIT_MS = 500;
const BUSY_DENIAL = "estack: the state database is busy (another estack call is writing); retry the call";
const isBusy = (x: unknown): boolean => /database is locked/i.test(x instanceof Error ? x.message : String(x));

/**
 * Setting a repository up is the owner's call (section 16): an agent may run `estack init` only in the session's own
 * repository (so never from HQ), and `estack workspace init` only for the session's start folder.
 */
function setupAllowed(place: ActivePlace, s: SetupTarget, ev: HookEvent, deps: HookDeps): boolean {
  if (s.kind === "workspace_init") return resolveReal(ev.cwd, s.folder) === resolveReal(ev.cwd, startFolder(ev, deps));
  if (place.kind !== "repo") return false;
  const t = targetOf(s.folder);
  return t.kind === "repo" && t.root === place.root;
}

/** Whether a folder is in the session's own repository. */
function inOwnRepo(place: ActivePlace, dir: string): boolean {
  if (place.kind !== "repo") return false;
  const t = targetOf(dir);
  return t.kind === "repo" && t.root === place.root;
}

/**
 * The reason a Bash command's setup is the owner's call, or null when it may run (section 16). Each
 * `estack init` and `estack workspace init` the parser finds must be one the session may run (setupAllowed). A command
 * whose text mentions either anywhere, even in quotes or in a string a shell runs, is scanned too, failing closed: the
 * parser must have met nothing it can't follow (else the named folder, or the command's), and a mention it didn't find
 * as a setup command of its own is allowed only when every part of the command runs, git included, in the session's
 * own repository (init) or its start folder (workspace init).
 */
function setupDenial(place: ActivePlace, ev: HookEvent, deps: HookDeps, { segments, opaque, text }: ParsedCommand): string | null {
  // The text the parser read: here-document bodies are data unless a shell in the command may run them (R29).
  const command = text;
  const targets = setupTargets(segments);
  const refused = targets.find((s) => !setupAllowed(place, s, ev, deps));
  if (refused) return ownersCall(refused.folder);
  // A folder already inside a workspace is never marked: its marker would re-home the sessions below it (R28).
  for (const s of targets.filter((t) => t.kind === "workspace_init")) {
    const folder = resolveReal(ev.cwd, s.folder);
    const outer = enclosingWorkspace(folder);
    if (outer !== null) return nestedMarker(folder, outer);
  }
  const mentions = [...command.matchAll(SETUP_MENTION)];
  if (mentions.length === 0) return null;
  const folder = segmentsFolder(segments, ev.cwd);
  if (opaque !== null) return ownersCall(targets[0]?.folder ?? folder);
  const unplaced = (ws: boolean) =>
    mentions.filter((m) => (m[2] !== undefined) === ws).length > targets.filter((t) => (t.kind === "workspace_init") === ws).length;
  const dirs = [...new Set(segments.flatMap((s) => [s.dir, s.git]))];
  if (unplaced(false) && !dirs.every((d) => inOwnRepo(place, d))) return ownersCall(folder);
  const start = resolveReal(ev.cwd, startFolder(ev, deps));
  if (unplaced(true) && !dirs.every((d) => resolveReal(ev.cwd, d) === start)) return ownersCall(folder);
  return null;
}

/**
 * The first member of the session's workspace without estack, other than the session's own repository, that a part of
 * the command commits, pushes or opens a PR in, wherever that part sits in the command; null when there is none.
 */
function bareMemberChanged(place: ActivePlace, segments: Segment[]): string | null {
  if (!place.workspace) return null;
  for (const s of segments) {
    if (s.cd || !readingMatches({ segments: [s], texts: [] }, REPO_CHANGES)) continue;
    const t = targetOf(s.git);
    if (t.kind !== "repo" || t.set_up || (place.kind === "repo" && place.root === t.root)) continue;
    if (memberOf(place.workspace, t.root)) return t.root;
  }
  return null;
}

const GIT_INIT_UNCHECKED = "git init here can't be checked (its folder isn't plain); run it on its own, as git init <folder>";

/**
 * The denial for a `git init` that makes the session's workspace folder, or a folder above it, part of a repository: a
 * marker inside a repository is ignored, so the workspace would switch off. A new folder inside it is a new member. A
 * git init after or in something the parser can't follow has a folder it can't check, so it is denied too.
 */
function workspaceOffDenial(place: ActivePlace, ev: HookEvent, segments: Segment[]): string | null {
  const ws = place.workspace;
  if (!ws) return null;
  const inits = gitInits(segments);
  for (const folder of inits.filter((i) => i.followed).flatMap((i) => i.folders)) {
    const real = resolveReal(ev.cwd, folder);
    if (ws.root === real || ws.root.startsWith(real.endsWith(sep) ? real : real + sep)) {
      return `git init in ${real} would turn the workspace ${ws.root} off; create the new repository in a folder of its own inside the workspace`;
    }
  }
  return inits.some((i) => !i.followed) ? GIT_INIT_UNCHECKED : null;
}

/** Where a Bash command is checked: a set-up repository, another member without estack, or every set-up member. */
type BashTarget = { kind: "repo"; root: string } | { kind: "no_estack"; root: string } | { kind: "members"; workspace: Workspace } | null;

/**
 * The repository of the folder the command names (section 16). A repository without estack counts only when it is another
 * member of the session's workspace. Outside every repository, an HQ command meets every set-up member's rules, a
 * repository session's command its own repository's (ruling R10), and a command of a session with no repository of its
 * own (`inside`) nothing but the built-in denies.
 */
function bashTarget(place: ActivePlace, ev: HookEvent): BashTarget {
  const t = targetOf(commandFolder(ev.cwd, bashCommand(ev)));
  if (t.kind === "repo") {
    if (t.set_up) return { kind: "repo", root: t.root };
    const own = place.kind === "repo" && place.root === t.root;
    return !own && place.workspace && memberOf(place.workspace, t.root) ? { kind: "no_estack", root: t.root } : null;
  }
  if (place.kind === "hq") return { kind: "members", workspace: place.workspace };
  return place.kind === "repo" && place.set_up ? { kind: "repo", root: place.root } : null;
}

/**
 * An HQ command outside every repository: the strictest verdict of the set-up members' policies. Its ask is recorded, under
 * the call's tool_use_id, in each member whose own verdict was that ask. A push there names no repository to check: any
 * `git push`, and any command a member's git_push patterns match, whatever that policy asks first.
 */
function preBashMembers(ws: Workspace, ev: HookEvent, deps: EngineDeps, parsed: ParsedCommand, read: Reading): HookOutput {
  const command = bashCommand(ev);
  const verdicts = ws.members.filter((m) => m.set_up).map((m) => withMember(m, deps, (e) => ({
    member: m, v: classifyParsed(parsed, command, e.policy), push: readingMatches(read, e.policy.patterns.git_push ?? []),
  })));
  const v = strictest(verdicts.map((x) => x.v));
  if (v.kind === "deny") return deny(blocked(v));
  if (readingMatches(read, ["git push*"]) || verdicts.some((x) => x.push)) return deny(NAME_THE_REPO);
  if (v.kind === "none") return null;
  if (ev.agent_id) return deny(mainSessionOnly(v.action));
  for (const { member, v: own } of verdicts) {
    if ((own.kind === "ask" || own.kind === "verified") && own.action === v.action) withMember(member, deps, (e) => recordAsk(e, ev, null, v.action, command));
  }
  return pre("ask", `${v.action} needs the owner's approval (pattern ${v.pattern})`);
}

/**
 * Bash follows the folder its command names. The built-in denies hold whatever the folder (ruling R11). Each part is
 * judged by its words, the parts of the strings it runs too (readCommand, spec 17.7).
 */
/** git subcommands that put a change on the branch, and the options that make them only try or show it. */
const COMMITS = new Set(["commit", "am", "apply", "cherry-pick", "revert"]);
const COMMIT_TRIES = new Set(["--dry-run", "--check", "--stat", "--numstat", "--summary"]);

/** Remember who commits in an open task's worktree as an author of its change (noteAuthor): that agent can't review it. */
function noteCommits(ev: HookEvent, segments: Segment[], deps: HookDeps): void {
  for (const s of segments) {
    const git = s.cd || s.remote ? null : gitCall(s.words);
    if (git?.sub === undefined || !COMMITS.has(git.sub) || git.args.some((w) => COMMIT_TRIES.has(w))) continue;
    const dir = resolveReal(ev.cwd, s.git);
    const t = targetOf(dir);
    if (t.kind !== "repo" || !t.set_up) continue;
    withRoot(t.root, deps, (e) => {
      const open = e.db.prepare("SELECT id, cwd FROM tasks WHERE status = 'open' AND cwd <> ''").all() as { id: number; cwd: string }[];
      const around = open.filter((x) => dir === x.cwd || dir.startsWith(x.cwd + sep)), nearest = Math.max(0, ...around.map((x) => x.cwd.length));
      for (const x of around) if (x.cwd.length === nearest) noteAuthor(e, Number(x.id), actorOf(ev));
      return null;
    });
  }
}

function routeBash(place: ActivePlace, ev: HookEvent, deps: HookDeps): HookOutput {
  const command = bashCommand(ev);
  const parsed = parseCommand(ev.cwd, command);
  const owners = setupDenial(place, ev, deps, parsed);
  if (owners !== null) return deny(owners);
  const builtin = builtinDenyParsed(parsed, command);
  if (builtin) return deny(blocked(builtin));
  const off = workspaceOffDenial(place, ev, parsed.segments);
  if (off !== null) return deny(off);
  const read = readCommand(parsed);
  const bare = bareMemberChanged(place, read.segments);
  if (bare !== null) return deny(notSetUpReason(bare));
  noteCommits(ev, read.segments, deps);
  const to = bashTarget(place, ev);
  if (to === null) return null;
  if (to.kind === "repo") {
    // From a session with no repository of its own, the owner's command names the member.
    const member = place.kind === "repo" ? undefined : memberOf(place.workspace, to.root)?.name;
    return withRoot(to.root, deps, (e) => {
      e.member = member;
      return preBash(e, ev, parsed);
    });
  }
  if (to.kind === "no_estack") return readingMatches(read, REPO_CHANGES) ? deny(notSetUpReason(to.root)) : null;
  return preBashMembers(to.workspace, ev, deps, parsed, read);
}

/** PostToolUse records the owner's approval where PreToolUse recorded the call's ask. */
function routeApproval(place: ActivePlace, ev: HookEvent, deps: EngineDeps): HookOutput {
  if (ev.tool_name !== "Bash" || !ev.tool_use_id) return null;
  const to = bashTarget(place, ev);
  const roots = to?.kind === "repo" ? [to.root] : to?.kind === "members" ? to.workspace.members.filter((m) => m.set_up).map((m) => m.root) : [];
  for (const root of roots) withRoot(root, deps, (e) => postToolUse(e, ev));
  return null;
}

/** File tools, reads and Bash go to the repository they touch. */
export function preToolUse(place: ActivePlace, ev: HookEvent, deps: HookDeps): HookOutput {
  const tool = ev.tool_name ?? "";
  // The marker decides which sessions a workspace covers, so only the owner makes or changes it (R28).
  if (EDIT_TOOLS.has(tool)) return editGate(place, ev, deps);
  if (tool === "Bash") return routeBash(place, ev, deps);
  if (READ_TOOLS.has(tool)) return routeRead(ev, deps);
  if (tool.startsWith(MCP_PREFIX)) {
    // start_task records the caller's worktree, so stamp the real cwd too (the MCP server's own cwd may differ).
    const cwd = STAMP_CWD.has(tool.slice(MCP_PREFIX.length)) ? { cwd: ev.cwd } : {};
    return pre("allow", "estack tool call", { ...(ev.tool_input ?? {}), ...cwd, actor: actorOf(ev) });
  }
  return null;
}

export function postToolUse(e: Engine, ev: HookEvent): HookOutput {
  if (ev.tool_name !== "Bash" || !ev.tool_use_id) return null;
  const row = e.db.prepare(
    "SELECT task_id, payload_json FROM events WHERE kind = 'ask' AND json_extract(payload_json, '$.tool_use_id') = ? ORDER BY id DESC LIMIT 1",
  ).get(ev.tool_use_id) as { task_id: number | null; payload_json: string } | undefined;
  if (!row) return null;
  // Once per call: a busy database re-runs the whole hook, after this repository's approval may already be written.
  if (e.db.prepare("SELECT 1 FROM events WHERE kind = 'approved' AND json_extract(payload_json, '$.tool_use_id') = ? LIMIT 1").get(ev.tool_use_id)) return null;
  const p = JSON.parse(row.payload_json) as { action: string; command: string };
  const actor = actorOf(ev);
  const by = `${actor.session_id}/${actor.agent_id ?? "main"}`;
  tx(e, () => {
    e.db.prepare("INSERT INTO approvals (task_id, action, command, decision, by, at) VALUES (?, ?, ?, 'approved', ?, ?)")
      .run(row.task_id, p.action, p.command, by, e.now().toISOString());
    logEvent(e, actor, "approved", row.task_id, { tool_use_id: ev.tool_use_id, action: p.action });
  });
  return null;
}

export const MAX_CONTEXT_TASKS = 20;

export function ctxOut(eventName: string, additionalContext: string): HookOutput {
  return { hookSpecificOutput: { hookEventName: eventName, additionalContext } };
}

export const MAX_LISTED_HANDOVERS = 10;
/** A handover's session that logged anything within this long may still be running. */
const LIVE_SESSION_MS = 10 * 60 * 1000;
/** A PreCompact handover younger than this was written for the compaction now being restored. */
export const FRESH_COMPACT_MS = 10 * 60 * 1000;

/** The recorded state after a compaction. `ref` names a task (from HQ, with its repository). */
export function compactState(b: { goal?: string; plan?: string[]; decisions: { what: string; why: string }[]; open_questions: string[]; files?: string[] },
  tasks: TaskHandoverBody[], ref: (t: TaskHandoverBody) => string = (t) => `#${t.task.id}`): string[] {
  const out: string[] = [];
  if (b.goal) out.push(`goal: ${b.goal}`);
  if (b.plan?.length) out.push(`plan: ${b.plan.join("; ")}`);
  for (const t of tasks) out.push(`${ref(t)} next: ${t.next_step ?? "none"}`);
  if (b.decisions.length) out.push(`decisions: ${b.decisions.map((d) => `${d.what} (${d.why})`).join("; ")}`);
  if (b.open_questions.length) out.push(`open questions: ${b.open_questions.join("; ")}`);
  const files = [...new Set([...(b.files ?? []), ...tasks.flatMap((t) => t.files)])];
  if (files.length) out.push(`files: ${files.join(", ")}`);
  return out;
}

/** Elapsed time as "45s", "12m", "3h" or "2d". */
export function dur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
const since = (e: Engine, at: string) => dur(e.now().getTime() - Date.parse(at));

const handoverKind = (h: Handover) => h.kind === "session" ? "session" : `task #${h.task_id}`;

/** When the handover's session was active after saving it, and recently enough that it may still be running. */
export function stillRunning(e: Engine, h: Handover): string | null {
  const at = activityAfter(e, h);
  return at !== null && e.now().getTime() - Date.parse(at) < LIVE_SESSION_MS ? at : null;
}

function listLine(e: Engine, h: Handover): string {
  const active = stillRunning(e, h);
  return `#${h.id} ${handoverKind(h)} from ${h.from_session.slice(0, 8)} ${since(e, h.created_at)} ago goal: ${handoverGoal(h)}${
    active ? ` (that session was active ${since(e, active)} ago; it may still be running)` : ""}`;
}

function handoverLines(e: Engine, ev: HookEvent): string[] {
  try {
    if (ev.source === "compact") {
      const h = latestSessionHandover(e, ev.session_id);
      const reread = "Re-read the listed files before changing anything.";
      if (h && h.auto && e.now().getTime() - Date.parse(h.created_at) < FRESH_COMPACT_MS) {
        const b = h.body as SessionHandoverBody;
        return [...compactState(b, b.tasks), `estack: context was compacted; this is the recorded state of your work. ${reread}`];
      }
      // No handover from this compaction: show the session's tasks as they are now, without a stale goal or plan.
      const actor: Actor = { session_id: ev.session_id };
      const tasks = sessionTasks(e, ev.session_id).map((v) => buildTaskBody(e, v, {}, actor, true));
      if (tasks.length === 0) return [];
      return [...compactState({ decisions: [], open_questions: [] }, tasks),
        `estack: context was compacted; these are your open tasks as they are now. ${reread}`];
    }
    const pending = pendingHandovers(e, checkoutOf(e, ev.cwd));
    // An HQ session's rows, saved from its workspace folder, are for a session started there, not for another worktree.
    const n = pendingHandovers(e).filter((h) => !(h.checkout && existsSync(join(h.checkout, WORKSPACE_MARKER)))).length - pending.length;
    const elsewhere = n > 0
      ? [`estack: ${n} handover${n === 1 ? " is" : "s are"} waiting in ${n === 1 ? "another worktree" : "other worktrees"} of this repository; this session is not told to take ${
        n === 1 ? "it" : "them"}. "estack handovers" lists them; resume one by handover_id only if the owner asks.`]
      : [];
    if (pending.length === 1 && stillRunning(e, pending[0]) === null) {
      const h = pending[0];
      return [...elsewhere, `estack: a handover is waiting (#${h.id}, ${handoverKind(h)}, ${since(e, h.created_at)} ago, goal: ${handoverGoal(h)}). Call the resume tool now${
        h.kind === "task" ? ` with task_id ${h.task_id}` : ""}, then re-read the files it lists and continue.`];
    }
    if (pending.length > 0) {
      const extra = pending.length - MAX_LISTED_HANDOVERS;
      return [...elsewhere, ...pending.slice(0, MAX_LISTED_HANDOVERS).map((h) => listLine(e, h)), ...(extra > 0 ? [`+${extra} more`] : []),
        pending.length === 1
          ? "estack: a handover is waiting but its session may still be running; ask the owner whether to resume it, then call the resume tool with handover_id."
          : "estack: several handovers are waiting; ask the owner which one, then call the resume tool with handover_id."];
    }
    return elsewhere;
  } catch { /* context hooks fail open */ }
  return [];
}

/** The fixed first line of a repository session's start context: the studio reads it as "the gates are live". */
export const hooksActiveLine = (root: string) => `estack: hooks active in ${root}`;
/** The same for a session at or inside a workspace. */
export const workspaceActiveLine = (root: string) => `estack: hooks active in workspace ${root}`;

export function sessionStart(e: Engine, ev: HookEvent): HookOutput {
  const head = "estack: this repository is opted in; code edits need an open task (start_task), pushes need verify evidence.";
  const open = listOpen(e).slice(0, MAX_CONTEXT_TASKS);
  const lines = open.length
    ? open.map((v) => `#${v.task.id} [${v.task.type}] ${v.task.title} (${v.task.branch}) next: ${v.next?.name ?? "none"}`)
    : ["no open tasks"];
  return ctxOut("SessionStart", [hooksActiveLine(e.repo.root), head, ...lines, ...handoverLines(e, ev)].join("\n"));
}

/** Save an auto session handover before compaction, if the session has open tasks. Never blocks. */
export function preCompact(e: Engine, ev: HookEvent): HookOutput {
  try {
    // Workers do not write session handovers; only the main session's compaction does.
    if (!ev.agent_id && sessionTasks(e, ev.session_id).length > 0) saveSessionHandover(e, {}, { session_id: ev.session_id }, true, ev.cwd);
  } catch { /* fail open */ }
  return null;
}

/** Open tasks bound to this session (and, when `agentOnly`, to this agent). */
function boundTasks(e: Engine, ev: HookEvent, agentOnly: boolean): TaskView[] {
  const ids = new Set((e.db.prepare("SELECT task_id, agent_id FROM task_bindings WHERE session_id = ?").all(ev.session_id) as
    { task_id: number; agent_id: string | null }[])
    .filter((b) => !agentOnly || b.agent_id === (ev.agent_id ?? null)).map((b) => b.task_id));
  return listOpen(e).filter((v) => ids.has(v.task.id));
}

/** A task as the hooks name it: from HQ, with its repository, since task ids repeat across members. */
const taskRef = (id: number, repo?: string) => `task ${repo ? `${repo} ` : ""}#${id}`;

export function userPromptSubmit(e: Engine, ev: HookEvent): HookOutput {
  const lines = promptLines(e, ev);
  return lines.length ? ctxOut("UserPromptSubmit", lines.join("\n")) : null;
}

/** The bound task's next step, and the handover nudge once the context is full enough. `repo` names the repository from HQ. */
export function promptLines(e: Engine, ev: HookEvent, repo?: string): string[] {
  const v = boundTasks(e, ev, false).find((t) => t.next);
  if (!v) return [];
  const lines = [`estack: ${taskRef(v.task.id, repo)} next step: ${v.next!.name}`];
  try {
    const { threshold, window_tokens } = e.policy.handover;
    // Cheap check first: once this session was nudged on this step, the transcript need not be read.
    const seen = e.db.prepare(
      `SELECT 1 FROM events WHERE kind = 'handover_suggested' AND json_extract(payload_json, '$.session_id') = ?
       AND json_extract(payload_json, '$.task_id') = ? AND json_extract(payload_json, '$.step') = ? LIMIT 1`,
    ).get(ev.session_id, v.task.id, v.next!.name);
    const ratio = seen ? null : contextRatio(ev.transcript_path, window_tokens);
    if (ratio === null && !seen) {
      // Say once per session that the reading failed; the hook runs on every prompt.
      const said = e.db.prepare("SELECT 1 FROM events WHERE kind = 'context_unknown' AND json_extract(payload_json, '$.session_id') = ? LIMIT 1").get(ev.session_id);
      if (!said) {
        logEvent(e, actorOf(ev), "context_unknown", v.task.id, {
          session_id: ev.session_id, reason: ev.transcript_path ? "no readable usage in the transcript" : "no transcript path",
        });
      }
    }
    if (ratio !== null && ratio >= threshold) {
      logEvent(e, actorOf(ev), "handover_suggested", v.task.id, { session_id: ev.session_id, task_id: v.task.id, step: v.next!.name, ratio });
      lines.push(`estack: context is ${Math.round(ratio * 100)}% full. Finish the current step and collect any running workers, then call the handover tool and tell the owner to run /clear; the new session picks up automatically. Use /compact instead only if the conversation itself must be kept.`);
    }
  } catch { /* fail open */ }
  return lines;
}

export function stop(e: Engine, ev: HookEvent): HookOutput {
  const reasons = stopReasons(e, ev);
  return reasons.length ? { decision: "block", reason: reasons.join("\n") } : null;
}

/** Why the session (SubagentStop: the agent) may not stop yet. `repo` names the repository from HQ. */
export function stopReasons(e: Engine, ev: HookEvent, repo?: string): string[] {
  if (ev.stop_hook_active) return [];
  const sub = ev.hook_event_name === "SubagentStop";
  const reasons: string[] = [];
  // The main session's stop skips tasks a worker agent is bound to: they run in the background and SubagentStop checks them.
  const worked = sub ? new Set<number>() : new Set((e.db.prepare("SELECT DISTINCT task_id FROM task_bindings WHERE agent_id IS NOT NULL").all() as
    { task_id: number }[]).map((r) => r.task_id));
  for (const v of boundTasks(e, ev, sub).filter((t) => !worked.has(t.task.id))) {
    const t = v.task;
    const work = v.steps.find((s) => s.name === "implement" || s.name === "fix");
    const settled = (n: string) => ["done", "skipped"].includes(v.steps.find((s) => s.name === n)?.status ?? "");
    let reported = false;
    if (work && !settled(work.name)) {
      let n = 0;
      try {
        const r = runBounded(e, t.cwd, "git", ["rev-list", "--count", `${t.base_sha}..refs/heads/${t.branch}`], HOOK_GIT_TIMEOUT_MS);
        if (r.code === 0) n = Number(r.stdout.trim()) || 0;
      } catch { continue; } // timeout: fail open for this task
      if (n > 0) {
        reasons.push(`${taskRef(t.id, repo)} has ${n} new commit(s) on ${t.branch} but its ${work.name} step has no evidence; record it with complete_step (kind commit) or say why not.`);
        reported = true;
      }
    } else if (work && sub && v.steps.some((s) => s.name === "test") && !settled("test")) {
      reasons.push(`${taskRef(t.id, repo)}: run run_check with step test before finishing.`);
      reported = true;
    }
    // Work left uncommitted before verify (ruling L1): tracked changes or untracked files git does not ignore.
    if (!reported && v.steps.some((s) => s.name === "verify") && !settled("verify")) {
      let dirty = false;
      try {
        const r = runBounded(e, t.cwd, "git", ["status", "--porcelain"], HOOK_GIT_TIMEOUT_MS);
        dirty = r.code === 0 && r.stdout.trim() !== "";
      } catch { continue; } // timeout: fail open for this task
      // A worker leaves verify to the verifier (worker.md), so its own stop only asks for the commit.
      if (dirty) {
        reasons.push(sub
          ? `${taskRef(t.id, repo)} has uncommitted changes in ${t.cwd}; commit them, or say why not.`
          : `${taskRef(t.id, repo)} has uncommitted changes in ${t.cwd} and its verify step is not done; commit them and run run_check with step verify, or say why not.`);
      }
    }
  }
  return reasons;
}

/**
 * Where the session sits. One started where estack doesn't act (an unmarked folder that isn't a repository) still gets
 * the rules of a repository its cwd is in, as it did before workspaces.
 */
function sessionPlace(ev: HookEvent, deps: { projectDir?: string }): Place {
  const start = startFolder(ev, deps);
  const place = placeOf(start);
  if (place.kind !== "dormant" || start === ev.cwd) return place;
  const here = placeOf(ev.cwd);
  return here.kind === "repo" ? here : place;
}

export function runHook(name: string, ev: HookEvent, deps: HookDeps = {}): HookOutput {
  // Read and Grep fail open; every other PreToolUse path fails closed.
  const gate = name === "pre-tool-use" && !READ_TOOLS.has(ev.tool_name ?? "");
  const was = busy.timeoutMs;
  busy.timeoutMs = deps.busyMs ?? HOOK_BUSY_MS;
  try {
    try {
      return runHookOnce(name, ev, deps);
    } catch (x) {
      if (!isBusy(x)) throw x;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, deps.retryWaitMs ?? HOOK_RETRY_WAIT_MS);
      return runHookOnce(name, ev, deps);
    }
  } catch (x) {
    if (!gate) return null;
    if (isBusy(x)) return deny(BUSY_DENIAL);
    const msg = (x instanceof Error ? x.message : String(x)).replace(/\s*\n\s*/g, " ");
    return deny(`estack: ${msg}`);
  } finally {
    busy.timeoutMs = was;
  }
}

function runHookOnce(name: string, ev: HookEvent, deps: HookDeps): HookOutput {
  const place = sessionPlace(ev, deps);
  if (place.kind === "dormant") return null;
  if (name === "pre-tool-use") return preToolUse(place, ev, deps);
  if (name === "post-tool-use") return routeApproval(place, ev, deps);
  // From HQ the session hooks run across the members (section 16); a repository session runs them in the event cwd's
  // repository, as before. A session started elsewhere in a workspace holds no tasks, so they have nothing to say.
  if (place.kind === "hq") return hqHook(name, place.workspace, ev, deps);
  if (place.kind === "inside") return name === "session-start" ? ctxOut("SessionStart", workspaceActiveLine(place.workspace.root)) : null;
  return inCwdRepo(ev, deps, (e) => {
    switch (name) {
      case "session-start": return sessionStart(e, ev);
      case "pre-compact": return preCompact(e, ev);
      case "user-prompt-submit": return userPromptSubmit(e, ev);
      case "stop": return stop(e, { ...ev, hook_event_name: "Stop" });
      case "subagent-stop": return stop(e, { ...ev, hook_event_name: "SubagentStop" });
      default: return null;
    }
  });
}

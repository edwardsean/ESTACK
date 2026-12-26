import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Engine } from "./engine";
import { changedCheck, newScriptsBehind, newScriptsOn, unasked, type Script } from "./fingerprint";
import { changedCommit, consumeOverride, failedVerify, intoDefault } from "./hooks";
import { checkEdit, heldMessage } from "./claims";
import { isExempt, isProtected } from "./match";
import { HOOK_GIT_TIMEOUT_MS, defaultBranch, pushReadiness, runBounded } from "./tasks";
import { EngineError, type Task } from "./types";

export const MANAGED_MARK = "# estack-managed-hook";
export const MAP_HOOKS = ["post-commit", "post-checkout", "post-merge", "post-rewrite"] as const;
const HOOKS = ["pre-commit", "pre-push", ...MAP_HOOKS] as const;

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Lines that set `engine`, falling back to the newest plugin cache copy when the recorded path is gone. */
function resolveEngine(enginePath: string): string[] {
  return [
    `engine=${shq(enginePath)}`,
    // The recorded path sits in a versioned plugin cache folder that a plugin update replaces: fall back to the newest copy.
    `if [ ! -f "$engine" ]; then`,
    `  cands="$(ls -d "$HOME"/.claude/plugins/cache/estack/estack/*/engine/estack.mjs 2>/dev/null)"`,
    `  latest="$(printf '%s\n' "$cands" | sort -V 2>/dev/null | tail -n 1)"`,
    `  [ -n "$latest" ] || latest="$(printf '%s\n' "$cands" | sort | tail -n 1)"`,
    `  if [ -n "$latest" ] && [ -f "$latest" ]; then engine="$latest"; fi`,
    `fi`,
  ];
}

const isMapHook = (name: string) => (MAP_HOOKS as readonly string[]).includes(name);

/** Map hooks never make git wait or fail: chained hooks run with their status ignored, the engine runs detached. */
function mapScript(name: string, enginePath: string): string {
  const rewrite = name === "post-rewrite";
  const lines = [
    "#!/bin/sh",
    MANAGED_MARK,
    `dir="$(dirname "$0")"`,
    ...(rewrite ? ["input=$(cat)"] : []),
    rewrite
      ? `for prev in "$dir/${name}.estack-prev" "$dir/${name}.estack-prev".[0-9]*; do [ -x "$prev" ] || continue; printf '%s\\n' "$input" | "$prev" "$@" || true; done`
      : `for prev in "$dir/${name}.estack-prev" "$dir/${name}.estack-prev".[0-9]*; do [ -x "$prev" ] || continue; "$prev" "$@" || true; done`,
    ...resolveEngine(enginePath),
    `[ -f "$engine" ] || exit 0`,
    `nohup node --no-warnings "$engine" map-hook ${name} </dev/null >/dev/null 2>&1 &`,
    `exit 0`,
  ];
  return lines.join("\n") + "\n";
}

function script(name: string, enginePath: string): string {
  if (isMapHook(name)) return mapScript(name, enginePath);
  const push = name === "pre-push";
  const lines = [
    "#!/bin/sh",
    MANAGED_MARK,
    `dir="$(dirname "$0")"`,
    ...(push ? ["input=$(cat)"] : []),
    push
      ? `for prev in "$dir/${name}.estack-prev" "$dir/${name}.estack-prev".[0-9]*; do [ -x "$prev" ] || continue; printf '%s\\n' "$input" | "$prev" "$@" || exit $?; done`
      : `for prev in "$dir/${name}.estack-prev" "$dir/${name}.estack-prev".[0-9]*; do [ -x "$prev" ] || continue; "$prev" "$@" || exit $?; done`,
    `[ "$CLAUDECODE" = "1" ] || exit 0`,
    ...resolveEngine(enginePath),
    `if [ ! -f "$engine" ]; then echo "estack: engine not found at $engine; re-run /estack:setup" >&2; exit 1; fi`,
    push
      ? `printf '%s\\n' "$input" | node --no-warnings "$engine" git-hook ${name} "$@"\nexit $?`
      : `exec node --no-warnings "$engine" git-hook ${name} "$@"`,
  ];
  return lines.join("\n") + "\n";
}

/** Install the managed hooks into the repo's shared hooks directory, chaining any existing hook. */
export function installGitHooks(repoRoot: string, enginePath: string): { installed: string[]; chained: string[]; skipped?: string } {
  const cfg = spawnSync("git", ["config", "core.hooksPath"], { cwd: repoRoot, encoding: "utf8" });
  const hp = cfg.status === 0 ? cfg.stdout.trim() : "";
  if (hp) return { installed: [], chained: [], skipped: `core.hooksPath is set (${hp})` };
  const r = runGit(repoRoot, ["rev-parse", "--git-path", "hooks"]);
  const dir = resolve(repoRoot, r);
  mkdirSync(dir, { recursive: true });
  const installed: string[] = [], chained: string[] = [];
  for (const name of HOOKS) {
    const p = join(dir, name);
    if (existsSync(p) && !readFileSync(p, "utf8").includes(MANAGED_MARK)) {
      let dest = `${p}.estack-prev`;
      for (let n = 2; existsSync(dest); n++) dest = `${p}.estack-prev.${n}`;
      renameSync(p, dest);
      chained.push(name);
    }
    writeFileSync(p, script(name, enginePath));
    chmodSync(p, 0o755);
    installed.push(name);
  }
  return { installed, chained };
}

function runGit(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new EngineError("NOT_A_REPO", `git ${args.join(" ")} failed: ${String(r.stderr).trim()}`);
  return String(r.stdout).trim();
}

/** null = ok, else the refusal message. */
export function preCommit(e: Engine, cwd: string): string | null {
  const top = runBounded(e, cwd, "git", ["rev-parse", "--show-toplevel"], HOOK_GIT_TIMEOUT_MS);
  if (top.code !== 0) throw new EngineError("NOT_A_REPO", `not a git repository: ${cwd}`);
  const toplevel = top.stdout.trim();
  const staged = runBounded(e, toplevel, "git", ["diff", "--cached", "--name-only", "-z"], HOOK_GIT_TIMEOUT_MS);
  if (staged.code !== 0) throw new EngineError("NOT_A_REPO", `git diff failed: ${staged.stderr.trim()}`);
  const paths = staged.stdout.split("\0").filter(Boolean);
  for (const p of paths) if (isProtected(p, e.policy)) return `commit touches protected ${p}`;
  if (paths.every((p) => isExempt(p, e.policy))) return null;
  // Several tasks can be open in one checkout: the most recently bound one is the one committing.
  const open = e.db.prepare(
    `SELECT t.* FROM tasks t LEFT JOIN task_bindings b ON b.task_id = t.id
     WHERE t.status = 'open' AND t.cwd = ? GROUP BY t.id ORDER BY MAX(b.bound_at) DESC, t.id DESC LIMIT 1`,
  ).get(toplevel) as unknown as Task | undefined;
  if (!open) return `no open estack task for ${toplevel}`;
  // A merge commit brings in other branches' reviewed changes: nothing is held or checked.
  const mergeHead = runBounded(e, toplevel, "git", ["rev-parse", "--git-path", "MERGE_HEAD"], HOOK_GIT_TIMEOUT_MS);
  if (mergeHead.code === 0 && existsSync(resolve(toplevel, mergeHead.stdout.trim()))) return null;
  // Check every path first; take the free ones only when the commit is not refused.
  const git = { session_id: "git" };
  const refused: string[] = [];
  for (const p of paths) {
    const verdict = checkEdit(e, open, p, git, false);
    if (!verdict.ok) refused.push(heldMessage(p, verdict.holder));
  }
  if (refused.length > 0) return refused.join("\n");
  // A path another task took since the first pass is refused too. Every free path the second pass takes stays held by
  // this task, even when another path is lost and the commit is refused.
  const lost: string[] = [];
  for (const p of paths) {
    const verdict = checkEdit(e, open, p, git);
    if (!verdict.ok) lost.push(heldMessage(p, verdict.holder));
  }
  return lost.length > 0 ? lost.join("\n") : null;
}

/** The kind of a git hook's refusal, for its note. The message can hold the owner's folders and stays out of it. */
export function refusalKind(message: string): "protected" | "no_task" | "held" | "default_branch" | "other_name" | "changed_commit" | "unverified" {
  return / is held by task #\d+ /.test(message) ? "held" : /^commit touches protected /.test(message) ? "protected" : /^no (open )?estack task /.test(message) ? "no_task" : /^pushing into /.test(message) ? "default_branch"
    : / is pushed under its own name, /.test(message) ? "other_name" : / was added after verify; /.test(message) ? "changed_commit" : "unverified";
}

const ZEROS = /^0+$/;

/**
 * The pre-push check of an agent push (spec 17.6), on the lines git gives: `<local ref> <local sha> <remote ref> <remote sha>`.
 * Nothing goes into the default branch, and a local branch goes only into the remote branch of its own name (a refspec
 * or the branch's upstream config naming another is refused). A branch is sent only when its newest open or done task
 * passed verify on exactly the commit being sent, or the owner skipped verify; this holds whatever the policy's action
 * lists say, and whatever the push names as its source (a branch, HEAD or a sha). Tags and deletes of other branches pass
 * (the Bash gate asked the owner). A commit that passed with a changed check goes out only when the owner is asked about it,
 * also under a tag. Each refusal is lifted once by an owner override, used up here.
 */
export function prePush(e: Engine, cwd: string, stdin: string): string | null {
  let main: string | null = null;
  try { main = defaultBranch(e, cwd); } catch (x) { if (!(x instanceof EngineError)) throw x; }
  const tags: string[] = [];
  for (const line of stdin.split("\n")) {
    const [localRef, localSha, remoteRef] = line.trim().split(/\s+/);
    if (!localRef || !localSha || !remoteRef) continue;
    if (remoteRef.startsWith("refs/tags/") && !ZEROS.test(localSha)) tags.push(localSha);
    const refusal = main !== null && remoteRef === `refs/heads/${main}` ? intoDefault(main) : branchRefusal(e, cwd, localRef, localSha, remoteRef);
    if (refusal === null) continue;
    if (consumeOverride(e, "git_push", `pre-push:${remoteRef.replace(/^refs\/heads\//, "")}`) !== null) continue;
    return refusal;
  }
  const scripts = tags.length ? unnamed(e, newScriptsBehind(e, cwd, tags, null)) : [];
  if (scripts.length === 0 || consumeOverride(e, "git_push", "pre-push:tags") !== null) return null;
  return `${changedCheck(scripts)}; push each tag with a git push command of its own, so that they are asked`;
}

/** Which of these no question named. Where the policy guards a push, the Bash gate asks about a changed check first. One it didn't see (inside a script) goes no further. */
const unnamed = (e: Engine, scripts: Script[]): Script[] =>
  ([...e.policy.actions.ask, ...e.policy.actions.auto_when_verified].includes("git_push") ? unasked(e, scripts) : []);

/**
 * Why a commit sent to a remote branch may not be sent, or null. Every update of a refs/heads/ ref is checked, whatever
 * the local side names: the task is that of the local branch (refs/heads/<b>, or the branch HEAD is on for `HEAD` or
 * `@`), which must be the remote branch's name too, else that of the remote branch (a raw sha as the source). A delete
 * and a ref outside refs/heads/ (a tag) pass.
 */
function branchRefusal(e: Engine, cwd: string, localRef: string, localSha: string, remoteRef: string): string | null {
  if (ZEROS.test(localSha) || !remoteRef.startsWith("refs/heads/")) return null;
  const remote = remoteRef.slice("refs/heads/".length);
  let b = remote;
  if (localRef.startsWith("refs/heads/")) b = localRef.slice("refs/heads/".length);
  else if (localRef === "HEAD" || localRef === "@") {
    const head = runBounded(e, cwd, "git", ["symbolic-ref", "--quiet", "HEAD"], HOOK_GIT_TIMEOUT_MS);
    const on = head.code === 0 ? head.stdout.trim() : "";
    if (on.startsWith("refs/heads/")) b = on.slice("refs/heads/".length);
  }
  if (b !== remote) return `${b} is pushed under its own name, not into ${remote}; push it as ${b}, or the owner pushes it there`;
  const r = pushReadiness(e, b);
  if (!r.task) return `no estack task for branch ${b}`;
  if (r.verify === "skipped") return null;
  if (r.verify === "none") return `branch ${b} has no verify evidence (task #${r.task.id})`;
  if (localSha !== r.verified_head) return changedCommit(localSha);
  if (r.verify === "failed") return failedVerify(r.task.id, localSha);
  const scripts = unnamed(e, Object.values(newScriptsOn(e, localSha, r.task.id)).flat());
  return scripts.length ? `${changedCheck(scripts)}; run git push as a command of its own, so that they are asked` : null;
}

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { HOOK_GIT_TIMEOUT_MS } from "./tasks";
import { EngineError } from "./types";

export const WORKSPACE_MARKER = ".estack-workspace.yaml";
export const MARKER_LEVELS = 3;
const MARKER_CONTENT = "# This folder is an estack workspace (estack engine design, section 16).\nversion: 1\n";

export interface Member { name: string; root: string; set_up: boolean }
export interface Workspace { root: string; members: Member[] }
export type Target = { kind: "repo"; root: string; set_up: boolean } | { kind: "outside" };

const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };

/** A git call that timed out or was killed. It may pass next time, so it never counts as "not a repository". */
export class GitInterrupted extends EngineError {
  constructor(message: string) {
    super("NOT_A_REPO", message);
  }
}

/**
 * The realpath of the main checkout that `dir` belongs to, or null when git says `dir` is not inside a git repository.
 * Any other git failure (a broken config, dubious ownership) throws NOT_A_REPO with git's message; a timeout or a kill
 * throws GitInterrupted.
 */
function strictCommonRoot(dir: string): string | null {
  const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: dir, encoding: "utf8", timeout: HOOK_GIT_TIMEOUT_MS, killSignal: "SIGKILL", env: { ...process.env, LC_ALL: "C" },
  });
  const stderr = (r.stderr ?? "").trim();
  if (r.status === 128 && /not a git repository/i.test(stderr)) return null;
  const common = r.error || r.status !== 0 ? "" : r.stdout.trim();
  if (common) return realpathSync(dirname(common));
  const timedOut = (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  if (timedOut || r.signal !== null) {
    throw new GitInterrupted(`git failed in ${dir}: ${timedOut ? `timed out after ${HOOK_GIT_TIMEOUT_MS} ms` : `killed by ${r.signal}`}`);
  }
  throw new EngineError("NOT_A_REPO", `git failed in ${dir}: ${r.error?.message ?? (stderr || `exit ${r.status}`)}`);
}

/** As strictCommonRoot, but null on any failure: the workspace scans skip a folder git can't place. */
function commonRoot(dir: string): string | null {
  try { return strictCommonRoot(dir); } catch { return null; }
}

const setUp = (root: string): boolean => existsSync(join(root, ".estack", "policy.yaml"));

/** The nearest folder at or above `path` that exists, as a realpath. */
function nearestFolder(path: string): string {
  let p = resolve(path);
  while (!isDir(p)) {
    const up = dirname(p);
    if (up === p) break;
    p = up;
  }
  return realpathSync(p);
}

/**
 * A main checkout one level below the workspace `base` (both realpaths): a folder whose `.git` is a folder. A linked
 * worktree, a submodule and a separate git dir have a `.git` file instead, so they are not members. No git runs, so a
 * member whose git is slow or broken never drops out.
 */
const isMemberRoot = (base: string, real: string): boolean => dirname(real) === base && isDir(join(real, ".git"));

/** Each folder one level below `root` that is the main checkout of its own repository, sorted by name. */
export function listMembers(root: string): Member[] {
  const base = realpathSync(root);
  const members: Member[] = [];
  for (const name of readdirSync(base)) {
    let real: string;
    try { real = realpathSync(join(base, name)); } catch { continue; }
    if (!isMemberRoot(base, real)) continue;
    members.push({ name, root: real, set_up: setUp(real) });
  }
  return members.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The workspace whose marker sits in `start` or up to three folders above it. A marker inside a git repository is ignored.
 * With several, the outermost wins (R28), so a marker made inside a workspace never re-homes the sessions below it.
 * `here` is targetOf(start) when the caller has it already, so the start folder's own marker needs no second git call.
 */
export function findWorkspace(start: string, here?: Target): Workspace | null {
  const dirs = [nearestFolder(start)];
  while (dirs.length <= MARKER_LEVELS && dirname(dirs.at(-1)!) !== dirs.at(-1)) dirs.push(dirname(dirs.at(-1)!));
  for (let level = dirs.length - 1; level >= 0; level--) {
    const dir = dirs[level];
    if (!existsSync(join(dir, WORKSPACE_MARKER))) continue;
    if (level === 0 && here !== undefined ? here.kind === "outside" : commonRoot(dir) === null) return { root: dir, members: listMembers(dir) };
  }
  return null;
}

/**
 * Which repository a path belongs to: its main checkout (even from a linked worktree), or outside any repository.
 * Throws NOT_A_REPO when git fails for any reason other than "not a git repository", so an edit gate can fail closed.
 */
export function targetOf(path: string): Target {
  const root = strictCommonRoot(nearestFolder(path));
  return root === null ? { kind: "outside" } : { kind: "repo", root, set_up: setUp(root) };
}

/** The member whose main checkout is `root` (as targetOf gives it), read from the path alone: no listing, no git. */
export function memberOf(ws: Workspace, root: string): Member | null {
  let real = root;
  try { real = realpathSync(root); } catch { /* compare as given */ }
  return isMemberRoot(ws.root, real) ? { name: basename(real), root: real, set_up: setUp(real) } : null;
}

export const notSetUpReason = (root: string): string =>
  `estack: not set up in ${root}. Agents can't change this repository from this session; setting it up is the owner's decision.`;

export const needsTaskReason = (root: string): string =>
  `estack: needs a task in ${root}. This session can't start one there; do this work in a session started in that repository.`;

/** A member by name, or by any path inside it. Throws NO_REPO when it names none, NOT_SET_UP when the member has no policy. */
export function resolveRepo(ws: Workspace, repo: string): Member {
  let member = ws.members.find((m) => m.name === repo) ?? null;
  if (!member) {
    const t = targetOf(isAbsolute(repo) ? repo : join(ws.root, repo));
    if (t.kind === "repo") member = memberOf(ws, t.root);
  }
  if (!member) {
    const names = ws.members.map((m) => m.name).join(", ") || "none";
    throw new EngineError("NO_REPO", `no repository "${repo}" in the workspace ${ws.root} (members: ${names})`);
  }
  if (!member.set_up) throw new EngineError("NOT_SET_UP", notSetUpReason(member.root));
  return member;
}

/** The workspace a folder is already inside, other than one it is the root of, or null. */
export function enclosingWorkspace(folder: string): string | null {
  const ws = findWorkspace(folder);
  return ws === null || ws.root === realpathSync(folder) ? null : ws.root;
}

/**
 * A folder up to three levels below `root` that holds a workspace marker, nearest first, or null. A marker that far down
 * is in reach of one in `root`, which as the outermost would take its workspace over. To stay cheap the scan doesn't
 * look inside git repositories, dot-folders or node_modules, and follows no symlink (a session reaching a workspace
 * through one starts from its real path).
 */
function workspaceBelow(root: string): string | null {
  let level = [root];
  for (let depth = 1; depth <= MARKER_LEVELS; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      let entries: Dirent[];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const d of entries) {
        if (!d.isDirectory() || d.name.startsWith(".") || d.name === "node_modules") continue;
        const sub = join(dir, d.name);
        if (existsSync(join(sub, ".git"))) continue;
        if (existsSync(join(sub, WORKSPACE_MARKER))) return sub;
        next.push(sub);
      }
    }
    level = next;
  }
  return null;
}

/**
 * Mark a folder as a workspace. An existing marker is left as it is. A folder inside another workspace is refused (R28),
 * and so is a new marker that would take over a workspace below it.
 */
export function initWorkspace(folder: string): { workspace: string; created: boolean; members: Member[] } {
  if (!isDir(folder)) throw new EngineError("BAD_INPUT", `no such folder: ${folder}`);
  const root = realpathSync(folder);
  if (commonRoot(root) !== null) {
    throw new EngineError("BAD_INPUT", "a workspace is a folder that isn't inside a git repository");
  }
  const outer = enclosingWorkspace(root);
  if (outer !== null) throw new EngineError("BAD_INPUT", `${root} is already inside the workspace ${outer}`);
  const marker = join(root, WORKSPACE_MARKER);
  const created = !existsSync(marker);
  if (created) {
    const inner = workspaceBelow(root);
    if (inner !== null) {
      throw new EngineError("BAD_INPUT", `${root} contains the workspace ${inner}; a marker here would take it over. Remove ${inner}'s marker first, or choose another folder`);
    }
    writeFileSync(marker, MARKER_CONTENT);
  }
  return { workspace: root, created, members: listMembers(root) };
}

/** Read rules that keep a session out of members that don't have estack. */
export function suggestedDenyRules(ws: Workspace): string[] {
  return ws.members.filter((m) => !m.set_up).map((m) => `Read(./${m.name}/**)`);
}

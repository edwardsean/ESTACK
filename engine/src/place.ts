import { realpathSync } from "node:fs";
import { activeClaims, keptWorktrees, strayWorktrees, type ActiveClaim, type KeptWorktree } from "./claims";
import type { Engine } from "./engine";
import { openEngine, openEngineAt } from "./engine";
import type { Exec } from "./exec";
import { refreshStatus } from "./outcomes";
import { listOpen, ownsTask, type TaskView } from "./tasks";
import { EngineError } from "./types";
import { GitInterrupted, findWorkspace, targetOf, type Member, type Target, type Workspace } from "./workspace";

/**
 * Where a session sits: in a repository, at the workspace folder itself (HQ), in another folder of a workspace that isn't
 * a repository (`inside`: it has no repository of its own and can't start tasks), or somewhere estack doesn't act.
 */
export type Place =
  | { kind: "repo"; root: string; set_up: boolean; workspace: Workspace | null }
  | { kind: "hq"; workspace: Workspace }
  | { kind: "inside"; workspace: Workspace }
  | { kind: "dormant" };

export function placeOf(start: string): Place {
  let t: Target;
  try {
    t = targetOf(start);
  } catch (x) {
    // A start folder git always fails in is outside any repository, as it was before workspaces. A git call that timed
    // out or was killed is passed on, so the gate fails closed rather than taking it for "not a repository".
    if (!(x instanceof EngineError) || x instanceof GitInterrupted) throw x;
    t = { kind: "outside" };
  }
  const ws = findWorkspace(start, t);
  if (t.kind === "repo") return t.set_up || ws !== null ? { kind: "repo", root: t.root, set_up: t.set_up, workspace: ws } : { kind: "dormant" };
  if (ws === null) return { kind: "dormant" };
  let real = start;
  try { real = realpathSync(start); } catch { /* compare as given */ }
  return real === ws.root ? { kind: "hq", workspace: ws } : { kind: "inside", workspace: ws };
}

/** The session's start folder: the project dir the hooks are given, else CLAUDE_PROJECT_DIR, else the event's cwd. */
export function startFolder(ev: { cwd: string }, deps: { projectDir?: string }): string {
  return deps.projectDir || process.env.CLAUDE_PROJECT_DIR || ev.cwd;
}

export type EngineDeps = { exec?: Exec; now?: () => Date };

/** Open the engine of the repository `dir` is in, run `fn`, and always close the database. */
export function withEngine<T>(dir: string, deps: EngineDeps, fn: (e: Engine) => T): T {
  return using(openEngine(dir, deps), fn);
}

/** As withEngine on a main checkout's realpath (from targetOf, or a member's root), with no git call to find it. */
export function withRoot<T>(root: string, deps: EngineDeps, fn: (e: Engine) => T): T {
  return using(openEngineAt(root, deps), fn);
}

function using<T>(e: Engine, fn: (e: Engine) => T): T {
  try {
    return fn(e);
  } finally {
    e.db.close();
  }
}

/** As withRoot on a workspace member, with the member's name leading any error, so a failure across members names it. */
export function withMember<T>(m: Member, deps: EngineDeps, fn: (e: Engine) => T): T {
  try {
    return withRoot(m.root, deps, fn);
  } catch (x) {
    const message = `${m.name}: ${x instanceof Error ? x.message : String(x)}`;
    throw x instanceof EngineError ? new EngineError(x.code, message) : new Error(message);
  }
}

export type RepoStatus =
  | { repo: string; path: string; set_up: true; tasks: (TaskView & { mine?: boolean })[]; claims: ActiveClaim[]; kept_worktrees: KeptWorktree[]; stray_worktrees: string[] }
  | { repo: string; path: string; set_up: false };

/** Every member of the workspace: the open work of those with estack, a bare mark for the rest. With a session, each task says whether it is that session's. */
export function workspaceStatus(ws: Workspace, deps: EngineDeps, session_id?: string): { workspace: string; repos: RepoStatus[] } {
  const repos = ws.members.map((m): RepoStatus => {
    if (!m.set_up) return { repo: m.name, path: m.root, set_up: false };
    return withMember(m, deps, (e) => {
      refreshStatus(e);   // merges are learned during status
      return {
        repo: m.name, path: m.root, set_up: true as const,
        tasks: listOpen(e).map((t) => (session_id === undefined ? t : { ...t, mine: ownsTask(e, session_id, t.task.id) })),
        claims: activeClaims(e), kept_worktrees: keptWorktrees(e), stray_worktrees: strayWorktrees(e),
      };
    });
  });
  return { workspace: ws.root, repos };
}

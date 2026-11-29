import type { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { openDb } from "./db";
import { realExec, type Exec } from "./exec";
import { loadPolicy, type Policy } from "./policy";
import { findRepo, repoAt, type Repo } from "./repo";

/**
 * cwd is where the engine was opened (the CLI's cwd, or the MCP server's): startTask records its worktree. `member` is
 * the workspace member's name when a call from a session with no repository of its own (HQ) opened it.
 */
export interface Engine { db: DatabaseSync; policy: Policy; repo: Repo; exec: Exec; now: () => Date; cwd: string; member?: string }

/**
 * An owner command as a refusal names it. From HQ it carries `--repo <member>` (before its first option), since the
 * owner runs it from the workspace folder; a repository session's is unchanged.
 */
export function ownerCommand(e: Engine, command: string): string {
  if (e.member === undefined) return command;
  const at = command.indexOf(" --");
  return at < 0 ? `${command} --repo ${e.member}` : `${command.slice(0, at)} --repo ${e.member}${command.slice(at)}`;
}

/** Open the state database and policy for the repo containing cwd. Throws NOT_OPTED_IN if not set up. */
export function openEngine(cwd: string, deps: { exec?: Exec; now?: () => Date } = {}): Engine {
  return openRepo(findRepo(cwd), cwd, deps);
}

/** As openEngine, for a main checkout's realpath (from targetOf, or a workspace member's root), without a git call to find it. */
export function openEngineAt(root: string, deps: { exec?: Exec; now?: () => Date } = {}): Engine {
  return openRepo(repoAt(root), root, deps);
}

function openRepo(repo: Repo, cwd: string, deps: { exec?: Exec; now?: () => Date }): Engine {
  const policy = loadPolicy(repo);
  const db = openDb(join(repo.estackDir, "state.db"));
  return { db, policy, repo, exec: deps.exec ?? realExec, now: deps.now ?? (() => new Date()), cwd };
}

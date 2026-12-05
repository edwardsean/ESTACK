import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOOK_GIT_TIMEOUT_MS } from "./tasks";
import { EngineError } from "./types";
import { GitInterrupted } from "./workspace";

export interface Repo { root: string; estackDir: string; optedIn: boolean }

/** Resolve the main checkout (even from a linked worktree) and whether it opted in. */
export function findRepo(cwd: string): Repo {
  let common: string;
  try {
    common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: HOOK_GIT_TIMEOUT_MS, killSignal: "SIGKILL",
    }).trim();
  } catch (x) {
    const e = x as NodeJS.ErrnoException & { signal?: string | null };
    if (e.code === "ETIMEDOUT" || e.signal) throw new GitInterrupted(`git failed in ${cwd}: ${e.code === "ETIMEDOUT" ? `timed out after ${HOOK_GIT_TIMEOUT_MS} ms` : `killed by ${e.signal}`}`);
    throw new EngineError("NOT_A_REPO", `not a git repository: ${cwd}`);
  }
  return repoAt(realpathSync(dirname(common)));
}

/** The Repo of a main checkout already known by its realpath (targetOf gives it, and a workspace member's root): no git runs. */
export function repoAt(root: string): Repo {
  const estackDir = join(root, ".estack");
  return { root, estackDir, optedIn: existsSync(join(estackDir, "policy.yaml")) };
}

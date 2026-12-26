import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Engine } from "./engine";
import { runBounded } from "./tasks";
import { EngineError, type Task } from "./types";

/**
 * A task's checkout at one moment: the commit it is at, the one its branch is at, and every file git lists beside that
 * commit, by itself and with its size and date. estack's own untracked files don't count. `files` is null when git gave no list.
 */
export interface Look { head: string; branch: string; files: Map<string, string> | null }

/** What changed between two looks: files, the first ten by name, and the two commits when the branch or the checkout moved. */
export interface Changed { files: number; names: string[]; from?: string; to?: string }

/** How many of the files that changed a row names. */
const NAMED = 10;

/** Look at the checkout, or null when git doesn't say where it is. Never throws for that: a check that ran for 40 minutes must not be lost over it. */
export function lookAt(e: Engine, t: Task): Look | null {
  const git = (...args: string[]): string | null => {
    try {
      const r = runBounded(e, t.cwd, "git", args);
      return r.code === 0 ? r.stdout : null;
    } catch (x) {
      if (x instanceof EngineError) return null;   // it took too long
      throw x;
    }
  };
  const at = git("rev-parse", "HEAD", `refs/heads/${t.branch}`);
  if (at === null) return null;
  const [head, branch] = at.trim().split("\n");
  // An explicit mode, so a status.showUntrackedFiles setting can't hide them, and each file by itself: `?? out/` can be 40.
  const listed = git("status", "--porcelain", "-z", "--untracked-files=all");
  if (listed === null) return { head, branch, files: null };
  const files = new Map<string, string>(), entries = listed.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const how = entries[i].slice(0, 2), file = entries[i].slice(3);
    if (/[RC]/.test(how)) i++;   // the name it had before follows
    if (file === "" || (how === "??" && file.startsWith(".estack/"))) continue;
    let now = "gone";
    try { const s = lstatSync(join(t.cwd, file)); now = `${s.size} ${s.mtimeMs}`; } catch { /* deleted */ }
    files.set(file, `${how} ${now}`);
  }
  return { head, branch, files };
}

/** Whether the checkout is exactly this commit, on the task's branch, with nothing beside it. */
export const isAt = (l: Look | null, sha: string): boolean => l !== null && l.head === sha && l.branch === sha && l.files?.size === 0;

/** What changed between two looks: undefined when nothing did, null when nobody can say. */
export function changedBetween(a: Look | null, b: Look | null): Changed | null | undefined {
  if (!a?.files || !b?.files) return null;
  const was = a.files, is = b.files, to = [b.branch, b.head].find((sha) => sha !== a.head);
  // A commit takes a file off git's list without changing it, so then only what is on the list now counts.
  const names = [...[...is.keys()].filter((f) => is.get(f) !== was.get(f)), ...(to === undefined ? [...was.keys()].filter((f) => !is.has(f)) : [])].sort();
  return names.length === 0 && to === undefined ? undefined : { files: names.length, names: names.slice(0, NAMED), ...(to === undefined ? {} : { from: a.head, to }) };
}

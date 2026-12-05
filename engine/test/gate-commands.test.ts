import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openEngine } from "../src/engine";
import { runHook } from "../src/hooks";
import { initRepo } from "../src/policy";
import { startTask } from "../src/tasks";
import { COMMANDS } from "./fixtures/gate-commands.mjs";
import { fakeExec, makeRepo } from "./helpers";

/**
 * The audit's commands, each judged as the main session's Bash call mid-task: a set-up repository on branch work, with
 * a task open there whose verify has not run, a tag v1.2.3, and a folder src.
 */
test("every audited command gets the verdict the gate should give the main session mid-task", () => {
  const dir = makeRepo();
  initRepo(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("add", "-A");
  git("commit", "-m", "estack");
  git("tag", "v1.2.3");
  git("checkout", "-q", "-b", "work");
  mkdirSync(join(dir, "src"));
  const deps = { exec: fakeExec({}), projectDir: dir };
  const e = openEngine(dir, deps);
  startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: "s" }, cwd: dir });
  e.db.close();
  const verdict = (command: string): string => {
    const r = runHook("pre-tool-use", { hook_event_name: "PreToolUse", session_id: "s", cwd: dir, tool_name: "Bash", tool_input: { command }, tool_use_id: "tu" }, deps) as any;
    return r?.hookSpecificOutput?.permissionDecision ?? "none";
  };
  for (const { c, want, label } of COMMANDS) {
    expect.soft(verdict(c), label ?? c).toBe(want);
  }
});

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runCheck } from "../src/checks";
import { openEngine, type Engine } from "../src/engine";
import type { Exec } from "../src/exec";
import { runHook } from "../src/hooks";
import { initRepo } from "../src/policy";
import { getTask, startTask, type StartResult } from "../src/tasks";
import type { Actor, Evidence } from "../src/types";
import { makeRepo } from "./helpers";

export const main: Actor = { session_id: "s1" };
export const sh = (cwd: string, command: string): string => execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
export function put(dir: string, files: Record<string, string>): void {
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
}

/** A set-up line that brings the check script into a new worktree: git doesn't know the script. */
const from = '"$(git rev-parse --path-format=absolute --git-common-dir)/../.estack/verify.sh"';
export const COPY = `mkdir -p .estack && cp ${from} .estack/`;
export const LINK = `mkdir -p .estack && ln -s ${from} .estack/verify.sh`;
export const SCRIPT = "bash .estack/verify.sh";

type Commands = { test?: string; verify?: string; worktree_setup?: string };
/** A task in its own worktree, with what a session does to it. */
export interface Work {
  id: number; cwd: string; branch: string; start: StartResult;
  test(timeout_ms?: number): ReturnType<typeof runCheck>; verify(timeout_ms?: number): ReturnType<typeof runCheck>;
  /** The steps before `test` are done, or with `verify`, the ones before that. */ ready(step?: "test" | "verify"): Work;
  commit(files?: Record<string, string>, message?: string): string; head(): string;
  /** The rows of its checks, oldest first. */ rows(step?: string): Evidence[];
  push(command?: string, id?: string): { decision?: string; reason: string };
  /** The call ran, as Claude Code says it afterwards. */ ran(command?: string, id?: string): void;
}

/** A repository as an owner sets it up: `.estack/` is kept out of git by .git/info/exclude, and `asks` keeps git_push under `ask`. */
export function checkRepo(commands: Commands, o: { asks?: boolean; script?: string; exec?: Exec } = {}): { dir: string; e: Engine; work(input?: { type?: string; parent?: number; title?: string }): Work } {
  const dir = makeRepo();
  initRepo(dir);
  const policy = join(dir, ".estack", "policy.yaml"), lines = Object.entries(commands).map(([k, v]) => `  ${k}: ${JSON.stringify(v)}`).join("\n");
  let text = readFileSync(policy, "utf8").replace(/^commands:[\s\S]*?(?=^claims:)/m, `commands:\n${lines}\n`);
  if (o.asks) text = text.replace("ask:   [merge,", "ask:   [git_push, merge,").replace("auto_when_verified: [git_push]", "auto_when_verified: []");
  writeFileSync(policy, text);
  appendFileSync(join(dir, ".git", "info", "exclude"), ".estack/\n");
  if (o.script !== undefined) put(dir, { ".estack/verify.sh": o.script });
  put(dir, { "a.ts": "1\n" });
  sh(dir, "git add -A && git commit -qm first");
  const e = openEngine(dir, o.exec ? { exec: o.exec } : {});
  const work = (input: { type?: string; parent?: number; title?: string } = {}): Work => {
    const start = startTask(e, { title: input.title ?? "t", type: input.type ?? "quick", goal: "g", done_check: "d", actor: main, cwd: dir, ...(input.parent !== undefined ? { parent_task_id: input.parent } : {}), worktree: true });
    const { id, cwd, branch } = start.task, run = (step: string, timeout_ms?: number) => runCheck(e, { task_id: id, step, actor: main, timeout_ms });
    const call = (hook_event_name: string, command: string, tool_use_id: string) => ({ session_id: main.session_id, cwd, hook_event_name, tool_name: "Bash", tool_input: { command }, tool_use_id });
    const w: Work = {
      id, cwd, branch, start, test: (ms) => run("test", ms), verify: (ms) => run("verify", ms),
      ready: (step = "test") => { e.db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND ordinal < (SELECT ordinal FROM steps WHERE task_id = ? AND name = ?)").run(id, id, step); return w; },
      commit: (files = {}, message = "work") => { put(cwd, files); sh(cwd, `git add -A && git commit -q --allow-empty -m ${JSON.stringify(message)}`); return w.head(); },
      head: () => sh(cwd, "git rev-parse HEAD"),
      rows: (step) => getTask(e, id).evidence.filter((x) => x.kind === "command" && (step === undefined || x.step === step)),
      push: (command = `git push -u origin ${branch}`, tool = "push-1") => {
        const out = runHook("pre-tool-use", call("PreToolUse", command, tool), { projectDir: dir }) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } } | null;
        return { decision: out?.hookSpecificOutput.permissionDecision, reason: out?.hookSpecificOutput.permissionDecisionReason ?? "" };
      },
      ran: (command = `git push -u origin ${branch}`, tool = "push-1") => { runHook("post-tool-use", call("PostToolUse", command, tool), { projectDir: dir }); },
    };
    return w;
  };
  return { dir, e, work };
}

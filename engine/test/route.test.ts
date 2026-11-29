import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { openEngine } from "../src/engine";
import { runHook, type HookEvent } from "../src/hooks";
import { initRepo } from "../src/policy";
import { startTask } from "../src/tasks";
import { initWorkspace, needsTaskReason, notSetUpReason } from "../src/workspace";
import { fakeExec, makeRepo, tempDir, writeFakeGraph } from "./helpers";

const S = "sess-route";
const deps = { exec: fakeExec({}) };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

function member(ws: string, name: string, setUp: boolean): string {
  const dir = join(ws, name);
  mkdirSync(dir);
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "T");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "commit", "--allow-empty", "-m", "init");
  if (setUp) {
    initRepo(dir);
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "estack");
  }
  return dir;
}

/** A workspace folder with set-up members a and b, member c without estack, and the marker unless `marker` is false. */
function workspace(marker = true): { ws: string; a: string; b: string; c: string } {
  const ws = tempDir("estack-ws-");
  const a = member(ws, "a", true);
  const b = member(ws, "b", true);
  const c = member(ws, "c", false);
  if (marker) initWorkspace(ws);
  return { ws, a, b, c };
}

/** A hook call from a session started in `start`; the event's cwd is the start folder unless given. */
const hook = (name: string, start: string, o: Partial<HookEvent> = {}) =>
  runHook(name, { hook_event_name: "PreToolUse", session_id: S, cwd: start, ...o }, { ...deps, projectDir: start }) as any;
const edit = (start: string, file: string, o: Partial<HookEvent> = {}) =>
  hook("pre-tool-use", start, { tool_name: "Edit", tool_input: { file_path: file }, ...o });
const write = (start: string, file: string) => hook("pre-tool-use", start, { tool_name: "Write", tool_input: { file_path: file } });
const read = (start: string, file: string, o: Partial<HookEvent> = {}) =>
  hook("pre-tool-use", start, { tool_name: "Read", tool_input: { file_path: file }, ...o });
const grep = (start: string, path: string | undefined, o: Partial<HookEvent> = {}) =>
  hook("pre-tool-use", start, { tool_name: "Grep", tool_input: { pattern: "x", ...(path ? { path } : {}) }, ...o });
const decision = (r: any) => r?.hookSpecificOutput?.permissionDecision;
const reason = (r: any) => r?.hookSpecificOutput?.permissionDecisionReason as string;

/** Today's no-task denial, which a session gets in its own repository. */
const noTask = (worktree: string, rel: string) =>
  `No open estack task for this session in ${worktree}. Start one with the start_task tool (title, type, goal, done_check) before editing ${rel}.`;

function task(dir: string, o: { session?: string; goal?: string; worktree?: boolean } = {}) {
  const e = openEngine(dir, deps);
  try {
    return startTask(e, {
      title: "t", type: "feature", goal: o.goal ?? "g", done_check: "d", actor: { session_id: o.session ?? S }, cwd: dir, worktree: o.worktree,
    }).task;
  } finally { e.db.close(); }
}

const HOOKS = ["pre-tool-use", "post-tool-use", "session-start", "user-prompt-submit", "pre-compact", "stop", "subagent-stop"];

/**
 * Run `fn` with a `git` on PATH that dies by SIGKILL, as a git call that hits its timeout does, whenever it looks up the
 * common dir from inside `dir`. Every other git call goes to the real git.
 */
function withKilledGit<T>(dir: string, fn: () => T): T {
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = tempDir("estack-bin-");
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh",
    `case "$*" in *--git-common-dir*) case "$(pwd -P)/" in "${dir}"/*) kill -KILL $$ ;; esac ;; esac`,
    `exec "${real}" "$@"`,
  ].join("\n") + "\n", { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try { return fn(); } finally { process.env.PATH = saved; }
}

describe("file tools follow the repository they touch", () => {
  test("an HQ edit in a set-up member with no task is denied by that member's rules", () => {
    const { ws, a, b } = workspace();
    // a protects infra/; b doesn't.
    const p = join(a, ".estack", "policy.yaml");
    writeFileSync(p, readFileSync(p, "utf8").replace(/^protected_paths: \[/m, 'protected_paths: ["infra/**", '));
    const r = edit(ws, join(a, "src/x.ts"));
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toBe(`${noTask(a, "src/x.ts")} Pass repo "a" to start_task.`);
    expect(reason(edit(ws, "a/src/x.ts"))).toBe(`${noTask(a, "src/x.ts")} Pass repo "a" to start_task.`);
    expect(reason(edit(ws, join(a, "infra/main.tf")))).toBe("infra/main.tf is protected by .estack/policy.yaml");
    expect(reason(edit(ws, join(b, "infra/main.tf")))).toBe(`${noTask(b, "infra/main.tf")} Pass repo "b" to start_task.`);
    expect(edit(ws, join(a, "README.md"))).toBeNull();
    task(a);
    expect(edit(ws, join(a, "src/x.ts"))).toBeNull();
    expect(decision(edit(ws, join(b, "src/x.ts")))).toBe("deny");
  });

  test("an edit in a member without estack is denied with the not-set-up prefix, and a Read there passes", () => {
    const { ws, c } = workspace();
    writeFileSync(join(c, "x.ts"), "private\n");
    const r = edit(ws, join(c, "x.ts"));
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toBe(notSetUpReason(c));
    expect(reason(r).startsWith(`estack: not set up in ${c}`)).toBe(true);
    expect(read(ws, join(c, "x.ts"))).toBeNull();
    expect(grep(ws, c)).toBeNull();
    expect(existsSync(join(c, ".estack"))).toBe(false);
  });

  test("a session started in A editing B gets the needs-a-task prefix, with or without the marker", () => {
    for (const marker of [true, false]) {
      const { a, b } = workspace(marker);
      task(a);
      const r = edit(a, join(b, "src/x.ts"));
      expect(decision(r), `marker: ${marker}`).toBe("deny");
      expect(reason(r)).toBe(needsTaskReason(b));
      expect(reason(r).startsWith(`estack: needs a task in ${b}`)).toBe(true);
      // B's own rules still decide: its exempt and protected paths.
      expect(edit(a, join(b, "README.md"))).toBeNull();
      expect(reason(edit(a, join(b, ".estack/policy.yaml")))).toBe(".estack/policy.yaml is protected by .estack/policy.yaml");
      expect(edit(a, join(a, "src/x.ts"))).toBeNull();
    }
    const { a } = workspace();
    expect(reason(edit(a, join(a, "src/x.ts")))).toBe(noTask(a, "src/x.ts"));
  });

  test("a session started in A editing C passes without the marker and is denied with it", () => {
    const marked = workspace();
    expect(reason(edit(marked.a, join(marked.c, "x.ts")))).toBe(notSetUpReason(marked.c));
    const unmarked = workspace(false);
    expect(edit(unmarked.a, join(unmarked.c, "x.ts"))).toBeNull();
  });

  test("a session started in C (no estack) editing its own files passes", () => {
    const { a, c } = workspace();
    expect(edit(c, join(c, "x.ts"))).toBeNull();
    expect(edit(c, "deep/x.ts")).toBeNull();
    // From C, a set-up member's rules still hold in that member.
    expect(reason(edit(c, join(a, "src/x.ts")))).toBe(needsTaskReason(a));
    expect(existsSync(join(c, ".estack"))).toBe(false);
  });

  test("a Write creating a new folder in a member is routed to that member", () => {
    const { ws, a, b, c } = workspace();
    expect(reason(write(ws, join(a, "new/deep/x.ts")))).toBe(`${noTask(a, "new/deep/x.ts")} Pass repo "a" to start_task.`);
    expect(reason(write(b, join(a, "new/deep/x.ts")))).toBe(needsTaskReason(a));
    expect(reason(write(ws, join(c, "new/deep/x.ts")))).toBe(notSetUpReason(c));
    expect(existsSync(join(a, "new"))).toBe(false);
  });

  test("a file outside every repository passes; a repository outside the workspace passes", () => {
    const { ws, a } = workspace();
    const notes = tempDir("estack-notes-");
    const loose = realpathSync(makeRepo());
    for (const start of [ws, a]) {
      expect(edit(start, join(ws, "plan.txt")), start).toBeNull();
      expect(write(start, join(ws, "notes/today.txt"))).toBeNull();
      expect(edit(start, join(notes, "x.ts"))).toBeNull();
      expect(edit(start, join(loose, "src/x.ts"))).toBeNull();
    }
  });

  test("a set-up repository outside the workspace keeps its rules, and neither HQ nor a member's session can start its task", () => {
    const { ws, a } = workspace();
    const loose = realpathSync(makeRepo());
    initRepo(loose);
    for (const start of [ws, a]) {
      expect(reason(edit(start, join(loose, "src/x.ts"))), start).toBe(needsTaskReason(loose));
      expect(edit(start, join(loose, "README.md"))).toBeNull();
    }
  });

  test("an edit whose git call fails with something other than 'not a git repository' is denied; a Read there passes", () => {
    const { ws, a, b } = workspace();
    // A broken config makes git exit 128 with "bad config line" in b.
    writeFileSync(join(b, ".git", "config"), readFileSync(join(b, ".git", "config"), "utf8") + "[core\nbroken");
    for (const start of [a, ws]) {
      const r = edit(start, join(b, "src/x.ts"));
      expect(decision(r), start).toBe("deny");
      expect(reason(r)).toMatch(/^estack: .*bad config/);
      expect(reason(r)).not.toContain("\n");
      expect(read(start, join(b, "src/x.ts"))).toBeNull();
    }
  });

  test("the held-file denial in B is unchanged when the edit comes from HQ", () => {
    const { ws, b } = workspace();
    const holder = task(b, { session: "other", goal: "hold it", worktree: true });
    const mine = task(b, { worktree: true });
    expect(edit(b, join(holder.cwd, "src/a.ts"), { session_id: "other" })).toBeNull();
    const held = `src/a.ts is held by task #${holder.id} (goal: hold it); report to your CTO, which can check it with claim_status and allow it with allow_edit.`;
    expect(reason(edit(b, join(mine.cwd, "src/a.ts")))).toBe(held);
    expect(reason(edit(ws, join(mine.cwd, "src/a.ts")))).toBe(held);
  });
});

describe("reads follow the repository they touch", () => {
  test("a Read or Grep in a set-up member meets that member's map-first rule, from HQ or another member", () => {
    const { ws, a, b } = workspace();
    const p = join(a, ".estack", "policy.yaml");
    writeFileSync(p, readFileSync(p, "utf8").replace("enabled: false", "enabled: true"));
    mkdirSync(join(a, "src"));
    writeFileSync(join(a, "src/a.ts"), "export function alpha() {}\n");
    git(a, "add", "-A");
    git(a, "commit", "-m", "code");
    const id = task(a).id;
    writeFakeGraph(a, [{ id: "a", label: "a.ts", source_file: "src/a.ts", source_location: "L1" }], []);
    const file = join(a, "src/a.ts");
    for (const [start, agent] of [[ws, "w1"], [b, "w2"]]) {
      const r = read(start, file, { agent_id: agent });
      expect(decision(r), start).toBe("deny");
      expect(reason(r)).toContain(`task #${id}`);
      expect(read(start, file, { agent_id: agent })).toBeNull();
    }
    expect(decision(grep(ws, a, { agent_id: "w3" }))).toBe("deny");
    expect(grep(ws, undefined, { agent_id: "w4" })).toBeNull();
  });
});

describe("the session's place", () => {
  test("a session in a folder the owner never marked is dormant: every hook returns null", () => {
    const { ws, a } = workspace(false);
    for (const n of HOOKS) {
      expect(hook(n, ws, { tool_name: "Edit", tool_input: { file_path: join(a, "src/x.ts") } }), n).toBeNull();
    }
  });

  test("a session started in an unmarked folder keeps the rules of the set-up repository its cwd is in", () => {
    const start = tempDir("estack-start-");
    const repo = join(start, "r");
    mkdirSync(repo);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "T");
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "commit", "--allow-empty", "-m", "init");
    initRepo(repo);
    mkdirSync(join(repo, "src"));
    const cwd = join(repo, "src");
    const r = hook("pre-tool-use", start, { cwd, tool_name: "Edit", tool_input: { file_path: "x.ts" } });
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toBe(noTask(repo, "src/x.ts"));
    expect(hook("session-start", start, { cwd, hook_event_name: "SessionStart", source: "startup" })
      .hookSpecificOutput.additionalContext).toContain("estack: this repository is opted in");
    // A cwd in a repository without estack leaves the session dormant.
    const bare = realpathSync(makeRepo());
    expect(hook("pre-tool-use", start, { cwd: bare, tool_name: "Edit", tool_input: { file_path: "x.ts" } })).toBeNull();
  });

  test("a git call killed or timed out on the start folder fails the gate closed; a Read and the other hooks pass", () => {
    const { a } = workspace(false);
    withKilledGit(a, () => {
      const r = edit(a, join(a, "src/x.ts"));
      expect(decision(r)).toBe("deny");
      expect(reason(r)).toBe(`estack: git failed in ${a}: killed by SIGKILL`);
      expect(read(a, join(a, "src/x.ts"))).toBeNull();
      expect(hook("session-start", a, { hook_event_name: "SessionStart", source: "startup" })).toBeNull();
    });
    // Outside the shim, the same session is a repository session again.
    expect(reason(edit(a, join(a, "src/x.ts")))).toBe(noTask(a, "src/x.ts"));
  });

  test("an HQ session's estack tool calls are stamped as a repository session's are", () => {
    const { ws } = workspace();
    const r = hook("pre-tool-use", ws, {
      tool_name: "mcp__plugin_estack_estack__start_task", agent_id: "W", tool_input: { title: "x", cwd: "/elsewhere", actor: { session_id: "fake" } },
    });
    expect(decision(r)).toBe("allow");
    expect(r.hookSpecificOutput.updatedInput).toEqual({ title: "x", cwd: ws, actor: { session_id: S, agent_id: "W" } });
    const s = hook("pre-tool-use", ws, { tool_name: "mcp__plugin_estack_estack__status", tool_input: {} });
    expect(s.hookSpecificOutput.updatedInput).toEqual({ actor: { session_id: S } });
  });

  test("an HQ session's Bash and other hooks return nothing until they learn HQ", () => {
    const { ws } = workspace();
    expect(hook("pre-tool-use", ws, { tool_name: "Bash", tool_input: { command: "git push" }, tool_use_id: "t1" })).toBeNull();
    for (const n of HOOKS.filter((h) => h !== "pre-tool-use")) expect(hook(n, ws, { tool_name: "Bash", tool_use_id: "t1" }), n).toBeNull();
  });
});

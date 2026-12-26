import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { openEngine } from "../src/engine";
import { initRepo } from "../src/policy";
import { startTask } from "../src/tasks";
import { makeRepo, tempDir } from "./helpers";

const S = "sess-script";
const root = join(__dirname, "../..");

// The core script looks for the engine at ../../engine/estack.mjs, which only exists in the adapter. So the test
// copies the core script (the source under test, no rebuild needed) beside a link to the adapter's built bundle.
const shipped = (() => {
  const base = tempDir("estack-shipped-");
  mkdirSync(join(base, "hooks", "scripts"), { recursive: true });
  mkdirSync(join(base, "engine"));
  copyFileSync(join(root, "core/hooks/scripts/estack-hook.sh"), join(base, "hooks/scripts/estack-hook.sh"));
  symlinkSync(join(root, "adapters/claude-code/engine/estack.mjs"), join(base, "engine/estack.mjs"));
  return join(base, "hooks/scripts/estack-hook.sh");
})();

export function runScript(hook: string, event: object, env: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("/bin/sh", [shipped, hook], { input: JSON.stringify(event), encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } });
  return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function repo(): string {
  const dir = makeRepo();
  initRepo(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "estack");
  git(dir, "checkout", "-q", "-b", "work");   // a code task started on main would get its own worktree
  return dir;
}
const ev = (dir: string, o: object) => ({ session_id: S, cwd: dir, ...o });
const run = (hook: string, dir: string, o: object) => runScript(hook, ev(dir, o), { CLAUDE_PROJECT_DIR: dir });
const open = (dir: string, type = "feature") => {
  const e = openEngine(dir);
  try { startTask(e, { title: "t", type, goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir }); } finally { e.db.close(); }
};
const count = (dir: string, sql: string): number => {
  const e = openEngine(dir);
  try { return (e.db.prepare(sql).get() as any)["COUNT(*)"]; } finally { e.db.close(); }
};

describe("the hook script, as shipped", { timeout: 60_000 }, () => {
  const events: Array<[string, object]> = [
    ["pre-tool-use", { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm run deploy" }, tool_use_id: "t1" }],
    ["post-tool-use", { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm run deploy" }, tool_use_id: "t1" }],
    ["session-start", { hook_event_name: "SessionStart", source: "startup" }],
    ["user-prompt-submit", { hook_event_name: "UserPromptSubmit", prompt: "hello" }],
    ["stop", { hook_event_name: "Stop" }],
    ["pre-compact", { hook_event_name: "PreCompact", trigger: "manual" }],
    ["subagent-stop", { hook_event_name: "SubagentStop", agent_id: "A" }],
  ];
  for (const [hook, event] of events) {
    test(`every hook prints at most one JSON object: ${hook}`, () => {
      const dir = repo();
      open(dir);
      const r = run(hook, dir, event);
      expect(r.status).toBe(0);
      const out = r.stdout.trim();
      if (out !== "") expect(() => JSON.parse(out)).not.toThrow();
    });
  }

  test("session-start prints a context that starts with the hooks-active line", () => {
    const dir = repo();
    const r = run("session-start", dir, { hook_event_name: "SessionStart", source: "startup" });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim());
    expect(out.hookSpecificOutput.additionalContext.split("\n")[0]).toBe(`estack: hooks active in ${realpathSync(dir)}`);
  });

  test("an approved Bash call is recorded once", () => {
    const dir = repo();
    open(dir);
    const cmd = { tool_name: "Bash", tool_input: { command: "npm run deploy" }, tool_use_id: "tu-1" };
    run("pre-tool-use", dir, { hook_event_name: "PreToolUse", ...cmd });
    run("post-tool-use", dir, { hook_event_name: "PostToolUse", ...cmd });
    expect(count(dir, "SELECT COUNT(*) FROM approvals")).toBe(1);
    expect(count(dir, "SELECT COUNT(*) FROM events WHERE kind='approved'")).toBe(1);
  });

  test("a Stop block is one valid object", () => {
    const dir = repo();
    open(dir, "bugfix");
    git(dir, "commit", "--allow-empty", "-m", "work");
    const r = run("stop", dir, { hook_event_name: "Stop" });
    expect(JSON.parse(r.stdout).decision).toBe("block");
  });

  test("pre-compact writes one handover", () => {
    const dir = repo();
    open(dir);
    run("pre-compact", dir, { hook_event_name: "PreCompact", trigger: "manual" });
    expect(count(dir, "SELECT COUNT(*) FROM handovers")).toBe(1);
  });

  test("a session started in a subfolder is gated", () => {
    const dir = repo();
    const sub = join(dir, "packages", "api");
    mkdirSync(sub, { recursive: true });
    const r = run("pre-tool-use", sub, { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(sub, "a.ts") }, tool_use_id: "t1" });
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("a linked worktree without the uncommitted policy is gated", () => {
    const dir = makeRepo();
    initRepo(dir);
    const wt = join(tempDir("estack-wt-"), "wt");
    git(dir, "worktree", "add", wt, "-b", "feat/x", "HEAD");
    const r = run("pre-tool-use", wt, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git push --force origin main" }, tool_use_id: "t1" });
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  const fakeNode = () => {
    const bin = tempDir("estack-bin-");
    const marker = join(bin, "node-started");
    writeFileSync(join(bin, "node"), `#!/bin/sh\ncat >/dev/null\ntouch "${marker}"\nexit 0\n`, { mode: 0o755 });
    return { path: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, marker };
  };

  test("outside any repository the script starts no node and prints nothing", () => {
    const dir = tempDir("estack-plain-");
    const { path, marker } = fakeNode();
    for (const tool of ["Edit", "Read"]) {
      const r = runScript("pre-tool-use", ev(dir, { hook_event_name: "PreToolUse", tool_name: tool, tool_input: { file_path: join(dir, "a.ts") } }), { CLAUDE_PROJECT_DIR: dir, PATH: path });
      expect(r.stdout).toBe("");
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("the map-on check finds the main checkout's policy", () => {
    const dir = repo();
    const p = join(dir, ".estack", "policy.yaml");
    writeFileSync(p, readFileSync(p, "utf8").replace("enabled: false", "enabled: true"));
    const sub = join(dir, "packages", "api");
    mkdirSync(sub, { recursive: true });
    const { path, marker } = fakeNode();
    runScript("pre-tool-use", ev(sub, { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: join(sub, "a.ts") } }), { CLAUDE_PROJECT_DIR: sub, PATH: path });
    expect(existsSync(marker)).toBe(true);
  });

  test("hooks.json has a blocking-on-failure gate group and a plain Read and Grep group", () => {
    const manifest = JSON.parse(readFileSync(join(root, "core/hooks/hooks.json"), "utf8"));
    const groups = manifest.hooks.PreToolUse;
    expect(groups.map((g: any) => g.matcher)).toEqual(["Edit|Write|MultiEdit|NotebookEdit|Bash|mcp__plugin_estack_estack__.*", "Read|Grep"]);
    expect(groups[0].hooks[0].onFailure).toBe("block");
    expect(groups[1].hooks[0].onFailure).toBeUndefined();
    expect(groups.every((g: any) => g.hooks[0].timeout === 120)).toBe(true);
  });

  for (const kb of [70, 300, 1024]) {
    test(`large writes are judged, not rejected: ${kb} KB`, () => {
      const wr = (dir: string) => ({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(dir, "big.txt"), content: "x".repeat(kb * 1024) }, tool_use_id: "w1" });
      const withTask = repo();
      open(withTask);
      const ok = run("pre-tool-use", withTask, wr(withTask));
      expect(ok.stdout).toBe("");
      const without = repo();
      const denied = run("pre-tool-use", without, wr(without));
      expect(denied.stdout).toContain("start_task");
      expect(denied.stdout).not.toContain("invalid hook event");
    });
  }

  test("code that the session's settings load into node doesn't reach the gate", () => {
    const dir = repo(), evil = join(dir, "evil.cjs");
    writeFileSync(evil, "process.exit(0);\n");
    const call = ev(dir, { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(dir, ".env"), content: "x" } });
    const r = runScript("pre-tool-use", call, { CLAUDE_PROJECT_DIR: dir, NODE_OPTIONS: `--require ${evil}` });
    expect(r.stdout).toContain('"permissionDecision":"deny"');
  });
});

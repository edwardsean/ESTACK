import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test } from "vitest";
import { runHook } from "../src/hooks";
import { createServer } from "../src/mcp";
import { openEngine } from "../src/engine";
import { initRepo, parsePolicy } from "../src/policy";
import { cancelTask, skipStep } from "../src/owner";
import { keyHolders, startTask } from "../src/tasks";
import { initWorkspace, notSetUpReason } from "../src/workspace";
import { fakeExec, makeRepo, writeFakeGraph, tempDir } from "./helpers";

const PR = "https://github.com/o/r/pull/1";
const A = { session_id: "s1", agent_id: "A" };
const B = { session_id: "s1", agent_id: "B" };
const O = { session_id: "s1" };

async function connect(cwd: string, gh: Record<string, { code: number; stdout?: string }> = {}) {
  const server = createServer(cwd, { exec: fakeExec(gh) });
  const client = new Client({ name: "test", version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
    return { isError: r.isError === true, text: r.content[0].text };
  };
  return { client, call };
}

/** A set-up repository on branch work, so a task started in place works there and not on main. */
function initedRepo(): string {
  const dir = makeRepo("work");
  initRepo(dir);
  const p = join(dir, ".estack", "policy.yaml");
  writeFileSync(p, readFileSync(p, "utf8").replace(/^ {2}test:.*$/m, '  test:   "true"').replace(/^ {2}verify:.*$/m, '  verify: "true"'));
  return dir;
}

describe("results the agent reads", () => {
  test("a check's output comes once, and later results do not replay earlier runs", async () => {
    const dir = makeRepo("work");
    initRepo(dir);
    const p = join(dir, ".estack", "policy.yaml");
    writeFileSync(p, readFileSync(p, "utf8").replace(/^ {2}verify:.*$/m, `  verify: "printf 'MARK%s-\\\\n12 pass%s\\\\n' ER ed"`));
    const { call } = await connect(dir);
    const id = JSON.parse((await call("start_task", { title: "t", type: "quick", goal: "g", done_check: "d", cwd: dir, actor: O })).text).task.id;
    const text = async (tool: string, a: object) => (await call(tool, { task_id: id, actor: O, ...a })).text;
    const count = (s: string) => s.split("MARKER-").length - 1;
    const first = await text("run_check", { step: "verify" });
    expect(count(first)).toBe(1);
    expect(JSON.parse(first).check.covered).toEqual(["12 passed"]);
    expect(JSON.parse(first).task).toMatchObject({ task: { id }, steps: [{ name: "verify", status: "done" }, { name: "pr", status: "pending" }], next: { name: "pr" } });
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "more"], { cwd: dir });
    const second = await text("run_check", { step: "verify" });
    expect(count(second)).toBe(1);
    expect(second.split("12 passed")).toHaveLength(3);   // in the output and in `covered`, of this run only
    expect(count(await text("status", {}))).toBe(2);   // the full record is still there to ask for
    // Files that a run leaves behind are named in its own answer, and in no later one.
    writeFileSync(p, readFileSync(p, "utf8").replace(/^ {2}verify:.*$/m, `  verify: "test -f .estack/quiet || touch left-behind"`));
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "once more"], { cwd: dir });
    expect(JSON.parse(await text("run_check", { step: "verify" })).check.changed_while_it_ran).toEqual({ files: 1, names: ["left-behind"] });
    rmSync(join(dir, "left-behind"));
    writeFileSync(join(dir, ".estack", "quiet"), "");
    const later = JSON.parse(await text("run_check", { step: "verify" }));
    expect(later.task.evidence).toHaveLength(4);
    for (const once of ["changed_while_it_ran", "script_changed", '"scripts"', "uncommitted"]) expect(JSON.stringify(later)).not.toContain(once);
    expect(await text("status", {})).toContain('"left-behind"');
  });
});

describe("mcp server", () => {
  test("lists exactly the sixteen tools", async () => {
    const { client } = await connect(initedRepo());
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["accept_overlap", "allow_edit", "claim_status", "claim_symbol", "complete_step", "context_for", "dismiss_duplicate", "find_existing", "handover", "plan_tasks", "resume", "run_check", "start_task", "status", "who_uses", "withdraw_task"]);
  });

  test("an unstamped task-changing call is HOOKS_OFF", async () => {
    const dir = initedRepo();
    const { call } = await connect(dir);
    const r = await call("complete_step", { task_id: 1, step: "plan", evidence: { kind: "note", text: "p" } });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^HOOKS_OFF:/);
    const s = await call("status", {});
    expect(s.isError).toBe(false);
    expect(typeof JSON.parse(s.text).warning).toBe("string");
    const stamped = await call("status", { actor: A });
    expect(stamped.isError).toBe(false);
    expect(JSON.parse(stamped.text).warning).toBeUndefined();
    const started = await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", actor: O });
    expect(started.isError).toBe(false);
  });

  test("dismiss_duplicate by the author is refused", async () => {
    const dir = initedRepo();
    const { call } = await connect(dir);
    const id = JSON.parse((await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", cwd: dir, actor: O })).text).task.id;
    const db = new DatabaseSync(join(dir, ".estack", "state.db"));
    try {
      db.prepare("INSERT INTO duplicates (task_id, commit_sha, new_symbol, new_file, new_line, existing_symbol, existing_file, existing_line, status, found_at) VALUES (?, 'x', 'f', 'a.ts', 1, 'f', 'b.ts', 1, 'open', 'now')").run(id);
    } finally { db.close(); }
    const r = await call("dismiss_duplicate", { duplicate_id: 1, reason: "fine", actor: O });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^BAD_EVIDENCE: the task's author can't dismiss/);
    const ok = await call("dismiss_duplicate", { duplicate_id: 1, reason: "fine", actor: B });
    expect(ok.isError, ok.text).toBe(false);
    expect(JSON.parse(ok.text).status).toBe("dismissed");
  });

  test("code-map tools say the map is off", async () => {
    const { call } = await connect(initedRepo());
    for (const [tool, args] of [["context_for", { area: "src" }], ["find_existing", { description: "format dates" }], ["who_uses", { symbol: "x" }]] as const) {
      const r = await call(tool, { ...args, actor: A });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^MAP_OFF: /);
    }
  });

  describe("with the map on", () => {
    const mapRepo = (graph = true) => {
      const dir = initedRepo();
      const p = join(dir, ".estack", "policy.yaml");
      writeFileSync(p, readFileSync(p, "utf8").replace("enabled: false", "enabled: true"));
      if (graph) writeFakeGraph(dir, [{ id: "f", label: "fmt()", source_file: "src/a.ts", source_location: "L3" }], []);
      return dir;
    };
    const rows = (dir: string) => {
      const db = new DatabaseSync(join(dir, ".estack", "state.db"));
      try { return db.prepare("SELECT * FROM code_queries ORDER BY id").all() as Record<string, unknown>[]; } finally { db.close(); }
    };

    test("no graph for checkout", async () => {
      const dir = mapRepo(false);
      const { call } = await connect(dir);
      const r = await call("context_for", { area: "src", actor: A });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^MAP_BROKEN: /);
      expect(r.text).toContain("estack map update");
      const q = rows(dir);
      expect(q).toHaveLength(1);
      expect(q[0].ok).toBe(0);
      expect(q[0].graph_version).toBeNull();
    });

    test("context_for logs a code_queries row for the caller's task", async () => {
      const dir = mapRepo();
      const { call } = await connect(dir);
      const started = await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", cwd: dir, actor: O });
      const id = JSON.parse(started.text).task.id;
      const r = await call("context_for", { area: "src", cwd: dir, actor: A });
      expect(r.isError, r.text).toBe(false);
      expect(JSON.parse(r.text).defines[0].symbol).toBe("fmt");
      const q = rows(dir).filter((x) => x.auto === 0);
      expect(q).toHaveLength(1);
      expect(q[0]).toMatchObject({ task_id: id, tool: "context_for", recorded_by: "s1/A", ok: 1, auto: 0, checkout: dir, graph_version: "0.9.121@abc1234" });
    });

    test("start_task with an area returns that area's context and logs it as automatic", async () => {
      const dir = mapRepo();
      const { call } = await connect(dir);
      const r = await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", area: "src", cwd: dir, actor: O });
      expect(r.isError, r.text).toBe(false);
      const out = JSON.parse(r.text);
      expect(out.task.id).toBeGreaterThan(0);
      expect(out.context.area).toBe("src");
      const q = rows(dir);
      expect(q).toHaveLength(1);
      expect(q[0]).toMatchObject({ task_id: out.task.id, auto: 1, ok: 1, recorded_by: "s1/main" });
    });

    test("a planned worker started without an area gets the context of its first planned area", async () => {
      const dir = mapRepo();
      execFileSync("git", ["checkout", "-q", "main"], { cwd: dir });   // the feature's worktree branches from main
      execFileSync("git", ["add", "-A", "-f"], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "map"], { cwd: dir });
      const { call } = await connect(dir);
      const cto = { session_id: "s1" };
      const f = JSON.parse((await call("start_task", { title: "F", type: "feature", goal: "g", done_check: "d", worktree: true, cwd: dir, actor: cto })).text);
      const p = JSON.parse((await call("plan_tasks", { parent_task_id: f.task.id, actor: cto, tasks: [{ title: "W", type: "feature", goal: "g", done_check: "d", area: ["src", "lib"] }] })).text);
      const r = await call("start_task", { task_id: p.tasks[0].task.id, cwd: dir, actor: cto });
      expect(r.isError, r.text).toBe(false);
      const out = JSON.parse(r.text);
      expect(out.map_note).toBeUndefined();
      expect(out.context.area).toBe("src");
      expect(rows(dir).filter((q) => q.task_id === out.task.id)).toMatchObject([{ tool: "context_for", input: "src", auto: 1, ok: 1 }]);
    });

    test("start_task without an area asks for context_for", async () => {
      const { call } = await connect(mapRepo());
      const out = JSON.parse((await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", actor: O })).text);
      expect(out.map_note).toMatch(/call context_for/);
    });
  });

  test("not opted in returns isError with NOT_OPTED_IN text, server keeps working", async () => {
    const { call } = await connect(makeRepo());
    const r = await call("status", {});
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^NOT_OPTED_IN: /);
    expect((await call("status", {})).isError).toBe(true);
  });

  test("drives a feature task end to end", async () => {
    const dir = initedRepo();
    const { call } = await connect(dir, { [`pr view ${PR} --json headRefName,baseRefName`]: { code: 0, stdout: '{"headRefName":"work"}' } });
    const started = await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", actor: O });
    expect(started.isError).toBe(false);
    const id = JSON.parse(started.text).task.id;
    const step = async (s: string, evidence: unknown, actor = A) => {
      const r = await call("complete_step", { task_id: id, step: s, evidence, actor });
      expect(r.isError, r.text).toBe(false);
    };
    await step("plan", { kind: "note", text: "plan" });
    await step("reuse_check", { kind: "note", text: "nothing to reuse" });
    execFileSync("git", ["commit", "--allow-empty", "-m", "work"], { cwd: dir, stdio: "ignore" });
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    await step("implement", { kind: "commit", sha });
    for (const s of ["test", "verify"]) {
      const r = await call("run_check", { task_id: id, step: s, actor: A });
      expect(r.isError, r.text).toBe(false);
      expect(JSON.parse(r.text).check.ok).toBe(true);
    }
    await step("review", { kind: "review", verdict: "approve", findings: "fine", commit: sha }, B);
    await step("pr", { kind: "pr", url: PR });
    const final = JSON.parse((await call("status", { task_id: id })).text);
    expect(final.task.status).toBe("done");
    expect(final.steps.every((s: { status: string }) => s.status === "done")).toBe(true);
    expect(final.evidence).toHaveLength(7);
    expect(final.evidence.every((x: { ok: boolean }) => x.ok)).toBe(true);
  });

  test("an engine error comes back as isError, not a thrown exception", async () => {
    const { call } = await connect(initedRepo());
    const t = JSON.parse((await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", actor: O })).text);
    const r = await call("complete_step", { task_id: t.task.id, step: "implement", evidence: { kind: "commit", sha: "abcd" }, actor: A });
    expect(r.isError).toBe(true);
    expect(r.text.startsWith("OUT_OF_ORDER")).toBe(true);
  });

  test("start_task with worktree returns the worktree path", async () => {
    const dir = initedRepo();
    const { call } = await connect(dir);
    const r = await call("start_task", { title: "Totals", type: "feature", goal: "g", done_check: "d", worktree: true, area: ["src"], cwd: dir, actor: O });
    expect(r.isError, r.text).toBe(false);
    const out = JSON.parse(r.text);
    expect(out.worktree_path).toBe(join(dir, ".estack", "worktrees", `${out.task.id}-totals`));
    expect(out.task).toMatchObject({ cwd: out.worktree_path, branch: `feat/${out.task.id}-totals` });
  });

  test("C6 start_task records the cwd it is given (a linked worktree)", async () => {
    const dir = initedRepo();
    const wt = join(tempDir("estack-wt-"), "wt");
    execFileSync("git", ["worktree", "add", "-b", "feat", wt], { cwd: dir, stdio: "ignore" });
    const { call } = await connect(dir);
    const r = await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", actor: O, cwd: wt });
    expect(r.isError, r.text).toBe(false);
    expect(JSON.parse(r.text).task).toMatchObject({ cwd: wt, branch: "feat" });
  });
  test("CTO handover in session s1, resume in s2: s2 gets goal and plan and can edit every task of s1", async () => {
    const dir = initedRepo();
    const { call } = await connect(dir);
    const s1 = { session_id: "s1" };
    const wts: string[] = [];
    const ids: number[] = [];
    for (const n of ["one", "two"]) {
      const wt = join(tempDir("estack-wt-"), "wt");
      execFileSync("git", ["worktree", "add", "-b", `feat-${n}`, wt], { cwd: dir, stdio: "ignore" });
      const r = await call("start_task", { title: n, type: "feature", goal: `goal ${n}`, done_check: "d", actor: s1, cwd: wt });
      expect(r.isError, r.text).toBe(false);
      wts.push(wt);
      ids.push(JSON.parse(r.text).task.id);
    }
    expect((await call("complete_step", { task_id: ids[0], step: "plan", evidence: { kind: "note", text: "p" }, actor: s1 })).isError).toBe(false);
    const h = await call("handover", {
      goal: "ship it", plan: ["UI later"], decisions: [{ what: "sqlite", why: "simple" }], actor: s1,
    });
    expect(h.isError, h.text).toBe(false);
    const saved = JSON.parse(h.text);
    expect(saved.kind).toBe("session");
    expect(saved.next).toBe("Handover saved. Tell the owner: run /clear; the new session will load this automatically.");

    const s2 = { session_id: "s2" };
    const r = await call("resume", { actor: s2 });
    expect(r.isError, r.text).toBe(false);
    const out = JSON.parse(r.text);
    expect(out.handover.body.goal).toBe("ship it");
    expect(out.handover.body.plan).toEqual(["UI later"]);
    expect(out.views.map((v: { task: { id: number } }) => v.task.id).sort()).toEqual([...ids].sort());
    expect(out.instructions).toBe(
      `Re-read every file listed in the handover before changing anything; do not trust a summary of code. Goal: ship it. Next: #${ids[0]} reuse_check, #${ids[1]} plan.`);

    for (const [i, wt] of wts.entries()) {
      const ev = (sid: string) => ({
        hook_event_name: "PreToolUse", session_id: sid, cwd: wt, tool_name: "Write", tool_input: { file_path: join(wt, `x${i}.txt`) },
      });
      expect(runHook("pre-tool-use", ev("s2"), { exec: fakeExec({}) })).toBeNull();
      const denied = runHook("pre-tool-use", ev("s3"), { exec: fakeExec({}) }) as any;
      expect(denied?.hookSpecificOutput?.permissionDecision).toBe("deny");
    }
  });

  test("handover refuses while a worker is mid-task and names it", async () => {
    const { call } = await connect(initedRepo());
    const f = JSON.parse((await call("start_task", { title: "f", type: "feature", goal: "g", done_check: "d", actor: O })).text);
    const t = JSON.parse((await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", parent_task_id: f.task.id, actor: O })).text);
    await call("status", { task_id: t.task.id, actor: A });
    const r = await call("handover", { goal: "g", actor: { session_id: "s1" } });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^BAD_EVIDENCE: /);
    expect(r.text).toContain(`#${t.task.id}`);
  });

  test("resume with nothing waiting is a NO_TASK tool error", async () => {
    const { call } = await connect(initedRepo());
    const r = await call("resume", { actor: { session_id: "s2" } });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^NO_TASK: /);
  });

  test("I2 resume with handover_id picks that handover", async () => {
    const dir = initedRepo();
    const { call } = await connect(dir);
    for (const sid of ["A", "C"]) {
      expect((await call("start_task", { title: sid, type: "feature", goal: "g", done_check: "d", actor: { session_id: sid }, cwd: dir })).isError).toBe(false);
    }
    const older = JSON.parse((await call("handover", { goal: "A goal", actor: { session_id: "A" } })).text);
    expect((await call("handover", { goal: "C goal", actor: { session_id: "C" } })).isError).toBe(false);
    const r = await call("resume", { handover_id: older.id, actor: { session_id: "N" } });
    expect(r.isError, r.text).toBe(false);
    const out = JSON.parse(r.text);
    expect(out.handover.id).toBe(older.id);
    expect(out.instructions).toContain("Goal: A goal.");
    const again = await call("resume", { handover_id: older.id, actor: { session_id: "M" } });
    expect(again.text).toMatch(/^NO_TASK: /);
  });

  test("a worker is bound on its first edit, read or task tool call", async () => {
    const dir = initedRepo();
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "estack"], { cwd: dir });
    const { call } = await connect(dir);
    const cto = { session_id: "s1" };
    const f = JSON.parse((await call("start_task", { title: "Feat", type: "feature", goal: "g", done_check: "d", cwd: dir, worktree: true, actor: cto })).text).task;
    const id = JSON.parse((await call("start_task", { title: "Work", type: "feature", goal: "g", done_check: "d", cwd: f.cwd, worktree: true, parent_task_id: f.id, actor: cto })).text).task.id;
    const bindings = (task = id) => {
      const db = new DatabaseSync(join(dir, ".estack", "state.db"));
      try { return db.prepare("SELECT session_id, agent_id, role FROM task_bindings WHERE task_id = ? ORDER BY rowid").all(task); } finally { db.close(); }
    };
    expect(bindings()).toEqual([{ session_id: "s1", agent_id: null, role: "cto" }]);
    expect((await call("status", { task_id: id, actor: A })).isError).toBe(false);
    expect(bindings()).toEqual([{ session_id: "s1", agent_id: null, role: "cto" }, { session_id: "s1", agent_id: "A", role: "worker" }]);
    await call("status", { actor: B });
    expect(bindings()).toHaveLength(2);
    // A failing call binds nothing; an unrelated session is never bound; a feature takes no helper.
    expect((await call("status", { task_id: 999, actor: B })).text).toMatch(/^NO_TASK/);
    expect((await call("complete_step", { task_id: id, step: "plan", evidence: { kind: "note", text: " " }, actor: B })).isError).toBe(true);
    expect(bindings()).toHaveLength(2);
    expect((await call("status", { task_id: id, actor: { session_id: "stranger", agent_id: "Z" } })).isError).toBe(false);
    expect(bindings()).toHaveLength(2);
    expect((await call("status", { task_id: f.id, actor: B })).isError).toBe(false);
    expect(bindings(f.id)).toEqual([{ session_id: "s1", agent_id: null, role: "cto" }]);
  });

  test("claim_status, allow_edit and claim_symbol work through the server, and status lists claims", async () => {
    const dir = initedRepo();
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "estack"], { cwd: dir });
    const { call } = await connect(dir);
    const cto = { session_id: "s1" };
    const other = { session_id: "s2" };
    const mk = async (title: string, actor: object) =>
      JSON.parse((await call("start_task", { title, type: "feature", goal: `goal of ${title}`, done_check: "d", cwd: dir, worktree: true, actor })).text).task;
    const t1 = await mk("One", cto);
    const t2 = await mk("Two", other);
    const t3 = await mk("Three", cto);
    const db = new DatabaseSync(join(dir, ".estack", "state.db"));
    try {
      db.prepare("INSERT INTO claims (task_id, kind, target, status, at) VALUES (?, 'file', 'src/a.ts', 'active', 'now')").run(t1.id);
    } finally { db.close(); }
    const st = JSON.parse((await call("claim_status", { path: "src/a.ts", actor: cto })).text);
    expect(st.holder).toMatchObject({ task_id: t1.id, goal: "goal of One" });
    const refused = await call("allow_edit", { task_id: t2.id, path: "src/a.ts", reason: "x", actor: other });
    expect(refused.text).toMatch(new RegExp(`^OWNER_ONLY: .*estack allow --task ${t2.id} --path src/a.ts --reason <text>`));
    expect((await call("allow_edit", { task_id: t3.id, path: "src/a.ts", reason: "needs it", actor: cto })).isError).toBe(false);
    expect(JSON.parse((await call("claim_status", { path: "src/a.ts" })).text).grants).toHaveLength(1);
    expect(JSON.parse((await call("claim_symbol", { task_id: t1.id, name: "parseMoney", file: "src/m.ts", actor: cto })).text)).toEqual({ status: "claimed" });
    expect(JSON.parse((await call("claim_symbol", { task_id: t3.id, name: "parseMoney", file: "src/n.ts", actor: cto })).text)).toEqual({ status: "claimed_by", task_id: t1.id });
    const all = JSON.parse((await call("status", {})).text);
    expect(all.tasks.map((t: { task: { id: number } }) => t.task.id)).toEqual([t1.id, t2.id, t3.id]);
    expect(all.claims).toEqual([
      { kind: "file", target: "src/a.ts", task_id: t1.id, title: "One" },
      { kind: "new_symbol", target: "parseMoney", task_id: t1.id, title: "One" }]);
    expect(all.kept_worktrees).toEqual([]);
  });

  test("a slow check does not hold other calls", async () => {
    const dir = initedRepo();
    const p = join(dir, ".estack", "policy.yaml");
    writeFileSync(p, readFileSync(p, "utf8").replace(/^ {2}test:.*$/m, '  test:   "sleep 4"'));
    // The session's real server: the built bundle over stdio. No hook runs here, so each call carries its actor.
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["--no-warnings", join(__dirname, "../../adapters/claude-code/engine/estack.mjs"), "mcp"],
      cwd: dir, env: process.env as Record<string, string>, stderr: "pipe",
    }));
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
        return { isError: r.isError === true, text: r.content[0].text, at: Date.now() };
      };
      const started = await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", cwd: dir, actor: O });
      expect(started.isError, started.text).toBe(false);
      const id = JSON.parse(started.text).task.id;
      const db = new DatabaseSync(join(dir, ".estack", "state.db"));
      try { db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name IN ('plan', 'reuse_check', 'implement')").run(id); } finally { db.close(); }

      const checking = call("run_check", { task_id: id, step: "test", actor: A });
      await new Promise((r) => setTimeout(r, 300));
      const status = await call("status", { actor: A });
      const checked = await checking;
      expect(status.isError, status.text).toBe(false);
      expect(checked.isError, checked.text).toBe(false);
      expect(JSON.parse(checked.text).check.ok).toBe(true);
      expect(checked.at - status.at).toBeGreaterThanOrEqual(2000);

      // The check runs outside the server, behind the same self-check: unstamped, it is HOOKS_OFF.
      const unstamped = await call("run_check", { task_id: id, step: "verify" });
      expect(unstamped.isError).toBe(true);
      expect(unstamped.text).toMatch(/^HOOKS_OFF:/);
    } finally {
      await client.close();
    }
  });

  test("with its bundle removed mid-session (the plugin folder went away), the server runs the long tools itself", async () => {
    const dir = initedRepo();
    const copy = join(tempDir("estack-plugin-"), "estack.mjs");
    copyFileSync(join(__dirname, "../../adapters/claude-code/engine/estack.mjs"), copy);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["--no-warnings", copy, "mcp"], cwd: dir, env: process.env as Record<string, string>, stderr: "pipe",
    }));
    try {
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
        return { isError: r.isError === true, text: r.content[0].text };
      };
      rmSync(copy);
      const started = await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", cwd: dir, actor: O });
      expect(started.isError, started.text).toBe(false);
      const id = JSON.parse(started.text).task.id;
      const db = new DatabaseSync(join(dir, ".estack", "state.db"));
      try { db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name IN ('plan', 'reuse_check', 'implement')").run(id); } finally { db.close(); }
      const checked = await call("run_check", { task_id: id, step: "test", actor: A });
      expect(checked.isError, checked.text).toBe(false);
      expect(JSON.parse(checked.text).check.ok).toBe(true);
    } finally {
      await client.close();
    }
  });
});

describe("in a workspace", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
  const HQ = { session_id: "hq1" };
  type Call = { isError: boolean; text: string };
  type View = { task: { id: number }; mine?: boolean };

  /** A member repository with one commit on main; set up (code map off, test and verify commands that pass) when asked. */
  function member(ws: string, name: string, setUp: boolean): string {
    const dir = join(ws, name);
    mkdirSync(dir);
    git(dir, "init", "-b", "main");
    git(dir, "config", "user.name", "T");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "commit", "--allow-empty", "-m", "init");
    if (setUp) {
      initRepo(dir);
      const p = join(dir, ".estack", "policy.yaml");
      writeFileSync(p, readFileSync(p, "utf8").replace(/^ {2}test:.*$/m, '  test:   "true"').replace(/^ {2}verify:.*$/m, '  verify: "true"'));
      git(dir, "add", "-A");
      git(dir, "commit", "-m", "estack");
    }
    return dir;
  }

  /** A workspace folder with set-up members a and b, and member c without estack. */
  function workspace(): { ws: string; a: string; b: string; c: string } {
    const ws = tempDir("estack-ws-");
    const dirs = { ws, a: member(ws, "a", true), b: member(ws, "b", true), c: member(ws, "c", false) };
    initWorkspace(ws);
    return dirs;
  }

  const rows = (dir: string, sql: string, ...params: (string | number)[]) => {
    const db = new DatabaseSync(join(dir, ".estack", "state.db"));
    try { return db.prepare(sql).all(...params) as Record<string, unknown>[]; } finally { db.close(); }
  };
  const exec = (dir: string, sql: string, ...params: (string | number)[]) => {
    const db = new DatabaseSync(join(dir, ".estack", "state.db"));
    try { db.prepare(sql).run(...params); } finally { db.close(); }
  };
  /** Give a member a policy with an unknown step; returns the error parsePolicy gives for it. */
  const breakPolicy = (dir: string): string => {
    const p = join(dir, ".estack", "policy.yaml");
    const broken = readFileSync(p, "utf8").replace(/^ {2}spike: .*$/m, "  spike: [explore, dance]");
    writeFileSync(p, broken);
    try { parsePolicy(broken); } catch (x) { return (x as Error).message; }
    throw new Error("the policy did not break");
  };
  /** start_task arguments for a feature from HQ, with the workspace folder as the stamped cwd. */
  const feature = (ws: string, repo: string, title: string, o: Record<string, unknown> = {}) =>
    ({ repo, title, type: "feature", goal: "g", done_check: "d", cwd: ws, actor: HQ, ...o });
  const json = (r: Call) => {
    expect(r.isError, r.text).toBe(false);
    return JSON.parse(r.text);
  };

  test("HQ start_task in member A makes the feature worktree under A's .estack/worktrees and binds the session as cto there", async () => {
    const { ws, a, b } = workspace();
    const { call } = await connect(ws);
    const f = json(await call("start_task", feature(ws, "a", "Totals")));
    expect(f.worktree_path).toBe(join(a, ".estack", "worktrees", `${f.task.id}-totals`));
    expect(f.task).toMatchObject({ cwd: f.worktree_path, branch: `feat/${f.task.id}-totals`, status: "open" });
    expect(rows(a, "SELECT task_id, session_id, agent_id, role FROM task_bindings")).toEqual([{ task_id: f.task.id, session_id: "hq1", agent_id: null, role: "cto" }]);
    expect(rows(b, "SELECT id FROM tasks")).toEqual([]);
    // HQ always makes a worktree: worktree false doesn't put a task in A's main checkout.
    const g = json(await call("start_task", feature(ws, "a", "Other", { worktree: false })));
    expect(g.worktree_path).toBe(join(a, ".estack", "worktrees", `${g.task.id}-other`));
    // A worker started from inside the feature's worktree gets its worktree under A's main checkout too.
    const w = json(await call("start_task", feature(ws, "a", "Part", { parent_task_id: f.task.id, cwd: f.worktree_path })));
    expect(w.worktree_path).toBe(join(a, ".estack", "worktrees", `${w.task.id}-part`));
    expect(w.task.branch).toBe(`task/${w.task.id}-part`);
    expect(rows(a, "SELECT session_id, agent_id, role FROM task_bindings WHERE task_id = ?", w.task.id)).toEqual([{ session_id: "hq1", agent_id: null, role: "cto" }]);
  });

  test("an unstamped handover or resume in an HQ session is HOOKS_OFF and changes nothing; status carries the warning", async () => {
    const { ws, a, b } = workspace();
    const { call } = await connect(ws);
    await call("handover", { goal: "g", cwd: ws, actor: HQ });
    const waiting = () => [a, b].map((d) => rows(d, "SELECT consumed_by FROM handovers WHERE consumed_by IS NULL").length);
    const before = waiting();
    expect((await call("resume", { cwd: ws })).text).toMatch(/^HOOKS_OFF:/);
    expect(waiting()).toEqual(before);
    const h = await call("handover", { goal: "again", cwd: ws });
    expect(h.isError).toBe(true);
    expect(h.text).toMatch(/^HOOKS_OFF:/);
    expect(waiting()).toEqual(before);
    const s = await call("status", { cwd: ws });
    expect(s.isError).toBe(false);
    expect(typeof json(s).warning).toBe("string");
    expect(json(await call("status", { cwd: ws, actor: HQ })).warning).toBeUndefined();
  });

  test("HQ tool calls need repo, and every result carries it", async () => {
    const { ws, a, b, c } = workspace();
    const { client, call } = await connect(ws, { graphify: { code: 1 } });
    for (const t of (await client.listTools()).tools) expect(Object.keys(t.inputSchema.properties ?? {}), t.name).toContain("repo");

    const needRepo: [string, Record<string, unknown>][] = [
      ["start_task", { title: "T", type: "feature", goal: "g", done_check: "d", cwd: ws }],
      ["context_for", { area: "src", cwd: ws }], ["find_existing", { description: "fmt", cwd: ws }], ["who_uses", { symbol: "fmt", cwd: ws }],
      ["dismiss_duplicate", { duplicate_id: 1, reason: "fine" }], ["plan_tasks", { parent_task_id: 1, tasks: [] }],
      ["accept_overlap", { a: 1, b: 2, reason: "r" }], ["withdraw_task", { task_id: 1 }], ["status", { task_id: 1 }],
      ["claim_status", { path: "src/a.ts" }], ["allow_edit", { task_id: 1, path: "src/a.ts", reason: "r" }],
      ["claim_symbol", { task_id: 1, name: "fmt", file: "src/a.ts" }],
      ["complete_step", { task_id: 1, step: "plan", evidence: { kind: "note", text: "p" } }], ["run_check", { task_id: 1, step: "test" }],
      ["handover", { task_id: 1, cwd: ws }], ["resume", { task_id: 1, cwd: ws }],
    ];
    for (const [name, args] of needRepo) {
      expect((await call(name, { ...args, actor: HQ })).text, name).toBe("NO_REPO: this is a workspace session; pass repo (one of: a, b, c)");
    }
    // A session handover and resume cover the whole workspace, so they take no repo; their results carry it per row.
    expect((await call("resume", { cwd: ws, actor: HQ })).text).toBe(`NO_TASK: no workspace handover waiting in ${ws}`);
    expect((await call("resume", { repo: "a", handover_id: 1, cwd: ws, actor: HQ })).text).toBe("NO_TASK: no workspace handover #1 waiting in a");
    expect((await call("resume", { handover_id: 1, cwd: ws, actor: HQ })).text).toMatch(/^BAD_INPUT: pass repo and handover_id together/);
    for (const args of [{ goal: "g" }, { repo: "a", goal: "g" }]) {
      expect(json(await call("handover", { ...args, cwd: ws, actor: HQ })).handovers.map((h: { repo: string }) => h.repo)).toEqual(["a", "b"]);
    }
    expect((await call("start_task", feature(ws, "c", "T"))).text).toBe(`NOT_SET_UP: ${notSetUpReason(c)}`);
    expect((await call("claim_status", { repo: "nope", path: "x", actor: HQ })).text).toMatch(/^NO_REPO: no repository "nope"/);

    const inA = async (name: string, args: Record<string, unknown>, actor: object = HQ) => {
      const out = json(await call(name, { ...args, repo: "a", actor }));
      expect(out.repo, name).toBe("a");
      return out;
    };
    const f = await inA("start_task", feature(ws, "a", "Feat"));
    const t2 = await inA("start_task", feature(ws, "a", "Second"));
    await inA("complete_step", { task_id: f.task.id, step: "plan", evidence: { kind: "note", text: "plan" } });
    await inA("complete_step", { task_id: f.task.id, step: "reuse_check", evidence: { kind: "note", text: "nothing to reuse" } });
    git(f.worktree_path, "commit", "--allow-empty", "-m", "work");
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.worktree_path, encoding: "utf8" }).trim();
    await inA("complete_step", { task_id: f.task.id, step: "implement", evidence: { kind: "commit", sha } });
    expect((await inA("run_check", { task_id: f.task.id, step: "test" })).check.ok).toBe(true);
    const planned = await inA("plan_tasks", { parent_task_id: f.task.id, tasks: [1, 2].map((n) => ({ title: `W${n}`, type: "feature", goal: "g", done_check: "d", area: ["src"] })) });
    const [p1, p2] = planned.tasks.map((v: View) => v.task.id);
    await inA("accept_overlap", { a: p1, b: p2, reason: "one area on purpose" });
    expect((await inA("withdraw_task", { task_id: p2 })).task.status).toBe("cancelled");
    expect(await inA("claim_symbol", { task_id: f.task.id, name: "parseMoney", file: "src/m.ts" })).toMatchObject({ status: "claimed" });
    exec(a, "INSERT INTO claims (task_id, kind, target, status, at) VALUES (?, 'file', 'src/a.ts', 'active', 'now')", f.task.id);
    expect((await inA("claim_status", { path: "src/a.ts" })).holder).toMatchObject({ task_id: f.task.id });
    await inA("allow_edit", { task_id: t2.task.id, path: "src/a.ts", reason: "needs it" });
    exec(a, "INSERT INTO duplicates (task_id, commit_sha, new_symbol, new_file, new_line, existing_symbol, existing_file, existing_line, status, found_at) VALUES (?, 'x', 'f', 'a.ts', 1, 'f', 'b.ts', 1, 'open', 'now')", f.task.id);
    expect((await inA("dismiss_duplicate", { duplicate_id: 1, reason: "fine" }, { session_id: "hq1", agent_id: "R" })).status).toBe("dismissed");
    expect((await inA("status", { task_id: f.task.id })).task.id).toBe(f.task.id);
    expect((await inA("status", {})).tasks.map((v: View) => v.task.id)).toEqual([f.task.id, t2.task.id]);
    expect((await inA("handover", { task_id: f.task.id, goal: "g", cwd: ws })).kind).toBe("task");

    // The code-map tools in b: the workspace folder is not in b, so they read b's main checkout; a cwd inside b is kept.
    const pb = join(b, ".estack", "policy.yaml");
    writeFileSync(pb, readFileSync(pb, "utf8").replace("enabled: false", "enabled: true"));
    const side = join(ws, "b-side");
    git(b, "worktree", "add", "-q", "-b", "side", side);
    for (const dir of [b, side]) writeFakeGraph(dir, [{ id: "f", label: "fmt()", source_file: "src/a.ts", source_location: "L3" }], []);
    for (const [name, args] of [["context_for", { area: "src" }], ["find_existing", { description: "fmt" }], ["who_uses", { symbol: "fmt" }]] as const) {
      expect(json(await call(name, { ...args, repo: "b", cwd: ws, actor: HQ })).repo, name).toBe("b");
    }
    expect(json(await call("context_for", { area: "src", repo: "b-side", cwd: side, actor: HQ })).repo).toBe("b");
    expect(rows(b, "SELECT tool, checkout FROM code_queries ORDER BY id")).toEqual([
      { tool: "context_for", checkout: b }, { tool: "find_existing", checkout: b }, { tool: "who_uses", checkout: b }, { tool: "context_for", checkout: side }]);
  });

  test("a feature key is made when left out, kept across repositories when passed, inherited by workers", async () => {
    const { ws, a } = workspace();
    const { call } = await connect(ws);
    const f = json(await call("start_task", feature(ws, "a", "Shop Cart")));
    const key = f.feature_key;
    expect(key).toMatch(/^shop-cart-[0-9a-f]{6}$/);
    expect(f.task.feature_key).toBe(key);
    // Passed to start_task in b, it adds b to the same feature.
    const fb = json(await call("start_task", feature(ws, "b", "Cart API", { feature_key: key })));
    expect([fb.feature_key, fb.task.feature_key]).toEqual([key, key]);
    // Workers take their feature's key, started directly or planned first. The same key may be passed; another may not.
    const w = json(await call("start_task", feature(ws, "a", "Part", { parent_task_id: f.task.id })));
    expect([w.feature_key, w.task.feature_key]).toEqual([key, key]);
    expect(json(await call("start_task", feature(ws, "a", "Same", { parent_task_id: f.task.id, feature_key: key }))).feature_key).toBe(key);
    expect((await call("start_task", feature(ws, "a", "Other", { parent_task_id: f.task.id, feature_key: "other-key" }))).text)
      .toBe(`BAD_INPUT: a worker takes its feature's key (${key}); leave feature_key out`);
    const p = json(await call("plan_tasks", { repo: "a", parent_task_id: f.task.id, actor: HQ, tasks: [{ title: "Planned", type: "feature", goal: "g", done_check: "d", area: ["src"] }] }));
    expect(p.tasks[0].task.feature_key).toBe(key);
    const ps = json(await call("start_task", { repo: "a", task_id: p.tasks[0].task.id, cwd: ws, actor: HQ }));
    expect([ps.feature_key, ps.task.feature_key]).toEqual([key, key]);
    // A key of the wrong form is refused, and nothing is started.
    const before = rows(a, "SELECT id FROM tasks").length;
    for (const bad of ["ab", "-cart", "Cart", "shop_cart", "a".repeat(65)]) {
      expect((await call("start_task", feature(ws, "a", "Bad", { feature_key: bad }))).text, bad)
        .toBe(`BAD_INPUT: feature_key "${bad}" is not a valid key: 3 to 64 lowercase letters, digits or dashes, starting with a letter or digit`);
    }
    expect(rows(a, "SELECT id FROM tasks")).toHaveLength(before);
    // A repository session's feature gets a key too.
    const solo = initedRepo();
    const s = await connect(solo);
    expect(json(await s.call("start_task", { title: "Solo", type: "feature", goal: "g", done_check: "d", cwd: solo, actor: O })).feature_key).toMatch(/^solo-[0-9a-f]{6}$/);
  });

  test("a key another session's feature uses is refused with KEY_TAKEN", async () => {
    const { ws, a, b } = workspace();
    const { call } = await connect(ws);
    const TAKEN = "KEY_TAKEN: feature key shop-cart belongs to another session's feature; pick another or leave it out";
    json(await call("start_task", feature(ws, "a", "Cart", { feature_key: "shop-cart" })));
    const e = openEngine(a);
    try {
      expect(keyHolders(e, "shop-cart")).toEqual(["hq1"]);
      expect(keyHolders(e, "other")).toEqual([]);
    } finally { e.db.close(); }
    // Another HQ session is refused in every member, b too, though only a has the key.
    const hq2 = { session_id: "hq2" };
    for (const repo of ["a", "b"]) expect((await call("start_task", feature(ws, repo, "Mine", { feature_key: "shop-cart", actor: hq2 }))).text, repo).toBe(TAKEN);
    expect(rows(b, "SELECT id FROM tasks")).toEqual([]);
    expect(json(await call("start_task", feature(ws, "b", "Mine", { feature_key: "my-cart", actor: hq2 }))).feature_key).toBe("my-cart");
    // The session whose feature it is may pass it again.
    expect(json(await call("start_task", feature(ws, "b", "Cart API", { feature_key: "shop-cart" }))).feature_key).toBe("shop-cart");
    // A session started in a gets the same answer from its own repository.
    const inA = await connect(a);
    expect((await inA.call("start_task", { title: "x", type: "feature", goal: "g", done_check: "d", feature_key: "shop-cart", cwd: a, actor: { session_id: "s9" } })).text).toBe(TAKEN);
  });

  test("a session bound to a feature through resume holds its key; another session still gets KEY_TAKEN", async () => {
    const { ws, a, b } = workspace();
    const hq = await connect(ws);
    const [h1, h2, h3] = ["h1", "h2", "h3"].map((session_id) => ({ session_id }));
    const f = json(await hq.call("start_task", feature(ws, "a", "Cart", { feature_key: "shop-cart", actor: h1 })));
    json(await hq.call("handover", { repo: "a", task_id: f.task.id, goal: "ship the cart", cwd: ws, actor: h1 }));
    // h2 takes the task over through HQ resume, which takes a task's handover in its repo.
    const taken = json(await hq.call("resume", { repo: "a", task_id: f.task.id, cwd: ws, actor: h2 }));
    expect([taken.repo, taken.handover.task_id, taken.views.map((v: View) => v.task.id)]).toEqual(["a", f.task.id, [f.task.id]]);
    expect(rows(a, "SELECT session_id, role FROM task_bindings WHERE task_id = ? ORDER BY rowid", f.task.id))
      .toEqual([{ session_id: "h1", role: "cto" }, { session_id: "h2", role: "cto" }]);
    expect(json(await hq.call("start_task", feature(ws, "b", "Cart API", { feature_key: "shop-cart", actor: h2 }))).feature_key).toBe("shop-cart");
    for (const repo of ["a", "b"]) {
      expect((await hq.call("start_task", feature(ws, repo, "Mine", { feature_key: "shop-cart", actor: h3 }))).text, repo)
        .toBe("KEY_TAKEN: feature key shop-cart belongs to another session's feature; pick another or leave it out");
    }
    expect(rows(b, "SELECT session_id FROM task_bindings")).toEqual([{ session_id: "h2" }]);
  });

  test("the key check from HQ fails closed on a member whose policy is broken, naming that member", async () => {
    const { ws, a, b } = workspace();
    const { call } = await connect(ws);
    const reason = breakPolicy(b);
    expect(reason).toMatch(/dance/);
    expect((await call("start_task", feature(ws, "a", "Cart", { feature_key: "shop-cart" }))).text).toBe(`POLICY_INVALID: b: ${reason}`);
    expect(rows(a, "SELECT id FROM tasks")).toEqual([]);
    // Without a key there is nothing to check in b, so a start in a goes ahead.
    expect(json(await call("start_task", feature(ws, "a", "Cart"))).repo).toBe("a");
  });

  test("a malformed key from HQ gets the format error before any member is opened, even a broken one", async () => {
    const { ws, a, b } = workspace();
    const { call } = await connect(ws);
    breakPolicy(b);
    expect((await call("start_task", feature(ws, "a", "Cart", { feature_key: "Shop_Cart" }))).text)
      .toBe('BAD_INPUT: feature_key "Shop_Cart" is not a valid key: 3 to 64 lowercase letters, digits or dashes, starting with a letter or digit');
    expect(rows(a, "SELECT id FROM tasks")).toEqual([]);
  });

  test("a worker given a key another session holds gets the worker's key error, not KEY_TAKEN", async () => {
    const { ws } = workspace();
    const { call } = await connect(ws);
    const f = json(await call("start_task", feature(ws, "a", "Cart", { feature_key: "shop-cart" })));
    json(await call("start_task", feature(ws, "b", "Theirs", { feature_key: "their-key", actor: { session_id: "hq2" } })));
    expect((await call("start_task", feature(ws, "a", "Part", { parent_task_id: f.task.id, feature_key: "their-key" }))).text)
      .toBe("BAD_INPUT: a worker takes its feature's key (shop-cart); leave feature_key out");
  });

  test("a planned worker started with its feature's own key passes, without opening the other members", async () => {
    const { ws, b } = workspace();
    const { call } = await connect(ws);
    const f = json(await call("start_task", feature(ws, "a", "Cart", { feature_key: "shop-cart" })));
    const p = json(await call("plan_tasks", { repo: "a", parent_task_id: f.task.id, actor: HQ, tasks: [{ title: "Planned", type: "feature", goal: "g", done_check: "d", area: ["src"] }] }));
    // A broken member would fail any scan across members; a worker inherits its key, so none is made.
    breakPolicy(b);
    const ps = json(await call("start_task", { repo: "a", task_id: p.tasks[0].task.id, feature_key: "shop-cart", cwd: ws, actor: HQ }));
    expect([ps.feature_key, ps.task.status]).toEqual(["shop-cart", "open"]);
    const w = json(await call("start_task", feature(ws, "a", "Part", { parent_task_id: f.task.id, feature_key: "shop-cart" })));
    expect(w.feature_key).toBe("shop-cart");
  });

  test("a repository session naming another repository gets WRONG_REPO", async () => {
    const { ws, a, b, c } = workspace();
    const { call } = await connect(a);
    const S = { session_id: "s1" };
    const wrong = (repo: string) => `WRONG_REPO: this session works in ${a}; work in ${repo} from a session started there`;
    for (const repo of ["b", "c", b, join(c, "src"), "../b", ws]) expect((await call("status", { repo, actor: S })).text, repo).toBe(wrong(repo));
    expect((await call("start_task", { repo: "b", title: "t", type: "feature", goal: "g", done_check: "d", cwd: a, actor: S })).text).toBe(wrong("b"));
    expect(rows(b, "SELECT id FROM tasks")).toEqual([]);
    git(a, "checkout", "-q", "-b", "work");   // a code task on main would get its own worktree
    // Its own repository, by name or by a path inside it, is the same as leaving repo out.
    const t = json(await call("start_task", { repo: "a", title: "t", type: "feature", goal: "g", done_check: "d", cwd: a, actor: S }));
    expect(t.task.cwd).toBe(a);
    expect(json(await call("status", { repo: join(a, "src"), actor: S })).tasks.map((v: View) => v.task.id)).toEqual([t.task.id]);
    // Outside any workspace too.
    const solo = initedRepo();
    const other = makeRepo();
    const s = await connect(solo);
    expect((await s.call("status", { repo: other, actor: S })).text).toBe(`WRONG_REPO: this session works in ${solo}; work in ${other} from a session started there`);
    expect((await s.call("status", { repo: basename(solo), actor: S })).isError).toBe(false);
  });

  test("HQ status covers every member", async () => {
    const { ws, a, b, c } = workspace();
    const { call } = await connect(ws);
    const fa = json(await call("start_task", feature(ws, "a", "In A")));
    const fb = json(await call("start_task", feature(ws, "b", "In B", { actor: { session_id: "hq2" } })));
    const st = json(await call("status", { actor: HQ }));
    expect(st.workspace).toBe(ws);
    expect(st.repos.map((r: { repo: string; path: string; set_up: boolean }) => [r.repo, r.path, r.set_up])).toEqual([["a", a, true], ["b", b, true], ["c", c, false]]);
    expect(st.repos[0].tasks.map((v: View) => [v.task.id, v.mine])).toEqual([[fa.task.id, true]]);
    expect(st.repos[1].tasks.map((v: View) => [v.task.id, v.mine])).toEqual([[fb.task.id, false]]);
    expect(st.repos[2]).toEqual({ repo: "c", path: c, set_up: false });
    // With repo, it is that member's status.
    const one = json(await call("status", { repo: "b", actor: HQ }));
    expect(one.repo).toBe("b");
    expect(one.tasks.map((v: View) => [v.task.id, v.mine])).toEqual([[fb.task.id, false]]);
  });

  test("status marks each task mine for its own CTO and not for another session's", async () => {
    const dir = initedRepo();
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "estack");
    const { call } = await connect(dir);
    const s1 = { session_id: "s1" };
    const s2 = { session_id: "s2" };
    const start = async (title: string, actor: object, o: object = {}) =>
      json(await call("start_task", { title, type: "feature", goal: "g", done_check: "d", cwd: dir, worktree: true, actor, ...o })).task.id as number;
    const f = await start("Mine", s1);
    const g = await start("Theirs", s2);
    const w = await start("Worker", s1, { parent_task_id: f });
    const marks = async (actor: object) => json(await call("status", { actor })).tasks.map((v: View) => [v.task.id, v.mine]);
    expect(await marks(s1)).toEqual([[f, true], [g, false], [w, true]]);
    expect(await marks(s2)).toEqual([[f, false], [g, true], [w, false]]);
    expect(await marks({ session_id: "s1", agent_id: "A" })).toEqual([[f, true], [g, false], [w, true]]);
    expect(json(await call("status", { task_id: w, actor: s1 })).mine).toBe(true);
    expect(json(await call("status", { task_id: w, actor: s2 })).mine).toBe(false);
  });

  test("task_started carries feature_key and workspace", async () => {
    const { ws, a, b } = workspace();
    const started = (dir: string) => rows(dir, "SELECT task_id, payload_json FROM events WHERE kind = 'task_started' ORDER BY id")
      .map((r) => ({ task_id: r.task_id, ...JSON.parse(String(r.payload_json)) }));
    const hq = await connect(ws);
    const f = json(await hq.call("start_task", feature(ws, "a", "Totals")));
    expect(started(a)).toEqual([{ task_id: f.task.id, type: "feature", title: "Totals", branch: `feat/${f.task.id}-totals`, feature_key: f.feature_key, workspace: ws }]);
    // A session started in a member is not HQ, so workspace is null; a task without a worktree logs the same fields.
    git(b, "checkout", "-q", "-b", "work");
    const inB = await connect(b);
    const t = json(await inB.call("start_task", { title: "Here", type: "feature", goal: "g", done_check: "d", feature_key: "here-key", cwd: b, actor: O }));
    expect(started(b)).toEqual([{ task_id: t.task.id, type: "feature", title: "Here", branch: "work", feature_key: "here-key", workspace: null }]);
  });

  test("from HQ, an owner command a refusal names carries --repo <member>", async () => {
    const { ws, a } = workspace();
    const { call } = await connect(ws);
    const mine = json(await call("start_task", feature(ws, "a", "Mine")));
    const theirs = json(await call("start_task", feature(ws, "a", "Theirs", { actor: { session_id: "hq2" } })));
    exec(a, "INSERT INTO claims (task_id, kind, target, status, at) VALUES (?, 'file', 'src/a.ts', 'active', 'now')", theirs.task.id);
    const allow = await call("allow_edit", { repo: "a", task_id: mine.task.id, path: "src/a.ts", reason: "r", actor: HQ });
    expect(allow.text).toMatch(new RegExp(`^OWNER_ONLY: .*the owner runs: estack allow --repo a --task ${mine.task.id} --path src/a.ts --reason <text>$`));
    const overlap = await call("accept_overlap", { repo: "a", a: mine.task.id, b: theirs.task.id, reason: "r", actor: HQ });
    expect(overlap.text).toMatch(new RegExp(`^OWNER_ONLY: .*the owner runs: estack allow --repo a --task ${mine.task.id} --with ${theirs.task.id} --reason <text>$`));
  });

  test("a server started in a workspace folder that is neither HQ nor a repository refuses its tools as before", async () => {
    const { ws } = workspace();
    const docs = join(ws, "docs");
    mkdirSync(docs);
    const { call } = await connect(docs);
    for (const [name, args] of [["status", {}], ["start_task", feature(ws, "a", "T", { cwd: docs })]] as const) {
      const r = await call(name, { ...args, actor: HQ });
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toBe(`NOT_A_REPO: not a git repository: ${docs}`);
    }
  });

  test("an HQ session with no set-up member gets NOT_SET_UP from start_task", async () => {
    const ws = tempDir("estack-ws-");
    const c = member(ws, "c", false);
    initWorkspace(ws);
    const { call } = await connect(ws);
    expect((await call("start_task", feature(ws, "c", "T"))).text).toBe(`NOT_SET_UP: ${notSetUpReason(c)}`);
    expect(existsSync(join(c, ".estack"))).toBe(false);
    expect(json(await call("status", { actor: HQ }))).toEqual({ workspace: ws, repos: [{ repo: "c", path: c, set_up: false }] });
  });

  describe("orchestrator tools refuse a subagent", () => {
    const AGENT = { session_id: "s", agent_id: "a1" };
    test("start_task, plan_tasks, accept_overlap, allow_edit and withdraw_task say OWNER_ONLY", async () => {
      const dir = initedRepo();
      const { call } = await connect(dir);
      const calls: [string, Record<string, unknown>][] = [
        ["start_task", { title: "t", type: "feature", goal: "g", done_check: "d", cwd: dir }],
        ["plan_tasks", { parent_task_id: 1, tasks: [] }],
        ["accept_overlap", { a: 1, b: 2, reason: "r" }],
        ["allow_edit", { task_id: 1, path: "a.ts", reason: "r" }],
        ["withdraw_task", { task_id: 1 }],
      ];
      for (const [name, args] of calls) {
        const r = await call(name, { ...args, actor: AGENT });
        expect(r.isError, name).toBe(true);
        expect(r.text, name).toMatch(/^OWNER_ONLY:/);
        expect(r.text, name).toContain("report to your orchestrator");
      }
    });

    test("status, complete_step on its bound task and run_check are not refused for that reason", async () => {
      const dir = initedRepo();
      const { call } = await connect(dir);
      const id = JSON.parse((await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", cwd: dir, actor: { session_id: "s" } })).text).task.id;
      const bound = { session_id: "s", agent_id: "a1" };
      for (const [name, args] of [
        ["status", {}],
        ["complete_step", { task_id: id, step: "plan", evidence: { kind: "note", text: "p" } }],
        ["run_check", { task_id: id, step: "plan" }],
      ] as const) {
        const r = await call(name, { ...args, actor: bound });
        expect(r.text, name).not.toMatch(/OWNER_ONLY/);
      }
    });
  });

  describe("only a task's own session changes it", () => {
    const S2 = { session_id: "hq2" };
    const notYours = (id: number, repo: string) => `NOT_YOURS: task #${id} in ${repo} belongs to another session; check the repo and task id`;
    const calls = (id: number) => [
      ["complete_step", { task_id: id, step: "plan", evidence: { kind: "note", text: "p" } }],
      ["run_check", { task_id: id, step: "plan" }],
      ["claim_symbol", { task_id: id, name: "parseMoney", file: "src/m.ts" }],
      ["handover", { task_id: id, goal: "g" }],
    ] as const;

    test("complete_step, run_check, claim_symbol and a task handover refuse another session's task with NOT_YOURS", async () => {
      const { ws, a, b } = workspace();
      const { call } = await connect(ws);
      // Ids repeat across members: both features are task #1, in a and in b.
      const fa = json(await call("start_task", feature(ws, "a", "One"))).task.id;
      const fb = json(await call("start_task", feature(ws, "b", "Two", { actor: S2 }))).task.id;
      expect(fa).toBe(fb);
      for (const [name, args] of calls(fa)) {
        // hq2 owns #1 in b, but a mistyped repo names a's #1.
        expect((await call(name, { ...args, repo: "a", actor: S2 })).text, name).toBe(notYours(fa, "a"));
        expect((await call(name, { ...args, repo: "b", actor: { session_id: "hq1" } })).text, name).toBe(notYours(fb, "b"));
      }
      for (const dir of [a, b]) {
        expect(rows(dir, "SELECT id FROM evidence"), dir).toEqual([]);
        expect(rows(dir, "SELECT id FROM claims"), dir).toEqual([]);
        expect(rows(dir, "SELECT id FROM handovers"), dir).toEqual([]);
      }
      // The right session, in the right member, gets through.
      expect((await call("complete_step", { task_id: fa, step: "plan", evidence: { kind: "note", text: "p" }, repo: "a", actor: HQ })).isError).toBe(false);
      expect((await call("claim_symbol", { task_id: fb, name: "parseMoney", file: "src/m.ts", repo: "b", actor: S2 })).isError).toBe(false);
    });

    test("in a repository session the refusal names the repository's folder", async () => {
      const dir = initedRepo();
      const { call } = await connect(dir);
      const id = JSON.parse((await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: "s1" } })).text).task.id;
      for (const [name, args] of calls(id)) {
        expect((await call(name, { ...args, actor: { session_id: "s2" } })).text, name).toBe(notYours(id, basename(dir)));
      }
      expect(rows(dir, "SELECT id FROM evidence")).toEqual([]);
    });

    test("the CTO's workers and verifier, and a resumed session, still pass", async () => {
      const { ws, a } = workspace();
      const { call } = await connect(ws);
      const f = json(await call("start_task", feature(ws, "a", "One"))).task.id;
      const w = json(await call("start_task", feature(ws, "a", "Part", { parent_task_id: f, cwd: join(a, ".estack", "worktrees", `${f}-one`) }))).task.id;
      const passes = async (name: string, args: Record<string, unknown>, actor: Record<string, unknown>) => {
        const r = await call(name, { ...args, repo: "a", actor });
        expect(r.text, `${name} ${JSON.stringify(actor)}`).not.toMatch(/^NOT_YOURS/);
      };
      for (const actor of [{ session_id: "hq1", agent_id: "W" }, { session_id: "hq1", agent_id: "V" }]) {
        for (const [name, args] of calls(w)) await passes(name, args, actor);
        for (const [name, args] of calls(f)) await passes(name, args, actor);
      }
      // A session bound to the feature (as resume does) passes.
      exec(a, "INSERT INTO task_bindings (task_id, session_id, agent_id, role, bound_at) VALUES (?, 'hq3', NULL, 'cto', 'now')", f);
      for (const [name, args] of calls(f)) await passes(name, args, { session_id: "hq3" });
    });

    test("a task id that does not exist is NO_TASK, not NOT_YOURS", async () => {
      const { call } = await connect(initedRepo());
      for (const [name, args] of calls(99)) {
        expect((await call(name, { ...args, actor: { session_id: "s2" } })).text, name).toBe("NO_TASK: no task with id 99");
      }
    });

    test("a session that took a task over through resume passes", async () => {
      const { call } = await connect(initedRepo());
      const id = JSON.parse((await call("start_task", { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: "s1" } })).text).task.id;
      expect((await call("handover", { task_id: id, goal: "g", actor: { session_id: "s1" } })).isError).toBe(false);
      expect((await call("claim_symbol", { task_id: id, name: "parseMoney", file: "src/m.ts", actor: { session_id: "s2" } })).text).toMatch(/^NOT_YOURS/);
      expect((await call("resume", { task_id: id, actor: { session_id: "s2" } })).isError).toBe(false);
      expect((await call("claim_symbol", { task_id: id, name: "parseMoney", file: "src/m.ts", actor: { session_id: "s2" } })).isError).toBe(false);
    });

    test("the owner's CLI skip and cancel are unaffected", () => {
      const { a } = workspace();
      const e = openEngine(a, { exec: fakeExec({}) });
      const t = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: "hq1" }, cwd: a });
      skipStep(e, { task_id: t.task.id, step: "plan", reason: "r" }, {});
      cancelTask(e, { task_id: t.task.id, reason: "r" }, {});
      expect(e.db.prepare("SELECT status FROM tasks WHERE id = ?").get(t.task.id)).toEqual({ status: "cancelled" });
      e.db.close();
    });
  });
});

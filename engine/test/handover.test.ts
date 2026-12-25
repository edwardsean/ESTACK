import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test } from "vitest";
import { MIGRATION_1, SCHEMA_VERSION, openDb } from "../src/db";
import { openEngine, type Engine } from "../src/engine";
import {
  MAX_COMMITS, MAX_FILES, busyWorkerTasks, consumeHandover, consumeWorkspaceHandover, latestSessionHandover, pendingHandovers,
  saveSessionHandover, saveTaskHandover, saveWorkspaceHandover, sessionTasks, workspaceHandovers,
  type MemberHandover, type SessionHandoverBody, type TaskHandoverBody,
} from "../src/handover";
import { main } from "../src/cli";
import { runHook } from "../src/hooks";
import { createServer } from "../src/mcp";
import { initRepo } from "../src/policy";
import { completeStep, logEvent, noteRefusal, startTask, type EvidenceInput } from "../src/tasks";
import { EngineError, type Actor } from "../src/types";
import { findWorkspace } from "../src/workspace";
import { makeMember, makeRepo, makeWorkspace, fakeExec, tempDir } from "./helpers";

const cto: Actor = { session_id: "s1" };
const worker: Actor = { session_id: "s1", agent_id: "w1" };
const fresh: Actor = { session_id: "s2" };

function setup() {
  const dir = makeRepo();
  initRepo(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "estack init");
  git(dir, "checkout", "-q", "-b", "work");   // tasks work in place on a branch, not on main
  const e = openEngine(dir, { exec: fakeExec({}) });
  return { dir, e };
}
const git = (dir: string, ...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
const note = (text = "ok"): EvidenceInput => ({ kind: "note", text });
const start = (e: Engine, dir: string, actor: Actor = cto, type = "feature") =>
  startTask(e, { title: "t", type, goal: "g", done_check: "d", actor, cwd: dir });
const done = (e: Engine, id: number, step: string, ev: EvidenceInput = note(), actor = cto) =>
  completeStep(e, { task_id: id, step, evidence: ev, actor });
const code = (fn: () => unknown) => { try { fn(); } catch (x) { return (x as EngineError).code; } throw new Error("did not throw"); };

describe("handover storage", () => {
  test("a version-1 database upgrades to 2 and keeps its rows", () => {
    const dir = tempDir("estack-mig-");
    const path = join(dir, "state.db");
    const old = new DatabaseSync(path);
    old.exec(MIGRATION_1);
    old.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '1')").run();
    old.prepare("INSERT INTO events (at, actor, kind, task_id, payload_json) VALUES ('t', 'a', 'k', NULL, '{}')").run();
    old.prepare(`INSERT INTO tasks (id, title, type, goal, done_check, status, branch, cwd, base_sha, created_by, created_at)
      VALUES (1, 't', 'feature', 'g', 'd', 'open', 'main', '/x', 'abc', 's1/main', 't')`).run();
    for (const [i, n] of ["plan", "implement"].entries()) {
      old.prepare("INSERT INTO steps (task_id, name, ordinal, status) VALUES (1, ?, ?, 'pending')").run(n, i);
    }
    old.prepare("INSERT INTO task_bindings (task_id, session_id, agent_id, role, bound_at) VALUES (1, 's1', NULL, 'cto', 't')").run();
    old.close();
    const db = openDb(path);
    expect((db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string }).value).toBe(String(SCHEMA_VERSION));
    expect(SCHEMA_VERSION).toBe(6);
    expect((db.prepare("SELECT COUNT(*) c FROM events").get() as { c: number }).c).toBe(1);
    expect((db.prepare("SELECT COUNT(*) c FROM handovers").get() as { c: number }).c).toBe(0);
    expect((db.prepare("SELECT COUNT(*) c FROM tasks").get() as { c: number }).c).toBe(1);
    expect((db.prepare("SELECT COUNT(*) c FROM steps").get() as { c: number }).c).toBe(2);
    expect((db.prepare("SELECT COUNT(*) c FROM task_bindings").get() as { c: number }).c).toBe(1);
    expect(db.prepare("SELECT title, status FROM tasks").get()).toEqual({ title: "t", status: "open" });
  });
});

describe("handover assembly", () => {
  test("a task handover holds task, steps with evidence summaries, next step, commits and files", () => {
    const { dir, e } = setup();
    const t = start(e, dir);
    done(e, t.task.id, "plan", note("the plan"));
    writeFileSync(join(dir, "a.txt"), "x");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-m", "add a");
    const sha = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "dirty.txt"), "y");
    const h = saveTaskHandover(e, t.task.id, { files: ["z.ts"], decisions: [{ what: "w", why: "y" }], open_questions: ["q?"] }, cto);
    const b = h.body as TaskHandoverBody;
    expect(h.kind).toBe("task");
    expect(h.task_id).toBe(t.task.id);
    expect(h.consumed_by).toBeNull();
    expect(b.task).toMatchObject({ id: t.task.id, title: "t", type: "feature", goal: "g", done_check: "d", branch: "work", base_sha: t.task.base_sha });
    expect(b.steps[0]).toEqual({ name: "plan", status: "done", evidence: [{ kind: "note", ok: true, summary: "the plan" }] });
    expect(b.next_step).toBe("reuse_check");
    expect(b.commits).toEqual([`${sha.slice(0, 7)} add a`]);
    expect(b.files).toEqual(["a.txt", "dirty.txt", "z.ts"]);
    expect(b.decisions).toEqual([{ what: "w", why: "y" }]);
    expect(b.open_questions).toEqual(["q?"]);
    expect(b.from_session).toBe("s1");
    expect(b.auto).toBe(false);
  });

  test("commits and files are capped with a '+N more' marker", () => {
    const { dir, e } = setup();
    const t = start(e, dir);
    for (let i = 0; i < MAX_COMMITS + 2; i++) git(dir, "commit", "--allow-empty", "-m", `c${i}`);
    const files = Array.from({ length: MAX_FILES + 3 }, (_, i) => `f${String(i).padStart(3, "0")}.ts`);
    const b = saveTaskHandover(e, t.task.id, { files }, cto).body as TaskHandoverBody;
    expect(b.commits).toHaveLength(MAX_COMMITS + 1);
    expect(b.commits.at(-1)).toBe("+2 more");
    expect(b.commits[0]).toMatch(/ c31$/);
    expect(b.files).toHaveLength(MAX_FILES + 1);
    expect(b.files.at(-1)).toBe("+3 more");
  });

  test("a git failure leaves commits/files empty with git_error, without throwing", () => {
    const { dir, e } = setup();
    const t = start(e, dir);
    e.db.prepare("UPDATE tasks SET base_sha = 'nonsense' WHERE id = ?").run(t.task.id);
    const b = saveTaskHandover(e, t.task.id, {}, cto).body as TaskHandoverBody;
    expect(b.commits).toEqual([]);
    expect(b.files).toEqual([]);
    expect(typeof b.git_error).toBe("string");
  });

  test("a session handover holds the goal, plan, decisions and every open task of the session", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    const b2 = start(e, dir);
    start(e, dir, fresh);
    const h = saveSessionHandover(e, { goal: "ship it", plan: ["later"], decisions: [{ what: "w", why: "y" }] }, cto);
    const b = h.body as SessionHandoverBody;
    expect(h.kind).toBe("session");
    expect(h.task_id).toBeNull();
    expect(b.goal).toBe("ship it");
    expect(b.plan).toEqual(["later"]);
    expect(b.tasks.map((t) => t.task.id)).toEqual([a.task.id, b2.task.id]);
    expect(sessionTasks(e, "s1")).toHaveLength(2);
    expect(latestSessionHandover(e, "s1")?.id).toBe(h.id);
    expect(latestSessionHandover(e, "nobody")).toBeNull();
  });

  test("a session handover keeps the files the agent lists, and an auto one carries them forward", () => {
    const { dir, e } = setup();
    start(e, dir);
    const h = saveSessionHandover(e, { goal: "g", files: ["docs/arch.md", "a.ts", "docs/arch.md"] }, cto);
    expect((h.body as SessionHandoverBody).files).toEqual(["a.ts", "docs/arch.md"]);
    const auto = saveSessionHandover(e, {}, cto, true);
    expect((auto.body as SessionHandoverBody).files).toEqual(["a.ts", "docs/arch.md"]);
  });

  test("a session handover is refused while a worker is mid-task, and allowed with workers_done", () => {
    const { dir, e } = setup();
    const t = start(e, dir, worker);
    done(e, t.task.id, "plan", note(), worker); done(e, t.task.id, "reuse_check", note(), worker);
    expect(busyWorkerTasks(e, "s1").map((v) => v.task.id)).toEqual([t.task.id]);
    const err = (() => { try { saveSessionHandover(e, { goal: "g" }, cto); } catch (x) { return x as EngineError; } throw new Error("no throw"); })();
    expect(err.code).toBe("BAD_EVIDENCE");
    expect(err.message).toContain(`#${t.task.id} next: implement`);
    expect(saveSessionHandover(e, { goal: "g", workers_done: true }, cto).kind).toBe("session");
    expect(saveSessionHandover(e, { goal: "g" }, cto, true).auto).toBe(true);
  });

  test("an auto session handover carries goal and plan forward from the previous one", () => {
    const { dir, e } = setup();
    start(e, dir);
    saveSessionHandover(e, { goal: "the goal", plan: ["p1"], decisions: [{ what: "w", why: "y" }], open_questions: ["q"] }, cto);
    const auto = saveSessionHandover(e, {}, cto, true);
    const b = auto.body as SessionHandoverBody;
    expect(auto.auto).toBe(true);
    expect(b.goal).toBe("the goal");
    expect(b.plan).toEqual(["p1"]);
    expect(b.decisions).toEqual([{ what: "w", why: "y" }]);
    expect(b.open_questions).toEqual(["q"]);
    expect(b.tasks).toHaveLength(1);
  });

  test("pending lists session handovers and task handovers not covered by a newer session handover", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    const b = start(e, dir);
    saveTaskHandover(e, a.task.id, {}, cto);
    const tb = saveTaskHandover(e, b.task.id, {}, cto);
    expect(pendingHandovers(e)).toHaveLength(2);
    const s1 = saveSessionHandover(e, { goal: "1" }, cto);
    expect(pendingHandovers(e).map((h) => h.id)).toEqual([s1.id]);
    const s2 = saveSessionHandover(e, { goal: "2" }, cto);
    expect(pendingHandovers(e).map((h) => h.id)).toEqual([s2.id]);
    const later = saveTaskHandover(e, a.task.id, {}, cto);
    expect(pendingHandovers(e).map((h) => h.id).sort()).toEqual([s2.id, later.id].sort());
    expect(tb.id).toBeLessThan(s2.id);
  });

  test("resuming a session handover binds the new session to every open task in it", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    const b = start(e, dir);
    const h = saveSessionHandover(e, { goal: "g" }, cto);
    const r = consumeHandover(e, fresh);
    expect(r.handover?.id).toBe(h.id);
    expect(r.handover?.consumed_by).toBe("s2/main");
    expect(r.views.map((v) => v.task.id)).toEqual([a.task.id, b.task.id]);
    const rows = e.db.prepare("SELECT role, agent_id FROM task_bindings WHERE session_id = 's2'").all();
    expect(rows).toEqual([{ role: "cto", agent_id: null }, { role: "cto", agent_id: null }]);
    expect(e.db.prepare("SELECT COUNT(*) c FROM events WHERE kind = 'resumed'").get()).toEqual({ c: 1 });
    expect(code(() => consumeHandover(e, { session_id: "s3" }))).toBe("NO_TASK");
    // binding is not duplicated on a second resume by the same session
    saveSessionHandover(e, { goal: "g" }, cto);
    consumeHandover(e, fresh);
    expect((e.db.prepare("SELECT COUNT(*) c FROM task_bindings WHERE session_id = 's2'").get() as { c: number }).c).toBe(2);
  });

  test("resuming a task handover binds one task; on a closed task it is TASK_CLOSED", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    const b = start(e, dir);
    const h = saveTaskHandover(e, a.task.id, {}, cto);
    const r = consumeHandover(e, { session_id: "s2", agent_id: "w9" }, { task_id: a.task.id });
    expect(r.handover?.id).toBe(h.id);
    expect(r.views.map((v) => v.task.id)).toEqual([a.task.id]);
    expect(e.db.prepare("SELECT role FROM task_bindings WHERE session_id = 's2'").all()).toEqual([{ role: "worker" }]);
    // no handover waiting for b, but it is open: still binds, handover null
    expect(consumeHandover(e, fresh, { task_id: b.task.id }).handover).toBeNull();
    e.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(b.task.id);
    expect(code(() => consumeHandover(e, fresh, { task_id: b.task.id }))).toBe("TASK_CLOSED");
  });

  test("resuming with nothing waiting is NO_TASK", () => {
    const { e } = setup();
    expect(code(() => consumeHandover(e, fresh))).toBe("NO_TASK");
  });

  test("consuming a session handover consumes the older ones it supersedes", () => {
    const { dir, e } = setup();
    start(e, dir);
    saveSessionHandover(e, { goal: "1" }, cto);
    const h2 = saveSessionHandover(e, { goal: "2" }, cto);
    expect(consumeHandover(e, fresh).handover?.id).toBe(h2.id);
    expect(pendingHandovers(e)).toEqual([]);
    expect(code(() => consumeHandover(e, { session_id: "s3" }))).toBe("NO_TASK");
  });

  test("a task handover covered by a consumed session handover does not reappear", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    saveTaskHandover(e, a.task.id, {}, cto);
    saveSessionHandover(e, { goal: "g" }, cto);
    consumeHandover(e, fresh);
    expect(pendingHandovers(e)).toEqual([]);
  });

  test("a refused edit is no work: the handover still waits", () => {
    const { e } = setup();
    const h = saveSessionHandover(e, { goal: "g", plan: ["next"] }, cto);
    const before = pendingHandovers(e).map((x) => x.id);
    expect(before).toEqual([h.id]);
    noteRefusal(e, cto, "edit_denied", { path: "src/a.ts", reason: "no_task", checkout: "." });
    expect(pendingHandovers(e).map((x) => x.id)).toEqual(before);
    logEvent(e, cto, "evidence", null, {});
    expect(pendingHandovers(e)).toEqual([]);
  });

  test("consuming a task handover consumes the older ones for the same task", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    saveTaskHandover(e, a.task.id, {}, cto);
    saveTaskHandover(e, a.task.id, {}, cto);
    consumeHandover(e, fresh, { task_id: a.task.id });
    expect(pendingHandovers(e)).toEqual([]);
  });

  test("a resumed session's auto handover carries goal and plan from the handover it consumed", () => {
    const { dir, e } = setup();
    start(e, dir);
    saveSessionHandover(e, { goal: "G", plan: ["P"] }, cto);
    consumeHandover(e, fresh);
    const b = saveSessionHandover(e, {}, fresh, true).body as SessionHandoverBody;
    expect(b.goal).toBe("G");
    expect(b.plan).toEqual(["P"]);
  });

  test("C1 a session handover is no longer pending once its session owns no open task and its plan is empty", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    saveSessionHandover(e, { goal: "ship X" }, cto);
    saveSessionHandover(e, {}, cto, true);
    expect(pendingHandovers(e, undefined, { includeAuto: true })).toHaveLength(1);
    e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(a.task.id);
    expect(pendingHandovers(e, undefined, { includeAuto: true })).toEqual([]);
    expect(code(() => consumeHandover(e, fresh))).toBe("NO_TASK");
    // with plan items left it is still worth resuming
    saveSessionHandover(e, { goal: "ship X", plan: ["do Y"] }, cto);
    expect(pendingHandovers(e)).toHaveLength(1);
  });

  test("a finished session's handover with plan items left is not pending once that session logged events after it", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    saveSessionHandover(e, { goal: "ship X", plan: ["do Y"] }, cto);
    expect(pendingHandovers(e)).toHaveLength(1);
    // the old session keeps working and closes its task
    e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(a.task.id);
    logEvent(e, cto, "step_done", a.task.id, { step: "ship", closed: true });
    expect(pendingHandovers(e)).toEqual([]);
    expect(code(() => consumeHandover(e, fresh))).toBe("NO_TASK");
  });

  test("a plan-only session handover stays pending while its session is quiet, until it is 24 h old", () => {
    const { dir } = setup();
    const clock = { t: Date.parse("2026-11-27T00:00:00Z") };
    const e = openEngine(dir, { exec: fakeExec({}), now: () => new Date(clock.t) });
    saveSessionHandover(e, { goal: "ship X", plan: ["do Y"] }, cto);
    clock.t += 23 * 3600 * 1000;
    expect(pendingHandovers(e)).toHaveLength(1);
    clock.t += 2 * 3600 * 1000;
    expect(pendingHandovers(e)).toEqual([]);
  });

  test("a session handover with open tasks stays pending even when its session logged events after it", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    saveSessionHandover(e, { goal: "ship X" }, cto);
    logEvent(e, cto, "evidence", a.task.id, { step: "plan" });
    expect(pendingHandovers(e)).toHaveLength(1);
  });

  test("I1 resuming a session handover binds every open task the old session owns now, and rebuilds the task part live", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    const h = saveSessionHandover(e, { goal: "G", plan: ["P"] }, cto, true);
    const b = start(e, dir);
    done(e, a.task.id, "plan");
    const r = consumeHandover(e, fresh, { handover_id: h.id });
    expect(r.handover?.id).toBe(h.id);
    expect(r.views.map((v) => v.task.id)).toEqual([a.task.id, b.task.id]);
    const body = r.handover?.body as SessionHandoverBody;
    expect(body.goal).toBe("G");
    expect(body.plan).toEqual(["P"]);
    expect(body.tasks.map((t) => t.task.id)).toEqual([a.task.id, b.task.id]);
    expect(body.tasks[0].next_step).toBe("reuse_check");
    expect(sessionTasks(e, "s2").map((v) => v.task.id)).toEqual([a.task.id, b.task.id]);
  });

  test("I2 resume with handover_id consumes exactly that handover", () => {
    const { dir, e } = setup();
    start(e, dir);
    const older = saveSessionHandover(e, { goal: "A goal" }, cto);
    start(e, dir, { session_id: "C" });
    const newer = saveSessionHandover(e, { goal: "C goal" }, { session_id: "C" });
    expect(pendingHandovers(e).map((h) => h.id)).toEqual([older.id, newer.id]);
    const r = consumeHandover(e, { session_id: "N" }, { handover_id: older.id });
    expect(r.handover?.id).toBe(older.id);
    expect((r.handover?.body as SessionHandoverBody).goal).toBe("A goal");
    expect(pendingHandovers(e).map((h) => h.id)).toEqual([newer.id]);
    expect(code(() => consumeHandover(e, { session_id: "M" }, { handover_id: older.id }))).toBe("NO_TASK");
    expect(code(() => consumeHandover(e, { session_id: "M" }, { handover_id: 999 }))).toBe("NO_TASK");
  });

  test("I2 resume with handover_id of a task handover on a closed task is TASK_CLOSED", () => {
    const { dir, e } = setup();
    const a = start(e, dir);
    const h = saveTaskHandover(e, a.task.id, {}, cto);
    e.db.prepare("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(a.task.id);
    expect(code(() => consumeHandover(e, fresh, { handover_id: h.id }))).toBe("TASK_CLOSED");
  });

  test("M5 the busy-worker refusal explains that a worker task with no test step counts until it closes", () => {
    const { dir, e } = setup();
    const t = start(e, dir, worker, "spike");
    const err = (() => { try { saveSessionHandover(e, { goal: "g" }, cto); } catch (x) { return x as EngineError; } throw new Error("no throw"); })();
    expect(err.message).toContain(`#${t.task.id} next: explore`);
    expect(err.message).toContain("(a worker-bound task with no test step counts as busy until it closes; pass workers_done if the workers are finished)");
  });
});

describe("handover scoping by checkout", () => {
  const A: Actor = { session_id: "sA" };
  const M: Actor = { session_id: "sM" };
  function twoCheckouts() {
    const { dir, e } = setup();
    const wt = join(tempDir("estack-wt-"), "a");
    git(dir, "worktree", "add", "-q", wt, "-b", "feat-a");
    return { dir, e, wt: realpathSync(wt) };
  }
  const message = (fn: () => unknown) => { try { fn(); } catch (x) { return (x as Error).message; } throw new Error("did not throw"); };

  test("a handover records the checkout it was saved from", () => {
    const { dir, e, wt } = twoCheckouts();
    const t = start(e, wt, A);
    expect(saveSessionHandover(e, { goal: "a" }, A, false, wt).checkout).toBe(wt);
    expect(saveTaskHandover(e, t.task.id, {}, A).checkout).toBe(wt);
    expect(saveSessionHandover(e, { goal: "m", plan: ["p"] }, M, false, dir).checkout).toBe(dir);
  });

  test("pending handovers can be scoped to one checkout", () => {
    const { dir, e, wt } = twoCheckouts();
    start(e, wt, A);
    const a = saveSessionHandover(e, { goal: "a" }, A, true, wt);
    const m = saveSessionHandover(e, { goal: "m", plan: ["p"] }, M, false, dir);
    const all = { includeAuto: true };
    expect(pendingHandovers(e, wt, all).map((h) => h.id)).toEqual([a.id]);
    expect(pendingHandovers(e, dir, all).map((h) => h.id)).toEqual([m.id]);
    expect(pendingHandovers(e, undefined, all).map((h) => h.id)).toEqual([a.id, m.id]);
    expect(pendingHandovers(e).map((h) => h.id)).toEqual([m.id]);
  });

  test("resume with no handover named takes only this checkout's", () => {
    const { dir, e, wt } = twoCheckouts();
    start(e, wt, A);
    // main's is older, so a repo-wide "newest" would wrongly pick the worktree's
    const m = saveSessionHandover(e, { goal: "m", plan: ["p"] }, M, false, dir);
    const a = saveSessionHandover(e, { goal: "a" }, A, false, wt);
    expect(consumeHandover(e, { session_id: "new-main" }, {}, dir).handover?.id).toBe(m.id);
    expect(consumeHandover(e, { session_id: "new-wt" }, {}, wt).handover?.id).toBe(a.id);
  });

  test("resume with no handover named refuses when several are waiting in this checkout", () => {
    const { dir, e } = twoCheckouts();
    const one = saveSessionHandover(e, { goal: "one", plan: ["p"] }, M, false, dir);
    const two = saveSessionHandover(e, { goal: "two", plan: ["q"] }, A, false, dir);
    expect(code(() => consumeHandover(e, fresh, {}, dir))).toBe("NO_TASK");
    expect(message(() => consumeHandover(e, fresh, {}, dir))).toContain(`#${one.id}, #${two.id}; pass handover_id`);
    expect(consumeHandover(e, fresh, { handover_id: one.id }, dir).handover?.id).toBe(one.id);
  });

  test("an old handover with no recorded checkout counts as the main checkout's", () => {
    const { dir, e, wt } = twoCheckouts();
    const t = start(e, wt, A);
    saveSessionHandover(e, { goal: "m", plan: ["p"] }, M, false, dir);
    saveTaskHandover(e, t.task.id, {}, A);
    e.db.prepare("UPDATE handovers SET checkout = NULL").run();
    expect(pendingHandovers(e, dir).map((h) => h.kind)).toEqual(["session"]);
    expect(pendingHandovers(e, wt).map((h) => h.kind)).toEqual(["task"]);
  });
});

describe("HQ handover and resume", () => {
  const deps = { exec: fakeExec({}) };
  const HQ1: Actor = { session_id: "hq1-session" };
  const HQ2: Actor = { session_id: "hq2-session" };
  const NEW: Actor = { session_id: "hq-new" };
  const inRepo = <T,>(dir: string, fn: (e: Engine) => T): T => {
    const e = openEngine(dir, deps);
    try { return fn(e); } finally { e.db.close(); }
  };
  const rows = (dir: string, sql: string, ...p: string[]) => inRepo(dir, (e) => e.db.prepare(sql).all(...p) as Record<string, any>[]);
  const handovers = (dir: string) => rows(dir, "SELECT * FROM handovers ORDER BY id");
  const savedEvents = (dir: string) =>
    rows(dir, "SELECT payload_json FROM events WHERE kind = 'handover_saved' ORDER BY id").map((r) => JSON.parse(r.payload_json));
  /** A feature an HQ session starts in a member: in its own worktree, as start_task from HQ makes it. */
  const feature = (ws: string, dir: string, actor: Actor, title = "t") =>
    inRepo(dir, (e) => startTask(e, { title, type: "feature", goal: "g", done_check: "d", actor, cwd: dir, worktree: true, workspace: ws }).task);
  const labels = (xs: MemberHandover[]) => xs.map((x) => `${x.repo} #${x.handover.id}`);
  const message = (fn: () => unknown) => { try { fn(); } catch (x) { return (x as Error).message; } throw new Error("did not throw"); };
  const sessionStart = (start: string, session_id: string) => {
    const r = runHook("session-start", { hook_event_name: "SessionStart", session_id, cwd: start, source: "clear" }, { ...deps, projectDir: start }) as any;
    return r.hookSpecificOutput.additionalContext as string;
  };

  test("an HQ session handover is written into each member it works in, with handover_saved in each", () => {
    const { ws, a, b, c } = makeWorkspace();
    const d = makeMember(ws, "d", true);
    const w = findWorkspace(ws)!;
    const fa = feature(ws, a, HQ1, "Cart");
    const fb = feature(ws, b, HQ1, "Cart API");
    feature(ws, b, HQ2, "Theirs");
    const input = { goal: "ship the cart", plan: ["write the docs"], decisions: [{ what: "one key", why: "the studio links them" }], open_questions: ["which port?"] };
    const out = saveWorkspaceHandover(w, deps, input, HQ1, false);
    expect(out.map((x) => x.repo)).toEqual(["a", "b"]);
    for (const [dir, f, x] of [[a, fa, out[0]], [b, fb, out[1]]] as const) {
      const all = handovers(dir);
      expect(all).toHaveLength(1);
      expect(all[0]).toMatchObject({ id: x.handover.id, kind: "session", task_id: null, from_session: HQ1.session_id, checkout: ws, auto: 0, consumed_at: null });
      const body = JSON.parse(all[0].body_json) as SessionHandoverBody;
      expect(body).toMatchObject(input);
      expect(body.tasks.map((t) => t.task.id)).toEqual([f.id]);
      expect(x.handover.body).toEqual(body);
      expect(savedEvents(dir)).toEqual([{ id: all[0].id, kind: "session", auto: false }]);
    }
    // d is set up, but the session holds nothing there; c has no estack.
    expect(handovers(d)).toEqual([]);
    expect(savedEvents(d)).toEqual([]);
    expect(existsSync(join(c, ".estack"))).toBe(false);
  });

  test("with no tasks, an HQ handover goes into every set-up member", () => {
    const { ws, a, b, c } = makeWorkspace();
    const w = findWorkspace(ws)!;
    feature(ws, a, HQ2);   // another session's task is not this one's
    const input = { goal: "plan the cart", plan: ["start it in a"] };
    const out = saveWorkspaceHandover(w, deps, input, HQ1, false);
    expect(out.map((x) => x.repo)).toEqual(["a", "b"]);
    for (const [dir, x] of [[a, out[0]], [b, out[1]]] as const) {
      const [row] = handovers(dir);
      expect(row).toMatchObject({ id: x.handover.id, kind: "session", from_session: HQ1.session_id, checkout: ws });
      expect(JSON.parse(row.body_json)).toMatchObject({ ...input, tasks: [] });
      expect(savedEvents(dir)).toEqual([{ id: row.id, kind: "session", auto: false }]);
    }
    expect(existsSync(join(c, ".estack"))).toBe(false);
    // Both rows wait as one session's handover.
    expect(labels(workspaceHandovers(w, deps))).toEqual(labels(out));
  });

  test("an HQ handover is refused while a worker is mid-task in any member, and nothing is written anywhere", () => {
    const { ws, a, b } = makeWorkspace();
    const w = findWorkspace(ws)!;
    feature(ws, a, HQ1);
    const busy = inRepo(b, (e) => startTask(e, { title: "w", type: "feature", goal: "g", done_check: "d", actor: { ...HQ1, agent_id: "w1" }, cwd: b }).task);
    const refuse = () => saveWorkspaceHandover(w, deps, { goal: "g" }, HQ1, false);
    expect(code(refuse)).toBe("BAD_EVIDENCE");
    expect(message(refuse)).toBe(`workers are still mid-task: b #${busy.id} next: plan; wait for them or pass workers_done`);
    for (const dir of [a, b]) expect(handovers(dir), dir).toEqual([]);
    expect(saveWorkspaceHandover(w, deps, { goal: "g", workers_done: true }, HQ1, false).map((x) => x.repo)).toEqual(["a", "b"]);
  });

  test("when one member's write fails after another's succeeded, the error names where the handover was saved", () => {
    const { ws, a, b } = makeWorkspace();
    const w = findWorkspace(ws)!;
    feature(ws, a, HQ1);
    feature(ws, b, HQ1);
    inRepo(b, (e) => e.db.exec("CREATE TRIGGER no_room BEFORE INSERT ON handovers BEGIN SELECT RAISE(ABORT, 'disk is full'); END"));
    expect(message(() => saveWorkspaceHandover(w, deps, { goal: "g" }, HQ1, false)))
      .toBe("b: disk is full (the handover was saved in a, and stays there)");
    expect(handovers(a)).toHaveLength(1);
    expect(handovers(b)).toEqual([]);
  });

  /** The MCP server of a session started in the workspace folder. */
  async function hqServer(ws: string) {
    const server = createServer(ws, deps);
    const client = new Client({ name: "test", version: "0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      return { isError: r.isError === true, text: r.content[0].text };
    };
    const json = async (name: string, args: Record<string, unknown>) => {
      const r = await call(name, args);
      expect(r.isError, r.text).toBe(false);
      return JSON.parse(r.text);
    };
    const start = (repo: string, title: string, actor: Actor = HQ1) => json("start_task", { repo, title, type: "feature", goal: "g", done_check: "d", cwd: ws, actor });
    return { call, json, start };
  }
  const rowLabels = (hs: { repo: string; id: number }[]) => hs.map((h) => `${h.repo} #${h.id}`);

  test("resume with one member's handover id picks up the whole session's tasks in both members", async () => {
    const { ws, a, b } = makeWorkspace();
    const { call, json, start } = await hqServer(ws);
    const fa = await start("a", "Cart");
    const fb = await start("b", "Cart API");
    const saved = await json("handover", { goal: "ship the cart", plan: ["docs"], cwd: ws, actor: HQ1 });
    expect(saved.handovers.map((h: any) => [h.repo, h.kind, h.checkout])).toEqual([["a", "session", ws], ["b", "session", ws]]);
    expect(saved.next).toBe("Handover saved. Tell the owner: run /clear; the new session will load this automatically.");
    const [ha, hb] = saved.handovers;

    const r = await json("resume", { repo: "b", handover_id: hb.id, cwd: ws, actor: NEW });
    expect(r.handovers.map((h: any) => [h.repo, h.id, h.consumed_by])).toEqual([["a", ha.id, "hq-new/main"], ["b", hb.id, "hq-new/main"]]);
    expect(r.views.map((v: any) => [v.repo, v.task.id])).toEqual([["a", fa.task.id], ["b", fb.task.id]]);
    expect(r.instructions).toBe(
      `Re-read every file listed in the handover before changing anything; do not trust a summary of code. Goal: ship the cart. Next: a #${fa.task.id} plan, b #${fb.task.id} plan.`);
    for (const [dir, f] of [[a, fa], [b, fb]] as const) {
      expect(rows(dir, "SELECT task_id, role FROM task_bindings WHERE session_id = ?", NEW.session_id), dir).toEqual([{ task_id: f.task.id, role: "cto" }]);
      expect(rows(dir, "SELECT consumed_by FROM handovers")).toEqual([{ consumed_by: "hq-new/main" }]);
      expect(rows(dir, "SELECT payload_json FROM events WHERE kind = 'resumed'").map((x) => JSON.parse(x.payload_json)))
        .toEqual([{ handover: dir === a ? ha.id : hb.id, tasks: [f.task.id] }]);
    }
    // The new session holds the work now: it may change the tasks, and nothing is left to resume.
    await json("complete_step", { repo: "b", task_id: fb.task.id, step: "plan", evidence: { kind: "note", text: "the plan" }, actor: NEW });
    expect((await call("resume", { cwd: ws, actor: { session_id: "later" } })).text).toBe(`NO_TASK: no workspace handover waiting in ${ws}`);
  });

  test("two HQ sessions' handovers are listed, never auto-resumed", () => {
    const { ws, a, b } = makeWorkspace();
    const w = findWorkspace(ws)!;
    const f1a = feature(ws, a, HQ1);
    const f1b = feature(ws, b, HQ1);
    feature(ws, b, HQ2);
    const one = saveWorkspaceHandover(w, deps, { goal: "cart" }, HQ1, false);
    const two = saveWorkspaceHandover(w, deps, { goal: "search" }, HQ2, false);
    expect(labels(one)).toEqual(["a #1", "b #1"]);
    expect(labels(two)).toEqual(["b #2"]);
    expect(labels(workspaceHandovers(w, deps))).toEqual(["a #1", "b #1", "b #2"]);
    const refuse = () => consumeWorkspaceHandover(w, deps, NEW, {});
    expect(code(refuse)).toBe("BAD_INPUT");
    expect(message(refuse)).toBe(
      "several sessions' handovers are waiting: a #1, b #1 (from hq1-sess, goal: cart); b #2 (from hq2-sess, goal: search); pass repo and handover_id (ask the owner which)");
    const text = sessionStart(ws, NEW.session_id);
    expect(text).not.toContain("Call the resume tool now");
    expect(text).toContain("estack: workspace handovers are waiting; resume one only when the owner or the studio names it (resume with repo and handover_id).");
    expect(text.split("\n").filter((l) => / from hq[12]-sess \d+s ago goal: /.test(l))).toEqual([
      expect.stringMatching(/^a #1, b #1 from hq1-sess \d+s ago goal: cart$/),
      expect.stringMatching(/^b #2 from hq2-sess \d+s ago goal: search$/),
    ]);
    // The owner picks HQ 1's: both its rows are taken, and HQ 2's is untouched.
    const r = consumeWorkspaceHandover(w, deps, NEW, { repo: "b", handover_id: one[1].handover.id });
    expect(labels(r.handovers)).toEqual(["a #1", "b #1"]);
    expect(r.views.map((v) => [v.repo, v.view.task.id])).toEqual([["a", f1a.id], ["b", f1b.id]]);
    expect(rows(b, "SELECT id, consumed_at FROM handovers WHERE from_session = ?", HQ2.session_id)).toEqual([{ id: two[0].handover.id, consumed_at: null }]);
    expect(rows(b, "SELECT task_id FROM task_bindings WHERE session_id = ?", NEW.session_id)).toEqual([{ task_id: f1b.id }]);
    expect(labels(workspaceHandovers(w, deps))).toEqual(["b #2"]);
    // A handover id names one repository's row, so it comes with repo; a row that isn't waiting is NO_TASK.
    expect(code(() => consumeWorkspaceHandover(w, deps, NEW, { handover_id: 2 }))).toBe("BAD_INPUT");
    expect(message(() => consumeWorkspaceHandover(w, deps, NEW, { repo: "a", handover_id: 1 }))).toBe("no workspace handover #1 waiting in a");
  });

  test("a repository session in a member is not offered an HQ handover", () => {
    const { ws, a } = makeWorkspace();
    const w = findWorkspace(ws)!;
    feature(ws, a, HQ1);
    saveWorkspaceHandover(w, deps, { goal: "cart" }, HQ1, false);
    const inA = sessionStart(a, "in-a");
    expect(inA).toContain("estack: this repository is opted in");
    expect(inA).not.toContain("handover");
    expect(code(() => inRepo(a, (e) => consumeHandover(e, { session_id: "in-a" }, {}, a)))).toBe("NO_TASK");
    // Nor is an HQ session offered a repository session's.
    inRepo(a, (e) => {
      startTask(e, { title: "solo", type: "feature", goal: "g", done_check: "d", actor: { session_id: "solo" }, cwd: a });
      saveSessionHandover(e, { goal: "solo work" }, { session_id: "solo" }, false, a);
    });
    expect(workspaceHandovers(w, deps).map((x) => x.handover.from_session)).toEqual([HQ1.session_id]);
    const hq = sessionStart(ws, NEW.session_id);
    expect(hq).toMatch(/^a #1 from hq1-sess \d+s ago goal: cart$/m);
    expect(hq).not.toContain("solo work");
  });

  test("a workspace save supersedes the session's older waiting rows in members it doesn't write to", async () => {
    const { ws, a, b } = makeWorkspace();
    const w = findWorkspace(ws)!;
    const { json, start } = await hqServer(ws);
    // (1) No task yet: the plan goes into both members.
    expect(rowLabels((await json("handover", { goal: "G1", plan: ["P"], cwd: ws, actor: HQ1 })).handovers)).toEqual(["a #1", "b #1"]);
    // (2) A task in b and a new goal: only b gets a row, and a's older row stops waiting, as an older handover does in one repository.
    await start("b", "T1");
    expect(rowLabels((await json("handover", { goal: "G2", cwd: ws, actor: HQ1 })).handovers)).toEqual(["b #2"]);
    expect(rows(a, "SELECT id, consumed_by FROM handovers")).toEqual([{ id: 1, consumed_by: "hq1-session/main" }]);
    expect(rows(a, "SELECT consumed_at FROM handovers")[0].consumed_at).not.toBeNull();
    expect(labels(workspaceHandovers(w, deps))).toEqual(["b #2"]);
    expect(rows(b, "SELECT id, consumed_at FROM handovers ORDER BY id")).toEqual([{ id: 1, consumed_at: null }, { id: 2, consumed_at: null }]);
    // SessionStart and resume speak of G2.
    expect(sessionStart(ws, NEW.session_id)).toMatch(/^b #2 from hq1-sess \d+s ago goal: G2$/m);
    const r = await json("resume", { cwd: ws, actor: NEW });
    expect(rowLabels(r.handovers)).toEqual(["b #2"]);
    expect(r.instructions).toContain("Goal: G2.");
  });

  test("a group whose rows come from different saves is shown and resumed by its newest row", async () => {
    const { ws, a } = makeWorkspace();
    const w = findWorkspace(ws)!;
    const { json, start } = await hqServer(ws);
    await json("handover", { goal: "G1", plan: ["P"], cwd: ws, actor: HQ1 });
    await start("b", "T1");
    await json("handover", { goal: "G2", cwd: ws, actor: HQ1 });
    // An older row the second save could not supersede (a member it could not open then) still waits beside the newer one.
    inRepo(a, (e) => e.db.prepare("UPDATE handovers SET consumed_by = NULL, consumed_at = NULL").run());
    expect(labels(workspaceHandovers(w, deps))).toEqual(["a #1", "b #2"]);
    expect(sessionStart(ws, NEW.session_id)).toMatch(/^a #1, b #2 from hq1-sess \d+s ago goal: G2$/m);
    // With another session's handover waiting too, the refusal lists this group by its newest row.
    saveWorkspaceHandover(w, deps, { goal: "theirs", plan: ["Q"] }, HQ2, false);
    expect(message(() => consumeWorkspaceHandover(w, deps, NEW, {})))
      .toContain("a #1, b #2 (from hq1-sess, goal: G2); a #2, b #3 (from hq2-sess, goal: theirs)");
    const r = await json("resume", { repo: "a", handover_id: 1, cwd: ws, actor: NEW });
    expect(rowLabels(r.handovers)).toEqual(["a #1", "b #2"]);
    expect(r.instructions).toContain("Goal: G2.");
  });
});

describe("handover offers go only where they belong", () => {
  const S1: Actor = { session_id: "s1" };
  const S2: Actor = { session_id: "s2" };
  const ctx = (dir: string, session_id: string, source: string) =>
    (runHook("session-start", { hook_event_name: "SessionStart", session_id, cwd: dir, source }, { exec: fakeExec({}), projectDir: dir }) as any)
      .hookSpecificOutput.additionalContext as string;
  const precompact = (dir: string, session_id: string) =>
    runHook("pre-compact", { hook_event_name: "PreCompact", trigger: "auto", session_id, cwd: dir }, { exec: fakeExec({}), projectDir: dir });

  test("an automatic handover is not offered to another session", () => {
    const { dir, e } = setup();
    start(e, dir, S1);
    precompact(dir, "s1");
    const text = ctx(dir, "s2", "startup");
    expect(text).not.toContain("call the resume tool");
    expect(text).not.toContain("Call the resume tool");
    expect(text).not.toContain("handover");
  });

  test("an automatic handover still restores its own session", () => {
    const { dir, e } = setup();
    start(e, dir, S1);
    precompact(dir, "s1");
    expect(ctx(dir, "s1", "compact")).toContain("context was compacted");
  });

  test("estack handovers lists automatic rows", () => {
    const { dir, e } = setup();
    start(e, dir, S1);
    precompact(dir, "s1");
    let out = "";
    main(["handovers"], { cwd: dir, env: {}, out: (x) => (out += x), err: () => {}, exec: fakeExec({}) });
    expect(out).toContain("auto");
  });

  test("an automatic row resumes by id", () => {
    const { dir, e } = setup();
    const t = start(e, dir, S1);
    const h = saveSessionHandover(e, { goal: "g" }, S1, true, dir);
    const r = consumeHandover(e, S2, { handover_id: h.id });
    expect(r.views.map((v) => v.task.id)).toEqual([t.task.id]);
    expect(e.db.prepare("SELECT task_id FROM task_bindings WHERE session_id = 's2'").all()).toEqual([{ task_id: t.task.id }]);
  });

  test("a quiet manual handover in a repository is still offered", () => {
    const { dir, e } = setup();
    start(e, dir, S1);
    saveSessionHandover(e, { goal: "g" }, S1, false, dir);
    expect(ctx(dir, "s2", "startup")).toContain("Call the resume tool now");
  });

  test("HQ is never told to resume on its own", () => {
    const { ws, a } = makeWorkspace();
    const clock = { t: Date.now() };
    const deps = { exec: fakeExec({}), now: () => new Date(clock.t) };
    const w = findWorkspace(ws)!;
    const hq1: Actor = { session_id: "hq1-session" };
    const eA = openEngine(a, deps);
    startTask(eA, { title: "t", type: "feature", goal: "g", done_check: "d", actor: hq1, cwd: a, worktree: true, workspace: ws });
    eA.db.close();
    const [row] = saveWorkspaceHandover(w, deps, { goal: "cart" }, hq1, false);
    clock.t += 11 * 60 * 1000;
    const r = runHook("session-start", { hook_event_name: "SessionStart", session_id: "hq2-session", cwd: ws, source: "startup" },
      { ...deps, projectDir: ws }) as any;
    const text = r.hookSpecificOutput.additionalContext as string;
    expect(text).not.toContain("Call the resume tool now");
    expect(text).toContain(`a #${row.handover.id} from hq1-sess`);
    expect(text).toContain("estack: workspace handovers are waiting; resume one only when the owner or the studio names it (resume with repo and handover_id).");
  });

  test("an older manual handover the session's automatic one replaced is not offered", () => {
    const { dir } = setup();
    const clock = { t: Date.parse("2026-12-05T00:00:00Z") };
    const deps = { exec: fakeExec({}), now: () => new Date(clock.t) };
    const e = openEngine(dir, deps);
    const t = start(e, dir, S1);
    saveSessionHandover(e, { goal: "old" }, S1, false, dir);
    logEvent(e, S1, "evidence", t.task.id, { step: "plan" });
    e.db.close();
    precompact(dir, "s1");
    clock.t += 11 * 60 * 1000;
    const out = (runHook("session-start", { hook_event_name: "SessionStart", session_id: "s2", cwd: dir, source: "startup" },
      { ...deps, projectDir: dir }) as any).hookSpecificOutput.additionalContext as string;
    expect(out).not.toContain("Call the resume tool now");
    expect(out).not.toContain("goal: old");
  });

  test("a manual task handover covered by a newer automatic session row is not offered", () => {
    const { dir, e } = setup();
    const t = start(e, dir, S1);
    saveTaskHandover(e, t.task.id, {}, S1);
    saveSessionHandover(e, { goal: "g" }, S1, true, dir);
    expect(pendingHandovers(e)).toEqual([]);
  });

  test("resume with a feature's task_id binds its open workers", () => {
    const { dir, e } = setup();
    const f = start(e, dir, S1);
    const worker = (title: string) =>
      startTask(e, { title, type: "feature", goal: "g", done_check: "d", actor: S1, cwd: dir, worktree: true, parent_task_id: f.task.id }).task;
    const w1 = worker("w1");
    const w2 = worker("w2");
    const w3 = worker("w3");
    e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(w3.id);
    const r = consumeHandover(e, { session_id: "s9" }, { task_id: f.task.id });
    expect(r.views.map((v) => v.task.id)).toEqual([f.task.id, w1.id, w2.id]);
    const bound = e.db.prepare("SELECT task_id FROM task_bindings WHERE session_id = 's9' ORDER BY task_id").all();
    expect(bound).toEqual([f.task.id, w1.id, w2.id].map((task_id) => ({ task_id })));
  });
});

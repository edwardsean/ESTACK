import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { openEngine } from "../src/engine";
import { placeOf, startFolder, withEngine, workspaceStatus } from "../src/place";
import { initRepo } from "../src/policy";
import { insertEvidence, startTask } from "../src/tasks";
import { findWorkspace, WORKSPACE_MARKER } from "../src/workspace";
import { checkEdit, activeClaims } from "../src/claims";
import { fakeExec, makeRepo, tempDir } from "./helpers";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

/** A workspace folder with repos `a` (set up) and `b` (not). */
function makeWorkspace(marker = true): { ws: string; a: string; b: string } {
  const ws = realpathSync(tempDir("estack-ws-"));
  for (const n of ["a", "b"]) {
    const d = join(ws, n);
    mkdirSync(d);
    git(d, "init", "-b", "main");
    git(d, "config", "user.name", "T");
    git(d, "config", "user.email", "t@example.com");
    git(d, "commit", "--allow-empty", "-m", "init");
  }
  initRepo(join(ws, "a"));
  if (marker) writeFileSync(join(ws, WORKSPACE_MARKER), "version: 1\n");
  return { ws, a: join(ws, "a"), b: join(ws, "b") };
}

test("placeOf: a set-up repo, a member without estack inside a workspace, the workspace root, another folder in it, and an unmarked folder", () => {
  const { ws, a, b } = makeWorkspace();
  const plain = realpathSync(makeRepo());
  initRepo(plain);
  expect(placeOf(a)).toMatchObject({ kind: "repo", root: a, set_up: true, workspace: { root: ws } });
  expect(placeOf(b)).toMatchObject({ kind: "repo", root: b, set_up: false, workspace: { root: ws } });
  expect(placeOf(ws)).toMatchObject({ kind: "hq", workspace: { root: ws } });
  mkdirSync(join(ws, "notes", "deep"), { recursive: true });
  for (const dir of [join(ws, "notes"), join(ws, "notes", "deep")]) expect(placeOf(dir), dir).toMatchObject({ kind: "inside", workspace: { root: ws } });
  expect(placeOf(plain)).toEqual({ kind: "repo", root: plain, set_up: true, workspace: null });
  const unmarked = makeWorkspace(false);
  expect(placeOf(unmarked.ws)).toEqual({ kind: "dormant" });
  mkdirSync(join(unmarked.ws, "notes"));
  expect(placeOf(join(unmarked.ws, "notes"))).toEqual({ kind: "dormant" });
  expect(placeOf(unmarked.b)).toEqual({ kind: "dormant" });
  expect(placeOf(unmarked.a)).toMatchObject({ kind: "repo", set_up: true, workspace: null });
  const bare = realpathSync(makeRepo());
  expect(placeOf(bare)).toEqual({ kind: "dormant" });
});

test("placeOf a folder git fails in is dormant, as a session there was before workspaces", () => {
  const { b } = makeWorkspace(false);
  writeFileSync(join(b, ".git", "config"), "[core\nbroken");
  expect(placeOf(b)).toEqual({ kind: "dormant" });
});

test("startFolder takes the project dir, else CLAUDE_PROJECT_DIR, else the event's cwd", () => {
  const saved = process.env.CLAUDE_PROJECT_DIR;
  try {
    delete process.env.CLAUDE_PROJECT_DIR;
    expect(startFolder({ cwd: "/x" }, { projectDir: "/p" })).toBe("/p");
    expect(startFolder({ cwd: "/x" }, {})).toBe("/x");
    process.env.CLAUDE_PROJECT_DIR = "/env";
    expect(startFolder({ cwd: "/x" }, { projectDir: "/p" })).toBe("/p");
    expect(startFolder({ cwd: "/x" }, {})).toBe("/env");
    expect(startFolder({ cwd: "/x" }, { projectDir: "" })).toBe("/env");
    process.env.CLAUDE_PROJECT_DIR = "";
    expect(startFolder({ cwd: "/x" }, {})).toBe("/x");
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
    else process.env.CLAUDE_PROJECT_DIR = saved;
  }
});

test("withEngine closes the database even when the callback throws", () => {
  const { a } = makeWorkspace();
  let db: ReturnType<typeof openEngine>["db"] | undefined;
  expect(() => withEngine(a, {}, (e) => { db = e.db; throw new Error("boom"); })).toThrow("boom");
  expect(() => db!.prepare("SELECT 1").get()).toThrow();
  expect(withEngine(a, {}, (e) => e.repo.root)).toBe(a);
});

test("workspaceStatus covers set-up members with tasks and marks not-set-up ones; mine follows the session", () => {
  const { ws, a, b } = makeWorkspace();
  const e = openEngine(a);
  const t = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: "s1" }, cwd: a });
  e.db.close();
  const w = findWorkspace(ws)!;
  const plain = workspaceStatus(w, {});
  expect(plain.workspace).toBe(ws);
  expect(plain.repos.map((r) => r.repo)).toEqual(["a", "b"]);
  const ra = plain.repos[0];
  expect(ra).toMatchObject({ path: a, set_up: true });
  if (!ra.set_up) throw new Error("unreachable");
  expect(ra.tasks.map((x) => x.task.id)).toEqual([t.task.id]);
  expect("mine" in ra.tasks[0]).toBe(false);
  expect(plain.repos[1]).toEqual({ repo: "b", path: b, set_up: false });
  const mine = workspaceStatus(w, {}, "s1").repos[0];
  const other = workspaceStatus(w, {}, "s2").repos[0];
  if (!mine.set_up || !other.set_up) throw new Error("unreachable");
  expect((mine.tasks[0] as { mine: boolean }).mine).toBe(true);
  expect((other.tasks[0] as { mine: boolean }).mine).toBe(false);
});

test("workspaceStatus names a member whose estack it can't open", () => {
  const { ws, b } = makeWorkspace();
  initRepo(b);
  const p = join(b, ".estack", "policy.yaml");
  writeFileSync(p, readFileSync(p, "utf8").replace(/^ {2}spike: .*$/m, "  spike: [explore, dance]"));
  expect(() => workspaceStatus(findWorkspace(ws)!, {})).toThrow(/^b: .*dance/);
});

test("workspaceStatus learns merges first: a done feature whose PR is merged gives up its claims", () => {
  const { ws, a } = makeWorkspace();
  const e = openEngine(a);
  const t = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: "s1" }, cwd: a }).task;
  checkEdit(e, t, "src/a.ts");
  insertEvidence(e, t.id, "implement", "commit", true, { sha: execFileSync("git", ["rev-parse", "HEAD"], { cwd: a, encoding: "utf8" }).trim() }, { session_id: "s1" });
  e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(t.id);
  expect(activeClaims(e)).toHaveLength(1);
  e.db.close();
  const exec = fakeExec({ [`pr view ${t.branch} --json state,mergeable`]: { code: 0, stdout: JSON.stringify({ state: "MERGED" }) } });
  const r = workspaceStatus(findWorkspace(ws)!, { exec }).repos[0];
  if (!r.set_up) throw new Error("unreachable");
  expect(r.claims).toEqual([]);
});

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeAll, describe, expect, it } from "vitest";
import { main } from "../src/cli";
import { runHook, type HookEvent, type HookOutput } from "../src/hooks";
import { createServer } from "../src/mcp";
import { initRepo } from "../src/policy";
import { WORKSPACE_MARKER, initWorkspace, needsTaskReason, notSetUpReason } from "../src/workspace";
import { fakeExec, tempDir } from "./helpers";

// Phase 7 done-when, end to end: a marked workspace with set-up members a and b and member c without estack, and two HQ
// sessions in it, driven through the MCP server, the hooks and the CLI the way agents and the owner would.

type Who = { session_id: string; agent_id?: string };
/** A session as the hooks see it: who calls, and the folder Claude Code was started in. */
type Session = { who: Who; start: string };
type Call = (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;

const H1: Who = { session_id: "h1" };
const H2: Who = { session_id: "h2" };
const H3: Who = { session_id: "h3" };   // a fresh session in the workspace folder, after HQ 1 hands over
const R1: Who = { session_id: "r1" };   // a session started in member a
const agentOf = (s: Who, agent_id: string): Who => ({ ...s, agent_id });

const SHARED = "src/shared.ts";
const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const NAME_THE_REPO = "name the repository: git -C <checkout> push, or cd into the checkout first";
const ownersCall = (folder: string) =>
  `setting up estack in ${folder} is the owner's decision: start Claude Code there and run /estack:setup, or run it in a terminal`;
const noTask = (worktree: string, rel: string) =>
  `No open estack task for this session in ${worktree}. Start one with the start_task tool (title, type, goal, done_check) before editing ${rel}.`;
/** The no-task denial an HQ session gets in a member: that member's usual denial, saying to pass its repo. */
const hqNoTask = (worktree: string, rel: string, repo: string) => `${noTask(worktree, rel)} Pass repo "${repo}" to start_task.`;
const noVerify = (id: number) => `task #${id} has no verify evidence; run run_check with step verify first`;
const notYours = (id: number, repo: string) => `NOT_YOURS: task #${id} in ${repo} belongs to another session; check the repo and task id`;

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const decision = (r: HookOutput) => (r as { hookSpecificOutput?: { permissionDecision?: string } } | null)?.hookSpecificOutput?.permissionDecision;
const reason = (r: HookOutput) => (r as { hookSpecificOutput?: { permissionDecisionReason?: string } } | null)?.hookSpecificOutput?.permissionDecisionReason;
const context = (r: HookOutput) => (r as { hookSpecificOutput?: { additionalContext?: string } } | null)?.hookSpecificOutput?.additionalContext ?? "";

/** Every path under `dir`, `.git` included, relative to it. */
function filesUnder(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).map((p) => p.split("\\").join("/")).sort();
}

describe("phase 7 done-when", { timeout: 120_000 }, () => {
  // gh is scripted and left empty: no task here reaches its pr step, so any gh call (status's merge sync) finds no PR.
  const gh: Record<string, { code: number; stdout?: string }> = {};
  const exec = fakeExec(gh);
  let ws: string;
  let a: string;
  let b: string;
  let c: string;
  const origins: Record<string, string> = {};
  let hq1: Call;
  let hq2: Call;
  let tu = 0;

  // The worktrees and keys the tests build up, in order.
  let key1 = "";
  let key2 = "";
  let wtA1 = "";   // HQ 1's feature in a
  let wtB1 = "";   // HQ 1's feature in b
  let wtA2 = "";   // HQ 2's feature in a
  let worker = 0;  // HQ 2's worker task in a
  let wtW = "";

  const connect = async (cwd: string): Promise<Call> => {
    const server = createServer(cwd, { exec });
    const client = new Client({ name: "test", version: "0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    return async (name, args) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      return { isError: r.isError === true, text: r.content[0].text };
    };
  };
  const ok = async (call: Call, name: string, args: Record<string, unknown>) => {
    const r = await call(name, args);
    expect(r.isError, `${name}: ${r.text}`).toBe(false);
    return JSON.parse(r.text);
  };
  const rows = (dir: string, sql: string, ...params: (string | number)[]) => {
    const d = new DatabaseSync(join(dir, ".estack", "state.db"));
    try { return d.prepare(sql).all(...params) as Record<string, unknown>[]; } finally { d.close(); }
  };
  const events = (dir: string, kind: string) =>
    rows(dir, "SELECT task_id, payload_json FROM events WHERE kind = ? ORDER BY id", kind).map((r) => ({ task_id: r.task_id, ...JSON.parse(String(r.payload_json)) }));

  /** A hook call from a session; the event's cwd is the session's start folder unless given. */
  const hook = (name: string, s: Session, o: Partial<HookEvent> = {}): HookOutput =>
    runHook(name, {
      hook_event_name: "PreToolUse", session_id: s.who.session_id, ...(s.who.agent_id ? { agent_id: s.who.agent_id } : {}),
      cwd: s.start, tool_use_id: `toolu_${++tu}`, ...o,
    }, { exec, projectDir: s.start });
  const edit = (s: Session, file: string, tool = "Edit", o: Partial<HookEvent> = {}) =>
    hook("pre-tool-use", s, { tool_name: tool, tool_input: tool === "NotebookEdit" ? { notebook_path: file } : { file_path: file }, ...o });
  const bash = (s: Session, command: string, o: Partial<HookEvent> = {}) =>
    hook("pre-tool-use", s, { tool_name: "Bash", tool_input: { command }, ...o });
  const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const commit = (cwd: string, msg: string): string => {
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", msg);
    return git(cwd, "rev-parse", "HEAD");
  };
  /** The owner's CLI (no CLAUDECODE), or an agent's (CLAUDECODE=1), run in the workspace folder. */
  const cli = (args: string[], env: NodeJS.ProcessEnv = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(args, { cwd: ws, env, out: (s) => out.push(s), err: (s) => err.push(s), exec });
    return { code, out: out.join(""), err: err.join("") };
  };
  const feature = (repo: string, title: string, actor: Who, o: Record<string, unknown> = {}) =>
    ({ repo, title, type: "feature", goal: `${title} goal`, done_check: `${title} works`, cwd: ws, actor, ...o });

  const HQ1 = (): Session => ({ who: H1, start: ws });
  const HQ2 = (): Session => ({ who: H2, start: ws });
  const HQ3 = (): Session => ({ who: H3, start: ws });
  const IN_A = (): Session => ({ who: R1, start: a });

  /** A member of the workspace with one commit on main. Set up with estack (code map off, test and verify that pass) and a bare origin when asked. */
  function member(name: string, setUp: boolean, files: Record<string, string>, policy: (yaml: string) => string = (y) => y): string {
    const dir = join(ws, name);
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.name", "T");
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "commit.gpgsign", "false");
    for (const [rel, content] of Object.entries(files)) write(join(dir, rel), content);
    if (setUp) {
      initRepo(dir);
      const p = join(dir, ".estack", "policy.yaml");
      writeFileSync(p, policy(readFileSync(p, "utf8").replace(/^ {2}test:.*$/m, '  test:   "true"').replace(/^ {2}verify:.*$/m, '  verify: "true"')));
    }
    commit(dir, "start");
    if (setUp) {
      origins[name] = tempDir(`estack-origin-${name}-`);
      git(origins[name], "init", "-q", "--bare", "-b", "main");
      git(dir, "remote", "add", "origin", origins[name]);
      git(dir, "push", "-q", "-u", "origin", "main");
    }
    return dir;
  }

  beforeAll(async () => {
    ws = tempDir("estack-ws-");
    const code = { [SHARED]: "export const shared = 1;\n", "src/index.ts": "export {};\n" };
    a = member("a", true, code);
    // b's own rules differ from a's: notes/ is editable with no task in b only.
    b = member("b", true, code, (y) => y.replace(/^exempt_paths: \[(.*)\]/m, 'exempt_paths: [$1, "notes/**"]'));
    c = member("c", false, { "src/ocr.py": "print('id data')\n" });
    initWorkspace(ws);
    hq1 = await connect(ws);
    hq2 = await connect(ws);
  });

  it("HQ 1 runs one feature across A and B with one feature_key, and HQ 2 runs another in A", async () => {
    const fa = await ok(hq1, "start_task", feature("a", "Checkout", H1));
    key1 = fa.feature_key;
    expect(key1).toMatch(/^checkout-[0-9a-f]{6}$/);
    // The same key in b adds b to HQ 1's feature.
    const fb = await ok(hq1, "start_task", feature("b", "Checkout", H1, { feature_key: key1 }));
    const fa2 = await ok(hq2, "start_task", feature("a", "Search", H2));
    key2 = fa2.feature_key;
    expect(key2).toMatch(/^search-[0-9a-f]{6}$/);
    // Task ids repeat across members, so every result names its repository.
    expect([fa, fb, fa2].map((v) => [v.repo, v.task.id, v.feature_key, v.task.branch])).toEqual([
      ["a", 1, key1, "feat/1-checkout"], ["b", 1, key1, "feat/1-checkout"], ["a", 2, key2, "feat/2-search"]]);
    [wtA1, wtB1, wtA2] = [fa.worktree_path, fb.worktree_path, fa2.worktree_path];
    expect([wtA1, wtB1, wtA2]).toEqual([
      join(a, ".estack", "worktrees", "1-checkout"), join(b, ".estack", "worktrees", "1-checkout"), join(a, ".estack", "worktrees", "2-search")]);

    // HQ 2 can't join HQ 1's feature, by its key in either member or as a task under it.
    for (const repo of ["a", "b"]) {
      expect((await hq2("start_task", feature(repo, "Mine", H2, { feature_key: key1 }))).text, repo)
        .toBe(`KEY_TAKEN: feature key ${key1} belongs to another session's feature; pick another or leave it out`);
    }
    expect((await hq2("start_task", feature("a", "Sneak", H2, { parent_task_id: 1 }))).text)
      .toBe("OWNER_ONLY: task #1 belongs to another CTO; only its CTO can start a task under it");

    // Each HQ session is the cto of its own features, in each member's own database.
    expect(rows(a, "SELECT task_id, session_id, role FROM task_bindings ORDER BY task_id")).toEqual([
      { task_id: 1, session_id: "h1", role: "cto" }, { task_id: 2, session_id: "h2", role: "cto" }]);
    expect(rows(b, "SELECT task_id, session_id, role FROM task_bindings ORDER BY task_id")).toEqual([{ task_id: 1, session_id: "h1", role: "cto" }]);
    expect(rows(a, "SELECT id, feature_key FROM tasks ORDER BY id")).toEqual([{ id: 1, feature_key: key1 }, { id: 2, feature_key: key2 }]);
    expect(rows(b, "SELECT id, feature_key FROM tasks ORDER BY id")).toEqual([{ id: 1, feature_key: key1 }]);
    expect(events(a, "task_started").map((p) => [p.task_id, p.feature_key, p.workspace])).toEqual([[1, key1, ws], [2, key2, ws]]);
    expect(events(b, "task_started").map((p) => [p.task_id, p.feature_key, p.workspace])).toEqual([[1, key1, ws]]);

    // Status from HQ covers every member, and each HQ tells its features from the other's.
    const marks = async (call: Call, actor: Who) => (await ok(call, "status", { actor })).repos.map((r: { repo: string; set_up: boolean; tasks?: { task: { id: number }; mine: boolean }[] }) =>
      [r.repo, r.set_up, r.tasks?.map((v) => [v.task.id, v.mine]) ?? null]);
    expect(await marks(hq1, H1)).toEqual([["a", true, [[1, true], [2, false]]], ["b", true, [[1, true]]], ["c", false, null]]);
    expect(await marks(hq2, H2)).toEqual([["a", true, [[1, false], [2, true]]], ["b", true, [[1, false]]], ["c", false, null]]);
    const start = context(hook("session-start", HQ1(), { hook_event_name: "SessionStart", source: "startup" }));
    expect(start).toContain(`a: 2 open (feature #1 Checkout [${key1}] (yours), feature #2 Search [${key2}] (another session))`);
    expect(start).toContain(`b: 1 open (feature #1 Checkout [${key1}] (yours))`);
    expect(start).toContain("not set up (agents can't change these here): c");

    // Each HQ session edits in its own features' worktrees.
    expect(edit(HQ1(), join(wtA1, SHARED))).toBeNull();
    write(join(wtA1, SHARED), "export const shared = 2;\n");
    commit(wtA1, "checkout in a");
    expect(edit(HQ1(), join(wtB1, "src/api.ts"))).toBeNull();
    write(join(wtB1, "src/api.ts"), "export const api = 1;\n");
    commit(wtB1, "checkout in b");
    expect(edit(HQ2(), join(wtA2, "src/search.ts"))).toBeNull();
    write(join(wtA2, "src/search.ts"), "export const search = 1;\n");
    commit(wtA2, "search in a");
    // Each edit took a hold for its own feature, in its own member: HQ 1's feature holds the shared file in a.
    expect(rows(a, "SELECT task_id, target FROM claims WHERE status = 'active' ORDER BY target")).toEqual([
      { task_id: 2, target: "src/search.ts" }, { task_id: 1, target: SHARED }]);
    expect(rows(b, "SELECT task_id, target FROM claims WHERE status = 'active'")).toEqual([{ task_id: 1, target: "src/api.ts" }]);
  });

  it("an edit with no task in A or B is denied by that repository's rules", () => {
    // In a member's main checkout neither HQ session has a task: that member's denial, saying how to start one there.
    for (const [s, dir, repo] of [[HQ1(), a, "a"], [HQ1(), b, "b"], [HQ2(), a, "a"], [HQ2(), b, "b"]] as const) {
      const r = edit(s, join(dir, "src/index.ts"));
      expect(decision(r)).toBe("deny");
      expect(reason(r)).toBe(hqNoTask(dir, "src/index.ts", repo));
    }
    // Another session's feature worktree is not this session's task either.
    expect(reason(edit(HQ1(), join(wtA2, "src/search.ts")))).toBe(hqNoTask(wtA2, "src/search.ts", "a"));
    expect(reason(edit(HQ2(), join(wtA1, SHARED)))).toBe(hqNoTask(wtA1, SHARED, "a"));
    expect(reason(edit(HQ2(), join(wtB1, "src/api.ts")))).toBe(hqNoTask(wtB1, "src/api.ts", "b"));
    // A session started in a gets a's denial as before workspaces.
    expect(reason(edit(IN_A(), join(a, "src/index.ts")))).toBe(noTask(a, "src/index.ts"));
    // The rules are each repository's own: b lets notes/ be edited with no task, a doesn't; both protect their policy.
    expect(edit(HQ1(), join(b, "notes/plan.txt"))).toBeNull();
    expect(reason(edit(HQ1(), join(a, "notes/plan.txt")))).toBe(hqNoTask(a, "notes/plan.txt", "a"));
    for (const dir of [a, b]) expect(reason(edit(HQ1(), join(dir, ".estack", "policy.yaml")))).toBe(".estack/policy.yaml is protected by .estack/policy.yaml");
  });

  it("every edit in C is denied with the not-set-up prefix, reads there pass, and an agent's estack init there is denied with no code map built", () => {
    const before = filesUnder(c);
    const sessions: Session[] = [HQ1(), HQ2(), { who: agentOf(H1, "w-any"), start: ws }, IN_A()];
    for (const s of sessions) {
      for (const tool of EDIT_TOOLS) {
        for (const file of [join(c, "src/ocr.py"), join(c, "new/folder/file.py")]) {
          const r = edit(s, file, tool);
          expect(decision(r), `${s.who.session_id} ${tool} ${file}`).toBe("deny");
          expect(reason(r)).toBe(notSetUpReason(c));
          expect(reason(r)!.startsWith(`estack: not set up in ${c}`)).toBe(true);
        }
      }
    }
    // A commit, a push or a PR in c is a change too, however the command names c.
    for (const command of [`git -C ${c} commit -am x`, "cd c && git push", `cd ${c} && gh pr create --fill`]) {
      expect(reason(bash(HQ1(), command)), command).toBe(notSetUpReason(c));
    }
    expect(reason(bash(IN_A(), "cd ../c && git commit -m x"))).toBe(notSetUpReason(c));

    // Reads there are untouched.
    for (const s of sessions) {
      expect(hook("pre-tool-use", s, { tool_name: "Read", tool_input: { file_path: join(c, "src/ocr.py") } })).toBeNull();
      expect(hook("pre-tool-use", s, { tool_name: "Grep", tool_input: { pattern: "id", path: c } })).toBeNull();
      expect(bash(s, `git -C ${c} log --oneline`)).toBeNull();
      expect(bash(s, `ls ${c}/src`)).toBeNull();
    }

    // Setting c up is the owner's call: an agent's estack init aimed at it is denied, however it gets there.
    const inits: [Session, string, string?][] = [
      [HQ1(), "cd c && estack init"],
      [HQ1(), "estack init --code-map on", c],
      [{ who: agentOf(H1, "w-any"), start: ws }, "node /opt/estack/estack.mjs init", c],
      [IN_A(), "cd ../c && estack init --code-map on"],
    ];
    for (const [s, command, cwd] of inits) expect(reason(bash(s, command, cwd ? { cwd } : {})), command).toBe(ownersCall(c));
    // So no code map was built there, and estack wrote nothing in c at all.
    expect(existsSync(join(c, ".estack"))).toBe(false);
    expect(existsSync(join(c, "graphify-out"))).toBe(false);
    expect(filesUnder(c)).toEqual(before);
  });

  it("a complete_step naming HQ 1's task from HQ 2 is refused", async () => {
    // HQ 1 takes its feature in b to the test step, so a run_check there would record a passing check if it were let through.
    const sha = git(wtB1, "rev-parse", "HEAD");
    await ok(hq1, "complete_step", { repo: "b", task_id: 1, step: "plan", evidence: { kind: "note", text: "plan" }, actor: H1 });
    await ok(hq1, "complete_step", { repo: "b", task_id: 1, step: "reuse_check", evidence: { kind: "note", text: "nothing to reuse" }, actor: H1 });
    await ok(hq1, "complete_step", { repo: "b", task_id: 1, step: "implement", evidence: { kind: "commit", sha }, actor: H1 });
    const before = { a: rows(a, "SELECT * FROM evidence"), b: rows(b, "SELECT * FROM evidence") };

    // HQ 1's feature is #1 in both members; HQ 2 and its agents may not change it in either.
    for (const repo of ["a", "b"]) {
      for (const actor of [H2, agentOf(H2, "w9")]) {
        expect((await hq2("complete_step", { repo, task_id: 1, step: "plan", evidence: { kind: "note", text: "p" }, actor })).text).toBe(notYours(1, repo));
        expect((await hq2("run_check", { repo, task_id: 1, step: "test", actor })).text).toBe(notYours(1, repo));
      }
    }
    expect({ a: rows(a, "SELECT * FROM evidence"), b: rows(b, "SELECT * FROM evidence") }).toEqual(before);
    expect(rows(b, "SELECT name, status FROM steps WHERE task_id = 1 AND name IN ('test', 'verify')")).toEqual([
      { name: "test", status: "pending" }, { name: "verify", status: "pending" }]);
    for (const dir of [a, b]) expect(rows(dir, "SELECT session_id FROM task_bindings WHERE task_id = 1")).toEqual([{ session_id: "h1" }]);
    // HQ 1 itself still can.
    await ok(hq1, "complete_step", { repo: "a", task_id: 1, step: "plan", evidence: { kind: "note", text: "plan" }, actor: H1 });
  });

  it("a bare git push from the workspace folder is denied; a feature branch push needs that repository's verify evidence", async () => {
    // From the workspace folder a push names no repository to check, so it is denied with how to name one.
    for (const command of ["git push", "git push -u origin feat/1-checkout", "gh pr create --fill"]) {
      const r = bash(HQ1(), command);
      expect(decision(r), command).toBe("deny");
      expect(reason(r), command).toBe(NAME_THE_REPO);
    }
    // Named, it is that repository's push, and neither feature has verify evidence yet.
    expect(reason(bash(HQ1(), `git -C ${wtA1} push -u origin feat/1-checkout`))).toBe(noVerify(1));
    expect(reason(bash(HQ1(), `cd ${wtB1} && git push -u origin HEAD`))).toBe(noVerify(1));

    // HQ 1's feature in a runs through verify.
    const sha = git(wtA1, "rev-parse", "HEAD");
    await ok(hq1, "complete_step", { repo: "a", task_id: 1, step: "reuse_check", evidence: { kind: "note", text: "nothing to reuse" }, actor: H1 });
    await ok(hq1, "complete_step", { repo: "a", task_id: 1, step: "implement", evidence: { kind: "commit", sha }, actor: H1 });
    for (const step of ["test", "verify"]) expect((await ok(hq1, "run_check", { repo: "a", task_id: 1, step, actor: H1 })).check.ok).toBe(true);

    // a's push is now the owner's to confirm. b's feature has the same branch name and id, and still needs b's own verify.
    const push = `git -C ${wtA1} push -u origin feat/1-checkout`;
    const asked = bash(HQ1(), push, { tool_use_id: "toolu_push_a" });
    expect(decision(asked)).toBe("ask");
    expect(reason(asked)).toBe('git_push (pattern git push*) for task #1 "Checkout": verify is settled, the owner must confirm');
    for (const command of [`git -C ${wtB1} push -u origin feat/1-checkout`, `cd ${wtB1} && git push -u origin HEAD`]) {
      expect(reason(bash(HQ1(), command)), command).toBe(noVerify(1));
    }
    // The ask is a's alone. The owner confirms, the push runs, and the approval is recorded in a.
    expect(events(a, "ask").map((p) => [p.task_id, p.tool_use_id, p.action])).toEqual([[1, "toolu_push_a", "git_push"]]);
    expect(events(b, "ask")).toEqual([]);
    git(wtA1, "push", "-q", "-u", "origin", "feat/1-checkout");
    expect(hook("post-tool-use", HQ1(), { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: push }, tool_use_id: "toolu_push_a" })).toBeNull();
    expect(rows(a, "SELECT task_id, action, decision FROM approvals")).toEqual([{ task_id: 1, action: "git_push", decision: "approved" }]);
    expect(rows(b, "SELECT task_id FROM approvals")).toEqual([]);
    expect(git(origins.a, "rev-parse", "feat/1-checkout")).toBe(sha);
  });

  it("HQ 2's worker editing a file HQ 1's feature holds is denied until estack allow --repo; claim_denied carries both keys", async () => {
    // HQ 2 plans a worker under its feature in a and starts it; the worker takes the feature's key.
    const planned = await ok(hq2, "plan_tasks", {
      repo: "a", parent_task_id: 2, actor: H2,
      tasks: [{ title: "Search box", type: "feature", goal: "add the search box", done_check: "the box renders", area: ["src/search"] }],
    });
    worker = planned.tasks[0].task.id;
    const started = await ok(hq2, "start_task", { repo: "a", task_id: worker, cwd: ws, actor: H2 });
    wtW = started.worktree_path;
    expect([started.feature_key, wtW]).toEqual([key2, join(a, ".estack", "worktrees", `${worker}-search-box`)]);
    const W: Session = { who: agentOf(H2, "w1"), start: ws };
    const editShared = (tool_use_id: string) => edit(W, join(wtW, SHARED), "Edit", { cwd: wtW, tool_use_id });

    // The worker's edit of the file HQ 1's feature holds is denied, naming the holder.
    const denied = editShared("toolu_held");
    expect(decision(denied)).toBe("deny");
    expect(reason(denied)).toBe(`${SHARED} is held by task #1 (goal: Checkout goal); report to your CTO, which can check it with claim_status and allow it with allow_edit.`);
    const claim = rows(a, "SELECT id FROM claims WHERE target = ? AND status = 'active'", SHARED)[0].id;
    expect(events(a, "claim_denied")).toEqual([{
      task_id: worker, path: SHARED, holder: 1, claim_id: claim, holder_feature_key: key1, requester_feature_key: key2, tool_use_id: "toolu_held",
    }]);

    // Across two HQ sessions neither CTO can let it in, and the worker can't either.
    const allow = { repo: "a", task_id: worker, path: SHARED, reason: "the box needs the shared helper" };
    expect((await hq2("allow_edit", { ...allow, actor: H2 })).text).toMatch(/^OWNER_ONLY: only the CTO of both task #\d+ and the holder, task #1, can allow this/);
    expect((await hq1("allow_edit", { ...allow, actor: H1 })).text).toMatch(/^OWNER_ONLY: only the CTO of both/);
    expect((await hq2("allow_edit", { ...allow, actor: W.who })).text).toMatch(/^OWNER_ONLY: allow_edit is for the orchestrator.*report to your orchestrator/);
    // An agent can't run the owner's command: the hook blocks it, and the CLI refuses it inside Claude Code.
    const args = ["allow", "--repo", "a", "--task", String(worker), "--path", SHARED, "--reason", "the box needs the shared helper", "--json"];
    expect(reason(bash(HQ2(), `estack ${args.join(" ")}`))).toMatch(/^owner_only: blocked by estack/);
    const byAgent = cli(args, { CLAUDECODE: "1" });
    expect(byAgent.code).toBe(1);
    expect(JSON.parse(byAgent.out)).toMatchObject({ ok: false, code: "OWNER_ONLY" });
    // From the workspace folder the owner has to name the repository.
    const unnamed = cli(args.filter((x, i) => x !== "--repo" && args[i - 1] !== "--repo"));
    expect(unnamed.code).toBe(2);
    expect(unnamed.err).toContain("this folder is a workspace: pass --repo <name|path> (members: a, b, c)");
    expect(decision(editShared("toolu_still"))).toBe("deny");
    expect(rows(a, "SELECT COUNT(*) n FROM claim_grants")).toEqual([{ n: 0 }]);

    // The owner runs estack allow --repo a: the worker's edit now passes, and the grant is a's.
    const byOwner = cli(args);
    expect(byOwner.code).toBe(0);
    expect(JSON.parse(byOwner.out)).toEqual({ ok: true, task_id: worker, path: SHARED });
    expect(editShared("toolu_allowed")).toBeNull();
    expect(rows(a, "SELECT task_id, path, by FROM claim_grants")).toEqual([{ task_id: worker, path: SHARED, by: "owner" }]);
    expect(rows(b, "SELECT COUNT(*) n FROM claim_grants")).toEqual([{ n: 0 }]);
    // Every claim_denied for that file carried both features' keys.
    expect(events(a, "claim_denied").map((p) => [p.holder_feature_key, p.requester_feature_key, p.tool_use_id])).toEqual([
      [key1, key2, "toolu_held"], [key1, key2, "toolu_still"]]);
  });

  it("HQ 1 hands over; a fresh workspace session resumes HQ 1's tasks in A and B and not HQ 2's", async () => {
    const saved = await ok(hq1, "handover", {
      goal: "ship checkout in a and b", plan: ["open both PRs"], decisions: [{ what: "one key for both", why: "the studio shows them as one feature" }],
      cwd: ws, actor: H1,
    });
    expect(saved.handovers.map((h: { repo: string; kind: string; from_session: string; checkout: string }) => [h.repo, h.kind, h.from_session, h.checkout]))
      .toEqual([["a", "session", "h1", ws], ["b", "session", "h1", ws]]);
    const ids = Object.fromEntries(saved.handovers.map((h: { repo: string; id: number }) => [h.repo, h.id]));
    for (const [repo, dir] of [["a", a], ["b", b]] as const) {
      expect(events(dir, "handover_saved").map((p) => p.id)).toEqual([ids[repo]]);
    }

    // HQ 2 is still running and saved nothing. A fresh session in the workspace folder is offered HQ 1's handover alone.
    const offered = context(hook("session-start", HQ3(), { hook_event_name: "SessionStart", source: "startup" }));
    expect(offered).toContain(`a #${ids.a}, b #${ids.b} from h1`);
    expect(offered).toContain(`goal: ship checkout in a and b`);
    expect(offered).not.toContain("Call the resume tool now");
    expect(offered).not.toContain("h2");

    const hq3 = await connect(ws);
    const resumed = await ok(hq3, "resume", { cwd: ws, actor: H3 });
    expect(resumed.views.map((v: { repo: string; task: { id: number } }) => [v.repo, v.task.id])).toEqual([["a", 1], ["b", 1]]);
    expect(resumed.handovers.map((h: { repo: string; id: number; consumed_by: string }) => [h.repo, h.id, h.consumed_by]))
      .toEqual([["a", ids.a, "h3/main"], ["b", ids.b, "h3/main"]]);
    expect(resumed.instructions).toContain("Goal: ship checkout in a and b. Next: a #1 review, b #1 test.");

    // The fresh session is bound to HQ 1's tasks in both members, and to nothing of HQ 2's.
    expect(rows(a, "SELECT task_id FROM task_bindings WHERE session_id = 'h3'")).toEqual([{ task_id: 1 }]);
    expect(rows(b, "SELECT task_id FROM task_bindings WHERE session_id = 'h3'")).toEqual([{ task_id: 1 }]);
    const marks = async (call: Call, actor: Who) => (await ok(call, "status", { actor })).repos.filter((r: { set_up: boolean }) => r.set_up)
      .map((r: { repo: string; tasks: { task: { id: number }; mine: boolean }[] }) => [r.repo, r.tasks.map((v) => [v.task.id, v.mine])]);
    expect(await marks(hq3, H3)).toEqual([["a", [[1, true], [2, false], [worker, false]]], ["b", [[1, true]]]]);
    expect(await marks(hq2, H2)).toEqual([["a", [[1, false], [2, true], [worker, true]]], ["b", [[1, false]]]]);

    // It carries on with HQ 1's work in both members; HQ 2's stays HQ 2's.
    expect(edit(HQ3(), join(wtA1, "src/more.ts"))).toBeNull();
    expect(edit(HQ3(), join(wtB1, "src/api.ts"))).toBeNull();
    expect((await ok(hq3, "run_check", { repo: "b", task_id: 1, step: "test", actor: H3 })).check.ok).toBe(true);
    expect(reason(edit(HQ3(), join(wtA2, "src/search.ts")))).toBe(hqNoTask(wtA2, "src/search.ts", "a"));
    expect((await hq3("complete_step", { repo: "a", task_id: 2, step: "plan", evidence: { kind: "note", text: "p" }, actor: H3 })).text).toBe(notYours(2, "a"));
    expect((await hq3("resume", { cwd: ws, actor: H3 })).text).toBe(`NO_TASK: no workspace handover waiting in ${ws}`);
  });

  it("a session started in A editing B gets the needs-a-task prefix, with or without the marker", () => {
    const check = (marked: boolean) => {
      for (const file of [join(b, "src/index.ts"), join(wtB1, "src/api.ts")]) {
        const r = edit(IN_A(), file);
        expect(decision(r), `${marked} ${file}`).toBe("deny");
        expect(reason(r)).toBe(needsTaskReason(b));
        expect(reason(r)!.startsWith(`estack: needs a task in ${b}`)).toBe(true);
      }
      // b's edit is checked by b's rules: b's notes/ needs no task, while a's own no-task denial is a's.
      expect(edit(IN_A(), join(b, "notes/from-a.txt"))).toBeNull();
      expect(reason(edit(IN_A(), join(a, "notes/from-a.txt")))).toBe(noTask(a, "notes/from-a.txt"));
    };
    check(true);
    rmSync(join(ws, WORKSPACE_MARKER));
    try {
      check(false);
    } finally {
      initWorkspace(ws);
    }
  });

  it("without the marker, a session in the folder is dormant and an edit from A into C passes", () => {
    rmSync(join(ws, WORKSPACE_MARKER));
    // Every hook of a session started in the workspace folder does nothing, though the same calls were checked while it was marked.
    for (const s of [HQ1(), HQ3(), { who: { session_id: "d1" }, start: ws }, { who: agentOf(H3, "w2"), start: ws }]) {
      const calls: [string, Partial<HookEvent>][] = [
        ["pre-tool-use", { tool_name: "Edit", tool_input: { file_path: join(a, "src/index.ts") } }],
        ["pre-tool-use", { tool_name: "Write", tool_input: { file_path: join(c, "src/ocr.py") } }],
        ["pre-tool-use", { tool_name: "Edit", tool_input: { file_path: join(wtA2, "src/search.ts") } }],
        ["pre-tool-use", { tool_name: "Bash", tool_input: { command: "git push" } }],
        ["pre-tool-use", { tool_name: "Bash", tool_input: { command: "cd c && estack init" } }],
        ["pre-tool-use", { tool_name: "Read", tool_input: { file_path: join(c, "src/ocr.py") } }],
        ["pre-tool-use", { tool_name: "mcp__plugin_estack_estack__status", tool_input: {} }],
        ["post-tool-use", { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: `git -C ${wtA1} push` }, tool_use_id: "toolu_push_a" }],
        ["session-start", { hook_event_name: "SessionStart", source: "startup" }],
        ["user-prompt-submit", { hook_event_name: "UserPromptSubmit", prompt: "go on" }],
        ["pre-compact", { hook_event_name: "PreCompact", trigger: "auto" }],
        ["stop", { hook_event_name: "Stop" }],
        ["subagent-stop", { hook_event_name: "SubagentStop" }],
      ];
      for (const [name, o] of calls) expect(hook(name, s, o), `${s.who.session_id} ${name} ${o.tool_name ?? ""}`).toBeNull();
    }
    expect(rows(a, "SELECT COUNT(*) n FROM approvals")).toEqual([{ n: 1 }]);
    expect(rows(a, "SELECT COUNT(*) n FROM handovers WHERE auto = 1")).toEqual([{ n: 0 }]);

    // A session started in a edits c as it could before workspaces.
    for (const tool of EDIT_TOOLS) {
      expect(edit(IN_A(), join(c, "src/ocr.py"), tool), tool).toBeNull();
      expect(edit(IN_A(), join(c, "new/folder/file.py"), tool), tool).toBeNull();
    }
    // Its edits in b still meet b's rules.
    expect(reason(edit(IN_A(), join(b, "src/index.ts")))).toBe(needsTaskReason(b));
  });
});

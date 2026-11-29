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

const bash = (start: string, command: string, o: Partial<HookEvent> = {}) =>
  hook("pre-tool-use", start, { tool_name: "Bash", tool_input: { command }, tool_use_id: "tu1", ...o });
const postBash = (start: string, command: string, o: Partial<HookEvent> = {}) =>
  hook("post-tool-use", start, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_use_id: "tu1", ...o });

function rows(dir: string, sql: string): any[] {
  const e = openEngine(dir, deps);
  try { return e.db.prepare(sql).all() as any[]; } finally { e.db.close(); }
}
/** A repository's ask events, payload spread in. */
const asks = (dir: string) =>
  rows(dir, "SELECT task_id, payload_json FROM events WHERE kind = 'ask' ORDER BY id").map((r) => ({ task_id: r.task_id, ...JSON.parse(r.payload_json) }));
const approvals = (dir: string) => rows(dir, "SELECT task_id, action, command FROM approvals WHERE decision = 'approved' ORDER BY id");

function markVerifyDone(dir: string, id: number) {
  const e = openEngine(dir, deps);
  try { e.db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name = 'verify'").run(id); } finally { e.db.close(); }
}
function editPolicy(dir: string, edit: (yaml: string) => string) {
  const p = join(dir, ".estack", "policy.yaml");
  writeFileSync(p, edit(readFileSync(p, "utf8")));
}

const NAME_THE_REPO = "name the repository: git -C <checkout> push, or cd into the checkout first";
const ownersCall = (folder: string) =>
  `setting up estack in ${folder} is the owner's decision: start Claude Code there and run /estack:setup, or run it in a terminal`;
const noVerify = (id: number) => `task #${id} has no verify evidence; run run_check with step verify first`;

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

describe("Bash follows its named folder", () => {
  test("a push from a feature worktree in a member needs that member's verify evidence", () => {
    const { ws, a, b } = workspace();
    const fa = task(a, { worktree: true });
    const fb = task(b, { worktree: true });
    // The same branch name in both members, and only b's has verify evidence: the member the command names decides.
    expect(fa.branch).toBe(fb.branch);
    markVerifyDone(b, fb.id);
    for (const command of [`cd ${fa.cwd} && git push -u origin HEAD`, `git -C ${fa.cwd} push origin HEAD`]) {
      expect(reason(bash(ws, command)), command).toBe(noVerify(fa.id));
    }
    markVerifyDone(a, fa.id);
    expect(decision(bash(ws, `cd ${fa.cwd} && git push -u origin HEAD`))).toBe("ask");
    expect(asks(a)).toMatchObject([{ task_id: fa.id, tool_use_id: "tu1", action: "git_push" }]);
    expect(asks(b)).toEqual([]);
  });

  test("git commit, git push and gh pr create into a member without estack are denied; git log there passes", () => {
    const { ws, a, c } = workspace();
    for (const start of [ws, a]) {
      for (const command of [`cd ${c} && git commit -m x`, `git -C ${c} -c core.editor=true commit --amend`, `git -C ${c} push origin main`, `cd ${c} && gh pr create --fill`]) {
        const r = bash(start, command);
        expect(decision(r), `${start}: ${command}`).toBe("deny");
        expect(reason(r)).toBe(notSetUpReason(c));
      }
      for (const command of [`git -C ${c} log --oneline`, `cd ${c} && ls`, `cd ${c} && git status`]) {
        expect(bash(start, command), `${start}: ${command}`).toBeNull();
      }
    }
    // A session started in c works there as today, and a repository outside the workspace is not its business.
    expect(bash(c, "git commit -m x")).toBeNull();
    const loose = realpathSync(makeRepo());
    expect(bash(a, `git -C ${loose} push origin main`)).toBeNull();
    expect(existsSync(join(c, ".estack"))).toBe(false);
  });

  test("a deploy pattern in one member's policy asks for a command run from the workspace folder, recorded in that member only", () => {
    const { ws, a, b, c } = workspace();
    editPolicy(a, (y) => y.replace(/^(\s+deploy:\s+\[)/m, '$1"./ship.sh*", '));
    const r = bash(ws, "./ship.sh prod");
    expect(decision(r)).toBe("ask");
    expect(reason(r)).toBe("deploy needs the owner's approval (pattern ./ship.sh*)");
    expect(asks(a)).toEqual([{ task_id: null, tool_use_id: "tu1", action: "deploy", command: "./ship.sh prod" }]);
    expect(asks(b)).toEqual([]);
    expect(existsSync(join(c, ".estack"))).toBe(false);
    expect(bash(ws, "ls -la")).toBeNull();
    // A worker can't take an ask to the owner from the workspace folder either.
    expect(reason(bash(ws, "./ship.sh prod", { agent_id: "W" }))).toBe("deploy runs only from the main session, with the owner's approval; report back to the orchestrator instead");
  });

  test("from the workspace folder, one member's deny wins over another's ask, and no ask is recorded", () => {
    const { ws, a, b } = workspace();
    editPolicy(b, (y) => y.replace(/^(\s+deny:\s+\[)/m, "$1prod_wipe, ").replace(/^patterns:.*$/m, 'patterns:\n  prod_wipe: ["terraform destroy*"]'));
    const r = bash(ws, "terraform destroy -auto-approve");
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toBe("prod_wipe: blocked by .estack/policy.yaml (pattern terraform destroy*)");
    expect(asks(a)).toEqual([]);
    expect(asks(b)).toEqual([]);
    // The built-in denies hold there too.
    expect(reason(bash(ws, "sqlite3 a/.estack/state.db 'delete from tasks'"))).toBe("engine_state: blocked by estack (pattern *.estack/state.db*)");
  });

  test("the built-in denies hold whatever folder a command names", () => {
    const { ws, a, c } = workspace();
    const loose = realpathSync(makeRepo());
    const wipe = `sqlite3 ${a}/.estack/state.db 'delete from tasks'`;
    const engineState = "engine_state: blocked by estack (pattern *.estack/state.db*)";
    // From a set-up member's session: into another member without estack, and into a repository outside the workspace.
    expect(reason(bash(a, `cd ${c} && ${wipe}`))).toBe(engineState);
    expect(reason(bash(a, `cd ${loose} && estack override git_push --reason x`))).toBe("owner_only: blocked by estack (pattern estack override*)");
    // From the HQ workspace folder: into a member without estack, and in a workspace with no set-up member at all.
    expect(reason(bash(ws, `cd ${c} && ${wipe}`))).toBe(engineState);
    const bare = tempDir("estack-ws-");
    member(bare, "c", false);
    initWorkspace(bare);
    expect(reason(bash(bare, "estack allow --repo c --task 1 --path x --reason y"))).toBe("owner_only: blocked by estack (pattern estack allow*)");
    // In the session's own repository without estack, inside a workspace.
    expect(reason(bash(c, wipe))).toBe(engineState);
    expect(reason(bash(c, "git commit -n -m x"))).toBe("disable_hooks: blocked by estack (pattern git commit -n)");
    expect(bash(c, "git commit -m x")).toBeNull();
  });

  test("a pattern two members ask for records one ask in each, with the same tool_use_id, and PostToolUse approves both", () => {
    const { ws, a, b, c } = workspace();
    const r = bash(ws, "npm run deploy", { tool_use_id: "tu-2" });
    expect(decision(r)).toBe("ask");
    expect(reason(r)).toBe("deploy needs the owner's approval (pattern npm run deploy*)");
    for (const dir of [a, b]) {
      expect(asks(dir), dir).toEqual([{ task_id: null, tool_use_id: "tu-2", action: "deploy", command: "npm run deploy" }]);
      expect(approvals(dir)).toEqual([]);
    }
    expect(postBash(ws, "npm run deploy", { tool_use_id: "tu-2" })).toBeNull();
    for (const dir of [a, b]) {
      expect(approvals(dir), dir).toEqual([{ task_id: null, action: "deploy", command: "npm run deploy" }]);
      expect(rows(dir, "SELECT payload_json FROM events WHERE kind = 'approved'").map((x) => JSON.parse(x.payload_json)))
        .toEqual([{ tool_use_id: "tu-2", action: "deploy" }]);
    }
    // Another call's PostToolUse finds no ask and records nothing.
    postBash(ws, "npm run deploy", { tool_use_id: "tu-3" });
    expect(approvals(a)).toHaveLength(1);
    expect(existsSync(join(c, ".estack"))).toBe(false);
  });

  test("a bare git push from the workspace folder is denied, naming how to point it at a checkout", () => {
    const { ws, a, b } = workspace();
    for (const command of ["git push", "git push origin feat/x", "gh pr create --fill", "cd /tmp && git push"]) {
      const r = bash(ws, command);
      expect(decision(r), command).toBe("deny");
      expect(reason(r)).toBe(NAME_THE_REPO);
    }
    expect(asks(a)).toEqual([]);
    expect(asks(b)).toEqual([]);
    // With no set-up member yet, a push from the workspace folder still names no repository.
    const bare = tempDir("estack-ws-");
    member(bare, "c", false);
    initWorkspace(bare);
    expect(reason(bash(bare, "git push"))).toBe(NAME_THE_REPO);
    expect(bash(bare, "ls")).toBeNull();
  });

  test("from the workspace folder, a command any member's policy names a push is denied, whatever that policy asks first", () => {
    const { ws, a, b } = workspace();
    // a asks for "review" before git_push, and both match gh pr create.
    const reviewFirst = (y: string) =>
      y.replace(/^(\s+ask:\s+\[)/m, "$1review, ").replace(/^patterns:.*$/m, 'patterns:\n  review: ["gh pr create*"]');
    editPolicy(a, reviewFirst);
    expect(reason(bash(ws, "gh pr create --fill"))).toBe(NAME_THE_REPO);
    // Also when no member's verdict is git_push at all.
    editPolicy(b, reviewFirst);
    expect(reason(bash(ws, "gh pr create --fill"))).toBe(NAME_THE_REPO);
    expect(asks(a)).toEqual([]);
    expect(asks(b)).toEqual([]);
    // A command that names a is decided by its own policy, as in any repository.
    expect(reason(bash(ws, `cd ${a} && gh pr create --fill`))).toBe("review needs the owner's approval (pattern gh pr create*)");
  });

  test("after a cd into a member, a bare git push is that member's push", () => {
    const { ws, a, b } = workspace();
    const id = task(a).id;   // on a's main
    const push = (cwd: string, command = "git push") => bash(ws, command, { cwd });
    expect(reason(push(a))).toBe(noVerify(id));
    markVerifyDone(a, id);
    expect(decision(push(a))).toBe("ask");
    expect(asks(a)).toMatchObject([{ task_id: id, tool_use_id: "tu1", action: "git_push", command: "git push" }]);
    expect(reason(push(b))).toContain("no estack task for branch main");
    expect(asks(b)).toEqual([]);
    expect(postBash(ws, "git push", { cwd: a })).toBeNull();
    expect(approvals(a)).toEqual([{ task_id: id, action: "git_push", command: "git push" }]);
    // The session is still HQ: a cd back up names no repository, and an edit in b gets HQ's start_task hint.
    expect(reason(push(a, "cd .. && git push"))).toBe(NAME_THE_REPO);
    expect(reason(edit(ws, join(b, "src/x.ts"), { cwd: a }))).toBe(`${noTask(b, "src/x.ts")} Pass repo "b" to start_task.`);
  });

  test("a repository session's command in a folder outside every repository meets its own repository's rules (R10)", () => {
    const { ws, a, c } = workspace();
    const id = task(a).id;   // on a's main
    const deploy = `cd ${ws} && npm run deploy`;
    const r = bash(a, deploy);
    expect(decision(r)).toBe("ask");
    expect(reason(r)).toBe("deploy needs the owner's approval (pattern npm run deploy*)");
    expect(asks(a)).toEqual([{ task_id: null, tool_use_id: "tu1", action: "deploy", command: deploy }]);
    expect(postBash(a, deploy)).toBeNull();
    expect(approvals(a)).toEqual([{ task_id: null, action: "deploy", command: deploy }]);
    // a's push check: the branch named is a's main, whose task has no verify evidence; a bare push there is on no branch.
    expect(reason(bash(a, `cd ${ws} && git push origin main`))).toBe(noVerify(id));
    expect(reason(bash(a, `cd ${ws} && git push`))).toContain("no estack task for branch ;");
    // A session started in c, which has no estack, has no rules of its own to apply there.
    for (const command of [deploy, `cd ${ws} && git push origin main`]) expect(bash(c, command), command).toBeNull();
  });

  test("a subshell's cd names the folder too", () => {
    const { a, c } = workspace();
    expect(reason(bash(a, "(cd ../c && git commit -m x)"))).toBe(notSetUpReason(c));
    expect(reason(bash(a, "(cd ../c && estack init --code-map off)"))).toBe(ownersCall(c));
    // The subshell's cd ends with it.
    expect(bash(a, "(cd ../c && ls) && estack init")).toBeNull();
  });

  test("an agent's estack init in another repository is denied; in the session's own repository it passes", () => {
    const { ws, a, b, c } = workspace();
    const loose = realpathSync(makeRepo());
    const node = `node --no-warnings "/p/engine/estack.mjs" init --engine "/p/engine/estack.mjs"`;
    expect(bash(a, "estack init")).toBeNull();
    expect(bash(a, `cd ${a}/src && ${node}`)).toBeNull();
    for (const [command, folder] of [[`cd ${c} && estack init`, c], [`cd ${b} && ${node}`, b], [`cd ${loose} && estack init`, loose], [`ls && cd ${c} && estack init`, c]]) {
      const r = bash(a, command);
      expect(decision(r), command).toBe("deny");
      expect(reason(r)).toBe(ownersCall(folder));
    }
    // The owner's /estack:setup in a session started in c sets c up.
    expect(bash(c, node)).toBeNull();
    // HQ has no repository of its own, so it sets none up.
    expect(reason(bash(ws, `cd ${c} && estack init`))).toBe(ownersCall(c));
    expect(reason(bash(ws, "estack init"))).toBe(ownersCall(ws));
    // Without the marker, too.
    const unmarked = workspace(false);
    expect(reason(bash(unmarked.a, `cd ${unmarked.c} && estack init`))).toBe(ownersCall(unmarked.c));
    expect(existsSync(join(c, ".estack"))).toBe(false);
  });

  test("estack workspace init is allowed for the start folder only", () => {
    const { ws, a } = workspace();
    const other = tempDir("estack-other-");
    for (const command of ["estack workspace init", "estack workspace init .", `estack workspace init ${ws} --json`, `node /p/engine/estack.mjs workspace init --json`, "cd a && estack workspace init .."]) {
      expect(bash(ws, command), command).toBeNull();
    }
    for (const [command, folder] of [[`estack workspace init ${other}`, other], ["estack workspace init a", join(ws, "a")], [`cd ${other} && estack workspace init`, other]]) {
      const r = bash(ws, command);
      expect(decision(r), command).toBe("deny");
      expect(reason(r)).toBe(ownersCall(folder));
    }
    // A session started in a member: its start folder is that member, not the workspace.
    expect(reason(bash(a, `estack workspace init ${ws}`))).toBe(ownersCall(ws));
    expect(bash(a, "estack workspace init")).toBeNull();
    expect(existsSync(join(other, ".estack-workspace.yaml"))).toBe(false);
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

  test("an HQ session's context and stop hooks return nothing until they learn HQ", () => {
    const { ws } = workspace();
    for (const n of HOOKS.filter((h) => h !== "pre-tool-use" && h !== "post-tool-use")) {
      expect(hook(n, ws, { tool_name: "Bash", tool_use_id: "t1" }), n).toBeNull();
    }
  });
});

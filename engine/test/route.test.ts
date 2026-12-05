import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, test } from "vitest";
import { openEngine } from "../src/engine";
import { consumeWorkspaceHandover, saveWorkspaceHandover } from "../src/handover";
import { runHook, type HookEvent } from "../src/hooks";
import { placeOf } from "../src/place";
import { initRepo } from "../src/policy";
import { getTask, insertEvidence, startTask } from "../src/tasks";
import type { Task } from "../src/types";
import { WORKSPACE_MARKER, findWorkspace, initWorkspace, needsTaskReason, notSetUpReason } from "../src/workspace";
import { fakeExec, makeMember as member, makeRepo, makeWorkspace as workspace, tempDir, writeFakeGraph } from "./helpers";

const S = "sess-route";
const deps = { exec: fakeExec({}) };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });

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

/** Record a passing verify run on the head of the task's branch. */
function markVerifyDone(dir: string, id: number) {
  const e = openEngine(dir, deps);
  try {
    const { task: t } = getTask(e, id);
    const head = execFileSync("git", ["rev-parse", `refs/heads/${t.branch}`], { cwd: t.cwd, encoding: "utf8" }).trim();
    insertEvidence(e, id, "verify", "command", true, { head_sha: head }, { session_id: S });
    e.db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name = 'verify'").run(id);
  } finally { e.db.close(); }
}
function editPolicy(dir: string, edit: (yaml: string) => string) {
  const p = join(dir, ".estack", "policy.yaml");
  writeFileSync(p, edit(readFileSync(p, "utf8")));
}

const NAME_THE_REPO = "name the repository: git -C <checkout> push, or cd into the checkout first";
const ownersCall = (folder: string) =>
  `setting up estack in ${folder} is the owner's decision: start Claude Code there and run /estack:setup, or run it in a terminal`;
const nestedMarker = (folder: string, root: string) =>
  `${folder} is already inside the workspace ${root}; marking it is not allowed, and the workspace marker is the owner's`;
const noVerify = (id: number) => `task #${id} has no verify evidence; run run_check with step verify first`;

/** Today's no-task denial, which a session gets in its own repository. */
const noTask = (worktree: string, rel: string) =>
  `No open estack task for this session in ${worktree}. Start one with the start_task tool (title, type, goal, done_check) before editing ${rel}.`;

function task(dir: string, o: { session?: string; agent?: string; goal?: string; worktree?: boolean; title?: string; feature_key?: string; parent?: Task } = {}) {
  const e = openEngine(dir, deps);
  try {
    return startTask(e, {
      title: o.title ?? "t", type: "feature", goal: o.goal ?? "g", done_check: "d", actor: { session_id: o.session ?? S, ...(o.agent ? { agent_id: o.agent } : {}) },
      cwd: o.parent?.cwd ?? dir, worktree: o.worktree, feature_key: o.feature_key, parent_task_id: o.parent?.id,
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

/** How many times `fn` runs git, counted by a `git` on PATH that logs each call before running the real one. */
function gitCalls(fn: () => unknown): number {
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = tempDir("estack-bin-");
  const log = join(bin, "calls.log");
  writeFileSync(log, "");
  writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$*" >> "${log}"\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  try { fn(); } finally { process.env.PATH = saved; }
  return readFileSync(log, "utf8").split("\n").filter(Boolean).length;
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
    git(a, "checkout", "-q", "-b", "work");   // a code task on main would get its own worktree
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
      git(a, "checkout", "-q", "-b", "work");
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
    git(a, "checkout", "-q", "-b", "work");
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

describe("estack capabilities", () => {
  test("an agent's estack capabilities --json is not denied by the Bash gate", () => {
    const dir = makeRepo();
    initRepo(dir);
    for (const c of ["estack capabilities --json", "estack capabilities"]) expect(decision(bash(dir, c))).not.toBe("deny");
    expect(decision(bash(dir, "estack skip --task 1 --step plan --reason x"))).toBe("deny");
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
    expect(decision(bash(ws, `cd ${fa.cwd} && git push -u origin HEAD`))).toBe("allow");
    const auto = (dir: string) => rows(dir, "SELECT task_id FROM events WHERE kind = 'auto_allowed'");
    expect(auto(a)).toEqual([{ task_id: fa.id }]);
    expect(auto(b)).toEqual([]);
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
    expect(reason(bash(bare, "estack tool start_task"))).toBe("owner_only: blocked by estack (pattern estack tool*)");
    expect(reason(bash(bare, "ESTACK_TOOL_TOKEN=x node /x/estack.mjs tool start_task"))).toMatch(/^owner_only: blocked by estack/);
    // In the session's own repository without estack, inside a workspace.
    expect(reason(bash(c, wipe))).toBe(engineState);
    expect(reason(bash(c, "git commit -n -m x"))).toBe("disable_hooks: blocked by estack (pattern git commit -n)");
    expect(bash(c, "git commit -m x")).toBeNull();
  });

  test("from the workspace folder, a member whose estack can't be opened fails the command closed, named", () => {
    const { ws, b } = workspace();
    editPolicy(b, (y) => y.replace(/^ {2}spike: .*$/m, "  spike: [explore, dance]"));
    const r = bash(ws, "ls");
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toMatch(/^estack: b: .*dance/);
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

  test("a push refusal from the workspace folder names the member in the owner's override command", () => {
    const { ws, a } = workspace();
    const override = (repo: string) => `; or the owner can run \`estack override git_push${repo} --reason …\` in a terminal`;
    expect(reason(bash(ws, `cd ${a} && git push origin feat/x`)).endsWith(override(" --repo a"))).toBe(true);
    // A repository session's hint is unchanged.
    expect(reason(bash(a, "git push origin feat/x")).endsWith(override(""))).toBe(true);
  });

  test("after a cd into a member, a bare git push is that member's push", () => {
    const { ws, a, b } = workspace();
    // a asks for every push, so the approval is recorded in a.
    editPolicy(a, (y) => y.replace(/^ {2}auto_when_verified:.*\n/m, "").replace(/^( {2}ask: +\[)/m, "$1git_push, "));
    git(a, "checkout", "-q", "-b", "work");
    const id = task(a).id;   // on a's work branch
    const push = (cwd: string, command = "git push") => bash(ws, command, { cwd });
    expect(reason(push(a))).toBe(noVerify(id));
    markVerifyDone(a, id);
    expect(decision(push(a))).toBe("ask");
    expect(asks(a)).toMatchObject([{ task_id: id, tool_use_id: "tu1", action: "git_push", command: "git push" }]);
    expect(reason(push(b))).toContain("pushing into main goes through a PR");
    expect(asks(b)).toEqual([]);
    expect(postBash(ws, "git push", { cwd: a })).toBeNull();
    expect(approvals(a)).toEqual([{ task_id: id, action: "git_push", command: "git push" }]);
    // The session is still HQ: a cd back up names no repository, and an edit in b gets HQ's start_task hint.
    expect(reason(push(a, "cd .. && git push"))).toBe(NAME_THE_REPO);
    expect(reason(edit(ws, join(b, "src/x.ts"), { cwd: a }))).toBe(`${noTask(b, "src/x.ts")} Pass repo "b" to start_task.`);
  });

  test("a repository session's command in a folder outside every repository meets its own repository's rules (R10)", () => {
    const { ws, a, c } = workspace();
    git(a, "checkout", "-q", "-b", "work");
    const id = task(a).id;   // on a's work branch
    const deploy = `cd ${ws} && npm run deploy`;
    const r = bash(a, deploy);
    expect(decision(r)).toBe("ask");
    expect(reason(r)).toBe("deploy needs the owner's approval (pattern npm run deploy*)");
    expect(asks(a)).toEqual([{ task_id: null, tool_use_id: "tu1", action: "deploy", command: deploy }]);
    expect(postBash(a, deploy)).toBeNull();
    expect(approvals(a)).toEqual([{ task_id: null, action: "deploy", command: deploy }]);
    // a's push check: the branch named is a's work, whose task has no verify evidence; a bare push there is on no branch.
    expect(reason(bash(a, `cd ${ws} && git push origin work`))).toBe(noVerify(id));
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

  test("the setup guard and the not-set-up deny follow ~, $HOME, $PWD, pushd, escapes, env -C and every segment, and deny what they can't follow", () => {
    const { ws, a, c } = workspace();
    // ~ and $HOME are the real home folder, so a path from there reaches the temp workspace.
    const viaHome = (dir: string) => relative(homedir(), dir);
    const denied: [string, string, string][] = [
      [a, `cd ~/${viaHome(c)} && estack init`, ownersCall(c)],
      [a, `cd $HOME/${viaHome(c)} && estack init`, ownersCall(c)],
      [a, `cd \${HOME}/${viaHome(c)} && estack init`, ownersCall(c)],
      [a, "pushd ../c && estack init", ownersCall(c)],
      [a, "env -C ../c estack init", ownersCall(c)],
      [a, "echo don\\'t && cd ../c && estack init", ownersCall(c)],
      [a, "estack init; cd ../c && estack init", ownersCall(c)],
      [a, "builtin cd ../c && estack init", ownersCall(c)],
      [a, "cd -P ../c && estack init", ownersCall(c)],
      [a, "cd ../c && estack init 'never closed", ownersCall(c)],
      [a, "echo 'never closed && cd ../c && estack init", ownersCall(c)],
      // What the parser can't follow is denied, naming the command's folder.
      [a, "bash -c 'cd ../c && estack init'", ownersCall(a)],
      [a, `sh -c "estack init"`, ownersCall(a)],
      [a, `echo "cd ../c && estack init" | sh`, ownersCall(a)],
      [a, `eval "cd ../c && estack init"`, ownersCall(a)],
      [a, `echo "$(cd ../c && estack init)"`, ownersCall(a)],
      [a, "env -C . estack init", ownersCall(a)],
      [a, "cd $SOMEWHERE && estack init", ownersCall(join(a, "$SOMEWHERE"))],
      // From HQ, a commit into the member without estack, however its folder is named.
      [ws, `cd ~/${viaHome(c)} && git commit -m x`, notSetUpReason(c)],
      [ws, `cd "$PWD/c" && git commit -m x`, notSetUpReason(c)],
      [ws, "pushd c && git commit -m x", notSetUpReason(c)],
      [ws, "echo don\\'t && cd c && git commit -m x", notSetUpReason(c)],
      [ws, "env -C c git commit -m x", notSetUpReason(c)],
      // A mention the parser can't place is the owner's call unless everything runs where the session may set up.
      [ws, `grep -r "estack init" docs/`, ownersCall(ws)],
      [a, `cd ../c && grep -r "estack init" .`, ownersCall(c)],
    ];
    // Soft, so a failure lists every row that fails.
    for (const [start, command, why] of denied) expect.soft(reason(bash(start, command)), command).toBe(why);
    for (const command of [
      "estack init --code-map off", `grep -r "estack init" docs/`, "pushd ../c && popd && estack init", `cd ~/${viaHome(a)} && estack init`,
      `cd "$PWD" && estack init`, `git commit -m "docs: when to run estack init"`, "(cd ../c && ls); estack init",
    ]) {
      expect.soft(bash(a, command), command).toBeNull();
    }
    expect(bash(ws, `grep -r "estack workspace init" docs/`)).toBeNull();
    // gh pr create's --head still names the branch, past a quoted title with a parenthesis.
    const f = task(a, { worktree: true });
    markVerifyDone(a, f.id);
    const r = bash(a, `gh pr create --title "feat(api): x" --head ${f.branch}`);
    expect(decision(r)).toBe("allow");
    expect(reason(r)).toContain(`for task #${f.id}`);
    expect(existsSync(join(c, ".estack"))).toBe(false);
  });

  test("here-document bodies are data, and substitutions in single quotes are literal (R29)", () => {
    const { a, c } = workspace();
    // Claude Code's usual commit form, and a message quoting the command in backticks.
    const commit = "git commit -m \"$(cat <<'EOF'\ndocs: say when to run estack init\n\nCo-Authored-By: x\nEOF\n)\"";
    for (const command of [commit, "git commit -m 'docs: `estack init` flow'", "git commit -m 'see $(estack init) and <(estack init)'"]) {
      expect.soft(bash(a, command), command).toBeNull();
    }
    // A body that says cd ../c moves nothing: the commit runs in a.
    expect(bash(a, "cat > notes.md <<EOF\ncd ../c\nEOF\ngit commit -m x")).toBeNull();
    expect(bash(a, "cat > notes.md <<-'EOF'\n\tcd ../c\n\tEOF\ngit commit -m x")).toBeNull();
    // A body a shell runs is read as commands, and what only looks like a heredoc is not one.
    for (const [command, folder] of [
      ["bash <<EOF\ncd ../c && estack init\nEOF", c],
      ["cat <<EOF | sh\ncd ../c && estack init\nEOF", c],
      ["source /dev/stdin <<EOF\ncd ../c && estack init\nEOF", c],
      ["bash <<EOF\nestack init\nEOF", a],
      ["ls # <<X\ncd ../c && estack init\nX", c],
      ["echo \"<<X\"\ncd ../c && estack init\nX", c],
      ["cat <<NEVER\ncd ../c && estack init", c],
      ["echo $((1<<2))\ncd ../c && estack init\n2", c],
    ] as const) {
      expect.soft(reason(bash(a, command)), command).toBe(ownersCall(folder));
    }
    // A body a shell runs is read as commands, so its commit into c is still c's.
    expect(reason(bash(a, "bash <<EOF\ncd ../c && git commit -m x\nEOF"))).toBe(notSetUpReason(c));
    expect(bash(a, "cat > notes.md <<EOF\ncd ../c && git commit -m x\nEOF")).toBeNull();
    expect(reason(bash(a, "bash -c 'cd ../c && estack init'"))).toBe(ownersCall(a));
    expect(reason(bash(a, `echo "$(cd ../c && estack init)"`))).toBe(ownersCall(a));
  });

  test("the parser reads arithmetic, parameters, $'...', case, runners and shell keywords as the shell does", () => {
    const { ws, a, c } = workspace();
    const denied: [string, string, string][] = [
      // Arithmetic and parameters are no here-documents, so the lines after them are commands.
      [a, "(( x = 1 << true ))\ncd ../c && estack init\ntrue", ownersCall(c)],
      [a, "(( x = 1 << true ))\ncd ../c && git commit -m x\ntrue", notSetUpReason(c)],
      [a, "echo $[1<<2]\ncd ../c && estack init\n2]", ownersCall(c)],
      [a, "${x//<<y/}\ncd ../c && estack init\ny/}", ownersCall(c)],
      // $'...' allows \', and a case pattern's ) doesn't close $(.
      [a, "echo $'\\'' $(cd ../c && estack init) #'", ownersCall(c)],
      [a, "echo \"$(case x in a) echo ' \" <<X\n';; esac; cd ../c && estack init)\"\nX", ownersCall(c)],
      // A case pattern's ) closes no substitution, and a case inside a subshell can't be followed.
      [a, "case x in a) $SHELL -c 'cd ../c && estack init';; esac", ownersCall(a)],
      [a, "case x in a) ${SHELL} <<EOF\ncd ../c && estack init\nEOF\n;; esac", ownersCall(c)],
      [a, "x=1; case $x in 1) $SHELL <<EOF\ncd ../c && git commit -m x\nEOF\n;; esac", notSetUpReason(c)],
      [a, "( cd ../c; case x in a) ;; esac; estack init )", ownersCall(a)],
      [a, "(cd ../c && case $1 in *) true ;; esac && estack init)", ownersCall(a)],
      // A substitution or a variable in command position, and an interpreter, run a here-document's body.
      [a, "$(cat <<EOF\ngit -C ../c commit -m x\nEOF\n)", notSetUpReason(c)],
      [a, "cd ../c && $(cat <<EOF\nestack init\nEOF\n)", ownersCall(c)],
      [a, "cd ../c && python3 - <<EOF\nimport os\nos.system(\"estack init\")\nEOF", ownersCall(c)],
      [a, "cd ../c && cat <<EOF | $SHELL\nestack init\nEOF", ownersCall(c)],
      [a, "cd ../c && cat <<EOF | ${SHELL}\nestack init\nEOF", ownersCall(c)],
      [a, "cd ../c && node <<EOF\nrequire('child_process').execSync('estack init')\nEOF", ownersCall(c)],
      [a, "cd ../c && /usr/bin/env python3 - <<EOF\nimport os; os.system('estack init')\nEOF", ownersCall(c)],
      [a, "cd ../c && sudo -u x python3 -u <<EOF\nimport os; os.system('estack init')\nEOF", ownersCall(c)],
      [a, "cd ../c && cat <<EOF | python3\nimport os; os.system('git commit -m x')\nEOF", notSetUpReason(c)],
      // Past exec, nohup, nice, timeout and the like; given only options with piped input; or reading /dev/stdin.
      [a, "cd ../c && timeout 60 python3 - <<EOF\nimport os; os.system('estack init')\nEOF", ownersCall(c)],
      [a, "cd ../c && nice node <<EOF\nrequire('child_process').execSync('estack init')\nEOF", ownersCall(c)],
      [a, "cd ../c && exec python3 - <<EOF\nimport os; os.system('estack init')\nEOF", ownersCall(c)],
      [a, "cd ../c && cat <<EOF | timeout 5 python3\nimport os; os.system('estack init')\nEOF", ownersCall(c)],
      [a, "timeout 5 python3 -c 'import os; os.system(\"cd ../c && estack init\")'", ownersCall(a)],
      [a, "nohup node -e \"require('child_process').execSync('cd ../c && estack init')\"", ownersCall(a)],
      [a, "cd ../c && cat <<EOF | python3 -u\nimport os; os.system('estack init')\nEOF", ownersCall(c)],
      [a, "cd ../c && cat <<EOF | node --input-type=module\nimport {execSync} from 'child_process'; execSync('estack init')\nEOF", ownersCall(c)],
      [a, "cd ../c && python3 /dev/stdin <<EOF\nimport os; os.system('estack init')\nEOF", ownersCall(c)],
      [a, "cd ../c && node /dev/stdin <<EOF\nrequire('child_process').execSync('estack init')\nEOF", ownersCall(c)],
      // An interpreter or a variable given a string runs it, as a shell does.
      [a, "python3 -c 'import os; os.system(\"cd ../c && estack init\")'", ownersCall(a)],
      [a, "$SHELL -c 'cd ../c && estack init'", ownersCall(a)],
      // Shell keywords before a cd, and a CDPATH the parser can't follow.
      [a, "{ cd ../c; estack init; }", ownersCall(c)],
      [a, "if cd ../c; then estack init; fi", ownersCall(c)],
      [a, "time cd ../c && estack init", ownersCall(c)],
      [a, "! cd ../c || estack init", ownersCall(c)],
      [a, "while cd ../c; do estack init; done", ownersCall(c)],
      [a, "CDPATH=.. cd c && estack init", ownersCall(join(a, "c"))],
      [ws, "{ cd c; git commit -m x; }", notSetUpReason(c)],
      [ws, "if cd c; then git commit -m x; fi", notSetUpReason(c)],
    ];
    for (const [start, command, why] of denied) expect.soft(reason(bash(start, command)), command).toBe(why);
    // What must still pass in the session's own repository.
    for (const command of [
      "git commit -m \"$(cat <<'EOF'\ndocs: say when to run estack init\n\nCo-Authored-By: x\nEOF\n)\"",
      "git commit -m \"$(cat <<'EOF'\nfix the case where estack init runs twice\nEOF\n)\"",
      "git commit -m 'docs: `estack init` flow'",
      "cat > notes.md <<EOF\ncd ../c && estack init\nEOF",
      "python3 - <<'PY'\nprint(1)\nPY",
      "npm test", "git status && git log", "node build.js && git commit -m \"$(cat <<'EOF'\nestack init docs\nEOF\n)\"",
      "echo $((1 << 2)) && (( n = 1 << 3 ))", "echo ${HOME} ${x:-'a'}", "printf $'a\\tb\\'c\\n'", "case x in a) echo a;; esac",
      "for f in *.ts; do echo $f; done", "x=$(git rev-parse HEAD) && echo $x", "{ ls; git status; }", "if true; then git log; fi",
      "(case $1 in a) npm test;; esac)", "echo $(case x in a) echo a;; esac) $X",
      `node --no-warnings "/p/engine/estack.mjs" init --engine "/p/engine/estack.mjs"`, "node /p/engine/estack.mjs init",
      // An interpreter runs a string or its input only as the program, given -c, -e, -p, -r or -, or no argument.
      "rg -n 'estack init' docs; node -v",
      ...["node --test", "python3 -m pytest", "grep -rn node src", "npm i -D @types/node", "node scripts/build", "deno test", "echo python3",
        "timeout 30 node scripts/build", "cat x | node app.js", "nice -n 5 npm test",
        // A flag after the script is the script's, and a flag's value (-W, -X, node's and ruby's -r) is no code.
        "node server.js -p 3000", "python3 train.py -c cfg.yaml", "ruby -rjson x.rb", "python3 -Wignore x.py", "node -r dotenv/config app.js",
        "python3 -m pip install -r requirements.txt", "python3 -m pytest -ra", "python3 -X dev -m pytest -p no:cacheprovider"]
        .map((first) => `${first} && git commit -m "$(cat <<'EOF'\ndocs: estack init flow\nEOF\n)"`),
    ]) {
      expect.soft(bash(a, command), command).toBeNull();
    }
    // The push check still reads gh pr create's --head, cd -, git -C and refspecs (phase 6).
    const f = task(a, { worktree: true });
    markVerifyDone(a, f.id);
    for (const command of [`gh pr create --title "feat(api): x" --head ${f.branch}`, `git -C ${f.cwd} push origin HEAD`,
      `cd ${f.cwd} && git push origin HEAD`, `git push origin ${f.branch}:refs/heads/${f.branch}`, `{ cd ${f.cwd}; git push origin HEAD; }`]) {
      const r = bash(a, command);
      expect.soft(decision(r), command).toBe("allow");
      expect.soft(reason(r), command).toContain(`for task #${f.id}`);
    }
    // Into a remote branch of another name, the verified branch is the owner's to send.
    const other = bash(a, `git push origin ${f.branch}:other`);
    expect(decision(other)).toBe("ask");
    expect(reason(other)).toContain(`for task #${f.id}`);
    expect(reason(bash(a, `cd ${f.cwd} && cd - && git push origin HEAD`))).toContain("pushing into main goes through a PR");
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
    // A session started in a member: its start folder is that member, not the workspace, and that member is already
    // inside the workspace (R28). Outside any workspace the hook leaves it to the command, which refuses a repository.
    expect(reason(bash(a, `estack workspace init ${ws}`))).toBe(ownersCall(ws));
    expect(reason(bash(a, "estack workspace init"))).toBe(nestedMarker(a, ws));
    expect(bash(workspace(false).a, "estack workspace init")).toBeNull();
    expect(existsSync(join(other, ".estack-workspace.yaml"))).toBe(false);
  });
});

describe("git init can't switch a workspace off", () => {
  const off = (folder: string, ws: string) =>
    `git init in ${folder} would turn the workspace ${ws} off; create the new repository in a folder of its own inside the workspace`;

  test("a git init in the workspace folder or a folder above it is denied from HQ, a member and an inside session", () => {
    const { ws, a } = workspace();
    const docs = join(ws, "docs");
    mkdirSync(docs);
    const up = dirname(ws);
    const denied: [string, string, string][] = [
      [ws, "git init", ws], [ws, "git init .", ws], [ws, "git init -q", ws], [ws, "git init --bare", ws], [ws, `git init ${ws}`, ws],
      [ws, "git init ..", up], [ws, "git -C .. init", up], [ws, "cd .. && git init", up], [ws, "git init --bare ..", up],
      [ws, "git init -q -b main ..", up], [ws, "git init /", "/"],
      [a, "git init ..", ws], [a, "git -C .. init", ws], [a, "cd .. && git init", ws], [a, "git init --bare ..", ws], [a, "git init -q ..", ws],
      [a, "git init ../..", up], [a, "cd ../c && git init ..", ws], [a, "ls && cd .. && git init", ws],
      [docs, "cd .. && git init", ws], [docs, "git init ..", ws], [docs, "git -C .. init -q", ws], [docs, "git init --bare ..", ws],
      [docs, "pushd .. && git init", ws],
      // A git directory named .git makes its folder a repository too, wherever init puts it.
      [ws, "git init --separate-git-dir .git newsvc", ws], [a, "git --git-dir=../.git init", ws], [a, "GIT_DIR=../.git git init", ws],
      [ws, "git init --bare .git", ws],
    ];
    for (const [start, command, folder] of denied) expect.soft(reason(bash(start, command)), `${start}: ${command}`).toBe(off(folder, ws));
    expect(reason(bash(a, "git init ..", { agent_id: "W" }))).toBe(off(ws, ws));
    // Behind wrappers, and named through git's own options, it is still a git init.
    for (const command of [
      "sudo git init ..", "env GIT_DIR=../.git git init", "cd .. && nice -n 5 git init",
      ...["nice", "timeout 10", "nohup", "exec", "stdbuf -o0", "doas", "caffeinate", "ionice -c 3", "nice -n 5 timeout -k 5 10"].map((p) => `${p} git init ..`),
    ]) {
      expect.soft(reason(bash(a, command)), command).toBe(off(ws, ws));
    }
    // A git init after, or in, something the parser can't follow has a folder it can't check.
    const unchecked = "git init here can't be checked (its folder isn't plain); run it on its own, as git init <folder>";
    for (const command of [
      `cd "$(git rev-parse --show-toplevel)/.." && git init`, `git init "$(dirname "$PWD")"`, "git init $(dirname $PWD)", "cd $OLDPWD && git init",
      "D=..; git init $D", "git init `dirname $PWD`", "eval git init ..", "echo \"$(date)\"; git init newsvc",
    ]) {
      expect.soft(reason(bash(a, command)), command).toBe(unchecked);
    }
    // What can't be followed after it decides nothing about its folder.
    const initial = "git commit --allow-empty -m \"$(cat <<'EOF'\nInitial commit\nEOF\n)\"";
    for (const command of [
      `git init newsvc && git -C newsvc ${initial.replace("git ", "")}`, `mkdir newsvc && cd newsvc && git init && git add -A && ${initial}`,
      "git init newsvc; for f in $(ls); do echo $f; done", "git init newsvc && echo \"$(date)\"", "git init newsvc && cd newsvc && node -e 'console.log(1)'",
    ]) {
      expect.soft(bash(ws, command), command).toBeNull();
    }
    // A new folder inside the workspace is a new member, and a repository's own folder is already one.
    for (const [start, command] of [
      [ws, "mkdir newsvc && git init newsvc"], [ws, `mkdir ${ws}/newsvc && git init ${ws}/newsvc`], [ws, "cd newsvc && git init"],
      [ws, "git -C newsvc init -q"], [ws, "git init --bare newsvc.git"], [ws, "git init -b main newsvc"], [a, "git init"], [a, "git init ../newsvc"],
      [a, "cd ../newsvc && git init"], [docs, "git init"], [docs, "git init ../newsvc"], [ws, "git status && git log"],
      // Only git as the program is a git init, and its help inits nothing.
      [ws, "git init --help"], [ws, "git init -h"], [ws, "git --help init"], [ws, "git help init"], [ws, "echo git init"], [ws, "man git init"],
      [ws, "printf '%s\\n' git init"], [ws, "tldr git init"], [a, "echo run git init .."],
    ]) {
      expect.soft(bash(start, command), `${start}: ${command}`).toBeNull();
    }
    expect(existsSync(join(ws, ".git"))).toBe(false);
  });

  test("a repository session outside every workspace can git init anywhere", () => {
    const plain = realpathSync(makeRepo());
    initRepo(plain);
    for (const command of ["git init", "git init ..", "cd .. && git init", "git init --bare /"]) expect.soft(bash(plain, command), command).toBeNull();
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

  test("a session started in a workspace folder that isn't a repository gets the checks of what it touches", () => {
    const { ws, a, c } = workspace();
    const docs = join(ws, "docs");
    mkdirSync(docs);
    expect(placeOf(docs)).toMatchObject({ kind: "inside", workspace: { root: ws } });
    expect(reason(edit(docs, join(c, "x.ts")))).toBe(notSetUpReason(c));
    // It can't start a task anywhere, so a set-up member's edit needs a task it can't get here.
    expect(reason(edit(docs, join(a, "src/x.ts")))).toBe(needsTaskReason(a));
    expect(reason(edit(docs, join(a, "src/x.ts"), { cwd: a }))).toBe(needsTaskReason(a));
    expect(edit(docs, join(a, "README.md"))).toBeNull();
    expect(reason(bash(docs, "cd ../c && git commit -m x"))).toBe(notSetUpReason(c));
    expect(reason(bash(docs, "cd ../a && estack init"))).toBe(ownersCall(a));
    expect(reason(bash(docs, "estack init"))).toBe(ownersCall(docs));
    expect(reason(bash(docs, `sqlite3 ${a}/.estack/state.db 'delete from tasks'`))).toBe("engine_state: blocked by estack (pattern *.estack/state.db*)");
    // Its own files, and commands outside every repository, are not estack's business.
    expect(edit(docs, join(docs, "x.ts"))).toBeNull();
    expect(bash(docs, "rm -rf build && ls")).toBeNull();
    // A command in a set-up member meets that member's rules; its ask is approved there.
    expect(reason(bash(docs, "cd ../a && npm run deploy"))).toBe("deploy needs the owner's approval (pattern npm run deploy*)");
    expect(asks(a)).toMatchObject([{ task_id: null, tool_use_id: "tu1", action: "deploy" }]);
    expect(postBash(docs, "cd ../a && npm run deploy")).toBeNull();
    expect(approvals(a)).toEqual([{ task_id: null, action: "deploy", command: "cd ../a && npm run deploy" }]);
    // The session hooks have no tasks to speak of, even with the cwd in a member; session start says only that the hooks are active.
    for (const cwd of [docs, a]) {
      expect((hook("session-start", docs, { cwd, hook_event_name: "SessionStart", source: "startup" }) as any)?.hookSpecificOutput?.additionalContext, `session-start in ${cwd}`).toBe(`estack: hooks active in workspace ${ws}`);
    }
    for (const n of ["user-prompt-submit", "pre-compact", "stop", "subagent-stop"]) {
      for (const cwd of [docs, a]) expect(hook(n, docs, { cwd, hook_event_name: n, source: "startup" }), `${n} in ${cwd}`).toBeNull();
    }
    expect(existsSync(join(c, ".estack"))).toBe(false);
  });

  test("a session inside a workspace can't mark its own folder to lift the workspace's denials (R28)", () => {
    const { ws, c } = workspace();
    const docs = join(ws, "docs");
    mkdirSync(docs);
    const denials = () => [reason(edit(docs, join(c, "x.ts"))), reason(bash(docs, "cd ../c && git commit -m x"))];
    expect(denials()).toEqual([notSetUpReason(c), notSetUpReason(c)]);
    for (const command of ["estack workspace init", "estack workspace init .", `estack workspace init ${docs} --json`]) {
      expect.soft(reason(bash(docs, command)), command).toBe(nestedMarker(docs, ws));
    }
    expect(existsSync(join(docs, WORKSPACE_MARKER))).toBe(false);
    expect(denials()).toEqual([notSetUpReason(c), notSetUpReason(c)]);
    // HQ re-running it on the workspace folder itself is still fine.
    expect(bash(ws, "estack workspace init")).toBeNull();
  });

  test("a marker below the workspace's own never re-homes a session: the outermost marker wins (R28)", () => {
    const { ws, a, c } = workspace();
    const docs = join(ws, "docs");
    mkdirSync(docs);
    // The owner (not an agent) marks a folder inside the workspace by hand.
    writeFileSync(join(docs, WORKSPACE_MARKER), "version: 1\n");
    expect(placeOf(docs)).toMatchObject({ kind: "inside", workspace: { root: ws } });
    expect(reason(edit(docs, join(c, "x.ts")))).toBe(notSetUpReason(c));
    expect(reason(bash(docs, "cd ../c && git commit -m x"))).toBe(notSetUpReason(c));
    // A marker in a floor folder doesn't re-home the floors under it either.
    const floors = join(ws, "a-wt");
    mkdirSync(floors);
    git(a, "worktree", "add", "-q", "-b", "floor", join(floors, "f1"));
    writeFileSync(join(floors, WORKSPACE_MARKER), "version: 1\n");
    expect(placeOf(join(floors, "f1"))).toMatchObject({ kind: "repo", root: a, workspace: { root: ws } });
    expect(placeOf(floors)).toMatchObject({ kind: "inside", workspace: { root: ws } });
    expect(placeOf(ws)).toMatchObject({ kind: "hq", workspace: { root: ws } });
  });

  test("the workspace marker is the owner's: agents can't write, edit or remove it (R28)", () => {
    const { ws, a } = workspace();
    const docs = join(ws, "docs");
    mkdirSync(docs);
    const owners = "the workspace marker is the owner's: run estack workspace init in a terminal";
    for (const start of [ws, docs, a]) {
      for (const file of [join(docs, WORKSPACE_MARKER), join(ws, WORKSPACE_MARKER), join(ws, ".Estack-Workspace.yaml")]) {
        expect.soft(reason(write(start, file)), `${start}: ${file}`).toBe(owners);
        expect.soft(reason(edit(start, file)), `${start}: ${file}`).toBe(owners);
      }
      expect.soft(reason(hook("pre-tool-use", start, { tool_name: "MultiEdit", tool_input: { file_path: join(ws, WORKSPACE_MARKER) } }))).toBe(owners);
      // A program that writes, moves or copies it is denied, a glob that can reach it too; reading it passes (spec 17.7).
      for (const command of [`rm ${ws}/.estack-workspace.yaml`, "rm ../.estack-workspace.yaml", `echo "version: 1" > ${docs}/.estack-workspace.yaml`,
        `mv x ${ws}/.ESTACK-WORKSPACE.YAML`, "cp .estack-w* ..", "cp ../.estack-w*.yaml ../..", "cp .Estack-W* /tmp"]) {
        expect.soft(reason(bash(start, command)), `${start}: ${command}`).toBe("workspace_marker: blocked by estack (pattern *.estack-w*)");
      }
      for (const command of ["ls .estack-w*", `cat ${ws}/.estack-workspace.yaml`, `grep -n version ${ws}/.estack-workspace.yaml`]) {
        expect.soft(bash(start, command), `${start}: ${command}`).toBeNull();
      }
    }
    expect(existsSync(join(ws, WORKSPACE_MARKER))).toBe(true);
    expect(existsSync(join(docs, WORKSPACE_MARKER))).toBe(false);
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

  test("a hook call's git calls don't grow with the folders in the workspace", () => {
    const { ws, a } = workspace();
    const f = task(a, { worktree: true });
    const calls = () => ({
      hqBash: gitCalls(() => bash(ws, "ls")), hqPost: gitCalls(() => postBash(ws, "ls")), hqEdit: gitCalls(() => edit(ws, join(f.cwd, "x.ts"))),
      repoBash: gitCalls(() => bash(a, "ls")), repoEdit: gitCalls(() => edit(a, join(f.cwd, "x.ts"), { cwd: f.cwd })),
    });
    const before = calls();
    for (const n of ["docs", "reports", "notes", "scratch"]) mkdirSync(join(ws, n));
    for (const n of ["d", "e", "f"]) member(ws, n, false);
    expect(calls()).toEqual(before);
    // The budget: one git call to place the session (plus one to check the marker's folder from a member), one to place
    // the call's target, and for an edit one for its worktree. No engine open runs git.
    expect(before).toEqual({ hqBash: 2, hqPost: 2, hqEdit: 3, repoBash: 3, repoEdit: 4 });
    const plain = realpathSync(makeRepo());
    initRepo(plain);
    expect(gitCalls(() => bash(plain, "ls"))).toBe(2);
    expect(gitCalls(() => edit(plain, join(plain, "src/x.ts")))).toBe(3);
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

  test("an HQ session bound to nothing gets nothing from its prompt, compact and stop hooks", () => {
    const { ws, a, b } = workspace();
    task(a, { session: "other", worktree: true });
    for (const n of HOOKS.filter((h) => !["pre-tool-use", "post-tool-use", "session-start"].includes(h))) {
      expect(hook(n, ws, { tool_name: "Bash", tool_use_id: "t1" }), n).toBeNull();
    }
    for (const dir of [a, b]) expect(rows(dir, "SELECT id FROM handovers"), dir).toEqual([]);
  });
});

describe("the session hooks in an HQ session", () => {
  const ctx = (r: any) => r?.hookSpecificOutput?.additionalContext as string;
  const commit = (dir: string) => git(dir, "commit", "--allow-empty", "-m", "work");
  const setDone = (dir: string, id: number, step: string) => {
    const e = openEngine(dir, deps);
    try { e.db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name = ?").run(id, step); } finally { e.db.close(); }
  };
  const noEvidence = (repo: string, t: Task) =>
    `task ${repo} #${t.id} has 1 new commit(s) on ${t.branch} but its implement step has no evidence; record it with complete_step (kind commit) or say why not.`;

  test("HQ SessionStart lists members, not-set-up members, features with keys marked yours or another session's, and waiting handovers", () => {
    const { ws, a, b } = workspace();
    rmSync(join(b, ".estack", "brief.md"));
    const mine = task(a, { title: "Cart", feature_key: "shop-cart", worktree: true });
    task(a, { title: "Cart part", parent: mine });   // a worker: counted, not listed
    const theirs = task(b, { session: "hq2-session", title: "Search", feature_key: "search-box", worktree: true });
    const [h] = saveWorkspaceHandover(findWorkspace(ws)!, deps, { goal: "find things" }, { session_id: "hq2-session" }, false);
    const r = hook("session-start", ws, { hook_event_name: "SessionStart", source: "startup" });
    expect(r.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(ctx(r).split("\n")).toEqual([
      `estack: hooks active in workspace ${ws}`,
      `estack: workspace ${ws}. Rules follow the repository each action touches; pass repo to estack tools.`,
      `a: 2 open (feature #${mine.id} Cart [shop-cart] (yours))`,
      `b: 1 open (feature #${theirs.id} Search [search-box] (another session))`,
      "not set up (agents can't change these here): c",
      expect.stringMatching(new RegExp(`^b #${h.handover.id} from hq2-sess \\d+s ago goal: find things$`)),
      "estack: workspace handovers are waiting; resume one only when the owner or the studio names it (resume with repo and handover_id).",
      `brief: ${join(a, ".estack", "brief.md")}`,
    ]);
    // Another session's view of the same workspace: nothing is its own.
    const other = ctx(hook("session-start", ws, { hook_event_name: "SessionStart", source: "startup", session_id: "hq3" })).split("\n");
    expect(other[2]).toBe(`a: 2 open (feature #${mine.id} Cart [shop-cart] (another session))`);
  });

  test("HQ SessionStart names a member whose estack it can't read, and still lists the others", () => {
    const { ws, b } = workspace();
    editPolicy(b, (y) => y.replace(/^ {2}spike: .*$/m, "  spike: [explore, dance]"));
    const lines = ctx(hook("session-start", ws, { hook_event_name: "SessionStart", source: "startup" })).split("\n");
    expect(lines[2]).toBe("a: 0 open");
    expect(lines[3]).toMatch(/^b: estack can't read it \(.*dance.*\)$/);
    expect(lines[4]).toBe("not set up (agents can't change these here): c");
  });

  test("HQ SessionStart still offers the handovers it can read when a member can't be opened, and says one may be missing", () => {
    const { ws, a, b } = workspace();
    task(a, { session: "hq2-session", worktree: true });
    const [h] = saveWorkspaceHandover(findWorkspace(ws)!, deps, { goal: "ship the cart" }, { session_id: "hq2-session" }, false);
    editPolicy(b, (y) => y.replace(/^ {2}spike: .*$/m, "  spike: [explore, dance]"));
    const lines = ctx(hook("session-start", ws, { hook_event_name: "SessionStart", source: "startup" })).split("\n");
    expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^a #${h.handover.id} from hq2-sess \\d+s ago goal: ship the cart`)));
    expect(lines).toContain("a handover may be waiting; b can't be read");
    // Resuming by hand still refuses while b can't be read (R23).
    expect(() => consumeWorkspaceHandover(findWorkspace(ws)!, deps, { session_id: S })).toThrow(/^b: .*dance/);
  });

  test("HQ Stop blocks on a member task with commits and no implement evidence", () => {
    const { ws, a, b } = workspace();
    const fa = task(a, { worktree: true });
    const fb = task(b, { worktree: true });
    const theirs = task(a, { session: "other", worktree: true });
    const stop = (o: Partial<HookEvent> = {}) => hook("stop", ws, { hook_event_name: "Stop", ...o });
    expect(stop()).toBeNull();
    commit(fa.cwd);
    commit(theirs.cwd);   // another session's task is not this session's to answer for
    expect(stop()).toEqual({ decision: "block", reason: noEvidence("a", fa) });
    commit(fb.cwd);
    expect(stop()).toEqual({ decision: "block", reason: `${noEvidence("a", fa)}\n${noEvidence("b", fb)}` });
    expect(stop({ stop_hook_active: true })).toBeNull();
    setDone(a, fa.id, "implement");
    setDone(b, fb.id, "implement");
    expect(stop()).toBeNull();
  });

  test("HQ prompt submit and subagent stop run in each member the session or the agent is bound in", () => {
    const { ws, a, b } = workspace();
    const fa = task(a, { worktree: true });
    const fb = task(b, { worktree: true });
    const prompt = (o: Partial<HookEvent> = {}) => hook("user-prompt-submit", ws, { hook_event_name: "UserPromptSubmit", ...o });
    const r = prompt();
    expect(r.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(ctx(r)).toBe(`estack: task a #${fa.id} next step: plan\nestack: task b #${fb.id} next step: plan`);
    expect(prompt({ session_id: "other" })).toBeNull();
    // A worker in b that implemented but never ran test: its own stop names b's task; the agent has nothing in a.
    const w = task(b, { title: "part", agent: "W", parent: fb });
    setDone(b, w.id, "implement");
    expect(hook("subagent-stop", ws, { hook_event_name: "SubagentStop", agent_id: "W" }))
      .toEqual({ decision: "block", reason: `task b #${w.id}: run run_check with step test before finishing.` });
    expect(hook("subagent-stop", ws, { hook_event_name: "SubagentStop", agent_id: "V" })).toBeNull();
  });

  test("HQ PreCompact saves an automatic workspace handover", () => {
    const { ws, a, b } = workspace();
    const compact = (o: Partial<HookEvent> = {}) => hook("pre-compact", ws, { hook_event_name: "PreCompact", trigger: "auto", ...o });
    const saved = (dir: string) => rows(dir, "SELECT kind, auto, checkout, from_session, body_json FROM handovers ORDER BY id");
    expect(compact()).toBeNull();
    for (const dir of [a, b]) expect(saved(dir), dir).toEqual([]);
    const fa = task(a, { worktree: true });
    // Workers write no session handover.
    expect(compact({ agent_id: "W" })).toBeNull();
    expect(saved(a)).toEqual([]);
    expect(compact()).toBeNull();
    const [h, ...more] = saved(a);
    expect(more).toEqual([]);
    expect(h).toMatchObject({ kind: "session", auto: 1, checkout: ws, from_session: S });
    expect(JSON.parse(h.body_json).tasks.map((t: { task: { id: number } }) => t.task.id)).toEqual([fa.id]);
    // The session holds nothing in b, so b gets no row.
    expect(saved(b)).toEqual([]);
    expect(rows(a, "SELECT payload_json FROM events WHERE kind = 'handover_saved'").map((x) => JSON.parse(x.payload_json)))
      .toEqual([{ id: 1, kind: "session", auto: true }]);
  });

  test("HQ PreCompact still saves in the members it can read when another member can't be opened", () => {
    const { ws, a, b } = workspace();
    const fa = task(a, { worktree: true });
    saveWorkspaceHandover(findWorkspace(ws)!, deps, { goal: "ship the cart", plan: ["docs later"] }, { session_id: S }, false);
    editPolicy(b, (y) => y.replace(/^ {2}spike: .*$/m, "  spike: [explore, dance]"));
    // A manual handover can't tell whether the session works in b, so it is refused, naming b, and writes nothing.
    expect(() => saveWorkspaceHandover(findWorkspace(ws)!, deps, { goal: "g" }, { session_id: S }, false)).toThrow(/^b: .*dance/);
    expect(rows(a, "SELECT id FROM handovers")).toHaveLength(1);
    expect(hook("pre-compact", ws, { hook_event_name: "PreCompact", trigger: "auto" })).toBeNull();
    const saved = rows(a, "SELECT auto, checkout, body_json FROM handovers ORDER BY id");
    expect(saved.map((r) => r.auto)).toEqual([0, 1]);
    expect(saved[1].checkout).toBe(ws);
    expect(JSON.parse(saved[1].body_json)).toMatchObject({ goal: "ship the cart", plan: ["docs later"] });
    const lines = ctx(hook("session-start", ws, { hook_event_name: "SessionStart", source: "compact" })).split("\n");
    expect(lines).toContain("goal: ship the cart");
    expect(lines).toContain(`a #${fa.id} next: plan`);
    expect(lines).toContain("estack: context was compacted; this is the recorded state of your work. Re-read the listed files before changing anything.");
  });

  test("after compaction, HQ SessionStart shows the recorded state instead of offering the handover", () => {
    const { ws, a, b } = workspace();
    const fa = task(a, { worktree: true });
    const fb = task(b, { worktree: true });
    saveWorkspaceHandover(findWorkspace(ws)!, deps, { goal: "ship the cart", plan: ["docs later"], files: ["notes.md"] }, { session_id: S }, false);
    writeFileSync(join(fb.cwd, "new.ts"), "x");
    hook("pre-compact", ws, { hook_event_name: "PreCompact", trigger: "auto" });
    const lines = ctx(hook("session-start", ws, { hook_event_name: "SessionStart", source: "compact" })).split("\n");
    expect(lines).toContain("goal: ship the cart");
    expect(lines).toContain("plan: docs later");
    expect(lines).toContain(`a #${fa.id} next: plan`);
    expect(lines).toContain(`b #${fb.id} next: plan`);
    expect(lines.find((l) => l.startsWith("files: "))).toBe(`files: notes.md, ${join(fb.cwd, "new.ts")}`);
    expect(lines).toContain("estack: context was compacted; this is the recorded state of your work. Re-read the listed files before changing anything.");
    expect(lines.join("\n")).not.toContain("handover is waiting");
  });
});

describe("the command gate reads commands, not text (spec 17.7)", () => {
  test("a string a shell or eval runs is still judged; a mention inside it passes; each part counts on its own", () => {
    const { a } = workspace();
    mkdirSync(join(a, "sub"));
    for (const command of [`bash -c "git push origin main"`, `eval "git commit --no-verify"`, "echo hi; git commit --no-verify"]) {
      expect.soft(decision(bash(a, command)), command).toBe("deny");
    }
    for (const command of [`sh -c 'grep "git push" docs'`, "git log | head -5", `grep -rn "git push" docs`, `git commit -m "docs: never pass --no-verify"`]) {
      expect.soft(bash(a, command), command).toBeNull();
    }
    const r = bash(a, "cd sub && npm run deploy");
    expect(decision(r)).toBe("ask");
    expect(reason(r)).toBe("deploy needs the owner's approval (pattern npm run deploy*)");
    expect(reason(bash(a, "git clean -fdx"))).toMatch(/^engine_state: blocked by estack \(pattern git clean -x\): .*\.estack\/state\.db.*-e \.estack/);
  });

  test("a push over ssh is the remote's: it never runs on its own, even on the branch verify passed on (R9b)", () => {
    const { a } = workspace();
    const f = task(a, { worktree: true });
    markVerifyDone(a, f.id);
    expect(decision(bash(a, `git push origin ${f.branch}`))).toBe("allow");
    // A second push the gate sees only as text (R8) is no single push either.
    for (const command of [`ssh host 'git push origin ${f.branch}'`, `ssh -p 22 host git push origin ${f.branch}`,
      `git push origin ${f.branch} && setsid git push origin other`]) {
      const r = bash(a, command);
      expect.soft(decision(r), command).toBe("ask");
      expect.soft(reason(r), command).toContain("sends more than that branch");
    }
  });

  test("Claude Code's PR and push forms with a substitution run on their own after verify, and are denied once the commit changed", () => {
    const { a } = workspace();
    const f = task(a, { worktree: true });
    markVerifyDone(a, f.id);
    const pr = `gh pr create --head ${f.branch} --title "feat: x" --body "$(cat <<'EOF'\n## Summary\n- never --no-verify\nEOF\n)"`;
    const push = `cd ${f.cwd} && git push -u origin "$(git branch --show-current)"`;
    for (const command of [pr, push]) expect.soft(decision(bash(a, command)), command).toBe("allow");
    writeFileSync(join(f.cwd, "later.ts"), "x");
    git(f.cwd, "add", "-A");
    git(f.cwd, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "later");
    for (const command of [pr, push]) {
      const r = bash(a, command);
      expect.soft(decision(r), command).toBe("deny");
      expect.soft(reason(r), command).toMatch(/^commit [0-9a-f]+ was added after verify/);
    }
  });

  test("a push in a here-document ssh sends asks even on the verified branch", () => {
    const { a } = workspace();
    const f = task(a, { worktree: true });
    markVerifyDone(a, f.id);
    for (const command of [`ssh host <<'EOF'\ngit push origin ${f.branch}\nEOF`, `ssh host 'bash -s' <<'EOF'\ngit push origin ${f.branch}\nEOF`,
      `ssh host "sudo bash" <<'EOF'\ngit push origin ${f.branch}\nEOF`]) {
      const r = bash(a, command);
      expect.soft(decision(r), command).toBe("ask");
      expect.soft(reason(r), command).toContain("sends more than that branch");
    }
  });

  test("a ref that prints the current branch is the branch of the folder the shell runs it in, not git -C's", () => {
    const { a } = workspace();
    const f = task(a, { worktree: true });
    markVerifyDone(a, f.id);
    // From the main checkout (on main) the substitution prints main, so this pushes main.
    const r = bash(a, `git -C ${f.cwd} push -u origin "$(git branch --show-current)"`);
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toContain("pushing into main goes through a PR");
    expect(decision(bash(a, `cd ${f.cwd} && git push -u origin "$(git branch --show-current)"`))).toBe("allow");
  });

  test("an unknown program running a push is judged by the push gate (R8)", () => {
    const { a } = workspace();
    for (const command of ["setsid git push origin main", "git submodule foreach git push origin main"]) {
      expect.soft(decision(bash(a, command)), command).toBe("deny");
    }
  });

  test("from a member without estack, a commit is found by its words, and a mention of one passes", () => {
    const { ws, c } = workspace();
    expect(reason(bash(ws, `cd ${c} && git commit -m x`))).toBe(notSetUpReason(c));
    expect(bash(ws, `cd ${c} && grep -rn "git commit" .`)).toBeNull();
    // From the workspace folder, only a push names no repository; a mention is no push.
    expect(bash(ws, `grep -rn "git push" ${c}`)).toBeNull();
  });
});

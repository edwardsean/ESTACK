import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openEngine } from "../src/engine";
import { runCheck } from "../src/checks";
import { runHook } from "../src/hooks";
import { skipStep } from "../src/owner";
import { planTasks, withdrawTask } from "../src/plan";
import { DEFAULT_POLICY_YAML, initRepo, parsePolicy } from "../src/policy";
import { DEFAULT_REVIEW_PATHS } from "../src/review-paths";
import { completeStep, getTask, insertBinding, startTask } from "../src/tasks";
import type { Actor, EngineError } from "../src/types";
import { fakeExec, makeRepo, tempDir } from "./helpers";

const main: Actor = { session_id: "s1" }, reviewer: Actor = { session_id: "s1", agent_id: "rev" }, second: Actor = { session_id: "s1", agent_id: "rev2" }, worker: Actor = { session_id: "s1", agent_id: "w1" };
const PR = "https://github.com/o/r/pull/7";
const refusal = (f: () => unknown) => { try { f(); } catch (x) { return (x as EngineError).message; } throw new Error("did not throw"); };
const paths = (list: string) => (y: string) => y.replace(/^review_paths:.*\n.*\n/m, `review_paths: ${list}\n`);

function setup(type = "quick", edit: (yaml: string) => string = (y) => y) {
  const dir = makeRepo();
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), text); }
    git("add", "-A"); git("commit", "-q", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  initRepo(dir);
  const p = join(dir, ".estack", "policy.yaml");
  writeFileSync(p, edit(readFileSync(p, "utf8").replace(/^ {2}(verify|test):.*$/gm, '  $1: "true"')));
  commit({ "a.ts": "1" });
  git("checkout", "-q", "-b", "work");
  const pull = { headRefName: "work", baseRefName: "main" };
  const e = openEngine(dir, { exec: { ...fakeExec({}), run: (f, a, o) => fakeExec({ [`pr view ${PR} --json headRefName,baseRefName`]: { code: 0, stdout: JSON.stringify(pull) } }).run(f, a, o) } });
  const start = () => startTask(e, { title: "t", type, goal: "g", done_check: "d", actor: main, cwd: dir }).task.id;
  let id = start();
  const t = {
    e, dir, git, commit, pull,
    get id() { return id; },
    again: () => { id = start(); },
    verify: () => runCheck(e, { task_id: id, step: "verify", actor: main }),
    review: (findings = "read login.ts, no way round the check", actor = reviewer, verdict: "approve" | "changes" = "approve", sha: string | undefined = git("rev-parse", "HEAD")) =>
      completeStep(e, { task_id: id, step: "review", evidence: { kind: "review", verdict, findings, ...(sha ? { commit: sha } : {}) }, actor }),
    pr: () => completeStep(e, { task_id: id, step: "pr", evidence: { kind: "pr", url: PR }, actor: main }),
    steps: () => getTask(e, id).steps.map((s) => `${s.name}:${s.status}`),
    /** What the hooks see when an agent uses a tool. */
    uses: (actor: Actor, tool: string, input: Record<string, unknown>, cwd = dir) =>
      runHook("pre-tool-use", { hook_event_name: "PreToolUse", session_id: actor.session_id, agent_id: actor.agent_id, cwd, tool_name: tool, tool_input: input, tool_use_id: `u${Math.random()}` }, { exec: fakeExec({}) }),
    events: (kind: string) => (e.db.prepare("SELECT actor, payload_json FROM events WHERE kind = ? ORDER BY id").all(kind) as { actor: string; payload_json: string }[]).map((x) => ({ actor: x.actor, ...JSON.parse(x.payload_json) })),
  };
  return t;
}

describe("every code change needs a review", () => {
  test("a quick task gets a review step, which only another agent can complete", () => {
    const t = setup();
    t.commit({ "src/login.ts": "1", "src/login.test.ts": "1", "README.md": "1", "package-lock.json": "{}" });
    const r = t.verify();
    expect(r.review_needed).toEqual([{ file: "src/login.ts", why: "changed" }]);
    expect(r.note).toContain("Dispatch estack:estack-code-reviewer with the task id (#1, repo ");
    expect(t.steps()).toEqual(["verify:done", "review:pending", "pr:pending"]);
    expect(t.events("review_required")).toEqual([{ actor: "s1/main", files: ["src/login.ts"], reopened: false }]);
    expect(refusal(t.pr)).toContain('step "pr" is not next');
    expect(refusal(() => t.review("fine", main))).toContain("different agent than the author");
    t.review();
    expect(t.pr().task.status).toBe("done");
  });

  test("a change only to tests, prose or lockfiles needs none", () => {
    const t = setup();
    t.commit({ "src/x.test.ts": "1", "docs/x.md": "1", "uv.lock": "1", "pkg/x_test.go": "1", "docs/flow.png": "1", "docs/flow.svg": "1", "notes.txt": "1" });
    expect(t.verify().review_needed).toBeUndefined();
    expect(t.steps()).toEqual(["verify:done", "pr:pending"]);
    expect(t.pr().task.status).toBe("done");
  });

  test("what only looks like prose or a test is code", () => {
    const t = setup();
    const files = ["CMakeLists.txt", "api/openapi.spec.yaml", "requirements-dev.txt", "site/page.mdx"];
    t.commit(Object.fromEntries(files.map((f) => [f, "1"])));
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(files);
  });

  test("an approval covers what it saw: code changed later needs another look, and only that code", () => {
    const t = setup();
    t.commit({ "db/migrations/1.sql": "a", "db/migrations/2.sql": "a" });
    t.verify();
    t.review();
    t.commit({ "docs/x.md": "2" });
    expect(t.verify().review_needed).toBeUndefined();
    t.commit({ "db/migrations/2.sql": "b" });
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["db/migrations/2.sql"]);
    expect(t.steps()).toEqual(["verify:done", "review:pending", "pr:pending"]);
    expect(t.events("review_required").at(-1)).toMatchObject({ reopened: true });
    t.review("read 2.sql again");
    expect(t.pr().task.status).toBe("done");
  });

  test("code committed after the last verify is caught at the pr step", () => {
    const t = setup();
    t.commit({ "docs/x.md": "2" });
    t.verify();
    t.commit({ "deploy/run.sh": "1" });
    expect(refusal(t.pr)).toContain("deploy/run.sh");
    expect(t.steps()).toEqual(["verify:done", "review:pending", "pr:pending"]);
    t.review();
    expect(t.pr().task.status).toBe("done");
  });

  test("an approval that does not say what was checked is refused", () => {
    const t = setup();
    t.commit({ "src/auth/a.ts": "1" });
    t.verify();
    expect(refusal(() => t.review("  "))).toContain("what you checked");
    t.review("checked every caller");
    expect(t.pr().task.status).toBe("done");
  });

  test("a long list of files is cut in the note, not in the result", () => {
    const t = setup();
    t.commit(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`src/m${i}.ts`, "1"])));
    const r = t.verify();
    expect(r.review_needed).toHaveLength(20);
    expect(r.note).toContain("and 5 more");
  });

  test("the owner can skip it, narrow it or turn it off", () => {
    const skipped = setup();
    skipped.commit({ "src/auth/a.ts": "1" });
    skipped.verify();
    skipStep(skipped.e, { task_id: skipped.id, step: "review", reason: "read it myself" }, {});
    expect(skipped.pr().task.status).toBe("done");
    const own = setup("quick", paths('["**/orders/**"]'));
    own.commit({ "src/auth/a.ts": "1", "src/orders/b.ts": "1" });
    expect(own.verify().review_needed?.map((c) => c.file)).toEqual(["src/orders/b.ts"]);
    const off = setup("quick", paths("[]"));
    off.commit({ "src/auth/a.ts": "1" });
    expect(off.verify().review_needed).toBeUndefined();
  });

  test.each(["src/auth", "src/auth/", "./src/auth", "SRC/Auth", "src/auth/**"])("review_paths takes the folder %s with all that is in it", (folder) => {
    const t = setup("quick", paths(JSON.stringify([folder])));
    t.commit({ "src/auth/a.ts": "1", "src/auth/deep/b.ts": "1", "src/authors.ts": "1", "lib/src/auth/c.ts": "1" });
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["src/auth/a.ts", "src/auth/deep/b.ts"]);
  });

  test.each([".", "./", "/"])("review_paths of %s is all of it", (all) => {
    const t = setup("quick", paths(JSON.stringify([all])));
    t.commit({ "src/a.ts": "1", "b.ts": "1" });
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["b.ts", "src/a.ts"]);
  });

  test("verify says so when an entry of review_paths names nothing, so nobody believes that code is reviewed", () => {
    const t = setup("quick", paths('["auth", "/src/orders", "**/pay/**"]'));
    t.commit({ "src/auth/a.ts": "1", "src/orders/b.ts": "1" });
    const r = t.verify();
    expect(r.review_needed?.map((c) => c.file)).toEqual(["src/orders/b.ts"]);
    expect(r.note).toContain("name nothing in this repository, so no code is reviewed for them: auth, **/pay/**");
    const fine = setup("quick", paths('["src"]'));
    fine.commit({ "README.md": "1", "src/a.test.ts": "1" });
    expect(fine.verify().note).toBeUndefined();
  });

  test("review_paths takes a single file too", () => {
    const t = setup("quick", paths('["src/pay.ts"]'));
    t.commit({ "src/pay.ts": "1", "src/pay.tsx": "1" });
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["src/pay.ts"]);
  });

  test("a policy written before the rule reviews everything too", () => {
    expect(parsePolicy(DEFAULT_POLICY_YAML).review_paths).toEqual(DEFAULT_REVIEW_PATHS);
    const older = DEFAULT_POLICY_YAML.replace(/^review_paths:.*\n.*\n/m, "");
    expect(older).not.toContain("review_paths");
    expect(parsePolicy(older).review_paths).toEqual(DEFAULT_REVIEW_PATHS);
  });
});

describe("nobody approves their own work", () => {
  const code = (t: ReturnType<typeof setup>) => { t.commit({ "src/a.ts": "1" }); t.verify(); };

  test("an agent that was let edit in the worktree can't, whoever recorded the commit", () => {
    const t = setup("bugfix");
    expect(t.uses(worker, "Edit", { file_path: join(t.dir, "src/a.ts") })).toBeNull();
    expect(t.uses(worker, "Edit", { file_path: join(t.dir, "src/a.ts") })).toBeNull();
    expect(t.events("wrote_code").map((x) => x.actor)).toEqual(["s1/w1"]);                      // once
    const sha = t.commit({ "src/a.ts": "1" });
    t.e.db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name IN ('reproduce','reuse_check')").run(t.id);
    completeStep(t.e, { task_id: t.id, step: "fix", evidence: { kind: "commit", sha }, actor: main });
    t.e.db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name = 'test'").run(t.id);
    t.verify();
    expect(refusal(() => t.review("looks fine", worker))).toContain("this one worked on the change");
    t.review();
    expect(t.pr().task.status).toBe("done");
  });

  test("nor can a worker who wrote a part of it: a part of a part and a withdrawn one count too", () => {
    const t = setup(), third: Actor = { session_id: "s1", agent_id: "w3" };
    const part = (title: string, by: Actor, parent = t.id) => {
      const id = planTasks(t.e, { parent_task_id: parent, tasks: [{ title, type: "quick", goal: "g", done_check: "d", area: [`src/${title}`] }], actor: main }).tasks[0].task.id;
      const { task } = startTask(t.e, { task_id: id, worktree: true, actor: main, cwd: t.dir });
      expect(t.uses(by, "Edit", { file_path: join(task.cwd, `src/${title}/x.ts`) }, task.cwd)).toBeNull();
      return task;
    };
    const built = part("built", worker), dropped = part("dropped", second);
    part("inner", third, built.id);
    mkdirSync(join(built.cwd, "src/built"), { recursive: true }); writeFileSync(join(built.cwd, "src/built/x.ts"), "1");
    execFileSync("git", ["add", "-A"], { cwd: built.cwd }); execFileSync("git", ["commit", "-q", "-m", "part"], { cwd: built.cwd });
    withdrawTask(t.e, dropped.id, main);
    t.git("merge", "-q", "--no-ff", "-m", "merge", built.branch);
    t.verify();
    for (const a of [worker, second, third]) expect.soft(refusal(() => t.review("looks fine", a)), a.agent_id).toContain("this one worked on the change");
    t.review("read src/built");
    expect(t.steps()).toContain("review:done");
  });

  test("an edit or commit counts for every open task in the checkout, whichever branch it is on", () => {
    const t = setup();
    t.git("checkout", "-q", "-b", "next");
    t.again();
    expect(t.uses(worker, "Edit", { file_path: join(t.dir, "src/a.ts") })).toBeNull();
    t.uses(second, "Bash", { command: "git commit -qam x" });
    code(t);
    for (const a of [worker, second]) expect.soft(refusal(() => t.review("looks fine", a)), a.agent_id).toContain("this one worked on the change");
  });

  test("an edit that was refused makes nobody an author", () => {
    const t = setup();
    expect(t.uses(worker, "Edit", { file_path: join(t.dir, ".env") })).not.toBeNull();
    code(t);
    t.review("read it", worker);
    expect(t.pr().task.status).toBe("done");
  });

  test.each(["git commit -qam x", "git -C . cherry-pick abc123", "cd src && git am < /tmp/x.patch", "git apply /tmp/x.patch", "git revert HEAD"])("nor can an agent that ran %s there", (command) => {
    const t = setup();
    code(t);
    t.uses(worker, "Bash", { command });
    expect(refusal(() => t.review("looks fine", worker))).toContain("this one worked on the change");
  });

  test.each(["git apply --check /tmp/x.patch", "git commit --dry-run", "git log -5", "git diff main"])("%s leaves a reviewer a reviewer", (command) => {
    const t = setup();
    code(t);
    t.uses(reviewer, "Bash", { command });
    t.review();
    expect(t.pr().task.status).toBe("done");
  });

  test("a commit in another folder is not one on this task", () => {
    const t = setup();
    code(t);
    const other = tempDir("estack-scratch-");
    execFileSync("git", ["init", "-q", other]);
    t.uses(reviewer, "Bash", { command: `git -C ${other} commit --allow-empty -m x` });
    t.review();
    expect(t.pr().task.status).toBe("done");
  });

  test("a session that took the task over after a restart can't either, and a session of its own can", () => {
    const t = setup();
    insertBinding(t.e, t.id, { session_id: "s2" });
    code(t);
    expect(refusal(() => t.review("fine", { session_id: "s2" }))).toContain("this session runs task #1: dispatch estack:estack-code-reviewer");
    t.review("read it", { session_id: "s3" });
    expect(t.pr().task.status).toBe("done");
  });

  test("who worked on an earlier task of the branch can't review the next one", () => {
    const t = setup();
    t.uses(worker, "Edit", { file_path: join(t.dir, "src/a.ts") });
    code(t);
    t.review();
    t.pr();
    t.again();
    t.commit({ "src/a.ts": "2" });
    t.verify();
    expect(refusal(() => t.review("fine", worker))).toContain("this one worked on the change");
  });
});

describe("a review is about the commit its reviewer read", () => {
  test("an approval must name it", () => {
    const t = setup();
    t.commit({ "src/a.ts": "1" });
    t.verify();
    expect(refusal(() => t.review("read it", reviewer, "approve", ""))).toContain("name the commit you read");
    expect(refusal(() => t.review("read it", reviewer, "approve", "deadbeef"))).toBe("commit deadbeef does not exist");
    expect(refusal(() => t.review("read it", reviewer, "approve", "HEAD"))).toBe("not a valid commit sha: HEAD");
    expect(t.steps()).toContain("review:pending");
  });

  test("code pushed while it was read stays unreviewed: the approval is kept, the step stays open", () => {
    const t = setup();
    const read = t.commit({ "src/a.ts": "1", "src/b.ts": "1" });
    t.verify();
    t.commit({ "src/b.ts": "2", "README.md": "2" });
    const r = t.review("read both", reviewer, "approve", read);
    expect(r.note).toContain(`your approval covers ${read}`);
    expect(r.note).toContain("src/b.ts");
    expect(r.note).not.toContain("src/a.ts");
    expect(r.next?.name).toBe("review");
    expect(r.evidence.at(-1)).toMatchObject({ step: "review", ok: true, payload: { verdict: "approve", head_sha: read } });
    expect(refusal(t.pr)).toContain('step "pr" is not next');
    t.verify();
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["src/b.ts"]);
    t.review("read b.ts again");
    expect(t.pr().task.status).toBe("done");
  });

  test("prose added since leaves the approval whole", () => {
    const t = setup();
    const read = t.commit({ "src/a.ts": "1" });
    t.verify();
    t.commit({ "README.md": "2" });
    expect(t.review("read it", reviewer, "approve", read).note).toBeUndefined();
    expect(t.steps()).toEqual(["verify:done", "review:done", "pr:pending"]);
  });

  test("after a rebase the approval still counts for what is the same, and a commit that is gone counts for nothing", () => {
    const t = setup();
    const read = t.commit({ "src/a.ts": "1", "src/b.ts": "1" });
    t.verify();
    t.review();
    t.git("commit", "-q", "--amend", "-m", "again");
    expect(t.verify().review_needed).toBeUndefined();
    t.git("reflog", "expire", "--expire=now", "--all");
    t.git("gc", "-q", "--prune=now");
    expect(() => t.git("cat-file", "-e", `${read}^{commit}`)).toThrow();
    expect(refusal(t.pr)).toContain("src/a.ts");
    t.review("read it after the rebase");
    expect(t.pr().task.status).toBe("done");
  });
});

describe("a review that asks for changes", () => {
  test("is recorded and answered, not refused, and the next one closes the step", () => {
    const t = setup();
    t.commit({ "src/a.ts": "1" });
    t.verify();
    for (let i = 0; i < 2; i++) {
      const r = t.review("a hole", reviewer, "changes");
      expect(r.note).toContain("changes requested");
      expect(r.next?.name).toBe("review");
      expect(r.evidence.at(-1)).toMatchObject({ ok: false, payload: { verdict: "changes", findings: "a hole" } });
    }
    t.commit({ "src/a.ts": "2" });
    t.verify();
    t.review("the hole is closed");
    expect(t.pr().task.status).toBe("done");
  });

  test("counts after another reviewer approved, for as long as the task is open", () => {
    const t = setup();
    const sha = t.commit({ "src/a.ts": "1" });
    t.verify();
    t.review();
    expect(t.steps()).toContain("review:done");
    t.review("a hole the first one missed", second, "changes", sha);
    expect(t.steps()).toEqual(["verify:done", "review:pending", "pr:pending"]);
    expect(t.events("review_required").at(-1)).toMatchObject({ actor: "s1/rev2", files: [], reopened: true });
    expect(refusal(t.pr)).toContain('step "pr" is not next');
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["src/a.ts"]);        // the older approval doesn't settle it
    t.commit({ "src/a.ts": "2" });
    t.review("closed", second);
    expect(t.pr().task.status).toBe("done");
    expect(refusal(() => t.review("too late", second, "changes"))).toContain("is done");
  });

  test("stays asked for until a reviewer approves after it, whatever the author changed", () => {
    const t = setup();
    const sha = t.commit({ "src/f.ts": "1", "src/g.ts": "1" });
    t.verify();
    t.review();
    t.review("g.ts has a hole", second, "changes", sha);
    t.commit({ "src/f.ts": "2" });
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["src/f.ts", "src/g.ts"]);
    t.review("read both, the hole is closed");
    expect(t.pr().task.status).toBe("done");
  });

  test("isn't settled by another reviewer's late approval of an older commit, and is by one of the commit it named or a later one", () => {
    const t = setup();
    const one = t.commit({ "src/f.ts": "1", "src/g.ts": "1" });
    t.verify();
    const two = t.commit({ "src/f.ts": "2", "src/g.ts": "1" });
    t.review("g.ts has a hole", second, "changes", two);
    t.review("read both", reviewer, "approve", one);
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["src/f.ts", "src/g.ts"]);
    t.review("read both, the hole is none", reviewer, "approve", two);
    expect(t.verify().review_needed).toBeUndefined();
    expect(t.pr().task.status).toBe("done");
  });

  test("can still be settled after a rebase took the commit it named off the branch", () => {
    const t = setup();
    t.commit({ "src/a.ts": "1" });
    t.verify();
    t.review("a hole", second, "changes");
    writeFileSync(join(t.dir, "src/a.ts"), "2");
    t.git("commit", "-qa", "--amend", "-m", "again");
    t.review("closed");
    expect(t.pr().task.status).toBe("done");
  });

  test("needs a review step, and a reviewer like any other", () => {
    const t = setup();
    expect(refusal(() => t.review("early", reviewer, "changes"))).toContain("no open review");
    t.commit({ "src/a.ts": "1" });
    t.verify();
    expect(refusal(() => t.review("mine", main, "changes"))).toContain("different agent than the author");
  });
});

describe("the review step follows the branch", () => {
  test("it goes when the branch no longer changes code, at verify and at the pr step", () => {
    for (const again of [true, false]) {
      const t = setup();
      t.commit({ "src/a.ts": "1", "README.md": "1" });
      t.verify();
      t.review("drop this", reviewer, "changes");
      rmSync(join(t.dir, "src"), { recursive: true });
      t.commit({ "README.md": "2" });
      if (again) {
        expect(t.verify().review_needed).toBeUndefined();
        expect(t.steps()).toEqual(["verify:done", "pr:pending"]);
      }
      expect(t.pr().task.status).toBe("done");
      expect(t.events("review_dropped")).toHaveLength(1);
    }
  });

  test("it closes again when the change no approval covered is taken back, at verify and at the pr step", () => {
    const t = setup();
    t.commit({ "src/a.ts": "1" });
    t.verify();
    t.review();
    t.commit({ "src/a.ts": "2" });
    expect(t.verify().review_needed).toHaveLength(1);
    t.commit({ "src/a.ts": "1" });
    expect(t.verify().review_needed).toBeUndefined();
    expect(t.steps()).toEqual(["verify:done", "review:done", "pr:pending"]);
    expect(t.pr().task.status).toBe("done");
    t.again();                                             // the approval is an earlier task's: the added step goes
    t.commit({ "src/a.ts": "3" });
    expect(t.verify().review_needed).toHaveLength(1);
    t.commit({ "src/a.ts": "1" });
    expect(t.pr().task.status).toBe("done");
    expect(t.steps()).toEqual(["verify:done", "pr:done"]);
  });

  test("a type's own review step stays, code or not", () => {
    const t = setup("feature");
    t.e.db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name NOT IN ('verify','review','pr')").run(t.id);
    t.commit({ "README.md": "1" });
    t.verify();
    expect(refusal(t.pr)).toContain('the next step is "review"');
  });

  test("a worker's own review step is never closed for it", () => {
    const t = setup("feature");
    const id = planTasks(t.e, { parent_task_id: t.id, tasks: [{ title: "part", type: "feature", goal: "g", done_check: "d", area: ["src/part"] }], actor: main }).tasks[0].task.id;
    const { task } = startTask(t.e, { task_id: id, worktree: true, actor: main, cwd: t.dir });
    const commit = (text: string) => { mkdirSync(join(task.cwd, "src/part"), { recursive: true }); writeFileSync(join(task.cwd, "src/part/x.ts"), text); execFileSync("git", ["add", "-A"], { cwd: task.cwd }); execFileSync("git", ["commit", "-q", "-m", text], { cwd: task.cwd }); return execFileSync("git", ["rev-parse", "HEAD"], { cwd: task.cwd, encoding: "utf8" }).trim(); };
    const one = commit("1");
    t.e.db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name NOT IN ('verify','review','merge')").run(id);
    commit("2");
    runCheck(t.e, { task_id: id, step: "verify", actor: main });
    completeStep(t.e, { task_id: id, step: "review", evidence: { kind: "review", verdict: "approve", findings: "read it", commit: one }, actor: reviewer });
    runCheck(t.e, { task_id: id, step: "verify", actor: main });
    expect(getTask(t.e, id).steps.find((s) => s.name === "review")?.status).toBe("pending");
  });

  test("a type that puts it after the pr step can finish", () => {
    const t = setup("late", (y) => y.replace(/^task_types:\n/m, "task_types:\n  late: [verify, pr, review]\n"));
    t.commit({ "src/a.ts": "1" });
    t.verify();
    expect(t.steps()).toEqual(["verify:done", "review:pending", "pr:pending"]);
    t.review();
    expect(t.pr().task.status).toBe("done");
  });

  test("follow-up work on the branch is reviewed alone", () => {
    const t = setup();
    t.commit({ "src/a.ts": "1", "src/b.ts": "1" });
    t.verify();
    t.review();
    t.pr();
    t.again();
    t.commit({ "README.md": "typo" });
    expect(t.verify().review_needed).toBeUndefined();
    t.commit({ "src/b.ts": "2" });
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["src/b.ts"]);
  });

  test("a stacked PR answers for its own files: it is compared with the branch it goes into", () => {
    const t = setup();
    t.git("checkout", "-q", "-b", "first", "main");
    t.commit({ "src/first.ts": "1" });
    t.git("checkout", "-q", "work");
    t.git("merge", "-q", "--ff-only", "first");
    t.commit({ "src/own.ts": "1" });
    t.pull.baseRefName = "first";
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["src/first.ts", "src/own.ts"]);     // no PR yet
    skipStep(t.e, { task_id: t.id, step: "review", reason: "x" }, {});
    t.e.db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name = 'review'").run(t.id);
    const m = refusal(t.pr);
    expect(m).toContain("src/own.ts");
    expect(m).not.toContain("src/first.ts");
  });

  test("a stacked PR needs no review of what the PR below it changes", () => {
    const t = setup();
    t.git("checkout", "-q", "-b", "first", "main");
    t.commit({ "src/first.ts": "1" });
    t.git("checkout", "-q", "work");
    t.git("merge", "-q", "--ff-only", "first");
    t.commit({ "README.md": "1" });
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["src/first.ts"]);                    // no PR yet
    expect(refusal(t.pr)).toContain('the next step is "review"');
    t.pull.baseRefName = "first";
    expect(t.pr().task.status).toBe("done");
  });

  test("the branch is compared with the default branch as the remote has it", () => {
    const t = setup();
    const bare = tempDir("estack-origin-");
    t.git("init", "-q", "--bare", bare);
    t.git("remote", "add", "origin", bare);
    t.git("checkout", "-q", "main");
    t.commit({ "src/merged.ts": "1" });
    t.git("push", "-q", "origin", "main");
    t.git("reset", "-q", "--hard", "HEAD~1");                                              // the local main is behind
    t.git("checkout", "-q", "work");
    t.git("merge", "-q", "--ff-only", "origin/main");
    t.commit({ "src/own.ts": "1" });
    expect(t.verify().review_needed?.map((c) => c.file)).toEqual(["src/own.ts"]);
  });
});

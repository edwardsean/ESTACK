import { describe, expect, test } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openEngine, type Engine } from "../src/engine";
import { runCheck } from "../src/checks";
import { initRepo } from "../src/policy";
import { getTask, startTask } from "../src/tasks";
import { EngineError, type Actor } from "../src/types";
import { makeRepo, tempDir } from "./helpers";

const cto: Actor = { session_id: "s1" };

function writeCommands(dir: string, commands: Record<string, string>) {
  initRepo(dir);
  const p = join(dir, ".estack", "policy.yaml");
  const lines = Object.entries(commands).map(([k, v]) => `  ${k}: "${v}"`).join("\n");
  const text = readFileSync(p, "utf8").replace(/commands:[\s\S]*$/, `commands:\n${lines}\n`);
  writeFileSync(p, text);
}
function setup(commands: Record<string, string>, type = "feature") {
  const dir = makeRepo();
  writeCommands(dir, commands);
  const e = openEngine(dir);
  const t = startTask(e, { title: "t", type, goal: "g", done_check: "d", actor: cto, cwd: dir });
  return { e, id: t.task.id };
}
function force(e: Engine, id: number, names: string[]) {
  for (const n of names) e.db.prepare("UPDATE steps SET status='done' WHERE task_id=? AND name=?").run(id, n);
}
const code = (fn: () => unknown) => { try { fn(); } catch (x) { return x as EngineError; } throw new Error("did not throw"); };
const toTest = (e: Engine, id: number) => force(e, id, ["plan", "reuse_check", "implement"]);

describe("runCheck", () => {
  test("a passing test command completes the test step", () => {
    const { e, id } = setup({ test: "true" });
    toTest(e, id);
    const r = runCheck(e, { task_id: id, step: "test", actor: cto });
    expect(r.ok).toBe(true);
    const v = getTask(e, id);
    expect(v.steps.find((s) => s.name === "test")!.status).toBe("done");
    expect(v.evidence.at(-1)!.ok).toBe(true);
  });

  test("a failing command records evidence and leaves the step open", () => {
    const { e, id } = setup({ test: "exit 3" });
    toTest(e, id);
    const r = runCheck(e, { task_id: id, step: "test", actor: cto });
    expect(r.ok).toBe(false);
    expect(r.exit_code).toBe(3);
    const v = getTask(e, id);
    expect(v.steps.find((s) => s.name === "test")!.status).not.toBe("done");
    expect(v.evidence.at(-1)!.ok).toBe(false);
  });

  test("a hanging command times out and is recorded as failed", () => {
    const { e, id } = setup({ test: "sleep 5" });
    toTest(e, id);
    const r = runCheck(e, { task_id: id, step: "test", actor: cto, timeout_ms: 300 });
    expect(r.timed_out).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.exit_code).toBeNull();
    const v = getTask(e, id);
    expect(v.evidence.at(-1)!.payload.timed_out).toBe(true);
    expect(v.steps.find((s) => s.name === "test")!.status).not.toBe("done");
  });

  test("a command that ignores SIGTERM is still bounded by the timeout", () => {
    const { e, id } = setup({ test: "trap '' TERM; sleep 4" });
    toTest(e, id);
    const t0 = Date.now();
    const r = runCheck(e, { task_id: id, step: "test", actor: cto, timeout_ms: 300 });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.timed_out).toBe(true);
    expect(r.ok).toBe(false);
  });

  test("a timed-out check leaves nothing running", () => {
    const { e, id } = setup({ test: "sleep 37 & sleep 37; wait" });
    toTest(e, id);
    const running = () => spawnSync("pgrep", ["-f", "sleep 37"], { encoding: "utf8" }).stdout.trim();
    try {
      const r = runCheck(e, { task_id: id, step: "test", actor: cto, timeout_ms: 1000 });
      expect(r.timed_out).toBe(true);
      // A killed process can take a moment to leave the process table.
      const until = Date.now() + 2000;
      while (running() !== "" && Date.now() < until) spawnSync("sleep", ["0.1"]);
      expect(running()).toBe("");
    } finally {
      spawnSync("pkill", ["-KILL", "-f", "sleep 37"]);
    }
  });

  test("the command comes from policy, not the caller", () => {
    const { e, id } = setup({ test: "echo hi" });
    toTest(e, id);
    runCheck(e, { task_id: id, step: "test", actor: cto });
    const ev = getTask(e, id).evidence.at(-1)!;
    expect(ev.payload.command).toBe(e.policy.commands.test);
    expect(String(ev.payload.output_tail)).toContain("hi");
  });

  test("missing commands.verify is POLICY_INVALID", () => {
    const { e, id } = setup({ test: "true" });
    force(e, id, ["plan", "reuse_check", "implement", "test"]);
    const err = code(() => runCheck(e, { task_id: id, step: "verify", actor: cto }));
    expect(err.code).toBe("POLICY_INVALID");
    expect(err.message).toBe("policy.yaml has no commands.verify");
  });

  test("run_check on a non-command step is BAD_EVIDENCE", () => {
    const { e, id } = setup({ test: "true" });
    expect(code(() => runCheck(e, { task_id: id, step: "plan", actor: cto })).code).toBe("BAD_EVIDENCE");
  });
  test("the command evidence records the tested HEAD sha", () => {
    const { e, id } = setup({ test: "true" });
    toTest(e, id);
    runCheck(e, { task_id: id, step: "test", actor: cto });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: e.repo.root, encoding: "utf8" }).trim();
    expect(getTask(e, id).evidence.at(-1)!.payload.head_sha).toBe(head);
  });

  test("run_check refuses when the task's worktree is on another branch", () => {
    const dir = makeRepo("work");
    writeCommands(dir, { test: "true" });
    execFileSync("git", ["branch", "feat-x"], { cwd: dir });
    const e = openEngine(dir);
    const id = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: cto, cwd: dir, branch: "feat-x" }).task.id;
    toTest(e, id);
    const err = code(() => runCheck(e, { task_id: id, step: "test", actor: cto }));
    expect(err.code).toBe("BAD_EVIDENCE");
    expect(err.message).toBe(`worktree ${dir} is on work, task is on feat-x`);
    expect(getTask(e, id).evidence).toEqual([]);
  });

  test("verify refuses uncommitted changes to tracked files", () => {
    const dir = makeRepo("work");
    writeCommands(dir, { test: "true", verify: "true" });
    writeFileSync(join(dir, "a.txt"), "one\n");
    execFileSync("git", ["add", "a.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "a"], { cwd: dir });
    const e = openEngine(dir);
    const id = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: cto, cwd: dir }).task.id;
    force(e, id, ["plan", "reuse_check", "implement", "test"]);
    writeFileSync(join(dir, "a.txt"), "two\n");
    const err = code(() => runCheck(e, { task_id: id, step: "verify", actor: cto }));
    expect(err.code).toBe("BAD_EVIDENCE");
    expect(err.message).toContain("uncommitted changes");
    expect(err.message).toContain("commit or stash");
    expect(getTask(e, id).evidence).toEqual([]);
    execFileSync("git", ["commit", "-q", "-am", "two"], { cwd: dir });
    expect(runCheck(e, { task_id: id, step: "verify", actor: cto }).ok).toBe(true);
  });

  test("verify runs again after its step is done", () => {
    const dir = makeRepo();
    writeCommands(dir, { test: "true", verify: "test ! -f fail-verify" });
    execFileSync("git", ["checkout", "-q", "-b", "feat-v"], { cwd: dir });
    const e = openEngine(dir);
    const id = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: cto, cwd: dir }).task.id;
    force(e, id, ["plan", "reuse_check", "implement", "test"]);
    const verifyRows = () => getTask(e, id).evidence.filter((x) => x.step === "verify");
    const status = () => getTask(e, id).steps.find((s) => s.name === "verify")!.status;
    expect(runCheck(e, { task_id: id, step: "verify", actor: cto }).ok).toBe(true);
    const first = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    execFileSync("git", ["commit", "--allow-empty", "-m", "after verify"], { cwd: dir });
    const second = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    expect(runCheck(e, { task_id: id, step: "verify", actor: cto }).ok).toBe(true);
    expect(verifyRows().map((x) => [x.ok, x.payload.head_sha])).toEqual([[true, first], [true, second]]);
    expect(status()).toBe("done");
    expect(getTask(e, id).next?.name).toBe("review");
    writeFileSync(join(dir, "fail-verify"), "");
    execFileSync("git", ["add", "fail-verify"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "break verify"], { cwd: dir });
    expect(runCheck(e, { task_id: id, step: "verify", actor: cto }).ok).toBe(false);
    expect(verifyRows().map((x) => x.ok)).toEqual([true, true, false, false]);   // a failure is run once more
    expect(status()).toBe("done");
    // test is done too, but only verify runs again.
    expect(code(() => runCheck(e, { task_id: id, step: "test", actor: cto })).code).toBe("OUT_OF_ORDER");
    e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(id);
    expect(code(() => runCheck(e, { task_id: id, step: "verify", actor: cto })).code).toBe("TASK_CLOSED");
  });

  /** A task whose next step is verify, on its own branch, with `verify` as the command. Run counts live outside the repository. */
  function atVerify(verify: string) {
    const dir = makeRepo("work");
    writeCommands(dir, { test: "true", verify });
    const e = openEngine(dir);
    const id = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: cto, cwd: dir }).task.id;
    force(e, id, ["plan", "reuse_check", "implement", "test"]);
    return {
      dir, e, id,
      git: (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim(),
      verify: (timeout_ms?: number) => runCheck(e, { task_id: id, step: "verify", actor: cto, timeout_ms }),
      rows: () => getTask(e, id).evidence.filter((x) => x.step === "verify"),
      status: () => getTask(e, id).steps.find((s) => s.name === "verify")!.status,
    };
  }
  /** A command that adds one line to `log` per run and passes only on the runs listed. */
  const passesOn = (log: string, ...runs: number[]) =>
    `echo x >> ${log}; n=$(wc -l < ${log} | tr -d ' '); case $n in ${runs.join("|")}) exit 0;; esac; exit 1`;
  const runsIn = (log: string) => readFileSync(log, "utf8").split("\n").length - 1;

  test("verify refuses an untracked file git does not ignore, and names it", () => {
    const t = atVerify("true");
    writeFileSync(join(t.dir, "forgotten.ts"), "export {};\n");
    const err = code(() => t.verify());
    expect(err.code).toBe("BAD_EVIDENCE");
    expect(err.message).toContain("forgotten.ts");
    expect(err.message).toContain(".gitignore");
    expect(t.rows()).toEqual([]);
    t.git("add", "forgotten.ts");
    t.git("commit", "-q", "-m", "add it");
    expect(t.verify().ok).toBe(true);
  });

  test("ignored files and estack's own untracked files do not hold verify back", () => {
    const t = atVerify("true");
    writeFileSync(join(t.dir, ".gitignore"), "dist/\n");
    t.git("add", ".gitignore");
    t.git("commit", "-q", "-m", "ignore");
    mkdirSync(join(t.dir, "dist"));
    writeFileSync(join(t.dir, "dist", "out.js"), "");
    // The owner has not committed .estack/ yet, and agents may not commit the policy.
    expect(t.git("status", "--porcelain")).toBe("?? .estack/");
    expect(t.verify().ok).toBe(true);
  });

  test("verify sees untracked files even when git is configured to hide them", () => {
    const t = atVerify("true");
    t.git("config", "status.showUntrackedFiles", "no");
    writeFileSync(join(t.dir, "forgotten.ts"), "");
    expect(code(() => t.verify()).message).toContain("forgotten.ts");
  });

  test("a verify that fails twice leaves the step open and says to stop", () => {
    const t = atVerify("exit 3");
    const r = t.verify();
    expect(r).toMatchObject({ ok: false, exit_code: 3 });
    expect(r.flaky).toBeUndefined();
    expect(r.note).toContain("failed twice");
    expect(t.status()).not.toBe("done");
    expect(getTask(t.e, t.id).next?.name).toBe("verify");
    expect(t.rows().map((x) => x.ok)).toEqual([false, false]);
  });

  test("a verify that fails then passes on the same commit passes as flaky, with both runs recorded", () => {
    const log = join(tempDir("estack-runs-"), "log");
    const t = atVerify(passesOn(log, 2));
    const r = t.verify();
    expect(r).toMatchObject({ ok: true, flaky: true });
    expect(r.note).toContain("flaky");
    expect(t.rows().map((x) => [x.ok, x.payload.flaky])).toEqual([[false, undefined], [true, true]]);
    expect(new Set(t.rows().map((x) => x.payload.head_sha)).size).toBe(1);
    expect(t.status()).toBe("done");
  });

  test("a commit gets one automatic rerun; a later pass on it is still flaky, and a new commit starts clean", () => {
    const log = join(tempDir("estack-runs-"), "log");
    const t = atVerify(passesOn(log, 4, 5));
    expect(t.verify().ok).toBe(false);
    expect(runsIn(log)).toBe(2);
    expect(t.verify().ok).toBe(false);
    expect(runsIn(log)).toBe(3);
    expect(t.verify()).toMatchObject({ ok: true, flaky: true });
    t.git("commit", "-q", "--allow-empty", "-m", "next");
    const clean = t.verify();
    expect(clean.ok).toBe(true);
    expect(clean.flaky).toBeUndefined();
    expect(clean.note).toBeUndefined();
  });

  test("a failed verify is not run again when it timed out or left the checkout changed", () => {
    const slow = join(tempDir("estack-runs-"), "log");
    expect(atVerify(`echo x >> ${slow}; sleep 5`).verify(300).timed_out).toBe(true);
    expect(runsIn(slow)).toBe(1);
    // A second run would pass on what the first one left behind, not on the commit.
    const t = atVerify("test -f made || { touch made; exit 1; }");
    expect(t.verify().ok).toBe(false);
    expect(t.rows()).toHaveLength(1);
  });

  test("a failed test step is not run again", () => {
    const log = join(tempDir("estack-runs-"), "log");
    const { e, id } = setup({ test: `echo x >> ${log}; exit 1` });
    toTest(e, id);
    expect(runCheck(e, { task_id: id, step: "test", actor: cto }).ok).toBe(false);
    expect(runsIn(log)).toBe(1);
  });

  test("two run_check verify calls at once both add their evidence", async () => {
    const dir = makeRepo();
    const gate = tempDir("estack-gate-");
    // Each run waits inside its command until the other one is running too, so both passed the step check first.
    writeCommands(dir, { test: "true", verify: `mktemp ${gate}/run.XXXXXX; i=0; while [ $(ls ${gate} | wc -l) -lt 2 ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done; [ $i -lt 200 ]` });
    execFileSync("git", ["checkout", "-q", "-b", "feat-c"], { cwd: dir });
    const e = openEngine(dir);
    const id = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: cto, cwd: dir }).task.id;
    force(e, id, ["plan", "reuse_check", "implement", "test"]);
    const script = `import { openEngine } from ${JSON.stringify(join(__dirname, "../src/engine.ts"))};
import { runCheck } from ${JSON.stringify(join(__dirname, "../src/checks.ts"))};
const e = openEngine(${JSON.stringify(dir)});
try { const r = runCheck(e, { task_id: ${id}, step: "verify", actor: { session_id: "s2" } }); console.log(JSON.stringify({ ok: r.ok })); }
catch (x) { console.log(JSON.stringify({ error: String(x) })); }`;
    const tsx = join(__dirname, "../../node_modules/.bin/tsx");
    const child = spawn(tsx, ["-e", script], { env: { ...process.env, NODE_OPTIONS: "--no-warnings" }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const exited = new Promise((res) => child.on("exit", res));
    const mine = runCheck(e, { task_id: id, step: "verify", actor: cto });
    await exited;
    expect(mine.ok, mine.output_tail).toBe(true);
    expect(JSON.parse(out.trim())).toEqual({ ok: true });
    expect(getTask(e, id).evidence.filter((x) => x.step === "verify" && x.ok)).toHaveLength(2);
    expect(getTask(e, id).steps.find((s) => s.name === "verify")!.status).toBe("done");
  }, 30_000);

  test("a task started from a linked worktree records it and runs its check there", () => {
    const dir = makeRepo();
    writeCommands(dir, { test: "test -f only-in-worktree" });
    const wt = join(tempDir("estack-wt-"), "wt");
    execFileSync("git", ["worktree", "add", wt, "-b", "side"], { cwd: dir, stdio: "ignore" });
    writeFileSync(join(wt, "only-in-worktree"), "");
    const e = openEngine(wt);
    const t = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: cto });
    expect(t.task.cwd).toBe(wt);
    expect(t.task.branch).toBe("side");
    toTest(e, t.task.id);
    const r = runCheck(e, { task_id: t.task.id, step: "test", actor: cto });
    expect(r.ok, r.output_tail).toBe(true);
  });
});

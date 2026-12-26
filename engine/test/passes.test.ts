import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { MAX_CHECK_TIMEOUT_MS } from "../src/checks";
import { realExec, type Exec } from "../src/exec";
import { buildTaskBody } from "../src/handover";
import { planTasks, withdrawTask } from "../src/plan";
import { getTask } from "../src/tasks";
import type { EngineError } from "../src/types";
import { COPY, SCRIPT, checkRepo, main, put, sh } from "./check-rig";
import { tempDir } from "./helpers";

/** 5,000 letters of warnings on the second output, after the sum on the first one. */
const WARNS = "echo 412 passed; i=0; while [ $i -lt 120 ]; do echo \"warning: something old is used here, line $i\" >&2; i=$((i+1)); done";
/** More than the engine reads of one run. */
const LOUD = "head -c 70000000 /dev/zero | tr '\\0' 'x'";

describe("what a run says it covered", { timeout: 60_000 }, () => {
  test("the sum of the first output is still there after 5,000 letters of warnings, in the row and in the answer", () => {
    const w = checkRepo({ test: "true", verify: WARNS }).work(), r = w.verify();
    expect(r.ok).toBe(true);
    for (const x of [r, w.rows()[0].payload as unknown as typeof r]) {
      expect(x.output_tail).toMatch(/^412 passed\n--- stderr ---\n\[\d+ letters cut\]\nwarning: /);
      expect(x.output_tail.endsWith("line 119\n")).toBe(true);
      expect(x.output_tail.length).toBeLessThanOrEqual(4000);
      expect(x.covered).toEqual(["412 passed"]);
    }
  });

  test("a run that ended with 0 although its output names failures says both", () => {
    const w = checkRepo({ test: "true", verify: "(echo '  3 failed'; echo '  409 passed (1.2m)'; exit 1) | tail -5" }).work(), r = w.verify();
    expect(r).toMatchObject({ ok: true, exit_code: 0, covered: ["3 failed", "409 passed (1.2m)"] });
    expect(r.note).toContain("3 failed");
    expect(w.rows()[0].payload.covered).toEqual(["3 failed", "409 passed (1.2m)"]);
  });

  test("when the output gives no number, the answer says that it doesn't tell, and the row keeps an empty list", () => {
    const w = checkRepo({ test: "true", verify: "echo built" }).work(), r = w.verify();
    expect(r.covered).toBe("the output gives no number of tests, so it doesn't tell");
    expect(r.note ?? "").not.toMatch(/\b(all|full|everything)\b/i);
    expect(w.rows()[0].payload.covered).toEqual([]);
  });

  test("a failing check says what it counted too", () => {
    const w = checkRepo({ test: "true", verify: "echo '1 failed, 4 passed'; exit 1" }).work(), r = w.verify();
    expect(r).toMatchObject({ ok: false, covered: ["1 failed, 4 passed"] });
    expect(w.rows().map((x) => x.payload.covered)).toEqual([["1 failed, 4 passed"], ["1 failed, 4 passed"]]);
  });
});

describe("a pass belongs to one commit", { timeout: 60_000 }, () => {
  test("a commit made while verify ran: the row stays a pass and is proof for neither commit", () => {
    // The check of the commit before is broken. It passes only because the repair lands while it runs.
    const w = checkRepo({ test: "true", verify: "test -f done || { touch done; echo good > a.ts; git add -A; git commit -qm repair; }; grep -q good a.ts" }).work();
    const was = w.commit({ "a.ts": "broken\n" }), r = w.verify(), now = w.head();
    expect(now).not.toBe(was);
    expect(r).toMatchObject({ ok: true, changed_while_it_ran: { files: 0, names: [], from: was, to: now } });
    expect(r.note).toContain(`the branch moved from ${was.slice(0, 12)} to ${now.slice(0, 12)} while it ran`);
    expect(w.rows()).toHaveLength(1);
    expect(w.rows()[0]).toMatchObject({ ok: true, payload: { head_sha: null, uncommitted: 0, changed_while_it_ran: { from: was, to: now } } });
    expect(w.push().decision).toBe("deny");
    sh(w.cwd, `git reset -q --hard ${was}`);
    expect(w.push(undefined, "push-2").decision).toBe("deny");
    sh(w.cwd, `git reset -q --hard ${now}`);
    const again = w.verify();
    expect(again).toMatchObject({ ok: true });
    expect(again.flaky).toBeUndefined();
    expect(again.changed_while_it_ran).toBeUndefined();
    expect(w.push(undefined, "push-3").decision).toBe("allow");
  });

  test("files that appear while it ran are counted one by one, and refuse nothing", () => {
    const w = checkRepo({ test: "true", verify: "mkdir -p out && for i in $(seq 1 40); do echo x > \"out/ü $i.txt\"; done" }).work(), sha = w.commit(), r = w.verify();
    expect(r).toMatchObject({ ok: true, changed_while_it_ran: { files: 40 } });
    expect(r.note).toContain("40 files changed while it ran");
    expect(r.note).not.toContain("out/");
    const mark = w.rows()[0].payload.changed_while_it_ran as { names: string[] };
    expect(mark.names).toHaveLength(10);
    expect(mark.names[0]).toBe("out/ü 1.txt");
    expect(w.rows()[0]).toMatchObject({ ok: true, payload: { head_sha: sha, uncommitted: 0 } });
    expect(w.push().decision).toBe("allow");
    sh(w.cwd, "rm -r out");
    expect(w.verify().flaky).toBeUndefined();
  });

  test("a test on uncommitted work: what was changed before it began isn't said to change while it ran", () => {
    const r = checkRepo({ test: "test ! -f again || echo more >> a.ts", verify: "true" }), w = r.work({ type: "feature" }).ready();
    put(w.cwd, { "a.ts": "2\n", "b.ts": "new\n", "c/d.ts": "new\n" });
    const quiet = w.test();
    expect(quiet.ok).toBe(true);
    expect(quiet.changed_while_it_ran).toBeUndefined();
    expect(quiet.note).toBeUndefined();
    expect(w.rows()[0].payload).toMatchObject({ uncommitted: 3, head_sha: w.head() });
    expect(w.rows()[0].payload).not.toHaveProperty("changed_while_it_ran");
    // The same file once more, while it runs: git's list stays the same, the file doesn't.
    const w2 = r.work({ type: "feature" }).ready();
    put(w2.cwd, { "a.ts": "2\n", again: "" });
    expect(w2.test().changed_while_it_ran).toEqual({ files: 1, names: ["a.ts"] });
  });

  test("when git gives no answer after the run, the pass is written all the same, and says that nobody could look", () => {
    for (const answer of [{ code: 128, timedOut: false }, { code: null, timedOut: true }]) {
      let ran = false;
      const exec: Exec = {
        run: (file, args, opts) => (ran && file === "git" && (args[0] === "status" || args[0] === "rev-parse") ? { stdout: "", stderr: "no", durationMs: 1, ...answer } : realExec.run(file, args, opts)),
        shell: (command, opts) => { const r = realExec.shell(command, opts); ran = true; return r; },
      };
      const w = checkRepo({ test: "true", verify: "true" }, { exec }).work(), sha = w.commit(), r = w.verify();
      expect(r).toMatchObject({ ok: true, changed_while_it_ran: null });
      expect(r.note).toContain("nobody could look");
      expect(w.rows()[0]).toMatchObject({ ok: true, payload: { head_sha: sha, changed_while_it_ran: null } });
      ran = false;
      expect(w.push().decision).toBe("allow");
    }
  });

  test("a check that fails while the branch moves on keeps its commit, so that no older pass of it counts again", () => {
    const w = checkRepo({ test: "true", verify: "test ! -f ../../later || { git commit -q --allow-empty -m more; exit 1; }" }).work(), sha = w.commit();
    expect(w.verify().ok).toBe(true);
    put(w.cwd, { "../../later": "" });
    expect(w.verify()).toMatchObject({ ok: false, changed_while_it_ran: { from: sha } });
    expect(w.rows().map((x) => [x.ok, x.payload.head_sha])).toEqual([[true, sha], [false, sha]]);   // and it isn't run again on another commit
    sh(w.cwd, `git reset -q --hard ${sha}`);
    expect(w.push().decision).toBe("deny");
  });
});

describe("the newest finished run decides, by the order of the rows", { timeout: 60_000 }, () => {
  test("a slow pass is flaky when a quicker run failed on the commit while it was at work", async () => {
    const gate = tempDir("estack-gate-");
    const { e, dir, work } = checkRepo({ test: "true", verify: `if [ -f ${gate}/slow ]; then exit 1; fi; touch ${gate}/slow; while [ ! -f ${gate}/go ]; do sleep 0.05; done` }), w = work();
    const script = `import { openEngine } from ${JSON.stringify(join(__dirname, "../src/engine.ts"))};
import { runCheck } from ${JSON.stringify(join(__dirname, "../src/checks.ts"))};
console.log(JSON.stringify(runCheck(openEngine(${JSON.stringify(dir)}), { task_id: ${w.id}, step: "verify", actor: { session_id: "s1" } })));`;
    const child = spawn(join(__dirname, "../../node_modules/.bin/tsx"), ["-e", script], { env: { ...process.env, NODE_OPTIONS: "--no-warnings" }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const exited = new Promise((res) => child.on("exit", res));
    while (!existsSync(join(gate, "slow"))) await new Promise((x) => setTimeout(x, 30));
    expect(w.verify().ok).toBe(false);
    put(gate, { go: "" });
    await exited;
    expect(JSON.parse(out)).toMatchObject({ ok: true, flaky: true });
    expect(w.rows().map((x) => [x.ok, x.payload.flaky])).toEqual([[false, undefined], [false, undefined], [true, true]]);
    expect(e.db.prepare("SELECT COUNT(*) n FROM evidence WHERE kind = 'command'").get()).toEqual({ n: 3 });
  });

  test("the same command that failed as test on the clean commit makes the pass flaky, a failure on uncommitted work doesn't", () => {
    const flag = join(tempDir("estack-flag-"), "broken"), r = checkRepo({ test: `test ! -f ${flag} && ! grep -q bad a.ts`, verify: `test ! -f ${flag} && ! grep -q bad a.ts` });
    const w = r.work({ type: "feature" }).ready();
    put(w.cwd, { "a.ts": "bad\n" });
    expect(w.test().ok).toBe(false);
    sh(w.cwd, "git checkout -q -- a.ts");
    const clean = w.test();
    expect(clean.ok).toBe(true);
    expect(clean.flaky).toBeUndefined();
    const w2 = r.work({ type: "feature" }).ready();
    w2.commit({ "b.ts": "1\n" });
    writeFileSync(flag, "");
    expect(w2.test().ok).toBe(false);
    rmSync(flag);
    expect(w2.test()).toMatchObject({ ok: true, flaky: true });
    expect(w2.verify()).toMatchObject({ ok: true, flaky: true });
  });

  /** A feature at its test step. What stands in `during` happens while the next command is at work: another run that ends before it, for example. */
  const meeting = (commands: { test: string; verify: string }) => {
    const during: (() => void)[] = [];
    const exec: Exec = { run: realExec.run, shell: (command, opts) => { during.shift()?.(); return realExec.shell(command, opts); } };
    const { e, work } = checkRepo(commands, { exec }), w = work({ type: "feature" }).ready();
    w.commit({ "b.md": "1\n" });
    return { e, during, w, seen: () => w.rows().map((x) => [x.step, x.ok, x.payload.flaky ?? false]) };
  };
  /** One command for both steps, which fails while the file is there. */
  const oneCheck = () => { const broken = join(tempDir("estack-flag-"), "broken"), command = `test ! -f ${broken}`; return { broken, ...meeting({ test: command, verify: command }) }; };

  test("of two tests at once the one that fails later leaves its row and says so, and verify really runs", () => {
    const { broken, during, w, seen } = oneCheck();
    during.push(() => { expect(w.test().ok).toBe(true); writeFileSync(broken, ""); });
    expect(w.test()).toMatchObject({ ok: false, exit_code: 1 });
    expect(seen()).toEqual([["test", true, false], ["test", false, false]]);
    expect(w.push().decision).toBe("deny");
    rmSync(broken);
    const verify = w.verify();
    expect(verify).toMatchObject({ ok: true, flaky: true });
    expect(verify.counted_run).toBeUndefined();
    expect(w.push(undefined, "push-2").decision).toBe("allow");
  });

  test("a test that fails after verify was answered from another one takes that pass back, until verify has run", () => {
    const { broken, during, w, seen } = oneCheck();
    during.push(() => {
      w.test();
      expect(w.verify().counted_run).toBeDefined();
      expect(w.push().decision).toBe("allow");
      writeFileSync(broken, "");
    });
    const late = w.test();
    expect(late.ok).toBe(false);
    expect(late.note).toContain("a push is refused until verify passes again");
    expect(seen()).toEqual([["test", true, false], ["verify", true, false], ["verify", false, false]]);
    expect(w.push("gh pr create --fill", "pr")).toMatchObject({ decision: "deny", reason: expect.stringContaining("failed on") });
    rmSync(broken);
    expect(w.verify()).toMatchObject({ ok: true, flaky: true });
    expect(w.push("gh pr create --fill", "pr-2").decision).toBe("allow");
  });

  test("verify's pass stands when that failure is of another check, of more than the commit, or of an older commit", () => {
    for (const other of ["check", "files", "commit"]) {
      const broken = join(tempDir("estack-flag-"), "broken"), one = `test ! -f ${broken}`, { during, w, seen } = meeting({ test: one, verify: other === "check" ? `${one} && true` : one });
      if (other === "files") put(w.cwd, { "a.ts": "2\n" });
      during.push(() => {
        w.test();
        sh(w.cwd, "git checkout -q -- a.ts");
        if (other === "commit") w.commit();
        w.verify();
        writeFileSync(broken, "");
      });
      const late = w.test();
      expect(late.ok).toBe(false);
      expect(late.note ?? "", other).not.toContain("a push is refused");
      expect(seen(), other).toEqual([["test", true, false], ["verify", true, false], ["test", false, false]]);
      expect(w.push().decision, other).toBe("allow");
    }
  });

  test("a run that ends after its task was closed or its step skipped isn't written down, and the refusal says how it ended", () => {
    for (const [change, says] of [["UPDATE tasks SET status = 'done'", "TASK_CLOSED: task 1 is done"], ["UPDATE steps SET status = 'skipped' WHERE name = 'test'", "OUT_OF_ORDER: the owner skipped test"]]) {
      for (const [command, how, limit] of [["exit 1", "failed"], ["exit 0", "passed"], ["sleep 5", "was cut off", 300], [LOUD, "was cut off"]] as [string, string, number?][]) {
        const { e, during, w } = meeting({ test: command, verify: "true" });
        during.push(() => e.db.prepare(change).run());
        let said = "";
        try { w.test(limit); } catch (x) { said = `${(x as EngineError).code}: ${(x as Error).message}`; }
        expect(said).toBe(`${says}, so this result is not written down: the check ${how}`);
        expect(w.rows()).toEqual([]);
      }
    }
  });

  test("a failed test row of an older engine doesn't say whether the folder was clean, so it makes nothing flaky", () => {
    const { e, work } = checkRepo({ test: "test -f ../ok", verify: "test -f ../ok" }), w = work({ type: "feature" }).ready();
    expect(w.test().ok).toBe(false);
    e.db.prepare("UPDATE evidence SET payload_json = json_remove(payload_json, '$.uncommitted', '$.changed_while_it_ran', '$.covered')").run();
    put(w.cwd, { "../ok": "" });
    expect(w.test().flaky).toBeUndefined();
  });
});

describe("a run that was cut off", { timeout: 60_000 }, () => {
  test("says which limit cut it, and isn't run a second time", () => {
    const w = checkRepo({ test: "true", verify: "sleep 5" }).work(), r = w.verify(300);
    expect(r).toMatchObject({ ok: false, timed_out: true });
    expect(r.note).toContain("cut off after 0.3 seconds, the timeout_sec of this call");
    expect(r.note).toContain("Nobody knows whether it passes");
    expect(w.rows()).toHaveLength(1);
    expect(w.rows()[0].payload).toMatchObject({ timed_out: true, limit_ms: 300 });
  });

  test("names the engine's own ten minutes when the call gave none", () => {
    const exec: Exec = { run: realExec.run, shell: (_c, o) => ({ code: null, stdout: "", stderr: "", timedOut: true, durationMs: o.timeoutMs }) };
    const r = checkRepo({ test: "true", verify: "true" }, { exec }).work().verify();
    expect(r.note).toContain("cut off after 10 minutes, the limit when timeout_sec isn't given");
    expect(r.note).toContain("up to 7200");
  });

  test("a longer pass after it isn't flaky, a quicker one is", () => {
    const w = checkRepo({ test: "true", verify: "sleep 1" }).work();
    expect(w.verify(300).timed_out).toBe(true);
    expect(w.push().decision).toBe("deny");
    const long = w.verify();
    expect(long.ok).toBe(true);
    expect(long.flaky).toBeUndefined();
    const slow = join(tempDir("estack-slow-"), "slow"), hangs = checkRepo({ test: "true", verify: `[ ! -f ${slow} ] || sleep 9` }).work();
    writeFileSync(slow, "");
    expect(hangs.verify(2500).timed_out).toBe(true);
    rmSync(slow);
    expect(hangs.verify()).toMatchObject({ ok: true, flaky: true });
  });

  test("more output than the engine reads is said as such, and the row and a handover tell it from a failure", () => {
    const { e, work } = checkRepo({ test: "true", verify: `${LOUD}; echo; echo 412 passed` }), w = work(), r = w.verify();
    expect(r).toMatchObject({ ok: false, exit_code: null, timed_out: false });
    expect(r.note).toContain("more than 64 MB");
    expect(w.rows()).toHaveLength(1);
    expect(w.rows()[0].payload).toMatchObject({ exit_code: null, timed_out: false, printed_too_much: true });
    expect(buildTaskBody(e, getTask(e, w.id), {}, main, false).steps[0].evidence[0].summary).toMatch(/412 passed printed too much$/);
  });

  /** A task whose first verify was stopped after `took` ms because it printed too much. What comes next really runs. */
  const printedTooMuch = (script: string, took: number) => {
    let loud = 1;
    const exec: Exec = { run: realExec.run, shell: (command, opts) => (command === SCRIPT && loud-- > 0
      ? { code: null, stdout: "", stderr: "", timedOut: false, tooLong: true, durationMs: took } : realExec.shell(command, opts)) };
    const w = checkRepo({ test: "true", verify: SCRIPT, worktree_setup: COPY }, { script, exec }).work();
    expect(w.verify().note).toContain("Nobody knows whether it passes");
    return w;
  };

  test("a check that printed too much and is quieter now isn't flaky, and one that fails now has failed for the first time", () => {
    for (const took of [1, 60_000]) {
      const quiet = printedTooMuch("cat all.log\n", took), broken = printedTooMuch("cat all.log\n", took);
      put(quiet.cwd, { ".estack/verify.sh": "echo 412 passed\n" });
      const r = quiet.verify();
      expect(r).toMatchObject({ ok: true, script_changed: true });
      expect(r.flaky).toBeUndefined();
      expect(quiet.rows()[1].payload.flaky).toBeUndefined();
      put(broken.cwd, { ".estack/verify.sh": "exit 1\n" });
      broken.verify();
      expect(broken.rows().map((x) => x.payload.exit_code)).toEqual([null, 1, 1]);   // so it ran once more, like any first failure
    }
  });

  test("the same check that printed too much once and passes now is flaky, however long that run had", () => {
    for (const took of [1, 60_000]) expect(printedTooMuch("echo 412 passed\n", took).verify()).toMatchObject({ ok: true, flaky: true });
  });
});

describe("a test that counts as verify", { timeout: 90_000 }, () => {
  const lines = (log: string) => readFileSync(log, "utf8").split("\n").length - 1;
  /** A feature whose test and verify are the same command, which writes a line outside the repository on each run. */
  const same = (rest = "true", setup: { script?: string; worktree_setup?: string } = {}) => {
    const log = join(tempDir("estack-log-"), "runs"), command = `echo x >> ${log}; echo 12 passed; ${rest}`;
    const r = checkRepo({ test: command, verify: command, ...(setup.worktree_setup ? { worktree_setup: setup.worktree_setup } : {}) }, { script: setup.script });
    return { ...r, log, w: r.work({ type: "feature" }).ready() };
  };

  test("the same command isn't run twice on one commit, and what it leaves is what a real one leaves", () => {
    const { log, w, work } = same(), sha = w.commit({ "b.ts": "1\n" });
    expect(w.test().ok).toBe(true);
    const r = w.verify();
    expect(lines(log)).toBe(1);
    const [test, verify] = w.rows();
    expect(verify).toMatchObject({ step: "verify", ok: true, payload: { head_sha: sha, counted_run: test.id, duration_ms: null, exit_code: 0, covered: ["12 passed"], uncommitted: 0, script_changed: null } });
    expect(r).toMatchObject({ ok: true, counted_run: test.id, duration_ms: null, review_needed: [{ file: "b.ts" }] });
    expect(r.note).toContain(`counts run #${test.id}`);
    expect(r.note).toContain("did not run again");
    expect(w.push().decision).toBe("allow");
    // Asked for once more on that commit it runs, and only says so then.
    const again = w.verify();
    expect(lines(log)).toBe(2);
    expect(again.counted_run).toBeUndefined();
    expect(again.duration_ms).toBeGreaterThan(0);
    // The same fields as a real one, on a task of its own.
    const other = work({ type: "feature" }).ready("verify");
    other.commit({ "b.ts": "1\n" });
    expect(Object.keys(r).filter((k) => k !== "counted_run").sort()).toEqual(Object.keys(other.verify()).sort());
  });

  test("a test of uncommitted work never counts: the repair taken back, or a file that was never committed", () => {
    for (const [lay, takeBack] of [[{ "a.ts": "good\n" }, "git checkout -q -- a.ts"], [{ helper: "good\n" }, "rm helper"]] as const) {
      const { log, w } = same("grep -qs good a.ts helper");
      put(w.cwd, lay);
      expect(w.test().ok).toBe(true);
      sh(w.cwd, takeBack);
      expect(w.verify().ok).toBe(false);
      expect(lines(log)).toBe(3);
      expect(w.push().decision).toBe("deny");
    }
  });

  test("neither does one while which the branch or a file changed, nor a row of an older engine", () => {
    for (const change of ["git commit -q --allow-empty -m x", "touch left"]) {
      const { log, w } = same(`test -f ../../once || { touch ../../once; ${change}; }`);
      expect(w.test().ok).toBe(true);
      sh(w.cwd, "rm -f left");
      expect(w.verify().counted_run).toBeUndefined();
      expect(lines(log)).toBe(2);
    }
    const { e, log, w } = same();
    w.test();
    e.db.prepare("UPDATE evidence SET payload_json = json_remove(payload_json, '$.uncommitted', '$.scripts', '$.script_changed')").run();
    expect(w.verify().counted_run).toBeUndefined();
    expect(lines(log)).toBe(2);
  });

  test("a later commit, another command, or a script that is another one by now: it runs", () => {
    const { log, w } = same();
    w.test();
    w.commit();
    w.verify();
    expect(lines(log)).toBe(2);
    const two = checkRepo({ test: "true", verify: "true " }).work({ type: "feature" }).ready();
    two.test();
    expect(two.verify().counted_run).toBeUndefined();
    const s = checkRepo({ test: SCRIPT, verify: SCRIPT, worktree_setup: COPY }, { script: "true\n" }).work({ type: "feature" }).ready();
    s.test();
    put(s.cwd, { ".estack/verify.sh": "exit 3\n" });
    expect(s.verify()).toMatchObject({ ok: false, exit_code: 3 });
    // One that nobody can read is never taken for the same.
    const u = checkRepo({ test: "bash gone.sh || true", verify: "bash gone.sh || true" }).work({ type: "feature" }).ready();
    u.test();
    expect(u.verify().counted_run).toBeUndefined();
  });

  test("a run that failed or was cut off since then is not answered from the old test", () => {
    const broken = join(tempDir("estack-flag-"), "broken"), { log, w } = same(`test ! -f ${broken}`);
    w.test();
    expect(w.verify().counted_run).toBeDefined();
    writeFileSync(broken, "");
    expect(w.verify().ok).toBe(false);
    expect(lines(log)).toBe(3);
    expect(w.push().decision).toBe("deny");
    expect(w.verify().ok).toBe(false);
    expect(lines(log)).toBe(4);
    rmSync(broken);
    expect(w.verify()).toMatchObject({ ok: true, flaky: true });
    expect(lines(log)).toBe(5);
  });

  test("the marks of that test are the verify's too", () => {
    const broken = join(tempDir("estack-flag-"), "broken"), { w } = same(`test ! -f ${broken}`);
    writeFileSync(broken, "");
    expect(w.test().ok).toBe(false);
    rmSync(broken);
    w.test();
    const r = w.verify();
    expect(r).toMatchObject({ ok: true, flaky: true });
    expect(r.counted_run).toBeDefined();
    expect(w.rows("verify")[0].payload).toMatchObject({ flaky: true, counted_run: w.rows("test")[1].id });
    const c = checkRepo({ test: SCRIPT, verify: SCRIPT, worktree_setup: COPY }, { script: "true\n" });
    c.work().verify();
    put(c.dir, { ".estack/verify.sh": "exit 0\n" });
    const x = c.work({ type: "feature" }).ready();
    x.test();
    const counted = x.verify();
    expect(counted).toMatchObject({ script_changed: true });
    expect(counted.counted_run).toBeDefined();
    expect(x.rows().map((y) => y.payload.script_changed)).toEqual([true, true]);
    expect(x.push().decision).toBe("ask");
  });

  test("what refuses a verify refuses it all the same", () => {
    const { log, w } = same();
    w.test();
    put(w.cwd, { "a.ts": "2\n" });
    expect(() => w.verify()).toThrow("uncommitted changes");
    sh(w.cwd, "git checkout -q -- a.ts && git checkout -q -b elsewhere");
    expect(() => w.verify()).toThrow("is on elsewhere");
    expect(w.rows()).toHaveLength(1);
    expect(lines(log)).toBe(1);
  });

  test("of two verifies at once only one counts the test, the other runs", async () => {
    const { log, w, dir } = same();
    w.test();
    const script = `import { openEngine } from ${JSON.stringify(join(__dirname, "../src/engine.ts"))};
import { runCheck } from ${JSON.stringify(join(__dirname, "../src/checks.ts"))};
console.log(JSON.stringify(runCheck(openEngine(${JSON.stringify(dir)}), { task_id: ${w.id}, step: "verify", actor: { session_id: "s1" } })));`;
    const ran = await Promise.all([1, 2].map(() => new Promise<{ ok: boolean; counted_run?: number }>((done) => {
      const child = spawn(join(__dirname, "../../node_modules/.bin/tsx"), ["-e", script], { env: { ...process.env, NODE_OPTIONS: "--no-warnings" }, stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("exit", () => done(JSON.parse(out)));
    })));
    expect(ran.map((r) => r.ok)).toEqual([true, true]);
    expect(ran.filter((r) => r.counted_run !== undefined)).toHaveLength(1);
    expect(lines(log)).toBe(2);
  });

  test("a part's test never counts for its feature, also when both stand on one commit", () => {
    const { log, w: feature, work } = same(), part = work({ type: "feature", parent: feature.id }).ready();
    part.commit({ "b.ts": "1\n" });
    part.test();
    sh(feature.cwd, `git merge -q --ff-only ${part.branch}`);
    expect(feature.head()).toBe(part.head());
    expect(feature.ready("verify").verify().counted_run).toBeUndefined();
    expect(lines(log)).toBe(2);
  });
});

describe("the last run of a feature that was built in parts", { timeout: 90_000 }, () => {
  const WHOLE = /built in parts, and this is the run that has to cover it as a whole/;

  test("says so once no part is planned or open any more, and never in a part", () => {
    const { e, work } = checkRepo({ test: "true", verify: "echo 12 passed" }), feature = work({ type: "feature" });
    const planned = planTasks(e, { parent_task_id: feature.id, tasks: [{ title: "later", type: "feature", goal: "g", done_check: "d", area: ["later"] }], actor: main }).tasks[0].task.id;
    const part = work({ type: "feature", parent: feature.id }).ready();
    part.commit({ "b.ts": "1\n" });
    for (const r of [part.test(), part.verify()]) expect(r.note ?? "").not.toMatch(WHOLE);
    feature.ready("verify");
    expect(feature.verify().note ?? "").not.toMatch(WHOLE);
    sh(feature.cwd, `git merge -q --no-ff ${part.branch}`);
    e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(part.id);
    expect(feature.verify().note ?? "").not.toMatch(WHOLE);   // one is still planned
    withdrawTask(e, planned, main);
    const last = feature.verify();
    expect(last.note).toMatch(WHOLE);
    expect(last.note).toContain("where the rest runs");
    expect(last.note).not.toMatch(/\b(all|full|everything)\b/i);
  });

  test("when test and verify are one command, the test that counts says it, and so does verify", () => {
    const { e, work } = checkRepo({ test: "echo 12 passed", verify: "echo 12 passed" }), feature = work({ type: "feature" }), part = work({ type: "feature", parent: feature.id });
    e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(part.id);
    feature.ready();
    put(feature.cwd, { "a.ts": "not committed\n" });
    expect(feature.test().note ?? "").not.toMatch(WHOLE);   // this one can't count
    const other = work({ type: "feature" }), its = work({ type: "feature", parent: other.id });
    e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(its.id);
    other.ready();
    expect(other.test().note).toMatch(WHOLE);
    const verify = other.verify();
    expect(verify.counted_run).toBeDefined();
    expect(verify.note).toMatch(WHOLE);
  });

  test("a feature without parts, one whose parts were all withdrawn, and a run that failed don't have it", () => {
    const left = checkRepo({ test: "true", verify: "true" }), whole = left.work({ type: "feature" }), gone = left.work({ type: "feature", parent: whole.id });
    withdrawTask(left.e, gone.id, main);
    expect(whole.ready("verify").verify().note ?? "").not.toMatch(WHOLE);
    const { e, work } = checkRepo({ test: "true", verify: "exit 1" }), alone = work({ type: "feature" }).ready("verify"), feature = work({ type: "feature" }), part = work({ type: "feature", parent: feature.id });
    expect(alone.verify().note).not.toMatch(WHOLE);
    e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(part.id);
    expect(feature.ready("verify").verify().note).not.toMatch(WHOLE);
  });
});

test("the pages say about the check what the answers say", () => {
  const page = (name: string) => readFileSync(join(__dirname, "../../core/skills/poteto-mode", name), "utf8");
  for (const name of ["references/parallel-work.md", "references/full-path.md"]) expect(page(name), name).toMatch(/cover the feature as a whole/);
  for (const name of ["SKILL.md", "worker.md", "references/parallel-work.md", "references/full-path.md"]) expect(page(name), name).not.toMatch(/\b(full|whole|entire) (check|suite)\b/i);
  // The limits of a check, where somebody who runs one reads them.
  for (const name of ["SKILL.md", "worker.md"]) expect(page(name), name).toContain(`\`timeout_sec\`, up to ${MAX_CHECK_TIMEOUT_MS / 1000}`);
});

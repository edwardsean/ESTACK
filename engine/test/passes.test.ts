import { spawn } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { realExec, type Exec } from "../src/exec";
import { checkRepo, put, sh } from "./check-rig";
import { tempDir } from "./helpers";

/** 5,000 letters of warnings on the second output, after the sum on the first one. */
const WARNS = "echo 412 passed; i=0; while [ $i -lt 120 ]; do echo \"warning: something old is used here, line $i\" >&2; i=$((i+1)); done";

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
    expect(hangs.verify(1500).timed_out).toBe(true);
    rmSync(slow);
    expect(hangs.verify()).toMatchObject({ ok: true, flaky: true });
  });

  test("more output than the engine reads is said as such", () => {
    const w = checkRepo({ test: "true", verify: "head -c 70000000 /dev/zero | tr '\\0' 'x'; echo; echo 412 passed" }).work(), r = w.verify();
    expect(r).toMatchObject({ ok: false, exit_code: null, timed_out: false });
    expect(r.note).toContain("more than 64 MB");
    expect(w.rows()).toHaveLength(1);
  });
});

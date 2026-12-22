import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openEngine } from "../src/engine";
import type { ExecResult } from "../src/exec";
import { runCheck } from "../src/checks";
import { initRepo } from "../src/policy";
import { completeStep, getTask, startTask } from "../src/tasks";
import { EngineError, type Actor } from "../src/types";
import { checkChanges } from "../src/weakened";
import { fakeExec, makeRepo } from "./helpers";

const A: Actor = { session_id: "s1" };
const PR = "https://github.com/o/r/pull/7";
const TESTS = 'test("a", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\ntest("b", () => {\n  expect(3).toBe(3);\n});\n';

/** main holds `base`; a quick task sits on branch `work`, ready for its own commits. */
function setup(base: Record<string, string>, verify = "true") {
  const dir = makeRepo();
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const write = (files: Record<string, string>) => {
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
  };
  const commit = (files: Record<string, string>) => { write(files); git("add", "-A"); git("commit", "-q", "-m", "c"); };
  initRepo(dir);
  const p = join(dir, ".estack", "policy.yaml");
  // Only the checks rule is tested here, so the review rule is off.
  writeFileSync(p, readFileSync(p, "utf8").replace(/^ {2}verify:.*$/m, `  verify: "${verify}"`).replace(/^review_paths:.*\n.*\n/m, "review_paths: []\n"));
  commit(base);
  git("checkout", "-q", "-b", "work");
  const gh: Record<string, Partial<ExecResult>> = { [`pr view ${PR} --json headRefName`]: { code: 0, stdout: '{"headRefName":"work"}' } };
  const body = (text: string) => { gh[`pr view ${PR} --json body`] = { code: 0, stdout: JSON.stringify({ body: text }) }; };
  const e = openEngine(dir, { exec: fakeExec(gh) });
  const id = startTask(e, { title: "t", type: "quick", goal: "g", done_check: "d", actor: A, cwd: dir }).task.id;
  return {
    e, id, git, commit, body,
    changes: () => checkChanges(e, getTask(e, id).task),
    verify: () => runCheck(e, { task_id: id, step: "verify", actor: A }),
    pr: () => completeStep(e, { task_id: id, step: "pr", evidence: { kind: "pr", url: PR }, actor: A }),
  };
}
const message = (f: () => unknown) => { try { f(); } catch (x) { return (x as EngineError).message; } throw new Error("did not throw"); };

describe("checkChanges", () => {
  test("ordinary work and stronger tests are not flagged", () => {
    const t = setup({ "a.ts": "1", "a.test.ts": TESTS, "package.json": '{"scripts":{"test":"vitest"},"dependencies":{}}' });
    t.commit({
      "a.ts": "/x/.test('y'); // it (is) fine", "b.test.ts": TESTS, "a.test.ts": `${TESTS}test("c", () => { expect(4).toBe(4); });\n`,
      "package.json": '{"scripts":{"test":"vitest","dev":"vite"},"dependencies":{"x":"1"}}',
    });
    expect(t.changes()).toEqual([]);
  });

  test("deleted, skipped, focused and thinner tests are flagged", () => {
    const t = setup({ "gone.test.ts": TESTS, "skip.test.ts": TESTS, "fewer.test.ts": TESTS, "thin.test.ts": TESTS, "tests/test_a.py": "def test_a():\n    assert f() == 1\n" });
    t.git("rm", "-q", "gone.test.ts");
    t.commit({
      "skip.test.ts": TESTS.replace('test("a"', 'test.skip("a"'), "fewer.test.ts": TESTS.slice(0, TESTS.indexOf('test("b"')),
      "thin.test.ts": TESTS.replace("  expect(2).toBe(2);\n", ""), "tests/test_a.py": "@pytest.mark.skip\ndef test_a():\n    assert f() == 1\n",
    });
    expect(Object.fromEntries(t.changes().map((c) => [c.file, c.why]))).toEqual({
      "gone.test.ts": "test file deleted", "skip.test.ts": "1 more skipped or focused test(s)", "fewer.test.ts": "1 fewer test(s)",
      "thin.test.ts": "1 fewer assertion(s)", "tests/test_a.py": "1 more skipped or focused test(s)",
    });
  });

  test("CI, test configuration, changed scripts and what the verify command runs are flagged", () => {
    const t = setup({ ".github/workflows/ci.yml": "a", "vitest.config.ts": "a", "scripts/check.sh": "exit 0", "scripts/other.sh": "a", "package.json": '{"scripts":{"test":"vitest","lint":"eslint"}}' },
      "bash ./scripts/check.sh");
    t.commit({ ".github/workflows/ci.yml": "b", "vitest.config.ts": "b", "scripts/check.sh": "true", "scripts/other.sh": "b", "package.json": '{"scripts":{"test":"true"}}' });
    expect(Object.fromEntries(t.changes().map((c) => [c.file, c.why]))).toEqual({
      ".github/workflows/ci.yml": "CI configuration changed", "vitest.config.ts": "test configuration changed",
      "scripts/check.sh": "run by the test or verify command", "package.json": "script(s) changed: test, lint",
    });
  });

  test("a rename keeps its tests, and work merged in from main is not this PR's", () => {
    const t = setup({ "a.test.ts": TESTS, "b.test.ts": TESTS });
    t.git("mv", "a.test.ts", "moved.test.ts");
    t.commit({});
    t.git("checkout", "-q", "main");
    t.commit({ "b.test.ts": "", ".github/workflows/ci.yml": "x" });
    t.git("checkout", "-q", "work");
    t.git("merge", "-q", "--no-edit", "main");
    expect(t.changes()).toEqual([]);
  });
});

describe("the pr step", () => {
  test("verify names the changed checks, and the PR must say so before the task closes", () => {
    const t = setup({ "a.test.ts": TESTS });
    t.commit({ "a.test.ts": TESTS.replace('test("a"', 'test.skip("a"') });
    const r = t.verify();
    expect(r.ok).toBe(true);
    expect(r.checks_changed).toEqual([{ file: "a.test.ts", why: "1 more skipped or focused test(s)" }]);
    expect(r.note).toContain("## Checks changed");
    for (const text of ["", "a.test.ts changed", "## Checks changed\nsome tests"]) {
      t.body(text);
      const m = message(t.pr);
      expect(m).toContain("a.test.ts: 1 more skipped or focused test(s)");
      expect(m).toContain("gh pr edit");
    }
    expect(getTask(t.e, t.id).evidence.filter((x) => x.kind === "pr")).toEqual([]);
    t.body("## Why\n\nx\n\n## Checks changed\n\n- `a.test.ts`: skipped a, it needs a network\n");
    expect(t.pr().task.status).toBe("done");
  });

  test("a PR that changes no check needs no section and no second gh call", () => {
    const t = setup({ "a.ts": "1" });
    t.commit({ "a.ts": "2" });
    const r = t.verify();
    expect(r.checks_changed).toBeUndefined();
    expect(r.note).toBeUndefined();
    expect(t.pr().task.status).toBe("done");
  });
});

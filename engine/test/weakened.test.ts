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
import { checkChanges, uncommented } from "../src/weakened";
import { fakeExec, makeRepo, tempDir } from "./helpers";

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
  const gh: Record<string, Partial<ExecResult>> = { [`pr view ${PR} --json headRefName,baseRefName`]: { code: 0, stdout: '{"headRefName":"work"}' } };
  const body = (text: string) => { gh[`pr view ${PR} --json body`] = { code: 0, stdout: JSON.stringify({ body: text }) }; };
  const e = openEngine(dir, { exec: fakeExec(gh) });
  const id = startTask(e, { title: "t", type: "quick", goal: "g", done_check: "d", actor: A, cwd: dir }).task.id;
  return {
    e, id, git, commit, body,
    changes: () => checkChanges(e, getTask(e, id).task),
    whys: () => Object.fromEntries(checkChanges(e, getTask(e, id).task).map((c) => [c.file, c.why])),
    into: (branch: string) => { gh[`pr view ${PR} --json headRefName,baseRefName`] = { code: 0, stdout: JSON.stringify({ headRefName: "work", baseRefName: branch }) }; },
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

  test("a test or assertion that is commented out is one less, in any comment", () => {
    const lines = TESTS.split("\n");
    const go = "func TestA(t *testing.T) {\n\tassert.Equal(t, 1, f())\n}\n", py = "def test_a():\n    assert f() == 1\n\ndef test_b():\n    assert f() == 2\n";
    const files = { "line.test.ts": TESTS, "block.test.ts": TESTS, "one.test.ts": TESTS, "a_test.go": go, "tests/test_a.py": py, "tests/test_b.py": py };
    const t = setup(files);
    t.commit({
      "line.test.ts": lines.map((l, i) => (i >= 4 && l ? `// ${l}` : l)).join("\n"), "block.test.ts": TESTS.replace('test("b"', '/* test("b"').trimEnd() + " */\n",
      "one.test.ts": TESTS.replace("  expect(2)", "  // expect(2)"), "a_test.go": `/*\n${go}*/\n`,
      "tests/test_a.py": py.replace("def test_b():\n    assert", "# def test_b():\n#   assert"), "tests/test_b.py": `${py.slice(0, py.indexOf("def test_b"))}"""\n${py.slice(py.indexOf("def test_b"))}"""\n`,
    });
    expect(t.whys()).toEqual({
      "line.test.ts": "1 fewer test(s)", "block.test.ts": "1 fewer test(s)", "one.test.ts": "1 fewer assertion(s)",
      "a_test.go": "1 fewer test(s)", "tests/test_a.py": "1 fewer test(s)", "tests/test_b.py": "1 fewer test(s)",
    });
  });

  test("a comment added, moved or removed beside the tests changes nothing", () => {
    const t = setup({ "a.test.ts": TESTS });
    t.commit({ "a.test.ts": `// expect(9) is not tested: test("z", ...)\n/* it("x") */\n${TESTS.replace("expect(1).toBe(1);", 'expect("http://x/*").toBe(/\\/\\*/); // expect(1)')}` });
    expect(t.changes()).toEqual([]);
  });

  test.each([
    ["a chain", 'test("a"', 'test.concurrent.skip("a"'], ["a describe chain", 'test("a"', 'describe.sequential.skip("x", () => {}); test("a"'], ["Playwright's", 'test("a"', 'test.describe.only("x", () => {}); test("a"'],
    ["an option", 'test("a", ()', 'test("a", { skip: true }, ()'], ["a reason", 'test("a", ()', 'test("a", { todo: "later" }, ()'],
    ["the context", "  expect(1)", "  ctx.skip();\n  expect(1)"], ["this", "  expect(1)", "  this.skip();\n  expect(1)"], ["node's t", "  expect(1)", "  t.skip('x');\n  expect(1)"],
  ])("a skip by %s is seen", (_name, from, to) => {
    const t = setup({ "a.test.ts": TESTS });
    t.commit({ "a.test.ts": TESTS.replace(from, to) });
    expect(t.whys()).toEqual({ "a.test.ts": "1 more skipped or focused test(s)" });
  });

  test("a setting that is not a skip is none", () => {
    const t = setup({ "a.test.ts": TESTS });
    t.commit({ "a.test.ts": TESTS.replace("expect(1)", "list({ skip: 20, only: undefined }); rows.skip(2); expect(1)") });
    expect(t.changes()).toEqual([]);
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

  test("a script that the verify command starts is flagged however the command names it", () => {
    for (const [verify, file] of [["cd scripts && ./check.sh", "scripts/check.sh"], ["bash $(git rev-parse --show-toplevel)/scripts/check.sh", "scripts/check.sh"], ["bash 'scripts/my check.sh'", "scripts/my check.sh"]]) {
      const t = setup({ [file]: "exit 1\n", "scripts/other.sh": "exit 1\n" }, verify);
      t.commit({ [file]: "exit 0\n", "scripts/other.sh": "exit 0\n" });
      expect(t.whys(), verify).toEqual({ [file]: "run by the test or verify command" });
    }
  });

  test("the settings of other test runners, and what make runs, are flagged too", () => {
    const pyproject = '[project]\nname = "x"\n\n[tool.pytest.ini_options]\naddopts = "--strict"\n';
    const t = setup({ Makefile: "check:\n\ttrue\n", "jest.config.js": "a", "pytest.ini": "a", "pyproject.toml": pyproject, "setup.cfg": "[metadata]\nname = x\n", "web/package.json": '{"jest":{"bail":true}}' }, "make -v");
    t.commit({
      Makefile: "check:\n\tfalse\n", "jest.config.js": "b", "pytest.ini": "b", "pyproject.toml": pyproject.replace("--strict", ""),
      "setup.cfg": "[metadata]\nname = y\n", "web/package.json": '{"jest":{"bail":false}}',
    });
    expect(t.whys()).toEqual({
      Makefile: "run by the test or verify command", "jest.config.js": "test configuration changed", "pytest.ini": "test configuration changed",
      "pyproject.toml": "test configuration changed", "web/package.json": "test settings changed: jest",
    });
  });

  test("a description that only looks like a test by its name is none", () => {
    const t = setup({ "api/openapi.spec.yaml": "a" });
    t.git("rm", "-q", "api/openapi.spec.yaml");
    t.commit({ "a.ts": "1" });
    expect(t.changes()).toEqual([]);
  });

  test("the branch is compared with the default branch as the remote has it", () => {
    const t = setup({ "a.ts": "1" });
    const bare = tempDir("estack-origin-");
    t.git("init", "-q", "--bare", bare);
    t.git("remote", "add", "origin", bare);
    t.git("checkout", "-q", "main");
    t.commit({ ".github/workflows/ci.yml": "x" });
    t.git("push", "-q", "origin", "main");
    t.git("reset", "-q", "--hard", "HEAD~1");
    t.git("checkout", "-q", "work");
    t.git("merge", "-q", "--ff-only", "origin/main");
    t.commit({ "vitest.config.ts": "x" });
    expect(t.whys()).toEqual({ "vitest.config.ts": "test configuration changed" });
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

  test("the section must name every file, not only one of them", () => {
    const t = setup({ "a.test.ts": TESTS, "vitest.config.ts": "a" });
    t.commit({ "a.test.ts": TESTS.replace('test("a"', 'test.skip("a"'), "vitest.config.ts": "b" });
    expect(t.verify().checks_changed).toHaveLength(2);
    for (const one of ["a.test.ts", "vitest.config.ts"]) {
      t.body(`## Checks changed\n\n- ${one}: why\n\n## Notes\n\na.test.ts and vitest.config.ts\n`);
      expect(message(t.pr)).toContain("does not say so");
    }
    t.body("## Checks changed\n\n- a.test.ts: why\n- vitest.config.ts: why\n");
    expect(t.pr().task.status).toBe("done");
  });

  test("a verify that passes only the second time still says what the PR must name", () => {
    const t = setup({ "vitest.config.ts": "a" }, "[ -f .git/tried ] || { touch .git/tried; false; }");
    t.commit({ "vitest.config.ts": "b" });
    const r = t.verify();
    expect(r).toMatchObject({ ok: true, flaky: true, checks_changed: [{ file: "vitest.config.ts", why: "test configuration changed" }] });
    expect(r.note).toContain("flaky");
    expect(r.note).toContain("## Checks changed");
  });

  test("a stacked PR names its own changes: it is compared with the branch it goes into", () => {
    const t = setup({ "a.ts": "1" });
    t.git("checkout", "-q", "-b", "first", "main");
    t.commit({ ".github/workflows/ci.yml": "x" });
    t.git("checkout", "-q", "work");
    t.git("merge", "-q", "--ff-only", "first");
    t.commit({ "a.ts": "2" });
    expect(t.verify().checks_changed).toHaveLength(1);
    t.body("");
    expect(message(t.pr)).toContain("ci.yml");                 // compared with main while gh names no base
    t.into("first");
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

test("comments are removed by the language's own rules, and nothing in a string or an escape is one", () => {
  expect(uncommented('a // b\n"// c" /* d\n e */ f\n', "x.ts")).toBe('a \n"// c"  f\n');
  expect(uncommented("it's // on\nnext // gone", "x.ts")).toBe("it's // on\nnext ");
  expect(uncommented('/https?:\\/\\//.test(u); // x', "x.ts")).toBe('/https?:\\/\\//.test(u); ');
  expect(uncommented("`a\n// b`; // c", "x.ts")).toBe("`a\n// b`; ");
  expect(uncommented("const r = /[/*]/;\n// test('x')\nf(/a[\"'/]/g, 1); // y", "x.ts")).toBe("const r = /[/*]/;\n\nf(/a[\"'/]/g, 1); ");
  expect(uncommented("const a = b / 2 /* c */ / d; // e\nreturn /'/; // f", "x.ts")).toBe("const a = b / 2  / d; \nreturn /'/; ");
  expect(uncommented('a # b\n"# c"\n"""\nd\n"""\ne', "x.py")).toBe('a \n"# c"\n\ne');
  expect(uncommented("a // b # c", "x.yaml")).toBe("a // b # c");
  expect(uncommented("/* never closed", "x.go")).toBe("");
});

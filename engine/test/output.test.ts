import { describe, expect, test } from "vitest";
import { bothEnds, countLines, hiddenFailures } from "../src/output";

const lines = (n: number, text: string) => Array.from({ length: n }, (_, i) => `${text} ${i}`).join("\n") + "\n";

describe("what a row keeps of a run's two outputs", () => {
  test("the end of each one is there, with the place where the first ends and where something was cut", () => {
    const out = `${lines(200, "✓ a test with a long enough name, number")}412 passed\n`, err = `${lines(200, "warning: something old is used here, number")}last words\n`;
    expect(out.length).toBeGreaterThan(5000);
    expect(err.length).toBeGreaterThan(5000);
    const kept = bothEnds(out, err);
    expect(kept.length).toBeLessThanOrEqual(4000);
    const [first, second] = kept.split("\n--- stderr ---\n");
    expect(first.endsWith("\n412 passed")).toBe(true);
    expect(second.endsWith("\nlast words\n")).toBe(true);
    for (const part of [first, second]) expect(part).toMatch(/^\[\d+ letters cut\]\n/);
    // No half line stands behind a cut.
    expect(first.split("\n")[1]).toMatch(/^✓ a test/);
    expect(second.split("\n")[1]).toMatch(/^warning: /);
  });

  test("a short one leaves its room to the long one, and nothing is cut that fits", () => {
    const long = `${lines(300, "a line of the long output")}the end\n`;
    const kept = bothEnds("412 passed\n", long);
    expect(kept.startsWith("412 passed\n--- stderr ---\n[")).toBe(true);
    expect(kept.endsWith("the end\n")).toBe(true);
    expect(kept.length).toBeGreaterThan(3900);
    expect(kept.length).toBeLessThanOrEqual(4000);
    expect(bothEnds(long, "one warning\n").endsWith("the end\n--- stderr ---\none warning\n")).toBe(true);
    expect(bothEnds("412 passed\n", "one warning\n")).toBe("412 passed\n--- stderr ---\none warning\n");
  });

  test("one output alone stands as it is", () => {
    expect(bothEnds("hi\n", "")).toBe("hi\n");
    expect(bothEnds("", "oh\n")).toBe("oh\n");
    expect(bothEnds("", "")).toBe("");
    const alone = bothEnds(`${"x".repeat(9000)}\n`, "");
    expect(alone.length).toBeLessThanOrEqual(4000);
    expect(alone).toMatch(/^\[\d+ letters cut\]\nx+\n$/);
  });

  test("a line longer than its half is kept from its end", () => {
    const kept = bothEnds(`${"x".repeat(9000)}\n412 passed\n`, `${"y".repeat(9000)}!\n`);
    expect(kept).toContain("x\n412 passed\n--- stderr ---\n");
    expect(kept.endsWith("y!\n")).toBe(true);
    expect(kept.length).toBeLessThanOrEqual(4000);
  });
});

describe("the lines in which a run says how much it ran", () => {
  const of = (out: string, err = "") => countLines(out, err);

  test("vitest: files and tests, with what failed and was left out", () => {
    expect(of(` ✓ engine/test/a.test.ts (3 tests) 12ms\n ❯ engine/test/b.test.ts (4 tests | 1 failed) 9ms\n   × 3 failed logins lock the account 4ms\n\n Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 5 passed | 1 skipped (7)\n   Start at  08:53:06\n   Duration  18.09s (tests 95%, transform 3%, import 2%)\n`))
      .toEqual(["Test Files  1 failed | 1 passed (2)", "Tests  1 failed | 5 passed | 1 skipped (7)"]);
    expect(of("No test files found, exiting with code 0\n")).toEqual(["No test files found, exiting with code 0"]);
    expect(of(" Test Files  no tests\n      Tests  no tests\n")).toEqual(["Test Files  no tests", "Tests  no tests"]);
  });

  test("the sums of the usual runners", () => {
    for (const line of [
      "======= 3 failed, 409 passed, 2 skipped, 1 warning in 12.34s (0:00:12) =======", "409 passed in 3.20s", "============ no tests ran in 0.01s ============",
      "Tests:       1 failed, 2 skipped, 409 passed, 412 total", "Test Suites: 1 failed, 40 passed, 41 total",
      "test result: FAILED. 12 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.05s", "12 examples, 1 failure, 2 pending",
      "412 runs, 800 assertions, 0 failures, 1 errors, 3 skips", "OK (12 tests, 24 assertions)", "Tests: 12, Assertions: 24, Failures: 1.", "No tests executed!",
      "Ran 412 tests in 3.401s", "FAILED (failures=1, skipped=2)", "OK (skipped=2)", "[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 1",
      "412 tests completed, 3 failed", "Passed!  - Failed:     0, Passed:    12, Skipped:     0, Total:    12, Duration: 52 ms - Shop.Tests.dll (net8.0)",
      "ok | 12 passed | 0 failed (12ms)", "Executed 12 tests, with 1 failure (0 unexpected) in 0.012 (0.013) seconds", "100% tests passed, 0 tests failed out of 12",
      "12 specs, 0 failures", "All 412 tests passed", "Found 3 errors in 2 files.", "1 feature passed, 1 failed, 0 skipped", "3 scenarios (1 failed, 2 passed)", "web: 38 passed", "3 failed in the web part",
      "Tests  2 expected fail | 10 passed (12)", "Tests: 12, Assertions: 24, PHPUnit Deprecations: 1.", "Tests: succeeded 12, failed 0, canceled 0, ignored 0, pending 0", "All tests passed (24 assertions in 12 test cases)",
      "[==========] 12 tests from 3 test suites ran. (0 ms total)", "Files=3, Tests=12,  0 wallclock secs ( 0.02 usr  0.01 sys =  0.03 CPU)", "00:05 +412 ~2: All tests passed!", "00:05 +410 -2: Some tests failed.", "=== 2 tests skipped, no database here", "testing: warning: no tests to run",
    ]) expect(of(`before\n  ${line}\nafter\n`), line).toEqual([line]);
    for (const block of [["409 passing (3s)", "3 failing", "2 pending"], ["3 failed", "2 flaky", "5 did not run", "409 passed (1.2m)"], ["12 pass", "1 fail", "Ran 13 tests across 3 files. [5.00ms]"]]) {
      expect(of(`${block.map((l) => `  ${l}\n`).join("")}`)).toEqual(block);
    }
  });

  test("node's own runner with no test at all", () => {
    expect(of("ℹ tests 0\nℹ suites 0\nℹ pass 0\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 3.5\n"))
      .toEqual(["ℹ tests 0", "ℹ suites 0", "ℹ pass 0", "ℹ fail 0", "ℹ cancelled 0", "ℹ skipped 0", "ℹ todo 0"]);
    expect(of("TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n# duration_ms 3.5\n")).toEqual(["# tests 0", "# pass 0", "# fail 0"]);
  });

  test("two runners in one script give both sums, from both outputs, however much stands between them", () => {
    expect(of(`412 passed in 3.2s\n${lines(5000, "building the web page, step")}      Tests  38 passed (38)\n`, "Ran 7 tests in 0.1s\n")).toEqual(["412 passed in 3.2s", "Tests  38 passed (38)", "Ran 7 tests in 0.1s"]);
  });

  test("colours don't hide a sum, and aren't quoted", () => {
    expect(of("\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[31m3 failed\u001b[39m\u001b[22m\u001b[2m | \u001b[22m\u001b[1m\u001b[32m409 passed\u001b[39m\u001b[22m\u001b[90m (412)\u001b[39m\n")).toEqual(["Tests  3 failed | 409 passed (412)"]);
  });

  test("the name of a test, a log line and a measure are no sums", () => {
    expect(of([
      "✓ 3 failed logins lock the account (2 ms)", "ok 4 - skips 2 tests when asked", "not ok 5 - 12 passed items", "    ✓ returns error 404", "GET /orders 500 3 errors for user 7", "Duration  18.09s", "Time: 3.2 s",
      "compiled 12 modules", "3 files changed, 12 insertions(+)", "listening on port 3000", "x".repeat(400) + " 3 passed", "",
    ].join("\n"))).toEqual([]);
  });

  test("of very many sums the ones that name a failure stay, and the rest is counted", () => {
    const many = [...Array.from({ length: 40 }, (_, i) => `test result: ok. ${i} passed; 0 failed`)];
    many[5] = "test result: FAILED. 5 passed; 2 failed";
    const said = of(many.join("\n"));
    expect(said).toHaveLength(13);
    expect(said).toContain("test result: FAILED. 5 passed; 2 failed");
    expect(said.at(-2)).toBe("test result: ok. 39 passed; 0 failed");
    expect(said.at(-1)).toBe("[28 more lines like these]");
  });
});

test("failures that the output names, for a run that ended with 0", () => {
  expect(hiddenFailures(["3 failed", "409 passed (1.2m)"])).toBe("3 failed");
  expect(hiddenFailures(["# pass 12", "# fail 1"])).toBe("# fail 1");
  expect(hiddenFailures(["1,000 failed"])).toBe("1,000 failed");
  expect(hiddenFailures(["FAILED (failures=1, skipped=2)"])).toBe("FAILED (failures=1, skipped=2)");
  for (const good of ["Tests run: 12, Failures: 0, Errors: 0, Skipped: 1", "100% tests passed, 0 tests failed out of 12", "ok | 12 passed | 0 failed (12ms)", "3 passed, 2 xfailed", "ℹ fail 0", "Passed!  - Failed:     0, Passed:    12"]) {
    expect(hiddenFailures([good]), good).toBeNull();
  }
  // A failure that the tests expect is no failure: unittest, Catch2 and LLVM's lit count those too on a good run.
  for (const known of ["OK (skipped=1, expected failures=1)", "test cases: 2 | 1 passed | 1 failed as expected", "Expectedly Failed: 1 (4.00%)", "Expected Failures  : 4"]) {
    expect(hiddenFailures([known]), known).toBeNull();
    expect(countLines(`${known}\n`, "")).toEqual([known]);
  }
  for (const both of ["FAILED (failures=1, expected failures=2)", "test cases: 3 | 1 passed | 1 failed | 1 failed as expected", "Unexpected Failures: 1"]) expect(hiddenFailures([both])).toBe(both);
});

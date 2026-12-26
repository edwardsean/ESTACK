import { describe, expect, test } from "vitest";
import { checkRepo } from "./check-rig";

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

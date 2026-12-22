import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openEngine } from "../src/engine";
import { runCheck } from "../src/checks";
import { skipStep } from "../src/owner";
import { DEFAULT_POLICY_YAML, initRepo, parsePolicy } from "../src/policy";
import { DEFAULT_REVIEW_PATHS } from "../src/review-paths";
import { completeStep, getTask, startTask } from "../src/tasks";
import type { Actor, EngineError } from "../src/types";
import { fakeExec, makeRepo } from "./helpers";

const main: Actor = { session_id: "s1" }, reviewer: Actor = { session_id: "s1", agent_id: "rev" };
const PR = "https://github.com/o/r/pull/7";
const refusal = (f: () => unknown) => { try { f(); } catch (x) { return (x as EngineError).message; } throw new Error("did not throw"); };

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
  const e = openEngine(dir, { exec: fakeExec({ [`pr view ${PR} --json headRefName`]: { code: 0, stdout: '{"headRefName":"work"}' } }) });
  const id = startTask(e, { title: "t", type, goal: "g", done_check: "d", actor: main, cwd: dir }).task.id;
  return {
    e, id, commit,
    verify: () => runCheck(e, { task_id: id, step: "verify", actor: main }),
    review: (findings = "read login.ts, no way round the check", actor = reviewer, verdict: "approve" | "changes" = "approve") =>
      completeStep(e, { task_id: id, step: "review", evidence: { kind: "review", verdict, findings }, actor }),
    pr: () => completeStep(e, { task_id: id, step: "pr", evidence: { kind: "pr", url: PR }, actor: main }),
    steps: () => getTask(e, id).steps.map((s) => `${s.name}:${s.status}`),
  };
}

describe("every code change needs a review", () => {
  test("a quick task gets a review step, which only another agent can complete", () => {
    const t = setup();
    t.commit({ "src/login.ts": "1", "src/login.test.ts": "1", "README.md": "1", "package-lock.json": "{}" });
    const r = t.verify();
    expect(r.review_needed).toEqual([{ file: "src/login.ts", why: "changed" }]);
    expect(r.note).toContain("estack-code-reviewer");
    expect(t.steps()).toEqual(["verify:done", "review:pending", "pr:pending"]);
    expect(refusal(t.pr)).toContain('step "pr" is not next');
    expect(refusal(() => t.review("fine", main))).toContain("different agent than the author");
    t.review();
    expect(t.pr().task.status).toBe("done");
  });

  test("a change only to tests, prose or lockfiles needs none", () => {
    const t = setup();
    t.commit({ "src/x.test.ts": "1", "docs/x.md": "1", "uv.lock": "1" });
    expect(t.verify().review_needed).toBeUndefined();
    expect(t.steps()).toEqual(["verify:done", "pr:pending"]);
    expect(t.pr().task.status).toBe("done");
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

  test("an approval that does not say what was checked, or asks for changes, is not one", () => {
    const t = setup();
    t.commit({ "src/auth/a.ts": "1" });
    t.verify();
    expect(refusal(() => t.review("found a hole", reviewer, "changes"))).toContain("changes requested");
    t.review("  ");
    expect(refusal(t.pr)).toContain("src/auth/a.ts");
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
    const own = setup("quick", (y) => y.replace(/^review_paths:.*\n.*\n/m, 'review_paths: ["**/orders/**"]\n'));
    own.commit({ "src/auth/a.ts": "1", "src/orders/b.ts": "1" });
    expect(own.verify().review_needed?.map((c) => c.file)).toEqual(["src/orders/b.ts"]);
    const off = setup("quick", (y) => y.replace(/^review_paths:.*\n.*\n/m, "review_paths: []\n"));
    off.commit({ "src/auth/a.ts": "1" });
    expect(off.verify().review_needed).toBeUndefined();
  });

  test("a policy written before the rule reviews everything too", () => {
    expect(parsePolicy(DEFAULT_POLICY_YAML).review_paths).toEqual(DEFAULT_REVIEW_PATHS);
    const older = DEFAULT_POLICY_YAML.replace(/^review_paths:.*\n.*\n/m, "");
    expect(older).not.toContain("review_paths");
    expect(parsePolicy(older).review_paths).toEqual(DEFAULT_REVIEW_PATHS);
  });
});

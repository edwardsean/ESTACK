import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { openEngine } from "../src/engine";
import { installGitHooks, prePush } from "../src/githooks";
import { recordOverride } from "../src/owner";
import { COPY, SCRIPT, checkRepo, put, sh, type Work } from "./check-rig";
import { tempDir } from "./helpers";

const OWN = ".estack/verify.sh";
const events = (r: ReturnType<typeof checkRepo>, kind: string) => (r.e.db.prepare("SELECT payload_json p FROM events WHERE kind = ? ORDER BY id").all(kind) as { p: string }[]).map((x) => JSON.parse(x.p));

/** A repository whose check the owner knows, and a task whose verify passed with a script that was emptied since. */
function emptied(o: { asks?: boolean; type?: string } = {}) {
  const r = checkRepo({ test: "true", verify: SCRIPT, worktree_setup: COPY }, { script: "grep -q good a.ts\n", asks: o.asks });
  const first = r.work();
  first.commit({ "a.ts": "good\n" });
  first.verify();
  const w = r.work({ title: 'a "task": verify passed on 1234567' });
  const sha = w.commit({ "a.ts": "broken\n" });
  put(w.cwd, { [OWN]: "true\n" });
  expect(w.verify()).toMatchObject({ ok: true, script_changed: true });
  return { ...r, first, w, sha };
}
/** The question names the check first, right behind the task, says who must confirm, and gives today's studio nothing it would turn into a green line. */
function asksAboutTheCheck(got: { decision?: string; reason: string }, w: Work, sha: string, files = OWN) {
  expect(got.decision).toBe("ask");
  expect(got.reason.startsWith(`git_push (pattern `)).toBe(true);
  expect(got.reason).toContain(`for task #${w.id} "a "task": verify passed on 1234567": the check itself was changed (${files})`);
  const behind = got.reason.slice(got.reason.lastIndexOf('":') + 2);
  expect(behind).toContain(sha);
  expect(behind).not.toMatch(/verify passed on [0-9a-f]{7,40}/);
  expect(got.reason).toContain("the owner must confirm");
}

describe("a push with a check that was changed asks", { timeout: 90_000 }, () => {
  for (const asks of [false, true]) {
    test(`until the owner says yes to it: a policy that ${asks ? "asks at every push" : "lets a verified push run"}`, () => {
      const r = emptied({ asks }), { w, sha, first } = r;
      asksAboutTheCheck(w.push(), w, sha);
      // Being asked is no yes, and neither is a no: nothing ran.
      asksAboutTheCheck(w.push(undefined, "push-2"), w, sha);
      expect(events(r, "approved")).toEqual([]);
      w.ran(undefined, "push-2");
      expect(events(r, "approved")).toMatchObject([{ action: "git_push", scripts: [{ file: OWN }] }]);
      // The pull request of the same commit, a second push and the next task say nothing about the check any more.
      const later = r.work();
      later.commit({ "a.ts": "good\n" });
      put(later.cwd, { [OWN]: "true\n" });
      const again = later.verify();
      expect(again.script_changed).toBeUndefined();
      for (const got of [w.push("gh pr create --fill", "pr-1"), w.push(undefined, "push-3"), later.push(undefined, "push-4"), first.push(undefined, "push-5")]) {
        expect(got.decision).toBe(asks ? "ask" : "allow");
        expect(got.reason).toMatch(/": verify passed on [0-9a-f]{40}/);
        expect(got.reason).not.toContain("check itself");
      }
      // Changed once more: that is another content.
      put(w.cwd, { [OWN]: "true # and more\n" });
      expect(w.verify().script_changed).toBe(true);
      asksAboutTheCheck(w.push(undefined, "push-6"), w, sha);
    });
  }

  test("a yes to a question that didn't name the check doesn't count", () => {
    const r = emptied({ asks: true }), { w, first, sha } = r;
    // The daily yes to another push, and a yes to something else.
    expect(first.push(undefined, "daily").reason).toContain("verify passed on");
    first.ran(undefined, "daily");
    expect(w.push("npm run deploy", "deploy").decision).toBe("ask");
    w.ran("npm run deploy", "deploy");
    asksAboutTheCheck(w.push(), w, sha);
  });

  test("the file on the disk decides nothing: the old one put back after verify", () => {
    const { w, sha } = emptied();
    put(w.cwd, { [OWN]: "grep -q good a.ts\n" });
    asksAboutTheCheck(w.push(), w, sha);
  });

  test("wherever the push asks for another reason too", () => {
    const { e, dir, w, sha } = emptied();
    const more = w.push(`git push --tags origin ${w.branch}`);
    asksAboutTheCheck(more, w, sha);
    expect(more.reason).toContain("sends more than that branch");
    sh(w.cwd, "git tag v1");
    const tag = w.push("git push origin v1", "tag");
    expect(tag).toMatchObject({ decision: "ask" });
    expect(tag.reason).toMatch(/^git_push \(pattern [^)]*\) the check itself was changed \(\.estack\/verify\.sh\).*pushes a tag; the owner must confirm$/);
    recordOverride(e, { action: "git_push", reason: "r" }, {});
    const into = w.push("git push origin HEAD:main", "main");
    expect(into.decision).toBe("ask");
    expect(into.reason).toMatch(/^git_push \(pattern [^)]*\) the check itself was changed \(\.estack\/verify\.sh\).*allowed once by an owner override/);
    sh(dir, "git branch -m main trunk");
    const nowhere = w.push(undefined, "nowhere");
    asksAboutTheCheck(nowhere, w, sha);
    expect(nowhere.reason).toContain("no default branch");
    // Each of these questions named it, so a yes to any one counts.
    w.ran("git push origin v1", "tag");
    expect(w.push(undefined, "after").reason).not.toContain("check itself");
  });

  test("a tag push names it however the tag is spelled, and only when a commit it sends passed like that", () => {
    const { e, w, first, sha } = emptied();
    sh(w.cwd, `git tag v1 && git tag -a v1a -m x && git tag v0 ${first.head()}`);
    const NAMED = /^git_push \(pattern [^)]*\) the check itself was changed \(\.estack\/verify\.sh\), .*; pushes a tag; the owner must confirm$/, PLAIN = /^git_push \(pattern [^)]*\) pushes a tag; the owner must confirm$/;
    let n = 0;
    for (const what of ["v1", "+v1", "v1a", "refs/tags/v1", "--tags", "HEAD:refs/tags/v2", `${w.branch}:refs/tags/v2`, `${sha}:refs/tags/v2`, "refs/tags/v1a:refs/tags/v2", "'refs/tags/*:refs/tags/*'"]) {
      expect.soft(w.push(`git push origin ${what}`, `named-${n++}`), what).toMatchObject({ decision: "ask", reason: expect.stringMatching(NAMED) });
    }
    // Two contents of one script, behind three tags, and none of them on the commit this folder is at.
    put(w.cwd, { [OWN]: "exit 0\n" });
    w.commit();
    w.verify();
    sh(w.cwd, "git tag v3");
    expect(first.push("git push --tags", "all").reason).toMatch(NAMED);
    sh(w.cwd, `git tag -d v3 && git reset -q --hard ${sha}`);
    for (const what of ["v0", "refs/tags/v0", `${first.branch}:refs/tags/v2`, "'refs/tags/v0*:refs/tags/v0*'"]) {
      expect.soft(w.push(`git push origin ${what}`, `plain-${n++}`), what).toMatchObject({ decision: "ask", reason: expect.stringMatching(PLAIN) });
    }
    // With an owner override into main too, whatever names the commit, also in a folder that is on no branch.
    recordOverride(e, { action: "git_push", reason: "r" }, {});
    for (const what of [`${sha}:main`, "v1:main", "HEAD~0:main"]) expect.soft(w.push(`git push origin ${what}`, `main-${n++}`).reason, what).toMatch(/ the check itself was changed \(\.estack\/verify\.sh\), .*allowed once by an owner override/);
    sh(w.cwd, "git checkout -q --detach");
    expect(w.push("git push origin HEAD:refs/tags/v2", "detached").reason).toMatch(NAMED);
    w.ran("git push origin HEAD:refs/tags/v2", "detached");
    expect(w.push("git push --tags", "after").reason).toMatch(PLAIN);
  });

  test("what a push names is never an option of the engine's own git: this one would empty the file", () => {
    const { e, dir, w } = emptied(), file = join(dir, "kept.txt");
    writeFileSync(file, "kept\n");
    expect(w.push(`git push origin '+--output=${file}:refs/tags/v2'`).decision).toBe("ask");
    expect(prePush(e, w.cwd, `x --output=${file} refs/tags/v2 ${"0".repeat(40)}\n`)).toBeNull();
    expect(readFileSync(file, "utf8")).toBe("kept\n");
  });

  test("a script that changed while it ran: a yes covers that run, not the script it became", () => {
    const { work } = checkRepo({ test: "true", verify: SCRIPT, worktree_setup: COPY }, { script: `echo '# more' >> ${OWN}\ntrue\n` }), w = work({ title: 'a "task": verify passed on 1234567' }), sha = w.commit();
    w.verify();
    asksAboutTheCheck(w.push(), w, sha, `${OWN} changed while it ran`);
    w.ran();
    expect(w.push("gh pr create --fill", "pr").decision).toBe("allow");
    put(w.cwd, { [OWN]: "true # what it had become\n" });
    w.commit();
    expect(w.verify().script_changed).toBe(true);
  });

  const quick = ".estack/quick.sh";
  /** Features whose test runs one script and whose verify runs another. The owner knows both. */
  const twoScripts = () => {
    const r = checkRepo({ test: `bash ${quick}`, verify: SCRIPT, worktree_setup: `${COPY}; cp "$(git rev-parse --path-format=absolute --git-common-dir)/../${quick}" .estack/` }, { script: "true\n" });
    put(r.dir, { [quick]: "true\n" });
    const feature = () => { const w = r.work({ type: "feature", title: 'a "task": verify passed on 1234567' }).ready(); w.commit(); return w; };
    const first = feature();
    first.test();
    first.verify();
    return { ...r, feature };
  };

  test("a script that only the test runs is asked about at the push too, or its mark would never end", () => {
    const { dir, feature } = twoScripts();
    put(dir, { [quick]: "exit 0\n" });
    const w = feature();
    expect(w.test().script_changed).toBe(true);
    expect(w.verify().script_changed).toBeUndefined();
    asksAboutTheCheck(w.push(), w, w.head(), quick);
    w.ran();
    expect(feature().test().script_changed).toBeUndefined();
    // A test that ran with another content of what verify runs itself: the verify ran with the one the owner knows.
    const x = feature();
    put(x.cwd, { [OWN]: "exit 0\n" });
    x.test();
    put(x.cwd, { [OWN]: "true\n" });
    x.verify();
    expect(x.push().decision).toBe("allow");
  });

  test("of that script the question doesn't say that this commit passed with it: the test may have run on an earlier one", () => {
    const { feature } = twoScripts(), w = feature();
    put(w.cwd, { [quick]: "exit 0\n" });
    w.test();
    put(w.cwd, { [quick]: "true\n" });   // as it was, before the commit that verify passes on
    const sha = w.commit();
    w.verify();
    const got = w.push();
    asksAboutTheCheck(got, w, sha, quick);
    expect(got.reason).toContain(`yes to that yet. Commit ${sha} passed verify, and the task's test passed in that form, so the owner must confirm`);
    expect(got.reason).not.toContain("It passed on");
    // Verify's own script was changed too: that one did pass on this commit, and each is told by itself. A yes covers both.
    const x = feature();
    put(x.cwd, { [quick]: "exit 0\n", [OWN]: "exit 0\n" });
    x.test();
    const later = x.commit();
    x.verify();
    const both = x.push("git push --all origin", "both");
    asksAboutTheCheck(both, x, later);
    expect(both.reason).toContain(`It passed on ${later} in that form. The task's test passed with a changed script too (${quick}), but the command sends more than that branch`);
    x.ran("git push --all origin", "both");
    expect(x.push(undefined, "after").decision).toBe("allow");
  });

  test("a push inside a script and one under an owner override name that script too", () => {
    const { e, feature } = twoScripts(), w = feature(), line = `refs/heads/${w.branch} ${w.head()} refs/heads/${w.branch} ${"0".repeat(40)}\n`;
    put(w.cwd, { [quick]: "exit 0\n" });
    w.test();
    w.verify();
    expect(prePush(e, w.cwd, line)).toContain(`the check itself was changed (${quick})`);
    w.push();
    expect(prePush(e, w.cwd, line)).toBeNull();
    put(w.cwd, { [OWN]: "exit 1\n" });
    w.verify();
    recordOverride(e, { action: "git_push", reason: "r" }, {});
    expect(w.push(undefined, "override").reason).toMatch(/the check itself was changed \(\.estack\/quick\.sh\), .*; allowed once by an owner override/);
  });

  test("another command for verify in the policy is a change of the check too, once", () => {
    const { e, work, w, sha } = emptied();
    put(w.cwd, { [OWN]: "grep -q good a.ts\n" });
    const was = e.policy.commands.verify, name = "commands.verify in .estack/policy.yaml";
    e.policy.commands.verify = "true";
    const r = w.verify();
    expect(r).toMatchObject({ ok: true, script_changed: true });
    expect(r.note).toContain(`(${name})`);
    expect(w.rows().at(-1)!.payload).toMatchObject({ command: "true", scripts: [], script_changed: true });
    asksAboutTheCheck(w.push(), w, sha, name);
    w.ran();
    expect(w.push("gh pr create --fill", "pr").decision).toBe("allow");
    expect(work().verify().script_changed).toBeUndefined();
    e.policy.commands.verify = was;
    const back = work();
    back.commit({ "a.ts": "good\n" });
    expect(back.verify().script_changed).toBeUndefined();
  });

  test("a commit whose newest pass is an older engine's keeps its pass", () => {
    const { e, w } = emptied();
    e.db.prepare("UPDATE evidence SET payload_json = json_remove(payload_json, '$.scripts', '$.script_changed') WHERE id = (SELECT MAX(id) FROM evidence)").run();
    expect(w.push().decision).toBe("allow");
  });
});

describe("estack's own pre-push hook", { timeout: 120_000 }, () => {
  const root = resolve(__dirname, "../..");
  /** With estack's git hooks installed and a bare repository in a temporary folder as origin. */
  const setup = () => {
    const r = emptied(), shim = join(tempDir("estack-shim-"), "estack.mjs"), bare = tempDir("estack-bare-");
    writeFileSync(shim, `import { spawnSync } from "node:child_process";
const r = spawnSync(${JSON.stringify(join(root, "node_modules/.bin/tsx"))}, [${JSON.stringify(join(root, "engine/src/cli.ts"))}, ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, NODE_OPTIONS: "--no-warnings" } });
process.exit(r.status ?? 1);
`);
    installGitHooks(r.dir, shim);
    sh(bare, "git init -q --bare -b main");
    sh(r.dir, `git remote add origin ${bare}`);
    const push = (w: Work, ...what: string[]) => spawnSync("git", ["push", "-q", "origin", ...(what.length ? what : [w.branch])], { cwd: w.cwd, encoding: "utf8", env: { ...process.env, CLAUDECODE: "1" } });
    return { ...r, push };
  };

  test("lets the push through that the owner is asked about, before their yes is written down", () => {
    const { w, push, dir } = setup();
    expect(w.push().decision).toBe("ask");
    const out = push(w);
    expect(out.stderr).toBe("");
    expect(out.status).toBe(0);
    expect(sh(dir, `git ls-remote origin ${w.branch}`)).toContain(w.head());
    w.ran();
    expect(w.push("gh pr create --fill", "pr").decision).toBe("allow");
  });

  test("refuses one that nobody was asked about, such as a push inside a script, and says how it goes out", () => {
    const { e, w, first, push } = setup(), out = push(w);
    expect(out.status).not.toBe(0);
    expect(out.stderr).toContain("the check itself was changed (.estack/verify.sh)");
    expect(out.stderr).toContain("run git push as a command of its own");
    expect(push(first).status).toBe(0);
    recordOverride(e, { action: "git_push", reason: "r" }, {});
    expect(push(w).status).toBe(0);
  });

  test("refuses a tag of such a commit too, also beside what may go out, until a question named it", () => {
    const { e, dir, w, first, push } = setup(), there = () => sh(dir, "git ls-remote origin");
    sh(w.cwd, `git tag -a v1 -m x && git tag v0 ${first.head()}`);
    expect(push(w, "v0").status).toBe(0);
    for (const what of [["v1"], ["--tags"], [first.branch, "v1"], ["HEAD:refs/tags/v2"]]) {
      const out = push(w, ...what);
      expect(out.status, what.join(" ")).not.toBe(0);
      expect(out.stderr).toContain("the check itself was changed (.estack/verify.sh)");
      expect(out.stderr).toContain("push each tag with a git push command of its own");
      expect(there()).not.toContain(w.head());
    }
    expect(w.push("git push origin v1").reason).toContain("the check itself was changed");
    expect(push(w, "v1").stderr).toBe("");
    expect(there()).toContain(w.head());
    // A policy that doesn't guard pushes asks nothing, so nothing is missing either.
    const other = emptied(), asksNothing = emptied();
    writeFileSync(join(asksNothing.dir, ".estack/policy.yaml"), readFileSync(join(asksNothing.dir, ".estack/policy.yaml"), "utf8").replace("auto_when_verified: [git_push]", "auto_when_verified: []"));
    expect(prePush(openEngine(asksNothing.dir), asksNothing.w.cwd, `refs/tags/v1 ${asksNothing.sha} refs/tags/v1 ${"0".repeat(40)}\n`)).toBeNull();
    // Deleting a tag sends nothing. Neither that nor a tag that may go out hides one beside it.
    const none = "0".repeat(40), fine = `(delete) ${none} refs/tags/old ${w.head()}\nrefs/tags/v0 ${other.first.head()} refs/tags/v0 ${none}\n`;
    expect(prePush(other.e, other.w.cwd, fine)).toBeNull();
    expect(prePush(other.e, other.w.cwd, `${fine}refs/tags/v1 ${other.sha} refs/tags/v1 ${none}\n`)).toContain("the check itself was changed");
  });
});

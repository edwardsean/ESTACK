import { DatabaseSync } from "node:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { main } from "../src/cli";
import { openEngine } from "../src/engine";
import { installGitHooks, refusalKind } from "../src/githooks";
import { changedCommit, failedVerify, intoDefault } from "../src/hooks";
import { runHook } from "../src/hooks";
import { recordOverride, skipStep } from "../src/owner";
import { insertEvidence, startTask } from "../src/tasks";
import { makeRepo, tempDir } from "./helpers";

const root = resolve(__dirname, "../..");
const shimDir = tempDir("estack-shim-");
const shim = join(shimDir, "estack.mjs");
writeFileSync(shim, `import { spawnSync } from "node:child_process";
const r = spawnSync(${JSON.stringify(join(root, "node_modules/.bin/tsx"))}, [${JSON.stringify(join(root, "engine/src/cli.ts"))}, ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, NODE_OPTIONS: "--no-warnings" } });
process.exit(r.status ?? 1);
`);

const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
function gitTry(cwd: string, agent: boolean, ...a: string[]) {
  const env = { ...process.env, CLAUDECODE: agent ? "1" : "" };
  return spawnSync("git", a, { cwd, env, encoding: "utf8" });
}
function setup() {
  const dir = makeRepo();
  const io = { cwd: dir, env: {}, out: () => {}, err: () => {} };
  expect(main(["init", "--engine", shim, "--code-map", "off"], io)).toBe(0);
  const bare = tempDir("estack-bare-");
  git(bare, "init", "--bare", "-b", "main");
  git(dir, "remote", "add", "origin", bare);
  return { dir };
}
const stage = (dir: string, file: string) => {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), "x\n");
  git(dir, "add", file);
};
const hook = (dir: string, n: string) => join(git(dir, "rev-parse", "--path-format=absolute", "--git-path", "hooks"), n);

describe("git hooks", { timeout: 60_000 }, () => {
  test("install writes both hooks, executable, and is idempotent", () => {
    const { dir } = setup();
    for (const n of ["pre-commit", "pre-push"]) {
      expect(statSync(hook(dir, n)).mode & 0o111).toBeTruthy();
      expect(readFileSync(hook(dir, n), "utf8")).toContain("# estack-managed-hook");
    }
    const before = readFileSync(hook(dir, "pre-commit"), "utf8");
    const r = installGitHooks(dir, shim);
    expect(readFileSync(hook(dir, "pre-commit"), "utf8")).toBe(before);
    expect(r.chained).toEqual([]);
    expect(existsSync(hook(dir, "pre-commit") + ".estack-prev")).toBe(false);
  });

  test("init installs the four map hooks", () => {
    const { dir } = setup();
    for (const n of ["post-commit", "post-checkout", "post-merge", "post-rewrite"]) {
      expect(statSync(hook(dir, n)).mode & 0o111).toBeTruthy();
      expect(readFileSync(hook(dir, n), "utf8")).toContain("# estack-managed-hook");
    }
  });

  test("map hooks run in the background and never check CLAUDECODE", () => {
    const { dir } = setup();
    const body = readFileSync(hook(dir, "post-commit"), "utf8");
    expect(body).toContain("nohup");
    expect(body).toContain("map-hook post-commit </dev/null >/dev/null 2>&1 &");
    expect(body).toContain("exit 0");
    expect(body).not.toContain("CLAUDECODE");
  });

  test("an existing post-commit hook is chained, even when it fails", () => {
    const dir = makeRepo();
    const marker = join(dir, "pc-marker.txt");
    writeFileSync(hook(dir, "post-commit"), `#!/bin/sh\necho ran > '${marker}'\nexit 3\n`, { mode: 0o755 });
    installGitHooks(dir, join(dir, "no-such-engine.mjs"));
    expect(existsSync(hook(dir, "post-commit") + ".estack-prev")).toBe(true);
    const r = gitTry(dir, false, "commit", "--allow-empty", "-m", "x");
    expect(r.status).toBe(0);
    expect(readFileSync(marker, "utf8")).toContain("ran");
  });

  test("a commit returns without waiting for the map", () => {
    const dir = makeRepo();
    const stubDir = tempDir("estack-stub-");
    const stub = join(stubDir, "estack.mjs");
    const pidFile = join(stubDir, "pid");
    writeFileSync(stub, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 3000);\n`);
    installGitHooks(dir, stub);
    const t0 = Date.now();
    const r = gitTry(dir, false, "commit", "--allow-empty", "-m", "x");
    const took = Date.now() - t0;
    expect(r.status).toBe(0);
    expect(took).toBeLessThan(1500);
    for (let i = 0; i < 50 && !existsSync(pidFile); i++) spawnSync("sleep", ["0.1"]);
    try { process.kill(Number(readFileSync(pidFile, "utf8"))); } catch { /* already gone */ }
  });

  test("a missing engine makes a map hook exit 0 silently", () => {
    const dir = makeRepo();
    installGitHooks(dir, join(dir, "gone.mjs"));
    const home = tempDir("estack-home-");
    const r = spawnSync("git", ["commit", "--allow-empty", "-m", "x"], { cwd: dir, env: { ...process.env, HOME: home, CLAUDECODE: "" }, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain("engine not found");
  });

  test("what a git hook refuses is written down", () => {
    const { dir } = setup();
    const noted = () => { const db = new DatabaseSync(join(dir, ".estack", "state.db")); try { return db.prepare("SELECT payload_json FROM events WHERE kind = 'git_denied' ORDER BY id").all().map((r) => JSON.parse(String(r.payload_json))); } finally { db.close(); } };
    stage(dir, "src/a.ts");
    expect(gitTry(dir, true, "commit", "-m", "x").status).not.toBe(0);
    expect(noted()).toEqual([{ hook: "pre-commit", reason: "no_task", checkout: "." }]);
    expect(gitTry(dir, true, "commit", "-m", "again").status).not.toBe(0);
    expect(noted()).toHaveLength(1);
    // The owner's own commit is never checked, so it leaves no note.
    expect(gitTry(dir, false, "commit", "-m", "x").status).toBe(0);
    expect(noted()).toHaveLength(1);
    git(dir, "checkout", "-q", "-b", "feat");
    expect(gitTry(dir, true, "push", "origin", "feat").status).not.toBe(0);
    expect(noted()[1]).toEqual({ hook: "pre-push", reason: "no_task", checkout: "." });
    // A locked database: refused all the same, without the note.
    stage(dir, "src/b.ts");
    const lock = new DatabaseSync(join(dir, ".estack", "state.db"));
    lock.exec("DELETE FROM events WHERE kind = 'git_denied'"); lock.exec("BEGIN IMMEDIATE");
    const r = gitTry(dir, true, "commit", "-m", "y");
    lock.exec("ROLLBACK"); lock.close();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("no open estack task");
    expect(noted()).toEqual([]);
  });

  test("each kind of refusal has its reason", () => {
    const sha = "a".repeat(40), said: [string, string][] = [["commit touches protected .env", "protected"], ["no open estack task for /Users/x/app", "no_task"], ["no estack task for branch feat", "no_task"], [intoDefault("main"), "default_branch"],
      ["feat is pushed under its own name, not into prod; push it as feat, or the owner pushes it there", "other_name"], [changedCommit(sha), "changed_commit"], [failedVerify(3, sha), "unverified"], ["branch feat has no verify evidence (task #3)", "unverified"], ["src/a.ts is held by task #2 (goal: g); report to your CTO", "held"], ["src/verify.ts is held by task #2 (goal: verify every order); report to your CTO", "held"]];
    for (const [message, reason] of said) expect(refusalKind(message), message).toBe(reason);
  });

  test("an existing hook is chained and still runs", () => {
    const dir = makeRepo();
    const marker = join(dir, "marker.txt");
    writeFileSync(hook(dir, "pre-commit"), `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
    const r = installGitHooks(dir, shim);
    expect(r.chained).toEqual(["pre-commit"]);
    git(dir, "config", "user.name", "T");
    writeFileSync(join(dir, "a.txt"), "a");
    git(dir, "add", "a.txt");
    const c = gitTry(dir, false, "commit", "-m", "a");
    expect(c.status).toBe(0);
    expect(existsSync(marker)).toBe(true);
  });

  test("owner commit without a task passes (no CLAUDECODE)", () => {
    const { dir } = setup();
    stage(dir, "src/a.ts");
    expect(gitTry(dir, false, "commit", "-m", "a").status).toBe(0);
  });

  test("agent commit of code without a task is refused", () => {
    const { dir } = setup();
    stage(dir, "src/a.ts");
    const r = gitTry(dir, true, "commit", "-m", "a");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("no open estack task");
  });

  test("agent commit of only exempt files passes", () => {
    const { dir } = setup();
    stage(dir, "docs/a.md");
    const r = gitTry(dir, true, "commit", "-m", "a");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  test("agent commit touching a protected path is refused", () => {
    const { dir } = setup();
    stage(dir, ".env.local");
    const r = gitTry(dir, true, "commit", "-m", "a");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("protected");
  });

  test("agent push without verify is refused; with verify it passes", () => {
    const { dir } = setup();
    git(dir, "checkout", "-q", "-b", "feat/x");
    const e = openEngine(dir);
    const t = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: "s" }, cwd: dir });
    const r = gitTry(dir, true, "push", "origin", "feat/x");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`branch feat/x has no verify evidence (task #${t.task.id})`);
    insertEvidence(e, t.task.id, "verify", "command", true, { head_sha: git(dir, "rev-parse", "HEAD") }, { session_id: "s" });
    e.db.close();
    const ok = gitTry(dir, true, "push", "origin", "feat/x");
    expect(ok.stderr).not.toContain("estack:");
    expect(ok.status).toBe(0);
  });

  test("owner push without a task passes", () => {
    const { dir } = setup();
    expect(gitTry(dir, false, "push", "origin", "main").status).toBe(0);
  });

  test("a foreign hook that replaces ours is chained too; the original is kept", () => {
    const dir = makeRepo();
    const a = join(dir, "a.marker"), b = join(dir, "b.marker");
    writeFileSync(hook(dir, "pre-commit"), `#!/bin/sh\necho a > '${a}'\n`, { mode: 0o755 });
    installGitHooks(dir, shim);
    writeFileSync(hook(dir, "pre-commit"), `#!/bin/sh\necho b > '${b}'\n`, { mode: 0o755 });
    const r = installGitHooks(dir, shim);
    expect(r.chained).toEqual(["pre-commit"]);
    expect(existsSync(hook(dir, "pre-commit") + ".estack-prev")).toBe(true);
    expect(existsSync(hook(dir, "pre-commit") + ".estack-prev.2")).toBe(true);
    writeFileSync(join(dir, "x.txt"), "x");
    git(dir, "add", "x.txt");
    expect(gitTry(dir, false, "commit", "-m", "x").status).toBe(0);
    expect(existsSync(a)).toBe(true);
    expect(existsSync(b)).toBe(true);
  });

  test("core.hooksPath set: nothing is installed and the message says why", () => {
    const dir = makeRepo();
    git(dir, "config", "core.hooksPath", ".githooks");
    mkdirSync(join(dir, ".githooks"));
    let out = "";
    const io = { cwd: dir, env: {}, out: (s: string) => (out += s), err: () => {} };
    expect(main(["init", "--engine", shim, "--code-map", "off"], io)).toBe(0);
    expect(out).toContain("git hooks not installed: core.hooksPath is set (.githooks)");
    expect(readdirSync(join(dir, ".githooks"))).toEqual([]);
  });

  test("a chained pre-push hook receives the ref list on stdin", () => {
    const { dir } = setup();
    const marker = join(dir, "stdin.marker");
    verifiedFeature(dir);
    writeFileSync(hook(dir, "pre-push") + ".estack-prev", `#!/bin/sh\ncat > '${marker}'\n`, { mode: 0o755 });
    const r = gitTry(dir, true, "push", "origin", "feat/x");
    expect(r.status).toBe(0);
    expect(readFileSync(marker, "utf8")).toContain("refs/heads/feat/x");
  });

  const ctoPush = (dir: string, id: string, command = "git push origin main") => runHook("pre-tool-use", {
    hook_event_name: "PreToolUse", session_id: "s", cwd: dir, tool_name: "Bash",
    tool_input: { command }, tool_use_id: id,
  }) as any;

  test("F1 one override: the Bash gate asks without spending it, pre-push spends it once", () => {
    const { dir } = setup();
    const e = openEngine(dir);
    recordOverride(e, { action: "git_push", reason: "hotfix" }, {});
    e.db.close();
    const r = ctoPush(dir, "t1");
    expect(r.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(r.hookSpecificOutput.permissionDecisionReason).toContain("override");
    // owner approved: the agent's push runs through the installed hooks
    const ok = gitTry(dir, true, "push", "origin", "main");
    expect(ok.stderr).not.toContain("estack:");
    expect(ok.status).toBe(0);
    git(dir, "commit", "--allow-empty", "-m", "more");
    const again = gitTry(dir, true, "push", "origin", "main");
    expect(again.status).not.toBe(0);
    expect(again.stderr).toContain("pushing into main goes through a PR");
  });

  test("F6 a skipped verify: the Bash gate asks and the agent push passes", () => {
    const { dir } = setup();
    git(dir, "checkout", "-q", "-b", "fix/y");
    const e = openEngine(dir);
    const t = startTask(e, { title: "t", type: "bugfix", goal: "g", done_check: "d", actor: { session_id: "s" }, cwd: dir });
    for (const s of ["reproduce", "reuse_check", "fix", "test", "verify"]) {
      skipStep(e, { task_id: t.task.id, step: s, reason: "owner" }, {});
    }
    e.db.close();
    const r = ctoPush(dir, "t2", "git push origin fix/y");
    expect(r.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(r.hookSpecificOutput.permissionDecisionReason).toContain(`task #${t.task.id}`);
    const ok = gitTry(dir, true, "push", "origin", "fix/y");
    expect(ok.stderr).not.toContain("estack:");
    expect(ok.status).toBe(0);
  });

  /** A feature task on its own branch feat/x with verify evidence at `sha` (the branch head when not given). */
  function verifiedFeature(dir: string, sha?: string) {
    git(dir, "checkout", "-q", "-b", "feat/x");
    const e = openEngine(dir);
    const t = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: "s" }, cwd: dir });
    insertEvidence(e, t.task.id, "verify", "command", true, { head_sha: sha ?? git(dir, "rev-parse", "HEAD") }, { session_id: "s" });
    e.db.prepare("UPDATE steps SET status = 'done' WHERE task_id = ? AND name IN ('plan','reuse_check','implement','test','verify')").run(t.task.id);
    e.db.close();
    return t.task.id;
  }

  test("pre-push refuses a commit whose newest verify failed", () => {
    const { dir } = setup();
    const id = verifiedFeature(dir);
    const e = openEngine(dir);
    insertEvidence(e, id, "verify", "command", false, { head_sha: git(dir, "rev-parse", "HEAD") }, { session_id: "s" });
    e.db.close();
    const r = gitTry(dir, true, "push", "origin", "feat/x");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`the newest verify of task #${id} failed on`);
  });

  test("pre-push refuses an agent push into the default branch, even of a verified commit", () => {
    const { dir } = setup();
    verifiedFeature(dir);
    const r = gitTry(dir, true, "push", "origin", "feat/x:main");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("pushing into main goes through a PR");
    expect(gitTry(dir, true, "push", "origin", "feat/x").status).toBe(0);
  });

  test("pre-push refuses an agent push into a remote branch of another name, unless the owner overrides it", () => {
    const { dir } = setup();
    verifiedFeature(dir);
    for (const ref of ["feat/x:production", "HEAD:production", "feat/x:refs/heads/production"]) {
      const r = gitTry(dir, true, "push", "origin", ref);
      expect(r.status, ref).not.toBe(0);
      expect(r.stderr).toContain("feat/x is pushed under its own name, not into production");
    }
    // A push the branch's upstream config sends elsewhere is refused the same way.
    git(dir, "config", "push.default", "upstream");
    git(dir, "config", "branch.feat/x.remote", "origin");
    git(dir, "config", "branch.feat/x.merge", "refs/heads/production");
    const up = gitTry(dir, true, "push");
    expect(up.status).not.toBe(0);
    expect(up.stderr).toContain("not into production");
    // The owner's own push is not checked, and an owner override lets one agent push through.
    expect(gitTry(dir, false, "push", "origin", "feat/x:owner-copy").status).toBe(0);
    const e = openEngine(dir);
    recordOverride(e, { action: "git_push", reason: "deploy branch" }, {});
    e.db.close();
    expect(gitTry(dir, true, "push", "origin", "feat/x:production").status).toBe(0);
    expect(gitTry(dir, true, "push", "origin", "feat/x:staging").status).not.toBe(0);
    expect(gitTry(dir, true, "push", "origin", "feat/x").status).toBe(0);
  });

  test("pre-push checks the commit a push of HEAD or a raw sha sends", () => {
    const { dir } = setup();
    verifiedFeature(dir);
    expect(gitTry(dir, true, "push", "origin", "HEAD").status).toBe(0);
    // The Bash gate judged the branch before the commit ran; pre-push sees the commit actually sent.
    const r = spawnSync("/bin/sh", ["-c", "git commit -q --allow-empty -m late && git push -u origin HEAD"],
      { cwd: dir, env: { ...process.env, CLAUDECODE: "1" }, encoding: "utf8" });
    const late = git(dir, "rev-parse", "HEAD");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`commit ${late} was added after verify; run run_check with step verify again`);
    for (const ref of ["@:feat/x", `${late}:refs/heads/feat/x`]) {
      const again = gitTry(dir, true, "push", "origin", ref);
      expect(again.status, ref).not.toBe(0);
      expect(again.stderr).toContain(`commit ${late} was added after verify`);
    }
    const other = gitTry(dir, true, "push", "origin", `${late}:refs/heads/feat/y`);
    expect(other.status).not.toBe(0);
    expect(other.stderr).toContain("no estack task for branch feat/y");
  });

  test("pre-push refuses a commit other than the verified one and passes the verified one", () => {
    const { dir } = setup();
    verifiedFeature(dir);
    git(dir, "commit", "--allow-empty", "-m", "late");
    const late = git(dir, "rev-parse", "HEAD");
    const r = gitTry(dir, true, "push", "origin", "feat/x");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`commit ${late} was added after verify; run run_check with step verify again`);
    const e = openEngine(dir);
    const id = (e.db.prepare("SELECT id FROM tasks WHERE branch = 'feat/x'").get() as { id: number }).id;
    insertEvidence(e, id, "verify", "command", true, { head_sha: late }, { session_id: "s" });
    e.db.close();
    const ok = gitTry(dir, true, "push", "origin", "feat/x");
    expect(ok.stderr).not.toContain("estack:");
    expect(ok.status).toBe(0);
  });

  test("F9 a missing engine falls back to the newest plugin cache copy, else says re-run setup", () => {
    const dir = makeRepo();
    const gone = join(tempDir("estack-gone-"), "estack.mjs");
    copyFileSync(shim, gone);
    expect(main(["init", "--engine", gone, "--code-map", "off"], { cwd: dir, env: {}, out: () => {}, err: () => {} })).toBe(0);
    rmSync(gone);
    const home = tempDir("estack-home-");
    const commit = () => spawnSync("git", ["commit", "-m", "a"], { cwd: dir, env: { ...process.env, CLAUDECODE: "1", HOME: home }, encoding: "utf8" });
    stage(dir, "src/a.ts");
    const none = commit();
    expect(none.status).not.toBe(0);
    expect(none.stderr).toContain("engine not found");
    expect(none.stderr).toContain("re-run /estack:setup");
    for (const [ver, body] of [["0.9.0", `process.stderr.write("old engine ran\\n"); process.exit(7);\n`], ["0.10.0", null]] as const) {
      const d = join(home, ".claude/plugins/cache/estack/estack", ver, "engine");
      mkdirSync(d, { recursive: true });
      if (body === null) copyFileSync(shim, join(d, "estack.mjs"));
      else writeFileSync(join(d, "estack.mjs"), body);
    }
    const r = commit();
    expect(r.stderr).not.toContain("old engine ran");
    expect(r.stderr).toContain("no open estack task");
    expect(r.status).not.toBe(0);
  });
});

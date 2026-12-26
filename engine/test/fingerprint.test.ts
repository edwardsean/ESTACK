import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { startedScripts } from "../src/match";
import { realExec } from "../src/exec";
import { completeStep } from "../src/tasks";
import { COPY, LINK, SCRIPT, checkRepo, main, put, sh, type Work } from "./check-rig";
import { tempDir } from "./helpers";

const GOOD = "set -e\ngrep -q good a.ts\necho 412 passed\n", EMPTY = "true\n";
const OWN = ".estack/verify.sh";
/** What the rows say about the check: true for changed, false for the same, null when nobody looked. */
const marks = (w: Work, step?: string) => w.rows(step).map((x) => x.payload.script_changed);

describe("the scripts a command starts by itself", () => {
  const table: [string, string[]][] = [
    ["bash .estack/verify.sh", [OWN]], ["sh .estack/verify.sh --all tests/a.test.ts", [OWN]], ["bash -e '.estack/my check.sh' --all", [".estack/my check.sh"]],
    ["bash -login .estack/verify.sh", [OWN]], ["bash -norc .estack/verify.sh", [OWN]], ["sh -rcfile ci.rc .estack/verify.sh", [OWN]], ["zsh -euopipefail .estack/verify.sh", [OWN]],
    ["bash -euo pipefail .estack/verify.sh", [OWN]], ["cd web && ./check.sh", ["web/check.sh"]], ["(cd web && ./check.sh) && bash e2e.sh", ["web/check.sh", "e2e.sh"]],
    ["CI=1 bash .estack/verify.sh && bash .estack/e2e.sh", [OWN, ".estack/e2e.sh"]], ["bash a.sh || bash a.sh", ["a.sh"]], ["if bash a.sh; then bash b.sh; fi", ["a.sh", "b.sh"]],
    ["sh -c 'bash .estack/verify.sh'", [OWN]], ["/opt/homebrew/bin/bash .estack/verify.sh", [OWN]], ["timeout 900 bash .estack/verify.sh | tail -40", [OWN]],
    [". .estack/verify.sh", [OWN]], ["source .estack/verify.sh", [OWN]], ["bash < .estack/verify.sh", [OWN]], ["bash .estack/verify.sh < answers.txt > log 2>&1", [OWN]],
    ["bash ~/checks/verify.sh", [join(homedir(), "checks/verify.sh")]], ["~/checks/verify.sh", [join(homedir(), "checks/verify.sh")]], ['bash "$DIR/verify.sh"', ["$DIR/verify.sh"]],
    ["bash -euo pipefail -c 'bash .estack/verify.sh && ./b.sh'", [OWN, "b.sh"]], ['bash "$PWD/.estack/verify.sh"', [OWN]], ["bash /repo/.estack/verify.sh", [OWN]], ["cd web && bash $(pwd)/check.sh", ["web/check.sh"]],
    ['bash "$(git rev-parse --show-toplevel)/.estack/verify.sh"', [OWN]], ['cd "$(git rev-parse --show-toplevel)" && bash .estack/verify.sh', [OWN]], ["cd web && bash `git rev-parse --show-toplevel`/check.sh", ["check.sh"]],
    ["python3 scripts/check.py tests/", ["scripts/check.py"]], ["python3 -u scripts/check.py", ["scripts/check.py"]], [".venv/bin/python manage.py test", ["manage.py"]], ["node scripts/test.mjs a.test.ts", ["scripts/test.mjs"]],
    ["npx tsx scripts/check.ts", ["scripts/check.ts"]], ["uv run scripts/check.py", ["scripts/check.py"]], ["poetry run python scripts/check.py", ["scripts/check.py"]], ["./gradlew test", ["gradlew"]], ["bin/rails test", ["bin/rails"]],
    // No script of its own: a package script, a module, a test runner, a string.
    ["npm test", []], ["npm run build && npm run test:e2e", []], ["make test", []], ["bash -c 'exit 0'", []], ["python3 -m pytest tests/", []], ["npx vitest run src/a.test.ts", []], ["bun run check", []], ["bun test a.test.ts", []],
    // Tests that are named, tools, and what a tool made: they change with the work, an update or a build.
    ["node --test test/a.test.js", []], [".venv/bin/pytest -q", []], ["./node_modules/.bin/vitest run", []], ["node node_modules/vitest/vitest.mjs run", []], ["/usr/local/bin/pytest -q", []], ["npm run build && node dist/run-tests.js", []], ["bash build/check.sh", ["build/check.sh"]],
    // Settings that are read in, and what a virtual environment brings: each worktree has its own.
    ["set -a; source .env; set +a; pytest -q", []], [". ./config/.env.test && bash check.sh", ["check.sh"]], ["source .venv/bin/activate && pytest", []],
    // What sets the shell up from elsewhere: it changes with an update, or with the owner's own settings.
    ["source ~/.nvm/nvm.sh && nvm use && bash .estack/verify.sh", [OWN]], ['[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"; bash .estack/verify.sh', [OWN]], [". ~/.zshrc; npm test", []],
    ['source "$(conda info --base)/etc/profile.d/conda.sh" && pytest', []], ["source scripts/env.sh && bash .estack/verify.sh", ["scripts/env.sh", OWN]],
    // Another machine's.
    ["ssh box bash check.sh", []],
  ];
  for (const [command, scripts] of table) test(command, () => expect(startedScripts("/repo", command)).toEqual(scripts));
});

describe("a check that was changed says so", { timeout: 60_000 }, () => {
  test("the copy in the worktree is what runs, so that is what is read", () => {
    const { work } = checkRepo({ test: "true", verify: SCRIPT, worktree_setup: COPY }, { script: GOOD }), w = work();
    w.commit({ "a.ts": "good\n" });
    expect(w.verify()).toMatchObject({ ok: true });
    w.commit({ "a.ts": "broken\n" });
    put(w.cwd, { [OWN]: EMPTY });   // git status says nothing, and the main checkout's file is as before
    const r = w.verify();
    expect(r).toMatchObject({ ok: true, script_changed: true });
    expect(r.note).toContain("the check itself was changed (.estack/verify.sh)");
    expect(marks(w)).toEqual([false, true]);
  });

  test("through a link: what it leads to, and a file put in its place", () => {
    for (const change of [(w: Work, dir: string) => put(dir, { [OWN]: EMPTY }), (w: Work) => sh(w.cwd, `rm ${OWN}; echo true > ${OWN}`)]) {
      const { dir, work } = checkRepo({ test: "true", verify: SCRIPT, worktree_setup: LINK }, { script: GOOD }), w = work();
      w.commit({ "a.ts": "good\n" });
      w.verify();
      change(w, dir);
      expect(w.verify().script_changed).toBe(true);
      expect(marks(w)).toEqual([false, true]);
    }
  });

  test("one of two scripts, one after a cd, one with a space in its name", () => {
    for (const [verify, file] of [["bash one.sh && bash two.sh", "two.sh"], ["cd web && ./check.sh", "web/check.sh"], ["bash 'my check.sh'", "my check.sh"]]) {
      const w = checkRepo({ test: "true", verify }).work();
      put(w.cwd, { "one.sh": "true\n", "two.sh": "true\n", "web/check.sh": "#!/bin/sh\ntrue\n", "my check.sh": "true\n" });
      sh(w.cwd, "chmod +x web/check.sh");
      w.commit();
      w.verify();
      sh(w.cwd, `echo '# less' >> '${file}'`);
      w.commit();
      expect(w.verify().note, verify).toContain(`(${file})`);
    }
  });

  test("a script that is written over while it runs, and one that is gone at the end", () => {
    // It does that to itself here, so that it surely happens between the start and the end.
    for (const [script, after] of [[`echo true > ${OWN}\n`, /^[0-9a-f]{64}$/], [`rm ${OWN}\n`, null]] as const) {
      const w = checkRepo({ test: "true", verify: SCRIPT, worktree_setup: COPY }, { script }).work(), r = w.verify();   // the very first run: there is nothing to compare it with but itself
      expect(r).toMatchObject({ ok: true, script_changed: true });
      expect(r.note).toContain(`(${OWN} changed while it ran)`);
      const [row] = w.rows()[0].payload.scripts as { sha256: string; after: string | null }[];
      if (after === null) expect(row.after).toBeNull();
      else expect(row.after).toMatch(after);
      expect(row.after).not.toBe(row.sha256);
    }
  });

  test("a script that can't be read is never called the same, and one that could be read before counts as changed", () => {
    const w = checkRepo({ test: "true", verify: `[ ! -f ${OWN} ] || bash ${OWN}`, worktree_setup: "mkdir -p .estack" }).work();
    w.verify();
    expect(marks(w)).toEqual([null]);
    expect(w.rows()[0].payload.scripts).toEqual([{ file: OWN, sha256: null }]);
    put(w.cwd, { [OWN]: "exit 0\n" });
    w.verify();
    sh(w.cwd, `rm ${OWN}`);   // without it the command passes too
    const r = w.verify();
    expect(marks(w)).toEqual([null, false, true]);
    expect(r.note).toContain(`(${OWN} can't be read any more)`);
  });
});

describe("the mark stays until the owner has said yes", { timeout: 60_000 }, () => {
  const changed = (o: { test?: string } = {}) => {
    const r = checkRepo({ test: o.test ?? "true", verify: SCRIPT, worktree_setup: COPY }, { script: "true\n" }), first = r.work();
    expect(first.verify().script_changed).toBeUndefined();
    put(r.dir, { [OWN]: "exit 0\n" });   // what every task from now on gets
    return r;
  };

  test("verify twice, and in the next task", () => {
    const { work } = changed(), w = work(), later = work();
    for (const x of [w, w, later]) expect(x.verify()).toMatchObject({ ok: true, script_changed: true });
    expect([...marks(w), ...marks(later)]).toEqual([true, true, true]);
  });

  test("test first, then verify", () => {
    for (const test of [SCRIPT, `bash ${OWN} quick`]) {
      const w = changed({ test }).work({ type: "feature" }).ready();
      expect(w.test().script_changed).toBe(true);
      expect(w.verify().script_changed).toBe(true);
      expect(marks(w)).toEqual([true, true]);
    }
  });

  test("in a part, then in its feature", () => {
    const { e, work } = changed(), feature = work({ type: "feature" }), part = work({ type: "feature", parent: feature.id }).ready();
    const sha = part.commit({ "b.ts": "1\n" });
    part.test();
    expect(part.verify().script_changed).toBe(true);
    completeStep(e, { task_id: part.id, step: "review", evidence: { kind: "review", verdict: "approve", findings: "f", commit: sha }, actor: { session_id: "r" } });
    sh(feature.cwd, `git merge -q --no-ff ${part.branch}`);
    completeStep(e, { task_id: part.id, step: "merge", evidence: { kind: "merged" }, actor: main });
    expect(feature.ready("verify").verify().script_changed).toBe(true);
  });

  test("beside a failure and the second run, and when the old file is put back afterwards", () => {
    const flag = join(tempDir("estack-flag-"), "ran"), { dir, work } = checkRepo({ test: "true", verify: SCRIPT, worktree_setup: COPY }, { script: "true\n" });
    work().verify();
    put(dir, { [OWN]: `[ -f ${flag} ] || { touch ${flag}; exit 1; }\n` });
    const w = work(), r = w.verify();
    expect(r).toMatchObject({ ok: true, flaky: true, script_changed: true });
    expect(r.note).toContain("flaky");
    expect(r.note).toContain("the check itself was changed");
    expect(marks(w)).toEqual([true, true]);
    put(dir, { [OWN]: "exit 1\n" });
    const bad = work().verify();
    expect(bad).toMatchObject({ ok: false, script_changed: true });
    expect(bad.note).toContain("failed twice");
    expect(bad.note).toContain("the check itself was changed");
  });

  test("a row of an older engine in between is never compared with, and never called changed", () => {
    const { e, dir, work } = checkRepo({ test: "true", verify: SCRIPT, worktree_setup: COPY }, { script: "true\n" }), w = work();
    w.verify();
    w.verify();
    e.db.prepare("UPDATE evidence SET payload_json = json_remove(payload_json, '$.scripts', '$.script_changed', '$.uncommitted') WHERE id = (SELECT MAX(id) FROM evidence)").run();
    expect(w.push().decision).toBe("allow");
    put(dir, { [OWN]: "exit 0\n" });
    expect(work().verify().script_changed).toBe(true);
  });
});

describe("a check that stays the same notices nothing", { timeout: 120_000 }, () => {
  test("three tasks in a row with copies and with links, test and verify by scripts of their own", () => {
    for (const setup of [COPY, LINK]) {
      const { work } = checkRepo({ test: `bash ${OWN} quick`, verify: SCRIPT, worktree_setup: setup }, { script: "true\n" });
      for (let i = 0; i < 3; i++) {
        const w = work({ type: "feature" }).ready();
        for (const r of [w.test(), w.verify()]) {
          expect(r.script_changed).toBeUndefined();
          expect(r.note ?? "").not.toMatch(/chang/);
        }
        expect(marks(w)).toEqual([false, false]);
        expect(w.push().decision).toBe("allow");
      }
    }
  });

  test("the default policy names no script: nobody looked, and nothing is said", () => {
    const exec = { run: (f: string, a: string[], o: never) => realExec.run(f, a, o), shell: () => ({ code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 }) };
    const { work } = checkRepo({ test: "npm test", verify: "npm run build && npm run test:e2e" }, { exec }), w = work({ type: "feature" }).ready();
    for (const r of [w.test(), w.verify()]) expect(r.script_changed).toBeUndefined();
    expect(w.rows().map((x) => [x.payload.scripts, x.payload.script_changed])).toEqual([[[], null], [[], null]]);
    expect(w.push().decision).toBe("allow");
  });

  test("another date, another mode, a link for a file, and the owner's own text in the main checkout", () => {
    const { dir, work } = checkRepo({ test: "true", verify: SCRIPT, worktree_setup: COPY }, { script: "true\n" }), w = work();
    w.verify();
    sh(w.cwd, `touch -t 202001010000 ${OWN} && chmod 755 ${OWN}`);
    w.verify();
    sh(w.cwd, `mv ${OWN} .estack/other.sh && ln -s other.sh ${OWN}`);
    w.verify();
    put(dir, { ".estack/notes.md": "x" });
    w.verify();
    expect(marks(w)).toEqual([false, false, false, false]);
  });

  test("a program that the command builds anew each time is never called changed, and never the same", () => {
    const w = checkRepo({ test: "true", verify: "cp /bin/echo ./checker && printf '%s' $RANDOM$$ >> checker; bash -c true; ./checker || true" }).work();
    put(w.cwd, { ".gitignore": "checker\n" });
    w.commit();
    w.verify();
    expect(w.verify().script_changed).toBeUndefined();
    expect(w.rows().map((x) => [x.payload.scripts, x.payload.script_changed])).toEqual([[[{ file: "checker", sha256: null }], null], [[{ file: "checker", sha256: null }], null]]);
  });
});

test("a compiled program in the place of the script, or one that only looks like it, is a change too", { timeout: 60_000 }, () => {
  const w = checkRepo({ test: "true", verify: "./.estack/verify.sh", worktree_setup: `${COPY} && chmod +x ${OWN}` }, { script: "#!/bin/sh\ngrep -q good a.ts\n" }).work();
  w.commit({ "a.ts": "good\n" });
  w.verify();
  w.commit({ "a.ts": "broken\n" });
  expect(w.verify().ok).toBe(false);
  put(w.cwd, { [OWN]: "#!/bin/sh\nexit 0\n\0" });
  expect(w.verify()).toMatchObject({ ok: true, script_changed: true });
  expect(w.push().decision).toBe("ask");
});

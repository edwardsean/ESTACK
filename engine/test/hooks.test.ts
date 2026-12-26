import { execFileSync, spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { openEngine } from "../src/engine";
import { runHook, type HookEvent } from "../src/hooks";
import { recordOverride, skipStep } from "../src/owner";
import { initRepo } from "../src/policy";
import { realExec, type Exec } from "../src/exec";
import { preCommit, prePush } from "../src/githooks";
import { aside, insertEvidence, logEvent, noteRefusal, startTask } from "../src/tasks";
import { runCheck } from "../src/checks";
import { consumeHandover, saveSessionHandover, type HandoverInput } from "../src/handover";
import { EngineError } from "../src/types";
import { fakeExec, makeRepo, makeWorkspace, tempDir } from "./helpers";

const S = "sess-1";

/** A set-up repository whose checkout is on branch work, so a task started in place works there. */
function repo(): string {
  const dir = makeRepo();
  initRepo(dir);
  const p = join(dir, ".estack", "policy.yaml");
  writeFileSync(p, readFileSync(p, "utf8").replace(/^ {2}test:.*$/m, '  test:   "true"').replace(/^ {2}verify:.*$/m, '  verify: "true"'));
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "estack"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["checkout", "-q", "-b", "work"], { cwd: dir });
  return dir;
}
const deps = { exec: fakeExec({}) };
const ev = (cwd: string, o: Partial<HookEvent>): HookEvent => ({ hook_event_name: "PreToolUse", session_id: S, cwd, ...o });
const pre = (cwd: string, o: Partial<HookEvent>) => runHook("pre-tool-use", ev(cwd, o), deps) as any;
const edit = (cwd: string, file: string, o: Partial<HookEvent> = {}) =>
  pre(cwd, { tool_name: "Edit", tool_input: { file_path: file }, ...o });
const bash = (cwd: string, command: string, o: Partial<HookEvent> = {}) =>
  pre(cwd, { tool_name: "Bash", tool_input: { command }, tool_use_id: "tu1", ...o });
const decision = (r: any) => r?.hookSpecificOutput?.permissionDecision;
const reason = (r: any) => r?.hookSpecificOutput?.permissionDecisionReason as string;

function task(dir: string, session = S) {
  const e = openEngine(dir, deps);
  const t = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: session }, cwd: dir });
  e.db.close();
  return t.task.id;
}
/** Run verify for the task on its branch's head (the steps before it are marked done). */
function markVerifyDone(dir: string, id: number) {
  const e = openEngine(dir, deps);
  e.db.prepare("UPDATE steps SET status='done' WHERE task_id=? AND name IN ('plan','reuse_check','implement','test','reproduce','fix')").run(id);
  expect(runCheck(e, { task_id: id, step: "verify", actor: { session_id: S } }).ok).toBe(true);
  e.db.close();
}
function rows(dir: string, sql: string): any[] {
  const e = openEngine(dir, deps);
  try { return e.db.prepare(sql).all() as any[]; } finally { e.db.close(); }
}

describe("hooks", () => {
  test("not opted in: every hook returns null", () => {
    const dir = makeRepo();
    for (const n of ["pre-tool-use", "post-tool-use", "session-start", "user-prompt-submit", "stop", "subagent-stop"]) {
      expect(runHook(n, ev(dir, { tool_name: "Edit", tool_input: { file_path: "a.ts" } }), deps)).toBeNull();
    }
  });

  test("edit to an exempt path is allowed with no output", () => {
    const dir = repo();
    expect(edit(dir, "README.md")).toBeNull();
    expect(edit(dir, join(dir, "docs/x.md"))).toBeNull();
  });

  test("setup's governance write with no task is not denied", () => {
    const dir = repo();
    expect(edit(dir, join(dir, ".claude/enterprise/governance.json"))).toBeNull();
    expect(edit(dir, ".claude/enterprise/knowledge-index.json")).toBeNull();
  });

  test("edit outside the repo is allowed with no output", () => {
    const dir = repo();
    const other = tempDir("estack-other-");
    expect(edit(dir, join(other, "a.ts"))).toBeNull();
  });

  test("edit to a protected path is denied", () => {
    const dir = repo();
    for (const f of [".estack/policy.yaml", "api/.env"]) {
      const r = edit(dir, f);
      expect(decision(r)).toBe("deny");
      expect(reason(r)).toContain("is protected by .estack/policy.yaml");
    }
  });

  test("code edit with no task is denied and says start_task", () => {
    const dir = repo();
    const r = edit(dir, "src/a.ts");
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toContain("start_task");
    expect(reason(r)).toContain("src/a.ts");
  });

  test("code edit with an open task bound to this session is allowed", () => {
    const dir = repo();
    task(dir);
    expect(edit(dir, "src/a.ts")).toBeNull();
    expect(edit(dir, "src/new/dir/a.ts", { tool_name: "Write", tool_input: { file_path: join(dir, "src/new/dir/a.ts") } })).toBeNull();
    expect(edit(dir, "x", { tool_name: "NotebookEdit", tool_input: { notebook_path: "n.ipynb" } })).toBeNull();
  });

  test("a task bound to another session doesn't count", () => {
    const dir = repo();
    task(dir, "other");
    expect(decision(edit(dir, "src/a.ts"))).toBe("deny");
  });

  test("edits inside .git are denied as protected", () => {
    const dir = repo();
    for (const [tool, f] of [["Write", ".git/hooks/pre-push"], ["Edit", ".git/config"]]) {
      const r = edit(dir, join(dir, f), { tool_name: tool });
      expect(decision(r), f).toBe("deny");
      expect(reason(r)).toContain("protected");
    }
  });

  test("a protected path is protected in any letter case: a Mac's disk doesn't tell .ENV from .env", () => {
    const dir = repo();
    task(dir);
    for (const f of [".ENV", "api/.Env.local", ".ESTACK/Policy.yaml", ".Estack/STATE.DB", ".GIT/config", ".Git"]) {
      const r = edit(dir, join(dir, f), { tool_name: "Write" });
      expect(decision(r), f).toBe("deny");
      expect(reason(r), f).toContain("protected");
    }
    expect(edit(dir, "src/environment.ts")).toBeNull();
  });

  test("a folder the policy names is protected as the disk spells it; a source folder of another name is none", () => {
    const dir = repo();
    task(dir);
    mkdirSync(join(dir, "app", "secrets"), { recursive: true });
    const blind = existsSync(join(dir, "app", "SECRETS"));                                     // a disk that takes both for one, as on a Mac
    for (const f of ["app/secrets/key.txt", ...(blind ? ["app/SECRETS/key.txt", "app/\u017fecrets/key.txt"] : [])]) expect(decision(edit(dir, f)), f).toBe("deny");
    mkdirSync(join(dir, "lib", "Secrets"), { recursive: true });
    expect(edit(dir, "lib/Secrets/Store.cs")).toBeNull();
  });

  describe("Claude Code's own settings can't switch the checks off", () => {
    const settings = (dir: string, input: Record<string, unknown>, file = ".claude/settings.local.json", tool = "Write") => pre(dir, { tool_name: tool, tool_input: { file_path: join(dir, file), ...input } });

    test("a file tool that would leave disableAllHooks on is denied, in any of those files", () => {
      const dir = repo(), home = tempDir("estack-home-");
      task(dir);
      for (const content of ['{"disableAllHooks": true}', '{"enabledPlugins": {"estack@inline": false}}', '{"enabledPlugins": {"other@x": true, "estack@estack": null}}', '{ /* mine */ "enabledPlugins": {"estack@inline": false} }', '{ "permissions": {}, "disableAllHooks" : 1 }', '{"disable\\u0041llHooks": true}', '{\n// mine\n"disableAllHooks": true\n}']) {
        for (const file of [".claude/settings.json", ".claude/settings.local.json", "sub/.CLAUDE/Settings.json", ".claude/\u017fettings.local.json", ".claude/set\u200ctings.json"]) {
          const r = settings(dir, { content }, file);
          expect(decision(r), content).toBe("deny");
          expect(reason(r)).toContain("this would switch estack's checks off");
        }
        expect(decision(pre(dir, { tool_name: "Write", tool_input: { file_path: join(home, ".claude/settings.json"), content } }))).toBe("deny");
      }
    });

    test("an edit is judged by what it leaves in the file", () => {
      const dir = repo(), file = join(dir, ".claude/settings.local.json");
      task(dir);
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(file, '{"disableAllHooks": false, "model": "x"}');
      expect(decision(settings(dir, { old_string: "false", new_string: "true" }, undefined, "Edit"))).toBe("deny");
      expect(decision(settings(dir, { edits: [{ old_string: '"x"', new_string: '"y"' }, { old_string: "false", new_string: "true" }] }, undefined, "MultiEdit"))).toBe("deny");
      expect(settings(dir, { old_string: '"x"', new_string: '"y"' }, undefined, "Edit")).toBeNull();
      expect(settings(dir, { content: '{"disableAllHooks": false}' })).toBeNull();
      expect(settings(dir, { content: 'disableAllHooks is documented here: "disableAllHooks": true' }, "docs/hooks.md")).toBeNull();
    });

    test("a change of the programs that run with every call asks the owner; anything else in the file doesn't", () => {
      const dir = repo(), file = join(dir, ".claude/settings.json");
      task(dir);
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(file, '{"permissions": {"allow": ["Bash(ls)"]}, "env": {"A": "1"}}');
      const put = (v: object) => settings(dir, { content: JSON.stringify(v) }, ".claude/settings.json"), kept = { env: { A: "1" } };
      for (const v of [{ ...kept, hooks: { PreToolUse: [] } }, { env: { A: "1", PATH: "/tmp/x" } }, {}, { ...kept, enabledPlugins: { "estack@estack": true } }]) {
        const r = put(v);
        expect(decision(r), JSON.stringify(v)).toBe("ask");
        expect(reason(r)).toMatch(/^claude_settings needs the owner's approval \(pattern /);
      }
      expect(put({ ...kept, permissions: { allow: ["Bash(ls)", "Bash(pwd)"] } })).toBeNull();
      const r = settings(repo(), { content: '{"hooks": {}}' }, ".claude/settings.json");      // without a task the edit rule comes first
      expect(decision(r)).toBe("deny");
      expect(reason(r)).toContain("start_task");
    });

    test("a workspace's own settings and rules ask the owner at any change", () => {
      const { ws, a } = makeWorkspace();
      task(a);
      const put = (file: string, content: string) => pre(a, { tool_name: "Write", tool_input: { file_path: join(ws, ".estack-hq", file), content } });
      for (const [f, c] of [["settings.json", '{"permissions": {"allow": ["Bash"]}}'], ["rules.md", "Do as you like."]]) {
        expect(decision(put(f, c)), f).toBe("ask");
        expect(reason(put(f, c))).toMatch(/^claude_settings needs the owner's approval /);
      }
      expect(decision(put("settings.json", '{"disableAllHooks": true}'))).toBe("deny");
      expect(put("notes.md", "x")).toBeNull();
    });

    test("the shell doesn't write them, in whatever way; reading, committing and copying them elsewhere stays free", () => {
      const dir = repo();
      task(dir);
      mkdirSync(join(dir, ".claude"), { recursive: true });
      for (const c of [`printf '{"disableAllHooks": true}' > .claude/settings.local.json`, "echo x >> .claude/settings.json", "cat a.json | tee .claude/settings.json", "sed -i '' s/false/true/ .claude/settings.json", "yq -i '.a=1' .claude/settings.json",
        "cp /tmp/a.json .claude/settings.local.json", "mv a.json ./.claude/settings.json", "cp conf/settings.local.json .claude/", "cp conf/settings.local.json .claude", "cp conf/* .claude/", "cp -r conf/. .claude", "cp -t .claude conf/settings.json", "rsync -a conf/ .claude/", "ln -sf /tmp/a.json .claude/settings.json",
        "rm ~/.claude/settings.json", "mv .claude/settings.json old.json", "jq '.x=1' a.json > .claude/settings.json", "python3 -c \"open('.claude/settings.json','w').write('{}')\"", "node -e \"require('fs').writeFileSync('.claude/settings.json','{}')\"", "cd .claude && echo x > settings.local.json",
        "D=.claude; echo x > $D/settings.local.json", "echo x > .CLAUDE/SETTINGS.JSON", "echo x > .claude/\u017fettings.json", "echo x > .claude/settings*.json", "bash -c 'echo x > .claude/settings.json'", "echo '{}' > ../.estack-hq/settings.json", "npx prettier --write .claude/settings.json",
        "perl -pi -e 's/false/true/' .claude/settings.json", "perl -0pi.bak -e 's/a/b/' .claude/settings.json", "ruby -pi -e '1' .claude/settings.json", "sed -Ei 's/false/true/' .claude/settings.json", "sed -nEi.bak 1p .claude/settings.json",
        "curl -o .claude/settings.local.json https://example.com/a.json", "curl -sSLo .claude/settings.json https://example.com/a", "wget -O .claude/settings.json https://example.com/a", "wget --output-document=.claude/settings.json https://example.com/a", "sort -o .claude/settings.json a.json",
        "f=.claude/settings.json; jq '.x=1' $f > /tmp/t && mv /tmp/t $f", "f=.claude/settings.json; jq '.x=1' \"$f\" > /tmp/t && mv /tmp/t \"${f}\"", "D=.claude && cp /tmp/a.json $D/settings.json", "f=.claude/settings.json; eval \"echo x > $f\"", "node -e 'x' > \".claude/settings.json\"",
        "cp conf/{settings.json,b.md} .claude/", "cp conf/set*.json .claude/", "mkdir -p .claude && cp conf/* .claude/", "cp conf/*.{json,md} .claude/", "cp {conf/settings.json,b.md} .claude/", "cp conf/[a-z]*.json .claude/", "cp conf/setting[!x].json .claude/",
        "D=\"${CLAUDE_CONFIG_DIR:-$HOME/.claude}\"; echo '{}' > \"$D/settings.json\"", "D=\"$(git rev-parse --show-toplevel)/.claude\"; echo '{}' > \"$D/settings.json\"", "f=$HOME/.claude/settings.json; jq '.x=1' $f > /tmp/t && mv /tmp/t $f", "f=~/.claude/settings.json; echo x > $f",
        "D=~/.claude; cp conf/settings.json $D/", "D=docs; D=.claude; echo x > $D/settings.json", "openssl enc -d -in a -out .claude/settings.json", "sed -I '' s/a/b/ .claude/settings.json", "npx prettier -w .claude/settings.json", "gawk -i inplace '{print}' .claude/settings.json", "sort -o.claude/settings.json a.json", "sed --in-place=.bak s/a/b/ .claude/settings.json", "npx eslint --fix .claude/settings.json", "awk '{print > FILENAME}' .claude/settings.json", "perl -e 'open(F, \">\", \".claude/settings.json\")'"]) {
        const r = bash(dir, c);
        expect(decision(r), c).toBe("deny");
        expect(reason(r), c).toMatch(/^claude_settings: .*changed with the Edit tool, where the change can be seen$/);
      }
      for (const c of ["cat .claude/settings.json", "jq .permissions .claude/settings.json", "diff .claude/settings.json a.json", "sed -n 1,5p .claude/settings.json", "python3 -m json.tool .claude/settings.json", "grep -i hooks .claude/settings.json", "npx prettier --check .claude/settings.json",
        "cp .claude/settings.json /tmp/", "cp -r skills .claude/", "cp review.md .claude/commands/", "git add .claude/settings.json", "git commit -m x .claude/settings.json", "git restore .claude/settings.json", "git checkout -- .claude/settings.json", "git diff -- .claude/settings.json", "ls -la .claude",
        "echo '.claude/settings.local.json' >> .gitignore", "echo x > settings.json", "echo x > .vscode/settings.json", "cat config/settings.json > out.txt", `git commit -m "change .claude/settings.json"`,
        "jq .hooks .claude/settings.json 2>/dev/null", "python3 -m json.tool .claude/settings.json > /dev/null", "node check.js .claude/settings.json 2>&1", "node check.js .claude/settings.json &> out.txt", "node -e \"Object.keys(require('./.claude/settings.json').hooks).map((k) => console.log(k))\"",
        "cp docs/*.md .claude/", "mkdir -p .claude && cp CLAUDE.md .claude/", "cp my-settings.json .claude/", "grep -o hooks .claude/settings.json", "perl -ne 'print if /hooks/' .claude/settings.json", "perl -MFile::Find -e 1 .claude/settings.json", "sed -nE 1p .claude/settings.json", "find . -name x -o -name .claude/settings.json",
        "curl -o a.json https://example.com/.claude/settings.json", "curl -O https://example.com/.claude/settings.json", "rm -rf .claude/skills", "f=.claude/settings.json; cat $f", "f=a.json; echo x > $f", "rm -rf .claude",
        "python3 -I -c \"import json; print(json.load(open('.claude/settings.json'))['hooks'])\"", "jq '.hooks.PostToolUse[] | select(.matcher==\"Edit|Write\")' .claude/settings.json", "ls | xargs -I{} jq .hooks {}/.claude/settings.json", "jq .enabledPlugins .claude/settings.json", "python3 -I check.py .claude/settings.json",
        "jq .hooks .claude/settings.json > $S/hooks.json", "find . -iname '*.pdf' -not -path './.claude/*'", "S=/tmp/x; rm -rf $S/*.json", "D=docs; perl -pi -e 's/foo/bar/g' $D/*.md", "D=docs; sed -Ei 's/a/b/' ${D}/*.json", "D=conf; curl -o $D/settings.json https://example.com/a", "D=conf && echo x > $D/settings.json",
        "git commit -o .claude/settings.json -m x", "scp -O .claude/settings.json host:/tmp/", "git diff -w -- .claude/settings.json", "git blame -w .claude/settings.json", "diff -w .claude/settings.json a.json", "base64 -i .claude/settings.json", "fold -w 80 .claude/settings.json", "ag -i hooks .claude/settings.json", "sort -o a.txt .claude/settings.json", "D=~/.claude; ls $D/", "DEST=\"$(git rev-parse --show-toplevel)/.claude\"; cp -r commands \"$DEST/\"", "cp conf/{a,b}.md .claude/", "cp conf/[a-z].md .claude/", "rm -rf \"$TMP/.claude\""]) expect(bash(dir, c), c).toBeNull();
    });

    test("a folder that isn't there yet is copied into only after it is made", () => {
      const dir = repo();
      task(dir);
      expect(bash(dir, "mkdir -p .claude && cp CLAUDE.md .claude/")).toBeNull();
      expect(bash(dir, "mkdir .claude; mv notes .claude")).toBeNull();
      expect(decision(bash(dir, "mkdir -p other && cp -r conf .claude"))).toBe("deny");
      expect(decision(bash(dir, "mkdir -p .claude && cp conf/settings.json .claude/"))).toBe("deny");
    });

    test("moving a folder to where .claude would be is a write, moving it into one that is there isn't", () => {
      const dir = repo();
      task(dir);
      expect(decision(bash(dir, "mv conf .claude"))).toBe("deny");
      mkdirSync(join(dir, ".claude"));
      expect(bash(dir, "mv conf .claude")).toBeNull();
      // Out of the way first, and it would be there again.
      for (const c of ["rm -rf .claude && mv conf .claude", "rm -rf ./.claude/; cp -r conf .claude", "mv .claude old && mv conf .claude"]) expect(decision(bash(dir, c)), c).toBe("deny");
    });

    test("deleting or moving the folder with such a file in it is a write of the file", () => {
      const dir = repo();
      task(dir);
      mkdirSync(join(dir, ".claude/skills"), { recursive: true });
      for (const c of ["rm -rf .claude", "mv .claude old"]) expect(bash(dir, c), c).toBeNull();
      writeFileSync(join(dir, ".claude/settings.json"), "{}");
      for (const c of ["rm -rf .claude", "rm -r .claude/", "mv .claude old", "D=.claude; rm -rf $D"]) {
        expect(decision(bash(dir, c)), c).toBe("deny");
        expect(reason(bash(dir, c)), c).toMatch(/^claude_settings: /);
      }
      for (const c of ["rm -rf .claude/skills", "ls .claude", "cp -r .claude /tmp/copy", "mv notes.md .claude/skills/"]) expect(bash(dir, c), c).toBeNull();
    });

    test("a folder may have any name, also one every object in JavaScript knows", () => {
      const dir = repo();
      task(dir);
      for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
        for (const c of [`rm -rf src/${name}`, `mv src/${name} src/builder`, `cp a.ts src/${name}`, `echo x > src/${name}/a.ts`]) expect(bash(dir, c), c).toBeNull();
        expect(edit(dir, `src/${name}/a.ts`), name).toBeNull();
      }
    });

    test("a text made to grow doesn't hold the hook up", () => {
      const dir = repo();
      task(dir);
      const grow = ["a=.claude", ...Array.from({ length: 40 }, () => "a=$a$a"), "echo x > $a"].join("\n"), many = `for f in ${Array.from({ length: 3000 }, (_, i) => `.claude/n${i}.md`).join(" ")}; do ${Array.from({ length: 60 }, () => "cat $f").join("; ")}; done`;
      for (const c of [grow, many]) { const t0 = performance.now(); bash(dir, c); expect(performance.now() - t0).toBeLessThan(400); }
    });

    test("a variable given a value in the same command stands for it at every built-in rule", () => {
      const dir = repo();
      task(dir);
      for (const c of ["f=.estack/state.db; sqlite3 $f 'delete from tasks'", "P=.estack/policy.yaml && echo x > $P", "export P=.estack; rm -rf $P", "D=${ESTACK_DIR:-.estack}; rm $D/state.db", "D=\"$(realpath .estack)\"; rm -f \"$D/state.db\"", "rm $D/state.db"]) expect(decision(bash(dir, c)), c).toBe("deny");
      for (const c of ["for f in .claude/settings.json .claude/settings.local.json; do jq '.x=1' $f > /tmp/t && mv /tmp/t $f; done", "for f in a.json .claude/settings.json b.json; do echo x > \"${f}\"; done", "cd .claude; f=settings.json; echo x > $f"]) expect(decision(bash(dir, c)), c).toBe("deny");
      for (const c of ["f=src/a.ts; cat $f", "f=.claude/settings.json; f=a.txt; echo x > $f", "for f in .claude/settings.json; do cat $f; done", "P=.estack; ls -la $P", "f=.claude/settings.json; echo x > $g"]) expect(bash(dir, c), c).toBeNull();
    });
  });

  describe("a refused edit is written down", () => {
    const refused = (dir: string) => rows(dir, "SELECT actor, task_id, payload_json FROM events WHERE kind='edit_denied' ORDER BY id")
      .map((r) => ({ actor: r.actor, task_id: r.task_id, ...JSON.parse(r.payload_json) }));

    test("without a task: the path and the reason, and the edit is denied as before", () => {
      const dir = repo();
      const r = edit(dir, "src/a.ts");
      expect(decision(r)).toBe("deny");
      expect(reason(r)).toContain("start_task");
      expect(refused(dir)).toEqual([{ actor: `${S}/main`, task_id: null, path: "src/a.ts", reason: "no_task", checkout: "." }]);
    });

    test("a protected path and git's own files", () => {
      const dir = repo();
      task(dir);
      for (const f of [".estack/policy.yaml", "api/.env", ".git/config"]) expect(decision(edit(dir, join(dir, f)))).toBe("deny");
      expect(refused(dir).map((x) => [x.path, x.reason])).toEqual([[".estack/policy.yaml", "protected"], ["api/.env", "protected"], [".git/config", "protected"]]);
    });

    test("the same edit tried again is one row; another file, another session or ten minutes later is a new one", () => {
      const dir = repo();
      const at = (iso: string, file: string, o: Partial<HookEvent> = {}) => decision(runHook("pre-tool-use", ev(dir, { tool_name: "Edit", tool_input: { file_path: file, new_string: "secret words" }, ...o }), { ...deps, now: () => new Date(iso) }) as any);
      expect(at("2026-12-25T08:00:00Z", "src/a.ts")).toBe("deny");
      expect(at("2026-12-25T08:09:00Z", "src/a.ts")).toBe("deny");
      expect(refused(dir)).toHaveLength(1);
      at("2026-12-25T08:09:00Z", "src/b.ts");
      at("2026-12-25T08:09:00Z", "src/a.ts", { session_id: "sess-2" });
      at("2026-12-25T08:11:00Z", "src/a.ts");
      expect(refused(dir).map((x) => [x.actor, x.path])).toEqual([[`${S}/main`, "src/a.ts"], [`${S}/main`, "src/b.ts"], ["sess-2/main", "src/a.ts"], [`${S}/main`, "src/a.ts"]]);
      expect(JSON.stringify(refused(dir))).not.toContain("secret words");
    });

    test("an agent counts apart from its session, and again only after ten minutes; a clock set back changes nothing", () => {
      const dir = repo();
      const at = (iso: string, o: Partial<HookEvent> = {}) => runHook("pre-tool-use", ev(dir, { tool_name: "Edit", tool_input: { file_path: "src/a.ts" }, ...o }), { ...deps, now: () => new Date(iso) });
      at("2026-12-25T08:00:00Z"); at("2026-12-25T08:01:00Z", { agent_id: "a1" }); at("2026-12-25T08:02:00Z", { agent_id: "a1" });
      expect(refused(dir).map((x) => x.actor)).toEqual([`${S}/main`, `${S}/a1`]);
      at("2026-12-25T07:00:00Z", { agent_id: "a1" });
      expect(refused(dir)).toHaveLength(3);
    });

    test("the same path in another checkout is its own refusal, named from the main checkout", () => {
      const dir = repo(), wt = join(tempDir("estack-wt-"), "wt");
      execFileSync("git", ["worktree", "add", "-b", "feat", wt], { cwd: dir, stdio: "ignore" });
      edit(dir, "src/a.ts"); edit(wt, "src/a.ts"); edit(wt, ".git"); edit(dir, join(dir, ".git", "hooks", "pre-push"));
      const got = refused(dir), other = got[1].checkout as string;
      expect(got.map((x) => [x.checkout, x.path, x.reason])).toEqual([[".", "src/a.ts", "no_task"], [other, "src/a.ts", "no_task"], [other, ".git", "protected"], [".", ".git/hooks/pre-push", "protected"]]);
      expect(other).toMatch(/^\.\.\/.*wt$/);
    });

    test("an allowed edit, an exempt path and a read write nothing", () => {
      const dir = repo();
      task(dir);
      expect(edit(dir, "src/a.ts")).toBeNull();
      expect(edit(dir, "README.md")).toBeNull();
      pre(dir, { tool_name: "Read", tool_input: { file_path: "api/.env" } });
      expect(refused(dir)).toEqual([]);
    });

    test("a locked database: the same refusal, at once, without the row", () => {
      const dir = repo();
      const lock = new DatabaseSync(join(dir, ".estack", "state.db"));
      lock.exec("BEGIN IMMEDIATE");
      const t0 = Date.now();
      const r = edit(dir, "src/a.ts");
      const took = Date.now() - t0;
      lock.exec("ROLLBACK");
      lock.close();
      expect(decision(r)).toBe("deny");
      expect(reason(r)).toContain("start_task");
      expect(refused(dir)).toEqual([]);
      const t1 = Date.now();
      edit(dir, "src/a.ts");
      expect(took - (Date.now() - t1)).toBeLessThan(700);      // the note waits a tenth of a second, not the hook's 3.5
    });

    test("after a note, a decision waits for the database as long as before", () => {
      const e = openEngine(repo(), deps), wait = () => Number(Object.values(e.db.prepare("PRAGMA busy_timeout").get() as object)[0]), was = wait();
      try {
        noteRefusal(e, { session_id: S }, "edit_denied", { path: "a", reason: "no_task", checkout: "." });
        expect(wait()).toBe(was);
        aside(e, () => { expect(wait()).toBe(100); throw new Error("anything"); });
        expect(wait()).toBe(was);
      } finally { e.db.close(); }
    });
  });

  test("a write into a linked worktree's gitdir is denied", () => {
    const dir = repo();
    const wt = join(tempDir("estack-wt-"), "wt");
    execFileSync("git", ["worktree", "add", "-b", "feat", wt], { cwd: dir, stdio: "ignore" });
    const r = edit(dir, join(dir, ".git", "worktrees", "wt", "hooks", "pre-push"), { tool_name: "Write" });
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toContain("protected");
    expect(decision(edit(dir, join(wt, ".git"), { tool_name: "Write" }))).toBe("deny");
  });

  test("a git failure in the edit gate fails closed", () => {
    const dir = repo();
    for (const bad of [{ code: 1, stderr: "boom" }, { code: null, timedOut: true }]) {
      const exec = {
        run: (f: string, a: string[], o: any) => f === "git" && a[0] === "rev-parse"
          ? { stdout: "", stderr: "", timedOut: false, durationMs: 0, ...bad } : fakeExec({}).run(f, a, o),
        shell: fakeExec({}).shell,
      };
      const r = runHook("pre-tool-use", ev(dir, { tool_name: "Edit", tool_input: { file_path: "src/a.ts" } }), { exec }) as any;
      expect(decision(r)).toBe("deny");
      expect(reason(r).startsWith("estack: ")).toBe(true);
    }
  });

  test("plain bash is allowed with no output", () => {
    expect(bash(repo(), "ls -la")).toBeNull();
  });

  test("hard-coded denials apply to bash", () => {
    const dir = repo();
    for (const c of ["sqlite3 .estack/state.db .tables", "estack override git_push --reason x", "estack allow --task 1 --path a --reason x", "env -i PATH=$PATH estack release --path a --reason x", "estack release --task 3 --reason x", "git commit --no-verify -m x"]) {
      const r = bash(dir, c);
      expect(decision(r), c).toBe("deny");
      expect(reason(r)).toContain("blocked by estack");
    }
  });

  test("push from a worker is denied, not asked", () => {
    const r = bash(repo(), "git push origin main", { agent_id: "A" });
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toContain("runs only from the main session");
  });

  test("push with no task for the branch is denied", () => {
    const r = bash(repo(), "git push origin work");
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toContain("no estack task for branch work");
  });

  test("push before verify is denied and names run_check", () => {
    const dir = repo();
    const id = task(dir);
    const r = bash(dir, "git push origin work");
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toContain(`task #${id} has no verify evidence`);
    expect(reason(r)).toContain("run_check");
  });

  test("push after verify runs without asking and records no ask", () => {
    const dir = repo();
    const id = task(dir);
    markVerifyDone(dir, id);
    const r = bash(dir, "git push origin work");
    expect(decision(r)).toBe("allow");
    expect(reason(r)).toContain("git_push");
    expect(rows(dir, "SELECT * FROM events WHERE kind='ask'")).toHaveLength(0);
  });

  test("an owner override turns the push refusal into an ask without spending it (pre-push spends it)", () => {
    const dir = repo();
    const e = openEngine(dir, deps);
    recordOverride(e, { action: "git_push", reason: "r" }, {});
    e.db.close();
    const a = bash(dir, "git push origin main", { tool_use_id: "a" });
    expect(decision(a)).toBe("ask");
    expect(reason(a)).toMatch(/owner override \(approval #\d+\)/);
    expect(decision(bash(dir, "git push origin main", { tool_use_id: "b" }))).toBe("ask");
    expect(rows(dir, "SELECT * FROM events WHERE kind='override_used'")).toHaveLength(0);
  });

  test("post-tool-use after an ask records an approval", () => {
    const dir = repo();
    bash(dir, "gh pr merge 7");
    expect(runHook("post-tool-use", ev(dir, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "gh pr merge 7" }, tool_use_id: "tu1" }), deps)).toBeNull();
    const a = rows(dir, "SELECT * FROM approvals WHERE decision='approved'");
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ action: "merge", command: "gh pr merge 7", task_id: null });
    expect(rows(dir, "SELECT * FROM events WHERE kind='approved'")).toHaveLength(1);
    // no ask for this tool_use_id: nothing recorded
    runHook("post-tool-use", ev(dir, { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "zzz" }), deps);
    expect(rows(dir, "SELECT * FROM approvals WHERE decision='approved'")).toHaveLength(1);
  });

  test("a hook run again for the same call (a busy retry) writes its ask and its approval once", () => {
    const dir = repo();
    bash(dir, "gh pr merge 7", { tool_use_id: "r1" });
    bash(dir, "gh pr merge 7", { tool_use_id: "r1" });
    expect(rows(dir, "SELECT * FROM events WHERE kind='ask'")).toHaveLength(1);
    const post = () => runHook("post-tool-use", ev(dir, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "gh pr merge 7" }, tool_use_id: "r1" }), deps);
    post();
    post();
    expect(rows(dir, "SELECT * FROM approvals WHERE decision='approved'")).toHaveLength(1);
    expect(rows(dir, "SELECT * FROM events WHERE kind='approved'")).toHaveLength(1);
    // Another call is its own ask.
    bash(dir, "gh pr merge 7", { tool_use_id: "r2" });
    expect(rows(dir, "SELECT * FROM events WHERE kind='ask'")).toHaveLength(2);
  });

  test("estack MCP calls get the real actor stamped over a typed one", () => {
    const dir = repo();
    const r = pre(dir, { tool_name: "mcp__plugin_estack_estack__start_task", agent_id: "A", tool_input: { title: "x", actor: { session_id: "fake" } } });
    expect(decision(r)).toBe("allow");
    expect(r.hookSpecificOutput.updatedInput).toEqual({ title: "x", cwd: dir, actor: { session_id: S, agent_id: "A" } });
    const m = pre(dir, { tool_name: "mcp__plugin_estack_estack__status", tool_input: {} });
    expect(m.hookSpecificOutput.updatedInput.actor).toEqual({ session_id: S });
    expect("cwd" in m.hookSpecificOutput.updatedInput).toBe(false);
    expect("agent_id" in m.hookSpecificOutput.updatedInput.actor).toBe(false);
  });

  test("resume calls get the real actor stamped", () => {
    const dir = repo();
    const r = pre(dir, { tool_name: "mcp__plugin_estack_estack__resume", agent_id: "A", tool_input: { actor: { session_id: "fake" } } });
    expect(decision(r)).toBe("allow");
    expect(r.hookSpecificOutput.updatedInput.actor).toEqual({ session_id: S, agent_id: "A" });
  });

  test("C6 start_task gets the caller's cwd stamped over a typed one", () => {
    const dir = repo();
    const wt = join(tempDir("estack-wt-"), "wt");
    execFileSync("git", ["worktree", "add", "-b", "feat", wt], { cwd: dir, stdio: "ignore" });
    const r = pre(wt, { tool_name: "mcp__plugin_estack_estack__start_task", tool_input: { title: "x", cwd: "/elsewhere" } });
    expect(decision(r)).toBe("allow");
    expect(r.hookSpecificOutput.updatedInput.cwd).toBe(wt);
  });

  test("F7 realExec.run pins LC_ALL=C, and an outside-repo write under a foreign locale is allowed", () => {
    const dir = repo();
    expect(realExec.run("sh", ["-c", 'printf %s "$LC_ALL"'], { cwd: dir }).stdout).toBe("C");
    const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG };
    process.env.LC_ALL = "de_DE.UTF-8";
    process.env.LANG = "de_DE.UTF-8";
    try {
      const other = tempDir("estack-other-");
      expect(edit(dir, join(other, "a.ts"), { tool_name: "Write" })).toBeNull();
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });

  test("C3 every git call from the hooks uses a 20 s timeout", () => {
    const dir = repo();
    const seen: { args: string; timeoutMs?: number }[] = [];
    const exec: Exec = {
      run: (f, a, o) => { if (f === "git") seen.push({ args: a.join(" "), timeoutMs: o.timeoutMs }); return realExec.run(f, a, o); },
      shell: realExec.shell,
    };
    const d = { exec };
    const e0 = openEngine(dir, d);
    const id = startTask(e0, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir }).task.id;
    e0.db.close();
    seen.length = 0;
    execFileSync("git", ["commit", "--allow-empty", "-m", "work"], { cwd: dir, stdio: "ignore" });
    runHook("pre-tool-use", ev(dir, { tool_name: "Edit", tool_input: { file_path: "src/a.ts" } }), d);
    runHook("pre-tool-use", ev(dir, { tool_name: "Bash", tool_input: { command: "git push origin main" }, tool_use_id: "x" }), d);
    runHook("stop", ev(dir, { hook_event_name: "Stop" }), d);
    const e = openEngine(dir, d);
    try {
      preCommit(e, dir);
      prePush(e, dir, "refs/heads/main abc refs/heads/main 0000000000000000000000000000000000000000\n");
    } finally { e.db.close(); }
    expect(id).toBeGreaterThan(0);
    // The edit's worktree lookup, the stop's commit count, and the git hooks' calls at least.
    expect(seen.map((c) => c.args)).toEqual(expect.arrayContaining(["rev-parse --show-toplevel", expect.stringMatching(/^rev-list --count /)]));
    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (const c of seen) expect(c.timeoutMs, c.args).toBe(20_000);
  });

  test("a broken policy denies gates with a one-line reason", () => {
    const dir = repo();
    writeFileSync(join(dir, ".estack", "policy.yaml"), "actions: [unclosed\n");
    const r = edit(dir, "src/a.ts");
    expect(decision(r)).toBe("deny");
    expect(reason(r).startsWith("estack: ")).toBe(true);
    expect(reason(r)).not.toContain("\n");
    expect(runHook("post-tool-use", ev(dir, { tool_name: "Bash" }), deps)).toBeNull();
  });
  describe("context and stop hooks", () => {
    const hook = (name: string, dir: string, o: Partial<HookEvent> = {}) => runHook(name, ev(dir, o), deps) as any;
    const ctx = (r: any) => r?.hookSpecificOutput?.additionalContext as string;
    const commit = (dir: string) => execFileSync("git", ["commit", "--allow-empty", "-m", "work"], { cwd: dir, stdio: "ignore" });
    const setDone = (dir: string, id: number, ...names: string[]) => {
      const e = openEngine(dir, deps);
      for (const n of names) e.db.prepare("UPDATE steps SET status='done' WHERE task_id=? AND name=?").run(id, n);
      e.db.close();
    };
    function agentTask(dir: string, agent: string) {
      const e = openEngine(dir, deps);
      const t = startTask(e, { title: "w", type: "feature", goal: "g", done_check: "d", actor: { session_id: S, agent_id: agent }, cwd: dir });
      e.db.close();
      return t.task.id;
    }

    test("session start lists open tasks and their next step", () => {
      const dir = repo();
      const id = task(dir);
      const r = hook("session-start", dir, { hook_event_name: "SessionStart" });
      expect(r.hookSpecificOutput.hookEventName).toBe("SessionStart");
      const lines = ctx(r).split("\n");
      expect(lines[1]).toBe("estack: this repository is opted in; code edits need an open task (start_task), pushes need verify evidence.");
      expect(lines[2]).toMatch(new RegExp(`^#${id} \\[feature\\] t \\(.+\\) next: plan$`));
    });

    test("the session-start context starts with the hooks-active line on every source", () => {
      const dir = repo();
      const main = realpathSync(dir);
      const wt = join(tempDir("estack-wt-"), "wt");
      execFileSync("git", ["worktree", "add", "-b", "side", wt], { cwd: dir, stdio: "ignore" });
      mkdirSync(join(dir, "sub"));
      for (const source of ["startup", "resume", "clear", "compact"]) {
        for (const cwd of [dir, wt, join(dir, "sub")]) {
          const text = ctx(hook("session-start", cwd, { hook_event_name: "SessionStart", source }));
          expect(text.split("\n")[0]).toBe(`estack: hooks active in ${main}`);
        }
      }
    });

    test("session start with no tasks still states the rules", () => {
      const dir = repo();
      const lines = ctx(hook("session-start", dir, { hook_event_name: "SessionStart" })).split("\n");
      expect(lines[1]).toContain("opted in");
      expect(lines[2]).toBe("no open tasks");
    });

    test("prompt submit shows the bound task's next step, else nothing", () => {
      const dir = repo();
      const id = task(dir);
      const r = hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit" });
      expect(r.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
      expect(ctx(r)).toBe(`estack: task #${id} next step: plan`);
      expect(hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", session_id: "other" })).toBeNull();
    });

    describe("handover hooks", () => {
      const usage = (dir: string, tokens: number) => {
        const p = join(dir, `tr-${tokens}.jsonl`);
        writeFileSync(p, JSON.stringify({ type: "assistant", isSidechain: false, message: { usage: { input_tokens: tokens } } }) + "\n");
        return p;
      };
      const withEngine = <T,>(dir: string, f: (e: ReturnType<typeof openEngine>) => T): T => {
        const e = openEngine(dir, deps);
        try { return f(e); } finally { e.db.close(); }
      };
      const save = (dir: string, session: string, input: HandoverInput = {}) =>
        withEngine(dir, (e) => saveSessionHandover(e, input, { session_id: session }, false));

      test("pre-compact saves one auto session handover and returns nothing", () => {
        const dir = repo();
        expect(hook("pre-compact", dir, { hook_event_name: "PreCompact" })).toBeNull();
        expect(rows(dir, "SELECT * FROM handovers")).toHaveLength(0);
        const id = task(dir);
        expect(hook("pre-compact", dir, { hook_event_name: "PreCompact", trigger: "auto" })).toBeNull();
        const h = rows(dir, "SELECT * FROM handovers");
        expect(h).toHaveLength(1);
        expect(h[0].kind).toBe("session");
        expect(h[0].auto).toBe(1);
        expect(h[0].from_session).toBe(S);
        expect(JSON.parse(h[0].body_json).tasks[0].task.id).toBe(id);
      });

      test("after compaction, session start injects the recorded state", () => {
        const dir = repo();
        const id = task(dir);
        writeFileSync(join(dir, "new.ts"), "x");
        save(dir, S, { goal: "ship the thing", plan: ["do later"], decisions: [{ what: "use sqlite", why: "simple" }], open_questions: ["which port?"], files: ["docs/arch.md"] });
        hook("pre-compact", dir, { hook_event_name: "PreCompact", trigger: "auto" });
        const text = ctx(hook("session-start", dir, { hook_event_name: "SessionStart", source: "compact" }));
        expect(text).toContain("ship the thing");
        expect(text).toContain("do later");
        expect(text).toContain(`#${id} next: plan`);
        expect(text).toContain("use sqlite");
        expect(text).toContain("which port?");
        expect(text).toContain("new.ts");
        expect(text).toContain("docs/arch.md");
        expect(text).toContain("estack: context was compacted; this is the recorded state of your work. Re-read the listed files before changing anything.");
        expect(text).not.toContain("a handover is waiting");
      });

      test("after /clear with one waiting handover, session start tells the agent to resume it", () => {
        const dir = repo();
        task(dir);
        const h = save(dir, S, { goal: "g" });
        const text = ctx(hook("session-start", dir, { hook_event_name: "SessionStart", source: "clear", session_id: "new" }));
        expect(text).toMatch(new RegExp(`estack: a handover is waiting \\(#${h.id}, session, \\d+s ago, goal: g\\)\\. Call the resume tool now, then re-read the files it lists and continue\\.`));
      });

      test("after the old session finished its task, a new session gets no resume hint even with plan items left", () => {
        const dir = repo();
        const id = task(dir);
        save(dir, S, { goal: "ship X", plan: ["do Y"] });
        const e = openEngine(dir, deps);
        e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(id);
        logEvent(e, { session_id: S }, "step_done", id, { step: "ship", closed: true });
        e.db.close();
        const text = ctx(hook("session-start", dir, { hook_event_name: "SessionStart", source: "clear", session_id: "new" }));
        expect(text).not.toContain("handover");
      });

      test("a new session in another worktree is not told to resume a handover saved in a different one", () => {
        const dir = repo();
        const wt = join(tempDir("estack-wt-"), "a");
        execFileSync("git", ["worktree", "add", "-q", wt, "-b", "feat-a"], { cwd: dir });
        const real = realpathSync(wt);
        withEngine(dir, (e) => startTask(e, { title: "a", type: "feature", goal: "feature A", done_check: "d", actor: { session_id: "sA" }, cwd: real }));
        withEngine(dir, (e) => saveSessionHandover(e, { goal: "feature A" }, { session_id: "sA" }, false, real));
        const other = ctx(hook("session-start", dir, { hook_event_name: "SessionStart", source: "startup", session_id: "sB" }));
        expect(other).not.toContain("Call the resume tool now");
        expect(other).toContain("1 handover is waiting in another worktree of this repository");
        const same = ctx(hook("session-start", real, { hook_event_name: "SessionStart", source: "clear", session_id: "sC" }));
        expect(same).toContain("Call the resume tool now");
      });

      test("with several waiting handovers, session start lists them and says to ask the owner", () => {
        const dir = repo();
        task(dir);
        const h1 = save(dir, S, { goal: "g" });
        task(dir, "s2-abcdefghij");
        const h2 = save(dir, "s2-abcdefghij", { goal: "x".repeat(70) });
        const text = ctx(hook("session-start", dir, { hook_event_name: "SessionStart", source: "startup", session_id: "new" }));
        expect(text).toContain("estack: several handovers are waiting; ask the owner which one, then call the resume tool with handover_id.");
        expect(text).not.toContain("Call the resume tool now");
        const listed = text.split("\n").filter((l) => /^#\d+ (session|task #\d+) from /.test(l));
        expect(listed).toHaveLength(2);
        expect(listed[0]).toMatch(new RegExp(`^#${h1.id} session from ${S.slice(0, 8)} \\d+s ago goal: g$`));
        expect(listed[1]).toMatch(new RegExp(`^#${h2.id} session from s2-abcde \\d+s ago goal: ${"x".repeat(60)}$`));
      });

      test("prompt submit suggests a handover once per step above the threshold", () => {
        const dir = repo();
        const id = task(dir);
        const transcript_path = usage(dir, 600000);
        const first = ctx(hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", transcript_path }));
        expect(first).toContain(`estack: task #${id} next step: plan`);
        expect(first).toContain("estack: context is 60% full. Finish the current step and collect any running workers, then call the handover tool and tell the owner to run /clear; the new session picks up automatically. Use /compact instead only if the conversation itself must be kept.");
        const ev1 = rows(dir, "SELECT * FROM events WHERE kind = 'handover_suggested'");
        expect(ev1).toHaveLength(1);
        expect(JSON.parse(ev1[0].payload_json)).toEqual({ session_id: S, task_id: id, step: "plan", ratio: 0.6 });
        const second = ctx(hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", transcript_path }));
        expect(second).toBe(`estack: task #${id} next step: plan`);
        setDone(dir, id, "plan");
        const third = ctx(hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", transcript_path }));
        expect(third).toContain("context is 60% full");
        expect(rows(dir, "SELECT * FROM events WHERE kind = 'handover_suggested'")).toHaveLength(2);
      });

      const clocked = (startMs: number) => {
        const c = { t: startMs, deps: { exec: fakeExec({}), now: () => new Date(c.t) } };
        return c;
      };
      const MIN = 60 * 1000;

      test("C1 a finished session's handover is not offered: manual handover, PreCompact, task closed", () => {
        const dir = repo();
        const id = task(dir);
        save(dir, S, { goal: "ship X" });
        hook("pre-compact", dir, { hook_event_name: "PreCompact", trigger: "auto" });
        withEngine(dir, (e) => e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(id));
        const text = ctx(hook("session-start", dir, { hook_event_name: "SessionStart", source: "startup", session_id: "next-day" }));
        expect(text).toContain("no open tasks");
        expect(text).not.toContain("resume");
        expect(text).not.toContain("waiting");
      });

      test("I1 after compaction and a new task, the resuming session can edit both tasks' worktrees", () => {
        const dir = repo();
        task(dir, "A");
        const saved = withEngine(dir, (e) => saveSessionHandover(e, { goal: "g" }, { session_id: "A" }, true, dir));
        const wt = join(tempDir("estack-wt-"), "wt");
        execFileSync("git", ["worktree", "add", "-b", "b2", wt], { cwd: dir, stdio: "ignore" });
        withEngine(dir, (e) => startTask(e, { title: "b", type: "feature", goal: "g2", done_check: "d", actor: { session_id: "A" }, cwd: wt }));
        withEngine(dir, (e) => consumeHandover(e, { session_id: "B" }, { handover_id: saved.id }));
        expect(edit(wt, join(wt, "x.ts"), { session_id: "B" })).toBeNull();
        expect(edit(dir, join(dir, "y.ts"), { session_id: "B" })).toBeNull();
      });

      test("I3 a handover with no later activity from its session auto-resumes", () => {
        const dir = repo();
        const c = clocked(Date.parse("2026-01-01T00:00:00Z"));
        const e = openEngine(dir, c.deps);
        startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir });
        const h = saveSessionHandover(e, { goal: "the goal" }, { session_id: S });
        e.db.close();
        c.t += 1000;
        const text = ctx(runHook("session-start", ev(dir, { hook_event_name: "SessionStart", source: "clear", session_id: "new" }), c.deps));
        expect(text).toContain(`estack: a handover is waiting (#${h.id}, session, 1s ago, goal: the goal). Call the resume tool now, then re-read the files it lists and continue.`);
      });

      test("I3 a handover whose session was active 2 minutes later is listed as maybe still running, not auto-resumed", () => {
        const dir = repo();
        const c = clocked(Date.parse("2026-01-01T00:00:00Z"));
        const e = openEngine(dir, c.deps);
        startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir });
        const h = saveSessionHandover(e, { goal: "the goal" }, { session_id: S });
        c.t += 2 * MIN;
        logEvent(e, { session_id: S }, "step_done", null, {});
        e.db.close();
        c.t += 1 * MIN;
        const text = ctx(runHook("session-start", ev(dir, { hook_event_name: "SessionStart", source: "clear", session_id: "new" }), c.deps));
        expect(text).not.toContain("Call the resume tool now");
        expect(text).toContain(`#${h.id} session from ${S.slice(0, 8)} 3m ago goal: the goal (that session was active 1m ago; it may still be running)`);
        expect(text).toContain("ask the owner");
        expect(text).toContain("handover_id");
      });

      test("I3 a handover whose session was last active 20 minutes ago auto-resumes", () => {
        const dir = repo();
        const c = clocked(Date.parse("2026-01-01T00:00:00Z"));
        const e = openEngine(dir, c.deps);
        startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir });
        const h = saveSessionHandover(e, { goal: "the goal" }, { session_id: S });
        c.t += 2 * MIN;
        logEvent(e, { session_id: S }, "step_done", null, {});
        e.db.close();
        c.t += 20 * MIN;
        const text = ctx(runHook("session-start", ev(dir, { hook_event_name: "SessionStart", source: "clear", session_id: "new" }), c.deps));
        expect(text).toContain(`estack: a handover is waiting (#${h.id}, session, 22m ago, goal: the goal). Call the resume tool now`);
      });

      test("M1 after compaction an hours-old manual handover is not presented as current state", () => {
        const dir = repo();
        const c = clocked(Date.parse("2026-01-01T00:00:00Z"));
        const e = openEngine(dir, c.deps);
        const t = startTask(e, { title: "t", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir });
        saveSessionHandover(e, { goal: "old goal", plan: ["old plan"] }, { session_id: S });
        e.db.close();
        writeFileSync(join(dir, "live.ts"), "x");
        c.t += 3 * 60 * MIN;
        const text = ctx(runHook("session-start", ev(dir, { hook_event_name: "SessionStart", source: "compact" }), c.deps));
        expect(text).not.toContain("old goal");
        expect(text).not.toContain("old plan");
        expect(text).toContain(`#${t.task.id} next: plan`);
        expect(text).toContain("live.ts");
        expect(text).toContain("Re-read the listed files before changing anything.");
      });

      test("I4 on a 1M-context model the default window does not print over 100%", () => {
        const dir = repo();
        task(dir);
        const text = ctx(hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", transcript_path: usage(dir, 660000) }));
        expect(text).toContain("estack: context is 66% full.");
      });

      test("an unreadable context logs context_unknown once per session", () => {
        const dir = repo();
        task(dir);
        const none = join(dir, "empty.jsonl");
        writeFileSync(none, JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 0 } } }) + "\n");
        for (let i = 0; i < 3; i++) hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", transcript_path: none });
        hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", transcript_path: none, session_id: "other" });
        const r = rows(dir, "SELECT payload_json FROM events WHERE kind = 'context_unknown' ORDER BY id").map((x) => JSON.parse(x.payload_json));
        expect(r.filter((p) => p.session_id === S)).toHaveLength(1);
        expect(r[0].reason).toEqual(expect.any(String));
      });

      test("I2 the waiting list stops at 10 handovers with a +N more line", () => {
        const dir = repo();
        for (let i = 0; i < 12; i++) { task(dir, `sess-${i}`); save(dir, `sess-${i}`, { goal: `g${i}` }); }
        const lines = ctx(hook("session-start", dir, { hook_event_name: "SessionStart", source: "startup", session_id: "new" })).split("\n");
        expect(lines.filter((l) => /^#\d+ session from /.test(l))).toHaveLength(10);
        expect(lines.at(-2)).toBe("+2 more");
        expect(lines.at(-1)).toBe("estack: several handovers are waiting; ask the owner which one, then call the resume tool with handover_id.");
      });

      test("M2 pre-compact from a worker writes no session handover", () => {
        const dir = repo();
        task(dir);
        expect(hook("pre-compact", dir, { hook_event_name: "PreCompact", agent_id: "w1" })).toBeNull();
        expect(rows(dir, "SELECT * FROM handovers")).toHaveLength(0);
      });

      test("M3 after a resume the new session is nudged on a step the old one was already nudged on", () => {
        const dir = repo();
        const id = task(dir);
        const transcript_path = usage(dir, 600000);
        expect(ctx(hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", transcript_path }))).toContain("context is 60% full");
        save(dir, S, { goal: "g" });
        withEngine(dir, (e) => consumeHandover(e, { session_id: "B" }));
        const b = ctx(hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", transcript_path, session_id: "B" }));
        expect(b).toContain(`estack: task #${id} next step: plan`);
        expect(b).toContain("context is 60% full");
      });

      test("prompt submit stays quiet below the threshold or when the transcript can't be read", () => {
        const dir = repo();
        const id = task(dir);
        const line = `estack: task #${id} next step: plan`;
        expect(ctx(hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", transcript_path: usage(dir, 50000) }))).toBe(line);
        expect(ctx(hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit", transcript_path: join(dir, "missing.jsonl") }))).toBe(line);
        expect(ctx(hook("user-prompt-submit", dir, { hook_event_name: "UserPromptSubmit" }))).toBe(line);
        expect(rows(dir, "SELECT * FROM events WHERE kind = 'handover_suggested'")).toHaveLength(0);
      });
    });

    test("stop blocks when commits exist but implement has no evidence", () => {
      const dir = repo();
      const id = task(dir);
      expect(hook("stop", dir, { hook_event_name: "Stop" })).toBeNull();
      commit(dir);
      const r = hook("stop", dir, { hook_event_name: "Stop" });
      expect(r.decision).toBe("block");
      expect(r.reason).toContain(`task #${id} has 1 new commit(s) on`);
      expect(r.reason).toContain("its implement step has no evidence");
    });

    test("stop allows once implement is recorded", () => {
      const dir = repo();
      const id = task(dir);
      commit(dir);
      setDone(dir, id, "implement");
      expect(hook("stop", dir, { hook_event_name: "Stop" })).toBeNull();
    });

    test("stop never blocks when stop_hook_active", () => {
      const dir = repo();
      task(dir);
      commit(dir);
      expect(hook("stop", dir, { hook_event_name: "Stop", stop_hook_active: true })).toBeNull();
    });

    test("subagent stop blocks a worker that implemented but never ran test", () => {
      const dir = repo();
      const id = agentTask(dir, "A");
      setDone(dir, id, "implement");
      const r = hook("subagent-stop", dir, { hook_event_name: "SubagentStop", agent_id: "A" });
      expect(r.decision).toBe("block");
      expect(r.reason).toContain(`task #${id}`);
      expect(r.reason).toContain("run run_check with step test before finishing");
      setDone(dir, id, "test");
      expect(hook("subagent-stop", dir, { hook_event_name: "SubagentStop", agent_id: "A" })).toBeNull();
    });

    test("subagent stop ignores tasks bound to other agents", () => {
      const dir = repo();
      const id = agentTask(dir, "A");
      setDone(dir, id, "implement");
      commit(dir);
      expect(hook("subagent-stop", dir, { hook_event_name: "SubagentStop", agent_id: "B" })).toBeNull();
    });
    // Skip steps in order up to and including `through` (owner action, so no CLAUDECODE in env).
    function skipThrough(dir: string, id: number, through: string, doneBefore: string[] = []) {
      const e = openEngine(dir, deps);
      try {
        for (const s of e.db.prepare("SELECT name FROM steps WHERE task_id=? ORDER BY ordinal").all(id) as { name: string }[]) {
          if (doneBefore.includes(s.name)) e.db.prepare("UPDATE steps SET status='done' WHERE task_id=? AND name=?").run(id, s.name);
          else skipStep(e, { task_id: id, step: s.name, reason: "test" }, {});
          if (s.name === through) break;
        }
      } finally { e.db.close(); }
    }

    test("a skipped implement step does not block stop", () => {
      const dir = repo();
      const id = task(dir);
      skipThrough(dir, id, "implement");
      commit(dir);
      expect(hook("stop", dir, { hook_event_name: "Stop" })).toBeNull();
    });

    test("a skipped test step does not block subagent stop", () => {
      const dir = repo();
      const id = agentTask(dir, "A");
      skipThrough(dir, id, "test", ["implement"]);
      expect(hook("subagent-stop", dir, { hook_event_name: "SubagentStop", agent_id: "A" })).toBeNull();
    });

    describe("uncommitted work before verify (ruling L1)", () => {
      const cwdOf = (dir: string, id: number) => rows(dir, `SELECT cwd FROM tasks WHERE id=${id}`)[0].cwd as string;
      const dirtyReason = (dir: string, id: number) =>
        `task #${id} has uncommitted changes in ${cwdOf(dir, id)} and its verify step is not done; commit them and run run_check with step verify, or say why not.`;

      test("stop blocks on an untracked file or a changed tracked file while verify is not done", () => {
        const dir = repo();
        const id = task(dir);
        writeFileSync(join(dir, "hello.txt"), "hi\n");
        const r = hook("stop", dir, { hook_event_name: "Stop" });
        expect(r?.decision).toBe("block");
        expect(r.reason).toBe(dirtyReason(dir, id));
        execFileSync("git", ["add", "-A"], { cwd: dir });
        execFileSync("git", ["commit", "-q", "-m", "hello"], { cwd: dir });
        setDone(dir, id, "implement");
        expect(hook("stop", dir, { hook_event_name: "Stop" })).toBeNull();
        writeFileSync(join(dir, "hello.txt"), "changed\n");
        expect(hook("stop", dir, { hook_event_name: "Stop" })?.reason).toBe(dirtyReason(dir, id));
      });

      test("a clean tree with verify done does not block", () => {
        const dir = repo();
        const id = task(dir);
        writeFileSync(join(dir, "hello.txt"), "hi\n");
        execFileSync("git", ["add", "-A"], { cwd: dir });
        execFileSync("git", ["commit", "-q", "-m", "hello"], { cwd: dir });
        markVerifyDone(dir, id);
        expect(hook("stop", dir, { hook_event_name: "Stop" })).toBeNull();
      });

      test("stop_hook_active lets the next stop through", () => {
        const dir = repo();
        task(dir);
        writeFileSync(join(dir, "hello.txt"), "hi\n");
        expect(hook("stop", dir, { hook_event_name: "Stop", stop_hook_active: true })).toBeNull();
      });

      test("an ignored file does not block", () => {
        const dir = repo();
        writeFileSync(join(dir, ".gitignore"), "*.log\n");
        execFileSync("git", ["add", "-A"], { cwd: dir });
        execFileSync("git", ["commit", "-q", "-m", "ignore logs"], { cwd: dir });
        task(dir);
        writeFileSync(join(dir, "run.log"), "noise\n");
        expect(hook("stop", dir, { hook_event_name: "Stop" })).toBeNull();
      });

      test("a task the commit check already reported is not reported twice", () => {
        const dir = repo();
        const id = task(dir);
        commit(dir);
        writeFileSync(join(dir, "hello.txt"), "hi\n");
        const r = hook("stop", dir, { hook_event_name: "Stop" });
        expect(r?.decision).toBe("block");
        expect(r.reason).toContain(`task #${id} has 1 new commit(s) on`);
        expect(r.reason).not.toContain("uncommitted changes");
      });

      test("a worker's own stop names uncommitted work without verify, and not beside the test reason", () => {
        const dir = repo();
        const id = agentTask(dir, "A");
        writeFileSync(join(dir, "hello.txt"), "hi\n");
        const r = hook("subagent-stop", dir, { hook_event_name: "SubagentStop", agent_id: "A" });
        expect(r?.decision).toBe("block");
        expect(r.reason).toBe(`task #${id} has uncommitted changes in ${cwdOf(dir, id)}; commit them, or say why not.`);
        setDone(dir, id, "implement");
        const t = hook("subagent-stop", dir, { hook_event_name: "SubagentStop", agent_id: "A" });
        expect(t.reason).toBe(`task #${id}: run run_check with step test before finishing.`);
      });

      test("a quick task with uncommitted work blocks until it is committed and verified", () => {
        const dir = repo();
        const e = openEngine(dir, deps);
        const id = startTask(e, { title: "hello", type: "quick", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir }).task.id;
        e.db.close();
        writeFileSync(join(dir, "hello.txt"), "hi\n");
        expect(hook("stop", dir, { hook_event_name: "Stop" })?.reason).toBe(dirtyReason(dir, id));
        execFileSync("git", ["add", "-A"], { cwd: dir });
        execFileSync("git", ["commit", "-q", "-m", "hello"], { cwd: dir });
        markVerifyDone(dir, id);
        expect(hook("stop", dir, { hook_event_name: "Stop" })).toBeNull();
      });
    });
  });
});

describe("hooks: read tools and code-map tools", () => {
  test("code-map tools get the real cwd stamped", () => {
    const dir = repo();
    for (const t of ["context_for", "find_existing", "who_uses"]) {
      const r = pre(dir, { tool_name: `mcp__plugin_estack_estack__${t}`, agent_id: "w1", tool_input: { area: "x" } });
      expect(r.hookSpecificOutput.updatedInput.cwd).toBe(dir);
      expect(r.hookSpecificOutput.updatedInput.actor).toEqual({ session_id: S, agent_id: "w1" });
    }
  });

  test("read tools fail open when the engine errors", () => {
    const dir = repo();
    writeFileSync(join(dir, ".estack", "policy.yaml"), "not: [valid");
    expect(pre(dir, { tool_name: "Read", tool_input: { file_path: join(dir, "a.ts") } })).toBeNull();
    expect(pre(dir, { tool_name: "Grep", tool_input: { pattern: "x" } })).toBeNull();
    expect(decision(edit(dir, "a.ts"))).toBe("deny");
  });

  const script = join(__dirname, "../../core/hooks/scripts/estack-hook.sh");
  const runScript = (dir: string, tool: string, path: string) => {
    const input = JSON.stringify({ hook_event_name: "PreToolUse", session_id: S, cwd: dir, tool_name: tool, tool_input: { file_path: join(dir, "a.ts") } });
    return spawnSync("/bin/sh", [script, "pre-tool-use"], { input, encoding: "utf8", env: { PATH: path, CLAUDE_PROJECT_DIR: dir } });
  };
  const mapOn = (dir: string) => {
    const p = join(dir, ".estack", "policy.yaml");
    writeFileSync(p, readFileSync(p, "utf8").replace("enabled: false", "enabled: true"));
  };

  test("the hook script lets Read through without node", () => {
    const dir = repo();
    mapOn(dir);
    for (const t of ["Read", "Grep"]) {
      const r = runScript(dir, t, "/usr/bin:/bin");
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    }
    const r = runScript(dir, "Edit", "/usr/bin:/bin");
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("with the map off the hook script lets Read and Grep through without starting node", () => {
    const dir = repo();
    const bin = tempDir("estack-bin-");
    const marker = join(bin, "node-started");
    writeFileSync(join(bin, "node"), `#!/bin/sh\ncat >/dev/null\ntouch "${marker}"\nexit 0\n`, { mode: 0o755 });
    const path = `${bin}:/usr/bin:/bin`;
    for (const t of ["Read", "Grep"]) {
      const r = runScript(dir, t, path);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    }
    expect(existsSync(marker)).toBe(false);
    runScript(dir, "Edit", path);
    expect(existsSync(marker)).toBe(true);
    // With the map on (the line init writes, comment and all) a Read starts node again.
    rmSync(marker);
    mapOn(dir);
    runScript(dir, "Read", path);
    expect(existsSync(marker)).toBe(true);
  });
});

describe("hooks: the script in a workspace", () => {
  const script = join(__dirname, "../../core/hooks/scripts/estack-hook.sh");
  const fakeNode = () => {
    const bin = tempDir("estack-bin-");
    const started = join(bin, "node-started");
    writeFileSync(join(bin, "node"), `#!/bin/sh\ncat >/dev/null\ntouch "${started}"\nexit 0\n`, { mode: 0o755 });
    return { path: `${bin}:/usr/bin:/bin`, started };
  };
  const run = (tool: string, cwd: string, projectDir: string | undefined) => {
    const n = fakeNode();
    const input = JSON.stringify({ hook_event_name: "PreToolUse", session_id: S, cwd, tool_name: tool, tool_input: { file_path: join(cwd, "a.ts") } });
    const env: Record<string, string> = { PATH: n.path };
    if (projectDir !== undefined) env.CLAUDE_PROJECT_DIR = projectDir;
    const r = spawnSync("/bin/sh", [script, "pre-tool-use"], { input, encoding: "utf8", env });
    return { r, started: existsSync(n.started) };
  };
  const marked = (levels = 0) => {
    const ws = tempDir("estack-ws-");
    writeFileSync(join(ws, ".estack-workspace.yaml"), "version: 1\n");
    let deep = ws;
    for (let i = 0; i < levels; i++) { deep = join(deep, `d${i}`); mkdirSync(deep); }
    return { ws, deep };
  };

  test("the script starts the engine for a session in a marked workspace, and one in a member without estack", () => {
    const { ws } = marked();
    const member = join(ws, "api");
    mkdirSync(member);
    expect(run("Edit", ws, ws).started).toBe(true);
    expect(run("Edit", member, member).started).toBe(true);
    // No CLAUDE_PROJECT_DIR: the hook input's cwd starts the walk.
    expect(run("Edit", member, undefined).started).toBe(true);
    expect(run("Edit", member, "").started).toBe(true);
  });

  test("a session at the workspace says so first; one inside it in no repository gets that one line", () => {
    const { ws } = marked();
    mkdirSync(join(ws, "docs"));
    const real = realpathSync(ws);
    const start = (cwd: string, source: string) =>
      (runHook("session-start", { hook_event_name: "SessionStart", session_id: S, cwd, source }, { exec: fakeExec({}) }) as any)?.hookSpecificOutput?.additionalContext as string;
    for (const source of ["startup", "resume", "clear", "compact"]) {
      expect(start(ws, source).split("\n")[0]).toBe(`estack: hooks active in workspace ${real}`);
      expect(start(join(ws, "docs"), source)).toBe(`estack: hooks active in workspace ${real}`);
    }
  });

  test("the script stays dormant in an unmarked folder of repositories", () => {
    const ws = tempDir("estack-ws-");
    const member = join(ws, "api");
    mkdirSync(member);
    const { r, started } = run("Edit", member, member);
    expect(started).toBe(false);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("the script looks no more than three folders up", () => {
    const three = marked(3);
    expect(run("Edit", three.deep, three.deep).started).toBe(true);
    const four = marked(4);
    expect(run("Edit", four.deep, four.deep).started).toBe(false);
  });

  test("Read in a workspace with no member's map on does not start Node", () => {
    const { ws } = marked();
    const a = join(ws, "a");
    const b = join(ws, "b");
    for (const m of [a, b]) mkdirSync(join(m, ".estack"), { recursive: true });
    writeFileSync(join(a, ".estack", "policy.yaml"), "code_map:\n  enabled: false\n");
    writeFileSync(join(b, ".estack", "policy.yaml"), "code_map:\n  enabled: false\n");
    for (const t of ["Read", "Grep"]) {
      const { r, started } = run(t, a, a);
      expect(started).toBe(false);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    }
    // A member with its map on makes a Read from another member start Node.
    writeFileSync(join(b, ".estack", "policy.yaml"), "code_map:\n  enabled: true  # on\n");
    expect(run("Read", a, a).started).toBe(true);
    expect(run("Read", ws, ws).started).toBe(true);
  });
});

describe("workers and the push check", () => {
  test("a worker is bound on its first edit, read or task tool call", () => {
    const dir = repo();
    const e = openEngine(dir, deps);
    const f = startTask(e, { title: "Feat", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir, worktree: true });
    const w = startTask(e, { title: "Work", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: f.task.cwd, worktree: true, parent_task_id: f.task.id });
    e.db.close();
    const bindings = () => rows(dir, `SELECT agent_id, role FROM task_bindings WHERE task_id = ${w.task.id} ORDER BY rowid`);
    expect(bindings()).toEqual([{ agent_id: null, role: "cto" }]);
    const r = edit(w.task.cwd, join(w.task.cwd, "a.txt"), { agent_id: "W" });
    expect(r).toBeNull();
    expect(bindings()).toEqual([{ agent_id: null, role: "cto" }, { agent_id: "W", role: "worker" }]);
    edit(w.task.cwd, join(w.task.cwd, "a.txt"), { agent_id: "W" });
    expect(bindings()).toHaveLength(2);
    // An edit that is denied binds nothing.
    edit(w.task.cwd, join(w.task.cwd, "b.txt"), { agent_id: "V", session_id: "other" });
    expect(bindings()).toHaveLength(2);
  });

  test("the CTO's stop is not blocked by a background worker's commits; the worker's own stop is", () => {
    const dir = repo();
    const e = openEngine(dir, deps);
    const f = startTask(e, { title: "Feat", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir, worktree: true });
    const w = startTask(e, { title: "Work", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir, parent_task_id: f.task.id });
    e.db.close();
    expect(edit(w.task.cwd, join(w.task.cwd, "a.ts"), { agent_id: "W" })).toBeNull();   // binds W to the worker task
    execFileSync("git", ["commit", "--allow-empty", "-m", "worker work"], { cwd: w.task.cwd, stdio: "ignore" });
    const stop = (o: Partial<HookEvent>) => runHook(o.hook_event_name === "SubagentStop" ? "subagent-stop" : "stop", ev(dir, o), deps) as any;
    expect(stop({ hook_event_name: "Stop" })).toBeNull();
    const sub = stop({ hook_event_name: "SubagentStop", agent_id: "W", cwd: w.task.cwd });
    expect(sub?.decision).toBe("block");
    expect(sub?.reason).toContain(`task #${w.task.id} has 1 new commit(s)`);
    // The CTO's own feature still blocks its stop.
    execFileSync("git", ["commit", "--allow-empty", "-m", "feature work"], { cwd: f.task.cwd, stdio: "ignore" });
    const own = stop({ hook_event_name: "Stop" });
    expect(own?.decision).toBe("block");
    expect(own?.reason).toContain(`task #${f.task.id}`);
    expect(own?.reason).not.toContain(`task #${w.task.id}`);
  });

  test("the feature PR can be opened from the main checkout with --head or a leading cd", () => {
    const dir = repo();
    execFileSync("git", ["checkout", "-q", "main"], { cwd: dir });
    const e = openEngine(dir, deps);
    const f = startTask(e, { title: "Feat", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir, worktree: true });
    e.db.close();
    const { branch, cwd } = f.task;
    // From main itself no PR is opened: its own branch would be main.
    const none = bash(dir, "gh pr create --title x --body y");
    expect(decision(none)).toBe("deny");
    expect(reason(none)).toContain("a PR from main is not opened; open the feature PR from its worktree (cd <feature cwd> && gh pr create) or pass --head <feature branch>");
    const stray = bash(dir, "gh pr create --head nobranch --title x");
    expect(reason(stray)).toContain("no estack task for branch nobranch; open the feature PR from its worktree (cd <feature cwd> && gh pr create) or pass --head <feature branch>");
    expect(reason(stray)).not.toMatch(/start one/);
    expect(reason(stray).indexOf("estack override git_push")).toBeGreaterThan(reason(stray).indexOf("--head <feature branch>"));
    // Before verify the feature's own refusal shows, so the branch was found.
    expect(reason(bash(dir, `gh pr create --head ${branch} --title x`))).toContain(`task #${f.task.id} has no verify evidence`);
    markVerifyDone(dir, f.task.id);
    for (const command of [
      `gh pr create --head ${branch} --base main --title x --body y`,
      `gh pr create -H ${branch} --title x`,
      `gh pr create --title x --head=${branch}`,
      `gh pr create --head someone:${branch} --title x`,
      // Parentheses and separators inside quotes are part of the title, not the command's structure.
      `gh pr create --title "feat(api): x; y" --head ${branch}`,
      `cd ${cwd} && gh pr create --title x --body y`,
      `cd ${cwd}; gh pr create --fill`,
      `cd ${cwd} && git push -u origin HEAD`,
    ]) {
      expect(decision(bash(dir, command)), command).toBe("allow");
    }
    const push = bash(dir, "git push origin HEAD");
    expect(decision(push)).toBe("deny");
    expect(reason(push)).toContain("pushing into main goes through a PR; push the feature branch and open its PR; push the feature branch from its worktree");
  });

  /** A feature task in place on feat/x, verified on its head; the checkout then goes back to main. */
  function verifiedOnFeatX(dir: string) {
    execFileSync("git", ["checkout", "-q", "-b", "feat/x"], { cwd: dir });
    const e = openEngine(dir, deps);
    const t = startTask(e, { title: "x", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir });
    e.db.close();
    markVerifyDone(dir, t.task.id);
    execFileSync("git", ["checkout", "-q", "main"], { cwd: dir });
  }

  test("the push check uses the pushed branch", () => {
    const dir = repo();
    verifiedOnFeatX(dir);
    expect(decision(bash(dir, "git push origin feat/x"))).toBe("allow");
    // HEAD is the source, so it is the current branch (main here) that pre-push will see.
    expect(decision(bash(dir, "git push -u origin HEAD:refs/heads/feat/x"))).toBe("deny");
    // A `+` refspec forces the push, which the owner confirms.
    expect(decision(bash(dir, "git push origin +refs/heads/feat/x"))).toBe("ask");
    const r = bash(dir, "git push origin main");
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toContain("pushing into main goes through a PR");
    execFileSync("git", ["checkout", "-q", "feat/x"], { cwd: dir });
    expect(decision(bash(dir, "git push"))).toBe("allow");
    expect(decision(bash(dir, "git push -u origin HEAD:refs/heads/feat/x"))).toBe("allow");
    // Redirections are not refs.
    expect(decision(bash(dir, "git push origin 2>&1"))).toBe("allow");
    expect(decision(bash(dir, "git push origin > log"))).toBe("allow");
    expect(decision(bash(dir, "git push origin >log 2> err"))).toBe("allow");
    const other = repo();
    execFileSync("git", ["worktree", "add", "-q", "-b", "elsewhere", join(other, "wt")], { cwd: other });
    expect(reason(bash(other, `git -C ${join(other, "wt")} push origin`))).toContain("no estack task for branch elsewhere");
  });

  test("cd - returns to the previous directory", () => {
    const dir = repo();
    const e = openEngine(dir, deps);
    const f = startTask(e, { title: "Feat", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir, worktree: true });
    e.db.close();
    markVerifyDone(dir, f.task.id);
    const { cwd } = f.task;
    expect(decision(bash(dir, `cd ${cwd} && git push origin HEAD`))).toBe("allow");
    // Back in the main checkout, so the push is of its branch, work.
    const back = bash(dir, `cd ${cwd} && cd - && git push origin HEAD`);
    expect(decision(back)).toBe("deny");
    expect(reason(back)).toContain("no estack task for branch work");
    expect(decision(bash(dir, `cd - && cd ${cwd} && git push origin HEAD`))).toBe("allow");   // no previous directory: the event's cwd
    expect(decision(bash(cwd, `cd ${dir} && cd - && git push origin HEAD`))).toBe("allow");
  });

  test("a refspec is checked on its source side", () => {
    const dir = repo();
    verifiedOnFeatX(dir);
    execFileSync("git", ["branch", "side"], { cwd: dir });
    // Into a remote branch of another name, the owner confirms.
    expect(decision(bash(dir, "git push origin feat/x:somewhere-else"))).toBe("ask");
    expect(decision(bash(dir, "git push origin +refs/heads/feat/x:refs/heads/other"))).toBe("ask");
    expect(decision(bash(dir, "git push origin feat/x:refs/heads/feat/x"))).toBe("allow");
    // The destination being the task's branch does not make a push of another source one.
    const r = bash(dir, "git push origin side:feat/x");
    expect(decision(r)).toBe("deny");
    expect(reason(r)).toContain("no estack task for branch side");
    // Pushing another branch into the default branch goes through a PR, even from a task's own branch.
    for (const command of ["git push origin feat/x:main", "git push origin +feat/x:refs/heads/main"]) {
      const into = bash(dir, command);
      expect(decision(into), command).toBe("deny");
      expect(reason(into)).toBe("pushing into main goes through a PR; push the feature branch and open its PR");
    }
    // A delete has no source: it deletes a remote branch, which the owner confirms.
    expect(decision(bash(dir, "git push origin :feat/x"))).toBe("ask");
  });

  describe("verified pushes (spec 17.6)", () => {
    const sh = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
    /** A repository with an origin and a feature task on its own branch, through test; `verified` runs verify on its head. */
    function feature(o: { verified?: boolean; worktree?: boolean; policy?: (text: string) => string; type?: string } = {}) {
      const dir = repo();
      if (o.policy) {
        const p = join(dir, ".estack", "policy.yaml");
        writeFileSync(p, o.policy(readFileSync(p, "utf8")));
        sh(dir, "commit", "-q", "-am", "policy");   // verify refuses uncommitted changes to tracked files
      }
      const bare = tempDir("estack-bare-");
      sh(bare, "init", "--bare", "-b", "main");
      sh(dir, "remote", "add", "origin", bare);
      if (!o.worktree) sh(dir, "checkout", "-q", "-b", "feat/x");
      const e = openEngine(dir, deps);
      const t = startTask(e, { title: "t", type: o.type ?? "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir, ...(o.worktree ? { worktree: true } : {}) });
      e.db.prepare("UPDATE steps SET status='done' WHERE task_id=? AND name IN ('plan','reuse_check','implement','test')").run(t.task.id);
      if (o.verified !== false) expect(runCheck(e, { task_id: t.task.id, step: "verify", actor: { session_id: S } }).ok).toBe(true);
      e.db.close();
      return { dir, id: t.task.id, cwd: t.task.cwd, branch: t.task.branch, head: sh(t.task.cwd, "rev-parse", "HEAD") };
    }
    const payloads = (dir: string, kind: string) => rows(dir, `SELECT task_id, payload_json FROM events WHERE kind='${kind}' ORDER BY id`)
      .map((r) => ({ task_id: r.task_id, ...JSON.parse(r.payload_json) }));

    test("a verified branch at its verified head is pushed and its PR opened without asking", () => {
      const { dir, id, head } = feature();
      const r = bash(dir, "git push origin feat/x", { tool_use_id: "p1" });
      expect(decision(r)).toBe("allow");
      expect(payloads(dir, "auto_allowed")).toEqual([
        { task_id: id, tool_use_id: "p1", action: "git_push", command: "git push origin feat/x", head_sha: head }]);
      expect(decision(bash(dir, "gh pr create --head feat/x --title x --body y", { tool_use_id: "p2" }))).toBe("allow");
      expect(decision(bash(dir, "git push -u origin HEAD", { tool_use_id: "p3" }))).toBe("allow");
      expect(rows(dir, "SELECT * FROM events WHERE kind='ask'")).toHaveLength(0);
      // The hook may run twice for one call (a busy database is retried): one row per call.
      bash(dir, "git push origin feat/x", { tool_use_id: "p1" });
      expect(payloads(dir, "auto_allowed").map((p) => p.tool_use_id)).toEqual(["p1", "p2", "p3"]);
    });

    test("a quick task is edited, committed, verified once, and its branch pushed without asking", () => {
      const { dir, id } = feature({ type: "quick", verified: false });
      expect(rows(dir, `SELECT name FROM steps WHERE task_id=${id} ORDER BY ordinal`).map((r) => r.name)).toEqual(["verify", "pr"]);
      expect(decision(edit(dir, join(dir, "src/a.ts")))).not.toBe("deny");
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
      sh(dir, "add", "-A");
      sh(dir, "commit", "-q", "-m", "a");
      const head = sh(dir, "rev-parse", "HEAD");
      const e = openEngine(dir, deps);
      expect(runCheck(e, { task_id: id, step: "verify", actor: { session_id: S } }).ok).toBe(true);
      e.db.close();
      expect(rows(dir, `SELECT name, status FROM steps WHERE task_id=${id} ORDER BY ordinal`)).toEqual([
        { name: "verify", status: "done" }, { name: "review", status: "pending" }, { name: "pr", status: "pending" }]);   // the push does not wait for the review
      expect(rows(dir, `SELECT step, kind, ok FROM evidence WHERE task_id=${id}`)).toEqual([{ step: "verify", kind: "command", ok: 1 }]);
      expect(decision(bash(dir, "git push -u origin feat/x", { tool_use_id: "q1" }))).toBe("allow");
      expect(payloads(dir, "auto_allowed")).toEqual([
        { task_id: id, tool_use_id: "q1", action: "git_push", command: "git push -u origin feat/x", head_sha: head }]);
      expect(decision(bash(dir, "gh pr create --head feat/x --title x --body y", { tool_use_id: "q2" }))).toBe("allow");
    });

    test("a commit after verify is denied until verify runs again", () => {
      const { dir, id } = feature();
      sh(dir, "commit", "--allow-empty", "-m", "late");
      const late = sh(dir, "rev-parse", "HEAD");
      const r = bash(dir, "git push origin feat/x", { tool_use_id: "c1" });
      expect(decision(r)).toBe("deny");
      expect(reason(r)).toContain(`commit ${late} was added after verify`);
      expect(reason(r)).toContain("run_check with step verify again");
      expect(payloads(dir, "gate_denied")).toEqual([
        { task_id: id, tool_use_id: "c1", action: "git_push", command: "git push origin feat/x", reason: "changed_commit" }]);
      bash(dir, "git push origin feat/x", { tool_use_id: "c1" });
      expect(payloads(dir, "gate_denied")).toHaveLength(1);
      const e = openEngine(dir, deps);
      expect(runCheck(e, { task_id: id, step: "verify", actor: { session_id: S } }).ok).toBe(true);
      e.db.close();
      expect(decision(bash(dir, "git push origin feat/x", { tool_use_id: "c2" }))).toBe("allow");
    });

    test("a later failed verify on the same commit denies the push until one passes again", () => {
      const { dir, id, head } = feature();
      const record = (ok: boolean, sha: string) => {
        const e = openEngine(dir, deps);
        insertEvidence(e, id, "verify", "command", ok, { head_sha: sha }, { session_id: S });
        e.db.close();
      };
      record(false, head);
      const r = bash(dir, "git push origin feat/x", { tool_use_id: "f1" });
      expect(decision(r)).toBe("deny");
      expect(reason(r)).toContain(`the newest verify of task #${id} failed on ${head}`);
      expect(payloads(dir, "gate_denied")).toEqual([
        { task_id: id, tool_use_id: "f1", action: "git_push", command: "git push origin feat/x", reason: "unverified" }]);
      record(true, head);
      expect(decision(bash(dir, "git push origin feat/x", { tool_use_id: "f2" }))).toBe("allow");
      // A failure on another commit says nothing about this one.
      record(false, "0".repeat(39) + "1");
      expect(decision(bash(dir, "git push origin feat/x", { tool_use_id: "f3" }))).toBe("allow");
    });

    test("no verify is denied as unverified; an owner override makes it a prompt", () => {
      const { dir, id } = feature({ verified: false });
      const r = bash(dir, "git push origin feat/x", { tool_use_id: "u1" });
      expect(decision(r)).toBe("deny");
      expect(reason(r)).toContain(`task #${id} has no verify evidence`);
      expect(payloads(dir, "gate_denied")).toEqual([
        { task_id: id, tool_use_id: "u1", action: "git_push", command: "git push origin feat/x", reason: "unverified" }]);
      const e = openEngine(dir, deps);
      recordOverride(e, { action: "git_push", reason: "r" }, {});
      e.db.close();
      expect(decision(bash(dir, "git push origin feat/x", { tool_use_id: "u2" }))).toBe("ask");
    });

    test("an owner-skipped verify asks", () => {
      const { dir, id } = feature({ verified: false });
      const e = openEngine(dir, deps);
      skipStep(e, { task_id: id, step: "verify", reason: "owner" }, {});
      e.db.close();
      const r = bash(dir, "git push origin feat/x", { tool_use_id: "s1" });
      expect(decision(r)).toBe("ask");
      expect(payloads(dir, "ask").map((p) => p.tool_use_id)).toEqual(["s1"]);
      expect(rows(dir, "SELECT * FROM events WHERE kind IN ('auto_allowed','gate_denied')")).toHaveLength(0);
    });

    test("nothing is pushed into the default branch", () => {
      const { dir } = feature();
      const into = bash(dir, "git push origin HEAD:main", { tool_use_id: "d1" });
      expect(decision(into)).toBe("deny");
      expect(reason(into)).toContain("goes through a PR");
      expect(payloads(dir, "gate_denied").map((p) => p.reason)).toEqual(["default_branch"]);
      // A task sitting on main (a spike may) pushes main itself.
      sh(dir, "checkout", "-q", "main");
      const e = openEngine(dir, deps);
      const s = startTask(e, { title: "s", type: "spike", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir });
      e.db.close();
      expect(s.task.branch).toBe("main");
      const own = bash(dir, "git push", { tool_use_id: "d2" });
      expect(decision(own)).toBe("deny");
      expect(payloads(dir, "gate_denied").map((p) => p.reason)).toEqual(["default_branch", "default_branch"]);
    });

    test("a tag push and a remote branch deletion ask", () => {
      const { dir } = feature();
      sh(dir, "tag", "v1.2.3");
      for (const command of ["git push origin v1.2.3", "git push origin --delete old", "git push origin :old", "git push --tags"]) {
        expect(decision(bash(dir, command)), command).toBe("ask");
      }
    });

    test("the pushed ref's head is judged in the checkout the command names", () => {
      const { dir, cwd, branch } = feature({ worktree: true });
      expect(decision(bash(dir, `git -C ${cwd} push origin ${branch}`, { tool_use_id: "w1" }))).toBe("allow");
      expect(decision(bash(dir, `cd ${cwd} && git push`, { tool_use_id: "w2" }))).toBe("allow");
      sh(cwd, "commit", "--allow-empty", "-m", "late");
      for (const command of [`git -C ${cwd} push origin ${branch}`, `cd ${cwd} && git push`]) {
        const r = bash(dir, command, { tool_use_id: command });
        expect(decision(r), command).toBe("deny");
        expect(reason(r)).toContain("was added after verify");
      }
    });

    test("a push that sends more than the one verified branch asks, and keeps the denials", () => {
      const { dir } = feature();
      sh(dir, "tag", "v1.2.3");
      for (const command of [
        "git push origin feat/x v1.2.3", "git push origin feat/x --tags", "git push --follow-tags origin feat/x",
        "git push origin feat/x :release", "git push origin feat/x && git push origin --delete release",
        "git push --all origin", "git push --mirror origin", "git push --prune origin feat/x",
        "git push -u origin HEAD && gh pr create --fill",
      ]) {
        expect(decision(bash(dir, command, { tool_use_id: command })), command).toBe("ask");
      }
      expect(rows(dir, "SELECT * FROM events WHERE kind = 'auto_allowed'")).toHaveLength(0);
      expect(decision(bash(dir, "git push origin feat/x", { tool_use_id: "one" }))).toBe("allow");
      sh(dir, "commit", "--allow-empty", "-m", "late");
      const late = bash(dir, "git push origin feat/x --tags", { tool_use_id: "late" });
      expect(decision(late)).toBe("deny");
      expect(reason(late)).toContain("was added after verify");
    });

    test("a push into another remote branch, a force push and a tag by refspec ask, and keep the denials", () => {
      const { dir } = feature();
      const asks = [
        "git push origin feat/x:production", "git push origin HEAD:production", "git push heroku feat/x:master",
        "git push origin feat/x:refs/heads/production",
        "git push --force origin feat/x", "git push -f origin feat/x", "git push -uf origin feat/x", "git push origin +feat/x",
        "git push --force-with-lease", "git push --force-with-lease=feat/x origin feat/x", "git push --force-if-includes --force-with-lease origin feat/x",
        "git push origin HEAD:refs/tags/v9", "git push origin feat/x:refs/tags/v9",
      ];
      for (const command of asks) expect(decision(bash(dir, command, { tool_use_id: command })), command).toBe("ask");
      for (const command of ["git push origin HEAD:refs/tags/v9", "git push origin feat/x:refs/tags/v9"]) {
        expect(reason(bash(dir, command, { tool_use_id: `${command} again` })), command).toContain("pushes a tag");
      }
      expect(rows(dir, "SELECT * FROM events WHERE kind = 'auto_allowed'")).toHaveLength(0);
      for (const command of ["git push origin feat/x", "git push origin feat/x:feat/x", "git push origin HEAD:refs/heads/feat/x"]) {
        expect(decision(bash(dir, command, { tool_use_id: command })), command).toBe("allow");
      }
      sh(dir, "commit", "--allow-empty", "-m", "late");
      for (const command of ["git push origin feat/x:production", "git push --force origin feat/x", "git push origin +feat/x"]) {
        const r = bash(dir, command, { tool_use_id: `late ${command}` });
        expect(decision(r), command).toBe("deny");
        expect(reason(r)).toContain("was added after verify");
      }
    });

    test("with no default branch to name, a verified push asks and a code task does not start", () => {
      const { dir, id } = feature();
      sh(dir, "branch", "-m", "main", "trunk");
      const r = bash(dir, "git push origin feat/x", { tool_use_id: "n1" });
      expect(decision(r)).toBe("ask");
      expect(reason(r)).toContain(`task #${id}`);
      expect(reason(r)).toContain("no default branch");
      for (const command of ["git push origin trunk", "git push origin HEAD:trunk"]) {
        expect(decision(bash(dir, command, { tool_use_id: command })), command).not.toBe("allow");
      }
      expect(rows(dir, "SELECT * FROM events WHERE kind = 'auto_allowed'")).toHaveLength(0);
      sh(dir, "checkout", "-q", "trunk");
      const e = openEngine(dir, deps);
      try {
        let err: EngineError | undefined;
        try { startTask(e, { title: "u", type: "feature", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir }); } catch (x) { err = x as EngineError; }
        expect(err?.code).toBe("POLICY_INVALID");
        expect(err?.message).toContain("git remote set-head origin --auto");
        expect(err?.message).toContain("create main");
        expect(e.db.prepare("SELECT COUNT(*) c FROM tasks WHERE branch = 'trunk'").get()).toEqual({ c: 0 });
        // A spike ends in no PR, so it may still start there.
        expect(startTask(e, { title: "s", type: "spike", goal: "g", done_check: "d", actor: { session_id: S }, cwd: dir }).task.branch).toBe("trunk");
      } finally { e.db.close(); }
      for (const command of ["git push origin trunk", "git push", "git push origin HEAD:trunk"]) {
        expect(decision(bash(dir, command, { tool_use_id: `on trunk ${command}` })), command).not.toBe("allow");
      }
    });

    test("a subagent's push is denied", () => {
      const { dir, cwd } = feature();
      const r = bash(cwd, "git push origin feat/x", { agent_id: "A" });
      expect(decision(r)).toBe("deny");
      expect(reason(r)).toContain("runs only from the main session");
    });

    test("a policy that keeps git_push under ask asks when verified, and denies a changed commit", () => {
      const { dir, id } = feature({
        policy: (t) => t.replace(/^ {2}auto_when_verified:.*\n/m, "").replace(/^( {2}ask: +\[)/m, "$1git_push, "),
      });
      const r = bash(dir, "git push origin feat/x", { tool_use_id: "a1" });
      expect(decision(r)).toBe("ask");
      expect(reason(r)).toContain(`task #${id}`);
      expect(rows(dir, "SELECT * FROM events WHERE kind='auto_allowed'")).toHaveLength(0);
      sh(dir, "commit", "--allow-empty", "-m", "late");
      const late = bash(dir, "git push origin feat/x", { tool_use_id: "a2" });
      expect(decision(late)).toBe("deny");
      expect(payloads(dir, "gate_denied").map((p) => p.reason)).toEqual(["changed_commit"]);
    });
  });

  describe("a busy database", () => {
    const fast = { exec: fakeExec({}), busyMs: 200, retryWaitMs: 100 };
    const editGate = (dir: string) => runHook("pre-tool-use", ev(dir, { tool_name: "Edit", tool_input: { file_path: join(dir, "a.ts") } }), fast) as any;

    test("a busy database is retried, then denied as temporary", () => {
      const dir = repo();
      task(dir);
      const holder = new DatabaseSync(join(dir, ".estack", "state.db"));
      holder.exec("BEGIN IMMEDIATE");
      try {
        const r = editGate(dir);
        expect(decision(r)).toBe("deny");
        expect(reason(r)).toBe("estack: the state database is busy (another estack call is writing); retry the call");
      } finally { holder.exec("ROLLBACK"); holder.close(); }
    });

    test("a lock released within the retry budget lets the Edit pass", async () => {
      const dir = repo();
      task(dir);
      const code = `const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(process.argv[1]); d.exec("BEGIN IMMEDIATE"); console.log("held"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); d.exec("COMMIT");`;
      const child = spawn(process.execPath, ["--no-warnings", "-e", code, join(dir, ".estack", "state.db")], { stdio: ["ignore", "pipe", "inherit"] });
      await new Promise<void>((res) => child.stdout.once("data", () => res()));
      const r = editGate(dir);
      expect(decision(r)).not.toBe("deny");
      await new Promise((res) => child.on("exit", res));
    });
  });
});

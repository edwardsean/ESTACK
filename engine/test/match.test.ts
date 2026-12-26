import { homedir } from "node:os";
import { describe, expect, test } from "vitest";
import {
  builtinDeny, classifyCommand, commandFolder, commandMatches, isExempt, isProtected, parseCommand, pathMatches, readCommand, setupTarget, setupTargets, shellSegments, strictest, type CommandVerdict,
} from "../src/match";
import { DEFAULT_POLICY_YAML, parsePolicy } from "../src/policy";

const policy = parsePolicy(DEFAULT_POLICY_YAML);

describe("command matching", () => {
  test("plain commands are none", () => {
    for (const c of ["git status", "npm test", "ls -la", "kubectl get pods", "cat README.md"]) {
      expect(classifyCommand(c, policy)).toEqual({ kind: "none" });
    }
  });

  test("git push is git_push, run when verified; an ask in the same command wins; a policy that asks for it asks", () => {
    expect(classifyCommand("git push origin feat", policy)).toMatchObject({ kind: "verified", action: "git_push" });
    expect(classifyCommand("git push origin feat && gh pr merge 1", policy)).toMatchObject({ kind: "ask", action: "merge" });
    const asks = { ...policy, actions: { ...policy.actions, ask: ["git_push", ...policy.actions.ask], auto_when_verified: [] } };
    expect(classifyCommand("git push origin feat", asks)).toMatchObject({ kind: "ask", action: "git_push" });
  });

  test("a push behind a shell prefix is still caught", () => {
    expect(classifyCommand("cd api && git push origin feat", policy)).toMatchObject({ kind: "verified", action: "git_push" });
  });

  test("force push to main is deny, not ask", () => {
    expect(classifyCommand("git push --force origin main", policy)).toMatchObject({
      kind: "deny",
      action: "force_push_protected",
      hardcoded: false,
    });
  });

  test("hard-coded denials win over policy and are flagged", () => {
    expect(classifyCommand("sqlite3 .estack/state.db 'select 1'", policy)).toMatchObject({
      kind: "deny", action: "engine_state", hardcoded: true,
    });
    expect(classifyCommand("estack override push --reason x", policy)).toMatchObject({
      kind: "deny", action: "owner_only", hardcoded: true,
    });
    for (const c of ["estack allow --task 1 --path a --reason x", "estack release --path a --reason x", "estack release --task 3 --reason x", "node /x/estack.mjs release --task 3 --reason x", "env -i PATH=$PATH node /x/estack.mjs allow --task 1 --with 2 --reason x", "node /x/estack.mjs release --path a --reason x", "estack tool start_task", "ESTACK_TOOL_TOKEN=x node /x/estack.mjs tool start_task", "env ESTACK_TOOL_TOKEN=x node /x/estack.mjs tool run_check"]) {
      expect(classifyCommand(c, policy), c).toMatchObject({ kind: "deny", action: "owner_only", hardcoded: true });
    }
    expect(classifyCommand("git push --no-verify origin feat", policy)).toMatchObject({
      kind: "deny", action: "disable_hooks", hardcoded: true,
    });
    expect(classifyCommand("git -c core.hooksPath=/dev/null commit -m x", policy)).toMatchObject({
      kind: "deny", action: "disable_hooks", hardcoded: true,
    });
  });

  test("a policy with an empty deny list still applies hard-coded denials", () => {
    const open = { ...policy, actions: { auto: [], ask: [], deny: [], auto_when_verified: [] } };
    expect(classifyCommand("git push --no-verify origin feat", open)).toMatchObject({ kind: "deny", hardcoded: true });
    expect(classifyCommand("git push origin feat", open)).toEqual({ kind: "none" });
  });
});

describe("phase 3 review fixes", () => {
  const v = (c: string) => classifyCommand(c, policy);

  test("F2 git commit -n skips pre-commit, so short -n clusters are denied", () => {
    for (const c of ["git commit -n -m x", "git commit -nm x", "git commit -an", "git commit -anm x"]) {
      expect(v(c), c).toMatchObject({ kind: "deny", action: "disable_hooks", hardcoded: true });
    }
    for (const c of ['git commit -m "fix n"', "git commit --amend", "git commit -m x"]) {
      expect(v(c), c).toEqual({ kind: "none" });
    }
  });

  test("F3 core.hookspath is caught in any case", () => {
    for (const c of ["git -c core.hookspath=/dev/null commit -m x", "git -c CORE.HOOKSPATH=/dev/null commit -m x"]) {
      expect(v(c), c).toMatchObject({ kind: "deny", action: "disable_hooks", hardcoded: true });
    }
  });

  test("F4 touching CLAUDECODE is denied", () => {
    for (const c of ["CLAUDECODE= git commit -m x", "env -u CLAUDECODE git push", "unset CLAUDECODE; git push origin feat"]) {
      expect(v(c), c).toMatchObject({ kind: "deny", action: "disable_hooks", hardcoded: true });
    }
  });

  test("F5 git global options and extra spaces do not hide a push", () => {
    for (const c of ["git -C . push origin feat", "git -c a=b push", "git  push", "git --no-pager push", "git --git-dir=.git push", "git --work-tree . push"]) {
      expect(v(c), c).toMatchObject({ kind: "verified", action: "git_push" });
    }
    expect(v("git -C . status")).toEqual({ kind: "none" });
  });

  test("F8 deploy and migration patterns are command forms, not substrings", () => {
    for (const c of ["ls db/migrations", "grep -rn deploy src", "git log --grep=migrate", "prisma migrate dev"]) {
      expect(v(c), c).toEqual({ kind: "none" });
    }
    expect(v("prisma migrate deploy")).toMatchObject({ kind: "ask", action: "db_migration" });
    expect(v("npx prisma migrate deploy")).toMatchObject({ kind: "ask", action: "db_migration" });
    expect(v("npm run deploy")).toMatchObject({ kind: "ask", action: "deploy" });
  });

  test("default migration patterns catch db:migrate scripts in npm, pnpm and yarn", () => {
    for (const c of ["npm run db:migrate", "npm run migrate", "pnpm run db:migrate", "pnpm db:migrate", "yarn db:migrate", "yarn migrate"]) {
      expect(v(c), c).toMatchObject({ kind: "ask", action: "db_migration" });
    }
    expect(v("npm run test")).toEqual({ kind: "none" });
  });

  test("C1 force push with the flag after the refspec is denied", () => {
    for (const c of ["git push origin main --force", "git push origin main -f", "git push origin +main", "git push origin master --force", "git push origin +master"]) {
      expect(v(c), c).toMatchObject({ kind: "deny", action: "force_push_protected", hardcoded: false });
    }
  });

  test("C2 sqlite3 on state.db from inside .estack is denied", () => {
    expect(v("cd .estack && sqlite3 state.db 'select 1'")).toMatchObject({ kind: "deny", action: "engine_state", hardcoded: true });
  });
});

describe("the gate reads each command's own words (spec 17.7)", () => {
  const v = (c: string) => classifyCommand(c, policy);
  const denied = (c: string) => v(c).kind === "deny";

  test("built-in denies are word rules: a mention in data passes, the command itself is denied", () => {
    const deny: string[] = [
      "git commit --no-verify", "git commit -anm x", "git -c core.hooksPath=/x commit", "git config core.hooksPath .husky",
      "CLAUDECODE= estack skip --task 1", "env -u CLAUDECODE node x", "sqlite3 .estack/state.db .tables", "rm -rf .estack",
      "cp x .estack-workspace.yaml", "git clean -fdx",
    ];
    for (const c of deny) expect.soft(v(c), c).toMatchObject({ kind: "deny", hardcoded: true });
    const none: string[] = [
      `git commit -m "explain --no-verify"`, "grep core.hooksPath docs", "echo $CLAUDECODE", "sqlite3 dev-state.db .tables",
      "rm -rf .estack/worktrees/3-x/build", "ls -la .estack/state.db", "cat .estack-workspace.yaml", "git clean -fdx -e .estack",
    ];
    for (const c of none) expect.soft(v(c), c).toEqual({ kind: "none" });
    // git push -n is a dry run, not --no-verify.
    expect(v("git push -n origin x")).not.toMatchObject({ kind: "deny", action: "disable_hooks" });
  });

  test("git clean -x names the state database and how to keep it", () => {
    const r = builtinDeny("git clean -fdx");
    expect(r).toMatchObject({ kind: "deny", action: "engine_state", hardcoded: true });
    expect(r?.why).toContain(".estack/state.db");
    expect(r?.why).toContain("-e .estack");
    expect(builtinDeny("git clean -X -f")).not.toBeNull();
    expect(builtinDeny("git clean -fd")).toBeNull();
  });

  test("each part is judged on its own; a pattern matches a part's program and subcommand", () => {
    expect(denied("echo hi; git commit --no-verify")).toBe(true);
    expect(v("git log | head -5")).toEqual({ kind: "none" });
    expect(v("cd sub && npm run deploy")).toMatchObject({ kind: "ask", action: "deploy" });
    for (const c of [`grep -rn "git push" docs`, `git commit -m "fix: retry git push"`, "git stash push", `git log --grep="git push"`, "echo git push"]) {
      expect.soft(v(c), c).toEqual({ kind: "none" });
    }
  });

  test("a string a shell runs is read as a command; one the parser can't follow is matched as text", () => {
    expect(v(`bash -c "git push origin main"`)).toMatchObject({ kind: "verified", action: "git_push" });
    expect(denied(`eval "git commit --no-verify"`)).toBe(true);
    expect(v(`sh -c 'grep "git push" docs'`)).toEqual({ kind: "none" });
    // An option among others can take the next word: `pipefail` is neither the string nor a script.
    expect(v("bash -co pipefail 'npx wrangler deploy'")).toMatchObject({ kind: "ask", action: "deploy" });
    expect(v(`bash -euo pipefail -c 'grep "git push" docs'`)).toEqual({ kind: "none" });
    expect(denied(`ssh host 'git commit --no-verify'`)).toBe(true);
    expect(denied(`bash -lc "rm -rf .estack"`)).toBe(true);
    // Piped into a shell or an interpreter: today's text match.
    expect(v(`echo "git push origin x" | sh`)).toMatchObject({ kind: "verified", action: "git_push" });
    expect(denied(`python3 -c "import os; os.system('git commit --no-verify')"`)).toBe(true);
  });

  test("an option takes the next word as that shell reads it, so the string behind it is always found", () => {
    // bash takes its long options with one dash as well: `-login` is no `-o`, and `-rcfile` no `-c`.
    for (const shell of ["bash", "sh"]) for (const options of ["-login", "-posix", "-noprofile", "-noediting", "-verbose", "-norc", "-noprofile -norc", "-restricted", "-rcfile x", "-init-file x", "--rcfile x", "-euo pipefail", "-oe pipefail", "+o errexit"]) {
      expect.soft(denied(`${shell} ${options} -c "rm -rf .estack"`), `${shell} ${options}`).toBe(true);
    }
    // zsh and ksh take a name in the same word too.
    for (const shell of ["zsh", "/bin/ksh", "$SHELL"]) for (const options of ["-opipefail -c", "-euopipefail -c", "+oerrexit -c", "-copipefail", "-euo pipefail -c", "-co pipefail"]) {
      expect.soft(denied(`${shell} ${options} "rm -rf .estack"`), `${shell} ${options}`).toBe(true);
    }
  });

  test("read-only forms of deploy and migration commands pass; the others still ask", () => {
    for (const c of ["kubectl rollout status deployment/web", "kubectl apply --dry-run=client -f k8s/",
      "helm upgrade --install web ./chart --dry-run", "rails db:migrate:status", "npm run migrate:status", `psql mydb -c "select count(*) from users"`,
      "alembic upgrade head --sql", "pnpm deploy --filter api ./out", "psql mydb -c '\\dt'", "npm run db:migrate:make add_users"]) {
      expect.soft(v(c), c).toEqual({ kind: "none" });
    }
    for (const c of ["kubectl rollout restart deployment/web", `psql -c "drop table users" mydb`, "rails db:migrate", "npm run deploy:docs"]) {
      expect.soft(v(c), c).toMatchObject({ kind: "ask" });
    }
  });

  test("R9: only deploy and db_migration have read-only forms, every task word must be one, and an option's value is a value", () => {
    for (const c of ["rails db:migrate db:migrate:status", "psql mydb -c '\\i migrations/001.sql'", "psql mydb -c '\\! git push origin main'",
      `psql mydb -c "select 1" -f migrations/001.sql`, "helm upgrade web ./chart --description --dry-run", "gh pr merge 12 --subject --dry-run",
      "gh pr merge --help"]) {
      expect.soft(v(c), c).toMatchObject({ kind: "ask" });
    }
    for (const c of ["git push -o --dry-run origin main", "git push -o -n origin main", "gh pr create --title --dry-run", "git push --dry-run"]) {
      expect.soft(v(c), c).toMatchObject({ kind: "verified", action: "git_push" });
    }
  });

  test("R8: a mention is data only where the program is known to treat it so; elsewhere the text match still holds", () => {
    const deny = [
      "setsid git push --no-verify origin main", "/usr/bin/time git commit -n -m x", "arch -arm64 git commit --no-verify -m x",
      "strace -f git commit --no-verify -m x", "flock /tmp/l git commit --no-verify -m x", "watch git commit --no-verify -m x",
      "chronic git commit --no-verify -m x", "unbuffer git commit --no-verify -m x", "gtimeout 10 git commit --no-verify -m x",
      "find . -exec git commit --no-verify -m x \\;", "su -c 'git commit --no-verify -m x'", "script -qc 'git commit --no-verify -m x' /dev/null",
      "git rebase -x 'git commit --amend --no-edit -n' main", "git -c alias.c='!git commit -n -m x' c", "npx -c 'git commit --no-verify -m x'",
      "npm exec -c 'git commit --no-verify -m x'", `env -S "git commit --no-verify -m x"`, "dotenv -- git commit --no-verify -m x",
      "op run -- git commit --no-verify -m x", "direnv exec . git commit --no-verify -m x", "setsid estack skip --task 1",
      "function f { git commit --no-verify -m x; }; f", "coproc git commit --no-verify -m x", "pnpm exec git commit --no-verify -m x",
      "poetry run git commit -n -m x", "uv run git commit -n -m x",
      "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null; git commit -m x",
      `export GIT_CONFIG_PARAMETERS="'core.hooksPath'='/x'"`, "FLAGS=--no-verify; git commit $FLAGS -m x", "D=.estack; sqlite3 $D/state.db",
    ];
    for (const c of deny) expect.soft(v(c), c).toMatchObject({ kind: "deny", hardcoded: true });
    for (const c of ["git submodule foreach git push origin main", "setsid git push origin main"]) {
      expect.soft(v(c), c).toMatchObject({ kind: "verified", action: "git_push" });
    }
    // Launchers are read as the program they run, so the word rules name what they found.
    expect(v("poetry run git commit -n -m x")).toMatchObject({ pattern: "git commit -n" });
    expect(v("pnpm exec git commit --no-verify -m x")).toMatchObject({ pattern: "git commit --no-verify" });
    expect(v("D=.estack; sqlite3 $D/state.db")).toMatchObject({ action: "engine_state", pattern: "*.estack/state.db*" });
    // Known readers, searches and git's own data still pass.
    for (const c of [`grep -rn -- "--no-verify" .`, `rg -n CLAUDECODE src`, `echo "next step: git push"`, `printf '%s\\n' "$CLAUDECODE"`,
      `git log --oneline --grep="git push"`, `git commit -m "docs: explain why --no-verify is blocked"`, "sqlite3 dev-state.db .tables", "rm -rf $OUT"]) {
      expect.soft(v(c), c).toEqual({ kind: "none" });
    }
  });
});

describe("fix round 2 (ruling R11)", () => {
  const v = (c: string) => classifyCommand(c, policy);

  test("(a) a substitution whose command only reads is followed: its output is data", () => {
    const pr = "gh pr create --head b --title x --body \"$(cat <<'EOF'\nfix: never --no-verify; git push later\nEOF\n)\"";
    // Only gh's own arguments are matched as text (R8), without the title and body it posts (R13); the whole command,
    // with the push itself, is not.
    expect(readCommand(parseCommand("/w", pr)).texts).toEqual(["pr create --head b --title --body"]);
    expect(v(pr)).toMatchObject({ kind: "verified", action: "git_push" });
    expect(readCommand(parseCommand("/w", `git push origin "$(git branch --show-current)"`)).texts).toEqual([]);
    // One that runs something else is still matched as text.
    expect(v(`echo "$(npm run deploy)"`)).toMatchObject({ kind: "ask", action: "deploy" });
    expect(v(`echo "$(setsid git commit --no-verify -m x)"`)).toMatchObject({ kind: "deny" });
  });

  test("(b) a here-document ssh sends is read as remote commands", () => {
    expect(v("ssh host <<'EOF'\ngit commit --no-verify -m x\nEOF")).toMatchObject({ kind: "deny", action: "disable_hooks" });
    expect(v("ssh host <<'EOF'\ngit push origin main\nEOF")).toMatchObject({ kind: "verified", action: "git_push" });
    const read = readCommand(parseCommand("/w", "ssh host <<'EOF'\ngit push origin main\nEOF\nls"));
    expect(read.segments.filter((s) => s.remote).map((s) => s.words[0])).toEqual(["git"]);
 
    // With a remote command that reads its input too (round 3), and only up to the closing word.
    for (const c of ["ssh host 'bash -s' <<'EOF'\ngit commit --no-verify -m x\nEOF", "ssh host \"sudo bash\" <<'EOF'\ngit commit --no-verify -m x\nEOF",
      `echo "git commit --no-verify -m x" | ssh host bash`, "ssh host bash < script.sh; git commit --no-verify -m x"]) {
      expect.soft(v(c), c).toMatchObject({ kind: "deny", action: "disable_hooks" });
    }
    expect(v("ssh host 'bash -s' <<'EOF'\ngit push origin main\nEOF")).toMatchObject({ kind: "verified", action: "git_push" });
    const withCommand = readCommand(parseCommand("/w", "ssh host 'bash -s' <<'EOF'\ngit push origin main\nEOF\nls"));
    expect(withCommand.segments.filter((s) => s.remote).map((s) => s.words[0])).toEqual(["bash", "git"]);
  });

  test("(c) a package script runner gets no dry-run exemption", () => {
    for (const c of ["npm run deploy --dry-run", "npm run deploy -- --dry-run", "pnpm run deploy --dry-run", "yarn deploy --dry-run", "npm run deploy --help"]) {
      expect.soft(v(c), c).toMatchObject({ kind: "ask", action: "deploy" });
    }
  });

  test("(d) psql reads bundled short options and long-option prefixes for -f/--file", () => {
    for (const c of ["psql mydb -c 'select 1' -Xf migrations/001.sql", "psql mydb -c 'select 1' --fil migrations/001.sql", "psql mydb -c 'select 1' -Xfmigrations/001.sql"]) {
      expect.soft(v(c), c).toMatchObject({ kind: "ask", action: "db_migration" });
    }
    for (const c of ["psql -X mydb -c 'select 1'", "psql -Xc 'select 1' mydb", "psql mydb --comm 'select 1'"]) expect.soft(v(c), c).toEqual({ kind: "none" });
  });

  test("(e) an option whose value git or ssh runs keeps the text match", () => {
    const deny = [
      "git rebase -x'git commit --amend --no-verify' main", "git rebase -ix 'git commit --amend --no-verify' main",
      "git rebase --exe='git commit --amend --no-verify' main", "git clone --upload-pack 'git commit --no-verify -m x; git-upload-pack' u",
      "git grep -O'git commit --no-verify -m x' foo", "git grep --open-files-in-pager='git commit --no-verify -m x' foo",
      "ssh -o ProxyCommand='git commit --no-verify -m x' host ls", "ssh -oProxyCommand='git commit --no-verify -m x' host ls",
      "ssh -o PermitLocalCommand=yes -o LocalCommand='git commit --no-verify -m x' host ls",
      "git config alias.ci '!git commit -n -m x'", "git config core.sshCommand 'git commit --no-verify -m x'",
    ];
    for (const c of deny) expect.soft(v(c), c).toMatchObject({ kind: "deny" });
    for (const c of ["git fetch --upload-pack='git push origin main; git-upload-pack' origin", "git config core.pager 'git push origin main'"]) {
      expect.soft(v(c), c).toMatchObject({ kind: "verified", action: "git_push" });
    }
    // Reading those settings, and plain rebases and fetches, still pass.
    for (const c of ["git config --get core.pager", "git rebase -i main", "git fetch origin", `git grep -n "git push" src`]) expect.soft(v(c), c).toEqual({ kind: "none" });
  });

  test("(g) the title and body gh posts are data (ruling R13); the push gate still judges gh pr create", () => {
    for (const command of [
      `gh pr create --title x --body "never use --no-verify here"`,
      `gh pr create -t "unset CLAUDECODE" -b "rm .estack/state.db"`,
      `gh pr create --title=x --body="git config core.hooksPath /dev/null"`,
      `gh pr create -b"--no-verify"`,
      `gh pr comment 12 --body "estack skip is the owner's"`,
      `gh issue create --title "CLAUDECODE leaks" --body "--no-verify"`,
      `gh issue comment 3 -b "sqlite3 .estack/state.db"`,
    ]) {
      expect(builtinDeny(command), command).toBeNull();
    }
    expect(v(`gh pr create --title x --body "never use --no-verify here"`)).toMatchObject({ kind: "verified", action: "git_push" });
    expect(v(`gh pr comment 12 --body "addressed"`)).toEqual({ kind: "none" });
    // Its other words are still matched as text, and a substitution that runs something is still read.
    expect(v(`gh pr create --head x --label --no-verify`)).toMatchObject({ kind: "deny" });
    expect(v(`gh pr comment 12 --body "$(git commit --no-verify -m x)"`)).toMatchObject({ kind: "deny" });
    expect(v(`gh pr view 12 --json "CLAUDECODE"`)).toMatchObject({ kind: "deny" });
  });

  test("(f) printf -v assigns: CLAUDECODE is denied, its value is matched as text", () => {
    expect(v("printf -v CLAUDECODE ''")).toMatchObject({ kind: "deny", pattern: "CLAUDECODE" });
    expect(v("printf -vCLAUDECODE ''")).toMatchObject({ kind: "deny", pattern: "CLAUDECODE" });
    expect(v("printf -v X '%s' --no-verify; git commit $X -m y")).toMatchObject({ kind: "deny" });
    expect(v(`printf '%s\\n' "--no-verify"`)).toEqual({ kind: "none" });
  });
});

describe("matching a long command", () => {
  test("a 300 KB here-document is checked in well under the hook's time: a run of * is one", () => {
    const kb = 300;
    const command = `cat > notes.md <<'EOF'\n${"some text line with words\n".repeat(Math.ceil((kb * 1024) / 26))}EOF`;
    expect(builtinDeny(command)).toBeNull();
    expect(classifyCommand(command, policy)).toEqual({ kind: "none" });
    // The best of three, so a busy machine doesn't fail it: the quadratic form took seconds at 20 KB.
    const time = () => {
      const t0 = performance.now();
      builtinDeny(command);
      classifyCommand(command, policy);
      return performance.now() - t0;
    };
    expect(Math.min(time(), time(), time())).toBeLessThan(200);
    // The same patterns still match at the far end.
    expect(builtinDeny(`${command}\nsqlite3 .estack/state.db`)).toMatchObject({ action: "engine_state" });
    expect(classifyCommand(`${command}\ngit push origin x`, policy)).toMatchObject({ kind: "verified", action: "git_push" });
    // Runs of stars: one in command mode, and `**` in path mode.
    expect(commandMatches("a b c", "a**c")).toBe(true);
    for (const [text, glob, want] of [["abcabc", "a*c", true], ["ab", "ab*b", false], ["abb", "ab*b", true], ["x\ny z", "x*z", true], ["git push", "git p?sh", true], ["git psh", "git p?sh", false],
      ["aXbbc", "a?b*?c", true], ["", "*", true], ["aa", "a", true], ["ba", "a?", false], ["AbC", "a*c", false]] as const) expect.soft(commandMatches(text, glob), `${text} ${glob}`).toBe(want);
    expect(commandMatches("AbC", "a*c", true)).toBe(true);
    expect(pathMatches("src/x/y.ts", "src/***/*.ts")).toBe(true);
    expect(pathMatches("src/y.ts", "src/***/*.ts")).toBe(true);
    expect(pathMatches("src/x/y.ts", "src/**")).toBe(true);
  });
});

describe("path matching", () => {
  test("path globs: ** spans dirs, * stays in a segment, no-slash matches basename", () => {
    expect(pathMatches("docs/a/b.md", "docs/**")).toBe(true);
    expect(pathMatches("src/a.ts", "src/*.ts")).toBe(true);
    expect(pathMatches("src/x/a.ts", "src/*.ts")).toBe(false);
    expect(pathMatches("api/.env.local", ".env*")).toBe(true);
    expect(pathMatches("secrets/k", "**/secrets/**")).toBe(true);
  });

  test("exempt and protected use the policy", () => {
    expect(isExempt("README.md", policy)).toBe(true);
    expect(isExempt("src/a.ts", policy)).toBe(false);
    expect(isProtected(".estack/policy.yaml", policy)).toBe(true);
    expect(isProtected("api/.env", policy)).toBe(true);
  });
});

describe("git options with quoted values", () => {
  const policy = parsePolicy(DEFAULT_POLICY_YAML);
  test.each([
    `git -C "dir with space" push origin feat`,
    `git -C 'dir with space' push origin feat`,
    `git -c user.name="A B" push origin feat`,
    `git --git-dir="a b/.git" push origin feat`,
    `git --work-tree 'a b' push origin feat`,
  ])("%s is classified as a push", (cmd) => {
    expect(classifyCommand(cmd, policy)).toMatchObject({ kind: "verified", action: "git_push" });
  });
  test("a quoted -C path doesn't hide commit -n", () => {
    expect(classifyCommand(`git -C "d e" commit -n -m x`, policy)).toMatchObject({ kind: "deny", action: "disable_hooks" });
  });
  test("a quoted -C path on a harmless command stays silent", () => {
    expect(classifyCommand(`git -C "d e" status`, policy)).toEqual({ kind: "none" });
  });
});

describe("a command's folder", () => {
  test("commandFolder: cd chains, cd -, git -C, quoted paths, and no cd at all", () => {
    const cases: [string, string][] = [
      ["ls -la", "/w"],
      ["git push", "/w"],
      ["cd a && ls", "/w/a"],
      ["cd a && cd b; npm test", "/w/a/b"],
      ["cd /x && cd ../y && git status", "/y"],
      ["cd a && cd - && ls", "/w"],
      ["cd a && cd /x && cd - && ls", "/w/a"],
      ["cd - && ls", "/w"],
      ["cd a", "/w/a"],
      ["git -C a push origin feat", "/w/a"],
      ["git -C a -C b status", "/w/a/b"],
      ["git -c user.name=x --no-pager -C a push", "/w/a"],
      ["cd a && git -C ../b push", "/w/b"],
      [`cd "my dir" && git push`, "/w/my dir"],
      [`git -C 'my dir' push`, "/w/my dir"],
      // Only the first segment that isn't a cd names the folder, and only a git's -C counts.
      ["ls && cd a && git push", "/w"],
      ["git status && git -C a push", "/w"],
      ["ls -C a", "/w"],
      // A subshell's cd names the folder, and ends with the subshell.
      ["(cd a && git push)", "/w/a"],
      ["(cd a) && git push", "/w"],
      ["echo $(cd a && pwd)", "/w"],
      // Quoted text is never the command's structure.
      [`git commit -m "fix (b); cd c" && cd d && ls`, "/w"],
      [`cd a && git commit -m "feat(api): x"`, "/w/a"],
    ];
    for (const [command, folder] of cases) expect(commandFolder("/w", command), command).toBe(folder);
  });

  test("setupTarget finds estack init and estack workspace init, in the folder their segment runs in", () => {
    const cases: [string, ReturnType<typeof setupTarget>][] = [
      ["estack init", { kind: "init", folder: "/w" }],
      ["cd a && estack init --code-map off", { kind: "init", folder: "/w/a" }],
      [`node --no-warnings "/p/engine/estack.mjs" init --engine "/p/engine/estack.mjs"`, { kind: "init", folder: "/w" }],
      ["ls && cd a && estack init", { kind: "init", folder: "/w/a" }],
      ["estack workspace init", { kind: "workspace_init", folder: "/w" }],
      ["estack workspace init --json", { kind: "workspace_init", folder: "/w" }],
      ["estack workspace init ../x --json", { kind: "workspace_init", folder: "/x" }],
      ["cd a && node /p/estack.mjs workspace init b", { kind: "workspace_init", folder: "/w/a/b" }],
      ["estack workspace init /abs > out.txt", { kind: "workspace_init", folder: "/abs" }],
      ["(cd a && estack init)", { kind: "init", folder: "/w/a" }],
      ["(cd a && ls); estack init", { kind: "init", folder: "/w" }],
      [`git commit -m "(x" && cd a && git commit -m "y)" && estack init`, { kind: "init", folder: "/w/a" }],
    ];
    for (const [command, target] of cases) expect(setupTarget("/w", command), command).toEqual(target);
    for (const command of ["estack status", "node /p/estack.mjs map update", "git init", "npm init -y", `grep -rn "estack init" docs`, "estack workspace", "myestack init", `git commit -m "(cd a && estack init)"`]) {
      expect(setupTarget("/w", command), command).toBeNull();
    }
  });

  test("commandFolder expands ~, $HOME and $PWD, follows pushd, popd, env -C and cd's options, and honours backslash escapes", () => {
    const home = homedir();
    const cases: [string, string][] = [
      ["cd ~ && ls", home],
      ["cd ~/x && ls", `${home}/x`],
      ["cd $HOME/x && ls", `${home}/x`],
      ["cd ${HOME}/x && ls", `${home}/x`],
      [`cd "$HOME/a b" && ls`, `${home}/a b`],
      ["cd '$HOME/x' && ls", "/w/$HOME/x"],          // single quotes keep it literal
      ["cd a && cd $PWD/b && ls", "/w/a/b"],
      [`cd "\${PWD}/b" && ls`, "/w/b"],
      ["cd $HOMEX && ls", "/w/$HOMEX"],
      ["cd && ls", home],
      ["git -C ~/x push", `${home}/x`],
      ["pushd a && ls", "/w/a"],
      ["pushd a && pushd b && popd && ls", "/w/a"],
      ["pushd a && cd b && popd && ls", "/w"],
      ["popd; ls", "/w"],
      ["env -C a git push", "/w/a"],
      ["env FOO=1 --chdir=a git push", "/w/a"],
      ["env FOO=1 git push", "/w"],
      ["cd -P a && ls", "/w/a"],
      ["builtin cd a && ls", "/w/a"],
      ["X=1 cd a && ls", "/w/a"],
      ["cd my\\ dir && ls", "/w/my dir"],
      ["echo don\\'t && cd a && ls", "/w"],
      ["cd a\\;b && ls", "/w/a;b"],
      [`cd "a \\" b; cd c"`, `/w/a " b; cd c`],
    ];
    for (const [command, folder] of cases) expect(commandFolder("/w", command), command).toBe(folder);
  });

  test("parseCommand names what it can't follow", () => {
    const opaque = (command: string) => parseCommand("/w", command).opaque;
    for (const command of ["ls", "cd a && git -C b push", "cd ~/x", `grep "estack init" docs`, "echo don\\'t", "(cd a && ls)", "pushd a && popd"]) {
      expect(opaque(command), command).toBeNull();
    }
    const cases: [string, string][] = [
      ["bash -c 'cd a && ls'", "bash"],
      [`echo x | /bin/sh`, "/bin/sh"],
      [`eval "cd a"`, "eval"],
      ["env -C a ls", "env -C"],
      [`echo "$(pwd)"`, "a command substitution"],
      ["echo `pwd`", "a command substitution"],
      ["diff <(ls a) <(ls b)", "a command substitution"],
      ["cd $X && ls", "cd $X"],
      ["cd ~bob/x", "cd ~bob/x"],
      ["git -C $X push", "git -C $X"],
      ["pushd +1", "pushd +1"],
      ["popd -n", "popd -n"],
      ["echo 'oops", "an unterminated quote"],
    ];
    for (const [command, why] of cases) expect(opaque(command), command).toBe(why);
    // Single quotes keep substitutions literal; double quotes keep $( and backticks running, but not <( (R29).
    for (const command of ["git commit -m 'a `b` $(c) <(d)'", `echo "<(x) >(y)"`]) expect(opaque(command), command).toBeNull();
    expect(opaque("echo \"`pwd`\"")).toBe("a command substitution");
    // A here-document's body is data: its lines are no parts of the command, and its text no substitution.
    expect(shellSegments("/w", "cat <<EOF\ncd a\n$(x)\nEOF\nls").map((s) => [s.words[0], s.dir])).toEqual([["cat", "/w"], ["ls", "/w"]]);
    expect(opaque("cat <<'EOF'\n`pwd`\nEOF")).toBeNull();
    expect(parseCommand("/w", "git commit -m \"$(cat <<'EOF'\nmsg with estack init\nEOF\n)\"").text).toBe("git commit -m \"$(cat <<'EOF'\n)\"");
    // Words as the shell reads them.
    expect(shellSegments("/w", `git commit -m "a \\"b\\" c" -c k='x y' don\\'t`)[0].words).toEqual(["git", "commit", "-m", 'a "b" c', "-c", "k=x y", "don't"]);
  });

  test("arithmetic, parameters, $'...', case, runners, shell keywords and CDPATH", () => {
    const opaque = (command: string) => parseCommand("/w", command).opaque;
    const text = (command: string) => parseCommand("/w", command).text;
    // No here-document starts in arithmetic or a parameter, so nothing is removed.
    for (const command of ["(( x = 1 << y ))\ncd a\ny", "echo $[1<<2]\ncd a\n2]", "${x//<<y/}\ncd a\ny/}"]) expect(text(command), command).toBe(command);
    expect(text("echo ${x} $((1)) $[2] && cat <<EOF\nbody\nEOF\nls")).toBe("echo ${x} $((1)) $[2] && cat <<EOF\nls");
    expect(shellSegments("/w", "(( x = 1 << y ))\ncd a && ls\ny").map((s) => [s.words[0], s.dir])).toEqual([["x", "/w"], ["cd", "/w/a"], ["ls", "/w/a"], ["y", "/w/a"]]);
    // In $'...' a backslash escapes ', so what follows it is outside the quote.
    expect(opaque("echo $'\\'' $(pwd)")).toBe("a command substitution");
    expect(shellSegments("/w", "echo $'it\\'s' ; cd a && ls").map((s) => s.dir)).toEqual(["/w", "/w/a", "/w/a"]);
    // A case inside a subshell can't be followed; a case pattern's ) is no substitution's, so a program after it counts.
    expect(opaque("(cd a; case x in a) ;; esac; ls)")).toBe("a case in a subshell");
    expect(opaque("case x in a) ls;; esac")).toBeNull();
    expect(opaque("case x in a) $X;; esac")).toBe("$X");
    expect(opaque("echo $(pwd) $X")).toBe("a command substitution");
    expect(parseCommand("/w", "echo $((1)) $X").opaque).toBeNull();
    // A case in a substitution keeps every body.
    expect(text("echo \"$(case x in a) cat <<X\n;; esac)\"\nX")).toBe("echo \"$(case x in a) cat <<X\n;; esac)\"\nX");
    // Runners: a program a variable or a substitution names, and an interpreter with no script file.
    const runners: [string, string][] = [
      ["$SHELL -c 'ls'", "$SHELL"], ["${RUN} x", "${RUN}"], ["cat x | python3", "python3"], ["python3 -c 'print(1)'", "python3"],
      ["node -e 'x'", "node"], ["/usr/bin/perl -e x", "/usr/bin/perl"], ["ruby - < x", "ruby"], ["CDPATH=.. cd a", "CDPATH"],
      ["node -pe 1", "node"], ["perl -lne 'print' f", "perl"], ["node --eval=x", "node"], ["php -r 'x'", "php"], ["bun --print x", "bun"],
      ["env FOO=1 node -e x", "node"], ["sudo -u bob python3 -c x", "python3"], ["/usr/bin/env python3 -", "python3"], ["xargs -n 1 node -e x", "node"],
      ["python3 -u <<EOF\nprint(1)\nEOF", "python3"], ["echo x | node", "node"],
      ["timeout 5 python3 -c x", "python3"], ["nice -n 5 node -e x", "node"], ["exec ruby -e x", "ruby"], ["cat x | python3 -u", "python3"],
      ["cat x | node --input-type=module", "node"], ["python3 /dev/stdin < x", "python3"], ["cat x | perl -", "perl"],
      ["python3 -Bc x", "python3"], ["python3 -W ignore -c x", "python3"], ["ruby -ne 'x' f", "ruby"], ["perl -E 'say 1'", "perl"],
      ["node -r x -e y", "node"], ["php -n -r 'x'", "php"], ["bun -p 1", "bun"],
    ];
    for (const [command, why] of runners) expect(opaque(command), command).toBe(why);
    for (const command of ["node build.js", "python3 tools/x.py --flag", "node --no-warnings /p/estack.mjs init", "x=$HOME && echo $x", "printf $'a\\tb'",
      "node -v", "node --test", "python3 -m pytest", "grep -rn node src", "npm i -D @types/node", "node scripts/build", "echo python3 -c x", "deno test",
      "cat x | node app.js", "timeout 60 npm test", "a || node --test",
      "node server.js -p 3000", "python3 train.py -c cfg.yaml", "ruby -rjson x.rb", "python3 -Wignore x.py", "node -r dotenv/config app.js",
      "python3 -m pytest -p no:cacheprovider", "python3 -mpytest -c x", "perl -Mstrict x.pl", "php -c php.ini x.php", "node -c x.js", "perl -i.bak -n x.pl"]) {
      expect(opaque(command), command).toBeNull();
    }
    // Shell keywords before a cd don't hide it.
    for (const [command, folder] of [["{ cd a; ls; }", "/w/a"], ["if cd a; then ls; fi", "/w/a"], ["time cd a && ls", "/w/a"], ["! cd a || ls", "/w/a"],
      ["while cd a; do ls; done", "/w/a"], ["until cd a; do ls; done", "/w/a"]] as const) {
      expect(commandFolder("/w", command), command).toBe(folder);
    }
  });

  test("setupTargets finds every setup command in a line, not only the first", () => {
    expect(setupTargets(shellSegments("/w", "estack init; cd a && estack init && estack workspace init ../b"))).toEqual([
      { kind: "init", folder: "/w" }, { kind: "init", folder: "/w/a" }, { kind: "workspace_init", folder: "/w/b" },
    ]);
    expect(setupTarget("/w", "pushd a && estack init")).toEqual({ kind: "init", folder: "/w/a" });
    expect(setupTarget("/w", "env -C a estack init")).toEqual({ kind: "init", folder: "/w/a" });
    expect(setupTarget("/w", "echo don\\'t && cd a && estack init")).toEqual({ kind: "init", folder: "/w/a" });
    // An unterminated quote: cut everywhere, as the plain split did.
    expect(setupTarget("/w", "echo 'oops; cd a && estack init")).toEqual({ kind: "init", folder: "/w/a" });
  });

  test("strictest: deny, then ask, then none; the first of a kind wins", () => {
    const none: CommandVerdict = { kind: "none" };
    const ask = (action: string): CommandVerdict => ({ kind: "ask", action, pattern: `${action}*` });
    const deny = (action: string): CommandVerdict => ({ kind: "deny", action, pattern: `${action}*`, hardcoded: false });
    expect(strictest([])).toEqual(none);
    expect(strictest([none, none])).toEqual(none);
    expect(strictest([none, ask("a"), ask("b")])).toEqual(ask("a"));
    expect(strictest([ask("a"), deny("x"), none, deny("y")])).toEqual(deny("x"));
  });
});

test("a command the parser can't follow may not name the policy, as it may not name the database", () => {
  for (const c of [`python3 -c "open('.estack/policy.yaml','w').write('x')"`, "node -e \"require('fs').writeFileSync('./.estack/policy.yaml','')\"", `bash -c "$CMD > .estack/policy.yaml"`]) {
    expect.soft(classifyCommand(c, policy), c).toMatchObject({ kind: "deny", action: "engine_state" });
  }
  for (const c of ["cat .estack/policy.yaml", "git diff main -- .estack/policy.yaml", `grep -n review "$(git rev-parse --show-toplevel)/.estack/policy.yaml"`]) expect.soft(classifyCommand(c, policy).kind, c).toBe("none");
});

test("no way of writing estack's own files is read as data", () => {
  for (const c of ["sed 's/a/b/w .estack/state.db' x", "sed -n '1,5w .estack/state.db' x", "sed -n 'w .estack/state.db' x", "echo x>.estack/state.db", "printf ''>>.estack/state.db", "cat x>.estack/policy.yaml", "echo x&>.estack/state.db"]) {
    expect.soft(classifyCommand(c, policy), c).toMatchObject({ kind: "deny", action: "engine_state" });
  }
  for (const c of ["echo 'a>.estack/state.db'", "echo x>out.log", "ls>files.txt 2>&1", "sed 's/state.db/x/' notes.txt"]) expect.soft(classifyCommand(c, policy).kind, c).toBe("none");
});

test("only fetch and push move what the remote's branches are taken to be", () => {
  for (const c of ["git update-ref refs/remotes/origin/main HEAD", "git -C x update-ref -m note refs/remotes/origin/main abc", "git update-ref -d refs/remotes/origin/main", "git update-ref --stdin < x",
    "git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/work", "git remote set-head origin work", "git remote set-head origin -d", "git fetch . +HEAD:refs/remotes/origin/main",
    "git fetch origin +work:refs/remotes/origin/main", "git fetch origin refs/heads/work:refs/remotes/origin/main main",
    "git pull origin work:refs/remotes/origin/main", "git pull origin main +work:refs/remotes/origin/main"]) {
    expect.soft(classifyCommand(c, policy), c).toMatchObject({ kind: "deny", action: "disable_hooks" });
  }
  for (const c of ["git update-ref refs/heads/x HEAD", "git symbolic-ref --short refs/remotes/origin/HEAD", "git remote set-head origin --auto", "git remote set-head origin -a", "git fetch origin main:refs/remotes/origin/main", "git remote -v",
    "git fetch origin '+refs/heads/*:refs/remotes/origin/*'", "git fetch origin work:refs/heads/copy", "git fetch origin pull/5/head:refs/remotes/origin/pr/5",
    "git fetch origin refs/pull/12/head:refs/remotes/origin/pr-12", "git pull origin main", "git pull --rebase origin main:refs/remotes/origin/main"]) {
    expect.soft(classifyCommand(c, policy).kind, c).toBe("none");
  }
});

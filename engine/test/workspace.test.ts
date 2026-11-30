import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { initRepo } from "../src/policy";
import { FEATURE_KEY_RE, makeFeatureKey } from "../src/tasks";
import { EngineError } from "../src/types";
import {
  findWorkspace, initWorkspace, listMembers, memberOf, needsTaskReason, notSetUpReason, resolveRepo, suggestedDenyRules, targetOf, WORKSPACE_MARKER,
} from "../src/workspace";
import { makeRepo, tempDir } from "./helpers";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
const MARKER = "# This folder is an estack workspace (estack engine design, section 16).\nversion: 1\n";

/** A workspace folder with repos `a` (set up) and `b` (not), plus a plain folder `notes`. */
function makeWorkspace(): { ws: string; a: string; b: string } {
  const ws = realpathSync(tempDir("estack-ws-"));
  for (const n of ["a", "b"]) {
    const d = join(ws, n);
    mkdirSync(d);
    git(d, "init", "-b", "main");
    git(d, "config", "user.name", "T");
    git(d, "config", "user.email", "t@example.com");
    git(d, "commit", "--allow-empty", "-m", "init");
  }
  mkdirSync(join(ws, "notes"));
  initRepo(join(ws, "a"));
  writeFileSync(join(ws, WORKSPACE_MARKER), MARKER);
  return { ws, a: join(ws, "a"), b: join(ws, "b") };
}

const codeOf = (fn: () => unknown): EngineError => {
  try { fn(); } catch (e) { return e as EngineError; }
  throw new Error("did not throw");
};

test("members are the main checkouts one level down; a linked worktree folder belongs to its main checkout", () => {
  const { ws, a, b } = makeWorkspace();
  git(a, "worktree", "add", "-b", "feat", join(ws, "a-feat"));
  expect(listMembers(ws)).toEqual([
    { name: "a", root: a, set_up: true },
    { name: "b", root: b, set_up: false },
  ]);
  const t = targetOf(join(ws, "a-feat"));
  expect(t).toEqual({ kind: "repo", root: a, set_up: true });
  expect(resolveRepo(findWorkspace(ws)!, join(ws, "a-feat")).name).toBe("a");
});

test("targetOf throws NOT_A_REPO when git fails for another reason; the folder stays a member, and findWorkspace still finds the workspace", () => {
  const { ws, a, b } = makeWorkspace();
  // A broken config makes git exit 128 with "bad config line", not "not a git repository".
  writeFileSync(join(b, ".git", "config"), readFileSync(join(b, ".git", "config"), "utf8") + "[core\nbroken");
  const x = codeOf(() => targetOf(join(b, "src", "x.ts")));
  expect(x.code).toBe("NOT_A_REPO");
  expect(x.message).toContain("bad config");
  expect(targetOf(join(ws, "notes"))).toEqual({ kind: "outside" });
  // Membership is read from the folders, not from git, so a member whose git fails doesn't drop out.
  expect(listMembers(ws)).toEqual([{ name: "a", root: a, set_up: true }, { name: "b", root: b, set_up: false }]);
  expect(findWorkspace(ws)?.root).toBe(ws);
  expect(findWorkspace(b)?.root).toBe(ws);
});

test("listMembers runs no git: a member is a folder one level down whose .git is a folder", () => {
  const { ws, a, b } = makeWorkspace();
  git(a, "worktree", "add", "-b", "feat", join(ws, "a-feat"));
  // A separate git dir (as a submodule has) leaves a .git file, so that folder is no member, as before.
  execFileSync("git", ["init", "-q", "--separate-git-dir", join(tempDir("estack-gitdir-"), "sep.git"), join(ws, "sep")]);
  symlinkSync(tempDir("estack-elsewhere-"), join(ws, "elsewhere"));
  const bin = tempDir("estack-bin-");
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  let members;
  try { members = listMembers(ws); } finally { process.env.PATH = saved; }
  expect(members).toEqual([{ name: "a", root: a, set_up: true }, { name: "b", root: b, set_up: false }]);
  expect(memberOf({ root: ws, members: [] }, a)).toEqual({ name: "a", root: a, set_up: true });
  expect(memberOf({ root: ws, members: [] }, join(ws, "notes"))).toBeNull();
  expect(memberOf({ root: ws, members: [] }, join(ws, "sep"))).toBeNull();
  expect(memberOf({ root: ws, members: [] }, join(a, "src"))).toBeNull();
});

test("a folder that isn't a repository, and a marker inside a repository, are not members or workspaces", () => {
  const { ws } = makeWorkspace();
  expect(listMembers(ws).map((m) => m.name)).toEqual(["a", "b"]);
  expect(targetOf(join(ws, "notes"))).toEqual({ kind: "outside" });
  const repo = makeRepo();
  writeFileSync(join(repo, WORKSPACE_MARKER), MARKER);
  mkdirSync(join(repo, "sub"));
  expect(findWorkspace(repo)).toBeNull();
  expect(findWorkspace(join(repo, "sub"))).toBeNull();
});

test("findWorkspace finds the marker up to three folders above the start, and not four", () => {
  const { ws } = makeWorkspace();
  const three = join(ws, "notes", "x", "y");
  mkdirSync(three, { recursive: true });
  expect(findWorkspace(ws)?.root).toBe(ws);
  expect(findWorkspace(join(ws, "notes"))?.root).toBe(ws);
  expect(findWorkspace(three)?.root).toBe(ws);
  const four = join(three, "z");
  mkdirSync(four);
  expect(findWorkspace(four)).toBeNull();
  // A start that doesn't exist yet counts from its nearest existing folder.
  expect(findWorkspace(join(three, "not", "yet"))?.root).toBe(ws);
});

test("findWorkspace takes the outermost marked folder in reach, so a marker inside a workspace never re-homes a session (R28)", () => {
  const { ws, a } = makeWorkspace();
  mkdirSync(join(ws, "notes", "x"), { recursive: true });
  writeFileSync(join(ws, "notes", WORKSPACE_MARKER), MARKER);
  for (const start of [join(ws, "notes"), join(ws, "notes", "x"), ws, a]) expect(findWorkspace(start)?.root, start).toBe(ws);
  // Only markers in reach count: from four folders below the workspace, the outermost in reach is notes.
  const deep = join(ws, "notes", "x", "y", "z");
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(ws, "notes", "x", WORKSPACE_MARKER), MARKER);
  expect(findWorkspace(deep)?.root).toBe(join(ws, "notes"));
});

test("initWorkspace refuses a folder already inside another workspace, and stays idempotent on the workspace itself (R28)", () => {
  const { ws } = makeWorkspace();
  expect(initWorkspace(ws)).toMatchObject({ workspace: ws, created: false });
  const notes = join(ws, "notes");
  const nested = codeOf(() => initWorkspace(notes));
  expect(nested.code).toBe("BAD_INPUT");
  expect(nested.message).toBe(`${notes} is already inside the workspace ${ws}`);
  expect(existsSync(join(notes, WORKSPACE_MARKER))).toBe(false);
});

test("initWorkspace refuses a folder holding a workspace up to three levels below it, which its marker would take over", () => {
  const top = tempDir("estack-top-");
  const ws = join(top, "x", "y", "ws");
  mkdirSync(ws, { recursive: true });
  expect(initWorkspace(ws).created).toBe(true);
  for (const folder of [join(top, "x", "y"), join(top, "x"), top]) {
    const e = codeOf(() => initWorkspace(folder));
    expect(e.code, folder).toBe("BAD_INPUT");
    expect(e.message).toBe(`${folder} contains the workspace ${ws}; a marker here would take it over. Remove ${ws}'s marker first, or choose another folder`);
    expect(existsSync(join(folder, WORKSPACE_MARKER))).toBe(false);
  }
  expect(initWorkspace(ws)).toMatchObject({ workspace: ws, created: false });
  // Four levels down is out of the marker's reach. The scan doesn't look inside repositories, dot-folders or node_modules.
  const far = tempDir("estack-far-");
  for (const d of ["1/2/3/ws", "repo/ws", ".hidden/ws", "node_modules/ws"]) {
    mkdirSync(join(far, d), { recursive: true });
    writeFileSync(join(far, d, WORKSPACE_MARKER), MARKER);
  }
  git(join(far, "repo"), "init", "-q");
  // A workspace reached through a symlink isn't taken over: its sessions start from its real path.
  const linked = tempDir("estack-linked-");
  writeFileSync(join(linked, WORKSPACE_MARKER), MARKER);
  symlinkSync(linked, join(far, "link"));
  expect(initWorkspace(far).created).toBe(true);
  expect(findWorkspace(linked)?.root).toBe(linked);
});

test("a workspace reached through a symlinked path finds the same members", () => {
  const { ws } = makeWorkspace();
  const link = join(tempDir("estack-link-"), "ln");
  symlinkSync(ws, link);
  const found = findWorkspace(join(link, "a"));
  expect(found?.root).toBe(ws);
  expect(found?.members.map((m) => m.root)).toEqual([join(ws, "a"), join(ws, "b")]);
  expect(targetOf(join(link, "b", "file-not-yet.txt"))).toMatchObject({ kind: "repo", root: join(ws, "b") });
});

test("resolveRepo takes a member's name or a path inside it, and gives NO_REPO and NOT_SET_UP with the exact reason", () => {
  const { ws, a, b } = makeWorkspace();
  const w = findWorkspace(ws)!;
  expect(resolveRepo(w, "a").root).toBe(a);
  mkdirSync(join(a, "src"));
  expect(resolveRepo(w, join(a, "src")).root).toBe(a);
  expect(resolveRepo(w, "a/src").root).toBe(a);
  expect(codeOf(() => resolveRepo(w, "nope")).code).toBe("NO_REPO");
  expect(codeOf(() => resolveRepo(w, join(ws, "notes"))).code).toBe("NO_REPO");
  const e = codeOf(() => resolveRepo(w, "b"));
  expect(e.code).toBe("NOT_SET_UP");
  expect(e.message).toBe(`estack: not set up in ${b}. Agents can't change this repository from this session; setting it up is the owner's decision.`);
  expect(notSetUpReason(b)).toBe(e.message);
  expect(needsTaskReason(a)).toBe(`estack: needs a task in ${a}. This session can't start one there; do this work in a session started in that repository.`);
});

test("initWorkspace writes the marker once, refuses inside a repository, and lists members", () => {
  const ws = realpathSync(tempDir("estack-ws-init-"));
  const repo = join(ws, "r");
  mkdirSync(repo);
  git(repo, "init", "-b", "main");
  const first = initWorkspace(ws);
  expect(first).toMatchObject({ workspace: ws, created: true });
  expect(first.members).toEqual([{ name: "r", root: repo, set_up: false }]);
  expect(readFileSync(join(ws, WORKSPACE_MARKER), "utf8")).toBe(MARKER);
  writeFileSync(join(ws, WORKSPACE_MARKER), "version: 1\n# edited\n");
  expect(initWorkspace(ws).created).toBe(false);
  expect(readFileSync(join(ws, WORKSPACE_MARKER), "utf8")).toBe("version: 1\n# edited\n");
  const inside = codeOf(() => initWorkspace(repo));
  expect(inside.code).toBe("BAD_INPUT");
  expect(inside.message).toBe("a workspace is a folder that isn't inside a git repository");
  const missing = codeOf(() => initWorkspace(join(ws, "gone")));
  expect(missing.code).toBe("BAD_INPUT");
  expect(missing.message).toBe(`no such folder: ${join(ws, "gone")}`);
});

test("suggestedDenyRules names each member without estack", () => {
  const { ws } = makeWorkspace();
  expect(suggestedDenyRules(findWorkspace(ws)!)).toEqual(["Read(./b/**)"]);
});

test("makeFeatureKey is the title's slug plus six hex digits, and FEATURE_KEY_RE takes what it makes", () => {
  expect(makeFeatureKey("Shop Cart!", () => "a1b2c3")).toBe("shop-cart-a1b2c3");
  expect(makeFeatureKey("!!!", () => "a1b2c3")).toBe("feature-a1b2c3");
  expect(makeFeatureKey("Shop")).toMatch(/^shop-[0-9a-f]{6}$/);
  for (const title of ["Shop", "x".repeat(200), "--Ünïcode title--", "???"]) expect(makeFeatureKey(title), title).toMatch(FEATURE_KEY_RE);
  for (const ok of ["abc", "shop-cart", "0ab", "a".repeat(64)]) expect(FEATURE_KEY_RE.test(ok), ok).toBe(true);
  for (const bad of ["ab", "-abc", "Abc", "a_b_c", "a b c", "a".repeat(65), ""]) expect(FEATURE_KEY_RE.test(bad), bad).toBe(false);
});

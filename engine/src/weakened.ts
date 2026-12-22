import { basename, extname } from "node:path";
import { isTestFile } from "./duplicates";
import type { Engine } from "./engine";
import { defaultBranch, runBounded } from "./tasks";
import { EngineError, type Task } from "./types";

/** A file whose change can make the checks prove less, and how. */
export interface CheckChange { file: string; why: string }

const CI = /^(\.github\/(workflows|actions)\/|\.circleci\/|\.buildkite\/|(\.gitlab-ci\.yml|\.travis\.yml|azure-pipelines\.yml|bitbucket-pipelines\.yml|Jenkinsfile)$)/;
const TEST_CONFIG = /^((vitest|jest|playwright|cypress|karma)\.(config|workspace)\..+|\.mocharc.*|\.coveragerc|pytest\.ini|tox\.ini|conftest\.py|phpunit\.xml.*)$/;
const TEST_NAME = /(^|\/)(test_[^/]+\.py|[^/]+_(test|spec)\.\w+)$/;
const SKIPS = /(?<![\w.])(?:test|it|describe|suite)\.(?:skip|only|todo|fixme|skipIf|runIf|fails)\b|(?<![\w.])x(?:it|test|describe)\s*\(|@pytest\.mark\.(?:skip|xfail)|@unittest\.(?:skip|expectedFailure)|\bpytest\.skip\(|\bt\.Skip(?:f|Now)?\(|@(?:Disabled|Ignore)\b|#\[ignore/g;
const TESTS = /(?<![\w.])(?:test|it)(?:\.\w+)*\s*[(`]|^\s*(?:async )?def test\w*\(|^func Test\w*\(|@Test\b|#\[(?:\w+::)?test\]/gm;
const ASSERTIONS = /(?<![\w.])expect\s*[(.]|(?<!\w)assert\w*\s*[(.!]|^\s*assert\s/gm;
/** package.json keys that hold a test runner's settings. */
const PACKAGE_KEYS = ["jest", "vitest", "mocha", "ava", "c8", "nyc"];

const isTest = (f: string): boolean => isTestFile(f) || TEST_NAME.test(f);

/** The commit the branch's PR is compared with: where it left the default branch, else the task's base. */
export function prBase(e: Engine, t: Task, head: string): string {
  let main: string | null = null;
  try { main = defaultBranch(e, t.cwd); } catch (x) { if (!(x instanceof EngineError)) throw x; }
  if (main !== null) {
    for (const ref of [`refs/remotes/origin/${main}`, `refs/heads/${main}`]) {
      const r = runBounded(e, t.cwd, "git", ["merge-base", ref, head]);
      if (r.code === 0) return r.stdout.trim();
    }
  }
  return t.base_sha;
}

/** package.json: the scripts changed or removed, and changed runner settings. A script that is only added weakens nothing. */
function packageWhy(before: string, after: string): string | null {
  type Json = Record<string, unknown> & { scripts?: Record<string, unknown> };
  let a: Json, b: Json;
  try { a = JSON.parse(before) as Json; b = JSON.parse(after) as Json; } catch { return "could not be read, so its scripts may have changed"; }
  const scripts = Object.keys(a.scripts ?? {}).filter((k) => a.scripts![k] !== b.scripts?.[k]);
  const keys = PACKAGE_KEYS.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  const why = [...(scripts.length ? [`script(s) changed: ${scripts.join(", ")}`] : []), ...(keys.length ? [`test settings changed: ${keys.join(", ")}`] : [])];
  return why.length ? why.join("; ") : null;
}

/** pyproject.toml and setup.cfg: whether a pytest, coverage or tox section changed. */
function pythonWhy(before: string, after: string): string | null {
  const sections = (s: string) => s.split(/^(?=\[)/m).filter((x) => /^\[(tool[.:])?(pytest|coverage|tox)/.test(x)).map((x) => x.trim()).join("\n");
  return sections(before) === sections(after) ? null : "test configuration changed";
}

/** Added minus removed matches of each pattern, per file, from a diff without context. */
function testDeltas(diff: string): Map<string, { skips: number; tests: number; assertions: number }> {
  const out = new Map<string, { skips: number; tests: number; assertions: number }>();
  for (const section of diff.split(/^(?=diff --git )/m)) {
    const at = section.search(/^@@/m);
    if (at < 0) continue;
    const file = /^\+\+\+ b\/(.*?)\t?$/m.exec(section.slice(0, at))?.[1];
    if (!file) continue;
    const side = (sign: string) => section.slice(at).split("\n").filter((l) => l.startsWith(sign)).map((l) => l.slice(1)).join("\n");
    const plus = side("+"), minus = side("-");
    const delta = (p: RegExp) => (plus.match(p)?.length ?? 0) - (minus.match(p)?.length ?? 0);
    out.set(file, { skips: delta(SKIPS), tests: delta(TESTS), assertions: delta(ASSERTIONS) });
  }
  return out;
}

/**
 * What the branch's PR changes about how the work is checked: CI, test configuration, scripts, files the policy's
 * commands run, and tests deleted, skipped or thinned out. It reads the diff, so the agent does not get to judge.
 * A test whose expected value was changed is not caught.
 */
export function checkChanges(e: Engine, t: Task): CheckChange[] {
  const head = `refs/heads/${t.branch}`;
  const base = prBase(e, t, head);
  const git = (args: string[]) => {
    const r = runBounded(e, t.cwd, "git", args);
    if (r.code !== 0) throw new EngineError("BAD_EVIDENCE", `git could not compare ${t.branch} with ${base}: ${r.stderr.trim()}`);
    return r.stdout;
  };
  const at = (ref: string, f: string) => git(["show", `${ref}:${f}`]);
  const commands = Object.values(e.policy.commands).join(" ");
  const run = new Set(commands.split(/[\s;&|()"']+/).map((w) => w.replace(/^\.\//, "")).filter(Boolean));
  if (run.has("make")) run.add("Makefile");
  if (run.has("just")) run.add("justfile");

  const fields = git(["diff", "--name-status", "-M", "-z", base, head]).split("\0").filter((x) => x !== "");
  const changes: CheckChange[] = [], tests: string[] = [], testPaths: string[] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++][0];
    const old = fields[i++];
    const file = status === "R" || status === "C" ? fields[i++] : old;
    const flag = (why: string | null) => { if (why !== null) changes.push({ file, why }); };
    const name = basename(file);
    if (CI.test(file) || CI.test(old)) flag("CI configuration changed");
    else if (TEST_CONFIG.test(name) || TEST_CONFIG.test(basename(old))) flag("test configuration changed");
    else if (run.has(file) || run.has(old)) flag("run by the test or verify command");
    else if (name === "package.json" && status === "M") flag(packageWhy(at(base, file), at(head, file)));
    else if ((name === "pyproject.toml" || name === "setup.cfg") && status === "M") flag(pythonWhy(at(base, file), at(head, file)));
    else if (isTest(old) && status === "D") flag("test file deleted");
    else if (isTest(old) && !isTest(file)) flag(`moved from ${old}, no longer a test file`);
    else if (isTest(file) && extname(file) !== ".snap") { tests.push(file); testPaths.push(...new Set([old, file])); }
  }
  if (tests.length) {
    const deltas = testDeltas(git(["-c", "core.quotePath=false", "diff", "-M", "-U0", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", base, head, "--", ...testPaths]));
    for (const file of tests) {
      const d = deltas.get(file);
      if (!d) continue;
      if (d.skips > 0) changes.push({ file, why: `${d.skips} more skipped or focused test(s)` });
      else if (d.tests < 0) changes.push({ file, why: `${-d.tests} fewer test(s)` });
      else if (d.assertions < 0) changes.push({ file, why: `${-d.assertions} fewer assertion(s)` });
    }
  }
  return changes.sort((a, b) => (a.file < b.file ? -1 : 1));
}

export const listChanges = (changes: CheckChange[]): string => changes.map((c) => `- ${c.file}: ${c.why}`).join("\n");

/** Whether a PR description has a "Checks changed" section that names every file. */
export function namesChanges(body: string, changes: CheckChange[]): boolean {
  const from = /^#+[ \t]*checks changed\b.*$/im.exec(body);
  if (!from) return false;
  const section = body.slice(from.index + from[0].length).split(/^#+[ \t]/m)[0];
  return changes.every((c) => section.includes(c.file));
}

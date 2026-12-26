import { basename, extname } from "node:path";
import { isTestFile } from "./duplicates";
import type { Engine } from "./engine";
import { startedScripts } from "./match";
import { defaultBranch, runBounded } from "./tasks";
import { EngineError, type Task } from "./types";

/** A file whose change can make the checks prove less, and how. */
export interface CheckChange { file: string; why: string }

const CI = /^(\.github\/(workflows|actions)\/|\.circleci\/|\.buildkite\/|(\.gitlab-ci\.yml|\.travis\.yml|azure-pipelines\.yml|bitbucket-pipelines\.yml|Jenkinsfile)$)/;
const TEST_CONFIG = /^((vitest|jest|playwright|cypress|karma)\.(config|workspace)\..+|\.mocharc.*|\.coveragerc|pytest\.ini|tox\.ini|conftest\.py|phpunit\.xml.*)$/;
const TEST_NAME = /(^|\/)(test_[^/]+\.py|[^/]+_(test|spec)\.\w+)$/;
const SKIPS = /(?<![\w.])(?:test|it|describe|suite)(?:\.\w+)*\.(?:skip|only|todo|fixme|skipIf|runIf|fails)\b|(?<![\w.])x(?:it|test|describe)\s*\(|(?<![\w.])(?:skip|todo|only)\s*:\s*(?:true\b|["'`])|(?<![\w.])(?:ctx|context|testContext|this|t)\.(?:skip|todo)\s*\(|@pytest\.mark\.(?:skip|xfail)|@unittest\.(?:skip|expectedFailure)|\bpytest\.skip\(|\bt\.Skip(?:f|Now)?\(|@(?:Disabled|Ignore)\b|#\[ignore/g;
const TESTS = /(?<![\w.])(?:test|it)(?:\.\w+)*\s*[(`]|^\s*(?:async )?def test\w*\(|^func Test\w*\(|@Test\b|#\[(?:\w+::)?test\]/gm;
const ASSERTIONS = /(?<![\w.])expect\s*[(.]|(?<!\w)assert\w*\s*[(.!]|^\s*assert\s/gm;
/** package.json keys that hold a test runner's settings. */
const PACKAGE_KEYS = ["jest", "vitest", "mocha", "ava", "c8", "nyc"];

/** A description such as an OpenAPI file, which only looks like a test by its name. */
const SPEC_DATA = /\.spec\.(ya?ml|json)$/i;

export const isTest = (f: string): boolean => (isTestFile(f) && !SPEC_DATA.test(f)) || TEST_NAME.test(f);

/** The commit the branch's PR is compared with: where it left the branch it goes into (`into`, else the default branch), else the task's base. */
export function prBase(e: Engine, t: Task, head: string, into?: string): string {
  const branches = into === undefined ? [] : [into];
  try { branches.push(defaultBranch(e, t.cwd)); } catch (x) { if (!(x instanceof EngineError)) throw x; }
  for (const name of branches) {
    for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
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

/** The languages with C-style comments (two slashes, or slash and star), and those whose comments start with `#`. */
const SLASH = new Set(["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue", "svelte", "go", "java", "kt", "kts", "scala", "groovy", "swift", "rs", "c", "cc", "cpp", "h", "hpp", "cs", "php", "dart"]);
const HASH = new Set(["py", "rb", "sh", "bash", "ex", "exs", "pl", "r"]);

/** A source text without its comments (and Python's triple-quoted strings), so a test or assertion that is commented out does not count. */
export function uncommented(text: string, file: string): string {
  const ext = extname(file).slice(1).toLowerCase(), slash = SLASH.has(ext), hash = HASH.has(ext);
  if (!slash && !hash) return text;
  let out = "";
  let i = 0;
  const to = (at: number) => (at < 0 ? text.length : at);
  // Where a value can start, a slash opens a regular expression; after one it divides.
  const expression = () => /(?:^|[=(,:[!&|?{};+*%~^<>-]|\b(?:return|typeof|case|in|of|do|else|void|delete|throw|new|yield|await))\s*$/.test(out.slice(-24));
  const closing = (at: number) => {   // the slash that ends the regular expression at `at`, past escapes and [classes], or -1
    for (let k = at + 1, set = false; k < text.length && text[k] !== "\n"; k++) {
      if (text[k] === "\\") k++;
      else if (text[k] === "/" && !set) return k;
      else if (text[k] === "[" || text[k] === "]") set = text[k] === "[";
    }
    return -1;
  };
  while (i < text.length) {
    const c = text[i];
    if (c === "\\") {   // an escape, also in a regular expression, where an escaped slash starts no comment
      out += text.slice(i, i + 2);
      i += 2;
    } else if (ext === "py" && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      i = to(text.indexOf(text.slice(i, i + 3), i + 3)) + 3;
    } else if ((slash && text.startsWith("//", i)) || (hash && c === "#")) {
      i = to(text.indexOf("\n", i));
    } else if (slash && text.startsWith("/*", i)) {
      i = to(text.indexOf("*/", i + 2)) + 2;
    } else if (slash && c === "/" && expression() && closing(i) > 0) {
      const end = closing(i);
      out += text.slice(i, end + 1);
      i = end + 1;
    } else if (c === '"' || c === "'" || c === "`") {
      // A string is kept whole. A quote that isn't closed on its line (an apostrophe in text) opens none.
      let end = i + 1;
      while (end < text.length && text[end] !== c && (c === "`" || text[end] !== "\n")) end += text[end] === "\\" ? 2 : 1;
      out += text.slice(i, end + 1);
      i = end + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** How many more matches of each pattern a file has after a change than before, from a diff that shows whole files. */
function testDeltas(diff: string): Map<string, { skips: number; tests: number; assertions: number }> {
  const out = new Map<string, { skips: number; tests: number; assertions: number }>();
  for (const section of diff.split(/^(?=diff --git )/m)) {
    const at = section.search(/^@@/m);
    if (at < 0) continue;
    const file = /^\+\+\+ b\/(.*?)\t?$/m.exec(section.slice(0, at))?.[1];
    if (!file) continue;
    const lines = section.slice(at).split("\n");
    const side = (sign: string) => uncommented(lines.filter((l) => l[0] === sign || l[0] === " ").map((l) => l.slice(1)).join("\n"), file);
    const after = side("+"), before = side("-");
    const delta = (p: RegExp) => (after.match(p)?.length ?? 0) - (before.match(p)?.length ?? 0);
    out.set(file, { skips: delta(SKIPS), tests: delta(TESTS), assertions: delta(ASSERTIONS) });
  }
  return out;
}

/**
 * What the branch's PR changes about how the work is checked: CI, test configuration, scripts, files the policy's
 * commands run, and tests deleted, skipped, commented out or thinned out. It reads the diff, so the agent does not get
 * to judge. A test whose expected value was changed is not caught.
 */
export function checkChanges(e: Engine, t: Task, into?: string): CheckChange[] {
  const head = `refs/heads/${t.branch}`;
  const base = prBase(e, t, head, into);
  const git = (args: string[]) => {
    const r = runBounded(e, t.cwd, "git", args);
    if (r.code !== 0) throw new EngineError("BAD_EVIDENCE", `git could not compare ${t.branch} with ${base}: ${r.stderr.trim()}`);
    return r.stdout;
  };
  const at = (ref: string, f: string) => git(["show", `${ref}:${f}`]);
  // Every file a command names, and the scripts it starts: after a `cd`, one has another name than the command says.
  const run = new Set(Object.values(e.policy.commands).flatMap((c) =>
    [...c.split(/[\s;&|()"']+/).map((w) => w.replace(/^\.\//, "")).filter(Boolean), ...startedScripts(t.cwd, c)]));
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
    const deltas = testDeltas(git(["-c", "core.quotePath=false", "diff", "-M", "-U1000000", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", base, head, "--", ...testPaths]));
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

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Engine } from "./engine";
import { startedScripts } from "./match";
import { HOOK_GIT_TIMEOUT_MS, runBounded } from "./tasks";

/**
 * A script that a run's command started: its content right before the start as a sha256, null when nobody could read it, and
 * `after`, the content after the end, only when that was another.
 */
export interface Script { file: string; sha256: string | null; after?: string | null }

/** Larger than any script. */
const TOO_BIG = 5_000_000;
const hash = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

/**
 * The content of each script the command starts, as the run in `cwd` finds it: through links, whatever its date or mode. Null
 * for one that can't be read, and for a compiled program: that is built anew with the work, so its content says nothing.
 */
export function readScripts(cwd: string, command: string): Map<string, string | null> {
  return new Map(startedScripts(cwd, command).map((file) => {
    try {
      const path = resolve(cwd, file), is = statSync(path), text = is.isFile() && is.size < TOO_BIG ? readFileSync(path) : null;
      return [file, text === null || text.includes(0) ? null : hash(text)];
    } catch { return [file, null]; }
  }));
}

/** What a run was made with, from the scripts right before its start and after its end. */
export const scriptsOf = (before: Map<string, string | null>, after: Map<string, string | null>): Script[] =>
  [...before].map(([file, sha256]) => { const now = after.get(file) ?? null; return { file, sha256, ...(now === sha256 ? {} : { after: now }) }; });

/** A script's content in a run as one word. A yes of the owner is for exactly this. */
const printOf = (s: Script): string => (s.after === undefined ? `${s.sha256}` : `${s.sha256} then ${s.after}`);

/** The contents of a script that the owner was asked about in a push (`ask`), or said yes to (`approved`). */
const writtenIn = (e: Engine, kind: "ask" | "approved", file: string): Set<string> => new Set((e.db.prepare(
  "SELECT s.value script FROM events x, json_each(x.payload_json, '$.scripts') s WHERE x.kind = ? AND json_extract(s.value, '$.file') = ?",
).all(kind, file) as { script: string }[]).map((r) => printOf(JSON.parse(r.script) as Script)));

/**
 * Whether a run was made with a script that the owner doesn't know. They know the content it had when its content was first
 * written down in this repository, and each one they said yes to, in a push whose question named it. What came in between
 * never counts, or the first run after a change would use the change up. A row of an older engine has no content.
 */
function isNew(e: Engine, s: Script): boolean {
  const seen = writtenIn(e, "approved", s.file);
  if (seen.has(printOf(s))) return false;
  // Another content after the end than before the start: nobody knows which one ran.
  if (s.after !== undefined && s.sha256 !== null) return true;
  // One that couldn't be read at the start is judged by what was there at the end.
  const now = s.after ?? s.sha256;
  const first = (e.db.prepare(
    `SELECT json_extract(s.value, '$.sha256') sha FROM evidence v, json_each(v.payload_json, '$.scripts') s
     WHERE v.kind = 'command' AND json_extract(s.value, '$.file') = ? AND json_extract(s.value, '$.sha256') IS NOT NULL ORDER BY v.id LIMIT 1`,
  ).get(s.file) as { sha: string } | undefined)?.sha;
  return first !== undefined && now !== first && !(now !== null && seen.has(now));
}

/** The policy's own command for verify, named beside the scripts: `true` in its place empties the check as well. */
const COMMAND = "commands.verify in .estack/policy.yaml";

/** What of a run the owner doesn't know yet: its scripts, and for a verify its command (`verify`). */
export function newScripts(e: Engine, scripts: Script[], verify?: string): Script[] {
  const out = scripts.filter((s) => isNew(e, s));
  if (verify === undefined) return out;
  const command: Script = { file: COMMAND, sha256: hash(verify) }, first = e.db.prepare(
    "SELECT json_extract(payload_json, '$.command') command FROM evidence WHERE step = 'verify' AND kind = 'command' AND json_type(payload_json, '$.scripts') IS NOT NULL ORDER BY id LIMIT 1",
  ).get() as { command: string } | undefined;
  return first === undefined || first.command === verify || writtenIn(e, "approved", COMMAND).has(printOf(command)) ? out : [...out, command];
}

/** What a row says about its scripts: true when something is new to the owner, false when all are the ones they know, null when nobody could look: the command names none, or one can't be read. */
export const scriptChanged = (scripts: Script[], changed: Script[]): boolean | null =>
  changed.length > 0 ? true : scripts.length === 0 || scripts.some((s) => s.sha256 === null) ? null : false;

/** Whether a run was made with exactly the scripts that are there now. One that nobody could read is never the same. */
export const sameScripts = (ran: Script[], now: Map<string, string | null>): boolean =>
  ran.length === now.size && ran.every((s) => s.sha256 !== null && s.after === undefined && s.sha256 === now.get(s.file));

/** The scripts by name, each once, with what is special about one. */
const named = (scripts: Script[]): string => [...new Set(scripts.map((s) =>
  s.after !== undefined && s.sha256 !== null ? `${s.file} changed while it ran` : (s.after ?? s.sha256) === null ? `${s.file} can't be read any more` : s.file))].join(", ");

/**
 * What the owner doesn't know yet of the checks behind this commit: of its newest passing verify, in whatever task, and of the
 * scripts that only the task's test runs, or nobody would ever ask about those. That test may have run on an earlier commit.
 * A verify of an older engine keeps its pass.
 */
export function newScriptsOn(e: Engine, sha: string, task_id: number | null): { verify: Script[]; test: Script[] } {
  type Run = { command: string; scripts?: Script[] };
  const newest = (where: string, value: string | number): Run | undefined => {
    const row = e.db.prepare(`SELECT payload_json p FROM evidence WHERE kind = 'command' AND ok = 1 AND ${where} ORDER BY id DESC LIMIT 1`).get(value) as { p: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.p) as Run;
  };
  const verify = newest("step = 'verify' AND json_extract(payload_json, '$.head_sha') = ?", sha), ran = verify?.scripts;
  if (verify === undefined || ran === undefined) return { verify: [], test: [] };
  const test = task_id === null ? undefined : newest("step = 'test' AND task_id = ?", task_id);
  return { verify: newScripts(e, ran, verify.command), test: newScripts(e, (test?.scripts ?? []).filter((s) => !ran.some((x) => x.file === s.file))) };
}

/**
 * The same for every commit that a push takes along by these names, as git reads them: `v1`, `HEAD`, a tag's own object, or
 * `refs/tags/*` for all of them. There can be thousands, so only those with a verify are looked at. A name comes from the
 * command, so one with a dash in front, which no name has, is left out: `--output=<file>` would write that file.
 */
export function newScriptsBehind(e: Engine, dir: string, names: string[], task_id: number | null): Script[] {
  const revs = names.filter((n) => !n.startsWith("-")).map((n) => (n.includes("*") ? `--glob=${n}` : n));
  const r = runBounded(e, dir, "git", ["rev-list", "--no-walk", ...revs], HOOK_GIT_TIMEOUT_MS);
  const verified = new Set((e.db.prepare("SELECT DISTINCT json_extract(payload_json, '$.head_sha') sha FROM evidence WHERE step = 'verify' AND ok = 1").all() as { sha: string | null }[]).map((v) => v.sha));
  return r.stdout.split("\n").filter((sha) => verified.has(sha)).flatMap((sha) => Object.values(newScriptsOn(e, sha, task_id)).flat());
}

/**
 * What the answer and the question say about them. The owner may have changed the script themselves, so it claims no more than
 * that they haven't said yes to it. In a question "verify passed on" doesn't follow: the studio makes a line of it that says the
 * checks are fine.
 */
export const changedCheck = (scripts: Script[]): string => `the check itself was changed (${named(scripts)}), and the owner hasn't said yes to that yet`;

/** The same for the question at a push of this commit, with what passed like that. Only verify is known to have run on exactly this commit. */
export const changedPass = (sha: string, { verify, test }: ReturnType<typeof newScriptsOn>): string => (verify.length === 0
  ? `${changedCheck(test)}. Commit ${sha} passed verify, and the task's test passed in that form`
  : `${changedCheck(verify)}. It passed on ${sha} in that form${test.length ? `. The task's test passed with a changed script too (${named(test)})` : ""}`);

/**
 * The scripts that a push would take along without anybody having been asked about them. A push that was asked about runs only
 * because the owner said yes, and that is written down when it has ended, so here the question has to be enough. After a no
 * that leaves a gap: a push hidden in a script looks the same.
 */
export const unasked = (e: Engine, scripts: Script[]): Script[] => scripts.filter((s) => !writtenIn(e, "ask", s.file).has(printOf(s)));

import { isTestFile } from "./duplicates";
import type { Engine } from "./engine";
import { pathMatches } from "./match";
import { logEvent, runBounded, tx } from "./tasks";
import { EngineError, type Actor, type Task } from "./types";
import { prBase, type CheckChange } from "./weakened";

const git = (e: Engine, t: Task, args: string[]): string => {
  const r = runBounded(e, t.cwd, "git", args);
  if (r.code !== 0) throw new EngineError("BAD_EVIDENCE", `git could not read what ${t.branch} changes: ${r.stderr.trim()}`);
  return r.stdout;
};
const filesBetween = (e: Engine, t: Task, from: string, to: string): string[] =>
  git(e, t, ["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean);

/** The files of the branch's PR that match the policy's `review_paths`, tests and prose aside. Weakened checks are named in the PR instead (spec 20). */
export function riskyChanges(e: Engine, t: Task): CheckChange[] {
  const patterns = e.policy.review_paths;
  if (patterns.length === 0) return [];
  const head = `refs/heads/${t.branch}`;
  const out: CheckChange[] = [];
  for (const f of filesBetween(e, t, prBase(e, t, head), head)) {
    if (isTestFile(f) || /\.(md|mdx|txt|rst)$/i.test(f)) continue;
    const p = patterns.find((x) => pathMatches(f.toLowerCase(), x.toLowerCase()));
    if (p !== undefined) out.push({ file: f, why: `matches ${p} in review_paths` });
  }
  return out;
}

/**
 * The risky files no approval covers yet. An approval covers the commit it was given on, so only risky files changed since
 * then need another look. An approval that says nothing about what was checked does not count, and the owner's skip does.
 */
export function reviewNeeded(e: Engine, t: Task): CheckChange[] {
  const steps = e.db.prepare("SELECT name, status FROM steps WHERE task_id = ?").all(t.id) as { name: string; status: string }[];
  if (!steps.some((s) => s.name === "pr") || steps.some((s) => s.name === "review" && s.status === "skipped")) return [];
  const risky = riskyChanges(e, t);
  if (risky.length === 0) return [];
  const rows = e.db.prepare("SELECT payload_json FROM evidence WHERE task_id = ? AND step = 'review' AND ok = 1 ORDER BY id DESC").all(t.id) as { payload_json: string }[];
  const last = rows.map((r) => JSON.parse(r.payload_json) as { head_sha?: unknown; findings?: unknown })
    .find((p) => typeof p.head_sha === "string" && typeof p.findings === "string" && p.findings.trim() !== "");
  if (!last) return risky;
  const since = new Set(filesBetween(e, t, last.head_sha as string, `refs/heads/${t.branch}`));
  return risky.filter((c) => since.has(c.file));
}

/** Give the task an open `review` step before its `pr` step: added when its type has none, opened again when it was done. */
export function requireReview(e: Engine, t: Task, files: CheckChange[], actor: Actor): void {
  tx(e, () => {
    const step = e.db.prepare("SELECT status FROM steps WHERE task_id = ? AND name = 'review'").get(t.id) as { status: string } | undefined;
    if (step && step.status !== "done") return;
    if (step) e.db.prepare("UPDATE steps SET status = 'pending', done_at = NULL WHERE task_id = ? AND name = 'review'").run(t.id);
    else {
      const pr = e.db.prepare("SELECT ordinal FROM steps WHERE task_id = ? AND name = 'pr'").get(t.id) as { ordinal: number };
      e.db.prepare("UPDATE steps SET ordinal = ordinal + 1 WHERE task_id = ? AND ordinal >= ?").run(t.id, pr.ordinal);
      e.db.prepare("INSERT INTO steps (task_id, name, ordinal, status) VALUES (?, 'review', ?, 'pending')").run(t.id, pr.ordinal);
    }
    logEvent(e, actor, "review_required", t.id, { files: files.map((f) => f.file).slice(0, 50), reopened: step !== undefined });
  });
}

export const reviewNote = (files: CheckChange[]): string =>
  "an agent that did not write this must review it before the task closes. Dispatch the estack-code-reviewer agent with the task id, the worktree path and these files; "
  + `it records step review with complete_step, and its findings say what it checked. The push and the PR need not wait for it:\n${files.map((f) => `- ${f.file}: ${f.why}`).join("\n")}`;

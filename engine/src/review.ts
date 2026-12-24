import { basename } from "node:path";
import type { Engine } from "./engine";
import { pathMatches } from "./match";
import { iso, logEvent, ownsTask, runBounded, tx } from "./tasks";
import { EngineError, actorId, type Actor, type Task } from "./types";
import { isTest, prBase, type CheckChange } from "./weakened";

const git = (e: Engine, t: Task, args: string[]): string => {
  const r = runBounded(e, t.cwd, "git", args);
  if (r.code !== 0) throw new EngineError("BAD_EVIDENCE", `git could not read what ${t.branch} changes: ${r.stderr.trim()}`);
  return r.stdout;
};
const filesBetween = (e: Engine, t: Task, from: string, to: string): string[] =>
  git(e, t, ["diff", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean);
const exists = (e: Engine, t: Task, sha: string): boolean => runBounded(e, t.cwd, "git", ["cat-file", "-e", `${sha}^{commit}`]).code === 0;

const NO_REVIEW = /\.(md|rst|lock|png|jpe?g|gif|webp|ico|pdf)$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|bun\.lockb|go\.sum)$|^docs\/.*\.svg$/i;
/** Text files that decide what is installed or built. Every other .txt is prose. */
const TXT_CODE = /(^|\/)(((requirements|constraints)([-_.][^/]*)?|CMakeLists)\.txt|requirements\/[^/]+\.txt)$/i;
const isProse = (f: string): boolean => NO_REVIEW.test(f) || (/\.txt$/i.test(f) && !TXT_CODE.test(f));

/** Whether an entry of `review_paths` names a file: a pattern, or without a wildcard the file or folder itself and all that is in it. `.` and `/` are all of it. */
function inReview(file: string, entry: string): boolean {
  const f = file.toLowerCase(), p = entry.toLowerCase().replace(/^(\.?\/)+|\/+$/g, "");
  return p === "" || p === "." || (/[*?]/.test(p) ? pathMatches(f, p) : f === p || f.startsWith(`${p}/`));
}

/** The entries of `review_paths` that name no file of the branch: a wrong path would turn the review off with nobody noticing. */
export function idleReviewPaths(e: Engine, t: Task): string[] {
  const entries = e.policy.review_paths.filter((x) => x !== "**");
  if (entries.length === 0) return [];
  const files = git(e, t, ["ls-tree", "-r", "-z", "--name-only", "--full-tree", `refs/heads/${t.branch}`]).split("\0").filter(Boolean);
  return entries.filter((x) => !files.some((f) => inReview(f, x)));
}

/** The files of the branch's PR that need a review: those in the policy's `review_paths`. Changes only to tests, prose or lockfiles don't; a weakened test is named in the PR (spec 20). */
export function codeChanges(e: Engine, t: Task, base?: string): CheckChange[] {
  const entries = e.policy.review_paths;
  if (entries.length === 0) return [];
  const head = `refs/heads/${t.branch}`;
  const out: CheckChange[] = [];
  for (const f of filesBetween(e, t, prBase(e, t, head, base), head)) {
    if (isTest(f) || isProse(f)) continue;
    const p = entries.find((x) => inReview(f, x));
    if (p !== undefined) out.push({ file: f, why: p === "**" ? "changed" : `changed, matches ${p} in review_paths` });
  }
  return out;
}

/** The reviews of the branch, newest first, whichever task on it they were given for: follow-up work is a new task on the same branch. */
function verdicts(e: Engine, t: Task): { ok: boolean; sha: string | null }[] {
  const rows = e.db.prepare(
    "SELECT v.ok, v.payload_json FROM evidence v JOIN tasks t ON t.id = v.task_id WHERE v.step = 'review' AND (t.id = ? OR (t.branch = ? AND t.branch <> '')) ORDER BY v.id DESC",
  ).all(t.id, t.branch) as { ok: number; payload_json: string }[];
  return rows.map((r) => {
    const p = JSON.parse(r.payload_json) as { head_sha?: unknown; findings?: unknown };
    // An approval that says nothing about what was checked does not count.
    return { ok: r.ok === 1, sha: typeof p.head_sha === "string" && typeof p.findings === "string" && p.findings.trim() !== "" ? p.head_sha : null };
  });
}

/** The files of `changed` that differ between a commit a reviewer read and the branch as it is. All of them when that commit is gone. */
export function changedSince(e: Engine, t: Task, sha: string, changed: CheckChange[]): CheckChange[] {
  if (!exists(e, t, sha)) return changed;
  const since = new Set(filesBetween(e, t, sha, `refs/heads/${t.branch}`));
  return changed.filter((c) => since.has(c.file));
}

/**
 * The code changes no approval covers yet. An approval covers the commit its reviewer read, so only files changed since
 * then need another look. After a review that asked for changes, an approval of an older commit no longer settles
 * anything, or what that reviewer asked for would be lost with the next approval of another file. The owner's skip does.
 */
export function reviewNeeded(e: Engine, t: Task, base?: string): CheckChange[] {
  const steps = e.db.prepare("SELECT name, status FROM steps WHERE task_id = ?").all(t.id) as { name: string; status: string }[];
  if (!steps.some((s) => s.name === "pr") || steps.some((s) => s.name === "review" && s.status === "skipped")) return [];
  const changed = codeChanges(e, t, base);
  if (changed.length === 0) return [];
  const all = verdicts(e, t), last = all.find((v) => v.ok && v.sha !== null);
  if (!last) return changed;
  // Two reviewers can read at once: only an approval of the commit "changes" was said about, or a later one, answers it.
  const asked = all.findIndex((v) => !v.ok), about = asked < 0 ? null : all[asked].sha;
  const before = (a: string, b: string) => runBounded(e, t.cwd, "git", ["merge-base", "--is-ancestor", a, b]).code === 0;
  const answered = asked < 0 || all.slice(0, asked).some((v) => v.ok && v.sha !== null && (about === null || before(about, v.sha) || !before(about, `refs/heads/${t.branch}`)));
  return answered ? changedSince(e, t, last.sha!, changed) : changed;
}

/** Give the task an open `review` step before its `pr` step: added when its type has none, opened again when it was done, moved when it comes too late. */
export function requireReview(e: Engine, t: Task, files: CheckChange[], actor: Actor): void {
  tx(e, () => {
    const step = e.db.prepare("SELECT status, ordinal FROM steps WHERE task_id = ? AND name = 'review'").get(t.id) as { status: string; ordinal: number } | undefined;
    const pr = e.db.prepare("SELECT ordinal FROM steps WHERE task_id = ? AND name = 'pr'").get(t.id) as { ordinal: number };
    const late = step !== undefined && step.ordinal > pr.ordinal;
    if (step && !late && step.status !== "done") return;
    if (!step || late) e.db.prepare("UPDATE steps SET ordinal = ordinal + 1 WHERE task_id = ? AND ordinal >= ? AND name <> 'review'").run(t.id, pr.ordinal);
    if (step) e.db.prepare("UPDATE steps SET status = 'pending', done_at = NULL, ordinal = ? WHERE task_id = ? AND name = 'review'").run(late ? pr.ordinal : step.ordinal, t.id);
    else e.db.prepare("INSERT INTO steps (task_id, name, ordinal, status) VALUES (?, 'review', ?, 'pending')").run(t.id, pr.ordinal);
    logEvent(e, actor, "review_required", t.id, { files: files.map((f) => f.file).slice(0, 50), reopened: step?.status === "done" });
  });
}

/** Open a `review` step that was done again, because a reviewer asked for changes. Call inside a transaction. */
export function reopenReview(e: Engine, t: Task, actor: Actor): void {
  const r = e.db.prepare("UPDATE steps SET status = 'pending', done_at = NULL WHERE task_id = ? AND name = 'review' AND status = 'done'").run(t.id);
  if (r.changes > 0) logEvent(e, actor, "review_required", t.id, { files: [], reopened: true });
}

/**
 * Close an open `review` step when nothing is left to review (reviewNeeded is empty): the branch changes no such code any
 * more, or what no approval covered was taken back. With an approval in this task it is done, as before. Without one, a
 * step the engine added goes, and a type's own stays: that asks for a review of the task whatever it changes.
 */
export function settleReview(e: Engine, t: Task, actor: Actor): void {
  // A worker's task has no pr step, so the engine never asks for its review and reviewNeeded says nothing about it.
  if (!e.db.prepare("SELECT 1 FROM steps WHERE task_id = ? AND name = 'pr'").get(t.id)) return;
  tx(e, () => {
    const open = "task_id = ? AND name = 'review' AND status NOT IN ('done','skipped')";
    if (e.db.prepare("SELECT 1 FROM evidence WHERE task_id = ? AND step = 'review' AND ok = 1 LIMIT 1").get(t.id)) {
      const done = e.db.prepare(`UPDATE steps SET status = 'done', done_at = ? WHERE ${open}`).run(iso(e), t.id);
      if (done.changes > 0) logEvent(e, actor, "step_done", t.id, { step: "review", kind: "review", closed: false });
    } else if (!e.policy.task_types[t.type]?.includes("review")) {
      const gone = e.db.prepare(`DELETE FROM steps WHERE ${open}`).run(t.id);
      if (gone.changes > 0) logEvent(e, actor, "review_dropped", t.id, {});
    }
  });
}

/** Remember an actor as an author of the task's change, once: it was let edit in the task's worktree, or committed there. */
export function noteAuthor(e: Engine, task_id: number, actor: Actor): void {
  const known = e.db.prepare("SELECT 1 FROM events WHERE kind = 'wrote_code' AND task_id = ? AND actor = ? LIMIT 1").get(task_id, actorId(actor));
  if (!known) logEvent(e, actor, "wrote_code", task_id, {});
}

/**
 * Why this actor may not review the task, or null. A reviewer had no hand in the change: not the session that runs the
 * task, which plans and steers it, nor any agent that started it, edited or committed in its worktree or recorded a
 * commit for it: in this task, in an earlier one on the same branch, or as a worker on a part of either. A withdrawn part
 * counts too, since its commits can be picked into the change all the same.
 */
export function notAReviewer(e: Engine, t: Task, actor: Actor): string | null {
  if (actor.session_id === "unknown" && actor.agent_id === undefined) return "review needs a reviewer identity";
  if (actor.agent_id === undefined && ownsTask(e, actor.session_id, t.id)) {
    return `a review must come from a different agent than the author, and this session runs task #${t.id}: dispatch ${REVIEWER}`;
  }
  const wrote = e.db.prepare(
    `WITH RECURSIVE part(id) AS (SELECT id FROM tasks WHERE id = ?1 OR (branch = ?2 AND branch <> '')
       UNION SELECT c.id FROM tasks c JOIN part p ON c.parent_id = p.id)
     SELECT 1 FROM tasks t WHERE t.id IN (SELECT id FROM part) AND (t.created_by = ?3
       OR EXISTS (SELECT 1 FROM evidence v WHERE v.task_id = t.id AND v.kind = 'commit' AND v.recorded_by = ?3)
       OR EXISTS (SELECT 1 FROM events x WHERE x.kind = 'wrote_code' AND x.task_id = t.id AND x.actor = ?3)) LIMIT 1`,
  ).get(t.id, t.branch, actorId(actor));
  return wrote ? "a review must come from a different agent than the author, and this one worked on the change" : null;
}

/** The agent to dispatch, under the name the Agent tool knows it by. */
export const REVIEWER = "estack:estack-code-reviewer";

export const reviewNote = (e: Engine, t: Task, files: CheckChange[]): string =>
  `an agent that did not write this must review it before the task closes. Dispatch ${REVIEWER} with the task id (#${t.id}${e.repo ? `, repo ${basename(e.repo.root)}` : ""}), the worktree path and these files; `
  + `it records step review with complete_step, names the commit it read and says in its findings what it checked. The push and the PR need not wait for it:\n${files.slice(0, 15).map((f) => `- ${f.file}`).join("\n")}${files.length > 15 ? `\n- and ${files.length - 15} more` : ""}`;

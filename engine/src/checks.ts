import { ensureDuplicateCheck, openDuplicates } from "./duplicates";
import type { Engine } from "./engine";
import { removeOnClose } from "./claims";
import { recordOutcomes } from "./outcomes";
import { bothEnds, countLines, hiddenFailures } from "./output";
import { finishStep, getTask, insertEvidence, logEvent, runBounded, tx, type TaskView } from "./tasks";
import { EngineError, STEP_EVIDENCE, type Actor } from "./types";
import { idleReviewPaths, requireReview, reviewNeeded, reviewNote, settleReview } from "./review";
import { checkChanges, listChanges, type CheckChange } from "./weakened";

export const DEFAULT_CHECK_TIMEOUT_MS = 600_000;
/**
 * `review_needed`: changed files no other agent has approved yet. `checks_changed`: what this branch changes about its own
 * checks, on a passing verify. `flaky`: this verify passed on a commit an earlier run failed on. `covered`: the lines in
 * which the output says how much ran, or that it gives no number. `note`: what the agent should do about the result.
 */
export interface CheckResult {
  ok: boolean; exit_code: number | null; timed_out: boolean; duration_ms: number; output_tail: string; covered: string[] | string; flaky?: true;
  checks_changed?: CheckChange[]; review_needed?: CheckChange[]; note?: string;
}

const FLAKY_NOTE = "flaky: this commit also failed verify. Say so in the PR, with what failed; both runs are recorded.";
const TWICE_NOTE = "verify failed twice on this commit. Diagnose it once. If your change caused it, fix it and commit. If not, report the failing check to the owner and stop: do not wait for a quieter machine, and do not weaken the check to get a pass.";

const NO_NUMBER = "the output gives no number of tests, so it doesn't tell";
const hiddenNote = (line: string) => `the command ended with 0, but its own output says "${line}". A pipe such as \`| tail\` hides how the run in front of it ended: look before you rely on this pass.`;

/** The result with more to say in its note, after what it says already. */
const saying = (r: CheckResult, ...more: (string | null)[]): CheckResult => {
  const notes = [r.note, ...more].filter(Boolean);
  return notes.length ? { ...r, note: notes.join("\n") } : r;
};

/**
 * Whether the check may run: the step is next, or it is a `verify` already done, which runs again as often as needed
 * while the task is open (spec 17.6), so a commit made after verify can be verified too.
 */
function assertRunnable(v: TaskView, step: string): void {
  if (v.task.status !== "open") throw new EngineError("TASK_CLOSED", `task ${v.task.id} is ${v.task.status}`);
  if (v.next?.name === step || (step === "verify" && verifyDone(v))) return;
  throw new EngineError("OUT_OF_ORDER", `step "${step}" is not next; the next step is "${v.next?.name}"`);
}
const verifyDone = (v: TaskView): boolean => v.steps.some((s) => s.name === "verify" && s.status === "done");

/**
 * What keeps the checkout from being its HEAD commit, or null: changed tracked files, or untracked files git does not
 * ignore, which the check would see and the push would leave out. estack's own untracked files don't count, since
 * agents may not commit the policy.
 */
function notCommitted(e: Engine, cwd: string): string | null {
  // An explicit mode, so a status.showUntrackedFiles setting cannot hide them.
  const r = runBounded(e, cwd, "git", ["status", "--porcelain", "--untracked-files=normal"]);
  if (r.code !== 0) throw new EngineError("BAD_EVIDENCE", `git status failed in ${cwd}: ${r.stderr.trim()}`);
  const lines = r.stdout.split("\n").filter((l) => l !== "");
  if (lines.some((l) => !l.startsWith("?? "))) {
    return `the worktree ${cwd} has uncommitted changes to tracked files; commit or stash them first, so verify tests the commit it records`;
  }
  const files = lines.map((l) => l.slice(3)).filter((f) => !f.startsWith(".estack/"));
  if (files.length === 0) return null;
  const more = files.length > 10 ? ` and ${files.length - 10} more` : "";
  return `the worktree ${cwd} has untracked files a push would leave out: ${files.slice(0, 10).join(", ")}${more}; `
    + "commit the ones the change needs, and delete the ones you made and don't need or add them to .gitignore";
}

const headOf = (e: Engine, cwd: string): string | null => {
  const r = runBounded(e, cwd, "git", ["rev-parse", "HEAD"]);
  return r.code === 0 ? r.stdout.trim() : null;
};

/** Whether a verify run of the task failed on this commit. */
function failedOn(e: Engine, task_id: number, head: string | null): boolean {
  return head !== null && e.db.prepare(
    "SELECT 1 FROM evidence WHERE task_id = ? AND step = 'verify' AND kind = 'command' AND ok = 0 AND json_extract(payload_json, '$.head_sha') = ? LIMIT 1",
  ).get(task_id, head) !== undefined;
}

/**
 * Run the policy command for a test/verify step ourselves, record the result, and mark the step done only on success.
 * A verify run on a step already done only records its evidence, and the push gate goes by the newest run on a commit.
 * The first failed verify on a commit is run once more, unless it timed out or left the checkout different from that commit.
 */
export function runCheck(e: Engine, input: { task_id: number; step: string; actor: Actor; timeout_ms?: number }): CheckResult {
  const v = getTask(e, input.task_id);
  assertRunnable(v, input.step);
  if (STEP_EVIDENCE[input.step] !== "command") {
    throw new EngineError("BAD_EVIDENCE", `step "${input.step}" does not take a command check`);
  }
  const command = (e.policy.commands as Record<string, string | undefined>)[input.step];
  if (!command) throw new EngineError("POLICY_INVALID", `policy.yaml has no commands.${input.step}`);

  // The check must test the task's branch: refuse if its worktree has moved to another branch.
  const on = runBounded(e, v.task.cwd, "git", ["branch", "--show-current"]).stdout.trim();
  if (on !== v.task.branch) {
    throw new EngineError("BAD_EVIDENCE", `worktree ${v.task.cwd} is on ${on || "no branch"}, task is on ${v.task.branch}`);
  }
  if (input.step === "verify") {
    // Verify records HEAD as the commit it tested, so the checkout must match it.
    const dirty = notCommitted(e, v.task.cwd);
    if (dirty !== null) throw new EngineError("BAD_EVIDENCE", dirty);
    ensureDuplicateCheck(e, v.task.id);
    const open = openDuplicates(e, v.task.id);
    if (open.length > 0) {
      const list = open.map((d) =>
        `${d.new_symbol} (${d.new_file}:${d.new_line}) matches ${d.existing_symbol} (${d.existing_file}:${d.existing_line}) [#${d.id}]`).join(", ");
      throw new EngineError("BAD_EVIDENCE",
        `task #${v.task.id} has possible duplicates: ${list}; remove the copy and commit, or have an agent other than the author call dismiss_duplicate with a reason`);
    }
  }
  const head_sha = headOf(e, v.task.cwd);
  const failedBefore = input.step === "verify" && failedOn(e, input.task_id, head_sha);
  const first = runOnce(e, input, v, command, head_sha, failedBefore);
  if (input.step !== "verify") return first;
  if (first.ok) return withChanges(e, v, first, input.actor);
  const again = !failedBefore && !first.timed_out && head_sha !== null
    && headOf(e, v.task.cwd) === head_sha && notCommitted(e, v.task.cwd) === null;
  if (again) {
    const second = runOnce(e, input, v, command, head_sha, true);
    return second.ok ? withChanges(e, v, second, input.actor) : saying(second, TWICE_NOTE);
  }
  return failedBefore ? saying(first, TWICE_NOTE) : first;
}

/**
 * A passing verify with what its branch still owes: a section naming the checks it changed, and a review of its code, for
 * which the task gets a review step (closed again when nothing is left to review). A diff that can't be read is left to
 * the pr step, which refuses it.
 */
function withChanges(e: Engine, v: TaskView, r: CheckResult, actor: Actor): CheckResult {
  let changed: CheckChange[], unreviewed: CheckChange[], idle: string[];
  try {
    changed = checkChanges(e, v.task);
    unreviewed = reviewNeeded(e, v.task);
    idle = idleReviewPaths(e, v.task);
  } catch (x) { if (x instanceof EngineError) return r; throw x; }
  if (unreviewed.length > 0) requireReview(e, v.task, unreviewed, actor);
  else settleReview(e, v.task, actor);
  const notes = [
    ...(r.note ? [r.note] : []),
    ...(changed.length ? [`this branch changes how the work is checked. Put a "## Checks changed" section in the PR that names each file and says why:\n${listChanges(changed)}`] : []),
    ...(unreviewed.length ? [reviewNote(e, v.task, unreviewed)] : []),
    ...(idle.length ? [`these review_paths in .estack/policy.yaml name nothing in this repository, so no code is reviewed for them: ${idle.join(", ")}. Tell the owner`] : []),
  ];
  return { ...r, ...(changed.length ? { checks_changed: changed } : {}), ...(unreviewed.length ? { review_needed: unreviewed } : {}), ...(notes.length ? { note: notes.join("\n") } : {}) };
}

/** One run of the command, recorded as evidence. `failedBefore`: a pass is flaky. */
function runOnce(e: Engine, input: { task_id: number; step: string; actor: Actor; timeout_ms?: number }, v: TaskView,
  command: string, head_sha: string | null, failedBefore: boolean): CheckResult {
  const r = e.exec.shell(command, { cwd: v.task.cwd, timeoutMs: input.timeout_ms ?? DEFAULT_CHECK_TIMEOUT_MS });
  const ok = r.code === 0 && !r.timedOut, covered = countLines(r.stdout, r.stderr);
  const result = {
    ok, exit_code: r.code, timed_out: r.timedOut, duration_ms: r.durationMs, output_tail: bothEnds(r.stdout, r.stderr), covered,
    ...(ok && failedBefore ? { flaky: true as const } : {}),
  };
  const closed = tx(e, () => {
    // Re-check under the write lock: the task may have moved while the command ran.
    // Another run may have finished the step in the meantime: then this one only adds its evidence.
    const cur = getTask(e, input.task_id);
    assertRunnable(cur, input.step);
    insertEvidence(e, input.task_id, input.step, "command", result.ok, { command, ...result, head_sha }, input.actor);
    logEvent(e, input.actor, "evidence", input.task_id, { step: input.step, kind: "command", ok: result.ok });
    if (result.ok && cur.next?.name === input.step) {
      const closed = finishStep(e, input.task_id, input.step, input.actor);
      logEvent(e, input.actor, "step_done", input.task_id, { step: input.step, closed });
      return closed;
    }
    return false;
  });
  if (closed) removeOnClose(e, input.task_id);
  recordOutcomes(e, { remote: false });
  const hidden = ok ? hiddenFailures(covered) : null;
  return saying({ ...result, covered: covered.length ? covered : NO_NUMBER }, result.flaky ? FLAKY_NOTE : null, hidden === null ? null : hiddenNote(hidden));
}

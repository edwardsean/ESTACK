import { ensureDuplicateCheck, openDuplicates } from "./duplicates";
import type { Engine } from "./engine";
import { MAX_BUFFER, type ExecResult } from "./exec";
import { removeOnClose } from "./claims";
import { named, newScripts, readScripts, scriptChanged, scriptsOf, type Script } from "./fingerprint";
import { changedBetween, isAt, lookAt, type Changed, type Look } from "./look";
import { recordOutcomes } from "./outcomes";
import { bothEnds, countLines, hiddenFailures } from "./output";
import { finishStep, getTask, insertEvidence, logEvent, runBounded, tx, type TaskView } from "./tasks";
import { EngineError, STEP_EVIDENCE, type Actor } from "./types";
import { idleReviewPaths, requireReview, reviewNeeded, reviewNote, settleReview } from "./review";
import { checkChanges, listChanges, type CheckChange } from "./weakened";

export const DEFAULT_CHECK_TIMEOUT_MS = 600_000;
/** The longest check run_check takes. */
export const MAX_CHECK_TIMEOUT_MS = 7_200_000;

/**
 * `review_needed`: changed files no other agent has approved yet. `checks_changed`: what this branch changes about its own
 * checks, on a passing verify. `flaky`: this run passed on a commit the same check failed on before. `covered`: the lines in
 * which the output says how much ran, or that it gives no number. `script_changed`: it ran with a check script the owner
 * hasn't seen. `changed_while_it_ran`: files and commits, null when nobody could look. `note`: what the agent should do about
 * the result.
 */
export interface CheckResult {
  ok: boolean; exit_code: number | null; timed_out: boolean; duration_ms: number; output_tail: string; covered: string[] | string; flaky?: true;
  script_changed?: true; changed_while_it_ran?: Changed | null; checks_changed?: CheckChange[]; review_needed?: CheckChange[]; note?: string;
}

const FLAKY_NOTE = "flaky: the same check also failed on this commit. Say so in the PR, with what failed; both runs are recorded.";
const TWICE_NOTE = "verify failed twice on this commit. Diagnose it once. If your change caused it, fix it and commit. If not, report the failing check to the owner and stop: do not wait for a quieter machine, and do not weaken the check to get a pass.";
const scriptNote = (scripts: Script[]) => `the check itself was changed (${named(scripts)}) and the owner hasn't seen that yet: say what changed in it and why, before anything is pushed.`;
const NO_NUMBER = "the output gives no number of tests, so it doesn't tell";
const hiddenNote = (line: string) => `the command ended with 0, but its own output says "${line}". A pipe such as \`| tail\` hides how the run in front of it ended: look before you rely on this pass.`;

const spell = (ms: number): string => (ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} minute${ms === 60_000 ? "" : "s"}` : `${ms / 1000} seconds`);
/** Which limit cut a run off, or null when it ended by itself. */
function cutNote(r: ExecResult, given: number | undefined): string | null {
  if (r.tooLong) return `cut off because it printed more than ${MAX_BUFFER / 1024 / 1024} MB, the most the engine reads. Nobody knows whether it passes: let it print less.`;
  if (!r.timedOut) return null;
  return given === undefined
    ? `cut off after ${spell(DEFAULT_CHECK_TIMEOUT_MS)}, the limit when timeout_sec isn't given. Nobody knows whether it passes: call it again with a timeout_sec it fits into, up to ${MAX_CHECK_TIMEOUT_MS / 1000}.`
    : `cut off after ${spell(given)}, the timeout_sec of this call. Nobody knows whether it passes.`;
}

/** What to say about what changed while a run was at work. `undefined`: nothing did. */
function changedNote(c: Changed | null | undefined, step: string): string | null {
  if (c === undefined) return null;
  if (c === null) return "nobody could look what changed while it ran: git gave no answer.";
  const files = c.files === 0 ? [] : [`${c.files} file${c.files === 1 ? "" : "s"} changed while it ran. The check may have seen them before or after.`];
  const moved = c.to === undefined ? [] : [`the branch moved from ${c.from!.slice(0, 12)} to ${c.to.slice(0, 12)} while it ran, so this run says nothing certain about either.${step === "verify" ? " Run verify again before you push." : ""}`];
  return [...moved, ...files].join(" ");
}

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

/** Whether a verify run of the task failed on this commit. One that was cut off didn't fail: nobody knows how it would have ended. */
function failedOn(e: Engine, task_id: number, head: string): boolean {
  return e.db.prepare(
    `SELECT 1 FROM evidence WHERE task_id = ? AND step = 'verify' AND kind = 'command' AND ok = 0 AND json_extract(payload_json, '$.head_sha') = ?
       AND json_extract(payload_json, '$.timed_out') IS NOT 1 LIMIT 1`,
  ).get(task_id, head) !== undefined;
}

/**
 * Whether the same command failed on this very commit before, in any task: as verify, or as a test that began with nothing
 * uncommitted. A run that was cut off counts only when it had more time than the one that passed needed. Call it inside
 * the transaction that records the pass, so a run that failed in the meantime counts too.
 */
function failedBefore(e: Engine, command: string, head: string, took: number): boolean {
  return e.db.prepare(
    `SELECT 1 FROM evidence WHERE kind = 'command' AND ok = 0 AND json_extract(payload_json, '$.head_sha') = ?1 AND json_extract(payload_json, '$.command') = ?2
       AND (step = 'verify' OR json_extract(payload_json, '$.uncommitted') = 0)
       AND (json_extract(payload_json, '$.timed_out') IS NOT 1 OR json_extract(payload_json, '$.duration_ms') > ?3) LIMIT 1`,
  ).get(head, command, took) !== undefined;
}

/**
 * Run the policy command for a test/verify step ourselves, record the result, and mark the step done only on success.
 * A verify run on a step already done only records its evidence, and the push gate goes by the newest run on a commit.
 * The first failed verify on a commit is run once more, unless it was cut off or left the checkout different from that commit.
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
  if (input.step !== "verify") return runOnce(e, input, v, command, lookAt(e, v.task)).result;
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
  // Verify is about one commit, so it begins with the checkout at exactly that one.
  const began = lookAt(e, v.task);
  if (began === null || !isAt(began, began.head)) {
    throw new EngineError("BAD_EVIDENCE", notCommitted(e, v.task.cwd) ?? `git could not say which commit ${v.task.cwd} is at; run the check again`);
  }
  const already = failedOn(e, input.task_id, began.head), first = runOnce(e, input, v, command, began);
  if (first.result.ok) return withChanges(e, v, first.result, input.actor);
  if (first.cut) return first.result;
  if (already) return saying(first.result, TWICE_NOTE);
  if (!isAt(first.ended, began.head)) return first.result;
  const second = runOnce(e, input, v, command, first.ended);
  return second.result.ok ? withChanges(e, v, second.result, input.actor) : second.cut ? second.result : saying(second.result, TWICE_NOTE);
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

/**
 * One run of the command, recorded as evidence with what the checkout was at its start (`began`) and what changed until its
 * end. `cut`: a limit ended it, so it neither passed nor failed.
 */
function runOnce(e: Engine, input: { task_id: number; step: string; actor: Actor; timeout_ms?: number }, v: TaskView,
  command: string, began: Look | null): { result: CheckResult; ended: Look | null; cut: boolean } {
  const before = readScripts(v.task.cwd, command);
  const r = e.exec.shell(command, { cwd: v.task.cwd, timeoutMs: input.timeout_ms ?? DEFAULT_CHECK_TIMEOUT_MS });
  const scripts = scriptsOf(before, readScripts(v.task.cwd, command)), ended = lookAt(e, v.task), changed = changedBetween(began, ended);
  const cut = cutNote(r, input.timeout_ms), ok = r.code === 0 && cut === null, covered = countLines(r.stdout, r.stderr);
  // A pass is proof for the commit it began and ended with. A failure stays with the one it began with, so it can't get lost.
  const head_sha = ok && changed?.to !== undefined ? null : began?.head ?? null;
  const ran = { ok, exit_code: r.code, timed_out: r.timedOut, duration_ms: r.durationMs, output_tail: bothEnds(r.stdout, r.stderr), covered };
  const row = {
    command, ...ran, head_sha, scripts, uncommitted: began?.files?.size ?? null, changed_while_it_ran: changed,
    ...(r.timedOut ? { limit_ms: input.timeout_ms ?? DEFAULT_CHECK_TIMEOUT_MS } : {}),
  };
  let changedScripts: Script[] = [];
  const { flaky, script_changed } = record(e, input, row, (at) => {
    changedScripts = newScripts(e, scripts);
    return { ...(ok && at !== null && failedBefore(e, command, at, r.durationMs) ? { flaky: true as const } : {}), script_changed: scriptChanged(scripts, changedScripts) };
  });
  const hidden = ok ? hiddenFailures(covered) : null;
  const result = saying({ ...ran, covered: covered.length ? covered : NO_NUMBER, ...(flaky ? { flaky } : {}), ...(script_changed ? { script_changed } : {}), ...(changed === undefined ? {} : { changed_while_it_ran: changed }) },
    script_changed ? scriptNote(changedScripts) : null, flaky ? FLAKY_NOTE : null, cut, hidden === null ? null : hiddenNote(hidden), changedNote(changed, input.step));
  return { result, ended, cut: cut !== null };
}

/**
 * Write a run's row, and finish its step when it passed. `marks` are what only the other rows can say about it: they are
 * read under the write lock, so the order of the rows decides, not when a run began.
 */
function record<M extends object>(e: Engine, input: { task_id: number; step: string; actor: Actor }, row: { ok: boolean; head_sha: string | null }, marks: (head: string | null) => M): M {
  const { said, closed } = tx(e, () => {
    // Re-check under the write lock: the task may have moved while the command ran.
    // Another run may have finished the step in the meantime: then this one only adds its evidence.
    const cur = getTask(e, input.task_id);
    assertRunnable(cur, input.step);
    const said = marks(row.head_sha);
    insertEvidence(e, input.task_id, input.step, "command", row.ok, { ...row, ...said }, input.actor);
    logEvent(e, input.actor, "evidence", input.task_id, { step: input.step, kind: "command", ok: row.ok });
    if (!row.ok || cur.next?.name !== input.step) return { said, closed: false };
    const closed = finishStep(e, input.task_id, input.step, input.actor);
    logEvent(e, input.actor, "step_done", input.task_id, { step: input.step, closed });
    return { said, closed };
  });
  if (closed) removeOnClose(e, input.task_id);
  recordOutcomes(e, { remote: false });
  return said;
}

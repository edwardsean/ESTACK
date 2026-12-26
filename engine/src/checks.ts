import { ensureDuplicateCheck, openDuplicates } from "./duplicates";
import type { Engine } from "./engine";
import { MAX_BUFFER, type ExecResult } from "./exec";
import { removeOnClose } from "./claims";
import { changedCheck, newScripts, readScripts, sameScripts, scriptChanged, scriptsOf, type Script } from "./fingerprint";
import { changedBetween, isAt, lookAt, type Changed, type Look } from "./look";
import { recordOutcomes } from "./outcomes";
import { bothEnds, countLines, hiddenFailures } from "./output";
import { finishStep, getTask, insertEvidence, logEvent, runBounded, tx, type TaskView } from "./tasks";
import { EngineError, STEP_EVIDENCE, type Actor } from "./types";
import { idleReviewPaths, requireReview, reviewNeeded, reviewNote, settleReview } from "./review";
import { checkChanges, listChanges, type CheckChange } from "./weakened";

export const DEFAULT_CHECK_TIMEOUT_MS = 600_000;
/**
 * The longest check the tool run_check takes. Claude Code gives a call of the engine's tools the `timeout` in core/.mcp.json,
 * and a failed verify runs twice in one call, so that is longer than twice this.
 */
export const MAX_CHECK_TIMEOUT_MS = 7_200_000;

/**
 * `review_needed`: changed files no other agent has approved yet. `checks_changed`: what this branch changes about its own
 * checks, on a passing verify. `flaky`: this run passed on a commit the same check failed on before. `covered`: the lines in
 * which the output says how much ran, or that it gives no number. `script_changed`: it ran with a check script the owner
 * hasn't said yes to. `changed_while_it_ran`: files and commits, null when nobody could look. `counted_run`: this verify did not run,
 * it counts that run of the same check. `note`: what the agent should do about the result.
 */
export interface CheckResult {
  ok: boolean; exit_code: number | null; timed_out: boolean; duration_ms: number | null; output_tail: string; covered: string[] | string; flaky?: true;
  script_changed?: true; changed_while_it_ran?: Changed | null; counted_run?: number; checks_changed?: CheckChange[]; review_needed?: CheckChange[]; note?: string;
}

/** What a run writes down. `marks` come on top: they need the other rows (written). */
interface Row {
  command: string; ok: boolean; exit_code: number | null; timed_out: boolean; duration_ms: number | null; output_tail: string; covered: string[];
  head_sha: string | null; scripts: Script[]; uncommitted: number | null; changed_while_it_ran?: Changed | null; limit_ms?: number; printed_too_much?: true; counted_run?: number;
}

const FLAKY_NOTE = "flaky: the same check also failed on this commit. Say so in the PR, with what failed; both runs are recorded.";
const TWICE_NOTE = "verify failed twice on this commit. Diagnose it once. If your change caused it, fix it and commit. If not, report the failing check to the owner and stop: do not wait for a quieter machine, and do not weaken the check to get a pass.";
const scriptNote = (scripts: Script[]) => `${changedCheck(scripts)}: say what changed in it and why, before anything is pushed.`;
const countedNote = (id: number, at: string) => `this verify did not run again: it counts run #${id}, the test of ${at}, which passed on this same commit with the same check and nothing uncommitted. Call verify once more to run it.`;
const WHOLE_NOTE = "this feature was built in parts, and this is the run that has to cover it as a whole. The parts may have run only their own tests, and a check that picks its tests by what changed runs only some of them here too. Say in the PR what ran, by the numbers in `covered`, and where the rest runs.";
const LATE_NOTE = "verify has passed on this commit, and this newer run of the same check didn't. The newest run decides, so a push is refused until verify passes again. Find out why it ended like this, then call run_check with step verify.";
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
 * Whether a run that has ended can be written down. Another run may have finished its step meanwhile: that is no reason to lose
 * this one, since the newest decides. Only a closed task and a step the owner skipped take none, and then the refusal says how
 * the run ended, because nothing else will.
 */
function assertWritable(v: TaskView, step: string, row: Row): void {
  const closed = v.task.status !== "open";
  if (!closed && !v.steps.some((s) => s.name === step && s.status === "skipped")) return;
  throw new EngineError(closed ? "TASK_CLOSED" : "OUT_OF_ORDER",
    `${closed ? `task ${v.task.id} is ${v.task.status}` : `the owner skipped ${step}`}, so this result is not written down: the check ${row.ok ? "passed" : row.timed_out || row.printed_too_much ? "was cut off" : "failed"}`);
}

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
       AND json_extract(payload_json, '$.timed_out') IS NOT 1 AND json_extract(payload_json, '$.printed_too_much') IS NOT 1 LIMIT 1`,
  ).get(task_id, head) !== undefined;
}

/**
 * Whether the same command failed on this very commit before, in any task: as verify, or as a test that began with nothing
 * uncommitted. A run that a time limit cut off counts only when it had more time than the one that passed needed. One that
 * printed too much counts only when it ran the same scripts: its answer asks for a quieter check, and that one hasn't failed.
 * Call it inside the transaction that records the pass, so a run that failed in the meantime counts too.
 */
function failedBefore(e: Engine, command: string, head: string, took: number, scripts: Script[]): boolean {
  return e.db.prepare(
    `SELECT 1 FROM evidence WHERE kind = 'command' AND ok = 0 AND json_extract(payload_json, '$.head_sha') = ?1 AND json_extract(payload_json, '$.command') = ?2
       AND (step = 'verify' OR json_extract(payload_json, '$.uncommitted') = 0)
       AND (json_extract(payload_json, '$.timed_out') IS NOT 1 OR json_extract(payload_json, '$.duration_ms') > ?3)
       AND (json_extract(payload_json, '$.printed_too_much') IS NOT 1 OR json_extract(payload_json, '$.scripts') = ?4) LIMIT 1`,
  ).get(head, command, took, JSON.stringify(scripts)) !== undefined;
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
  const counted = countTest(e, input, v, command, began.head);
  if (counted !== null) return withChanges(e, v, counted, input.actor);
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
  const cut = cutNote(r, input.timeout_ms), ok = r.code === 0 && cut === null;
  const result = written(e, input, {
    command, ok, exit_code: r.code, timed_out: r.timedOut, duration_ms: r.durationMs, output_tail: bothEnds(r.stdout, r.stderr), covered: countLines(r.stdout, r.stderr),
    // A pass is proof for the commit it began and ended with. A failure stays with the one it began with, so it can't get lost.
    head_sha: ok && changed?.to !== undefined ? null : began?.head ?? null,
    scripts, uncommitted: began?.files?.size ?? null, ...(changed === undefined ? {} : { changed_while_it_ran: changed }),
    ...(r.timedOut ? { limit_ms: input.timeout_ms ?? DEFAULT_CHECK_TIMEOUT_MS } : {}), ...(r.tooLong ? { printed_too_much: true as const } : {}),
  }, r.durationMs, cut)!;
  return { result, ended, cut: cut !== null };
}

/** Whether a test's own row says that it ran on exactly its commit, from beginning to end. */
const onOneCommit = (r: Row): boolean => r.uncommitted === 0 && r.changed_while_it_ran === undefined;

/**
 * Whether a run is the last one of a feature that was built in parts: it passed on a commit, a part was finished and none is
 * planned, starting or open any more, and it is the verify, or a test that will count as it.
 */
function coversTheParts(e: Engine, input: { task_id: number; step: string }, row: Row): boolean {
  if (!row.ok || row.head_sha === null || (input.step !== "verify" && (row.command !== e.policy.commands.verify || !onOneCommit(row)))) return false;
  const parts = e.db.prepare("SELECT status FROM tasks WHERE parent_id = ?").all(input.task_id) as { status: string }[];
  return parts.some((p) => p.status === "done") && !parts.some((p) => ["planned", "starting", "open"].includes(p.status));
}

/** The newest run of a command on a commit, in whatever task. */
const newestRun = (e: Engine, command: string, head: string) => e.db.prepare(
  "SELECT id, task_id, step, ok, payload_json, recorded_at FROM evidence WHERE kind = 'command' AND json_extract(payload_json, '$.head_sha') = ? AND json_extract(payload_json, '$.command') = ? ORDER BY id DESC LIMIT 1",
).get(head, command) as { id: number; task_id: number; step: string; ok: number; payload_json: string; recorded_at: string } | undefined;

/**
 * Let a test stand for verify, so that the same check doesn't run twice on one commit: the newest run of this command on the
 * commit, by the order of the rows, is a test of this task that passed, its own row says that nothing was uncommitted when it
 * began and nothing changed until it ended, and the scripts it ran are the ones that are there now. Null when none counts.
 */
function countTest(e: Engine, input: { task_id: number; step: string; actor: Actor }, v: TaskView, command: string, head: string): CheckResult | null {
  const now = readScripts(v.task.cwd, command), row = newestRun(e, command, head);
  if (row === undefined || row.task_id !== v.task.id || row.step !== "test" || row.ok !== 1) return null;
  const run = JSON.parse(row.payload_json) as Row;
  if (!onOneCommit(run) || !sameScripts(run.scripts, now)) return null;
  const { command: _c, ok, exit_code, timed_out, output_tail, covered, scripts, uncommitted } = run;
  // Its minutes are written down once, with the run itself.
  return written(e, input, { command, ok, exit_code, timed_out, duration_ms: null, output_tail, covered, head_sha: head, scripts, uncommitted, counted_run: row.id }, run.duration_ms ?? 0, countedNote(row.id, row.recorded_at));
}

/**
 * Write a run's row, finish its step when it passed, and say what the agent should know about it. Whether it is flaky and
 * whether the owner knows its scripts is read from the other rows under the write lock, so their order decides, not when a run
 * began. A test with verify's own command that fails on the commit after verify passed there is written as the newest verify, or
 * the older pass would stand. Null, and nothing is written, for a verify whose test isn't the newest run any more.
 */
function written(e: Engine, input: { task_id: number; step: string; actor: Actor }, row: Row, took: number, ...notes: (string | null)[]): CheckResult | null {
  const done = tx(e, () => {
    // Looked at again under the write lock: the task may have moved while the command ran.
    const cur = getTask(e, input.task_id);
    assertWritable(cur, input.step, row);
    if (row.counted_run !== undefined && newestRun(e, row.command, row.head_sha!)?.id !== row.counted_run) return null;
    const passed = cur.evidence.filter((x) => x.step === "verify" && x.ok).at(-1)?.payload.head_sha;
    const late = !row.ok && input.step === "test" && row.command === e.policy.commands.verify && row.uncommitted === 0 && row.head_sha === passed;
    const step = late ? "verify" : input.step;
    const changed = newScripts(e, row.scripts, step === "verify" ? row.command : undefined), marks = {
      ...(row.ok && row.head_sha !== null && failedBefore(e, row.command, row.head_sha, took, row.scripts) ? { flaky: true as const } : {}),
      script_changed: scriptChanged(row.scripts, changed),
    };
    insertEvidence(e, input.task_id, step, "command", row.ok, { ...row, ...marks }, input.actor);
    logEvent(e, input.actor, "evidence", input.task_id, { step, kind: "command", ok: row.ok });
    if (!row.ok || cur.next?.name !== step) return { changed, marks, late, closed: false };
    const closed = finishStep(e, input.task_id, step, input.actor);
    logEvent(e, input.actor, "step_done", input.task_id, { step, closed });
    return { changed, marks, late, closed };
  });
  if (done === null) return null;
  const { changed, marks, late, closed } = done;
  if (closed) removeOnClose(e, input.task_id);
  recordOutcomes(e, { remote: false });
  const { command: _command, head_sha: _head, scripts: _scripts, uncommitted: _uncommitted, limit_ms: _limit, printed_too_much: _tooMuch, covered, ...ran } = row;
  const hidden = row.ok ? hiddenFailures(covered) : null;
  return saying({ ...ran, covered: covered.length ? covered : NO_NUMBER, ...(marks.flaky ? { flaky: true } : {}), ...(changed.length ? { script_changed: true } : {}) },
    changed.length ? scriptNote(changed) : null, marks.flaky ? FLAKY_NOTE : null, late ? LATE_NOTE : null, ...notes, hidden === null ? null : hiddenNote(hidden), changedNote(row.changed_while_it_ran, input.step),
    coversTheParts(e, input, row) ? WHOLE_NOTE : null);
}

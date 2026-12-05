import { ensureDuplicateCheck, openDuplicates } from "./duplicates";
import type { Engine } from "./engine";
import { removeOnClose } from "./claims";
import { recordOutcomes } from "./outcomes";
import { finishStep, getTask, insertEvidence, logEvent, runBounded, tx, type TaskView } from "./tasks";
import { EngineError, STEP_EVIDENCE, type Actor } from "./types";

export const DEFAULT_CHECK_TIMEOUT_MS = 600_000;
export interface CheckResult { ok: boolean; exit_code: number | null; timed_out: boolean; duration_ms: number; output_tail: string }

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
 * Run the policy command for a test/verify step ourselves, record the result, and mark the step done only on success.
 * A verify run on a step already done only records its evidence: a failure undoes nothing.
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
    // Verify records HEAD as the commit it tested, so tracked files must match it; untracked files don't count (ruling R7).
    const dirty = runBounded(e, v.task.cwd, "git", ["status", "--porcelain", "--untracked-files=no"]);
    if (dirty.code !== 0) throw new EngineError("BAD_EVIDENCE", `git status failed in ${v.task.cwd}: ${dirty.stderr.trim()}`);
    if (dirty.stdout.trim() !== "") {
      throw new EngineError("BAD_EVIDENCE",
        `the worktree ${v.task.cwd} has uncommitted changes to tracked files; commit or stash them first, so verify tests the commit it records`);
    }
    ensureDuplicateCheck(e, v.task.id);
    const open = openDuplicates(e, v.task.id);
    if (open.length > 0) {
      const list = open.map((d) =>
        `${d.new_symbol} (${d.new_file}:${d.new_line}) matches ${d.existing_symbol} (${d.existing_file}:${d.existing_line}) [#${d.id}]`).join(", ");
      throw new EngineError("BAD_EVIDENCE",
        `task #${v.task.id} has possible duplicates: ${list}; remove the copy and commit, or have an agent other than the author call dismiss_duplicate with a reason`);
    }
  }
  const head = runBounded(e, v.task.cwd, "git", ["rev-parse", "HEAD"]);
  const head_sha = head.code === 0 ? head.stdout.trim() : null;

  const r = e.exec.shell(command, { cwd: v.task.cwd, timeoutMs: input.timeout_ms ?? DEFAULT_CHECK_TIMEOUT_MS });
  const result: CheckResult = {
    ok: r.code === 0 && !r.timedOut,
    exit_code: r.code,
    timed_out: r.timedOut,
    duration_ms: r.durationMs,
    output_tail: (r.stdout + r.stderr).slice(-4000),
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
  return result;
}

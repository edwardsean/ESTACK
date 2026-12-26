import { randomBytes } from "node:crypto";
import { relative } from "node:path";
import { passClaims, releaseClaims, releaseOnClose, removeOnClose, removeWorktreeLogged, syncMerged } from "./claims";
import { mergeConflictGrants, recordMergeConflicts, recordOutcomes } from "./outcomes";
import { busy } from "./db";
import type { Engine } from "./engine";
import type { ExecResult } from "./exec";
import { areaPath, claimInfo, gateStart, heldInArea, releaseStale, type HeldInArea } from "./plan";
import { WORKTREE_ADD_TIMEOUT_MS, WORKTREE_SETUP_TIMEOUT_MS, ensureWorktree, ensureWorktreeExclude, runWorktreeSetup, slug } from "./worktree";
import {
  EngineError, STEP_EVIDENCE, actorId,
  type Actor, type Evidence, type EvidenceKind, type Step, type Task,
} from "./types";
import { changedSince, codeChanges, notAReviewer, reopenReview, requireReview, reviewNeeded, reviewNote, settleReview } from "./review";
import { checkChanges, listChanges, namesChanges } from "./weakened";

export type EvidenceInput =
  | { kind: "note"; text: string } | { kind: "commit"; sha: string } | { kind: "pr"; url: string }
  | { kind: "review"; verdict: "approve" | "changes"; findings: string; /** The commit the reviewer read. */ commit?: string } | { kind: "merged" };
export interface TaskView { task: Task; steps: Step[]; next: Step | null; evidence: Evidence[] }
/** What completing a step leaves: the task, and what the caller should know or do when the step stays open. */
export interface StepResult extends TaskView { note?: string }

export const iso = (e: Engine): string => e.now().toISOString();

/** Run fn in one transaction. */
export function tx<T>(e: Engine, fn: () => T): T {
  e.db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    e.db.exec("COMMIT");
    return r;
  } catch (err) {
    e.db.exec("ROLLBACK");
    throw err;
  }
}

export function logEvent(e: Engine, actor: Actor, kind: string, task_id: number | null, payload: unknown): void {
  e.db.prepare("INSERT INTO events (at, actor, kind, task_id, payload_json) VALUES (?, ?, ?, ?, ?)")
    .run(iso(e), actorId(actor), kind, task_id, JSON.stringify(payload));
}

/** How long a note beside a refusal waits for a busy database. */
const ASIDE_BUSY_MS = 100;

/**
 * Write a note beside what a call decides, never in its way: it hardly waits for a busy database, and a note that can't
 * be written is left out.
 */
export function aside(e: Engine, note: () => void): void {
  try {
    e.db.exec(`PRAGMA busy_timeout=${ASIDE_BUSY_MS}`);
    note();
  } catch { /* the decision stands without its note */ } finally {
    e.db.exec(`PRAGMA busy_timeout=${busy.timeoutMs}`);
  }
}

/** A checkout as the notes name it: seen from the main one, so that no note holds the owner's own folders. */
export const checkoutName = (e: Engine, checkout: string): string => relative(e.repo.root, checkout) || ".";

/** A note that says the same as an earlier one is left out for this long. */
const NOTE_ONCE_MS = 10 * 60 * 1000;

/** Note a refusal beside it, once in ten minutes for the same one. A single statement, so that several hooks at once leave one note. */
export function noteRefusal(e: Engine, actor: Actor, kind: "edit_denied" | "git_denied", payload: Record<string, string>): void {
  aside(e, () => {
    const at = iso(e), since = new Date(e.now().getTime() - NOTE_ONCE_MS).toISOString(), who = actorId(actor), body = JSON.stringify(payload);
    e.db.prepare(`INSERT INTO events (at, actor, kind, task_id, payload_json) SELECT ?, ?, ?, NULL, ?
      WHERE NOT EXISTS (SELECT 1 FROM events WHERE kind = ? AND actor = ? AND at > ? AND at <= ? AND payload_json = ?)`)
      .run(at, who, kind, body, kind, who, since, at, body);
  });
}

function view(e: Engine, id: number): TaskView {
  const task = e.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as unknown as Task | undefined;
  if (!task) throw new EngineError("NO_TASK", `no task with id ${id}`);
  const steps = e.db.prepare("SELECT * FROM steps WHERE task_id = ? ORDER BY ordinal").all(id) as unknown as Step[];
  const rows = e.db.prepare("SELECT * FROM evidence WHERE task_id = ? ORDER BY id").all(id) as unknown as
    (Omit<Evidence, "ok" | "payload"> & { ok: number; payload_json: string })[];
  const evidence = rows.map(({ payload_json, ok, ...r }) => ({ ...r, ok: ok === 1, payload: JSON.parse(payload_json) })) as Evidence[];
  const next = steps.find((s) => s.status !== "done" && s.status !== "skipped") ?? null;
  return { task, steps, next, evidence };
}

export function getTask(e: Engine, id: number): TaskView {
  return view(e, id);
}

export function listOpen(e: Engine): TaskView[] {
  const ids = e.db.prepare("SELECT id FROM tasks WHERE status = 'open' ORDER BY id").all() as { id: number }[];
  return ids.map((r) => view(e, r.id));
}

/** Every git/gh call the engine makes to check state is bounded. */
export const EVIDENCE_TIMEOUT_MS = 30_000;

/** Run git/gh with the evidence timeout; a timeout is BAD_EVIDENCE. */
/** One git call made from a Claude Code hook or a git hook. A hook has 120 s for all of its calls (core/hooks/hooks.json), and a push makes seven. */
export const HOOK_GIT_TIMEOUT_MS = 20_000;

export function runBounded(e: Engine, cwd: string, file: string, args: string[], timeoutMs = EVIDENCE_TIMEOUT_MS): ExecResult {
  const r = e.exec.run(file, args, { cwd, timeoutMs });
  if (r.timedOut) bad("gh/git timed out");
  return r;
}

export interface PushReadiness { task: Task | null; verify: "none" | "skipped" | "verified" | "failed"; verified_head: string | null }

/**
 * The one push-readiness rule shared by the Bash gate and the pre-push hook: the newest open or done task on `branch`,
 * and its verify state. `verified` when a verify run passed, with `verified_head` the commit its newest passing run
 * tested; `failed` when a newer run failed on that same commit; `skipped` when the owner skipped the step; else `none`.
 */
export function pushReadiness(e: Engine, branch: string): PushReadiness {
  const task = (e.db.prepare("SELECT * FROM tasks WHERE branch = ? AND status IN ('open','done') ORDER BY id DESC LIMIT 1")
    .get(branch) as unknown as Task | undefined) ?? null;
  if (!task) return { task: null, verify: "none", verified_head: null };
  const passed = e.db.prepare("SELECT id, payload_json FROM evidence WHERE task_id = ? AND step = 'verify' AND ok = 1 ORDER BY id DESC LIMIT 1")
    .get(task.id) as { id: number; payload_json: string } | undefined;
  if (passed) {
    const head = (JSON.parse(passed.payload_json) as { head_sha?: unknown }).head_sha;
    if (typeof head !== "string") return { task, verify: "verified", verified_head: null };
    const failed = e.db.prepare(
      "SELECT 1 FROM evidence WHERE task_id = ? AND step = 'verify' AND ok = 0 AND id > ? AND json_extract(payload_json, '$.head_sha') = ? LIMIT 1",
    ).get(task.id, passed.id, head);
    return { task, verify: failed ? "failed" : "verified", verified_head: head };
  }
  const step = e.db.prepare("SELECT status FROM steps WHERE task_id = ? AND name = 'verify'").get(task.id) as { status: string } | undefined;
  return { task, verify: step?.status === "skipped" ? "skipped" : "none", verified_head: null };
}

/** `auto_worktree`: the task got its own branch and worktree because the checkout was on the default branch (spec 17.6). */
export interface StartResult extends TaskView {
  worktree_path?: string; setup?: { ok: boolean; output_tail: string }; held_in_area: HeldInArea[]; auto_worktree?: true;
}

/** The step list of a worker task: the type's steps with `pr` replaced by `merge`. */
const workerSteps = (steps: string[]): string[] => steps.map((s) => (s === "pr" ? "merge" : s));

function insertSteps(e: Engine, id: number, steps: string[]): void {
  steps.forEach((name, i) =>
    e.db.prepare("INSERT INTO steps (task_id, name, ordinal, status) VALUES (?, ?, ?, 'pending')").run(id, name, i));
}

/**
 * Bind a caller to a task once. One INSERT ... WHERE NOT EXISTS, so the check and the insert are a single atomic
 * statement (safe inside or outside a transaction, which BEGIN IMMEDIATE does not nest). An agent is a worker, a bare session the cto.
 */
export function insertBinding(e: Engine, task_id: number, actor: Actor): void {
  e.db.prepare(
    `INSERT INTO task_bindings (task_id, session_id, agent_id, role, bound_at)
     SELECT ?1, ?2, ?3, ?4, ?5
     WHERE NOT EXISTS (SELECT 1 FROM task_bindings WHERE task_id = ?1 AND session_id = ?2 AND agent_id IS ?3)`,
  ).run(task_id, actor.session_id, actor.agent_id ?? null, actor.agent_id ? "worker" : "cto", iso(e));
}

/** Bind an agent to an open worker task (one with a parent) the first time it touches it; anything else is a no-op. */
export function bindWorker(e: Engine, task_id: number, actor: Actor): void {
  if (!actor.agent_id) return;
  const worker = e.db.prepare("SELECT 1 FROM tasks WHERE id = ? AND status = 'open' AND parent_id IS NOT NULL").get(task_id);
  if (worker) insertBinding(e, task_id, actor);
}

/** True when the session is a task's CTO: bound with role cto to the task itself or to its parent. */
export function ownsTask(e: Engine, session_id: string, task_id: number): boolean {
  return e.db.prepare(
    `SELECT 1 FROM task_bindings b WHERE b.role = 'cto' AND b.session_id = ?
       AND b.task_id IN (?, (SELECT parent_id FROM tasks WHERE id = ?)) LIMIT 1`,
  ).get(session_id, task_id, task_id) !== undefined;
}

/**
 * NO_TASK when there is no such task, else NOT_YOURS unless the session has a binding to the task or owns it (or its parent). `repo` is only for the message:
 * a task id alone is ambiguous across repositories, so the refusal names the repository the call went to.
 */
export function assertMayChange(e: Engine, session_id: string, task_id: number, repo: string): void {
  if (!e.db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(task_id)) throw new EngineError("NO_TASK", `no task with id ${task_id}`);
  const bound = e.db.prepare("SELECT 1 FROM task_bindings WHERE task_id = ? AND session_id = ? LIMIT 1").get(task_id, session_id) !== undefined;
  if (bound || ownsTask(e, session_id, task_id)) return;
  throw new EngineError("NOT_YOURS", `task #${task_id} in ${repo} belongs to another session; check the repo and task id`);
}

/** A feature key links one feature's tasks across repositories (section 16). */
export const FEATURE_KEY_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

/** BAD_INPUT unless the key has the feature key form. */
export function checkFeatureKey(key: string): void {
  if (!FEATURE_KEY_RE.test(key)) {
    throw new EngineError("BAD_INPUT", `feature_key "${key}" is not a valid key: 3 to 64 lowercase letters, digits or dashes, starting with a letter or digit`);
  }
}

/** The key a feature gets when start_task is given none: the title's slug (or `feature` when it is empty) plus six hex digits. */
export function makeFeatureKey(title: string, random: () => string = () => randomBytes(3).toString("hex")): string {
  return `${slug(title) || "feature"}-${random()}`;
}

/** The sessions bound as cto to a task with this feature key in this repository: whose feature the key is. */
export function keyHolders(e: Engine, key: string): string[] {
  return (e.db.prepare(
    `SELECT DISTINCT b.session_id FROM task_bindings b JOIN tasks t ON t.id = b.task_id
     WHERE b.role = 'cto' AND t.feature_key = ? ORDER BY b.session_id`,
  ).all(key) as { session_id: string }[]).map((r) => r.session_id);
}

function insertAreas(e: Engine, id: number, area: string[] | undefined): void {
  for (const path of area ?? []) e.db.prepare("INSERT OR IGNORE INTO task_areas (task_id, path) VALUES (?, ?)").run(id, path);
}

/**
 * The repository's default branch: the branch origin/HEAD points at when it is set, else local main, else local master.
 * With none of them it is POLICY_INVALID, saying what is missing.
 */
export function defaultBranch(e: Engine, cwd: string): string {
  const head = runBounded(e, cwd, "git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], HOOK_GIT_TIMEOUT_MS);
  const named = head.code === 0 ? /^refs\/remotes\/origin\/([^-].*)$/.exec(head.stdout.trim())?.[1] : undefined;
  if (named) return named;
  for (const name of ["main", "master"]) {
    if (runBounded(e, cwd, "git", ["rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`], HOOK_GIT_TIMEOUT_MS).code === 0) return name;
  }
  throw new EngineError("POLICY_INVALID",
    "no default branch: origin/HEAD is not set and there is no local main or master; set it (git remote set-head origin --auto) or create main");
}

/**
 * Whether the checkout is on the repository's default branch, for a task that ends in a PR. A repository whose default
 * branch can't be found is refused rather than guessed: the task could be working on it, and its push could go into it.
 */
function onDefaultBranch(e: Engine, checkout: string, type: string): boolean {
  let main: string;
  try { main = defaultBranch(e, checkout); } catch (x) {
    if (!(x instanceof EngineError)) throw x;
    throw new EngineError("POLICY_INVALID",
      `a ${type} task ends in a PR, and ${checkout} has no default branch to open it against: origin/HEAD is not set and there is no local main or master; run git remote set-head origin --auto, or create main`);
  }
  return runBounded(e, checkout, "git", ["branch", "--show-current"]).stdout.trim() === main;
}

/** The commit a new feature branches from: origin/<default> (after a bounded fetch) when origin has it, else the local default branch. */
function featureBase(e: Engine, checkout: string): { ref: string; sha: string } {
  const name = defaultBranch(e, checkout);
  const remote = runBounded(e, checkout, "git", ["remote", "get-url", "origin"]);
  if (remote.code === 0) {
    // A failed or timed-out fetch is ignored: the last known origin/<default> is used.
    e.exec.run("git", ["fetch", "origin", name], { cwd: checkout, timeoutMs: HOOK_FETCH_TIMEOUT_MS });
    const o = runBounded(e, checkout, "git", ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}^{commit}`]);
    if (o.code === 0) return { ref: `origin/${name}`, sha: o.stdout.trim() };
  }
  const m = runBounded(e, checkout, "git", ["rev-parse", "--verify", "--quiet", `refs/heads/${name}^{commit}`]);
  if (m.code !== 0) throw new EngineError("POLICY_INVALID", `no ${name} branch to start a feature from`);
  return { ref: name, sha: m.stdout.trim() };
}

export const HOOK_FETCH_TIMEOUT_MS = 20_000;

/** A `starting` row older than this has lost its starter (the worktree add and setup command limits plus five minutes). */
export const STALE_CLAIM_MS = WORKTREE_ADD_TIMEOUT_MS + WORKTREE_SETUP_TIMEOUT_MS + 300_000;
const alreadyStarting = (id: number) => new EngineError("TASK_CLOSED", `task #${id} is already being started`);

/**
 * Claim a planned task (or one whose earlier claim went stale) for this call. Runs inside the caller's write transaction,
 * so a second caller finds the row taken. Status `starting` opens nothing: every gate still asks for `open`.
 */
function claimPlanned(e: Engine, id: number, actor: Actor): void {
  const row = e.db.prepare("SELECT status FROM tasks WHERE id = ?").get(id) as { status: string } | undefined;
  const c = row?.status === "starting" ? claimInfo(e, id) : null;
  if (!row || (row.status !== "planned" && !(c && c.stale && c.from === "planned"))) throw alreadyStarting(id);
  const r = e.db.prepare("UPDATE tasks SET status = 'starting' WHERE id = ? AND status = ?").run(id, row.status);
  if (r.changes !== 1) throw alreadyStarting(id);
  logEvent(e, actor, "task_claimed", id, { from: "planned" });
}

export function startTask(e: Engine, input: {
  title?: string; type?: string; goal?: string; done_check?: string; actor: Actor; cwd?: string; branch?: string;
  worktree?: boolean; parent_task_id?: number; area?: string[]; group?: string; task_id?: number;
  feature_key?: string; workspace?: string | null;
}): StartResult {
  releaseStale(e);
  syncMerged(e);
  // A planned task is promoted in place: its stored title, type, goal and parent win over the call's.
  let planned: Task | undefined;
  if (input.task_id !== undefined) {
    planned = e.db.prepare("SELECT * FROM tasks WHERE id = ?").get(input.task_id) as unknown as Task | undefined;
    if (!planned) throw new EngineError("NO_TASK", `no task with id ${input.task_id}`);
    if (planned.status === "starting") {
      const c = claimInfo(e, planned.id);
      if (!(c.stale && c.from === "planned")) throw alreadyStarting(planned.id);
    } else if (planned.status !== "planned") {
      throw new EngineError("TASK_CLOSED", `task ${planned.id} is ${planned.status}, not planned`);
    }
    // Starting a planned task makes the caller its CTO, so only its CTO may.
    if (!ownsTask(e, input.actor.session_id, planned.id)) {
      throw new EngineError("OWNER_ONLY", `task #${planned.id} belongs to another CTO; only the CTO who planned it can start it`);
    }
  }
  const field = (name: "title" | "type" | "goal" | "done_check"): string => {
    const v = planned ? planned[name] : input[name];
    if (v === undefined) throw new EngineError("POLICY_INVALID", `${name} is required unless task_id names a planned task`);
    return v;
  };
  const title = field("title");
  const type = field("type");
  const goal = field("goal");
  const done_check = field("done_check");
  // A planned row's parent and group are its own: the call's values are ignored so behaviour matches stored data.
  const parentId = planned ? planned.parent_id : input.parent_task_id ?? null;
  const group = planned ? planned.task_group : input.group ?? null;
  // A worker (a task with a parent) always gets its own worktree: one forgotten flag must not put it in the caller's checkout.
  if (parentId !== null && input.worktree === false) throw new EngineError("POLICY_INVALID", "a worker task always gets its own worktree");
  const asked = parentId !== null || input.worktree === true;
  const typeSteps = e.policy.task_types[type];
  if (!typeSteps) throw new EngineError("POLICY_INVALID", `unknown task type "${type}"`);
  if (input.branch?.startsWith("-")) throw new EngineError("POLICY_INVALID", `invalid branch name: ${input.branch}`);
  let parent: Task | null = null;
  let parentRow: Task | null = null;
  if (parentId !== null) {
    parentRow = (e.db.prepare("SELECT * FROM tasks WHERE id = ?").get(parentId) as unknown as Task | undefined) ?? null;
    if (!parentRow) throw new EngineError("NO_TASK", `no task with id ${parentId}`);
    // A worker under a feature makes its caller a CTO of the worker, so only the feature's CTO may start one.
    if (!planned && !ownsTask(e, input.actor.session_id, parentRow.id)) {
      throw new EngineError("OWNER_ONLY", `task #${parentRow.id} belongs to another CTO; only its CTO can start a task under it`);
    }
  }
  // A feature uses the given key or makes one. A worker takes its feature's, which a planned one was given when planned.
  let feature_key: string | null;
  if (parentRow) {
    feature_key = planned ? planned.feature_key : parentRow.feature_key;
    if (input.feature_key !== undefined && input.feature_key !== feature_key) {
      throw new EngineError("BAD_INPUT", `a worker takes its feature's key (${feature_key ?? "none"}); leave feature_key out`);
    }
  } else {
    if (input.feature_key !== undefined) checkFeatureKey(input.feature_key);
    feature_key = input.feature_key ?? makeFeatureKey(title);
  }
  const started = (branch: string) => ({ type, title, branch, feature_key, workspace: input.workspace ?? null });
  if (parentRow && asked) {
    parent = parentRow;
    if (parent.status !== "open") throw new EngineError("TASK_CLOSED", `parent task ${parent.id} is ${parent.status}`);
  }
  // The task's worktree is the top level of the caller's checkout, so checks run where the work happens.
  const top = runBounded(e, input.cwd ?? e.cwd, "git", ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) throw new EngineError("NOT_A_REPO", `not a git repository: ${input.cwd ?? e.cwd}`);
  const checkout = top.stdout.trim();
  // A task that ends in a PR never works on the default branch: started there without `worktree`, it gets its own.
  const onDefault = !asked && typeSteps.includes("pr") && onDefaultBranch(e, checkout, type);
  if (onDefault && input.worktree === false) {
    throw new EngineError("POLICY_INVALID",
      `${checkout} is on its default branch, and a ${type} task never works there; leave worktree out to get its own branch and worktree, or switch the checkout to a feature branch`);
  }
  const worktree = asked || onDefault;
  // Overlaps are checked for a planned task and for any task started with an area; a planned task also waits for its dependencies.
  // A worker's areas are read against its feature's checkout, a feature's against its own, wherever the call came from.
  const areas = (input.area ?? []).map((p) => areaPath(parentRow ? parentRow.cwd : checkout, p));
  const gate = () => {
    if (planned) gateStart(e, input.actor, { planned });
    else if (areas.length > 0) gateStart(e, input.actor, { fresh: { parent_id: parentId, group, areas } });
  };
  gate();
  // Files in the task's areas that another feature already holds: a warning only, since the claim is enforced at edit time.
  const held_in_area = heldInArea(e, {
    id: planned?.id ?? null, parent_id: parentId, group, areas: planned ? (e.db.prepare("SELECT path FROM task_areas WHERE task_id = ? ORDER BY path").all(planned.id) as { path: string }[]).map((r) => r.path) : areas, cwd: worktree ? undefined : checkout,
  });
  const by = actorId(input.actor);
  const now = iso(e);

  if (!worktree) {
    const branch = input.branch ?? runBounded(e, checkout, "git", ["branch", "--show-current"]).stdout.trim();
    if (input.branch === undefined && !branch) {
      throw new EngineError("POLICY_INVALID", `${checkout} is not on a branch (detached HEAD): pass a branch`);
    }
    const head = runBounded(e, checkout, "git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
    if (!branch || head.code !== 0) throw new EngineError("POLICY_INVALID", `no such branch: "${branch}"`);
    const base_sha = head.stdout.trim();
    return tx(e, () => {
      let id: number;
      if (planned) {
        id = planned.id;
        claimPlanned(e, id, input.actor);
        e.db.prepare("UPDATE tasks SET status = 'open', branch = ?, cwd = ?, base_sha = ? WHERE id = ? AND status = 'starting'").run(branch, checkout, base_sha, id);
      } else {
        gate(); // again under the write lock, so two overlapping starts cannot both pass
        id = Number(e.db.prepare(
          "INSERT INTO tasks (title, type, goal, done_check, status, branch, cwd, base_sha, created_by, created_at, parent_id, task_group, feature_key) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(title, type, goal, done_check, branch, checkout, base_sha, by, now, parentId, group, feature_key).lastInsertRowid);
        insertAreas(e, id, areas);
      }
      insertSteps(e, id, typeSteps);
      insertBinding(e, id, input.actor);
      logEvent(e, input.actor, "task_started", id, started(branch));
      return { ...view(e, id), held_in_area };
    });
  }

  // Engine-made worktree. A worker (with a parent) branches from the parent's branch head, a feature from main.
  const from = parent
    ? (() => {
        const h = runBounded(e, checkout, "git", ["rev-parse", "--verify", "--quiet", `refs/heads/${parent.branch}^{commit}`]);
        if (h.code !== 0) throw new EngineError("POLICY_INVALID", `no such branch: "${parent.branch}"`);
        return { ref: parent.branch, sha: h.stdout.trim() };
      })()
    : featureBase(e, checkout);
  // Insert first (the id names the branch and folder), then build the worktree outside any transaction.
  // Until the final transaction the row is not open and has no cwd, so no commit gate sees a half-made task.
  // The row is `starting` from here to the final transaction: it opens nothing, but other starts and dependents see it.
  // A planned task is claimed before any git work, so two simultaneous calls cannot both promote it.
  const id = tx(e, () => {
    if (planned) {
      claimPlanned(e, planned.id, input.actor);
      return planned.id;
    }
    gate(); // again under the write lock, so two overlapping starts cannot both pass
    const made = Number(e.db.prepare(
      "INSERT INTO tasks (title, type, goal, done_check, status, branch, cwd, base_sha, created_by, created_at, parent_id, task_group, feature_key) VALUES (?, ?, ?, ?, 'starting', '', '', ?, ?, ?, ?, ?, ?)",
    ).run(title, type, goal, done_check, from.sha, by, now, parentId, group, feature_key).lastInsertRowid);
    insertAreas(e, made, areas);
    logEvent(e, input.actor, "task_claimed", made, { from: "new" });
    return made;
  });
  const name = `${id}-${slug(title)}`;
  const branch = `${parent ? "task" : "feat"}/${name}`;
  try {
    // The start point is the resolved sha, so the new branch tracks no upstream.
    const { path, reused } = ensureWorktree(e, { under: checkout, name, branch, base: from.sha, reuse: planned !== undefined });
    ensureWorktreeExclude(e);
    logEvent(e, input.actor, "worktree_created", id, { path, branch, base: from.ref, ...(reused ? { reused: true } : {}) });
    const setup = runWorktreeSetup(e, path);
    if (setup && !setup.ok) logEvent(e, input.actor, "worktree_setup_failed", id, { output_tail: setup.output_tail });
    const base_sha = runBounded(e, path, "git", ["rev-parse", "HEAD"]).stdout.trim() || from.sha;
    return tx(e, () => {
      const r = e.db.prepare("UPDATE tasks SET status = 'open', cwd = ?, branch = ?, base_sha = ? WHERE id = ? AND status = 'starting'").run(path, branch, base_sha, id);
      if (r.changes !== 1) throw new EngineError("TASK_CLOSED", `task #${id} was released while it was starting`);
      insertSteps(e, id, parent ? workerSteps(typeSteps) : typeSteps);
      insertBinding(e, id, input.actor);
      logEvent(e, input.actor, "task_started", id, started(branch));
      return { ...view(e, id), worktree_path: path, ...(setup ? { setup } : {}), held_in_area, ...(onDefault ? { auto_worktree: true as const } : {}) };
    });
  } catch (x) {
    // A new task stays cancelled; a planned one stays planned. No open task remains. A worktree already made is kept.
    // Only the row this call claimed: never a task another process has opened or released in the meantime.
    // A planned task gets its placeholder cwd (the parent's) back, as withdraw_task does.
    e.db.prepare(`UPDATE tasks SET status = ?, cwd = ${planned ? "COALESCE((SELECT cwd FROM tasks p WHERE p.id = tasks.parent_id), '')" : "''"}, branch = '' WHERE id = ? AND status = 'starting'`).run(planned ? "planned" : "cancelled", id);
    logEvent(e, input.actor, "worktree_failed", id, { error: x instanceof Error ? x.message : String(x) });
    throw x;
  }
}

export function insertEvidence(e: Engine, task_id: number, step: string, kind: EvidenceKind, ok: boolean,
  payload: Record<string, unknown>, actor: Actor): void {
  e.db.prepare(
    "INSERT INTO evidence (task_id, step, kind, ok, payload_json, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(task_id, step, kind, ok ? 1 : 0, JSON.stringify(payload), actorId(actor), iso(e));
}

/**
 * Mark the step done; close the task if it was the last one (a task that can never reach main gives up its claims as it
 * closes). Call inside a transaction. Returns whether the task closed.
 */
export function finishStep(e: Engine, task_id: number, step: string, actor: Actor): boolean {
  e.db.prepare("UPDATE steps SET status = 'done', done_at = ? WHERE task_id = ? AND name = ?").run(iso(e), task_id, step);
  const left = e.db.prepare("SELECT COUNT(*) c FROM steps WHERE task_id = ? AND status NOT IN ('done','skipped')")
    .get(task_id) as { c: number };
  if (left.c > 0) return false;
  e.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(task_id);
  releaseOnClose(e, task_id, actor);
  return true;
}

function bad(message: string): never {
  throw new EngineError("BAD_EVIDENCE", message);
}

function assertNext(v: TaskView, step: string): void {
  if (v.task.status !== "open") throw new EngineError("TASK_CLOSED", `task ${v.task.id} is ${v.task.status}`);
  if (!v.next || v.next.name !== step) {
    throw new EngineError("OUT_OF_ORDER", `step "${step}" is not next; the next step is "${v.next?.name}"`);
  }
}

const PR_URL = /^https:\/\/\S+\/pull\/\d+$/;
/** The branch a pull request comes from and the one it goes into, as far as gh says. */
function prBranches(e: Engine, t: Task, url: string): { found: boolean; head?: string; into?: string } {
  if (!PR_URL.test(url ?? "")) return { found: false };
  const r = runBounded(e, t.cwd, "gh", ["pr", "view", url, "--json", "headRefName,baseRefName"]);
  if (r.code !== 0) return { found: false };
  try {
    const { headRefName: head, baseRefName: into } = JSON.parse(r.stdout) as { headRefName?: unknown; baseRefName?: unknown };
    return { found: true, ...(typeof head === "string" ? { head } : {}), ...(typeof into === "string" && into !== "" ? { into } : {}) };
  } catch { return { found: true }; }
}

/** A review that asks for changes is taken for as long as the task is open, also after another reviewer approved or before the step is next. */
function assertReviewable(v: TaskView): void {
  if (v.task.status !== "open") throw new EngineError("TASK_CLOSED", `task ${v.task.id} is ${v.task.status}`);
  const step = v.steps.find((s) => s.name === "review");
  if (!step || step.status === "skipped") throw new EngineError("OUT_OF_ORDER", `task #${v.task.id} has no open review; the next step is "${v.next?.name}"`);
}

/**
 * `open`: why the step stays open although the evidence was recorded: a review that asks for changes (`ok` false), or an
 * approval of a commit the branch has moved on from (`ok` true).
 */
interface Checked { payload: Record<string, unknown>; open?: { ok: boolean; note: string } }

/**
 * Check the evidence (may spawn git/gh, so it runs outside any transaction) and return the payload to store.
 * Invalid evidence throws; evidence that is valid but does not finish the step is returned with `open`.
 */
function checkEvidence(e: Engine, v: TaskView, step: string, ev: EvidenceInput, actor: Actor): Checked {
  const run = (file: string, args: string[]) => runBounded(e, v.task.cwd, file, args);
  switch (ev.kind) {
    case "note":
      if (!ev.text || !ev.text.trim()) bad("a note must not be blank");
      if (step === "reuse_check" && e.policy.code_map.enabled) {
        const rows = e.db.prepare(
          "SELECT id FROM code_queries WHERE task_id = ? AND recorded_by = ? AND ok = 1 AND auto = 0 AND tool IN ('find_existing','context_for') ORDER BY id",
        ).all(v.task.id, actorId(actor)) as { id: number }[];
        if (rows.length === 0) {
          bad(`reuse_check needs a find_existing or context_for search you ran yourself for task #${v.task.id}; the automatic context from start_task and other agents' searches don't count`);
        }
        return { payload: { text: ev.text, queries: rows.map((r) => r.id) } };
      }
      return { payload: { text: ev.text } };
    case "commit": {
      if (!/^[0-9a-fA-F]{4,64}$/.test(ev.sha ?? "")) bad(`not a valid commit sha: ${ev.sha}`);
      const found = run("git", ["rev-parse", "--verify", "--quiet", `${ev.sha}^{commit}`]);
      if (found.code !== 0) bad(`commit ${ev.sha} does not exist`);
      const sha = found.stdout.trim();
      if (run("git", ["merge-base", "--is-ancestor", sha, `refs/heads/${v.task.branch}`]).code !== 0) {
        bad(`commit ${ev.sha} is not on the task branch ${v.task.branch}`);
      }
      // Only work made after the task started counts: the commit must not already be in the base.
      const old = run("git", ["merge-base", "--is-ancestor", sha, v.task.base_sha]).code;
      if (old === 0) bad(`commit predates the task: ${ev.sha} is already in its base ${v.task.base_sha}`);
      if (old !== 1) bad(`git could not compare commit ${ev.sha} with the task's base ${v.task.base_sha}`);
      return { payload: { sha } };
    }
    case "pr": {
      if (!PR_URL.test(ev.url ?? "")) bad(`not a pull request url: ${ev.url}`);
      const { found, head, into } = prBranches(e, v.task, ev.url);
      if (!found) bad(`gh could not find the pull request ${ev.url}`);
      if (head === undefined) bad(`gh returned no head branch for ${ev.url}`);
      if (head !== v.task.branch) bad(`PR is for branch ${head}, task is on ${v.task.branch}`);
      // A stacked PR answers for its own changes: it is compared with the branch it goes into.
      const base = into;
      const unreviewed = reviewNeeded(e, v.task, base);
      if (unreviewed.length > 0) {
        requireReview(e, v.task, unreviewed, actor);
        bad(`this PR is not finished: ${reviewNote(e, v.task, unreviewed)}\nThen record pr again`);
      }
      const changed = checkChanges(e, v.task, base);
      if (changed.length === 0) return { payload: { url: ev.url, head_ref: head } };
      const b = run("gh", ["pr", "view", ev.url, "--json", "body"]);
      let body: unknown;
      try { body = b.code === 0 ? (JSON.parse(b.stdout) as { body?: unknown }).body : undefined; } catch { body = undefined; }
      if (typeof body !== "string") bad(`gh returned no description for ${ev.url}`);
      if (!namesChanges(body, changed)) {
        bad(`this PR changes how the work is checked and its description does not say so. Add a "## Checks changed" section that names each file and says why (gh pr edit ${ev.url} --body-file <file>), then record pr again:\n${listChanges(changed)}`);
      }
      return { payload: { url: ev.url, head_ref: head, checks_changed: changed } };
    }
    case "review": {
      const refused = notAReviewer(e, v.task, actor);
      if (refused !== null) bad(refused);
      if (!ev.findings.trim()) bad("say in findings what you checked and what you found");
      // The branch may have moved while the reviewer read, so only the reviewer can say which commit it was.
      if (ev.commit === undefined && ev.verdict === "approve") {
        bad(`name the commit you read in commit: the one git -C ${v.task.cwd} rev-parse HEAD gave when you started reading`);
      }
      if (ev.commit !== undefined && !/^[0-9a-fA-F]{4,64}$/.test(ev.commit)) bad(`not a valid commit sha: ${ev.commit}`);
      const read = run("git", ["rev-parse", "--verify", "--quiet", `${ev.commit ?? `refs/heads/${v.task.branch}`}^{commit}`]);
      if (read.code !== 0 && ev.commit !== undefined) bad(`commit ${ev.commit} does not exist`);
      const sha = read.code === 0 ? read.stdout.trim() : null;
      const payload = { verdict: ev.verdict, findings: ev.findings, ...(sha !== null ? { head_sha: sha } : {}) };
      if (ev.verdict !== "approve") {
        return { payload, open: { ok: false, note: "changes requested: recorded, and the review step stays open. The author fixes them, then a reviewer reads the new commit." } };
      }
      const left = changedSince(e, v.task, sha!, codeChanges(e, v.task));
      if (left.length === 0) return { payload };
      return { payload, open: { ok: true, note: `your approval covers ${sha}, but the branch has moved on, so the review step stays open. Read these files as they are now and record review again with the new commit:\n${listChanges(left)}` } };
    }
    case "merged": {
      const parent = v.task.parent_id === null ? undefined
        : e.db.prepare("SELECT * FROM tasks WHERE id = ?").get(v.task.parent_id) as unknown as Task | undefined;
      if (!parent) bad(`task #${v.task.id} has no parent feature, so there is nothing to merge into`);
      const head = runBounded(e, parent.cwd, "git", ["rev-parse", "--verify", "--quiet", `refs/heads/${v.task.branch}^{commit}`]);
      if (head.code !== 0) bad(`no such branch: ${v.task.branch}`);
      const sha = head.stdout.trim();
      if (runBounded(e, parent.cwd, "git", ["merge-base", "--is-ancestor", sha, `refs/heads/${parent.branch}`]).code !== 0) {
        bad(`${v.task.branch} is not merged into ${parent.branch} yet; merge it there first (git -C ${parent.cwd} merge --no-ff ${v.task.branch})`);
      }
      // The implement work must be in the feature too: a branch reset to its fork point would pass the check above.
      const last = v.evidence.filter((x) => x.kind === "commit" && x.ok).at(-1)?.payload.sha;
      if (typeof last === "string" && runBounded(e, parent.cwd, "git", ["merge-base", "--is-ancestor", last, `refs/heads/${parent.branch}`]).code !== 0) {
        bad(`commit ${last} from this task is not in ${parent.branch}; merge ${v.task.branch} there first (git -C ${parent.cwd} merge --no-ff ${v.task.branch})`);
      }
      return { payload: { head: sha, into: parent.branch } };
    }
    default:
      return bad(`unsupported evidence kind for step ${step}`);
  }
}

export function completeStep(e: Engine, input: { task_id: number; step: string; evidence: EvidenceInput; actor: Actor }): StepResult {
  let v = view(e, input.task_id);
  // A review the engine asked for can be over by now: the code was taken back, or it belongs to the PR this one is stacked on.
  if (input.step === "pr" && input.evidence.kind === "pr" && v.next?.name === "review" && v.task.status === "open"
    && reviewNeeded(e, v.task, prBranches(e, v.task, input.evidence.url).into).length === 0) {
    settleReview(e, v.task, input.actor);
    v = view(e, input.task_id);
  }
  const wantsChanges = input.step === "review" && input.evidence.kind === "review" && input.evidence.verdict === "changes";
  const assertTurn = (now: TaskView) => (wantsChanges ? assertReviewable(now) : assertNext(now, input.step));
  assertTurn(v);
  const required = STEP_EVIDENCE[input.step];
  if (required === "command") {
    bad(`step "${input.step}" needs a command result; use run_check, not hand-written evidence`);
  }
  if (input.evidence.kind !== required) bad(`step "${input.step}" needs ${required} evidence, got ${input.evidence.kind}`);
  // Spawning git/gh happens before BEGIN IMMEDIATE so a slow check never holds the write lock.
  const { payload, open } = checkEvidence(e, v, input.step, input.evidence, input.actor);
  // The merge's conflicting paths are found here, outside the lock, and written in the same transaction as the step,
  // so another session's status cannot record the grant clean in between.
  const mergeFeature = input.step === "merge" && !open && v.task.parent_id !== null
    ? e.db.prepare("SELECT * FROM tasks WHERE id = ?").get(v.task.parent_id) as unknown as Task | undefined : undefined;
  const conflicts = mergeFeature && typeof payload.head === "string" ? mergeConflictGrants(e, v.task, mergeFeature, payload.head) : [];
  const result = tx(e, () => {
    // Re-check under the write lock: the task may have moved while the evidence was checked.
    assertTurn(view(e, input.task_id));
    insertEvidence(e, v.task.id, input.step, required, open?.ok ?? true, payload, input.actor);
    if (open) {
      logEvent(e, input.actor, "evidence", v.task.id, { step: input.step, kind: required, ok: open.ok });
      if (!open.ok) reopenReview(e, v.task, input.actor);
      return view(e, v.task.id);
    }
    const closed = finishStep(e, v.task.id, input.step, input.actor);
    logEvent(e, input.actor, "step_done", v.task.id, { step: input.step, kind: required, closed });
    if (input.step === "merge" && v.task.parent_id !== null) {
      recordMergeConflicts(e, conflicts);
      const feature = e.db.prepare("SELECT * FROM tasks WHERE id = ?").get(v.task.parent_id) as unknown as Task;
      // A cancelled or finished feature has no one to hold the files: they are released, not passed.
      if (feature.status === "open") passClaims(e, v.task, feature, input.actor);
      else releaseClaims(e, v.task, input.actor, `feature #${feature.id} is ${feature.status}`);
    }
    return view(e, v.task.id);
  });
  if (open) return { ...result, note: open.note };
  if (input.step === "merge") {
    // The worker is merged: its worktree goes (kept if dirty). The step is already recorded, so a failure here does not undo it.
    removeWorktreeLogged(e, v.task);
    logEvent(e, input.actor, "task_merged", v.task.id, { into: payload.into });
  }
  if (result.task.status === "done") removeOnClose(e, v.task.id);
  recordOutcomes(e, { remote: false });
  return result;
}

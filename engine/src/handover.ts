import type { Engine } from "./engine";
import { checkoutOf } from "./graph";
import { withMember, type EngineDeps } from "./place";
import { HOOK_GIT_TIMEOUT_MS, getTask, insertBinding, listOpen, logEvent, runBounded, tx, type TaskView } from "./tasks";
import { EngineError, actorId, type Actor, type Evidence } from "./types";
import { resolveRepo, type Member, type Workspace } from "./workspace";

export type HandoverKind = "task" | "session";

interface BodyBase {
  kind: HandoverKind; auto: boolean; created_at: string; from_session: string;
  decisions: { what: string; why: string }[]; open_questions: string[];
}
export interface TaskHandoverBody extends BodyBase {
  kind: "task";
  task: { id: number; title: string; type: string; goal: string; done_check: string; branch: string; cwd: string; base_sha: string };
  steps: { name: string; status: string; evidence: { kind: string; ok: boolean; summary: string }[] }[];
  next_step: string | null;
  commits: string[];
  files: string[];
  git_error?: string;
}
export interface SessionHandoverBody extends BodyBase {
  kind: "session";
  goal: string;
  plan: string[];
  files: string[];
  tasks: TaskHandoverBody[];
}
export interface Handover {
  id: number; kind: HandoverKind; task_id: number | null; from_session: string; created_at: string;
  auto: boolean; consumed_by: string | null; consumed_at: string | null;
  /** The checkout it was saved from; null on handovers saved before schema 4. */
  checkout: string | null;
  body: TaskHandoverBody | SessionHandoverBody;
}
export interface HandoverInput {
  goal?: string; plan?: string[]; decisions?: { what: string; why: string }[];
  open_questions?: string[]; files?: string[]; workers_done?: boolean;
}

export const MAX_COMMITS = 30;
export const MAX_FILES = 50;

interface Row {
  id: number; kind: HandoverKind; task_id: number | null; from_session: string; created_at: string;
  auto: number; body_json: string; consumed_by: string | null; consumed_at: string | null; checkout: string | null;
}
const toHandover = ({ auto, body_json, ...r }: Row): Handover => ({ ...r, auto: auto === 1, body: JSON.parse(body_json) });

const iso = (e: Engine) => e.now().toISOString();

function cap(items: string[], max: number): string[] {
  return items.length <= max ? items : [...items.slice(0, max), `+${items.length - max} more`];
}

function summarize(ev: Evidence): string {
  const p = ev.payload as Record<string, unknown>;
  switch (ev.kind) {
    case "commit": return String(p.sha ?? "").slice(0, 7);
    case "command": return p.timed_out ? `${p.command} timed out` : p.printed_too_much ? `${p.command} printed too much` : `${p.command} exit ${p.exit_code}`;
    case "pr": return String(p.url ?? "");
    case "review": return `${p.verdict} by ${ev.recorded_by}`;
    default: return String(p.text ?? "").replace(/\s+/g, " ").slice(0, 120);
  }
}

function git(e: Engine, cwd: string, args: string[]): string {
  const r = runBounded(e, cwd, "git", args, HOOK_GIT_TIMEOUT_MS);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
  return r.stdout;
}
const lines = (s: string) => s.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.length > 0);

export function buildTaskBody(e: Engine, v: TaskView, input: HandoverInput, actor: Actor, auto: boolean): TaskHandoverBody {
  const t = v.task;
  let commits: string[] = [];
  let files: string[] = [];
  let git_error: string | undefined;
  try {
    const range = `${t.base_sha}..refs/heads/${t.branch}`;
    commits = lines(git(e, t.cwd, ["log", "--format=%h %s", range]));
    const changed = lines(git(e, t.cwd, ["diff", "--name-only", range]));
    const dirty = lines(git(e, t.cwd, ["status", "--porcelain"])).map((l) => l.slice(3).split(" -> ").pop() as string);
    files = [...changed, ...dirty];
  } catch (err) {
    commits = [];
    files = [];
    git_error = err instanceof Error ? err.message : String(err);
  }
  files = [...new Set([...files, ...(input.files ?? [])])].sort();
  return {
    kind: "task", auto, created_at: iso(e), from_session: actor.session_id,
    decisions: input.decisions ?? [], open_questions: input.open_questions ?? [],
    task: { id: t.id, title: t.title, type: t.type, goal: t.goal, done_check: t.done_check, branch: t.branch, cwd: t.cwd, base_sha: t.base_sha },
    steps: v.steps.map((s) => ({
      name: s.name, status: s.status,
      evidence: v.evidence.filter((x) => x.step === s.name).map((x) => ({ kind: x.kind, ok: x.ok, summary: summarize(x) })),
    })),
    next_step: v.next?.name ?? null,
    commits: cap(commits, MAX_COMMITS),
    files: cap(files, MAX_FILES),
    ...(git_error ? { git_error } : {}),
  };
}

function boundIds(e: Engine, session_id: string, agentOnly?: boolean): Set<number> {
  const rows = e.db.prepare(
    `SELECT DISTINCT task_id FROM task_bindings WHERE session_id = ?${agentOnly ? " AND agent_id IS NOT NULL" : ""}`,
  ).all(session_id) as { task_id: number }[];
  return new Set(rows.map((r) => r.task_id));
}

/** Open tasks bound to the session. */
export function sessionTasks(e: Engine, session_id: string): TaskView[] {
  const ids = boundIds(e, session_id);
  return listOpen(e).filter((v) => ids.has(v.task.id));
}

/** Open tasks bound to the session by a worker whose part (up to and including "test") is unfinished. */
export function busyWorkerTasks(e: Engine, session_id: string): TaskView[] {
  const ids = boundIds(e, session_id, true);
  return listOpen(e).filter((v) => {
    if (!ids.has(v.task.id) || !v.next) return false;
    const test = v.steps.find((s) => s.name === "test");
    return !test || v.next.ordinal <= test.ordinal;
  });
}

function insertHandover(e: Engine, kind: HandoverKind, task_id: number | null, actor: Actor, auto: boolean,
  body: TaskHandoverBody | SessionHandoverBody, checkout: string): Handover {
  const r = e.db.prepare(
    "INSERT INTO handovers (kind, task_id, from_session, created_at, auto, body_json, checkout) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(kind, task_id, actor.session_id, body.created_at, auto ? 1 : 0, JSON.stringify(body), checkout);
  const id = Number(r.lastInsertRowid);
  logEvent(e, actor, "handover_saved", task_id, { id, kind, auto });
  return toHandover(e.db.prepare("SELECT * FROM handovers WHERE id = ?").get(id) as unknown as Row);
}

export function saveTaskHandover(e: Engine, task_id: number, input: HandoverInput, actor: Actor, auto = false): Handover {
  const v = getTask(e, task_id);
  const body = buildTaskBody(e, v, input, actor, auto);
  return tx(e, () => insertHandover(e, "task", task_id, actor, auto, body, v.task.cwd));
}

export function latestSessionHandover(e: Engine, session_id: string): Handover | null {
  const row = e.db.prepare("SELECT * FROM handovers WHERE kind = 'session' AND from_session = ? ORDER BY id DESC LIMIT 1")
    .get(session_id) as unknown as Row | undefined;
  return row ? toHandover(row) : null;
}

function lastConsumedBy(e: Engine, session_id: string): Handover | null {
  const row = e.db.prepare("SELECT * FROM handovers WHERE kind = 'session' AND consumed_by LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 1")
    .get(`${session_id.replace(/[\\%_]/g, "\\$&")}/%`) as unknown as Row | undefined;
  return row ? toHandover(row) : null;
}

/** The refusal while workers are mid-task; `repo` names each task's repository from HQ. */
function busyRefusal(busy: { repo?: string; v: TaskView }[]): EngineError {
  const noTest = busy.some(({ v }) => !v.steps.some((s) => s.name === "test"));
  return new EngineError("BAD_EVIDENCE",
    `workers are still mid-task: ${busy.map(({ repo, v }) => `${repo ? `${repo} ` : ""}#${v.task.id} next: ${v.next?.name}`).join(", ")}; wait for them or pass workers_done${
      noTest ? " (a worker-bound task with no test step counts as busy until it closes; pass workers_done if the workers are finished)" : ""}`);
}

/** An auto handover keeps what the agent last said (goal, plan, decisions, questions, files) from the previous one. */
function carriedInput(input: HandoverInput, prev: Handover | null): HandoverInput {
  const pb = prev?.body as SessionHandoverBody | undefined;
  return {
    ...input,
    goal: input.goal ?? pb?.goal, plan: input.plan ?? pb?.plan,
    decisions: input.decisions ?? pb?.decisions, open_questions: input.open_questions ?? pb?.open_questions,
    files: input.files ?? pb?.files?.filter((f) => !/^\+\d+ more$/.test(f)),
  };
}

/** A session handover's body: the shared part from `merged`, and the session's open tasks in this repository. */
function sessionBody(e: Engine, merged: HandoverInput, actor: Actor, auto: boolean): SessionHandoverBody {
  const tasks = sessionTasks(e, actor.session_id).map((v) => buildTaskBody(e, v, {}, actor, auto));
  return {
    kind: "session", auto, created_at: iso(e), from_session: actor.session_id,
    decisions: merged.decisions ?? [], open_questions: merged.open_questions ?? [],
    goal: merged.goal ?? "", plan: merged.plan ?? [],
    files: cap([...new Set(merged.files ?? [])].sort(), MAX_FILES), tasks,
  };
}

/** `cwd` is the saving session's working directory; its checkout scopes who is offered the handover. */
export function saveSessionHandover(e: Engine, input: HandoverInput, actor: Actor, auto = false, cwd?: string): Handover {
  if (!input.workers_done && !auto) {
    const busy = busyWorkerTasks(e, actor.session_id);
    if (busy.length > 0) throw busyRefusal(busy.map((v) => ({ v })));
  }
  const prev = auto ? (latestSessionHandover(e, actor.session_id) ?? lastConsumedBy(e, actor.session_id)) : null;
  const body = sessionBody(e, carriedInput(input, prev), actor, auto);
  const checkout = checkoutOf(e, cwd ?? e.cwd);
  return tx(e, () => insertHandover(e, "session", null, actor, auto, body, checkout));
}

/** One workspace member's handover row, named by the member. */
export interface MemberHandover { repo: string; handover: Handover }

const newest = (hs: (Handover | null)[]): Handover | null =>
  hs.reduce<Handover | null>((best, h) => (h && (!best || h.created_at > best.created_at) ? h : best), null);

/** The newest of a session's rows: its goal and age stand for the group, whose rows may come from different saves. */
export const newestRow = (g: MemberHandover[]): Handover | null => newest(g.map((r) => r.handover));

/** A failure in one member after `done` already happened in the members `where`, which keep it. */
function partial(x: unknown, done: string, where: string[]): Error {
  const message = `${x instanceof Error ? x.message : String(x)} (${done} in ${where.join(", ")}, and stays there)`;
  return x instanceof EngineError ? new EngineError(x.code, message) : new Error(message);
}

/**
 * Run `fn` in each member in order. Each member's writes are its own transaction, so when one fails after others
 * succeeded those stay; the error says where `done` already happened.
 */
function eachMember<T>(members: Member[], deps: EngineDeps, done: string, fn: (e: Engine, m: Member) => T): T[] {
  const out: T[] = [];
  for (const m of members) {
    try {
      out.push(withMember(m, deps, (e) => fn(e, m)));
    } catch (x) {
      if (out.length === 0) throw x;
      throw partial(x, done, members.slice(0, out.length).map((d) => d.name));
    }
  }
  return out;
}

const WAITING_ROWS = "consumed_at IS NULL AND kind = 'session' AND from_session = ? AND checkout = ?";

/**
 * An HQ session's handover (section 16): a row in each set-up member where the session holds tasks, or in every set-up
 * member when it holds none. The rows share the goal, plan, decisions and questions; each has its member's tasks and
 * `checkout` set to the workspace folder. Every member is read before any row is written, so a worker mid-task in any
 * of them refuses the whole handover. The session's older waiting rows in the other members are superseded, as a newer
 * session handover supersedes an older one in a repository.
 *
 * A manual handover fails, naming the member, when a member can't be opened: it can't tell whether the session works
 * there. An automatic one (PreCompact) skips that member: it needs no busy check, and the member can't take a row.
 */
export function saveWorkspaceHandover(ws: Workspace, deps: EngineDeps, input: HandoverInput, actor: Actor, auto: boolean): MemberHandover[] {
  const setUp = ws.members.filter((m) => m.set_up);
  if (setUp.length === 0) throw new EngineError("NOT_SET_UP", `no member of ${ws.root} is set up, so there is nowhere to save the handover`);
  const seen = setUp.flatMap((m) => {
    try {
      return [withMember(m, deps, (e) => ({
        m,
        holds: sessionTasks(e, actor.session_id).length > 0,
        busy: input.workers_done || auto ? [] : busyWorkerTasks(e, actor.session_id).map((v) => ({ repo: m.name, v })),
        own: auto ? latestSessionHandover(e, actor.session_id) : null,
        consumed: auto ? lastConsumedBy(e, actor.session_id) : null,
        waiting: e.db.prepare(`SELECT 1 FROM handovers WHERE ${WAITING_ROWS} LIMIT 1`).get(actor.session_id, ws.root) !== undefined,
      }))];
    } catch (x) {
      if (auto) return [];
      throw x;
    }
  });
  const busy = seen.flatMap((s) => s.busy);
  if (busy.length > 0) throw busyRefusal(busy);
  const merged = carriedInput(input, newest(seen.map((s) => s.own)) ?? newest(seen.map((s) => s.consumed)));
  const targets = (seen.some((s) => s.holds) ? seen.filter((s) => s.holds) : seen).map((s) => s.m);
  const saved = eachMember(targets, deps, "the handover was saved", (e, m) => {
    const body = sessionBody(e, merged, actor, auto);
    return { repo: m.name, handover: tx(e, () => insertHandover(e, "session", null, actor, auto, body, ws.root)) };
  });
  for (const { m } of seen.filter((s) => s.waiting && !targets.includes(s.m))) {
    try {
      withMember(m, deps, (e) => tx(e, () => e.db.prepare(`UPDATE handovers SET consumed_by = ?, consumed_at = ? WHERE ${WAITING_ROWS}`)
        .run(actorId(actor), iso(e), actor.session_id, ws.root)));
    } catch (x) {
      throw partial(x, "the handover was saved", targets.map((t) => t.name));
    }
  }
  return saved;
}

/** Ids of open tasks bound (by anyone in it) to the session. */
function openBoundIds(e: Engine, session_id: string): number[] {
  return (e.db.prepare(
    `SELECT DISTINCT t.id FROM tasks t JOIN task_bindings b ON b.task_id = t.id
     WHERE t.status = 'open' AND b.session_id = ? ORDER BY t.id`,
  ).all(session_id) as { id: number }[]).map((r) => r.id);
}

/**
 * When the handover's session last logged an event after saving it (ISO time), or null when it has not.
 * Activity after a handover means the session kept working, so it may still be running.
 */
export function activityAfter(e: Engine, h: Handover): string | null {
  const saved = e.db.prepare(
    "SELECT id FROM events WHERE kind = 'handover_saved' AND json_extract(payload_json, '$.id') = ? ORDER BY id LIMIT 1",
  ).get(h.id) as { id: number } | undefined;
  if (!saved) return null;
  // A refused edit is no work: a session that only tried one has not gone on.
  const row = e.db.prepare("SELECT at FROM events WHERE id > ? AND actor LIKE ? ESCAPE '\\' AND kind <> 'edit_denied' ORDER BY id DESC LIMIT 1")
    .get(saved.id, `${h.from_session.replace(/[\\%_]/g, "\\$&")}/%`) as { at: string } | undefined;
  return row?.at ?? null;
}

/** A session handover with plan items but no open task is dropped once it is this old. */
export const STALE_PLAN_MS = 24 * 3600 * 1000;

/**
 * Unconsumed handovers worth resuming: the newest session handover per session, and the newest task handover
 * per open task not covered by a newer one. A session handover whose session owns no open task is dropped when
 * it has no plan left, or when its session logged events after saving it (the session carried on and finished),
 * or when it is older than STALE_PLAN_MS. With `checkout`, only handovers saved from that checkout (see savedIn).
 * Automatic rows (saved at a compaction) restore their own session and are never offered to another, so they are
 * left out unless `includeAuto` is set (for a listing, or a resume that names the row).
 */
export function pendingHandovers(e: Engine, checkout?: string, opts: { includeAuto?: boolean } = {}): Handover[] {
  const rows = (e.db.prepare("SELECT * FROM handovers WHERE consumed_at IS NULL ORDER BY id").all() as unknown as Row[]).map(toHandover);
  const newestSession = new Map<string, Handover>();
  for (const h of rows) if (h.kind === "session") newestSession.set(h.from_session, h);
  const sessions = [...newestSession.values()];
  const open = new Set(listOpen(e).map((v) => v.task.id));
  const newestTask = new Map<number, Handover>();
  for (const h of rows) if (h.kind === "task" && h.task_id !== null && open.has(h.task_id)) newestTask.set(h.task_id, h);
  const tasks = [...newestTask.values()].filter((h) =>
    !sessions.some((s) => s.id > h.id && (s.body as SessionHandoverBody).tasks.some((t) => t.task.id === h.task_id)));
  const live = sessions.filter((h) => {
    if (openBoundIds(e, h.from_session).length > 0) return true;
    if ((h.body as SessionHandoverBody).plan.length === 0) return false;
    // Plan items but no open task: worth resuming only while the old session went quiet right after saving it.
    return activityAfter(e, h) === null && e.now().getTime() - Date.parse(h.created_at) < STALE_PLAN_MS;
  });
  // Newest and coverage are decided over every row, so an automatic row still supersedes what it replaced; then it is dropped.
  return [...live, ...tasks].filter((h) => opts.includeAuto === true || !h.auto)
    .filter((h) => checkout === undefined || savedIn(e, h) === checkout).sort((a, b) => a.id - b.id);
}

/** The checkout a handover belongs to. Rows saved before schema 4 fall back to the task's worktree, or the main checkout. */
export function savedIn(e: Engine, h: Handover): string {
  if (h.checkout) return h.checkout;
  return h.kind === "task" ? (h.body as TaskHandoverBody).task.cwd : e.repo.root;
}

/**
 * The waiting handovers an HQ session saved: in every set-up member, those with `checkout` set to the workspace folder.
 * A member that can't be opened fails the call, naming it, unless `unreadable` is given: then its name is added there
 * and the other members' rows are returned (the hooks fail open; a resume must not).
 */
export function workspaceHandovers(ws: Workspace, deps: EngineDeps, unreadable?: string[], opts: { includeAuto?: boolean } = {}): MemberHandover[] {
  return ws.members.filter((m) => m.set_up).flatMap((m) => {
    try {
      return withMember(m, deps, (e) => pendingHandovers(e, ws.root, opts).map((handover) => ({ repo: m.name, handover })));
    } catch (x) {
      if (unreadable === undefined) throw x;
      unreadable.push(m.name);
      return [];
    }
  });
}

/** Waiting workspace handovers grouped by the session that saved them, in the order they are listed. */
export function groupBySession(rows: MemberHandover[]): MemberHandover[][] {
  const groups = new Map<string, MemberHandover[]>();
  for (const r of rows) groups.set(r.handover.from_session, [...(groups.get(r.handover.from_session) ?? []), r]);
  return [...groups.values()];
}

/** A group as "a #3, b #2". */
export const groupRows = (g: MemberHandover[]): string => g.map((r) => `${r.repo} #${r.handover.id}`).join(", ");
/** A handover's goal, short, for a listing. */
export const handoverGoal = (h: Handover): string =>
  (h.body.kind === "session" ? (h.body as SessionHandoverBody).goal : (h.body as TaskHandoverBody).task.title).slice(0, 60) || "(none)";

/** The one session's group of waiting rows that `sel` names: any of its rows by repo and handover_id, or the only group. */
function pickGroup(ws: Workspace, groups: MemberHandover[][], sel: { repo?: string; handover_id?: number }): MemberHandover[] {
  if (sel.repo === undefined && sel.handover_id === undefined) {
    if (groups.length === 0) throw new EngineError("NO_TASK", `no workspace handover waiting in ${ws.root}`);
    if (groups.length > 1) {
      throw new EngineError("BAD_INPUT", `several sessions' handovers are waiting: ${groups.map((g) => {
        const h = newestRow(g)!;
        return `${groupRows(g)} (from ${h.from_session.slice(0, 8)}, goal: ${handoverGoal(h)})`;
      }).join("; ")}; pass repo and handover_id (ask the owner which)`);
    }
    return groups[0];
  }
  if (sel.repo === undefined || sel.handover_id === undefined) {
    throw new EngineError("BAD_INPUT", "pass repo and handover_id together; a handover id is one repository's");
  }
  const repo = resolveRepo(ws, sel.repo).name;
  const group = groups.find((g) => g.some((r) => r.repo === repo && r.handover.id === sel.handover_id));
  if (!group) throw new EngineError("NO_TASK", `no workspace handover #${sel.handover_id} waiting in ${repo}`);
  return group;
}

/**
 * Resume an HQ session's handover: every waiting row of one session across the members is consumed, and the caller is
 * bound to all their tasks. Another session's rows are untouched.
 */
export function consumeWorkspaceHandover(ws: Workspace, deps: EngineDeps, actor: Actor, sel: { repo?: string; handover_id?: number } = {}):
  { handovers: MemberHandover[]; views: { repo: string; view: TaskView }[] } {
  const named = sel.repo !== undefined || sel.handover_id !== undefined;
  const group = pickGroup(ws, groupBySession(workspaceHandovers(ws, deps, undefined, { includeAuto: named })), sel);
  const ids = new Map(group.map((r) => [r.repo, r.handover.id]));
  const results = eachMember(ws.members.filter((m) => ids.has(m.name)), deps, "the handover was resumed", (e, m) =>
    ({ repo: m.name, ...consumeHandover(e, actor, { handover_id: ids.get(m.name)! }) }));
  return {
    handovers: results.map(({ repo, handover }) => ({ repo, handover: handover! })),
    views: results.flatMap(({ repo, views }) => views.map((view) => ({ repo, view }))),
  };
}

/** Which handover to resume: a task's (task_id), one by id (handover_id), or else the newest pending session handover. */
export interface ResumeSelector { task_id?: number; handover_id?: number }

/**
 * Consume a handover and bind its open tasks to the caller. A session handover binds every task open now and bound
 * to its session (plus any still-open task its body lists); the returned body's tasks are rebuilt live.
 */
export function consumeHandover(e: Engine, actor: Actor, sel: ResumeSelector = {}, cwd?: string):
  { handover: Handover | null; views: TaskView[] } {
  const { task_id, handover_id } = sel;
  // With no selector, only the caller's own checkout counts, so one worktree's session never takes another's work.
  const here = task_id === undefined && handover_id === undefined ? checkoutOf(e, cwd ?? e.cwd) : null;
  const result = tx(e, () => {
    let handover: Handover | null = null;
    let ids: number[];
    const openTask = (id: number) => {
      const v = getTask(e, id);
      if (v.task.status !== "open") throw new EngineError("TASK_CLOSED", `task ${id} is ${v.task.status}`);
    };
    if (handover_id !== undefined) {
      const row = e.db.prepare("SELECT * FROM handovers WHERE id = ? AND consumed_at IS NULL").get(handover_id) as unknown as Row | undefined;
      if (!row) throw new EngineError("NO_TASK", `no handover #${handover_id} waiting`);
      handover = toHandover(row);
      if (handover.kind === "task") {
        openTask(handover.task_id as number);
        ids = [handover.task_id as number];
      } else ids = [];
    } else if (task_id !== undefined) {
      openTask(task_id);
      const row = e.db.prepare("SELECT * FROM handovers WHERE kind = 'task' AND task_id = ? AND consumed_at IS NULL ORDER BY id DESC LIMIT 1")
        .get(task_id) as unknown as Row | undefined;
      handover = row ? toHandover(row) : null;
      // A feature's open workers are bound with it.
      const workers = e.db.prepare("SELECT id FROM tasks WHERE parent_id = ? AND status = 'open' ORDER BY id").all(task_id) as { id: number }[];
      ids = [task_id, ...workers.map((w) => w.id)];
    } else {
      const waiting = pendingHandovers(e, here as string).filter((h) => h.kind === "session");
      if (waiting.length === 0) throw new EngineError("NO_TASK", `no session handover waiting in ${here}`);
      if (waiting.length > 1) {
        throw new EngineError("NO_TASK", `several session handovers are waiting here: ${waiting.map((h) => `#${h.id}`).join(", ")}; pass handover_id (ask the owner which)`);
      }
      handover = waiting[0];
      ids = [];
    }
    if (handover?.kind === "session") {
      const listed = (handover.body as SessionHandoverBody).tasks.map((t) => t.task.id);
      ids = [...new Set([...openBoundIds(e, handover.from_session), ...listed])].sort((a, b) => a - b);
    }
    if (handover) {
      e.db.prepare("UPDATE handovers SET consumed_by = ?, consumed_at = ? WHERE id = ?").run(actorId(actor), iso(e), handover.id);
      handover = { ...handover, consumed_by: actorId(actor), consumed_at: iso(e) };
      // Everything this handover supersedes is consumed with it, so stale ones never resurface.
      const covered = handover.kind === "session" ? ids : [handover.task_id as number];
      const marks = covered.map(() => "?").join(",");
      e.db.prepare(
        `UPDATE handovers SET consumed_by = ?, consumed_at = ? WHERE consumed_at IS NULL AND id < ? AND (${
          handover.kind === "session" ? "(kind = 'session' AND from_session = ?) OR " : ""}(kind = 'task' AND task_id IN (${marks || "NULL"})))`,
      ).run(actorId(actor), iso(e), handover.id, ...(handover.kind === "session" ? [handover.from_session] : []), ...covered);
    }
    const views: TaskView[] = [];
    for (const id of ids) {
      const v = getTask(e, id);
      if (v.task.status !== "open") continue;
      insertBinding(e, id, actor);
      views.push(v);
    }
    logEvent(e, actor, "resumed", handover?.task_id ?? task_id ?? null, { handover: handover?.id ?? null, tasks: views.map((v) => v.task.id) });
    return { handover, views };
  });
  const h = result.handover;
  if (h?.kind === "session") {
    // Git runs outside the transaction: the task part reflects the tasks as they are now, not at save time.
    const from: Actor = { session_id: h.from_session };
    const tasks = result.views.map((v) => buildTaskBody(e, v, {}, from, h.auto));
    return { handover: { ...h, body: { ...(h.body as SessionHandoverBody), tasks } }, views: result.views };
  }
  return result;
}

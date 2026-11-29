import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Engine } from "./engine";
import {
  buildTaskBody, groupBySession, groupRows, handoverGoal, latestSessionHandover, newestRow, saveWorkspaceHandover, sessionTasks, workspaceHandovers,
  type MemberHandover, type SessionHandoverBody, type TaskHandoverBody,
} from "./handover";
import {
  FRESH_COMPACT_MS, MAX_CONTEXT_TASKS, MAX_LISTED_HANDOVERS, compactState, ctxOut, dur, promptLines, stillRunning, stopReasons,
  type HookEvent, type HookOutput,
} from "./hooks";
import { withMember, withRoot, type EngineDeps } from "./place";
import { listOpen, ownsTask } from "./tasks";
import type { Member, Workspace } from "./workspace";

/** The session hooks of an HQ session (section 16, "Other hooks in an HQ session"). */
export function hqHook(name: string, ws: Workspace, ev: HookEvent, deps: EngineDeps): HookOutput {
  switch (name) {
    case "session-start": return sessionStart(ws, ev, deps);
    case "pre-compact": return preCompact(ws, ev, deps);
    case "user-prompt-submit": return promptSubmit(ws, ev, deps);
    case "stop": return stop(ws, { ...ev, hook_event_name: "Stop" }, deps);
    case "subagent-stop": return stop(ws, { ...ev, hook_event_name: "SubagentStop" }, deps);
    default: return null;
  }
}

const setUp = (ws: Workspace): Member[] => ws.members.filter((m) => m.set_up);

/**
 * `fn` in each set-up member where the session has bindings (with `agentOnly`, the event's agent), in member order.
 * A member that fails is skipped: these hooks fail open.
 */
function inBound<T>(ws: Workspace, ev: HookEvent, deps: EngineDeps, agentOnly: boolean, fn: (e: Engine, m: Member) => T): T[] {
  const out: T[] = [];
  for (const m of setUp(ws)) {
    try {
      withRoot(m.root, deps, (e) => {
        const bound = agentOnly
          ? e.db.prepare("SELECT 1 FROM task_bindings WHERE session_id = ? AND agent_id IS ? LIMIT 1").get(ev.session_id, ev.agent_id ?? null)
          : e.db.prepare("SELECT 1 FROM task_bindings WHERE session_id = ? LIMIT 1").get(ev.session_id);
        if (bound) out.push(fn(e, m));
      });
    } catch { /* fail open for this member */ }
  }
  return out;
}

function promptSubmit(ws: Workspace, ev: HookEvent, deps: EngineDeps): HookOutput {
  // The context-size nudge is the session's, not one member's, so it is said once.
  const lines = [...new Set(inBound(ws, ev, deps, false, (e, m) => promptLines(e, ev, m.name)).flat())];
  return lines.length ? ctxOut("UserPromptSubmit", lines.join("\n")) : null;
}

function stop(ws: Workspace, ev: HookEvent, deps: EngineDeps): HookOutput {
  const reasons = inBound(ws, ev, deps, ev.hook_event_name === "SubagentStop", (e, m) => stopReasons(e, ev, m.name)).flat();
  return reasons.length ? { decision: "block", reason: reasons.join("\n") } : null;
}

/** An automatic workspace handover before compaction, when the session holds tasks in any member. Never blocks. */
function preCompact(ws: Workspace, ev: HookEvent, deps: EngineDeps): HookOutput {
  try {
    // Workers do not write session handovers; only the main session's compaction does.
    const holds = !ev.agent_id && inBound(ws, ev, deps, false, (e) => sessionTasks(e, ev.session_id).length > 0).some(Boolean);
    if (holds) saveWorkspaceHandover(ws, deps, {}, { session_id: ev.session_id }, true);
  } catch { /* fail open */ }
  return null;
}

function sessionStart(ws: Workspace, ev: HookEvent, deps: EngineDeps): HookOutput {
  const lines = [`estack: workspace ${ws.root}. Rules follow the repository each action touches; pass repo to estack tools.`];
  const briefs: string[] = [];
  for (const m of setUp(ws)) {
    try {
      lines.push(withRoot(m.root, deps, (e) => memberLine(e, m, ev.session_id)));
    } catch (x) {
      lines.push(`${m.name}: estack can't read it (${(x instanceof Error ? x.message : String(x)).replace(/\s*\n\s*/g, " ")})`);
    }
    const brief = join(m.root, ".estack", "brief.md");
    if (existsSync(brief)) briefs.push(`brief: ${brief}`);
  }
  const bare = ws.members.filter((m) => !m.set_up).map((m) => m.name);
  if (bare.length) lines.push(`not set up (agents can't change these here): ${bare.join(", ")}`);
  lines.push(...(ev.source === "compact" ? compactLines(ws, ev, deps) : waitingLines(ws, deps)), ...briefs);
  return ctxOut("SessionStart", lines.join("\n"));
}

/** A member's open work: how many tasks are open, and its features with their keys, each this session's or not. */
function memberLine(e: Engine, m: Member, session_id: string): string {
  const open = listOpen(e);
  const features = open.filter((v) => v.task.parent_id === null);
  const listed = features.slice(0, MAX_CONTEXT_TASKS).map(({ task: t }) =>
    `feature #${t.id} ${t.title}${t.feature_key ? ` [${t.feature_key}]` : ""} (${ownsTask(e, session_id, t.id) ? "yours" : "another session"})`);
  if (features.length > MAX_CONTEXT_TASKS) listed.push(`+${features.length - MAX_CONTEXT_TASKS} more`);
  return `${m.name}: ${open.length} open${listed.length ? ` (${listed.join(", ")})` : ""}`;
}

/** The waiting workspace handovers, one group per session that saved them, and a line for each member that can't be read. */
function waitingLines(ws: Workspace, deps: EngineDeps): string[] {
  const unreadable: string[] = [];
  let offer: string[] = [];
  try {
    offer = offerLines(ws, deps, groupBySession(workspaceHandovers(ws, deps, unreadable)));
  } catch { /* context hooks fail open */ }
  return [...offer, ...unreadable.map((m) => `a handover may be waiting; ${m} can't be read`)];
}

/** How the waiting groups are offered: one group from a session that isn't still running is resumed now; otherwise the owner picks. */
function offerLines(ws: Workspace, deps: EngineDeps, groups: MemberHandover[][]): string[] {
  if (groups.length === 0) return [];
  const now = (deps.now ?? (() => new Date()))().getTime();
  const ago = (at: string) => dur(now - Date.parse(at));
  // A group may still be running when its session was active after saving it, in any member it has a row in.
  const active = groups.map((g) => g.map((r) => withMember(ws.members.find((m) => m.name === r.repo)!, deps, (e) => stillRunning(e, r.handover)))
    .reduce<string | null>((latest, at) => (at && (!latest || at > latest) ? at : latest), null));
  if (groups.length === 1 && active[0] === null) {
    const h = newestRow(groups[0])!;
    return [`estack: a workspace handover is waiting (from ${h.from_session.slice(0, 8)}, ${ago(h.created_at)} ago, goal: ${handoverGoal(h)}; ${
      groupRows(groups[0])}). Call the resume tool now, then re-read the files it lists and continue.`];
  }
  const extra = groups.length - MAX_LISTED_HANDOVERS;
  return [
    ...groups.slice(0, MAX_LISTED_HANDOVERS).map((g, i) => {
      const h = newestRow(g)!;
      return `${groupRows(g)} from ${h.from_session.slice(0, 8)} ${ago(h.created_at)} ago goal: ${handoverGoal(h)}${
        active[i] ? ` (that session was active ${ago(active[i])} ago; it may still be running)` : ""}`;
    }),
    ...(extra > 0 ? [`+${extra} more`] : []),
    groups.length === 1
      ? "estack: a workspace handover is waiting but its session may still be running; ask the owner whether to resume it, then call the resume tool with repo and handover_id."
      : "estack: several workspace handovers are waiting; ask the owner which one, then call the resume tool with repo and handover_id.",
  ];
}

/**
 * After a compaction: the state recorded by the session's fresh automatic rows, else its open tasks as they are now.
 * Each task is named with its member, and its files in full, since they sit in different members' worktrees.
 */
function compactLines(ws: Workspace, ev: HookEvent, deps: EngineDeps): string[] {
  const repoOf = new Map<TaskHandoverBody, string>();
  let shared = null as SessionHandoverBody | null;
  const tasks = inBound(ws, ev, deps, false, (e, m) => {
    const open = sessionTasks(e, ev.session_id);
    if (open.length === 0) return [];
    const h = latestSessionHandover(e, ev.session_id);
    const fresh = h?.auto && h.checkout === ws.root && e.now().getTime() - Date.parse(h.created_at) < FRESH_COMPACT_MS
      ? h.body as SessionHandoverBody : null;
    if (fresh && (!shared || fresh.created_at > shared.created_at)) shared = fresh;
    const bodies = fresh ? fresh.tasks : open.map((v) => buildTaskBody(e, v, {}, { session_id: ev.session_id }, true));
    return bodies.map((t) => {
      const b = { ...t, files: t.files.map((f) => (/^\+\d+ more$/.test(f) ? f : join(t.task.cwd, f))) };
      repoOf.set(b, m.name);
      return b;
    });
  }).flat();
  if (tasks.length === 0) return [];
  const ref = (t: TaskHandoverBody) => `${repoOf.get(t)} #${t.task.id}`;
  const reread = "Re-read the listed files before changing anything.";
  return shared
    ? [...compactState(shared, tasks, ref), `estack: context was compacted; this is the recorded state of your work. ${reread}`]
    : [...compactState({ decisions: [], open_questions: [] }, tasks, ref), `estack: context was compacted; these are your open tasks as they are now. ${reread}`];
}

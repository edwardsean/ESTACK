import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { refreshStatus } from "./outcomes";
import { activeClaims, allowEdit, claimStatus, claimSymbol, keptWorktrees, strayWorktrees } from "./claims";
import { DEFAULT_CHECK_TIMEOUT_MS, MAX_CHECK_TIMEOUT_MS, runCheck } from "./checks";
import { openEngine, type Engine } from "./engine";
import { runningBundle, TOOL_TOKEN, type Exec } from "./exec";
import {
  consumeHandover, consumeWorkspaceHandover, newestRow, saveSessionHandover, saveTaskHandover, saveWorkspaceHandover, type Handover, type MemberHandover,
} from "./handover";
import { dismissDuplicate } from "./duplicates";
import { runCodeQuery, taskContext, type CodeTool } from "./codemap";
import { assertMayChange, bindWorker, checkFeatureKey, completeStep, ownsTask, getTask, keyHolders, listOpen, startTask, type TaskView } from "./tasks";
import { acceptOverlap, planTasks, withdrawTask, type PlanTaskInput } from "./plan";
import { placeOf, withMember, workspaceStatus } from "./place";
import { EngineError, actorId, type Actor } from "./types";
import { resolveRepo, targetOf, type Member, type Workspace } from "./workspace";

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

const actorSchema = z.object({ session_id: z.string(), agent_id: z.string().optional() }).optional()
  .describe("who is calling; defaults to {session_id: \"unknown\"}");
const evidenceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("note"), text: z.string() }),
  z.object({ kind: z.literal("commit"), sha: z.string() }),
  z.object({ kind: z.literal("pr"), url: z.string() }),
  z.object({
    kind: z.literal("review"), verdict: z.enum(["approve", "changes"]), findings: z.string().describe("what you checked and what you found"),
    commit: z.string().optional().describe("the commit you read (git rev-parse HEAD in the worktree when you started); an approval needs it and covers only that commit"),
  }),
  z.object({ kind: z.literal("merged") }),
]);

const repoSchema = z.string().optional()
  .describe("the repository: a workspace member's folder name or a path inside it. A workspace session must pass it (status, a session handover and a resume without task_id excepted); a repository session leaves it out or names its own");

const text = (t: string, isError = false): Result => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

/** An HQ session's call: the workspace and the member it works in. Null in any other session. */
type InMember = { workspace: Workspace; member: Member } | null;

/** A call an HQ session makes on the whole workspace rather than one member, so it takes no repo. */
interface WholeWorkspace<A> { when: (a: A) => boolean; run: (ws: Workspace, a: A, actor: Actor) => unknown }

/** The main checkout a repository session's `repo` names: a path, absolute or from the folder holding the repository, so a bare name is a sibling folder. */
function namedRoot(own: string, repo: string): string | null {
  const t = targetOf(isAbsolute(repo) ? repo : join(dirname(own), repo));
  return t.kind === "repo" ? t.root : null;
}

/** In HQ, the checkout a code-map call reads: the stamped cwd when it is inside the member (a feature worktree), else the member's main checkout. */
function memberCwd(member: Member, cwd: string | undefined): string {
  if (cwd === undefined) return member.root;
  const t = targetOf(cwd);
  return t.kind === "repo" && t.root === member.root ? cwd : member.root;
}

type HandoverArgs = {
  task_id?: number; goal?: string; plan?: string[]; decisions?: { what: string; why: string }[]; open_questions?: string[];
  files?: string[]; workers_done?: boolean; cwd?: string; repo?: string; actor?: Actor;
};
const HANDOVER_SAVED = "Handover saved. Tell the owner: run /clear; the new session will load this automatically.";
const withRepo = ({ repo, handover }: MemberHandover) => ({ repo, ...handover });

/** What the resuming agent does next. From HQ each task is named with its repository. */
function resumeInstructions(handover: Handover | null, views: { repo?: string; view: TaskView }[]): string {
  const body = handover?.body;
  const goal = (body?.kind === "session" ? body.goal : "") || (views.length === 1 ? views[0].view.task.goal : "") || "(none recorded)";
  const next = views.map(({ repo, view: v }) => `${repo ? `${repo} ` : ""}#${v.task.id} ${v.next ? v.next.name : "done"}`).join(", ");
  return `Re-read every file listed in the handover before changing anything; do not trust a summary of code. Goal: ${goal}. Next: ${next}.`;
}

/** The tools that change a task: without the hook's stamp they fail rather than run unguarded. */
/**
 * A task without what its checks printed, what they ran with and what changed meanwhile: the agent has read it once, and every
 * later turn pays for a replay. `status` with a task_id has it all.
 */
const withoutOutput = (v: TaskView) => ({ ...v, evidence: v.evidence.map((x) => {
  const { output_tail: _tail, covered: _covered, scripts: _scripts, uncommitted: _uncommitted, changed_while_it_ran: _changed, script_changed, ...payload } = x.payload;
  return { ...x, payload: { ...payload, ...(script_changed === true ? { script_changed } : {}) } };
}) });

const TASK_CHANGING = new Set(["start_task", "complete_step", "run_check", "plan_tasks", "accept_overlap", "withdraw_task", "allow_edit", "claim_symbol", "dismiss_duplicate", "handover", "resume"]);
const HOOKS_OFF_MESSAGE = "this call carries no actor, so the PreToolUse hook did not run; the plugin's hooks are not loaded, the session runs outside the plugin, or a Claude Code change stopped them stamping calls. The gates are not live: report it to the owner and do no gated work";

/**
 * The self-check for an engine tool call in a set-up repository (call it once the engine has opened): a call with no
 * stamped actor means the hooks did not run. A task-changing tool throws HOOKS_OFF; a read tool gets the warning back.
 */
export function checkStamped(tool: string, actor: Actor | undefined): string | null {
  if (actor !== undefined) return null;
  if (TASK_CHANGING.has(tool)) throw new EngineError("HOOKS_OFF", HOOKS_OFF_MESSAGE);
  return `hooks may be off: ${HOOKS_OFF_MESSAGE}`;
}

type Deps = { exec?: Exec; now?: () => Date };
interface ToolDef { description: string; inputSchema: z.ZodRawShape }
type Handler = (args: unknown) => Result;

const codeToolDef = (argName: string, description: string, argHelp: string): ToolDef => ({
  description,
  inputSchema: {
    [argName]: z.string().describe(argHelp),
    task_id: z.number().int().optional(), cwd: z.string().optional().describe("the caller's working directory (stamped by the hook)"),
    repo: repoSchema, actor: actorSchema,
  },
});
/** The argument each code-map tool takes its query from. */
const CODE_ARG: Record<CodeTool, string> = { context_for: "area", find_existing: "description", who_uses: "symbol" };

/** The tools only the orchestrator's own session may call; a subagent (a call with an agent id) is refused them. */
const ORCHESTRATOR_ONLY = new Set(["start_task", "plan_tasks", "accept_overlap", "allow_edit", "withdraw_task"]);

/** Every engine tool's description and arguments, in the order the server lists them. */
const TOOLS: Record<string, ToolDef> = {
  start_task: {
    description: "Start a task of a policy-defined type; its steps are created in order.",
    inputSchema: {
      title: z.string().optional(), type: z.string().optional(), goal: z.string().optional(), done_check: z.string().optional(),
      branch: z.string().optional(),
      area: z.union([z.string(), z.array(z.string())]).optional().describe("the folders or files you will change, relative to the checkout root or absolute; with the code map on, the first one's context is returned"),
      worktree: z.boolean().optional().describe("make a feature its own branch and git worktree; a worker (a planned task, or one with parent_task_id) always gets one, so it needs no flag, and so does a task that ends in a PR started on the default branch (auto_worktree in the result)"),
      parent_task_id: z.number().int().optional().describe("the feature this task is a worker of"),
      group: z.string().optional(), task_id: z.number().int().optional().describe("start this planned task instead of making a new one"),
      feature_key: z.string().optional().describe("links a feature's tasks across repositories; left out, one is made from the title. Pass an existing feature's key to add this repository to it. A worker takes its feature's"),
      cwd: z.string().optional().describe("the caller's working directory; its worktree becomes the task's (stamped by the hook)"),
      repo: repoSchema, actor: actorSchema,
    },
  },
  context_for: codeToolDef("area", "Code map: what an area (folder or file) defines, what it uses and what uses it. Call it before writing code.", "folder or file path, relative to the checkout root or absolute"),
  find_existing: codeToolDef("description", "Code map: find existing functions that already do what you describe, before you write a new one.", "what you are about to write, in plain words"),
  who_uses: codeToolDef("symbol", "Code map: who calls or imports a symbol (name, or path::name).", "symbol name, or path::name"),
  dismiss_duplicate: {
    description: "Dismiss a possible duplicate the post-commit check found, with a reason. Not callable by the task's author.",
    inputSchema: { duplicate_id: z.number().int(), reason: z.string(), repo: repoSchema, actor: actorSchema },
  },
  plan_tasks: {
    description: "Record the worker tasks of a feature you own before starting them: each task's areas, the helpers it will add, and what it depends on. Returns the overlaps between tasks and with existing helpers.",
    inputSchema: {
      parent_task_id: z.number().int().describe("the feature these tasks belong to"),
      tasks: z.array(z.object({
        title: z.string(), type: z.string(), goal: z.string(), done_check: z.string(),
        area: z.array(z.string()).describe("the folders or files the task will change, relative to the checkout root or absolute; \".\" is the whole repository"),
        adds: z.array(z.string()).optional().describe("names of shared helpers the task plans to add"),
        depends_on: z.array(z.union([z.number().int(), z.string()])).optional().describe('task ids, or "#2" for the second task in this batch'),
        group: z.string().optional().describe("tasks in one group are one piece of work and never overlap each other"),
      })),
      repo: repoSchema, actor: actorSchema,
    },
  },
  accept_overlap: {
    description: "Accept an overlap between two tasks you are the CTO of. Between other CTOs' tasks only the owner can (estack allow).",
    inputSchema: { a: z.number().int(), b: z.number().int(), reason: z.string(), repo: repoSchema, actor: actorSchema },
  },
  withdraw_task: {
    description: "Cancel a planned task you own that has not started, or retire an open worker of yours that will not be merged (a bakeoff loser, a worker no longer needed): it is cancelled, its claims are released and its worktree is removed, unless it has uncommitted changes (then it is kept).",
    inputSchema: { task_id: z.number().int(), repo: repoSchema, actor: actorSchema },
  },
  status: {
    description: "Show one task (with task_id), or all open tasks with the active claims, kept worktrees and stray worktrees (engine worktrees no task accounts for). Each task says whether it is yours (mine). A workspace session without repo gets every member's.",
    inputSchema: { task_id: z.number().int().optional(), repo: repoSchema, actor: actorSchema },
  },
  claim_status: {
    description: "Who holds a file, the holder's goal, what it changed in the file (committed and not) and who was allowed in. Use it before deciding on allow_edit.",
    inputSchema: { path: z.string().describe("the file, relative to the checkout root"), repo: repoSchema, actor: actorSchema },
  },
  allow_edit: {
    description: "Let a task edit a file another task holds. Only the CTO of both tasks can; across CTOs the owner runs estack allow.",
    inputSchema: { task_id: z.number().int().describe("the task that may edit"), path: z.string(), reason: z.string(), repo: repoSchema, actor: actorSchema },
  },
  claim_symbol: {
    description: "Claim the name of a shared helper before you write it. Returns the existing helper to reuse, the task that already claimed the name, or claimed.",
    inputSchema: { task_id: z.number().int(), name: z.string(), file: z.string().describe("where you will put it"), repo: repoSchema, actor: actorSchema },
  },
  complete_step: {
    description: "Complete the task's next step with evidence of the kind that step requires. A review that asks for changes is taken at any time while the task is open.",
    inputSchema: { task_id: z.number().int(), step: z.string(), evidence: evidenceSchema, repo: repoSchema, actor: actorSchema },
  },
  run_check: {
    description: "Run the policy's fixed test or verify command for the task's next step and record the result. verify may run again while the task is open, after new commits: a push needs the newest verify on the pushed commit to have passed. The first failed verify on a commit is run once more by the engine; follow the note in the result. "
      + `A run is cut off after ${DEFAULT_CHECK_TIMEOUT_MS / 60_000} minutes: when the check needs longer, pass timeout_sec, up to ${MAX_CHECK_TIMEOUT_MS / 1000}. It holds for each run, so a verify that fails can take twice as long. The answer comes when the check has ended. Until then change nothing in the worktree and start no other check there.`,
    inputSchema: { task_id: z.number().int(), step: z.string(), timeout_sec: z.number().positive().optional().describe(`the limit of one run in seconds; ${DEFAULT_CHECK_TIMEOUT_MS / 1000} when left out, at most ${MAX_CHECK_TIMEOUT_MS / 1000}`), repo: repoSchema, actor: actorSchema },
  },
  handover: {
    description: "Save a handover so a fresh session (after /clear) can pick up the work. With task_id it covers that task; without, the whole session (from a workspace folder, in every repository it works in).",
    inputSchema: {
      task_id: z.number().int().optional(),
      goal: z.string().optional().describe("the owner's goal for the session"),
      plan: z.array(z.string()).optional().describe("remaining work not yet started as a task"),
      decisions: z.array(z.object({ what: z.string(), why: z.string() })).optional(),
      open_questions: z.array(z.string()).optional(),
      files: z.array(z.string()).optional().describe("files to re-read that git cannot see"),
      workers_done: z.boolean().optional().describe("override the check that no worker is mid-task"),
      cwd: z.string().optional().describe("the caller's working directory; its checkout scopes who is offered the handover (stamped by the hook)"),
      repo: repoSchema, actor: actorSchema,
    },
  },
  resume: {
    description: "Pick up a saved handover (the newest session one, a task's with task_id, or exactly one with handover_id) and bind its open tasks to this session. From a workspace folder it takes one session's handover in every repository; handover_id then comes with repo.",
    inputSchema: {
      task_id: z.number().int().optional(),
      handover_id: z.number().int().optional().describe("the handover the owner chose, from the start-of-session list (from a workspace folder, with its repo)"),
      cwd: z.string().optional().describe("the caller's working directory; with no selector only its checkout's handovers count (stamped by the hook)"),
      repo: repoSchema, actor: actorSchema,
    },
  },
};

/**
 * Every tool's handler, shared by the MCP server and `estack tool`, so both apply the same checks and give the same
 * result. Each call opens the engine in `cwd` (or the member an HQ call names) and closes it again.
 */
export function toolHandlers(cwd: string, deps: Deps = {}): Record<string, Handler> {
  /**
   * Open the engine for one call, run fn, always close the database, and turn every failure into an isError result.
   * The server's place is looked up on every call. In HQ the call runs in the member `repo` names and its result carries
   * `repo`, unless `whole` takes it for the whole workspace. `mine` names the task the call changes, if any: the caller's
   * session must own or be bound to it (NOT_YOURS), checked before the tool runs. A repository session's `repo` must name its own repository.
   */
  function tool<A extends { actor?: Actor; repo?: string }>(name: string, fn: (e: Engine, args: A, actor: Actor, hq: InMember) => unknown, whole?: WholeWorkspace<A>, mine?: (a: A) => number | undefined): Handler {
    return ((args: A): Result => {
      let e: Engine | undefined;
      try {
        const actor = args.actor ?? { session_id: "unknown" };
        if (actor.agent_id && ORCHESTRATOR_ONLY.has(name)) {
          throw new EngineError("OWNER_ONLY", `${name} is for the orchestrator, not a subagent; report to your orchestrator what you need and let it call ${name}`);
        }
        const place = placeOf(cwd);
        let hq: InMember = null;
        if (place.kind === "hq") {
          const ws = place.workspace;
          if (whole?.when(args)) {
            // The whole-workspace path opens no engine of its own; the check applies once any member is set up.
            const stamp = ws.members.some((m) => m.set_up) ? checkStamped(name, args.actor) : null;
            const out = whole.run(ws, args, actor);
            return text(JSON.stringify(stamp ? { ...(out as object), warning: stamp } : out, null, 2));
          }
          if (args.repo === undefined) {
            throw new EngineError("NO_REPO", `this is a workspace session; pass repo (one of: ${ws.members.map((m) => m.name).join(", ") || "none"})`);
          }
          hq = { workspace: ws, member: resolveRepo(ws, args.repo) };
        } else if (place.kind === "repo" && args.repo !== undefined && namedRoot(place.root, args.repo) !== place.root) {
          throw new EngineError("WRONG_REPO", `this session works in ${place.root}; work in ${args.repo} from a session started there`);
        }
        e = openEngine(hq ? hq.member.root : cwd, deps);
        if (hq) e.member = hq.member.name;
        const warning = checkStamped(name, args.actor);
        const own = mine?.(args);
        if (own !== undefined) assertMayChange(e, actor.session_id, own, hq ? hq.member.name : basename(e.repo.root));
        const out = fn(e, args, actor, hq);
        // An agent is on a worker task from its first successful task tool call, if its session is already on that task.
        const task_id = (args as { task_id?: unknown }).task_id;
        if (typeof task_id === "number" && actor.agent_id) {
          const related = e.db.prepare("SELECT 1 FROM task_bindings WHERE task_id = ? AND session_id = ?").get(task_id, actor.session_id)
            || ownsTask(e, actor.session_id, task_id);
          if (related) bindWorker(e, task_id, actor);
        }
        return text(JSON.stringify(hq || warning ? { ...(out as object), ...(hq ? { repo: hq.member.name } : {}), ...(warning ? { warning } : {}) } : out, null, 2));
      } catch (x) {
        if (x instanceof EngineError) return text(`${x.code}: ${x.message}`, true);
        return text(`internal error: ${x instanceof Error ? x.message : String(x)}`, true);
      } finally {
        try { e?.db.close(); } catch { /* nothing useful to do */ }
      }
    }) as Handler;
  }

  /**
   * KEY_TAKEN when the key has holders and the caller is not one of them (R17), counted in every set-up member from HQ,
   * else in this repository. A session that took a feature over through resume is a holder. A member whose engine won't
   * open fails the check, named.
   */
  function refuseTakenKey(e: Engine, key: string, actor: Actor, hq: InMember): void {
    const holders = new Set(keyHolders(e, key));
    for (const m of hq ? hq.workspace.members.filter((x) => x.set_up && x.root !== e.repo.root) : []) {
      for (const s of withMember(m, deps, (x) => keyHolders(x, key))) holders.add(s);
    }
    if (holders.size > 0 && !holders.has(actor.session_id)) {
      throw new EngineError("KEY_TAKEN", `feature key ${key} belongs to another session's feature; pick another or leave it out`);
    }
  }

  const codeTool = (name: CodeTool) => tool(name, (e, a: { task_id?: number; cwd?: string; actor?: Actor } & Record<string, unknown>, actor, hq) =>
    runCodeQuery(e, { tool: name, arg: String(a[CODE_ARG[name]]), actor, cwd: hq ? memberCwd(hq.member, a.cwd) : a.cwd, task_id: a.task_id }));

  return {
    start_task: tool("start_task", (e, a: { title?: string; type?: string; goal?: string; done_check?: string; branch?: string; area?: string | string[]; cwd?: string; worktree?: boolean; parent_task_id?: number; group?: string; task_id?: number; feature_key?: string; actor?: Actor }, actor, hq) => {
      const area = typeof a.area === "string" ? [a.area] : a.area;
      // A feature's key is checked for form, then against other sessions' features (R20). A worker or a planned task
      // inherits its feature's key, which startTask checks, so it opens no other member.
      if (a.feature_key !== undefined && a.parent_task_id === undefined && a.task_id === undefined) {
        checkFeatureKey(a.feature_key);
        refuseTakenKey(e, a.feature_key, actor, hq);
      }
      // From HQ the caller's checkout is the member's main checkout, and the task always gets its own worktree.
      const v = startTask(e, {
        title: a.title, type: a.type, goal: a.goal, done_check: a.done_check, branch: a.branch, cwd: hq ? hq.member.root : a.cwd, actor,
        worktree: hq ? true : a.worktree, parent_task_id: a.parent_task_id, area, group: a.group, task_id: a.task_id,
        feature_key: a.feature_key, workspace: hq ? hq.workspace.root : null,
      });
      // A planned task started by id alone gets the context of the first area it was planned with.
      const stored = e.db.prepare("SELECT path FROM task_areas WHERE task_id = ? ORDER BY rowid LIMIT 1").get(v.task.id) as { path: string } | undefined;
      const first = area?.[0] ?? (stored ? stored.path || "." : undefined);
      return { ...v, feature_key: v.task.feature_key, ...taskContext(e, v, first, actor) };
    }),

    context_for: codeTool("context_for"),
    find_existing: codeTool("find_existing"),
    who_uses: codeTool("who_uses"),

    dismiss_duplicate: tool("dismiss_duplicate", (e, a: { duplicate_id: number; reason: string; actor?: Actor }, actor) =>
      dismissDuplicate(e, { id: a.duplicate_id, reason: a.reason, actor })),

    plan_tasks: tool("plan_tasks", (e, a: { parent_task_id: number; tasks: PlanTaskInput[]; actor?: Actor }, actor) =>
      planTasks(e, { parent_task_id: a.parent_task_id, tasks: a.tasks, actor })),

    accept_overlap: tool("accept_overlap", (e, a: { a: number; b: number; reason: string; actor?: Actor }, actor) => {
      acceptOverlap(e, { a: a.a, b: a.b, reason: a.reason, by: actorId(actor), owner: false, actor });
      return { accepted: [Math.min(a.a, a.b), Math.max(a.a, a.b)] };
    }),

    withdraw_task: tool("withdraw_task", (e, a: { task_id: number; actor?: Actor }, actor) => {
      const { worktree } = withdrawTask(e, a.task_id, actor);
      return { ...getTask(e, a.task_id), worktree };
    }),

    status: tool("status", (e, a: { task_id?: number; repo?: string; actor?: Actor }, actor) => {
      refreshStatus(e);
      const mark = (v: TaskView) => ({ ...v, mine: ownsTask(e, actor.session_id, v.task.id) });
      return a.task_id !== undefined ? mark(getTask(e, a.task_id))
        : { tasks: listOpen(e).map(mark), claims: activeClaims(e), kept_worktrees: keptWorktrees(e), stray_worktrees: strayWorktrees(e) };
    }, { when: (a) => a.repo === undefined && a.task_id === undefined, run: (ws, _a, actor) => workspaceStatus(ws, deps, actor.session_id) }),

    claim_status: tool("claim_status", (e, a: { path: string; actor?: Actor }) => claimStatus(e, a.path)),

    allow_edit: tool("allow_edit", (e, a: { task_id: number; path: string; reason: string; actor?: Actor }, actor) => {
      allowEdit(e, { task_id: a.task_id, path: a.path, reason: a.reason, actor, owner: false });
      return { allowed: { task_id: a.task_id, path: a.path } };
    }),

    claim_symbol: tool("claim_symbol", (e, a: { task_id: number; name: string; file: string; actor?: Actor }, actor) =>
      claimSymbol(e, { task_id: a.task_id, name: a.name, file: a.file, actor }), undefined, (a) => a.task_id),

    complete_step: tool("complete_step", (e, a: { task_id: number; step: string; evidence: z.infer<typeof evidenceSchema>; actor?: Actor }, actor) =>
      withoutOutput(completeStep(e, { task_id: a.task_id, step: a.step, evidence: a.evidence, actor })), undefined, (a) => a.task_id),

    run_check: tool("run_check", (e, a: { task_id: number; step: string; timeout_sec?: number; actor?: Actor }, actor) => {
      if (a.timeout_sec !== undefined && a.timeout_sec * 1000 > MAX_CHECK_TIMEOUT_MS) {
        throw new EngineError("BAD_INPUT", `timeout_sec can be at most ${MAX_CHECK_TIMEOUT_MS / 1000}; a longer check runs in a terminal, in the repository: estack run --task ${a.task_id} --step ${a.step} --timeout <seconds>`);
      }
      const check = runCheck(e, {
        task_id: a.task_id, step: a.step, actor,
        timeout_ms: a.timeout_sec !== undefined ? a.timeout_sec * 1000 : undefined,
      });
      return { check, task: withoutOutput(getTask(e, a.task_id)) };
    }, undefined, (a) => a.task_id),

    handover: tool("handover", (e, a: HandoverArgs, actor) => {
      const { task_id, actor: _actor, cwd, repo: _repo, ...input } = a;
      const h = task_id !== undefined ? saveTaskHandover(e, task_id, input, actor) : saveSessionHandover(e, input, actor, false, cwd);
      return { ...h, next: HANDOVER_SAVED };
    }, {
      // From HQ a session handover goes into the members the session works in (section 16).
      when: (a) => a.task_id === undefined,
      run: (ws, a, actor) => {
        const { task_id: _t, actor: _actor, cwd: _cwd, repo: _repo, ...input } = a;
        return { handovers: saveWorkspaceHandover(ws, deps, input, actor, false).map(withRepo), next: HANDOVER_SAVED };
      },
    }, (a) => a.task_id),

    resume: tool("resume", (e, a: { task_id?: number; handover_id?: number; cwd?: string; repo?: string; actor?: Actor }, actor) => {
      const { handover, views } = consumeHandover(e, actor, { task_id: a.task_id, handover_id: a.handover_id }, a.cwd);
      return { handover, views, instructions: resumeInstructions(handover, views.map((view) => ({ view }))) };
    }, {
      // From HQ, resume without task_id takes one session's handover across the members; a task's goes to its repo.
      when: (a) => a.task_id === undefined,
      run: (ws, a, actor) => {
        const { handovers, views } = consumeWorkspaceHandover(ws, deps, actor, { repo: a.repo, handover_id: a.handover_id });
        return {
          handovers: handovers.map(withRepo), views: views.map(({ repo, view }) => ({ repo, ...view })),
          instructions: resumeInstructions(newestRow(handovers), views),
        };
      },
    }),
  };
}

/** The tools that can run for minutes (a check's command, a worktree's setup): the bundled server runs each call in a child process. */
const IN_CHILD = new Set(["run_check", "start_task"]);

/**
 * `estack tool <name>`: one call with the JSON arguments `input`, checked as the server checks them, run by the
 * handler the server runs.
 */
export function runTool(cwd: string, name: string, input: string): { isError: boolean; text: string } {
  const def = IN_CHILD.has(name) ? TOOLS[name] : undefined;
  let r: Result;
  if (def === undefined) r = text(`unknown tool ${name}: estack tool runs only ${[...IN_CHILD].join(" and ")}`, true);
  else {
    let args: unknown;
    try { args = JSON.parse(input); } catch { args = undefined; }
    const parsed = z.object(def.inputSchema).safeParse(args);
    if (parsed.success) r = toolHandlers(cwd)[name](parsed.data);
    else r = text(`invalid arguments for ${name}: ${parsed.error.message}`, true);
  }
  return { isError: r.isError === true, text: r.content[0].text };
}

/** Run one call as `estack tool <name>` from the running bundle, in the server's folder and environment, and wait for it without blocking. */
function inChild(bundle: string, cwd: string, token: string, name: string, args: unknown): Promise<Result> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--no-warnings", bundle, "tool", name], { cwd, env: { ...process.env, [TOOL_TOKEN]: token } });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => { out += d; });
    child.stderr.setEncoding("utf8").on("data", (d: string) => { err += d; });
    child.stdin.on("error", () => { /* the child ended before reading; its exit is reported below */ });
    child.on("error", (x) => resolve(text(`internal error: ${x.message}`, true)));
    child.on("close", (code) => {
      try {
        const r = JSON.parse(out) as { isError: unknown; text: unknown };
        if (typeof r.text !== "string") throw new Error("no text");
        resolve(text(r.text, r.isError === true));
      } catch {
        resolve(text(`internal error: estack tool ${name} exited ${code}${err.trim() ? `: ${err.trim()}` : ""}`, true));
      }
    });
    child.stdin.end(JSON.stringify(args));
  });
}

/**
 * The session's MCP server. Run from the bundle, it runs run_check and start_task in a child process so other calls
 * are answered meanwhile; with an injected exec (tests) or from source every call runs in this process, as it does when
 * the bundle is gone (the plugin folder was removed or replaced mid-session).
 */
export function createServer(cwd: string, deps: Deps = {}): McpServer {
  const server = new McpServer({ name: "estack", version: "0.1.0" });
  const handlers = toolHandlers(cwd, deps);
  const bundle = deps.exec === undefined ? runningBundle() : null;
  // Only this server knows the token, so a shell command cannot call `estack tool` on its own.
  const token = randomBytes(16).toString("hex");
  for (const [name, def] of Object.entries(TOOLS)) {
    const own = handlers[name];
    server.registerTool(name, def, bundle !== null && IN_CHILD.has(name)
      ? (args: unknown) => (existsSync(bundle) ? inChild(bundle, cwd, token, name, args) : own(args))
      : own);
  }
  return server;
}

export async function serveStdio(cwd: string): Promise<void> {
  await createServer(cwd).connect(new StdioServerTransport());
}

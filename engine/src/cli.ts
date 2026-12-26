import { readFileSync, readSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Engine } from "./engine";
import { openEngine } from "./engine";
import { runHook, type HookEvent } from "./hooks";
import { runCheck } from "./checks";
import { assertOwner, cancelTask, ownerAcceptOverlap, ownerAllowEdit, ownerRelease, ownerReleaseTask, recordOverride, skipStep } from "./owner";
import { preCommit, prePush, installGitHooks, refusalKind } from "./githooks";
import { afterCommit } from "./duplicates";
import { defaultPolicyYaml, initRepo, loadPolicy } from "./policy";
import { realExec, runningBundle, TOOL_TOKEN, type Exec } from "./exec";
import { findRepo } from "./repo";
import { pendingHandovers, savedIn, type SessionHandoverBody } from "./handover";
import {
  BUILD_TIMEOUT_MS, INSTALL_HINT, buildGraph, checkoutLabel, checkoutOf, folderShares, graphifyVersion, loadGraph, suggestExcludes, versionSupported,
  type FolderShare,
} from "./graph";
import { activeClaims, keptWorktrees, strayWorktrees } from "./claims";
import { refreshStatus } from "./outcomes";
import { checkoutName, listOpen, noteRefusal } from "./tasks";
import { plannedTasks, startingTasks } from "./plan";
import { EngineError } from "./types";
import { placeOf, withEngine, withMember, workspaceStatus } from "./place";
import { findWorkspace, initWorkspace, resolveRepo, suggestedDenyRules } from "./workspace";

export interface Io { cwd: string; env: NodeJS.ProcessEnv; out: (s: string) => void; err: (s: string) => void; stdin?: string; exec?: Exec }

const USAGE = `usage: estack <command>
  init [--engine <path>] [--code-map <on|off>] [--exclude <globs>]   (first setup only)
  git-hook <pre-commit|pre-push>                     (called by the installed git hooks)
  map-hook <post-commit|post-checkout|post-merge|post-rewrite>   (called by the installed git hooks)
  status [--json]
  workspace init [folder] [--json]                   (mark a folder of repositories as a workspace)
  handovers [--json]                                 (pending handovers)
  run --task <id> --step <test|verify> [--timeout <sec>]
  skip --task <id> --step <name> --reason <text> [--repo <name|path>] [--json]   (owner only)
  cancel --task <id> --reason <text> [--repo <name|path>] [--json]               (owner only)
  capabilities [--json]                              (what this engine supports)
  override <action> --reason <text> [--task <id>] [--repo <name|path>]  (owner only)
  allow --task <id> --path <path> --reason <text> [--repo <name|path>] [--json]   (owner only: let a task edit a held file)
  allow --task <a> --with <b> --reason <text> [--repo <name|path>] [--json]       (owner only: accept an overlap between two tasks)
  release --path <path> --reason <text> [--repo <name|path>] [--json]             (owner only: free a stale hold)
  release --task <id> --reason <text> [--repo <name|path>] [--json]               (owner only: free every claim of a task nobody will finish)
  (in a workspace folder, --repo names the member repository and is required)
  map <update|status|suggest> [--json]                     (the Graphify code map)
  hook <pre-tool-use|post-tool-use|session-start|user-prompt-submit|stop|subagent-stop>   (event JSON on stdin)
  tool <name>                                        (one engine tool call, arguments as JSON on stdin; run by the MCP server)
`;

/** What this engine supports (spec 17.8); a name is added when a feature the studio depends on lands. */
const CAPABILITIES = ["hooks-main-checkout", "hooks-active-line", "auto-when-verified", "json-cancel-skip", "resume-binds-workers", "gate-events", "refusal-notes"];

class Usage extends Error {}

const runHookDeny = (reason: string) => ({
  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `estack: ${reason}` },
});

function parse(args: string[], flags: string[], bools: string[] = []): { pos: string[]; opt: Record<string, string>; bool: Set<string> } {
  const pos: string[] = [], opt: Record<string, string> = {}, bool = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (bools.includes(k)) bool.add(k);
      else if (flags.includes(k)) {
        if (i + 1 >= args.length) throw new Usage(`--${k} needs a value`);
        opt[k] = args[++i];
      } else throw new Usage(`unknown option ${a}`);
    } else pos.push(a);
  }
  return { pos, opt, bool };
}
const need = (opt: Record<string, string>, k: string): string => {
  if (opt[k] === undefined) throw new Usage(`missing --${k}`);
  return opt[k];
};
function num(s: string, what: string): number {
  if (!/^\d+$/.test(s)) throw new Usage(`${what} must be a number`);
  return Number(s);
}
const CLI_ACTOR = { session_id: "cli" };

/** The repository an owner command acts on: the one `--repo` names in a workspace, else the one the CLI is in. */
function ownerRoot(io: Io, repo: string | undefined): string {
  const place = placeOf(io.cwd);
  if (place.kind === "hq") {
    if (repo === undefined) {
      throw new Usage(`this folder is a workspace: pass --repo <name|path> (members: ${place.workspace.members.map((m) => m.name).join(", ") || "none"})`);
    }
    return resolveRepo(place.workspace, repo).root;
  }
  if (repo === undefined) return io.cwd;
  const ws = findWorkspace(io.cwd);
  if (ws === null) throw new Usage("--repo only applies in a workspace");
  return resolveRepo(ws, repo).root;
}

/** Run an owner action. With --json it prints {"ok": true, ...} or, on an EngineError, {"ok": false, ...} and exits 1; without, text or the error propagates. */
function reported(io: Io, json: boolean, fn: () => { fields: Record<string, unknown>; text: string }): number {
  try {
    const r = fn();
    io.out(json ? JSON.stringify({ ok: true, ...r.fields }) + "\n" : r.text);
    return 0;
  } catch (x) {
    if (!json || !(x instanceof EngineError)) throw x;
    io.out(JSON.stringify({ ok: false, code: x.code, message: x.message }) + "\n");
    return 1;
  }
}

function status(e: Engine, json: boolean, out: (s: string) => void): void {
  refreshStatus(e);
  const open = listOpen(e);
  const starting = startingTasks(e);
  const planned = plannedTasks(e);
  const claims = activeClaims(e);
  const kept = keptWorktrees(e);
  const stray = strayWorktrees(e);
  if (json) {
    const shown = open.map((t) => ({ ...t.task, steps: t.steps.map((s) => ({ name: s.name, status: s.status })), next: t.next?.name ?? null }));
    const waiting = planned.map((p) => ({ ...p.task, steps: [], next: null, depends_on: p.depends_on, overlaps: p.overlaps }));
    const busy = starting.map((s) => ({ ...s.task, steps: [], next: null, stale: s.stale }));
    return out(JSON.stringify({
      tasks: [...shown, ...busy, ...waiting], claims,
      kept_worktrees: kept, stray_worktrees: stray,
    }, null, 2) + "\n");
  }
  if (open.length === 0 && planned.length === 0 && starting.length === 0 && claims.length === 0 && kept.length === 0 && stray.length === 0) return out("no open tasks\n");
  if (open.length === 0 && planned.length === 0 && starting.length === 0) out("no open tasks\n");
  for (const t of open) {
    out(`#${t.task.id} [${t.task.type}] ${t.task.title} (${t.task.branch})\n`);
    out("  " + t.steps.map((s) => `${s.name}:${s.status}`).join(" ") + "\n");
    out(`  next: ${t.next?.name ?? "none"}\n`);
  }
  for (const s of starting) out(`#${s.task.id} [starting] ${s.task.title}${s.stale ? " (the start went stale; start it again or withdraw it)" : ""}\n`);
  for (const p of planned) {
    out(`#${p.task.id} [${p.task.status}] ${p.task.title} (under #${p.task.parent_id})\n`);
    if (p.depends_on.length > 0) out(`  depends on: ${p.depends_on.map((d) => `#${d}`).join(", ")}\n`);
    for (const o of p.overlaps) out(`  overlap (${o.kind}): ${o.kind === "exists" ? o.detail : `#${o.a} and #${o.b}, ${o.detail}`}\n`);
  }
  for (const c of claims) out(`claim: ${c.target} held by #${c.task_id} ${c.title}${c.kind === "file" ? "" : ` (${c.kind})`}\n`);
  for (const k of kept) out(`kept worktree: ${k.path} (#${k.task_id} ${k.title}): ${k.reason}\n`);
  for (const p of stray) out(`stray worktree: ${p} (no task uses it; inspect it, then remove it by hand)\n`);
}

function handovers(e: Engine, json: boolean, out: (s: string) => void): void {
  const all = pendingHandovers(e, undefined, { includeAuto: true });
  if (json) return out(JSON.stringify(all, null, 2) + "\n");
  if (all.length === 0) return out("no pending handovers\n");
  for (const h of all) {
    const bodies = h.body.kind === "session" ? (h.body as SessionHandoverBody).tasks : [h.body];
    const next = bodies.map((t) => `#${t.task.id} ${t.next_step ?? "done"}`).join(", ");
    const where = savedIn(e, h);
    out(`#${h.id} ${h.kind === "session" ? "session" : `task #${h.task_id}`} ${h.created_at} from ${h.from_session} ${h.auto ? "auto" : "manual"} in ${
      where === e.repo.root ? "main" : where} next: ${next}\n`);
  }
}

/** One line per top-level folder, with its listed subfolders indented below it. */
const shareLines = (folders: (FolderShare & { sub: FolderShare[] })[]): string =>
  folders.map((f) => `  ${f.folder} ${f.percent}%\n` + f.sub.map((s) => `    ${s.folder} ${s.percent}%\n`).join("")).join("");

const MAP_OFF = "the code map is off (code_map.enabled is false in .estack/policy.yaml)\n";
const NOT_FOUND = `code map off: Graphify not found. Install it with ${INSTALL_HINT}, then add a code_map block to .estack/policy.yaml yourself (see /estack:setup) and run "estack map update".\n`;
const NOT_APPLIED = "policy.yaml already exists, so --code-map and --exclude were not applied; to change the code map, edit the code_map block in .estack/policy.yaml yourself.\n";

/** Whether the policy on disk turns the map on; false when it can't be read. */
function mapEnabled(cwd: string): boolean {
  try {
    return loadPolicy(findRepo(cwd)).code_map.enabled;
  } catch {
    return false;
  }
}

function mapStatus(e: Engine, json: boolean, out: (s: string) => void): void {
  const version = graphifyVersion(e);
  const supported = version !== null && versionSupported(version);
  const cwds = [e.repo.root, ...listOpen(e).map((t) => t.task.cwd)].filter((c, i, a) => a.indexOf(c) === i);
  const checkouts = cwds.map((cwd) => {
    const g = loadGraph(cwd);
    return {
      checkout: cwd, label: checkoutLabel(e, cwd), built_at_commit: g?.built_at_commit ?? null,
      entries: g?.nodes.size ?? 0, files: g?.files.size ?? 0, built: g !== null,
      folders: g ? folderShares(g).slice(0, 10) : [],
    };
  });
  const events = e.db.prepare("SELECT at, payload_json FROM events WHERE kind = 'map_built' ORDER BY id DESC").all() as { at: string; payload_json: string }[];
  let last_failure: { at: string; checkout: string; error: string } | null = null;
  for (const ev of events) {
    const p = JSON.parse(ev.payload_json) as { checkout: string; ok: boolean; error?: string };
    if (p.ok) break;
    last_failure ??= { at: ev.at, checkout: p.checkout, error: p.error ?? "unknown error" };
  }
  if (json) return out(JSON.stringify({ enabled: e.policy.code_map.enabled, graphify_version: version, supported, checkouts, last_failure }, null, 2) + "\n");
  out(`code map: ${e.policy.code_map.enabled ? "on" : "off"}\n`);
  out(`graphify: ${version === null ? "not installed" : `${version} (${supported ? "supported" : "not supported"})`}\n`);
  for (const c of checkouts) {
    if (!c.built) { out(`${c.label}: not built\n`); continue; }
    out(`${c.label}: built at ${c.built_at_commit ?? "unknown commit"}, ${c.entries} entries, ${c.files} files\n`);
    out(shareLines(c.folders));
  }
  if (last_failure) out(`last build failure (${last_failure.at}): ${last_failure.error}\n`);
}

function dispatch(cmd: string, rest: string[], io: Io): number {
  switch (cmd) {
    case "init": {
      const { opt } = parse(rest, ["engine", "code-map", "exclude"]);
      if (opt["code-map"] !== undefined && opt["code-map"] !== "on" && opt["code-map"] !== "off") throw new Usage("--code-map needs on or off");
      const exec = io.exec ?? realExec;
      const v = opt["code-map"] === "off" ? null : graphifyVersion({ exec, cwd: io.cwd });
      const supported = v !== null && versionSupported(v);
      const mapOn = opt["code-map"] === "on" || (opt["code-map"] === undefined && supported);
      const exclude = (opt.exclude ?? "").split(",").map((g) => g.trim()).filter(Boolean);
      const { created } = initRepo(io.cwd, { codeMap: mapOn, exclude });
      // Init never rewrites an existing policy: it is protected, so changing it is the owner's edit.
      const fresh = created.includes(".estack/policy.yaml");
      io.out(created.length ? created.map((f) => `created ${f}`).join("\n") + "\n" : "already initialised\n");
      if (!fresh && (opt["code-map"] !== undefined || opt.exclude !== undefined)) io.out(NOT_APPLIED);
      const enginePath = opt.engine !== undefined ? resolve(io.cwd, opt.engine) : runningBundle();
      if (enginePath === null) io.out("git hooks not installed: engine path unknown\n");
      else {
        const h = installGitHooks(findRepo(io.cwd).root, enginePath);
        if (h.skipped) io.out(`git hooks not installed: ${h.skipped}\n`);
        else io.out(`installed git hooks: ${h.installed.join(", ")}\n`);
        if (h.chained.length) io.out(`chained existing hooks: ${h.chained.join(", ")}\n`);
      }
      if (opt["code-map"] === undefined && !supported && (fresh || !mapEnabled(io.cwd))) io.out(NOT_FOUND);
      if (mapOn) {
        const e = openEngine(io.cwd, { exec });
        try {
          if (e.policy.code_map.enabled) {
            const checkout = e.repo.root;
            const r = buildGraph(e, checkout, BUILD_TIMEOUT_MS);
            if (fresh && (!r.ok || r.files === 0)) {
              // A map that can't build would make every query MAP_BROKEN; init may rewrite only the policy it just created.
              writeFileSync(join(e.repo.estackDir, "policy.yaml"), defaultPolicyYaml({ codeMap: false, exclude }));
              io.out(`code map off: ${r.ok ? "Graphify mapped no files" : r.error}; nothing to map yet. Turn it on later by editing the code_map block in .estack/policy.yaml.\n`);
            } else {
              io.out(r.ok ? `map built for ${checkoutLabel(e, checkout)}: ${r.nodes} entries, ${r.files} files, ${r.duration_ms}ms\n` : `map build failed: ${r.error}\n`);
              const g = r.ok ? loadGraph(checkout) : null;
              if (g) io.out("folder shares:\n" + shareLines(folderShares(g).slice(0, 10)));
            }
          }
        } finally {
          e.db.close();
        }
      }
      return 0;
    }
    case "git-hook": {
      const name = rest[0] ?? "";
      if (name !== "pre-commit" && name !== "pre-push") throw new Usage("git-hook needs pre-commit or pre-push");
      let e: Engine;
      try {
        e = openEngine(io.cwd);
      } catch (x) {
        if (x instanceof EngineError && (x.code === "NOT_OPTED_IN" || x.code === "NOT_A_REPO")) return 0;
        throw x;
      }
      try {
        const msg = name === "pre-commit" ? preCommit(e, io.cwd) : prePush(e, io.cwd, io.stdin ?? readStdin());
        if (msg === null) return 0;
        // Noted for whoever asks later what the gate stops.
        noteRefusal(e, { session_id: "git" }, "git_denied", { hook: name, reason: refusalKind(msg), checkout: checkoutName(e, e.cwd) });
        io.err(`estack: ${msg}\n`);
        return 1;
      } finally {
        e.db.close();
      }
    }
    case "map-hook": {
      const name = rest[0] ?? "";
      // Runs detached for every git command the owner types: it must never fail, so every error is swallowed.
      try {
        const e = openEngine(io.cwd);
        try {
          if (!e.policy.code_map.enabled) return 0;
          const checkout = checkoutOf(e, io.cwd);
          if (buildGraph(e, checkout).ok && (name === "post-commit" || name === "post-rewrite")) afterCommit(e, checkout);
        } finally {
          e.db.close();
        }
      } catch { /* the map_built event records build failures */ }
      return 0;
    }
    case "status": {
      const { bool } = parse(rest, [], ["json"]);
      const place = placeOf(io.cwd);
      if (place.kind === "hq") {
        if (bool.has("json")) {
          io.out(JSON.stringify(workspaceStatus(place.workspace, {}), null, 2) + "\n");
          return 0;
        }
        io.out(`workspace ${place.workspace.root}\n`);
        for (const m of place.workspace.members) {
          if (!m.set_up) { io.out(`${m.name}: not set up\n`); continue; }
          io.out(`${m.name}:\n`);
          withMember(m, {}, (e) => status(e, false, (s) => io.out(s.replace(/^(?=.)/gm, "  "))));
        }
        return 0;
      }
      status(openEngine(io.cwd), bool.has("json"), io.out);
      return 0;
    }
    case "workspace": {
      if (rest[0] !== "init") throw new Usage("workspace needs init");
      const { pos, bool } = parse(rest.slice(1), [], ["json"]);
      if (pos.length > 1) throw new Usage("workspace init takes at most one folder");
      try {
        const r = initWorkspace(resolve(io.cwd, pos[0] ?? "."));
        if (bool.has("json")) {
          io.out(JSON.stringify({ ok: true, workspace: r.workspace, created: r.created, members: r.members.map((m) => ({ name: m.name, path: m.root, set_up: m.set_up })) }) + "\n");
          return 0;
        }
        io.out(`${r.created ? "marked" : "already marked"} ${r.workspace} as an estack workspace\n`);
        io.out(r.members.length ? "repositories:\n" + r.members.map((m) => `  ${m.name}${m.set_up ? "" : " (not set up)"}\n`).join("") : "no repositories in it yet\n");
        const rules = suggestedDenyRules({ root: r.workspace, members: r.members });
        if (rules.length) {
          io.out("to keep sessions out of the repositories without estack, add these to the deny list in .claude/settings.json:\n");
          io.out(rules.map((x) => `  ${x}\n`).join(""));
        }
        io.out("opting a repository in (estack init inside it) is the owner's call; this command does not do it.\n");
        return 0;
      } catch (x) {
        // With --json every failure is one object; one that isn't the engine's (EACCES writing the marker) is INTERNAL.
        if (bool.has("json")) {
          const [code, message] = x instanceof EngineError ? [x.code, x.message] : ["INTERNAL", x instanceof Error ? x.message : String(x)];
          io.out(JSON.stringify({ ok: false, code, message }) + "\n");
          return 1;
        }
        if (!(x instanceof EngineError)) throw x;
        io.err(`estack: ${x.message}\n`);
        return 1;
      }
    }
    case "handovers": {
      const { bool } = parse(rest, [], ["json"]);
      const e = openEngine(io.cwd);
      try { handovers(e, bool.has("json"), io.out); } finally { e.db.close(); }
      return 0;
    }
    case "run": {
      const { opt } = parse(rest, ["task", "step", "timeout"]);
      const task_id = num(need(opt, "task"), "--task");
      const step = need(opt, "step");
      const timeout_ms = opt.timeout !== undefined ? num(opt.timeout, "--timeout") * 1000 : undefined;
      const r = runCheck(openEngine(io.cwd), { task_id, step, actor: CLI_ACTOR, timeout_ms });
      io.out(`${r.ok ? (r.flaky ? "ok, flaky" : "ok") : "failed"} (exit ${r.exit_code ?? "none"}${r.timed_out ? ", timed out" : ""}, ${r.duration_ms === null ? "not run again" : `${r.duration_ms}ms`})\n`);
      if (r.output_tail) io.out(r.output_tail.endsWith("\n") ? r.output_tail : r.output_tail + "\n");
      if (r.note) io.out(r.note + "\n");
      return r.ok ? 0 : 3;
    }
    case "skip": {
      const { opt, bool } = parse(rest, ["task", "step", "reason", "repo"], ["json"]);
      const a = { task_id: num(need(opt, "task"), "--task"), step: need(opt, "step"), reason: need(opt, "reason") };
      return reported(io, bool.has("json"), () => {
        assertOwner(io.env);
        const v = withEngine(ownerRoot(io, opt.repo), {}, (e) => skipStep(e, a, io.env));
        return { fields: { task_id: a.task_id, step: a.step, closed: v.task.status === "done" }, text: `skipped ${a.step} on task ${a.task_id}\n` };
      });
    }
    case "cancel": {
      const { opt, bool } = parse(rest, ["task", "reason", "repo"], ["json"]);
      const a = { task_id: num(need(opt, "task"), "--task"), reason: need(opt, "reason") };
      return reported(io, bool.has("json"), () => {
        assertOwner(io.env);
        const r = withEngine(ownerRoot(io, opt.repo), {}, (e) => cancelTask(e, a, io.env));
        let text = `cancelled task ${a.task_id}\n`;
        for (const id of r.cancelled.filter((x) => x !== a.task_id)) text += `cancelled task ${id} (under #${a.task_id})\n`;
        for (const k of r.kept_worktrees) text += `kept worktree: ${k.path} (#${k.task_id} ${k.title}): ${k.reason}\n`;
        return { fields: { task_id: a.task_id, cancelled: r.cancelled, kept_worktrees: r.kept_worktrees }, text };
      });
    }
    case "capabilities": {
      // What this engine supports, for the studio to tell an old engine from a new one. Opens no state.
      const { bool } = parse(rest, [], ["json"]);
      io.out(bool.has("json") ? JSON.stringify({ ok: true, capabilities: CAPABILITIES }) + "\n" : CAPABILITIES.join("\n") + "\n");
      return 0;
    }
    case "override": {
      const { pos, opt } = parse(rest, ["reason", "task", "repo"]);
      if (pos.length !== 1) throw new Usage("override needs exactly one <action>");
      const a = { action: pos[0], reason: need(opt, "reason"), task_id: opt.task !== undefined ? num(opt.task, "--task") : undefined };
      assertOwner(io.env);
      withEngine(ownerRoot(io, opt.repo), {}, (e) => recordOverride(e, a, io.env));
      io.out(`recorded override for ${a.action}\n`);
      return 0;
    }
    case "allow": {
      const { opt, bool } = parse(rest, ["task", "path", "with", "reason", "repo"], ["json"]);
      const task_id = num(need(opt, "task"), "--task");
      const reason = need(opt, "reason");
      if ((opt.path === undefined) === (opt.with === undefined)) throw new Usage("allow needs --path <path> or --with <task>, not both");
      const other = opt.with !== undefined ? num(opt.with, "--with") : undefined;
      return reported(io, bool.has("json"), () => {
        assertOwner(io.env);
        const root = ownerRoot(io, opt.repo);
        if (other !== undefined) {
          withEngine(root, {}, (e) => ownerAcceptOverlap(e, { a: task_id, b: other, reason }, io.env));
          return {
            fields: { task_id, with: other },
            text: `accepted the overlap between tasks ${Math.min(task_id, other)} and ${Math.max(task_id, other)}\n`,
          };
        }
        withEngine(root, {}, (e) => ownerAllowEdit(e, { task_id, path: opt.path, reason }, io.env));
        return { fields: { task_id, path: opt.path }, text: `allowed task ${task_id} to edit ${opt.path}\n` };
      });
    }
    case "release": {
      const { opt, bool } = parse(rest, ["path", "task", "reason", "repo"], ["json"]);
      const reason = need(opt, "reason");
      if ((opt.path === undefined) === (opt.task === undefined)) throw new Usage("release needs --path <path> or --task <id>, not both");
      const task_id = opt.task !== undefined ? num(opt.task, "--task") : undefined;
      return reported(io, bool.has("json"), () => {
        assertOwner(io.env);
        const root = ownerRoot(io, opt.repo);
        if (task_id !== undefined) {
          const n = withEngine(root, {}, (e) => ownerReleaseTask(e, { task_id, reason }, io.env));
          return { fields: { task_id, released: n }, text: `released ${n} claim${n === 1 ? "" : "s"} of task ${task_id}\n` };
        }
        withEngine(root, {}, (e) => ownerRelease(e, { path: opt.path, reason }, io.env));
        return { fields: { path: opt.path }, text: `released ${opt.path}\n` };
      });
    }
    case "map": {
      const sub = rest[0] ?? "";
      if (sub !== "update" && sub !== "status" && sub !== "suggest") throw new Usage("map needs update, status or suggest");
      const { bool } = parse(rest.slice(1), [], ["json"]);
      const e = openEngine(io.cwd, { exec: io.exec });
      try {
        if (sub === "suggest") {
          const s = suggestExcludes(e, e.repo.root);
          io.out(s.length ? s.map((x) => `${x.glob}  (${x.reason})\n`).join("") : "no exclude suggestions\n");
          return 0;
        }
        if (sub === "status") { mapStatus(e, bool.has("json"), io.out); return 0; }
        if (!e.policy.code_map.enabled) {
          io.out(bool.has("json") ? JSON.stringify({ enabled: false }) + "\n" : MAP_OFF);
          return 0;
        }
        const checkout = checkoutOf(e, io.cwd);
        const r = buildGraph(e, checkout, BUILD_TIMEOUT_MS);
        if (bool.has("json")) io.out(JSON.stringify(r) + "\n");
        else io.out(r.ok ? `map built for ${checkoutLabel(e, checkout)}: ${r.nodes} entries, ${r.files} files, ${r.duration_ms}ms\n` : `map build failed: ${r.error}\n`);
        return r.ok ? 0 : 1;
      } finally {
        e.db.close();
      }
    }
    case "hook": {
      const name = rest[0] ?? "";
      const gate = name === "pre-tool-use";
      let ev: HookEvent;
      try {
        ev = JSON.parse(io.stdin ?? readStdin()) as HookEvent;
        if (ev === null || typeof ev !== "object") throw new Error("not an object");
      } catch {
        if (gate) io.out(JSON.stringify(runHookDeny("invalid hook event on stdin")));
        return 0;
      }
      const output = runHook(name, ev);
      if (output !== null) io.out(JSON.stringify(output));
      return 0;
    }
    case "tool": {
      // One engine tool call the MCP server hands to a child process: JSON arguments on stdin, {"isError", "text"} on stdout.
      if (!io.env[TOOL_TOKEN]) {
        io.err("estack: estack tool is run by the estack MCP server, not from a shell\n");
        return 1;
      }
      const name = rest[0] ?? "";
      const input = io.stdin ?? readStdin();
      import("./mcp")
        .then((m) => io.out(JSON.stringify(m.runTool(io.cwd, name, input)) + "\n"))
        .catch((x: unknown) => io.out(JSON.stringify({ isError: true, text: `internal error: ${x instanceof Error ? x.message : String(x)}` }) + "\n"));
      return 0;
    }
    case "mcp":
      import("./mcp")
        .then((m) => m.serveStdio(io.cwd))
        .catch((x: unknown) => {
          io.err(`estack: ${x instanceof Error ? x.message : String(x)}\n`);
          process.exitCode = 1;
        });
      return 0;
    default:
      throw new Usage(cmd ? `unknown command ${cmd}` : "no command given");
  }
}

// Reads fd 0 to EOF. A non-blocking pipe (the MCP SDK's stdio import leaves stdin that way) throws EAGAIN once its
// buffer is empty, so wait a moment and read on.
export function readStdin(): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n: number;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (x) {
      const code = (x as NodeJS.ErrnoException).code;
      if (code === "EAGAIN") {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      if (code === "EOF") break;
      throw x;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function main(argv: string[], io: Io): number {
  try {
    return dispatch(argv[0] ?? "", argv.slice(1), io);
  } catch (x) {
    if (x instanceof Usage) {
      io.err(`estack: ${x.message}\n${USAGE}`);
      return 2;
    }
    if (x instanceof EngineError) {
      io.err(`estack: ${x.message}\n`);
      return 1;
    }
    io.err(`estack: internal error: ${x instanceof Error ? x.message : String(x)}\n`);
    return 1;
  }
}

const entry = process.argv[1];
if (entry && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2), {
    cwd: process.cwd(),
    env: process.env,
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  });
}

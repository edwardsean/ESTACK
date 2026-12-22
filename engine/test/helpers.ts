import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { versionSupported } from "../src/graph";
import { initRepo } from "../src/policy";
import { initWorkspace } from "../src/workspace";
import { tempDir } from "./temp";

export { tempDir };

/**
 * A fresh git repo on branch main with one empty commit. With `work`, the checkout then moves to a new branch of that name,
 * as a code task started in place needs (on main it gets its own worktree).
 */
export function makeRepo(work?: string): string {
  const dir = tempDir("estack-repo-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("commit", "--allow-empty", "-m", "init");
  if (work !== undefined) git("checkout", "-q", "-b", work);
  return dir;
}

/** A member repository `name` in the workspace folder `ws`, with one commit on main; set up with estack's defaults (code map off) when asked. */
export function makeMember(ws: string, name: string, setUp: boolean): string {
  const dir = join(ws, name);
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.com");
  git("commit", "--allow-empty", "-m", "init");
  if (setUp) {
    initRepo(dir);
    git("add", "-A");
    git("commit", "-m", "estack");
  }
  return dir;
}

/** A workspace folder with set-up members a and b, member c without estack, and the marker unless `marker` is false. */
export function makeWorkspace(marker = true): { ws: string; a: string; b: string; c: string } {
  const ws = tempDir("estack-ws-");
  const a = makeMember(ws, "a", true);
  const b = makeMember(ws, "b", true);
  const c = makeMember(ws, "c", false);
  if (marker) initWorkspace(ws);
  return { ws, a, b, c };
}

import type { Exec, ExecResult } from "../src/exec";
import { realExec } from "../src/exec";

/** Scripted `gh` and `graphify` results. `gh` is keyed by the joined args; `graphify` by `graphify <args>` then `graphify`. Everything else runs for real. */
export function fakeExec(responses: Record<string, Partial<ExecResult>>): Exec {
  const scripted = (r: Partial<ExecResult>): ExecResult =>
    ({ code: 1, stdout: "", stderr: "no scripted response", timedOut: false, durationMs: 0, ...r });
  return {
    run(file, args, opts) {
      if (file === "gh") return scripted(responses[args.join(" ")] ?? {});
      if (file === "graphify") {
        const r = responses[`graphify ${args.join(" ")}`] ?? responses["graphify"];
        if (r) return scripted(r);
      }
      return realExec.run(file, args, opts);
    },
    shell: (command, opts) => realExec.shell(command, opts),
  };
}

function hasGraphify(): boolean {
  const r = realExec.run("graphify", ["--version"], { cwd: tmpdir(), timeoutMs: 10_000 });
  const v = r.code === 0 ? /\d+\.\d+\.\d+/.exec(r.stdout)?.[0] : undefined;
  return v !== undefined && versionSupported(v);
}
export const HAS_GRAPHIFY: boolean = hasGraphify();

/** Write graphify-out/graph.json in Graphify's shape plus estack-files.json, ignored by git as a real build leaves it. */
export function writeFakeGraph(checkout: string, nodes: object[], links: object[], builtAt = "abc1234"): void {
  const out = join(checkout, "graphify-out");
  mkdirSync(out, { recursive: true });
  const git = realExec.run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: checkout, timeoutMs: 10_000 });
  if (git.code === 0) {
    mkdirSync(join(git.stdout.trim(), "info"), { recursive: true });
    appendFileSync(join(git.stdout.trim(), "info", "exclude"), "graphify-out/\n");
  }
  writeFileSync(join(out, "graph.json"), JSON.stringify({
    directed: true, multigraph: false,
    graph: { schema_version: 1, graphify_version: "0.9.121" },
    built_at_commit: builtAt, nodes, links,
  }));
  const files = [...new Set((nodes as { source_file?: string }[]).map((n) => n.source_file).filter((f): f is string => !!f))].sort();
  writeFileSync(join(out, "estack-files.json"), JSON.stringify({ built_at_commit: builtAt, graphify_version: "0.9.121", files }));
}

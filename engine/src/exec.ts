import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { realpathSync } from "node:fs";

/** `tooLong`: the program was stopped because it printed more than MAX_BUFFER. */
export interface ExecResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; tooLong?: true; durationMs: number }
export interface Exec {
  run(file: string, args: string[], opts: { cwd: string; timeoutMs?: number; env?: Record<string, string> }): ExecResult;
  shell(command: string, opts: { cwd: string; timeoutMs: number }): ExecResult;
}

function toResult(r: ReturnType<typeof spawnSync>, started: number): ExecResult {
  const why = (r.error as NodeJS.ErrnoException | undefined)?.code, timedOut = why === "ETIMEDOUT";
  return {
    code: timedOut ? null : r.status,
    stdout: r.stdout?.toString() ?? "",
    stderr: r.stderr?.toString() ?? (r.error && !timedOut ? r.error.message : ""),
    timedOut,
    ...(why === "ENOBUFS" ? { tooLong: true as const } : {}),
    durationMs: Date.now() - started,
  };
}

export const MAX_BUFFER = 64 * 1024 * 1024;

export const realExec: Exec = {
  // git/gh output is parsed (e.g. "not a git repository"), so pin the C locale. shell() runs the project's own commands and keeps the user's.
  run(file, args, { cwd, timeoutMs, env: extra }) {
    const t = Date.now();
    const env = { ...process.env, LC_ALL: "C", ...extra };
    return toResult(spawnSync(file, args, { cwd, env, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: MAX_BUFFER }), t);
  },
  // The command gets its own process group, so a limit that cuts it off kills everything it started, not only the shell.
  shell(command, { cwd, timeoutMs }) {
    const t = Date.now();
    // spawnSync honours detached (setsid), though Node's types leave it out.
    const opts: SpawnSyncOptions & { detached: boolean } = { cwd, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: MAX_BUFFER, detached: true };
    const r = spawnSync("/bin/sh", ["-c", command], opts);
    if (r.pid && ["ETIMEDOUT", "ENOBUFS"].includes((r.error as NodeJS.ErrnoException | undefined)?.code ?? "")) {
      try { process.kill(-r.pid, "SIGKILL"); } catch { /* the group is already gone */ }
    }
    return toResult(r, t);
  },
};

/** The estack bundle this process runs from (estack.mjs, its real path), or null when it runs from source. */
export function runningBundle(): string | null {
  const entry = process.argv[1];
  return entry && /estack\.mjs$/.test(entry) ? realpathSync(entry) : null;
}

/** The environment variable that carries the MCP server's token to `estack tool`; kept here so the CLI need not load the server. */
export const TOOL_TOKEN = "ESTACK_TOOL_TOKEN";

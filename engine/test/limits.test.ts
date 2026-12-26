import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test } from "vitest";
import { DEFAULT_CHECK_TIMEOUT_MS, MAX_CHECK_TIMEOUT_MS } from "../src/checks";
import { createServer } from "../src/mcp";
import { HOOK_GIT_TIMEOUT_MS } from "../src/tasks";
import { WORKTREE_ADD_TIMEOUT_MS, WORKTREE_SETUP_TIMEOUT_MS } from "../src/worktree";
import { checkRepo, main, sh } from "./check-rig";

const shipped = (path: string) => ["core", "adapters/claude-code"].map((dir) => JSON.parse(readFileSync(join(__dirname, "../..", dir, path), "utf8")));

describe("how long Claude Code waits for a tool of the engine", () => {
  test("longer than the longest check takes when it fails and runs again in the same call", () => {
    // The unit is milliseconds, and a value under 1000 is ignored: Claude Code's page on MCP servers, "Time limits on MCP tool calls".
    for (const config of shipped(".mcp.json")) {
      const { timeout } = config.mcpServers.estack;
      expect(timeout).toBeGreaterThanOrEqual(2 * MAX_CHECK_TIMEOUT_MS + 30 * 60_000);
      expect(timeout).toBeGreaterThan(WORKTREE_ADD_TIMEOUT_MS + WORKTREE_SETUP_TIMEOUT_MS);
      expect(timeout).toBeLessThan(2 ** 31);   // the longest timer a program can set
    }
    // Checks of 60 minutes have passed in real work.
    expect(MAX_CHECK_TIMEOUT_MS).toBeGreaterThanOrEqual(60 * 60_000);
  });

  test("run_check names its limits, and refuses a longer one instead of cutting it", async () => {
    const { dir, work } = checkRepo({ test: "true", verify: "touch ../../ran" }), w = work();
    const client = new Client({ name: "test", version: "0" }), [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([createServer(dir).connect(st), client.connect(ct)]);
    const { description } = (await client.listTools()).tools.find((t) => t.name === "run_check")!;
    for (const said of [`${DEFAULT_CHECK_TIMEOUT_MS / 60_000} minutes`, `up to ${MAX_CHECK_TIMEOUT_MS / 1000}`, "run once more", "twice"]) expect(description).toContain(said);
    const call = async (timeout_sec: number) => (await client.callTool({ name: "run_check", arguments: { task_id: w.id, step: "verify", timeout_sec, actor: main } })) as { isError?: boolean; content: { text: string }[] };
    const refused = await call(MAX_CHECK_TIMEOUT_MS / 1000 + 1);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe(`BAD_INPUT: timeout_sec can be at most ${MAX_CHECK_TIMEOUT_MS / 1000}; a longer check runs in a terminal, in the repository: estack run --task ${w.id} --step verify --timeout <seconds>`);
    expect(w.rows()).toEqual([]);
    expect(JSON.parse((await call(MAX_CHECK_TIMEOUT_MS / 1000)).content[0].text).check.ok).toBe(true);
    expect(sh(dir, "ls .estack/ran")).toBe(".estack/ran");
  });
});

describe("how long a hook may take", () => {
  test("every one has room for the git calls inside it, not only the guard", () => {
    for (const { hooks } of shipped("hooks/hooks.json")) {
      const entries = Object.entries(hooks as Record<string, { matcher?: string; hooks: { timeout: number }[] }[]>).flatMap(([name, groups]) => groups.flatMap((g) => g.hooks.map((h) => ({ name: `${name} ${g.matcher ?? ""}`, seconds: h.timeout }))));
      expect(entries.map((x) => x.name.split(" ")[0])).toEqual(["PreToolUse", "PreToolUse", "PostToolUse", "SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "SubagentStop"]);
      // One git call may take HOOK_GIT_TIMEOUT_MS, and a push makes seven, one after the other.
      for (const x of entries) expect(x.seconds * 1000, x.name).toBeGreaterThanOrEqual(6 * HOOK_GIT_TIMEOUT_MS);
    }
    expect(HOOK_GIT_TIMEOUT_MS).toBe(20_000);
  });
});

test("the two seats that wait for checks keep their conversation ready for an hour, not five minutes", () => {
  // Claude Code reads it from this map only, and ignores any other value. Seen in the requests of 2.1.355 and 2.1.358.
  for (const dir of ["core", "adapters/claude-code"]) for (const seat of ["poteto-agent", "estack-code-reviewer"]) {
    const head = readFileSync(join(__dirname, "../..", dir, "agents", `${seat}.md`), "utf8").split("---\n")[1];
    expect(parse(head), `${dir} ${seat}`).toMatchObject({ name: seat, experimental: { cacheTtl: "1h" } });
  }
});

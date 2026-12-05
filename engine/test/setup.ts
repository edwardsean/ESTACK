import { afterAll, inject } from "vitest";
import { removeTempDirs } from "./temp";

// The run's temp folder (engine/test/global-setup.ts): os.tmpdir() here and in every command a test runs resolve to it.
const root = inject("estackTempRoot");
if (root) process.env.TMPDIR = root;
// A hook's start folder falls back to CLAUDE_PROJECT_DIR: a test run from inside a Claude Code session must not inherit it.
delete process.env.CLAUDE_PROJECT_DIR;

// Removing a file's temp folders can pass the 10 s hook default when the machine is loaded (ruling R12).
afterAll(removeTempDirs, 120_000);

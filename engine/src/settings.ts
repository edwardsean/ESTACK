import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** A name as a Mac's disk compares it: letter case, look-alike letters and signs without a width make no other file. */
export const folded = (s: string): string => s.normalize("NFKC").replace(/[\u200C-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "").toLowerCase();

/** The settings that say what runs beside an agent's calls, by their folder: Claude Code's own, in a project or the owner's home, and a workspace's for its sessions. */
export const SETTINGS: ReadonlyMap<string, readonly string[]> = new Map([[".claude", ["settings.json", "settings.local.json"]], [".estack-hq", ["settings.json", "rules.md"]]]);
const folderOf = (path: string): string | null => { const p = folded(path).split("/"), folder = p.at(-2) ?? ""; return SETTINGS.get(folder)?.includes(p.at(-1) ?? "") ? folder : null; };

/** What in Claude Code's settings decides which programs run beside an agent's own calls. */
const RUNS_PROGRAMS = ["hooks", "env", "enabledPlugins"];

/**
 * What a file tool's call would do to such a file: `off` when estack's checks would no longer run, `asks` when it changes
 * which programs run with every call, or a workspace's own settings at all; null for the rest. Judged by what the file
 * would hold. `real` is the file the path reaches.
 */
export function settingsChange(cwd: string, raw: string, real: string, input: Record<string, unknown>): "off" | "asks" | null {
  const folder = folderOf(resolve(cwd, raw)) ?? folderOf(real);
  if (folder === null) return null;
  let was = "";
  try { was = readFileSync(real, "utf8"); } catch { /* a new file */ }
  let text = was;
  if (typeof input.content === "string") text = input.content;
  else {
    const edits = (Array.isArray(input.edits) ? input.edits : [input]) as { old_string?: unknown; new_string?: unknown; replace_all?: unknown }[];
    for (const { old_string: a, new_string: b, replace_all } of edits) if (typeof a === "string" && typeof b === "string") text = replace_all === true && a !== "" ? text.split(a).join(b) : text.replace(a, () => b);
  }
  const read = (t: string): Record<string, unknown> | null => { try { const v = JSON.parse(t || "{}"); return v && typeof v === "object" ? v as Record<string, unknown> : null; } catch { return null; } };
  const now = read(text), before = read(was);
  // With comments in it a file doesn't parse, so its text is searched instead.
  if (now === null) return /disableAllHooks["']?\s*:\s*(?!false\b)/.test(text) || /"estack@[^"]*"\s*:\s*(?!true\b)/.test(text) ? "off" : "asks";
  const plugins = now.enabledPlugins && typeof now.enabledPlugins === "object" ? Object.entries(now.enabledPlugins) : [];
  if (now.disableAllHooks !== undefined && now.disableAllHooks !== false || plugins.some(([k, v]) => k.startsWith("estack@") && v !== true)) return "off";
  return folder === ".estack-hq" ? (text === was ? null : "asks") : before === null || RUNS_PROGRAMS.some((k) => JSON.stringify(now[k]) !== JSON.stringify(before[k])) ? "asks" : null;
}

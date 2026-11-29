import { resolve } from "node:path";
import type { Policy } from "./policy";

const escapeRe = (c: string) => c.replace(/[.+^${}()|[\]\\\/-]/g, "\\$&");

/**
 * Compile a glob to an anchored RegExp.
 * command mode: `*` is any characters (including `/` and spaces), `?` is one character.
 * path mode: `**` spans segments, `*` stays in one segment, `?` is one non-slash character.
 */
export function globToRegExp(glob: string, mode: "command" | "path", ignoreCase = false): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (mode === "path" && glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += mode === "path" ? "[^/]*" : ".*";
      }
    } else if (c === "?") {
      out += mode === "path" ? "[^/]" : ".";
    } else {
      out += escapeRe(c);
    }
  }
  return new RegExp(`^${out}$`, ignoreCase ? "si" : "s");
}

/** Whole-command match, or the whole command with `*` prepended (catches `cd x && ...`). */
export function commandMatches(command: string, pattern: string, ignoreCase = false): boolean {
  return globToRegExp(pattern, "command", ignoreCase).test(command) || globToRegExp(`*${pattern}`, "command", ignoreCase).test(command);
}

// An option value: quoted or unquoted pieces, so `-C "a b"` and `-c k="A B"` are one value.
const GIT_OPT_VALUE = String.raw`(?:"[^"]*"|'[^']*'|[^\s"']+)+`;
/** git options that may sit between `git` and its subcommand. */
const GIT_GLOBAL_OPTS = String.raw`(?: (?:-C ${GIT_OPT_VALUE}|-c ${GIT_OPT_VALUE}|--git-dir=${GIT_OPT_VALUE}|--work-tree=${GIT_OPT_VALUE}|--git-dir ${GIT_OPT_VALUE}|--work-tree ${GIT_OPT_VALUE}|--no-pager|-P))+`;
const GIT_GLOBAL_RE = new RegExp(String.raw`\bgit${GIT_GLOBAL_OPTS}(?= |$)`, "g");

/** Collapse whitespace runs to one space and drop git global options, so `git -C x  push` reads `git push`. */
export function normaliseCommand(command: string): string {
  return command.replace(/\s+/g, " ").replace(GIT_GLOBAL_RE, "git");
}

/** `git commit -n` (and clusters like `-anm`) is the short form of --no-verify. */
const COMMIT_NO_VERIFY = /\bgit commit\b[^|;&]*\s-[a-zA-Z]*n[a-zA-Z]*\b/;

export type CommandVerdict =
  | { kind: "none" }
  | { kind: "deny"; action: string; pattern: string; hardcoded: boolean }
  | { kind: "ask"; action: string; pattern: string };

export const HARDCODED_DENY: ReadonlyArray<{ action: string; pattern: string }> = [
  { action: "engine_state", pattern: "*.estack/state.db*" },
  { action: "engine_state", pattern: "*sqlite3*state.db*" },
  { action: "owner_only", pattern: "estack skip*" },
  { action: "owner_only", pattern: "estack cancel*" },
  { action: "owner_only", pattern: "estack override*" },
  { action: "owner_only", pattern: "estack allow*" },
  { action: "owner_only", pattern: "estack release*" },
  { action: "owner_only", pattern: "*estack.mjs skip*" },
  { action: "owner_only", pattern: "*estack.mjs cancel*" },
  { action: "owner_only", pattern: "*estack.mjs override*" },
  { action: "owner_only", pattern: "*estack.mjs allow*" },
  { action: "owner_only", pattern: "*estack.mjs release*" },
  { action: "disable_hooks", pattern: "*--no-verify*" },
  { action: "disable_hooks", pattern: "*core.hooksPath*" },
  { action: "disable_hooks", pattern: "git config*hooks*" },
  { action: "disable_hooks", pattern: "*CLAUDECODE*" },
];

/**
 * estack's own denials, which need no policy: the engine's state, owner commands and hooks (case-insensitive). Checked
 * against the raw command and its normalised form; either matching counts.
 */
export function builtinDeny(command: string): Extract<CommandVerdict, { kind: "deny" }> | null {
  const forms = [command, normaliseCommand(command)];
  for (const h of HARDCODED_DENY) {
    if (forms.some((c) => commandMatches(c, h.pattern, true))) return { kind: "deny", action: h.action, pattern: h.pattern, hardcoded: true };
  }
  if (forms.some((c) => COMMIT_NO_VERIFY.test(c))) {
    return { kind: "deny", action: "disable_hooks", pattern: "git commit -n", hardcoded: true };
  }
  return null;
}

/**
 * The built-in denials, then policy deny, then policy ask (case-sensitive).
 * Each is checked against the raw command and its normalised form; either matching counts.
 */
export function classifyCommand(command: string, policy: Policy): CommandVerdict {
  const builtin = builtinDeny(command);
  if (builtin) return builtin;
  const forms = [command, normaliseCommand(command)];
  const any = (pattern: string) => forms.some((c) => commandMatches(c, pattern));
  for (const action of policy.actions.deny) {
    for (const pattern of policy.patterns[action] ?? []) {
      if (any(pattern)) return { kind: "deny", action, pattern, hardcoded: false };
    }
  }
  for (const action of policy.actions.ask) {
    for (const pattern of policy.patterns[action] ?? []) {
      if (any(pattern)) return { kind: "ask", action, pattern };
    }
  }
  return { kind: "none" };
}

/** The strictest of several verdicts: a deny, then an ask, then none. The first of a kind wins. */
export function strictest(verdicts: CommandVerdict[]): CommandVerdict {
  return verdicts.find((v) => v.kind === "deny") ?? verdicts.find((v) => v.kind === "ask") ?? { kind: "none" };
}

/**
 * One part of a command between unquoted `;`, `&`, `|`, newlines or parentheses. `words` are its words, with whole-word
 * quotes removed. `dir` is the folder it runs in: a `cd` moves it for the later parts, until the subshell it is in closes, and
 * `cd -` returns to the folder before the last cd (the starting folder when there was none). `git` is the folder its git
 * runs in, after git's `-C` options. A `cd` part is kept, flagged, with `dir` the folder it moved to.
 */
export interface Segment { words: string[]; dir: string; git: string; cd: boolean }

/** git options that take the next word as their value. */
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree"]);

/** A command cut at its unquoted `;`, `&`, `|` and newlines, with each unquoted parenthesis a part of its own. */
function cut(command: string): string[] {
  const parts: string[] = [];
  let part = "";
  let quote: string | null = null;
  for (const ch of command) {
    if (quote !== null) {
      part += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      part += ch;
    } else if (ch === "(" || ch === ")") {
      parts.push(part, ch);
      part = "";
    } else if (";&|\n".includes(ch)) {
      parts.push(part);
      part = "";
    } else part += ch;
  }
  parts.push(part);
  return parts;
}

/** Split a command into its parts, each with the folder it runs in. */
export function shellSegments(cwd: string, command: string): Segment[] {
  const out: Segment[] = [];
  let here = cwd;
  let previous = cwd;
  const outer: [string, string][] = [];   // where each open subshell started, to return there when it closes
  for (const part of cut(command)) {
    if (part === "(") { outer.push([here, previous]); continue; }
    if (part === ")") { [here, previous] = outer.pop() ?? [here, previous]; continue; }
    const words = (part.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^(["'])(.*)\1$/, "$2"));
    if (words.length === 0) continue;
    if (words[0] === "cd" && words[1] !== undefined) {
      const next = words[1] === "-" ? previous : resolve(here, words[1]);
      previous = here;
      here = next;
      out.push({ words, dir: here, git: here, cd: true });
      continue;
    }
    let git = here;
    const g = words.findIndex((w) => /(^|\/)git$/.test(w));
    for (let i = g + 1; g >= 0 && i < words.length && words[i].startsWith("-"); i++) {
      if (words[i] === "-C" && words[i + 1] !== undefined) git = resolve(git, words[i + 1]);
      if (GIT_VALUE_OPTS.has(words[i])) i++;
    }
    out.push({ words, dir: here, git, cd: false });
  }
  return out;
}

/** The words that aren't options or redirections. A bare redirection operator takes the next word with it. */
export function positionals(words: string[]): string[] {
  const out: string[] = [];
  let skip = false;
  for (const w of words) {
    if (skip) { skip = false; continue; }
    if (/^\d*[<>]+$/.test(w)) { skip = true; continue; }
    if (/^\d*[<>]/.test(w) || w.startsWith("-")) continue;
    out.push(w);
  }
  return out;
}

/**
 * The folder a command acts in (section 16): that of its first part that isn't a `cd`, after the cd's before it, with
 * that part's `git -C` winning. A command of cd's alone acts in the folder they end in.
 */
export function commandFolder(cwd: string, command: string): string {
  const parts = shellSegments(cwd, command);
  return (parts.find((s) => !s.cd) ?? parts.at(-1))?.git ?? cwd;
}

const ESTACK_BIN = /(^|\/)estack(\.mjs)?$/i;

export type SetupTarget = { kind: "init" | "workspace_init"; folder: string };

/**
 * An `estack init` or `estack workspace init [folder]` in the command (the program named `estack` or a path ending in
 * `estack.mjs`), with the folder it sets up: the folder its part runs in, or for a workspace the folder it names,
 * resolved against that.
 */
export function setupTarget(cwd: string, command: string): SetupTarget | null {
  for (const { words, dir, cd } of shellSegments(cwd, command)) {
    const i = words.findIndex((w) => ESTACK_BIN.test(w));
    if (cd || i < 0) continue;
    if (words[i + 1] === "init") return { kind: "init", folder: dir };
    if (words[i + 1] === "workspace" && words[i + 2] === "init") {
      const named = positionals(words.slice(i + 3))[0];
      return { kind: "workspace_init", folder: named === undefined ? dir : resolve(dir, named) };
    }
  }
  return null;
}

/** relPath is relative to the worktree root, uses `/`, no leading `./`. A pattern without `/` matches the basename at any depth. */
export function pathMatches(relPath: string, pattern: string): boolean {
  const re = globToRegExp(pattern, "path");
  if (pattern.includes("/")) return re.test(relPath);
  return re.test(relPath.slice(relPath.lastIndexOf("/") + 1));
}

export function isProtected(relPath: string, policy: Policy): boolean {
  return policy.protected_paths.some((p) => pathMatches(relPath, p));
}

export function isExempt(relPath: string, policy: Policy): boolean {
  return policy.exempt_paths.some((p) => pathMatches(relPath, p));
}

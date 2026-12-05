import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import type { Policy } from "./policy";

const escapeRe = (c: string) => c.replace(/[.+^${}()|[\]\\\/-]/g, "\\$&");

/**
 * Compile a glob to an anchored RegExp.
 * command mode: `*` is any characters (including `/` and spaces), `?` is one character.
 * path mode: `**` spans segments, `*` stays in one segment, `?` is one non-slash character.
 * A run of stars is one `*` (in path mode, one `**`): `.*.*` backtracks in quadratic time on a long command.
 */
export function globToRegExp(glob: string, mode: "command" | "path", ignoreCase = false): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      const start = i;
      while (glob[i + 1] === "*") i++;
      if (mode === "path" && i > start) {
        if (glob[i + 1] === "/") {
          out += "(?:.*/)?";
          i += 1;
        } else {
          out += ".*";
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
  | { kind: "ask"; action: string; pattern: string }
  /** An action in the policy's auto_when_verified: it runs without asking on the commit verify passed on (spec 17.6). */
  | { kind: "verified"; action: string; pattern: string };

export const HARDCODED_DENY: ReadonlyArray<{ action: string; pattern: string }> = [
  { action: "engine_state", pattern: "*.estack/state.db*" },
  { action: "engine_state", pattern: "*sqlite3*state.db*" },
  // `.estack-w`, not the whole name, so a glob such as `cp .estack-w* ..` that reaches the marker is caught too.
  { action: "workspace_marker", pattern: "*.estack-w*" },
  { action: "owner_only", pattern: "estack skip*" },
  { action: "owner_only", pattern: "estack cancel*" },
  { action: "owner_only", pattern: "estack override*" },
  { action: "owner_only", pattern: "estack allow*" },
  { action: "owner_only", pattern: "estack release*" },
  { action: "owner_only", pattern: "estack tool*" },
  { action: "owner_only", pattern: "*estack.mjs skip*" },
  { action: "owner_only", pattern: "*estack.mjs cancel*" },
  { action: "owner_only", pattern: "*estack.mjs override*" },
  { action: "owner_only", pattern: "*estack.mjs allow*" },
  { action: "owner_only", pattern: "*estack.mjs release*" },
  { action: "owner_only", pattern: "*estack.mjs tool*" },
  { action: "disable_hooks", pattern: "*--no-verify*" },
  { action: "disable_hooks", pattern: "*core.hooksPath*" },
  { action: "disable_hooks", pattern: "git config*hooks*" },
  { action: "disable_hooks", pattern: "*CLAUDECODE*" },
];

/**
 * estack's own denials, which need no policy: the engine's state, the workspace marker, owner commands and hooks (case-insensitive). Checked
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
 * The built-in denials, then policy deny, then policy ask, then auto_when_verified (case-sensitive). An ask wins over a
 * verified action, so a command that also does something the owner must approve is asked.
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
  for (const action of policy.actions.auto_when_verified) {
    for (const pattern of policy.patterns[action] ?? []) {
      if (any(pattern)) return { kind: "verified", action, pattern };
    }
  }
  return { kind: "none" };
}

/** The strictest of several verdicts: a deny, then an ask, then a verified action, then none. The first of a kind wins. */
export function strictest(verdicts: CommandVerdict[]): CommandVerdict {
  return verdicts.find((v) => v.kind === "deny") ?? verdicts.find((v) => v.kind === "ask") ?? verdicts.find((v) => v.kind === "verified") ?? { kind: "none" };
}

/**
 * One part of a command between unquoted `;`, `&`, `|`, newlines or parentheses. `words` are its words as the shell reads
 * them (wordsOf). `dir` is the folder it runs in: a `cd` or `pushd` moves it for the later parts, until the subshell it is
 * in closes; `cd -` returns to the folder before the last move, `popd` to the folder its pushd left, and `env -C <dir>`
 * runs its command in <dir>. `git` is the folder its git runs in, after git's `-C` options. A `cd`, `pushd` or `popd`
 * part is kept, flagged `cd`, with `dir` the folder it moved to. `unfollowed` names the first thing the parser can't
 * follow in this part or an earlier one (or an unterminated quote anywhere), or is null: what may have decided its folder.
 */
export interface Segment { words: string[]; dir: string; git: string; cd: boolean; unfollowed: string | null }

/**
 * A command as the parser read it. `opaque` names the first thing in it the parser can't follow, or is null: a runner
 * (runnerOf: they run a string), `env -C`, a command or process substitution, a folder that still holds `$`, a backtick
 * or `~` after expansion, a `pushd`/`popd` form it doesn't track, a `CDPATH=`, or an unterminated quote.
 */
export interface ParsedCommand {
  segments: Segment[];
  opaque: string | null;
  /** The text the segments were read from: the command with each here-document body removed (shellText), unless a shell runs in it. */
  text: string;
}

/**
 * A command's text with each here-document body removed, since it is data: the lines after a `<<WORD`, `<<'WORD'`,
 * `<<"WORD"` or `<<-WORD` operator, through the closing WORD line. An operator only counts outside quotes, comments,
 * arithmetic (`$((...))`, `$[...]`, and `((...))` at a word's start) and parameters (`${...}`), and not as `<<<`; a body
 * whose closing line never comes is kept, so what is removed is never a command. In `$'...'` a backslash escapes `'`.
 * `substitution` says whether a command or process substitution runs: `$(` or a backtick outside single quotes, or `<(`
 * or `>(` outside any quotes (R29). A `case` inside `$(...)` isn't followed (a pattern's `)` would seem to close the
 * substitution), so the command is then returned whole, every body kept.
 */
export function shellText(command: string): { text: string; substitution: boolean } {
  // An arithmetic, substitution or parameter context ends at `close`; each `open` inside it nests one level deeper.
  type Ctx = { kind: "top" | "sub" | "arith" | "param" | "single" | "ansi" | "double"; depth: number; open?: string; close?: string };
  const stack: Ctx[] = [{ kind: "top", depth: 0 }];
  let pending: { word: string; tabs: boolean }[] = [];
  let substitution = false;
  let text = "";
  let i = 0;
  const n = command.length;
  const atWordStart = () => i === 0 || /[\s;&|()]/.test(command[i - 1]);
  const enter = (ctx: Ctx, opener: string) => {
    stack.push(ctx);
    text += opener;
    i += opener.length;
  };
  while (i < n) {
    const ctx = stack[stack.length - 1];
    const ch = command[i];
    const two = command.slice(i, i + 2);
    if (ctx.kind === "single" || ctx.kind === "ansi") {
      const step = ctx.kind === "ansi" && ch === "\\" ? 2 : 1;
      if (ch === "'") stack.pop();
      text += command.slice(i, i + step);
      i += step;
      continue;
    }
    if (ch === "\\") {
      text += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (command.startsWith("$((", i)) { enter({ kind: "arith", depth: 1, open: "(", close: ")" }, "$(("); continue; }
    if (two === "$[") { enter({ kind: "arith", depth: 0, open: "[", close: "]" }, "$["); continue; }
    if (two === "$(" || (ctx.kind !== "double" && (two === "<(" || two === ">("))) {
      substitution = true;
      enter({ kind: "sub", depth: 0, open: "(", close: ")" }, two);
      continue;
    }
    if (ch === "`") substitution = true;
    if (ctx.kind === "double") {
      if (ch === '"') stack.pop();
      text += ch;
      i++;
      continue;
    }
    // Unquoted: at the top level, in a substitution, in arithmetic or in a parameter. Only the first two hold commands.
    const code = ctx.kind === "top" || ctx.kind === "sub";
    if (two === "${") { enter({ kind: "param", depth: 0, open: "{", close: "}" }, "${"); continue; }
    if (two === "$'") { enter({ kind: "ansi", depth: 0 }, "$'"); continue; }
    if (code && two === "((" && atWordStart()) { enter({ kind: "arith", depth: 1, open: "(", close: ")" }, "(("); continue; }
    if (ctx.kind === "sub" && atWordStart() && /^case\s/.test(command.slice(i, i + 5))) return { text: command, substitution };
    if (ch === "'") stack.push({ kind: "single", depth: 0 });
    else if (ch === '"') stack.push({ kind: "double", depth: 0 });
    else if (ch === ctx.open) ctx.depth++;
    else if (ch === ctx.close) {
      if (ctx.depth === 0) stack.pop();
      else ctx.depth--;
    } else if (ch === "#" && code && atWordStart()) {
      const end = command.indexOf("\n", i);
      text += command.slice(i, end < 0 ? n : end);
      i = end < 0 ? n : end;
      continue;
    } else if (two === "<<" && code) {
      if (command[i + 2] === "<") { text += "<<<"; i += 3; continue; }
      let j = i + 2;
      const tabs = command[j] === "-";
      if (tabs) j++;
      while (command[j] === " " || command[j] === "\t") j++;
      let word = "";
      while (j < n && !/[\s;&|()<>]/.test(command[j])) {
        const q = command[j];
        if (q === "'" || q === '"') {
          const close = command.indexOf(q, j + 1);
          if (close < 0) { word = ""; break; }
          word += command.slice(j + 1, close);
          j = close + 1;
        } else if (q === "\\") {
          word += command[j + 1] ?? "";
          j += 2;
        } else word += command[j++];
      }
      if (word) pending.push({ word, tabs });
      text += command.slice(i, j);
      i = j;
      continue;
    } else if (ch === "\n" && pending.length > 0) {
      // The bodies follow this line, one per operator, in order; each ends at its WORD line.
      let j = i + 1;
      const found = pending.every((h) => {
        while (j < n) {
          const nl = command.indexOf("\n", j);
          const line = command.slice(j, nl < 0 ? n : nl);
          j = nl < 0 ? n : nl + 1;
          if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.word) return true;
        }
        return false;
      });
      pending = [];
      if (found) {
        text += ch;
        i = j;
        continue;
      }
    }
    text += ch;
    i++;
  }
  return { text, substitution };
}

/** git options that take the next word as their value. */
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree"]);

/**
 * A command cut at its unquoted `;`, `&`, `|` and newlines, with each unquoted parenthesis a part of its own. A backslash
 * outside single quotes (in `$'...'` too) keeps the next character from ending a part or a quote. With a quote left open,
 * `open` is set and the command is cut at every one of those characters, quoted or not (`quotes` false), as the plain
 * split before quotes were followed. `piped[k]` says whether parts[k] is the right side of a pipe (`|`, not `||`).
 */
function cut(command: string, quotes = true): { parts: string[]; open: boolean; piped: boolean[] } {
  const parts: string[] = [];
  const piped: boolean[] = [];
  let pipe = false;   // a pipe reaches the next part that holds a command
  const push = (p: string) => {
    parts.push(p);
    piped.push(pipe);
    if (p.trim() !== "" && p !== "(") pipe = false;
  };
  let part = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quotes && ch === "\\" && quote !== "'" && i + 1 < command.length) {
      part += ch + command[++i];
    } else if (quote !== null) {
      part += ch;
      if (ch === quote.at(-1)) quote = null;
    } else if (quotes && ch === "$" && command[i + 1] === "'") {
      quote = "$'";
      part += command[i] + command[++i];
    } else if (quotes && (ch === '"' || ch === "'")) {
      quote = ch;
      part += ch;
    } else if (ch === "(" || ch === ")") {
      push(part);
      push(ch);
      part = "";
    } else if (";&|\n".includes(ch)) {
      push(part);
      part = "";
      if (ch === "|" && command[i - 1] !== "|" && command[i + 1] !== "|") pipe = true;
    } else part += ch;
  }
  push(part);
  return quote === null ? { parts, open: false, piped } : { ...cut(command, false), open: true };
}

/** `$HOME`, `${HOME}`, `$PWD` or `${PWD}` at `s[i]`, as its value and length; any other `$` is kept as it is. */
function expand(s: string, i: number, here: string): [string, number] {
  const m = /^\$(?:\{(HOME|PWD)\}|(HOME|PWD)(?![A-Za-z0-9_]))/.exec(s.slice(i));
  if (!m) return ["$", 1];
  return [(m[1] ?? m[2]) === "HOME" ? homedir() : here, m[0].length];
}

/**
 * A part's words as the shell reads them: quotes removed and backslash escapes applied, with `~` (alone or before `/`) at
 * the start of a word, `$HOME`, `${HOME}`, `$PWD` and `${PWD}` expanded outside single quotes. `here` is $PWD. A quote
 * left open runs to the end of the part.
 */
function wordsOf(part: string, here: string): string[] {
  const out: string[] = [];
  let w: string | null = null;
  let i = 0;
  while (i < part.length) {
    const ch = part[i];
    if (ch === "\\" && part[i + 1] === "\n") { i += 2; continue; }   // a line continuation joins, and starts no word
    if (/\s/.test(ch)) {
      if (w !== null) out.push(w);
      w = null;
      i++;
      continue;
    }
    const first = w === null;
    w ??= "";
    if (ch === "\\") {
      w += i + 1 < part.length ? part[i + 1] : ch;
      i += 2;
    } else if (ch === "'") {
      const end = part.indexOf("'", i + 1);
      w += part.slice(i + 1, end < 0 ? part.length : end);
      i = end < 0 ? part.length : end + 1;
    } else if (ch === '"') {
      for (i++; i < part.length && part[i] !== '"';) {
        if (part[i] === "\\" && i + 1 < part.length && '$`"\\\n'.includes(part[i + 1])) {
          if (part[i + 1] !== "\n") w += part[i + 1];
          i += 2;
        } else if (part[i] === "$") {
          const [v, n] = expand(part, i, here);
          w += v;
          i += n;
        } else w += part[i++];
      }
      i++;
    } else if (ch === "$") {
      const [v, n] = expand(part, i, here);
      w += v;
      i += n;
    } else if (ch === "~" && first && (i + 1 === part.length || part[i + 1] === "/" || /\s/.test(part[i + 1]))) {
      w += homedir();
      i++;
    } else {
      w += ch;
      i++;
    }
  }
  if (w !== null) out.push(w);
  return out;
}

const SHELL = /(^|\/)(sh|bash|zsh|dash|ksh|fish)$/;
/**
 * The interpreters, by program name, each with its short flags: `runs` run code (the rest of the word or the next word),
 * `values` take a value (the rest of the word or the next word), `ends` take one that ends the options (python's -m
 * module, which runs with its own arguments), `joined` take one only in the same word, and `digits` take optional digits
 * there. `skip` are subcommands the script follows.
 */
interface Interpreter { name: RegExp; runs: string; values: string; ends?: string; joined?: string; digits?: string; skip?: string[] }
const INTERPRETERS: Interpreter[] = [
  { name: /^python[0-9.]*$/, runs: "c", values: "WXm", ends: "m" },
  { name: /^node$/, runs: "ep", values: "rC" },
  { name: /^bun$/, runs: "ep", values: "r", skip: ["run"] },
  { name: /^ruby$/, runs: "e", values: "rICEF", joined: "xK", digits: "0WT" },
  { name: /^perl$/, runs: "eE", values: "", joined: "IMmixFdDC", digits: "0l" },
  { name: /^php$/, runs: "rBRE", values: "cdzfFSt" },
  { name: /^deno$/, runs: "", values: "", skip: ["run"] },
];
/** Long options that run code, and long options that take the next word as their value. */
const LONG_RUNS = /^--(?:eval|print)(?:=|$)/;
const LONG_VALUES = new Set(["--require", "--import", "--loader", "--experimental-loader", "--conditions", "--env-file", "--input-type", "--preload"]);
/**
 * Programs that run the program after their options (and env's assignments): the options that take a value, and how
 * many words come before the program (timeout's duration). eval runs its words.
 */
const WRAPPERS = new Map<string, { values: string[]; words?: number }>([
  ["env", { values: ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"] }],
  ["sudo", { values: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir", "-r", "--role", "-t", "--type", "-U", "--other-user"] }],
  ["doas", { values: ["-u", "-C"] }],
  ["xargs", { values: ["-n", "--max-args", "-L", "--max-lines", "-P", "--max-procs", "-s", "--max-chars", "-I", "-E", "-d", "--delimiter", "-a", "--arg-file"] }],
  ["command", { values: [] }],
  ["eval", { values: [] }],
  ["exec", { values: ["-a"] }],
  ["nohup", { values: [] }],
  ["nice", { values: ["-n", "--adjustment"] }],
  ["timeout", { values: ["-s", "--signal", "-k", "--kill-after"], words: 1 }],
  ["stdbuf", { values: ["-i", "-o", "-e", "--input", "--output", "--error"] }],
  ["ionice", { values: ["-c", "--class", "-n", "--classdata", "-p", "--pid", "-P", "--pgid", "-u", "--uid"] }],
  ["caffeinate", { values: ["-w", "-t"] }],
]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Shell keywords that may come before a part's program. */
const KEYWORDS = new Set(["{", "}", "!", "time", "if", "then", "elif", "else", "fi", "do", "done", "while", "until"]);

/** Where a part's program is: past leading shell keywords, variable assignments, `builtin` and `command`. */
function programAt(words: string[]): number {
  let i = 0;
  while (i < words.length && (KEYWORDS.has(words[i]) || ASSIGNMENT.test(words[i]) || words[i] === "builtin" || words[i] === "command")) i++;
  return i;
}

/** Where the program a part runs is, from its program word at `at`: past wrappers (WRAPPERS), their options and env's assignments. */
function runAt(words: string[], at: number): number {
  let i = at;
  for (let w = WRAPPERS.get(basename(words[i] ?? "")); w !== undefined; w = WRAPPERS.get(basename(words[i] ?? ""))) {
    for (i++; i < words.length && (words[i].startsWith("-") || ASSIGNMENT.test(words[i])); i++) if (w.values.includes(words[i])) i++;
    i += w.words ?? 0;
  }
  return i;
}

/**
 * Whether an interpreter's arguments make it run a string or its input rather than a script. Its options are read up to
 * the first positional (the script, whose arguments are its own): a flag that runs code (`-c`, `-e`, `-pe`, `--eval`,
 * per INTERPRETERS) or `-`; then `eval` (deno, bun) or the script `/dev/stdin`. With no script, it runs its input when
 * that is a pipe (`piped`), a here-document or `<`, or when it is given nothing at all.
 */
function interpreterRuns(spec: Interpreter, args: string[], piped: boolean): boolean {
  let input = piped;
  for (let k = 0; k < args.length; k++) {
    const w = args[k];
    const redirect = /^\d*([<>])/.exec(w);
    if (redirect !== null) {
      input ||= redirect[1] === "<";
      if (/^\d*[<>]+$/.test(w)) k++;   // a bare operator takes the next word
      continue;
    }
    if (w === "-" || LONG_RUNS.test(w)) return true;
    if (w.startsWith("--")) {
      if (LONG_VALUES.has(w)) k++;
      continue;
    }
    if (w.startsWith("-")) {
      for (let j = 1; j < w.length; j++) {
        const f = w[j];
        if (spec.runs.includes(f)) return true;
        if (spec.values.includes(f)) {
          if (j === w.length - 1) k++;   // the value is the next word
          if (spec.ends?.includes(f)) return false;
          break;
        }
        if (spec.joined?.includes(f)) break;
        if (spec.digits?.includes(f)) while (/\d/.test(w[j + 1] ?? "")) j++;
      }
      continue;
    }
    if (spec.skip?.includes(w)) continue;
    return ["eval", "/dev/stdin", "/dev/fd/0"].includes(w);
  }
  return input || args.length === 0;
}

/**
 * What in a part may run text as code, or undefined: a shell or `eval` anywhere in it; and when the part names a
 * program (`program`), `source` or `.`, a program a variable or a substitution names (`$SHELL`, `${X}`, `$(...)`, a
 * backtick), or an interpreter that interpreterRuns, each as the program word, past WRAPPERS. `piped`: the part's input
 * is a pipe.
 */
function runnerOf(words: string[], at: number, program: boolean, piped: boolean): string | undefined {
  const shell = words.find((w) => SHELL.test(w) || w === "eval");
  if (shell !== undefined || !program) return shell;
  if (words[at] === "source" || words[at] === ".") return words[at];
  const run = runAt(words, at);
  const w = words[run] ?? "";
  const spec = INTERPRETERS.find((i) => i.name.test(basename(w)));
  return /^[$`]/.test(w) || (spec !== undefined && interpreterRuns(spec, words.slice(run + 1), piped)) ? w : undefined;
}

/** The folder `env -C <dir>` or `env --chdir=<dir>` names, if its options name one. */
function envDir(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-C" || a === "--chdir") return args[i + 1];
    const joined = /^(?:-C|--chdir=)(.+)$/.exec(a)?.[1];
    if (joined !== undefined) return joined;
    if (["-u", "--unset", "-S", "--split-string"].includes(a)) i++;
    else if (!a.startsWith("-") && !ASSIGNMENT.test(a)) return undefined;   // the program env runs
  }
  return undefined;
}

/**
 * Read a command into its parts, each with the folder it runs in, and say what in it the parser can't follow. A
 * here-document body is data and is not read, unless a runner in the command (runnerOf: a shell, `eval`, `source`, `.`,
 * a program a variable or substitution names, an interpreter given code or its input) may run it as code: then the whole
 * text is read, body lines included (R29).
 */
export function parseCommand(cwd: string, command: string, bodies = false): ParsedCommand {
  const segments: Segment[] = [];
  let opaque: string | null = null;
  const note = (why: string) => { opaque ??= why; };
  const text = bodies ? command : shellText(command).text;
  const { parts, open, piped } = cut(text);
  if (open) note("an unterminated quote");
  let shell = false;
  let here = cwd;
  let previous = cwd;
  let pushed: string[] = [];   // the folders each pushd left, for popd
  const outer: [string, string, string[]][] = [];   // where each open subshell started, to return there when it closes
  const subs: boolean[] = [];   // whether each open parenthesis opens a substitution: `$(`, `$((`, `<(` or `>(`
  let closedSub = false;   // whether the last `)` closed one
  /** A folder named relative to `from`; one still holding `$`, a backtick or `~` can't be followed. */
  const folder = (from: string, dir: string, what: string): string => {
    if (/[$`]/.test(dir) || dir.startsWith("~")) note(`${what} ${dir}`);
    return resolve(from, dir);
  };
  for (const [k, part] of parts.entries()) {
    if (part === "(") {
      subs.push(/[$<>]$/.test(parts[k - 1] ?? ""));
      outer.push([here, previous, pushed]);
      pushed = [...pushed];
      continue;
    }
    if (part === ")") {
      closedSub = subs.pop() ?? false;
      [here, previous, pushed] = outer.pop() ?? [here, previous, pushed];
      continue;
    }
    // A substitution is noted where it starts: in the part, or as a `$(`, `<(` or `>(` that cut split off (`$((`, cut to
    // "$", "(", "", "(", is arithmetic).
    const opens = /[$<>]$/.test(part) && parts[k + 1] === "(" && !(part.endsWith("$") && parts[k + 2] === "" && parts[k + 3] === "(");
    if (opens || shellText(part).substitution) note("a command substitution");
    const words = wordsOf(part, here);
    if (words.length === 0) continue;
    const at = programAt(words);
    const program = words[at];
    // A case pattern's `)` would seem to close the subshell, so a case inside one can't be followed.
    if (program === "case" && outer.length > 0) note("a case in a subshell");
    // CDPATH changes where a relative cd goes, which the parser doesn't follow.
    if (words.some((w) => w.startsWith("CDPATH="))) note("CDPATH");
    if (program === "cd" || program === "pushd" || program === "popd") {
      const args = words.slice(at + 1);
      let next = here;
      if (program === "popd") {
        if (args.length > 0) note(`popd ${args.join(" ")}`);
        else next = pushed.pop() ?? here;   // with nothing pushed, popd fails and stays
      } else {
        let k = 0;
        if (program === "cd") while (k < args.length && /^-[LPe@]+$/.test(args[k])) k++;
        if (args[k] === "--") k++;
        const target = args[k];
        if (target === undefined) {
          if (program === "cd") next = homedir();
          else note("pushd with no folder");
        } else if (program === "cd" && target === "-") next = previous;
        else if (program === "pushd" && /^[-+]/.test(target)) note(`pushd ${target}`);
        else {
          next = folder(here, target, program);
          if (program === "pushd") pushed.push(here);
        }
      }
      previous = here;
      here = next;
      segments.push({ words, dir: here, git: here, cd: true, unfollowed: opaque });
      continue;
    }
    // A part right after a `)` that closes a substitution holds the words after it (cut splits at its parentheses): no program.
    const runs = runnerOf(words, at, !(parts[k - 1] === ")" && closedSub), piped[k]);
    if (runs !== undefined) {
      note(runs);
      shell = true;
    }
    let dir = here;
    const named = program === "env" ? envDir(words.slice(at + 1)) : undefined;
    if (named !== undefined) {
      note("env -C");
      dir = folder(here, named, "env -C");
    }
    let git = dir;
    const g = words.findIndex((w) => /(^|\/)git$/.test(w));
    for (let i = g + 1; g >= 0 && i < words.length && words[i].startsWith("-"); i++) {
      if (words[i] === "-C" && words[i + 1] !== undefined) git = folder(git, words[i + 1], "git -C");
      if (GIT_VALUE_OPTS.has(words[i])) i++;
    }
    segments.push({ words, dir, git, cd: false, unfollowed: opaque });
  }
  if (shell && !bodies && text !== command) return parseCommand(cwd, command, true);
  return { segments, opaque, text };
}

/** Split a command into its parts, each with the folder it runs in. */
export function shellSegments(cwd: string, command: string): Segment[] {
  return parseCommand(cwd, command).segments;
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

/** commandFolder of a command already read into segments. */
export const segmentsFolder = (segments: Segment[], cwd: string): string => (segments.find((s) => !s.cd) ?? segments.at(-1))?.git ?? cwd;

/**
 * The folder a command acts in (section 16): that of its first part that isn't a `cd`, after the cd's before it, with
 * that part's `git -C` winning. A command of cd's alone acts in the folder they end in.
 */
export function commandFolder(cwd: string, command: string): string {
  return segmentsFolder(shellSegments(cwd, command), cwd);
}

const ESTACK_BIN = /(^|\/)estack(\.mjs)?$/i;

/** `estack init` or `estack workspace init` anywhere in a command's text, even inside quotes; group 2 is set for the workspace one. */
export const SETUP_MENTION = /estack(\.mjs)?\s+(workspace\s+)?init\b/gi;

export type SetupTarget = { kind: "init" | "workspace_init"; folder: string };

/**
 * Every `estack init` and `estack workspace init [folder]` among the segments (the program named `estack` or a path ending
 * in `estack.mjs`), in order, each with the folder it sets up: the folder its part runs in, or for a workspace the folder
 * it names, resolved against that.
 */
export function setupTargets(segments: Segment[]): SetupTarget[] {
  const out: SetupTarget[] = [];
  for (const { words, dir, cd } of segments) {
    const i = words.findIndex((w) => ESTACK_BIN.test(w));
    if (cd || i < 0) continue;
    if (words[i + 1] === "init") out.push({ kind: "init", folder: dir });
    else if (words[i + 1] === "workspace" && words[i + 2] === "init") {
      const named = positionals(words.slice(i + 3))[0];
      out.push({ kind: "workspace_init", folder: named === undefined ? dir : resolve(dir, named) });
    }
  }
  return out;
}

/** git init's options that take the next word as their value. */
const INIT_VALUE_OPTS = new Set(["-b", "--initial-branch", "--template", "--separate-git-dir", "--object-format", "--ref-format"]);

/**
 * Each `git init` among the segments (git as a part's program, past WRAPPERS; not `-h` or `--help`). `folders` are those
 * it makes part of a repository: the directory it names, resolved against the folder its git runs in (after cd, pushd
 * and `git -C`), else that folder; and the git directory `--separate-git-dir`, git's `--git-dir` or `GIT_DIR=` names. A
 * git directory named `.git` makes the folder holding it a repository too. `followed` is false when something at or
 * before its part can't be followed (Segment.unfollowed), or a directory it names still holds `$`, a backtick or `~`.
 */
export function gitInits(segments: Segment[]): { folders: string[]; followed: boolean }[] {
  const out: { folders: string[]; followed: boolean }[] = [];
  /** The value of option `name` at words[k], as `name value` or `name=value`. */
  const valueOf = (words: string[], k: number, name: string): string | undefined =>
    words[k] === name ? words[k + 1] : words[k].startsWith(`${name}=`) ? words[k].slice(name.length + 1) : undefined;
  for (const { words, git: dir, cd, unfollowed } of segments) {
    const g = runAt(words, programAt(words));
    if (cd || !/(^|\/)git$/.test(words[g] ?? "") || words.slice(g + 1).some((w) => w === "-h" || w === "--help")) continue;
    const gitDirs = words.slice(0, g).flatMap((w) => /^GIT_DIR=(.+)$/.exec(w)?.[1] ?? []);
    let i = g + 1;
    for (; i < words.length && words[i].startsWith("-"); i++) {
      const d = valueOf(words, i, "--git-dir");
      if (d !== undefined) gitDirs.push(d);
      if (GIT_VALUE_OPTS.has(words[i])) i++;
    }
    if (words[i] !== "init") continue;
    const args: string[] = [];
    for (let k = i + 1; k < words.length; k++) {
      const d = valueOf(words, k, "--separate-git-dir");
      if (d !== undefined) gitDirs.push(d);
      if (INIT_VALUE_OPTS.has(words[k])) k++;
      else args.push(words[k]);
    }
    const named = positionals(args)[0];
    const plain = unfollowed === null && ![named ?? "", ...gitDirs].some((d) => /[$`]/.test(d) || d.startsWith("~"));
    const folders = [named === undefined ? dir : resolve(dir, named), ...gitDirs.map((d) => resolve(dir, d))];
    out.push({ folders: folders.flatMap((f) => (basename(f) === ".git" ? [f, dirname(f)] : [f])), followed: plain });
  }
  return out;
}

/** The first of setupTargets in a command, or null. */
export function setupTarget(cwd: string, command: string): SetupTarget | null {
  return setupTargets(shellSegments(cwd, command))[0] ?? null;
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

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Policy } from "./policy";
import { SETTINGS, folded } from "./settings";

const escapeRe = (c: string) => c.replace(/[.+^${}()|[\]\\\/-]/g, "\\$&");

/**
 * Compile a path glob to an anchored RegExp: `**` spans segments, `*` stays in one segment, `?` is one non-slash
 * character. A longer run of stars is one `**`: `.*.*` backtracks in quadratic time on a long path.
 */
function pathGlob(glob: string, ignoreCase = false): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      const start = i;
      while (glob[i + 1] === "*") i++;
      if (i === start) out += "[^/]*";
      else if (glob[i + 1] === "/") {
        out += "(?:.*/)?";
        i += 1;
      } else out += ".*";
    } else out += c === "?" ? "[^/]" : escapeRe(c);
  }
  return new RegExp(`^${out}$`, ignoreCase ? "si" : "s");
}

/**
 * A command glob as a test: `*` is any characters (`/` and spaces too), `?` is one. Its time grows only with the text,
 * since each piece between two stars is looked for from where the last one ended; several `.*` in a regular expression
 * would try every combination.
 */
export function commandGlob(glob: string, ignoreCase = false): (text: string) => boolean {
  const pieces = (ignoreCase ? glob.toLowerCase() : glob).split("*");
  const at = (text: string, piece: string, from: number) => {
    if (from < 0 || from + piece.length > text.length) return false;
    for (let i = 0; i < piece.length; i++) if (piece[i] !== "?" && piece[i] !== text[from + i]) return false;
    return true;
  };
  const find = (text: string, piece: string, from: number) => {
    if (!piece.includes("?")) return text.indexOf(piece, from);
    for (let i = from; i + piece.length <= text.length; i++) if (at(text, piece, i)) return i;
    return -1;
  };
  return (raw) => {
    const text = ignoreCase ? raw.toLowerCase() : raw;
    if (pieces.length === 1) return text.length === pieces[0].length && at(text, pieces[0], 0);
    if (!at(text, pieces[0], 0)) return false;
    let i = pieces[0].length;
    for (const piece of pieces.slice(1, -1)) {
      const k = find(text, piece, i);
      if (k < 0) return false;
      i = k + piece.length;
    }
    const last = pieces[pieces.length - 1];
    return text.length - last.length >= i && at(text, last, text.length - last.length);
  };
}

/** Whole-command match, or the whole command with `*` prepended (catches `cd x && ...`). */
export function commandMatches(command: string, pattern: string, ignoreCase = false): boolean {
  return commandGlob(`*${pattern}`, ignoreCase)(command);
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

/** `git commit -n` (and clusters like `-anm`) as text: the short form of --no-verify, for a command the parser can't follow. */
const COMMIT_NO_VERIFY = /\bgit commit\b[^|;&]*\s-[a-zA-Z]*n[a-zA-Z]*\b/;

export type CommandVerdict =
  | { kind: "none" }
  /** `why`, when set, says what the denial protects and how to run the command instead. */
  | { kind: "deny"; action: string; pattern: string; hardcoded: boolean; why?: string }
  | { kind: "ask"; action: string; pattern: string }
  /** An action in the policy's auto_when_verified: it runs without asking on the commit verify passed on (spec 17.6). */
  | { kind: "verified"; action: string; pattern: string };

type Deny = Extract<CommandVerdict, { kind: "deny" }>;

const SETTINGS_WHY = "a line in it can switch every estack check off, so it is changed with the Edit tool, where the change can be seen";
/** The settings files in a text the parser can't follow. */
const SETTINGS_PATH = String.raw`\.claude\/settings(?:\.local)?\.json|\.estack-hq\/(?:settings\.json|rules\.md)`;
const SETTINGS_TEXT = new RegExp(SETTINGS_PATH);
/** A `>` in the folded text that goes into such a file, or into a variable or awk's FILENAME, which can hold its name. Not `2>/dev/null`, `=>` or a comparison. */
const INTO_SETTINGS = new RegExp(String.raw`(?<!=)>[>|]?\s*["']?(?:\$\{?\w+\}?(?:\/(?:settings(?:\.local)?\.json|rules\.md)|(?=["'\s;|&)]|$))|filename\b|argv\b|[^\s"'|;&<>()]*(?:${SETTINGS_PATH}))`);
/** Any other sign that the text writes, in its own letters: `-I` is no `-i`, and "Write" is the name of a tool. */
const WRITES_TEXT = /["']\+?>>?["':]|["']\+<|\bwrite|createWriteStream|\bappendFile|\btruncate|\bopen\s*\([^)]*,\s*["'][wax]|\bdump\b|\b(?:rename|copy|move|unlink|remove|replace|rm|mv|cp|tee|sponge)\b|\b(?:sed|perl|ruby|yq)\b[^;|&\n]{0,200}\s-[a-zA-Z]*i\b|--in-?place|--write\b/;
/**
 * The built-in denials as text patterns, matched (case-insensitive) only against the text of a command the parser can't
 * follow (readCommand): there a mention is enough, as before spec 17.7. Every command it can follow meets the word
 * rules (builtinWordDeny) instead.
 */
export const HARDCODED_DENY: ReadonlyArray<{ action: string; pattern: string }> = [
  { action: "engine_state", pattern: "*.estack/state.db*" },
  { action: "engine_state", pattern: "*sqlite3*state.db*" },
  { action: "engine_state", pattern: "*.estack/policy.yaml*" },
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

/** HARDCODED_DENY and the `git commit -n` text, on a text and its normalised form; either matching counts. */
const HARDCODED_TESTS = HARDCODED_DENY.map((h) => ({ ...h, test: commandGlob(`*${h.pattern}`, true) }));
function builtinTextDeny(text: string): Deny | null {
  const forms = [text, normaliseCommand(text)];
  for (const h of HARDCODED_TESTS) {
    if (forms.some((c) => h.test(c))) return { kind: "deny", action: h.action, pattern: h.pattern, hardcoded: true };
  }
  if (forms.some((c) => { const f = folded(c); return SETTINGS_TEXT.test(f) && (INTO_SETTINGS.test(f) || WRITES_TEXT.test(c)); })) return hard("claude_settings", ".claude/settings*.json", SETTINGS_WHY);
  if (forms.some((c) => COMMIT_NO_VERIFY.test(c))) {
    return { kind: "deny", action: "disable_hooks", pattern: "git commit -n", hardcoded: true };
  }
  return null;
}

/** The folder a command read without one (builtinDeny, classifyCommand) is taken to run in. */
const NO_FOLDER = "/";

/** builtinDenyParsed of a command, read as run in no particular folder. */
export function builtinDeny(command: string): Deny | null {
  return builtinDenyParsed(parseCommand(NO_FOLDER, command), command);
}

/** classifyParsed of a command, read as run in no particular folder. */
export function classifyCommand(command: string, policy: Policy): CommandVerdict {
  return classifyParsed(parseCommand(NO_FOLDER, command), command, policy);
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
 * `runner` is set when something in the part may run text as code (runnerOf): that word. `remote` is set by readCommand
 * on the parts of a command `ssh` sends: they run on another machine.
 */
export interface Segment { words: string[]; dir: string; git: string; cd: boolean; unfollowed: string | null; runner?: string; remote?: boolean }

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
    // A redirect ends the word before it, as in `./deploy.sh>log`; only a file descriptor or `&` belongs to it (`2>`, `&>`).
    if (w !== null && (ch === "<" || ch === ">" || (ch === "&" && part[i + 1] === ">")) && !/^(?:\d+|&)?[<>]*$/.test(w)) {
      out.push(w);
      w = null;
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
 * What an interpreter's arguments make it run: a string or its input (`code`), or else the script they name. Its options are
 * read up to the first positional (the script, whose arguments are its own): a flag that runs code (`-c`, `-e`, `-pe`,
 * `--eval`, per INTERPRETERS) or `-`; then `eval` (deno, bun) or the script `/dev/stdin`. With no script, it runs its input
 * when that is a pipe (`piped`), a here-document or `<`, or when it is given nothing at all.
 */
function interpreterRuns(spec: Interpreter, args: string[], piped: boolean): { code: boolean; script: string | null } {
  let input = piped;
  for (let k = 0; k < args.length; k++) {
    const w = args[k];
    const redirect = /^\d*([<>])/.exec(w);
    if (redirect !== null) {
      input ||= redirect[1] === "<";
      if (/^\d*[<>]+$/.test(w)) k++;   // a bare operator takes the next word
      continue;
    }
    if (w === "-" || LONG_RUNS.test(w)) return { code: true, script: null };
    if (w.startsWith("--")) {
      if (LONG_VALUES.has(w)) k++;
      continue;
    }
    if (w.startsWith("-")) {
      for (let j = 1; j < w.length; j++) {
        const f = w[j];
        if (spec.runs.includes(f)) return { code: true, script: null };
        if (spec.values.includes(f)) {
          if (j === w.length - 1) k++;   // the value is the next word
          if (spec.ends?.includes(f)) return { code: false, script: null };
          break;
        }
        if (spec.joined?.includes(f)) break;
        if (spec.digits?.includes(f)) while (/\d/.test(w[j + 1] ?? "")) j++;
      }
      continue;
    }
    if (spec.skip?.includes(w)) continue;
    return { code: ["eval", "/dev/stdin", "/dev/fd/0"].includes(w), script: w };
  }
  return { code: input || args.length === 0, script: null };
}

/** The interpreter a word names, or undefined. */
const interpreterOf = (word: string | undefined): Interpreter | undefined => INTERPRETERS.find((i) => i.name.test(basename(word ?? "")));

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
  const spec = interpreterOf(w);
  if (basename(w) === "ssh") {
    // Whatever it runs remotely, its input is code it may run: a pipe, `<` or a here-document.
    return piped || sshCall(words, run).input ? w : undefined;
  }
  return /^[$`]/.test(w) || (spec !== undefined && interpreterRuns(spec, words.slice(run + 1), piped).code) ? w : undefined;
}

/**
 * An `ssh` part from its program at `run`: its options (with their values), the remote command it sends (redirections
 * taken out), and whether its input is redirected (`<`, a here-document, not a here-string). `here` is the closing word
 * of its here-document, if it has one.
 */
function sshCall(words: string[], run: number): { options: string[]; command: string[]; input: boolean; here?: string } {
  let k = run + 1;
  for (; k < words.length && words[k].startsWith("-"); k++) if (words[k].length === 2 && SSH_VALUES.includes(words[k][1])) k++;
  const command: string[] = [];
  let input = false;
  let here: string | undefined;
  for (let i = k + 1; i < words.length; i++) {
    const w = words[i];
    const doc = /^\d*<<-?(?!<)(.*)$/.exec(w);
    const redirect = /^\d*(?:<|>>?|>\||&>>?)(.*)$/.exec(w);
    if (doc !== null) {
      input = true;
      here ??= doc[1] || words[i + 1];
      if (doc[1] === "") i++;
    } else if (redirect !== null) {
      input ||= w.replace(/^\d*/, "").startsWith("<") && !w.includes("<<<");
      if (redirect[1] === "") i++;
    } else command.push(w);
  }
  return { options: words.slice(run + 1, k), command, input, ...(here === undefined ? {} : { here }) };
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
    segments.push({ words, dir, git, cd: false, unfollowed: opaque, ...(runs === undefined ? {} : { runner: runs }) });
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

// ---- The scripts a check starts.

/** Where installed tools lie, and where a build writes: what is there changes with an update or with the work, and nobody wrote it. No build writes a shell script. */
const INSTALLED = /(?:^|\/)(?:node_modules|site-packages|vendor|\.?venv)\//, BUILT = /(?:^|\/)(?:dist|build|out|target)\/(?!.*\.(?:ba|z)?sh$)/;
/** Settings that a command reads in (`source .env`). A worktree can have its own. */
const SETTINGS_FILE = /(?:^|\/)\.env(?:\.[^/]*)?$/;
/** The endings of a script. A program elsewhere on the disk without one is an installed tool. */
const SCRIPT_END = /\.(?:sh|bash|zsh|py|rb|pl|php|[cm]?[jt]s)$/;

/** The script a part starts, as the part names it, or null. `words` begin with its program, and `cwd` is where the command runs. */
function startedBy(words: string[], cwd: string): string | null {
  const [program = "", ...args] = words, name = basename(program);
  const input = args.findIndex((w) => /^0?<(?!<)/.test(w)), read = input < 0 ? null : args[input].replace(/^0?</, "") || (args[input + 1] ?? null);
  if (name === "source" || program === ".") return args[0] ?? null;
  if (SHELL.test(program)) {
    for (let k = 0; k < args.length; k++) {
      const w = args[k], option = shellOption(program, w);
      if (/^\d*[<>]/.test(w)) { if (/^\d*[<>]+$/.test(w)) k++; }
      else if (option.string) return null;   // its parts are read by themselves
      else if (option.value) k++;
      else if (!/^[-+]/.test(w)) return w;
    }
    return read;
  }
  const spec = interpreterOf(program) ?? (/^(?:tsx|ts-node)$/.test(name) ? interpreterOf("node") : undefined);
  if (spec !== undefined) {
    if (args.includes("--test")) return null;   // what follows are tests
    const { code, script } = interpreterRuns(spec, args, false);
    // `bun run check` names a script of the package, `node test` a folder.
    return script !== null && !code ? (/[./]/.test(script) ? script : null) : read;
  }
  return program.includes("/") && (!isAbsolute(program) || program.startsWith(`${cwd}/`) || SCRIPT_END.test(program)) ? program : null;
}

/** Two substitutions whose answer is known: the folder a part runs in, and the top of the checkout, where the command begins. */
const HERE = /\$\(\s*pwd\s*\)|`\s*pwd\s*`/g, TOP = /\$\(\s*git rev-parse --show-toplevel\s*\)|`\s*git rev-parse --show-toplevel\s*`/g;

/**
 * The scripts a command starts by itself, in their order and each once, as a path from `cwd`, the top of a checkout (one outside
 * of it as it stands): what a shell or an interpreter is given or reads, what `source` reads, and a program named by its path.
 * Not what a script starts in turn, nor what is behind `npm test`, a module or a test runner, an installed tool, what a build
 * writes, settings that are read in, what sets the shell up from outside the checkout, or anything on another machine. A name
 * with another variable or substitution in it stands as it is, and nobody can read it.
 */
export function startedScripts(cwd: string, command: string): string[] {
  const out = new Set<string>();
  for (const s of readCommand(parseCommand(cwd, command.replace(HERE, () => "${PWD}").replace(TOP, () => cwd))).segments) {
    const words = launched(s.words) ?? s.words.slice(programOf(s.words)), file = s.cd || s.remote ? null : startedBy(words, cwd);
    if (file === null) continue;
    // One in the checkout goes by its name from there, however the command spells it: each task has a folder of its own.
    const from = relative(cwd, resolve(s.dir, file)), outside = from.startsWith("../"), path = isAbsolute(file) && outside ? file : from;
    if (INSTALLED.test(path) || SETTINGS_FILE.test(path) || (!isAbsolute(path) && BUILT.test(path))) continue;
    // What is read in from elsewhere sets the shell up, as `source ~/.nvm/nvm.sh` does: it changes with an update.
    if (/^(?:source|\.)$/.test(words[0]) && (outside || /^[$`]/.test(file))) continue;
    out.add(path);
  }
  return [...out];
}

// ---- The command gate reads each command's own words, not its text (spec 17.7).

/** Where the program a part runs is: past shell keywords, assignments, `builtin`, `command` and wrappers (WRAPPERS). */
export function programOf(words: string[]): number {
  return runAt(words, programAt(words));
}

/** The git a part runs: its global options (with their values), its subcommand and the words after that. */
export interface GitCall { globals: string[]; sub: string | undefined; args: string[] }

/** The git a part runs as its program (past wrappers), or null. */
export function gitCall(words: string[]): GitCall | null {
  const g = programOf(words);
  if (!/(^|\/)git$/i.test(words[g] ?? "")) return null;
  let i = g + 1;
  for (; i < words.length && words[i].startsWith("-"); i++) if (GIT_VALUE_OPTS.has(words[i])) i++;
  return { globals: words.slice(g + 1, i), sub: words[i], args: words.slice(i + 1) };
}

/** How deep a string run by a string is read as a command; past it, the string is matched as text. */
const MAX_DEPTH = 4;
/** ssh options that take the next word as their value. */
const SSH_VALUES = "BbcDEeFIiJLlmOoPpQRSWw";
/** Shell options that take the next word as their value. */
const SHELL_VALUES = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
/** bash's long options that look like short ones when they have one dash, as bash takes them too. */
const BASH_LONG = /^-(?=(?:login|posix|noprofile|noediting|verbose|norc|restricted|protected|rcfile|init-file)$)/;
/** What an option tells a shell: the command comes as a string (`-c`), and the next word is its value (`-o`, also as one among others: `-euo pipefail`). */
function shellOption(program: string, word: string): { string: boolean; value: boolean } {
  const bash = /(^|\/)(?:ba|da)?sh$/.test(program), w = bash ? word.replace(BASH_LONG, "--") : word;
  // zsh and ksh take the name from the same word when it goes on: `-euopipefail`.
  return { string: /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w), value: SHELL_VALUES.has(w) || (bash ? /^[-+][a-zA-Z]*[oO][a-zA-Z]*$/ : /^[-+][a-zA-Z]*[oO]$/).test(w) };
}

/**
 * The string a part runs as a command, if the parser can read it: what `eval` runs, a shell's `-c` string or here-string
 * (`<<<`), and the command `ssh <host>` sends. "followed" is a shell or ssh fed a here-document, whose body parseCommand
 * already read as commands (readCommand flags an ssh one's `remote`). "unfollowed" is any other runner (runnerOf): a shell given a script, a pipe or a file, an
 * interpreter, `source`, a program a variable names. null: the part runs no string.
 */
function runString(s: Segment): { string: string; remote?: boolean } | "followed" | "unfollowed" | null {
  const { words } = s;
  const at = programAt(words);
  const run = runAt(words, at);
  const program = words[run] ?? "";
  if (basename(program) === "ssh") {
    const ssh = sshCall(words, run);
    if (ssh.command.length > 0) return { string: ssh.command.join(" "), remote: true };
    if (ssh.here !== undefined) return "followed";
  }
  if (s.runner === undefined) return null;
  const e = words.slice(at, run).indexOf("eval");
  if (e >= 0) return { string: words.slice(at + e + 1).join(" ") };
  if (!SHELL.test(program) && !/^\$\{?SHELL\}?$/.test(program)) return "unfollowed";
  let c = false;
  for (let k = run + 1; k < words.length; k++) {
    const w = words[k];
    if (w.startsWith("<<<")) return { string: w.length > 3 ? w.slice(3) : words[k + 1] ?? "" };
    if (/^\d*<</.test(w)) return "followed";
    if (!/^[-+]/.test(w)) return c ? { string: w } : "unfollowed";
    const option = shellOption(program, w);
    c ||= option.string;
    if (option.value) k++;
  }
  return "unfollowed";
}

/** Programs known to treat their arguments as data: readers, echo and printf, and searches (ruling R8). */
const DATA_PROGRAMS = new Set(["cat", "ls", "head", "tail", "less", "more", "stat", "file", "wc", "test", "[", "[[", "echo", "printf",
  "grep", "egrep", "fgrep", "rg", "ag", "ack", "chmod", "chown", "touch", "mkdir", "cp", "mv", "ln", "rm", "diff"]);
/** Test runners and linters: the files they are given are read or tested, never run as a command of their own. */
const CHECKERS = new Set(["vitest", "jest", "mocha", "ava", "playwright", "cypress", "pytest", "eslint", "prettier", "biome", "tsc", "shellcheck"]);
/** A sed script that does more than print: an `e` command or flag runs what it is given, a `w` one writes a file. */
const SED_ACTS = /(?:^|[\d$,;{}/|#!:@%\s])[gpiImM\d]*[ewW][gpiImM\d]*(?:[\s;}]|$)/;
/** git subcommands that run no command given to them (rebase only without -x or --exec). */
const GIT_DATA = new Set(["add", "am", "apply", "archive", "blame", "branch", "cat-file", "check-attr", "check-ignore", "checkout", "cherry",
  "cherry-pick", "clean", "clone", "commit", "config", "count-objects", "describe", "diff", "fetch", "for-each-ref", "format-patch", "fsck", "gc",
  "grep", "help", "init", "log", "ls-files", "ls-remote", "ls-tree", "merge", "merge-base", "mv", "name-rev", "notes", "pull", "push", "range-diff",
  "rebase", "reflog", "remote", "reset", "restore", "rev-list", "rev-parse", "revert", "rm", "shortlog", "show", "show-ref", "stash", "status",
  "switch", "symbolic-ref", "tag", "var", "version", "worktree"]);

/**
 * Whether a part's arguments are data (ruling R8): its program is in DATA_PROGRAMS, a checker (CHECKERS, also run by a
 * launcher or a package manager) or a sed that only prints, or it is git with a GIT_DATA subcommand (or none) and no
 * `-c`/`--config-env` (a config value can name a command), and not `rebase -x|--exec`.
 */
function dataPart(words: string[], run: number): boolean {
  const program = basename(words[run] ?? "");
  if (DATA_PROGRAMS.has(program) || CHECKERS.has(program)) return true;
  if (program === "sed" || program === "gsed") return !words.slice(run + 1).some((w) => SED_ACTS.test(w));
  if (CHECKERS.has(basename((SCRIPT_RUNNERS.has(program) ? words[run + 1] : undefined) ?? launched(words)?.[0] ?? ""))) return true;
  const git = gitCall(words);
  if (git === null || git.globals.some((w) => w === "-c" || w.startsWith("--config-env"))) return false;
  return git.sub === undefined || GIT_DATA.has(git.sub);
}

/** The gh commands that post text, whose title and body are data (ruling R13). */
const GH_POSTS = new Set(["pr create", "pr comment", "issue create", "issue comment"]);
/** Their options whose value is the text posted (or the file it is read from). */
const GH_TEXT = new Set(["--title", "--body", "--body-file", "-t", "-b", "-F"]);

/**
 * A part's words after its program, as readCommand matches them as text: all of them, but for gh posting a PR, issue or
 * comment, without the values of its title and body options (GH_TEXT, as the next word, `--opt=value` or `-bvalue`).
 */
function argsAsText(words: string[], run: number): string[] {
  const args = words.slice(run + 1);
  if (basename(words[run] ?? "") !== "gh" || !GH_POSTS.has(`${args[0]} ${args[1]}`)) return args;
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    const long = /^(--[a-z-]+)=/.exec(w)?.[1];
    if (GH_TEXT.has(w)) {
      out.push(w);
      i++;
    } else if (long !== undefined && GH_TEXT.has(long)) out.push(long);
    else if (/^-[tbF]./.test(w)) out.push(w.slice(0, 2));
    else out.push(w);
  }
  return out;
}

/**
 * Whether an option of a part gives a command to run or assigns a variable, so its arguments are not data (ruling R11):
 * git rebase -x/--exec (stuck, bundled or abbreviated), --upload-pack, --receive-pack and --exec of the commands that
 * talk to a remote (and clone's -u), git grep -O/--open-files-in-pager, git config setting alias.*, core.pager,
 * core.sshCommand or core.hooksPath, ssh's ProxyCommand or LocalCommand, and printf -v.
 */
function optionRuns(words: string[], run: number): boolean {
  const program = basename(words[run] ?? "");
  if (program === "printf") return /^-v/.test(words[run + 1] ?? "");
  if (program === "ssh") return sshCall(words, run).options.some((w) => /proxycommand|localcommand/i.test(w));
  const git = gitCall(words);
  const args = git?.args ?? [];
  switch (git?.sub) {
    case "rebase": return args.some((w) => /^-[a-wyzA-Z]*x/.test(w) || /^--ex/.test(w));
    case "fetch": case "pull": case "clone": case "ls-remote": case "push": case "archive": case "submodule":
      return args.some((w) => /^--(?:up|rec|exe)/.test(w)) || (git.sub === "clone" && args.some((w) => /^-[a-zA-Z]*u/.test(w)));
    case "grep": return args.some((w) => /^-[a-zA-Z]*O/.test(w) || /^--op/.test(w));
    case "config": return configWrites(args) && args.some((w) => /^(?:alias\..+|core\.pager|core\.sshcommand|core\.hookspath)$/i.test(w));
    default: return false;
  }
}

/** Programs whose output a substitution may use as data: they only read (ruling R11). */
const SUB_READERS = new Set([...DATA_PROGRAMS, "date", "pwd", "basename", "dirname", "realpath", "whoami", "hostname", "uname", "tr", "cut", "sort", "uniq"]);
/** git subcommands that only read, for a substitution; branch, config and remote only in their reading forms. */
const GIT_SUB_READS = new Set(["rev-parse", "log", "show", "describe", "status", "diff", "symbolic-ref", "rev-list", "ls-files", "merge-base",
  "cat-file", "show-ref", "for-each-ref", "name-rev"]);

/** Whether a part only reads: a SUB_READERS program or a reading git form, with no assignment, write redirect or runner. */
function readsOnly(s: Segment): boolean {
  const { words } = s;
  const run = programOf(words);
  if (s.cd) return true;
  if (run > 0 || s.runner !== undefined || words.some((w) => WRITE_REDIRECT.test(w)) || optionRuns(words, run)) return false;
  if (SUB_READERS.has(basename(words[run] ?? ""))) return true;
  const git = gitCall(words);
  if (git === null || git.globals.some((w) => w === "-c" || w.startsWith("--config-env"))) return false;
  const a = git.args;
  if (git.sub === "branch") return a.every((w) => ["--show-current", "--list", "-a", "-r", "-v", "-vv"].includes(w));
  if (git.sub === "config") return a.some((w) => CONFIG_READS.has(w));
  if (git.sub === "remote") return a[0] === "get-url";
  return GIT_SUB_READS.has(git.sub ?? "");
}

/** The index of the `)` that closes the `$(` whose command starts at `from`, past quotes and nested parentheses; -1 when none does. */
function closeParen(text: string, from: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null;
    } else if (c === "\\") i++;
    else if (text.startsWith("$(", i)) {
      const end = closeParen(text, i + 2);
      if (end < 0) return -1;
      i = end;
    } else if (quote === '"') {
      if (c === '"') quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/**
 * The command of each top-level `$(...)` in a text (not `$((`, arithmetic), or null when the text holds a backtick or a
 * process substitution, or a `$(` that doesn't close.
 */
function substitutions(text: string): string[] | null {
  const out: string[] = [];
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (c === "\\") { i++; continue; }
    if (c === "`" || (quote === null && (text.startsWith("<(", i) || text.startsWith(">(", i)))) return null;
    if (text.startsWith("$((", i)) {
      const end = closeParen(text, i + 2);
      if (end < 0) return null;
      i = end;
    } else if (text.startsWith("$(", i)) {
      const end = closeParen(text, i + 2);
      if (end < 0) return null;
      out.push(text.slice(i + 2, end));
      i = end;
    } else if (c === '"') quote = quote === null ? '"' : null;
    else if (c === "'" && quote === null) quote = "'";
  }
  return out;
}

/**
 * Whether every command substitution in a parsed text only reads (readsOnly, and nothing in it matched as text), so its
 * output is data and the parser has followed it (ruling R11): `$(cat <<'EOF' ... EOF)` and `$(git branch --show-current)`.
 */
function substitutionsRead(parsed: ParsedCommand, depth: number): boolean {
  const subs = depth < MAX_DEPTH ? substitutions(parsed.text) : null;
  if (subs === null) return false;
  const dir = parsed.segments[0]?.dir ?? NO_FOLDER;
  return subs.every((c) => {
    const inner = readCommand(parseCommand(dir, c), depth + 1);
    return inner.texts.length === 0 && inner.segments.every(readsOnly);
  });
}

/**
 * A command as the gate reads it. `segments` are its parts, then the parts of each string a part runs (runString), read
 * as a command run in that part's folder, to MAX_DEPTH; those `ssh` sends are flagged `remote`. `texts` are matched as
 * text, as before spec 17.7, so what the gate can't read fails closed (ruling R8): each part's words other than its
 * program (only those before it when its arguments are data, dataPart, or a string it runs is read); the text of a
 * command (or string) with an unterminated quote, a command or process substitution, or a runner whose string it can't
 * read; and a string past MAX_DEPTH. `dry` holds those texts that only a launcher's read-only form gave (`npx wrangler
 * deploy --dry-run`).
 */
export interface Reading { segments: Segment[]; texts: string[]; dry?: Set<string> }

export function readCommand(parsed: ParsedCommand, depth = 0, into: Reading = { segments: [], texts: [] }, remote = false): Reading {
  let unfollowed = parsed.opaque === "an unterminated quote" || (shellText(parsed.text).substitution && !substitutionsRead(parsed, depth));
  let here: string | undefined;   // the closing word of a here-document ssh sends: the lines before it run remotely
  for (const s of parsed.segments) {
    if (here !== undefined && s.words.join(" ") === here) here = undefined;
    const away = remote || here !== undefined;
    into.segments.push(away ? { ...s, remote: true } : s);
    if (s.cd) continue;
    const r = runString(s);
    const run = programOf(s.words);
    if (basename(s.words[run] ?? "") === "ssh") {
      // A here-document's body was read as remote commands; a piped or `<` input the gate can't see is matched as text.
      const ssh = sshCall(s.words, run);
      here ??= ssh.here;
      if (s.runner !== undefined && ssh.here === undefined) unfollowed = true;
    }
    const data = !optionRuns(s.words, run) && (r === "followed" || (r !== null && r !== "unfollowed") || dataPart(s.words, run));
    const text = [...s.words.slice(0, run), ...(data ? [] : argsAsText(s.words, run))].join(" ");
    if (text !== "") {
      const launch = launched(s.words);
      if (launch !== null && readOnly(launch) && !into.texts.includes(text)) for (const t of textForms([text])) (into.dry ??= new Set()).add(t);
      else into.dry?.delete(text);
      into.texts.push(text);
    }
    if (r === "unfollowed") unfollowed = true;
    else if (r !== null && r !== "followed") {
      if (depth >= MAX_DEPTH) into.texts.push(r.string);
      else readCommand(parseCommand(s.dir, r.string), depth + 1, into, away || r.remote === true);
    }
  }
  if (unfollowed) into.texts.push(parsed.text);
  return into;
}

/** Launchers that run the program after their options: one word, two words, and their options that take a value. */
const LAUNCHERS = new Set(["npx", "bunx", "pnpx"]);
const LAUNCH_SUBS = new Map([["npm", ["exec"]], ["pnpm", ["exec", "dlx"]], ["yarn", ["exec", "dlx"]], ["bundle", ["exec"]], ["poetry", ["run"]], ["uv", ["run"]], ["pipenv", ["run"]]]);
const LAUNCHER_VALUES = new Set(["-p", "--package", "-c", "--call"]);

/** The words from the program a launcher such as `npx` or `pnpm exec` runs, past the launcher's options; null when the part has none. */
function launched(words: string[]): string[] | null {
  const run = programOf(words);
  const program = basename(words[run] ?? "");
  let k = LAUNCHERS.has(program) ? run + 1 : LAUNCH_SUBS.get(program)?.includes(words[run + 1]) ? run + 2 : -1;
  if (k < 0) return null;
  for (; k < words.length && words[k].startsWith("-"); k++) if (LAUNCHER_VALUES.has(words[k])) k++;
  // `wrangler@latest` is wrangler.
  return words.slice(k).map((w, i) => (i === 0 ? w.replace(/^(@?[^@]+)@[^@/]*$/, "$1") : w));
}

/** Options that take the next word as their value in every tool that has them in front of its subcommand. */
const WITH_VALUE = new Set(["-C", "--cwd", "--prefix", "--dir", "--directory", "--chdir", "--filter", "--project", "--profile", "--region", "--context", "--namespace", "--config"]);

/**
 * A form without the options between its program and what it is told to do: `aws --profile prod ecs update-service` as
 * `aws ecs update-service`. Whether an option takes the next word as its value is known for a few (WITH_VALUE); any other
 * is read both ways. An option past the third plain word belongs to the command itself and stays, as do git's (gitCall
 * drops its global ones).
 */
function withoutOptions(form: string[]): string[][] {
  if (form.length === 0 || basename(form[0]) === "git") return [];
  const out: string[][] = [];
  const walk = (i: number, kept: string[], dropped: number) => {
    let n = i;
    const words = [...kept];
    while (n < form.length && words.length < 4 && !form[n].startsWith("-")) words.push(form[n++]);
    if (dropped > 0) out.push([...words, ...form.slice(n)]);
    if (n >= form.length || words.length >= 4 || dropped >= 4) return;
    const value = !form[n].includes("=") && n + 1 < form.length && !form[n + 1].startsWith("-");
    if (!value || !WITH_VALUE.has(form[n])) walk(n + 1, words, dropped + 1);
    if (value) walk(n + 2, words, dropped + 1);
  };
  walk(1, [form[0]], 0);
  return out;
}

/** The same command as a policy would write it: `yarn run deploy` as `yarn deploy`, `npm run-script x` as `npm run x`, `gcloud beta run` as `gcloud run`, a sourced script as one bash runs. */
function plainForm(form: string[]): string[] | null {
  const [program = "", first = "", ...rest] = form, name = basename(program);
  if (name === "source" || program === ".") return first === "" ? null : ["bash", first, ...rest];
  if (name === "gcloud" && (first === "alpha" || first === "beta")) return [program, ...rest];
  if (name === "npm" && first === "run-script") return [program, "run", ...rest];
  if (name === "bun" && first !== "" && !first.startsWith("-") && !BUN_OWN.has(first)) return [program, "run", first, ...rest];
  if (name !== "yarn") return null;
  const inner = first === "workspace" ? rest.slice(1) : [first, ...rest], script = inner[0] === "run" || inner[0] === "run-script" ? inner.slice(1) : inner;
  return script.length > 0 && script.length < form.length - 1 ? [program, ...script] : null;
}
/** bun's own commands. Any other word after `bun` is a script or a file it runs. */
const BUN_OWN = new Set(["run", "test", "install", "i", "add", "remove", "update", "link", "unlink", "pm", "build", "init", "create", "upgrade", "x", "repl", "outdated", "publish", "patch", "exec", "audit", "info", "why"]);

/**
 * The forms of a part a pattern is matched against, as words: first from its program on (past keywords, assignments and
 * wrappers, with git's global options dropped), then its words as written, then from the program a launcher runs
 * (launched), if any.
 */
function commandForms(words: string[]): string[][] {
  const run = programOf(words);
  const git = gitCall(words);
  const own = git === null ? words.slice(run) : [words[run], ...(git.sub === undefined ? [] : [git.sub]), ...git.args];
  const launch = launched(words);
  return launch === null ? [own, words] : [own, words, launch];
}

/** A form as text, and again with its program named by its file name (`bin/rails` as `rails`), also as one in this folder (`./rails`). */
const formTexts = (form: string[]): string[] =>
  form.length > 0 && form[0].includes("/") ? [form[0], basename(form[0]), `./${basename(form[0])}`].map((p) => [p, ...form.slice(1)].join(" ")) : [form.join(" ")];

/** The actions whose patterns have read-only forms (spec 17.7, ruling R9). */
const READ_ONLY_ACTIONS = new Set(["deploy", "publish", "db_migration"]);
/**
 * psql's and mysql's options: the short ones that take a value (the rest of the word, else the next word), the one whose
 * value is SQL and the one that runs a file, the long names of those two (git-style prefixes of three letters or more
 * count), and the SQL that only reads.
 */
const SQL_OPTS: Record<string, { values: string; sql: string; file?: string; longSql: string; longFile?: string; reads: (q: string) => boolean }> = {
  psql: {
    values: "cdfhpUvoLPFRT", sql: "c", file: "f", longSql: "command", longFile: "file",
    reads: (q) => /^\\(?:d[a-zA-Z+]*|l\+?)(?:\s+[^\;]*)?$/.test(q) || (/^(?:select|show)\b/i.test(q) && !q.includes("\\") && !/;\s*\S/.test(q)),
  },
  mysql: {
    values: "eDhPuSo", sql: "e", longSql: "execute",
    reads: (q) => /^(?:select|show|describe|desc)\b/i.test(q) && !q.includes("\\") && !/;\s*\S/.test(q),
  },
};
/** Words that launch a package script, not a task of their own. */
const SCRIPT_VERBS = new Set(["run", "run-script", "exec"]);
/** Package managers that run a script whatever flags follow it, so a flag never makes it read-only (ruling R11). */
const SCRIPT_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);

/**
 * Whether a form is a read-only one of what a deploy or migration pattern names (spec 17.7, rulings R9 and R11). An
 * option counts only where it can't be the value of the option before it (that word is no option, or is `--`), and
 * never for a package manager (SCRIPT_RUNNERS) unless it publishes: `--help`, `--dry-run` (not one switched off, as by
 * `--dry-run=none`, `--dry-run false` or `--no-dry-run`), alembic's `--sql`, ansible-playbook's `--check`. The task
 * words (past `run`) are all `...:status`, or the first is a migration maker (`migrate:make` and the like) whose name
 * follows. `kubectl rollout status|history`. psql given only select, show, `\d...` or `\l` (never a file), mysql given
 * only select, show or describe.
 */
function readOnly(form: string[]): boolean {
  const program = basename(form[0] ?? "");
  const args = form.slice(1);
  const flag = (test: (w: string, next: string) => boolean) => args.some((w, i) => test(w, args[i + 1] ?? "") && (i === 0 || !args[i - 1].startsWith("-") || args[i - 1] === "--"));
  const off = /^(?:false|no|none|off|0|)$/i;
  const dry = (w: string, next: string) => (w === "--dry-run" ? next === "" || !off.test(next) : w.startsWith("--dry-run=") && !off.test(w.slice(10))) && !args.includes("--no-dry-run");
  const publishes = [form, ...withoutOptions(form)].some((f) => f[1] === "publish" || (program === "yarn" && f[1] === "npm" && f[2] === "publish"));   // no script of the package
  if ((!SCRIPT_RUNNERS.has(program) || publishes) && flag((w, next) => w === "--help" || dry(w, next))) return true;
  if (program === "alembic" && flag((w) => w === "--sql")) return true;
  if (program === "ansible-playbook" && flag((w) => ["--check", "-C", "--syntax-check", "--list-tasks", "--list-hosts"].includes(w))) return true;
  const rollout = args.indexOf("rollout");
  if (program === "kubectl" && rollout >= 0 && ["status", "history"].includes(args[rollout + 1])) return true;
  const tasks = args.filter((w) => !w.startsWith("-"));
  if (SCRIPT_VERBS.has(tasks[0])) tasks.shift();
  if (/(^|:)migrat[a-z]*:(make|create|generate|new)$/.test(tasks[0] ?? "")) return true;
  if (tasks.length > 0 && tasks.every((w) => /:status$/.test(w))) return true;
  const sql = SQL_OPTS[program];
  if (sql === undefined) return false;
  const runs: string[] = [];
  const names = (long: string | undefined, n: string) => long !== undefined && n.length >= 3 && long.startsWith(n);
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w.startsWith("--")) {
      const eq = w.indexOf("=");
      const n = w.slice(2, eq < 0 ? undefined : eq);
      if (names(sql.longFile, n)) return false;
      if (names(sql.longSql, n)) runs.push(eq < 0 ? args[++i] ?? "" : w.slice(eq + 1));
    } else if (/^-[^-]/.test(w)) {
      for (let j = 1; j < w.length; j++) {
        if (w[j] === sql.file) return false;
        if (sql.values.includes(w[j])) {
          const value = j < w.length - 1 ? w.slice(j + 1) : args[++i] ?? "";
          if (w[j] === sql.sql) runs.push(value);
          break;
        }
      }
    }
  }
  return runs.length > 0 && runs.every((q) => sql.reads(q.trim()));
}

/**
 * Each part of a reading that isn't a cd, as the texts patterns are matched against and whether it is read-only (its own
 * form, or the program its launcher runs). `acting` leaves out the forms that are read-only once their options are gone:
 * `npm --prefix api run migrate:status`.
 */
function partsOf(r: Reading): { texts: string[]; acting: string[]; script: string[]; readOnly: boolean }[] {
  return r.segments.filter((s) => !s.cd).map((s) => {
    const forms = commandForms(s.words);
    const written = [...forms, ...withoutOptions(forms[0]), ...(forms[2] === undefined ? [] : withoutOptions(forms[2]))];
    const all = [...written, ...written.map(plainForm).filter((f) => f !== null)];
    return {
      texts: [...new Set(all.flatMap(formTexts))], acting: [...new Set(all.filter((f) => !readOnly(f)).flatMap(formTexts))], script: formTexts(forms[0].slice(0, 1)),
      readOnly: readOnly(forms[0]) || (forms[2] !== undefined && readOnly(forms[2])),
    };
  });
}

/** Each text and its normalised form (normaliseCommand), once. */
const textForms = (texts: string[]): string[] => [...new Set(texts.flatMap((t) => [t, normaliseCommand(t)]))];

/**
 * Whether a pattern (case-sensitive) names a part of the command: its words from the program on, or as written, match the
 * pattern whole, so `git push*` names `git -C x push` but not `git stash push` or `grep "git push"`; or one of the texts
 * (Reading.texts, through textForms) holds it anywhere, as before spec 17.7. A pattern for a script (`./...`) must find
 * its script in the program, not only among its arguments. With `readOnlyPasses`, a read-only part (readOnly) is not named,
 * nor is what its launcher was given (Reading.dry).
 */
function named(parts: ReturnType<typeof partsOf>, r: Reading, texts: string[], pattern: string, readOnlyPasses: boolean): boolean {
  const whole = commandGlob(pattern);
  const script = pattern.startsWith("./") ? commandGlob(pattern.split(" ")[0]) : null;
  if (parts.some((p) => !(readOnlyPasses && p.readOnly) && (script === null || p.script.some(script)) && (readOnlyPasses ? p.acting : p.texts).some(whole))) return true;
  const anywhere = commandGlob(`*${pattern}`);
  return texts.some((t) => anywhere(t) && !(readOnlyPasses && r.dry?.has(t)));
}

/** Whether any of the patterns names a part of the command (see named; read-only forms count). */
export function readingMatches(r: Reading, patterns: readonly string[]): boolean {
  const parts = partsOf(r);
  const texts = textForms(r.texts);
  return patterns.some((p) => named(parts, r, texts, p, false));
}

/**
 * The built-in denials (builtinDenyParsed), then policy deny, then policy ask, then auto_when_verified, each pattern
 * matched to the command's parts by their words, and to what the gate reads as text (named). A read-only form of a
 * deploy or db_migration command neither asks nor counts as a verified action (READ_ONLY_ACTIONS). An ask wins over a
 * verified action, so a command that also does something the owner must approve is asked. `raw` is the command as given;
 * the text the gate matches is what the parser read (parsed.text), where a here-document body that is data is removed.
 */
export function classifyParsed(parsed: ParsedCommand, raw: string, policy: Policy): CommandVerdict {
  const r = readCommand(parsed);
  const builtin = builtinFrom(r);
  if (builtin) return builtin;
  const parts = partsOf(r);
  const texts = textForms(r.texts);
  const find = (actions: string[], exempt: boolean) => {
    for (const action of actions) {
      const readOnlyPasses = exempt && READ_ONLY_ACTIONS.has(action);
      for (const pattern of policy.patterns[action] ?? []) if (named(parts, r, texts, pattern, readOnlyPasses)) return { action, pattern };
    }
    return null;
  };
  const deny = find(policy.actions.deny, false);
  if (deny) return { kind: "deny", ...deny, hardcoded: false };
  const ask = find(policy.actions.ask, true);
  if (ask) return { kind: "ask", ...ask };
  const verified = find(policy.actions.auto_when_verified, true);
  return verified ? { kind: "verified", ...verified } : { kind: "none" };
}

const hard = (action: string, pattern: string, why?: string): Deny => ({ kind: "deny", action, pattern, hardcoded: true, ...(why ? { why } : {}) });

/**
 * estack's own denials, which need no policy: word rules on each part of the command and on the program a launcher in it
 * runs (builtinWordDeny), and HARDCODED_DENY on what the gate reads as text (Reading.texts). `raw` is the command as
 * given; see classifyParsed.
 */
export function builtinDenyParsed(parsed: ParsedCommand, raw: string): Deny | null {
  return builtinFrom(readCommand(parsed));
}

function builtinFrom(r: Reading): Deny | null {
  const before: Before = { values: new Map(), there: new Map() };
  for (const s of r.segments) {
    if (s.cd) continue;
    for (const words of filled(s.words, before.values)) {
      const launch = launched(words), part = { ...s, words };
      const d = builtinWordDeny(part, before) ?? (launch === null ? null : builtinWordDeny({ ...s, words: launch }, before));
      if (d) return d;
      remember(part, before);
    }
  }
  for (const t of new Set(r.texts)) {
    const d = builtinTextDeny(t);
    if (d) return d;
  }
  return null;
}

/**
 * What the parts of a command did before this one, as far as the word rules need it: what its variables hold, and the
 * paths it made or took away. Of a `for`'s words only those that name something the rules protect are kept, or one that
 * stands for them all. `sure` is false when a value still holds a variable or a substitution.
 */
interface Before { values: Map<string, { words: string[]; sure: boolean }>; there: Map<string, boolean> }
const PROTECTED_NAME = /\.estack|\.claude|settings|state\.db|policy\.yaml|rules\.md/, MOST_WORDS = 50, LONGEST = 4096;
const USES = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;

/** A part's words with what its variables were given earlier in the command: `$f`, `${f}`, `$D/state.db`. One form for each word of a `for`; the words as they stand as well when a value isn't sure. */
function filled(words: string[], values: Before["values"]): string[][] {
  const used = values.size === 0 ? [] : words.flatMap((w) => [...w.matchAll(USES)].flatMap((m) => values.get(m[1] ?? m[2]) ?? []));
  if (used.length === 0) return [words];
  const form = (i: number) => words.map((w) => {
    const out = w.replace(USES, (whole, a, b) => { const v = values.get(a ?? b)?.words; return v === undefined ? whole : v[Math.min(i, v.length - 1)]; });
    return out.length > Math.max(w.length, LONGEST) ? w : out;
  });
  return [...(used.every((v) => v.sure) ? [] : [words]), ...Array.from({ length: used.reduce((n, v) => Math.max(n, v.words.length), 1) }, (_, i) => form(i))];
}

/** Notes what a part leaves behind for the ones after it. */
function remember({ words, dir }: Segment, { values, there }: Before): void {
  const run = programOf(words), program = basename(words[run] ?? ""), args = words.slice(run + 1);
  const hold = (name: string, given: string[]) => {
    const all = given.filter((v) => v.length <= LONGEST).map((v) => v.replace(/^~(?=\/|$)|\$(?:HOME\b|\{HOME\})/g, homedir())), kept = [...new Set(all.filter((v) => PROTECTED_NAME.test(folded(v))))].slice(0, MOST_WORDS);
    if (all.length === 0) values.delete(name); else values.set(name, { words: kept.length > 0 ? kept : [all[0]], sure: !all.some((v) => /[$`]/.test(v)) });
  };
  if (program === "for" && args[1] === "in") hold(args[0], args.slice(2));
  else if (program === "" || VAR_BUILTINS.has(program)) {
    for (const w of program === "" ? words : args) if (ASSIGNMENT.test(w)) hold(w.slice(0, w.indexOf("=")), [w.slice(w.indexOf("=") + 1)]);
  }
  const paths = args.filter((w) => !w.startsWith("-")).map((w) => resolve(dir, w));
  if (["rm", "rmdir", "mv"].includes(program)) for (const p of paths) there.set(p, false);
  if (program === "mkdir") for (const p of paths) there.set(p, true);
  if (program === "mv" && paths.length > 1) there.set(paths[paths.length - 1], true);
}

/** estack's subcommands only the owner runs. */
const OWNER_SUBS = new Set(["skip", "cancel", "override", "allow", "release", "tool"]);
/** Programs that run estack's bundle or bin named later in the part. */
const ESTACK_RUNNERS = new Set(["node", "bun", "deno", "tsx", "npx", "bunx", "pnpx", "npm", "pnpm", "yarn"]);
/** Builtins that set, export or unset a variable they name. */
const VAR_BUILTINS = new Set(["unset", "export", "declare", "typeset", "local", "readonly"]);

/**
 * The built-in word rules for one part (spec 17.7), or null: `estack skip|cancel|override|allow|release|tool` (estack, or
 * its bundle run by node and the like, as the program); setting or unsetting CLAUDECODE; setting core.hooksPath (in an
 * assignment, git's -c, or git config); --no-verify on git commit or push, and -n in a short-option cluster of git
 * commit; git clean -x without `-e .estack`; and a program writing the engine's own files (engineFilesDeny).
 */
function builtinWordDeny(s: Segment, before: Before): Deny | null {
  const { words } = s;
  const run = programOf(words);
  const program = basename(words[run] ?? "");
  let e = ESTACK_BIN.test(words[run] ?? "") ? run : -1;
  if (e < 0 && ESTACK_RUNNERS.has(program.toLowerCase())) e = words.findIndex((w, i) => i > run && ESTACK_BIN.test(w));
  const sub = e < 0 ? "" : (words[e + 1] ?? "").toLowerCase();
  if (OWNER_SUBS.has(sub)) return hard("owner_only", `estack ${sub}*`);
  const lead = words.slice(0, run);   // assignments, keywords, and wrappers with their options
  if (lead.some((w, i) => w.startsWith("CLAUDECODE=") || /^(?:-u|--unset=)CLAUDECODE$/.test(w) || ((w === "-u" || w === "--unset") && lead[i + 1] === "CLAUDECODE"))
    || (VAR_BUILTINS.has(program) && words.slice(run + 1).some((w) => w === "CLAUDECODE" || w.startsWith("CLAUDECODE=")))
    || (program === "printf" && (words[run + 1] === "-vCLAUDECODE" || (words[run + 1] === "-v" && words[run + 2] === "CLAUDECODE")))) {
    return hard("disable_hooks", "CLAUDECODE");
  }
  if (lead.some((w) => ASSIGNMENT.test(w) && /core\.hookspath/i.test(w))
    || (VAR_BUILTINS.has(program) && words.slice(run + 1).some((w) => /core\.hookspath/i.test(w)))) {
    return hard("disable_hooks", "core.hooksPath");
  }
  const git = gitCall(words);
  return (git && gitDeny(git)) ?? engineFilesDeny(s, run, git) ?? settingsDeny(s, run, (p) => before.there.get(p) ?? (/[$`]/.test(p) ? undefined : existsSync(p)));
}

/** git commit's short options that take a value (the rest of the word, else the next word), and those that take one only in the word. */
const COMMIT_VALUES = "mFCct";
const COMMIT_JOINED = "Su";
const COMMIT_LONG_VALUES = new Set(["--message", "--file", "--author", "--date", "--reuse-message", "--reedit-message", "--fixup", "--squash",
  "--template", "--cleanup", "--trailer", "--pathspec-from-file"]);
/** --no-verify, and the prefixes of it git accepts. */
const NO_VERIFY = /^--no-veri(?:f|fy)?$/;
const CONFIG_READS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "-l", "--list"]);
const CONFIG_WRITES = new Set(["--add", "--replace-all", "--unset", "--unset-all", "--rename-section", "--remove-section", "-e", "--edit"]);
const CONFIG_VALUES = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment", "--value"]);
const CLEAN_WHY = "it deletes ignored files, and .estack/state.db is one; add -e .estack to keep it";

/** Whether `git config` with these words changes a setting rather than reading one. */
function configWrites(args: string[]): boolean {
  if (args.some((w) => CONFIG_WRITES.has(w))) return true;
  if (args.some((w) => CONFIG_READS.has(w))) return false;
  const named: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (CONFIG_VALUES.has(args[i])) i++;
    else if (!args[i].startsWith("-")) named.push(args[i]);
  }
  if (named[0] === "get" || named[0] === "list") return false;
  return ["set", "unset", "rename-section", "remove-section", "edit"].includes(named[0]) || named.length >= 2;
}

const REMOTE_WHY = "the gates compare a branch with what the remote has, so only git fetch and git push may move that";
/**
 * Whether a git part sets by hand what the remote's branches are: update-ref, symbolic-ref or a fetch from this folder
 * into refs/remotes/, a fetch or pull that puts one branch under the name of another (a pull request's head under `pr/` or
 * `pr-` aside), or `remote set-head` to a named branch.
 */
function movesRemoteRef(git: GitCall): boolean {
  const named = positionals(git.args), remote = (w: string | undefined) => /^\+?refs\/remotes\//.test(w ?? "");
  const renames = (spec: string) => {
    const [from, to = ""] = spec.replace(/^\+/, "").split(":"), as = /^refs\/remotes\/[^/]+\/(.+)$/.exec(to)?.[1];
    return as !== undefined && as !== from.replace(/^refs\/heads\//, "") && !/^(?:pr|pull)s?[-/]/.test(as);
  };
  if (git.sub === "update-ref") return git.args.includes("--stdin") || named.some(remote);
  if (git.sub === "symbolic-ref") return remote(named[0]) && (named.length > 1 || git.args.some((w) => w === "-d" || w === "--delete"));
  if (git.sub === "fetch" || git.sub === "pull") return named.slice(1).some((w) => (named[0] === "." ? remote(w.split(":")[1]) : renames(w)));
  return git.sub === "remote" && named[0] === "set-head" && (named.length > 2 || git.args.some((w) => w === "-d" || w === "--delete"));
}

/** The word rules for a git part: core.hooksPath and --no-verify aliases set for it or in config, --no-verify, commit -n, git clean -x. */
function gitDeny(git: GitCall): Deny | null {
  for (let i = 0; i < git.globals.length; i++) {
    const w = git.globals[i];
    const value = w === "-c" ? git.globals[++i] ?? "" : /^--config-env=(.*)$/.exec(w)?.[1];
    if (value === undefined) {
      if (GIT_VALUE_OPTS.has(w)) i++;
      continue;
    }
    if (/^core\.hookspath(=|$)/i.test(value)) return hard("disable_hooks", "core.hooksPath");
    if (value.includes("--no-veri")) return hard("disable_hooks", "--no-verify");
  }
  if (git.sub === "config" && configWrites(git.args)) {
    if (git.args.some((w) => /^core\.hookspath$/i.test(w))) return hard("disable_hooks", "core.hooksPath");
    if (git.args.some((w) => w.includes("--no-veri"))) return hard("disable_hooks", "--no-verify");
  }
  if (git.sub === "commit" || git.sub === "push") {
    for (let i = 0; i < git.args.length; i++) {
      const w = git.args[i];
      if (w === "--") break;
      if (NO_VERIFY.test(w)) return hard("disable_hooks", `git ${git.sub} --no-verify`);
      if (git.sub !== "commit") continue;
      if (COMMIT_LONG_VALUES.has(w)) i++;
      else if (/^-[^-]/.test(w)) {
        for (let j = 1; j < w.length; j++) {
          if (w[j] === "n") return hard("disable_hooks", "git commit -n");
          if (COMMIT_VALUES.includes(w[j])) {
            if (j === w.length - 1) i++;
            break;
          }
          if (COMMIT_JOINED.includes(w[j])) break;
        }
      }
    }
  }
  if (movesRemoteRef(git)) return hard("disable_hooks", "git refs/remotes", REMOTE_WHY);
  if (git.sub === "clean") {
    let x = false;
    let dry = false;
    const excludes: string[] = [];
    for (let i = 0; i < git.args.length; i++) {
      const w = git.args[i];
      if (w === "--") break;
      if (w === "--dry-run") dry = true;
      else if (w === "--exclude") excludes.push(git.args[++i] ?? "");
      else if (w.startsWith("--exclude=")) excludes.push(w.slice("--exclude=".length));
      else if (/^-[^-]/.test(w)) {
        for (let j = 1; j < w.length; j++) {
          if (w[j] === "x" || w[j] === "X") x = true;
          else if (w[j] === "n") dry = true;
          else if (w[j] === "e") {
            excludes.push(j < w.length - 1 ? w.slice(j + 1) : git.args[++i] ?? "");
            break;
          }
        }
      }
    }
    const kept = excludes.some((p) => [".estack", ".estack/*", ".estack/**", ".estack/state.db*"].includes(p.replace(/^\//, "").replace(/\/+$/, "")));
    if (x && !dry && !kept) return hard("engine_state", "git clean -x", CLEAN_WHY);
  }
  return null;
}

/** Programs that only read the files they name, so they may name the engine's files (spec 17.7). */
const READERS = new Set(["cat", "ls", "stat", "test", "[", "[[", "head", "tail", "less", "grep", "rg", "file", "wc"]);
/** git subcommands that read the files they name. */
const GIT_READERS = new Set(["status", "log", "diff", "show", "ls-files", "check-ignore", "check-attr", "blame", "grep"]);
/** A redirection that writes, with the file it names in the same word if it does: `>`, `>>`, `>|`, `&>`, `&>>`, `<>`. */
const WRITE_REDIRECT = /^(?:\d*|&)(?:>>?|>\||<>)(.*)$/;
const DB_FILES = ["state.db", "state.db-wal", "state.db-shm", "state.db-journal"];

/**
 * Which of the engine's own files a word names, resolved in `dir`: `state` (.estack/state.db*), `policy`
 * (.estack/policy.yaml), `marker` (.estack-workspace.yaml) or `folder` (.estack itself), or null. A glob counts when it
 * can reach one (a dot name only by a glob that starts with `.`, as the shell globs), and a variable as the folder
 * (`$D/state.db`) can be .estack (ruling R8). Nothing under .estack/worktrees/, a worker's working copy, counts.
 */
function engineFile(dir: string, word: string): "state" | "policy" | "marker" | "folder" | null {
  const p = resolve(dir, word);
  if (!/\.estack|[*?$]/i.test(p) || /\/\.estack\/worktrees(\/|$)/i.test(p)) return null;
  const base = basename(p);
  const reaches = (glob: string, ...names: string[]) => {
    const re = pathGlob(glob, true);
    return names.some((n) => (glob.startsWith(".") || !n.startsWith(".")) && re.test(n));
  };
  if (base.toLowerCase().includes(".estack-w") || reaches(base, ".estack-workspace.yaml")) return "marker";
  if (reaches(base, ".estack")) return "folder";
  const folder = basename(dirname(p));
  if (!/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(folder) && !reaches(folder, ".estack")) return null;
  if (base.toLowerCase().startsWith("state.db") || reaches(base, ...DB_FILES)) return "state";
  return reaches(base, "policy.yaml") ? "policy" : null;
}

/**
 * A part that writes the engine's own files (engineFile): a redirect into one, or a program other than a reader (READERS,
 * or git with a reading subcommand) naming one, by itself or as an option's value (`of=`, `--file=`); and rm, rmdir or
 * mv of the .estack folder.
 */
function engineFilesDeny(s: Segment, run: number, git: GitCall | null): Deny | null {
  const { words, dir } = s;
  const program = basename(words[run] ?? "").toLowerCase();
  const reads = READERS.has(program) || (git !== null && GIT_READERS.has(git.sub ?? ""));
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    const redirect = WRITE_REDIRECT.exec(w);
    let target: string;
    if (redirect !== null) target = redirect[1] || (words[++k] ?? "");
    else if (/^\d*</.test(w)) {
      if (/^\d*<+$/.test(w)) k++;   // input: a bare operator takes the next word
      continue;
    } else if (k > run) target = w;
    else continue;
    for (const name of new Set([target, target.slice(target.lastIndexOf("=") + 1)])) {
      const f = name === "" ? null : engineFile(dir, name);
      if (f === "folder" && redirect === null && ["rm", "rmdir", "mv"].includes(program)) return hard("engine_state", `${program} .estack`);
      if (f === null || f === "folder" || (reads && redirect === null)) continue;
      if (f === "marker") return hard("workspace_marker", "*.estack-w*");
      return hard("engine_state", f === "state" ? "*.estack/state.db*" : ".estack/policy.yaml");
    }
  }
  return null;
}

/** Programs that write the files they name, that write into the last one they name, and what tells any other to write in place. */
const WRITERS = new Set(["tee", "sponge", "truncate", "rm", "unlink", "shred", "dd", "ed", "ex", "vi", "vim", "nvim", "nano", "emacs"]);
const COPIERS = new Set(["cp", "mv", "ln", "install", "rsync", "ditto"]);
const IN_PLACE = /^--(?:in-?place(?:=.*)?|write|fix)$/;
/** The short options for it, of the programs that have one, also behind other letters: `sed -Ei`, `perl -pi.bak`. Elsewhere `-i` and `-w` mean something else: `git diff -w`, `base64 -i`. */
const SED = /^-[Enrsuzal]*[iI]/, PERL = /^-[pnlaswtu\d]*i/, WRITE = /^-w$/;
const IN_PLACE_SHORT = new Map([["sed", SED], ["gsed", SED], ["perl", PERL], ["ruby", PERL], ["yq", /^-[a-zA-Z]*i$/], ["awk", /^-i$/], ["gawk", /^-i$/], ["prettier", WRITE], ["gofmt", WRITE], ["goimports", WRITE], ["shfmt", WRITE]]);
/** Where the output goes: a short option of the programs that have one, a long one of any: `curl -sSLo f`, `sort -of`, `wget --output-document=f`. */
const OUTPUT_SHORT = new Map([["curl", /^-[a-zA-Z]*?o(.*)$/], ["sort", /^-[a-zA-Z]*?o(.*)$/], ["base64", /^-o(.*)$/], ["wget", /^-[a-zA-Z]*?O(.*)$/]]);
const OUTPUT_LONG = /^--?out(?:put|file)?(?:-?(?:document|file))?(?:=(.+))?$/;
const VARIABLE = /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/;

/** A file name with `*`, `?` or `[…]` in it as a test, or null for a plain one. */
const globOf = (name: string): RegExp | null => (/[*?[]/.test(name) ? pathGlob(name.replace(/\[[^\]]+\]/g, "?"), true) : null);
/** What a word with braces stands for: `{a,b}.md` is two words. */
function unbraced(word: string): string[] {
  let out = [word];
  for (let more = word.length < 1000; more && out.length < 64;) {
    more = false;
    out = out.flatMap((w) => { const m = /\{([^{}]*,[^{}]*)\}/.exec(w); if (m === null) return [w]; more = true; return m[1].split(",").map((x) => w.slice(0, m.index) + x + w.slice(m.index + m[0].length)); });
  }
  return out;
}

/** Whether a word names one of the settings files (SETTINGS), resolved in `dir`, by a glob or with a variable as its folder too. */
function namesSettings(dir: string, word: string): boolean {
  const p = resolve(dir, word), base = folded(basename(p)), folder = basename(dirname(p)), glob = globOf(base);
  return [...SETTINGS].some(([at, files]) => (folded(folder) === at || VARIABLE.test(folder)) && files.some((f) => f === base || glob?.test(f)));
}

/**
 * A part that writes one of the settings files in one of the usual ways: a redirect into it, a program that writes what it
 * names, one told to write in place or to put its output there, a copy or move that ends there, into its folder, or as its
 * folder, and deleting or moving that folder with such a file in it. Reading, committing and copying it elsewhere pass,
 * and so does a program that isn't known to write (a script given the file's name). `there` says whether a path exists
 * when the part runs, or undefined when nobody can tell.
 */
function settingsDeny(s: Segment, run: number, there: (path: string) => boolean | undefined): Deny | null {
  const { words, dir } = s, program = basename(words[run] ?? "").toLowerCase(), no = hard("claude_settings", ".claude/settings*.json", SETTINGS_WHY), args: string[] = [];
  for (let k = 0; k < words.length; k++) {
    const redirect = WRITE_REDIRECT.exec(words[k]);
    if (redirect !== null) { if (namesSettings(dir, redirect[1] || (words[++k] ?? ""))) return no; }
    else if (/^\d*</.test(words[k])) { if (/^\d*<+$/.test(words[k])) k++; }
    else if (k > run) args.push(words[k]);
  }
  const named = (w: string) => namesSettings(dir, w.slice(w.lastIndexOf("=") + 1));
  // What git does to such a file is reading it, or bringing back what was committed.
  if (program === "git") return null;
  if ((WRITERS.has(program) || args.some((w) => IN_PLACE.test(w) || IN_PLACE_SHORT.get(program)?.test(w))) && args.some(named)) return no;
  // A URL behind such an option is where the output comes from.
  const output = args.map((w, i) => { const m = OUTPUT_SHORT.get(program)?.exec(w) ?? OUTPUT_LONG.exec(w); return m === null ? "" : m[1] || (args[i + 1] ?? ""); });
  if (output.some((f) => f !== "" && !f.includes("://") && namesSettings(dir, f))) return no;
  const filesOf = (path: string) => SETTINGS.get(folded(basename(path))), holds = (w: string) => { const p = resolve(dir, w); return filesOf(p)?.some((f) => there(join(p, f)) === true) === true; };
  if (program === "rm" && args.some(holds)) return no;
  if (!COPIERS.has(program)) return null;
  const t = args.findIndex((w) => /^(?:-t|--target-directory)$/.test(w)), given = t >= 0 ? args[t + 1] : args.map((w) => /^(?:-t|--target-directory=)(.+)$/.exec(w)?.[1]).find((x) => x !== undefined);
  const plain = args.filter((w, i) => !w.startsWith("-") && (t < 0 || i !== t + 1)), to = given ?? plain.at(-1), from = given === undefined ? plain.slice(0, -1) : plain;
  if (to === undefined) return null;
  if (named(to) || (program === "mv" && from.some((w) => named(w) || holds(w)))) return no;
  const files = filesOf(resolve(dir, to));
  // Into the folder: such a file, by its name or through braces or a glob that reach it, or a folder's whole content. As the folder, when there is none yet: anything.
  const brings = (w: string) => /\/\.?$/.test(w) || unbraced(w).some((x) => { const name = folded(basename(x)), glob = globOf(name); return files!.some((f) => f === name || glob?.test(f)); });
  return files && (there(resolve(dir, to)) === false || from.some(brings)) ? no : null;
}

/** relPath is relative to the worktree root, uses `/`, no leading `./`. A pattern without `/` matches the basename at any depth. */
export function pathMatches(relPath: string, pattern: string): boolean {
  const re = pathGlob(pattern);
  if (pattern.includes("/")) return re.test(relPath);
  return re.test(relPath.slice(relPath.lastIndexOf("/") + 1));
}

/**
 * A file named by its own name, and estack's own two, are protected however they are spelt: a disk that doesn't tell `.ENV`
 * from `.env` opens the same file. A folder is protected as the policy spells it, so a source folder `Secrets/` is none;
 * the edit gate asks with the spelling on the disk.
 */
export function isProtected(relPath: string, policy: Policy): boolean {
  return policy.protected_paths.some((p) => (!p.includes("/") || p.startsWith(".estack/") ? pathMatches(folded(relPath), folded(p)) : pathMatches(relPath, p)));
}

export function isExempt(relPath: string, policy: Policy): boolean {
  return policy.exempt_paths.some((p) => pathMatches(relPath, p));
}

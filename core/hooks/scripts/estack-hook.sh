#!/bin/sh
# Single entry point for every estack Claude Code hook. Dormant (exit 0, no
# output, no Node start) unless .estack/policy.yaml exists in the project or in
# the main checkout of the repository the start folder or cwd is in (so a subfolder
# or a linked worktree is gated too), or a workspace marker (.estack-workspace.yaml)
# is in the start folder or up to 3 folders above it.
# A session's environment can come from a settings file in the project, which an agent can write. Code it loads into node
# would run before the gate does.
unset NODE_OPTIONS
input="$(cat)"
dir="${CLAUDE_PROJECT_DIR:-}"
cwd="$(printf '%s' "$input" | sed -n 's/.*"cwd"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n1)"
tool="$(printf '%s' "$input" | sed -n 's/.*"tool_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n1)"
# Read and Grep fail open: a missing node or a crashed engine must never block a read.
case "$1:$tool" in pre-tool-use:Read|pre-tool-use:Grep) readtool=1;; *) readtool=0;; esac
# A workspace is a folder holding .estack-workspace.yaml. Look for it in the start folder (CLAUDE_PROJECT_DIR, else
# the hook's cwd) and at most 3 folders above it, like the engine does. A stray marker only wakes Node for nothing.
ws=""
walk="${dir:-$cwd}"
n=0
while [ -n "$walk" ] && [ "$n" -le 3 ]; do
  if [ -f "$walk/.estack-workspace.yaml" ]; then ws="$walk"; break; fi
  up="$(dirname "$walk")"
  [ "$up" != "$walk" ] || break
  walk="$up"
  n=$((n + 1))
done
# The main checkout of the repository a folder is in: the parent of git's common dir. Empty outside a repository.
main_of() {
  [ -n "$1" ] && [ -d "$1" ] || return 0
  common="$(git -C "$1" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 0
  [ -n "$common" ] && dirname "$common"
}
mdir=""
mcwd=""
if [ -z "$ws" ] && [ ! -f "$dir/.estack/policy.yaml" ] && [ ! -f "$cwd/.estack/policy.yaml" ]; then
  mdir="$(main_of "${dir:-$cwd}")"
  if [ -n "$cwd" ] && [ "$cwd" != "${dir:-$cwd}" ]; then mcwd="$(main_of "$cwd")"; fi
  if [ ! -f "${mdir:-/nonexistent}/.estack/policy.yaml" ] && [ ! -f "${mcwd:-/nonexistent}/.estack/policy.yaml" ]; then exit 0; fi
fi
# With the code map off, Read and Grep have nothing to check, so Node is not started. The only "enabled" key in
# the policy is code_map's. A wrong "off" only skips the map-first rule, which is the fail-open direction.
if [ "$readtool" = 1 ] && ! grep -Eqs '^  enabled: true[[:space:]]*(#.*)?$' "$dir/.estack/policy.yaml" "$cwd/.estack/policy.yaml" "${mdir:-/nonexistent}/.estack/policy.yaml" "${mcwd:-/nonexistent}/.estack/policy.yaml" "${ws:-/nonexistent}"/*/.estack/policy.yaml; then exit 0; fi
if ! command -v node >/dev/null 2>&1; then
  [ "$readtool" = 1 ] && exit 0
  case "$1" in pre-tool-use) printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"estack: node is not on PATH, so this repository'"'"'s gates cannot run"}}';; esac
  exit 0
fi
engine="$(dirname "$0")/../../engine/estack.mjs"
if [ "$1" != "pre-tool-use" ]; then
  printf '%s' "$input" | node --no-warnings "$engine" hook "$1"
  exit $?
fi
# PreToolUse gates fail closed: if the engine cannot run, a non-zero exit would
# be a non-blocking error to Claude Code, so turn it into a deny.
errf="$(mktemp 2>/dev/null || echo /dev/null)"
out="$(printf '%s' "$input" | node --no-warnings "$engine" hook "$1" 2>"$errf")"
code=$?
if [ "$code" -ne 0 ]; then
  if [ "$readtool" = 1 ]; then [ "$errf" = /dev/null ] || rm -f "$errf"; exit 0; fi
  # The useful line is Node's message line ("Error: ...", "TypeError: ..."; it prints a file:line
  # header and the source line first), else any line naming an Error, else the last non-empty
  # line, else the exit status.
  line="$(grep -m1 '^[A-Za-z_.]*Error' "$errf" 2>/dev/null)"
  [ -n "$line" ] || line="$(grep -m1 'Error' "$errf" 2>/dev/null)"
  [ -n "$line" ] || line="$(grep -v '^[[:space:]]*$' "$errf" 2>/dev/null | tail -n1)"
  msg="$(printf '%s' "$line" | tr -d '\000-\037' | sed 's/\\/\\\\/g; s/"/\\"/g')"
  [ -n "$msg" ] || msg="exit $code"
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"estack: the engine could not run ('"$msg"'); fix the estack install or Node version (needs 22.5+)"}}'
  [ "$errf" = /dev/null ] || rm -f "$errf"
  exit 0
fi
[ "$errf" = /dev/null ] || rm -f "$errf"
[ -z "$out" ] || printf '%s\n' "$out"
exit 0

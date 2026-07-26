#!/usr/bin/env bash
# protect.sh — PreToolUse hook on Write|Edit|Bash. Denies:
#   1. Write/Edit on the gate's state files (.smart-agent-status / -attempts /
#      -active) — the verdict must never be worker-writable
#   2. Write/Edit on the kit's own files (anything under the installed plugin root)
#   3. Write/Edit on agent definitions (agents/*.md, or the file the active
#      marker names) WHILE a run is active — an agent must not rewrite its own
#      evals mid-run
#   4. Bash commands that mention the state files WHILE a run is active — the
#      casual `rm .smart-agent-active` dodge. The arming shape (a redirection
#      into the marker, as the run skill writes it) stays allowed so a stale
#      marker doesn't deadlock re-arming.
#
# Best-effort by design: the Bash guard is a plain-text grep — an obfuscated
# command (globs, variables) bypasses it, and Write/Edit path rules never see
# Bash subprocess writes at all (named loopholes, see README). The gate itself
# re-derives every verdict at Stop time, so a faked status file is always
# overwritten by the truth.
set -uo pipefail

command -v jq >/dev/null 2>&1 || exit 0
INPUT=$(cat)
CWD=$(jq -r '.cwd // empty' <<<"$INPUT")
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-$(dirname "$SCRIPT_DIR")}"
MARKER="${CWD:-.}/.smart-agent-active"

deny() {
  jq -n --arg r "$1" '{hookSpecificOutput: {hookEventName: "PreToolUse",
    permissionDecision: "deny", permissionDecisionReason: $r}}'
  exit 0
}

if [ "$(jq -r '.tool_name // empty' <<<"$INPUT")" = "Bash" ]; then
  CMD=$(jq -r '.tool_input.command // empty' <<<"$INPUT")
  if [ -f "$MARKER" ] && [ -n "$CMD" ] \
     && grep -qE '\.smart-agent-(active|attempts|status|message)' <<<"$CMD" \
     && ! grep -qE '>[[:space:]]*"?\.smart-agent-active' <<<"$CMD"; then
    deny "smart-agent: a run is active and this command mentions gate state (.smart-agent-*). Those files are owned by the gate — do not read, write, or delete them mid-run; check .smart-agent-status after the run ends. (Best-effort guard; see README named loopholes.)"
  fi
  exit 0
fi

FILE=$(jq -r '.tool_input.file_path // empty' <<<"$INPUT")
[ -z "$FILE" ] && exit 0

case "$(basename "$FILE")" in
  .smart-agent-status|.smart-agent-attempts|.smart-agent-active|.smart-agent-message.txt)
    deny "smart-agent: $(basename "$FILE") is gate state — only the gate writes it." ;;
esac

case "$FILE" in
  "$PLUGIN_ROOT"/*)
    deny "smart-agent: kit files are read-only (edit the kit repo, not the installed plugin)." ;;
esac

if [ -f "$MARKER" ]; then
  ACTIVE=$(jq -r '.agent_file // empty' "$MARKER" 2>/dev/null || true)
  case "$FILE" in
    */agents/*.md|agents/*.md)
      deny "smart-agent: a run is active — agent definitions (and the evals inside them) are frozen during runs. Evals are human-authored; finish the run first." ;;
  esac
  if [ -n "$ACTIVE" ] && { [ "$FILE" = "$ACTIVE" ] || [ "$FILE" = "${CWD:-.}/$ACTIVE" ]; }; then
    deny "smart-agent: $ACTIVE is the definition governing this run — it is frozen until the run ends."
  fi
fi

exit 0

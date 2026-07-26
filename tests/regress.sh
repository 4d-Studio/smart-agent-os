#!/usr/bin/env bash
# tests/regress.sh — offline regression suite for the gate + protect hooks.
# No network, no real model: the judge is a stub pointed at via $CLAUDE_BIN.
# Run from anywhere: bash tests/regress.sh
set -uo pipefail

KIT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
GATE="$KIT/scripts/gate.sh"
PROTECT="$KIT/scripts/protect.sh"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/smart-agent-regress.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

PASS=0; FAIL=0
ok()  { echo "ok   - $1"; PASS=$((PASS + 1)); }
bad() { echo "FAIL - $1"; FAIL=$((FAIL + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

# --- fixtures ----------------------------------------------------------------

write_agent() { # $1 = project dir, $2 = output_contract lines (indented)
  mkdir -p "$1/agents"
  cat > "$1/agents/regress.md" <<EOF
---
id: regress
goal:
  statement: "Test fixture for the regression suite."
  serves: "the kit's own tests"
  out_of_scope: "Anything real."
workflows:
  - id: main
    description: "Produce the contracted output."
    trigger: "manual"
    instructions: |
      Fixture only.
$2
evals:
  - id: judged-check
    kind: judged
    criteria: |
      Anything on disk passes; this criteria text is a fixture.
report:
  path: out/report.md
  must_include: []
---

# regress
EOF
}

ARTIFACT_CONTRACT='    output_contract:
      kind: artifact
      path: out/thing.md'
MESSAGE_CONTRACT='    output_contract:
      kind: message'

arm() { # $1 = project dir
  printf '{"agent_file":"agents/regress.md","workflow":"main","gate_subagents":false}\n' > "$1/.smart-agent-active"
}

materialize() { # $1 = project dir
  mkdir -p "$1/out"
  echo "the thing" > "$1/out/thing.md"
  echo "report body" > "$1/out/report.md"
}

run_gate() { # $1 = project dir, $2 = last_assistant_message, $3 = session_id
  jq -n --arg cwd "$1" --arg msg "${2:-}" --arg sid "${3:-test-session}" \
    '{cwd: $cwd, hook_event_name: "Stop", last_assistant_message: $msg,
      session_id: $sid}' \
    | bash "$GATE"
}

run_protect() { # $1 = project dir, $2 = tool_name, $3 = command-or-filepath
  local key=command
  [ "$2" != "Bash" ] && key=file_path
  jq -n --arg cwd "$1" --arg tool "$2" --arg v "$3" --arg key "$key" \
    '{cwd: $cwd, tool_name: $tool, hook_event_name: "PreToolUse",
      tool_input: {($key): $v}}' \
    | bash "$PROTECT"
}

# stub judge: records the prompt it got on STDIN, snapshots the persisted
# last-message file if the prompt names it, then answers with $STUB_VERDICT
# (default pass). Runs with the gate's cwd (the project root).
STUB="$TMP/stub-claude"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
in=$(cat)
printf '%s' "$in" > "$STUB_LOG"
if grep -q '\.smart-agent-message\.txt' <<<"$in" && [ -f .smart-agent-message.txt ]; then
  cp .smart-agent-message.txt "$STUB_LOG.msg"
fi
[ -n "${STUB_STDERR:-}" ] && echo "$STUB_STDERR" >&2
echo "${STUB_VERDICT:-{\"pass\": true, \"steering\": \"\"}}"
EOF
chmod +x "$STUB"
export CLAUDE_BIN="$STUB"

# --- 1. baseline: validator + syntax ------------------------------------------

check "validate.py accepts the shipped example" \
  'python3 "$KIT/scripts/validate.py" "$KIT/examples/EXAMPLE-daily-fact.md" >/dev/null 2>&1'
check "gate.sh and protect.sh parse (bash -n)" \
  'bash -n "$GATE" && bash -n "$PROTECT"'

# --- 2. happy path: artifact contract, judged eval via stub -------------------

P="$TMP/p-happy"; mkdir -p "$P"
write_agent "$P" "$ARTIFACT_CONTRACT"; arm "$P"; materialize "$P"
export STUB_LOG="$TMP/happy.judge"
OUT=$(run_gate "$P" "done")
check "happy path: gate exits quietly and records pass" \
  '[ -z "$OUT" ] && [ "$(jq -r .status "$P/.smart-agent-status")" = "pass" ]'
check "happy path: judge received the prompt on stdin (criteria present)" \
  'grep -q "this criteria text is a fixture" "$STUB_LOG"'

# --- 3. message contract: judge grades the actual final message ----------------

P="$TMP/p-msg"; mkdir -p "$P"
write_agent "$P" "$MESSAGE_CONTRACT"; arm "$P"
mkdir -p "$P/out"; echo "report body" > "$P/out/report.md"
export STUB_LOG="$TMP/msg.judge"
OUT=$(run_gate "$P" "hello from the worker — the deliverable message")
check "message contract: run passes" \
  '[ "$(jq -r .status "$P/.smart-agent-status")" = "pass" ]'
check "message contract: judge was handed the final assistant message text" \
  '[ -f "$STUB_LOG.msg" ] && grep -q "hello from the worker" "$STUB_LOG.msg"'
check "message contract: gate state cleaned up when the run ends" \
  '[ ! -f "$P/.smart-agent-message.txt" ] && [ ! -f "$P/.smart-agent-attempts" ]'

# --- 4. corrupt attempts file must never crash the gate open -------------------

P="$TMP/p-corrupt"; mkdir -p "$P"
write_agent "$P" "$ARTIFACT_CONTRACT"; arm "$P"
printf 'total garbage!!\n' > "$P/.smart-agent-attempts"   # no digits at all
export STUB_LOG="$TMP/corrupt.judge"
OUT=$(run_gate "$P" "")   # nothing materialized -> must block, not crash
check "corrupt attempts file: gate still blocks (attempt sanitized to 1)" \
  '[ "$(jq -r .decision <<<"$OUT")" = "block" ] && grep -q "attempt 1 of" <<<"$(jq -r .reason <<<"$OUT")"'
check "corrupt attempts file: counter rewritten as a clean number" \
  '[ "$(head -n1 "$P/.smart-agent-attempts")" = "1" ]'

# --- 5. marker removed mid-run: attempts-file evidence keeps the gate armed ----

P="$TMP/p-dodge"; mkdir -p "$P"
write_agent "$P" "$ARTIFACT_CONTRACT"; arm "$P"
export STUB_LOG="$TMP/dodge.judge"
OUT=$(run_gate "$P" "")   # first stop: fails, gate blocks and records evidence
check "dodge setup: first stop blocked" '[ "$(jq -r .decision <<<"$OUT")" = "block" ]'
rm -f "$P/.smart-agent-active"                     # the worker's rm dodge
OUT=$(run_gate "$P" "")
check "marker deleted mid-run: gate still runs and blocks (no silent exit)" \
  '[ -n "$OUT" ] && [ "$(jq -r .decision <<<"$OUT")" = "block" ]'
materialize "$P"
OUT=$(run_gate "$P" "done")
check "marker deleted mid-run: recovered run can still finish and pass" \
  '[ "$(jq -r .status "$P/.smart-agent-status")" = "pass" ]'

# --- 6. judge with no parseable verdict: stderr surfaces in the reason ---------

P="$TMP/p-noverdict"; mkdir -p "$P"
write_agent "$P" "$ARTIFACT_CONTRACT"; arm "$P"; materialize "$P"
export STUB_LOG="$TMP/noverdict.judge"
export STUB_VERDICT="utter nonsense, no json here"
export STUB_STDERR="boom-stderr: judge exploded"
OUT=$(run_gate "$P" "done")
check "no parseable verdict: gate blocks and the reason includes the stderr tail" \
  '[ "$(jq -r .decision <<<"$OUT")" = "block" ] && grep -q "boom-stderr" <<<"$(jq -r .reason <<<"$OUT")"'
OUT=$(run_gate "$P" "done")   # second consecutive judge-infra failure
check "judge broken twice in a row: gate gives up as fail instead of spinning" \
  'grep -q "judge infrastructure is broken" <<<"$(jq -r .systemMessage <<<"$OUT")" && [ "$(jq -r .status "$P/.smart-agent-status")" = "fail" ]'
unset STUB_VERDICT STUB_STDERR

# --- 6b. armed flag in .git: marker AND attempts deleted, same session ----------

P="$TMP/p-flag"; mkdir -p "$P"; git -C "$P" init -q
write_agent "$P" "$ARTIFACT_CONTRACT"; arm "$P"
export STUB_LOG="$TMP/flag.judge"
OUT=$(run_gate "$P" "" "sess-A")   # fails (nothing materialized), drops the flag
check "armed flag: dropped in .git while the marker is present" \
  '[ -s "$P/.git/smart-agent-armed" ]'
rm -f "$P/.smart-agent-active" "$P/.smart-agent-attempts"   # delete ALL visible state
OUT=$(run_gate "$P" "" "sess-A")
check "armed flag: same session recovers and still blocks" \
  '[ "$(jq -r .decision <<<"$OUT")" = "block" ]'
rm -f "$P/.smart-agent-active" "$P/.smart-agent-attempts"   # wipe again
OUT=$(run_gate "$P" "" "sess-B")
check "armed flag: a different session ignores the stale flag" '[ -z "$OUT" ]'

# --- 7. protect.sh: Bash guard on gate state -----------------------------------

P="$TMP/p-protect"; mkdir -p "$P"; arm "$P"
OUT=$(run_protect "$P" "Bash" "rm .smart-agent-active")
check "protect: Bash rm of the marker is denied while a run is active" \
  '[ "$(jq -r .hookSpecificOutput.permissionDecision <<<"$OUT")" = "deny" ]'
OUT=$(run_protect "$P" "Bash" "echo pass > .smart-agent-status")
check "protect: Bash write to the status file is denied while a run is active" \
  '[ "$(jq -r .hookSpecificOutput.permissionDecision <<<"$OUT")" = "deny" ]'
OUT=$(run_protect "$P" "Bash" 'printf "{}" > .smart-agent-active')
check "protect: the arming shape (redirect into the marker) stays allowed" \
  '[ -z "$OUT" ]'
OUT=$(run_protect "$P" "Bash" "cat .smart-agent-message.txt")
check "protect: Bash touching the persisted message file is denied mid-run" \
  '[ "$(jq -r .hookSpecificOutput.permissionDecision <<<"$OUT")" = "deny" ]'
OUT=$(run_protect "$P" "Bash" "ls -la")
check "protect: unrelated Bash commands are allowed" '[ -z "$OUT" ]'
rm -f "$P/.smart-agent-active"
OUT=$(run_protect "$P" "Bash" "rm -f .smart-agent-attempts .smart-agent-status")
check "protect: state-file cleanup is allowed when no run is active" '[ -z "$OUT" ]'
arm "$P"
OUT=$(run_protect "$P" "Write" "$P/.smart-agent-status")
check "protect: Write to the status file is denied" \
  '[ "$(jq -r .hookSpecificOutput.permissionDecision <<<"$OUT")" = "deny" ]'

# --- summary -------------------------------------------------------------------

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]

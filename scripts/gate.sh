#!/usr/bin/env bash
# gate.sh — the smart-agent quality gate. Wired to Stop and SubagentStop.
#
# Reads the hook input JSON on stdin, finds the active agent definition
# ($SMART_AGENT_FILE, or the .smart-agent-active marker in the session cwd),
# then mechanically checks the run:
#   1. report exists at report.path, contains every must_include string,
#      and the workflow's output contract holds (artifact exists / structured
#      JSON validates / final message present)
#   2. script evals run; exit 0 = pass, stdout+stderr = steering
#   3. judged evals spawn a FRESH read-only judge (prompt piped on stdin to
#      claude -p --bare, tools Read/Grep/Glob) — the worker never grades
#      itself and the verdict never exists as a worker-writable file. For
#      "message" contracts the final assistant message is persisted to
#      .smart-agent-message.txt (gate-owned) so evals grade the actual
#      deliverable. A judge that returns no parseable verdict
#      MAX_JUDGE_FAILS stops in a row is treated as broken infrastructure:
#      the gate records fail instead of spinning the worker.
#      NOTE: --bare authenticates ONLY via ANTHROPIC_API_KEY or an
#      apiKeyHelper (it skips keychain/OAuth); judge auth failures surface
#      in the gate's failure reason.
#   4. all pass  -> write .smart-agent-status {"status":"pass"}, exit 0
#      any fail  -> {"decision":"block","reason":"fix exactly this"} so the
#      worker gets one steered retry per stop; after MAX_ATTEMPTS (6, safely
#      under the runtime's own consecutive-block ceiling) or a failed
#      retry:false eval, write status "fail" and allow the stop.
#
# Speed: with no active agent this exits in <100ms. Script evals should be
# fast (<10s each — there is deliberately no per-eval timeout; hooks.json
# sets a 300s timeout on the whole gate and a hook that times out FAILS
# OPEN, so keep evals cheap). Judged evals cost one claude -p call each.
# Override the judge binary with $CLAUDE_BIN (used by the test suite).
set -uo pipefail

command -v jq >/dev/null 2>&1 || { echo "smart-agent gate: jq not found — cannot gate, failing open" >&2; exit 0; }

INPUT=$(cat)
CWD=$(jq -r '.cwd // empty' <<<"$INPUT")
EVENT=$(jq -r '.hook_event_name // "Stop"' <<<"$INPUT")
LAST_MSG=$(jq -r '.last_assistant_message // ""' <<<"$INPUT")
SESSION_ID=$(jq -r '.session_id // empty' <<<"$INPUT")
# stop_hook_active means we are already continuing because of a previous
# block; the persistent attempt counter below is what bounds the loop.
if [ -n "$CWD" ]; then cd "$CWD" || exit 0; fi

MARKER=".smart-agent-active"
ATTEMPTS_FILE=".smart-agent-attempts"
STATUS_FILE=".smart-agent-status"
MESSAGE_FILE=".smart-agent-message.txt"
JUDGEFAIL_FILE=".smart-agent-judgefail"
MAX_ATTEMPTS=${SMART_AGENT_MAX_ATTEMPTS:-6}
MAX_JUDGE_FAILS=${SMART_AGENT_MAX_JUDGE_FAILS:-2}
SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# Tamper-evidence for the marker-deletion dodge (see F2 / README loopholes):
# a flag the worker is unlikely to reach, dropped once a run is armed.
GITDIR=$(git rev-parse --git-dir 2>/dev/null || true)
ARMED_FLAG=""
[ -n "$GITDIR" ] && ARMED_FLAG="$GITDIR/smart-agent-armed"

# Read a non-negative integer from the FIRST LINE of a state file (the
# attempts file carries recovery lines below the count). Any corruption
# (non-numeric, decimal, empty, missing) collapses to 0 — a poisoned counter
# must never reach $(( )) and crash the gate open under `set -u`.
read_int() {
  local n
  n=$(head -n1 "$1" 2>/dev/null)
  case "$n" in
    '' | *[!0-9]*) n=0 ;;
  esac
  printf '%s' "$n"
}

AGENT_FILE="${SMART_AGENT_FILE:-}"
WORKFLOW="${SMART_AGENT_WORKFLOW:-}"
GATE_SUBAGENTS="false"
if [ -z "$AGENT_FILE" ] && [ -f "$MARKER" ]; then
  AGENT_FILE=$(jq -r '.agent_file // empty' "$MARKER" 2>/dev/null || true)
  [ -z "$WORKFLOW" ] && WORKFLOW=$(jq -r '.workflow // empty' "$MARKER" 2>/dev/null || true)
  GATE_SUBAGENTS=$(jq -r '.gate_subagents // false' "$MARKER" 2>/dev/null || echo false)
fi
if [ -f "$MARKER" ] && [ -n "$AGENT_FILE" ] && [ -n "$ARMED_FLAG" ]; then
  # Drop the tamper-evidence flag: a marker-shaped copy inside .git (out of
  # casual reach), tagged with this session so a stale flag from a crashed
  # run can never gate an unrelated later session.
  jq -n --arg a "$AGENT_FILE" --arg w "$WORKFLOW" --arg g "$GATE_SUBAGENTS" --arg s "$SESSION_ID" \
    '{agent_file: $a, workflow: $w, gate_subagents: $g, session_id: $s}' > "$ARMED_FLAG" 2>/dev/null || true
fi
if [ -z "$AGENT_FILE" ] && [ -s "$ATTEMPTS_FILE" ]; then
  # Belt-and-braces: the marker is gone (e.g. rm'd via Bash mid-run — see the
  # README's named loopholes) but a previous block left evidence in the
  # attempts file (line 1 count, then agent_file/workflow/gate_subagents).
  # Keep gating from that evidence instead of exiting silently.
  AGENT_FILE=$(sed -n '2p' "$ATTEMPTS_FILE")
  [ -z "$WORKFLOW" ] && WORKFLOW=$(sed -n '3p' "$ATTEMPTS_FILE")
  GATE_SUBAGENTS=$(sed -n '4p' "$ATTEMPTS_FILE")
  [ "$GATE_SUBAGENTS" = "true" ] || GATE_SUBAGENTS="false"
fi
if [ -z "$AGENT_FILE" ] && [ -n "$ARMED_FLAG" ] && [ -s "$ARMED_FLAG" ] && [ -n "$SESSION_ID" ] \
   && [ "$(jq -r '.session_id // empty' "$ARMED_FLAG" 2>/dev/null)" = "$SESSION_ID" ]; then
  # Last line of defence: marker AND attempts file both gone, but this very
  # session armed a run — recover the definition from the flag in .git.
  AGENT_FILE=$(jq -r '.agent_file // empty' "$ARMED_FLAG" 2>/dev/null || true)
  [ -z "$WORKFLOW" ] && WORKFLOW=$(jq -r '.workflow // empty' "$ARMED_FLAG" 2>/dev/null || true)
  GATE_SUBAGENTS=$(jq -r '.gate_subagents // "false"' "$ARMED_FLAG" 2>/dev/null || echo false)
  [ "$GATE_SUBAGENTS" = "true" ] || GATE_SUBAGENTS="false"
fi

# No active smart-agent run in this session — nothing to gate.
[ -z "$AGENT_FILE" ] && exit 0
# Fan-out helper sub-agents are not gated unless the run opted in
# (marker: "gate_subagents": true, for runs delegated whole to one sub-agent).
[ "$EVENT" = "SubagentStop" ] && [ "$GATE_SUBAGENTS" != "true" ] && exit 0

PASSED=()
FAILURES=()
NONRETRY_FAILED=""
JUDGE_BROKEN=""
pass() { PASSED+=("$1"); }
fail() { FAILURES+=("[$1] FAIL — $2"); }

block() { # $1 = reason; bounded by the attempt counter
  local attempt
  [ "${#FAILURES[@]}" -eq 0 ] && FAILURES=("$1")
  attempt=$(( $(read_int "$ATTEMPTS_FILE") + 1 ))
  if [ -n "$NONRETRY_FAILED" ] || [ -n "$JUDGE_BROKEN" ] || [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
    finalize fail "$attempt"
    local why="retry budget exhausted (${attempt} attempts)"
    [ -n "$JUDGE_BROKEN" ] && why="the judge returned no verdict $MAX_JUDGE_FAILS stops in a row — judge infrastructure is broken (auth? PATH? see the failure detail), not the work"
    [ -n "$NONRETRY_FAILED" ] && why="eval '$NONRETRY_FAILED' is retry:false — broken, not steerable"
    jq -n --arg m "smart-agent gate: giving up — $why. Status recorded as FAIL in $STATUS_FILE; a human needs to look." \
      '{systemMessage: $m}'
    exit 0
  fi
  # Line 1 is the count; the rest lets the gate keep gating if the marker
  # is deleted mid-run (see recovery above).
  printf '%s\n%s\n%s\n%s\n' "$attempt" "$AGENT_FILE" "$WORKFLOW" "$GATE_SUBAGENTS" > "$ATTEMPTS_FILE"
  jq -n --arg r "$1" '{decision: "block", reason: $r}'
  exit 0
}

finalize() { # $1 = pass|fail, $2 = attempts used
  local fail_json="[]"
  [ "${#FAILURES[@]}" -gt 0 ] && fail_json=$(printf '%s\n' "${FAILURES[@]}" | jq -R . | jq -s .)
  jq -n --arg status "$1" --arg agent "$AGENT_FILE" --arg wf "$WORKFLOW" \
        --argjson attempts "$2" --argjson failures "$fail_json" \
        '{status: $status, agent: $agent, workflow: $wf, attempts: $attempts,
          failures: $failures, at: (now | todate)}' > "$STATUS_FILE"
  rm -f "$ATTEMPTS_FILE" "$MARKER" "$JUDGEFAIL_FILE" "$MESSAGE_FILE"
  [ -n "$ARMED_FLAG" ] && rm -f "$ARMED_FLAG"
}

# --- 0. parse + validate the definition -------------------------------------
DEF=$(python3 "$SCRIPT_DIR/validate.py" --json "$AGENT_FILE" 2>&1) || {
  # An invalid definition cannot be fixed by the worker (agent files are
  # frozen during runs) — block so the failure is loud, then fail out.
  block "smart-agent gate: the agent definition is invalid and must be fixed by a human before this run can pass:
$DEF"
}

if [ -z "$WORKFLOW" ]; then
  WORKFLOW=$(jq -r 'if (.workflows | length) == 1 then .workflows[0].id else "" end' <<<"$DEF")
  [ -z "$WORKFLOW" ] && block "smart-agent gate: $AGENT_FILE has several workflows and none was named — set \"workflow\" in $MARKER (or \$SMART_AGENT_WORKFLOW)."
fi

# --- 1. report + output contract ---------------------------------------------
REPORT_PATH=$(jq -r '.report.path' <<<"$DEF")
if [ ! -s "$REPORT_PATH" ]; then
  fail "report" "the run report at $REPORT_PATH is missing or empty — write it at exactly that path"
else
  MISSING=""
  while IFS= read -r item; do
    [ -z "$item" ] && continue
    grep -qF -- "$item" "$REPORT_PATH" || MISSING="$MISSING \"$item\""
  done < <(jq -r '.report.must_include[]?' <<<"$DEF")
  if [ -n "$MISSING" ]; then
    fail "report" "the report $REPORT_PATH must contain these strings verbatim:$MISSING"
  else
    pass "report"
  fi
fi

OC_KIND=$(jq -r --arg id "$WORKFLOW" '.workflows[] | select(.id == $id) | .output_contract.kind' <<<"$DEF")
OC_PATH=$(jq -r --arg id "$WORKFLOW" '.workflows[] | select(.id == $id) | .output_contract.path // empty' <<<"$DEF")
if [ "$OC_KIND" = "message" ]; then
  if [ -n "$LAST_MSG" ]; then pass "output-contract"; else
    fail "output-contract" "kind is 'message' but the final assistant message is empty — end the run with the deliverable message"
  fi
else
  CONTRACT_OUT=$(python3 "$SCRIPT_DIR/validate.py" --contract "$WORKFLOW" "$AGENT_FILE" 2>&1)
  if [ -n "$CONTRACT_OUT" ]; then fail "output-contract" "$CONTRACT_OUT"; else pass "output-contract"; fi
fi

# --- 2 + 3. evals ------------------------------------------------------------
# If the output contract did not hold there is nothing worth grading yet;
# evals run only against a materialized output (mirrors the old runner:
# Check before Judge).
if [ ! -s "$REPORT_PATH" ] || { [ "$OC_KIND" != "message" ] && [ ! -s "$OC_PATH" ]; }; then
  :
else
  N_EVALS=$(jq '.evals | length' <<<"$DEF")
  ARTIFACT_LIST="$REPORT_PATH"
  [ -n "$OC_PATH" ] && ARTIFACT_LIST="$OC_PATH, $REPORT_PATH"
  if [ "$OC_KIND" = "message" ] && [ -n "$LAST_MSG" ]; then
    # message contracts: persist the final assistant message (gate-owned,
    # overwritten from the hook input every stop) so evals grade the actual
    # deliverable, not just the worker's report about it. Script evals may
    # read it too; it is removed when the run ends.
    printf '%s\n' "$LAST_MSG" > "$MESSAGE_FILE"
    ARTIFACT_LIST="$MESSAGE_FILE (the run's final assistant message — the deliverable), $REPORT_PATH"
  fi
  JUDGE_BROKE=""
  JUDGE_OK=""
  i=0
  while [ "$i" -lt "$N_EVALS" ]; do
    EV=$(jq -c ".evals[$i]" <<<"$DEF")
    EID=$(jq -r '.id' <<<"$EV")
    EKIND=$(jq -r '.kind' <<<"$EV")
    RETRY=$(jq -r 'if .retry == false then "no" else "yes" end' <<<"$EV")

    if [ "$EKIND" = "script" ]; then
      CMD=$(jq -r '.cmd' <<<"$EV")
      OUT=$(bash -c "$CMD" 2>&1); RC=$?
      if [ "$RC" -eq 0 ]; then
        pass "$EID"
      else
        fail "$EID" "${OUT:-eval command exited $RC: $CMD}"
        [ "$RETRY" = "no" ] && NONRETRY_FAILED="$EID"
      fi
    else
      # judged: a fresh, read-only judge. --bare so the judge session runs
      # without hooks (no gate recursion) and with nothing but the prompt.
      # The prompt goes in on STDIN: --allowedTools is variadic and would
      # swallow a positional prompt argument (verified against the real CLI —
      # the positional form dies with "Input must be provided").
      CLAUDE="${CLAUDE_BIN:-claude}"
      if ! command -v "$CLAUDE" >/dev/null 2>&1; then
        fail "$EID" "judge unavailable: '$CLAUDE' not on PATH (set CLAUDE_BIN?)"
      else
        CRITERIA=$(jq -r '.criteria' <<<"$EV")
        PROMPT=$(cat "$SCRIPT_DIR/judge-prompt.md")
        PROMPT=${PROMPT//'{{CRITERIA}}'/$CRITERIA}
        PROMPT=${PROMPT//'{{REPORT_PATH}}'/$REPORT_PATH}
        PROMPT=${PROMPT//'{{ARTIFACTS}}'/$ARTIFACT_LIST}
        JUDGE_ERR=$(mktemp "${TMPDIR:-/tmp}/smart-agent-judge-err.XXXXXX")
        RAW=$(printf '%s' "$PROMPT" | "$CLAUDE" -p --bare --allowedTools "Read,Grep,Glob" 2>"$JUDGE_ERR")
        VERDICT=$(python3 -c '
import json, sys
raw = sys.stdin.read()
dec, best = json.JSONDecoder(), None
i = raw.find("{")
while i != -1:
    try:
        obj, _ = dec.raw_decode(raw[i:])
        if isinstance(obj, dict) and "pass" in obj:
            best = obj
    except ValueError:
        pass
    i = raw.find("{", i + 1)
print(json.dumps(best) if best is not None else "")
' <<<"$RAW")
        if [ -z "$VERDICT" ]; then
          ERR_TAIL=$(tail -c 300 "$JUDGE_ERR" 2>/dev/null | tr '\n' ' ')
          fail "$EID" "the judge returned no parseable {\"pass\": ...} verdict (judge stdout began: $(printf '%.160s' "$RAW") | stderr ended: ${ERR_TAIL:-<empty>}). This is usually transient — finish again to re-run the judge."
          JUDGE_BROKE=1
        elif [ "$(jq -r '.pass' <<<"$VERDICT")" = "true" ]; then
          pass "$EID"
          JUDGE_OK=1
        else
          STEER=$(jq -r '.steering // empty' <<<"$VERDICT")
          fail "$EID" "${STEER:-judged criteria not met (judge gave no steering)}"
          [ "$RETRY" = "no" ] && NONRETRY_FAILED="$EID"
          JUDGE_OK=1
        fi
        rm -f "$JUDGE_ERR"
      fi
    fi
    i=$((i + 1))
  done
  # A judge that returns nothing parseable is infrastructure failure, not the
  # worker's fault — retrying the worker can't fix it. Allow one transient
  # miss; give up (status fail, human needed) after MAX_JUDGE_FAILS stops in
  # a row. A stop where every judge answered resets the counter.
  if [ -n "$JUDGE_BROKE" ]; then
    JF=$(( $(read_int "$JUDGEFAIL_FILE") + 1 ))
    if [ "$JF" -ge "$MAX_JUDGE_FAILS" ]; then
      JUDGE_BROKEN=1
    else
      echo "$JF" > "$JUDGEFAIL_FILE"
    fi
  elif [ -n "$JUDGE_OK" ]; then
    rm -f "$JUDGEFAIL_FILE"
  fi
fi

# --- 4. verdict ---------------------------------------------------------------
if [ "${#FAILURES[@]}" -eq 0 ]; then
  finalize pass "$(( $(read_int "$ATTEMPTS_FILE") + 1 ))"
  exit 0
fi

ATTEMPT_NOW=$(( $(read_int "$ATTEMPTS_FILE") + 1 ))
N_FAIL=${#FAILURES[@]}
N_TOTAL=$(( N_FAIL + ${#PASSED[@]} ))
REASON="Smart-agent gate (attempt $ATTEMPT_NOW of $MAX_ATTEMPTS): this run failed $N_FAIL of $N_TOTAL checks. Fix ALL of the following, change nothing else, then finish again:

$(printf '%s\n' "${FAILURES[@]}")"
if [ "${#PASSED[@]}" -gt 0 ]; then
  REASON="$REASON

(Checks you passed: $(printf '%s, ' "${PASSED[@]}" | sed 's/, $//'). Don't regress them.)"
fi
block "$REASON"

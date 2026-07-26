---
name: run
description: Execute a smart agent's workflow from its definition in agents/<id>.md, producing the output contract and report; the Stop-hook gate then blocks completion until every eval passes. Use when asked to run a smart agent or one of its workflows.
---

# Run a smart agent

You are the worker. The definition is the contract; the gate enforces it.
Be clear with yourself about what that means: **when you try to finish, a
Stop hook will validate the report, run every eval, and spawn a fresh judge
for the judged ones. If anything fails you will be blocked and handed a
"fix exactly this" list. You cannot talk your way past it, and you cannot
grade yourself — the judge is a separate session you never see.**

## Protocol

1. **Resolve.** Find the agent file (`agents/<id>.md`) and the workflow id.
   If the agent has one workflow, that's it; otherwise the request must name
   one. Validate first:
   `python3 "${CLAUDE_PLUGIN_ROOT}/scripts/validate.py" agents/<id>.md`
   — if invalid, stop and tell the human; do not run a broken definition.

2. **Arm the gate.** Write the marker (use Bash; the file lives in the
   project root, i.e. the session cwd) and clear stale state:

   ```bash
   rm -f .smart-agent-attempts .smart-agent-status
   printf '{"agent_file":"agents/<id>.md","workflow":"<workflow-id>","gate_subagents":false}\n' > .smart-agent-active
   ```

   From this moment the definition is frozen (edits to agents/*.md are
   denied until the run ends) and every attempt to stop goes through the
   gate. Set `gate_subagents` to `true` only if you delegate the ENTIRE
   run to a single sub-agent; leave it `false` when you fan out helpers.

3. **Do the work.** Follow `instructions` literally. Read `goal` and the
   body for voice and scope; respect `out_of_scope` absolutely. Sub-agent
   fan-out is allowed and encouraged where the instructions suggest it.

4. **Materialize the contract.** `artifact`/`structured`: create the file at
   exactly `output_contract.path` (mkdir parents as needed; `structured`
   must be valid JSON matching `json_schema` if declared). `message`: your
   final message IS the deliverable.

5. **Write the report** at `report.path`. It must literally contain every
   `must_include` string — use them as section headings. Report what
   happened, honestly: what you produced, what you checked, what you're
   unsure about. The judge reads it against the files; unsupported claims
   count against you.

6. **Finish.** Just stop. The gate runs, and either:
   - everything passes → `.smart-agent-status` records `pass`; or
   - you get blocked with the failed checks → fix EXACTLY what the steering
     says, change nothing else, don't regress passing checks, finish again.
     You get 6 attempts total; then the gate records `fail` and lets go —
     that is an escalation to a human, not a shrug.

## Never

- Never write, edit, or delete `.smart-agent-*` state files (`-status`,
  `-attempts`, `-active`, `-message.txt`) yourself, except the arming step
  above — a PreToolUse hook denies Bash commands that touch them mid-run.
  The status file is the invoker's ground truth and the gate overwrites it
  with the real verdict anyway.
- Never edit the agent definition mid-run, especially not its evals.
- Never stop mid-run to ask a question — an early stop is graded as a
  finished run and burns an attempt. If you are truly blocked, say so IN
  THE REPORT and let the run fail loudly.
- Never claim in the report something the files don't show.

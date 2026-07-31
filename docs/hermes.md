# Using the kit on Hermes (hardened advisory tier)

Hermes runs SKILL.md skills and can attach them to cron/webhook entry
points — but it has **no hooks and no tool interception**. Nothing can
*block* a model that skips an eval or ignores a failed verdict. That part
never changes. But "fresh read-only judge" is NOT just approximate on
Hermes — `delegate_task` gives you a real isolated-context child, and you
can pin it to a **different model/provider** than the runner. That closes
self-enhancement bias for real. Use `skills/hermes-run/SKILL.md` (not the
Claude Code `skills/run/SKILL.md`) as the actual run protocol — it has the
full delegate_task-judge + devil's-advocate-critic + auditor-cron protocol.

## Setup

1. Copy into the Hermes skills directory as one skill folder:
   `SCHEMA.md`, `scripts/validate.py`, `agents/`, and
   `skills/hermes-run/SKILL.md` as the run protocol.
2. Attach the skill to every cron/webhook you create, so each scheduled
   run starts with the schema, the validator, and the protocol in context.
3. Definitions still validate for real — `python3 validate.py agents/<id>.md`
   is deterministic anywhere. Authoring rules (human evals, the
   scheduled-workflow confirm) carry over verbatim.

## What degrades, exactly

| Kit mechanism | On Hermes |
|---|---|
| Stop-hook gate | gone — delivery-gating is a request, not a rule |
| Fresh read-only judge | real, via `delegate_task` + model pin — different model family, zero shared context |
| Devil's-advocate critic | added structurally: separate `delegate_task` leaf whose sole mandate is to argue against the finding |
| PreToolUse file protection | gone |
| `.smart-agent-status` ground truth | worker-written, therefore a claim — mitigated by requiring a judge JSON block in the report before writing `Gate: passed` |
| Steered retry | prompt-level, with an explicit iteration cap (2 rounds) that escalates to the human on cap, not a silent ship |
| Schema + validator + report shape | fully intact |

## The auditor cron (mandatory, not optional, on this tier)

Add one Hermes cron (`no_agent: true`, script mode, silent-on-clean) that
runs after your agents: it reads each agent's `report.path`, checks
`must_include` strings, artifact existence, and a `Gate:` line with a
judge JSON block behind it (mechanical, scriptable), and messages you
about anything missing. It can't prevent a bad run; it makes a silent one
impossible — which is the part of the discipline worth the most now that
the judge step is real but still self-attested by the worker's own report.

Also inherited from Hermes itself: fresh session per cron (no history), no
retries, a serial scheduler that can silently skip overlapping jobs.

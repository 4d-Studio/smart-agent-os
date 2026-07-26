# Using the kit on Hermes (advisory tier)

Hermes runs SKILL.md skills and can attach them to cron/webhook entry
points — but it has **no hooks and no tool interception**. Nothing can
*block* a model that skips an eval or ignores a failed verdict. On Hermes
this kit is a discipline the model is asked to follow, roughly 80% of the
runner with 0% of the guarantee. Say that out loud before trusting it.

## Setup

1. Copy into the Hermes skills directory as one skill folder:
   `SCHEMA.md`, `scripts/validate.py`, `agents/`, and a `SKILL.md` that is
   the run protocol (adapt `skills/run/SKILL.md`; drop the marker/gate
   steps — there is no gate — and instead instruct: "after writing the
   report, run each script eval yourself and paste each command's exit
   code into the report; if any failed, fix and re-run before finishing").
2. Attach the skill to every cron/webhook you create, so each scheduled
   run starts with the schema, the validator, and the protocol in context.
3. Definitions still validate for real — `python3 validate.py agents/<id>.md`
   is deterministic anywhere. Authoring rules (human evals, the
   scheduled-workflow confirm) carry over verbatim.

## What degrades, exactly

| Kit mechanism | On Hermes |
|---|---|
| Stop-hook gate | gone — delivery-gating is a request, not a rule |
| Fresh read-only judge | approximate — ask for a fresh session; can't prevent self-grading |
| PreToolUse file protection | gone |
| `.smart-agent-status` ground truth | worker-written, therefore a claim |
| Steered retry | prompt-level ("re-run evals before finishing") |
| Schema + validator + report shape | fully intact |

## The auditor cron (recommended floor)

Add one Hermes cron that runs after your agents: it reads each agent's
`report.path`, checks `must_include` strings and artifact existence
(mechanical, scriptable), and messages you about anything missing. It
can't prevent a bad run; it makes a silent one impossible — which is the
part of the discipline worth the most.

Also inherited from Hermes itself: fresh session per cron (no history), no
retries, a serial scheduler that can silently skip overlapping jobs.

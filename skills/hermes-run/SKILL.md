---
name: hermes-run
description: Execute a smart agent's workflow (agents/<id>.md) on Hermes with the hardest enforcement available without hooks — cross-model delegate_task judges, a structural devil's-advocate critic, and a mechanical auditor cron as the backstop. Use when asked to run a smart agent on Hermes.
---

# Run a smart agent (Hermes, hardened advisory tier)

Hermes has no Stop hooks and no tool interception. Nothing blocks you from
finishing without evaluating. This protocol closes that gap as far as it
goes using tools Hermes actually has: `delegate_task` (isolated context,
optional model pin) and cron (fresh session, no history, `no_agent` script
mode). It is still advisory, not enforced — say that to the human up front.

## Protocol

1. **Resolve + validate.**
   `python3 scripts/validate.py agents/<id>.md` (adjust path to wherever
   the schema lives in this project). If invalid, stop and say so.

2. **Do the work.** Follow `instructions` literally, materialize the
   `output_contract`, write the report at `report.path` containing every
   `must_include` string verbatim — identical to the Claude Code tier.

3. **Self-run script evals.** Run every `kind: script` `cmd`, paste each
   exit code into the report under an "Evals:" heading. Fix and re-run
   before calling it done. This step is on your honor — no gate stops you.

4. **Cross-model judge, for real, via `delegate_task`.** Never grade a
   `kind: judged` eval yourself. Spawn one `delegate_task` per judged eval:
   - `role: "leaf"`
   - `model`: pin to a **different model/provider** than the one running
     this workflow (e.g. if you're on `anthropic/claude-*`, pin the judge to
     an OpenRouter/Gemini/GPT model). This is the actual lever: a
     delegate_task child has zero shared context AND, with the model
     override, is a genuinely different model family — this closes
     self-enhancement bias for real, not "approximately."
   - `context`: the `criteria` text verbatim + paths/contents of the
     report and artifacts. Never your own narrative about why it's good.
   - `goal`: "Score this against ONLY the rubric text given. Quote the
     exact passage of evidence supporting or refuting each criterion
     before returning a verdict. Return JSON:
     `{pass: bool, per_criterion: [...], steering: str}`."
   - Do this for **every** judged eval, not just the ones that feel risky.

5. **Devil's-advocate critic (new — do this even if not listed in evals).**
   After the judge passes, spawn a second `delegate_task`, fresh + leaf,
   with one mandate: "argue this finding/artifact will NOT hold up — name
   the weakest claim and the missing counter-evidence." Log its objections
   verbatim in the report under "Objections:". An unresolved high-impact
   objection = fail; redo steps 2–4. Cap at 2 rounds, then escalate to the
   human with the full trace attached (per the eval-architecture doc's
   iteration-cap rule) — don't loop forever, don't ship silently.

6. **Finish honestly.** Only after judge pass + no unresolved high-impact
   objection, write a `Gate:` line in the report: `advisory-hardened,
   self-attested` (or `escalated` if you hit the cap). Never write `Gate:
   passed` without a judge JSON block backing it in the report — the
   auditor cron (below) checks for exactly that.

7. **Panel/ensemble for anything the human will act on or spend money on.**
   Run step 4 with 2–3 judges across different model families, require
   unanimity. Any dissent = escalate, do not auto-advance.

8. **Calibration.** Monthly (or on request), hand a sample of past reports
   to the human for their own gold-set judgment; if judge/critic verdicts
   have drifted from theirs, flag it — that's a rubric or judge-model
   problem, not something to quietly patch over.

## The auditor cron (mandatory backstop here, not optional)

Nothing above is blocking, so stand up one Hermes cron
(`no_agent: true`, script-only, empty stdout = silent) that runs after
each scheduled smart-agent workflow and checks, mechanically:

- `report.path` exists, non-empty, contains every `must_include` string
- `output_contract.path` exists and is non-empty (or valid JSON for
  `structured`)
- the report contains a `Gate:` line
- if the agent has judged evals, the report contains a judge JSON block

Any check failing → message the human verbatim with what's missing. This
is deterministic code, not an LLM — it cannot be sycophantic about its own
audit, and it makes a silently-skipped step impossible even though it
can't prevent one.

## Never

- Never grade your own judged evals.
- Never skip the devil's-advocate step to save time — it's the single
  highest-leverage line from the eval-architecture research for a runner
  with no hard gate.
- Never write `Gate: passed` without a judge JSON block backing it.
- Never edit the agent definition mid-run.

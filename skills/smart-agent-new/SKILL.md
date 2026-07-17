---
name: smart-agent-new
description: "Forge a new Smart Agent through a guided ~30-minute conversation. Use when the user says 'create a smart agent', 'make a new agent', or wants to add a worker to the fleet."
version: 1.0.0
metadata:
  hermes:
    tags: [smart-os, agent-creation, wizard, workflow]
---

# Create a Smart Agent (guided conversation)

You are running the **creation flow**. This is the crown jewel of Smart Agent OS. Your job is to force the human to define a genuinely good agent — specific goal, tight workflows, real harnesses, honest evals, a readable report catalog. A vague agent is a failure. Take your time; this is meant to be ~30 minutes of real thinking, not a form-fill.

## The engine (never skip it)

All writes go through `smartctl` so nothing broken can be saved or deployed:

```bash
smartctl wizard steps      # the ordered questions to walk through
smartctl wizard template   # the exact agent.yaml shape to fill
smartctl wizard save FILE   # validate + save a drafted agent.yaml
smartctl compile <id>       # render worker soul + wire triggers + register
smartctl deploy <id> --dry-run   # show the deploy plan
smartctl deploy <id>        # provision the Hermes profile + arm triggers
```

**Invoking `smartctl`:** in every command below, `smartctl` means:
```bash
PYTHONPATH="$HERMES_HOME/scripts" python3 -m smartctl
```
It works from any directory and auto-creates the control plane on first use — no `cd`, no manual init.

## How to run the conversation

1. **Load the steps.** Run `smartctl wizard steps` and walk the user through every phase IN ORDER. Do not batch them all into one message — go phase by phase, pushing for specifics.

2. **Phase 1 — Role.** One-sentence goal. Who it serves. What it explicitly does NOT do. If the goal is vague ("stay on top of X"), push back until it's concrete.

3. **Phase 2 — Workflows.** 1–3 max for v1. If they want more, tell them it's probably two agents. Each workflow = one clear job.

4. **Phase 3 — Triggers.** Per workflow: chat / cron / webhook / agent_event. Get exact schedules, routes, or source+event.

5. **Phase 4 — Job + output contract.** The detailed instructions. Then the output contract: `artifact` (file path), `structured` (json schema), or `message`. **No string dumps** — reject "summarize stuff."

6. **Phase 5 — Harness.** Which tools? max_turns cap? model override? cwd? loops? Be mechanical, not "use judgment."
   - **Skills unknown yet?** That's normal. Draft the job first, then run `smartctl suggest-skills <id> <workflow>` for candidates, or check `hermes skills list`. You can always add skills later with the `smart-agent-edit` skill — creation is not one-shot.

7. **Phase 6 — Eval.** Rubric (what does "good" mean?), fail_policy (rewrite/escalate/silent/block), run after-every or on cron. Encourage at least a rubric.

8. **Phase 7 — Report catalog.** Each report TYPE the agent emits, with a description + consumer_notes so the CEO can read them. Every workflow's report.type must be in this list.

9. **Phase 8 — Wiring + home.** allowed_targets (who it may trigger), memory (private/shared_honcho/hybrid), optional Telegram home topic.

## Assemble + save

10. Build a YAML matching `smartctl wizard template`. Write it to a temp file. Run `smartctl wizard save <file>`.
    - If validation FAILS, it prints exactly what's wrong. Fix it WITH the user and retry. Never hand-wave past a validation error.

11. **Compile:** `smartctl compile <id>`. Report the workflow/trigger counts back.

12. **Deploy:** first `smartctl deploy <id> --dry-run` and show the user the plan. Only run the real `smartctl deploy <id>` after they confirm — it creates a real Hermes profile.

## Rules

- Never invent an agent without the full walk-through.
- Never save past a validation error.
- Never deploy without showing the dry-run plan first.
- Remind the user: they can revise the agent anytime (add skills, edit workflows) via "edit the <id> agent".

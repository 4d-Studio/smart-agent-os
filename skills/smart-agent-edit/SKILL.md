---
name: smart-agent-edit
description: "Revise an existing Smart Agent — add skills, change a workflow, add a report type, adjust the harness. Use when the user says 'edit the X agent', 'add a skill to X', 'change X's workflow'. Every edit re-validates and recompiles."
version: 1.0.0
metadata:
  hermes:
    tags: [smart-os, agent-edit, reconcile, workflow]
---

# Edit / reconcile a Smart Agent

Agents are **not one-shot**. When you first build a workflow you often don't yet know which skills it needs — draft it, run it, then come back and add them. The `agent.yaml` is the source of truth; every edit re-validates and recompiles so the live agent always matches its definition.

## Commands

```bash
# add / remove agent-level skills (then auto-reconciles)
python3 -m smartctl edit add-skill <id> <skill> [<skill>...]
python3 -m smartctl edit remove-skill <id> <skill> [<skill>...]

# add tools to a specific workflow's harness
python3 -m smartctl edit add-tool <id> <workflow> <tool> [<tool>...]

# extend the report catalog
python3 -m smartctl edit add-report <id> <type> "<description>" --notes "<consumer_notes>"

# set any dotted field (workflow fields addressed as workflows.<wf_id>.<path>)
python3 -m smartctl edit set <id> goal.out_of_scope "..."
python3 -m smartctl edit set <id> workflows.main.harness.max_turns 40

# replace or add a whole workflow from a YAML fragment
python3 -m smartctl edit replace-workflow <id> /path/to/workflow.yaml

# force a re-validate + recompile (after manual yaml edits)
python3 -m smartctl edit reconcile <id>

# figure out what skills a workflow probably needs
python3 -m smartctl suggest-skills <id> <workflow>
```

## Workflow

1. Confirm what the user wants to change and on which agent/workflow.
2. Run the appropriate `edit` command. Each one automatically re-validates and recompiles.
3. **If the edit leaves the agent invalid**, the engine says so and marks it `invalid`. It will NOT deploy until fixed. Walk the user through fixing it, then it reconciles clean.
4. If the agent was already deployed, the engine prints a redeploy plan (dry-run). Confirm with the user before applying.

## The "I don't know what skills I need yet" flow

This is expected and supported:
1. Create the agent with the job defined but few/no skills.
2. Do a dry run or first real run.
3. See what it reached for or lacked.
4. `smartctl suggest-skills <id> <workflow>` for candidates, or `hermes skills list`.
5. `smartctl edit add-skill <id> <skill>` — reconciles automatically.

## Rules

- Never hand-edit the control plane's MANIFEST or generated souls — the compiler owns them. Edit the definition, then reconcile.
- Never leave an agent in `invalid` state deployed. Fix or roll back.

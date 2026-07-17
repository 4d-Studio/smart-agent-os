---
name: smart-agent-registry
description: "Read the fleet — list agents, show the org map, check status and pass rates, pause/resume agents. Use when the user asks 'how's the fleet', 'what agents do I have', 'show the org', 'pause X'."
version: 1.0.0
metadata:
  hermes:
    tags: [smart-os, registry, fleet, status, ceo]
---

# Fleet registry

The control plane under `SMART_OS_HOME` (default `~/.smart-os`) holds every agent's definition, status, and the derived org map.

## Commands

> `smartctl` = `PYTHONPATH="$HERMES_HOME/scripts" python3 -m smartctl` — works from any directory, auto-inits on first use.

```bash
smartctl status          # fleet summary: agents, workflows, pass rates, modules
smartctl list            # bare list of agents + state
smartctl rebuild         # regenerate MANIFEST.json from definitions (rarely needed)
```

Read directly for detail:
- `~/.smart-os/MANIFEST.json` — machine-readable org (every agent's public view).
- `~/.smart-os/ceo/org.md` — human-readable org map.
- `~/.smart-os/ceo/SYSTEM.md` — how to read each agent's report types (CEO cockpit).
- `~/.smart-os/agents/<id>/agent.yaml` — full definition of any agent.
- `~/.smart-os/agents/<id>/status.json` — state, runs, passes, last report.

## Answering common questions

- **"How's the fleet?"** → run `smartctl status`, then read `ceo/org.md` and summarize top-down: what exists, pass rates, anything in `invalid` or `fail` state.
- **"What can agent X do?"** → read its `agent.yaml`; describe goal + workflows + triggers + report types.
- **"Show the org"** → read `ceo/org.md`.
- **"Pause X"** → set its status state and stop its triggers (for v0, pause its Hermes profile crons/gateway; note this in status). A clean pause command may be added later.

## Rules

- Everything here is derived — never hand-edit MANIFEST or org.md. To change an agent, use `smart-agent-edit`.
- Report state honestly: if an agent is `invalid` or hasn't run, say so.

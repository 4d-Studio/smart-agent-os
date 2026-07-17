---
name: smart-agent-report
description: "Read what agents have produced — their report envelopes, interpreted via each agent's report catalog. Use when the user says 'show me X's reports', 'what did X find', 'latest output from X'."
version: 1.0.0
metadata:
  hermes:
    tags: [smart-os, reports, ceo, output]
---

# Read agent reports

Every workflow run emits one **report envelope** (JSONL) to `~/.smart-os/reports/<agent>/<workflow>.jsonl`. Each report has a `type` that maps to the agent's **report catalog**, which tells you how to interpret it.

## Commands

> `smartctl` = `PYTHONPATH="$HERMES_HOME/scripts" python3 -m smartctl` — works from any directory, auto-inits on first use.

```bash
smartctl reports <agent>            # last 10 reports, interpreted via catalog
smartctl reports <agent> --limit 25 # more
```

This prints, per report: timestamp, workflow, type, status, the catalog's meaning of that type, the first line of the report text, any eval verdict, and artifacts.

## How to read them (CEO mode)

1. The **catalog** (in the agent's `agent.yaml` under `reports:`) defines each `type` with a `description` and `consumer_notes`. The `consumer_notes` tell you how to act on that type.
2. `ceo/SYSTEM.md` aggregates every agent's catalog — read it to know the whole fleet's report vocabulary.
3. Prioritize: `fail` status and failed evals first, then `escalation`-type reports, then routine `run_summary`.

## The event bus

`~/.smart-os/events/bus.jsonl` logs every report as an event (`<source>.<workflow>` + `on: report.<status>`). Downstream agents subscribe to these via `agent_event` triggers — this is how agents coordinate without a shared task board.

## Recording (for workflow runs)

A worker workflow logs its result with:
```bash
smartctl record /path/to/envelope.json
```
The engine rejects any report whose `type` isn't in the agent's catalog, updates the rolling pass rate, and emits the coordination event.

## Rules

- Interpret every report through its catalog meaning — don't guess.
- Surface fails and escalations to the human proactively.

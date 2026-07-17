# Smart Agent OS

A workflow-first operating system for [Hermes Agent](https://hermes-agent.nousresearch.com). Turns one sloppy mega-agent into a fleet of **Smart Agents** — specialized, testable, workflow-driven units that actually do their jobs well.

> **Just want to get running?** → **[`QUICKSTART.md`](./QUICKSTART.md)** — 0→1 in 5 minutes (install, keys, BotFather, first agent).

> **Installing this with an AI agent?** Point it at **[`AGENT_INSTALL.md`](./AGENT_INSTALL.md)** and say *"install this."* Read the warnings there first.

> **The canonical definition of a Smart Agent** — its shape, rules, coordination, and self-editing — lives in **[`SMART_AGENT_SPEC.md`](./SMART_AGENT_SPEC.md)**. Every agent in the fleet points to that one document.

---

## The problem it solves

A single Hermes agent asked to "do everything" degrades into a mega-channel of slop: random crons nobody audits, tasks that half-happen, no quality bar, no way for a manager agent to know what's going on.

Smart Agent OS fixes this by making the **workflow** — not the agent — the atomic unit.

## What a Smart Agent is

A first-class definition with a strict shape:

- **Goal** — one sentence, who it serves, what's out of scope
- **Skills** — the tools it's allowed to use
- **Workflows** — the important part. Each workflow owns:
  - a **description**
  - one or more **triggers** (chat · cron · webhook · agent-event)
  - a mechanical **harness** (tools, model, loops, limits, cwd)
  - a **job** (exact task + output contract)
  - a required **report** every run emits
  - an optional **eval** that can block, rewrite, or escalate
- **Report catalog** — generic, described report types so a CEO agent knows how to read each output
- **Exposed definition** — other agents can read exactly what this agent is and does

## How you use it

You **chat**. There is no CLI to memorize.

- *"Create a new smart agent"* → a guided ~30-minute conversation that forces you to define the agent well, then compiles and deploys it.
- *"How's the fleet doing?"* → reads the manifest, summarizes agents and pass rates.
- *"Show me the scout's latest reports"* → reads report envelopes and explains them.

Under the hood a deterministic engine (`smartctl`) does the writing, validating, compiling, and deploying — so the agent can't hallucinate a broken agent into existence. Chat is the surface; the engine is the guardrail.

## Architecture

```
you (chat) → smart-os kernel agent → smartctl engine
                                        ├── agents/<id>/agent.yaml   (definitions)
                                        ├── MANIFEST.json            (the org)
                                        ├── reports/                 (jsonl envelopes)
                                        └── events/                  (the coordination bus)
```

- **No kanban / shared board.** Agents coordinate by event: one workflow finishes → emits a report → optionally triggers the next agent's workflow.
- **Meta directory** is the nervous system: every agent's definition, state, and reports live here, readable by the CEO agent.
- **Modules** (off by default): Honcho memory, a knowledge-vault adapter, a dashboard.

## What survives an update

Framework code lives in the Hermes profile (updatable via `hermes profile update`). Your agent definitions and reports live in `SMART_OS_HOME` (default `~/.smart-os`) and are **never** touched by updates.

## Exposing a control endpoint (optional, per-install secret)

smart-os ships **no** HTTP server — you chat with it. But if you (or a sibling
deployment) ever put a control endpoint in front of it (e.g. a FastAPI `/exec`),
**do not reuse your model key as the endpoint password.** Reusing
`OPENROUTER_API_KEY` as the auth token leaks your model credits to anyone who
can call the endpoint and couples two unrelated trust domains.

Instead, give each deployment its own random secret:

```bash
# generate a fresh secret for this deployment
python3 scripts/gen_exec_secret.py        # or: openssl rand -hex 32
# then put it in .env
SMART_OS_EXEC_SECRET=<the value>
```

Your endpoint checks the caller's token against `SMART_OS_EXEC_SECRET`. It's
**optional and off by default** — leave it blank if you expose nothing. See
`.env.EXAMPLE` for the full note.

## Status

v0 — experimental. Install into a **fresh, throwaway profile** first. See `AGENT_INSTALL.md`.

## License

MIT

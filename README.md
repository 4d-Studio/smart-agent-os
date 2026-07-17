# Smart Agent OS

A workflow-first operating system for [Hermes Agent](https://hermes-agent.nousresearch.com). Turns one sloppy mega-agent into a fleet of **Smart Agents** — specialized, testable, workflow-driven units that actually do their jobs well.

> **Just want to get running?** → **[`QUICKSTART.md`](./QUICKSTART.md)** — 0→1 in 5 minutes (install, keys, BotFather, first agent).

> **Installing this with an AI agent?** Point it at **[`AGENT_INSTALL.md`](./AGENT_INSTALL.md)** and say *"install this."* Read the warnings there first.

> **The canonical definition of a Smart Agent** — its shape, rules, coordination, and self-editing — lives in **[`SMART_AGENT_SPEC.md`](./SMART_AGENT_SPEC.md)**. Every agent in the fleet points to that one document.

---

## The problem it solves

Out of the box, when you spin up an agent to do a real-world job — a marketing
agent, a research scout, an ops monitor — it is **not actually equipped to do
that job well.** You get:

- **A cron and a prayer.** You wire up one scheduled task, but there's no
  structure for identifying the *other* triggers the job actually needs, or for
  reasoning about when the agent should act.
- **No reliable shape.** Two agents you build a month apart have nothing in
  common structurally. Nothing is inspectable, comparable, or reusable.
- **No way to evaluate performance.** The agent produces output and you have no
  systematic way to know if it was any good, catch regressions, or improve it.
- **Under-loved workflows.** The hardest failure: the harness ends up *inferring*
  what work needs to happen at runtime. The agent guesses at its own job. That's
  where quality dies — an agent improvising its task instead of executing a
  precise, human-authored one.

The fix is to **invert who owns the workflow.** The workflow is not something the
agent infers — it is something **you** define, exactly and in advance, and then
equip with the specific skills needed to do it in the real world. Smart Agent OS
makes the **workflow** the atomic unit and forces every agent into a defined,
inspectable **shape**. That shape does four things at once:

1. **Forces usefulness** — you can't create a vague agent; you must be exact about
   what it does, how it's triggered, and what "done" produces.
2. **Makes it predictable over time** — the agent's structure and place in the
   filesystem are explicit and stable, not emergent.
3. **Makes it evaluable** — every workflow can carry a quality gate, so
   performance is measured, not assumed.
4. **Makes it composable** — because every agent shares the same shape and reports
   in a predictable way, agents can reliably read, trigger, and **manage other
   agents.** This is what lets you build a real org of agents, not a pile of
   scripts.

Smart Agents are fully **general** — you can build one to do anything — but they
are general *in a predictable shape*, which is exactly what makes cross-agent
coordination and agent-managing-agent structures possible.

## What a Smart Agent is — the full structure

A Smart Agent is a first-class **definition** (`agent.yaml`) with a strict,
schema-enforced shape. The canonical, always-authoritative version of this lives
in **[`SMART_AGENT_SPEC.md`](./SMART_AGENT_SPEC.md)**; what follows is the
working explanation.

### The agent envelope

| Field | What it is | Why it's forced |
|---|---|---|
| **`id`** | lowercase slug; also its Hermes profile name | The agent is a real, isolated Hermes profile — its own process, memory, model, skills. Not a script. |
| **`goal`** | `statement` (one sentence) · `serves` (who consumes its output) · `out_of_scope` (explicit boundary) | Narrowness is the point. An agent that "does everything" is the failure mode this prevents. |
| **`skills`** | the Hermes skills it may load | The concrete real-world capabilities — this is how a workflow is *equipped* to actually do the task, not just describe it. |
| **`memory`** | `private` · `shared_honcho` · `hybrid` | How it remembers across runs. |
| **`home_topic`** | optional Telegram thread it speaks in | Its chat surface, if it has one. |
| **`allowed_targets`** | other agent ids it's allowed to trigger / edit | The permission boundary for agent-manages-agent. Empty = it touches no one. |
| **`reports`** | the report **catalog** (see below) | So any manager/CEO agent knows how to read this agent's output. |
| **`workflows`** | 1..N workflows | The actual work. Everything above exists to serve these. |

### The workflow — the atomic unit

A workflow is not a task description the agent interprets. It is a **complete,
self-contained specification of one job**, human-authored and exact. Each
workflow *owns* everything it needs:

- **`description`** — one line: what this workflow does.
- **`triggers`** — how it fires. One or more of:
  - `chat` — manual, or on mention
  - `cron` — with a `schedule` (`0 9 * * *`, `every 2h`)
  - `webhook` — with a `route` (external event)
  - `agent_event` — with a `source` agent + `on: report.success|partial|fail|any` (another agent's output wakes it)
  - **Triggers live INSIDE the workflow.** A cron is never a loose global thing — it belongs to the workflow it fires. This is what kills the "random crons nobody audits" problem.
- **`harness`** — the mechanical environment, stated explicitly (never "use good
  judgment"): `tools` it's allowed, optional `model` override, `max_turns`,
  optional `cwd`, `scripts`, and `loops` (`max_iterations` + `until`).
- **`job`** — the heart: `instructions` (the exact, detailed steps — the
  human-authored work definition) + an **`output_contract`** declaring what
  "done" produces: `artifact` (a file at a path), `structured` (JSON matching a
  schema), or `message`. **String-dump outputs are forbidden** — every job has a
  typed result.
- **`report`** — every run emits one; its `type` must exist in the agent's
  catalog. This is how output stays predictable and machine-readable.
- **`eval`** *(optional)* — a quality gate: a `rubric` (what "good" means) and a
  `fail_policy` — `rewrite` (fix it and re-run), `escalate` (flag a human),
  `silent` (log only), or `block` (refuse to ship). Runs after `every` output or
  on a `cron`. This is the performance-evaluation layer most agent setups
  completely lack.

### The report catalog

Reporting is deliberately generic so any manager agent can read any worker's
output without a rigid cross-agent schema:

- The agent-level `reports:` catalog lists each report **`type`** with a
  `description` and `consumer_notes` (how to interpret and act on it).
- Every workflow's `report.type` must be one of the catalog types.
- Each run writes a **report envelope** (JSONL) to
  `SMART_OS_HOME/reports/<agent>/<workflow>.jsonl` — status, text, artifacts,
  metrics, and any eval verdict. A CEO/kernel agent reads the catalog to know how
  to interpret each type.

### Annotated example — a real marketing agent

Instead of "one cron that posts sometimes," the same job as a Smart Agent:

```yaml
id: scout                                   # its own Hermes profile
goal:
  statement: "Surface high-signal competitor moves in the AI-research space daily."
  serves: "the ceo agent + Ian, for GTM decisions"
  out_of_scope: "no posting, no outreach — read/analyze only"
skills: [x-twitter, research-craft, arxiv]  # equipped to actually do the work
allowed_targets: [analyst]                  # may wake the analyst agent
memory: hybrid

reports:                                    # the catalog managers read
  - type: competitor_digest
    description: "Ranked competitor moves with why-it-matters."
    consumer_notes: "ceo escalates anything tagged 'threat' to Ian."

workflows:
  - id: daily_sweep
    description: "Scan tracked competitors + arxiv for material moves."
    triggers:
      - { type: cron, schedule: "0 8 * * *" }   # the alarm clock — one of several possible
      - { type: chat, when: mention }           # ...but you can also just ask it
    harness:
      tools: [web, x_search, file]
      max_turns: 40
    job:
      instructions: >
        1. Pull the tracked-handle list. 2. For each, fetch last-24h posts.
        3. Cross-ref arxiv for new papers by the same orgs. 4. Rank by
        materiality. 5. Write the digest with a why-it-matters line each.
      output_contract:
        kind: artifact
        path: "reports/scout/digest-{date}.md"      # typed output, not a string dump
    report:
      type: competitor_digest
    eval:                                          # the quality gate most setups lack
      rubric:
        - "every item has a source link"
        - "materiality ranking is justified, not arbitrary"
      fail_policy: rewrite
```

That agent has a *shape*: a clear goal, real skills, an exactly-specified job with
a typed output, a quality gate, and — via `agent_event` triggers + `allowed_targets`
— the ability to wake the `analyst` agent when it finds something. It's not a
cron; the cron is just one of its alarm clocks. It's a defined, inspectable,
evaluable unit that other agents can read and manage.

### Not just a scheduler

A common misread: *"isn't this just crons + output?"* No. A worker is a **real
Hermes agent** — its own profile, brain, memory, model, and skills. A trigger
(cron, webhook, chat, or another agent's report) *wakes* it; it then **reasons**
over its job, uses real tools, produces a typed output, and can wake other
agents. The cron is the alarm clock, not the agent. What Smart Agent OS adds on
top of raw Hermes is the enforced **shape** — so those agents are useful,
predictable, evaluable, and composable instead of ad-hoc.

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

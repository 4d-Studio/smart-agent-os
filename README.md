# Smart Agent OS

A workflow-first operating system for [Hermes Agent](https://hermes-agent.nousresearch.com). Turns one sloppy mega-agent into a fleet of **Smart Agents** — specialized, testable, workflow-driven units that actually do their jobs well.

> **Just want to get running?** → **[`QUICKSTART.md`](./QUICKSTART.md)** — 0→1 in 5 minutes (install, keys, BotFather, first agent).

> **Installing this with an AI agent?** Point it at **[`AGENT_INSTALL.md`](./AGENT_INSTALL.md)** and say *"install this."* Read the warnings there first.

> **The canonical definition of a Smart Agent** — its shape, rules, coordination, and self-editing — lives in **[`SMART_AGENT_SPEC.md`](./SMART_AGENT_SPEC.md)**. Every agent in the fleet points to that one document.

---

## The problem it solves

Give a fresh agent a real job (run marketing, scout competitors, watch your
infra) and something quietly goes wrong. It works the first day. By week three
you can't remember what it's supposed to do, whether it's still doing it, or
whether the thing it produced this morning was any good.

The decay has a shape, and it's always the same. You start with a cron and a
prayer: one scheduled task, no thought given to the *other* moments the agent
should wake up. The agent you build next month shares nothing structurally with
this one, so nothing is comparable or reusable. Output accumulates with no way to
judge it, catch a regression, or improve. And underneath all of it sits the real
rot: the agent inferring its own job at runtime. Handed a loose instruction, it
improvises the work each time. Improvisation is where quality dies.

The move that fixes this is small and total: **stop letting the agent decide what
its job is.** You decide, exactly and in advance, and hand it the specific skills
to carry that job out in the real world. The unit of value stops being "the
agent" and becomes **the workflow** — a precise, human-authored specification the
agent executes rather than invents.

Once the workflow is the unit, everything you couldn't do before falls out for
free. You can't create a vague agent, because the shape won't let you leave the
job blank. The agent's structure sits still on disk instead of drifting, so you
can look at it in month three and know exactly what it is. Every workflow can
carry a quality gate, so performance is measured rather than assumed. And because
every agent wears the same shape and reports the same way, agents can read,
trigger, and **manage each other** — which is the difference between a pile of
scripts and an actual organization of agents.

Smart Agents are fully general. You can build one to do anything. The point is
that they're general *in a fixed shape*, and that fixed shape is precisely what
makes coordination and agents-managing-agents possible at all.

## What a Smart Agent is — the full structure

A Smart Agent is a first-class **definition** (`agent.yaml`) with a strict,
schema-enforced shape. The canonical, always-authoritative version lives in
**[`SMART_AGENT_SPEC.md`](./SMART_AGENT_SPEC.md)**; what follows is the working
explanation.

### The agent envelope

| Field | What it is | Why it's forced |
|---|---|---|
| **`id`** | lowercase slug; also its Hermes profile name | The agent is a real, isolated Hermes profile — its own process, memory, model, skills. Not a script. |
| **`goal`** | `statement` (one sentence) · `serves` (who consumes its output) · `out_of_scope` (explicit boundary) | Narrowness is the point. An agent that "does everything" is the failure mode this prevents. |
| **`skills`** | the Hermes skills it may load | The concrete real-world capabilities — how a workflow is *equipped* to do the task, not just describe it. |
| **`memory`** | `private` · `shared_honcho` · `hybrid` | How it remembers across runs. |
| **`home_topic`** | optional Telegram thread it speaks in | Its chat surface, if it has one. |
| **`allowed_targets`** | other agent ids it may trigger / edit | The permission boundary for agent-manages-agent. Empty = it touches no one. |
| **`reports`** | the report **catalog** (see below) | So any manager/CEO agent knows how to read this agent's output. |
| **`workflows`** | 1..N workflows | The actual work. Everything above exists to serve these. |

### The workflow — the atomic unit

A workflow is not a task the agent interprets. It is a **complete,
self-contained specification of one job**, human-authored and exact. Each
workflow *owns* everything it needs:

- **`description`** — one line: what this workflow does.
- **`triggers`** — how it fires. One or more of `chat` (manual / on mention),
  `cron` (a `schedule`), `webhook` (an external `route`), or `agent_event`
  (a `source` agent + `on: report.success|partial|fail|any` — another agent's
  output wakes it). **Triggers live inside the workflow.** A cron is never a
  loose global thing; it belongs to the workflow it fires. That is what ends the
  "random crons nobody audits" problem.
- **`harness`** — the mechanical environment, stated explicitly rather than left
  to judgment: allowed `tools`, an optional `model` override, `max_turns`, an
  optional `cwd`, `scripts`, and `loops`.
- **`job`** — the heart: `instructions` (the exact steps, the human-authored work
  definition) plus an **`output_contract`** declaring what "done" produces —
  `artifact` (a file at a path), `structured` (JSON against a schema), or
  `message`. String-dump outputs are forbidden; every job has a typed result.
- **`report`** — every run emits one, of a `type` that must exist in the agent's
  catalog. This is how output stays predictable and machine-readable.
- **`eval`** *(optional)* — a quality gate with a `rubric` (what "good" means) and
  a `fail_policy`: `rewrite` (fix and re-run), `escalate` (flag a human),
  `silent` (log only), or `block` (refuse to ship). This is the
  performance-evaluation layer most agent setups never have.

### The report catalog

Reporting is deliberately generic so any manager agent can read any worker's
output without a rigid cross-agent schema. The agent-level `reports:` catalog
lists each report **`type`** with a `description` and `consumer_notes` (how to
interpret and act on it). Every workflow's `report.type` must be one of those
types. Each run writes a **report envelope** (JSONL) to
`SMART_OS_HOME/reports/<agent>/<workflow>.jsonl` — status, text, artifacts,
metrics, and any eval verdict — and a CEO/kernel agent reads the catalog to know
how to interpret each one.

## How an agent exists over time — in the filesystem

![Smart Agent OS — a top-level agent over specialized workers, all sharing one control plane on disk](./docs/agent-org.png)

The most important theoretical claim here: **a Smart Agent is a durable object on
disk, not an event that happens and vanishes.** A cron job is a verb. It runs
and is gone. A Smart Agent is a noun. It has a location, a state, and a history
that all persist between the moments it's awake.

Two kinds of things live in two different places, and the split is the whole
point:

```
The Hermes profile (framework)          The control plane — SMART_OS_HOME (~/.smart-os)
────────────────────────────           ───────────────────────────────────────────────
smartctl engine        ← code           SMART_AGENT_SPEC.md   ← what an agent IS
schemas                ← code           agents/<id>/agent.yaml ← the definition (truth)
skills (the 4 chat)    ← code           MANIFEST.json          ← the org, machine-readable
                                         reports/<id>/*.jsonl   ← everything it ever produced
   updatable, disposable                events/bus.jsonl       ← the coordination log
   `hermes profile update`              ceo/org.md             ← the human-readable org view

                                            yours, durable, never clobbered by updates
```

The framework is machinery you can wipe and reinstall. The control plane is *your
org* — it survives updates, and it's the thing you'd back up. An agent's identity
(`agent.yaml`) and its entire lived history (`reports/`) sit side by side, so the
agent is legible at any moment: you can read who it is and everything it's done in
the same directory.

An agent's life is a loop between two states — **asleep on disk** and **awake as a
process** — and every waking leaves a trace:

```
  ┌─────────────────────────────  agent at rest  ─────────────────────────────┐
  │  agents/scout/agent.yaml   MANIFEST.json   reports/scout/*.jsonl (history) │
  └──────────────┬─────────────────────────────────────────────▲──────────────┘
                 │                                               │
        a trigger fires                                  writes a report
     (cron · webhook · chat ·                              envelope + emits
      another agent's report)                              an event on the bus
                 │                                               │
                 ▼                                               │
  ┌───────────────────────────  agent awake (a real       ──────┴──────────────┐
  │  Hermes process boots the 'scout' profile → loads its skills, memory,      │
  │  model → runs ONE workflow's job under its harness → produces typed output │
  └────────────────────────────────────────────────────────────────────────────┘
                 │
                 └── the emitted event can wake a DOWNSTREAM agent, and the loop
                     repeats with a different profile. That chain is the "org."
```

Read top to bottom: the agent is a file until something wakes it; waking is a full
Hermes process with a brain, not a script; the run appends to a history that never
resets; and the event it emits can wake the next agent. Time doesn't erase a Smart
Agent — it accretes onto it. The `reports/` directory is literally the agent's
memory of its own working life, and because it's plain JSONL on disk, any other
agent (or you) can read the whole arc.

### Why this is interesting (the theory)

A few properties fall out of "durable object, not fleeting event" that are worth
naming:

- **The org is a filesystem.** There is no database, no orchestration server, no
  hidden state. `MANIFEST.json` plus a tree of `agent.yaml` files *is* the
  org chart. You can `cat` your company. This is deliberately boring
  infrastructure so that the interesting behavior lives in the agents, not the
  plumbing.
- **Coordination is append-only, not commanded.** Agents don't call each other
  through an API that could be down. One finishes, writes a report, and drops an
  event on a log. A downstream agent wakes on that event. The system is a chain of
  observations, not a graph of remote calls — which means it degrades gracefully
  and is fully auditable after the fact by reading one file.
- **Definitions are truth; everything else is derived.** The soul the agent runs
  with, the manifest, the CEO's org view — all generated from `agent.yaml`. You
  never hand-edit the derived files. Change the definition, reconcile, and the
  live agent re-arms itself. The source of truth is small and human-readable; the
  running system is a projection of it.
- **Agents are self-aware and self-editing.** Every agent points to the same spec,
  so it knows what kind of thing it is. Ask one to grow a new workflow and it can
  reason about the job, propose the triggers and skills, and — inside its
  permission boundary — rewrite its own definition through the engine, which
  re-validates against the schema. A change that would break the agent is refused
  before it ever reaches the running process. The system can safely modify itself.
- **Legibility is the feature.** Because the whole thing is files with a fixed
  shape, a manager agent can understand a worker it has never seen, and you can
  understand an agent you built and forgot. The shape is what makes both the human
  and the CEO agent able to reason about the fleet at all.

## How you use it

You **chat**. There is no CLI to memorize.

- *"Create a new smart agent"* → a guided ~30-minute conversation that forces you to define the agent well, then compiles and deploys it.
- *"How's the fleet doing?"* → reads the manifest, summarizes agents and pass rates.
- *"Show me the scout's latest reports"* → reads report envelopes and explains them.

Under the hood a deterministic engine (`smartctl`) does the writing, validating, compiling, and deploying — so the agent can't hallucinate a broken agent into existence. Chat is the surface; the engine is the guardrail.

## Architecture in one line

```
you (chat) → smart-os kernel agent → smartctl engine → the control plane on disk
```

Chat is the only surface. The kernel is the agent you talk to. `smartctl` is the
deterministic engine that writes, validates, compiles, and deploys — so a
hallucinated or malformed agent can't come into existence. Everything it produces
lands in the control plane described above. **Modules** (off by default): Honcho
memory, a knowledge-vault adapter, a dashboard.

## Updates are safe

Updating the framework (`hermes profile update`) never touches your agents. Your
agent definitions and reports live separately in `~/.smart-os`, so upgrades can't
clobber your work.

## Status

v0 — experimental. Install into a **fresh, throwaway profile** first. See `AGENT_INSTALL.md`.

## License

MIT

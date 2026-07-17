# What a Smart Agent Is — Canonical Specification

**This is the single source of truth for the Smart Agent OS.** Every agent in the
fleet — the kernel, the CEO, and every worker — points to THIS document to
understand what it is, how it is shaped, and how it lives within the broader
system. Do not duplicate this definition elsewhere; link to it.

At runtime this file lives at `SMART_OS_HOME/SMART_AGENT_SPEC.md` (copied from the
distribution on `init`), so every agent on the machine reads the same copy.

---

## 1. The core idea

A **Smart Agent** is a narrow, workflow-driven unit that does specific things
well. The system exists to prevent the "one mega-agent with sloppy crons"
failure mode. The unit of value is the **workflow**, not the agent. An agent is
a container for a small number of well-defined workflows.

## 2. The shape of a Smart Agent

Every agent is a definition (`agent.yaml`) with:

- **`id`** — lowercase slug; also its Hermes profile name.
- **`goal`** — `statement` (one sentence), `serves` (who consumes output),
  `out_of_scope` (explicit boundary).
- **`skills`** — the Hermes skills it may load.
- **`memory`** — `private` | `shared_honcho` | `hybrid`.
- **`home_topic`** — optional Telegram forum thread_id (a chat surface).
- **`allowed_targets`** — other agent ids this agent may trigger. Empty = none.
- **`reports`** — the report **catalog** (see §5).
- **`workflows`** — 1..N workflows (see §3).

## 3. The workflow (the atomic unit)

![Workflow anatomy: triggers → harness → job → report, with an optional eval quality gate](./docs/workflow.png)

Each workflow OWNS everything it needs to do one job:

- **`description`** — one line.
- **`triggers`** — how it fires. One or more of:
  - `chat` (manual / mention)
  - `cron` (with a `schedule`)
  - `webhook` (with a `route`)
  - `agent_event` (with a `source` agent + `on` = `report.success|partial|fail|any`)
  - **Triggers live INSIDE the workflow. A cron is never a loose global thing —
    it belongs to the workflow it fires.**
- **`harness`** — the mechanical environment: `tools`, optional `model`,
  `max_turns`, optional `cwd`, `scripts`, `loops`. Explicit limits, not
  "use good judgment."
- **`job`** — `instructions` (the exact, detailed task) + `output_contract`
  (`artifact` with a path | `structured` with a schema | `message`).
  **String-dump outputs are forbidden.**
- **`report`** — every run emits one; its `type` must exist in the catalog.
- **`eval`** (optional) — a quality gate with a `rubric` and a `fail_policy`
  (`rewrite` | `escalate` | `silent` | `block`). Runs after every output or on
  a cron.

## 4. Triggers → coordination (no kanban)

Agents do NOT share a task board. They coordinate by **event**:

1. A workflow finishes and emits a report.
2. The report becomes an event on the bus: `<agent>.<workflow>` with
   `on: report.<status>`.
3. A downstream workflow with an `agent_event` trigger (matching `source` + `on`)
   fires. The downstream agent must be in the upstream agent's `allowed_targets`.

## 5. Reporting (generic catalog)

Reporting is intentionally loose so a CEO agent can read any agent's output:

- The **catalog** (agent-level `reports:`) lists each report **type** with a
  `description` and `consumer_notes` (how to interpret / act on it).
- Every workflow's `report.type` must be one of the catalog types.
- Each run writes a **report envelope** (JSONL) to
  `SMART_OS_HOME/reports/<agent>/<workflow>.jsonl` with status, text, artifacts,
  metrics, and any eval verdict.
- A CEO/kernel reads the catalog to know how to interpret each type — no rigid
  shared schema is imposed across agents.

## 6. How an agent lives in the broader system

![The org: a kernel/CEO agent over workers, all sharing the control plane on disk](./docs/agent-org.png)

![Agent lifecycle: at rest on disk → trigger fires → awake process → writes a report + emits an event → wakes a downstream agent](./docs/lifecycle.png)

- The **control plane** is `SMART_OS_HOME` (default `~/.smart-os`):
  - `SMART_AGENT_SPEC.md` — this document.
  - `agents/<id>/agent.yaml` — every definition (source of truth).
  - `MANIFEST.json` — the machine-readable org; the exposed public view of every
    agent (any agent may read it).
  - `reports/`, `events/` — output + coordination bus.
  - `ceo/org.md`, `ceo/SYSTEM.md` — generated human/CEO views.
- Every agent can **read** the manifest to see the rest of the org.
- The **kernel** forges and manages agents. The **CEO** (optional) reads reports
  and prioritizes. **Workers** run their workflows.

## 7. Agents are editable — and self-aware

Agents are NOT one-shot. Any agent understands this spec and can change a
definition through the `smartctl` engine (never by hand-editing generated files):

- **The kernel/CEO can edit any agent.**
- **A worker can edit ITSELF**, and any agent in its `allowed_targets`.
  It may not edit agents outside that list.
- Common flow: you chat with an agent — *"let's add a workflow to you; what
  skills would you need?"* — it reasons about the job, proposes the workflow +
  triggers + skills, and on your confirmation runs the edit, which re-validates,
  recompiles, and re-arms its live triggers.

Editing operations (via `smartctl edit ...` or the `smart-agent-edit` skill):
add/remove skills, add tools to a workflow, add report types, set any field,
add/replace whole workflows, then `reconcile`. Every edit re-validates against
the schema — a change that would break the agent is refused and the agent is
marked `invalid` until fixed. Nothing broken ever reaches a running agent.

## 8. The golden rules

1. The workflow is the unit. Triggers, harness, job, report, eval all live
   under it.
2. Every workflow has an output contract. No string dumps.
3. Every run emits a report whose type is in the catalog.
4. Coordination is by event, not a shared board.
5. Definitions are the source of truth; generated souls/manifests are derived —
   edit the definition and reconcile, never hand-edit the derived files.
6. An agent may edit itself and its `allowed_targets`, nothing else.
7. Creating or changing an agent always goes through `smartctl` so the schema is
   enforced.

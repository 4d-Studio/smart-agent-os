# Smart Agent OS — Technical Specification

**This document is the single source of truth for the v1 implementation.**
It is self-contained: an engineer or agent with no other context can build the
system from this file. Design rationale and decision history live in
`PLAN.md`; build order and QA rules live in `BUILD.md`; for a one-page visual
orientation (diagram, source tree, run lifecycle) see `docs/ARCHITECTURE.md`.
If code and this spec disagree, the spec wins; if the spec must change,
change it first and record why in `PLAN.md`.

Owner: Ian Lapham. Locked: 2026-07-18.

---

## 1. What this is

A self-hosted **operating system for fleets of purpose-built AI agents**.
The core thesis: harnesses like Hermes bundle three concerns — definitions,
execution, and quality — and do only chat well. This system separates them:

- **We build the manager** — an always-on server that owns agent definitions,
  schedules, durable runs, output checking, evals, reports, and coordination.
  The manager is deterministic code. It never "thinks."
- **We rent the brains** — per-session/per-run LLM agents (Claude Code by
  default) spawned by the manager with exact instructions and constraints.
- **Quality is never self-reported.** The worker that did a job never grades
  it or authors its own report. The manager checks contracts mechanically and
  runs separate evals; the manager writes every report.

The user experience is a Telegram forum group: one topic per agent, chat with
any of them, watch their work land as reports, manage everything by talking.

## 2. System overview

```
Telegram (forum group, one topic per agent)
   │
grammY bot  ──────────────► always-on Node/TypeScript server ("the manager")
                              ├─ engine: definitions, validation, edit API, wizard
                              ├─ scheduler: cron → enqueue runs (Inngest)
                              ├─ runner: Arm→Assemble→Execute→Check→Judge→Record
                              ├─ event router: reports → downstream runs
                              ├─ sessions: thread ↔ agent ↔ session pointers
                              └─ memory interface: file | honcho backends
   persists to: Postgres (all state) + volume (files, artifacts, skills)
   spawns: substrate adapters (Claude Code SDK/CLI, mock; later hermes/codex)
   models: Anthropic API direct; LiteLLM sidecar for OpenRouter models
```

Stack (final): TypeScript, Node ≥ 20, grammY (Telegram), Inngest self-hosted
(durable execution), Postgres via drizzle-orm, Claude Code (Agent SDK
in-process for chat; headless CLI for background runs), LiteLLM sidecar,
docker compose (server + postgres + inngest + litellm). Railway template
mirrors the compose file.

## 3. Deployment, config, and the settings system

### 3.1 Install story

- `docker compose up` with two required env vars, or the Railway template
  (one-click; prompts for the same two vars).
- Required env: `ANTHROPIC_API_KEY` (or OpenRouter-only setups:
  `OPENROUTER_API_KEY`), `TELEGRAM_BOT_TOKEN` (user creates the bot at
  BotFather manually — Telegram requires it; ~60s, documented).
- Optional env: `HONCHO_API_KEY`, `OPENROUTER_API_KEY`, `SMART_OS_DATA`
  (volume mount), `DATABASE_URL`.
- First boot: bot waits for a message. First message triggers onboarding
  (§17). No CLI required for any user-facing action, ever.
- Single-tenant by architecture: each deployment is one user's private OS,
  their keys, their data. Nothing multi-tenant in v1.

### 3.2 Master settings

One `settings` table (key → jsonb value), seeded with defaults on first boot,
readable/editable via chat with the kernel ("set max chain depth to 8").
Nothing in the codebase hardcodes these values.

| key | default | meaning |
|---|---|---|
| `router.max_chain_depth` | 5 | max event-chain length |
| `router.max_wakes_per_agent_per_hour` | 10 | event-trigger rate guard |
| `runner.infra_retries` | 2 | auto-retries on infra failure |
| `runner.max_steered_rewrites` | 2 | eval-fail retries before escalate |
| `runner.cost_tripwire_multiplier` | 3 | ping when run cost > N× workflow median |
| `runner.stale_run_minutes` | 120 | non-terminal runs older than this at boot → reconciled to fail + crash report |
| `eval.calibration_runs` | 10 | passing runs sent to human review for new workflows |
| `session.idle_release_minutes` | 30 | release warm chat sessions after idle |
| `session.chat_timeout_seconds` | 300 | chat replies slower than this get an error note instead |
| `storage.transcript_retention_days` | 30 | transcripts + materialized eval outputs older than this are deleted (hourly cleanup pass) |
| `memory.default_backend` | `"file"` | backend for agents with `memory: default` (§16): `file` \| `honcho` \| `none` |
| `telegram.general_topic_pings` | true | #General pings (fails/escalations, router guards, cost tripwire, calibration) — false silences ALL of them |

There are **no hard cost or turn caps** (explicit decision): monitoring +
kill switch instead. The tripwire only pings; it never stops a run.

## 4. Data model (Postgres, via drizzle)

All persistent state lives in Postgres; all files (identity, artifacts,
skills, transcripts) live on the volume. Nothing depends on the host machine.

- **`agents`** — id (slug, pk), definition (jsonb, the full agent definition
  §5 — THE source of truth), state (`draft|active|paused|invalid`),
  home_topic (Telegram thread id), created_at, updated_at.
- **`runs`** — id, agent_id, workflow_id, trigger (jsonb: type + payload ref),
  status (`queued|running|checking|judging|retrying|success|fail|killed`),
  attempt_count, chain (jsonb: array of upstream run ids), started_at,
  finished_at, cost_usd, transcript_path, error.
- **`attempts`** — id, run_id, index, session_ref, output (jsonb summary),
  cost_usd, started_at, finished_at.
- **`reports`** — id, run_id, agent_id, workflow_id, type, status
  (`success|partial|fail`), text, artifacts (jsonb paths), metrics (jsonb),
  at. Written ONLY by the runner.
- **`verdicts`** — id, run_id, attempt_index, eval_id, kind (`script|agent`),
  pass (bool), retry (bool), steering (text), cost_usd, at.
- **`events`** — id, source_agent, workflow_id, on (`report.success|partial|
  fail`), report_id, routed (jsonb: downstream run ids), at.
- **`sessions`** — id, agent_id, telegram_thread_id, substrate_session_ref,
  active (bool), last_message_at. `/new` sets active=false; next message
  creates a fresh row.
- **`proposals`** — id, author_agent, kind (`edit|new_agent`), body (jsonb),
  status (`open|approved|rejected|applied`), at. CEO/agents propose; only a
  human approves (one tap in Telegram); the engine applies.
- **`settings`** — key (pk), value (jsonb).

Volume layout (`$SMART_OS_DATA`, default `/data`):

```
agents/<id>/SOUL.md          ← generated from definition; never hand-edited
agents/<id>/MEMORY.md        ← file-backend memory (agent-written)
agents/<id>/workspace/       ← the agent's files + artifacts
skills/<skill-name>/SKILL.md ← ONE shared folder, official Agent Skills format
shared/                      ← human-authored reference docs (eval references)
transcripts/<session-ref>.jsonl ← substrate transcripts, one per worker session
```

## 5. The agent definition

Stored as jsonb in `agents.definition`, validated by zod schema (the engine).
Shown as yaml for readability; chat is the only authoring surface.

```yaml
id: x-poster                # slug; also its topic name
goal:
  statement: "Write and publish one high-quality tweet per day about 4D Studio launches."
  serves: "Ian / the marketing org"
  out_of_scope: "Does not reply to mentions; does not run ads."
memory: default             # default (fleet setting) | file | honcho | none
allowed_targets: [scout]    # agents whose events may wake THIS agent's workflows,
                            # and whom this agent may edit (besides itself)
reports:                    # catalog: how a reader interprets each report type
  - type: post_summary
    description: "What was posted and why."
    consumer_notes: "Check engagement expectations vs. the hook used."
workflows:
  - id: daily-post
    description: "Draft, evaluate, and publish the daily tweet."
    triggers:
      - type: cron
        schedule: "0 9 * * *"
      - type: chat            # the brain may fire this via run_workflow tool
      - type: agent_event
        source: scout
        on: report.success    # report.success | report.fail | report.any
                              # (report.partial is reserved: nothing records a
                              # partial report in v1, so a trigger on it could
                              # never fire — the reports table keeps the enum)
      - type: webhook         # wired, unadvertised in v1
        route: new-launch
    harness:
      substrate: claude-code  # claude-code (default) | mock | (later: hermes…)
      model: ""               # empty = substrate default; else via LiteLLM
      cwd: workspace          # relative to the agent's home
      side_effects: true      # true = at-most-once: NO auto-retry of Execute
    job:
      instructions: >
        Exact steps, human-authored. May reference skills by name and use
        parallel sub-agents ("fan out 3 drafts and pick the best").
      output_contract:
        kind: artifact        # artifact | structured | message
        path: workspace/out/tweet.md   # artifact: file that must exist
        # schema: {...}       # structured: zod-compatible JSON schema
    evals:                    # 0..N; HUMAN-AUTHORED ONLY (§10)
      - id: length-and-link
        kind: script
        run: "check-tweet.sh {output}"   # exit 0/1; stdout = steering
        # retry: true         # optional; default true — false marks a fail as
                              # broken-not-steerable (escalate, no rewrite)
      - id: voice
        kind: agent
        prompt: "Judge this tweet against the brand voice doc. Reject generic slop."
        skills: [copywriting-review]
        inputs: [output, shared/brand-voice.md]
        context: fresh        # fresh (default) | worker
        model: ""             # optional override
    report:
      type: post_summary
```

Schema deltas from the old repo: **`skills:` removed** (skills are open to all
agents, §14), `evals` is a list with the generalized interface, `harness`
loses tools/max_turns/loops (no caps; sub-agent fan-out is free-form in
instructions), `side_effects` added, `memory` gains backend choice.

Validation (engine, on every save): shape via zod; semantic rules — workflow
`report.type` must exist in the catalog; `agent_event.source` must be in
`allowed_targets`; cron schedules must parse; artifact paths must be inside
the agent home; ids unique. Invalid saves are refused with exact errors.

## 6. Identity files

On every definition save the engine regenerates `SOUL.md` from the
definition: who the agent is, its goal/scope, its workflows (one line each +
triggers), its report catalog, coordination rules (who it may wake/edit),
pointers to the skills folder, `shared/`, and its workspace, and the standing
rules (run only your workflows when triggered; you may edit yourself via the
engine; you never author reports — the manager records results). The soul
cannot drift: it is never hand-edited, only compiled.

## 7. Substrate adapters

The interface every brain implements:

```ts
interface Substrate {
  // background workflow run (headless)
  execute(req: {
    agentId: string; systemPrompt: string; instructions: string;
    payload?: unknown; cwd: string; model?: string;
  }): Promise<{ sessionRef: string; transcriptPath: string; costUsd: number }>;
  // steered retry: resume the SAME session with a follow-up message. opts
  // threads the workflow's model/cwd/agentId (kill switch + LiteLLM routing
  // must work on retries too) and the run transcript to append to; the
  // returned sessionRef is the LATEST ref (substrates may fork per resume) —
  // the runner persists it on the attempt row so retries chain across restarts.
  resume(sessionRef: string, message: string, opts: {
    agentId: string; model?: string; cwd?: string; transcriptPath?: string;
  }): Promise<{ costUsd: number; sessionRef: string }>;
  // interactive chat (warm, in-process)
  chat(session: ChatSession, userMessage: string): AsyncIterable<string>;
  openChat(agentId: string, systemPrompt: string, priorSessionRef?: string): ChatSession;
  kill(sessionRef: string): Promise<void>;
  releaseChat?(sessionRef: string): Promise<void>;  // idle-release a warm chat without poisoning the ref
}

interface ChatSession {
  agentId: string;
  systemPrompt: string;
  sessionRef?: string;   // set after first exchange; substrate-owned
}
```

Ids: `agents.id` is the slug (pk); all other tables use serial integer pks.

- **`claude-code`**: chat via the Agent SDK held in-process (warm; released
  after `session.idle_release_minutes`); background runs via headless CLI
  (`-p`, `--output-format stream-json`, `--resume` for retries, model via
  env/flag; non-Claude models routed through the LiteLLM sidecar). Auth: API
  key env — no interactive login ever.
- **`mock`**: scripted brain for tests — returns canned outputs per scenario
  file, can be told to crash, hang, emit malformed output, or overspend.
  Built FIRST (M0); the entire QA suite runs on it.
- Later: `hermes`, `codex`, `http` adapters — out of v1 scope.

### Implementation notes (M0) — §4/§7 decisions made concrete

- DB enums (`agents.state`, `runs.status`, …) are app-level only (drizzle
  column typing); no Postgres CHECK constraints — deliberate.
- All `cost_usd` columns are `numeric(12, 6)`.
- `DATABASE_URL` defaults to `postgres://smartos:smartos@postgres:5432/smartos`
  in compose; `…@localhost:5432/smartos` outside it.
- Mock scenario files script `execute`/`resume`/`chat` steps only; `openChat`
  and `kill` are bookkeeping, never scripted.

## 8. Sessions and chat

- One Telegram **forum supergroup**. Topics: **#General** (the kernel) + one
  topic per agent (created by the engine on deploy; id stored on the agent).
- Message in an agent's topic → look up active session (agent, thread) →
  warm SDK session resume, or open a new one with the agent's soul.
- **`/new`** in a topic: deactivate the session pointer. **`/pause`**: stop
  the agent's triggers + kill live runs (kill switch — must be instant).
  **`/resume`**: re-arm. **`/status`**: agent state, recent runs, pass rate.
- Chat can trigger work: the brain has a **`run_workflow` tool**; when the
  user's message amounts to "do your job," the brain calls it and the manager
  runs the full pipeline (§9) with the message as payload. No keyword
  matching in the manager.
- The kernel (#General) is a special session with engine tools: create/edit
  agents (wizard §15), fleet status, settings, skill install, approvals.

## 9. The runner

One run = six stages. Everything except Execute is deterministic code.
Implemented as an Inngest function (durable steps = the stages; retries and
crash recovery are engine features, not custom code).

Cron schedules are interpreted in the server's local timezone (set `TZ` env;
template default UTC).

1. **Arm** — trigger fires → create `runs` row → post `▶ running <workflow>…`
   to the agent's topic (edited in place with elapsed time; cost appears at
   completion — the headless CLI only reports cost in its final result line).
2. **Assemble** — build context: SOUL.md + memory context (§16) + workflow
   instructions + trigger payload (chat text / webhook body / upstream report).
   No auto-injected run history (explicit decision) — workflows that need
   history say so and use `my_history`.
3. **Execute** — substrate `execute()`. Sub-agent fan-out happens freely in
   here (substrate-native). Session ref is KEPT for possible steered retries.
4. **Check** — mechanical output-contract check: artifact exists (and is
   non-empty), structured parses + validates against schema, message present.
   No LLM. Fail → status `fail`, report + escalation (not eval-retryable —
   the job didn't even produce the thing).
5. **Judge** — run all evals in parallel (§10). Aggregate:
   - all pass → proceed.
   - any `retry: true` → merge steering (§10.3), `resume()` the SAME session,
     re-Check, re-Judge. Max `runner.max_steered_rewrites`, then escalate
     with all attempts + verdicts.
   - fail with `retry: false` → escalate (broken, not retryable).
6. **Record** — the runner (never the worker) writes the `reports` row, the
   ledger updates, posts the formatted report to the agent's topic, emits the
   event (§11), and pings #General on fail/escalation. **Record always runs**
   — a crash in any stage produces a failure report. Silence is impossible.

Failure policy: infra failures (API down, timeout, adapter crash) auto-retry
`runner.infra_retries`× with backoff — **except** workflows with
`side_effects: true`, which never auto-retry Execute (at-most-once; a crash
after a possible side effect escalates instead). Quality failures never
auto-retry; they go through the eval loop only.

Kill switch: `/pause` kills live substrate processes for that agent and
cancels queued runs. Tripwire: when a run's cost exceeds
`runner.cost_tripwire_multiplier` × that workflow's median, ping #General
(never stop).

## 10. Evals

### 10.1 Interface

An eval is a worker whose output contract is fixed. Two kinds:

- **`script`** — a command run with the output path; exit 0 = pass, non-zero
  = fail; stdout = steering; optional `retry` field, defaults true (false =
  a fail escalates instead of steering). Unfakeable, free, first.
- **`agent`** — a grader brain spawned with: the eval `prompt`, optional
  `skills`, and ONLY the declared `inputs` (the output, named files under
  `shared/` or the workspace). `context: fresh` (default) = it never sees the
  worker's transcript. Must return `{ pass, retry, steering }` (enforced via
  structured output).

### 10.2 Hard rules

- **Human-authored, always.** The wizard asks and transcribes; it NEVER
  drafts, suggests, or defaults eval criteria. Agents (incl. CEO) may flag a
  weak eval, never write or edit one. Blank stays blank.
- Evals optional everywhere (Ian's call), but skipping evals on an unattended
  (cron/event/webhook) workflow requires an explicit confirm:
  "no quality gate — you'll only know it's bad by reading outputs."
  Enforced by the engine on BOTH create and edit (an edit that strips a gate
  or makes a gate-less workflow unattended re-asks the same question); agents
  can never supply that confirm — only the kernel relaying the human.
- An agent may not remove or rename a workflow that carries evals (that
  deletes the gate as surely as editing it); only the kernel/human can.
- Every verdict is a `verdicts` row. Pass rates, drift, retry-effectiveness
  are SQL queries surfaced in `/status`, kernel chat, and the CEO brief.

### 10.3 Merge + steered retry (deterministic, no LLM)

Failing evals' steering concatenates into one message:

```
Your output failed {n} of {m} quality checks. Fix ALL of the following, change nothing else:

[{eval_id}] FAIL — {steering}
...
(Checks you passed: {ids}. Don't regress them.)
```

Sent via `resume()` into the same worker session → re-Check → re-Judge.

### 10.4 Calibration

A new workflow's first `eval.calibration_runs` JUDGED passing outputs (runs
with verdicts — successes recorded before the evals existed don't count) are
also sent to the human as a per-run ping ("this passed — agree?").
Disagreement is signal to edit the rubric (by chat). Purely informational;
nothing blocks.

## 11. Event router

- Recording a report emits an event `(source_agent, workflow, report.status)`.
- The router matches it against all active workflows with `agent_event`
  triggers (`source` + `on`, where `on: report.any` matches all; triggers may
  name `report.success|fail|any` — `report.partial` is reserved, unreachable
  in v1) **and** verifies the downstream agent lists the source in
  `allowed_targets`.
- Match → enqueue a run with the report as payload; `runs.chain` = upstream
  chain + this run. Telegram status shows "▶ woken by scout's report."
- Guards (from settings): chain depth > max → block + ping #General; same
  agent twice in one chain → block + ping (loop); more than
  `max_wakes_per_agent_per_hour` → skip + ping (v1 has no wake queue; the
  next report can wake the agent once the hour rolls over).

## 12. Reporting & monitoring

- The **runner** authors every report (workers never do). Formatted post in
  the agent's topic: status, eval verdicts (one line each), cost, duration,
  artifact links, chain link. Routine successes stay in the topic; fails,
  escalations, blocked loops, tripwires ping **#General**.
- **`my_history` tool** — available to every agent session: query your own
  runs/reports/verdicts ("what did you do yesterday?" answered from Postgres,
  not vibes). Agents may query only themselves (+ CEO: everyone).
- Fleet queries in kernel chat: status, pass rates, cost by agent/day, recent
  fails. (Phoenix/Langfuse export is out of v1; verdict rows are shaped to
  make that a later adapter.)

## 13. The engine (definitions API — formerly "smartctl")

Not a CLI. A typed internal module the kernel and agents call through tools:

- `createAgent(def)` / `getAgent(id)` / `listAgents()`
- `editAgent(id, patch, { actor })` — validates the full result before
  persisting; actor permission: an agent may edit itself and its
  `allowed_targets`; the kernel/human may edit anyone. Invalid edit → refused
  with exact errors; agent marked `invalid` only if already-saved state is
  broken (should be impossible via this API).
- `pauseAgent` / `resumeAgent` / `deployAgent` (create topic, arm triggers)
- Every save: validate → persist → regenerate SOUL.md → reconcile triggers
  (diff crons: add new, remove stale) → confirm.

**Editing-by-chat is THE interface.** "What's your workflow?" → the agent
explains from its definition. "Change the schedule to 8am" → `editAgent`
via tool → validated → confirmed in chat. No human ever edits yaml/DB.

## 14. Skills & MCP

- **One shared `skills/` folder** on the volume, official Agent Skills format
  (SKILL.md). Every session gets a pointer to it; agents use what they need.
  **No per-agent allowlists.** Workflow instructions may direct ("use the
  x-posting skill"). Community skills work as-is (same format as Claude
  Code/Hermes).
- Install by chat: "install this skill" + URL/paste → kernel writes it into
  `skills/` → fleet-wide immediately.
- **MCP servers**: one shared config (`mcp.json` seeded by template),
  mounted into every substrate session. v1 bundle ships enabled: filesystem
  + browser (playwright). Web search/fetch need no server (Claude Code's
  built-in WebSearch/WebFetch tools); X/Twitter (needs user API keys) and
  telegram-send (workers don't post to Telegram — the manager authors every
  report, §12) are documented add-it-yourself placeholders in
  `config/README.md`, not enabled servers.
- Safety for irreversible actions lives at the workflow level
  (`side_effects: true` ⇒ at-most-once; HITL approval steps can be written
  into instructions), NOT skill gating.

## 15. The wizard (agent creation)

A kernel-run conversation in #General. Tone: human, brief steering, an
example per question, **blast-through friendly** (~2 min for a test agent;
depth is the user's choice). Steps: goal (statement/serves/out-of-scope) →
workflows (1–3; each: description, triggers, instructions, output contract)
→ evals (human writes them; skip allowed with the unattended-confirm §10.2)
→ report catalog → memory choice (default/override) → allowed_targets →
confirm → engine creates, deploys, announces the new topic.
The wizard transcribes; the engine validates; vague *shape* is refused
(no id/goal/workflow/trigger/contract = can't run), vague *content* is the
user's right.

## 16. Memory

Interface: `ingest(agentId, messages)` after every session/run;
`context(agentId)` at session start (returns a string for the prompt).
Backends per agent (`memory:` field) with a fleet default:

- **`file`** — MEMORY.md in the agent home; agent reads/writes it freely
  (its notebook); context() = the file contents. Zero dependencies.
- **`honcho`** — each agent = a Honcho peer; ingest sends session messages;
  context() = Honcho's curated context; agent gets a memory-query tool
  (dialectic chat). Enabled by `HONCHO_API_KEY`.
- **`none`** — for stateless utility agents.
- Custom systems: users can also just install a memory skill/MCP server
  (agent-driven memory) with no OS support needed.

No shared memory in v1. Agents share through reports/events. `shared/` on the
volume is a human-authored library (reference docs), not agent memory.

## 17. Onboarding & the kernel

First message to a fresh install: the kernel introduces itself in ~4
sentences, asks about memory (Honcho key? file? skip), then offers: "create
your first agent" (wizard) and, once ≥2 agents exist (whether created by the
wizard or via an approved proposal), offers the **CEO template** — a
pre-written definition (daily brief cron reading the ledger; weekly trend
watch over verdicts; proposals via the `proposals` table with one-tap approve
in Telegram; chat). The CEO is not special in the engine: just an agent whose
triggers are other agents' reports and whose tools include fleet-wide
`my_history` and `propose()`. One sanctioned exception to §9's
no-auto-injected-history rule: the manager injects a deterministic **fleet
digest** (last-24h runs/reports per agent, eval pass rates, escalations —
generated from the ledger by code, no tool call) into every CEO run's
context, because the CEO's job IS the ledger and background runs have no
`my_history` tool. Users customize it like any agent.

Proposals are subject to the §10.2 eval-authorship rule: the apply path runs
as kernel, so any proposal that would write or change eval criteria — an
`edit` whose patch touches `workflows[].evals`, or a `new_agent` definition
containing non-empty evals — is REJECTED at approval time with "evals are
human-authored — edit them directly in chat".

## 18. Non-goals for v1

No multi-tenant SaaS; no web dashboard (Telegram + queries is the cockpit);
no Hermes/Codex adapters; no A2A; no Phoenix/Langfuse export; no shared
memory; no auto-applied CEO edits; no per-run cost/turn caps; no webhook
docs (wired, unadvertised); no marketplace. Every one of these has a
designed-for seam; none blocks the architecture.

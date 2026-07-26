# Working Plan — Smart Agent OS v1

> **Historical decision record.** The v1 build is complete; this file is kept
> as the decision history and is no longer updated. The system as built is
> described in [SPEC.md](SPEC.md) + [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md);
> current status in [BUILD.md](BUILD.md).

Living doc. We work through it piece by piece; each section ends with **Decisions
needed** — the open questions Ian has to call before we build that piece.
Status legend: `[ ]` not discussed · `[~]` in discussion · `[x]` decided/spec'd.

**The one-line diagnosis this plan answers:** the definition layer (schema,
wizard, control plane) is good; the runtime layer barely exists. Today a cron
fires a prompt and hopes. Everything below is about making the runtime as
rigorous as the definitions.

**Build order:** runner → evals → reporting/ledger → triggers+router → then
coordination, sub-agents, skills, CEO. Later sections depend on earlier ones.

**Spec amendments (2026-07-20, M1/M2 QA review wave 1):** SPEC §7
`Substrate.resume()` gained an opts object (`agentId`, `model?`, `cwd?`,
`transcriptPath?`) and now returns the latest `sessionRef` — without them,
steered retries lost kill-switch coverage, LiteLLM routing, and their fork-ref
chain across restarts (BUGS.md #17/#22). SPEC §3.2 gained
`runner.stale_run_minutes` (boot reconciliation of stranded runs) and
`session.chat_timeout_seconds` (bot reply timeout under concurrent dispatch).

**Spec amendments (2026-07-20, review wave 2):** SPEC §3.2 gained
`storage.transcript_retention_days` (default 30) — nothing ever deleted
transcripts or materialized eval outputs, so the volume grew without bound
(BUGS.md #32). The §7 `releaseChat` already in the spec is now on the
`Substrate` interface in code (BUGS.md #27).

**Spec amendments (2026-07-21, final fix pass — BUGS.md #47–#68):**

- **§17 CEO fleet digest (decision):** the CEO's background runs get a
  manager-generated deterministic fleet digest injected in Assemble — the
  ONE sanctioned exception to §9's no-auto-injected-history rule. Rationale:
  the CEO's job IS the ledger, and headless runs have no `my_history` tool;
  before this its cron briefs could only hallucinate. CEO-only, keyed on the
  agent id `ceo` (BUGS #53).
- **§17 proposals × §10.2:** proposals may not author/touch evals — the apply
  path runs as kernel and would launder agent-authored criteria past the
  engine guard; such proposals are rejected at approval time (BUGS #54).
- **§10.2:** the unattended-no-evals confirm is enforced by the engine on
  edits too (not just the create wizard), and agents may not remove/rename
  workflows that carry evals (BUGS #47/#49).
- **§10.4:** "digest" wording corrected to per-run ping (what was built and
  what we want — one ping per calibration-window pass), and calibration
  counts only JUDGED passing runs (BUGS #60).
- **§11:** rate-guard overflow SKIPS the wake (+ ping) instead of queueing —
  v1 has no wake queue (matches the BUILD.md M3 note; the spec now says so).
- **§5/§11:** `report.partial` removed from the `agent_event` trigger enum —
  reserved, unreachable in v1 (nothing records a partial report); the
  `reports`/`events` table enums keep the value for a future producer
  (BUGS #56).
- **§4:** volume layout corrected — transcripts are named by session ref
  (`transcripts/<session-ref>.jsonl`), which is what the adapter always did.
- **§10.1/§5:** script evals gained the optional `retry: boolean` knob
  (default true) the spec text already implied ("retry defaults true").
- **§3.2:** `telegram.general_topic_pings` now governs ALL #General pings
  (fails/escalations, router guards, cost tripwire, calibration) — §12's
  named pings fire when true, everything honors false (BUGS #59).
- **§9 (compose):** `TZ: ${TZ:-UTC}` added to the compose server service so
  the "server's local timezone" is actually settable per install.

---

## 0. Architecture  `[x]`  — LOCKED 2026-07-18

**The locked shape (plain version):** we build the **manager**, we rent the
**brains**.

- **The OS is its own always-on server app** — not a Hermes add-on. One
  container + Postgres + a persistent volume. The manager owns: definitions,
  triggers/schedules, durable runs, contract checks, evals, reports, the org,
  and the Telegram bot.
- **Brains are pluggable adapters, spawned per session/run.** Default:
  Claude Code — as the **Agent SDK in-process** for chat (warm sessions, no
  spawn latency, feels always-on) and **headless CLI per run** for background
  workflows (harness fields map 1:1 to real flags: allowedTools, max-turns,
  model, cwd). Hermes/Codex/etc. can be added as adapters later. Auth = API
  key at deploy, no login sessions.
- **Identity is files, compiled, never skipped:** per agent home dir with
  SOUL.md (generated from agent.yaml — can't drift), MEMORY.md (agent-edited
  persistent memory), skills/ (shared SKILL.md directory — same format Hermes
  uses), workspace/. Manager assembles these into every session. Long-term
  memory pluggable (Honcho = just an API).
- **Sessions are pointers:** Postgres maps telegram thread → agent → current
  session id; `/new` clears the pointer; substrate handles context/compaction.
- **UX = one Telegram forum group**, one topic per agent (home_topic), #General
  = kernel. Chat with any agent anytime; live run status edited in place in the
  agent's topic; reports posted by the RUNNER (can't lie/go silent); fails +
  escalations ping #General; everything also in the Postgres ledger.
- **Models:** OpenRouter via a LiteLLM proxy container for Claude Code
  substrates; native OpenRouter for others. Claude models are the sane default
  for Claude Code-driven workflows.
- **Distribution = a Railway template (+ identical docker compose).** Each
  user deploys their own instance with their own keys/bot — single-tenant by
  architecture; SaaS later = orchestrating per-user instances of the same
  container. Rule this imposes: all state in Postgres + volume, all config via
  env, substrates baked into the image, zero Ian-specific defaults. BotFather
  step stays manual (Telegram rule, ~60s).
- **Durable engine:** adopt, don't build (DBOS or Inngest — final pick falls
  out of language choice). Language: leaning **TypeScript** (Inngest + grammY +
  Agent SDK are all first-class TS) — confirm before scaffolding.

Everything below assumes this shape. Original discussion + research report:
`.context/attachments/Hk9UKX/`.

### Pre-lock notes (kept for the record)

Resolved framing (research report, `.context/attachments/Hk9UKX/`): "Hermes or
not" was the wrong axis. The system is three separable concerns:
1. **Definition model** (agent.yaml, schemas, deterministic compile) — ours,
   good, framework-independent. Keep.
2. **Reliability backbone** — durable execution: a run survives crashes,
   retries, restarts, and waits without losing work or double-firing. The
   missing layer. No harness provides it. **Adopt, don't build** — rebuilding
   durable execution is a multi-year trap.
3. **Coordination + quality** — agent loop, sub-agents, generator/critic
   quality gate. Loop: adopt a framework; quality gate: build thin.

**Decision: Hermes is not the execution substrate.** At most it stays as a thin
front door (Telegram gateway + memory) that enqueues runs into the durable
engine. Posture 1 (Hermes front door) is a stepping stone to posture 2 (own
thin Telegram bot); the engine is the center of gravity either way, so this
choice isn't load-bearing and can be deferred.

Candidate stacks (choice is language, not capability):
- **Stack A — Python:** DBOS (durable execution as a library on Postgres) +
  Pydantic AI (agent loop) + MCP (tools) + OTel→Phoenix/Langfuse. Matches
  existing Python smartctl.
- **Stack B — TypeScript:** Inngest (single self-hosted binary) + Inngest
  AgentKit (durable by construction) + MCP. Most pre-integrated.

"Engineer so much from scratch" fear, answered: the hard 70% (durable
execution, retries, tracing, agent loop, tool protocol) are commodities to
adopt. What we build from scratch shrinks to: the definition model (exists),
the quality gate (thin), and a thin front door.

**Deployment model (discussed 2026-07-18):** the OS is a self-hosted server
app — one `docker compose up`: the OS service (Telegram bot + scheduler/durable
engine + runner + event router in one process) plus Postgres. Lives on a VPS or
a Mac that stays on. That IS the install story for strangers: clone, set two
keys in .env (OpenRouter, BotFather token), compose up, talk to your bot.
Multi-project = one instance, many agents, each with its own cwd/repo.
Precedent: Paperclip (Node server + React dashboard + DB; doesn't build agents,
adapters hand tasks to existing CLI agents like Claude Code/OpenClaw/Codex).

**Substrate option to weigh:** instead of (or alongside) an embedded agent
framework, the runner can shell out to an existing CLI agent (Claude Code
headless, Codex, …) per workflow run — Paperclip-style adapters. Pros: world-
class substrate for free, zero loop engineering. Cons: less fine-grained
control over tools/steps than Pydantic AI/AgentKit inside durable steps.

**Decisions needed:**
- [x] Postgres: yes.
- [ ] Stack A (Python) or B (TypeScript)?
- [ ] Runner substrate: embedded agent framework vs. CLI-agent adapters vs.
      both (adapter interface with a native default)?
- [ ] Where it runs: always-on box required either way (crons/router) — local
      Mac, small VPS, or cloud VM? (This is the real "cloud hosted?" question —
      it's a $10 VPS decision, not an engineering one.)
- [ ] Front door v1: keep Hermes as gateway, or thin own Telegram bot from
      day one?

---

## 1. The workflow runner  `[x]`  — DECIDED 2026-07-18

A run = six stages, all deterministic except Execute:
**Arm → Assemble → Execute → Check → Judge → Record.**
Arm: trigger fires, ledger row created, `▶ running…` posted to the agent's
topic. Assemble: soul + memory + skills + instructions + trigger payload.
Execute: spawn the brain with the harness enforced. Check: mechanical
output-contract check. Judge: the eval (§3). Record: runner writes the
report, ledger, Telegram post, and coordination event — **even on crash**.

Decisions:
- **Checkpointing at stage boundaries only.** A crash during Execute re-runs
  Execute. Side-effecty workflows (post/send/spend) are marked at-most-once —
  no auto-retry of Execute for those.
- **Retries:** infra failures (API down, timeout) auto-retry 2× with backoff.
  Quality failures never auto-retry — they go through the eval fail_policy.
- **No hard caps (Ian's call — no max_turns/max_cost enforcement).** Instead:
  first-class kill switch (`/pause` in the agent's topic stops triggers +
  kills live runs instantly), live cost shown in the running status line, and
  an alert-only tripwire (ping when a run exceeds ~3× that workflow's typical
  cost — never auto-stop).
- **Steered rewrite:** on eval fail with `rewrite`, the grader's critique
  (which rubric items failed, why, what to change) is fed back into the SAME
  worker session for a directed retry. Max 2 steered rewrites, then escalate
  to Ian with the output + both critiques.

### Pre-decision notes

Deterministic code that wraps every workflow run. The worker LLM never
administers its own run or authors its own report card.

What it must do, in order:
1. **Construct** the run from `harness`: model (OpenRouter), tool allowlist,
   max_turns, cwd, setup scripts. Definition fields become real constraints.
2. **Execute** the job with `job.instructions` as the task.
3. **Check the output contract mechanically** — artifact: file exists +
   non-trivial; structured: JSON validates against the declared schema;
   message: present. No LLM judgment involved in this step.
4. **Run the eval** (see §3) as a separate pass.
5. **Apply fail_policy in code** (see §3).
6. **Write the report itself** — always, including on crash/timeout. Worker
   self-reporting is abolished. Silence becomes impossible.

Also owns: run ledger entry (§4), event emission (§5), retry/timeout policy.

Per the report: the runner = durable-engine workflow (shape, retries,
checkpoints, waits) wrapping an adopted agent framework (the LLM/tool loop
runs *inside* a durable step). We don't hand-roll either half; we write the
glue that compiles agent.yaml into engine workflows.

**Decisions needed:**
- [ ] Agent-loop framework: Pydantic AI vs. AgentKit (follows stack choice)?
- [ ] What is the v1 tool layer — which concrete tools does the runner offer
      (shell, file, web, telegram-send, …), exposed as MCP servers? How do
      existing Hermes "skills" map in?
- [ ] Step granularity: what counts as a checkpointable step in a workflow run
      (per tool call? per job phase?) — decides what a crash can resume.
- [ ] Hard caps: wall-clock timeout per run? token/cost budget per run and per
      agent (report: budget controls are a first-class primitive we're missing)?

## 2. Triggers  `[x]`  — DECIDED
Durable engine owns all scheduling (reconcile diffs crons: add new, remove
stale). Every trigger enqueues a runner run with a payload. **Chat:** the
agent's brain decides when a message means "run my workflow" via a
run_workflow tool — no keyword matching. **Webhooks:** in the schema and
wired, unadvertised in v1. **Parameterized runs:** payload (chat text /
webhook body / upstream report ref) handed to Assemble.

### Pre-decision notes

Today: crons are armed as Hermes crons firing a prose prompt; webhooks call a
Hermes command that may not exist; `chat` arms nothing; `agent_event` arms
nothing (no router). Re-deploy stacks duplicate crons; nothing cleans up stale
ones.

Target: every trigger type resolves to "invoke the runner for agent X /
workflow Y with payload Z."
- **cron** — armed by the OS (system cron/launchd or daemon scheduler), not as
  a Hermes prompt-cron. Reconcile must diff: add new, remove stale.
- **chat** — kernel (Hermes) recognizes intent → calls `smartctl run <agent>
  <workflow>`. Cheap, keep on Hermes.
- **webhook** — needs a real HTTP listener. v1: keep? cut? (was it ever used?)
- **agent_event** — handled by the event router (§5).
- New: **manual run with input** — `smartctl run` should accept a payload
  (chat message text, webhook body, upstream report ref) so workflows can be
  parameterized, not just fired.

**Decisions needed:**
- [ ] Scheduler: system cron / launchd / a small daemon?
- [ ] Keep webhooks in v1 or cut until something needs them?
- [ ] Payload shape for parameterized runs?

## 3. Evals  `[x]`  — DECIDED 2026-07-18

- **Dedicated grader call** — fresh context, sees only output + rubric, never
  the worker's transcript. The CEO reads verdicts; it doesn't issue them.
- **Rubric = mechanical checks first + LLM-judged criteria**, both authored in
  the wizard. Every eval carries ≥1 mechanical check (file exists, schema
  validates, ≥N sources, links resolve…).
- **Grader output is critique, not just a verdict** (feeds §1 steered
  rewrite): pass/fail + which rubric items failed + what to change.
- **Mandatory for unattended workflows** (cron/event/webhook triggers);
  optional for chat-triggered.
- **Calibration:** first ~10 runs of any new workflow, passing outputs go to
  Ian as a "this passed — agree?" digest so the rubric is tuned against his
  bar before it runs unattended.

**Generalized eval interface (locked in discussion):** an eval is just another
worker whose output contract is a fixed verdict. 0..N per workflow, arbitrary.

```yaml
evals:
  - id: code-review
    kind: agent | script      # script = plain code check, same verdict shape
    prompt: "..."             # agent kind: grading instructions
    skills: [...]             # any skills
    inputs: [output, workspace/brand-voice.md, ...]   # what it sees
    context: fresh            # fresh (default) | worker session
    model: optional-override
# every eval returns: { pass: bool, retry: bool, steering: "what to change" }
```

- Evals run in parallel (independent workers). Runner aggregates.
- **Merge mechanism (deterministic, no LLM):** failing evals' steering
  concatenated into one retry prompt + "don't regress the checks you passed."
- **Retry mechanism:** runner holds the worker's session through eval; retry
  resumes the SAME session with merged steering; attempt counter on the run
  row; max attempts → escalate with all attempts + verdicts.
- **Verdict ledger:** every eval verdict = a Postgres row (run, eval id,
  attempt, pass, retried, cost, at). Pass rates and drift stats are queries;
  surfaced in status/chat + CEO brief; exportable to Phoenix/Langfuse later
  (Phoenix = analysis layer, not the gate).
- **HARD RULE — evals are human-authored, always.** The wizard asks forcing
  questions and transcribes Ian's answers; it never drafts, suggests, or
  defaults criteria. Blank stays blank until a human fills it. Applies to
  criteria authorship; grading agents/scripts still execute them. Agents
  (incl. CEO) may flag a weak eval, never edit it.

### Pre-decision notes

Principles:
- **Grader ≠ worker.** Eval is a fresh LLM call, different context, sees only
  the output + the rubric — never the worker's transcript or reasoning.
- **Mechanical checks first.** Every eval should carry at least one
  non-LLM check (file exists, schema validates, ≥N sources, links resolve,
  length bounds, forbidden-phrase list). Cheap, unfakeable.
- **fail_policy enforced in code:**
  - `rewrite` — feed verdict back, re-run job, max K iterations, then escalate.
  - `block` — report written as fail; success event never emitted; downstream
    never fires.
  - `escalate` — Telegram ping to the human with output + verdict.
  - `silent` — verdict logged only.
- **Calibration:** sample x% of passing runs and escalate them for human
  grading anyway, so the rubric can't quietly drift from Ian's bar. Report
  backs this hard: validate the judge against a small set of human labels
  *before* trusting it; binary pass/fail, not 1–10 (scores mean-revert to 7–8).
- **HITL placement (from report):** human checkpoints only where a step is
  high-consequence or hard to reverse (send email, publish, spend money) —
  static interrupts declared in the workflow, not agent self-flagging. The
  durable engine makes indefinite approval-waits free.

Schema changes: rubric entries become typed checks
(`mechanical: <check>` | `llm: <criterion>`), eval gets `grader_model`,
`rewrite_max`.

**Decisions needed:**
- [ ] Is eval mandatory for cron/background workflows? (Leaning yes — the
      unattended ones are exactly where hallucinated quality hides.)
- [ ] Grader model policy: same model, cheaper model, or per-workflow choice?
- [ ] Human calibration sampling — in v1 or later?
- [ ] Score scale: pass/fail only vs. numeric score with threshold?

## 4. Reporting + run ledger (monitoring)  `[ ]`

Today: a report exists only if the worker remembers to write one; pass rate
counts self-graded successes; a crashed run leaves no trace; no cost/duration
anywhere.

Target:
- **Runner-authored envelopes** for every run: status, output-contract result,
  eval verdict, duration, token cost, model, artifacts, error (if crashed),
  transcript path.
- **Run ledger** — one JSONL of every run started/finished across the fleet;
  status.json derived from it. Pass rate = contract passed AND eval passed.
- **Absence detection** — a cron workflow that *didn't* run on schedule is a
  visible failure (the health check compares expected vs. actual runs).
- **Surfacing** — what reaches Telegram vs. what stays on disk: escalations
  and fails push; routine successes are pull ("how's the fleet").

Report adds: adopt OTel GenAI tracing → Phoenix or self-hosted Langfuse
instead of hand-rolling the ledger UI; every run gets a trace + judge score,
and failures become regression datasets. Also **heartbeats** — per-agent
liveness signal, cheap once the durable engine exists (subsumes the absence
detection above).

**Decisions needed:**
- [ ] Full observability stack (OTel + Phoenix/Langfuse) in v1, or plain JSONL
      ledger first and adopt tracing in v2?
- [ ] Keep transcripts of every run? (disk vs. debuggability)
- [ ] Report catalog: keep the per-agent free-form catalog, or tighten now that
      the runner writes envelopes?
- [ ] Push/pull split for Telegram notifications — what's worth interrupting
      Ian for?

## 5. Event router + coordination  `[x]`  — DECIDED
Router lives in the server: report recorded → match agent_event subscriptions
→ enqueue downstream run with the upstream report as payload. Guards, ALL
CONFIGURABLE via the master OS settings (see below): chains logged as chains
("▶ woken by scout's report"); loop guard (default max depth 5, same agent
twice in a chain = blocked + ping); rate guard (default 10 event-wakes per
agent per hour, excess queues + ping). allowed_targets enforced at fire time.

**Master OS settings (new, from this discussion):** one global config
(settings table/file, editable via chat + env) supplying all system rules:
router guards, retry counts (infra retries, max steered rewrites), cost
tripwire multiplier, calibration run count, session idle timeout, etc.
Defaults ship in the template; nothing hardcoded.

### Pre-decision notes

Today: events are appended to `bus.jsonl` and **never read**. Coordination is
fictional.

Target: router (inside the runner process or the daemon) that on every emitted
report matches `agent_event` subscriptions from compiled wiring and invokes the
downstream runner with the upstream report as payload. Guards: `allowed_targets`
enforced at fire time; cycle/limit protection (max chain depth, per-hour cap);
every hop recorded in the ledger.

**Decisions needed:**
- [ ] Does downstream get the full upstream report as input, or just a ref it
      can read from disk?
- [ ] Chain-depth / rate limits — what's sane?

## 6. Sub-agents  `[x]`  — DECIDED
Sub-agents = **parallel helpers inside a run** (fan-out: research N angles,
draft N variants), native via the substrate's task tool — all just part of
Execute. One report/eval/ledger row for the parent run; helper activity visible
in cost + transcript. No identities, topics, or schema changes. **Durable
agent creation stays human-only** (wizard); agents incl. the CEO may PROPOSE
a new agent in #General, never forge one.

### Pre-decision notes

In the vision, absent from schema and engine. First question is what Ian
actually means: (a) ephemeral fan-out *within* a workflow run (runner spawns
N child LLM loops, results merge — like a research fan-out), or (b) a smart
agent creating durable child smart agents. These are very different builds;
(a) is a runner feature, (b) is a fleet-management feature.

**Decisions needed:**
- [ ] Which meaning — (a), (b), or both? What's the concrete use case?

## 7. Skills  `[x]`  — DECIDED (memory still open)
- **Official Agent Skills format (SKILL.md)** — same as Claude Code/Hermes;
  community skills work as-is.
- **One shared skills/ folder on the volume. That's the whole system.** Every
  agent boots with a pointer to it and uses skills as needed — like Hermes.
  **No per-agent allowlists, no skills: field in agent.yaml** (schema change:
  drop it). Workflow instructions may name specific skills to use ("use the
  x-posting skill"), but availability is open — common utility skills (e.g. a
  debug skill) are usable by any agent when needed.
- Install = one-paste in chat → kernel drops it in the folder → fleet-wide
  immediately.
- MCP tool servers: same spirit — one shared config, available to all agents;
  ship ~5 essentials in the template (web search/fetch, filesystem, X,
  telegram-send, browser).
- Safety for irreversible actions lives at the WORKFLOW level (HITL
  checkpoints, at-most-once marking), not skill gating.

### Pre-decision notes

Today: skills copied per-profile at deploy (drift on update); `suggest-skills`
is a hardcoded keyword table naming skills that may not exist.

Target (per report): tools as **MCP servers** — the shared directory becomes a
list of MCP servers any agent's runner can mount; framework-agnostic and
future-proof. Prompt-style skills (SKILL.md) remain files the runner injects.
`suggest-skills` queries what's actually installed. Skip A2A (cross-vendor
agent handoff) — we own every agent.

**Decisions needed:**
- [ ] Are "skills" prompts/instructions (SKILL.md), executable tools (MCP), or
      both — and how does the wizard present each?
- [ ] Which MCP servers does v1 ship with (web search, filesystem, telegram,
      X/twitter, …)?

## 8. Definition-time rigor (wizard + validation)  `[ ]`

The forcing function currently rests on the kernel LLM being strict —
`minLength: 20` means "do the thing please, ok?" is a valid job. Move rigor
into the engine:
- Lint rules that reject weak definitions: instructions must contain concrete
  verbs/steps; artifact paths must be absolute + writable; cron workflows must
  have an eval (per §3 decision); report types must differ meaningfully.
- Wizard emits a **draft review**: engine prints what will actually be
  enforced at runtime so the human confirms reality, not intent.
- Fix known engine bugs while here: reconcile never re-arms triggers;
  duplicate-cron stacking; CEO template never instantiated.

**Decisions needed:**
- [ ] How hard should the linter push back — warnings vs. hard rejects?

## 9. Kernel + CEO  `[x]`  — DECIDED
CEO = a template agent the wizard offers out of the box — NOT special in the
engine; just an agent whose triggers are other agents' reports. Workflows:
daily brief (cron), trend watch (verdict stats), proposals (edits + new
agents — propose only, Ian approves, then it executes via the engine), chat.
People customize their CEO over time like any agent.

**Editing-by-chat is THE editing interface** — never code/yaml by hand. Ask an
agent "what's your workflow?" → it explains from its definition. "Change X" →
it calls the engine edit API, schema-validated, confirms back.

**Work history:** everything already lands in Postgres; every agent gets a
`my_history` tool to query its own runs/reports/verdicts ("what did you do
yesterday?" answered from records). NO auto-injection of recent work into
sessions (Ian's call) — workflows that need history say so in instructions.

### Pre-decision notes

Kernel stays the chat brain on Hermes (create/edit/inspect via smartctl).
CEO becomes real only after §4–5 exist: a scheduled workflow that reads the
ledger + reports, produces the fleet brief, escalates, and (within permissions)
proposes agent edits. CEO edits should be **proposals Ian approves**, not
autonomous mutations — at least until evals are trusted (see notes: a CEO
mutating agents without real evals compounds noise).

**Decisions needed:**
- [ ] CEO autonomy level in v1: read+report only, propose edits, or auto-apply
      low-risk edits?

## 10. Docs honesty  `[ ]`

README/spec claim things that don't exist (event router, "can't hallucinate a
broken agent", agents managing each other). The kernel *reads these docs as its
self-understanding* and will over-claim — the exact Hermes failure mode.
Rewrite docs to state only what's implemented; keep the vision in this PLAN.

---

## 11. Build plan  `[x]`  — DECIDED 2026-07-18

### From scratch, replacing this repo wholesale

The existing code is Python glue around Hermes CLI calls; the locked
architecture is a TypeScript server (Postgres, durable engine, Telegram bot,
Agent SDK sessions). Almost no code carries over — and per Ian: don't let the
old implementation hold the new one back. **Everything in this repo may be
replaced, README included.** What carries over is design, not code: the spec's
concepts, the schema shapes (amended: `skills:` dropped, `evals:` list added,
verdict contract), the wizard's question set, the report-envelope idea.

### Stack (final)

TypeScript · Node server · grammY (Telegram) · Inngest self-hosted (durable
engine) · Postgres (drizzle) · Claude Code: Agent SDK in-process for chat,
headless CLI for background runs · LiteLLM sidecar for OpenRouter models ·
docker compose = server + postgres + litellm; Railway template mirrors it.

### Milestones — each ends with the full QA protocol below

- **M0 — Skeleton.** Repo scaffold, Postgres schema (agents, runs, reports,
  verdicts, events, sessions, settings), config loading, compose file, CI.
  Mock substrate adapter (scripted brain) built FIRST — it's the test rig for
  everything after.
- **M1 — Walking skeleton (the v0.1 Ian demo).** One agent end to end: bot in
  a forum group, chat with an agent (warm SDK session, /new), one cron
  workflow through the full runner (Arm→Assemble→Execute→Check→Record), report
  posted to its topic, ledger row written, crash → failure report. No evals.
- **M2 — Quality.** Eval interface (script + agent kinds), parallel verdicts,
  merge-and-steer retry (same-session resume), escalations, calibration
  digests, pass-rate queries, my_history tool.
- **M3 — Org.** Engine edit API + editing-by-chat, creation wizard, event
  router (chains, loop/rate guards from settings), CEO template + proposals,
  agent-event triggers.
- **M4 — Ship.** Memory interface (file backend + Honcho backend), shared
  skills folder + MCP config + ~5 bundled servers, master settings surface,
  Railway template, onboarding flow, docs rewritten honestly.

### QA protocol (runs at the end of EVERY milestone — non-negotiable)

1. **Review agents.** Parallel reviewers over the milestone's diff:
   correctness/bugs, PLAN-conformance (does the code do what this document
   says — every locked decision is a checklist), and ops/failure-modes.
   Findings adversarially verified before fixing; fixes re-reviewed.
2. **Dry-run simulation.** The mock substrate adapter makes the whole pipeline
   run deterministically with zero API cost. Scripted scenarios: happy path;
   crash injected at each runner stage; eval fail → steer → pass; eval fail ×3
   → escalate; event chain A→B→C; loop attempt A→B→A (must block); rate-limit
   trip; malformed brain output; concurrent runs on one agent.
3. **Live smoke test.** Real Telegram bot + real Claude Code on a throwaway
   agent: walk every code path in the wild (chat, /new, cron fire, report
   post, kill switch, edit-by-chat), reading logs end to end, hunting bugs.
4. **Bug ledger.** Every finding recorded; every fixed bug gets a regression
   test (mock-adapter scenario) before it's closed.

---

## Superseded-by-rebuild: known bugs in the OLD implementation

- No event router despite `deploy.py` claiming one (bus.jsonl never read).
- Harness fields (tools/model/max_turns/loops/cwd/scripts) never enforced.
- `output_contract.schema` stored, never validated against output.
- Eval block: no execution path at all; pass rate counts self-graded success.
- Crashed/skipped runs leave zero trace (silence == health).
- Reconcile prints a dry-run but never re-arms; redeploy stacks duplicate
  Hermes crons; no stale-cron cleanup.
- `suggest-skills` hardcodes possibly-nonexistent skill names.
- `ceo.yaml.tmpl` is never instantiated by anything.
- status.json read-modify-write races under concurrent runs (minor).

# Architecture — one-page orientation

The system in one page, as built. The binding behavioral contract is
[SPEC.md](../SPEC.md); build order and status are in [BUILD.md](../BUILD.md);
decision history is in [PLAN.md](../PLAN.md).

## System diagram

```
Telegram forum group (one topic per agent, #General = the kernel)
   │  messages / commands                     ▲ reports, status posts, pings
   ▼                                          │
grammY bot (src/bot) ─────────────────────────┤
   │                                          │
   ▼                                          │
the manager — always-on Node/TS server, deterministic, never "thinks"
   ├─ engine    (src/engine)   definitions (zod), edit API, SOUL.md compiler
   ├─ sessions  (src/sessions) topic ↔ agent ↔ warm chat session pointers
   ├─ runner    (src/runner)   Arm→Assemble→Execute→Check→Judge→Record
   │                           (durable Inngest function; cron tick; kill switch)
   ├─ evals     (src/evals)    script + agent graders, verdicts, steering
   ├─ router    (src/router)   report events → downstream runs (guards)
   └─ memory    (src/memory)   file | honcho | none, per agent
   │
   ▼ spawns
substrates (src/substrate): claude-code (SDK chat + headless CLI runs) | mock (QA)
   │ models: Anthropic direct, or LiteLLM sidecar → OpenRouter
   ▼ persists
Postgres (drizzle, 9 tables — ALL state)  +  /data volume (agent homes,
                                              skills, mcp.json, transcripts)
```

Four containers via compose (mirrored on Railway): `server`, `postgres`,
`inngest`, `litellm`. The host machine holds nothing.

## Source tree, annotated

```
src/
  index.ts       boot: migrate → seed settings + volume → wire services → bot + Inngest serve
  config.ts      env + settings-table config; SETTINGS_DEFAULTS (SPEC §3.2)
  smoke-run.ts   manual live-smoke script (real substrate, throwaway run)
  bot/           grammY bot: topics, /commands, kernel prompt + wizard tools,
                 proposals one-tap approve, CEO offer, /status, Telegram notifier
  engine/        agent-definition schema + semantic validation, create/edit/deploy
                 API, SOUL.md generation, CEO template
  sessions/      warm chat manager: session pointers, idle release, memory
                 context injection + ingest, chat-timeout handling
  runner/        the six-stage pipeline (pipeline.ts) as an Inngest function;
                 cron tick, enqueue, contract check, record, kill, boot reconcile
  evals/         script + agent graders run in parallel; verdict rows;
                 pass-rate / drift / retry-effectiveness queries
  router/        report event → matching agent_event triggers; chain depth,
                 loop, and rate guards from settings
  substrate/     Substrate interface + adapters: claude-code (Agent SDK chat,
                 headless CLI execute/resume), mock (scripted brain for QA)
  memory/        memory interface: file (MEMORY.md notebook), honcho, none
  tools/         my_history tool (self-scoped; fleet scope for the CEO)
  volume/        boot seeding: skills/, mcp.json, shared/ onto the /data volume
  db/            drizzle schema (9 tables), client, idempotent settings seed
  reports/       report formatting for topic posts
  notify/        notifier interface + noop/recording impls (Telegram impl
                 lives in src/bot/notifier.ts)

test/            270 vitest tests: real Postgres via testcontainers + the mock
                 substrate; every closed bug has a regression test
config/          litellm.yaml, shared mcp.json, postgres-init.sql, MCP add-on docs
skills/          bundled shared skills (Agent Skills format), seeded to the volume
railway/         litellm.Dockerfile (config baked in — Railway has no file mounts)
drizzle/         generated SQL migrations — never hand-edit; run at boot
.github/         CI: typecheck + lint + build + tests + compose-up smoke job
```

## Lifecycle of one run

1. **Trigger** — cron tick, chat `run_workflow`, or an upstream report event.
2. **Arm** — create the `runs` row; post `▶ running…` to the agent's topic.
3. **Assemble** — SOUL.md + memory context + instructions + trigger payload.
4. **Execute** — substrate spawns the brain headless; session ref kept.
5. **Check** — mechanical output-contract check (artifact/schema/message), no LLM.
6. **Judge** — all evals in parallel; fails merge into one steering message →
   `resume()` the same session, re-Check, re-Judge (bounded, then escalate).
7. **Record** — the runner (never the worker) writes the report, posts it,
   pings #General on fail. Record always runs; silence is impossible.
8. **Route** — the report's event wakes downstream `agent_event` workflows
   (allowed_targets + depth/loop/rate guards), chaining new runs.

## Key numbers (2026-07-22)

- **~7,200** lines of TypeScript in `src/`; **~5,900** in `test/`.
- **270** tests across 22 files (mock substrate + real Postgres), all passing.
- **9** Postgres tables (SPEC §4); **13** settings keys (12 seeded defaults +
  internal `telegram.group_id`).
- **69** BUGS.md ledger entries (#1–#69), all closed with regression tests.

# Smart Agent OS

A self-hosted operating system for a fleet of purpose-built AI agents. The
idea: **build the manager, rent the brains.** The manager is an always-on,
deterministic Node server that owns agent definitions, cron schedules, durable
runs, output checking, evals, and reports. The brains are per-run LLM sessions
(Claude Code) that the manager spawns with exact instructions — and never
trusts: a worker never grades its own output and never authors its own report.
You operate the whole thing from a Telegram forum group, one topic per agent.

**Status: not finished.** This README describes only what exists and works
now. The milestone checklist in [BUILD.md](BUILD.md) is the source of truth
for what's built vs. pending; the full design is in [SPEC.md](SPEC.md); a
one-page visual overview is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quickstart

Requirements: Docker with compose, a Telegram account, and an Anthropic API
key (or an OpenRouter key — see below).

1. **Create a Telegram bot (~60 seconds).** Message [@BotFather](https://t.me/BotFather),
   send `/newbot`, pick a name and username, copy the token. Then, still in
   BotFather: `/mybots` → your bot → Bot Settings → Group Privacy → **turn
   privacy off** (the bot must read group messages).
2. **Start the stack:**

   ```sh
   git clone https://github.com/4d-Studio/smart-agent-os.git
   cd smart-agent-os
   cp .env.example .env   # then edit: TELEGRAM_BOT_TOKEN + ANTHROPIC_API_KEY
   docker compose up -d
   ```

   Put the two keys in `.env` (compose reads it automatically) rather than
   inline on the command line — inline env vars vanish on the next
   `docker compose up`, silently breaking the stack.

   macOS note: if Docker runs in a VM (Docker Desktop, colima), clone under a
   path that VM shares with the host (e.g. somewhere in your home directory),
   or the bind-mounted config files won't be visible to the containers.

3. **Verify it's up:**

   ```sh
   docker compose ps        # all four services running, server healthy
   docker compose logs server
   ```

   The server log must show these three lines (order as below):

   ```
   smart-agent-os: volume seeded — …
   smart-agent-os: ready — migrations applied, settings seeded, …
   smart-agent-os: inngest app synced (attempt 1)
   ```

4. **Make a forum group.** Create a Telegram group, enable **Topics** in the
   group settings, and add your bot as an admin (it needs to manage topics).
5. **Message it.** Write anything in the group's General topic. The kernel —
   the manager's own chat persona — answers there, and `/status` shows the
   fleet.

### OpenRouter-only mode

No Anthropic key? Set `OPENROUTER_API_KEY` instead. Claude Code sessions are
then routed through the bundled LiteLLM sidecar to OpenRouter models. Both
keys can also be set together; per-workflow `model` choices route non-Claude
models through LiteLLM automatically.

## What works today

- **Chat with agents** — each agent gets its own forum topic; messages there
  reach a warm Claude Code session carrying that agent's compiled identity
  (SOUL.md). `/new` starts a fresh session.
- **Cron workflows** — agent definitions declare workflows with cron
  triggers; the runner executes them as durable Inngest runs
  (Arm → Assemble → Execute → Check → Judge → Record), with automatic
  infra retries and at-most-once semantics for workflows marked
  `side_effects: true`.
- **Run-on-request** — telling an agent "do your job" makes it call its
  `run_workflow` tool: the full pipeline runs in the background with your
  message as payload.
- **Mechanical output checks** — a workflow's output contract (artifact
  exists / JSON validates / message present) is verified by code, not by the
  model.
- **Evals with steered retries** — human-authored script and agent evals
  grade each run in parallel; failing verdicts merge into one steering
  message and the same session is resumed to fix them (bounded retries, then
  escalation). Every verdict is a ledger row.
- **Reports** — the runner (never the worker) writes every report and posts
  it to the agent's topic: status, verdicts, cost, duration. Crashes still
  produce a failure report — silence is impossible.
- **Kill switch** — `/pause` in an agent's topic instantly stops its
  triggers, cancels queued runs, and kills live sessions. `/resume` re-arms.
  `/status` answers from the database.
- **Monitoring** — cost tripwire pings when a run costs several times its
  workflow's median; fails and escalations ping #General; stale runs are
  reconciled at boot.
- **Creating and editing agents by chat** — the kernel runs the creation
  wizard in #General; every agent session can edit its own definition
  (engine-validated; eval criteria stay human-authored).
- **Agent-to-agent event chains** — a report can wake downstream agents
  (`agent_event` triggers) with loop/depth/rate guards; agents file
  proposals a human approves with one tap; a pre-written CEO template is
  offered once ≥2 agents exist.
- **Memory** — per-agent backend (`file` notebook by default, Honcho with
  `HONCHO_API_KEY`, or `none`): context is injected into every session and
  run, conversations and run outcomes are ingested back, and agents get a
  `memory_query` tool.
- **Skills + MCP** — one shared skills folder (seeded at boot, discovered
  natively by every session) with install-by-chat via the kernel; a shared
  `mcp.json` (filesystem + browser) mounted into every session.
- **Onboarding + settings** — on a fresh install the kernel introduces
  itself, asks about memory, and offers the first agent; master settings are
  readable/editable in kernel chat (known keys, validated).

## What's not built yet

Say-it-plainly list; the kernel tells you the same in chat:

- **Webhook triggers** — wired in the engine, but undocumented and
  unadvertised for v1.
- No shared memory between agents (they share through reports/events).
- No web dashboard, no multi-tenancy, no non-Claude substrate adapters
  (see SPEC §18 for the full non-goals list).

## Architecture

One-page deep dive (annotated source tree, run lifecycle):
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

```
Telegram forum group (one topic per agent)
   │
grammY bot ──► the manager (Node/TypeScript, deterministic — it never "thinks")
                ├─ engine     agent definitions (zod-validated), SOUL.md compiler
                ├─ scheduler  cron → durable runs (self-hosted Inngest)
                ├─ runner     Arm→Assemble→Execute→Check→Judge→Record
                ├─ evals      script + agent graders, steered retries
                ├─ sessions   topic ↔ agent ↔ warm chat session
                └─ reports    runner-authored, posted to topics
   state:  Postgres (drizzle)          files: /data volume (agent homes,
   spawns: Claude Code (SDK for chat,         skills, transcripts, artifacts)
           headless CLI for runs)
   models: Anthropic direct, or LiteLLM sidecar → OpenRouter
```

Four containers via compose: `server`, `postgres`, `inngest`, `litellm`.
Everything persistent lives in Postgres and the `/data` volume; the host
machine holds nothing.

## Settings

Stored in the `settings` table, seeded on first boot (SPEC §3.2). Read and
edit them by chatting with the kernel in #General ("set max chain depth
to 8" — known keys only, values validated). There are deliberately **no hard
cost or turn caps** — monitoring + kill switch instead.

| key | default | meaning |
|---|---|---|
| `router.max_chain_depth` | 5 | max event-chain length |
| `router.max_wakes_per_agent_per_hour` | 10 | event-trigger rate guard |
| `runner.infra_retries` | 2 | auto-retries on infra failure |
| `runner.max_steered_rewrites` | 2 | eval-fail retries before escalating |
| `runner.cost_tripwire_multiplier` | 3 | ping when run cost > N× workflow median |
| `runner.stale_run_minutes` | 120 | runs stranded longer than this reconcile to fail at boot |
| `eval.calibration_runs` | 10 | first N passing runs of a new workflow go to human review |
| `session.idle_release_minutes` | 30 | release warm chat sessions after idle |
| `session.chat_timeout_seconds` | 300 | slower chat replies get an error note |
| `storage.transcript_retention_days` | 30 | transcript cleanup horizon |
| `memory.default_backend` | `"file"` | memory backend for agents set to `default`: file / honcho / none |
| `telegram.general_topic_pings` | true | fails/escalations ping #General |

Environment: `TELEGRAM_BOT_TOKEN` (required), `ANTHROPIC_API_KEY` and/or
`OPENROUTER_API_KEY` (at least one required), optional `HONCHO_API_KEY`
(memory backend), `SMART_OS_DATA`, `DATABASE_URL`, `TZ` (cron timezone,
default UTC). The compose file ships dev-only defaults for the
Inngest/LiteLLM internal keys — generate real ones in `.env` for anything
beyond a test drive.

## Deploying on Railway

Railway runs the same stack. A one-click multi-service template is possible
on Railway, but templates are composed in its dashboard — they can't be
shipped as a repo file, and none is published yet. Until then it's ~5
minutes of clicking: [docs/DEPLOY.md](docs/DEPLOY.md) has the exact
click-by-click steps (`railway.json` configures the server service;
`railway/litellm.Dockerfile` bakes in the config Railway can't mount).

## Development

```sh
npm ci
npm run typecheck && npm run lint && npm test   # tests boot real Postgres via testcontainers (Docker required)
npm run build
```

The QA suite runs the whole pipeline against a scripted mock substrate — no
API keys needed. `BUGS.md` is the bug ledger; every fix carries a regression
test.

## License

[MIT](LICENSE) © Ian Lapham

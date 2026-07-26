# Deploying on Railway

The stack is the same four services as `docker-compose.yml` — **server**
(this repo, Dockerfile) + **Postgres** + **Inngest** + **LiteLLM** — plus a
persistent volume for `/data`.

**The honest state of one-click:** Railway *can* express this whole stack as
a one-click template (multi-service, volumes, required-variable prompts), but
templates are composed and published in Railway's dashboard — there is no
file format for a multi-service template that we can check into this repo.
Until a published template exists for this project, use the manual path
below; it is about 5 minutes of clicking. (If you publish one, see
[Publishing a template](#publishing-a-template-maintainers) and put the
button in the README.)

What the repo does ship:

- [`railway.json`](../railway.json) — build/deploy config for the **server**
  service (Dockerfile builder, restart policy). Railway picks it up
  automatically when you deploy the repo.
- [`railway/litellm.Dockerfile`](../railway/litellm.Dockerfile) — LiteLLM
  with `config/litellm.yaml` baked in, because Railway has no file mounts.

## Manual deploy (~5 minutes)

Prereqs: a Railway account (Hobby plan — the stack is 5 services), your
Telegram bot token (from [@BotFather](https://t.me/BotFather), with group
privacy turned **off** — see the README quickstart), and an
`ANTHROPIC_API_KEY` and/or `OPENROUTER_API_KEY`.

Generate three secrets up front (any random hex works):

```sh
openssl rand -hex 32   # → INNGEST_EVENT_KEY
openssl rand -hex 32   # → INNGEST_SIGNING_KEY  (must be hex)
openssl rand -hex 32   # → LITELLM_MASTER_KEY   (prefix with sk- if you like)
```

### 1. Project + databases

1. Railway dashboard → **New Project**.
2. Right-click the canvas → **Database → Add PostgreSQL**. Rename the
   service to **`Postgres`** (service settings). This is the app database.
3. Add a second PostgreSQL the same way and rename it **`PostgresInngest`**.
   Inngest gets its own database so its tables never collide with the app's
   migrations (same reason compose runs `config/postgres-init.sql`).

### 2. Server (this repo)

1. Right-click → **Add Service → GitHub Repo** → pick your fork/clone of
   this repo. `railway.json` makes it build from the `Dockerfile`.
2. Service settings → **Attach Volume**, mount path **`/data`**.
3. Variables — set:

   | variable | value |
   |---|---|
   | `TELEGRAM_BOT_TOKEN` | your BotFather token (**required**) |
   | `ANTHROPIC_API_KEY` | your key (this and/or the OpenRouter key) |
   | `OPENROUTER_API_KEY` | your key (optional; enables OpenRouter-only mode) |
   | `CLAUDE_CODE_EXECUTABLE` | `/usr/local/bin/claude` |
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
   | `INNGEST_BASE_URL` | `http://inngest.railway.internal:8288` |
   | `INNGEST_SERVE_HOST` | `http://${{RAILWAY_PRIVATE_DOMAIN}}:3000` |
   | `INNGEST_EVENT_KEY` | secret #1 |
   | `INNGEST_SIGNING_KEY` | secret #2 (hex) |
   | `LITELLM_BASE_URL` | `http://litellm.railway.internal:4000` |
   | `LITELLM_MASTER_KEY` | secret #3 |
   | `HONCHO_API_KEY` | optional — enables the honcho memory backend |
   | `TZ` | optional — cron timezone, default UTC |

   The bot talks to Telegram by long polling, so the server needs **no
   public domain** — do not generate one.

### 3. Inngest

1. Right-click → **Add Service → Docker Image** → `inngest/inngest:v1.37.0`.
2. Rename the service to **`inngest`** (the private-network hostname above).
3. Service settings → **Custom Start Command**: `inngest start`.
4. Variables:

   | variable | value |
   |---|---|
   | `INNGEST_EVENT_KEY` | secret #1 (same as the server's) |
   | `INNGEST_SIGNING_KEY` | secret #2 (same as the server's) |
   | `INNGEST_POSTGRES_URI` | `${{PostgresInngest.DATABASE_URL}}` |

### 4. LiteLLM

1. Right-click → **Add Service → GitHub Repo** → the same repo again.
2. Rename the service to **`litellm`**.
3. Variables:

   | variable | value |
   |---|---|
   | `RAILWAY_DOCKERFILE_PATH` | `railway/litellm.Dockerfile` |
   | `ANTHROPIC_API_KEY` | same as the server (or blank) |
   | `OPENROUTER_API_KEY` | same as the server (or blank) |
   | `LITELLM_MASTER_KEY` | secret #3 (same as the server's) |

### 5. Deploy and say hello

1. Deploy everything (Railway deploys as you create; redeploy the server
   last so the databases are up — its boot runs migrations, seeds settings,
   and syncs its functions to Inngest, retrying until Inngest is reachable).
2. Server deploy logs should end with the bot polling; a crash loop on boot
   almost always means a missing/typoed variable from the table above.
3. Create a Telegram **group with Topics enabled**, add your bot as an
   admin, and write anything in the General topic. The kernel answers.

## Caveats

- **Private networking is IPv6.** The internal hostnames
  (`*.railway.internal`) resolve to IPv6 addresses. The server (Node) and
  Inngest (Go) bind dual-stack out of the box; the LiteLLM image binds
  IPv4-only, which is why `railway/litellm.Dockerfile` adds `--host ::`. If
  a service is "connection refused" on `*.railway.internal`, its bind
  address is the first thing to check.
- **Only `/data` persists.** The container filesystem is rebuilt on every
  deploy; agent homes, skills, MEMORY.md files, and transcripts all live on
  the volume, so they survive. Anything a run writes outside `/data` does
  not (e.g. the browser MCP server re-downloads Chromium after a redeploy).
- **Volume size** follows your plan (Hobby 5 GB). Transcript cleanup
  (`storage.transcript_retention_days`, default 30) keeps growth bounded.

## Publishing a template (maintainers)

Once the project runs, Railway can turn it into the real one-click:

1. Project **Settings → Generate Template from Project** — services,
   images, volume, and variable wiring are captured.
2. In the template composer, mark `TELEGRAM_BOT_TOKEN` and
   `ANTHROPIC_API_KEY` / `OPENROUTER_API_KEY` as required variables with
   descriptions, and replace the three shared secrets with generated values
   (`${{secret()}}`) so deployers are prompted for nothing else.
3. Publish, then link it from the README:
   `[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/new/template/<code>)`

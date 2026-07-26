# config/

Files the compose stack and the substrate consume.

## litellm.yaml

Model routing for the LiteLLM sidecar (SPEC §2). Non-Claude models
(provider-prefixed, e.g. `openrouter/...`) route through it; mounted
read-only into the litellm container by docker-compose.

## postgres-init.sql

Creates the separate `inngest` database on a fresh postgres volume so app
migrations never collide with Inngest's tables.

## mcp.json

The **shared MCP server config** (SPEC §14) — one config, mounted into every
substrate session; every agent gets the same tool servers. JSON does not
allow comments, so each server is documented here instead.

Like skills, this file is a **seed**: at boot it is copied to
`$SMART_OS_DATA/mcp.json` only if that file is absent. Edit the volume copy
to change your fleet's servers; it is never overwritten.

### What ships enabled (works headless, no extra keys)

| server | package (pinned) | what it does |
|---|---|---|
| `filesystem` | `@modelcontextprotocol/server-filesystem@2026.7.10` | read/write access rooted at `/data` (the OS volume: agent homes, skills, shared docs) |
| `browser` | `@playwright/mcp@0.0.78 --headless` | drive a headless browser (navigate, click, extract). First use downloads Chromium into the container (~150 MB) and needs its system libraries — if a run fails on browser launch, run `npx playwright install --with-deps chromium` in the server container, or remove this server |

Web **fetch and search need no MCP server**: the Claude Code substrate ships
built-in `WebFetch` and `WebSearch` tools that every session already has.

### Placeholders (need keys — add to the volume copy yourself)

- **X/Twitter** — no keyless server exists. Get X API credentials, then add
  e.g. a community server such as `enescinar/twitter-mcp`:

  ```json
  "twitter": {
    "command": "npx",
    "args": ["-y", "@enescinar/twitter-mcp"],
    "env": {
      "API_KEY": "…", "API_SECRET_KEY": "…",
      "ACCESS_TOKEN": "…", "ACCESS_TOKEN_SECRET": "…"
    }
  }
  ```

  (Verify the package before trusting it — community servers run with your
  keys.)
- **telegram-send** — not bundled: agents don't post to Telegram directly in
  v1; the manager authors every report (SPEC §12). If a workflow truly needs
  raw sends, add a community Telegram MCP server with its own bot token.

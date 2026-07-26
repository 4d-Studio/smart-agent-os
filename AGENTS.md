# Agent instructions

Rules for any agent (or human) working in this repo. Link, don't duplicate:
the documents below are the source of truth.

## Read first

- **[SPEC.md](SPEC.md)** — the behavioral contract. Read the relevant section
  before changing ANY behavior. **Spec wins**: if code and spec disagree, fix
  the code; if the spec must change, change it first and record why in
  [PLAN.md](PLAN.md).
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — one-page orientation:
  system diagram, annotated source tree, run lifecycle.
- **[BUILD.md](BUILD.md)** — build status and the binding QA protocol.

## Ledger discipline

Every finding → a [BUGS.md](BUGS.md) entry (finding/repro/status); every fix
→ a regression test before the entry is closed. No silent fixes.

## Verification gate (before claiming done)

```sh
npm run typecheck && npm run lint && npm test && npm run build
```

Tests boot real Postgres via testcontainers, so Docker must be running. On
macOS with colima:

```sh
export TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/var/run/docker.sock
export DOCKER_HOST="unix://$HOME/.colima/default/docker.sock"
```

## Do not hand-edit

- `drizzle/` — generated migrations (change `src/db/schema.ts`, regenerate).
- Agent `SOUL.md` files on the volume — compiled from definitions (SPEC §6).

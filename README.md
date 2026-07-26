# Smart Agent Kit

A Claude Code plugin that makes agents do real work to a fixed shape:
**define the job → do it → an independent judge checks it → a report is
written.** No server. No hosting. One install.

The problem it solves: hand an agent a loose instruction and it improvises,
grades its own work, and quietly drifts. This forces a schema instead —
you write the quality bar, and the agent literally cannot finish until it
passes.

## What a smart agent is

One markdown file:

- **goal** — what it's for, who it serves, what it does not do
- **workflows** — the actual jobs, each with a trigger and exact instructions
- **evals** — your quality checks (scripts or a judged rubric). You write
  these. The kit never writes them for you.
- **report** — what every run must produce

## Install (2 minutes)

```
claude --plugin-dir /path/to/this-repo
```

Then in any project:

- `/smart-agent-kit:author` — a short interview that writes a valid agent file
- `/smart-agent-kit:run <agent>` — run it; the gate blocks completion until
  your evals pass

## How enforcement works

A Stop hook runs when the agent tries to finish. It validates the report,
runs your eval scripts, and spawns a **fresh read-only judge** for judged
criteria — the worker never grades itself. Fail → the agent gets the exact
reason and keeps working. This is real blocking, not a polite request.

Honest limits and the residual escape routes are documented in
[`SCHEMA.md`](SCHEMA.md) — chiefly the ~8-block ceiling, the `--bare`
warning for scheduled runs, and that Bash writes can bypass path guards.

## Portability

The same schema files run elsewhere, with weaker enforcement:

- **Claude Code** — hard enforcement via hooks (this repo)
- **Paperclip** — the eval becomes a task watchdog agent — see [`docs/paperclip.md`](docs/paperclip.md)
- **Hermes** — advisory only, no delivery gating — see [`docs/hermes.md`](docs/hermes.md)

## Layout

```
SCHEMA.md              the agent-definition format, with a full example
skills/author          the authoring interview
skills/run             the run protocol
scripts/gate.sh        the enforcement gate (Stop hook)
scripts/validate.py    schema validation
examples/              a complete worked agent
docs/                  portability notes + the research behind this design
```

The design history — an earlier standalone server version and why it was
replaced by this — is in [`docs/RESEARCH-portable-schema.md`](docs/RESEARCH-portable-schema.md)
and the git archive commit.

## License

MIT

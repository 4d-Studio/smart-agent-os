# The Smart Agent schema

One agent = one markdown file, by convention `agents/<id>.md`: YAML
frontmatter (the machine-checked contract) + a prose body (the agent's
self-description, read by the worker for voice and scope). The file is
diffable, portable, and needs zero tooling to read.

Validate any definition with:

```sh
python3 scripts/validate.py agents/<id>.md
```

## Full example

```markdown
---
id: daily-fact
goal:
  statement: "Publish one surprising, verifiable fact each morning as a small markdown artifact."
  serves: "Ian — a sixty-second read with coffee"
  out_of_scope: "No news, no opinions, no social posting."
workflows:
  - id: daily-fact
    description: "Research one fact, write it up with its source, report."
    trigger: "0 9 * * *"
    instructions: |
      Find one genuinely surprising, verifiable fact.
      Write out/fact.md: the fact as one bold sentence, two sentences of
      context, and a final line: Source: <url>
    output_contract:
      kind: artifact
      path: out/fact.md
evals:
  - id: has-source-line
    kind: script
    cmd: "grep -Eq '^Source: https?://' out/fact.md"
    retry: true
  - id: actually-surprising
    kind: judged
    criteria: |
      Fail the fact if it is common knowledge, cannot be verified at the
      cited source, or the source is a listicle rather than a primary one.
    retry: true
report:
  path: out/report.md
  must_include:
    - "Fact:"
    - "Source:"
    - "Rejected candidates:"
---

# daily-fact

I find one genuinely surprising fact per day and write it up so it can be
checked, not just believed.
```

A complete runnable copy lives at `examples/EXAMPLE-daily-fact.md` in the
kit (it sits under `examples/` there, not `agents/`, only because a plugin's
own `agents/` directory would be auto-discovered as Claude Code subagents —
in your project, definitions belong in `agents/`).

## Fields

### `id` (required)

Slug (`[a-z0-9._-]`, starts alphanumeric). Names the agent.

### `goal` (required)

| key | meaning |
|---|---|
| `statement` | what the agent produces, one sentence |
| `serves` | who it's for |
| `out_of_scope` | the thing people will wrongly assume it does |

All three are required non-empty strings. `out_of_scope` is a forcing
question, not decoration — it's what keeps a small agent small.

### `workflows` (required, 1..N)

| key | meaning |
|---|---|
| `id` | slug, unique within the file |
| `description` | the job in a sentence |
| `trigger` | **informational**: a 5-field cron string (`"0 9 * * *"`) or `"manual"`. The kit does not schedule anything; whatever invokes the run (you, launchd, GitHub Actions) reads this field. It exists so the validator knows which workflows are unattended (see evals rule below). |
| `instructions` | exact steps, human-authored, as a `|` block. May direct sub-agent fan-out. |
| `output_contract` | what a finished run must leave behind (below) |

`output_contract.kind`:

- `artifact` — file must exist and be non-empty at `path` (relative to the
  project root).
- `structured` — file at `path` must exist and parse as JSON; if
  `json_schema` is present (a **single-line** inline JSON object), the data
  must satisfy it. Supported schema subset: `type`, `required`,
  `properties`, `items`.
- `message` — the run's final assistant message is the deliverable; no
  `path` allowed. The gate checks it is non-empty and, before running evals,
  persists it to `.smart-agent-message.txt` (gate-owned, removed when the
  run ends) — so judged evals grade the actual message, and script evals can
  read it too. Pair it with evals if quality matters.

### `evals` (required list; `[]` allowed — see the rule)

**Evals are human-authored. Always.** The author skill interviews and
transcribes; it never drafts, suggests, or defaults criteria. An empty eval
is more honest than a machine-written one.

| key | meaning |
|---|---|
| `id` | slug, unique |
| `kind` | `script` or `judged` |
| `cmd` | (script) shell command run from the project root; exit 0 = pass; stdout+stderr become the fix instruction on fail. Keep it fast (<10s) — there is no per-eval timeout, only the gate's overall one. |
| `criteria` | (judged) the human's rejection bar, verbatim, as a `|` block. A fresh read-only judge grades the report + artifacts against exactly this text. |
| `retry` | optional bool, default `true`. `false` = a failure here is broken-not-steerable: the gate records `fail` immediately and stops retrying. |

**The scheduled-workflow rule:** if `evals` is `[]` and any workflow's
`trigger` is a cron string, the validator refuses the file unless the
frontmatter carries `no_evals_confirmed: true` — which the author skill
writes only after the human explicitly confirms "no quality gate — you'll
only know it's bad by reading outputs."

### `report` (required)

| key | meaning |
|---|---|
| `path` | where every run writes its report (relative path) |
| `must_include` | list of strings the report must contain **verbatim** — use section headings. `[]` allowed. |

Every run ends with a report at this path; the gate checks it mechanically
(exists, non-empty, contains every `must_include` string).

## How a run is enforced (Claude Code)

1. The run skill writes `.smart-agent-active`
   (`{"agent_file": ..., "workflow": ..., "gate_subagents": false}`) in the
   project root and does the work.
2. On every stop, `scripts/gate.sh` (a Stop/SubagentStop hook) checks
   report → contract → script evals → judged evals. Judged evals spawn a
   **fresh judge** (prompt piped on stdin to `claude -p --bare`, tools
   Read/Grep/Glob) that returns `{"pass": bool, "steering": "..."}` — the
   worker never grades itself and no verdict ever exists as a
   worker-writable file. For `message` contracts the gate persists the
   final assistant message to `.smart-agent-message.txt` so the judge
   grades the deliverable itself, not the worker's report about it.
3. Failures block the stop with a merged, specific fix list (steered
   retry). After 6 attempts, on a failed `retry: false` eval, or when the
   judge returns no parseable verdict 2 stops in a row (broken judge
   infrastructure, not fixable by the worker), the gate writes
   `.smart-agent-status` = `fail` and lets the session end.
4. On success it writes `.smart-agent-status` = `pass`. The status file is
   the invoker's ground truth:
   `{"status", "agent", "workflow", "attempts", "failures", "at"}`.

State files (project root, owned by the gate; Write/Edit is denied on them,
and Bash commands that mention them are denied while a run is active —
best-effort): `.smart-agent-active`, `.smart-agent-attempts`,
`.smart-agent-status`, plus the transient `.smart-agent-message.txt` and
`.smart-agent-judgefail`. Gitignore `.smart-agent-*`. In a git repo the
gate also mirrors the marker to `.git/smart-agent-armed` (session-tagged)
so deleting the visible state files mid-run does not disarm the gate.

Environment overrides: `SMART_AGENT_FILE` / `SMART_AGENT_WORKFLOW` select
the definition without a marker (useful for headless `claude -p` runs);
`SMART_AGENT_MAX_ATTEMPTS` (default 6); `SMART_AGENT_MAX_JUDGE_FAILS`
(default 2, consecutive judge-infrastructure failures before the gate
records fail); `CLAUDE_BIN` points the judge at an alternate binary (used
by tests).

## The YAML subset

The frontmatter is valid YAML, but the kit's zero-dependency validator
(`scripts/validate.py`, ~90-line vendored parser) accepts only the subset
the author skill emits:

- mappings and sequences nested by spaces (no tabs); `- key: value` items
- scalars: bare, `'single'`- or `"double"`-quoted (outer quotes stripped,
  **no escape processing**), ints, floats, `true`/`false`/`null`, `[]`, `{}`
- block scalars `key: |` (literal) and `key: >` (folded)
- `{...}`/`[...]` values must be single-line JSON (that's how
  `json_schema` is written)
- full-line `#` comments only — no inline trailing comments, no anchors,
  no multi-document files

Hand edits outside this subset are refused with a line number. This is a
deliberate trade: one honest parser everywhere beats a PyYAML dependency
the gate can't count on at hook time.

## Portability

The frontmatter keys are ignorable extensions: platforms that don't know
the schema still see a plain markdown file. The same file drives hard
enforcement in Claude Code (hooks), advisory discipline in Hermes
(`docs/hermes.md`), and a watchdog mapping in Paperclip
(`docs/paperclip.md`).

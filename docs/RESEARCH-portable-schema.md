# Research: the portable Smart Agent schema

Question: was the standalone OS over-engineered, and can the schema
(workflow → triggers → evals → reports) ride on existing platforms —
Paperclip, Hermes, Buzz — instead of owning gateway infrastructure?

Verdict: **yes.** The schema is the durable IP; the gateway never was.
Paperclip already ships 90% of the runtime we built, including a real
eval-gate mechanism. The right move is a portable schema kit with thin
per-platform installs.

Full sub-reports summarized below. Researched 2026-07-25.

---

## 1. Paperclip — the winner for the managed-team goal

Canonical repo: `paperclipai/paperclip`. 74.7k stars, MIT, 4 months old,
pushed daily. Node server + React UI + Postgres, self-hosted
(`npx paperclipai onboard` → localhost:3100; VPS/Docker/Fly guides; no
managed cloud yet).

What maps to our schema, feature by feature:

| Ours (standalone OS)        | Paperclip equivalent                          |
|-----------------------------|-----------------------------------------------|
| agent definition            | agent record (role, capabilities, budget) + company skill |
| workflow instructions       | issue description + work mode (Standard/Ask/Plan) |
| cron/webhook triggers       | **routines** — cron or signed webhook, typed variables, catch-up |
| eval gates + steered retry  | **task watchdogs** — a verifier agent that treats every "done" as a claim, checks evidence, reopens/reassigns. Server-enforced. |
| runner-authored reports     | task artifacts + closing comment + full transcripts + per-run cost |
| kill switch / budgets       | budgets auto-pause at 100%; approval gates |
| our Telegram UI             | real web UI, mobile-friendly; Slack/Discord outbound notifications |
| agent-wakes-agent           | @-mention comments + org hierarchy (manager wakes reports) |

Substrate: adapters for Claude Code, Codex, Cursor, Hermes, OpenClaw,
shell, HTTP. Same "rent the brains" model we chose.

Gaps: no Telegram (small bridge off the activity REST API if needed);
HTTP adapter UI-gated; 4,947 open issues (young); skills unsandboxed.

**Shortest path:** ship our schema as a *company template* — agents +
skills (the schema made executable) + routines (triggers) + a QA
watchdog agent (eval gates) — exported via `companies.sh`, importable by
anyone. No new infra at all.

## 2. Hermes — what a cron actually is, and the skill ceiling

Mechanics: Hermes = open-source Python, Claude-Code-style tool loop
(~70 tools, 90-turn cap). A cron = a 60s gateway ticker firing the
stored prompt into a **fresh session** (no history). No retries ever;
failures log to `executions.db` + a failure message. Serial scheduler
can silently skip jobs. Skills = SKILL.md (same format as ours/Claude
Code) and can bundle runnable scripts.

The discipline skill (ultra-light version of our OS inside Hermes):
- **Enforceable:** pin the skill to cron/webhook entry points (both
  accept attached skills) → every scheduled run starts with our
  validate/eval/report scripts in context; scripts are deterministic;
  reports persist; an auditor cron verifies the report trail.
- **The hard ceiling:** no hooks/interception — Hermes cannot *block* a
  model that skips the eval or ignores a failed verdict. Delivery-gating
  is a request, not a rule. ~80% of our runner, minus the guarantee.

Discord multi-agent (Ian's experiment): works — one bot token per
profile, each profile a distinct Discord bot. But bot-to-bot talk is
unsupported (mention loops; a mentioned agent can't see other agents'
messages). Human-orchestrated only, today.

## 3. Buzz (block/buzz) — schema inspiration, not a platform to adopt

Block's Nostr-based human+agent workspace (11.9k stars, launched
July 21). Replaces Slack rather than riding on it — the opposite of our
portability goal — and is very early. What to steal:

1. **The agent unit = one markdown file with YAML frontmatter** —
   config on top (triggers, model, channels), system prompt as the body.
   Diffable, portable, zero tooling.
2. **Ride an existing spec as a superset** (their packs are valid Open
   Plugin Spec) — our schema should be a valid SKILL.md/OPS package with
   `workflow:`/`evals:`/`report:` as ignorable extensions.
3. **Triggers as declarative frontmatter data**, enforced by a thin
   harness, never by prose.
4. **Approval as a suspend-step later steps branch on** — generalize to
   gate `type: human | agent-eval | script`.
5. **Docs honesty discipline:** "works today / being wired / pending"
   tiers, anti-pattern tables, harness-vs-platform delivery tables.
6. **Their gap = our edge:** Buzz has no eval or structured-report
   concept. The schema is additive everywhere, not reinvention.

---

## The plan (multi-part)

**Part 1 — Extract the Smart Agent Kit (the schema, portable).**
New tiny repo: one agent definition format (markdown + YAML frontmatter,
Buzz-style; valid SKILL.md superset) carrying goal / workflows /
triggers / evals (script + rubric) / report shape, plus the runnable
eval scripts and the authoring guide (the wizard's forcing questions as
a doc). Platform-neutral. ~a day, mostly lifted from SPEC.md and the
skills we already wrote.

**Part 2 — Paperclip pilot (primary home for the managed team).**
`npx paperclipai onboard` locally → build the company template: worker
agents on the Claude Code adapter, the Kit as company skills, routines
for triggers, one QA watchdog agent encoding the eval gates, reports as
mandated artifacts. Migrate gtm-scout onto it as the first real agent.
~a day to stand up, then iterate in their UI.

**Part 3 — Hermes discipline skill (for the hosted Hermes + Discord).**
One SKILL.md + scripts: validate-definition, run-evals, write-report;
attach it to every cron/webhook; add the auditor cron that checks the
report trail. Accept the ceiling (no delivery gating). Half a day.
Discord: one profile per agent, human-orchestrated.

**Part 4 — Decide the standalone OS's fate.**
Pause it. Keep the repo — SPEC.md is the Kit's source material, the eval
runner could later serve as Paperclip's external gatekeeper via the HTTP
adapter, and nothing else on the market does durable delivery-gating
yet. Don't run it day-to-day while piloting Paperclip; one system of
record at a time.

## Sources

Paperclip: docs.paperclip.ing (installation, key-concepts, issues,
routines, task-watchdogs, adapters, approvals, skills, API), README,
paperclipai/companies, hermes-paperclip-adapter.
Hermes: hermes-agent.nousresearch.com/docs (architecture, agent-loop,
cron, cron-internals, profiles, discord, skills, webhooks), GitHub
issues #9086/#27327/#30850/#21867/#14853/#57872.
Buzz: github.com/block/buzz @ 07d0265 (README, VISION_AGENT,
ARCHITECTURE, PERSONA_PACK_SPEC, buzz-workflow schema, examples),
HN 48632977.

---

## 4. Enforcement research (2026-07-25): hooks make it real

**Verdict: hard enforcement with zero server is possible in Claude Code.**

- **Stop hooks** block the agent from finishing and feed back the exact
  failure ("eval lint failed; report missing field summary"). Bounded:
  the runtime force-ends after 8 consecutive blocks — so the gate writes
  a pass/fail status file the invoker checks.
- **PreToolUse deny** vetoes tool calls even under bypassPermissions —
  protects the schema/gate files from self-modification (best-effort;
  Bash subprocess writes bypass path rules).
- **The judge trick:** the gate script itself spawns a fresh read-only
  judge (`claude -p --bare`, tools: Read/Grep) and reads its structured
  verdict — the worker never touches a verdict file, so it can't fake it.
- **Plugins bundle skills + hooks in one install** — instructions and
  enforcement travel together: `/plugin install smart-agent@...`.
- **Scheduling without a server:** GitHub Actions cron + claude-code-action
  with the plugin installed, or launchd + `claude -p` (never `--bare`).
- **Pi (earendil-works/pi, 77.5k stars):** you own the loop in TypeScript —
  unbounded enforcement, no permission layer; the harder-core option.
- **Hermes stays advisory** — same kit degrades to ask-nicely there.

### The 4-file kit
1. `smart-agent.yaml` — the schema (workflow, evals, report shape).
2. `gate.sh` — validates report, runs eval scripts, spawns the judge,
   blocks the stop with specific failures; status file for the invoker.
3. `hooks.json` — Stop + SubagentStop → gate.sh; PreToolUse denies edits
   to the kit's own files.
4. `SKILL.md` — the workflow instructions; ships in the same plugin.

Named loopholes: 8-block ceiling, Ctrl-C skips Stop hooks (fine headless),
hooks fail open on timeout, `--bare`/disableAllHooks drop everything,
Bash-subprocess writes, dishonest-but-valid reports (the judge's job),
Routines' hook behavior undocumented (use GH Actions instead).

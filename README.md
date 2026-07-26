# Smart Agent Kit

A Claude Code plugin that makes agents define their work by a schema —
**goal → workflow → human-authored evals → report** — and mechanically
enforces it. No server, no database, no npm install. The whole runtime is
bash + jq + python3 (stdlib only) riding on Claude Code hooks.

The discipline, in four sentences:

1. An agent is **one markdown file** ([SCHEMA.md](SCHEMA.md)): what it
   produces, the exact steps, the quality bar, and what every run must
   leave behind.
2. **Evals are human-authored, always.** The authoring skill interviews
   you and transcribes your bar verbatim; it never drafts criteria.
   Skipping evals on a scheduled workflow takes an explicit confirmation.
3. **The worker never grades itself.** Judged evals run in a fresh,
   read-only judge session; the verdict never exists as a file the worker
   can write.
4. **Finishing is gated.** A Stop hook validates the report and runs the
   evals; failures come back as "fix exactly this" steering. Pass, or the
   run is recorded as a fail a human must look at. Silence is impossible.

This is the portable extract of a larger system (the archived Smart Agent
OS — see [SPEC.md](SPEC.md) for the ancestry, and
[docs/RESEARCH-portable-schema.md](docs/RESEARCH-portable-schema.md) for
why the schema outlived the infrastructure).

## Install (2 minutes)

Requirements: Claude Code, `jq`, `python3`. Nothing else.

Try it in one session:

```sh
git clone <this-repo> smart-agent-kit
claude --plugin-dir ./smart-agent-kit
```

Install it for good: add the repo to a plugin marketplace you control, then

```sh
claude plugin install smart-agent-kit@<your-marketplace>
```

Then, in any project:

- `/author` — interview → writes `agents/<id>.md` → validates it.
- `/run` (or "run the daily-fact agent") — executes a workflow with the
  gate armed.
- Check `.smart-agent-status` afterwards: `{"status": "pass" | "fail", ...}`
  is the invoker's ground truth. Gitignore `.smart-agent-*`.

Worked example: [examples/EXAMPLE-daily-fact.md](examples/EXAMPLE-daily-fact.md)
(in the kit it lives under `examples/`, not `agents/`, because a plugin's own
`agents/` directory would register as Claude Code subagents; in your project,
put definitions in `agents/`).

## What enforcement you actually get (honesty table)

| Platform | Tier | What holds |
|---|---|---|
| **Claude Code** | **Hard** | Stop/SubagentStop hooks block completion until report + contract + evals pass; PreToolUse denies Write/Edit on gate state, kit files, and mid-run agent definitions (plus a best-effort Bash guard on gate state); fresh-judge verdicts. |
| **Hermes** | **Advisory** | Same file + scripts attached to crons as a skill. Hermes has no hooks: a model can skip the eval or ignore a failed verdict. See [docs/hermes.md](docs/hermes.md). |
| **Paperclip** | **Watchdog** | Schema maps to company skills + routines + a verifier agent that reopens tasks. Server-enforced, different mechanism. See [docs/paperclip.md](docs/paperclip.md). |

### Named loopholes (Claude Code tier)

Honest limits of hook-based enforcement — know them before you trust a run:

- **The consecutive-block ceiling.** The runtime force-ends a session after
  ~8 consecutive Stop-hook blocks. The gate therefore gives up itself at
  **6 attempts**, records `status: fail` in `.smart-agent-status`, and lets
  the stop happen — the invoker must check the status file, not assume
  blocking is unbounded.
- **`--bare` drops all hooks.** Never launch scheduled/headless worker runs
  with `claude -p --bare` — that is precisely the run with no gate. Plain
  `claude -p` keeps hooks. (The gate itself spawns its judge with `--bare`
  deliberately, so judging doesn't recurse into the gate.)
- **Bash writes bypass PreToolUse path rules.** The Write/Edit denials are
  best-effort; a worker can `echo >` anything via Bash. Mitigations: a Bash
  PreToolUse guard denies commands that mention the state filenames while a
  run is active (plain-text grep — an obfuscated command walks past it), and
  the gate re-derives every verdict at stop time, so a faked
  `.smart-agent-status` is always overwritten by the truth.
- **Deleting the marker mid-run.** `rm .smart-agent-active` via Bash would
  disarm the gate. Mitigations, layered: the Bash guard above denies the
  obvious form; once the gate has blocked once, the attempts file carries
  the agent/workflow so the gate keeps gating without the marker; and in a
  git repo the gate mirrors the marker to `.git/smart-agent-armed`
  (session-tagged, ignored by other sessions), so deleting every visible
  state file still doesn't disarm it. Residual risk, stated plainly: an
  obfuscated deletion of the marker before the gate has ever run, in a
  project without `.git`, ends the session ungated. The tell is the
  absence: treat a run that leaves no `.smart-agent-status` as a failure —
  the invoker checks for `pass`, not for "no complaints".
- **The `--bare` judge authenticates only via `ANTHROPIC_API_KEY`** (or an
  apiKeyHelper) — bare mode skips keychain/OAuth credentials. If gated runs
  happen where only OAuth login exists, judged evals fail with "Not logged
  in", surfaced in the gate's failure reason. Export the key wherever the
  gate runs.
- **Hooks fail open on timeout/crash.** The gate has a 300s budget
  (hooks/hooks.json); keep script evals fast (<10s each). A gate that dies
  is a gate that didn't run.
- **Ctrl-C skips Stop hooks.** Irrelevant headless; real interactively.
- **A dishonest-but-valid report** passes the mechanical checks by
  construction. That is exactly what judged evals are for — the judge
  grades files on disk, not the worker's claims.
- **One active run per repo directory.** The gate's state files
  (`.smart-agent-active/-attempts/-status`) are fixed names in the cwd, so
  two concurrent `/smart-agent-kit:run` invocations in the same directory
  clobber each other. Run one smart agent per directory at a time, or give
  each its own working directory.

## Scheduling (no server, still no server)

`trigger` in the schema is informational. To actually run on a schedule:

- **GitHub Actions cron** + the Claude Code action with this plugin
  installed, prompt: "run the daily-fact agent" — then a step that fails
  the job unless `.smart-agent-status` says `pass`.
- **launchd/cron on a box you own**:
  `claude -p "use the smart-agent run skill on agents/daily-fact.md" && jq -e '.status=="pass"' .smart-agent-status`
  (never `--bare`; see loopholes).

## Repo layout

```
SCHEMA.md                    the schema spec (self-contained, full example)
.claude-plugin/plugin.json   plugin manifest
hooks/hooks.json             Stop + SubagentStop → gate; PreToolUse → protect
skills/author/SKILL.md       the interview wizard (hard rule: evals are yours)
skills/run/SKILL.md          the worker protocol
scripts/gate.sh              THE CORE: report/contract checks, evals, judge, steered retry
scripts/protect.sh           PreToolUse denials
scripts/validate.py          schema validator + vendored mini-YAML parser + contract checker
scripts/judge-prompt.md      the judge's instructions (strict JSON verdict)
tests/regress.sh             offline regression suite (stub judge via CLAUDE_BIN)
examples/EXAMPLE-daily-fact.md  worked example agent (agents/ in YOUR project)
docs/hermes.md               the same files as an advisory Hermes skill
docs/paperclip.md            schema → Paperclip company mapping
```

## Testing the kit itself

```sh
bash tests/regress.sh
```

The suite runs entirely offline: it pipes crafted hook-input JSON into
`scripts/gate.sh` and `scripts/protect.sh` with `CLAUDE_BIN` pointed at a
stub judge, and covers the happy path, message-contract judging, corrupt
state files, the marker-deletion dodge, judge-failure reporting, and the
PreToolUse denials.

# BUGS.md — bug ledger

Every finding gets an entry; every fix gets a regression test (a mock
scenario) before the bug is closed. Entry format:

```
## <short title>
- finding: what is wrong, where
- repro: exact steps / scenario file that shows it
- status: open | fixed | wontfix
- regression test: path to the test that locks the fix
```

## M0 review findings (2026-07-18)

### 1. Migrations never run — fresh compose up crash-loops
- finding: nothing ever ran the drizzle migrations. `settings` table missing
  on first boot; `drizzle-kit`/`tsx` are devDeps stripped by
  `npm ci --omit=dev`; postgres had no host port, so no recovery path.
- repro: fresh `docker compose up` → server crash-loops on
  `relation "settings" does not exist`.
- fix: `src/index.ts` runs migrations programmatically at boot via
  `drizzle-orm/node-postgres/migrator` (the `drizzle/` folder ships in the
  image). Boot order: migrate → seed → ready.
- status: fixed
- regression test: CI `smoke` job (fresh stack must log
  `smart-agent-os: ready`).

### 2. CI never built the image or booted the stack
- finding: the compose job only ran `docker compose config --quiet`; nothing
  built the Dockerfile or booted the stack, and `npm run build` never ran, so
  bug 1 was invisible. BUILD.md's M0 "compose-up smoke job" box was checked
  but NOT true at review time — corrected: it is true only as of this fix.
- repro: CI green on a stack that crash-loops on first boot.
- fix: `.github/workflows/ci.yml` — `npm run build` added to `checks`; new
  `smoke` job does `docker compose up -d --build` with dummy env and fails
  unless the server logs the ready line within 120s.
- status: fixed
- regression test: the `smoke` job itself.

### 3. LiteLLM sidecar unconfigured + unauthenticated on 0.0.0.0:4000
- finding: no config, no auth, published on all interfaces — an open proxy
  spending the user's API keys.
- repro: `curl http://<host>:4000/v1/...` from any machine on the network.
- fix: port bound to `127.0.0.1:4000`; `config/litellm.yaml` mounted (routes
  `openrouter/*` via `OPENROUTER_API_KEY`); `LITELLM_MASTER_KEY` sourced from
  env with a dev-only default and a TODO-generate note in compose.
- status: fixed
- regression test: none (compose config; covered by the smoke job boot).

### 4. Inngest exposed on 0.0.0.0:8288 with hardcoded committed keys
- finding: `local-event-key`/`local-signing-key` committed in compose and the
  port published on all interfaces.
- repro: `curl http://<host>:8288` from any machine; keys readable in git.
- fix: port bound to `127.0.0.1:8288`; keys sourced from
  `${INNGEST_EVENT_KEY:-…}`/`${INNGEST_SIGNING_KEY:-…}` with dev-only
  defaults and a TODO-generate-per-install comment in compose.
- status: fixed
- regression test: none (compose config; covered by the smoke job boot).

### 5. Inngest and app shared one postgres database
- finding: `INNGEST_POSTGRES_URI` pointed at the `smartos` db — future
  drizzle migrations would collide with inngest-managed tables.
- repro: inspect compose; both URIs identical.
- fix: `config/postgres-init.sql` (mounted into
  `/docker-entrypoint-initdb.d/`) creates a separate `inngest` database;
  inngest now points at it. Note: init scripts run on fresh volumes only.
- status: fixed
- regression test: none (compose config; covered by the smoke job boot).

### 6. Floating image tags
- finding: `inngest/inngest:latest` and `litellm:main-latest` — unpinned,
  non-reproducible deploys.
- fix: pinned to `inngest/inngest:v1.37.0` and
  `ghcr.io/berriai/litellm:main-v1.83.14-stable` (current stable tags at
  time of fix, verified against the registries).
- status: fixed
- regression test: none (compose config).

### 7. No healthchecks / weak dependency ordering
- finding: only postgres had a healthcheck; server/inngest/litellm had none.
- fix: healthchecks added for server (ready file), inngest (`/health`),
  litellm (`/health/liveliness`); server keeps
  `condition: service_healthy` on postgres (inngest/litellm stay
  `service_started` — server does not need them to boot in M0).
- status: fixed
- regression test: none (compose config; smoke job observes boot).

### 8. compose hardcoded DATABASE_URL, ignoring the optional env var
- finding: SPEC §3.1 lists `DATABASE_URL` as optional env, but compose pinned
  it, silently ignoring a user-supplied value.
- fix: `DATABASE_URL: ${DATABASE_URL:-postgres://smartos:smartos@postgres:5432/smartos}`.
- status: fixed
- regression test: none (compose config).

### 9. No .dockerignore; container ran as root
- finding: build context shipped node_modules/.git/.env/.context; runtime
  image ran as root.
- fix: `.dockerignore` added (node_modules, dist, .git, .env, .context);
  Dockerfile drops to `USER node` and pre-creates `/data` owned by node.
- status: fixed
- regression test: none (image config; covered by the smoke job build).

### 10. resume() never matches agentId-scoped steps
- finding: `src/substrate/mock/adapter.ts` called
  `takeBehavior('resume', undefined)`, so a scenario step
  `{ call: 'resume', agentId: 'a' }` could never match — resume steps had to
  be wildcards.
- repro: scenario with an agentId-scoped resume step →
  MockScenarioExhaustedError on resume.
- fix: adapter tracks sessionRef → agentId (set at execute/chat/openChat) and
  matches resume steps on the session's agent.
- status: fixed
- regression test: test/mock-substrate.test.ts
  "matches agentId-scoped resume steps via the session that executed".

### 11. Empty-string env vars treated as present
- finding: `src/config.ts` used `!== undefined` for optional keys, but
  compose passes `${VAR:-}` — guaranteed empty strings — so e.g.
  `honchoApiKey: ''` looked configured.
- repro: `loadEnv({ ..., HONCHO_API_KEY: '' })` → `honchoApiKey === ''`.
- fix: all keys normalized through `present()` — `''` is unset, consistently
  with the required-key check.
- status: fixed
- regression test: test/config.test.ts
  "treats empty-string env values as unset".

### 12. Scenario schemas silently strip typo'd keys
- finding: `src/substrate/mock/scenario.ts` zod objects were non-strict, so a
  typo (`agentID`) was stripped and a targeted step silently became a
  wildcard.
- repro: parse a step with `agentID: 'a'` → validates, matches any agent.
- fix: all scenario schemas are now `z.strictObject`.
- status: fixed
- regression test: test/mock-substrate.test.ts
  "rejects scenario steps with unknown keys instead of stripping them".

### 13. chat() ignored killed sessions
- finding: resume() threw MockKilledError for killed sessions but chat()
  streamed normally after kill — kill-switch tests would pass wrongly.
- repro: openChat with a ref, kill it, chat → streams output.
- fix: chat() checks the killed set (same behavior as resume).
- status: fixed
- regression test: test/mock-substrate.test.ts
  "refuses to chat on a killed session".

### 14. ChatSession.sessionRef required + minted eagerly (SPEC §7)
- finding: `src/substrate/types.ts` made `sessionRef` required with a comment
  wrongly claiming the spec doesn't pin the shape — SPEC §7 pins
  `sessionRef?: string` ("set after first exchange"). The mock's openChat
  also minted a ref eagerly.
- repro: compare types.ts with SPEC §7's ChatSession.
- fix: `sessionRef?: string`, comment corrected; mock openChat returns no ref
  unless resuming a prior one — the first chat exchange assigns it.
- status: fixed
- regression test: test/mock-substrate.test.ts
  "openChat leaves sessionRef unset; the first chat exchange assigns it".

## M2 findings (2026-07-20)

### 15. seedSettings crashed on null-valued defaults
- finding: `SETTINGS_DEFAULTS` gained `'telegram.group_id': null` (Pass B),
  but `seedSettings` inserted every default and the `settings.value` jsonb
  column is NOT NULL — drizzle maps JS null to SQL NULL, so every fresh boot
  and every test DB seed crashed with a not-null violation.
- repro: `seedSettings(db)` on a fresh database with the key present.
- fix: `src/db/seed.ts` skips null-valued defaults; `getSetting` already
  falls back to the in-code default when no row exists, so semantics are
  unchanged ("null until the bot adopts a group").
- status: fixed
- regression test: every test using test/helpers/pg.ts seeds settings; the
  suite fails loudly if this regresses.

## M1/M2 QA review wave 1 (2026-07-20)

### 16. claude CLI missing from the Docker image
- finding: the runtime image never installed `@anthropic-ai/claude-code`, so
  every Execute in compose failed with ENOENT spawning `claude` (verified live
  by the reviewer). The smoke job never noticed — it only watched the ready log.
- repro: `docker compose up`, trigger any workflow run → Execute fails,
  failure report "failed to spawn claude".
- fix: Dockerfile installs `@anthropic-ai/claude-code@2.1.215` globally
  (pinned) in the runtime stage, before `USER node`, so `claude` is on PATH.
- status: fixed
- regression test: CI `smoke` job step "Assert the claude CLI is on PATH in
  the server image" (`docker compose exec server sh -c 'command -v claude'`).

### 17. Kill switch could not reach steered retries (resume registered as agent 'resume')
- finding: `ClaudeCodeSubstrate.resume()` registered its live child under the
  placeholder agentId `'resume'`, so `killAgentProcesses(agentId)` never
  matched a live steered retry — /pause left the rewrite running.
- repro: start a resume against a fake child, call
  `killAgentProcesses('x-poster')` → child not killed (pre-fix).
- fix: `Substrate.resume()` gained an opts object (`agentId`, `model?`,
  `cwd?`, `transcriptPath?`; SPEC §7 amended, noted in PLAN.md); the pipeline
  threads the real agentId and the adapter registers the child under it.
- status: fixed
- regression test: test/claude-code-adapter.test.ts "killAgentProcesses
  reaches a live RESUME (kill switch covers steered retries)".

### 18. Kill switch holes: 'judging' runs skipped + TOCTOU with Arm
- finding: (a) `killAgentRuns` filtered
  `['queued','running','checking','retrying']` — a run mid-Judge ('judging')
  was invisible to /pause and its worker session never substrate.killed.
  (b) TOCTOU: kill could read a run as queued while the pipeline's arm() was
  claiming it — kill recorded "killed before start" while the pipeline ran the
  workflow anyway; conversely mid-pipeline status writes (checking/judging/
  retrying) unconditionally OVERWROTE 'killed', so a kill landing between arm
  and registry-registration ended as a 'success' run.
- repro: runner.test.ts race test (gate the pipeline right after arm, kill,
  release) recorded 'success' pre-fix; a 'judging' row survived killAgentRuns.
- fix: 'judging' added to the kill filter (attempts rows supply its session
  refs); arm() claims the row with a conditional UPDATE (not-terminal only)
  and skips when it lost; the kill path claims queued rows with the same
  conditional-update pattern (losers are treated as live); ALL mid-pipeline
  status writes go through `setRunStatus` (conditional on not-terminal) so
  'killed' is sticky; Record re-checks the row and downgrades to a killed
  outcome instead of recording success.
- status: fixed
- regression tests: test/runner.test.ts "kill reaches a run in judging status
  and kills its attempt session refs", "kill racing arm (arm claims first)
  still ends killed with exactly one report", and the pre-existing "kill
  cancels queued runs with a Record pass" (order kill-first).

### 19. Bot fragility: middleware errors, sequential polling, no restart
- finding: (a) no `bot.catch` — a thrown middleware error rejected the polling
  loop; adoption middleware DB/Telegram calls were unwrapped. (b) grammY's
  built-in polling handles updates sequentially: one hung chat (a stuck brain)
  blocked /pause and everything else. (c) if `bot.start()` died, nothing
  restarted it — the bot stayed silently dead.
- repro: bot.test.ts — hung chat generator then /pause (blocked pre-fix);
  failing getGroupId rejected handleUpdate.
- fix: `bot.catch` installed; adoption middleware wrapped (a failed lookup
  drops one update, never the chain); non-command chat replies are dispatched
  WITHOUT awaiting (commands stay fast-path, /pause instant) with a reply
  timeout from new setting `session.chat_timeout_seconds` (default 300,
  SPEC §3.2 amended) answering "did not reply within Ns"; `runBotForever` in
  index.ts restarts polling with capped exponential backoff (401/409 log
  loudly and retry every 60s).
- status: fixed (restart loop is boot wiring — not unit-tested; verified by
  code review + the compose smoke boot)
- regression tests: test/bot.test.ts "/pause works instantly while a chat is
  hung", "replies with a timeout note when the chat exceeds
  session.chat_timeout_seconds", "survives a failing group lookup in the
  adoption middleware".

### 20. Sessions manager concurrent-acquire race
- finding: two concurrent messages for the same (agent, thread) both missed
  the warm map, each inserted a pointer row and opened a substrate session —
  latent before, LIVE once bot dispatch became concurrent (bug 19).
- repro: `Promise.all([chat(...), chat(...)])` on a cold key → two pointer
  rows, two openChat calls (pre-fix).
- fix: per-key in-flight acquire mutex in ChatSessionManager (`acquiring`
  map); the second caller awaits the first acquire and shares the entry.
- status: fixed
- regression test: test/sessions.test.ts "concurrent first messages share ONE
  pointer row and ONE substrate session".

### 21. Runs rot forever: non-atomic enqueue, no boot reconciliation, no onFailure
- finding: (a) enqueue inserted the run row then sent the Inngest event; a
  failed send left the row 'queued' forever AND its trigger.scheduledFor stamp
  made the cron dedupe silently suppress that occurrence. (b) nothing ever
  reconciled runs stranded non-terminal by a crash — /status lied forever.
  (c) if the pipeline function exhausted its Inngest retries, no Record
  happened.
- repro: tick with a rejecting send (tick.test.ts) → stuck queued row
  (pre-fix); backdated running row survives boot.
- fix: (a) enqueueRun (now taking {db, notifier, send}) marks the run 'fail'
  + records a failure report on send failure and rethrows; tickCron catches
  per-enqueue so one failure doesn't starve the tick; the next occurrence has
  a fresh scheduledFor and enqueues normally. (b) new `runs.created_at`
  column (migration 0001) + `reconcileStaleRuns` at boot: non-terminal runs
  older than new setting `runner.stale_run_minutes` (default 120, SPEC §3.2
  amended) → recordCrash (fail + crash report). (c) the run-workflow Inngest
  function got an onFailure handler that funnels into recordCrash unless the
  run is already terminal.
- status: fixed (onFailure is Inngest wiring — exercised only by code review;
  recordCrash itself is covered by the crash tests)
- regression tests: test/tick.test.ts "a failed enqueue send → run fail +
  failure report; the next occurrence fires normally"; test/runner.test.ts
  "boot reconciliation fails stale non-terminal runs and leaves fresh ones
  alone".

### 22. Steered retries dropped model/cwd/LiteLLM routing and broke across restarts
- finding: resume() spawned with `envFor()` (no model → no LiteLLM base URL),
  no `--model` flag, and a cwd from an in-memory map lost on restart; the
  fork-ref chain (`--resume` forks a NEW session id) lived only in memory, so
  a post-restart replay resumed the original fork point; CLI session state
  lived in the container's home and died with it.
- repro: test/claude-code-adapter.test.ts "resume threads model (flag +
  LiteLLM env), cwd, and the run transcript" (fails pre-fix).
- fix: resume opts carry model/cwd/transcriptPath (SPEC §7 amended); envFor +
  `--model` applied on resume; resume returns the forked sessionRef and the
  pipeline persists it on the attempt row and chains the next resume off it
  (step-memoized, so replay-safe); `CLAUDE_CONFIG_DIR` is set to
  `$SMART_OS_DATA/claude` for every spawn/chat so CLI session state lives on
  the volume and survives container recreation. Path taken: the env var
  exists and is supported by the CLI, so the "re-execute fresh on 'No
  conversation found'" fallback was NOT needed; a resume that still fails
  records a failure report (never crashes the run).
- status: fixed
- regression tests: test/claude-code-adapter.test.ts (resume threading +
  fork-ref return), test/evals.test.ts steer test (pipeline passes
  agentId/cwd/transcript, persists the ref on the attempts row).

### 23. Paused agents still ran via chat
- finding: the run_workflow tool and the pipeline's arm() never checked
  `agents.state` — a paused agent's brain (or an in-flight event) could start
  a real run.
- repro: pause the agent row, call the tool / run the pipeline → run executed
  (pre-fix).
- fix: run_workflow refuses with a "paused — /resume" message
  (isError) and enqueues nothing; arm() marks a queued run for a non-active
  agent 'killed' (bookkeeping only — no report, nothing executed) and skips.
- status: fixed
- regression tests: test/chat-tools.test.ts "refuses to queue for a paused
  agent"; test/runner.test.ts "arm refuses a queued run for a paused agent".

### 24. No shutdown handling; Inngest sync gave up after 60s
- finding: node ran as PID 1 with no signal handlers — `docker compose stop`
  hung 10s then SIGKILLed, orphaning claude children; the Inngest sync loop
  gave up after 30 attempts, permanently disabling cron/event runs on a slow
  Inngest boot; the ready file also claimed more than it knew.
- fix: compose `init: true` on the server; SIGTERM/SIGINT handler stops the
  bot, sessions sweeper, and notifier ticker, SIGKILLs all live substrate
  processes (`killAllProcesses`), closes the HTTP server + DB pool, exits 0
  (8s hard-exit failsafe); syncInngest retries FOREVER with capped backoff
  (logs attempt 1 and every 10th). Readiness choice (the simpler honest
  option): the ready file keeps meaning "migrations + seed + reconcile done,
  HTTP serving" — bot/inngest can be legitimately degraded (CI boots with a
  dummy token) — and the first successful sync writes a separate
  `/tmp/smart-agent-os.synced` marker; the CI smoke job now also waits for
  the "inngest app synced" log line.
- status: fixed (boot wiring — verified by compose smoke + local
  `docker compose stop` timing, not unit tests)
- regression test: CI `smoke` job (claude-binary assert + synced-log wait);
  shutdown behavior verified manually.

## M1/M2 QA review wave 2 (2026-07-20)

### 25. my_history built but never wired as a chat tool
- finding: SPEC §12 gives every agent session a `my_history` tool;
  src/tools/history.ts existed (M2 box checked) but src/bot/chat-tools.ts never
  exposed it — no session could actually query its runs/reports/verdicts.
- repro: `createChatToolsFactory(...)('x-poster')` had only run_workflow;
  `('kernel')` only fleet_status.
- fix: chat-tools.ts exposes `my_history` in every agent session (self scope,
  the session's agent id as actor) and for the kernel with fleet scope — the
  kernel is the human's voice in #General, so it may query ANY agent (noted in
  a code comment). Optional `limit`/`since` args; kernel adds `agent_id`.
- status: fixed
- regression tests: test/chat-tools.test.ts "agent sessions see ONLY their own
  history", "the kernel … queries any agent or the whole fleet", "rejects an
  unparseable since".

### 26. Eval-ledger queries never surfaced in /status
- finding: SPEC §10.2 says pass rates, drift, and retry-effectiveness "are SQL
  queries surfaced in /status, kernel chat, and the CEO brief"; the query
  functions existed (src/evals/queries.ts) but src/bot/status.ts never called
  them — /status showed run counts only.
- repro: /status on an agent with verdicts showed no eval data.
- fix: agent /status appends compact per-eval pass-rate lines (evalPassRates);
  #General /status (and therefore the kernel's fleet_status tool, which calls
  fleetStatusText) appends fleet eval pass rate + steered-retry effectiveness +
  a drift line (first vs last day-bucket over 14d, only when ≥2 buckets).
- status: fixed
- regression tests: test/evals-queries.test.ts "/status for an agent includes
  its per-eval pass rates", "#General /status includes fleet eval pass rate +
  retry effectiveness".

### 27. releaseChat missing from the Substrate interface
- finding: SPEC §7 pins `releaseChat?(sessionRef): Promise<void>` on the
  interface, but src/substrate/types.ts lacked it — the sessions manager
  reached it through a local `Releasable` type cast, the mock never implemented
  it (idle release untestable), and the claude-code impl was sync.
- repro: compare types.ts with SPEC §7; grep the cast in sessions/manager.ts.
- fix: `releaseChat?` added to the interface; manager calls it directly (cast
  deleted, rejections logged); mock records a `releaseChat` call and keeps the
  ref resumable; claude-code signature is async.
- status: fixed
- regression test: test/sessions.test.ts idle-release test now asserts the
  substrate got releaseChat (not kill) and the ref still resumes.

### 28. Structured contracts false-passed non-object output
- finding: src/engine/json-schema.ts validated properties/required only when
  the value was already an object — a schema like
  `{required:['tweet'], properties:{…}}` (no `type`) accepted a bare string,
  so Check called garbage output a success.
- repro: `validateAgainstSchema('bare string', {required:['tweet'],…})` → []
  (pre-fix).
- fix: properties/required now imply object-ness (non-objects fail with
  "expected object"); schemaShapeErrors gained `requireType`, and
  validateDefinition refuses structured contracts without a top-level `type`.
- status: fixed
- regression tests: test/definition.test.ts "validateAgainstSchema enforces
  object-ness implied by properties/required", "rejects structured schemas
  without a top-level type".

### 29. #General replies misrouted to "not bound"
- finding: src/bot/bot.ts routed on `message_thread_id` alone; Telegram sets it
  on REPLIES in the General topic (to the replied-to message id) with
  `is_topic_message` false, so replying to the kernel answered "This topic is
  not bound to an agent" — and replyIn echoed into a bogus thread.
- repro: bot.test.ts update with message_thread_id set and is_topic_message
  absent → "not bound" (pre-fix).
- fix: `topicThreadId()` treats a message as topic-bound only when
  `is_topic_message === true`; resolveTarget and replyIn both use it, so
  #General replies (text and commands) go to the kernel with no thread id.
- status: fixed
- regression test: test/bot.test.ts "routes a reply in #General to the kernel,
  not \"not bound\"".

### 30. Killed-run cost recorded as $0
- finding: recordCrash (src/runner/pipeline.ts) hardcoded `costUsd: 0` on both
  its killed and crash outcomes — a run killed after real attempts lost its
  accrued spend from the ledger (and from the tripwire baseline's inputs).
- repro: run with attempts costing 0.04+0.025, row killed, recordCrash →
  runs.cost_usd 0 (pre-fix).
- fix: recordCrash sums the run's attempts.cost_usd rows and records that on
  both the killed and crashed paths.
- status: fixed
- regression test: test/runner.test.ts "recordCrash on a killed run records
  the cost accrued across attempts".

### 31. killAgentRuns killed every ref on ONE substrate
- finding: src/runner/kill.ts pooled all session refs and killed them on the
  substrate of the FIRST live run's workflow (`break` after one pass) — with
  mixed-substrate workflows on one agent, refs living on the other substrate
  were never killed there.
- repro: agent with a mock and a claude-code workflow, one live run each →
  both refs killed on the mock only (pre-fix).
- fix: refs are grouped per run (registry hits + attempts rows) and each run's
  refs are killed on the substrate resolved from THAT run's workflow.
- status: fixed
- regression test: test/runner.test.ts "killAgentRuns kills each run's refs on
  that run's OWN workflow substrate".

### 32. Transcript growth unbounded
- finding: nothing ever deleted `$SMART_OS_DATA/transcripts/` — run
  transcripts and the materialized eval outputs
  (run-N-attempt-M-output.txt) accumulated forever.
- fix: new setting `storage.transcript_retention_days` (default 30; SPEC §3.2
  amended, seeded like every settings row — no migration needed) +
  `cleanupTranscripts` in src/runner/tick.ts (readdir + mtime cutoff + unlink,
  missing dir = no-op). The minutely cron tick runs it at most once an hour;
  a sweep failure never breaks scheduling.
- status: fixed
- regression tests: test/tick.test.ts "transcript retention deletes files
  older than storage.transcript_retention_days" (fake old files via utimes),
  "…no-op when the transcripts dir does not exist".

### 33. CI never executed a workflow (the gap that hid bug 16)
- finding: the smoke job only watched boot logs — no run ever went through
  engine→runner→Record inside the real container, which is exactly how the
  missing-claude-binary P0 stayed invisible.
- fix: `npm run smoke:run` (src/smoke-run.ts, ships in dist) runs inside the
  server container after the synced-marker wait: writes a mock scenario file,
  creates/updates a throwaway `ci-smoke` agent (mock substrate, chat-triggered,
  SOUL.md written), enqueues a run directly via the Inngest event (bypassing
  Telegram), polls, and exits non-zero unless a reports row lands with status
  success within 120s. Enabler: createSubstrateProvider now lazily loads
  `$SMART_OS_DATA/mock-scenario.json` on the mock's first use (absent file =
  the old fail-loudly empty scenario).
- status: fixed
- regression tests: the CI step "End-to-end run — a mock workflow goes through
  engine→runner→Record inside the container"; unit:
  test/mock-substrate.test.ts "substrate provider scenario file" describe.

### 34. SOUL.md passed to the claude CLI via argv
- finding: execute() passed the full system prompt (SOUL.md, potentially
  kilobytes) as a `--system-prompt` argv value — size-limited and visible in
  the process list.
- checked: the pinned CLI (@anthropic-ai/claude-code@2.1.215) supports
  `--system-prompt-file` — referenced in its --help (under --bare:
  "--system-prompt[-file]") and verified by an actual `-p --system-prompt-file
  /dev/null` run that was accepted (an unknown flag errors out).
- fix: execute() writes the prompt to `$SMART_OS_DATA/tmp/system-prompt-<uuid>.md`,
  spawns with `--system-prompt-file`, and unlinks it after the child exits.
- status: fixed
- regression test: test/claude-code-adapter.test.ts "execute: returns
  sessionRef/cost…" now asserts the flag, the file content at spawn time, its
  cleanup, and that the SOUL text is NOT in argv.

### 35. SDK chat spawned its bundled native binary — libc mismatch in-container
- **Found:** live smoke test (first real chat message). The Agent SDK launched
  `claude-agent-sdk-linux-arm64/claude`, which fails on the image's libc;
  chat sessions died with "failed to launch".
- **Repro:** compose up, adopt group, send any chat message.
- **Fix:** adapter passes `pathToClaudeCodeExecutable` from new env
  `CLAUDE_CODE_EXECUTABLE`; compose sets it to `/usr/local/bin/claude`
  (the installed CLI already verified working by the smoke test).
- **Regression:** live smoke re-run; unit test not feasible (SDK internal).

### 36. Warm chat cwd never created — SDK reports it as a binary-launch failure
- **Found:** live smoke, second chat attempt (after #35). Kernel chat starts
  with cwd = /data/agents/<id>, which doesn't exist on a fresh install;
  node's spawn fails on the missing cwd and the SDK blames the binary/libc.
- **Repro:** fresh volume, adopt group, send a chat message.
- **Fix:** startWarm mkdirSync(cwd, recursive) before launching the session.
- **Regression:** live smoke re-run.

### 37. OpenRouter-only installs had no working default path
- **Found:** live smoke — Ian's Anthropic key is low on credits; he wants to
  run on his OpenRouter key alone. SPEC §3.1 allows OpenRouter-only, but the
  default chat/run path required the Anthropic key.
- **Fix:** adapter envFor(): no Anthropic key + LiteLLM configured → all
  traffic routes via LiteLLM; litellm.yaml maps claude-* → openrouter/
  anthropic/claude-* so default model names keep working.
- **Regression:** live smoke on OpenRouter-only env.

### 38. OpenRouter rejected Claude Code's Anthropic-only params via LiteLLM
- **Found:** live smoke on the OpenRouter-only path — 400 UnsupportedParamsError
  for `context_management` on every chat call.
- **Fix:** `litellm_settings: drop_params: true` in config/litellm.yaml.
- **Regression:** live smoke re-run on OpenRouter-only env.

## M4 findings (2026-07-21)

### 39. typecheck broken: real Honcho client not assignable to HonchoLike
- **Found:** M4 verification gate — `tsc --noEmit` failed in
  src/memory/honcho.ts: `new Honcho(...)` doesn't structurally satisfy the
  mock-friendly `HonchoLike` interface (the SDK's `addMessages` takes a
  strict `MessageAddition`, ours takes `unknown[]` — contravariant params).
- **Fix:** verified the SDK 2.2.0 typings match the backend's runtime usage
  (peer/session/message/addMessages/representation/chat), then one documented
  cast at the adapter boundary in `createHonchoClient`.
- **Regression:** typecheck in CI; the mocked-client tests in
  test/memory.test.ts pin the call shapes.

### 40. `memory.default_backend` was never seeded
- **Found:** M4 audit vs SPEC §16 — the memory service resolves `memory:
  default` via the `memory.default_backend` setting, but the setting existed
  nowhere: not in SPEC §3.2's table, not in SETTINGS_DEFAULTS, so not seeded.
- **Fix:** SPEC §3.2 amended (row added, default `"file"`); key added to
  SETTINGS_DEFAULTS in src/config.ts (seed.ts seeds from it).
- **Regression:** test/config.test.ts exact-match settings test;
  test/memory.test.ts asserts the seeded default equals the module fallback.

### 41. SPEC §14's "5 MCP servers" bundle was unbuildable as written — spec amended
- Not a code bug. Web search/fetch need no MCP server (Claude Code ships
  built-in WebSearch/WebFetch); an X/Twitter server cannot work keyless; a
  telegram-send server contradicts §12 (the manager authors every report).
  SPEC §14 now says what ships enabled (filesystem + playwright browser) and
  points to config/README.md for the documented placeholders.

### M4 integration TODOs (wiring owned by the M3 agent / coordinator)
ALL SEVEN DONE (2026-07-21, integration pass). Regression coverage:
volume-seed.test.ts (seeding, claude/skills link, skillsPointer,
installSkill), sessions.test.ts "memory hooks", runner.test.ts "memory +
skills in the pipeline", chat-tools.test.ts (memory_query, install_skill,
get/set_setting), claude-code-adapter.test.ts (--mcp-config args, merged SDK
mcpServers). Original list, for the record:
1. src/index.ts (boot) → `seedSkills(dataDir)` + `seedMcpConfig(dataDir)`
   from src/volume/seed.ts — run once before the ready-file touch.
2. src/index.ts (boot) → `createMemoryService({ dataDir, defaultBackend:
   () => getSetting(db, 'memory.default_backend'), honchoApiKey:
   env.honchoApiKey })` from src/memory/index.js — construct once, add to
   session + runner deps.
3. src/sessions (session open) → `memory.context(agentId, def.memory)` —
   append to the system prompt after SOUL.md; on /new + idle release,
   `memory.ingest(agentId, def.memory, sessionMessages)`.
4. src/runner/pipeline.ts (Assemble) → `memory.context(...)` — include in
   the assembled context per SPEC §9 stage 2; (Record) →
   `memory.ingest(...)` with the run's messages.
5. src/bot/chat-tools.ts → new `memory_query` tool calling
   `memory.query(agentId, def.memory, question)` — the SPEC §16 dialectic
   tool (file/none backends return a pointer/explanatory string).
6. src/substrate/claude-code (execute + openChat) → pass
   `--mcp-config` / SDK `mcpServers` from `mcpConfigPath(dataDir)`
   (src/volume/seed.ts) so every session gets the shared servers (SPEC §14).
7. src/bot/chat-tools.ts (kernel) → install-by-chat tool writing a
   SKILL.md folder under `skillsDir(dataDir)` (SPEC §14); the seed's
   copy-if-absent rule already protects user edits.

## M3 findings (2026-07-21) — renumbered 42–46 (the section originally reused 39–43, colliding with the M4 findings above)

### 42. Adoption gate swallowed callback queries — one-tap approval could never fire
- **Found:** building M3 proposals (SPEC §17). The bot's adoption-gate
  middleware required `ctx.message`, but callback-query updates (inline
  keyboard taps) carry `ctx.callbackQuery` and no message — so proposal
  Approve/Reject and the CEO offer button would have been dropped before any
  handler ran.
- **Repro:** adopt a group, post any inline-keyboard message, tap a button:
  the callbackQuery handler never runs, the button spins forever.
- **Fix:** gate passes updates with `ctx.message` OR `ctx.callbackQuery`
  (still bound to the adopted group id) — src/bot/bot.ts.
- **Regression:** test/bot.test.ts "lets callback queries from the adopted
  group through to their handlers".

### 43. Record was not idempotent — a replayed Record step double-reported and double-woke downstream agents
- **Found:** M3 review. recordRun runs inside one durable Inngest step; it
  could throw AFTER the report/event insert and routing (the cost-tripwire
  queries were unguarded), so a step retry minted a second report row, a
  second event, and re-routed it — waking downstream agent_event workflows
  twice. recordCrash could then flip an already-success run to fail and emit
  a contradictory report.fail event.
- **Fix:** recordRun reuses an existing report/event row for the run instead
  of inserting twice; an event with non-empty `routed` is never re-routed
  (the router persists `routed` after every enqueue, shrinking the replay
  window to one enqueue); the tripwire check is try/caught (cosmetic, must
  never retry Record); recordCrash returns early when the run is already
  success/fail (mirrors the onFailure hook's guard; killed stays recordable).
- **Regression:** test/router.test.ts "a replayed Record is idempotent".

### 44. Agents could write/edit/delete eval criteria via edit_my_definition (SPEC §10.2 hard rule)
- **Found:** M3 review. §10.2: agents may flag a weak eval, never write or
  edit one — but the rule lived only in prompts. engine.editAgent applied any
  valid patch for agent actors, so an agent could silently delete its own
  quality gate in one tool call.
- **Fix:** engine.editAgent refuses agent-actor patches that change any
  existing workflow's evals or add a new workflow with non-empty evals
  (kernel/human actors transcribe the human and pass).
- **Regression:** test/engine-tools.test.ts "an agent may not write or edit
  eval criteria".

### 45. Approved new_agent proposal with a failed deploy got stuck open forever
- **Found:** M3 review. decideProposal reverted to `open` when deploy threw —
  but createAgent had already inserted the row, so every re-approve hit
  "already exists" and reverted again.
- **Fix:** deploy failure after a successful create marks the proposal
  applied and tells the human the agent is a draft + how to deploy it.
- **Regression:** test/proposals.test.ts "deploy fails still lands applied".

### 46. Agent id "kernel" was creatable — hijacking the kernel prompt + full engine tools
- **Found:** M3 review. chatToolsFor/systemPromptFor key off the literal id
  'kernel'; an agent created with that id would get the kernel system prompt
  and the full engine tool set in its topic.
- **Fix:** engine.createAgent refuses id "kernel" (reserved). 'ceo' stays
  creatable by design — it is the CEO template's own id.
- **Regression:** test/kernel-wizard.test.ts 'the system id "kernel" is
  reserved'.

## Final fix pass (2026-07-21)

### 47. Eval-gate wipe: agents could delete/rename workflows that carry evals
- finding: engine.editAgent's SPEC §10.2 guard (BUGS #44) only iterated the
  NEW workflow list — an agent actor could remove its quality gate anyway by
  renaming the workflow (new id ships `evals: []`) or deleting it outright
  (and later re-adding it eval-less). src/engine/engine.ts.
- repro: agent-actor edit replacing workflow "daily-post" (has evals) with
  "daily-post-v2" (no evals) — applied pre-fix.
- fix: for agent actors the guard ALSO iterates the OLD workflows: any
  workflow with evals that is missing from the new list (deleted or renamed)
  is refused; only kernel/human can remove or rename it. SPEC §10.2 amended.
- status: fixed
- regression test: test/engine.test.ts "SPEC §10.2 eval-gate wipe (BUGS #47)"
  — both exploit paths (rename-with-empty-evals, delete then re-add).

### 48. memory.context() unguarded — a memory-backend outage bricked chat and runs
- finding: sessions/manager.ts (doAcquire) and runner/pipeline.ts (Assemble)
  awaited memory.context() bare; a throwing backend (honcho outage, unreadable
  MEMORY.md) failed session open / crashed the run at Assemble.
- repro: memory hooks whose context() rejects → chat() rejected; pipeline run
  recorded a crash report (pre-fix).
- fix: both call sites try/catch: log + proceed memory-less with a visible
  one-line note in the assembled context ("memory unavailable: <reason>").
- status: fixed
- regression tests: test/sessions.test.ts "a failing memory context does not
  brick chat…"; test/runner.test.ts "a failing memory context does not crash
  the run…".

### 49. §10.2 unattended-no-evals confirm existed only in create_agent
- finding: the explicit human confirm for skipping evals on an unattended
  workflow was enforced only by the kernel's create_agent tool — any EDIT
  could strip the last eval from a cron workflow, or add a cron trigger to an
  eval-less chat workflow, with no §10.2 question asked.
- repro: kernel edit_agent patch emptying a cron workflow's evals — applied
  silently pre-fix.
- fix: engine.editAgent enforces it for every actor: an edit that results in
  an unattended (cron/webhook/agent_event) workflow with zero evals, where it
  previously had evals or the trigger is newly unattended (incl. brand-new
  workflows), is refused unless `confirmedNoEvalsUnattended` is passed. The
  kernel edit_agent tool threads a `confirmed_no_evals_unattended` flag (the
  kernel asks the human the §10.2 question first); agent actors are refused
  outright — an agent can never confirm for the human. SPEC §10.2 amended.
- status: fixed
- regression test: test/engine.test.ts "SPEC §10.2 unattended confirm on
  edits (BUGS #49)"; test/kernel-wizard.test.ts "edit_agent threads the
  §10.2 confirm flag".

### 50. Self-granting ACL: fake allowed_targets + agents minting their own grants
- finding: (a) validateDefinition accepted allowed_targets entries naming
  agents that don't exist — a phantom grant that silently authorizes a future
  agent of that name; (b) an agent could edit ITSELF to add entries to its own
  allowed_targets, granting itself edit/wake authority over anyone.
- repro: agent-actor edit_my_definition patch `allowed_targets: [...them,
  'victim']` — applied pre-fix.
- fix: validateDefinition gained a `knownAgents` option (the engine passes the
  fleet's ids on every create/edit): unknown entries are refused with exact
  errors. engine.editAgent refuses agent-actor self-edits that ADD
  allowed_targets entries (dropping grants stays allowed); kernel/human only.
- status: fixed
- regression tests: test/engine.test.ts "self-granting ACL (BUGS #50)";
  test/definition.test.ts "rejects allowed_targets entries that are not known
  agents".

### 51. routeEvent: one bad match stranded every remaining match
- finding: src/router/index.ts wrapped ONLY the enqueue in try/catch — a
  guard-path failure (settings read, chain/wake-count query, a #General ping
  throwing) aborted the whole per-event loop, permanently stranding the
  remaining matches (Record catches the error, and replay protection rightly
  refuses to re-route a partially-routed event).
- repro: notifier whose pingGeneral rejects + a loop-blocked first match →
  the second (clean) match was never enqueued pre-fix.
- fix: the entire per-match body (guards + pings + enqueue) is try/caught per
  match, like enqueue failures already were; settings are resolved lazily
  inside it. Routed-append semantics unchanged (events.routed persisted after
  every enqueue).
- status: fixed
- regression test: test/router.test.ts "a failing guard ping strands only its
  own match (BUGS #51)".

### 52. set_setting accepted nonsense numbers (0, negatives, fractions)
- finding: settingValueError only checked type + non-negative — e.g.
  `router.max_chain_depth: 0` blocks every wake, `eval.calibration_runs: 0.5`
  never equals a count, `runner.cost_tripwire_multiplier: 0` trips on every
  run.
- fix: count/limit settings (max_chain_depth, max_wakes, infra_retries,
  max_steered_rewrites, calibration_runs, stale_run_minutes,
  idle_release_minutes, chat_timeout_seconds, transcript_retention_days) are
  integer-only with minimum 1; cost_tripwire_multiplier must be ≥ 1. Clear
  refusal messages.
- status: fixed
- regression test: test/chat-tools.test.ts "set_setting bounds (BUGS #52)".

### 53. CEO cron runs couldn't read the ledger it exists to read
- finding: my_history is a CHAT tool; the CEO's cron-triggered daily brief /
  weekly trend watch ran headless with no ledger access at all — its own
  instructions told it to "say so plainly and stop". The flagship template
  shipped briefs that could only apologize or hallucinate.
- fix: Assemble injects a deterministic manager-generated fleet digest
  (last-24h runs/reports per agent, eval pass rates, escalations — plain SQL
  in src/evals/queries.ts ceoFleetDigest) into every run of the agent id
  'ceo'. The CEO-only sanctioned exception to §9's no-auto-injected-history
  rule (its job IS the ledger) — decision recorded in PLAN.md, SPEC §17
  amended; template instructions now reference the digest.
- status: fixed
- regression tests: test/evals-queries.test.ts "ceoFleetDigest";
  test/runner.test.ts "the CEO's runs get the manager-generated fleet digest".

### 54. Proposals laundered agent-authored evals past the §10.2 guard
- finding: decideProposal applies as KERNEL, so an agent could author evals by
  proposal: an edit patch touching workflows[].evals, or a new_agent
  definition shipping non-empty evals, would apply on one human tap without
  anyone noticing the criteria were machine-written.
- fix: decideProposal rejects (status 'rejected') any edit proposal whose
  patch changes any workflow's evals (diffed old vs new per workflow id,
  including deletions) and any new_agent proposal whose definition contains
  non-empty evals — reason: "evals are human-authored — edit them directly in
  chat". Rule recorded in SPEC §17.
- status: fixed
- regression test: test/proposals.test.ts "eval authorship (BUGS #54)" (both
  kinds).

### 55. README claimed settings were SQL-only ("editing by chat is pending")
- finding: README.md §Settings said "Editable today via SQL; editing by chat
  is pending (M4)" — M4 shipped get_setting/set_setting long ago.
- fix: README states settings are read/edited by chatting with the kernel.
- status: fixed
- regression test: none (docs).

### 56. `report.partial` trigger option was unreachable
- finding: the definition schema let a workflow subscribe to
  `on: report.partial`, but nothing in v1 ever records a partial report
  (RunOutcome.reportStatus is success|fail) — the trigger could never fire,
  silently.
- fix: 'report.partial' removed from the agent_event trigger enum
  (src/engine/definition.ts); the reports/events table enums keep the value
  for a future producer. SPEC §5/§11 amended ("partial reserved, unreachable
  in v1"), noted in PLAN.md.
- status: fixed
- regression test: test/definition.test.ts "refuses agent_event triggers on
  report.partial (reserved)".

### 57. `shared/` was never created
- finding: SPEC §4 puts the human-authored reference library at
  $SMART_OS_DATA/shared/ (eval inputs read `shared/…`), but nothing ever
  created it — evals declaring shared inputs infra-failed on a fresh install
  with a bare ENOENT.
- fix: boot volume seeding gained seedShared(): creates shared/ with a
  one-line README explaining it holds human-authored reference docs for
  evals. Copy-if-absent like the rest of the seeding.
- status: fixed
- regression test: test/volume-seed.test.ts "seedShared".

### 58. Check-fail reports lacked the escalation marker
- finding: SPEC §9 stage 4 says a contract fail is "report + escalation", but
  checkedOutcome's fail path set no escalation — the report had no
  "⚠️ escalation" line and the #General ping no "needs attention", unlike
  every other escalation.
- fix: the check-fail outcome sets an escalation ("output contract failed
  (<reason>) — not eval-retryable; needs a human.").
- status: fixed
- regression test: test/runner.test.ts check-fail test now asserts the
  "⚠️ escalation" marker.

### 59. #General pings ignored telegram.general_topic_pings except on fail
- finding: SPEC §3.2/§12 gate #General pings behind
  telegram.general_topic_pings, but only Record's fail ping checked it — the
  cost tripwire, calibration pings, and all three router guard pings
  (depth/loop/rate) fired regardless.
- fix: every #General ping site honors the setting: router guards
  (src/router/index.ts), calibration (pipeline), tripwire (record.ts). The
  spec-named fail/escalation pings keep pinging when the setting is true;
  false silences all of them. SPEC §3.2 row reworded.
- status: fixed
- regression tests: test/router.test.ts "guard pings honor
  telegram.general_topic_pings"; test/runner.test.ts "calibration pings honor
  telegram.general_topic_pings".

### 60. Pre-eval successes consumed calibration slots
- finding: maybeSendCalibrationDigest counted ALL success runs of the
  workflow — a workflow that ran eval-less for a while (then got evals by
  chat) had its calibration window already consumed by runs no rubric ever
  judged, so the human never saw the "this passed — agree?" pings.
- fix: the count only includes success runs with at least one verdicts row
  (i.e. actually judged). SPEC §10.4 wording amended (per-run ping, judged
  runs only), noted in PLAN.md.
- status: fixed
- regression test: test/runner.test.ts "pre-eval successes do not consume
  calibration slots (BUGS #60)".

### 61. Final status edit dropped the cost
- finding: SPEC §9 stage 1: the live status message is "edited in place with
  elapsed time; cost appears at completion" — Record's final edit said only
  "<workflow> — success", never the cost.
- fix: the final edit appends it: "<workflow> — success — $0.14".
- status: fixed
- regression test: test/runner.test.ts happy-path test asserts the final
  editRunStatus text carries the $ amount.

### 62. Spec/code drift: rate guard, transcript naming, script retry knob, TZ
- finding: four small divergences — SPEC §11 said rate-guard overflow QUEUES
  (code skips; BUILD.md documented the simplification but the spec was never
  amended); SPEC §4 said transcripts/<run-id>.jsonl (the adapter always named
  them by sessionRef); SPEC §10.1 said script-eval "retry defaults true" but
  the schema had no retry knob at all; SPEC §9 said "set TZ env; template
  default UTC" but compose never passed TZ.
- fix: SPEC §11 now says skip-not-queue; SPEC §4 says
  transcripts/<session-ref>.jsonl; script evals gained the optional
  `retry: boolean` (default true) and the Judge loop honors it (a retry:false
  script fail escalates instead of steering); compose server env gained
  `TZ: ${TZ:-UTC}`. All noted in PLAN.md.
- status: fixed
- regression test: test/evals.test.ts "a retry:false script eval fail
  escalates"; the rest is spec/compose text (compose config validated by the
  smoke boot).

### 63. CEO offer never fired when a proposal crossed the ≥2-agent threshold
- finding: maybeOfferCeo hung off the kernel's create_agent tool only — a
  fleet whose second agent arrived via an approved new_agent proposal never
  got the one-time CEO offer (SPEC §17 keys the offer on fleet size, not on
  who created the agent).
- fix: the proposal apply path calls maybeOfferCeo after a successful
  new_agent apply (deps carry postGeneral; wired in index.ts).
- status: fixed
- regression test: test/proposals.test.ts "an approved new_agent proposal
  triggers the one-time CEO offer (BUGS #63)".

### 64. Healthcheck markers survived crash-loops
- finding: /tmp/smart-agent-os.ready and .synced persist across an in-container
  crash-loop (compose restarts node, not the container) — a server dying
  after its first successful boot kept reading healthy off the previous
  boot's markers.
- fix: index.ts unlinks both markers as its FIRST action at boot (before
  migrate), so health always reflects the current boot.
- status: fixed
- regression test: none feasible in unit tests (boot wiring); covered by the
  compose smoke boot (ready/synced re-appear each boot).

### 65. Approved-then-crash proposals stranded forever
- finding: decideProposal claims open → 'approved' then applies; a crash
  between the claim and the apply left the row 'approved' forever — the
  buttons are consumed, nothing retries, the human sees an approval that
  never happened.
- fix: the apply logic is extracted (applyClaimedProposal) and boot runs
  reprocessApprovedProposals(): every row still 'approved' is re-applied
  idempotently (an already-existing agent counts as created-then-crashed and
  lands 'applied'; a failing edit reverts to 'open' as usual).
- status: fixed
- regression test: test/proposals.test.ts "boot reprocessing (BUGS #65)"
  (edit apply + new_agent already-exists).

### 66. smoke:run was not re-runnable
- finding: createSubstrateProvider constructed the production MockSubstrate
  once, lazily — the first smoke:run exhausted the scenario's steps, so a
  second run (same server process) died with MockScenarioExhaustedError.
- fix: the provider stats the scenario file per lookup and rebuilds the mock
  whenever the file's mtime changed (each smoke:run rewrites the file). Least
  invasive option; mid-run rewrites only affect the CI-smoke path.
- status: fixed
- regression test: test/mock-substrate.test.ts "reloads the scenario when the
  file changes (BUGS #66)".

### 67. Volume-seed failure crash-looped with no hint
- finding: seedSkills/seedMcpConfig/linkSkillsForClaude at boot were
  unguarded — a read-only or root-owned volume crashed the boot with a bare
  EACCES stack, restart-looping with no explanation.
- fix: seeding is wrapped in index.ts: a clear FATAL log naming the likely
  cause (volume permissions — the container runs as user "node") and how to
  fix it, then exit 1 (fail loud but explained).
- status: fixed
- regression test: none (boot wiring; behavior is a log line + exit code).

### 68. README stranger-test gaps
- finding: fresh-clone follow-along stumbled on four things: no "verify it's
  up" step; keys passed inline (vanish on the next `up`); no warning about
  Docker-VM file sharing on macOS; a `git clone <this repo>` placeholder.
- fix: README quickstart now: uses the real repo URL + matching cd; instructs
  putting the two keys in .env (compose reads it; inline env vanishes —
  .env.example added); notes the macOS Docker-VM file-sharing path
  requirement; adds a verify step (docker compose ps + the three expected
  boot log lines).
- status: fixed
- regression test: none (docs).

### 69. No typing indicator during long replies; raw markdown in Telegram
- **Found:** Ian's live test — replies show literal ** and the bot looks dead
  while the brain thinks (typing action was sent once; it expires after ~5s).
- **Fix:** typingLoop re-sends the typing action every 4.5s until the reply
  lands (src/bot/bot.ts); mdToTelegramHtml converts the markdown subset to
  Telegram HTML with a plain-text fallback on rejected entities, applied to
  chat replies and report posts (src/bot/format.ts, notifier.ts).
- **Regression:** test/format.test.ts (5 cases).

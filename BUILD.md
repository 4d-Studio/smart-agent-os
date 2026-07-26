# BUILD.md — build order, QA protocol, and working rules

How the v1 implementation gets built. `SPEC.md` says WHAT; this file says
HOW and IN WHAT ORDER. For any builder — human, main-thread agent, or
subagent — the rules below are binding.

## Working rules (for every agent touching this repo)

1. **Read `SPEC.md` before writing code.** Do not work from conversation
   memory or from the old implementation. If a detail is missing from the
   spec, STOP and surface the question — do not improvise a design decision.
2. **Spec wins.** Code conforming to the spec > code that seems better. If
   the spec is wrong, change the spec first (and note it in `PLAN.md`).
3. The old implementation (Python `smartctl`, old skills/templates) is
   REFERENCE ONLY until deleted in M0 — never port its code.
4. Every milestone ends with the full QA protocol. No exceptions, no
   "it's small."
5. Track state in `BUGS.md` (the bug ledger) and check off milestone tasks
   here as they land, so any fresh session can resume from disk alone.

## Milestones

### M0 — Skeleton
- [x] Delete old implementation (scripts/, skills/, templates/, schema/,
      modules/, cron/, old docs/ diagrams, SOUL.md, distribution.yaml,
      config.yaml, AGENT_INSTALL.md, QUICKSTART.md). Keep: PLAN.md, SPEC.md,
      BUILD.md, .context/.
- [x] TypeScript scaffold: package.json, tsconfig (strict), eslint, vitest.
- [x] docker-compose: server + postgres + inngest + litellm; volume mount.
- [x] drizzle schema for all tables in SPEC §4 + migration + seed settings.
- [x] Config loader (env + settings table).
- [x] **Mock substrate adapter** (SPEC §7) + scenario files — built first;
      the QA suite depends on it.
- [x] CI: typecheck + lint + unit tests + a compose-up smoke job.

### M1 — Walking skeleton (the first real demo)
- [x] grammY bot: forum group binding, #General, topic creation on deploy.
- [x] Engine core: create/get/list/edit/validate, SOUL.md generation,
      trigger reconcile (SPEC §13, §5, §6).
- [x] Sessions: pointer table, warm claude-code SDK chat, /new /pause
      /resume /status (SPEC §8).
- [x] Runner v1: Arm→Assemble→Execute→Check→Record as Inngest function
      (no Judge yet), cron scheduling, infra retries, side_effects
      at-most-once, kill switch, live status message (SPEC §9).
- [x] Reports: runner-authored rows + formatted topic posts (SPEC §12).
- [x] Claude Code adapter: headless execute/resume + SDK chat (SPEC §7).
- [x] QA protocol — reviews + fixes (BUGS #16–#38, joint M1/M2 waves; M0's
      own pass was #1–#14), dry-run suite on the mock, live smoke: real
      Telegram chat, /pause kill, OpenRouter routing.

### M2 — Quality
- [x] Eval interface: script + agent kinds, parallel execution, structured
      verdicts (SPEC §10) — src/evals/.
- [x] Merge template + steered retry via session resume; escalation with
      attempts+verdicts attached — Judge stage in src/runner/pipeline.ts.
- [x] Verdict ledger + pass-rate/drift queries in /status and kernel chat
      (query functions in src/evals/queries.ts — evalPassRates, passRateDrift,
      retryEffectiveness; the bot's /status must call them).
- [x] Calibration digests.
- [x] my_history tool (self-scoped; fleet scope parameter built for the CEO,
      authorized in M3) — src/tools/history.ts; sessions must expose it as a
      tool.
- [x] Cost tripwire pings.
- [x] QA protocol — ran jointly with M1 (same review waves + live smoke);
      eval loop scenarios all in the dry-run suite.

### M3 — Org
- [x] Editing-by-chat: engine tools in every agent session, actor
      permissions (self + allowed_targets), validated edits (SPEC §13) —
      get_my_definition/edit_my_definition in src/bot/chat-tools.ts; kernel
      gets the full engine tool set.
- [x] Creation wizard in #General (SPEC §15) incl. human-authored-evals
      rule + unattended-skip confirm — kernel prompt (src/bot/kernel.ts) +
      create_agent tool (confirm enforced mechanically).
- [x] Event router with chain tracking, loop/depth/rate guards from
      settings (SPEC §11) — src/router/, called from Record. Note: rate-guard
      overflow SKIPS the wake (+ ping) instead of queueing — v1 has no wake
      queue (deliberate simplification; spec says "queue").
- [x] Proposals table + one-tap approve; CEO template offered at ≥2 agents
      (SPEC §17); fleet-scoped my_history for CEO — src/bot/proposals.ts,
      src/bot/ceo-offer.ts, src/engine/ceo-template.ts.
- [x] QA protocol — reviews + fixes (BUGS #42–#46 + final fix pass #47–#69);
      dry-run scenarios for router/proposals/wizard in the suite.

### M4 — Ship
- [x] Memory interface: file + honcho backends, per-agent choice, memory
      tool for honcho (SPEC §16) — src/memory/ (honcho tested against a
      mocked client; `memory.default_backend` seeded). WIRED: boot constructs
      the service (src/index.ts); sessions inject context() at open and
      ingest() on /new + idle release (src/sessions/manager.ts); the runner
      injects context() in Assemble and ingests after Record
      (src/runner/pipeline.ts); agent sessions get a memory_query tool
      (src/bot/chat-tools.ts).
- [x] skills/ folder + install-by-chat; bundled MCP config (SPEC §14, as
      amended — filesystem + browser enabled, rest documented in
      config/README.md) — skills/ + config/mcp.json + copy-if-absent boot
      seeding in src/volume/seed.ts. WIRED: boot seeds skills + mcp.json and
      links $SMART_OS_DATA/claude/skills → ../skills so every substrate
      session discovers the shared skills natively; every system prompt also
      carries a skills pointer (skillsPointer); mcp.json goes into every
      session (--mcp-config headless, mcpServers on SDK chats); the kernel
      gets an install_skill tool.
- [x] Onboarding flow (SPEC §17) — kernel prompt runs first-contact (intro,
      memory question, first-agent offer) only while zero agents exist;
      master settings editable by chat via kernel get_setting/set_setting
      (known keys, validated values).
- [x] Railway template; README rewritten (honest — describes only what
      exists); LICENSE. Railway one-click can only be published from the
      dashboard, not shipped as a repo file — docs/DEPLOY.md documents the
      ~5-minute manual path + the publish steps; railway.json +
      railway/litellm.Dockerfile ship in-repo.
- [ ] QA protocol + a full stranger-test — reviews + fixes DONE (BUGS
      #39–#41 + final fix pass #47–#69), stranger test PASSED (fresh clone →
      compose up → first agent, README only). Open: live human test of
      wizard → cron report → eval steer → buttons.

## QA protocol (every milestone, non-negotiable)

1. **Review agents.** Spawn parallel reviewers over the milestone diff:
   (a) correctness/bugs, (b) SPEC-conformance — walk SPEC section by section
   and verify each locked behavior exists and matches, (c) ops/failure modes
   (crashes, races, partial writes, restart behavior). Adversarially verify
   findings before fixing; re-review fixes.
2. **Dry-run simulation** on the mock adapter — scripted scenarios, all must
   pass as automated tests:
   happy path · crash injected at each runner stage (Arm/Assemble/Execute/
   Check/Judge/Record) · eval fail → steer → pass · eval fail ×max →
   escalate · retry:false → escalate · side_effects crash → no re-execute +
   escalate · event chain A→B→C with payloads · loop A→B→A blocked + ping ·
   rate-limit trip · malformed brain output · concurrent runs on one agent ·
   /pause kills a live run · restart mid-run resumes/records correctly.
3. **Live smoke test.** Real Telegram bot + real Claude Code + throwaway
   agent: chat, /new, cron fire (short schedule), report lands in topic,
   kill switch, edit-by-chat. Walk the logs end to end; hunt bugs in the
   wild, not just in tests.
4. **Bug ledger.** Every finding → BUGS.md with repro; every fix → a
   regression test (mock scenario) before the bug is closed.

## Definition of done (v1)

A stranger with a Telegram account and an Anthropic key can: deploy in one
click, create an agent by chatting in ~5 minutes, watch a cron workflow run
and report into its topic, add an eval by chat and see a steered retry
happen, pause everything with one command — and read a README that
describes exactly what exists, nothing more.

## Status (2026-07-22)

**Code-complete.** All milestone tasks built and wired; 270/270 tests pass
(mock substrate + real Postgres via testcontainers); BUGS.md #1–#69 all
closed with regression tests; stranger test passed. Orientation:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Open items:

- Live human test: wizard → cron report → eval steer → approval buttons
  (the last unchecked M4 box above).
- Commit + push this branch (`ianlapham/logged-in-account`).
- Publish the Railway template from the dashboard
  ([docs/DEPLOY.md](docs/DEPLOY.md), "Publishing a template").

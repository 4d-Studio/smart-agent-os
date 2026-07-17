# Agent Install Runbook

**Audience: an AI agent (Hermes) installing Smart Agent OS on behalf of a human.**

If you are a Hermes agent and the user said "install this," follow these steps exactly. Do not improvise. Report back after each phase.

---

## ⚠️ WARNINGS — read to the user before doing anything

Tell the user, in plain language:

1. **This creates a NEW, SEPARATE Hermes profile.** It does not modify the profile you (the assistant) are currently running in. Your live agent, its memory, skills, and crons are untouched.
2. **It will register framework skills and a kernel system prompt** *in the new profile only*. That profile's `SOUL.md` is replaced with the Smart Agent OS kernel prompt.
3. **It creates a control-plane directory** at `SMART_OS_HOME` (default `~/.smart-os`) holding agent definitions, a manifest, reports, and an event bus. This persists across updates.
4. **When you later create Smart Agents, the engine will create ADDITIONAL Hermes profiles** — one per agent — each with its own generated system prompt, and (if you configure Telegram) its own bot token and gateway process. Those are real OS processes.
5. **It does NOT touch your secrets.** `.env` and `auth.json` are never read or copied by the installer. You supply keys yourself.
6. **Optional modules** (Honcho memory, vault adapter, dashboard) are **off by default** and only enabled if the user explicitly asks.
7. **Recommendation:** install into a throwaway/sandbox profile first. Do not install into a production profile you rely on.

**Get an explicit "yes, go ahead" from the user before continuing.**

---

## Prerequisites (verify, report if missing)

- Hermes Agent `>= 0.17.0` (`hermes --version`)
- `git` available
- A model API key the new profile can use (OpenRouter/Anthropic/etc.)

---

## Phase 1 — Install the profile distribution

```bash
hermes profile install github.com/4d-Studio/smart-os --name smart-os --alias
```

This creates a Hermes profile named `smart-os` seeded with the kernel prompt, framework skills, schemas, templates, and the `smartctl` engine.

> If installing into a specific existing Hermes host, the operator runs the above on that host. It is a new profile; it does not overwrite `default`.

Report to the user: profile created, path shown by the installer.

## Phase 2 — Configure keys (human action)

The user copies `.env.EXAMPLE` → `.env` in the new profile directory and fills in at minimum a model key. Or runs:

```bash
smart-os setup
```

Do NOT paste keys into chat. Have the user set them directly.

## Phase 3 — Initialize the control plane

From the smart-os profile, the kernel agent runs its init routine (this is what happens when the user says *"initialize smart-os"* in chat):

```bash
python3 -m smartctl init
```

This:
- creates `SMART_OS_HOME` (default `~/.smart-os`) with `agents/`, `reports/`, `events/`, `MANIFEST.json`, `ceo/`
- asks (in chat) which optional modules to enable: `honcho`, `vault`, `dashboard` — all default OFF
- optionally wires a Telegram control bot/home topic if the user wants a human surface

## Phase 4 — Verify

```bash
python3 -m smartctl status
```

Should report: control plane healthy, 0 agents, modules state, schema version.

Report the summary to the user.

## Phase 5 — Hand off

Tell the user they can now, **in chat**:
- *"Create a new smart agent"* — starts the guided ~30-min creation flow
- *"Show fleet status"* — reads the manifest
- *"Show reports for <agent>"* — reads report envelopes

Do not create any agents automatically. Wait for the user.

---

## What NOT to do

- Do not enable Honcho or vault modules unless the user explicitly asks.
- Do not create Smart Agents without running them through the full creation wizard (schema validation must pass).
- Do not copy the user's existing skills/memory/crons into the new profile.
- Do not start any gateway/bot until the user has configured a Telegram token and asked for it.
- Do not install into the `default` profile or any production profile without explicit confirmation.

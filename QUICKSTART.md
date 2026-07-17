# Quickstart — 0 → 1 in 5 minutes

For a stranger who already has:

- **Hermes Agent** installed and working
- their **own** Telegram bot token (or will make one below)
- their **own** OpenRouter API key

You'll install the profile, set your keys, do the one unavoidable manual
BotFather step, start the gateway, and forge your first Smart Agent by chatting.

---

## 1. Install the profile (one line)

```bash
hermes profile install github.com/4d-Studio/smart-os --name smart-os
```

The repo is public — no token needed. This drops the framework (skills,
`smartctl` engine, templates, schemas) into a Hermes profile named `smart-os`.

> Install into a **fresh, throwaway profile** first while you kick the tires.

## 2. Set your keys

Copy the example env and fill in your own values:

```bash
cp .env.EXAMPLE .env
```

Edit `.env`:

```bash
OPENROUTER_API_KEY=sk-or-...        # your OpenRouter key
SMART_OS_HOME=~/.smart-os           # leave default unless you have a reason
```

Leave `HONCHO_API_KEY`, `VAULT_ROOT`, and `SMART_OS_EXEC_SECRET` blank — they're
optional. (`SMART_OS_EXEC_SECRET` only matters if you later put an HTTP endpoint
in front of this deployment; see the note in `.env.EXAMPLE`.)

## 3. The manual BotFather step (unavoidable — here's exactly what to do)

Telegram will not let a program create a bot for you. You do this once, by hand,
in the Telegram app. It takes ~60 seconds:

1. Open Telegram and message **[@BotFather](https://t.me/BotFather)**.
2. Send `/newbot`.
3. Give it a **display name** (anything, e.g. `My Smart OS`).
4. Give it a **username** ending in `bot` (e.g. `my_smart_os_bot`).
5. BotFather replies with a **token** that looks like `123456789:AA...`.
6. Copy that token — it's your Telegram bot token.

Put it where Hermes reads its Telegram gateway token (per your Hermes setup),
then message your new bot once (`/start`) so it can see you.

## 4. Start the gateway

```bash
hermes gateway start
```

This connects your bot to the `smart-os` profile. Anything you now say to the
bot in Telegram is handled by the smart-os kernel agent.

## 5. Forge your first Smart Agent

In the Telegram chat with your bot, just say:

```
create a smart agent
```

The kernel walks you through a guided conversation — goal, skills, one or more
workflows (each with its trigger, harness, job, and required report). When
you're done it compiles and deploys the agent deterministically via `smartctl`,
so you can't hallucinate a broken agent into existence.

Then try:

```
how's the fleet doing?
```

That's it. You now have a running Smart Agent OS. For the full picture read
[`README.md`](./README.md) and [`SMART_AGENT_SPEC.md`](./SMART_AGENT_SPEC.md).

# Honcho memory module (OFF by default)

Enables shared / dialectic memory for Smart Agents via [Honcho](https://honcho.dev).

## Enable

```bash
python3 -m smartctl init --modules honcho
# and set HONCHO_API_KEY in the profile's .env
```

## What it does

When enabled, an agent whose definition has `memory: shared_honcho` or `hybrid`
gets a Honcho-backed memory peer at deploy time. Workers share the same user
workspace but keep their own observations/identity (same model Hermes profiles
use — one AI peer per profile).

## What it does NOT do

- It does not turn on by default.
- It does not force any agent to use shared memory — `memory: private` (the
  default) keeps an agent's memory local to its profile.

## Wiring (deploy-time)

The deploy step, when this module is enabled and an agent requests shared memory:
1. ensures the Hermes `honcho` memory provider is configured in the worker profile
2. points it at the shared workspace so the CEO and workers can reason over
   common context

See Hermes memory-provider docs for the underlying mechanics.

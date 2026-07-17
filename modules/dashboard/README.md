# Dashboard module (OFF by default)

A lightweight, read-only web view over the control plane — agents, workflows,
pass rates, and recent reports. File-backed; no database.

## Enable

```bash
python3 -m smartctl init --modules dashboard
python3 modules/dashboard/serve.py     # serves on http://localhost:8770
```

## What it shows

- Every agent: goal, workflows, triggers, state, pass rate.
- Recent report envelopes across the fleet.
- The event bus.

## What it is NOT

- Not the control plane (that's `SMART_OS_HOME` files).
- Not a second product. It only reads `MANIFEST.json`, `reports/`, `events/`.
- Not on by default. The primary interface is chat + `smartctl status`.

`serve.py` is a stdlib-only HTTP server. Point a browser at it, or tunnel it
(cloudflared / tailscale) for remote viewing.

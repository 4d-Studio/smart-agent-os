# Vault module (OFF by default)

Gives Smart Agents read access to a knowledge vault (any directory of notes /
sources) via a thin search adapter. Does NOT ship a vault — it adapts to yours.

## Enable

```bash
python3 -m smartctl init --modules vault
# and set VAULT_ROOT to the absolute path of your vault
```

## What it does

- Exposes a `vault_search` helper any agent may call from a workflow harness
  (add `vault` to that workflow's tools/skills).
- The adapter runs your vault's own search (vector / FTS / ripgrep) over
  `VAULT_ROOT` and returns ranked snippets.

## What it does NOT do

- It does not copy or index your vault into the repo.
- It does not enable by default.
- It expects `VAULT_ROOT` to already exist with a working search path; the
  module is an adapter, not a search engine.

## Adapter contract

`adapter.sh "<query>" <limit>` prints ranked results (one per line, path + snippet).
Point it at whatever your vault uses. A ripgrep fallback is provided so it works
on a plain folder of markdown with zero setup.

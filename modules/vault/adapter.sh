#!/usr/bin/env bash
# Vault search adapter. Reads VAULT_ROOT. Replace the body with your vault's
# real search command; the ripgrep fallback works on any folder of markdown.
set -euo pipefail
QUERY="${1:-}"
LIMIT="${2:-5}"
ROOT="${VAULT_ROOT:-}"

if [[ -z "$ROOT" || ! -d "$ROOT" ]]; then
  echo "VAULT_ROOT not set or missing" >&2
  exit 1
fi

if command -v rg >/dev/null 2>&1; then
  rg -i --max-count 1 -l "$QUERY" "$ROOT" 2>/dev/null | head -n "$LIMIT" | while read -r f; do
    snip=$(rg -i -m1 -N "$QUERY" "$f" 2>/dev/null | head -c 200)
    echo "$f :: $snip"
  done
else
  grep -ril "$QUERY" "$ROOT" 2>/dev/null | head -n "$LIMIT"
fi

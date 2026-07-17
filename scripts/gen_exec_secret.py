#!/usr/bin/env python3
"""Generate a per-deployment SMART_OS_EXEC_SECRET.

Optional helper. Only needed if you expose a control endpoint in front of
smart-os and want to protect it WITHOUT reusing your model key. Prints a
fresh random hex secret to stdout. Equivalent to `openssl rand -hex 32`.

    python3 scripts/gen_exec_secret.py
    python3 scripts/gen_exec_secret.py >> .env   # then prefix the line with SMART_OS_EXEC_SECRET=
"""
import secrets

if __name__ == "__main__":
    print(secrets.token_hex(32))

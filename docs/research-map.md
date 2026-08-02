# Research map

- `schemas.py`, `compiler.py`, `validation.py`, `models.py`: JSON Schema 2020-12; Lunar Trigger/Goal/State/Evidence/Stop; LangChain Harness/Environment/Task/Verifier.
- `authoring.py`, `commands.py`: human-authored evals and explicit approval from the Workflow Factory synthesis and Eval Engineering.
- `capabilities.py`: current Hermes plugin, cron, toolset, and model-trust documentation.
- `events.py`, `storage.py`: CloudEvents, W3C PROV, OpenTelemetry GenAI, and Hermes `cron/executions.db`.
- `runtime.py`, `service.py`, `tools.py`, `hooks.py`: Lunar evidence loops and the fixed-loop-before-graph decision.
- `checks.py`: Eval Engineering verifier design and SWE-bench execution oracles.
- `judging.py`: MT-Bench, FairEval, G-Eval, FActScore, and sycophancy research.
- `retries.py`: RFC 9110 and AWS idempotent API guidance.
- `scheduling.py`, `audit.py`: current Hermes cron execution history, no-agent mode, deterministic occurrence reconciliation, and IANA timezone/DST behavior.
- `cli.py`, `__main__.py`: native Hermes plugin CLI registration and scriptable no-LLM operator interfaces.
- `traces.py`, `replay.py`, `labeling.py`, `statistics.py`, `comparison.py`: Eval Engineering trace sourcing, frozen fixtures, Cohen’s kappa caveats, and paired bootstrap comparison.

Primary URLs are preserved in `docs/sources.md`; the linked ADRs distinguish evidence, judgment, and rejected alternatives.

# Hermes Workflow Factory

A lean, GitHub-distributed workflow compiler and evidence loop for Hermes Agent.

It converts a human-reviewed job into an approved, versioned contract; runs one fixed state machine; performs deterministic checks before cross-family judging; records a hash-chained local ledger; and exposes replay, calibration, comparison, and mechanical audit operations.

## Install

```bash
hermes plugins install https://github.com/4d-Studio/smart-agent-os --enable
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/workflow-factory"
cp config.example.json "${HERMES_HOME:-$HOME/.hermes}/workflow-factory/config.json"
```

Edit the local config with tool names, environment-variable **names**, project root, and logical model profiles. Credentials never belong in the repository.

```bash
hermes plugins update workflow-factory
hermes plugins remove workflow-factory
```

## Author → approve → run

1. An agent calls `workflow_validate` with workflow source and a `draft_id`.
2. A human invokes `/workflow-approve <draft-id>`. Agent tools cannot mint approval digests.
3. An agent calls `workflow_start`, follows the returned instructions, then calls `workflow_submit` with the required report and evidence.
4. `workflow_status` reads the ledger projection; `workflow_abort` records an explicit terminal abort.

See `examples/gtm-scout/workflow.md` and the bundled `workflow-factory` skill.

## Runtime contract

- One path: `created → executing → checking → [judging] → success|retry|escalated|infra_error`.
- v0.1 executes **read-only workflows only**. Every side-effecting class fails during preflight.
- Retries are bounded. Unknown execution outcomes become terminal `outcome_unknown`.
- Semantic rubrics require human approval. Requested and actual judge provider/model must match.
- Every transition is append-only, hash-chained, fsynced, and can retain a Hermes execution ID.
- Hermes enforcement is advisory-hardened through plugin tools and contracts, not an unbypassable Stop hook.

## Audit and evaluation

```bash
hermes workflow audit
hermes workflow derive-cases --events events.jsonl --output candidates.json
hermes workflow blind --cases pairs.json --tasks-output tasks.json --key-output private-key.json
hermes workflow calibrate --labels labels.json
hermes workflow compare --cases paired-results.json --policy promotion-policy.json
```

Install the no-LLM watchdog locally:

```bash
hermes workflow install-auditor --deliver origin
# Review and run the printed `hermes cron create ... --no-agent` command.
```

Healthy audits print nothing. Missing, late, duplicate, unknown, drifted, orphaned, or non-terminal runs produce an alert.

## Boundaries

- Public GitHub: schemas, code, docs, fixtures, and example policies.
- Host-local only: credentials, provider mappings, delivery routes, schedules, events, answer keys, labels, and production-derived cases.
- v0.1 is a fixed loop, not a graph engine or separate workflow server.
- Production traces propose replay conditions; they are never treated as correct answers.

## Verify

```bash
python3 -m pip install -e '.[dev]'
python3 -m pytest -q -p no:cacheprovider
```

Architecture decisions and primary research mapping are in `docs/`.

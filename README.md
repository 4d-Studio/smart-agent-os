# Hermes Workflow Factory

A lean, GitHub-distributed workflow compiler and evidence loop for Hermes Agent.

It turns a human-reviewed job contract into an approved, versioned workflow; runs one fixed state machine; performs deterministic checks before cross-family model judging; writes a hash-chained local evidence ledger; and promotes revisions only through paired replay evidence.

## Install

```bash
hermes plugins install https://github.com/4d-Studio/smart-agent-os --enable
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/workflow-factory"
cp config.example.json "${HERMES_HOME:-$HOME/.hermes}/workflow-factory/config.json"
```

Edit the local config with tool names, environment-variable **names**, project root, and logical model profiles. Never put credentials in the repository.

## Author → approve → run

1. An agent calls `workflow_validate` with a workflow source and `draft_id`.
2. A human invokes `/workflow-approve <draft-id>`. Agent tool calls cannot mint approval digests.
3. An agent calls `workflow_start`, executes exactly the returned instructions, then calls `workflow_submit` with the required report and evidence.
4. `workflow_status` reads the ledger projection; `workflow_abort` records an explicit terminal abort.

See `examples/gtm-scout/workflow.md` and the bundled `workflow-factory` skill.

## Runtime contract

- One path: `created → executing → checking → [judging] → success|retry|escalated|infra_error`.
- Retries are bounded and routed from the declared side-effect class. Unknown side-effect outcomes never retry.
- Every transition is append-only, hash chained, fsynced, and joined to Hermes with optional `hermes_execution_id`.
- Semantic rubrics require a human approval digest. Requested and actual judge provider/model must match.
- Public GitHub: schemas, code, docs, fixtures, policies. Local only: credentials, provider mappings, routes, schedules, events, and private traces.

## Verify

```bash
python3 -m pip install -e '.[dev]'
python3 -m pytest -q -p no:cacheprovider
```

Architecture decisions and primary research mapping are in `docs/`.

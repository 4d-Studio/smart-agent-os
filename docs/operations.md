# Local operations

## Files

- `$HERMES_HOME/workflow-factory/config.json` — local capabilities and logical model mappings.
- `$HERMES_HOME/workflow-factory/drafts/` — unapproved sources.
- `$HERMES_HOME/workflow-factory/approved/` — immutable compiler envelopes used by runs.
- `$HERMES_HOME/workflow-factory/events.jsonl` — private hash-chained run evidence.
- `$HERMES_HOME/workflow-factory/schedules.json` — local expected cron jobs, pins, deadlines, and timezones.
- `$HERMES_HOME/cron/executions.db` — Hermes execution attempts used by the mechanical auditor.

## Recovery

- Tail corruption fails closed. Preserve the file before calling `EventLedger(path).repair()`; repair only quarantines a malformed final record.
- Never edit prior event lines. Restore from backup or retain the corrupted ledger for investigation.
- `outcome_unknown` is terminal. v0.1 refuses side-effecting workflows entirely.

## Scheduling and audit

Generate a provider-neutral workflow job with `workflow_factory.scheduling.cron_manifest`, then create the Hermes cron locally. Delivery routes and schedules do not belong in GitHub.

Create the no-agent audit wrapper and print its exact installation command:

```bash
hermes workflow install-auditor --schedule '*/5 * * * *' --deliver origin
```

Review and run the printed command. The watchdog calls `hermes workflow audit` without an LLM. Empty stdout means healthy; findings are delivered as alerts.

The auditor compares expected occurrences against `cron/executions.db` and factory envelopes. It detects never-fired, late, duplicate, unknown, orphaned, pin-drifted, workdir-drifted, and overdue non-terminal runs. Occurrences use UTC identities plus IANA timezone matching across DST boundaries.

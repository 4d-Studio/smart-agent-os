# Local operations

## Files

`$HERMES_HOME/workflow-factory/config.json` — local capabilities and logical model mappings.

`$HERMES_HOME/workflow-factory/drafts/` — unapproved sources.

`$HERMES_HOME/workflow-factory/approved/` — immutable compiler envelopes used by runs.

`$HERMES_HOME/workflow-factory/events.jsonl` — private hash-chained run evidence. The optional `hermes_execution_id` joins it to Hermes's native execution ledger.

## Recovery

- Tail corruption fails closed. Call `EventLedger(path).repair()` only after preserving the corrupt file; it quarantines only a malformed final record.
- Never edit prior event lines. Restore from backup or retain the corrupted ledger for investigation.
- `outcome_unknown` is terminal. Reconcile the external system manually; never blind-retry a side effect.

## Scheduling

Generate a provider-neutral manifest with `workflow_factory.scheduling.cron_manifest`, then create the Hermes cron locally. Delivery routes and schedules do not belong in GitHub.

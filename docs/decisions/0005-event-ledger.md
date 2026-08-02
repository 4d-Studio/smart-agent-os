# ADR 0005: Append-only evidence ledger
## Question
What is the durable source of run truth?
## Evidence
CloudEvents standardizes event context; W3C PROV models derivation; Hermes already records process attempts.
## Recommendation
Append immutable semantic events and join cron-backed runs to Hermes execution IDs; rebuild projections from events.
## Rejected
Mutable status rows and dashboards as the source of truth.
## Unknowns
Cross-host aggregation is intentionally deferred.
## Falsification
A crash, failure, or skip cannot be reconstructed from documented ledgers.

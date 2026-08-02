# ADR 0007: Side-effect safety
## Question
When may execution retry?
## Evidence
RFC 9110 and AWS idempotency guidance require explicit semantics; Hermes never auto-reruns unknown attempts.
## Recommendation
Classify effects, derive stable idempotency keys, reconcile uncertainty, and never retry an unproven effect.
## Rejected
Generic retries and attempt-number idempotency keys.
## Unknowns
Provider-specific reconciliation is workflow-owned.
## Falsification
A lost response can produce the same external effect twice.

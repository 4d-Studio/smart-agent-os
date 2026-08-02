# ADR 0006: Logical model profiles
## Question
How do stages select models portably?
## Evidence
Hermes owns credentials, cron pins, and trusted plugin LLM overrides; delegation has no arbitrary per-call model parameter.
## Recommendation
Definitions request logical profiles resolved locally; record the actual model used and fail closed on denied overrides.
## Rejected
Hard-coded provider keys and fictional per-call delegation routing.
## Unknowns
Some providers expose no stable backend fingerprint.
## Falsification
A verdict cannot report the requested and actual model identity.

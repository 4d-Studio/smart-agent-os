# ADR 0002: Source and compiled IR
## Question
How should workflows be authored and executed?
## Evidence
JSON Schema supports explicit contracts; the research separates human specification from runtime state.
## Recommendation
Author restricted YAML frontmatter; execute canonical JSON IR plus a digest lock.
## Rejected
Executing free-form prose or adopting a generic graph DSL.
## Unknowns
The restricted YAML subset may need one additional scalar form after the pilot.
## Falsification
A required pilot workflow cannot be represented without ambiguous parser behavior.

# ADR 0001: Hermes plugin boundary
## Question
How is the factory installed and executed?
## Evidence
Current Hermes plugins register tools, hooks, skills, commands, and host-owned LLM calls.
## Recommendation
Use one standalone plugin with a bundled skill; no server and no Hermes fork.
## Rejected
Skill-only enforcement and a second runtime service.
## Unknowns
Git install behavior may vary across older Hermes versions.
## Falsification
A clean supported Hermes install cannot discover the plugin tools and skill.

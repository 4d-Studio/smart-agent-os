# Security policy

Report vulnerabilities privately to the repository maintainers. Do not open a public issue containing credentials, private traces, or exploitable details.

Security boundaries:

- GitHub stores no credentials, live routes, provider mappings, or private event data.
- Workflow sources declare environment-variable names, never values.
- Approval is reachable only through a human slash command; tool-submitted approval digests are stripped.
- Input contracts are part of that approval digest and are enforced before executor instructions are returned.
- Paths are project-root confined; artifact paths and working directories cannot escape.
- v0.1 refuses every side-effecting workflow during preflight. Unknown read-only execution outcomes terminate as `outcome_unknown`.
- Plugin LLM provider/model overrides remain subject to Hermes's local plugin trust policy.

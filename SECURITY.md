# Security policy

Report vulnerabilities privately to the repository maintainers. Do not open a public issue containing credentials, private traces, or exploitable details.

Security boundaries:

- GitHub stores no credentials, live routes, provider mappings, or private event data.
- Workflow sources declare environment-variable names, never values.
- Approval is reachable only through a human slash command; tool-submitted approval digests are stripped.
- Paths are project-root confined; artifact paths and working directories cannot escape.
- Unknown side-effect outcomes terminate as `outcome_unknown`; no automatic retry occurs.
- Plugin LLM provider/model overrides remain subject to Hermes's local plugin trust policy.

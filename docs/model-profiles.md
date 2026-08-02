# Logical model profiles

Workflows name roles; installations map them locally:

- `executor` (or another source-declared profile): the parent Hermes agent that performs tool work.
- `judge`: structured semantic evaluator from a different family than the executor.
- `auditor`: optional independent evaluator from a third family. Disagreement escalates.

Mappings live in `$HERMES_HOME/workflow-factory/config.json`, not GitHub. Hermes still owns credentials and enforces plugin LLM override trust under its plugin configuration.

Allow only the configured judge/auditor routes in local `config.yaml`:

```yaml
plugins:
  entries:
    workflow-factory:
      llm:
        allow_provider_override: true
        allow_model_override: true
        allowed_providers: [YOUR_JUDGE_PROVIDER, YOUR_AUDITOR_PROVIDER]
        allowed_models: [YOUR_JUDGE_MODEL, YOUR_AUDITOR_MODEL]
```

The ledger records the requested logical profile and the actual provider/model returned by Hermes. A mismatch between the approved judge mapping and actual provider/model fails closed as infrastructure error; it never silently falls back.

Hermes does not currently expose an arbitrary per-node model override for parent tool execution. The factory therefore returns executor instructions to the invoking Hermes agent and records the logical profile. It does not fake unsupported routing.

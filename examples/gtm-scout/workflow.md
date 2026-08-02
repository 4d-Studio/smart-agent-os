---
api_version: workflow.4d/v1
id: gtm-scout
goal:
  statement: Identify one evidence-backed go-to-market wedge for a named product and audience
  serves: A founder deciding the next seven-day acquisition experiment
  out_of_scope: Autonomous posting, outreach, purchasing, or account mutation
capability: Research one narrow market question and return a decision-ready experiment
trigger:
  kind: manual
  schedule: null
environment:
  cwd: .
  required_tools: ["web_search", "web_extract"]
  required_env_names: []
  network: allowlist
  clock: live
execution:
  executor_model_profile: executor
  retry_cap: 1
  side_effect_class: read_only
input_contract:
  properties: {"product":"string","audience":"string","question":"string"}
  required: ["product","audience","question"]
  additional_properties: false
output_contract:
  kind: structured
  path: null
  schema_ref: null
evaluations:
  deterministic: []
  semantic: [{"id":"decision_ready","criterion":"The report recommends exactly one seven-day experiment with a falsifiable success metric."},{"id":"evidence_grounded","criterion":"Material market claims are supported by exact evidence quotes."}]
report:
  required_sections: ["thesis", "evidence", "risks", "next_step"]
---
Research the supplied product, audience, and question. Distinguish observed evidence from inference. Return exactly one recommended seven-day experiment, its falsifiable metric, material risks, and evidence entries containing exact `quote` and `source_text` strings.

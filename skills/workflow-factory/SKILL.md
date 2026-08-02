---
name: workflow-factory
description: "Use when authoring or running evidence-gated workflows."
version: 0.1.0
---

# Workflow Factory

Use the native `workflow_*` tools. Keep the protocol rigid:

1. Call `workflow_validate` with source plus a stable `draft_id`. A semantic draft returns `awaiting_human_approval`; ask the user to invoke `/workflow-approve <draft-id>`.
2. Call `workflow_start` with only inputs declared by the approved `input_contract`, plus the session/occurrence ID and Hermes execution ID when available. Treat `ok:false` or `terminal_fail` as refusal before execution.
3. Follow only the returned executor instructions. Produce declared artifacts plus a structured report whose evidence contains exact `quote` and `source_text` strings.
4. Call `workflow_submit`.
   - `success`: report completion.
   - `executing`: apply returned steering and resubmit; this is the only retry path.
   - `escalated`, `infra_error`, `outcome_unknown`, `terminal_fail`, or `aborted`: stop and surface the evidence packet.
5. Use `workflow_status` to recover state. Use `workflow_abort` only for an explicit operator/user stop.
6. Never invent semantic criteria, synthesize a human approval, skip checks, blind-retry an external side effect, or call work successful before `workflow_submit` returns `success`.

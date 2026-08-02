---
name: workflow-factory
description: "Use when authoring or running evidence-gated workflows."
version: 0.1.0
---

# Workflow Factory

Use the native `workflow_*` tools. Keep the protocol rigid:

1. Validate or approve a human-authored workflow before starting it.
2. Call `workflow_start`; follow only the returned executor instructions.
3. Produce declared artifacts and a structured report.
4. Call `workflow_submit`; obey its deterministic route.
5. Never call work successful until submission returns `success`.
6. Never invent semantic criteria or mark an approval as human.

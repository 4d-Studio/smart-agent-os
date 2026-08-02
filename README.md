<p align="center">
  <img src="./docs/assets/workflow-factory-hero.png" alt="Workflow Factory for Hermes" width="1200">
</p>

<p align="center">
  <a href="https://github.com/4d-Studio/smart-agent-os/actions/workflows/tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/4d-Studio/smart-agent-os/tests.yml?branch=main&amp;style=flat-square&amp;label=tests&amp;labelColor=07100D&amp;color=C7F36B" alt="Tests"></a>
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-0.1.0-C7F36B?style=flat-square&amp;labelColor=07100D" alt="Version 0.1.0"></a>
  <a href="https://hermes-agent.nousresearch.com/"><img src="https://img.shields.io/badge/Hermes-native-61D6C6?style=flat-square&amp;labelColor=07100D" alt="Hermes native"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-F4F1E8?style=flat-square&amp;labelColor=07100D" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#what-ships"><strong>What ships</strong></a> ·
  <a href="#the-problem"><strong>Problem</strong></a> ·
  <a href="#how-it-works"><strong>How it works</strong></a> ·
  <a href="#install-and-use"><strong>Install and use</strong></a> ·
  <a href="./docs/operations.md"><strong>Operations</strong></a>
</p>

## Workflow Factory

This repository ships Workflow Factory, a native Hermes plugin. It turns a recurring agent job into a versioned contract, then checks each run against it.

## What ships

- Hermes loads five workflow tools, two approval commands, one bundled skill, an operator CLI, and a session-end hook from the plugin.
- The source format records what goes in, what must come out, which tools the job may use, which models take each role, and how the result gets graded.
- The compiler validates that source and produces versioned workflow IR plus an approval digest.
- A human approves semantic grading criteria before the workflow can run.
- The runtime uses one state machine. Retries are bounded, preflight fails closed, and every run appends evidence to a ledger it cannot rewrite.
- Each Hermes installation points three separate roles, executor, judge, and auditor, at its own models.
- Deterministic output checks run before the judge applies approved semantic criteria.
- Evaluation tools replay old cases, review judgments blind, calibrate judges, compare revisions on matched cases, and block promotion when protected cases regress.
- The auditor compares scheduled cron occurrences with Hermes attempts and completed workflow runs without using an LLM.

Hermes remains the runtime. Models, credentials, and private run data stay on the local installation. This repository adds no server, graph engine, or scheduler database.

## The problem

A prompt does not define a reliable recurring job. Run it on a schedule and nothing pins down what goes in, what must come out, which tools it may touch, or how anyone can tell it succeeded. Workflow Factory locks those decisions into a versioned contract and records why each run passed or failed.

## How it works

```text
job description
    ↓
workflow source
    ↓ validate + compile
versioned IR
    ↓ human approval
approved digest
    ↓ preflight
execute → deterministic checks → semantic judge
    ↓
append-only evidence
    ↓
audit · replay · compare · promote
```

Each stage adds a constraint the next stage can verify:

1. **Author.** A person describes the job, accepted inputs, required output, allowed tools, environment, model roles, and evaluation criteria.
2. **Compile.** The compiler validates the source and emits canonical workflow IR. The approval digest covers the compiled contract, including input and output schemas.
3. **Approve.** If the workflow contains semantic criteria, a human must approve them before execution. A model cannot approve its own grading standard.
4. **Configure.** Each Hermes installation maps logical roles (`executor`, `judge`, `auditor`) to its own providers and models.
5. **Preflight.** The runtime checks the approval digest, inputs, tools, environment variable names, model mappings, project path, and side-effect classification. Failures abort before work begins.
6. **Execute.** Hermes performs the work through the parent agent. The runtime permits only its fixed state transitions and retry path.
7. **Evaluate.** Deterministic checks run first. A separately configured judge handles the approved semantic criteria and may score, abstain, or escalate. The ledger records the judge's model identity and reasoning.
8. **Record.** State transitions, failures, model identities, token costs, artifacts, traces, and Hermes execution IDs write to a hash-chained event ledger. Each event links to its predecessor.
9. **Audit.** The mechanical auditor compares expected schedule occurrences with actual Hermes attempts and terminal workflow states. It does not use an LLM.
10. **Improve.** Frozen cases replay a revised workflow. Baseline and candidate versions run on matched inputs, and protected regression checks can block promotion.

## Current limits

Version `0.1.0` runs read-only workflows. It rejects a workflow before execution if the job would post, purchase, send a message, mutate an account, or request an unknown side effect.

- One compiled contract runs through one state machine; there is no workflow graph engine.
- Hermes executes the work and holds the local model and tool configuration; no second agent server is involved.
- Hermes cron schedules the work, and the local evidence ledger records what happened; there is no second scheduler database.

## Install and use

Requires Hermes Agent and Python `3.11` or newer. Before the first run, the local config must map the workflow roles to models Hermes can call.

### 1. Install the plugin

```bash
hermes plugins install https://github.com/4d-Studio/smart-agent-os --enable
```

Verify installation:

```bash
hermes plugins list --plain
```

### 2. Create local configuration

```bash
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/workflow-factory"
curl -fsSL https://raw.githubusercontent.com/4d-Studio/smart-agent-os/main/config.example.json \
  -o "${HERMES_HOME:-$HOME/.hermes}/workflow-factory/config.json"
```

Edit `config.json` with the local project path, available Hermes tools, configured environment variable names, and model mappings. Store only environment variable names in the file. Never store secret values in configuration.

The judge must use a different model family from the executor. Hermes plugin configuration must also permit the selected judge and auditor provider/model overrides. See [model profiles](./docs/model-profiles.md).

### 3. Author and approve a workflow

Ask Hermes to turn the job description into a Workflow Factory workflow. The bundled skill directs Hermes to call `workflow_validate` with a stable draft ID.

If the workflow has semantic evaluation criteria, validation stops at `awaiting_human_approval`. Approve or reject the exact draft:

```text
/workflow-approve <draft-id>
/workflow-reject <draft-id>
```

Approval compiles and stores the immutable workflow envelope under `$HERMES_HOME/workflow-factory/approved/`.

### 4. Run it through Hermes

The bundled skill uses this tool sequence:

```text
workflow_start → perform returned instructions → workflow_submit
```

- `workflow_start` validates declared inputs and preflight requirements before work begins.
- `workflow_submit` runs deterministic checks and the configured semantic judge.
- `workflow_status` recovers the current state from the ledger.
- `workflow_abort` stops a run when the operator explicitly requests it.

A run is complete only when `workflow_submit` returns `success`. Retry instructions come only from the runtime and remain bounded by the approved contract.

### 5. Audit scheduled workflows

```bash
hermes workflow audit
```

Install the no-agent audit wrapper and print the Hermes cron command:

```bash
hermes workflow install-auditor --schedule '*/5 * * * *' --deliver origin
```

The wrapper is silent when healthy. Missing, late, duplicate, drifted, orphaned, or overdue runs produce findings. Auditor crashes remain visible as non-zero exit codes.

### 6. Replay and compare revisions

```bash
hermes workflow derive-cases --help
hermes workflow blind --help
hermes workflow calibrate --help
hermes workflow compare --help
```

Replay and promotion require frozen cases, independent verification, human-approved evaluation setup, paired baseline/candidate results, and an exact candidate digest. See the [evaluation protocol](./docs/evaluation-protocol.md).

## Reference

- [Workflow source schema](./schemas/workflow-source.schema.json)
- [Compiled IR schema](./schemas/workflow-ir.schema.json)
- [Operations](./docs/operations.md)
- [Evaluation protocol](./docs/evaluation-protocol.md)
- [Model profiles](./docs/model-profiles.md)
- [Architecture decisions](./docs/decisions/)
- [Security](./SECURITY.md)
- [Research map](./docs/research-map.md)

## Development

```bash
python3 -m pip install -e '.[dev]'
python3 -m pytest -q -p no:cacheprovider
```

## License

MIT. Built by 4D Studio for the Hermes ecosystem.

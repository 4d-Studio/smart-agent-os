<p align="center">
  <img src="./docs/assets/workflow-factory-hero.png" alt="Workflow Factory — approve the job once, run it the same way every time, keep the receipt" width="1200">
</p>

<p align="center">
  <a href="https://github.com/4d-Studio/smart-agent-os/actions/workflows/tests.yml"><img src="https://img.shields.io/github/actions/workflow/status/4d-Studio/smart-agent-os/tests.yml?branch=main&amp;style=flat-square&amp;label=tests&amp;labelColor=07100D&amp;color=C7F36B" alt="Tests"></a>
  <a href="./CHANGELOG.md"><img src="https://img.shields.io/badge/version-0.1.0-C7F36B?style=flat-square&amp;labelColor=07100D" alt="Version 0.1.0"></a>
  <a href="https://hermes-agent.nousresearch.com/"><img src="https://img.shields.io/badge/Hermes-native-61D6C6?style=flat-square&amp;labelColor=07100D" alt="Hermes native"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-F4F1E8?style=flat-square&amp;labelColor=07100D" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#your-agent-worked-in-the-demo-the-real-job-runs-tuesday-at-6am"><strong>Why it exists</strong></a> ·
  <a href="#four-moves-one-standard"><strong>How it works</strong></a> ·
  <a href="#install"><strong>Try it</strong></a> ·
  <a href="#a-real-workflow-gtm-scout"><strong>GTM Scout</strong></a> ·
  <a href="./docs/operations.md"><strong>Operator guide</strong></a>
</p>

**Approve the job once. Run it the same way every time. Keep the receipt.**

A prompt can produce a good answer once. A real job has to produce good work next Tuesday, on new inputs, after the model changes, with proof.

Workflow Factory turns a job you describe in plain language into an approved operating contract for a Hermes agent. The contract says what goes in, what good work looks like, who checks it, when the agent should stop, and what evidence must survive the run.

```bash
hermes plugins install https://github.com/4d-Studio/smart-agent-os --enable
```

## Your agent worked in the demo. The real job runs Tuesday at 6am.

You built an agent. You showed it off. It nailed the task.

Then you put it on a schedule. A month later, the model has changed. The prompt has drifted. A run disappears. A result sounds convincing, but nobody can say which standard it passed. The agent still appears to work; the job itself has no memory.

Workflow Factory gives the job a durable shape. A human defines the standard before the run. The agent works inside a fixed loop. Every decision leaves evidence. New versions must beat the old version on the same cases before they can replace it.

![A good answer is not the same as a reliable job](./docs/assets/workflow-factory-story.png)

## Four moves. One standard.

### 1. Describe the job

Write down who the work serves, what inputs it accepts, what the agent may use, what it must return, and what counts as success. Workflow Factory compiles that description into a versioned contract.

### 2. Approve the standard

A human approves the exact contract and evaluation criteria. The agent that wrote the workflow cannot quietly approve its own definition of "good."

### 3. Run the work

Hermes performs the job through one controlled loop. Basic checks happen first. Model judgment comes later, through a separately configured model. Retries are limited, unsupported actions are refused, and uncertainty can escalate instead of being hidden.

### 4. Prove and improve

Each run leaves an append-only record of what happened, what passed, what failed, which models were used, and which artifacts were produced. Real runs can become sanitized replay cases. Candidate versions face the same cases as the current version, side by side.

## What changes once the job has a contract

- **A contract for the work.** Inputs, outputs, tools, environment, evidence, and success criteria travel together.
- **Human ownership of quality.** Semantic standards do not change unless a person approves them.
- **Independent checks.** Deterministic verification runs before model judgment; executor and judge roles stay separate.
- **A record that survives the chat.** Runs, failures, costs, artifacts, transitions, and Hermes execution IDs remain inspectable.
- **A path to better versions.** Replay old cases and compare a proposed version against the current one before switching.
- **A mechanical watchdog.** A no-LLM auditor reconciles expected schedules, Hermes attempts, and completed workflow records so silent misses become alerts.

Hermes remains the runtime. It owns models, tools, credentials, channels, schedules, and execution. Workflow Factory supplies the operating discipline. There is no second agent server to run.

## A real workflow: GTM Scout

The included [GTM Scout workflow](./examples/gtm-scout/workflow.md) researches one narrow market question for a founder.

The contract requires exactly one seven-day acquisition experiment, a falsifiable success metric, material risks, and exact quotes behind important claims. A human approves that standard once. Every future run is judged against the same promise.

It is deliberately ordinary. The point is not a flashy demo. The point is that the tenth market report should be held to the same standard as the first, and that a proposed improvement should have to prove it is better.

## Install

Workflow Factory is a native Hermes plugin. It bundles five workflow tools, a skill, approval commands, an operator CLI, and a session-end hook.

```bash
hermes plugins install https://github.com/4d-Studio/smart-agent-os --enable
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/workflow-factory"
curl -fsSL https://raw.githubusercontent.com/4d-Studio/smart-agent-os/main/config.example.json \
  -o "${HERMES_HOME:-$HOME/.hermes}/workflow-factory/config.json"
```

Edit the local config with:

- the project directory the workflow may access;
- the tool names available on this Hermes installation;
- the names of required environment variables (never their values);
- local model mappings for executor, judge, and auditor roles.

Credentials, private run data, Discord routes, and provider choices stay on the host. They do not belong in GitHub.

### Create the first workflow

Tell Hermes the job in normal language and ask it to turn that job into a Workflow Factory workflow. If the workflow contains semantic criteria, Hermes will stop for human approval:

```text
/workflow-approve <draft-id>
```

After approval, Hermes can run the same contract again with new inputs while preserving the evidence trail.

See the [operator guide](./docs/operations.md) for local files, recovery, scheduling, and mechanical audit.

## How the proof works

```text
human intent
    ↓
approved contract
    ↓
execute → verify → judge → record
    ↑                    ↓
    └──── replay ← compare
```

Workflow Factory separates three questions that agent systems often blur together:

1. **Did the run happen?** The mechanical auditor reconciles schedules and execution records without an LLM.
2. **Did the output satisfy the hard contract?** Deterministic checks answer this first.
3. **Was the work actually good?** A separately configured judge applies the human-approved semantic criteria and may abstain.

Read the [evaluation protocol](./docs/evaluation-protocol.md) for replay approval, judge calibration, paired statistics, and promotion gates.

## Designed to fail clearly

Version 0.1 runs read-only workflows. Workflows that post, purchase, mutate accounts, or create other unsupported side effects are rejected before execution.

The runtime also fails closed when:

- required inputs, tools, environment names, or model mappings are missing;
- the actual judge provider or model differs from the approved route;
- evidence quotes do not appear in the submitted report;
- retry limits are reached;
- the judge lacks enough evidence or independent reviewers disagree;
- scheduled work is missing, late, duplicated, drifted, or left without a terminal record.

These are current boundaries, not promises hidden behind future scaffolding. See [Security](./SECURITY.md) and [model profiles](./docs/model-profiles.md) for the exact trust model.

## Improvement has to earn its way in

Production runs can become sanitized replay cases without turning old answers into the truth. A proposed version and the current version face the same frozen cases. The new version is promoted only when the paired evidence clears the human-approved bar and no protected result gets worse.

The [evaluation protocol](./docs/evaluation-protocol.md) explains replay, blind review, judge calibration, and promotion. The [research map](./docs/research-map.md) connects those choices to their sources and production modules. The [architecture decisions](./docs/decisions/) explain why the factory uses one fixed loop, human approval, host-local configuration, and no separate server.

## Project map

- [`examples/gtm-scout/`](./examples/gtm-scout/) — complete pilot workflow, replay fixtures, negative controls, and promotion policy
- [`schemas/`](./schemas/) — published workflow source and compiled-contract schemas
- [`docs/operations.md`](./docs/operations.md) — local files, recovery, scheduling, and mechanical audit
- [`docs/evaluation-protocol.md`](./docs/evaluation-protocol.md) — how quality is measured and versions are promoted
- [`docs/model-profiles.md`](./docs/model-profiles.md) — how each Hermes host maps logical roles to local models
- [`SECURITY.md`](./SECURITY.md) — security and trust boundaries

## Verify

```bash
python3 -m pip install -e '.[dev]'
python3 -m pytest -q -p no:cacheprovider
```

The same test suite runs in GitHub Actions. A clean release must also install from the GitHub URL into an isolated Hermes home and complete the plugin lifecycle through the registered surfaces.

## Status

Workflow Factory is at `v0.1.0`. The compiler, approval gate, runtime, evidence ledger, replay tools, evaluation loop, mechanical auditor, GTM Scout pilot, and native Hermes integration are working and covered by the release suite.

The next releases should expand supported workflow shapes only when their safety and evaluation paths are real. The project will not advertise a capability because a disconnected helper exists.

## Contributing

Issues and pull requests should describe the job being improved, the failure mode, and the evidence that the change is better. Changes to runtime behavior should include replay or regression cases.

For private vulnerabilities, follow [Security](./SECURITY.md). For release history, see the [Changelog](./CHANGELOG.md).

## License

MIT. Built by 4D Studio for the Hermes ecosystem.

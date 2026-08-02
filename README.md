# Workflow Factory makes recurring Hermes jobs repeatable.

Workflow Factory is a Hermes plugin for jobs you run more than once.

**If a prompt is the instruction, Workflow Factory is the job description, quality check, and run history around it.**

You describe what the job should do, what it may use, and what a good result must contain. You approve those rules. Hermes runs the job, Workflow Factory checks the result, and you get a record of what happened.

[**Quickstart**](#quickstart) · [**How it works**](#how-it-works) · [**Features**](#features) · [**Operations**](./docs/operations.md) · [**Security**](./SECURITY.md)

> **Cron tells Hermes when to run. Workflow Factory checks whether the job was done correctly.**

## How it works

![Define the job, approve its rules, run it through Hermes, then check and save the result.](./docs/workflow-factory-overview.png)

1. **Define the job.** Write down the accepted inputs, required result, allowed tools, and checks.
2. **Approve the rules.** You review the exact job before it can run. Later changes need approval too.
3. **Run through Hermes.** Hermes does the work with new inputs.
4. **Check and save.** Workflow Factory checks the result, decides whether to pass, retry, or stop, and saves the run.

The same approved job can run again tomorrow with different inputs. If it fails, you can see why. If you change it, you can compare the revised job with the current one before switching.

## Workflow Factory is right for you if

- You run the same Hermes job every day or every week.
- The result must follow a specific format or meet a clear standard.
- A scheduled job can fail silently and you need to know when.
- Prompts or models change over time and you need a stable version of the job.
- You want proof that a revised job is better before it replaces the current one.

If you only need a one-off answer from an agent, you do not need Workflow Factory.

## Features

| | |
|---|---|
| **Saved job rules**<br>The inputs, allowed tools, required result, and checks stay together as one approved job. | **Checks on every result**<br>Code checks the parts a machine can verify. A separate model can judge qualities such as whether a report is well supported. |
| **Clear failures**<br>Every run ends in pass, retry, or stop. The record explains which check failed. | **Run history**<br>See the inputs, result, models, cost, files, and failure reason for each run. |
| **Schedule checks**<br>Find jobs that never started, started late, ran twice, or never finished. No model is used for this check. | **Safer updates**<br>Run the current and revised jobs on the same saved cases. Protected cases can block a worse version. |

## Problems it solves

| Without Workflow Factory | With Workflow Factory |
|---|---|
| A cron job sends whatever prompt happens to be there. | The approved job says what goes in, what must come out, and what tools are allowed. |
| The agent says it finished, but nobody checks the result. | Every result must pass the job's checks before it counts as successful. |
| A scheduled run disappears or gets stuck. | The schedule check flags missing, late, duplicate, and unfinished runs. |
| A prompt or model update quietly makes the job worse. | The revised job faces the same saved cases as the current version before it can replace it. |
| The chat ends and the failure details disappear. | Each run leaves a local record of what happened and why. |

## The safety boundary

Version `0.1.0` supports **read-only jobs**. It refuses a job before execution if the job would:

- post content;
- buy something;
- send a message;
- change an external account;
- perform an unknown side effect.

Workflow Factory does not replace Hermes. Hermes still owns the models, tools, credentials, schedules, and delivery routes. The plugin adds rules and checks around one recurring job. It does not start another server or provide a drag-and-drop workflow builder.

A model cannot write its own grading rules, approve them, grade its work, and replace the current job by itself. A person must approve the checks.

## Quickstart

Requires Hermes Agent and Python `3.11` or newer.

### 1. Install the plugin

```bash
hermes plugins install https://github.com/4d-Studio/smart-agent-os --enable
```

Confirm that it loaded:

```bash
hermes plugins list --plain
```

### 2. Set the local models and tools

```bash
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/workflow-factory"
curl -fsSL https://raw.githubusercontent.com/4d-Studio/smart-agent-os/main/config.example.json \
  -o "${HERMES_HOME:-$HOME/.hermes}/workflow-factory/config.json"
```

Edit `config.json` with the project folder, available Hermes tools, required environment variable names, and models for doing, judging, and auditing the work. Store environment variable names, never secret values.

The judge must use a different model family from the model doing the job. See [model setup](./docs/model-profiles.md).

### 3. Create the job

Tell Hermes:

> Turn this recurring job into a Workflow Factory workflow: [describe the job].

The bundled skill asks for the missing rules and validates the finished job. If the job needs model-based checks, Hermes stops for your approval:

```text
/workflow-approve <draft-id>
/workflow-reject <draft-id>
```

### 4. Run it

Ask Hermes to run the approved workflow with the required inputs. The bundled skill starts the run, follows the job instructions, submits the result for checking, and reports success only after the checks pass.

### 5. Check scheduled jobs

```bash
hermes workflow audit
```

This compares the runs Hermes was supposed to start with the runs that actually finished. It uses no model.

## Repository contents

- Native Hermes plugin with five workflow tools
- Bundled skill for creating and running jobs
- Approval commands
- Schedule checking and revision comparison commands
- Job file formats and validation code
- Tests, security guidance, and operator documentation

Models, credentials, schedules, destinations, and private run records stay on your Hermes installation.

## Technical reference

- [Operations](./docs/operations.md)
- [Evaluation and revision comparison](./docs/evaluation-protocol.md)
- [Model setup](./docs/model-profiles.md)
- [Security and current limits](./SECURITY.md)
- [Workflow file format](./schemas/workflow-source.schema.json)
- [Compiled workflow format](./schemas/workflow-ir.schema.json)
- [Architecture decisions](./docs/decisions/)

## Development

```bash
python3 -m pip install -e '.[dev]'
python3 -m pytest -q -p no:cacheprovider
```

## License

MIT. Built by 4D Studio for the Hermes ecosystem.

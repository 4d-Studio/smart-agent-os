# Workflow Factory

A Hermes plugin for recurring agent jobs.

If you ask an agent to do the same job every day or every week, a prompt and a cron schedule are not enough. The prompt can change, the model can change, and a bad result can look successful.

Workflow Factory saves the job's rules, asks you to approve them, checks every result, and keeps a record of what happened.

## Is it useful?

Yes, for one narrow case: a read-only Hermes job that runs repeatedly and needs a result you can check.

Use it when:

- the same Hermes job runs repeatedly;
- the result must follow a specific format;
- you need to know why a run passed or failed;
- you want to test a revised job before replacing the current one.

Do not use it for one-off chats or general agent automation. Version `0.1.0` only supports read-only jobs. It refuses jobs that post, purchase, send messages, change accounts, or have unknown side effects.

## Why not just use a prompt and cron?

Cron decides when to send a prompt. It does not define which inputs are valid, what the output must contain, how to check the result, or what to save when something fails.

Workflow Factory adds those missing rules around the job. Hermes still runs the agent and owns the schedule.

## What you provide

- The job you want Hermes to repeat
- The inputs it may accept
- The output it must return
- The tools it may use
- The checks a result must pass

## What you get

- An approved, saved version of the job
- A clear pass or failure for each run
- A record of the inputs, output, checks, models, cost, and failure reason
- Warnings when a scheduled run is missing, late, duplicated, or unfinished
- A way to run the old and revised versions on the same saved cases before switching

## How it works

1. **Describe the job.** Tell Hermes what the job should do, what it may use, and what a good result must contain.
2. **Approve the rules.** Workflow Factory shows you the exact rules and checks. If judgment by a model is required, the job cannot run until you approve those checks.
3. **Run through Hermes.** Hermes performs the job with the approved inputs and tools.
4. **Check the result.** Fixed checks run first. A separate judge model can review qualities that code cannot check, such as whether a report is well supported.
5. **Save what happened.** The plugin records the run so you can inspect failures, audit schedules, and compare a revised job with the current one.

A model cannot write its own grading rules, approve them, grade its work, and replace the current job by itself.

## Install and use

Requires Hermes Agent and Python `3.11` or newer.

### 1. Install

```bash
hermes plugins install https://github.com/4d-Studio/smart-agent-os --enable
```

Confirm that it loaded:

```bash
hermes plugins list --plain
```

### 2. Configure local models and tools

```bash
mkdir -p "${HERMES_HOME:-$HOME/.hermes}/workflow-factory"
curl -fsSL https://raw.githubusercontent.com/4d-Studio/smart-agent-os/main/config.example.json \
  -o "${HERMES_HOME:-$HOME/.hermes}/workflow-factory/config.json"
```

Edit `config.json` with:

- the project folder the job may read;
- the Hermes tools it may use;
- the names of required environment variables, never secret values;
- the local models Hermes should use to do, judge, and audit the work.

The judge must use a different model family from the model doing the job. See [model setup](./docs/model-profiles.md).

### 3. Create a job

Tell Hermes:

> Turn this recurring job into a Workflow Factory workflow: [describe the job].

The bundled skill creates and validates the job. If the job needs model-based checks, Hermes stops and asks for approval:

```text
/workflow-approve <draft-id>
/workflow-reject <draft-id>
```

### 4. Run it

After approval, ask Hermes to run the saved workflow with the required inputs. The bundled skill starts the run, follows the returned instructions, submits the result for checking, and reports success only after the checks pass.

### 5. Check scheduled jobs

```bash
hermes workflow audit
```

This check uses no model. It compares the runs Hermes was supposed to start with the runs that actually finished.

## Repository contents

- The native Hermes plugin and its five workflow tools
- The bundled workflow-authoring skill
- Commands to approve or reject a job
- Commands to audit schedules and compare revisions
- The job file formats and validation code
- Tests, security guidance, and operator documentation

Models, credentials, schedules, destinations, and private run records stay on your Hermes installation. Workflow Factory does not start another server.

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

from __future__ import annotations

import shlex


def cron_manifest(workflow_id: str, schedule: str, api_version: str) -> dict:
    return {
        "name": f"workflow-{workflow_id}",
        "schedule": schedule,
        "prompt": (
            f"Run approved {api_version} workflow {workflow_id}. "
            f"Call workflow_start with workflow_id={workflow_id}, execute exactly the returned instructions, "
            "then call workflow_submit with the required report. Do not recreate, approve, or modify the workflow."
        ),
    }


def audit_cron_manifest(schedule: str, script: str, deliver: str) -> dict:
    command = " ".join(
        [
            "hermes cron create",
            shlex.quote(schedule),
            "--name workflow-factory-auditor",
            "--deliver",
            shlex.quote(deliver),
            "--script",
            shlex.quote(script),
            "--no-agent",
        ]
    )
    return {
        "name": "workflow-factory-auditor",
        "schedule": schedule,
        "deliver": deliver,
        "script": script,
        "no_agent": True,
        "install_command": command,
    }

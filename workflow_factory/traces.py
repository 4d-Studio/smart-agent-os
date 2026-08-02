from __future__ import annotations


_SECRET_KEYS = {"authorization", "token", "password", "secret", "api_key", "cookie", "set-cookie"}
_TERMINAL_TYPES = {"workflow.success", "workflow.terminal_fail", "workflow.infra_error", "workflow.escalated", "workflow.outcome_unknown", "workflow.aborted"}


def sanitize(value):
    if isinstance(value, dict):
        return {key: "[REDACTED]" if key.lower() in _SECRET_KEYS else sanitize(item) for key, item in value.items()}
    if isinstance(value, list):
        return [sanitize(item) for item in value]
    return value


def derive_cases(events: list[dict], *, limit: int = 25) -> list[dict]:
    if limit < 1 or limit > 25:
        raise ValueError("trace analysis batches are capped at 25")
    created = {event["run_id"]: event for event in events if event.get("type") == "workflow.created"}
    terminal = {event["run_id"]: event for event in events if event.get("type") in _TERMINAL_TYPES}
    cases = []
    for run_id in sorted(created):
        if run_id not in terminal:
            continue
        start, end = created[run_id], terminal[run_id]
        failures = end.get("data", {}).get("failures", [])
        cases.append(
            {
                "id": f"production-{run_id}",
                "source": "production-derived-candidate",
                "source_ids": [run_id],
                "workflow_id": start.get("data", {}).get("workflow_id"),
                "workflow_digest": start.get("data", {}).get("workflow_digest"),
                "input": sanitize(start.get("data", {}).get("inputs", {})),
                "observed_status": end.get("type", "").removeprefix("workflow."),
                "observed_failure_shape": [failure.get("code") for failure in failures if isinstance(failure, dict) and failure.get("code")],
                "task": {"condition": "Recreate the initiating decision condition through the production-shaped interface."},
                "approval": {"harness": False, "environment": False, "task": False},
            }
        )
        if len(cases) == limit:
            break
    return cases

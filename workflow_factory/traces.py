from __future__ import annotations


_SECRET_KEYS = {"authorization", "token", "password", "secret", "api_key", "cookie", "set-cookie"}


def sanitize(value):
    if isinstance(value, dict):
        return {key: "[REDACTED]" if key.lower() in _SECRET_KEYS else sanitize(item) for key, item in value.items()}
    if isinstance(value, list):
        return [sanitize(item) for item in value]
    return value


def derive_cases(events: list[dict]) -> list[dict]:
    created = {event["run_id"]: event for event in events if event.get("type") == "workflow.created"}
    cases = []
    for event in events:
        if event.get("type") != "workflow.success" or event["run_id"] not in created:
            continue
        start = created[event["run_id"]]
        if "report" not in event.get("data", {}):
            continue
        cases.append(
            {
                "id": f"production-{event['run_id']}",
                "source": "production",
                "workflow_id": start["data"]["workflow_id"],
                "input": sanitize(start["data"].get("inputs", {})),
                "expected": sanitize(event["data"]["report"]),
            }
        )
    return cases

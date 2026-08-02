from __future__ import annotations

import hashlib
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo


_TERMINAL_TYPES = {
    "workflow.success",
    "workflow.terminal_fail",
    "workflow.infra_error",
    "workflow.escalated",
    "workflow.outcome_unknown",
    "workflow.aborted",
}


def _utc(value: datetime | str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00")) if isinstance(value, str) else value
    if parsed.tzinfo is None:
        raise ValueError("audit timestamps must be timezone-aware")
    return parsed.astimezone(timezone.utc)


def occurrence_id(job_id: str, scheduled_at: datetime | str) -> str:
    instant = _utc(scheduled_at).isoformat()
    return "occ_" + hashlib.sha256(f"{job_id}\0{instant}".encode()).hexdigest()[:24]


def _field_matches(text: str, value: int, minimum: int, maximum: int) -> bool:
    def atom_matches(atom: str) -> bool:
        base, slash, step_text = atom.partition("/")
        step = int(step_text) if slash else 1
        if step <= 0:
            raise ValueError("cron step must be positive")
        if base == "*":
            start, end = minimum, maximum
        elif "-" in base:
            start_text, end_text = base.split("-", 1)
            start, end = int(start_text), int(end_text)
        else:
            start = end = int(base)
        if not minimum <= start <= end <= maximum:
            raise ValueError("cron field is out of range")
        return start <= value <= end and (value - start) % step == 0

    return any(atom_matches(atom) for atom in text.split(","))


def _cron_matches(expr: str, instant: datetime, timezone_name: str) -> bool:
    fields = expr.split()
    if len(fields) != 5:
        raise ValueError("cron expression must have five fields")
    minute, hour, day, month, weekday = fields
    local = instant.astimezone(ZoneInfo(timezone_name))
    basic = (
        _field_matches(minute, local.minute, 0, 59)
        and _field_matches(hour, local.hour, 0, 23)
        and _field_matches(month, local.month, 1, 12)
    )
    day_of_month = _field_matches(day, local.day, 1, 31)
    weekday_value = (local.weekday() + 1) % 7
    dow = _field_matches(weekday, weekday_value, 0, 7) or (
        weekday_value == 0 and _field_matches(weekday, 7, 0, 7)
    )
    day_match = day_of_month and dow if day == "*" or weekday == "*" else day_of_month or dow
    return basic and day_match


def expected_occurrences(spec: dict, since: datetime, until: datetime) -> list[dict]:
    current = _utc(since).replace(second=0, microsecond=0)
    end = _utc(until)
    rows = []
    while current <= end:
        if _cron_matches(spec["expr"], current, spec.get("timezone", "UTC")):
            rows.append(
                {
                    "job_id": spec["job_id"],
                    "workflow_id": spec["workflow_id"],
                    "scheduled_at": current,
                    "occurrence_id": occurrence_id(spec["job_id"], current),
                }
            )
        current += timedelta(minutes=1)
    return rows


def audit(
    specs: list[dict],
    jobs: list[dict],
    executions: list[dict],
    events: list[dict],
    *,
    since: datetime,
    now: datetime,
) -> list[dict]:
    now = _utc(now)
    findings: list[dict] = []
    job_by_id = {job["id"]: job for job in jobs}
    created = [event for event in events if event.get("type") == "workflow.created"]
    terminal_runs = {event["run_id"] for event in events if event.get("type") in _TERMINAL_TYPES}
    exec_by_id = {row["id"]: row for row in executions}
    expected_ids: set[str] = set()
    matched_envelope_runs: set[str] = set()

    for spec in specs:
        job = job_by_id.get(spec["job_id"])
        if job is None or not job.get("enabled", True):
            findings.append({"code": "job_missing_or_disabled", "job_id": spec["job_id"]})
        else:
            if (job.get("provider"), job.get("model")) != (spec.get("provider"), spec.get("model")):
                findings.append({"code": "model_pin_drift", "job_id": spec["job_id"]})
            if job.get("workdir") != spec.get("workdir"):
                findings.append({"code": "workdir_drift", "job_id": spec["job_id"]})

        grace = timedelta(seconds=int(spec.get("late_grace_seconds", 300)))
        deadline = timedelta(seconds=int(spec.get("deadline_seconds", 3600)))
        occurrences = expected_occurrences(spec, since, now)
        job_execs = [row for row in executions if row.get("job_id") == spec["job_id"]]
        matched_execution_ids: set[str] = set()
        for occurrence in occurrences:
            expected_ids.add(occurrence["occurrence_id"])
            scheduled = occurrence["scheduled_at"]
            if now < scheduled + grace:
                continue
            matches = [
                row
                for row in job_execs
                if scheduled <= _utc(row["claimed_at"]) <= scheduled + grace
            ]
            if not matches:
                later = [row for row in job_execs if scheduled + grace < _utc(row["claimed_at"]) <= scheduled + deadline]
                if later:
                    findings.append({"code": "late_execution", "occurrence_id": occurrence["occurrence_id"], "execution_ids": [row["id"] for row in later]})
                else:
                    findings.append({"code": "never_fired", "occurrence_id": occurrence["occurrence_id"]})
                continue
            if len(matches) > 1:
                findings.append({"code": "duplicate_execution", "occurrence_id": occurrence["occurrence_id"], "execution_ids": [row["id"] for row in matches]})
            for execution in matches:
                matched_execution_ids.add(execution["id"])
                if execution.get("status") == "unknown":
                    findings.append({"code": "execution_unknown", "occurrence_id": occurrence["occurrence_id"], "execution_id": execution["id"]})
            envelopes = [
                event
                for event in created
                if event["run_id"] not in matched_envelope_runs
                and (
                    event.get("data", {}).get("occurrence_id") == occurrence["occurrence_id"]
                    or (
                        not event.get("data", {}).get("occurrence_id")
                        and not event.get("data", {}).get("hermes_execution_id")
                        and event.get("data", {}).get("workflow_id") == spec["workflow_id"]
                        and event.get("time")
                        and scheduled <= _utc(event["time"]) <= scheduled + grace
                    )
                )
            ]
            if not envelopes:
                findings.append({"code": "attempt_without_envelope", "occurrence_id": occurrence["occurrence_id"]})
                continue
            if len(envelopes) > 1:
                findings.append({"code": "duplicate_envelope", "occurrence_id": occurrence["occurrence_id"], "run_ids": [event["run_id"] for event in envelopes]})
            for envelope in envelopes:
                matched_envelope_runs.add(envelope["run_id"])
                linked = envelope.get("data", {}).get("hermes_execution_id")
                if linked and linked not in {row["id"] for row in matches}:
                    findings.append({"code": "execution_link_mismatch", "occurrence_id": occurrence["occurrence_id"], "run_id": envelope["run_id"]})
                if now >= scheduled + deadline and envelope["run_id"] not in terminal_runs:
                    findings.append({"code": "open_run_past_deadline", "occurrence_id": occurrence["occurrence_id"], "run_id": envelope["run_id"]})
        for execution in job_execs:
            if execution["id"] in matched_execution_ids:
                continue
            claimed = _utc(execution["claimed_at"])
            prior = [row for row in occurrences if row["scheduled_at"] < claimed]
            if prior:
                nearest = prior[-1]
                findings.append({"code": "late_execution", "occurrence_id": nearest["occurrence_id"], "execution_ids": [execution["id"]]})
            else:
                findings.append({"code": "unexpected_execution", "execution_ids": [execution["id"]]})

    for envelope in created:
        data = envelope.get("data", {})
        oid = data.get("occurrence_id")
        execution_id = data.get("hermes_execution_id")
        if envelope["run_id"] in matched_envelope_runs:
            continue
        if oid and oid not in expected_ids:
            findings.append({"code": "orphan_envelope", "occurrence_id": oid, "run_id": envelope["run_id"]})
        elif execution_id and execution_id not in exec_by_id:
            findings.append({"code": "orphan_envelope", "occurrence_id": oid, "run_id": envelope["run_id"]})

    return sorted(findings, key=lambda item: (item["code"], str(item.get("occurrence_id", "")), str(item.get("run_id", ""))))

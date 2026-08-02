from __future__ import annotations

from datetime import datetime, timezone

from workflow_factory.audit import audit, expected_occurrences, occurrence_id

UTC = timezone.utc


def _spec(**overrides):
    value = {
        "workflow_id": "gtm-scout",
        "job_id": "job-1",
        "expr": "0 * * * *",
        "timezone": "UTC",
        "provider": "anthropic",
        "model": "executor",
        "late_grace_seconds": 60,
        "deadline_seconds": 300,
        "workdir": None,
    }
    value.update(overrides)
    return value


def _healthy_inputs():
    scheduled = datetime(2026, 8, 2, 12, 0, tzinfo=UTC)
    oid = occurrence_id("job-1", scheduled)
    jobs = [{"id": "job-1", "provider": "anthropic", "model": "executor", "workdir": None, "enabled": True}]
    executions = [{"id": "exec-1", "job_id": "job-1", "status": "completed", "claimed_at": "2026-08-02T12:00:10+00:00"}]
    events = [
        {"run_id": "run-1", "type": "workflow.created", "time": "2026-08-02T12:00:11+00:00", "data": {"workflow_id": "gtm-scout", "occurrence_id": oid, "hermes_execution_id": "exec-1"}},
        {"run_id": "run-1", "type": "workflow.success", "time": "2026-08-02T12:01:00+00:00", "data": {}},
    ]
    return jobs, executions, events


def test_mechanical_auditor_is_silent_when_occurrence_attempt_and_envelope_match() -> None:
    jobs, executions, events = _healthy_inputs()
    findings = audit([_spec()], jobs, executions, events, since=datetime(2026, 8, 2, 12, 0, tzinfo=UTC), now=datetime(2026, 8, 2, 12, 10, tzinfo=UTC))
    assert findings == []


def test_mechanical_auditor_detects_missing_unknown_duplicate_late_or_orphaned_runs() -> None:
    jobs, executions, events = _healthy_inputs()
    executions[0]["status"] = "unknown"
    executions.append({"id": "exec-2", "job_id": "job-1", "status": "completed", "claimed_at": "2026-08-02T12:03:00+00:00"})
    events.append({"run_id": "orphan", "type": "workflow.created", "time": "2026-08-02T12:00:00+00:00", "data": {"workflow_id": "gtm-scout", "occurrence_id": "not-an-occurrence", "hermes_execution_id": "missing"}})
    findings = audit([_spec()], jobs, executions, events, since=datetime(2026, 8, 2, 12, 0, tzinfo=UTC), now=datetime(2026, 8, 2, 12, 10, tzinfo=UTC))
    codes = {finding["code"] for finding in findings}
    assert {"execution_unknown", "late_execution", "orphan_envelope"} <= codes


def test_mechanical_auditor_detects_never_fired_no_envelope_open_run_and_pin_drift() -> None:
    spec = _spec()
    jobs = [{"id": "job-1", "provider": "openai", "model": "changed", "workdir": "/tmp", "enabled": True}]
    findings = audit([spec], jobs, [], [], since=datetime(2026, 8, 2, 12, 0, tzinfo=UTC), now=datetime(2026, 8, 2, 12, 10, tzinfo=UTC))
    assert {"never_fired", "model_pin_drift", "workdir_drift"} <= {item["code"] for item in findings}

    healthy_jobs, executions, events = _healthy_inputs()
    events.pop()
    findings = audit([spec], healthy_jobs, executions, events, since=datetime(2026, 8, 2, 12, 0, tzinfo=UTC), now=datetime(2026, 8, 2, 12, 10, tzinfo=UTC))
    assert {"open_run_past_deadline"} <= {item["code"] for item in findings}

    findings = audit([spec], healthy_jobs, executions, [], since=datetime(2026, 8, 2, 12, 0, tzinfo=UTC), now=datetime(2026, 8, 2, 12, 10, tzinfo=UTC))
    assert {"attempt_without_envelope"} <= {item["code"] for item in findings}


def test_occurrence_ids_are_stable_and_dst_folds_remain_distinct() -> None:
    occurrences = expected_occurrences(
        _spec(expr="30 1 * * *", timezone="America/New_York"),
        datetime(2026, 11, 1, 5, 0, tzinfo=UTC),
        datetime(2026, 11, 1, 7, 0, tzinfo=UTC),
    )
    assert len(occurrences) == 2
    assert occurrences[0]["occurrence_id"] != occurrences[1]["occurrence_id"]
    assert occurrence_id("job-1", occurrences[0]["scheduled_at"]) == occurrences[0]["occurrence_id"]

    sunday = expected_occurrences(
        _spec(expr="0 0 * * 7"),
        datetime(2026, 8, 2, 0, 0, tzinfo=UTC),
        datetime(2026, 8, 2, 0, 1, tzinfo=UTC),
    )
    assert len(sunday) == 1


def test_auditor_can_join_semantic_envelopes_by_workflow_and_time_without_agent_supplied_ids() -> None:
    jobs, executions, _ = _healthy_inputs()
    events = [
        {"run_id": "run-1", "type": "workflow.created", "time": "2026-08-02T12:00:20+00:00", "data": {"workflow_id": "gtm-scout"}},
        {"run_id": "run-1", "type": "workflow.success", "time": "2026-08-02T12:01:00+00:00", "data": {}},
    ]
    assert audit([_spec()], jobs, executions, events, since=datetime(2026, 8, 2, 12, 0, tzinfo=UTC), now=datetime(2026, 8, 2, 12, 10, tzinfo=UTC)) == []

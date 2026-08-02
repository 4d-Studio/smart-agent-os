from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from workflow_factory.audit import occurrence_id
from workflow_factory.cli import main
from workflow_factory.events import EventLedger


def test_audit_cli_is_silent_when_healthy_and_alerts_when_attempt_disappears(tmp_path: Path, capsys) -> None:
    scheduled = datetime(2026, 8, 2, 12, 0, tzinfo=timezone.utc)
    schedules = tmp_path / "schedules.json"
    jobs = tmp_path / "jobs.json"
    executions = tmp_path / "executions.db"
    events = tmp_path / "events.jsonl"
    schedules.write_text(json.dumps([{
        "workflow_id": "gtm-scout", "job_id": "job-1", "expr": "0 * * * *", "timezone": "UTC",
        "provider": "anthropic", "model": "executor", "late_grace_seconds": 60, "deadline_seconds": 300, "workdir": None,
    }]))
    jobs.write_text(json.dumps({"jobs": [{"id": "job-1", "provider": "anthropic", "model": "executor", "workdir": None, "enabled": True}]}))
    database = sqlite3.connect(executions)
    database.execute("create table executions (id text, job_id text, status text, claimed_at text)")
    database.execute("insert into executions values (?,?,?,?)", ("exec-1", "job-1", "completed", "2026-08-02T12:00:10+00:00"))
    database.commit()
    ledger = EventLedger(events)
    oid = occurrence_id("job-1", scheduled)
    ledger.append("run-1", "created", {"workflow_id": "gtm-scout", "occurrence_id": oid, "hermes_execution_id": "exec-1"})
    ledger.append("run-1", "success", {})
    args = ["audit", "--schedules", str(schedules), "--jobs", str(jobs), "--executions", str(executions), "--events", str(events), "--since", "2026-08-02T12:00:00+00:00", "--now", "2026-08-02T12:10:00+00:00"]
    assert main(args) == 0
    assert capsys.readouterr().out == ""

    database.execute("delete from executions")
    database.commit()
    assert main(args) == 1
    assert "never_fired" in capsys.readouterr().out


def test_occurrence_cli_is_deterministic(capsys) -> None:
    args = ["occurrence", "--job-id", "job-1", "--at", "2026-08-02T12:00:00+00:00"]
    assert main(args) == 0
    first = capsys.readouterr().out
    assert main(args) == 0
    assert capsys.readouterr().out == first


def test_evalops_cli_derives_candidates_and_runs_promotion_gate(tmp_path: Path, capsys) -> None:
    events = tmp_path / "events.json"
    candidates = tmp_path / "candidates.json"
    events.write_text(json.dumps([
        {"run_id": "r1", "type": "workflow.created", "data": {"workflow_id": "wf", "inputs": {"topic": "agents"}}},
        {"run_id": "r1", "type": "workflow.terminal_fail", "data": {"failures": [{"code": "missing_quote"}]}},
    ]))
    assert main(["derive-cases", "--events", str(events), "--output", str(candidates)]) == 0
    assert json.loads(candidates.read_text())[0]["approval"]["task"] is False

    comparison = tmp_path / "comparison.json"
    policy = tmp_path / "policy.json"
    comparison.write_text(json.dumps([{"id": "c1", "baseline": 0, "candidate": 1, "protected": False}]))
    policy.write_text(json.dumps({
        "baseline_digest": "a" * 64, "candidate_digest": "b" * 64, "changed_variables": ["workflow_digest"],
        "minimum_delta": 0, "minimum_ci_lower": -1, "max_protected_regressions": 0,
        "deterministic_checks_pass": True, "verifier_fixtures_pass": True, "judge_calibration_pass": True,
    }))
    assert main(["compare", "--cases", str(comparison), "--policy", str(policy), "--samples", "20"]) == 0
    assert json.loads(capsys.readouterr().out)["promote"] is True


def test_install_auditor_writes_local_no_agent_wrapper(tmp_path: Path, capsys, monkeypatch) -> None:
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    assert main(["install-auditor", "--schedule", "*/5 * * * *", "--deliver", "origin"]) == 0
    wrapper = tmp_path / "scripts/workflow_factory_audit.py"
    assert wrapper.exists()
    wrapper_text = wrapper.read_text()
    assert "'hermes', 'workflow', 'audit'" in wrapper_text
    assert "elif result.returncode != 0" in wrapper_text
    command = capsys.readouterr().out.strip()
    assert command.endswith("--script workflow_factory_audit.py --no-agent")


def test_audit_with_no_local_schedule_file_is_quiet_and_healthy(tmp_path: Path, capsys, monkeypatch) -> None:
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    assert main(["audit"]) == 0
    captured = capsys.readouterr()
    assert captured.out == "" and captured.err == ""

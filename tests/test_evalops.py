from __future__ import annotations

import json
from pathlib import Path

from workflow_factory.comparison import compare
from workflow_factory.labeling import agreement, blind_tasks
from workflow_factory.replay import replay
from workflow_factory.scheduling import cron_manifest
from workflow_factory.statistics import mcnemar_exact, paired_bootstrap
from workflow_factory.traces import derive_cases, sanitize


def test_paired_statistics_are_seeded_and_report_discordance() -> None:
    baseline = [0, 1, 0, 1, 0, 0]
    candidate = [1, 1, 1, 1, 0, 1]
    first = paired_bootstrap(baseline, candidate, samples=1000, seed=7)
    assert first == paired_bootstrap(baseline, candidate, samples=1000, seed=7)
    assert first["delta"] > 0
    exact = mcnemar_exact(baseline, candidate)
    assert exact["improvements"] == 3
    assert exact["regressions"] == 0
    assert 0 <= exact["p_value"] <= 1


def test_comparison_requires_ci_and_protects_regressions() -> None:
    cases = [
        {"id": "a", "baseline": 0, "candidate": 1, "protected": False},
        {"id": "b", "baseline": 1, "candidate": 0, "protected": True},
        {"id": "c", "baseline": 1, "candidate": 1, "protected": False},
    ]
    result = compare(cases, {"minimum_delta": 0, "minimum_ci_lower": -1, "max_protected_regressions": 0}, samples=100, seed=1)
    assert result["promote"] is False
    assert result["reasons"] == ["protected_regression"]


def test_blind_labels_and_agreement() -> None:
    tasks = blind_tasks([{"case_id": "c1", "baseline": "old", "candidate": "new"}], seed=2)
    assert set(tasks[0]["variants"]) == {"A", "B"}
    assert "candidate" not in json.dumps(tasks[0])
    result = agreement(["pass", "pass", "fail", "pass"], ["pass", "fail", "fail", "pass"])
    assert result["observed"] == 0.75
    assert "kappa" in result


def test_replay_is_frozen_and_fail_closed() -> None:
    cases = [{"id": "one", "input": {"x": 1}, "expected": {"answer": 2}}]
    result = replay(cases, lambda value: {"answer": value["x"] + 1})
    assert result == [{"case_id": "one", "passed": True, "actual": {"answer": 2}}]
    bad = replay(cases, lambda _: (_ for _ in ()).throw(RuntimeError("boom")))
    assert bad[0]["passed"] is False and bad[0]["error"] == "boom"


def test_trace_sanitization_and_cron_manifest_keep_private_config_local() -> None:
    value = {"Authorization": "Bearer secret", "nested": {"token": "secret", "safe": "ok"}}
    assert sanitize(value) == {"Authorization": "[REDACTED]", "nested": {"token": "[REDACTED]", "safe": "ok"}}
    manifest = cron_manifest("gtm-scout", "0 9 * * *", "workflow.4d/v1")
    encoded = json.dumps(manifest)
    assert "workflow_start" in encoded and "gtm-scout" in encoded
    assert "provider" not in encoded and "deliver" not in encoded


def test_production_events_become_sanitized_replay_cases() -> None:
    events = [
        {"run_id": "r1", "type": "workflow.created", "data": {"workflow_id": "wf", "inputs": {"token": "secret", "topic": "agents"}}},
        {"run_id": "r1", "type": "workflow.success", "data": {"report": {"answer": "use agents"}}},
    ]
    assert derive_cases(events) == [
        {"id": "production-r1", "source": "production", "workflow_id": "wf", "input": {"token": "[REDACTED]", "topic": "agents"}, "expected": {"answer": "use agents"}}
    ]

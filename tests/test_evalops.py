from __future__ import annotations

import json
from pathlib import Path

from workflow_factory.comparison import compare
from workflow_factory.labeling import calibration_report, blind_packet
from workflow_factory.replay import replay
from workflow_factory.scheduling import audit_cron_manifest, cron_manifest
from workflow_factory.statistics import matched_sensitivity, paired_bootstrap
from workflow_factory.traces import derive_cases, sanitize


def test_paired_statistics_are_seeded_and_choose_a_transparent_sensitivity_test() -> None:
    baseline = [0, 1, 0, 1, 0, 0]
    candidate = [1, 1, 1, 1, 0, 1]
    first = paired_bootstrap(baseline, candidate, samples=1000, seed=7)
    assert first == paired_bootstrap(baseline, candidate, samples=1000, seed=7)
    assert first["delta"] > 0
    sensitivity = matched_sensitivity(baseline, candidate)
    assert sensitivity["improvements"] == 3
    assert sensitivity["regressions"] == 0
    assert sensitivity["method"] == "mid_p_exact"
    assert 0 <= sensitivity["p_value"] <= 1


def _policy(**overrides):
    policy = {
        "baseline_digest": "a" * 64,
        "candidate_digest": "b" * 64,
        "changed_variables": ["workflow_digest"],
        "minimum_delta": 0,
        "minimum_ci_lower": -1,
        "max_protected_regressions": 0,
        "deterministic_checks_pass": True,
        "verifier_fixtures_pass": True,
        "judge_calibration_pass": True,
    }
    policy.update(overrides)
    return policy


def test_comparison_requires_all_promotion_gates_and_excludes_infra_errors() -> None:
    cases = [
        {"id": "a", "baseline": 0, "candidate": 1, "protected": False},
        {"id": "b", "baseline": 1, "candidate": 0, "protected": True},
        {"id": "infra", "baseline": 1, "candidate": 0, "infra_error": True},
    ]
    result = compare(cases, _policy(judge_calibration_pass=False), samples=100, seed=1)
    assert result["promote"] is False
    assert result["excluded_infra_errors"] == ["infra"]
    assert result["candidate_digest"] == "b" * 64
    assert {"protected_regression", "judge_calibration_failed"} <= set(result["reasons"])


def test_blind_packet_separates_answer_key_and_calibration_exposes_false_approvals() -> None:
    tasks, answer_key = blind_packet([{"case_id": "c1", "baseline": "old", "candidate": "new"}], seed=2)
    assert set(tasks[0]["variants"]) == {"A", "B"}
    assert "candidate" not in json.dumps(tasks[0])
    assert set(answer_key["c1"].values()) == {"baseline", "candidate"}
    records = [
        {"case_id": "1", "case_version": "v1", "human": "pass", "judge": "pass", "split": "calibration", "confidence": 1.0, "rationale": "ok", "rater": "ian", "timestamp": "2026-08-02T12:00:00Z", "adjudication_state": "raw"},
        {"case_id": "2", "case_version": "v1", "human": "fail", "judge": "pass", "split": "calibration", "confidence": 1.0, "rationale": "bad", "rater": "ian", "timestamp": "2026-08-02T12:00:00Z", "adjudication_state": "raw"},
        {"case_id": "3", "case_version": "v1", "human": "fail", "judge": "fail", "split": "holdout", "confidence": 1.0, "rationale": "bad", "rater": "ian", "timestamp": "2026-08-02T12:00:00Z", "adjudication_state": "raw"},
        {"case_id": "4", "case_version": "v1", "human": "pass", "judge": "fail", "split": "development", "confidence": 1.0, "rationale": "ok", "rater": "ian", "timestamp": "2026-08-02T12:00:00Z", "adjudication_state": "raw"},
    ]
    report = calibration_report(records, samples=200, seed=3)
    assert report["confusion"] == {"true_approval": 1, "false_approval": 1, "true_rejection": 1, "false_rejection": 1}
    assert 0 <= report["positive_agreement"] <= 1
    assert 0 <= report["negative_agreement"] <= 1
    assert len(report["kappa_ci95"]) == 2
    assert report["splits"] == {"calibration": 2, "development": 1, "holdout": 1}


def test_replay_uses_an_independent_verifier_and_accepts_equivalent_answers() -> None:
    cases = [{"id": "one", "input": {"x": 1}, "task": "return two", "verifier_version": "v1", "approval": {"harness": True, "environment": True, "task": True}}]

    def verifier(case, actual):
        return {"passed": actual.get("value") == 2, "evidence": "numeric-equivalence"}

    result = replay(cases, lambda value: {"value": value["x"] + 1, "wording": "two"}, verifier)
    assert result == [{"case_id": "one", "passed": True, "actual": {"value": 2, "wording": "two"}, "verifier": {"passed": True, "evidence": "numeric-equivalence"}}]
    bad = replay(cases, lambda _: (_ for _ in ()).throw(RuntimeError("boom")), verifier)
    assert bad[0]["passed"] is False and bad[0]["error"] == "boom"
    unapproved = [{**cases[0], "approval": {"harness": True, "environment": False, "task": True}}]
    assert replay(unapproved, lambda _: {"value": 2}, verifier)[0]["error"] == "replay case lacks human approval"


def test_trace_candidates_do_not_treat_historical_reports_as_truth_and_are_capped() -> None:
    events = []
    for index in range(30):
        run_id = f"r{index}"
        events.extend([
            {"run_id": run_id, "type": "workflow.created", "data": {"workflow_id": "wf", "workflow_digest": "d" * 64, "inputs": {"token": "secret", "topic": "agents"}}},
            {"run_id": run_id, "type": "workflow.terminal_fail", "data": {"failures": [{"code": "quote_missing", "message": "secret detail"}], "report": {"answer": "historical answer"}}},
        ])
    cases = derive_cases(events)
    assert len(cases) == 25
    encoded = json.dumps(cases)
    assert "historical answer" not in encoded and '"expected"' not in encoded
    assert cases[0]["input"]["token"] == "[REDACTED]"
    assert cases[0]["observed_failure_shape"] == ["quote_missing"]
    assert cases[0]["approval"] == {"harness": False, "environment": False, "task": False}
    assert cases[0]["source_ids"] == ["r0"]


def test_trace_sanitization_and_cron_manifest_keep_private_config_local() -> None:
    value = {"Authorization": "Bearer secret", "nested": {"token": "secret", "safe": "ok"}}
    assert sanitize(value) == {"Authorization": "[REDACTED]", "nested": {"token": "[REDACTED]", "safe": "ok"}}
    manifest = cron_manifest("gtm-scout", "0 9 * * *", "workflow.4d/v1")
    encoded = json.dumps(manifest)
    assert "workflow_start" in encoded and "gtm-scout" in encoded
    assert "provider" not in encoded and "deliver" not in encoded
    auditor = audit_cron_manifest("*/5 * * * *", "workflow_factory_audit.py", "origin")
    assert auditor["no_agent"] is True
    assert auditor["script"] == "workflow_factory_audit.py"
    assert auditor["install_command"] == "hermes cron create '*/5 * * * *' --name workflow-factory-auditor --deliver origin --script workflow_factory_audit.py --no-agent"

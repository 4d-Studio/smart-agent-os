from __future__ import annotations

import json
from pathlib import Path

import pytest

from tests.test_core import VALID_SOURCE
from workflow_factory.authoring import DraftStore
from workflow_factory.compiler import compile_workflow, parse_source
from workflow_factory.service import ConfigError, Service



def setup_home(home: Path, source_text: str = VALID_SOURCE) -> dict:
    source = parse_source(source_text)
    compiled = compile_workflow(source)
    (home / "approved").mkdir(parents=True)
    (home / "approved" / f"{source['id']}.json").write_text(
        json.dumps({"workflow": compiled.ir, "lock": compiled.lock})
    )
    (home / "config.json").write_text(
        json.dumps(
            {
                "project_root": str(home),
                "available_tools": ["web"],
                "configured_env_names": [],
                "model_profiles": {
                    "active": {"provider": "anthropic", "model": "executor", "family": "anthropic"},
                    "judge": {"provider": "openai", "model": "judge", "family": "openai"},
                },
            }
        )
    )
    return compiled.ir


def test_service_runs_fixed_loop_without_semantic_judge(tmp_path: Path) -> None:
    setup_home(tmp_path)
    service = Service(tmp_path)
    started = service.start("gtm-scout", {"market": "agents"}, occurrence_id="manual-1")
    assert started["state"] == "executing"
    assert started["instructions"].startswith("Use the declared")

    submitted = service.submit(
        started["run_id"],
        {"answer": "yes", "evidence": [{"quote": "yes", "source_text": "yes"}]},
    )
    assert submitted["state"] == "success"
    assert service.status(started["run_id"])["state"] == "success"
    event_types = [event["type"] for event in service.ledger.events() if event["run_id"] == started["run_id"]]
    assert event_types == ["workflow.created", "workflow.executing", "workflow.checking", "workflow.success"]


def test_start_refuses_tampered_ir_and_missing_capability(tmp_path: Path) -> None:
    setup_home(tmp_path)
    envelope_path = tmp_path / "approved/gtm-scout.json"
    envelope = json.loads(envelope_path.read_text())
    envelope["workflow"]["capability"] = "tampered"
    envelope_path.write_text(json.dumps(envelope))
    result = Service(tmp_path).start("gtm-scout", {})
    assert result["state"] == "terminal_fail"
    assert result["failures"][0]["code"] == "digest_mismatch"


def test_v01_refuses_all_side_effecting_workflows_before_execution(tmp_path: Path) -> None:
    source = VALID_SOURCE.replace("retry_cap: 2", "retry_cap: 0").replace(
        "side_effect_class: read_only", "side_effect_class: non_retryable"
    )
    setup_home(tmp_path, source)
    result = Service(tmp_path).start("gtm-scout", {})
    assert result["state"] == "terminal_fail"
    assert result["failures"][0]["code"] == "side_effects_disabled"


def test_service_rejects_malformed_or_incomplete_local_config(tmp_path: Path) -> None:
    (tmp_path / "config.json").write_text("{bad")
    with pytest.raises(ConfigError, match="invalid_config"):
        Service(tmp_path)
    (tmp_path / "config.json").write_text(json.dumps({"project_root": str(tmp_path)}))
    with pytest.raises(ConfigError, match="model_profiles"):
        Service(tmp_path)


def test_start_rejects_inputs_outside_the_approved_contract(tmp_path: Path) -> None:
    setup_home(tmp_path)
    wrong_type = Service(tmp_path).start("gtm-scout", {"market": 42})
    assert wrong_type["state"] == "terminal_fail"
    assert wrong_type["failures"] == [{"code": "invalid_inputs", "message": "inputs.market must be string"}]
    unknown = Service(tmp_path).start("gtm-scout", {"other": "x"})
    assert unknown["state"] == "terminal_fail"
    assert "unknown input" in unknown["failures"][0]["message"]


def test_submit_invokes_cross_family_judge_and_records_actual_model(tmp_path: Path) -> None:
    source = parse_source(VALID_SOURCE)
    source["evaluations"]["semantic"] = [{"id": "useful", "criterion": "Actionable"}]
    store = DraftStore(tmp_path / "drafts")
    store.save("pilot", source)
    approved = store.approve("pilot")
    compiled = compile_workflow(approved)
    (tmp_path / "approved").mkdir(parents=True)
    (tmp_path / "approved/gtm-scout.json").write_text(json.dumps({"workflow": compiled.ir, "lock": compiled.lock}))
    (tmp_path / "config.json").write_text(
        json.dumps(
            {
                "project_root": str(tmp_path),
                "available_tools": ["web"],
                "configured_env_names": [],
                "model_profiles": {
                    "active": {"provider": "anthropic", "model": "executor", "family": "anthropic"},
                    "judge": {"provider": "openai", "model": "judge", "family": "openai"},
                },
            }
        )
    )

    def fake_llm(**kwargs):
        return {
            "parsed": {
                "criteria": [{"id": "useful", "evidence_quotes": ["yes"], "counter_case": "thin", "assessment": "actionable", "verdict": "pass", "steering": ""}],
                "verdict": "pass",
            },
            "provider": "openai",
            "model": "judge",
            "usage": {"total_tokens": 12},
        }

    service = Service(tmp_path, llm=fake_llm)
    run = service.start("gtm-scout", {})
    result = service.submit(run["run_id"], {"answer": "yes", "evidence": [{"quote": "yes", "source_text": "yes"}]})
    assert result["state"] == "success"
    assert result["judge"]["actual_model"] == "openai/judge"

    def abstaining_llm(**kwargs):
        response = fake_llm(**kwargs)
        response["parsed"]["criteria"][0]["verdict"] = "abstain"
        response["parsed"]["criteria"][0]["steering"] = "human review"
        response["parsed"]["verdict"] = "abstain"
        return response

    service = Service(tmp_path, llm=abstaining_llm)
    run = service.start("gtm-scout", {})
    result = service.submit(run["run_id"], {"answer": "yes", "evidence": [{"quote": "yes", "source_text": "yes"}]})
    assert result["state"] == "escalated"
    assert result["reason"] == "judge_abstained"


def test_session_end_marks_open_attempt_unknown_and_abort_is_terminal(tmp_path: Path) -> None:
    setup_home(tmp_path)
    service = Service(tmp_path)
    run = service.start("gtm-scout", {}, occurrence_id="session-7")
    changed = service.on_session_end("session-7")
    assert changed == [run["run_id"]]
    assert service.status(run["run_id"])["state"] == "outcome_unknown"

    run2 = service.start("gtm-scout", {})
    assert service.abort(run2["run_id"], "human stop")["state"] == "aborted"

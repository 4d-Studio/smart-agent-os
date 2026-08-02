from __future__ import annotations

import json
from pathlib import Path

from tests.test_service import setup_home
from workflow_factory.service import Service


def test_failed_check_retries_with_steering_then_escalates(tmp_path: Path) -> None:
    from tests.test_core import VALID_SOURCE

    workflow = setup_home(tmp_path, VALID_SOURCE.replace("retry_cap: 2", "retry_cap: 1"))
    assert workflow["execution"]["retry_cap"] == 1
    service = Service(tmp_path)
    run = service.start("gtm-scout", {})

    retried = service.submit(run["run_id"], {})
    assert retried["state"] == "executing"
    assert retried["attempt"] == 1
    assert retried["steering"]

    escalated = service.submit(run["run_id"], {})
    assert escalated["state"] == "escalated"
    assert escalated["attempt"] == 1


def test_semantic_disagreement_escalates(tmp_path: Path) -> None:
    from tests.test_core import VALID_SOURCE
    from workflow_factory.authoring import DraftStore
    from workflow_factory.compiler import compile_workflow, parse_source

    source = parse_source(VALID_SOURCE)
    source["evaluations"]["semantic"] = [{"id": "useful", "criterion": "Actionable"}]
    store = DraftStore(tmp_path / "drafts")
    store.save("pilot", source)
    compiled = compile_workflow(store.approve("pilot"))
    (tmp_path / "approved").mkdir()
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
                    "auditor": {"provider": "google", "model": "auditor", "family": "google"},
                },
            }
        )
    )

    def llm(**request):
        passed = request["model"] == "judge"
        return {
            "parsed": {
                "criteria": [{"id": "useful", "evidence_quotes": ["yes"], "counter_case": "thin", "assessment": "x", "verdict": "pass" if passed else "fail", "steering": "add detail"}],
                "verdict": "pass" if passed else "fail",
            },
            "provider": request["provider"],
            "model": request["model"],
            "usage": {},
        }

    service = Service(tmp_path, llm=llm)
    run = service.start("gtm-scout", {})
    result = service.submit(run["run_id"], {"answer": "yes", "evidence": [{"quote": "yes", "source_text": "yes"}]})
    assert result["state"] == "escalated"
    assert result["reason"] == "judge_auditor_disagreement"


def test_same_family_judge_is_rejected_even_with_different_provider(tmp_path: Path) -> None:
    from tests.test_core import VALID_SOURCE
    from workflow_factory.authoring import DraftStore
    from workflow_factory.compiler import compile_workflow, parse_source

    source = parse_source(VALID_SOURCE)
    source["evaluations"]["semantic"] = [{"id": "useful", "criterion": "Actionable"}]
    store = DraftStore(tmp_path / "drafts")
    store.save("pilot", source)
    compiled = compile_workflow(store.approve("pilot"))
    (tmp_path / "approved").mkdir()
    (tmp_path / "approved/gtm-scout.json").write_text(json.dumps({"workflow": compiled.ir, "lock": compiled.lock}))
    (tmp_path / "config.json").write_text(json.dumps({
        "project_root": str(tmp_path), "available_tools": ["web"], "configured_env_names": [],
        "model_profiles": {
            "active": {"provider": "anthropic", "model": "executor", "family": "anthropic"},
            "judge": {"provider": "openai", "model": "judge", "family": "anthropic"},
        },
    }))
    service = Service(tmp_path, llm=lambda **_: {})
    run = service.start("gtm-scout", {})
    result = service.submit(run["run_id"], {"answer": "yes", "evidence": [{"quote": "yes", "source_text": "yes"}]})
    assert result["state"] == "infra_error"
    assert result["failures"][0]["code"] == "judge_error"

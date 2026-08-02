from __future__ import annotations

import json
from pathlib import Path

from workflow_factory.authoring import DraftStore
from workflow_factory.compiler import compile_workflow, parse_source
from workflow_factory.service import Service


def test_gtm_pilot_compiles_and_runs_end_to_end(tmp_path: Path) -> None:
    root = Path(__file__).parents[1]
    source = parse_source((root / "examples/gtm-scout/workflow.md").read_text())
    store = DraftStore(tmp_path / "drafts")
    store.save("gtm", source)
    compiled = compile_workflow(store.approve("gtm"))
    (tmp_path / "approved").mkdir()
    (tmp_path / "approved/gtm-scout.json").write_text(json.dumps({"workflow": compiled.ir, "lock": compiled.lock}))
    (tmp_path / "config.json").write_text(
        json.dumps(
            {
                "project_root": str(tmp_path),
                "available_tools": ["web_search", "web_extract"],
                "configured_env_names": [],
                "model_profiles": {
                    "executor": {"provider": "anthropic", "model": "executor", "family": "anthropic"},
                    "judge": {"provider": "openai", "model": "judge", "family": "openai"},
                    "auditor": {"provider": "google", "model": "auditor", "family": "google"},
                },
            }
        )
    )

    def llm(**request):
        return {
            "parsed": {
                "criteria": [
                    {"id": criterion["id"], "evidence_quotes": ["seven-day"], "counter_case": "Could still fail", "assessment": "Meets the contract", "verdict": "pass", "steering": ""}
                    for criterion in source["evaluations"]["semantic"]
                ],
                "verdict": "pass",
            },
            "provider": request["provider"],
            "model": request["model"],
            "usage": {"total_tokens": 20},
        }

    report = {
        "thesis": "Run one seven-day test",
        "evidence": [{"quote": "seven-day", "source_text": "The source recommends a seven-day test."}],
        "risks": "Small sample",
        "next_step": "Launch one seven-day experiment with ten qualified replies as success.",
    }
    service = Service(tmp_path, llm=llm)
    run = service.start(
        "gtm-scout",
        {"product": "Dewey", "audience": "founders", "question": "Which seven-day acquisition wedge should we test?"},
        hermes_execution_id="hermes-1",
    )
    result = service.submit(run["run_id"], report)
    assert result["state"] == "success"
    assert result["judge"]["actual_model"] == "openai/judge"
    assert result["auditor"]["actual_model"] == "google/auditor"


def test_pilot_fixtures_and_negative_controls_are_valid_jsonl() -> None:
    root = Path(__file__).parents[1] / "examples/gtm-scout/fixtures"
    for path in root.glob("*.jsonl"):
        assert all(isinstance(json.loads(line), dict) for line in path.read_text().splitlines())

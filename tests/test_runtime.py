from __future__ import annotations

import json
from pathlib import Path

import pytest

from workflow_factory.capabilities import preflight
from workflow_factory.checks import check_report
from workflow_factory.events import EventLedger
from workflow_factory.judging import JudgeError, balanced_pairwise, evaluate
from workflow_factory.retries import route_failure
from workflow_factory.runtime import Event, RunState, reduce


def test_preflight_is_pure_and_fail_closed(tmp_path: Path) -> None:
    workflow = {
        "environment": {
            "cwd": ".",
            "required_tools": ["web"],
            "required_env_names": ["TOKEN"],
            "network": "allowlist",
        }
    }
    failures = preflight(
        workflow,
        project_root=tmp_path,
        available_tools={"terminal"},
        configured_env_names=set(),
    )
    assert {failure.code for failure in failures} == {"missing_tool", "missing_env"}


def test_preflight_rejects_cwd_escape(tmp_path: Path) -> None:
    workflow = {"environment": {"cwd": "../escape", "required_tools": [], "required_env_names": []}}
    failures = preflight(workflow, project_root=tmp_path, available_tools=set(), configured_env_names=set())
    assert [failure.code for failure in failures] == ["cwd_escape"]


def test_event_ledger_is_hash_chained_append_only_and_rebuildable(tmp_path: Path) -> None:
    ledger = EventLedger(tmp_path / "events.jsonl")
    first = ledger.append("run-1", "created", {"workflow_id": "wf"})
    second = ledger.append("run-1", "preflighted", {})
    assert second["previous_event_hash"] == first["event_hash"]
    assert ledger.project("run-1")["state"] == "preflighted"
    with pytest.raises(ValueError, match="duplicate"):
        ledger.append("run-1", "preflighted", {}, event_id=second["id"])
    assert len(list(ledger.events())) == 2


def test_event_ledger_quarantines_corrupt_tail(tmp_path: Path) -> None:
    path = tmp_path / "events.jsonl"
    ledger = EventLedger(path)
    ledger.append("run-1", "created", {})
    with path.open("a") as handle:
        handle.write("{broken")
    quarantine = ledger.repair()
    assert quarantine is not None and quarantine.read_text() == "{broken"
    assert len(list(ledger.events())) == 1


@pytest.mark.parametrize(
    ("state", "event", "expected"),
    [
        (RunState.CREATED, Event.PREFLIGHT_OK, RunState.EXECUTING),
        (RunState.EXECUTING, Event.SUBMITTED, RunState.CHECKING),
        (RunState.CHECKING, Event.CHECKS_PASS, RunState.JUDGING),
        (RunState.CHECKING, Event.CHECKS_FAIL, RunState.RETRYABLE_FAIL),
        (RunState.CHECKING, Event.COMPLETE, RunState.SUCCESS),
        (RunState.JUDGING, Event.JUDGE_PASS, RunState.SUCCESS),
        (RunState.JUDGING, Event.JUDGE_FAIL, RunState.RETRYABLE_FAIL),
        (RunState.JUDGING, Event.JUDGE_ERROR, RunState.INFRA_ERROR),
        (RunState.RETRYABLE_FAIL, Event.RETRY, RunState.EXECUTING),
        (RunState.RETRYABLE_FAIL, Event.CAP_REACHED, RunState.ESCALATED),
        (RunState.JUDGING, Event.DISAGREE, RunState.ESCALATED),
    ],
)
def test_reducer_has_one_explicit_path(state: RunState, event: Event, expected: RunState) -> None:
    assert reduce(state, event) is expected


def test_reducer_rejects_impossible_and_terminal_transitions() -> None:
    with pytest.raises(ValueError):
        reduce(RunState.CREATED, Event.JUDGE_PASS)
    with pytest.raises(ValueError):
        reduce(RunState.SUCCESS, Event.RETRY)


def test_report_checks_use_observable_contracts(tmp_path: Path) -> None:
    report = {"answer": "Evidence says yes", "evidence": [{"quote": "says yes", "source_text": "Evidence says yes"}]}
    assert check_report(report, ["answer", "evidence"], tmp_path) == []
    bad = {"answer": "yes", "evidence": [{"quote": "invented", "source_text": "actual"}]}
    assert [failure.code for failure in check_report(bad, ["answer", "evidence"], tmp_path)] == ["quote_missing"]
    weak = {"answer": "yes", "evidence": [{"quote": "", "source_text": 123}]}
    assert [failure.code for failure in check_report(weak, ["answer", "evidence"], tmp_path)] == ["invalid_evidence"]


def test_judge_requires_atomic_grounded_verdicts() -> None:
    def fake_llm(**kwargs):
        return {
            "parsed": {
                "criteria": [
                    {
                        "id": "useful",
                        "evidence_quotes": ["clear answer"],
                        "counter_case": "Could lack detail",
                        "assessment": "The answer is actionable",
                        "verdict": "pass",
                        "steering": "",
                    }
                ],
                "verdict": "pass",
            },
            "provider": "openai",
            "model": "judge-model",
            "usage": {"total_tokens": 10},
        }

    result = evaluate(
        artifact="A clear answer with evidence.",
        criteria=[{"id": "useful", "criterion": "Actionable to Ian"}],
        llm=fake_llm,
        generator_family="anthropic",
        judge_provider="openai",
        judge_family="openai",
        judge_model="judge-model",
    )
    assert result["verdict"] == "pass"
    assert result["actual_model"] == "openai/judge-model"


def test_judge_fails_closed_on_same_family_and_fabricated_quote() -> None:
    with pytest.raises(JudgeError, match="different family"):
        evaluate("text", [], lambda **_: {}, "openai", "openai", "openai", "model")

    def fabricated(**kwargs):
        return {
            "parsed": {"criteria": [{"id": "x", "evidence_quotes": ["not there"], "counter_case": "x", "assessment": "x", "verdict": "pass", "steering": ""}], "verdict": "pass"},
            "provider": "openai",
            "model": "judge",
            "usage": {},
        }

    with pytest.raises(JudgeError, match="quote"):
        evaluate("actual text", [{"id": "x", "criterion": "x"}], fabricated, "anthropic", "openai", "openai", "judge")


def test_judge_rejects_actual_model_fallback() -> None:
    def fallback(**kwargs):
        return {"parsed": {"criteria": [{"id": "x"}], "verdict": "pass"}, "provider": "anthropic", "model": "fallback", "usage": {}}

    with pytest.raises(JudgeError, match="actual judge"):
        evaluate("text", [{"id": "x", "criterion": "x"}], fallback, "google", "openai", "openai", "judge")


def test_judge_matches_quotes_against_raw_nested_text_and_allows_abstention() -> None:
    artifact = {"answer": 'He said "hi".\nCafé evidence.'}

    def abstaining(**kwargs):
        return {
            "provider": "openai",
            "model": "judge",
            "parsed": {
                "criteria": [{"id": "x", "evidence_quotes": ['He said "hi".\nCafé'], "counter_case": "unclear", "assessment": "uncertain", "verdict": "abstain", "steering": "human review"}],
                "verdict": "abstain",
            },
        }

    result = evaluate(artifact, [{"id": "x", "criterion": "x"}], abstaining, "anthropic", "openai", "openai", "judge")
    assert result["verdict"] == "abstain"


def test_balanced_pairwise_turns_position_flips_into_abstention() -> None:
    biased = balanced_pairwise("old", "new", lambda variants: "A")
    assert biased["verdict"] == "abstain"

    grounded = balanced_pairwise("old", "new-good", lambda variants: "A" if "good" in variants["A"] else "B")
    assert grounded["verdict"] == "candidate"


def test_unknown_side_effect_outcome_never_retries() -> None:
    assert route_failure("read_only", attempt=0, cap=2, outcome_known=True) == "retry"
    assert route_failure("keyed_idempotent", attempt=0, cap=2, outcome_known=False) == "outcome_unknown"
    assert route_failure("read_only", attempt=2, cap=2, outcome_known=True) == "escalate"

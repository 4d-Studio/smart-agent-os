from __future__ import annotations

import json
from pathlib import Path

import pytest

from workflow_factory.authoring import DraftStore
from workflow_factory.compiler import compile_workflow, parse_source
from workflow_factory.validation import WorkflowError


VALID_SOURCE = """---
api_version: workflow.4d/v1
id: gtm-scout
goal:
  statement: Find evidence-backed GTM opportunities
  serves: Ian
  out_of_scope: Posting or outreach
capability: Research one market question
trigger:
  kind: manual
  schedule: null
environment:
  cwd: .
  required_tools: [web]
  required_env_names: []
  network: allowlist
  clock: live
execution:
  executor_model_profile: active
  retry_cap: 2
  side_effect_class: read_only
input_contract:
  properties: {"market":"string","product":"string"}
  required: []
  additional_properties: false
output_contract:
  kind: structured
  path: null
  schema_ref: null
evaluations:
  deterministic: [structured_output]
  semantic: []
report:
  required_sections: [answer, evidence]
---
Use the declared tools and return the contracted report.
"""


def test_parse_and_compile_are_deterministic() -> None:
    source = parse_source(VALID_SOURCE)
    first = compile_workflow(source)
    second = compile_workflow(source)
    assert first.lock == second.lock
    assert first.ir["id"] == "gtm-scout"
    assert first.ir["instructions"].startswith("Use the declared")
    assert first.lock["source_digest"].startswith("sha256:")


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"id": "../escape"}, "id"),
        ({"execution": {"executor_model_profile": "executor", "retry_cap": 99, "side_effect_class": "read_only"}}, "retry_cap"),
        ({"execution": {"executor_model_profile": "executor", "retry_cap": 1}}, "side_effect_class"),
        ({"trigger": {"kind": "cron", "schedule": None}}, "schedule"),
    ],
)
def test_compile_rejects_invalid_contracts(change: dict, message: str) -> None:
    source = parse_source(VALID_SOURCE)
    for key, value in change.items():
        source[key] = value
    with pytest.raises(WorkflowError, match=message):
        compile_workflow(source)


def test_input_contract_is_required_and_strict() -> None:
    source = parse_source(VALID_SOURCE)
    source.pop("input_contract")
    with pytest.raises(WorkflowError, match="input_contract"):
        compile_workflow(source)

    source = parse_source(VALID_SOURCE)
    source["input_contract"]["required"] = ["unknown"]
    with pytest.raises(WorkflowError, match="required"):
        compile_workflow(source)


def test_semantic_eval_requires_human_approval_digest() -> None:
    source = parse_source(VALID_SOURCE)
    source["evaluations"]["semantic"] = [{"id": "useful", "criterion": "Useful to Ian"}]
    with pytest.raises(WorkflowError, match="approval_digest"):
        compile_workflow(source)


def test_draft_requires_human_approval_and_invalidates_changed_rubric(tmp_path: Path) -> None:
    store = DraftStore(tmp_path)
    source = parse_source(VALID_SOURCE)
    source["evaluations"]["semantic"] = [{"id": "useful", "criterion": "Useful to Ian"}]
    draft = store.save("draft-1", source)

    approved = store.approve("draft-1")
    assert approved["approval_digest"].startswith("sha256:")
    compiled = compile_workflow(approved)
    assert compiled.ir["approval_digest"] == approved["approval_digest"]

    approved["evaluations"]["semantic"][0]["criterion"] = "Different bar"
    with pytest.raises(WorkflowError, match="approval_digest"):
        compile_workflow(approved)


@pytest.mark.parametrize(
    "mutate",
    [
        lambda value: value.update(trigger="bad"),
        lambda value: value.update(evaluations=[]),
        lambda value: value["environment"].update(cwd="../../etc"),
        lambda value: value["environment"].update(network="wide_open"),
        lambda value: value["goal"].pop("serves"),
        lambda value: value["output_contract"].update(kind="nonsense"),
        lambda value: value["execution"].update(side_effect_class="non_retryable", retry_cap=1),
        lambda value: value["trigger"].update(kind="cron", schedule="0 9 * * *"),
    ],
)
def test_compile_rejects_every_cross_field_contract_violation(mutate) -> None:
    source = parse_source(VALID_SOURCE)
    mutate(source)
    with pytest.raises(WorkflowError):
        compile_workflow(source)


def test_approval_digest_freezes_output_and_report_contract(tmp_path: Path) -> None:
    store = DraftStore(tmp_path)
    source = parse_source(VALID_SOURCE)
    source["evaluations"]["semantic"] = [{"id": "useful", "criterion": "Useful"}]
    store.save("draft", source)
    approved = store.approve("draft")
    approved["report"]["required_sections"] = ["different"]
    with pytest.raises(WorkflowError, match="approval_digest"):
        compile_workflow(approved)

    store.save("input-draft", source)
    approved_inputs = store.approve("input-draft")
    approved_inputs["input_contract"]["properties"]["market"] = "object"
    with pytest.raises(WorkflowError, match="approval_digest"):
        compile_workflow(approved_inputs)


@pytest.mark.parametrize(
    "text",
    [
        VALID_SOURCE.replace("capability: Research one market question", "capability: one\ncapability: two"),
        VALID_SOURCE.replace("required_tools: [web]", "required_tools: [web"),
    ],
)
def test_parser_rejects_ambiguous_or_malformed_input(text: str) -> None:
    with pytest.raises(ValueError):
        parse_source(text)


def test_draft_files_are_plain_json(tmp_path: Path) -> None:
    DraftStore(tmp_path).save("draft-1", parse_source(VALID_SOURCE))
    saved = json.loads((tmp_path / "draft-1.json").read_text())
    assert saved["id"] == "gtm-scout"

from __future__ import annotations

import hashlib
import json
import re
from pathlib import PurePosixPath
from typing import Any


ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,62}$")
SIDE_EFFECT_CLASSES = {
    "read_only",
    "naturally_idempotent",
    "keyed_idempotent",
    "reconcilable",
    "compensatable",
    "non_retryable",
}


class WorkflowError(ValueError):
    """The workflow contract is invalid."""


def canonical_bytes(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def digest(value: Any) -> str:
    return "sha256:" + hashlib.sha256(canonical_bytes(value)).hexdigest()


def approval_payload(source: dict[str, Any]) -> dict[str, Any]:
    return {
        key: source.get(key)
        for key in ("goal", "capability", "environment", "input_contract", "output_contract", "evaluations", "report")
    }


def _mapping(value: Any, name: str, required: set[str], allowed: set[str] | None = None) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise WorkflowError(f"{name} must be a mapping")
    missing = required - value.keys()
    if missing:
        raise WorkflowError(f"{name} missing: {', '.join(sorted(missing))}")
    unknown = value.keys() - (allowed or required)
    if unknown:
        raise WorkflowError(f"{name} has unknown fields: {', '.join(sorted(unknown))}")
    return value


def _safe_relative(value: Any, name: str, *, nullable: bool = False) -> None:
    if nullable and value is None:
        return
    if not isinstance(value, str) or not value or PurePosixPath(value).is_absolute() or ".." in PurePosixPath(value).parts:
        raise WorkflowError(f"{name} must be a safe relative path")


def validate_source(source: dict[str, Any], *, require_approval: bool = True) -> None:
    required = (
        "api_version",
        "id",
        "goal",
        "capability",
        "trigger",
        "environment",
        "execution",
        "input_contract",
        "output_contract",
        "evaluations",
        "report",
    )
    missing = [key for key in required if key not in source]
    if missing:
        raise WorkflowError(f"missing fields: {', '.join(missing)}")
    if source["api_version"] != "workflow.4d/v1":
        raise WorkflowError("api_version must be workflow.4d/v1")
    unknown = set(source) - (set(required) | {"instructions", "approval_digest"})
    if unknown:
        raise WorkflowError(f"workflow has unknown fields: {', '.join(sorted(unknown))}")
    if not isinstance(source.get("instructions"), str) or not source["instructions"].strip():
        raise WorkflowError("instructions must be non-empty")

    if not isinstance(source["id"], str) or not ID_RE.fullmatch(source["id"]):
        raise WorkflowError("id must be a safe lowercase slug")

    goal = _mapping(source["goal"], "goal", {"statement", "serves", "out_of_scope"})
    if not all(isinstance(goal[key], str) and goal[key].strip() for key in goal):
        raise WorkflowError("goal values must be non-empty strings")
    if not isinstance(source["capability"], str) or not source["capability"].strip():
        raise WorkflowError("capability must be a non-empty string")

    execution = _mapping(
        source["execution"],
        "execution",
        {"executor_model_profile", "retry_cap", "side_effect_class"},
    )
    retry_cap = execution.get("retry_cap")
    if not isinstance(retry_cap, int) or not 0 <= retry_cap <= 3:
        raise WorkflowError("retry_cap must be an integer from 0 to 3")
    side_effect = execution.get("side_effect_class")
    if side_effect not in SIDE_EFFECT_CLASSES:
        raise WorkflowError("side_effect_class is required and must be supported")

    trigger = _mapping(source["trigger"], "trigger", {"kind", "schedule"}, {"kind", "schedule", "audit"})
    if trigger.get("kind") == "cron" and not trigger.get("schedule"):
        raise WorkflowError("cron trigger requires schedule")
    if trigger.get("kind") == "cron" and trigger.get("audit") is not True:
        raise WorkflowError("cron trigger requires audit: true")
    if trigger.get("kind") not in {"manual", "cron", "webhook"}:
        raise WorkflowError("trigger kind must be manual, cron, or webhook")

    environment = _mapping(
        source["environment"],
        "environment",
        {"cwd", "required_tools", "required_env_names", "network", "clock"},
    )
    _safe_relative(environment["cwd"], "environment.cwd")
    if environment["network"] not in {"none", "allowlist", "open"}:
        raise WorkflowError("network must be none, allowlist, or open")
    if environment["clock"] not in {"live", "frozen"}:
        raise WorkflowError("clock must be live or frozen")
    for field in ("required_tools", "required_env_names"):
        if not isinstance(environment[field], list) or not all(isinstance(item, str) and item for item in environment[field]):
            raise WorkflowError(f"environment.{field} must be a string list")
    for name in environment["required_env_names"]:
        if not re.fullmatch(r"[A-Z][A-Z0-9_]*", name):
            raise WorkflowError("required_env_names must contain environment variable names only")

    inputs = _mapping(
        source["input_contract"],
        "input_contract",
        {"properties", "required", "additional_properties"},
    )
    if not isinstance(inputs["properties"], dict) or not inputs["properties"]:
        raise WorkflowError("input_contract.properties must be a non-empty mapping")
    allowed_input_types = {"string", "number", "integer", "boolean", "object", "array"}
    for name, kind in inputs["properties"].items():
        if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9_]{0,62}", name):
            raise WorkflowError("input property names must be safe lowercase identifiers")
        if kind not in allowed_input_types:
            raise WorkflowError(f"input_contract.properties.{name} has unsupported type")
    if not isinstance(inputs["required"], list) or len(set(inputs["required"])) != len(inputs["required"]):
        raise WorkflowError("input_contract.required must be a unique string list")
    if not all(isinstance(name, str) and name in inputs["properties"] for name in inputs["required"]):
        raise WorkflowError("input_contract.required must reference declared properties")
    if not isinstance(inputs["additional_properties"], bool):
        raise WorkflowError("input_contract.additional_properties must be boolean")

    output = _mapping(source["output_contract"], "output_contract", {"kind", "path", "schema_ref"})
    if output["kind"] not in {"artifact", "structured", "message"}:
        raise WorkflowError("output_contract.kind is unsupported")
    _safe_relative(output["path"], "output_contract.path", nullable=True)

    report = _mapping(source["report"], "report", {"required_sections"})
    if not isinstance(report["required_sections"], list) or not report["required_sections"]:
        raise WorkflowError("report.required_sections must be a non-empty list")

    evaluations = _mapping(source["evaluations"], "evaluations", {"deterministic", "semantic"})
    if not isinstance(evaluations["deterministic"], list) or not isinstance(evaluations["semantic"], list):
        raise WorkflowError("evaluation groups must be lists")
    if side_effect != "read_only" and retry_cap:
        raise WorkflowError("side-effecting workflows cannot automatically retry execution")
    semantic = evaluations.get("semantic", [])
    if semantic and require_approval:
        approval = source.get("approval_digest")
        expected = digest(approval_payload(source))
        if approval != expected:
            raise WorkflowError("semantic evaluations require a current human approval_digest")


def validate_inputs(contract: dict[str, Any], values: Any) -> None:
    if not isinstance(values, dict):
        raise WorkflowError("inputs must be a mapping")
    properties = contract["properties"]
    missing = [name for name in contract["required"] if name not in values]
    if missing:
        raise WorkflowError(f"inputs missing: {', '.join(sorted(missing))}")
    unknown = values.keys() - properties.keys()
    if unknown and not contract["additional_properties"]:
        raise WorkflowError(f"unknown input: {', '.join(sorted(unknown))}")
    python_types = {
        "string": str,
        "number": (int, float),
        "integer": int,
        "boolean": bool,
        "object": dict,
        "array": list,
    }
    for name, value in values.items():
        if name not in properties:
            continue
        kind = properties[name]
        expected = python_types[kind]
        valid = isinstance(value, expected)
        if kind in {"number", "integer"} and isinstance(value, bool):
            valid = False
        if not valid:
            raise WorkflowError(f"inputs.{name} must be {kind}")

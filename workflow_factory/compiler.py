from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from .validation import digest, validate_source


@dataclass(frozen=True)
class CompiledWorkflow:
    ir: dict[str, Any]
    lock: dict[str, Any]


def _scalar(raw: str) -> Any:
    raw = raw.strip()
    if raw in {"null", "~"}:
        return None
    if raw in {"true", "false"}:
        return raw == "true"
    if raw and (raw[0] in "[\"{" or raw[:1].isdigit() or raw.startswith("-")):
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            if raw.startswith("[") and raw.endswith("]"):
                values = [value.strip() for value in raw[1:-1].split(",")]
                if all(values) and all(value.replace("_", "").replace("-", "").isalnum() for value in values):
                    return values
            raise ValueError(f"malformed inline JSON: {raw}") from exc
    return raw


def _frontmatter(text: str) -> tuple[str, str]:
    if not text.startswith("---\n"):
        raise ValueError("workflow source must start with YAML frontmatter")
    end = text.find("\n---\n", 4)
    if end < 0:
        raise ValueError("workflow source has no closing frontmatter marker")
    return text[4:end], text[end + 5 :].strip()


def parse_source(text: str) -> dict[str, Any]:
    """Parse the intentionally small YAML subset used by workflow sources.

    Supported: nested mappings by two-space indentation, scalar values, and
    JSON-compatible inline lists/dicts. Anchors, tags, block scalars, and tabs
    are rejected so GitHub-installed runtimes need no YAML dependency.
    """
    frontmatter, instructions = _frontmatter(text)
    root: dict[str, Any] = {}
    stack: list[tuple[int, dict[str, Any]]] = [(-1, root)]
    for number, raw_line in enumerate(frontmatter.splitlines(), 1):
        if not raw_line.strip() or raw_line.lstrip().startswith("#"):
            continue
        if "\t" in raw_line or any(token in raw_line for token in ("&", "*", "!")):
            raise ValueError(f"unsupported YAML feature on line {number}")
        indent = len(raw_line) - len(raw_line.lstrip(" "))
        if indent % 2:
            raise ValueError(f"indentation must use two spaces on line {number}")
        line = raw_line.strip()
        if ":" not in line:
            raise ValueError(f"expected key: value on line {number}")
        key, raw_value = line.split(":", 1)
        if not key.replace("_", "").isalnum():
            raise ValueError(f"invalid key on line {number}")
        while stack[-1][0] >= indent:
            stack.pop()
        parent = stack[-1][1]
        if key in parent:
            raise ValueError(f"duplicate key on line {number}: {key}")
        if raw_value.strip():
            parent[key] = _scalar(raw_value)
        else:
            child: dict[str, Any] = {}
            parent[key] = child
            stack.append((indent, child))
    root["instructions"] = instructions
    return root


def compile_workflow(source: dict[str, Any]) -> CompiledWorkflow:
    validate_source(source)
    ir = json.loads(json.dumps(source))
    ir["compiler_version"] = "1"
    lock = {
        "schema_version": 1,
        "compiler_version": "1",
        "source_digest": digest(source),
        "ir_digest": digest(ir),
        "approval_digest": source.get("approval_digest"),
        "model_profiles": [source["execution"]["executor_model_profile"]],
    }
    return CompiledWorkflow(ir=ir, lock=lock)

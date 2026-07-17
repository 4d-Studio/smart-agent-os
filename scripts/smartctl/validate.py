"""Schema validation for agent definitions.

Uses jsonschema if available; falls back to a minimal built-in validator so the
engine works on a bare Hermes install without extra pip deps.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from . import paths


def _load_schema(name: str) -> dict:
    with open(paths.schema_dir() / name) as f:
        return json.load(f)


def validate_agent(defn: dict) -> list[str]:
    """Return a list of human-readable errors. Empty list == valid."""
    return _validate_against("smart_agent.schema.json", defn, extra=_semantic_checks)


def validate_report(envelope: dict) -> list[str]:
    """Validate a single report envelope against report.schema.json."""
    return _validate_against("report.schema.json", envelope)


def _validate_against(schema_name: str, obj: dict, extra=None) -> list[str]:
    try:
        import jsonschema  # type: ignore
        from jsonschema import Draft7Validator

        schema = _load_schema(schema_name)
        all_schemas = {
            "smart_agent.schema.json": _load_schema("smart_agent.schema.json"),
            "workflow.schema.json": _load_schema("workflow.schema.json"),
            "report.schema.json": _load_schema("report.schema.json"),
        }

        # Prefer the modern `referencing` registry (jsonschema >= 4.18);
        # fall back to the deprecated RefResolver on older installs.
        validator = None
        try:
            from referencing import Registry, Resource  # type: ignore

            resources = [(name, Resource.from_contents(s)) for name, s in all_schemas.items()]
            registry = Registry().with_resources(resources)
            validator = Draft7Validator(schema, registry=registry)
        except ImportError:
            from jsonschema import RefResolver  # type: ignore

            base = paths.schema_dir().as_uri() + "/"
            resolver = RefResolver(base_uri=base, referrer=schema, store=all_schemas)
            validator = Draft7Validator(schema, resolver=resolver)

        errors = []
        for e in sorted(validator.iter_errors(obj), key=lambda x: list(x.path)):
            loc = "/".join(str(p) for p in e.path) or "(root)"
            errors.append(f"{loc}: {e.message}")
        if extra:
            errors.extend(extra(obj))
        return errors
    except ImportError:
        if schema_name == "smart_agent.schema.json":
            return _fallback_validate(obj)
        return _fallback_report(obj)


def _fallback_report(env: dict) -> list[str]:
    errs = []
    for k in ("agent", "workflow", "type", "status", "at"):
        if not env.get(k):
            errs.append(f"report: missing '{k}'")
    if env.get("status") not in ("success", "partial", "fail"):
        errs.append("report: status must be success|partial|fail")
    return errs


def _semantic_checks(defn: dict) -> list[str]:
    """Cross-field rules the JSON schema can't express."""
    errors: list[str] = []
    catalog = {r.get("type") for r in defn.get("reports", [])}
    allowed = set(defn.get("allowed_targets", []))
    for wf in defn.get("workflows", []):
        wid = wf.get("id", "?")
        rtype = wf.get("report", {}).get("type")
        if rtype and rtype not in catalog:
            errors.append(
                f"workflow '{wid}': report.type '{rtype}' is not in the agent's report catalog {sorted(catalog)}"
            )
        for trig in wf.get("triggers", []):
            if trig.get("type") == "agent_event":
                src = trig.get("source")
                if src and src not in allowed:
                    errors.append(
                        f"workflow '{wid}': agent_event source '{src}' is not in allowed_targets {sorted(allowed)}"
                    )
    return errors


def _fallback_validate(defn: dict) -> list[str]:
    """Minimal structural validator when jsonschema isn't installed."""
    errors: list[str] = []

    def req(obj: Any, key: str, where: str):
        if not isinstance(obj, dict) or key not in obj or obj[key] in (None, "", []):
            errors.append(f"{where}: missing required '{key}'")

    for k in ("id", "goal", "workflows", "reports"):
        req(defn, k, "agent")
    if isinstance(defn.get("goal"), dict):
        for k in ("statement", "serves", "out_of_scope"):
            req(defn["goal"], k, "goal")
    if not defn.get("reports"):
        errors.append("agent: report catalog must have at least one entry")
    wfs = defn.get("workflows") or []
    if not wfs:
        errors.append("agent: at least one workflow required")
    for i, wf in enumerate(wfs):
        where = f"workflow[{i}]"
        for k in ("id", "description", "triggers", "harness", "job", "report"):
            req(wf, k, where)
        if isinstance(wf.get("harness"), dict):
            req(wf["harness"], "tools", f"{where}.harness")
            req(wf["harness"], "max_turns", f"{where}.harness")
        if isinstance(wf.get("job"), dict):
            req(wf["job"], "instructions", f"{where}.job")
            req(wf["job"], "output_contract", f"{where}.job")
        for trig in wf.get("triggers", []) or []:
            t = trig.get("type")
            if t == "cron" and not trig.get("schedule"):
                errors.append(f"{where}: cron trigger needs 'schedule'")
            if t == "webhook" and not trig.get("route"):
                errors.append(f"{where}: webhook trigger needs 'route'")
            if t == "agent_event" and not (trig.get("source") and trig.get("on")):
                errors.append(f"{where}: agent_event trigger needs 'source' and 'on'")
    errors.extend(_semantic_checks(defn))
    return errors

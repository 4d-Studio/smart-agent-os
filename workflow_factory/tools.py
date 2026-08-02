from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Callable

from .authoring import DraftStore
from .compiler import compile_workflow, parse_source
from .service import Service
from .validation import validate_source


def factory_home() -> Path:
    configured = os.environ.get("WORKFLOW_FACTORY_HOME")
    if configured:
        return Path(configured)
    return Path(os.environ.get("HERMES_HOME", Path.home() / ".hermes")) / "workflow-factory"


def _result(call: Callable[[], dict[str, Any]]) -> str:
    try:
        result = call()
        if "ok" not in result:
            failed_states = {"terminal_fail", "escalated", "infra_error", "outcome_unknown", "aborted"}
            result = {"ok": result.get("state") not in failed_states, **result}
        return json.dumps(result, sort_keys=True)
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc), "error_type": type(exc).__name__})


def validate_handler(args: dict, **_: Any) -> str:
    def run() -> dict[str, Any]:
        source = parse_source(args["source"])
        validate_source(source, require_approval=False)
        if draft_id := args.get("draft_id"):
            DraftStore(factory_home() / "drafts").save(draft_id, source)
        if source["evaluations"]["semantic"]:
            return {"ok": True, "workflow": source, "lock": None, "awaiting_human_approval": True}
        compiled = compile_workflow(source)
        return {"ok": True, "workflow": compiled.ir, "lock": compiled.lock}

    return _result(run)


def _llm(plugin_ctx: Any) -> Callable[..., dict[str, Any]] | None:
    if plugin_ctx is None or not hasattr(plugin_ctx, "llm"):
        return None

    def complete(**request: Any) -> dict[str, Any]:
        result = plugin_ctx.llm.complete_structured(
            instructions=request["prompt"],
            input=[{"type": "text", "text": "Return the structured verdict."}],
            json_schema=request["response_format"],
            schema_name="workflow_verdict",
            provider=request["provider"],
            model=request["model"],
            purpose="workflow-judge",
        )
        return {
            "parsed": result.parsed,
            "provider": result.provider,
            "model": result.model,
            "usage": vars(result.usage),
        }

    return complete


def _service(plugin_ctx: Any = None) -> Service:
    return Service(factory_home(), llm=_llm(plugin_ctx))


def start_handler(args: dict, *, plugin_ctx: Any = None, **_: Any) -> str:
    return _result(
        lambda: _service(plugin_ctx).start(
            args["workflow_id"],
            args.get("inputs", {}),
            occurrence_id=args.get("occurrence_id"),
            hermes_execution_id=args.get("hermes_execution_id"),
        )
    )


def submit_handler(args: dict, *, plugin_ctx: Any = None, **_: Any) -> str:
    return _result(lambda: _service(plugin_ctx).submit(args["run_id"], args["report"]))


def status_handler(args: dict, *, plugin_ctx: Any = None, **_: Any) -> str:
    return _result(lambda: _service(plugin_ctx).status(args["run_id"]))


def abort_handler(args: dict, *, plugin_ctx: Any = None, **_: Any) -> str:
    return _result(lambda: _service(plugin_ctx).abort(args["run_id"], args["reason"]))


def session_end_handler(session_id: str, **_: Any) -> list[str]:
    try:
        return _service().on_session_end(session_id)
    except FileNotFoundError:
        return []


HANDLERS = {
    "workflow_validate": validate_handler,
    "workflow_start": start_handler,
    "workflow_submit": submit_handler,
    "workflow_status": status_handler,
    "workflow_abort": abort_handler,
}

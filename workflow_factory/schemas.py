def object_schema(description: str, properties: dict, required: list[str] | None = None) -> dict:
    return {
        "name": "unused",
        "description": description,
        "parameters": {
            "type": "object",
            "properties": properties,
            "required": required or [],
            "additionalProperties": False,
        },
    }


TOOL_SCHEMAS = {
    "workflow_validate": object_schema(
        "Validate and compile a declarative workflow source.",
        {"source": {"type": "string"}, "draft_id": {"type": "string"}},
        ["source"],
    ),
    "workflow_start": object_schema(
        "Start an approved workflow run and return executor instructions.",
        {
            "workflow_id": {"type": "string"},
            "inputs": {"type": "object"},
            "occurrence_id": {"type": "string"},
            "hermes_execution_id": {"type": "string"},
        },
        ["workflow_id"],
    ),
    "workflow_submit": object_schema(
        "Submit workflow evidence for deterministic and semantic evaluation.",
        {
            "run_id": {"type": "string"},
            "report": {"type": "object"},

        },
        ["run_id", "report"],
    ),
    "workflow_status": object_schema(
        "Read the current projection for a workflow run.",
        {"run_id": {"type": "string"}},
        ["run_id"],
    ),
    "workflow_abort": object_schema(
        "Record an explicit terminal abort for an open workflow run.",
        {"run_id": {"type": "string"}, "reason": {"type": "string"}},
        ["run_id", "reason"],
    ),
}

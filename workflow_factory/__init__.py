from __future__ import annotations

from pathlib import Path

from .commands import approve_command, reject_command
from .schemas import TOOL_SCHEMAS
from .tools import HANDLERS, session_end_handler

__version__ = "0.1.0"


def register(ctx) -> None:
    for name, schema in TOOL_SCHEMAS.items():
        ctx.register_tool(
            name=name,
            toolset="workflow_factory",
            schema=schema,
            handler=lambda args, _handler=HANDLERS[name], **kwargs: _handler(args, plugin_ctx=ctx, **kwargs),
            description=schema["description"],
            emoji="⚙️",
        )
    skill = Path(__file__).parents[1] / "skills" / "workflow-factory" / "SKILL.md"
    ctx.register_skill("workflow-factory", skill, "Build and run evidence-gated workflows.")
    ctx.register_command("workflow-approve", approve_command, description="Approve an exact workflow draft.", args_hint="<draft-id>")
    ctx.register_command("workflow-reject", reject_command, description="Delete an unapproved workflow draft.", args_hint="<draft-id>")
    ctx.register_hook("on_session_end", session_end_handler)

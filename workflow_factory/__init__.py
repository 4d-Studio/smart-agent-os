from __future__ import annotations

from pathlib import Path

from .cli import register_cli, workflow_command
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
    if hasattr(ctx, "register_cli_command"):
        ctx.register_cli_command(
            name="workflow",
            help="Audit and operate Workflow Factory",
            setup_fn=register_cli,
            handler_fn=workflow_command,
            description="Mechanical workflow auditing and offline evaluation operations.",
        )
    ctx.register_hook("on_session_end", session_end_handler)

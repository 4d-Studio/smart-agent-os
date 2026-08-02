from __future__ import annotations

from pathlib import Path

from .models import Failure


def preflight(
    workflow: dict,
    *,
    project_root: Path,
    available_tools: set[str],
    configured_env_names: set[str],
) -> list[Failure]:
    environment = workflow.get("environment", {})
    failures: list[Failure] = []
    root = project_root.resolve()
    cwd = (root / environment.get("cwd", ".")).resolve()
    if not cwd.is_relative_to(root):
        failures.append(Failure("cwd_escape", "cwd resolves outside project root"))
    elif not cwd.exists():
        failures.append(Failure("cwd_missing", "cwd does not exist"))
    for tool in environment.get("required_tools", []):
        if tool not in available_tools:
            failures.append(Failure("missing_tool", f"required tool is unavailable: {tool}"))
    for name in environment.get("required_env_names", []):
        if name not in configured_env_names:
            failures.append(Failure("missing_env", f"required environment name is not configured: {name}"))
    return failures

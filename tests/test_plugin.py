from __future__ import annotations

import json
import importlib.util
import sys
from pathlib import Path

import workflow_factory


class FakeContext:
    def __init__(self) -> None:
        self.tools: dict[str, dict] = {}
        self.skills: dict[str, str] = {}
        self.hooks: dict[str, object] = {}
        self.commands: dict[str, object] = {}
        self.cli_commands: dict[str, object] = {}

    def register_tool(self, **kwargs) -> None:
        self.tools[kwargs["name"]] = kwargs

    def register_skill(self, name, path, description="") -> None:
        self.skills[name] = str(path)

    def register_hook(self, name, handler) -> None:
        self.hooks[name] = handler

    def register_command(self, name, handler, **kwargs) -> None:
        self.commands[name] = handler

    def register_cli_command(self, name, handler_fn, **kwargs) -> None:
        self.cli_commands[name] = handler_fn


def test_directory_entrypoint_loads_as_an_isolated_package() -> None:
    root = Path(__file__).parents[1]
    name = "_workflow_factory_isolated_test"
    spec = importlib.util.spec_from_file_location(name, root / "__init__.py", submodule_search_locations=[str(root)])
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
        ctx = FakeContext()
        module.register(ctx)
        assert "workflow_start" in ctx.tools
    finally:
        sys.modules.pop(name, None)


def test_plugin_registers_minimal_native_surface(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("WORKFLOW_FACTORY_HOME", str(tmp_path))
    ctx = FakeContext()
    workflow_factory.register(ctx)
    assert set(ctx.tools) == {
        "workflow_validate",
        "workflow_start",
        "workflow_submit",
        "workflow_status",
        "workflow_abort",
    }
    assert set(ctx.skills) == {"workflow-factory"}
    assert set(ctx.commands) == {"workflow-approve", "workflow-reject"}
    assert set(ctx.cli_commands) == {"workflow"}
    for tool in ctx.tools.values():
        assert tool["toolset"] == "workflow_factory"
        result = tool["handler"]({}, ctx=None)
        assert isinstance(result, str)
        assert isinstance(json.loads(result), dict)


def test_only_human_slash_command_can_promote_a_draft(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("WORKFLOW_FACTORY_HOME", str(tmp_path))
    ctx = FakeContext()
    workflow_factory.register(ctx)
    from tests.test_core import VALID_SOURCE

    saved = json.loads(ctx.tools["workflow_validate"]["handler"]({"source": VALID_SOURCE, "draft_id": "pilot"}))
    assert saved["ok"] is True
    approved = json.loads(ctx.commands["workflow-approve"]("pilot"))
    assert approved["ok"] is True
    assert (tmp_path / "approved" / "gtm-scout.json").is_file()
    assert "approval_digest" not in ctx.tools["workflow_validate"]["schema"]["parameters"]["properties"]


def test_semantic_draft_is_validated_before_human_approval(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("WORKFLOW_FACTORY_HOME", str(tmp_path))
    ctx = FakeContext()
    workflow_factory.register(ctx)
    source = (Path(__file__).parents[1] / "examples/gtm-scout/workflow.md").read_text()
    draft = json.loads(ctx.tools["workflow_validate"]["handler"]({"source": source, "draft_id": "semantic"}))
    assert draft["ok"] is True and draft["awaiting_human_approval"] is True
    approved = json.loads(ctx.commands["workflow-approve"]("semantic"))
    assert approved["ok"] is True
    assert (tmp_path / "approved" / "gtm-scout.json").is_file()


def test_registered_tools_execute_the_fixed_loop(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("WORKFLOW_FACTORY_HOME", str(tmp_path))
    ctx = FakeContext()
    workflow_factory.register(ctx)
    from tests.test_core import VALID_SOURCE

    ctx.tools["workflow_validate"]["handler"]({"source": VALID_SOURCE, "draft_id": "pilot"})
    ctx.commands["workflow-approve"]("pilot")
    (tmp_path / "config.json").write_text(
        json.dumps(
            {
                "project_root": str(tmp_path),
                "available_tools": ["web"],
                "configured_env_names": [],
                "model_profiles": {"active": {"provider": "anthropic", "model": "active", "family": "anthropic"}},
            }
        )
    )
    started = json.loads(ctx.tools["workflow_start"]["handler"]({"workflow_id": "gtm-scout", "inputs": {}}))
    assert started["ok"] is True
    assert started["state"] == "executing"
    finished = json.loads(
        ctx.tools["workflow_submit"]["handler"](
            {"run_id": started["run_id"], "report": {"answer": "yes", "evidence": [{"quote": "yes", "source_text": "yes"}]}}
        )
    )
    assert finished["ok"] is True
    assert finished["state"] == "success"

    failed = json.loads(ctx.tools["workflow_start"]["handler"]({"workflow_id": "missing", "inputs": {}}))
    assert failed["ok"] is False
    assert failed["state"] == "terminal_fail"

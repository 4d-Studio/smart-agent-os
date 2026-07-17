"""Smart Agent OS control-plane paths and helpers.

Everything the engine reads/writes lives under SMART_OS_HOME (default ~/.smart-os),
NOT inside the Hermes profile — so `hermes profile update` never clobbers the fleet.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

SCHEMA_VERSION = 1


def home() -> Path:
    """Resolve SMART_OS_HOME. Expands ~ and env. Defaults to ~/.smart-os."""
    raw = os.environ.get("SMART_OS_HOME", "~/.smart-os")
    return Path(os.path.expanduser(raw)).resolve()


def repo_root() -> Path:
    """The installed distribution root (where schema/ and templates/ live)."""
    return Path(__file__).resolve().parent.parent.parent


def schema_dir() -> Path:
    return repo_root() / "schema"


def templates_dir() -> Path:
    return repo_root() / "templates"


def agents_dir() -> Path:
    return home() / "agents"


def reports_dir() -> Path:
    return home() / "reports"


def events_dir() -> Path:
    return home() / "events"


def ceo_dir() -> Path:
    return home() / "ceo"


def manifest_path() -> Path:
    return home() / "MANIFEST.json"


def agent_dir(agent_id: str) -> Path:
    return agents_dir() / agent_id


def agent_yaml_path(agent_id: str) -> Path:
    return agent_dir(agent_id) / "agent.yaml"


def agent_status_path(agent_id: str) -> Path:
    return agent_dir(agent_id) / "status.json"


def read_json(path: Path, default=None):
    if not path.exists():
        return default if default is not None else {}
    with open(path) as f:
        return json.load(f)


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with open(tmp, "w") as f:
        json.dump(data, f, indent=2)
    tmp.replace(path)

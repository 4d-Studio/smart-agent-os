"""Registry: read/write the MANIFEST and per-agent status.

The MANIFEST is the machine-readable org chart. It is DERIVED from agent.yaml
definitions — never hand-edited. `rebuild()` regenerates it from disk.
"""
from __future__ import annotations

import datetime as _dt
from pathlib import Path

from . import paths

try:
    import yaml  # type: ignore
except ImportError:  # pragma: no cover
    yaml = None


def _now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).isoformat()


def load_agent_def(agent_id: str) -> dict | None:
    p = paths.agent_yaml_path(agent_id)
    if not p.exists():
        return None
    if yaml is None:
        raise RuntimeError("pyyaml is required to read agent definitions (pip install pyyaml)")
    with open(p) as f:
        return yaml.safe_load(f)


def list_agent_ids() -> list[str]:
    d = paths.agents_dir()
    if not d.exists():
        return []
    return sorted(p.name for p in d.iterdir() if (p / "agent.yaml").exists())


def _public_view(defn: dict) -> dict:
    """The exposed slice other agents may read about an agent."""
    return {
        "id": defn.get("id"),
        "version": defn.get("version", "0.1.0"),
        "goal": defn.get("goal", {}),
        "skills": defn.get("skills", []),
        "memory": defn.get("memory", "private"),
        "home_topic": defn.get("home_topic"),
        "allowed_targets": defn.get("allowed_targets", []),
        "reports": defn.get("reports", []),
        "workflows": [
            {
                "id": wf.get("id"),
                "description": wf.get("description"),
                "triggers": [t.get("type") for t in wf.get("triggers", [])],
                "report_type": wf.get("report", {}).get("type"),
                "has_eval": bool(wf.get("eval")),
            }
            for wf in defn.get("workflows", [])
        ],
    }


def rebuild() -> dict:
    """Regenerate MANIFEST.json from all agent definitions on disk."""
    agents = {}
    for aid in list_agent_ids():
        defn = load_agent_def(aid)
        if defn:
            agents[aid] = _public_view(defn)
    manifest = {
        "schema_version": paths.SCHEMA_VERSION,
        "generated_at": _now(),
        "agent_count": len(agents),
        "agents": agents,
    }
    paths.write_json(paths.manifest_path(), manifest)
    return manifest


def read_manifest() -> dict:
    return paths.read_json(paths.manifest_path(), default={"agents": {}, "agent_count": 0})


def read_status(agent_id: str) -> dict:
    return paths.read_json(
        paths.agent_status_path(agent_id),
        default={"agent": agent_id, "state": "unknown", "last_report": None, "runs": 0, "passes": 0},
    )


def write_status(agent_id: str, **updates) -> dict:
    status = read_status(agent_id)
    status.update(updates)
    status["updated_at"] = _now()
    paths.write_json(paths.agent_status_path(agent_id), status)
    return status

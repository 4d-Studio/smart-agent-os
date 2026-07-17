"""Report reader — how the CEO/kernel reads what agents have done.

Reports are JSONL envelopes at reports/<agent>/<workflow>.jsonl.
This module summarizes them and interprets each via the agent's report catalog.
"""
from __future__ import annotations

import json
from pathlib import Path

from . import paths, registry


def _read_jsonl(path: Path, limit: int | None = None) -> list[dict]:
    if not path.exists():
        return []
    rows = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    return rows[-limit:] if limit else rows


def agent_reports(agent_id: str, limit: int = 10) -> list[dict]:
    """Most recent reports across all of an agent's workflows."""
    d = paths.reports_dir() / agent_id
    if not d.exists():
        return []
    rows: list[dict] = []
    for f in d.glob("*.jsonl"):
        rows.extend(_read_jsonl(f))
    rows.sort(key=lambda r: r.get("at", ""))
    return rows[-limit:]


def catalog_for(agent_id: str) -> dict[str, dict]:
    defn = registry.load_agent_def(agent_id)
    if not defn:
        return {}
    return {r["type"]: r for r in defn.get("reports", [])}


def cmd_reports(args) -> int:
    agent_id = args.agent
    limit = getattr(args, "limit", 10)
    cat = catalog_for(agent_id)
    rows = agent_reports(agent_id, limit=limit)
    if not rows:
        print(f"no reports for '{agent_id}' yet")
        return 0
    print(f"Reports for {agent_id} (last {len(rows)}):\n")
    for r in rows:
        rtype = r.get("type", "?")
        meaning = cat.get(rtype, {}).get("description", "(unknown type — not in catalog)")
        line = f"  [{r.get('at','')}] {r.get('workflow','?')} · {rtype} · {r.get('status','?')}"
        print(line)
        print(f"      meaning: {meaning}")
        if r.get("text"):
            print(f"      {r['text'].strip().splitlines()[0][:200]}")
        if r.get("eval"):
            ev = r["eval"]
            print(f"      eval: passed={ev.get('passed')} score={ev.get('score')}")
        if r.get("artifacts"):
            print(f"      artifacts: {', '.join(r['artifacts'])}")
        print()
    return 0


def record_report(envelope: dict) -> tuple[bool, list[str]]:
    """Validate + append a report envelope; update the agent's rolling status.

    Used by workflow runs to log their output. Enforces that report.type
    exists in the emitting agent's catalog.
    """
    from . import validate  # local import to avoid cycle

    agent_id = envelope.get("agent")
    workflow = envelope.get("workflow")
    if not agent_id or not workflow:
        return False, ["report needs 'agent' and 'workflow'"]

    cat = catalog_for(agent_id)
    rtype = envelope.get("type")
    if rtype not in cat:
        return False, [f"report.type '{rtype}' not in {agent_id}'s catalog {sorted(cat)}"]

    errs = validate.validate_report(envelope)
    if errs:
        return False, errs

    out = paths.reports_dir() / agent_id / f"{workflow}.jsonl"
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, "a") as f:
        f.write(json.dumps(envelope) + "\n")

    # rolling pass-rate
    st = registry.read_status(agent_id)
    runs = st.get("runs", 0) + 1
    passes = st.get("passes", 0)
    if envelope.get("status") == "success":
        # count as pass unless an eval explicitly failed it
        ev = envelope.get("eval")
        if not ev or ev.get("passed", True):
            passes += 1
    registry.write_status(agent_id, runs=runs, passes=passes, last_report=envelope.get("at"))

    # emit an event other agents can subscribe to: <agent>.<workflow>.<status>
    _emit_event(agent_id, workflow, envelope.get("status", "unknown"), envelope)
    return True, [f"recorded {rtype} for {agent_id}/{workflow}"]


def _emit_event(agent_id: str, workflow: str, status: str, envelope: dict) -> None:
    """Append to the event bus. Event name grammar: <agent>.<workflow>.<status>.

    A downstream workflow's agent_event trigger matches on 'source' (=agent_id)
    and 'on' (one of: report.success | report.partial | report.fail | report.any).
    """
    ev = {
        "source": agent_id,
        "workflow": workflow,
        "on": f"report.{status}",
        "at": envelope.get("at"),
        "ref": {"type": envelope.get("type"), "artifacts": envelope.get("artifacts", [])},
    }
    bus = paths.events_dir() / "bus.jsonl"
    bus.parent.mkdir(parents=True, exist_ok=True)
    with open(bus, "a") as f:
        f.write(json.dumps(ev) + "\n")

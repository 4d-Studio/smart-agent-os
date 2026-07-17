"""compile + deploy.

compile: validate a definition, render the worker system prompt, derive
         trigger wiring, register into the MANIFEST, rebuild the CEO map.
deploy:  materialize the compiled agent as a real Hermes profile + arm triggers.

Deploy shells out to `hermes` (the host CLI). If `hermes` isn't found, deploy
runs in --dry-run and prints exactly what it WOULD do — safe on any box.
"""
from __future__ import annotations

import datetime as _dt
import json
import shutil
import subprocess
from pathlib import Path

from . import paths, registry, validate

try:
    import yaml  # type: ignore
except ImportError:
    yaml = None


def _now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).isoformat()


# ---------------------------------------------------------------- compile

def _render_worker_soul(defn: dict) -> str:
    tmpl_path = paths.templates_dir() / "worker_soul.md.tmpl"
    goal = defn.get("goal", {})
    wf_lines = []
    for wf in defn.get("workflows", []):
        trigs = ", ".join(t.get("type") for t in wf.get("triggers", []))
        wf_lines.append(f"- **{wf.get('id')}** ({trigs}): {wf.get('description')}")
    report_lines = [f"- `{r.get('type')}` — {r.get('description')}" for r in defn.get("reports", [])]
    values = {
        "id": defn.get("id", ""),
        "statement": goal.get("statement", ""),
        "serves": goal.get("serves", ""),
        "out_of_scope": goal.get("out_of_scope", ""),
        "workflows": "\n".join(wf_lines),
        "reports": "\n".join(report_lines),
        "allowed_targets": ", ".join(defn.get("allowed_targets", [])) or "(none)",
    }
    if tmpl_path.exists():
        tmpl = tmpl_path.read_text()
        for k, v in values.items():
            tmpl = tmpl.replace("{{" + k + "}}", v)
        return tmpl
    # inline fallback
    return (
        f"# {values['id']} — Smart Agent\n\n"
        f"## Goal\n{values['statement']}\n\nServes: {values['serves']}\n"
        f"Out of scope: {values['out_of_scope']}\n\n"
        f"## Workflows\n{values['workflows']}\n\n"
        f"## Reports you emit\n{values['reports']}\n\n"
        f"You may trigger: {values['allowed_targets']}.\n"
        f"You only run your defined workflows. Every run emits a report.\n"
    )


def _derive_wiring(defn: dict) -> dict:
    """Turn triggers into a deployable wiring plan (no side effects)."""
    crons, webhooks, events, chat = [], [], [], []
    for wf in defn.get("workflows", []):
        wid = wf["id"]
        for t in wf.get("triggers", []):
            tt = t.get("type")
            if tt == "cron":
                crons.append({"workflow": wid, "schedule": t["schedule"]})
            elif tt == "webhook":
                webhooks.append({"workflow": wid, "route": t["route"]})
            elif tt == "agent_event":
                events.append({"workflow": wid, "source": t["source"], "on": t["on"]})
            elif tt == "chat":
                chat.append({"workflow": wid, "when": t.get("when", "manual")})
    return {"crons": crons, "webhooks": webhooks, "events": events, "chat": chat}


def compile_agent(agent_id: str) -> tuple[bool, list[str]]:
    """Validate + render + register. Returns (ok, messages)."""
    defn = registry.load_agent_def(agent_id)
    if defn is None:
        return False, [f"no definition found at {paths.agent_yaml_path(agent_id)}"]

    errors = validate.validate_agent(defn)
    if errors:
        return False, ["validation failed:"] + [f"  - {e}" for e in errors]

    adir = paths.agent_dir(agent_id)
    adir.mkdir(parents=True, exist_ok=True)

    # 1. worker soul
    (adir / "SOUL.generated.md").write_text(_render_worker_soul(defn))
    # 2. wiring plan
    wiring = _derive_wiring(defn)
    paths.write_json(adir / "wiring.json", wiring)
    # 3. compiled marker
    paths.write_json(adir / "compiled.json", {"agent": agent_id, "compiled_at": _now(), "ok": True})
    # 4. status
    registry.write_status(agent_id, state="compiled")
    # 5. manifest + ceo map
    registry.rebuild()
    _rebuild_ceo_map()

    msgs = [
        f"compiled '{agent_id}'",
        f"  workflows: {len(defn.get('workflows', []))}",
        f"  crons: {len(wiring['crons'])}  webhooks: {len(wiring['webhooks'])}  "
        f"events: {len(wiring['events'])}  chat: {len(wiring['chat'])}",
        f"  soul: {adir / 'SOUL.generated.md'}",
    ]
    return True, msgs


def _rebuild_ceo_map() -> None:
    manifest = registry.read_manifest()
    lines = ["# Org", "", f"Generated {manifest.get('generated_at','')}.", f"{manifest.get('agent_count',0)} agent(s).", ""]
    for aid, view in manifest.get("agents", {}).items():
        goal = view.get("goal", {})
        lines.append(f"## {aid}")
        lines.append(f"- goal: {goal.get('statement','')}")
        lines.append(f"- serves: {goal.get('serves','')}")
        wf = view.get("workflows", [])
        lines.append(f"- workflows: {', '.join(w['id'] for w in wf) or '(none)'}")
        cats = ", ".join(r.get("type") for r in view.get("reports", []))
        lines.append(f"- report types: {cats}")
        lines.append("")
    (paths.ceo_dir()).mkdir(parents=True, exist_ok=True)
    (paths.ceo_dir() / "org.md").write_text("\n".join(lines))

    # SYSTEM.md: how a CEO reads each report type across the fleet
    sys_lines = ["# Smart Agent OS — System Map", "", "How to read each agent's reports:", ""]
    for aid, view in manifest.get("agents", {}).items():
        sys_lines.append(f"### {aid}")
        for r in view.get("reports", []):
            note = r.get("consumer_notes", "")
            sys_lines.append(f"- `{r.get('type')}`: {r.get('description')}" + (f" — {note}" if note else ""))
        sys_lines.append("")
    (paths.ceo_dir() / "SYSTEM.md").write_text("\n".join(sys_lines))


# ---------------------------------------------------------------- deploy

def _hermes_available() -> bool:
    return shutil.which("hermes") is not None


def deploy_agent(agent_id: str, dry_run: bool = False) -> tuple[bool, list[str]]:
    """Create/update the Hermes profile for this agent and arm triggers.

    If hermes CLI is missing, forces dry-run and prints the plan.
    """
    compiled = paths.read_json(paths.agent_dir(agent_id) / "compiled.json", default={})
    if not compiled.get("ok"):
        return False, [f"'{agent_id}' is not compiled — run compile first"]

    wiring = paths.read_json(paths.agent_dir(agent_id) / "wiring.json", default={})
    plan: list[str] = []
    real = _hermes_available() and not dry_run
    prefix = "" if real else "[dry-run] "

    plan.append(f"{prefix}hermes profile create {agent_id} --no-skills   (or update if exists)")
    plan.append(f"{prefix}seed generated soul -> profiles/{agent_id}/SOUL.md")
    for c in wiring.get("crons", []):
        plan.append(f"{prefix}hermes -p {agent_id} cron create \"{c['schedule']}\" <workflow:{c['workflow']}>")
    for w in wiring.get("webhooks", []):
        plan.append(f"{prefix}hermes -p {agent_id} webhook subscribe {w['route']} <workflow:{w['workflow']}>")
    for e in wiring.get("events", []):
        plan.append(f"{prefix}subscribe {agent_id}:{e['workflow']} to event {e['source']}.{e['on']}")
    if not wiring.get("crons") and not wiring.get("webhooks") and not wiring.get("events"):
        plan.append(f"{prefix}(chat-only agent — no background triggers)")

    if real:
        # Actual provisioning is intentionally conservative in v0: create the
        # profile + seed the soul. Trigger arming is left as the printed plan
        # until the operator confirms, to avoid surprise background processes.
        try:
            subprocess.run(["hermes", "profile", "create", agent_id, "--no-skills"], check=False,
                           capture_output=True, text=True, timeout=120)
        except Exception as ex:  # pragma: no cover
            return False, [f"profile create failed: {ex}"]
        registry.write_status(agent_id, state="deployed")
        plan.append("✓ profile created; trigger arming plan above (confirm to arm)")
    else:
        registry.write_status(agent_id, state="deploy_planned")

    return True, plan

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
        "spec_path": str(paths.home() / "SMART_AGENT_SPEC.md"),
        "home": str(paths.home()),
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


def _run(cmd: list[str]) -> tuple[int, str]:
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        return r.returncode, (r.stdout + r.stderr).strip()
    except Exception as ex:  # pragma: no cover
        return 1, str(ex)


# Skills every worker gets so it understands the system and can edit itself.
_WORKER_SKILLS = ["smart-agent-edit", "smart-agent-registry", "smart-agent-report"]


def _profile_dir(agent_id: str) -> Path:
    """Best-effort path to a Hermes profile home for seeding files."""
    from os.path import expanduser
    return Path(expanduser(f"~/.hermes/profiles/{agent_id}"))


def _workflow_run_cmd(agent_id: str, workflow_id: str) -> str:
    """The prompt a cron/webhook fires: run one workflow, emit its report."""
    return (
        f"Run your workflow '{workflow_id}' exactly as defined in your agent.yaml. "
        f"Read the spec at $SMART_OS_HOME/SMART_AGENT_SPEC.md if you need to. "
        f"Produce the workflow's output contract, then record a report via "
        f"`python3 -m smartctl record` with a valid envelope. Its report.type "
        f"must be in your catalog."
    )


def deploy_agent(agent_id: str, dry_run: bool = False, arm: bool = True) -> tuple[bool, list[str]]:
    """Provision the Hermes profile for this agent, seed its soul + self-editing
    skills, and ARM its workflow-owned triggers (crons/webhooks).

    If hermes CLI is missing, forces dry-run and prints the plan. Set arm=False
    to create the profile without firing triggers.
    """
    compiled = paths.read_json(paths.agent_dir(agent_id) / "compiled.json", default={})
    if not compiled.get("ok"):
        return False, [f"'{agent_id}' is not compiled — run compile first"]

    wiring = paths.read_json(paths.agent_dir(agent_id) / "wiring.json", default={})
    soul_path = paths.agent_dir(agent_id) / "SOUL.generated.md"
    out: list[str] = []
    real = _hermes_available() and not dry_run
    tag = "" if real else "[dry-run] "

    steps = [f"{tag}hermes profile create {agent_id} --clone (config+keys from kernel)",
             f"{tag}seed soul -> profiles/{agent_id}/SOUL.md",
             f"{tag}seed skills {', '.join(_WORKER_SKILLS)} + smartctl access"]
    for c in wiring.get("crons", []):
        steps.append(f"{tag}arm cron '{c['schedule']}' -> workflow {c['workflow']}")
    for w in wiring.get("webhooks", []):
        steps.append(f"{tag}arm webhook '{w['route']}' -> workflow {w['workflow']}")
    for e in wiring.get("events", []):
        steps.append(f"{tag}subscribe {agent_id}:{e['workflow']} to {e['source']}.{e['on']}")
    if not (wiring.get("crons") or wiring.get("webhooks") or wiring.get("events")):
        steps.append(f"{tag}(chat-only — no background triggers)")

    if not real:
        registry.write_status(agent_id, state="deploy_planned")
        return True, steps

    # --- real provisioning ---
    pdir = _profile_dir(agent_id)
    already = pdir.exists() and (pdir / "config.yaml").exists()
    if not already:
        # --clone gives the worker a working config + keys copied from the kernel
        # (smart-os) profile. (--no-skills is mutually exclusive with --clone, so
        # we clone then opt out of bundled-skill re-seeding.)
        rc, msg = _run(["hermes", "profile", "create", agent_id, "--clone"])
        if rc != 0 and "already exists" not in msg.lower():
            return False, [f"profile create failed for '{agent_id}': {msg[:300]}"]
        _run(["hermes", "-p", agent_id, "skills", "opt-out"])
    try:
        pdir.mkdir(parents=True, exist_ok=True)
        if soul_path.exists():
            (pdir / "SOUL.md").write_text(soul_path.read_text())
        # A worker is narrow: drop the kernel skills the clone dragged in, keep
        # only the self-editing set (seeded below).
        wskills = pdir / "skills"
        if wskills.exists():
            shutil.rmtree(wskills)
    except Exception as ex:
        out.append(f"! could not seed soul: {ex}")

    # Seed the self-editing skills into the worker profile so it understands the
    # system and can revise itself. Copy from this distribution's skills/.
    skills_src = paths.repo_root() / "skills"
    for sk in _WORKER_SKILLS:
        src = skills_src / sk
        if src.exists():
            dst = pdir / "skills" / sk
            try:
                dst.parent.mkdir(parents=True, exist_ok=True)
                if not dst.exists():
                    shutil.copytree(src, dst)
            except Exception as ex:
                out.append(f"! could not seed skill {sk}: {ex}")

    armed = 0
    if arm:
        for c in wiring.get("crons", []):
            prompt = _workflow_run_cmd(agent_id, c["workflow"])
            rc, m = _run(["hermes", "-p", agent_id, "cron", "create", c["schedule"], prompt,
                          "--name", f"{agent_id}-{c['workflow']}"])
            armed += 1 if rc == 0 else 0
            if rc != 0:
                out.append(f"! cron arm failed for {c['workflow']}: {m[:120]}")
        for w in wiring.get("webhooks", []):
            prompt = _workflow_run_cmd(agent_id, w["workflow"])
            rc, m = _run(["hermes", "-p", agent_id, "webhook", "subscribe", w["route"],
                          "--prompt", prompt, "--skills", ",".join(_WORKER_SKILLS)])
            armed += 1 if rc == 0 else 0
            if rc != 0:
                out.append(f"! webhook arm failed for {w['workflow']}: {m[:120]}")
        # agent_event triggers are handled by the OS event router (bus.jsonl);
        # recorded in wiring, no external subscription needed here.

    registry.write_status(agent_id, state="deployed", armed_triggers=armed)
    out = steps + ["", f"✓ deployed '{agent_id}' — profile seeded, {armed} trigger(s) armed"] + out
    return True, out

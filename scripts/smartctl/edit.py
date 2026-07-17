"""edit / reconcile.

Agents are NOT one-shot. The agent.yaml is the source of truth; every mutation
re-runs validate -> compile -> redeploy so the live agent always matches its
definition. You can add skills later (common: you don't know what skills a
workflow needs until you've drafted the job), edit a workflow, add triggers,
extend the report catalog, etc.

Two surfaces:
  - Surgical ops (add-skill, set-workflow-field, add-report-type, add-trigger...)
    for precise, safe changes the kernel agent runs from chat.
  - `reconcile`: after ANY change, re-validate + recompile + (optionally) redeploy.

There is also a skill-suggestion helper: given a workflow's job instructions,
propose candidate Hermes skills so the human can pick — solving the
"I don't know what skills I need yet" chicken-and-egg.
"""
from __future__ import annotations

from pathlib import Path

from . import compile as compile_mod
from . import paths, registry, validate

try:
    import yaml  # type: ignore
except ImportError:
    yaml = None


def _load(agent_id: str) -> dict | None:
    return registry.load_agent_def(agent_id)


def _save(agent_id: str, defn: dict) -> None:
    if yaml is None:
        raise RuntimeError("pyyaml required (pip install pyyaml)")
    dest = paths.agent_yaml_path(agent_id)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with open(dest, "w") as f:
        yaml.safe_dump(defn, f, sort_keys=False)


def _find_workflow(defn: dict, wf_id: str) -> dict | None:
    for wf in defn.get("workflows", []):
        if wf.get("id") == wf_id:
            return wf
    return None


# ------------------------------------------------------------- mutations

def add_skill(agent_id: str, skills: list[str]) -> tuple[bool, list[str]]:
    defn = _load(agent_id)
    if not defn:
        return False, [f"no agent '{agent_id}'"]
    cur = defn.setdefault("skills", [])
    added = [s for s in skills if s not in cur]
    cur.extend(added)
    _save(agent_id, defn)
    return _reconcile(agent_id, note=f"added skills: {', '.join(added) or '(none new)'}")


def remove_skill(agent_id: str, skills: list[str]) -> tuple[bool, list[str]]:
    defn = _load(agent_id)
    if not defn:
        return False, [f"no agent '{agent_id}'"]
    defn["skills"] = [s for s in defn.get("skills", []) if s not in skills]
    _save(agent_id, defn)
    return _reconcile(agent_id, note=f"removed skills: {', '.join(skills)}")


def add_workflow_skill(agent_id: str, wf_id: str, tools: list[str]) -> tuple[bool, list[str]]:
    """Add tools to a specific workflow's harness."""
    defn = _load(agent_id)
    if not defn:
        return False, [f"no agent '{agent_id}'"]
    wf = _find_workflow(defn, wf_id)
    if not wf:
        return False, [f"no workflow '{wf_id}' on '{agent_id}'"]
    harness = wf.setdefault("harness", {})
    cur = harness.setdefault("tools", [])
    added = [t for t in tools if t not in cur]
    cur.extend(added)
    _save(agent_id, defn)
    return _reconcile(agent_id, note=f"{wf_id}: added tools {', '.join(added) or '(none new)'}")


def add_report_type(agent_id: str, rtype: str, description: str, consumer_notes: str = "") -> tuple[bool, list[str]]:
    defn = _load(agent_id)
    if not defn:
        return False, [f"no agent '{agent_id}'"]
    cat = defn.setdefault("reports", [])
    if any(r.get("type") == rtype for r in cat):
        return False, [f"report type '{rtype}' already exists"]
    entry = {"type": rtype, "description": description}
    if consumer_notes:
        entry["consumer_notes"] = consumer_notes
    cat.append(entry)
    _save(agent_id, defn)
    return _reconcile(agent_id, note=f"added report type '{rtype}'")


def set_field(agent_id: str, dotted: str, value) -> tuple[bool, list[str]]:
    """Set a dotted path on the agent def, e.g. goal.out_of_scope or
    workflows.<wf_id>.harness.max_turns. Validates on a copy BEFORE persisting,
    so the on-disk agent.yaml never holds a schema-invalid value from a set op."""
    import copy

    defn = _load(agent_id)
    if not defn:
        return False, [f"no agent '{agent_id}'"]
    trial = copy.deepcopy(defn)
    ok, msg = _set_dotted(trial, dotted, value)
    if not ok:
        return False, [msg]
    errors = validate.validate_agent(trial)
    if errors:
        return False, [f"set {dotted} = {value} would make the agent invalid — not saved:"] + [f"  - {e}" for e in errors]
    _save(agent_id, trial)
    return _reconcile(agent_id, note=f"set {dotted} = {value}")


def _set_dotted(defn: dict, dotted: str, value) -> tuple[bool, str]:
    """Walk a dotted path and set the leaf. Robust: never raises on malformed
    paths — returns (False, message) instead. Supports workflows.<id>.* and
    numeric list indices (e.g. skills.0)."""
    parts = [p for p in dotted.split(".") if p != ""]
    if not parts:
        return False, "empty path"

    # workflows.<id>.<rest...> addressing
    if parts[0] == "workflows":
        if len(parts) < 3:
            return False, "workflow path needs workflows.<id>.<field...>"
        wf = _find_workflow(defn, parts[1])
        if not wf:
            return False, f"no workflow '{parts[1]}'"
        return _walk_set(wf, parts[2:], value)

    return _walk_set(defn, parts, value)


def _walk_set(node, parts: list[str], value) -> tuple[bool, str]:
    if not parts:
        return False, "empty path"
    for p in parts[:-1]:
        if isinstance(node, list):
            if not p.isdigit() or int(p) >= len(node):
                return False, f"bad list index '{p}'"
            node = node[int(p)]
        elif isinstance(node, dict):
            node = node.setdefault(p, {})
        else:
            return False, f"cannot descend into '{p}' (not a container)"
    leaf = parts[-1]
    if isinstance(node, list):
        if not leaf.isdigit() or int(leaf) >= len(node):
            return False, f"bad list index '{leaf}'"
        node[int(leaf)] = value
    elif isinstance(node, dict):
        node[leaf] = value
    else:
        return False, f"cannot set '{leaf}' (not a container)"
    return True, "ok"


def replace_workflow(agent_id: str, wf_yaml_file: str) -> tuple[bool, list[str]]:
    """Replace (or add) a whole workflow from a YAML fragment file."""
    defn = _load(agent_id)
    if not defn:
        return False, [f"no agent '{agent_id}'"]
    with open(wf_yaml_file) as f:
        new_wf = yaml.safe_load(f) if yaml else None
    if new_wf is None:
        return False, ["could not read workflow fragment (pyyaml required)"]
    if isinstance(new_wf, list):
        new_wf = new_wf[0]
    wf_id = new_wf.get("id")
    if not wf_id:
        return False, ["workflow fragment needs an 'id'"]
    wfs = defn.setdefault("workflows", [])
    for i, wf in enumerate(wfs):
        if wf.get("id") == wf_id:
            wfs[i] = new_wf
            break
    else:
        wfs.append(new_wf)
    _save(agent_id, defn)
    return _reconcile(agent_id, note=f"replaced workflow '{wf_id}'")


# ------------------------------------------------------------- reconcile

def _reconcile(agent_id: str, note: str = "", redeploy: bool = True) -> tuple[bool, list[str]]:
    """Re-validate + recompile (+ optional redeploy) after any change.

    NOTE: mutation helpers save the def first, then call this. If validation
    fails, the def is left as-written but marked invalid — it will NOT compile
    or deploy until fixed. This is intentional: mid-edit drafts can be
    temporarily invalid, but nothing broken ever reaches a running agent.
    """
    defn = _load(agent_id)
    if not defn:
        return False, [f"no agent '{agent_id}'"]
    errors = validate.validate_agent(defn)
    if errors:
        registry.write_status(agent_id, state="invalid")
        return False, [f"{note}", "✗ change left the agent INVALID — fix before it can deploy:"] + [f"  - {e}" for e in errors]
    ok, msgs = compile_mod.compile_agent(agent_id)
    out = [note] if note else []
    out += msgs
    if ok and redeploy:
        was = registry.read_status(agent_id).get("state")
        if was in ("deployed", "deploy_planned"):
            d_ok, d_msgs = compile_mod.deploy_agent(agent_id, dry_run=True)
            out.append("redeploy plan (dry-run — confirm to apply):")
            out += [f"  {m}" for m in d_msgs]
    return ok, out


def _actor_may_edit(actor: str | None, target: str) -> tuple[bool, str]:
    """Enforce the self-edit boundary. If actor is None, it's the kernel/CEO
    (may edit anyone). Otherwise the actor may edit itself, or any agent in its
    own allowed_targets — nothing else."""
    if not actor:
        return True, ""
    if actor == target:
        return True, ""
    actor_def = _load(actor)
    allowed = set(actor_def.get("allowed_targets", [])) if actor_def else set()
    if target in allowed:
        return True, ""
    return False, f"'{actor}' may not edit '{target}' (only itself or its allowed_targets {sorted(allowed)})"


def cmd_edit(args) -> int:
    sub = args.edit_cmd
    actor = getattr(args, "actor", None)
    ok_actor, why = _actor_may_edit(actor, args.agent)
    if not ok_actor:
        print(why)
        return 1
    if sub == "add-skill":
        ok, msgs = add_skill(args.agent, args.skills)
    elif sub == "remove-skill":
        ok, msgs = remove_skill(args.agent, args.skills)
    elif sub == "add-tool":
        ok, msgs = add_workflow_skill(args.agent, args.workflow, args.tools)
    elif sub == "add-report":
        ok, msgs = add_report_type(args.agent, args.type, args.description, args.notes or "")
    elif sub == "set":
        val = _coerce(args.value)
        ok, msgs = set_field(args.agent, args.path, val)
    elif sub == "replace-workflow":
        ok, msgs = replace_workflow(args.agent, args.file)
    elif sub == "reconcile":
        ok, msgs = _reconcile(args.agent, note="manual reconcile")
    else:
        print("usage: smartctl edit {add-skill|remove-skill|add-tool|add-report|set|replace-workflow|reconcile}")
        return 1
    for m in msgs:
        print(m)
    return 0 if ok else 1


def _coerce(v: str):
    if v.lower() in ("true", "false"):
        return v.lower() == "true"
    try:
        return int(v)
    except ValueError:
        pass
    try:
        return float(v)
    except ValueError:
        return v


# ------------------------------------------------------------- skill suggest

# Lightweight keyword -> skill hints. Not exhaustive; a starting point so the
# human isn't staring at a blank "what skills?" field. The kernel agent can
# also cross-check against `hermes skills list` at runtime.
_SKILL_HINTS = {
    "web": ["research-craft", "arxiv", "blogwatcher"],
    "search": ["research-craft"],
    "twitter": ["x-twitter", "xurl"],
    "x ": ["x-twitter", "xurl"],
    "email": ["agentmail", "himalaya", "transactional-email"],
    "calendar": ["google-workspace"],
    "sheet": ["google-workspace", "airtable"],
    "doc": ["gdocs-research", "google-workspace"],
    "notion": ["notion"],
    "linear": ["linear"],
    "github": ["github-pr-workflow", "github-issues"],
    "code": ["test-driven-development", "systematic-debugging"],
    "stock": ["stock-market-data"],
    "market": ["stock-market-data", "polymarket"],
    "finance": ["personal-finance"],
    "vault": ["vault", "obsidian"],
    "video": ["youtube-content", "video"],
    "image": ["frontend-design"],
    "pdf": ["ocr-and-documents", "markdown-to-pdf"],
    "trend": ["sge-prometheus", "blogwatcher"],
    "brand": ["brand-strategy"],
}


def suggest_skills(job_text: str) -> list[str]:
    text = (job_text or "").lower()
    hits: list[str] = []
    for kw, skills in _SKILL_HINTS.items():
        if kw in text:
            for s in skills:
                if s not in hits:
                    hits.append(s)
    return hits


def cmd_suggest(args) -> int:
    """Suggest skills for a workflow based on its job instructions."""
    defn = _load(args.agent)
    if not defn:
        print(f"no agent '{args.agent}'")
        return 1
    wf = _find_workflow(defn, args.workflow)
    if not wf:
        print(f"no workflow '{args.workflow}'")
        return 1
    job = wf.get("job", {}).get("instructions", "")
    hints = suggest_skills(job + " " + wf.get("description", ""))
    if not hints:
        print("no obvious skill matches — pick from `hermes skills list` based on the job.")
        return 0
    print(f"Candidate skills for {args.agent}/{args.workflow} (confirm before adding):")
    for h in hints:
        print(f"  - {h}")
    print(f"\nAdd with: smartctl edit add-skill {args.agent} <skill> [<skill>...]")
    return 0

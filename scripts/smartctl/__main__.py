"""smartctl — Smart Agent OS engine CLI.

This is the deterministic guardrail the kernel agent calls under the hood.
Humans never type this; the chat skills invoke it. Run `python3 -m smartctl -h`.
"""
from __future__ import annotations

import argparse
import sys

from . import compile as compile_mod
from . import control, registry, report, wizard


def _add(sub, name, fn, help_):
    p = sub.add_parser(name, help=help_)
    p.set_defaults(func=fn)
    return p


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="smartctl", description="Smart Agent OS engine")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_init = _add(sub, "init", control.cmd_init, "Create the control-plane skeleton")
    p_init.add_argument("--modules", default="", help="Comma list to enable: honcho,vault,dashboard")

    _add(sub, "status", control.cmd_status, "Show fleet status")

    p_w = _add(sub, "wizard", wizard.cmd_wizard, "Creation flow (steps|template|save)")
    wsub = p_w.add_subparsers(dest="wizard_cmd")
    wsub.add_parser("steps", help="Print the ordered creation questions")
    wsub.add_parser("template", help="Print the agent.yaml template")
    ws = wsub.add_parser("save", help="Validate + save a drafted definition")
    ws.add_argument("file", help="Path to the drafted agent.yaml")

    p_c = _add(sub, "compile", lambda a: _emit(compile_mod.compile_agent(a.agent)), "Validate + render + register an agent")
    p_c.add_argument("agent")

    p_d = _add(sub, "deploy", lambda a: _emit(compile_mod.deploy_agent(a.agent, a.dry_run, arm=not a.no_arm)), "Provision the Hermes profile + arm triggers")
    p_d.add_argument("agent")
    p_d.add_argument("--dry-run", action="store_true", help="Print the plan without touching hermes")
    p_d.add_argument("--no-arm", action="store_true", help="Create the profile but do not fire triggers")

    _add(sub, "rebuild", lambda a: (registry.rebuild(), print("✓ manifest rebuilt"))[1] or 0, "Rebuild MANIFEST from definitions")

    # edit / reconcile — agents are not one-shot
    from . import edit as edit_mod
    p_e = _add(sub, "edit", edit_mod.cmd_edit, "Edit an agent and reconcile (revalidate+recompile)")
    # --actor enforces the self-edit boundary (agent may edit itself + allowed_targets)
    actor_parent = argparse.ArgumentParser(add_help=False)
    actor_parent.add_argument("--actor", default=None, help="Editing agent id (omit = kernel/CEO, may edit anyone)")
    esub = p_e.add_subparsers(dest="edit_cmd")
    e1 = esub.add_parser("add-skill", parents=[actor_parent]); e1.add_argument("agent"); e1.add_argument("skills", nargs="+")
    e2 = esub.add_parser("remove-skill", parents=[actor_parent]); e2.add_argument("agent"); e2.add_argument("skills", nargs="+")
    e3 = esub.add_parser("add-tool", parents=[actor_parent]); e3.add_argument("agent"); e3.add_argument("workflow"); e3.add_argument("tools", nargs="+")
    e4 = esub.add_parser("add-report", parents=[actor_parent]); e4.add_argument("agent"); e4.add_argument("type"); e4.add_argument("description"); e4.add_argument("--notes", default="")
    e5 = esub.add_parser("set", parents=[actor_parent]); e5.add_argument("agent"); e5.add_argument("path"); e5.add_argument("value")
    e6 = esub.add_parser("replace-workflow", parents=[actor_parent]); e6.add_argument("agent"); e6.add_argument("file")
    e7 = esub.add_parser("reconcile", parents=[actor_parent]); e7.add_argument("agent")

    p_sug = _add(sub, "suggest-skills", edit_mod.cmd_suggest, "Suggest skills for a workflow from its job text")
    p_sug.add_argument("agent"); p_sug.add_argument("workflow")

    p_ls = _add(sub, "list", lambda a: _list(), "List agents")

    p_r = _add(sub, "reports", report.cmd_reports, "Read an agent's reports")
    p_r.add_argument("agent")
    p_r.add_argument("--limit", type=int, default=10)

    p_rec = _add(sub, "record", lambda a: _record(a.file), "Record a report envelope (used by workflow runs)")
    p_rec.add_argument("file", help="Path to a JSON report envelope")

    return ap


def _emit(result) -> int:
    ok, msgs = result
    for m in msgs:
        print(m)
    return 0 if ok else 1


def _list() -> int:
    ids = registry.list_agent_ids()
    if not ids:
        print("(no agents)")
        return 0
    for aid in ids:
        st = registry.read_status(aid)
        print(f"{aid:24} {st.get('state','?')}")
    return 0


def _record(file: str) -> int:
    import json
    try:
        with open(file) as f:
            env = json.load(f)
    except FileNotFoundError:
        print(f"report file not found: {file}")
        return 1
    except json.JSONDecodeError as ex:
        print(f"report file is not valid JSON: {ex}")
        return 1
    ok, msgs = report.record_report(env)
    for m in msgs:
        print(m)
    return 0 if ok else 1


def main(argv=None) -> int:
    ap = build_parser()
    args = ap.parse_args(argv)
    # Auto-create the control plane on first use so there's no manual init step.
    if args.cmd != "init":
        from . import paths
        if not paths.manifest_path().exists():
            from . import control
            control.cmd_init(type("A", (), {"modules": ""})())
    return args.func(args) or 0


if __name__ == "__main__":
    sys.exit(main())

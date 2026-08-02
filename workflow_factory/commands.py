from __future__ import annotations

import json

from .authoring import DraftStore
from .compiler import compile_workflow
from .tools import factory_home


def approve_command(raw_args: str) -> str:
    try:
        draft_id = raw_args.strip()
        store = DraftStore(factory_home() / "drafts")
        approved = store.approve(draft_id)
        compiled = compile_workflow(approved)
        store.write(
            factory_home() / "approved" / f"{compiled.ir['id']}.json",
            {"workflow": compiled.ir, "lock": compiled.lock},
        )
        return json.dumps({"ok": True, "workflow_id": compiled.ir["id"], "lock": compiled.lock})
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc), "error_type": type(exc).__name__})


def reject_command(raw_args: str) -> str:
    try:
        draft_id = raw_args.strip()
        DraftStore(factory_home() / "drafts").reject(draft_id)
        return json.dumps({"ok": True, "rejected": draft_id})
    except Exception as exc:
        return json.dumps({"ok": False, "error": str(exc), "error_type": type(exc).__name__})
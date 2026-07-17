"""The creation flow.

Design note: the wizard is CHAT-driven. The kernel agent runs the conversation
using `smartctl wizard steps` to get the ordered, forcing questions, gathers the
user's answers over ~30 minutes, assembles a draft agent.yaml, then calls
`smartctl wizard save <file>` which validates and (on success) writes the
definition into the control plane. Nothing deploys until it passes schema.

This keeps the human interface conversational while the engine stays the
guardrail — a vague or broken agent literally cannot be saved.
"""
from __future__ import annotations

import sys
from pathlib import Path

from . import paths, registry, validate

try:
    import yaml  # type: ignore
except ImportError:
    yaml = None


# The ordered, forcing question set. Each phase makes the human be specific.
STEPS = [
    {
        "phase": "1. Role",
        "asks": [
            "One sentence: what is this agent FOR? (goal.statement)",
            "Who or what consumes its output — a human, the CEO agent, another agent? (goal.serves)",
            "What does it explicitly NOT do? Name the boundary. (goal.out_of_scope)",
        ],
    },
    {
        "phase": "2. Workflows (1-3 for v1 — resist more)",
        "asks": [
            "For each workflow: a one-line description of the job it does.",
            "Keep it to 1-3. If you want more, this should probably be two agents.",
        ],
    },
    {
        "phase": "3. Triggers (per workflow)",
        "asks": [
            "How does each workflow fire? chat | cron | webhook | agent_event.",
            "cron -> exact schedule. webhook -> route name. agent_event -> which agent + which event (report.success/partial/fail/any).",
        ],
    },
    {
        "phase": "4. Job + output contract (per workflow)",
        "asks": [
            "Exact instructions — the detailed steps. Vague jobs are rejected.",
            "Output contract: artifact (file path) | structured (json schema) | message. No string dumps.",
        ],
    },
    {
        "phase": "5. Harness (per workflow)",
        "asks": [
            "Which tools may it use? (explicit list)",
            "max_turns cap. Optional: model override, cwd, setup scripts, loop max_iterations.",
        ],
    },
    {
        "phase": "6. Eval (per workflow, optional but encouraged)",
        "asks": [
            "Rubric: what does 'good' mean for this output? (list of checks)",
            "fail_policy when it fails: rewrite | escalate | silent | block.",
            "Run after every output, or on a cron?",
        ],
    },
    {
        "phase": "7. Report catalog (agent level)",
        "asks": [
            "List each report TYPE this agent emits (e.g. run_summary, eval_score).",
            "For each: a description + consumer_notes so a CEO agent knows how to read it.",
            "Every workflow's report.type must be one of these.",
        ],
    },
    {
        "phase": "8. Wiring + home",
        "asks": [
            "Which other agents may this one trigger? (allowed_targets — default none)",
            "Memory: private | shared_honcho | hybrid.",
            "Optional Telegram home topic (thread_id) if you want a chat surface.",
        ],
    },
]


def cmd_wizard(args) -> int:
    sub = getattr(args, "wizard_cmd", None)
    if sub == "steps":
        _print_steps()
        return 0
    if sub == "save":
        return _save(args.file)
    if sub == "template":
        _print_template()
        return 0
    print("usage: smartctl wizard {steps|template|save <file>}")
    return 1


def _print_steps() -> None:
    print("SMART AGENT CREATION FLOW — walk the user through every phase in order.")
    print("Force specificity. Do not accept vague answers. ~30 minutes.\n")
    for step in STEPS:
        print(step["phase"])
        for a in step["asks"]:
            print(f"  - {a}")
        print()
    print("When complete: assemble a YAML matching templates/agent.yaml.tmpl and run:")
    print("  smartctl wizard save /path/to/draft.yaml")


def _print_template() -> None:
    t = paths.templates_dir() / "agent.yaml.tmpl"
    if t.exists():
        print(t.read_text())
    else:
        print("# template missing")


def _save(file: str) -> int:
    if yaml is None:
        print("ERROR: pyyaml required (pip install pyyaml)")
        return 1
    p = Path(file)
    if not p.exists():
        print(f"ERROR: draft not found: {file}")
        return 1
    with open(p) as f:
        defn = yaml.safe_load(f)
    if not isinstance(defn, dict) or not defn.get("id"):
        print("ERROR: draft must be a mapping with an 'id'")
        return 1

    errors = validate.validate_agent(defn)
    if errors:
        print("✗ VALIDATION FAILED — not saved. Fix these and retry:")
        for e in errors:
            print(f"  - {e}")
        return 1

    aid = defn["id"]
    dest = paths.agent_yaml_path(aid)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with open(dest, "w") as f:
        yaml.safe_dump(defn, f, sort_keys=False)
    registry.write_status(aid, state="defined")
    registry.rebuild()
    print(f"✓ saved '{aid}' -> {dest}")
    print(f"  next: smartctl compile {aid}   then   smartctl deploy {aid}")
    return 0

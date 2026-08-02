from __future__ import annotations

import argparse
import json
import os
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .audit import audit, occurrence_id
from .comparison import compare
from .events import EventLedger
from .labeling import blind_packet, calibration_report
from .scheduling import audit_cron_manifest
from .traces import derive_cases


def _home() -> Path:
    return Path(os.environ.get("HERMES_HOME", Path.home() / ".hermes"))


def _timestamp(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise argparse.ArgumentTypeError("timestamp must include a timezone")
    return parsed


def _audit_command(args: argparse.Namespace) -> int:
    schedules = Path(args.schedules)
    if not schedules.exists():
        return 0
    specs = json.loads(schedules.read_text())
    jobs = json.loads(Path(args.jobs).read_text())["jobs"]
    connection = sqlite3.connect(f"file:{Path(args.executions)}?mode=ro", uri=True)
    connection.row_factory = sqlite3.Row
    executions = [dict(row) for row in connection.execute("select id, job_id, status, claimed_at from executions")]
    events = list(EventLedger(Path(args.events)).events())
    findings = audit(specs, jobs, executions, events, since=args.since, now=args.now)
    if findings:
        print(json.dumps({"findings": findings}, sort_keys=True, separators=(",", ":")))
        return 1
    return 0


def _occurrence_command(args: argparse.Namespace) -> int:
    print(occurrence_id(args.job_id, args.at))
    return 0


def _write_json(path: Path, value: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, sort_keys=True, indent=2) + "\n")
    temporary.replace(path)


def _derive_command(args: argparse.Namespace) -> int:
    path = Path(args.events)
    text = path.read_text()
    events = json.loads(text) if text.lstrip().startswith("[") else list(EventLedger(path).events())
    _write_json(Path(args.output), derive_cases(events, limit=args.limit))
    return 0


def _compare_command(args: argparse.Namespace) -> int:
    result = compare(json.loads(Path(args.cases).read_text()), json.loads(Path(args.policy).read_text()), samples=args.samples, seed=args.seed)
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return 0 if result["promote"] else 1


def _blind_command(args: argparse.Namespace) -> int:
    tasks, key = blind_packet(json.loads(Path(args.cases).read_text()), seed=args.seed)
    _write_json(Path(args.tasks_output), tasks)
    _write_json(Path(args.key_output), key)
    return 0


def _calibrate_command(args: argparse.Namespace) -> int:
    result = calibration_report(json.loads(Path(args.labels).read_text()), samples=args.samples, seed=args.seed)
    print(json.dumps(result, sort_keys=True, separators=(",", ":")))
    return 0


def _install_auditor_command(args: argparse.Namespace) -> int:
    script_name = "workflow_factory_audit.py"
    script = _home() / "scripts" / script_name
    script.parent.mkdir(parents=True, exist_ok=True)
    script.write_text(
        "import subprocess, sys\n"
        "result = subprocess.run(['hermes', 'workflow', 'audit'], capture_output=True, text=True)\n"
        "if result.stdout:\n"
        "    sys.stdout.write(result.stdout)\n"
        "    raise SystemExit(0 if result.returncode in (0, 1) else result.returncode)\n"
        "elif result.returncode != 0:\n"
        "    sys.stderr.write(result.stderr)\n"
        "    raise SystemExit(result.returncode)\n"
    )
    print(audit_cron_manifest(args.schedule, script_name, args.deliver)["install_command"])
    return 0


def register_cli(parser: argparse.ArgumentParser) -> None:
    subs = parser.add_subparsers(dest="workflow_command")
    audit_parser = subs.add_parser("audit", help="Mechanically reconcile expected cron runs")
    home = _home()
    audit_parser.add_argument("--schedules", default=str(home / "workflow-factory/schedules.json"))
    audit_parser.add_argument("--jobs", default=str(home / "cron/jobs.json"))
    audit_parser.add_argument("--executions", default=str(home / "cron/executions.db"))
    audit_parser.add_argument("--events", default=str(home / "workflow-factory/events.jsonl"))
    audit_parser.add_argument("--since", type=_timestamp, default=datetime.now(timezone.utc) - timedelta(days=1))
    audit_parser.add_argument("--now", type=_timestamp, default=datetime.now(timezone.utc))
    audit_parser.set_defaults(func=_audit_command)

    occurrence_parser = subs.add_parser("occurrence", help="Derive a deterministic schedule occurrence ID")
    occurrence_parser.add_argument("--job-id", required=True)
    occurrence_parser.add_argument("--at", type=_timestamp, required=True)
    occurrence_parser.set_defaults(func=_occurrence_command)

    derive_parser = subs.add_parser("derive-cases", help="Create replay candidates without copying historical answers")
    derive_parser.add_argument("--events", required=True)
    derive_parser.add_argument("--output", required=True)
    derive_parser.add_argument("--limit", type=int, default=25)
    derive_parser.set_defaults(func=_derive_command)

    compare_parser = subs.add_parser("compare", help="Apply paired promotion gates to frozen results")
    compare_parser.add_argument("--cases", required=True)
    compare_parser.add_argument("--policy", required=True)
    compare_parser.add_argument("--samples", type=int, default=2000)
    compare_parser.add_argument("--seed", type=int, default=0)
    compare_parser.set_defaults(func=_compare_command)

    blind_parser = subs.add_parser("blind", help="Randomize A/B outputs and write a separate answer key")
    blind_parser.add_argument("--cases", required=True)
    blind_parser.add_argument("--tasks-output", required=True)
    blind_parser.add_argument("--key-output", required=True)
    blind_parser.add_argument("--seed", type=int, default=0)
    blind_parser.set_defaults(func=_blind_command)

    calibrate_parser = subs.add_parser("calibrate", help="Measure judge agreement against human labels")
    calibrate_parser.add_argument("--labels", required=True)
    calibrate_parser.add_argument("--samples", type=int, default=2000)
    calibrate_parser.add_argument("--seed", type=int, default=0)
    calibrate_parser.set_defaults(func=_calibrate_command)

    install_parser = subs.add_parser("install-auditor", help="Write the no-agent audit wrapper and print its cron command")
    install_parser.add_argument("--schedule", default="*/5 * * * *")
    install_parser.add_argument("--deliver", required=True)
    install_parser.set_defaults(func=_install_auditor_command)


def workflow_command(args: argparse.Namespace) -> int:
    if not hasattr(args, "func"):
        return 2
    return int(args.func(args))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="hermes workflow")
    register_cli(parser)
    return workflow_command(parser.parse_args(argv))

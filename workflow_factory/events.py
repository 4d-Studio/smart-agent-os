from __future__ import annotations

import fcntl
import json
import os
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

from .validation import digest


class EventLedger:
    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.touch(exist_ok=True)
        self.lock_path = self.path.with_suffix(self.path.suffix + ".lock")

    @contextmanager
    def _lock(self):
        with self.lock_path.open("a") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX)
            yield
            fcntl.flock(handle, fcntl.LOCK_UN)

    def events(self) -> Iterator[dict]:
        previous = None
        seen: set[str] = set()
        with self.path.open() as handle:
            for number, line in enumerate(handle, 1):
                if not line.strip():
                    continue
                event = json.loads(line)
                if event["id"] in seen:
                    raise ValueError(f"duplicate event id on line {number}")
                if event.get("previous_event_hash") != previous:
                    raise ValueError(f"broken event chain on line {number}")
                claimed = event.pop("event_hash")
                actual = digest(event)
                event["event_hash"] = claimed
                if claimed != actual:
                    raise ValueError(f"invalid event hash on line {number}")
                seen.add(event["id"])
                previous = claimed
                yield event

    def append(self, run_id: str, kind: str, data: dict, *, event_id: str | None = None) -> dict:
        with self._lock():
            existing = list(self.events())
            event_id = event_id or str(uuid.uuid4())
            if any(event["id"] == event_id for event in existing):
                raise ValueError("duplicate event id")
            event = {
                "specversion": "1.0",
                "id": event_id,
                "source": "workflow-factory",
                "type": f"workflow.{kind}",
                "time": datetime.now(timezone.utc).isoformat(),
                "run_id": run_id,
                "data": data,
                "previous_event_hash": existing[-1]["event_hash"] if existing else None,
            }
            event["event_hash"] = digest(event)
            with self.path.open("a") as handle:
                handle.write(json.dumps(event, sort_keys=True, separators=(",", ":")) + "\n")
                handle.flush()
                os.fsync(handle.fileno())
            return event

    def project(self, run_id: str) -> dict:
        selected = [event for event in self.events() if event["run_id"] == run_id]
        if not selected:
            raise KeyError(run_id)
        latest = selected[-1]
        state = latest["type"].removeprefix("workflow.")
        return {"run_id": run_id, "state": state, "events": len(selected), "latest": latest}

    def repair(self) -> Path | None:
        raw = self.path.read_bytes()
        lines = raw.splitlines(keepends=True)
        valid = bytearray()
        for index, line in enumerate(lines):
            try:
                json.loads(line)
                valid.extend(line)
            except (json.JSONDecodeError, UnicodeDecodeError):
                if index != len(lines) - 1:
                    raise ValueError("corruption is not confined to the tail")
                quarantine = self.path.with_name(f"{self.path.name}.quarantine-{uuid.uuid4().hex}")
                quarantine.write_bytes(line)
                self.path.write_bytes(valid)
                return quarantine
        return None

from __future__ import annotations

import copy
import json
import os
import tempfile
from pathlib import Path
from typing import Any

from .validation import approval_payload, digest


class DraftStore:
    def __init__(self, root: Path) -> None:
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)

    def _path(self, draft_id: str) -> Path:
        if not draft_id or not draft_id.replace("-", "").isalnum():
            raise ValueError("invalid draft id")
        return self.root / f"{draft_id}.json"

    def save(self, draft_id: str, source: dict[str, Any]) -> dict[str, Any]:
        value = copy.deepcopy(source)
        value.pop("approval_digest", None)
        self.write(self._path(draft_id), value)
        return value

    def write(self, path: Path, value: dict[str, Any]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(dir=self.root, prefix=".draft-")
        try:
            with os.fdopen(fd, "w") as handle:
                json.dump(value, handle, sort_keys=True, indent=2)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def load(self, draft_id: str) -> dict[str, Any]:
        return json.loads(self._path(draft_id).read_text())

    def approve(self, draft_id: str) -> dict[str, Any]:
        value = self.load(draft_id)
        value["approval_digest"] = digest(approval_payload(value))
        return value

    def reject(self, draft_id: str) -> None:
        self._path(draft_id).unlink()

from __future__ import annotations

import hashlib

from .validation import SIDE_EFFECT_CLASSES



def effect_key(workflow_digest: str, occurrence_id: str, effect_id: str) -> str:
    value = "\0".join((workflow_digest, occurrence_id, effect_id)).encode()
    return "wf_" + hashlib.sha256(value).hexdigest()


def route_failure(effect_class: str, *, attempt: int, cap: int, outcome_known: bool) -> str:
    if effect_class not in SIDE_EFFECT_CLASSES:
        raise ValueError("unknown side-effect class")
    if not outcome_known and effect_class != "read_only":
        return "outcome_unknown"
    if effect_class == "non_retryable" or attempt >= cap:
        return "escalate"
    return "retry"

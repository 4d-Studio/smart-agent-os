from __future__ import annotations

from .validation import SIDE_EFFECT_CLASSES


def route_failure(effect_class: str, *, attempt: int, cap: int, outcome_known: bool) -> str:
    if effect_class not in SIDE_EFFECT_CLASSES:
        raise ValueError("unknown side-effect class")
    if not outcome_known and effect_class != "read_only":
        return "outcome_unknown"
    if effect_class == "non_retryable" or attempt >= cap:
        return "escalate"
    return "retry"

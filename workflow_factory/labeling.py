from __future__ import annotations

import random
from collections import Counter


def blind_tasks(cases: list[dict], *, seed: int = 0) -> list[dict]:
    rng = random.Random(seed)
    tasks = []
    for case in cases:
        values = [case["baseline"], case["candidate"]]
        rng.shuffle(values)
        tasks.append({"case_id": case["case_id"], "variants": {"A": values[0], "B": values[1]}})
    return tasks


def agreement(left: list[str], right: list[str]) -> dict:
    if len(left) != len(right) or not left:
        raise ValueError("paired non-empty labels are required")
    observed = sum(a == b for a, b in zip(left, right)) / len(left)
    left_counts, right_counts = Counter(left), Counter(right)
    labels = set(left_counts) | set(right_counts)
    expected = sum((left_counts[label] / len(left)) * (right_counts[label] / len(right)) for label in labels)
    kappa = 1.0 if expected == 1.0 else (observed - expected) / (1 - expected)
    return {"observed": observed, "expected": expected, "kappa": kappa, "count": len(left)}

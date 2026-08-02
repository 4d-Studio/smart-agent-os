from __future__ import annotations

import random
from collections import Counter

_REQUIRED_RECORD_FIELDS = {
    "case_id", "case_version", "human", "judge", "split", "confidence", "rationale", "rater", "timestamp", "adjudication_state"
}
_SPLITS = {"development", "calibration", "holdout"}


def blind_packet(cases: list[dict], *, seed: int = 0) -> tuple[list[dict], dict[str, dict[str, str]]]:
    rng = random.Random(seed)
    tasks: list[dict] = []
    answer_key: dict[str, dict[str, str]] = {}
    for case in cases:
        order = ["baseline", "candidate"]
        rng.shuffle(order)
        tasks.append({"case_id": case["case_id"], "variants": {"A": case[order[0]], "B": case[order[1]]}})
        answer_key[case["case_id"]] = {"A": order[0], "B": order[1]}
    return tasks, answer_key


def blind_tasks(cases: list[dict], *, seed: int = 0) -> list[dict]:
    return blind_packet(cases, seed=seed)[0]


def agreement(left: list[str], right: list[str]) -> dict:
    if len(left) != len(right) or not left:
        raise ValueError("paired non-empty labels are required")
    observed = sum(a == b for a, b in zip(left, right)) / len(left)
    left_counts, right_counts = Counter(left), Counter(right)
    labels = set(left_counts) | set(right_counts)
    expected = sum((left_counts[label] / len(left)) * (right_counts[label] / len(right)) for label in labels)
    kappa = 1.0 if expected == 1.0 else (observed - expected) / (1 - expected)
    return {"observed": observed, "expected": expected, "kappa": kappa, "count": len(left)}


def calibration_report(records: list[dict], *, samples: int = 2000, seed: int = 0) -> dict:
    if not records or samples < 1:
        raise ValueError("records and bootstrap samples are required")
    for record in records:
        if set(record) != _REQUIRED_RECORD_FIELDS:
            raise ValueError("label record fields do not match the contract")
        if record["human"] not in {"pass", "fail"} or record["judge"] not in {"pass", "fail"}:
            raise ValueError("labels must be pass or fail")
        if record["split"] not in _SPLITS:
            raise ValueError("invalid evaluation split")
    human = [record["human"] for record in records]
    judge = [record["judge"] for record in records]
    tp = sum(a == "pass" and b == "pass" for a, b in zip(human, judge))
    fp = sum(a == "fail" and b == "pass" for a, b in zip(human, judge))
    tn = sum(a == "fail" and b == "fail" for a, b in zip(human, judge))
    fn = sum(a == "pass" and b == "fail" for a, b in zip(human, judge))
    rng = random.Random(seed)
    kappas = []
    for _ in range(samples):
        indices = [rng.randrange(len(records)) for _ in records]
        kappas.append(agreement([human[i] for i in indices], [judge[i] for i in indices])["kappa"])
    kappas.sort()
    base = agreement(human, judge)
    return {
        **base,
        "confusion": {"true_approval": tp, "false_approval": fp, "true_rejection": tn, "false_rejection": fn},
        "positive_agreement": (2 * tp / (2 * tp + fp + fn)) if (2 * tp + fp + fn) else 1.0,
        "negative_agreement": (2 * tn / (2 * tn + fp + fn)) if (2 * tn + fp + fn) else 1.0,
        "prevalence": sum(label == "pass" for label in human) / len(human),
        "kappa_ci95": [kappas[int(0.025 * (samples - 1))], kappas[int(0.975 * (samples - 1))]],
        "splits": dict(sorted(Counter(record["split"] for record in records).items())),
        "bootstrap_samples": samples,
        "seed": seed,
    }

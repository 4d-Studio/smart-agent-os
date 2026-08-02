from __future__ import annotations

from .statistics import mcnemar_exact, paired_bootstrap


def compare(cases: list[dict], policy: dict, *, samples: int = 2000, seed: int = 0) -> dict:
    baseline = [case["baseline"] for case in cases]
    candidate = [case["candidate"] for case in cases]
    uncertainty = paired_bootstrap(baseline, candidate, samples=samples, seed=seed)
    sensitivity = mcnemar_exact(baseline, candidate)
    protected = [case["id"] for case in cases if case.get("protected") and case["baseline"] > case["candidate"]]
    reasons: list[str] = []
    if len(protected) > policy["max_protected_regressions"]:
        reasons.append("protected_regression")
    if uncertainty["delta"] < policy["minimum_delta"]:
        reasons.append("delta_below_minimum")
    if uncertainty["ci95"][0] < policy["minimum_ci_lower"]:
        reasons.append("confidence_below_minimum")
    return {
        "promote": not reasons,
        "reasons": reasons,
        "protected_regressions": protected,
        "uncertainty": uncertainty,
        "sensitivity": sensitivity,
    }

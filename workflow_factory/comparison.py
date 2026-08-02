from __future__ import annotations

import re

from .statistics import matched_sensitivity, paired_bootstrap

_DIGEST = re.compile(r"^[0-9a-f]{64}$")
_REQUIRED_POLICY = {
    "baseline_digest", "candidate_digest", "changed_variables", "minimum_delta", "minimum_ci_lower",
    "max_protected_regressions", "deterministic_checks_pass", "verifier_fixtures_pass", "judge_calibration_pass",
}


def compare(cases: list[dict], policy: dict, *, samples: int = 2000, seed: int = 0) -> dict:
    if set(policy) != _REQUIRED_POLICY:
        raise ValueError("promotion policy fields do not match the contract")
    if not _DIGEST.fullmatch(policy["baseline_digest"]) or not _DIGEST.fullmatch(policy["candidate_digest"]):
        raise ValueError("promotion requires exact baseline and candidate digests")
    if not isinstance(policy["changed_variables"], list) or len(policy["changed_variables"]) != 1:
        raise ValueError("exactly one changed variable must be pre-registered")
    excluded = [case["id"] for case in cases if case.get("infra_error")]
    evaluated = [case for case in cases if not case.get("infra_error")]
    if not evaluated:
        raise ValueError("no evaluable paired cases")
    baseline = [case["baseline"] for case in evaluated]
    candidate = [case["candidate"] for case in evaluated]
    uncertainty = paired_bootstrap(baseline, candidate, samples=samples, seed=seed)
    sensitivity = matched_sensitivity(baseline, candidate)
    protected = [case["id"] for case in evaluated if case.get("protected") and case["baseline"] > case["candidate"]]
    reasons: list[str] = []
    if not policy["deterministic_checks_pass"]:
        reasons.append("deterministic_checks_failed")
    if not policy["verifier_fixtures_pass"]:
        reasons.append("verifier_fixtures_failed")
    if not policy["judge_calibration_pass"]:
        reasons.append("judge_calibration_failed")
    if len(protected) > policy["max_protected_regressions"]:
        reasons.append("protected_regression")
    if uncertainty["delta"] < policy["minimum_delta"]:
        reasons.append("delta_below_minimum")
    if uncertainty["ci95"][0] < policy["minimum_ci_lower"]:
        reasons.append("confidence_below_minimum")
    return {
        "promote": not reasons,
        "candidate_digest": policy["candidate_digest"],
        "baseline_digest": policy["baseline_digest"],
        "reasons": reasons,
        "protected_regressions": protected,
        "excluded_infra_errors": excluded,
        "evaluated_cases": len(evaluated),
        "uncertainty": uncertainty,
        "sensitivity": sensitivity,
    }

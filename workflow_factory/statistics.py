from __future__ import annotations

import math
import random


def paired_bootstrap(baseline: list[int], candidate: list[int], *, samples: int = 2000, seed: int = 0) -> dict:
    if len(baseline) != len(candidate) or not baseline or samples < 1:
        raise ValueError("paired non-empty inputs and positive samples are required")
    diffs = [float(new) - float(old) for old, new in zip(baseline, candidate)]
    rng = random.Random(seed)
    estimates = sorted(sum(diffs[rng.randrange(len(diffs))] for _ in diffs) / len(diffs) for _ in range(samples))
    return {
        "delta": sum(diffs) / len(diffs),
        "ci95": [estimates[int(0.025 * (samples - 1))], estimates[int(0.975 * (samples - 1))]],
        "samples": samples,
        "seed": seed,
    }


def _discordance(baseline: list[int], candidate: list[int]) -> tuple[int, int]:
    if len(baseline) != len(candidate) or not baseline:
        raise ValueError("paired non-empty inputs are required")
    return (
        sum(old == 0 and new == 1 for old, new in zip(baseline, candidate)),
        sum(old == 1 and new == 0 for old, new in zip(baseline, candidate)),
    )


def mcnemar_exact(baseline: list[int], candidate: list[int]) -> dict:
    improvements, regressions = _discordance(baseline, candidate)
    discordant = improvements + regressions
    if not discordant:
        p_value = 1.0
    else:
        tail = sum(math.comb(discordant, k) for k in range(min(improvements, regressions) + 1)) / (2**discordant)
        p_value = min(1.0, 2 * tail)
    return {"improvements": improvements, "regressions": regressions, "discordant": discordant, "p_value": p_value}


def matched_sensitivity(baseline: list[int], candidate: list[int]) -> dict:
    improvements, regressions = _discordance(baseline, candidate)
    discordant = improvements + regressions
    if discordant < 25:
        exact = mcnemar_exact(baseline, candidate)
        observed_probability = math.comb(discordant, min(improvements, regressions)) / (2**discordant) if discordant else 1.0
        p_value = max(0.0, exact["p_value"] - observed_probability)
        method = "mid_p_exact"
    else:
        statistic = ((abs(improvements - regressions) - 1) ** 2) / discordant if discordant else 0.0
        p_value = math.erfc(math.sqrt(statistic / 2))
        method = "continuity_corrected_chi_square"
    return {"method": method, "improvements": improvements, "regressions": regressions, "discordant": discordant, "p_value": p_value}

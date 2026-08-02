from __future__ import annotations

import math
import random


def paired_bootstrap(baseline: list[int], candidate: list[int], *, samples: int = 2000, seed: int = 0) -> dict:
    if len(baseline) != len(candidate) or not baseline:
        raise ValueError("paired non-empty inputs are required")
    diffs = [float(new) - float(old) for old, new in zip(baseline, candidate)]
    rng = random.Random(seed)
    estimates = sorted(sum(diffs[rng.randrange(len(diffs))] for _ in diffs) / len(diffs) for _ in range(samples))
    return {
        "delta": sum(diffs) / len(diffs),
        "ci95": [estimates[int(0.025 * (samples - 1))], estimates[int(0.975 * (samples - 1))]],
        "samples": samples,
        "seed": seed,
    }


def mcnemar_exact(baseline: list[int], candidate: list[int]) -> dict:
    if len(baseline) != len(candidate):
        raise ValueError("paired inputs are required")
    improvements = sum(old == 0 and new == 1 for old, new in zip(baseline, candidate))
    regressions = sum(old == 1 and new == 0 for old, new in zip(baseline, candidate))
    discordant = improvements + regressions
    if not discordant:
        p_value = 1.0
    else:
        tail = sum(math.comb(discordant, k) for k in range(min(improvements, regressions) + 1)) / (2**discordant)
        p_value = min(1.0, 2 * tail)
    return {"improvements": improvements, "regressions": regressions, "discordant": discordant, "p_value": p_value}

from __future__ import annotations

from typing import Callable


def replay(cases: list[dict], executor: Callable[[dict], dict]) -> list[dict]:
    results = []
    for case in cases:
        try:
            actual = executor(case["input"])
            results.append({"case_id": case["id"], "passed": actual == case["expected"], "actual": actual})
        except Exception as exc:
            results.append({"case_id": case["id"], "passed": False, "error": str(exc)})
    return results

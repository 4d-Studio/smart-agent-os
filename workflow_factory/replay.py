from __future__ import annotations

from typing import Callable


def replay(
    cases: list[dict],
    executor: Callable[[dict], dict],
    verifier: Callable[[dict, dict], dict],
) -> list[dict]:
    results = []
    for case in cases:
        try:
            if case.get("approval") != {"harness": True, "environment": True, "task": True}:
                raise ValueError("replay case lacks human approval")
            actual = executor(case["input"])
            verdict = verifier(case, actual)
            if not isinstance(verdict, dict) or not isinstance(verdict.get("passed"), bool):
                raise ValueError("verifier must return a structured boolean verdict")
            results.append({"case_id": case["id"], "passed": verdict["passed"], "actual": actual, "verifier": verdict})
        except Exception as exc:
            results.append({"case_id": case["id"], "passed": False, "error": str(exc)})
    return results

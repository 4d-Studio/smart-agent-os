from __future__ import annotations

from typing import Any, Callable


class JudgeError(ValueError):
    pass


VERDICT_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["criteria", "verdict"],
    "properties": {
        "criteria": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["id", "evidence_quotes", "counter_case", "assessment", "verdict", "steering"],
                "properties": {
                    "id": {"type": "string"},
                    "evidence_quotes": {"type": "array", "items": {"type": "string"}},
                    "counter_case": {"type": "string"},
                    "assessment": {"type": "string"},
                    "verdict": {"enum": ["pass", "fail"]},
                    "steering": {"type": "string"},
                },
            },
        },
        "verdict": {"enum": ["pass", "fail"]},
    },
}


def evaluate(
    artifact: str,
    criteria: list[dict],
    llm: Callable[..., dict[str, Any]],
    generator_family: str,
    judge_family: str,
    judge_provider: str,
    judge_model: str,
) -> dict[str, Any]:
    if generator_family == judge_family:
        raise JudgeError("judge must use a different family than the generator")
    if not criteria:
        raise JudgeError("judge requires at least one approved criterion")
    expected = [criterion["id"] for criterion in criteria]
    response = llm(
        prompt=(
            "Judge each criterion independently. Quote exact artifact text, argue the strongest counter-case, "
            "then return one pass/fail per criterion. Do not infer missing evidence.\n\n"
            f"Criteria: {criteria!r}\n\nArtifact:\n{artifact}"
        ),
        response_format=VERDICT_SCHEMA,
        provider=judge_provider,
        model=judge_model,
    )
    if response.get("provider") != judge_provider or response.get("model") != judge_model:
        raise JudgeError("actual judge provider/model differs from the approved profile")
    parsed = response.get("parsed")
    if not isinstance(parsed, dict) or not isinstance(parsed.get("criteria"), list):
        raise JudgeError("judge returned no structured verdict")
    actual = [item.get("id") for item in parsed["criteria"] if isinstance(item, dict)]
    if actual != expected:
        raise JudgeError("judge criterion ids do not match the approved rubric")
    for item in parsed["criteria"]:
        quotes = item.get("evidence_quotes")
        if not isinstance(quotes, list) or not quotes or any(not isinstance(quote, str) or len(quote.strip()) < 3 or quote not in artifact for quote in quotes):
            raise JudgeError("judge evidence quote is absent from the artifact")
        if item.get("verdict") not in {"pass", "fail"}:
            raise JudgeError("judge criterion verdict is invalid")
    overall = "pass" if all(item["verdict"] == "pass" for item in parsed["criteria"]) else "fail"
    if parsed.get("verdict") != overall:
        raise JudgeError("overall verdict contradicts criterion verdicts")
    return {
        **parsed,
        "actual_model": f"{response.get('provider')}/{response.get('model')}",
        "usage": response.get("usage", {}),
    }

from __future__ import annotations

import json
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
                    "verdict": {"enum": ["pass", "fail", "abstain"]},
                    "steering": {"type": "string"},
                },
            },
        },
        "verdict": {"enum": ["pass", "fail", "abstain"]},
    },
}


def balanced_pairwise(baseline: Any, candidate: Any, judge: Callable[[dict[str, Any]], str]) -> dict[str, Any]:
    orders = [
        ({"A": baseline, "B": candidate}, {"A": "baseline", "B": "candidate"}),
        ({"A": candidate, "B": baseline}, {"A": "candidate", "B": "baseline"}),
    ]
    choices = []
    evidence = []
    for variants, key in orders:
        selected = judge(variants)
        if selected not in {"A", "B", "abstain"}:
            raise JudgeError("pairwise judge returned an invalid choice")
        resolved = "abstain" if selected == "abstain" else key[selected]
        choices.append(resolved)
        evidence.append({"variants": variants, "selected": selected})
    verdict = choices[0] if choices[0] == choices[1] else "abstain"
    return {"verdict": verdict, "orders": evidence}


def _text_values(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [text for item in value.values() for text in _text_values(item)]
    if isinstance(value, list):
        return [text for item in value for text in _text_values(item)]
    return []


def evaluate(
    artifact: Any,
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
            "then return pass, fail, or abstain per criterion. Do not infer missing evidence.\n\n"
            f"Criteria: {json.dumps(criteria, sort_keys=True)}\n\nArtifact:\n{json.dumps(artifact, sort_keys=True, ensure_ascii=False)}"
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
    raw_text = _text_values(artifact)
    for item in parsed["criteria"]:
        quotes = item.get("evidence_quotes")
        if not isinstance(quotes, list) or not quotes or any(
            not isinstance(quote, str) or len(quote.strip()) < 3 or not any(quote in text for text in raw_text)
            for quote in quotes
        ):
            raise JudgeError("judge evidence quote is absent from the artifact")
        if item.get("verdict") not in {"pass", "fail", "abstain"}:
            raise JudgeError("judge criterion verdict is invalid")
    item_verdicts = {item["verdict"] for item in parsed["criteria"]}
    overall = "fail" if "fail" in item_verdicts else "abstain" if "abstain" in item_verdicts else "pass"
    if parsed.get("verdict") != overall:
        raise JudgeError("overall verdict contradicts criterion verdicts")
    return {
        **parsed,
        "actual_model": f"{response.get('provider')}/{response.get('model')}",
        "usage": response.get("usage", {}),
    }

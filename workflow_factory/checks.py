from __future__ import annotations

from pathlib import Path

from .models import Failure


def check_report(report: dict, required_sections: list[str], project_root: Path) -> list[Failure]:
    failures = [
        Failure("missing_section", f"missing report section: {section}")
        for section in required_sections
        if section not in report or report[section] in (None, "", [], {})
    ]
    evidence = report.get("evidence", [])
    if isinstance(evidence, list):
        for item in evidence:
            if not isinstance(item, dict):
                failures.append(Failure("invalid_evidence", "evidence entries must be objects"))
                continue
            quote = item.get("quote")
            source_text = item.get("source_text")
            if not isinstance(quote, str) or len(quote.strip()) < 3 or not isinstance(source_text, str):
                failures.append(Failure("invalid_evidence", "evidence requires a quote and source_text strings"))
            elif quote not in source_text:
                failures.append(Failure("quote_missing", "evidence quote is absent from source_text"))
    artifacts = report.get("artifacts", [])
    root = project_root.resolve()
    for raw in artifacts if isinstance(artifacts, list) else []:
        path = (root / raw).resolve()
        if not path.is_relative_to(root):
            failures.append(Failure("artifact_escape", f"artifact escapes project root: {raw}"))
        elif not path.is_file() or not path.stat().st_size:
            failures.append(Failure("artifact_missing", f"artifact is missing or empty: {raw}"))
    return failures

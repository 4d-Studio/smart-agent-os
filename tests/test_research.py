from pathlib import Path


def test_research_map_covers_every_production_module() -> None:
    root = Path(__file__).parents[1]
    research = (root / "docs/research-map.md").read_text()
    decisions = "\n".join(path.read_text() for path in (root / "docs/decisions").glob("*.md"))
    modules = {
        path.stem
        for path in (root / "workflow_factory").glob("*.py")
        if path.stem != "__init__"
    }
    missing = sorted(name for name in modules if f"`{name}.py`" not in research + decisions)
    assert not missing, f"unmapped modules: {missing}"
    for path in (root / "docs/decisions").glob("*.md"):
        text = path.read_text()
        for heading in ("Question", "Evidence", "Recommendation", "Rejected", "Unknowns", "Falsification"):
            assert f"## {heading}" in text, f"{path.name} missing {heading}"

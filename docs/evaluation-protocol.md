# Evaluation protocol

1. Freeze workflow source, compiler lock, environment contract, fixtures, negative controls, and promotion policy before replay.
2. Run deterministic schema/artifact/evidence checks before semantic judging.
3. Calibrate semantic criteria against human-labeled gold cases. Use a judge from a different model family; use an independent auditor where configured.
4. Convert sanitized production successes into replay cases with `traces.derive_cases`. Humans review them before freezing.
5. Compare baseline and candidate per case. Report paired bootstrap delta/CI and exact McNemar discordance sensitivity.
6. Promote only if every pre-registered criterion passes and no protected case regresses. Disagreement escalates; it does not average itself away.

The compiler may propose rubrics, but only `/workflow-approve` freezes them.

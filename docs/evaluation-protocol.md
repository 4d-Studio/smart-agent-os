# Evaluation protocol

1. Freeze workflow source, compiler lock, environment contract, verifier fixtures, negative controls, splits, and promotion policy before replay.
2. Production traces produce sanitized **candidate conditions**, never gold answers. Analyze at most 25 complete traces per batch.
3. A human must approve the replay harness, environment, and task before execution. Hidden truth and verifier logic remain unavailable to the executor.
4. Replay through the production-shaped interface. An independent verifier accepts materially equivalent successful approaches; exact historical wording is irrelevant.
5. Calibrate the semantic judge against human labels. Report false approvals, false rejections, observed/positive/negative agreement, prevalence, Cohen’s kappa, and its bootstrap interval.
6. Compare baseline and candidate on identical frozen cases. Exclude and report infrastructure errors, use paired bootstrap uncertainty, and select the matched-pairs sensitivity method from the discordant-pair regime.
7. Promotion requires deterministic checks, verifier fixtures, judge calibration, the pre-registered effect threshold, no prohibited regression, one changed variable, and an exact candidate digest.

`hermes workflow derive-cases`, `blind`, `calibrate`, and `compare` expose these operations. Human disagreement and model abstention escalate; they are never averaged away.

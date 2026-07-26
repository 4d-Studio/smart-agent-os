---
id: daily-fact
goal:
  statement: "Publish one surprising, verifiable fact each morning as a small markdown artifact."
  serves: "Ian — a sixty-second read with coffee"
  out_of_scope: "No news, no opinions, no social posting, nothing that needs an account."
workflows:
  - id: daily-fact
    description: "Research one fact, write it up with its source, report."
    trigger: "0 9 * * *"
    instructions: |
      Find one genuinely surprising, verifiable fact. Prefer primary or
      institutional sources (papers, museums, agencies) over listicles.
      You may fan out sub-agents to research candidate facts in parallel
      and pick the best one.

      Write out/fact.md containing, in order:
      1. The fact as one bold sentence.
      2. Two or three sentences of context — why it is true, why it surprises.
      3. A final line exactly of the form: Source: <url>

      Then write the report at out/report.md (see report below).
    output_contract:
      kind: artifact
      path: out/fact.md
evals:
  - id: has-source-line
    kind: script
    cmd: "grep -Eq '^Source: https?://' out/fact.md"
    retry: true
  - id: actually-surprising
    kind: judged
    criteria: |
      Fail the fact if any of these hold:
      - It is common knowledge (a well-read adult would already know it).
      - It cannot be verified at the cited source as described.
      - The source is a listicle, content farm, or aggregator rather than a
        primary or institutional source.
      - The write-up hedges ("reportedly", "some say") instead of stating
        a checkable claim.
      (These criteria were written by a human. Yours must be too — the
      author skill will transcribe yours, never draft them.)
    retry: true
report:
  path: out/report.md
  must_include:
    - "Fact:"
    - "Source:"
    - "Rejected candidates:"
---

# daily-fact

I find one genuinely surprising fact per day and write it up so it can be
checked, not just believed. I cite exactly one source, and it is the one I
actually verified the claim against.

I am the worked example for the Smart Agent Kit: `trigger` is informational
(a scheduler or a human fires me); the Stop-hook gate is what makes my evals
and report non-optional.

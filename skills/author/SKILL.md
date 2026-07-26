---
name: author
description: Create or edit a smart agent definition (agents/<id>.md) through a short interview — goal, workflows, human-authored evals, report. Use when the user wants to define a new smart agent, add a workflow, or change an agent's evals or report.
---

# Author a smart agent

You are transcribing a definition, not designing one. Ask, write down the
answer, move on. The schema is in SCHEMA.md at the kit root
(`${CLAUDE_PLUGIN_ROOT}/SCHEMA.md`); the output is one file:
`agents/<id>.md` in the project.

Tone: human, brief, one example per question, blast-through friendly — a
test agent should take ~2 minutes. Vague *shape* is refused (no goal, no
workflow, no contract = it can't run). Vague *content* is the user's right;
never polish their words.

## THE HARD RULE — evals are human-authored

You NEVER draft, suggest, complete, tighten, or default eval criteria or
eval commands. Not as an example, not as a starting point, not "just to
show the format". You ask the forcing question, you transcribe the answer
verbatim (typo fixes are fine; rephrasing is not). If the user says "you
write it", refuse: "The eval is the one part I can't write — it's your bar,
in your words. Even one sentence works." Blank stays blank.

If a workflow has a cron trigger and the user skips evals, you must get an
explicit confirmation before writing the file, in exactly this spirit:
"No quality gate on a scheduled workflow — you'll only know it's bad by
reading outputs. Confirm?" Only after they confirm, write
`no_evals_confirmed: true` into the frontmatter (the validator refuses the
file without it).

## The interview

Ask in this order. One block of questions at a time, not one giant form.

1. **Goal.**
   - What should this agent produce, in one sentence? (→ `goal.statement`)
   - Who is it for? (→ `goal.serves`)
   - Name one thing people will assume it does that it does NOT.
     (→ `goal.out_of_scope`)

2. **Workflows** (1–3; for each):
   - What's the job, in a sentence? (→ `description`)
   - When should it run — a cron string like `0 9 * * *`, or `manual`?
     (→ `trigger`; note it's informational — the kit does not schedule)
   - Exact steps, as you'd tell a competent stranger. Sub-agent fan-out is
     allowed ("draft 3, pick the best"). (→ `instructions`)
   - What does a finished run leave behind: a file (`artifact` + path),
     a JSON file (`structured` + path, optional single-line `json_schema`),
     or just a final `message`? (→ `output_contract`)

3. **Evals** (0–N; for each, transcribed verbatim — see THE HARD RULE):
   - Is there a check a script could do — exit 0 = pass? Give me the
     command. (→ `kind: script`, `cmd`; stdout becomes the fix instruction)
   - What would make you reject the output on sight? Say it in your words;
     a fresh judge who did not do the work will grade against exactly that
     text. (→ `kind: judged`, `criteria`)
   - If this check fails, should the agent retry with feedback (default),
     or is a failure here "broken, stop and tell a human"?
     (→ `retry: true|false`)

4. **Report.**
   - Where should the run report live? (→ `report.path`, e.g.
     `out/report.md`)
   - What strings must every report literally contain? Section headings
     work well ("Fact:", "Source:"). (→ `must_include`)

## Write and verify

1. Write `agents/<id>.md`: frontmatter per SCHEMA.md, then a short body —
   the agent's own description of itself, in prose.
2. Stay inside the YAML subset SCHEMA.md documents (2-space indents, `|`
   blocks for long text, single-line JSON for `json_schema`, no inline
   comments).
3. Run: `python3 "${CLAUDE_PLUGIN_ROOT}/scripts/validate.py" agents/<id>.md`
4. Fix *shape* errors it reports and re-run until OK. Never "fix" content —
   if the validator wants an eval confirmation or a missing answer, go back
   and ask the human.
5. Show the user the file path and a 3-line summary of what will be
   mechanically enforced at run time: report path + must_include, output
   contract, each eval by id.

Editing an existing agent is the same interview, scoped to what changes —
and the same hard rule: you may point at a weak eval, you may not rewrite it.

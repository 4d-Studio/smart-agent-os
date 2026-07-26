# Using the schema on Paperclip (watchdog tier)

Paperclip (paperclipai/paperclip) already ships most of the old OS's
runtime: agents, cron/webhook **routines**, budgets, transcripts, and —
the part that matters here — **task watchdogs**: a verifier agent that
treats every "done" as a claim, checks evidence, and reopens the task.
That is server-enforced review-after-the-fact, a different mechanism from
Claude Code's block-at-stop, and stronger than Hermes's ask-nicely.

## The mapping

| Schema field | Paperclip construct |
|---|---|
| `agents/<id>.md` (goal + body) | agent record (role, capabilities) + a company skill carrying the full definition file |
| `workflows[].instructions` | issue/task description template |
| `workflows[].trigger` | a **routine** (cron or signed webhook) that files the task |
| `workflows[].output_contract` | mandated task artifacts |
| `evals[]` | the **watchdog agent's** rubric: give the QA watchdog the definition file and have it run `cmd` checks and grade `criteria` before accepting "done"; failure = reopen with the steering as a comment (that IS the steered retry) |
| `report` | closing comment + artifact at `report.path`, checked by the watchdog against `must_include` |

## Standing it up

1. `npx paperclipai onboard`, workers on the Claude Code adapter.
2. Add the kit as a company skill: the schema doc, `validate.py`, and the
   `agents/` definitions (they're plain markdown — Paperclip agents read
   them fine).
3. One routine per cron-triggered workflow.
4. One QA watchdog agent whose instructions are: "For any task tied to a
   smart-agent definition, run its script evals, grade its judged criteria
   against the artifacts, and reopen with specific steering on any
   failure. You never author or amend criteria — they are human-written."
   The eval-authorship rule survives the platform hop; keep it in the
   watchdog's own instructions.

## Honest deltas

- Enforcement is **post-hoc** (reopen) rather than **pre-completion**
  (block); a bad artifact exists for a while before the watchdog catches
  it.
- The watchdog is itself an LLM following instructions — closer to "hard"
  than Hermes because the server drives the reopen loop, but the grading
  rigor is only as good as the watchdog prompt.
- Nothing here needs the kit's hooks or gate scripts; only the schema,
  the validator, and the definitions travel.

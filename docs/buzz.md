# Using the schema on Buzz (shared-room tier)

Buzz (block/buzz, Apache-2.0, Jack Dorsey/Block, launched 2026-07-21) is a
Nostr-native chat workspace where humans AND agents are first-class
participants — each with its own cryptographic keypair, not an API key
tied to a vendor. Channels, threads, DMs, voice, and a Git integration.
No built-in eval/judge layer — it's pure coordination surface, same gap
Paperclip's watchdog fills and the same gap this schema fills everywhere
else.

## The mapping

| Schema field | Buzz construct |
|---|---|
| `agents/<id>.md` (goal + body) | a Buzz agent identity — its own Nostr keypair, invited into the workspace with defined permissions |
| `workflows[].trigger` | a channel/thread event (a message, a mention, a webhook posted into a channel) that starts the run |
| `workflows[].instructions` | the agent's system behavior for that channel/thread — posted once as a pinned message or baked into its config |
| `output_contract` | `message`: the agent's reply in-thread IS the deliverable. `artifact`/`structured`: a file committed via Buzz's Git integration (still early per Block's own post) |
| `evals[]` | a **second agent identity** — a judge — invited into the SAME thread, with read-only permissions (no post/merge/automation rights), that replies with a pass/fail verdict against the human-written criteria |
| `report` | the worker's own reply in-thread, checked by the judge against `must_include` before the judge posts its verdict |

## Why this is the natural next hop

Buzz's own pitch is "agents compare notes, divide work, build on the same
context" — multiple agents in one room. That's an *unrefereed* room by
design; nothing stops two agents agreeing on a wrong answer with nobody
checking. Dropping a judge identity into the thread is the smallest
possible unit of enforcement that fits Buzz's own model: it's just
another agent with fewer permissions, using its portable identity to
review instead of act.

## Standing it up

1. Create two Buzz agent identities per smart-agent definition: the
   worker (full permissions per its role) and a judge (read + post only,
   never write/merge/run automations). Cryptographic separation of
   powers is Buzz's actual primitive — use it for exactly this.
2. The worker's channel instructions: do the work, post the report in
   the thread with the `must_include` headings, then @-mention the judge.
3. The judge's channel instructions: read the thread + any linked
   artifacts/PR, grade strictly against the pasted `criteria` text (never
   author or soften it), reply with `PASS` or `FAIL: <specific fix>`. On
   FAIL, the worker gets @-mentioned back with the steering — same
   steered-retry shape as every other tier.
4. If the workflow reaches into a git repo (Buzz's Git integration),
   `artifact`/`structured` contracts become PRs; the judge's read-only
   identity reviews the diff instead of (or in addition to) the thread
   message.

## Honest deltas

- Enforcement is **social, not mechanical** — the judge posting `FAIL`
  doesn't block anything; a third human or another agent has to actually
  act on it. Weaker than Paperclip's watchdog (which reopens a task
  object) and far weaker than Claude Code's Stop-hook block.
- The permission separation (judge literally cannot post/merge) is the
  one piece of real teeth Buzz gives you for free — worth keeping even
  though the overall loop is advisory.
- Identity portability is Buzz's actual differentiator for THIS schema:
  the same judge keypair could review a thread in Buzz today and a
  Nostr-compatible system tomorrow without re-registering anywhere. No
  other tier in this kit has that property.
- Nothing here needs the kit's hooks, gate scripts, or file-protection —
  only the schema (`SCHEMA.md`), the human-authored `evals[].criteria`
  text, and the two-identity pattern travel.

## The demo shape (cross-platform in one breath)

Same `agents/<id>.md` file, three rooms:
- **Claude Code**: Stop-hook blocks the worker until eval passes (hard).
- **Paperclip**: a watchdog agent reopens the task on failure (post-hoc,
  server-enforced).
- **Buzz**: a second, permission-stripped agent identity posts a verdict
  in the same thread (social, human/agent-enforced).

The eval criteria never move. Only the enforcement muscle around them
gets stronger or weaker depending on which room you're standing in — and
that's the pitch: **the judge is the portable unit, not the platform.**

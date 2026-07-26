# skills/ — the shared skills folder

One folder of skills, shared by every agent in the fleet (SPEC §14). There
are **no per-agent allowlists**: every session gets a pointer to this folder
and agents use what they need. Workflow instructions may direct an agent to a
specific skill by name ("use the writing-review skill").

## Where skills actually live

This repo folder is only the **seed**. The live folder is on the data volume:

```
$SMART_OS_DATA/skills/<skill-name>/SKILL.md      (default /data/skills/)
```

At boot the server copies each skill shipped here into the volume **only if a
folder with that name is absent** — your installed skills and your edits to
seeded skills are never overwritten.

## Format

The official Agent Skills format (the same one Claude Code and community
skills use), so community skills work as-is. A skill is a folder with a
`SKILL.md`:

```markdown
---
name: my-skill
description: One or two sentences saying what the skill does and WHEN to use it.
---

Instructions the agent follows when it uses the skill…
```

- `name` — lowercase, hyphenated, matches the folder name.
- `description` — the trigger. Agents read this to decide when the skill
  applies, so say *when* to use it, not just what it is.
- The folder may carry extra files (references, scripts, templates) that the
  SKILL.md points to via relative paths.

## Installing a skill

Chat with the kernel in #General: "install this skill" plus a URL or pasted
SKILL.md. The kernel writes it into the live folder and it is available
fleet-wide immediately. You can also drop a folder into
`$SMART_OS_DATA/skills/` by hand — same effect.

---
name: skill-author
description: Use when writing a new skill or installing one into the shared skills folder — covers the SKILL.md format, naming, and where the file goes.
---

# Skill author

To create or install a skill in this OS:

1. **Location.** Skills live in one shared folder on the data volume:
   `$SMART_OS_DATA/skills/<skill-name>/SKILL.md`. Every agent can see every
   skill — there are no allowlists.
2. **Format.** A folder whose name is the skill name, containing `SKILL.md`
   with YAML frontmatter:

   ```markdown
   ---
   name: <skill-name>
   description: What it does and WHEN an agent should reach for it.
   ---

   The instructions…
   ```

3. **Write the description as a trigger.** Agents choose skills by reading
   descriptions. "Use when X" beats "A skill for X".
4. **Keep instructions procedural.** Numbered steps, exact commands, exact
   output format. A skill that says "be careful and thorough" is not a skill.
5. **Extra files are fine** — put references or scripts in the same folder
   and link them by relative path from SKILL.md.
6. **Installing from a URL or paste:** write the content verbatim into
   `$SMART_OS_DATA/skills/<name>/SKILL.md` (create the folder). It is
   available to the whole fleet immediately — no restart.

import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  installSkill,
  linkSkillsForClaude,
  mcpConfigPath,
  parseSkillMd,
  seedMcpConfig,
  seedShared,
  seedSkills,
  sharedDir,
  skillsDir,
  skillsPointer,
} from '../src/volume/seed.js';

// SPEC §14 — skills + shared MCP config are seeded to the volume at boot,
// copy-if-absent: user edits and installed skills survive every boot.

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'smart-os-volume-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

// BUGS #57 -- SPEC 4's shared/ reference library must exist on a fresh
// volume (eval inputs read shared/<file>).
describe('seedShared', () => {
  it('creates shared/ with a one-line README explaining what belongs there', async () => {
    expect(await seedShared(dataDir)).toBe(true);
    const readme = await readFile(join(sharedDir(dataDir), 'README.md'), 'utf8');
    expect(readme).toContain('Human-authored reference docs');
    expect(readme).toContain('evals');
  });

  it('is copy-if-absent: a user-edited README survives the next boot', async () => {
    await seedShared(dataDir);
    await writeFile(join(sharedDir(dataDir), 'README.md'), 'mine now');
    expect(await seedShared(dataDir)).toBe(false);
    expect(await readFile(join(sharedDir(dataDir), 'README.md'), 'utf8')).toBe('mine now');
  });
});

describe('seedSkills', () => {
  it('copies the repo starter skills into $SMART_OS_DATA/skills', async () => {
    const seeded = await seedSkills(dataDir);
    expect(seeded).toContain('writing-review');
    expect(seeded).toContain('skill-author');
    const skill = await readFile(join(skillsDir(dataDir), 'writing-review', 'SKILL.md'), 'utf8');
    expect(skill).toContain('name: writing-review');
  });

  it('never overwrites an existing skill (user edits survive boots)', async () => {
    await seedSkills(dataDir);
    const path = join(skillsDir(dataDir), 'writing-review', 'SKILL.md');
    await writeFile(path, 'my edited version');
    const seededAgain = await seedSkills(dataDir);
    expect(seededAgain).not.toContain('writing-review');
    expect(await readFile(path, 'utf8')).toBe('my edited version');
  });

  it('backfills only the missing skills', async () => {
    await seedSkills(dataDir);
    await rm(join(skillsDir(dataDir), 'skill-author'), { recursive: true });
    const seeded = await seedSkills(dataDir);
    expect(seeded).toEqual(['skill-author']);
  });
});

describe('seedMcpConfig', () => {
  it('seeds a valid mcp.json in the Claude --mcp-config shape', async () => {
    expect(await seedMcpConfig(dataDir)).toBe(true);
    const parsed = JSON.parse(await readFile(mcpConfigPath(dataDir), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(Object.keys(parsed.mcpServers)).toEqual(['filesystem', 'browser']);
    for (const server of Object.values(parsed.mcpServers)) {
      expect(server.command).toBe('npx');
      // every package is pinned (reproducible installs)
      expect(server.args.some((a) => /@\d/.test(a))).toBe(true);
    }
  });

  it('never overwrites an existing config', async () => {
    await seedMcpConfig(dataDir);
    await writeFile(mcpConfigPath(dataDir), '{"mcpServers":{}}');
    expect(await seedMcpConfig(dataDir)).toBe(false);
    expect(await readFile(mcpConfigPath(dataDir), 'utf8')).toBe('{"mcpServers":{}}');
  });
});

// SPEC §14 — native skill discovery: the adapter's CLAUDE_CONFIG_DIR is
// $SMART_OS_DATA/claude, and claude/skills → ../skills makes every substrate
// session see the shared folder as its personal skills dir.
describe('linkSkillsForClaude', () => {
  it('creates a relative symlink claude/skills → ../skills, idempotently', async () => {
    await seedSkills(dataDir);
    expect(await linkSkillsForClaude(dataDir)).toBe(true);
    expect(await readlink(join(dataDir, 'claude', 'skills'))).toBe(join('..', 'skills'));
    // the shared skills are readable THROUGH the link
    const viaLink = await readFile(
      join(dataDir, 'claude', 'skills', 'writing-review', 'SKILL.md'),
      'utf8',
    );
    expect(viaLink).toContain('name: writing-review');
    expect(await linkSkillsForClaude(dataDir)).toBe(false); // second boot: no-op
  });

  it('leaves a user-created claude/skills dir alone', async () => {
    await mkdir(join(dataDir, 'claude', 'skills'), { recursive: true });
    await writeFile(join(dataDir, 'claude', 'skills', 'mine.txt'), 'hands off');
    expect(await linkSkillsForClaude(dataDir)).toBe(false);
    expect(await readFile(join(dataDir, 'claude', 'skills', 'mine.txt'), 'utf8')).toBe(
      'hands off',
    );
  });
});

// SPEC §14 — "every session gets a pointer": the prompt section naming the
// shared folder and what is installed.
describe('skillsPointer', () => {
  it('lists installed skills (folders with a SKILL.md) and the folder path', async () => {
    await seedSkills(dataDir);
    await mkdir(join(skillsDir(dataDir), 'not-a-skill')); // no SKILL.md → not listed
    const pointer = await skillsPointer(dataDir);
    expect(pointer).toContain('## Skills');
    expect(pointer).toContain(skillsDir(dataDir));
    expect(pointer).toContain('skill-author, writing-review');
    expect(pointer).not.toContain('not-a-skill');
  });

  it('still points at the folder when nothing is installed yet', async () => {
    const pointer = await skillsPointer(dataDir);
    expect(pointer).toContain(skillsDir(dataDir));
    expect(pointer).toContain('(none yet)');
  });
});

// SPEC §14 — install-by-chat plumbing.
describe('installSkill + parseSkillMd', () => {
  const SKILL = ['---', 'name: my-skill', 'description: When to use it.', '---', '', 'Do the thing.'].join(
    '\n',
  );

  it('writes SKILL.md into a folder named after the frontmatter name', async () => {
    const { name, path } = await installSkill(dataDir, SKILL);
    expect(name).toBe('my-skill');
    expect(path).toBe(join(skillsDir(dataDir), 'my-skill', 'SKILL.md'));
    expect(await readFile(path, 'utf8')).toBe(SKILL);
    // and it now shows up in the pointer
    expect(await skillsPointer(dataDir)).toContain('my-skill');
  });

  it('refuses to clobber an installed skill without overwrite', async () => {
    await installSkill(dataDir, SKILL);
    await expect(installSkill(dataDir, SKILL)).rejects.toThrow(/already exists/);
    await expect(installSkill(dataDir, SKILL, { overwrite: true })).resolves.toMatchObject({
      name: 'my-skill',
    });
  });

  it('rejects missing frontmatter, missing fields, and non-slug names', () => {
    expect(() => parseSkillMd('no frontmatter here')).toThrow(/frontmatter/);
    expect(() => parseSkillMd('---\ndescription: only\n---\nbody')).toThrow(/name/);
    expect(() => parseSkillMd('---\nname: my-skill\n---\nbody')).toThrow(/description/);
    expect(() => parseSkillMd('---\nname: My Skill\ndescription: x\n---\nbody')).toThrow(
      /lowercase/,
    );
  });
});

import { constants } from 'node:fs';
import { access, cp, lstat, mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// SPEC §14 — the repo ships starter skills (skills/) and a shared MCP config
// (config/mcp.json); the LIVE copies are on the volume. Both are seeded at
// boot copy-if-absent: a user's installed skills and edited config are never
// overwritten. Sources resolve relative to this module, so the same code
// works from src/ (dev) and dist/ (image — Dockerfile ships both folders).

const REPO_SKILLS_DIR = fileURLToPath(new URL('../../skills', import.meta.url));
const REPO_MCP_CONFIG = fileURLToPath(new URL('../../config/mcp.json', import.meta.url));

export function skillsDir(dataDir: string): string {
  return join(dataDir, 'skills');
}

export function mcpConfigPath(dataDir: string): string {
  return join(dataDir, 'mcp.json');
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

// Copy each entry of the repo skills folder (skill folders + the README)
// into $SMART_OS_DATA/skills/ unless an entry with that name already exists.
// Returns the names it seeded.
export async function seedSkills(
  dataDir: string,
  sourceDir: string = REPO_SKILLS_DIR,
): Promise<string[]> {
  const target = skillsDir(dataDir);
  await mkdir(target, { recursive: true });
  const seeded: string[] = [];
  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    const dest = join(target, entry.name);
    if (await exists(dest)) continue;
    await cp(join(sourceDir, entry.name), dest, { recursive: true });
    seeded.push(entry.name);
  }
  return seeded;
}

// Seed the shared MCP config to $SMART_OS_DATA/mcp.json if absent. Returns
// true when it wrote the file.
export async function seedMcpConfig(
  dataDir: string,
  sourceFile: string = REPO_MCP_CONFIG,
): Promise<boolean> {
  const dest = mcpConfigPath(dataDir);
  if (await exists(dest)) return false;
  await mkdir(dataDir, { recursive: true });
  await cp(sourceFile, dest);
  return true;
}

// SPEC §4/§16 — `shared/` is the human-authored reference library on the
// volume (eval `inputs: [shared/…]` read from it). Nothing else creates it,
// so seed it at boot (BUGS #57): empty dir + a one-line README explaining
// what belongs there. Copy-if-absent like everything else here.
export function sharedDir(dataDir: string): string {
  return join(dataDir, 'shared');
}

export async function seedShared(dataDir: string): Promise<boolean> {
  const readmePath = join(sharedDir(dataDir), 'README.md');
  if (await exists(readmePath)) return false;
  await mkdir(sharedDir(dataDir), { recursive: true });
  await writeFile(
    readmePath,
    'Human-authored reference docs live here (e.g. brand-voice.md); evals declare them as inputs via `shared/<file>` (SPEC §10.1/§16).\n',
  );
  return true;
}

// SPEC §14 — every substrate session gets the shared skills natively: the
// claude-code adapter points CLAUDE_CONFIG_DIR at $SMART_OS_DATA/claude, and
// Claude Code discovers personal skills from <config dir>/skills — so a
// relative symlink claude/skills → ../skills mounts the ONE shared folder
// into every headless run and SDK chat. Copy-if-absent spirit: anything
// already at that path (a user's own dir or link) is left alone.
export async function linkSkillsForClaude(dataDir: string): Promise<boolean> {
  const linkPath = join(dataDir, 'claude', 'skills');
  try {
    await lstat(linkPath); // lstat, not access: a present-but-dangling link counts as "exists"
    return false;
  } catch {
    // absent — create it
  }
  await mkdir(join(dataDir, 'claude'), { recursive: true });
  await mkdir(skillsDir(dataDir), { recursive: true });
  await symlink(join('..', 'skills'), linkPath, 'dir');
  return true;
}

// SPEC §14 — "every session gets a pointer" to the shared skills folder: a
// short prompt section appended to every system prompt (chat + headless).
// Native discovery (the symlink above) makes skills invocable; this line
// tells the agent the folder exists and what is installed.
export async function skillsPointer(dataDir: string): Promise<string> {
  const dir = skillsDir(dataDir);
  let names: string[] = [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    names = (
      await Promise.all(
        entries
          .filter((e) => e.isDirectory() || e.isSymbolicLink())
          .map(async (e) => ((await exists(join(dir, e.name, 'SKILL.md'))) ? e.name : undefined)),
      )
    ).filter((n): n is string => n !== undefined);
  } catch {
    // no skills dir yet — still point at where it will be
  }
  return [
    '## Skills',
    '',
    `Shared skills folder (official Agent Skills format, one folder per skill with a SKILL.md): ${dir}`,
    `Installed: ${names.length > 0 ? names.sort().join(', ') : '(none yet)'}.`,
    'Use any of them when relevant: read the skill folder and follow its SKILL.md.',
  ].join('\n');
}

// Minimal SKILL.md frontmatter parse — just enough to validate an install:
// a leading `---` block containing `name:` and `description:`.
export function parseSkillMd(skillMd: string): { name: string; description: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(skillMd);
  if (!match?.[1]) {
    throw new Error('not a valid SKILL.md: it must start with a `---` frontmatter block');
  }
  const fields = new Map<string, string>();
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (kv?.[1] !== undefined && kv[2] !== undefined) fields.set(kv[1], kv[2].trim());
  }
  const name = fields.get('name');
  const description = fields.get('description');
  if (name === undefined || name === '') {
    throw new Error('not a valid SKILL.md: frontmatter has no `name:`');
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new Error(
      `invalid skill name "${name}" — must be lowercase letters/digits/hyphens (it becomes the folder name)`,
    );
  }
  if (description === undefined || description === '') {
    throw new Error('not a valid SKILL.md: frontmatter has no `description:`');
  }
  return { name, description };
}

// Install-by-chat (SPEC §14): write the SKILL.md into its own folder under
// the live skills dir — available fleet-wide immediately. Refuses to clobber
// an existing skill unless overwrite is set.
export async function installSkill(
  dataDir: string,
  skillMd: string,
  opts: { overwrite?: boolean } = {},
): Promise<{ name: string; path: string }> {
  const { name } = parseSkillMd(skillMd);
  const dir = join(skillsDir(dataDir), name);
  if (!(opts.overwrite ?? false) && (await exists(join(dir, 'SKILL.md')))) {
    throw new Error(
      `skill "${name}" already exists — pass overwrite to replace it, or rename the skill`,
    );
  }
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'SKILL.md');
  await writeFile(path, skillMd);
  return { name, path };
}

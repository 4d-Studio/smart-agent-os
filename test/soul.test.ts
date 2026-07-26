import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateDefinition, type AgentDefinition } from '../src/engine/definition.js';
import { renderSoul, soulPath, writeSoul } from '../src/engine/soul.js';
import { makeDef } from './helpers/def.js';

function parse(input: Record<string, unknown>): AgentDefinition {
  const result = validateDefinition(input);
  if (!result.ok) throw new Error(result.errors.join('; '));
  return result.def;
}

describe('SOUL.md generation (SPEC §6)', () => {
  let dataDir: string;
  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'soul-test-'));
  });
  afterAll(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('renders identity, workflows + triggers, report catalog, coordination, and standing rules', () => {
    const def = parse(
      makeDef({
        allowed_targets: ['scout'],
        triggers: [
          { type: 'cron', schedule: '0 9 * * *' },
          { type: 'chat' },
          { type: 'agent_event', source: 'scout', on: 'report.success' },
          { type: 'webhook', route: 'new-launch' },
        ],
      }),
    );
    const soul = renderSoul(def);
    expect(soul).toContain('# SOUL — x-poster');
    expect(soul).toContain('Write and publish one high-quality tweet per day.');
    expect(soul).toContain('Out of scope: Does not reply to mentions');
    expect(soul).toContain('**daily-post** — Draft and publish the daily tweet.');
    expect(soul).toContain('cron "0 9 * * *"');
    expect(soul).toContain('agent_event from scout on report.success');
    expect(soul).toContain('webhook route "new-launch"');
    expect(soul).toContain('**post_summary** — What was posted and why.');
    expect(soul).toContain('whom you may edit besides yourself: scout');
    expect(soul).toContain('skills/');
    expect(soul).toContain('shared/');
    expect(soul).toContain('Memory backend: default');
    expect(soul).toContain('You never author reports');
    expect(soul).toContain('Never hand-edit this file');
  });

  it('writeSoul writes the file into the agent home and creates workflow cwds', async () => {
    const def = parse(makeDef());
    const path = await writeSoul(dataDir, def);
    expect(path).toBe(soulPath(dataDir, 'x-poster'));
    const content = await readFile(path, 'utf8');
    expect(content).toContain('# SOUL — x-poster');
    // workspace/ (the workflow cwd) exists as a directory
    const workspace = await stat(join(dataDir, 'agents', 'x-poster', 'workspace'));
    expect(workspace.isDirectory()).toBe(true);
  });
});

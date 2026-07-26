import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChatToolsFactory } from '../src/bot/chat-tools.js';
import { getSetting } from '../src/config.js';
import { agents, runs } from '../src/db/schema.js';
import { createEngine } from '../src/engine/engine.js';
import { createMemoryService, memoryPath } from '../src/memory/index.js';
import { RecordingNotifier } from '../src/notify/recording.js';
import { KERNEL_AGENT_ID } from '../src/sessions/manager.js';
import { skillsDir } from '../src/volume/seed.js';
import { makeDef } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';

// SPEC §8 run_workflow tool — the chat-trigger path into the runner — and
// SPEC §12 my_history in every session (self-scoped; kernel = any agent).

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

interface CallableTool {
  name: string;
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
}

describe('run_workflow chat tool', () => {
  let testDb: TestDb;
  let dataDir: string;
  const sent: { name: string; data: { runId: number } }[] = [];

  beforeAll(async () => {
    testDb = await startTestDb();
    dataDir = await mkdtemp(join(tmpdir(), 'chat-tools-test-'));
    await testDb.db
      .insert(agents)
      .values({ id: 'x-poster', definition: makeDef(), state: 'active', homeTopic: 77 });
  }, 180_000);

  afterAll(async () => {
    await testDb.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  function chatTool(agentId: string, name: string): CallableTool {
    const notifier = new RecordingNotifier();
    const factory = createChatToolsFactory({
      db: testDb.db,
      dataDir,
      send: (event) => {
        sent.push(event);
        return Promise.resolve();
      },
      notifier,
      engine: () =>
        createEngine({
          db: testDb.db,
          dataDir,
          notifier,
          killRuns: () => Promise.resolve(),
        }),
      postGeneral: () => Promise.resolve(),
      memory: createMemoryService({ dataDir }),
    });
    const tool = factory(agentId).find((t) => t.name === name);
    if (!tool) throw new Error(`${name} tool missing for ${agentId}`);
    return tool as unknown as CallableTool;
  }

  function runWorkflowTool(): CallableTool {
    return chatTool('x-poster', 'run_workflow');
  }

  it('queues a real run for an active agent', async () => {
    const res = await runWorkflowTool().handler({ message: 'do your job' }, {});
    expect(res.isError).toBeUndefined();
    expect(res.content[0]?.text).toContain('Queued run');
    expect(sent).toHaveLength(1);
    const rows = await testDb.db.select().from(runs).where(eq(runs.agentId, 'x-poster'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'queued', workflowId: 'daily-post' });
  });

  // regression: BUGS.md #23 — a paused agent could still run via chat.
  it('refuses to queue for a paused agent', async () => {
    await testDb.db.update(agents).set({ state: 'paused' }).where(eq(agents.id, 'x-poster'));
    const before = (await testDb.db.select().from(runs)).length;

    const res = await runWorkflowTool().handler({ message: 'do your job' }, {});
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain('paused');

    expect((await testDb.db.select().from(runs)).length).toBe(before); // nothing enqueued
    await testDb.db.update(agents).set({ state: 'active' }).where(eq(agents.id, 'x-poster'));
  });

  // regression: BUGS.md #25 — my_history existed (src/tools/history.ts) but was
  // never exposed as a chat tool; SPEC §12 makes it available in every session.
  describe('my_history tool', () => {
    beforeAll(async () => {
      await testDb.db
        .insert(agents)
        .values({ id: 'other-agent', definition: makeDef({ id: 'other-agent' }), state: 'active' });
      await testDb.db.insert(runs).values([
        {
          agentId: 'other-agent',
          workflowId: 'daily-post',
          trigger: { type: 'chat' },
          status: 'success',
          costUsd: '0.030000',
          startedAt: new Date(),
          finishedAt: new Date(),
        },
      ]);
    });

    it('agent sessions see ONLY their own history (self scope, actor = session agent)', async () => {
      const res = await chatTool('x-poster', 'my_history').handler({}, {});
      expect(res.isError).toBeUndefined();
      const history = JSON.parse(res.content[0]!.text) as {
        runs: { agentId: string }[];
      };
      expect(history.runs.length).toBeGreaterThan(0);
      expect(history.runs.every((r) => r.agentId === 'x-poster')).toBe(true);
    });

    it('the kernel (the human’s voice) queries any agent or the whole fleet', async () => {
      const fleet = await chatTool(KERNEL_AGENT_ID, 'my_history').handler({}, {});
      const fleetHistory = JSON.parse(fleet.content[0]!.text) as { runs: { agentId: string }[] };
      const agentsSeen = new Set(fleetHistory.runs.map((r) => r.agentId));
      expect(agentsSeen).toEqual(new Set(['x-poster', 'other-agent']));

      const one = await chatTool(KERNEL_AGENT_ID, 'my_history').handler(
        { agent_id: 'other-agent' },
        {},
      );
      const oneHistory = JSON.parse(one.content[0]!.text) as { runs: { agentId: string }[] };
      expect(oneHistory.runs.length).toBeGreaterThan(0);
      expect(oneHistory.runs.every((r) => r.agentId === 'other-agent')).toBe(true);
    });

    it('rejects an unparseable since instead of silently ignoring it', async () => {
      const res = await chatTool('x-poster', 'my_history').handler({ since: 'yesterday-ish' }, {});
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain('not a valid ISO timestamp');
    });
  });

  // SPEC §16 — the dialectic memory tool in every agent session. With the
  // fleet-default file backend it points the agent at its MEMORY.md notebook.
  describe('memory_query tool', () => {
    it('file-backed agents are pointed at their notebook', async () => {
      const res = await chatTool('x-poster', 'memory_query').handler(
        { question: 'what do we know about launches?' },
        {},
      );
      expect(res.isError).toBeUndefined();
      expect(res.content[0]?.text).toContain(memoryPath(dataDir, 'x-poster'));
    });

    it('the kernel session has no memory_query (it is not an agent)', () => {
      expect(() => chatTool(KERNEL_AGENT_ID, 'memory_query')).toThrow(/missing/);
    });
  });

  // SPEC §14 — install-by-chat: the kernel writes a SKILL.md folder into the
  // shared skills dir; bad frontmatter and silent overwrites are refused.
  describe('install_skill kernel tool', () => {
    const SKILL = [
      '---',
      'name: tweet-style',
      'description: Use when writing tweets — voice and formatting rules.',
      '---',
      '',
      'Short sentences. No hashtags.',
    ].join('\n');

    it('writes a valid SKILL.md folder into the shared skills dir', async () => {
      const res = await chatTool(KERNEL_AGENT_ID, 'install_skill').handler(
        { skill_md: SKILL },
        {},
      );
      expect(res.isError).toBeUndefined();
      expect(res.content[0]?.text).toContain('Installed skill "tweet-style"');
      const written = await readFile(join(skillsDir(dataDir), 'tweet-style', 'SKILL.md'), 'utf8');
      expect(written).toBe(SKILL);
    });

    it('refuses to overwrite an existing skill unless overwrite is set', async () => {
      const refused = await chatTool(KERNEL_AGENT_ID, 'install_skill').handler(
        { skill_md: SKILL },
        {},
      );
      expect(refused.isError).toBe(true);
      expect(refused.content[0]?.text).toContain('already exists');

      const replaced = await chatTool(KERNEL_AGENT_ID, 'install_skill').handler(
        { skill_md: `${SKILL}\nAlways include a link.`, overwrite: true },
        {},
      );
      expect(replaced.isError).toBeUndefined();
      const written = await readFile(join(skillsDir(dataDir), 'tweet-style', 'SKILL.md'), 'utf8');
      expect(written).toContain('Always include a link.');
    });

    it('refuses a SKILL.md without name/description frontmatter', async () => {
      const res = await chatTool(KERNEL_AGENT_ID, 'install_skill').handler(
        { skill_md: 'just some markdown, no frontmatter' },
        {},
      );
      expect(res.isError).toBe(true);
      expect(res.content[0]?.text).toContain('frontmatter');
    });
  });

  // SPEC §3.2 — master settings editable by chat: known keys only, values
  // validated against the default's type.
  describe('get_setting / set_setting kernel tools', () => {
    it('set_setting changes a known key and get_setting reads it back', async () => {
      const set = await chatTool(KERNEL_AGENT_ID, 'set_setting').handler(
        { key: 'runner.infra_retries', value: 5 },
        {},
      );
      expect(set.isError).toBeUndefined();
      expect(set.content[0]?.text).toContain('runner.infra_retries');
      expect(await getSetting(testDb.db, 'runner.infra_retries')).toBe(5);

      const got = await chatTool(KERNEL_AGENT_ID, 'get_setting').handler(
        { key: 'runner.infra_retries' },
        {},
      );
      expect(JSON.parse(got.content[0]!.text)).toEqual({ 'runner.infra_retries': 5 });
    });

    it('get_setting without a key lists every editable setting (never telegram.group_id)', async () => {
      const res = await chatTool(KERNEL_AGENT_ID, 'get_setting').handler({}, {});
      const all = JSON.parse(res.content[0]!.text) as Record<string, unknown>;
      expect(all['memory.default_backend']).toBe('file');
      expect(all['runner.infra_retries']).toBe(5);
      expect('telegram.group_id' in all).toBe(false);
    });

    it('refuses unknown keys and wrongly-typed values', async () => {
      const unknown = await chatTool(KERNEL_AGENT_ID, 'set_setting').handler(
        { key: 'telegram.group_id', value: 1 },
        {},
      );
      expect(unknown.isError).toBe(true);

      const wrongType = await chatTool(KERNEL_AGENT_ID, 'set_setting').handler(
        { key: 'runner.infra_retries', value: 'lots' },
        {},
      );
      expect(wrongType.isError).toBe(true);
      expect(wrongType.content[0]?.text).toContain('number');
      expect(await getSetting(testDb.db, 'runner.infra_retries')).toBe(5);

      const badBackend = await chatTool(KERNEL_AGENT_ID, 'set_setting').handler(
        { key: 'memory.default_backend', value: 'postgres' },
        {},
      );
      expect(badBackend.isError).toBe(true);
      expect(badBackend.content[0]?.text).toContain('file, honcho, none');
    });

    // BUGS #52 -- count settings are integer-only with minimum 1; the tripwire
    // multiplier must be >= 1. 0/negative/fractional values break the
    // machinery they bound (depth 0 blocks every wake, 0.5 never equals a count).
    it('set_setting bounds: integers >= 1 for counts, multiplier >= 1', async () => {
      const set = (key: string, value: unknown) =>
        chatTool(KERNEL_AGENT_ID, 'set_setting').handler({ key, value }, {});

      for (const value of [0, -1, 2.5]) {
        const res = await set('router.max_chain_depth', value);
        expect(res.isError).toBe(true);
        expect(res.content[0]?.text).toContain('whole number of at least 1');
      }
      expect(await getSetting(testDb.db, 'router.max_chain_depth')).toBe(5); // untouched

      const zeroCal = await set('eval.calibration_runs', 0);
      expect(zeroCal.isError).toBe(true);
      const fracRetention = await set('storage.transcript_retention_days', 1.5);
      expect(fracRetention.isError).toBe(true);

      const lowMultiplier = await set('runner.cost_tripwire_multiplier', 0.5);
      expect(lowMultiplier.isError).toBe(true);
      expect(lowMultiplier.content[0]?.text).toContain('at least 1');
      // the multiplier may be fractional as long as it is >= 1
      const okMultiplier = await set('runner.cost_tripwire_multiplier', 2.5);
      expect(okMultiplier.isError).toBeUndefined();
      expect(await getSetting(testDb.db, 'runner.cost_tripwire_multiplier')).toBe(2.5);
      await set('runner.cost_tripwire_multiplier', 3); // restore

      const okCount = await set('router.max_chain_depth', 8);
      expect(okCount.isError).toBeUndefined();
      expect(await getSetting(testDb.db, 'router.max_chain_depth')).toBe(8);
      await set('router.max_chain_depth', 5); // restore
    });
  });
});

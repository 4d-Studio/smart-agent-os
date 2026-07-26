import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InlineKeyboard } from 'grammy';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChatToolsFactory } from '../src/bot/chat-tools.js';
import { kernelSystemPrompt } from '../src/bot/kernel.js';
import { CEO_AGENT_ID } from '../src/engine/ceo-template.js';
import { createEngine, type Engine } from '../src/engine/engine.js';
import { createMemoryService } from '../src/memory/index.js';
import { RecordingNotifier } from '../src/notify/recording.js';
import { KERNEL_AGENT_ID } from '../src/sessions/manager.js';
import { makeDef } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';

// SPEC §15 — the wizard's deterministic half: create_agent validates, refuses
// eval-skips on unattended workflows without the explicit confirm (§10.2),
// deploys, announces. SPEC §17 — the one-time CEO offer at ≥2 agents.

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

interface CallableTool {
  name: string;
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
}

describe('kernel engine tools + wizard rules (SPEC §13, §15, §17)', () => {
  let testDb: TestDb;
  let dataDir: string;
  let engine: Engine;
  let notifier: RecordingNotifier;
  const generalPosts: { text: string; keyboard?: InlineKeyboard }[] = [];

  beforeAll(async () => {
    testDb = await startTestDb();
    dataDir = await mkdtemp(join(tmpdir(), 'kernel-wizard-test-'));
    notifier = new RecordingNotifier();
    engine = createEngine({
      db: testDb.db,
      dataDir,
      notifier,
      killRuns: () => Promise.resolve(),
    });
  }, 180_000);

  afterAll(async () => {
    await testDb.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  function kernelTool(name: string): CallableTool {
    const factory = createChatToolsFactory({
      db: testDb.db,
      dataDir,
      send: () => Promise.resolve(),
      notifier,
      engine: () => engine,
      memory: createMemoryService({ dataDir }),
      postGeneral: (text, keyboard) => {
        generalPosts.push({ text, ...(keyboard !== undefined && { keyboard }) });
        return Promise.resolve();
      },
    });
    const tool = factory(KERNEL_AGENT_ID).find((t) => t.name === name);
    if (!tool) throw new Error(`${name} tool missing for the kernel`);
    return tool as unknown as CallableTool;
  }

  it('create_agent: validation errors come back exact, then the corrected definition lands', async () => {
    const invalid = makeDef({ id: 'first-agent' });
    delete (invalid).goal;
    const refused = await kernelTool('create_agent').handler({ definition: invalid }, {});
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('invalid agent definition');
    expect(refused.content[0]!.text).toContain('goal');
    expect(await engine.getAgent('first-agent')).toBeUndefined();

    const ok = await kernelTool('create_agent').handler(
      { definition: makeDef({ id: 'first-agent' }) },
      {},
    );
    expect(ok.isError).toBeUndefined();
    expect(ok.content[0]!.text).toContain('deployed');
    const record = await engine.getAgent('first-agent');
    expect(record).toMatchObject({ state: 'active' });
    expect(record!.homeTopic).not.toBeNull();
    // deploy created the topic and the announce ping went out
    expect(notifier.of('createAgentTopic').map((r) => r.agentId)).toContain('first-agent');
    expect(notifier.of('pingGeneral').some((p) => p.text.includes('first-agent is live'))).toBe(true);
    // fleet of 1 → no CEO offer yet
    expect(generalPosts).toHaveLength(0);
  });

  it('create_agent: the system id "kernel" is reserved', async () => {
    const res = await kernelTool('create_agent').handler(
      { definition: makeDef({ id: 'kernel' }) },
      {},
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('reserved');
    expect(await engine.getAgent('kernel')).toBeUndefined();
  });

  it('create_agent: skipping evals on an unattended workflow needs the explicit §10.2 confirm', async () => {
    const def = makeDef({
      id: 'cron-agent',
      triggers: [{ type: 'cron', schedule: '0 9 * * *' }],
    });
    const refused = await kernelTool('create_agent').handler({ definition: def }, {});
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('unattended');
    expect(refused.content[0]!.text).toContain(
      "no quality gate — you'll only know it's bad by reading outputs.",
    );
    expect(await engine.getAgent('cron-agent')).toBeUndefined();

    const ok = await kernelTool('create_agent').handler(
      { definition: def, confirmed_no_evals_unattended: true },
      {},
    );
    expect(ok.isError).toBeUndefined();
    expect((await engine.getAgent('cron-agent'))?.state).toBe('active');
  });

  it('the CEO offer posts exactly once, at ≥2 agents, with the create button', async () => {
    // the second create above crossed the threshold
    expect(generalPosts).toHaveLength(1);
    expect(generalPosts[0]!.text).toContain('Want a CEO?');
    const keyboard = generalPosts[0]!.keyboard!;
    const buttons = keyboard.inline_keyboard.flat();
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toMatchObject({ callback_data: 'ceo:create' });

    // a third create must NOT re-offer
    await kernelTool('create_agent').handler({ definition: makeDef({ id: 'third-agent' }) }, {});
    expect(generalPosts).toHaveLength(1);
  });

  it('create_ceo creates + deploys the template once, then refuses duplicates', async () => {
    const res = await kernelTool('create_ceo').handler({}, {});
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain('ceo is live');
    const ceo = await engine.getAgent(CEO_AGENT_ID);
    expect(ceo).toMatchObject({ state: 'active' });
    expect(ceo!.definition.workflows.map((w) => w.id)).toEqual([
      'daily-brief',
      'weekly-trend-watch',
    ]);

    const dup = await kernelTool('create_ceo').handler({}, {});
    expect(dup.isError).toBe(true);
    expect(dup.content[0]!.text).toContain('already exists');
  });

  it('edit_agent lets the kernel edit anyone; invalid edits are refused exactly', async () => {
    const ok = await kernelTool('edit_agent').handler(
      {
        agent_id: 'first-agent',
        patch: { goal: { statement: 'Edited by kernel.', serves: 'Ian', out_of_scope: '' } },
      },
      {},
    );
    expect(ok.isError).toBeUndefined();
    expect((await engine.getAgent('first-agent'))!.definition.goal.statement).toBe(
      'Edited by kernel.',
    );

    const bad = await kernelTool('edit_agent').handler(
      { agent_id: 'first-agent', patch: { workflows: [] } },
      {},
    );
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toContain('workflows');
  });

  // BUGS #49 -- edit_agent threads the SPEC 10.2 confirm flag: an edit that
  // leaves an unattended workflow eval-less is refused until the kernel
  // relays the human's explicit yes.
  it('edit_agent threads the 10.2 confirm flag for unattended eval-less results', async () => {
    const cronDef = makeDef({
      id: 'first-agent',
      triggers: [{ type: 'chat' }, { type: 'cron', schedule: '0 9 * * *' }],
    });
    const refused = await kernelTool('edit_agent').handler(
      { agent_id: 'first-agent', patch: { workflows: cronDef['workflows'] } },
      {},
    );
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('unattended');
    expect(
      (await engine.getAgent('first-agent'))!.definition.workflows[0]!.triggers,
    ).toHaveLength(1);

    const ok = await kernelTool('edit_agent').handler(
      {
        agent_id: 'first-agent',
        patch: { workflows: cronDef['workflows'] },
        confirmed_no_evals_unattended: true,
      },
      {},
    );
    expect(ok.isError).toBeUndefined();
    expect(
      (await engine.getAgent('first-agent'))!.definition.workflows[0]!.triggers,
    ).toHaveLength(2);
    // restore the chat-only shape for the tests below
    const restore = await kernelTool('edit_agent').handler(
      { agent_id: 'first-agent', patch: { workflows: makeDef({ id: 'first-agent' })['workflows'] } },
      {},
    );
    expect(restore.isError).toBeUndefined();
  });

  it('pause_agent / resume_agent flip the kill switch', async () => {
    await kernelTool('pause_agent').handler({ agent_id: 'first-agent' }, {});
    expect((await engine.getAgent('first-agent'))!.state).toBe('paused');
    await kernelTool('resume_agent').handler({ agent_id: 'first-agent' }, {});
    expect((await engine.getAgent('first-agent'))!.state).toBe('active');
  });

  it('list_agents and get_agent read straight from the engine', async () => {
    const list = await kernelTool('list_agents').handler({}, {});
    const parsed = JSON.parse(list.content[0]!.text) as { id: string }[];
    expect(parsed.map((a) => a.id)).toEqual(
      expect.arrayContaining(['first-agent', 'cron-agent', 'third-agent', CEO_AGENT_ID]),
    );

    const one = await kernelTool('get_agent').handler({ agent_id: 'cron-agent' }, {});
    const record = JSON.parse(one.content[0]!.text) as { id: string; state: string };
    expect(record).toMatchObject({ id: 'cron-agent', state: 'active' });

    const missing = await kernelTool('get_agent').handler({ agent_id: 'nope' }, {});
    expect(missing.isError).toBe(true);
  });
});

// SPEC §17 — first message on a fresh install: the kernel prompt carries the
// onboarding flow ONLY while the fleet is empty.
describe('kernel prompt onboarding gate (SPEC §17)', () => {
  it('zero agents → intro + memory question + first-agent offer', () => {
    const fresh = kernelSystemPrompt({ agentCount: 0 });
    expect(fresh).toContain('FIRST CONTACT');
    expect(fresh).toContain('~4 sentences');
    expect(fresh).toContain('memory.default_backend');
    expect(fresh).toContain('first agent');
  });

  it('once agents exist (or unspecified) the onboarding section is gone', () => {
    expect(kernelSystemPrompt({ agentCount: 2 })).not.toContain('FIRST CONTACT');
    expect(kernelSystemPrompt()).not.toContain('FIRST CONTACT');
  });

  it('the prompt advertises the M4 tools and no longer disclaims them', () => {
    const prompt = kernelSystemPrompt({ agentCount: 3 });
    for (const tool of ['install_skill', 'get_setting', 'set_setting']) {
      expect(prompt).toContain(tool);
    }
    expect(prompt).not.toMatch(/NOT built yet[\s\S]*settings by chat/);
    expect(prompt).not.toMatch(/NOT built yet[\s\S]*skill install/);
  });
});

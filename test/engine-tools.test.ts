import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChatToolsFactory } from '../src/bot/chat-tools.js';
import { runs } from '../src/db/schema.js';
import { CEO_AGENT_ID, ceoTemplate } from '../src/engine/ceo-template.js';
import { validateDefinition } from '../src/engine/definition.js';
import { createEngine, type Engine } from '../src/engine/engine.js';
import { soulPath } from '../src/engine/soul.js';
import { createMemoryService } from '../src/memory/index.js';
import { RecordingNotifier } from '../src/notify/recording.js';
import { makeDef } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';

// SPEC §13 — editing-by-chat is THE interface: every agent session gets
// get_my_definition + edit_my_definition; permissions (self + allowed_targets)
// are the ENGINE's, surfaced through the tool with exact errors. SPEC §17 —
// the CEO's my_history is fleet-scoped.

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

interface CallableTool {
  name: string;
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
}

describe('agent-session engine tools (SPEC §13, §17)', () => {
  let testDb: TestDb;
  let dataDir: string;
  let engine: Engine;
  let notifier: RecordingNotifier;

  beforeAll(async () => {
    testDb = await startTestDb();
    dataDir = await mkdtemp(join(tmpdir(), 'engine-tools-test-'));
    notifier = new RecordingNotifier();
    engine = createEngine({
      db: testDb.db,
      dataDir,
      notifier,
      killRuns: () => Promise.resolve(),
    });
    // friend first: allowed_targets entries must name existing agents (BUGS #50)
    await engine.createAgent(makeDef({ id: 'friend' }));
    await engine.createAgent(makeDef({ id: 'editor', allowed_targets: ['friend'] }));
    await engine.createAgent(makeDef({ id: 'stranger' }));
  }, 180_000);

  afterAll(async () => {
    await testDb.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  function chatTool(agentId: string, name: string): CallableTool {
    const factory = createChatToolsFactory({
      db: testDb.db,
      dataDir,
      send: () => Promise.resolve(),
      notifier,
      engine: () => engine,
      postGeneral: () => Promise.resolve(),
      memory: createMemoryService({ dataDir }),
    });
    const tool = factory(agentId).find((t) => t.name === name);
    if (!tool) throw new Error(`${name} tool missing for ${agentId}`);
    return tool as unknown as CallableTool;
  }

  it('get_my_definition returns the full definition + state', async () => {
    const res = await chatTool('editor', 'get_my_definition').handler({}, {});
    expect(res.isError).toBeUndefined();
    const record = JSON.parse(res.content[0]!.text) as {
      id: string;
      state: string;
      definition: { goal: { statement: string }; allowed_targets: string[] };
    };
    expect(record.id).toBe('editor');
    expect(record.definition.allowed_targets).toEqual(['friend']);
    expect(record.definition.goal.statement).toContain('tweet');
  });

  it('edit_my_definition: self-edit applies, validates, and regenerates SOUL.md', async () => {
    const res = await chatTool('editor', 'edit_my_definition').handler(
      {
        patch: {
          goal: {
            statement: 'Write two tweets per day.',
            serves: 'Ian',
            out_of_scope: 'No replies.',
          },
        },
      },
      {},
    );
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain('Edit applied to "editor"');
    const record = await engine.getAgent('editor');
    expect(record!.definition.goal.statement).toBe('Write two tweets per day.');
    const soul = await readFile(soulPath(dataDir, 'editor'), 'utf8');
    expect(soul).toContain('Write two tweets per day.');
  });

  it('edit_my_definition: an allowed target may be edited', async () => {
    const res = await chatTool('editor', 'edit_my_definition').handler(
      {
        agent_id: 'friend',
        patch: {
          goal: { statement: 'Edited by editor.', serves: 'Ian', out_of_scope: '' },
        },
      },
      {},
    );
    expect(res.isError).toBeUndefined();
    const record = await engine.getAgent('friend');
    expect(record!.definition.goal.statement).toBe('Edited by editor.');
  });

  it('edit_my_definition: a non-target is refused by the engine', async () => {
    const res = await chatTool('editor', 'edit_my_definition').handler(
      {
        agent_id: 'stranger',
        patch: { goal: { statement: 'hijacked', serves: '', out_of_scope: '' } },
      },
      {},
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('may not edit "stranger"');
    const record = await engine.getAgent('stranger');
    expect(record!.definition.goal.statement).not.toBe('hijacked');
  });

  // SPEC §10.2 hard rule (review finding): agents may flag evals, never
  // write/edit/delete them — enforced in the ENGINE for agent actors.
  it('edit_my_definition: an agent may not write or edit eval criteria', async () => {
    const current = (await engine.getAgent('editor'))!.definition;
    const withEval = structuredClone(current.workflows) as unknown as Record<string, unknown>[];
    (withEval[0] as { evals: unknown[] }).evals = [
      { id: 'self-serving', kind: 'script', run: 'true {output}' },
    ];
    const res = await chatTool('editor', 'edit_my_definition').handler(
      { patch: { workflows: withEval } },
      {},
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('evals are human-authored');
    expect((await engine.getAgent('editor'))!.definition.workflows[0]!.evals).toHaveLength(0);

    // the kernel (transcribing the human) may — same patch, kernel actor
    await engine.editAgent('editor', { workflows: withEval }, { actor: { kind: 'kernel' } });
    expect((await engine.getAgent('editor'))!.definition.workflows[0]!.evals).toHaveLength(1);

    // and the agent may not remove them again either
    const stripped = structuredClone(
      (await engine.getAgent('editor'))!.definition.workflows,
    ) as unknown as Record<string, unknown>[];
    (stripped[0] as { evals: unknown[] }).evals = [];
    const removal = await chatTool('editor', 'edit_my_definition').handler(
      { patch: { workflows: stripped } },
      {},
    );
    expect(removal.isError).toBe(true);
    expect((await engine.getAgent('editor'))!.definition.workflows[0]!.evals).toHaveLength(1);
    // restore for later tests
    await engine.editAgent('editor', { workflows: stripped }, { actor: { kind: 'kernel' } });
  });

  it('edit_my_definition: invalid patches are refused with exact errors, nothing persists', async () => {
    const res = await chatTool('editor', 'edit_my_definition').handler(
      { patch: { workflows: [] } },
      {},
    );
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('invalid agent definition');
    expect(res.content[0]!.text).toContain('workflows');
    const record = await engine.getAgent('editor');
    expect(record!.definition.workflows).toHaveLength(1);
  });

  describe('CEO authorization (SPEC §17)', () => {
    beforeAll(async () => {
      // the shipped template must validate and create as-is
      expect(validateDefinition(ceoTemplate()).ok).toBe(true);
      await engine.createAgent(ceoTemplate());
      await testDb.db.insert(runs).values({
        agentId: 'editor',
        workflowId: 'daily-post',
        trigger: { type: 'chat' },
        status: 'success',
        startedAt: new Date(),
        finishedAt: new Date(),
      });
    });

    it("the CEO's my_history is fleet-scoped", async () => {
      const res = await chatTool(CEO_AGENT_ID, 'my_history').handler({}, {});
      expect(res.isError).toBeUndefined();
      const history = JSON.parse(res.content[0]!.text) as { runs: { agentId: string }[] };
      expect(history.runs.some((r) => r.agentId === 'editor')).toBe(true);

      const one = await chatTool(CEO_AGENT_ID, 'my_history').handler({ agent_id: 'editor' }, {});
      const oneHistory = JSON.parse(one.content[0]!.text) as { runs: { agentId: string }[] };
      expect(oneHistory.runs.length).toBeGreaterThan(0);
      expect(oneHistory.runs.every((r) => r.agentId === 'editor')).toBe(true);
    });

    it('a regular agent stays self-scoped even if it smuggles an agent_id argument', async () => {
      const res = await chatTool('editor', 'my_history').handler(
        { agent_id: CEO_AGENT_ID },
        {},
      );
      expect(res.isError).toBeUndefined();
      const history = JSON.parse(res.content[0]!.text) as { runs: { agentId: string }[] };
      expect(history.runs.length).toBeGreaterThan(0);
      expect(history.runs.every((r) => r.agentId === 'editor')).toBe(true);
    });
  });
});

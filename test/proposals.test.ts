import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { InlineKeyboard } from 'grammy';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createChatToolsFactory } from '../src/bot/chat-tools.js';
import { decideProposal, reprocessApprovedProposals } from '../src/bot/proposals.js';
import { proposals } from '../src/db/schema.js';
import { createEngine, type Engine } from '../src/engine/engine.js';
import { createMemoryService } from '../src/memory/index.js';
import { RecordingNotifier } from '../src/notify/recording.js';
import { makeDef } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';

// SPEC §17 — proposals: agents propose, ONLY a human approves (one tap), the
// engine applies as kernel. decideProposal is the button's brain; the propose
// chat tool files + posts.

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

interface CallableTool {
  name: string;
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<ToolResult>;
}

describe('proposals + one-tap approval (SPEC §17)', () => {
  let testDb: TestDb;
  let dataDir: string;
  let engine: Engine;
  let notifier: RecordingNotifier;
  const generalPosts: { text: string; keyboard?: InlineKeyboard }[] = [];

  beforeAll(async () => {
    testDb = await startTestDb();
    dataDir = await mkdtemp(join(tmpdir(), 'proposals-test-'));
    notifier = new RecordingNotifier();
    engine = createEngine({
      db: testDb.db,
      dataDir,
      notifier,
      killRuns: () => Promise.resolve(),
    });
    await engine.createAgent(makeDef({ id: 'author' }));
    await engine.createAgent(makeDef({ id: 'target-agent' }));
  }, 180_000);

  afterAll(async () => {
    await testDb.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  function proposeTool(agentId: string): CallableTool {
    const factory = createChatToolsFactory({
      db: testDb.db,
      dataDir,
      send: () => Promise.resolve(),
      notifier,
      engine: () => engine,
      postGeneral: (text, keyboard) => {
        generalPosts.push({ text, ...(keyboard !== undefined && { keyboard }) });
        return Promise.resolve();
      },
      memory: createMemoryService({ dataDir }),
    });
    const tool = factory(agentId).find((t) => t.name === 'propose');
    if (!tool) throw new Error(`propose tool missing for ${agentId}`);
    return tool as unknown as CallableTool;
  }

  async function proposalRow(id: number) {
    return (await testDb.db.select().from(proposals).where(eq(proposals.id, id)))[0];
  }

  it('propose (edit) files an open row and posts to #General with approve/reject buttons', async () => {
    const res = await proposeTool('author').handler(
      {
        kind: 'edit',
        target_agent_id: 'target-agent',
        patch: { goal: { statement: 'Proposed by author.', serves: 'Ian', out_of_scope: '' } },
        rationale: 'The goal is stale.',
      },
      {},
    );
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toContain('proposal #1');

    const row = await proposalRow(1);
    expect(row).toMatchObject({ authorAgent: 'author', kind: 'edit', status: 'open' });

    expect(generalPosts).toHaveLength(1);
    expect(generalPosts[0]!.text).toContain('proposal #1 from author — edit target-agent');
    expect(generalPosts[0]!.text).toContain('The goal is stale.');
    const buttons = generalPosts[0]!.keyboard!.inline_keyboard.flat();
    expect(buttons.map((b) => (b as { callback_data: string }).callback_data)).toEqual([
      'prop:approve:1',
      'prop:reject:1',
    ]);
  });

  it('approve applies the edit via the engine (as kernel) and lands status=applied', async () => {
    const result = await decideProposal({ db: testDb.db, engine }, 1, 'approve');
    expect(result).toContain('approved');
    expect(result).toContain('applied to target-agent');
    expect((await proposalRow(1))!.status).toBe('applied');
    expect((await engine.getAgent('target-agent'))!.definition.goal.statement).toBe(
      'Proposed by author.',
    );
  });

  it('a decided proposal cannot be decided again', async () => {
    expect(await decideProposal({ db: testDb.db, engine }, 1, 'approve')).toContain(
      'already applied',
    );
    expect(await decideProposal({ db: testDb.db, engine }, 1, 'reject')).toContain(
      'already applied',
    );
    expect((await proposalRow(1))!.status).toBe('applied');
  });

  it('reject lands status=rejected and changes nothing', async () => {
    await proposeTool('author').handler(
      {
        kind: 'edit',
        target_agent_id: 'target-agent',
        patch: { goal: { statement: 'Should never land.', serves: '', out_of_scope: '' } },
      },
      {},
    );
    const result = await decideProposal({ db: testDb.db, engine }, 2, 'reject');
    expect(result).toContain('rejected');
    expect((await proposalRow(2))!.status).toBe('rejected');
    expect((await engine.getAgent('target-agent'))!.definition.goal.statement).toBe(
      'Proposed by author.',
    );
  });

  it('an approved proposal that fails validation reverts to open with exact errors', async () => {
    await proposeTool('author').handler(
      { kind: 'edit', target_agent_id: 'target-agent', patch: { workflows: [] } },
      {},
    );
    const result = await decideProposal({ db: testDb.db, engine }, 3, 'approve');
    expect(result).toContain('could not be applied');
    expect(result).toContain('workflows');
    expect((await proposalRow(3))!.status).toBe('open');
  });

  it('approve of a new_agent proposal creates AND deploys as kernel', async () => {
    await proposeTool('author').handler(
      {
        kind: 'new_agent',
        definition: makeDef({ id: 'proposed-agent' }),
        rationale: 'We need a helper.',
      },
      {},
    );
    const result = await decideProposal({ db: testDb.db, engine }, 4, 'approve');
    expect(result).toContain('proposed-agent created and deployed');
    expect((await proposalRow(4))!.status).toBe('applied');
    const record = await engine.getAgent('proposed-agent');
    expect(record).toMatchObject({ state: 'active' });
    expect(record!.homeTopic).not.toBeNull();
  });

  // review finding: a deploy failure after create must NOT revert to open —
  // the agent row already exists, so re-approving would fail forever.
  it('approve of a new_agent proposal whose deploy fails still lands applied, agent stays draft', async () => {
    await proposeTool('author').handler(
      { kind: 'new_agent', definition: makeDef({ id: 'undeployable' }) },
      {},
    );
    const failingEngine = createEngine({
      db: testDb.db,
      dataDir,
      notifier: new (class extends RecordingNotifier {
        override createAgentTopic(): Promise<number> {
          return Promise.reject(new Error('telegram down'));
        }
      })(),
      killRuns: () => Promise.resolve(),
    });
    const result = await decideProposal({ db: testDb.db, engine: failingEngine }, 5, 'approve');
    expect(result).toContain('created as a DRAFT');
    expect(result).toContain('telegram down');
    expect((await proposalRow(5))!.status).toBe('applied');
    expect((await engine.getAgent('undeployable'))!.state).toBe('draft');
  });

  it('deciding a proposal that does not exist is a no-op with a clear message', async () => {
    expect(await decideProposal({ db: testDb.db, engine }, 99, 'approve')).toContain(
      'does not exist',
    );
  });

  it('propose refuses malformed combinations before touching the table', async () => {
    const res = await proposeTool('author').handler({ kind: 'edit' }, {});
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('needs target_agent_id and patch');
    const rows = await testDb.db.select().from(proposals);
    expect(rows).toHaveLength(5);
  });

  // BUGS #54 — the apply path runs as kernel, so a proposal is the one door
  // through which an agent could launder eval authorship past SPEC §10.2.
  describe('eval authorship (BUGS #54)', () => {
    const evalPatch = makeDef({
      id: 'target-agent',
      workflow: { evals: [{ id: 'self-serving', kind: 'script', run: 'true {output}' }] },
    })['workflows'];

    it('an edit proposal touching workflows[].evals is REJECTED at approval', async () => {
      await proposeTool('author').handler(
        { kind: 'edit', target_agent_id: 'target-agent', patch: { workflows: evalPatch } },
        {},
      ); // proposal #6
      const result = await decideProposal({ db: testDb.db, engine }, 6, 'approve');
      expect(result).toContain('rejected');
      expect(result).toContain('evals are human-authored — edit them directly in chat');
      expect((await proposalRow(6))!.status).toBe('rejected');
      expect((await engine.getAgent('target-agent'))!.definition.workflows[0]!.evals).toHaveLength(0);
    });

    it('a new_agent proposal shipping non-empty evals is REJECTED at approval', async () => {
      await proposeTool('author').handler(
        {
          kind: 'new_agent',
          definition: makeDef({
            id: 'evil-agent',
            workflow: { evals: [{ id: 'fake-gate', kind: 'script', run: 'true {output}' }] },
          }),
        },
        {},
      ); // proposal #7
      const result = await decideProposal({ db: testDb.db, engine }, 7, 'approve');
      expect(result).toContain('rejected');
      expect(result).toContain('evals are human-authored');
      expect((await proposalRow(7))!.status).toBe('rejected');
      expect(await engine.getAgent('evil-agent')).toBeUndefined();
    });
  });

  // BUGS #63 — the one-time CEO offer keys on fleet size, however the
  // crossing agent arrived; an approved new_agent proposal counts.
  it('an approved new_agent proposal triggers the one-time CEO offer', async () => {
    await proposeTool('author').handler(
      { kind: 'new_agent', definition: makeDef({ id: 'offer-crosser' }) },
      {},
    ); // proposal #8
    const before = generalPosts.length;
    const result = await decideProposal(
      {
        db: testDb.db,
        engine,
        postGeneral: (text, keyboard) => {
          generalPosts.push({ text, ...(keyboard !== undefined && { keyboard }) });
          return Promise.resolve();
        },
      },
      8,
      'approve',
    );
    expect(result).toContain('created and deployed');
    const offer = generalPosts.slice(before).find((p) => p.text.includes('Want a CEO?'));
    expect(offer).toBeDefined();
    const buttons = offer!.keyboard!.inline_keyboard.flat();
    expect(buttons[0]).toMatchObject({ callback_data: 'ceo:create' });
  });

  // BUGS #65 — a crash between the approve-claim and the apply strands the
  // proposal in 'approved'; boot re-processes those idempotently.
  describe('boot reprocessing of stuck proposals (BUGS #65)', () => {
    it('re-applies a stuck edit proposal', async () => {
      const [stuck] = await testDb.db
        .insert(proposals)
        .values({
          authorAgent: 'author',
          kind: 'edit',
          body: {
            target: 'target-agent',
            patch: { goal: { statement: 'Applied at boot.', serves: 'Ian', out_of_scope: '' } },
          },
          status: 'approved',
        })
        .returning();
      const results = await reprocessApprovedProposals({ db: testDb.db, engine });
      expect(results).toHaveLength(1);
      expect(results[0]).toContain('applied to target-agent');
      expect((await proposalRow(stuck!.id))!.status).toBe('applied');
      expect((await engine.getAgent('target-agent'))!.definition.goal.statement).toBe(
        'Applied at boot.',
      );
    });

    it('a stuck new_agent proposal whose agent already exists lands applied (created-then-crashed)', async () => {
      const [stuck] = await testDb.db
        .insert(proposals)
        .values({
          authorAgent: 'author',
          kind: 'new_agent',
          body: { definition: makeDef({ id: 'proposed-agent' }) },
          status: 'approved',
        })
        .returning();
      const results = await reprocessApprovedProposals({ db: testDb.db, engine });
      expect(results).toHaveLength(1);
      expect(results[0]).toContain('already existed');
      expect((await proposalRow(stuck!.id))!.status).toBe('applied');
      // untouched — still exactly one agent row, still active
      expect((await engine.getAgent('proposed-agent'))!.state).toBe('active');
    });

    it('no stuck proposals → a quiet no-op', async () => {
      expect(await reprocessApprovedProposals({ db: testDb.db, engine })).toEqual([]);
    });
  });
});

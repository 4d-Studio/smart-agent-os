import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { agents } from '../src/db/schema.js';
import {
  createEngine,
  PermissionDeniedError,
  ValidationRefusedError,
  type Engine,
} from '../src/engine/engine.js';
import { soulPath } from '../src/engine/soul.js';
import { RecordingNotifier } from '../src/notify/recording.js';
import { makeDef } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';

describe('engine (SPEC §13)', () => {
  let testDb: TestDb;
  let dataDir: string;
  let engine: Engine;
  let notifier: RecordingNotifier;
  const killRuns = vi.fn(() => Promise.resolve());

  beforeAll(async () => {
    testDb = await startTestDb();
    dataDir = await mkdtemp(join(tmpdir(), 'engine-test-'));
    notifier = new RecordingNotifier();
    engine = createEngine({ db: testDb.db, dataDir, notifier, killRuns });
  }, 120_000);

  afterAll(async () => {
    await testDb.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  it('createAgent validates, persists as draft, and writes SOUL.md', async () => {
    const record = await engine.createAgent(makeDef());
    expect(record.state).toBe('draft');
    expect(record.definition.id).toBe('x-poster');
    const soul = await readFile(soulPath(dataDir, 'x-poster'), 'utf8');
    expect(soul).toContain('# SOUL — x-poster');
  });

  it('refuses an invalid definition with exact errors and persists nothing', async () => {
    const bad = makeDef({ id: 'bad-agent', workflow: { report: { type: 'nope' } } });
    await expect(engine.createAgent(bad)).rejects.toThrow(ValidationRefusedError);
    expect(await engine.getAgent('bad-agent')).toBeUndefined();
  });

  it('refuses a duplicate id', async () => {
    await expect(engine.createAgent(makeDef())).rejects.toThrow(/already exists/);
  });

  it('getAgent / listAgents return parsed records', async () => {
    const got = await engine.getAgent('x-poster');
    expect(got?.definition.workflows[0]?.id).toBe('daily-post');
    const all = await engine.listAgents();
    expect(all.map((a) => a.id)).toContain('x-poster');
  });

  it('editAgent (kernel) validates the full result, persists, and regenerates SOUL.md', async () => {
    const record = await engine.editAgent(
      'x-poster',
      { goal: { statement: 'New goal.', serves: 'Ian', out_of_scope: '' } },
      { actor: { kind: 'kernel' } },
    );
    expect(record.definition.goal.statement).toBe('New goal.');
    const soul = await readFile(soulPath(dataDir, 'x-poster'), 'utf8');
    expect(soul).toContain('New goal.');
  });

  it('editAgent refuses an invalid patch and leaves the row unchanged', async () => {
    await expect(
      engine.editAgent('x-poster', { workflows: [] }, { actor: { kind: 'kernel' } }),
    ).rejects.toThrow(ValidationRefusedError);
    const got = await engine.getAgent('x-poster');
    expect(got?.definition.workflows).toHaveLength(1);
  });

  it('editAgent refuses changing the id', async () => {
    await expect(
      engine.editAgent('x-poster', { id: 'renamed' }, { actor: { kind: 'kernel' } }),
    ).rejects.toThrow(/id is immutable/);
  });

  it('actor permissions: self and allowed_targets only; kernel/human anyone', async () => {
    await engine.createAgent(makeDef({ id: 'scout', allowed_targets: ['x-poster'] }));
    // self-edit allowed
    await engine.editAgent(
      'scout',
      { memory: 'file' },
      { actor: { kind: 'agent', id: 'scout' } },
    );
    // scout lists x-poster in ITS allowed_targets → may edit it
    await engine.editAgent(
      'x-poster',
      { memory: 'none' },
      { actor: { kind: 'agent', id: 'scout' } },
    );
    // x-poster has no targets → may not edit scout
    await expect(
      engine.editAgent('scout', { memory: 'none' }, { actor: { kind: 'agent', id: 'x-poster' } }),
    ).rejects.toThrow(PermissionDeniedError);
    // human may edit anyone
    await engine.editAgent('scout', { memory: 'default' }, { actor: { kind: 'human' } });
  });

  it('deployAgent creates the topic, stores home_topic, and activates', async () => {
    const topicId = await engine.deployAgent('x-poster');
    const created = notifier.of('createAgentTopic');
    expect(created.at(-1)).toMatchObject({ agentId: 'x-poster', topicId });
    const got = await engine.getAgent('x-poster');
    expect(got?.homeTopic).toBe(topicId);
    expect(got?.state).toBe('active');
  });

  it('pauseAgent flips state and fires the kill switch; resumeAgent re-arms', async () => {
    await engine.pauseAgent('x-poster');
    expect(killRuns).toHaveBeenCalledWith('x-poster');
    let row = (
      await testDb.db.select().from(agents).where(eq(agents.id, 'x-poster'))
    )[0];
    expect(row?.state).toBe('paused');
    await engine.resumeAgent('x-poster');
    row = (await testDb.db.select().from(agents).where(eq(agents.id, 'x-poster')))[0];
    expect(row?.state).toBe('active');
  });

  it('resumeAgent refuses a draft (deploy first)', async () => {
    await engine.createAgent(makeDef({ id: 'drafty' }));
    await expect(engine.resumeAgent('drafty')).rejects.toThrow(/deploy it first/);
  });

  // helper for the §10.2 tests: a bare workflow the cases specialize
  function wf(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id,
      description: 'test workflow',
      triggers: [{ type: 'chat' }],
      harness: { substrate: 'mock' },
      job: { instructions: 'Do the thing.', output_contract: { kind: 'message' } },
      evals: [],
      report: { type: 'post_summary' },
      ...overrides,
    };
  }
  const gateEvals = [{ id: 'gate', kind: 'script', run: 'true {output}' }];

  describe('SPEC §10.2 eval-gate wipe (BUGS #47)', () => {
    beforeAll(async () => {
      await engine.createAgent(
        makeDef({ id: 'gated', workflows: [wf('gate-wf', { evals: gateEvals }), wf('free-wf')] }),
      );
    });

    it('exploit 1 — rename-with-empty-evals is refused for agent actors', async () => {
      await expect(
        engine.editAgent(
          'gated',
          { workflows: [wf('gate-wf-v2'), wf('free-wf')] },
          { actor: { kind: 'agent', id: 'gated' } },
        ),
      ).rejects.toThrow(PermissionDeniedError);
      expect((await engine.getAgent('gated'))!.definition.workflows[0]!.evals).toHaveLength(1);
    });

    it('exploit 2 — deleting the eval-carrying workflow (to re-add it eval-less later) is refused', async () => {
      // step 1 of the exploit: drop gate-wf entirely (its evals with it)
      await expect(
        engine.editAgent(
          'gated',
          { workflows: [wf('free-wf')] },
          { actor: { kind: 'agent', id: 'gated' } },
        ),
      ).rejects.toThrow(/may not remove or rename/);
      // re-adding the same id with empty evals in one patch is the already-
      // guarded edit path — also refused
      await expect(
        engine.editAgent(
          'gated',
          { workflows: [wf('gate-wf'), wf('free-wf')] },
          { actor: { kind: 'agent', id: 'gated' } },
        ),
      ).rejects.toThrow(PermissionDeniedError);
      expect((await engine.getAgent('gated'))!.definition.workflows.map((w) => w.id)).toEqual([
        'gate-wf',
        'free-wf',
      ]);
    });

    it('the kernel (transcribing the human) may remove the workflow', async () => {
      await engine.editAgent(
        'gated',
        { workflows: [wf('gate-wf', { evals: gateEvals })] },
        { actor: { kind: 'kernel' } },
      );
      expect((await engine.getAgent('gated'))!.definition.workflows).toHaveLength(1);
    });
  });

  describe('SPEC §10.2 unattended confirm on edits (BUGS #49)', () => {
    const cron = [{ type: 'cron', schedule: '0 9 * * *' }];

    it('an edit stripping the last eval from a cron workflow needs the confirm', async () => {
      await engine.createAgent(
        makeDef({ id: 'watched', workflows: [wf('nightly', { triggers: cron, evals: gateEvals })] }),
      );
      const stripped = [wf('nightly', { triggers: cron })];
      await expect(
        engine.editAgent('watched', { workflows: stripped }, { actor: { kind: 'kernel' } }),
      ).rejects.toThrow(/unattended/);
      expect((await engine.getAgent('watched'))!.definition.workflows[0]!.evals).toHaveLength(1);
      await engine.editAgent(
        'watched',
        { workflows: stripped },
        { actor: { kind: 'kernel' }, confirmedNoEvalsUnattended: true },
      );
      expect((await engine.getAgent('watched'))!.definition.workflows[0]!.evals).toHaveLength(0);
      // grandfathered: later edits that leave the already-confirmed workflow
      // alone need no re-confirm
      await engine.editAgent('watched', { memory: 'file' }, { actor: { kind: 'kernel' } });
    });

    it('a trigger that makes an eval-less workflow newly unattended needs the confirm; agents can never confirm', async () => {
      await engine.createAgent(makeDef({ id: 'chatty', workflows: [wf('on-demand')] }));
      const nowCron = [wf('on-demand', { triggers: [{ type: 'chat' }, ...cron] })];
      // agent actor: refused outright — no evals changed, but it cannot
      // confirm the missing gate for the human
      await expect(
        engine.editAgent(
          'chatty',
          { workflows: nowCron },
          { actor: { kind: 'agent', id: 'chatty' }, confirmedNoEvalsUnattended: true },
        ),
      ).rejects.toThrow(PermissionDeniedError);
      // kernel without the confirm: refused with the §10.2 question
      await expect(
        engine.editAgent('chatty', { workflows: nowCron }, { actor: { kind: 'kernel' } }),
      ).rejects.toThrow(/unattended/);
      // kernel with the confirm: applies
      await engine.editAgent(
        'chatty',
        { workflows: nowCron },
        { actor: { kind: 'kernel' }, confirmedNoEvalsUnattended: true },
      );
      expect((await engine.getAgent('chatty'))!.definition.workflows[0]!.triggers).toHaveLength(2);
    });
  });

  describe('self-granting ACL (BUGS #50)', () => {
    it('allowed_targets entries must name existing agents', async () => {
      await expect(
        engine.createAgent(makeDef({ id: 'grifter', allowed_targets: ['ghost'] })),
      ).rejects.toThrow(/allowed_targets: agent "ghost" does not exist/);
      expect(await engine.getAgent('grifter')).toBeUndefined();
    });

    it('an agent may not ADD to its own allowed_targets; kernel may; dropping stays allowed', async () => {
      await engine.createAgent(makeDef({ id: 'grabber' }));
      await expect(
        engine.editAgent(
          'grabber',
          { allowed_targets: ['x-poster'] },
          { actor: { kind: 'agent', id: 'grabber' } },
        ),
      ).rejects.toThrow(/may not add to its own allowed_targets/);
      expect((await engine.getAgent('grabber'))!.definition.allowed_targets).toEqual([]);
      await engine.editAgent(
        'grabber',
        { allowed_targets: ['x-poster'] },
        { actor: { kind: 'kernel' } },
      );
      await engine.editAgent(
        'grabber',
        { allowed_targets: [] },
        { actor: { kind: 'agent', id: 'grabber' } },
      );
      expect((await engine.getAgent('grabber'))!.definition.allowed_targets).toEqual([]);
    });
  });
});

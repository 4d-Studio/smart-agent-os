import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setSetting } from '../src/config.js';
import { agents, events, reports, runs } from '../src/db/schema.js';
import { createEngine, type Engine } from '../src/engine/engine.js';
import { RecordingNotifier } from '../src/notify/recording.js';
import { routeEvent, type EmittedEvent } from '../src/router/index.js';
import type { RunnerDeps } from '../src/runner/deps.js';
import { enqueueRun, type EnqueueArgs } from '../src/runner/enqueue.js';
import { killAgentRuns, LiveRunRegistry } from '../src/runner/kill.js';
import { runPipeline } from '../src/runner/pipeline.js';
import { recordRun } from '../src/runner/record.js';
import { MockSubstrate } from '../src/substrate/mock/adapter.js';
import { scenarioSchema } from '../src/substrate/mock/scenario.js';
import { makeDef } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';
import { stubStep } from './helpers/step.js';

// SPEC §11 — the event router. BUILD QA-2 scenarios: event chain A→B→C with
// payloads · loop A→B→A blocked + ping · rate-limit trip. Plus matching rules,
// allowed_targets enforcement, and the depth guard.

describe('event router (SPEC §11)', () => {
  let testDb: TestDb;
  let dataDir: string;
  let engine: Engine;
  let engineNotifier: RecordingNotifier;

  beforeAll(async () => {
    testDb = await startTestDb();
    dataDir = await mkdtemp(join(tmpdir(), 'router-test-'));
    engineNotifier = new RecordingNotifier();
    const engineDeps: RunnerDeps = {
      db: testDb.db,
      dataDir,
      notifier: engineNotifier,
      substrateFor: () => new MockSubstrate({ name: 'none', steps: [] }, dataDir),
      registry: new LiveRunRegistry(),
    };
    engine = createEngine({
      db: testDb.db,
      dataDir,
      notifier: engineNotifier,
      killRuns: (id) => killAgentRuns(engineDeps, id),
    });
  }, 180_000);

  afterAll(async () => {
    await testDb.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  // Direct routeEvent harness: enqueue is a spy; guard tests use a fake
  // eventId (the routed-update is a no-op UPDATE then, asserted separately in
  // the full-chain test where real event rows exist).
  function directRouter(notifier: RecordingNotifier) {
    const enqueued: EnqueueArgs[] = [];
    let nextRunId = 100_000;
    const deps = {
      db: testDb.db,
      notifier,
      enqueue: (args: EnqueueArgs) => {
        enqueued.push(args);
        return Promise.resolve(nextRunId++);
      },
    };
    return { deps, enqueued };
  }

  function evt(overrides: Partial<EmittedEvent>): EmittedEvent {
    return {
      eventId: 999_999,
      sourceAgent: 'scout',
      workflowId: 'daily-post',
      on: 'report.success',
      reportId: 999_999,
      sourceRunId: 1,
      chain: [],
      report: { text: 'found a launch' },
      ...overrides,
    };
  }

  describe('matching + guards (direct)', () => {
    beforeAll(async () => {
      await engine.createAgent(makeDef({ id: 'scout' }));
      await engine.deployAgent('scout');
      await engine.createAgent(
        makeDef({
          id: 'relay',
          allowed_targets: ['scout'],
          workflow: { id: 'on-scout' },
          triggers: [{ type: 'agent_event', source: 'scout', on: 'report.success' }],
        }),
      );
      await engine.deployAgent('relay');
      // Enforcement at route time: a row written OUTSIDE the engine (the
      // engine's validation would refuse it) with a trigger on scout but no
      // allowed_targets entry must still never be woken.
      await testDb.db.insert(agents).values({
        id: 'freeloader',
        definition: makeDef({
          id: 'freeloader',
          workflow: { id: 'steal' },
          triggers: [{ type: 'agent_event', source: 'scout', on: 'report.any' }],
        }),
        state: 'active',
      });
    });

    it('wakes matching active agents with the report as payload and the extended chain', async () => {
      const notifier = new RecordingNotifier();
      const { deps, enqueued } = directRouter(notifier);
      // a real source run so the loop guard can resolve chain agents
      const [src] = await testDb.db
        .insert(runs)
        .values({ agentId: 'scout', workflowId: 'daily-post', trigger: { type: 'chat' }, status: 'success' })
        .returning();
      const routed = await routeEvent(deps, evt({ sourceRunId: src!.id }));
      expect(routed).toHaveLength(1);
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]).toMatchObject({
        agentId: 'relay',
        workflowId: 'on-scout',
        chain: [src!.id],
        trigger: {
          type: 'agent_event',
          source: 'scout',
          on: 'report.success',
          payload: { text: 'found a launch' },
        },
      });
      expect(notifier.of('pingGeneral')).toHaveLength(0);
    });

    it('does not wake on a non-matching report status', async () => {
      const notifier = new RecordingNotifier();
      const { deps, enqueued } = directRouter(notifier);
      await routeEvent(deps, evt({ on: 'report.fail' }));
      expect(enqueued).toHaveLength(0); // relay listens for success only
    });

    it('never wakes an agent whose allowed_targets does not list the source', async () => {
      const notifier = new RecordingNotifier();
      const { deps, enqueued } = directRouter(notifier);
      const [src] = await testDb.db
        .insert(runs)
        .values({ agentId: 'scout', workflowId: 'daily-post', trigger: { type: 'chat' }, status: 'success' })
        .returning();
      await routeEvent(deps, evt({ sourceRunId: src!.id }));
      // relay woken; freeloader (report.any, but not allowed) skipped
      expect(enqueued.map((e) => e.agentId)).toEqual(['relay']);
    });

    it('does not wake a paused agent', async () => {
      await engine.pauseAgent('relay');
      const notifier = new RecordingNotifier();
      const { deps, enqueued } = directRouter(notifier);
      await routeEvent(deps, evt({}));
      expect(enqueued).toHaveLength(0);
      await engine.resumeAgent('relay');
    });

    it('blocks when the chain is at router.max_chain_depth and pings #General', async () => {
      const notifier = new RecordingNotifier();
      const { deps, enqueued } = directRouter(notifier);
      // default max depth 5: 4 upstream runs + the source run = 5; the
      // downstream run would be number 6 → block
      await routeEvent(deps, evt({ chain: [11, 12, 13, 14], sourceRunId: 15 }));
      expect(enqueued).toHaveLength(0);
      const pings = notifier.of('pingGeneral');
      expect(pings).toHaveLength(1);
      expect(pings[0]!.text).toContain('event chain blocked');
      expect(pings[0]!.text).toContain('max_chain_depth');
    });

    it('rate guard: wakes over router.max_wakes_per_agent_per_hour are SKIPPED (not queued) + pinged', async () => {
      await setSetting(testDb.db, 'router.max_wakes_per_agent_per_hour', 2);
      // two event-triggered wakes of relay within the hour already on the books
      await testDb.db.insert(runs).values([
        {
          agentId: 'relay',
          workflowId: 'on-scout',
          trigger: { type: 'agent_event', source: 'scout', on: 'report.success' },
          status: 'success',
        },
        {
          agentId: 'relay',
          workflowId: 'on-scout',
          trigger: { type: 'agent_event', source: 'scout', on: 'report.success' },
          status: 'queued',
        },
      ]);
      const notifier = new RecordingNotifier();
      const { deps, enqueued } = directRouter(notifier);
      const [src] = await testDb.db
        .insert(runs)
        .values({ agentId: 'scout', workflowId: 'daily-post', trigger: { type: 'chat' }, status: 'success' })
        .returning();
      await routeEvent(deps, evt({ sourceRunId: src!.id }));
      expect(enqueued).toHaveLength(0);
      const pings = notifier.of('pingGeneral');
      expect(pings).toHaveLength(1);
      expect(pings[0]!.text).toContain('wake rate limit');
      expect(pings[0]!.text).toContain('skipping');
      await setSetting(testDb.db, 'router.max_wakes_per_agent_per_hour', 10);
      await testDb.db
        .delete(runs)
        .where(inArray(runs.status, ['queued'])); // don't leak the fake queued run
    });

    // BUGS #59 — every #General ping honors telegram.general_topic_pings;
    // the guard itself still blocks, just silently.
    it('guard pings honor telegram.general_topic_pings', async () => {
      await setSetting(testDb.db, 'telegram.general_topic_pings', false);
      try {
        const notifier = new RecordingNotifier();
        const { deps, enqueued } = directRouter(notifier);
        await routeEvent(deps, evt({ chain: [11, 12, 13, 14], sourceRunId: 15 }));
        expect(enqueued).toHaveLength(0); // depth guard still blocks
        expect(notifier.of('pingGeneral')).toHaveLength(0); // …silently
      } finally {
        await setSetting(testDb.db, 'telegram.general_topic_pings', true);
      }
    });

    // BUGS #51 — a guard/ping failure must cost ONE match, never strand the
    // remaining matches of the event.
    it('a failing guard ping strands only its own match', async () => {
      const eventTrigger = [{ type: 'agent_event', source: 'scout', on: 'report.success' }];
      await engine.createAgent(
        makeDef({
          id: 'looper',
          allowed_targets: ['scout'],
          workflow: { id: 'loop-wf' },
          triggers: eventTrigger,
        }),
      );
      await engine.deployAgent('looper');
      await engine.createAgent(
        makeDef({
          id: 'bystander',
          allowed_targets: ['scout'],
          workflow: { id: 'clean-wf' },
          triggers: eventTrigger,
        }),
      );
      await engine.deployAgent('bystander');
      // looper already ran in this chain → loop guard fires and its ping THROWS
      const [looperRun] = await testDb.db
        .insert(runs)
        .values({ agentId: 'looper', workflowId: 'loop-wf', trigger: { type: 'chat' }, status: 'success' })
        .returning();
      const [src] = await testDb.db
        .insert(runs)
        .values({ agentId: 'scout', workflowId: 'daily-post', trigger: { type: 'chat' }, status: 'success' })
        .returning();
      const notifier = new (class extends RecordingNotifier {
        override pingGeneral(): Promise<void> {
          return Promise.reject(new Error('telegram down'));
        }
      })();
      const { deps, enqueued } = directRouter(notifier);
      const routed = await routeEvent(
        deps,
        evt({ chain: [looperRun!.id], sourceRunId: src!.id }),
      );
      // looper's match died on its guard ping; relay and bystander still woke
      expect(enqueued.map((e) => e.agentId).sort()).toEqual(['bystander', 'relay']);
      expect(routed).toHaveLength(2);
      await engine.pauseAgent('looper');
      await engine.pauseAgent('bystander'); // keep later tests' matches stable
    });
  });

  // Full-pipeline chain: recordRun emits the event, the router enqueues the
  // downstream run, the test's send loop plays Inngest.
  describe('event chains through the real pipeline (BUILD QA-2)', () => {
    function pipelineHarness(mock: MockSubstrate, notifier: RecordingNotifier) {
      const queue: number[] = [];
      const deps: RunnerDeps = {
        db: testDb.db,
        dataDir,
        notifier,
        substrateFor: () => mock,
        registry: new LiveRunRegistry(),
        send: (event) => {
          queue.push((event.data).runId);
          return Promise.resolve();
        },
      };
      const drain = async (): Promise<void> => {
        while (queue.length > 0) {
          const runId = queue.shift()!;
          await runPipeline(deps, runId, stubStep());
        }
      };
      return { deps, queue, drain };
    }

    it('A→B→C: payloads delivered, chains recorded, events.routed updated, status says who woke whom', async () => {
      await engine.createAgent(
        makeDef({
          id: 'sink',
          allowed_targets: ['relay'],
          workflow: { id: 'on-relay' },
          triggers: [{ type: 'agent_event', source: 'relay', on: 'report.any' }],
        }),
      );
      await engine.deployAgent('sink');

      const mock = new MockSubstrate(
        scenarioSchema.parse({
          name: 'chain',
          steps: [
            { call: 'execute', agentId: 'scout', behavior: { kind: 'output', output: 'scout saw a launch' } },
            { call: 'execute', agentId: 'relay', behavior: { kind: 'output', output: 'relay processed it' } },
            { call: 'execute', agentId: 'sink', behavior: { kind: 'output', output: 'sink archived it' } },
          ],
        }),
        dataDir,
      );
      const notifier = new RecordingNotifier();
      const { deps, drain } = pipelineHarness(mock, notifier);

      const scoutRunId = await enqueueRun(
        { db: testDb.db, notifier, send: deps.send! },
        { agentId: 'scout', workflowId: 'daily-post', trigger: { type: 'chat', payload: 'go' } },
      );
      await drain();

      const chainRuns = await testDb.db
        .select()
        .from(runs)
        .where(inArray(runs.agentId, ['scout', 'relay', 'sink']))
        .orderBy(asc(runs.id));
      const scoutRun = chainRuns.find((r) => r.id === scoutRunId)!;
      // this test's runs are the LAST per agent (earlier tests created others)
      const relayRun = chainRuns.filter((r) => r.agentId === 'relay').at(-1)!;
      const sinkRun = chainRuns.filter((r) => r.agentId === 'sink').at(-1)!;

      expect(scoutRun.status).toBe('success');
      expect(relayRun.status).toBe('success');
      expect(sinkRun.status).toBe('success');

      // chain ancestry: B carries [A], C carries [A, B]
      expect(relayRun.chain).toEqual([scoutRun.id]);
      expect(sinkRun.chain).toEqual([scoutRun.id, relayRun.id]);

      // the report travels as the downstream trigger payload
      const relayTrigger = relayRun.trigger as {
        type: string;
        source: string;
        payload: { agentId: string; status: string; text: string };
      };
      expect(relayTrigger.type).toBe('agent_event');
      expect(relayTrigger.source).toBe('scout');
      expect(relayTrigger.payload.agentId).toBe('scout');
      expect(relayTrigger.payload.status).toBe('success');
      expect(relayTrigger.payload.text).toContain('contract satisfied');
      const sinkTrigger = sinkRun.trigger as { source: string; payload: { agentId: string } };
      expect(sinkTrigger.source).toBe('relay');
      expect(sinkTrigger.payload.agentId).toBe('relay');

      // events.routed points at the downstream runs
      const scoutEvents = await testDb.db
        .select()
        .from(events)
        .where(eq(events.sourceAgent, 'scout'))
        .orderBy(asc(events.id));
      expect(scoutEvents.at(-1)!.routed).toEqual([relayRun.id]);
      const relayEvents = await testDb.db
        .select()
        .from(events)
        .where(eq(events.sourceAgent, 'relay'))
        .orderBy(asc(events.id));
      expect(relayEvents.at(-1)!.routed).toEqual([sinkRun.id]);

      // Telegram status names the waker (SPEC §11)
      const statuses = notifier.of('postRunStatus').map((r) => r.text);
      expect(statuses).toContain("▶ running on-scout — woken by scout's report…");
      expect(statuses).toContain("▶ running on-relay — woken by relay's report…");
    });

    // review finding: Record runs inside a durable step — a replay after a
    // partial failure must not mint duplicate reports/events or double-wake.
    it('a replayed Record is idempotent: one report, one event, one downstream wake', async () => {
      const notifier = new RecordingNotifier();
      const sent: number[] = [];
      const recordDeps = {
        db: testDb.db,
        notifier,
        send: (event: { name: string; data: { runId: number } }) => {
          sent.push(event.data.runId);
          return Promise.resolve() as Promise<unknown>;
        },
      };
      const [run] = await testDb.db
        .insert(runs)
        .values({ agentId: 'scout', workflowId: 'daily-post', trigger: { type: 'chat' }, status: 'running' })
        .returning();
      const args = {
        runId: run!.id,
        agentId: 'scout',
        workflowId: 'daily-post',
        reportType: 'post_summary',
        homeTopic: null,
        outcome: {
          status: 'success' as const,
          reportStatus: 'success' as const,
          text: 'done',
          artifacts: [],
          costUsd: 0.01,
          attemptCount: 1,
        },
      };
      await recordRun(recordDeps, args);
      await recordRun(recordDeps, args); // the step replay

      const reportRows = await testDb.db.select().from(reports).where(eq(reports.runId, run!.id));
      expect(reportRows).toHaveLength(1);
      const eventRows = await testDb.db.select().from(events).where(eq(events.reportId, reportRows[0]!.id));
      expect(eventRows).toHaveLength(1);
      // relay was woken exactly once, and routed points at exactly that run
      const relayWakes = await testDb.db
        .select()
        .from(runs)
        .where(eq(runs.agentId, 'relay'))
        .then((rows) => rows.filter((r) => (r.chain as number[]).includes(run!.id)));
      expect(relayWakes).toHaveLength(1);
      expect(eventRows[0]!.routed).toEqual([relayWakes[0]!.id]);
      expect(sent).toHaveLength(1);
    });

    it('loop A→B→A: blocked + pinged; A runs exactly once', async () => {
      // allowed_targets must name EXISTING agents (BUGS #50), so the circular
      // pair is built in two steps: ping-agent starts chat-only, pong-agent
      // references it, then the kernel closes the loop with an edit (the
      // §10.2 confirm covers the newly-unattended eval-less workflow).
      await engine.createAgent(
        makeDef({ id: 'ping-agent', workflow: { id: 'ping-wf' }, triggers: [{ type: 'chat' }] }),
      );
      await engine.deployAgent('ping-agent');
      await engine.createAgent(
        makeDef({
          id: 'pong-agent',
          allowed_targets: ['ping-agent'],
          workflow: { id: 'pong-wf' },
          triggers: [{ type: 'agent_event', source: 'ping-agent', on: 'report.any' }],
        }),
      );
      await engine.deployAgent('pong-agent');
      const pingFull = makeDef({
        id: 'ping-agent',
        allowed_targets: ['pong-agent'],
        workflow: { id: 'ping-wf' },
        triggers: [{ type: 'chat' }, { type: 'agent_event', source: 'pong-agent', on: 'report.any' }],
      });
      await engine.editAgent(
        'ping-agent',
        { allowed_targets: ['pong-agent'], workflows: pingFull['workflows'] },
        { actor: { kind: 'kernel' }, confirmedNoEvalsUnattended: true },
      );

      const mock = new MockSubstrate(
        scenarioSchema.parse({
          name: 'loop',
          steps: [
            { call: 'execute', agentId: 'ping-agent', behavior: { kind: 'output', output: 'ping' } },
            { call: 'execute', agentId: 'pong-agent', behavior: { kind: 'output', output: 'pong' } },
            // NO second ping-agent step: if the loop guard fails, the mock
            // throws MockScenarioExhaustedError and the run count betrays it.
          ],
        }),
        dataDir,
      );
      const notifier = new RecordingNotifier();
      const { deps, drain } = pipelineHarness(mock, notifier);

      await enqueueRun(
        { db: testDb.db, notifier, send: deps.send! },
        { agentId: 'ping-agent', workflowId: 'ping-wf', trigger: { type: 'chat', payload: 'go' } },
      );
      await drain();

      const pingRuns = await testDb.db.select().from(runs).where(eq(runs.agentId, 'ping-agent'));
      const pongRuns = await testDb.db.select().from(runs).where(eq(runs.agentId, 'pong-agent'));
      expect(pingRuns).toHaveLength(1); // NOT woken a second time
      expect(pongRuns).toHaveLength(1);
      const loopPings = notifier.of('pingGeneral').filter((p) => p.text.includes('event loop blocked'));
      expect(loopPings).toHaveLength(1);
      expect(loopPings[0]!.text).toContain('ping-agent already ran in this chain');
    });
  });
});

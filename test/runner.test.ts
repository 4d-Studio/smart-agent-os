import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { agents, attempts, events, reports, runs } from '../src/db/schema.js';
import { createEngine } from '../src/engine/engine.js';
import { RecordingNotifier } from '../src/notify/recording.js';
import { enqueueRun } from '../src/runner/enqueue.js';
import type { RunnerDeps } from '../src/runner/deps.js';
import { killAgentRuns, LiveRunRegistry } from '../src/runner/kill.js';
import { recordCrash, runPipeline } from '../src/runner/pipeline.js';
import { reconcileStaleRuns } from '../src/runner/reconcile.js';
import { MockSubstrate } from '../src/substrate/mock/adapter.js';
import { scenarioSchema, type MockScenario } from '../src/substrate/mock/scenario.js';
import type { Substrate } from '../src/substrate/types.js';
import { makeDef, type DefOverrides } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';
import { stubStep } from './helpers/step.js';

describe('runner v1 — full pipeline over mock substrate (SPEC §9, BUILD QA-2 M1 subset)', () => {
  let testDb: TestDb;
  let dataDir: string;

  beforeAll(async () => {
    testDb = await startTestDb();
    dataDir = await mkdtemp(join(tmpdir(), 'runner-test-'));
  }, 120_000);

  afterAll(async () => {
    await testDb.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  interface Ctx {
    deps: RunnerDeps;
    notifier: RecordingNotifier;
    mock: MockSubstrate;
    agentId: string;
    enqueue: (trigger?: Record<string, unknown>) => Promise<number>;
  }

  async function setup(agentId: string, steps: unknown[], defOverrides: DefOverrides = {}): Promise<Ctx> {
    const scenario: MockScenario = scenarioSchema.parse({ name: agentId, steps });
    const mock = new MockSubstrate(scenario, dataDir);
    const notifier = new RecordingNotifier();
    const registry = new LiveRunRegistry();
    const deps: RunnerDeps = {
      db: testDb.db,
      dataDir,
      notifier,
      substrateFor: () => mock,
      registry,
    };
    const engine = createEngine({
      db: testDb.db,
      dataDir,
      notifier,
      killRuns: (id) => killAgentRuns(deps, id),
    });
    await engine.createAgent(makeDef({ id: agentId, ...defOverrides }));
    await engine.deployAgent(agentId);
    return {
      deps,
      notifier,
      mock,
      agentId,
      enqueue: (trigger = { type: 'chat', payload: 'do your job' }) =>
        enqueueRun(
          { db: testDb.db, notifier, send: () => Promise.resolve() },
          {
            agentId,
            workflowId: 'daily-post',
            trigger,
          },
        ),
    };
  }

  async function runRow(runId: number) {
    return (await testDb.db.select().from(runs).where(eq(runs.id, runId)))[0];
  }
  async function reportRows(runId: number) {
    return testDb.db.select().from(reports).where(eq(reports.runId, runId));
  }
  async function attemptRows(runId: number) {
    return testDb.db.select().from(attempts).where(eq(attempts.runId, runId)).orderBy(asc(attempts.index));
  }

  it('happy path: artifact contract → success report, event, notifications', async () => {
    const ctx = await setup(
      'artifact-agent',
      [
        {
          call: 'execute',
          behavior: {
            kind: 'artifact',
            path: 'out/tweet.md',
            content: 'Ship day.',
            output: 'Drafted and saved the tweet.',
            costUsd: 0.05,
          },
        },
      ],
      { output_contract: { kind: 'artifact', path: 'workspace/out/tweet.md' } },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());

    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'success', attemptCount: 1, costUsd: '0.050000' });
    expect(run?.finishedAt).toBeTruthy();
    expect(run?.transcriptPath).toBeTruthy();

    // the artifact really exists inside the agent home
    const artifact = await readFile(
      join(dataDir, 'agents', 'artifact-agent', 'workspace', 'out', 'tweet.md'),
      'utf8',
    );
    expect(artifact).toBe('Ship day.');

    const atts = await attemptRows(runId);
    expect(atts).toHaveLength(1);
    expect(atts[0]?.sessionRef).toBeTruthy();

    const reps = await reportRows(runId);
    expect(reps).toHaveLength(1);
    expect(reps[0]).toMatchObject({
      status: 'success',
      type: 'post_summary',
      artifacts: ['agents/artifact-agent/workspace/out/tweet.md'],
    });

    const evts = await testDb.db.select().from(events).where(eq(events.reportId, reps[0]!.id));
    expect(evts[0]).toMatchObject({ sourceAgent: 'artifact-agent', on: 'report.success' });

    expect(ctx.notifier.of('postRunStatus')[0]?.text).toBe('▶ running daily-post…');
    // BUGS #61 — the final in-place edit carries the run's cost (SPEC §9).
    expect(ctx.notifier.of('editRunStatus')[0]?.text).toBe('daily-post — success — $0.05');
    expect(ctx.notifier.of('postReport')[0]?.text).toContain('✅ artifact-agent · daily-post — success');
    expect(ctx.notifier.of('pingGeneral')).toHaveLength(0);
  });

  it('happy path: structured contract validates against the workflow schema', async () => {
    const ctx = await setup(
      'structured-agent',
      [{ call: 'execute', behavior: { kind: 'output', output: '{"tweet":"hello","tags":["ship"]}' } }],
      {
        output_contract: {
          kind: 'structured',
          schema: {
            type: 'object',
            required: ['tweet'],
            properties: { tweet: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
          },
        },
      },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());
    expect((await runRow(runId))?.status).toBe('success');
    expect((await reportRows(runId))[0]?.status).toBe('success');
  });

  it('happy path: message contract carries the message into the report', async () => {
    const ctx = await setup('message-agent', [
      { call: 'execute', behavior: { kind: 'output', output: 'Posted the daily tweet at 9am.' } },
    ]);
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());
    expect((await runRow(runId))?.status).toBe('success');
    expect((await reportRows(runId))[0]?.text).toContain('Posted the daily tweet at 9am.');
  });

  it('crash in Execute → infra retry with backoff → success', async () => {
    const ctx = await setup('retry-agent', [
      { call: 'execute', behavior: { kind: 'crash', message: 'api down' } },
      { call: 'execute', behavior: { kind: 'output', output: 'second try worked' } },
    ]);
    const runId = await ctx.enqueue();
    const step = stubStep();
    await runPipeline(ctx.deps, runId, step);

    const run = await runRow(runId);
    expect(run?.status).toBe('success');
    expect(run?.attemptCount).toBe(2);
    const atts = await attemptRows(runId);
    expect(atts).toHaveLength(2);
    expect(atts[0]?.output).toMatchObject({ error: 'api down' });
    expect(atts[1]?.sessionRef).toBeTruthy();
    expect(step.sleeps).toEqual([{ name: 'backoff-1', ms: 1000 }]);
  });

  it('crash with side_effects: true → NO retry, failure report with escalation', async () => {
    const ctx = await setup(
      'sideeffect-agent',
      [{ call: 'execute', behavior: { kind: 'crash', message: 'died mid-post' } }],
      { harness: { side_effects: true } },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());

    // at-most-once: exactly one execute call ever reached the substrate
    expect(ctx.mock.calls.filter((c) => c.call === 'execute')).toHaveLength(1);
    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'fail', attemptCount: 1 });
    const rep = (await reportRows(runId))[0];
    expect(rep?.status).toBe('fail');
    expect(rep?.text).toContain('ESCALATION');
    expect(rep?.text).toContain('at-most-once');
    expect(ctx.notifier.of('pingGeneral')).toHaveLength(1);
  });

  it('malformed output → structured contract fail → failure report + #General ping', async () => {
    const ctx = await setup(
      'malformed-agent',
      [{ call: 'execute', behavior: { kind: 'malformed' } }],
      {
        output_contract: {
          kind: 'structured',
          schema: { type: 'object', required: ['tweet'], properties: { tweet: { type: 'string' } } },
        },
      },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());

    const run = await runRow(runId);
    expect(run?.status).toBe('fail');
    expect(run?.error).toContain('not valid JSON');
    const rep = (await reportRows(runId))[0];
    expect(rep?.status).toBe('fail');
    expect(rep?.text).toContain('Output contract failed');
    // BUGS #58 — a check fail is "report + escalation" (SPEC §9 stage 4):
    // the report carries the marker and the ping says it needs attention.
    expect(rep?.text).toContain('ESCALATION');
    expect(ctx.notifier.of('postReport')[0]?.text).toContain('⚠️ escalation');
    expect(ctx.notifier.of('pingGeneral')).toHaveLength(1);
    expect(ctx.notifier.of('pingGeneral')[0]?.text).toContain('needs attention');
  });

  it('concurrent runs on one agent both complete independently', async () => {
    const ctx = await setup('concurrent-agent', [
      { call: 'execute', behavior: { kind: 'hang', delayMs: 30, output: 'first done' } },
      { call: 'execute', behavior: { kind: 'output', output: 'second done' } },
    ]);
    const runA = await ctx.enqueue();
    const runB = await ctx.enqueue();
    await Promise.all([
      runPipeline(ctx.deps, runA, stubStep()),
      runPipeline(ctx.deps, runB, stubStep()),
    ]);
    expect((await runRow(runA))?.status).toBe('success');
    expect((await runRow(runB))?.status).toBe('success');
    const [attA, attB] = [await attemptRows(runA), await attemptRows(runB)];
    expect(attA[0]?.sessionRef).not.toBe(attB[0]?.sessionRef);
    expect(await reportRows(runA)).toHaveLength(1);
    expect(await reportRows(runB)).toHaveLength(1);
  });

  it('kill during a hang → status killed + report recorded', async () => {
    const ctx = await setup('hang-agent', [
      { call: 'execute', behavior: { kind: 'hang' } }, // hangs until killed
    ]);
    const runId = await ctx.enqueue();
    const pipeline = runPipeline(ctx.deps, runId, stubStep());
    await vi.waitFor(() => {
      expect(ctx.mock.calls.some((c) => c.call === 'execute')).toBe(true);
    });

    await killAgentRuns(ctx.deps, ctx.agentId);
    await pipeline;

    const run = await runRow(runId);
    expect(run?.status).toBe('killed');
    const rep = (await reportRows(runId))[0];
    expect(rep?.status).toBe('fail');
    expect(rep?.text).toContain('killed');
    expect(ctx.notifier.of('postReport').at(-1)?.text).toContain('⛔');
    // no retry happened after the kill
    expect(ctx.mock.calls.filter((c) => c.call === 'execute')).toHaveLength(1);
  });

  it('kill cancels queued runs with a Record pass; a late pipeline start skips them', async () => {
    const ctx = await setup('queued-agent', []);
    const runId = await ctx.enqueue();
    await killAgentRuns(ctx.deps, ctx.agentId);

    const run = await runRow(runId);
    expect(run?.status).toBe('killed');
    const reps = await reportRows(runId);
    expect(reps).toHaveLength(1);
    expect(reps[0]?.text).toContain('killed by user before it started');

    // the Inngest event may still arrive later — the pipeline must not double-record
    await runPipeline(ctx.deps, runId, stubStep());
    expect(await reportRows(runId)).toHaveLength(1);
    expect(ctx.mock.calls).toHaveLength(0);
  });

  // regression: BUGS.md #18 — the kill filter omitted 'judging', so a run
  // mid-Judge survived /pause and its worker session was never substrate.killed.
  it('kill reaches a run in judging status and kills its attempt session refs', async () => {
    const ctx = await setup('judging-agent', []);
    const runId = await ctx.enqueue();
    // simulate a pipeline mid-Judge (evals running): status + attempt with ref
    await testDb.db
      .update(runs)
      .set({ status: 'judging', startedAt: new Date() })
      .where(eq(runs.id, runId));
    await testDb.db
      .insert(attempts)
      .values({ runId, index: 1, sessionRef: 'judging-ref-1', startedAt: new Date() });

    await killAgentRuns(ctx.deps, ctx.agentId);

    expect((await runRow(runId))?.status).toBe('killed');
    const killedRefs = ctx.mock.calls.filter((c) => c.call === 'kill').map((c) => c.sessionRef);
    expect(killedRefs).toContain('judging-ref-1');
  });

  // regression: BUGS.md #18 — TOCTOU between kill and arm. Order A (kill wins
  // while queued) is covered above; this is order B: arm claims the row first,
  // the kill lands before the pipeline registered — the run must still end
  // killed with EXACTLY ONE report.
  it('kill racing arm (arm claims first) still ends killed with exactly one report', async () => {
    const ctx = await setup('race-agent', [
      { call: 'execute', behavior: { kind: 'output', output: 'done anyway' } },
    ]);
    const runId = await ctx.enqueue();
    // gate the pipeline right after the arm step completes (claimed, not yet registered)
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => (releaseGate = resolve));
    const step = stubStep();
    const baseRun = step.run.bind(step);
    step.run = async (name, fn) => {
      const res = await baseRun(name, fn);
      if (name === 'arm') await gate;
      return res;
    };
    const pipeline = runPipeline(ctx.deps, runId, step);
    await vi.waitFor(async () => {
      expect((await runRow(runId))?.status).toBe('running');
    });

    await killAgentRuns(ctx.deps, ctx.agentId); // sees a claimed row, no registry entry yet
    releaseGate();
    await pipeline;

    expect((await runRow(runId))?.status).toBe('killed');
    const reps = await reportRows(runId);
    expect(reps).toHaveLength(1);
    expect(reps[0]?.status).toBe('fail');
  });

  // regression: BUGS.md #30 — recordCrash's killed path recorded costUsd: 0,
  // losing whatever the run had already burned across its attempts.
  it('recordCrash on a killed run records the cost accrued across attempts', async () => {
    const ctx = await setup('killed-cost-agent', []);
    const runId = await ctx.enqueue();
    await testDb.db
      .update(runs)
      .set({ status: 'running', startedAt: new Date(), attemptCount: 2 })
      .where(eq(runs.id, runId));
    await testDb.db.insert(attempts).values([
      { runId, index: 1, sessionRef: 'kc-1', costUsd: '0.040000', startedAt: new Date() },
      { runId, index: 2, sessionRef: 'kc-2', costUsd: '0.025000', startedAt: new Date() },
    ]);
    await testDb.db.update(runs).set({ status: 'killed' }).where(eq(runs.id, runId));

    await recordCrash(ctx.deps, runId, new Error('killed mid-flight'));

    const run = await runRow(runId);
    expect(run?.status).toBe('killed');
    expect(run?.costUsd).toBe('0.065000');
    const rep = (await reportRows(runId))[0];
    expect(rep?.status).toBe('fail');
    expect(rep?.metrics).toMatchObject({ costUsd: 0.065 });
  });

  // regression: BUGS.md #31 — killAgentRuns resolved ONE substrate (from the
  // first live run) and killed every ref on it; runs on another workflow's
  // substrate were never killed there.
  it("killAgentRuns kills each run's refs on that run's OWN workflow substrate", async () => {
    const agentId = 'multi-substrate-agent';
    const mock = new MockSubstrate(scenarioSchema.parse({ name: agentId, steps: [] }), dataDir);
    const ccKilled: string[] = [];
    const fakeClaude = {
      kill: (ref: string) => {
        ccKilled.push(ref);
        return Promise.resolve();
      },
    } as unknown as Substrate;
    const notifier = new RecordingNotifier();
    const deps: RunnerDeps = {
      db: testDb.db,
      dataDir,
      notifier,
      substrateFor: (name) => (name === 'mock' ? mock : fakeClaude),
      registry: new LiveRunRegistry(),
    };
    const def = makeDef({ id: agentId });
    (def.workflows as Record<string, unknown>[]).push({
      id: 'cc-post',
      description: 'A claude-code workflow on the same agent.',
      triggers: [{ type: 'chat' }],
      harness: { substrate: 'claude-code' },
      job: { instructions: 'post it', output_contract: { kind: 'message' } },
      report: { type: 'post_summary' },
    });
    const engine = createEngine({
      db: testDb.db,
      dataDir,
      notifier,
      killRuns: (id) => killAgentRuns(deps, id),
    });
    await engine.createAgent(def);
    await engine.deployAgent(agentId);
    const enq = (workflowId: string) =>
      enqueueRun(
        { db: testDb.db, notifier, send: () => Promise.resolve() },
        { agentId, workflowId, trigger: { type: 'chat' } },
      );
    const mockRun = await enq('daily-post');
    const ccRun = await enq('cc-post');
    for (const id of [mockRun, ccRun]) {
      await testDb.db
        .update(runs)
        .set({ status: 'running', startedAt: new Date() })
        .where(eq(runs.id, id));
    }
    await testDb.db.insert(attempts).values([
      { runId: mockRun, index: 1, sessionRef: 'mock-ref', startedAt: new Date() },
      { runId: ccRun, index: 1, sessionRef: 'cc-ref', startedAt: new Date() },
    ]);

    await killAgentRuns(deps, agentId);

    expect((await runRow(mockRun))?.status).toBe('killed');
    expect((await runRow(ccRun))?.status).toBe('killed');
    const mockKilled = mock.calls.filter((c) => c.call === 'kill').map((c) => c.sessionRef);
    expect(mockKilled).toEqual(['mock-ref']);
    expect(ccKilled).toEqual(['cc-ref']);
  });

  // regression: BUGS.md #23 — an in-flight event could still run a paused
  // agent; arm must refuse (row killed for bookkeeping, nothing recorded).
  it('arm refuses a queued run for a paused agent — nothing executed or recorded', async () => {
    const ctx = await setup('paused-arm-agent', []);
    const runId = await ctx.enqueue();
    await testDb.db.update(agents).set({ state: 'paused' }).where(eq(agents.id, ctx.agentId));
    await runPipeline(ctx.deps, runId, stubStep());

    const run = await runRow(runId);
    expect(run?.status).toBe('killed');
    expect(run?.error).toContain('paused');
    expect(await reportRows(runId)).toHaveLength(0);
    expect(ctx.mock.calls).toHaveLength(0);
    expect(ctx.notifier.of('postRunStatus')).toHaveLength(0);
  });

  // regression: BUGS.md #21 — runs stranded non-terminal by a crash rotted
  // forever; boot reconciliation fails stale ones with a crash report.
  it('boot reconciliation fails stale non-terminal runs and leaves fresh ones alone', async () => {
    const ctx = await setup('stale-agent', []);
    const staleQueued = await ctx.enqueue();
    const staleRunning = await ctx.enqueue();
    const freshQueued = await ctx.enqueue();
    const old = new Date(Date.now() - 3 * 60 * 60_000); // 3h > runner.stale_run_minutes (120)
    await testDb.db.update(runs).set({ createdAt: old }).where(eq(runs.id, staleQueued));
    await testDb.db
      .update(runs)
      .set({ status: 'running', createdAt: old, startedAt: old })
      .where(eq(runs.id, staleRunning));

    const reconciled = await reconcileStaleRuns(ctx.deps);

    expect([...reconciled].sort()).toEqual([staleQueued, staleRunning].sort());
    expect((await runRow(staleQueued))?.status).toBe('fail');
    expect((await runRow(staleRunning))?.status).toBe('fail');
    expect((await reportRows(staleRunning))[0]?.text).toContain('presumed lost');
    expect((await runRow(freshQueued))?.status).toBe('queued');
    expect(await reportRows(freshQueued)).toHaveLength(0);
  });

  it('a crash outside Execute still records a failure report (Record always runs)', async () => {
    const ctx = await setup('soulless-agent', [
      { call: 'execute', behavior: { kind: 'output', output: 'never reached' } },
    ]);
    const runId = await ctx.enqueue();
    // sabotage Assemble: remove the agent home so SOUL.md can't be read
    await rm(join(dataDir, 'agents', 'soulless-agent'), { recursive: true, force: true });
    await runPipeline(ctx.deps, runId, stubStep());

    const run = await runRow(runId);
    expect(run?.status).toBe('fail');
    const rep = (await reportRows(runId))[0];
    expect(rep?.status).toBe('fail');
    expect(rep?.text).toContain('Run crashed');
  });

  // SPEC §16 memory + SPEC §14 skills pointer in the pipeline.
  describe('memory + skills in the pipeline (SPEC §16, §14)', () => {
    interface Ingested {
      agentId: string;
      choice: string;
      messages: { role: string; content: string }[];
    }

    function spyMemory(ingested: Ingested[], opts: { failIngest?: boolean } = {}) {
      return {
        resolve: () => Promise.resolve('file' as const),
        context: () => Promise.resolve('remembered: yesterday’s post flopped'),
        ingest: (agentId: string, choice: string, messages: Ingested['messages']) => {
          if (opts.failIngest === true) return Promise.reject(new Error('memory backend down'));
          ingested.push({ agentId, choice, messages });
          return Promise.resolve();
        },
        query: () => Promise.resolve(''),
      };
    }

    it('Assemble injects memory context after the soul + the skills pointer; Record ingests the exchange', async () => {
      const ctx = await setup('memory-agent', [
        { call: 'execute', behavior: { kind: 'output', output: 'posted the tweet' } },
      ]);
      const ingested: Ingested[] = [];
      ctx.deps.memory = spyMemory(ingested);

      const runId = await ctx.enqueue();
      await runPipeline(ctx.deps, runId, stubStep());
      expect((await runRow(runId))?.status).toBe('success');

      const exec = ctx.mock.calls.find((c) => c.call === 'execute');
      expect(exec?.systemPrompt?.startsWith('# SOUL — memory-agent')).toBe(true);
      expect(exec?.systemPrompt).toContain('## Memory\n\nremembered: yesterday’s post flopped');
      expect(exec?.systemPrompt).toContain('## Skills');
      expect(exec?.systemPrompt).toContain(join(dataDir, 'skills'));

      expect(ingested).toHaveLength(1);
      expect(ingested[0]?.agentId).toBe('memory-agent');
      expect(ingested[0]?.choice).toBe('default'); // makeDef leaves memory at the default
      expect(ingested[0]?.messages[0]?.role).toBe('user');
      expect(ingested[0]?.messages[0]?.content).toContain('daily-post');
      expect(ingested[0]?.messages[0]?.content).toContain('Draft the tweet and save it.');
      expect(ingested[0]?.messages.at(-1)).toMatchObject({ role: 'assistant' });
      expect(ingested[0]?.messages.at(-1)?.content).toContain('posted the tweet');
    });

    it('without a memory service the pipeline still gets the skills pointer and runs green', async () => {
      const ctx = await setup('memoryless-agent', [
        { call: 'execute', behavior: { kind: 'output', output: 'done' } },
      ]);
      const runId = await ctx.enqueue();
      await runPipeline(ctx.deps, runId, stubStep());
      expect((await runRow(runId))?.status).toBe('success');
      const exec = ctx.mock.calls.find((c) => c.call === 'execute');
      expect(exec?.systemPrompt).toContain('## Skills');
      expect(exec?.systemPrompt).not.toContain('## Memory');
    });

    it('a memory ingest failure never fails an already-recorded run', async () => {
      const ctx = await setup('flaky-memory-agent', [
        { call: 'execute', behavior: { kind: 'output', output: 'ok' } },
      ]);
      ctx.deps.memory = spyMemory([], { failIngest: true });
      const runId = await ctx.enqueue();
      await runPipeline(ctx.deps, runId, stubStep());
      expect((await runRow(runId))?.status).toBe('success');
      expect(await reportRows(runId)).toHaveLength(1); // no double record
    });

    // BUGS #48 — a memory backend outage must not crash Assemble: the run
    // proceeds memory-less with a visible one-line note in the context.
    it('a failing memory context does not crash the run; the context notes it', async () => {
      const ctx = await setup('ctx-boom-agent', [
        { call: 'execute', behavior: { kind: 'output', output: 'still ran' } },
      ]);
      ctx.deps.memory = {
        resolve: () => Promise.resolve('file' as const),
        context: () => Promise.reject(new Error('honcho down')),
        ingest: () => Promise.resolve(),
        query: () => Promise.resolve(''),
      };
      const runId = await ctx.enqueue();
      await runPipeline(ctx.deps, runId, stubStep());
      expect((await runRow(runId))?.status).toBe('success');
      const exec = ctx.mock.calls.find((c) => c.call === 'execute');
      expect(exec?.systemPrompt).toContain('## Memory\n\nmemory unavailable: honcho down');
    });
  });

  // BUGS #53 — the CEO's background runs get a deterministic manager-generated
  // fleet digest (the sanctioned exception to no-auto-injected-history):
  // headless runs have no my_history tool, and the CEO's job IS the ledger.
  describe('CEO fleet digest in Assemble (SPEC §17, BUGS #53)', () => {
    it("injects the digest into the CEO's runs — and only the CEO's", async () => {
      // a bystander agent with ledger entries so the digest has content
      const bystander = await setup('digest-source', [
        { call: 'execute', behavior: { kind: 'output', output: 'source ran', costUsd: 0.02 } },
      ]);
      const srcRun = await bystander.enqueue();
      await runPipeline(bystander.deps, srcRun, stubStep());
      expect((await runRow(srcRun))?.status).toBe('success');

      // the CEO itself, on the mock substrate (id is what matters)
      const ceo = await setup('ceo', [
        { call: 'execute', agentId: 'ceo', behavior: { kind: 'output', output: 'the brief' } },
      ]);
      const runId = await ceo.enqueue();
      await runPipeline(ceo.deps, runId, stubStep());
      expect((await runRow(runId))?.status).toBe('success');

      const exec = ceo.mock.calls.find((c) => c.call === 'execute');
      expect(exec?.systemPrompt).toContain('## Fleet digest');
      expect(exec?.systemPrompt).toContain('digest-source');
      expect(exec?.systemPrompt).toContain('Eval pass rates');
      expect(exec?.systemPrompt).toContain('Escalations');

      // the bystander's own run got NO digest
      const srcExec = bystander.mock.calls.find((c) => c.call === 'execute');
      expect(srcExec?.systemPrompt).not.toContain('## Fleet digest');
    });
  });
});

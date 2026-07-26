import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SETTINGS_DEFAULTS, setSetting } from '../src/config.js';
import { attempts, runs, verdicts } from '../src/db/schema.js';
import { createEngine } from '../src/engine/engine.js';
import { RecordingNotifier } from '../src/notify/recording.js';
import type { RunnerDeps } from '../src/runner/deps.js';
import { enqueueRun } from '../src/runner/enqueue.js';
import { killAgentRuns, LiveRunRegistry } from '../src/runner/kill.js';
import { runPipeline } from '../src/runner/pipeline.js';
import { MockSubstrate } from '../src/substrate/mock/adapter.js';
import { scenarioSchema, type MockScenario } from '../src/substrate/mock/scenario.js';
import { makeDef, type DefOverrides } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';
import { stubStep } from './helpers/step.js';

describe('evals + Judge stage (SPEC §9 stage 5, §10; BUILD QA-2 M2 scenarios)', () => {
  let testDb: TestDb;
  let dataDir: string;

  beforeAll(async () => {
    testDb = await startTestDb();
    dataDir = await mkdtemp(join(tmpdir(), 'evals-test-'));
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
    home: string;
    enqueue: () => Promise<number>;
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
      home: join(dataDir, 'agents', agentId),
      enqueue: () =>
        enqueueRun(
          { db: testDb.db, notifier, send: () => Promise.resolve() },
          {
            agentId,
            workflowId: 'daily-post',
            trigger: { type: 'chat', payload: 'do your job' },
          },
        ),
    };
  }

  async function runRow(runId: number) {
    return (await testDb.db.select().from(runs).where(eq(runs.id, runId)))[0];
  }
  async function verdictRows(runId: number) {
    return testDb.db.select().from(verdicts).where(eq(verdicts.runId, runId)).orderBy(asc(verdicts.id));
  }
  async function attemptRows(runId: number) {
    return testDb.db.select().from(attempts).where(eq(attempts.runId, runId)).orderBy(asc(attempts.index));
  }
  function resumes(ctx: Ctx) {
    return ctx.mock.calls.filter((c) => c.call === 'resume');
  }
  function calibrationPings(ctx: Ctx) {
    return ctx.notifier.of('pingGeneral').filter((p) => p.text.includes('calibration'));
  }

  it('script evals (real shell scripts): fail → merged steering (EXACT SPEC §10.3 template) → resume same session → pass', async () => {
    const ctx = await setup(
      'steer-agent',
      [
        {
          call: 'execute',
          behavior: {
            kind: 'artifact',
            path: 'out/tweet.md',
            content: 'Ship day.', // no link — has-link must fail
            output: 'drafted',
          },
        },
        {
          call: 'resume',
          behavior: {
            kind: 'artifact',
            // resume behaviors resolve relative to the data dir
            path: 'agents/steer-agent/workspace/out/tweet.md',
            content: 'Ship day. https://x.example/launch',
            output: 'added the link',
          },
        },
      ],
      {
        output_contract: { kind: 'artifact', path: 'workspace/out/tweet.md' },
        workflow: {
          evals: [
            { id: 'has-link', kind: 'script', run: 'sh check-link.sh {output}' },
            { id: 'nonempty', kind: 'script', run: 'sh check-nonempty.sh {output}' },
          ],
        },
      },
    );
    await writeFile(
      join(ctx.home, 'check-link.sh'),
      'grep -q http "$1" && exit 0\necho "missing link"\nexit 1\n',
    );
    await writeFile(
      join(ctx.home, 'check-nonempty.sh'),
      '[ -s "$1" ] && exit 0\necho "output is empty"\nexit 1\n',
    );

    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());

    // steered exactly once, into the SAME worker session
    const workerRef = ctx.mock.calls.find((c) => c.call === 'execute')?.sessionRef;
    expect(resumes(ctx)).toHaveLength(1);
    expect(resumes(ctx)[0]?.sessionRef).toBe(workerRef);
    // regression BUGS.md #22: the resume carries the workflow's cwd, the run's
    // transcript, and the real agentId (kill switch + routing parity)
    const opts = resumes(ctx)[0]?.resumeOpts;
    expect(opts?.agentId).toBe('steer-agent');
    expect(opts?.cwd).toBe(join(dataDir, 'agents', 'steer-agent', 'workspace'));
    expect(opts?.transcriptPath).toBeTruthy();
    expect(opts?.model).toBeUndefined(); // workflow model '' → substrate default
    // the merged steering message is the EXACT SPEC §10.3 template
    expect(resumes(ctx)[0]?.message).toBe(
      [
        'Your output failed 1 of 2 quality checks. Fix ALL of the following, change nothing else:',
        '',
        '[has-link] FAIL — missing link',
        "(Checks you passed: nonempty. Don't regress them.)",
      ].join('\n'),
    );

    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'success', attemptCount: 2 });

    const vs = await verdictRows(runId);
    expect(vs.map((v) => ({ attemptIndex: v.attemptIndex, evalId: v.evalId, pass: v.pass, retry: v.retry }))).toEqual([
      { attemptIndex: 1, evalId: 'has-link', pass: false, retry: true },
      { attemptIndex: 1, evalId: 'nonempty', pass: true, retry: true },
      { attemptIndex: 2, evalId: 'has-link', pass: true, retry: true },
      { attemptIndex: 2, evalId: 'nonempty', pass: true, retry: true },
    ]);
    expect(vs[0]?.kind).toBe('script');
    expect(vs[0]?.steering).toBe('missing link');

    // the steered rewrite is an attempts row on the same session
    const atts = await attemptRows(runId);
    expect(atts).toHaveLength(2);
    expect(atts[1]?.sessionRef).toBe(atts[0]?.sessionRef);

    // report carries the verdict lines; success + first pass → calibration digest, no failure ping
    const report = ctx.notifier.of('postReport')[0]?.text ?? '';
    expect(report).toContain('Evals:');
    expect(report).toContain('[has-link] PASS');
    expect(report).toContain('[nonempty] PASS');
    expect(calibrationPings(ctx)).toHaveLength(1);
    expect(ctx.notifier.of('pingGeneral').filter((p) => p.text.includes('❌'))).toHaveLength(0);
  });

  it('agent eval (fresh context): grader sees ONLY declared inputs, steer → re-judge sees the rewrite', async () => {
    const ctx = await setup(
      'agent-eval-agent',
      [
        { call: 'execute', behavior: { kind: 'output', output: 'draft v1' } }, // the worker
        {
          call: 'execute',
          instructionsMatch: '[eval:voice]',
          behavior: {
            kind: 'output',
            output: '{"pass":false,"retry":true,"steering":"make it punchier"}',
            costUsd: 0.02,
          },
        },
        { call: 'resume', behavior: { kind: 'output', output: 'draft v2 sparkle' } },
        {
          call: 'execute',
          instructionsMatch: '[eval:voice]',
          behavior: { kind: 'output', output: '{"pass":true,"retry":false,"steering":""}' },
        },
      ],
      {
        workflow: {
          evals: [{ id: 'voice', kind: 'agent', prompt: 'Judge the tweet tone.', inputs: ['output'] }],
        },
      },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());

    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'success', attemptCount: 2, costUsd: '0.050000' });

    // steering merged from the single failing agent eval (no passed-checks line — nothing passed)
    expect(resumes(ctx)).toHaveLength(1);
    expect(resumes(ctx)[0]?.message).toBe(
      [
        'Your output failed 1 of 1 quality checks. Fix ALL of the following, change nothing else:',
        '',
        '[voice] FAIL — make it punchier',
      ].join('\n'),
    );

    const graderCalls = ctx.mock.calls.filter(
      (c) => c.call === 'execute' && c.instructions?.includes('[eval:voice]'),
    );
    expect(graderCalls).toHaveLength(2);
    // fresh context: only the declared inputs, never the worker transcript
    expect(graderCalls[0]?.instructions).toContain('## Inputs (you see ONLY these)');
    expect(graderCalls[0]?.instructions).toContain('### output\ndraft v1');
    expect(graderCalls[0]?.instructions).not.toContain('worker transcript');
    // round 2 judges the steered rewrite
    expect(graderCalls[1]?.instructions).toContain('### output\ndraft v2 sparkle');

    const vs = await verdictRows(runId);
    expect(vs.map((v) => ({ attemptIndex: v.attemptIndex, pass: v.pass, kind: v.kind }))).toEqual([
      { attemptIndex: 1, pass: false, kind: 'agent' },
      { attemptIndex: 2, pass: true, kind: 'agent' },
    ]);
    expect(vs[0]?.steering).toBe('make it punchier');
    expect(vs[0]?.costUsd).toBe('0.020000');
  });

  it('agent eval with context: worker + shared/ input: grader gets both', async () => {
    await mkdir(join(dataDir, 'shared'), { recursive: true });
    await writeFile(join(dataDir, 'shared', 'brand-voice.md'), 'Always confident, never salesy.');
    const ctx = await setup(
      'worker-context-agent',
      [
        { call: 'execute', behavior: { kind: 'output', output: 'hello world' } },
        {
          call: 'execute',
          instructionsMatch: '[eval:brand]',
          behavior: { kind: 'output', output: '{"pass":true,"retry":false,"steering":""}' },
        },
      ],
      {
        workflow: {
          evals: [
            {
              id: 'brand',
              kind: 'agent',
              prompt: 'Check against the brand voice doc.',
              inputs: ['output', 'shared/brand-voice.md'],
              context: 'worker',
            },
          ],
        },
      },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());

    expect((await runRow(runId))?.status).toBe('success');
    const grader = ctx.mock.calls.find(
      (c) => c.call === 'execute' && c.instructions?.includes('[eval:brand]'),
    );
    expect(grader?.instructions).toContain('### output\nhello world');
    expect(grader?.instructions).toContain('Always confident, never salesy.');
    expect(grader?.instructions).toContain('### worker transcript');
  });

  it('eval fail × max_steered_rewrites → escalate with all attempts + verdicts', async () => {
    const failVerdict = {
      kind: 'output' as const,
      output: '{"pass":false,"retry":true,"steering":"still generic"}',
    };
    const ctx = await setup(
      'max-retries-agent',
      [
        { call: 'execute', behavior: { kind: 'output', output: 'v1' } },
        { call: 'execute', instructionsMatch: '[eval:voice]', behavior: failVerdict },
        { call: 'resume', behavior: { kind: 'output', output: 'v2' } },
        { call: 'execute', instructionsMatch: '[eval:voice]', behavior: failVerdict },
        { call: 'resume', behavior: { kind: 'output', output: 'v3' } },
        { call: 'execute', instructionsMatch: '[eval:voice]', behavior: failVerdict },
      ],
      {
        workflow: {
          evals: [{ id: 'voice', kind: 'agent', prompt: 'Judge tone.', inputs: ['output'] }],
        },
      },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());

    // default runner.max_steered_rewrites = 2 → 2 resumes, 3 judged attempts
    expect(resumes(ctx)).toHaveLength(2);
    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'fail', attemptCount: 3 });

    const vs = await verdictRows(runId);
    expect(vs.map((v) => ({ attemptIndex: v.attemptIndex, pass: v.pass }))).toEqual([
      { attemptIndex: 1, pass: false },
      { attemptIndex: 2, pass: false },
      { attemptIndex: 3, pass: false },
    ]);
    const atts = await attemptRows(runId);
    expect(atts).toHaveLength(3);
    expect(new Set(atts.map((x) => x.sessionRef)).size).toBe(1); // same worker session throughout

    // escalation report carries every attempt's verdicts
    const report = ctx.notifier.of('postReport')[0]?.text ?? '';
    expect(report).toContain('⚠️ escalation:');
    expect(report).toContain('steered rewrite');
    expect(report).toContain('attempt 1 · [voice] FAIL — still generic');
    expect(report).toContain('attempt 3 · [voice] FAIL — still generic');
    expect(ctx.notifier.of('pingGeneral').filter((p) => p.text.includes('❌'))).toHaveLength(1);
    expect(calibrationPings(ctx)).toHaveLength(0);
  });

  it('eval fail with retry: false → escalate immediately, no steering', async () => {
    const ctx = await setup(
      'broken-agent',
      [
        { call: 'execute', behavior: { kind: 'output', output: 'v1' } },
        {
          call: 'execute',
          instructionsMatch: '[eval:sanity]',
          behavior: {
            kind: 'output',
            output: '{"pass":false,"retry":false,"steering":"wrong product entirely"}',
          },
        },
      ],
      {
        workflow: {
          evals: [{ id: 'sanity', kind: 'agent', prompt: 'Is this about our product?', inputs: ['output'] }],
        },
      },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());

    expect(resumes(ctx)).toHaveLength(0);
    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'fail', attemptCount: 1 });
    const vs = await verdictRows(runId);
    expect(vs).toHaveLength(1);
    expect(vs[0]).toMatchObject({ pass: false, retry: false });
    const report = ctx.notifier.of('postReport')[0]?.text ?? '';
    expect(report).toContain('⚠️ escalation:');
    expect(report).toContain('retry: false');
    expect(ctx.notifier.of('pingGeneral').filter((p) => p.text.includes('❌'))).toHaveLength(1);
  });

  it('malformed grader output → eval infra-fail escalation (never guess a verdict)', async () => {
    const ctx = await setup(
      'malformed-grader-agent',
      [
        { call: 'execute', behavior: { kind: 'output', output: 'v1' } },
        { call: 'execute', instructionsMatch: '[eval:voice]', behavior: { kind: 'malformed' } },
      ],
      {
        workflow: {
          evals: [{ id: 'voice', kind: 'agent', prompt: 'Judge tone.', inputs: ['output'] }],
        },
      },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());

    expect(resumes(ctx)).toHaveLength(0); // an untrusted verdict never steers
    const run = await runRow(runId);
    expect(run?.status).toBe('fail');
    expect(run?.error).toContain('infra-failure');
    const vs = await verdictRows(runId);
    expect(vs).toHaveLength(1);
    expect(vs[0]).toMatchObject({ pass: false, retry: false });
    expect(vs[0]?.steering).toContain('eval infra-failure');
    expect(vs[0]?.steering).toContain('malformed');
    const report = ctx.notifier.of('postReport')[0]?.text ?? '';
    expect(report).toContain('⚠️ escalation:');
    expect(report).toContain('infra-failure');
    expect(ctx.notifier.of('pingGeneral').filter((p) => p.text.includes('❌'))).toHaveLength(1);
  });

  it('all evals run in PARALLEL and every verdict is recorded', async () => {
    const pass = { kind: 'output' as const, output: '{"pass":true,"retry":false,"steering":""}' };
    const ctx = await setup(
      'parallel-agent',
      [
        { call: 'execute', behavior: { kind: 'output', output: 'the tweet' } },
        { call: 'execute', instructionsMatch: '[eval:tone]', behavior: pass },
        { call: 'execute', instructionsMatch: '[eval:facts]', behavior: pass },
      ],
      {
        workflow: {
          evals: [
            { id: 'tone', kind: 'agent', prompt: 'Judge tone.', inputs: ['output'] },
            { id: 'facts', kind: 'agent', prompt: 'Check facts.', inputs: ['output'] },
          ],
        },
      },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());

    expect((await runRow(runId))?.status).toBe('success');
    const vs = await verdictRows(runId);
    expect(vs.map((v) => v.evalId).sort()).toEqual(['facts', 'tone']);
    expect(vs.every((v) => v.pass && v.attemptIndex === 1)).toBe(true);
    const report = ctx.notifier.of('postReport')[0]?.text ?? '';
    expect(report).toContain('[tone] PASS');
    expect(report).toContain('[facts] PASS');
  });

  it('calibration digest fires for the first eval.calibration_runs passing runs only', async () => {
    await setSetting(testDb.db, 'eval.calibration_runs', 2);
    try {
      const ctx = await setup(
        'calib-agent',
        [
          { call: 'execute', behavior: { kind: 'output', output: 'pass 1' } },
          { call: 'execute', behavior: { kind: 'output', output: 'pass 2' } },
          { call: 'execute', behavior: { kind: 'output', output: 'pass 3' } },
        ],
        { workflow: { evals: [{ id: 'ok', kind: 'script', run: 'true' }] } },
      );
      for (let i = 0; i < 3; i++) {
        const runId = await ctx.enqueue();
        await runPipeline(ctx.deps, runId, stubStep());
      }
      const pings = calibrationPings(ctx);
      expect(pings).toHaveLength(2);
      expect(pings[0]?.text).toContain('passing run 1/2');
      expect(pings[0]?.text).toContain('this passed — agree?');
      expect(pings[1]?.text).toContain('passing run 2/2');
    } finally {
      await setSetting(testDb.db, 'eval.calibration_runs', SETTINGS_DEFAULTS['eval.calibration_runs']);
    }
  });

  // BUGS #60 — successes recorded BEFORE the human wrote the evals were never
  // judged, so they must not consume the calibration window.
  it('pre-eval successes do not consume calibration slots', async () => {
    await setSetting(testDb.db, 'eval.calibration_runs', 1);
    try {
      const ctx = await setup(
        'late-evals-agent',
        [{ call: 'execute', behavior: { kind: 'output', output: 'judged pass' } }],
        { workflow: { evals: [{ id: 'ok', kind: 'script', run: 'true' }] } },
      );
      // three historical successes from the eval-less era: no verdict rows
      for (let i = 0; i < 3; i++) {
        await testDb.db.insert(runs).values({
          agentId: 'late-evals-agent',
          workflowId: 'daily-post',
          trigger: { type: 'chat' },
          status: 'success',
          startedAt: new Date(),
          finishedAt: new Date(),
        });
      }
      const runId = await ctx.enqueue();
      await runPipeline(ctx.deps, runId, stubStep());
      expect((await runRow(runId))?.status).toBe('success');
      // pre-fix the unjudged successes pushed the count past the window (4>1)
      const pings = calibrationPings(ctx);
      expect(pings).toHaveLength(1);
      expect(pings[0]?.text).toContain('passing run 1/1');
    } finally {
      await setSetting(testDb.db, 'eval.calibration_runs', SETTINGS_DEFAULTS['eval.calibration_runs']);
    }
  });

  // BUGS #59 — every #General ping honors telegram.general_topic_pings.
  it('calibration pings honor telegram.general_topic_pings', async () => {
    await setSetting(testDb.db, 'telegram.general_topic_pings', false);
    try {
      const ctx = await setup(
        'quiet-calib-agent',
        [{ call: 'execute', behavior: { kind: 'output', output: 'pass' } }],
        { workflow: { evals: [{ id: 'ok', kind: 'script', run: 'true' }] } },
      );
      const runId = await ctx.enqueue();
      await runPipeline(ctx.deps, runId, stubStep());
      expect((await runRow(runId))?.status).toBe('success');
      expect(calibrationPings(ctx)).toHaveLength(0);
    } finally {
      await setSetting(testDb.db, 'telegram.general_topic_pings', true);
    }
  });

  // BUGS #62 — the script-eval retry knob: false = broken-not-steerable.
  it('a retry:false script eval fail escalates instead of steering', async () => {
    const ctx = await setup(
      'brittle-script-agent',
      [{ call: 'execute', behavior: { kind: 'output', output: 'whatever' } }],
      { workflow: { evals: [{ id: 'hard-gate', kind: 'script', run: 'false', retry: false }] } },
    );
    const runId = await ctx.enqueue();
    await runPipeline(ctx.deps, runId, stubStep());
    expect((await runRow(runId))?.status).toBe('fail');
    expect(resumes(ctx)).toHaveLength(0); // never steered
    const vs = await verdictRows(runId);
    expect(vs).toHaveLength(1);
    expect(vs[0]).toMatchObject({ evalId: 'hard-gate', pass: false, retry: false });
    const report = ctx.notifier.of('postReport')[0]?.text ?? '';
    expect(report).toContain('retry: false');
  });

  it('cost tripwire: overspend vs the workflow median pings #General but never stops the run', async () => {
    const ctx = await setup('tripwire-agent', [
      { call: 'execute', behavior: { kind: 'output', output: 'normal 1' } },
      { call: 'execute', behavior: { kind: 'output', output: 'normal 2' } },
      { call: 'execute', behavior: { kind: 'overspend', costUsd: 0.9, output: 'expensive' } },
    ]);
    const runIds: number[] = [];
    for (let i = 0; i < 3; i++) {
      const runId = await ctx.enqueue();
      await runPipeline(ctx.deps, runId, stubStep());
      runIds.push(runId);
    }
    const tripwirePings = ctx.notifier.of('pingGeneral').filter((p) => p.text.includes('cost tripwire'));
    expect(tripwirePings).toHaveLength(1); // only the overspend run trips (0.9 > 3 × median 0.01)
    expect(tripwirePings[0]?.text).toContain(`run ${runIds[2]}`);
    // never stopped: the expensive run still succeeded with its full cost recorded
    expect(await runRow(runIds[2]!)).toMatchObject({ status: 'success', costUsd: '0.900000' });
  });

  // BUGS #59 — the tripwire ping honors telegram.general_topic_pings.
  it('cost tripwire pings honor telegram.general_topic_pings', async () => {
    await setSetting(testDb.db, 'telegram.general_topic_pings', false);
    try {
      const ctx = await setup('quiet-tripwire-agent', [
        { call: 'execute', behavior: { kind: 'output', output: 'normal 1' } },
        { call: 'execute', behavior: { kind: 'output', output: 'normal 2' } },
        { call: 'execute', behavior: { kind: 'overspend', costUsd: 0.9, output: 'expensive' } },
      ]);
      for (let i = 0; i < 3; i++) {
        const runId = await ctx.enqueue();
        await runPipeline(ctx.deps, runId, stubStep());
      }
      const tripwirePings = ctx.notifier
        .of('pingGeneral')
        .filter((p) => p.text.includes('cost tripwire'));
      expect(tripwirePings).toHaveLength(0);
    } finally {
      await setSetting(testDb.db, 'telegram.general_topic_pings', true);
    }
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentStatusText, fleetStatusText } from '../src/bot/status.js';
import { agents, reports, runs, verdicts } from '../src/db/schema.js';
import {
  ceoFleetDigest,
  evalPassRates,
  passRateDrift,
  retryEffectiveness,
  workflowMedianCostUsd,
} from '../src/evals/queries.js';
import { myHistory } from '../src/tools/history.js';
import { startTestDb, type TestDb } from './helpers/pg.js';

describe('verdict ledger queries + my_history (SPEC §10.2, §12)', () => {
  let testDb: TestDb;
  let runIds: number[] = [];

  async function insertRun(agentId: string, status: 'success' | 'fail', costUsd: string): Promise<number> {
    const [row] = await testDb.db
      .insert(runs)
      .values({
        agentId,
        workflowId: 'wf',
        trigger: { type: 'chat' },
        status,
        costUsd,
        startedAt: new Date(),
        finishedAt: new Date(),
      })
      .returning({ id: runs.id });
    if (!row) throw new Error('runs insert returned no row');
    return row.id;
  }

  beforeAll(async () => {
    testDb = await startTestDb();
    await testDb.db.insert(agents).values([
      { id: 'qa', definition: {} },
      { id: 'qb', definition: {} },
    ]);

    // qa: r1 steered-and-recovered, r2 steered-but-failed, r3 clean pass
    const r1 = await insertRun('qa', 'success', '0.010000');
    const r2 = await insertRun('qa', 'fail', '0.020000');
    const r3 = await insertRun('qa', 'success', '0.030000');
    // qb: one clean pass
    const r4 = await insertRun('qb', 'success', '0.050000');
    runIds = [r1, r2, r3, r4];

    await testDb.db.insert(verdicts).values([
      { runId: r1, attemptIndex: 1, evalId: 'voice', kind: 'agent', pass: false, retry: true, steering: 'flat' },
      { runId: r1, attemptIndex: 2, evalId: 'voice', kind: 'agent', pass: true, retry: false, steering: '' },
      { runId: r2, attemptIndex: 1, evalId: 'voice', kind: 'agent', pass: false, retry: true, steering: 'off-brand' },
      { runId: r3, attemptIndex: 1, evalId: 'voice', kind: 'agent', pass: true, retry: false, steering: '' },
      { runId: r4, attemptIndex: 1, evalId: 'links', kind: 'script', pass: true, retry: true, steering: '' },
    ]);
    await testDb.db.insert(reports).values([
      { runId: r1, agentId: 'qa', workflowId: 'wf', type: 't', status: 'success', text: 'qa report' },
      { runId: r4, agentId: 'qb', workflowId: 'wf', type: 't', status: 'success', text: 'qb report' },
    ]);
  }, 120_000);

  afterAll(async () => {
    await testDb.stop();
  });

  it('evalPassRates: pass rate per agent/workflow/eval', async () => {
    const all = await evalPassRates(testDb.db);
    expect(all).toEqual([
      { agentId: 'qa', workflowId: 'wf', evalId: 'voice', total: 4, passed: 2, passRate: 0.5 },
      { agentId: 'qb', workflowId: 'wf', evalId: 'links', total: 1, passed: 1, passRate: 1 },
    ]);
    const qaOnly = await evalPassRates(testDb.db, { agentId: 'qa' });
    expect(qaOnly).toHaveLength(1);
    expect(qaOnly[0]).toMatchObject({ total: 4, passed: 2 });
  });

  it('passRateDrift: pass rate over time buckets', async () => {
    const buckets = await passRateDrift(testDb.db, { agentId: 'qa', bucket: 'day', days: 7 });
    expect(buckets).toHaveLength(1); // all verdicts inserted just now → one bucket
    expect(buckets[0]).toMatchObject({ total: 4, passed: 2, passRate: 0.5 });
    expect(buckets[0]?.bucketStart).toBeInstanceOf(Date);
  });

  it('retryEffectiveness: how many steered runs recovered', async () => {
    const qa = await retryEffectiveness(testDb.db, { agentId: 'qa' });
    expect(qa).toEqual({ steeredRuns: 2, recovered: 1, rate: 0.5 });
    const qb = await retryEffectiveness(testDb.db, { agentId: 'qb' });
    expect(qb).toEqual({ steeredRuns: 0, recovered: 0, rate: null });
  });

  it('workflowMedianCostUsd: median of the other runs, zero-cost rows excluded', async () => {
    const median = await workflowMedianCostUsd(testDb.db, 'qa', 'wf', -1);
    expect(median).toBe(0.02); // [0.01, 0.02, 0.03]
    const excludingMiddle = await workflowMedianCostUsd(testDb.db, 'qa', 'wf', runIds[1]!);
    expect(excludingMiddle).toBeCloseTo(0.02, 10); // [0.01, 0.03] → interpolated 0.02
    expect(await workflowMedianCostUsd(testDb.db, 'nobody', 'wf', -1)).toBeNull();
  });

  it('my_history: self scope returns only the agent’s own runs/reports/verdicts', async () => {
    const history = await myHistory(testDb.db, { actor: 'qa' });
    expect(history.runs).toHaveLength(3);
    expect(history.runs.every((r) => r.agentId === 'qa')).toBe(true);
    expect(history.reports.map((r) => r.text)).toEqual(['qa report']);
    expect(history.verdicts).toHaveLength(4);
    expect(history.verdicts.every((v) => v.agentId === 'qa')).toBe(true);
  });

  it('my_history: self scope refuses to query another agent', async () => {
    await expect(myHistory(testDb.db, { actor: 'qa', agentId: 'qb' })).rejects.toThrow(
      'may only query itself',
    );
  });

  it('my_history: fleet scope (CEO, wired in M3) sees everyone or one target', async () => {
    const fleet = await myHistory(testDb.db, { actor: 'ceo', scope: 'fleet' });
    expect(fleet.runs).toHaveLength(4);
    expect(new Set(fleet.runs.map((r) => r.agentId))).toEqual(new Set(['qa', 'qb']));
    const target = await myHistory(testDb.db, { actor: 'ceo', scope: 'fleet', agentId: 'qb' });
    expect(target.runs).toHaveLength(1);
    expect(target.verdicts.map((v) => v.evalId)).toEqual(['links']);
  });

  it('my_history: limit caps each section', async () => {
    const capped = await myHistory(testDb.db, { actor: 'qa', limit: 2 });
    expect(capped.runs).toHaveLength(2);
    expect(capped.verdicts).toHaveLength(2);
  });

  // regression: BUGS.md #26 — the ledger queries existed but /status never
  // surfaced them (SPEC §10.2: pass rates, drift, retry effectiveness).
  it('/status for an agent includes its per-eval pass rates', async () => {
    const text = await agentStatusText(testDb.db, 'qa');
    expect(text).toContain('eval pass rates:');
    expect(text).toContain('wf · voice — 50% (2/4)');
    expect(text).not.toContain('links'); // qb's eval stays out of qa's status
  });

  it('#General /status includes fleet eval pass rate + retry effectiveness', async () => {
    const text = await fleetStatusText(testDb.db);
    expect(text).toContain('evals: 60% pass (3/5 verdicts)');
    expect(text).toContain('steered retries recovered 1/2');
    // all verdicts land in one day-bucket here, so no drift line — drift
    // needs ≥2 buckets (compact by design, no walls of text)
    expect(text).not.toContain('drift');
  });

  // BUGS #53 -- the deterministic digest Assemble injects into CEO runs:
  // last-24h runs/reports per agent, eval pass rates, escalations.
  it('ceoFleetDigest summarizes the last 24h from the ledger', async () => {
    await testDb.db.insert(reports).values({
      runId: runIds[1]!,
      agentId: 'qa',
      workflowId: 'wf',
      type: 't',
      status: 'fail',
      text: 'Run failed.\n\nESCALATION: needs a human to check the side effect.',
    });
    const digest = await ceoFleetDigest(testDb.db);
    expect(digest).toContain('## Fleet digest');
    expect(digest).toContain('qa: 3 run(s) (2 success / 1 fail)');
    expect(digest).toContain('qb: 1 run(s) (1 success / 0 fail)');
    expect(digest).toContain('qa · wf · voice: 2/4 passed (50%)');
    expect(digest).toContain('qa · wf (run ' + String(runIds[1]!) + '): needs a human to check the side effect.');
    // deterministic: same inputs, same text
    expect(await ceoFleetDigest(testDb.db)).toBe(digest);
  });

  it('ceoFleetDigest on an empty window says so instead of inventing numbers', async () => {
    const digest = await ceoFleetDigest(testDb.db, new Date(Date.now() + 3 * 24 * 3_600_000));
    expect(digest).toContain('- none in the last 24h');
    expect(digest).toContain('- no eval verdicts in the last 24h');
    expect(digest).toContain('Escalations:\n- none');
  });
});

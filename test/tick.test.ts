import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { reports, runs } from '../src/db/schema.js';
import { createEngine, type Engine } from '../src/engine/engine.js';
import { RecordingNotifier } from '../src/notify/recording.js';
import { enqueueRun, type EnqueueArgs } from '../src/runner/enqueue.js';
import { cleanupTranscripts, tickCron } from '../src/runner/tick.js';
import { makeDef } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';

describe('cron tick (SPEC §9 scheduling)', () => {
  let testDb: TestDb;
  let dataDir: string;
  let engine: Engine;

  const enqueue = (args: EnqueueArgs) =>
    enqueueRun({ db: testDb.db, notifier: new RecordingNotifier(), send: () => Promise.resolve() }, args);

  beforeAll(async () => {
    testDb = await startTestDb();
    dataDir = await mkdtemp(join(tmpdir(), 'tick-test-'));
    engine = createEngine({
      db: testDb.db,
      dataDir,
      notifier: new RecordingNotifier(),
      killRuns: vi.fn(() => Promise.resolve()),
    });
  }, 120_000);

  afterAll(async () => {
    await testDb.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const now = new Date('2026-07-20T10:00:30Z');

  it('fires a due schedule once, stamped with its occurrence', async () => {
    await engine.createAgent(
      makeDef({ id: 'minutely', triggers: [{ type: 'cron', schedule: '* * * * *' }] }),
    );
    await engine.deployAgent('minutely');

    const fired = await tickCron(testDb.db, enqueue, now);
    expect(fired).toHaveLength(1);
    const row = (await testDb.db.select().from(runs).where(eq(runs.id, fired[0]!)))[0];
    expect(row).toMatchObject({ agentId: 'minutely', workflowId: 'daily-post', status: 'queued' });
    expect(row?.trigger).toMatchObject({
      type: 'cron',
      schedule: '* * * * *',
      scheduledFor: '2026-07-20T10:00:00.000Z',
    });
  });

  it('does not double-fire the same occurrence (second tick, same minute)', async () => {
    const fired = await tickCron(testDb.db, enqueue, new Date('2026-07-20T10:00:55Z'));
    expect(fired).toHaveLength(0);
  });

  it('fires again for the next occurrence', async () => {
    const fired = await tickCron(testDb.db, enqueue, new Date('2026-07-20T10:01:10Z'));
    expect(fired).toHaveLength(1);
  });

  it('skips occurrences older than the lookback window (no retro-fire on deploy)', async () => {
    await engine.createAgent(
      makeDef({ id: 'daily9', triggers: [{ type: 'cron', schedule: '0 9 * * *' }] }),
    );
    await engine.deployAgent('daily9');
    // hours later — the 9am occurrence is long past; daily9 must not fire
    // (the minutely agent is still active and may legitimately fire here)
    // :32 past the hour so no timezone offset puts a "0 9 * * *" occurrence in the window
    await tickCron(testDb.db, enqueue, new Date('2026-07-20T15:32:30Z'));
    const daily9Runs = await testDb.db.select().from(runs).where(eq(runs.agentId, 'daily9'));
    expect(daily9Runs).toHaveLength(0);
  });

  it('skips paused agents (pause stops triggers)', async () => {
    await engine.pauseAgent('minutely');
    const fired = await tickCron(testDb.db, enqueue, new Date('2026-07-20T16:32:10Z'));
    expect(fired).toHaveLength(0);
    await engine.resumeAgent('minutely');
  });

  it('reconciles on save: a removed cron schedule stops firing', async () => {
    const def = makeDef({ id: 'minutely', triggers: [{ type: 'chat' }] });
    await engine.editAgent(
      'minutely',
      { workflows: def.workflows },
      { actor: { kind: 'kernel' } },
    );
    const fired = await tickCron(testDb.db, enqueue, new Date('2026-07-20T16:33:10Z'));
    expect(fired).toHaveLength(0);
  });

  // regression: BUGS.md #21 — a failed event send stranded the run 'queued'
  // forever AND the dedupe stamp silently suppressed that cron occurrence.
  it('a failed enqueue send → run fail + failure report; the next occurrence fires normally', async () => {
    await engine.createAgent(
      makeDef({ id: 'flaky', triggers: [{ type: 'cron', schedule: '* * * * *' }] }),
    );
    await engine.deployAgent('flaky');
    const notifier = new RecordingNotifier();
    const failingEnqueue = (args: EnqueueArgs) =>
      enqueueRun(
        { db: testDb.db, notifier, send: () => Promise.reject(new Error('inngest down')) },
        args,
      );

    // tick with a broken send: nothing "fired", but the gap is VISIBLE
    const fired = await tickCron(testDb.db, failingEnqueue, new Date('2026-07-21T08:00:10Z'));
    expect(fired).toHaveLength(0);
    const flakyRuns = await testDb.db.select().from(runs).where(eq(runs.agentId, 'flaky'));
    expect(flakyRuns).toHaveLength(1);
    expect(flakyRuns[0]?.status).toBe('fail');
    expect(flakyRuns[0]?.error).toContain('enqueue event send failed');
    const reps = await testDb.db.select().from(reports).where(eq(reports.runId, flakyRuns[0]!.id));
    expect(reps).toHaveLength(1);
    expect(reps[0]?.status).toBe('fail');
    expect(notifier.of('pingGeneral')).toHaveLength(1); // failure pinged #General

    // the same occurrence stays deduped (it is recorded, not hidden) …
    const again = await tickCron(testDb.db, enqueue, new Date('2026-07-21T08:00:40Z'));
    expect(again).toHaveLength(0);
    // … and the NEXT occurrence enqueues normally once send works again
    const next = await tickCron(testDb.db, enqueue, new Date('2026-07-21T08:01:10Z'));
    expect(next).toHaveLength(1);
    const queued = await testDb.db.select().from(runs).where(eq(runs.id, next[0]!));
    expect(queued[0]).toMatchObject({ agentId: 'flaky', status: 'queued' });
  });

  // regression: BUGS.md #32 — nothing ever deleted transcripts or materialized
  // eval outputs; the volume grew without bound.
  it('transcript retention deletes files older than storage.transcript_retention_days', async () => {
    const dir = join(dataDir, 'transcripts');
    await mkdir(dir, { recursive: true });
    const oldTranscript = join(dir, 'stale-run.jsonl');
    const oldEvalOutput = join(dir, 'run-9-attempt-1-output.txt');
    const freshTranscript = join(dir, 'fresh-run.jsonl');
    await writeFile(oldTranscript, 'old');
    await writeFile(oldEvalOutput, 'old');
    await writeFile(freshTranscript, 'fresh');
    const past = new Date(Date.now() - 31 * 24 * 60 * 60_000); // > default 30d
    await utimes(oldTranscript, past, past);
    await utimes(oldEvalOutput, past, past);

    const deleted = await cleanupTranscripts(testDb.db, dataDir);

    expect([...deleted].sort()).toEqual(['run-9-attempt-1-output.txt', 'stale-run.jsonl']);
    await expect(readFile(freshTranscript, 'utf8')).resolves.toBe('fresh');
    await expect(readFile(oldTranscript, 'utf8')).rejects.toThrow();
    await expect(readFile(oldEvalOutput, 'utf8')).rejects.toThrow();
    // idempotent: a second sweep finds nothing
    await expect(cleanupTranscripts(testDb.db, dataDir)).resolves.toEqual([]);
  });

  it('transcript retention is a no-op when the transcripts dir does not exist', async () => {
    await expect(cleanupTranscripts(testDb.db, join(dataDir, 'nowhere'))).resolves.toEqual([]);
  });
});

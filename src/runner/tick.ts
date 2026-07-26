import { readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { CronExpressionParser } from 'cron-parser';
import { and, eq, sql } from 'drizzle-orm';
import { getSetting } from '../config.js';
import type { Db } from '../db/client.js';
import { agents, runs } from '../db/schema.js';
import { agentDefinitionSchema } from '../engine/definition.js';
import type { EnqueueArgs } from './enqueue.js';

// Cron scheduling (SPEC §9): a minutely tick computes due schedules straight
// from active agents' definitions — no derived schedule state to reconcile or
// drift. Double-fire guard: each fired occurrence is stamped on the run row
// (trigger.scheduledFor) and checked before enqueueing.
//
// An occurrence only fires while it is younger than the lookback window, so a
// newly deployed agent doesn't retro-fire this morning's schedule; occurrences
// missed while the server was down (beyond the window) are skipped.
export const CRON_LOOKBACK_MS = 120_000;

export async function tickCron(
  db: Db,
  enqueue: (args: EnqueueArgs) => Promise<number>,
  now: Date = new Date(),
): Promise<number[]> {
  const active = await db.select().from(agents).where(eq(agents.state, 'active'));
  const fired: number[] = [];
  for (const agent of active) {
    const parsed = agentDefinitionSchema.safeParse(agent.definition);
    if (!parsed.success) continue; // should be impossible via the engine
    for (const wf of parsed.data.workflows) {
      for (const trigger of wf.triggers) {
        if (trigger.type !== 'cron') continue;
        let prev: Date;
        try {
          prev = CronExpressionParser.parse(trigger.schedule, { currentDate: now })
            .prev()
            .toDate();
        } catch {
          continue; // validated at save; never fire an unparseable schedule
        }
        if (now.getTime() - prev.getTime() > CRON_LOOKBACK_MS) continue;
        const scheduledFor = prev.toISOString();
        const dup = await db
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.agentId, agent.id),
              eq(runs.workflowId, wf.id),
              sql`${runs.trigger}->>'scheduledFor' = ${scheduledFor}`,
            ),
          )
          .limit(1);
        if (dup.length > 0) continue;
        try {
          fired.push(
            await enqueue({
              agentId: agent.id,
              workflowId: wf.id,
              trigger: { type: 'cron', schedule: trigger.schedule, scheduledFor },
            }),
          );
        } catch (err) {
          // enqueueRun already marked the run fail + recorded a failure report;
          // one broken enqueue must not starve the rest of this tick.
          console.error(`[tick] enqueue failed for ${agent.id} · ${wf.id}:`, err);
        }
      }
    }
  }
  return fired;
}

// Retention sweep (SPEC §3.2 storage.transcript_retention_days): everything
// under $SMART_OS_DATA/transcripts/ — run transcripts AND the materialized
// eval outputs (run-N-attempt-M-output.txt) — older than the retention window
// is deleted. Cheap (one readdir + stats); the minutely tick runs it at most
// once an hour. Returns the deleted file names.
export async function cleanupTranscripts(
  db: Db,
  dataDir: string,
  now: Date = new Date(),
): Promise<string[]> {
  const retentionDays = await getSetting(db, 'storage.transcript_retention_days');
  const cutoffMs = now.getTime() - retentionDays * 24 * 60 * 60_000;
  const dir = join(dataDir, 'transcripts');
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return []; // no transcripts yet
  }
  const deleted: string[] = [];
  for (const name of names) {
    const path = join(dir, name);
    try {
      const s = await stat(path);
      if (!s.isFile() || s.mtimeMs >= cutoffMs) continue;
      await unlink(path);
      deleted.push(name);
    } catch {
      // raced with another writer/deleter — skip
    }
  }
  return deleted;
}

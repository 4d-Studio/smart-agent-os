import { inArray, lt, or, and, isNull } from 'drizzle-orm';
import { getSetting } from '../config.js';
import { runs } from '../db/schema.js';
import type { RunnerDeps } from './deps.js';
import { recordCrash } from './pipeline.js';

// Boot-time reconciliation (SPEC §9 "Record always runs"): a server crash can
// strand runs in a non-terminal status with no pipeline ever coming back for
// them (the Inngest run may be gone too). Anything older than
// runner.stale_run_minutes at boot is reconciled to fail + a crash report, so
// /status never shows a phantom "running" forever.
export async function reconcileStaleRuns(deps: RunnerDeps, now = new Date()): Promise<number[]> {
  const staleMinutes = await getSetting(deps.db, 'runner.stale_run_minutes');
  const cutoff = new Date(now.getTime() - staleMinutes * 60_000);
  const stale = await deps.db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        inArray(runs.status, ['queued', 'running', 'checking', 'judging', 'retrying']),
        // age by started_at when armed, created_at while still queued
        or(lt(runs.startedAt, cutoff), and(isNull(runs.startedAt), lt(runs.createdAt, cutoff))),
      ),
    );
  const reconciled: number[] = [];
  for (const row of stale) {
    await recordCrash(
      deps,
      row.id,
      new Error(
        `run was still non-terminal ${String(staleMinutes)}+ minutes after it started when the server booted — presumed lost in a crash/restart`,
      ),
    );
    reconciled.push(row.id);
  }
  if (reconciled.length > 0) {
    console.warn(
      `[reconcile] marked ${String(reconciled.length)} stale run(s) as failed at boot: ${reconciled.join(', ')}`,
    );
  }
  return reconciled;
}

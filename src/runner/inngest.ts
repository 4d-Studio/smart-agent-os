import { eq } from 'drizzle-orm';
import { Inngest } from 'inngest';
import { z } from 'zod';
import { runs } from '../db/schema.js';
import type { RunnerDeps, StepLike } from './deps.js';
import { enqueueRun, RUN_REQUESTED } from './enqueue.js';
import { recordCrash, runPipeline, TERMINAL_RUN_STATUSES } from './pipeline.js';
import { cleanupTranscripts, tickCron } from './tick.js';

export const inngest = new Inngest({ id: 'smart-agent-os' });

const runRequestedData = z.object({ runId: z.number().int() });

// Shape of Inngest's "inngest/function.failed" payload — the original event
// is nested under data.event.
const failureEventData = z.object({ event: z.object({ data: runRequestedData }) });

// Inngest's step API narrowed to the pipeline's StepLike (its return types
// are Jsonify-wrapped; our step returns are plain JSON, so the cast is sound).
interface InngestStepish {
  run: (id: string, fn: () => Promise<unknown>) => Promise<unknown>;
  sleep: (id: string, ms: number) => Promise<void>;
}

function toStepLike(step: InngestStepish): StepLike {
  return {
    run: async <T>(name: string, fn: () => Promise<T>): Promise<T> =>
      (await step.run(name, fn)) as T,
    sleep: (name, ms) => step.sleep(name, ms),
  };
}

export function createRunnerFunctions(deps: RunnerDeps) {
  // Retention sweep rides the minutely tick but runs at most once an hour;
  // a failure must never break cron scheduling.
  let lastCleanupMs = 0;

  // SPEC §9 cron scheduling: tick every minute, enqueue due runs.
  const cronTick = inngest.createFunction(
    { id: 'cron-tick', triggers: [{ cron: '* * * * *' }] },
    async () => {
      const fired = await tickCron(deps.db, (args) =>
        enqueueRun({ db: deps.db, notifier: deps.notifier, send: (event) => inngest.send(event) }, args),
      );
      if (Date.now() - lastCleanupMs >= 3_600_000) {
        lastCleanupMs = Date.now();
        try {
          const deleted = await cleanupTranscripts(deps.db, deps.dataDir);
          if (deleted.length > 0) {
            console.log(`[tick] transcript retention: deleted ${String(deleted.length)} file(s)`);
          }
        } catch (err) {
          console.error('[tick] transcript retention sweep failed:', err);
        }
      }
      return { fired };
    },
  );

  const runWorkflow = inngest.createFunction(
    {
      id: 'run-workflow',
      // Exhausted-retry safety net: if the pipeline function itself fails all
      // its Inngest retries, the run must STILL Record (silence is impossible).
      onFailure: async ({ event, error }) => {
        const parsed = failureEventData.safeParse(event.data);
        if (!parsed.success) return;
        const runId = parsed.data.event.data.runId;
        const rows = await deps.db.select().from(runs).where(eq(runs.id, runId));
        const status = rows[0]?.status;
        if (status === undefined || (TERMINAL_RUN_STATUSES as readonly string[]).includes(status)) {
          return; // already recorded (or the run never existed)
        }
        await recordCrash(deps, runId, error);
      },
      triggers: [{ event: RUN_REQUESTED }],
    },
    async ({ event, step }) => {
      const { runId } = runRequestedData.parse(event.data);
      await runPipeline(deps, runId, toStepLike(step));
    },
  );

  return [cronTick, runWorkflow];
}

import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { agents, runs } from '../db/schema.js';
import { agentDefinitionSchema } from '../engine/definition.js';
import type { Notifier } from '../notify/types.js';
import { recordRun } from './record.js';

// A run row is created at ENQUEUE time (status queued), not in Arm: the row
// is both the cron dedupe record (trigger.scheduledFor) and the thing the
// kill switch can cancel before a pipeline ever starts.

export type SendEvent = (event: { name: string; data: { runId: number } }) => Promise<unknown>;

export interface EnqueueDeps {
  db: Db;
  notifier: Notifier;
  send: SendEvent;
}

export interface EnqueueArgs {
  agentId: string;
  workflowId: string;
  trigger: Record<string, unknown>; // { type, ...specifics, payload? }
  chain?: number[];
}

export const RUN_REQUESTED = 'smart-os/run.requested';

export async function enqueueRun(deps: EnqueueDeps, args: EnqueueArgs): Promise<number> {
  const { db } = deps;
  const [row] = await db
    .insert(runs)
    .values({
      agentId: args.agentId,
      workflowId: args.workflowId,
      trigger: args.trigger,
      chain: args.chain ?? [],
      status: 'queued',
    })
    .returning({ id: runs.id });
  if (!row) throw new Error('runs insert returned no row');
  try {
    await deps.send({ name: RUN_REQUESTED, data: { runId: row.id } });
  } catch (err) {
    // Row insert + event send are non-atomic. A row stuck 'queued' with no
    // event would rot forever AND its trigger.scheduledFor would suppress the
    // cron occurrence silently — so mark it fail and Record a failure report.
    // The next cron occurrence has a fresh scheduledFor and enqueues normally.
    const message = err instanceof Error ? err.message : String(err);
    await recordEnqueueFailure(deps, row.id, args, message);
    throw new Error(`run ${row.id} was queued but its enqueue event failed to send: ${message}`, {
      cause: err,
    });
  }
  return row.id;
}

async function recordEnqueueFailure(
  deps: EnqueueDeps,
  runId: number,
  args: EnqueueArgs,
  message: string,
): Promise<void> {
  const agentRows = await deps.db.select().from(agents).where(eq(agents.id, args.agentId));
  const agentRow = agentRows[0];
  const parsed = agentRow ? agentDefinitionSchema.safeParse(agentRow.definition) : undefined;
  const def = parsed?.success ? parsed.data : undefined;
  const reportType = def?.workflows.find((w) => w.id === args.workflowId)?.report.type;
  // recordRun flips the row to 'fail' (with the error) and posts the report.
  await recordRun(deps, {
    runId,
    agentId: args.agentId,
    workflowId: args.workflowId,
    reportType: reportType ?? 'unknown',
    homeTopic: agentRow?.homeTopic ?? null,
    outcome: {
      status: 'fail',
      reportStatus: 'fail',
      text: `Run could not be enqueued — the event send to the queue failed: ${message}`,
      artifacts: [],
      error: `enqueue event send failed: ${message}`,
      costUsd: 0,
      attemptCount: 0,
    },
  });
}

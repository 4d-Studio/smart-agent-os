import { eq } from 'drizzle-orm';
import { getSetting } from '../config.js';
import { events, reports, runs } from '../db/schema.js';
import { workflowMedianCostUsd } from '../evals/queries.js';
import type { StatusHandle } from '../notify/types.js';
import { formatReport, type ReportEnvelope } from '../reports/format.js';
import { routeEvent } from '../router/index.js';
import type { RunnerDeps } from './deps.js';
import { enqueueRun } from './enqueue.js';

// SPEC §9 stage 6 — Record. The runner (never the worker) writes the reports
// row, updates the run, emits the event, posts the formatted report, and
// pings #General on fail. Every run path funnels here; silence is impossible.

export interface RunOutcome {
  status: 'success' | 'fail' | 'killed';
  reportStatus: 'success' | 'fail'; // reports enum has no 'killed' — killed runs record fail
  text: string;
  artifacts: string[]; // volume-relative paths
  escalation?: string;
  error?: string;
  costUsd: number;
  attemptCount: number;
  transcriptPath?: string;
  verdictLines?: string[]; // Judge's per-eval lines for the formatted report (SPEC §12)
}

export interface RecordArgs {
  runId: number;
  agentId: string;
  workflowId: string;
  reportType: string;
  homeTopic: number | null;
  statusHandle?: StatusHandle;
  outcome: RunOutcome;
}

// Record needs only db + notifier (+ send to route events) — callers without
// a full RunnerDeps (e.g. enqueue's send-failure path) can still Record.
export type RecordDeps = Pick<RunnerDeps, 'db' | 'notifier' | 'send'>;

export async function recordRun(deps: RecordDeps, args: RecordArgs): Promise<void> {
  const { db, notifier } = deps;
  const { runId, agentId, workflowId, reportType, homeTopic, statusHandle, outcome } = args;
  const now = new Date();

  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const runRow = runRows[0];
  const startedAt = runRow?.startedAt ?? now;
  const durationMs = Math.max(0, now.getTime() - startedAt.getTime());
  const chain = (runRow?.chain ?? []) as number[];

  await db
    .update(runs)
    .set({
      status: outcome.status,
      attemptCount: outcome.attemptCount,
      finishedAt: now,
      costUsd: outcome.costUsd.toFixed(6),
      error: outcome.error ?? null,
      transcriptPath: outcome.transcriptPath ?? null,
    })
    .where(eq(runs.id, runId));

  const reportText = outcome.escalation
    ? `${outcome.text}\n\nESCALATION: ${outcome.escalation}`
    : outcome.text;
  // Idempotent on retry: Record runs inside a durable step — a crash after a
  // partial Record replays the whole function, which must not mint a second
  // report/event row or double-wake downstream agents (runs:reports are 1:1).
  const existingReports = await db.select().from(reports).where(eq(reports.runId, runId));
  let reportRow = existingReports[0];
  if (!reportRow) {
    [reportRow] = await db
      .insert(reports)
      .values({
        runId,
        agentId,
        workflowId,
        type: reportType,
        status: outcome.reportStatus,
        text: reportText,
        artifacts: outcome.artifacts,
        metrics: { attemptCount: outcome.attemptCount, durationMs, costUsd: outcome.costUsd },
      })
      .returning();
  }
  if (!reportRow) throw new Error(`reports insert for run ${runId} returned no row`);

  const existingEvents = await db.select().from(events).where(eq(events.reportId, reportRow.id));
  let eventRow = existingEvents[0];
  if (!eventRow) {
    [eventRow] = await db
      .insert(events)
      .values({
        sourceAgent: agentId,
        workflowId,
        on: `report.${outcome.reportStatus}`,
        reportId: reportRow.id,
        routed: [],
      })
      .returning();
  }
  if (!eventRow) throw new Error(`events insert for run ${runId} returned no row`);

  // SPEC §11 — route the event to downstream agent_event workflows. Routing
  // failures are logged, never thrown: the report is already recorded, and a
  // retried Record step must not double-post it. An event that already routed
  // (non-empty routed) is never routed again.
  const send = deps.send;
  if (send && (eventRow.routed as number[]).length === 0) {
    try {
      await routeEvent(
        {
          db,
          notifier,
          enqueue: (args) => enqueueRun({ db, notifier, send }, args),
        },
        {
          eventId: eventRow.id,
          sourceAgent: agentId,
          workflowId,
          on: `report.${outcome.reportStatus}`,
          reportId: reportRow.id,
          sourceRunId: runId,
          chain,
          report: {
            reportId: reportRow.id,
            agentId,
            workflowId,
            type: reportType,
            status: outcome.reportStatus,
            text: reportText,
            artifacts: outcome.artifacts,
          },
        },
      );
    } catch (err) {
      console.error(`[record] event routing failed for run ${runId}:`, err);
    }
  }

  const envelope: ReportEnvelope = {
    agentId,
    workflowId,
    reportType,
    status: outcome.reportStatus,
    ...(outcome.status === 'killed' && { killed: true }),
    text: outcome.text,
    costUsd: outcome.costUsd,
    durationMs,
    artifacts: outcome.artifacts,
    ...(outcome.verdictLines !== undefined &&
      outcome.verdictLines.length > 0 && { verdicts: outcome.verdictLines }),
    ...(outcome.escalation !== undefined && { escalation: outcome.escalation }),
    ...(chain.length > 0 && { chain }),
  };
  const formatted = formatReport(envelope);

  if (statusHandle) {
    const outcomeWord = outcome.status === 'killed' ? 'killed' : outcome.status;
    // SPEC §9 stage 1: "cost appears at completion" — the final in-place edit
    // is where the human sees what the run cost (BUGS #61).
    await notifier.editRunStatus(
      statusHandle,
      `${workflowId} — ${outcomeWord} — $${outcome.costUsd.toFixed(2)}`,
    );
  }
  await notifier.postReport(homeTopic, formatted);

  if (outcome.reportStatus === 'fail' && (await getSetting(db, 'telegram.general_topic_pings'))) {
    await notifier.pingGeneral(
      `❌ ${agentId} · ${workflowId} ${outcome.status === 'killed' ? 'was killed' : 'failed'} (run ${runId})${outcome.escalation ? ' — needs attention' : ''}`,
    );
  }

  // SPEC §9 cost tripwire: run cost > multiplier × the workflow's median →
  // ping #General. Monitoring only — it NEVER stops or fails the run, and a
  // failure HERE must never throw: everything essential is already written,
  // and a throw would retry the whole Record step for a cosmetic ping.
  try {
    // SPEC §12: every #General ping honors telegram.general_topic_pings.
    const multiplier = await getSetting(db, 'runner.cost_tripwire_multiplier');
    const median = await workflowMedianCostUsd(db, agentId, workflowId, runId);
    if (
      median !== null &&
      outcome.costUsd > multiplier * median &&
      (await getSetting(db, 'telegram.general_topic_pings'))
    ) {
      await notifier.pingGeneral(
        `⚠️ cost tripwire: ${agentId} · ${workflowId} run ${runId} cost $${outcome.costUsd.toFixed(4)} — over ${multiplier}× the workflow median ($${median.toFixed(4)}). The run was not stopped.`,
      );
    }
  } catch (err) {
    console.error(`[record] cost tripwire check failed for run ${runId}:`, err);
  }
}

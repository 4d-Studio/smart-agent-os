import { and, desc, eq, gte, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { reports, runs, verdicts } from '../db/schema.js';

// SPEC §12 — my_history: an agent answers "what did you do yesterday?" from
// Postgres, not vibes. Agents may query only themselves; 'fleet' scope exists
// for the CEO (M3 wires the authorization — callers grant it, this module
// only enforces that 'self' can never cross agents).

export type HistoryScope = 'self' | 'fleet';

export interface HistoryArgs {
  actor: string; // the agent asking
  scope?: HistoryScope; // default 'self'
  agentId?: string; // fleet scope: narrow to one agent; omitted = everyone
  limit?: number; // per section, default 20
  since?: Date;
}

export interface RunHistoryEntry {
  runId: number;
  agentId: string;
  workflowId: string;
  status: string;
  trigger: unknown;
  startedAt: Date | null;
  finishedAt: Date | null;
  costUsd: number | null;
  error: string | null;
}

export interface ReportHistoryEntry {
  reportId: number;
  runId: number;
  agentId: string;
  workflowId: string;
  type: string;
  status: string;
  text: string;
  at: Date;
}

export interface VerdictHistoryEntry {
  runId: number;
  agentId: string;
  attemptIndex: number;
  evalId: string;
  kind: string;
  pass: boolean;
  retry: boolean;
  steering: string | null;
  at: Date;
}

export interface AgentHistory {
  runs: RunHistoryEntry[];
  reports: ReportHistoryEntry[];
  verdicts: VerdictHistoryEntry[];
}

export async function myHistory(db: Db, args: HistoryArgs): Promise<AgentHistory> {
  const scope = args.scope ?? 'self';
  if (scope === 'self' && args.agentId !== undefined && args.agentId !== args.actor) {
    throw new Error(
      `my_history: agent "${args.actor}" may only query itself (asked for "${args.agentId}")`,
    );
  }
  // self scope pins the target to the actor; fleet may target anyone or everyone
  const target = scope === 'self' ? args.actor : args.agentId;
  const limit = args.limit ?? 20;

  const runConds: SQL[] = [];
  if (target !== undefined) runConds.push(eq(runs.agentId, target));
  if (args.since !== undefined) runConds.push(gte(runs.startedAt, args.since));
  const runRows = await db
    .select()
    .from(runs)
    .where(and(...runConds))
    .orderBy(desc(runs.id))
    .limit(limit);

  const reportConds: SQL[] = [];
  if (target !== undefined) reportConds.push(eq(reports.agentId, target));
  if (args.since !== undefined) reportConds.push(gte(reports.at, args.since));
  const reportRows = await db
    .select()
    .from(reports)
    .where(and(...reportConds))
    .orderBy(desc(reports.id))
    .limit(limit);

  const verdictConds: SQL[] = [];
  if (target !== undefined) verdictConds.push(eq(runs.agentId, target));
  if (args.since !== undefined) verdictConds.push(gte(verdicts.at, args.since));
  const verdictRows = await db
    .select({ verdict: verdicts, agentId: runs.agentId })
    .from(verdicts)
    .innerJoin(runs, eq(verdicts.runId, runs.id))
    .where(and(...verdictConds))
    .orderBy(desc(verdicts.id))
    .limit(limit);

  return {
    runs: runRows.map((r) => ({
      runId: r.id,
      agentId: r.agentId,
      workflowId: r.workflowId,
      status: r.status,
      trigger: r.trigger,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      costUsd: r.costUsd === null ? null : Number(r.costUsd),
      error: r.error,
    })),
    reports: reportRows.map((r) => ({
      reportId: r.id,
      runId: r.runId,
      agentId: r.agentId,
      workflowId: r.workflowId,
      type: r.type,
      status: r.status,
      text: r.text,
      at: r.at,
    })),
    verdicts: verdictRows.map(({ verdict: v, agentId }) => ({
      runId: v.runId,
      agentId,
      attemptIndex: v.attemptIndex,
      evalId: v.evalId,
      kind: v.kind,
      pass: v.pass,
      retry: v.retry,
      steering: v.steering,
      at: v.at,
    })),
  };
}

import { desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { agents, runs } from '../db/schema.js';
import { evalPassRates, passRateDrift, retryEffectiveness } from '../evals/queries.js';

// SPEC §8 /status — deterministic queries over Postgres, no LLM. The verdict
// ledger is surfaced here too (SPEC §10.2): per-eval pass rates on an agent's
// /status; fleet pass rate, drift, and retry effectiveness in #General.

const RUN_ICON: Record<string, string> = {
  success: '✅',
  fail: '❌',
  killed: '⛔',
  queued: '⏳',
  running: '▶',
  checking: '▶',
  judging: '▶',
  retrying: '🔁',
};

interface RunStats {
  total: number;
  success: number;
  fail: number;
}

async function runStats(db: Db, agentId: string): Promise<RunStats> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      success: sql<number>`count(*) filter (where ${runs.status} = 'success')::int`,
      fail: sql<number>`count(*) filter (where ${runs.status} in ('fail', 'killed'))::int`,
    })
    .from(runs)
    .where(eq(runs.agentId, agentId));
  return row ?? { total: 0, success: 0, fail: 0 };
}

function passRateLine(stats: RunStats): string {
  const finished = stats.success + stats.fail;
  if (finished === 0) return 'no finished runs yet';
  const pct = Math.round((stats.success / finished) * 100);
  return `pass rate ${String(pct)}% (${String(stats.success)}/${String(finished)} finished runs)`;
}

function pct(rate: number): string {
  return `${String(Math.round(rate * 100))}%`;
}

function runLine(run: typeof runs.$inferSelect): string {
  const icon = RUN_ICON[run.status] ?? '·';
  const cost = run.costUsd !== null ? ` · $${Number(run.costUsd).toFixed(4)}` : '';
  const when = (run.finishedAt ?? run.startedAt)?.toISOString().slice(0, 16).replace('T', ' ');
  return `${icon} run ${String(run.id)} · ${run.workflowId} — ${run.status}${cost}${when ? ` · ${when}` : ''}`;
}

export async function agentStatusText(db: Db, agentId: string): Promise<string> {
  const agentRows = await db.select().from(agents).where(eq(agents.id, agentId));
  const agent = agentRows[0];
  if (!agent) return `agent "${agentId}" does not exist`;
  const stats = await runStats(db, agentId);
  const recent = await db
    .select()
    .from(runs)
    .where(eq(runs.agentId, agentId))
    .orderBy(desc(runs.id))
    .limit(5);
  const lines = [`${agentId} — ${agent.state}`, passRateLine(stats)];
  const evalRates = await evalPassRates(db, { agentId });
  if (evalRates.length > 0) {
    lines.push('', 'eval pass rates:');
    for (const r of evalRates) {
      lines.push(`• ${r.workflowId} · ${r.evalId} — ${pct(r.passRate)} (${String(r.passed)}/${String(r.total)})`);
    }
  }
  if (recent.length > 0) {
    lines.push('', 'recent runs:');
    for (const run of recent) lines.push(runLine(run));
  }
  return lines.join('\n');
}

export async function fleetStatusText(db: Db): Promise<string> {
  const allAgents = await db.select().from(agents);
  if (allAgents.length === 0) {
    return 'No agents yet. The creation wizard is not built yet (M3) — agents can currently only be created through the engine API.';
  }
  const lines: string[] = [`Fleet — ${String(allAgents.length)} agent(s):`, ''];
  for (const agent of allAgents) {
    const stats = await runStats(db, agent.id);
    const last = await db
      .select()
      .from(runs)
      .where(eq(runs.agentId, agent.id))
      .orderBy(desc(runs.id))
      .limit(1);
    lines.push(`• ${agent.id} — ${agent.state} · ${passRateLine(stats)}`);
    const lastRun = last[0];
    if (lastRun) lines.push(`  last: ${runLine(lastRun)}`);
  }
  const evalLines = await fleetEvalLines(db);
  if (evalLines.length > 0) lines.push('', ...evalLines);
  return lines.join('\n');
}

// Fleet-level verdict-ledger summary (SPEC §10.2): overall eval pass rate,
// retry effectiveness, and pass-rate drift — compact, no walls of text.
async function fleetEvalLines(db: Db): Promise<string[]> {
  const rates = await evalPassRates(db);
  if (rates.length === 0) return [];
  const passed = rates.reduce((sum, r) => sum + r.passed, 0);
  const total = rates.reduce((sum, r) => sum + r.total, 0);
  const parts = [`evals: ${pct(passed / total)} pass (${String(passed)}/${String(total)} verdicts)`];
  const retry = await retryEffectiveness(db);
  if (retry.steeredRuns > 0) {
    parts.push(`steered retries recovered ${String(retry.recovered)}/${String(retry.steeredRuns)}`);
  }
  const lines = [parts.join(' · ')];
  const drift = await passRateDrift(db, { bucket: 'day', days: 14 });
  if (drift.length >= 2) {
    const first = drift[0]!;
    const last = drift.at(-1)!;
    lines.push(`drift (daily, last 14d): ${pct(first.passRate)} → ${pct(last.passRate)}`);
  }
  return lines;
}

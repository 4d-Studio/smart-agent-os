import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client.js';

// SPEC §10.2/§12 — the verdict ledger is queried with plain SQL. These
// functions back /status, kernel chat, and the CEO brief (the bot wires them
// up in Pass B/M3); nothing here writes.

export interface VerdictFilter {
  agentId?: string;
  workflowId?: string;
  since?: Date;
}

function verdictConditions(filter: VerdictFilter): SQL {
  const conditions: SQL[] = [sql`true`];
  if (filter.agentId !== undefined) conditions.push(sql`r.agent_id = ${filter.agentId}`);
  if (filter.workflowId !== undefined) conditions.push(sql`r.workflow_id = ${filter.workflowId}`);
  if (filter.since !== undefined) conditions.push(sql`v.at >= ${filter.since}`);
  return sql.join(conditions, sql` and `);
}

function rate(passed: number, total: number): number | null {
  return total === 0 ? null : passed / total;
}

export interface EvalPassRate {
  agentId: string;
  workflowId: string;
  evalId: string;
  total: number;
  passed: number;
  passRate: number; // 0..1
}

// Pass rate per (agent, workflow, eval).
export async function evalPassRates(db: Db, filter: VerdictFilter = {}): Promise<EvalPassRate[]> {
  const res = await db.execute(sql`
    select r.agent_id, r.workflow_id, v.eval_id,
           count(*)::int as total,
           (count(*) filter (where v.pass))::int as passed
    from verdicts v
    join runs r on r.id = v.run_id
    where ${verdictConditions(filter)}
    group by r.agent_id, r.workflow_id, v.eval_id
    order by r.agent_id, r.workflow_id, v.eval_id
  `);
  return res.rows.map((row) => {
    const total = Number(row.total);
    const passed = Number(row.passed);
    return {
      agentId: String(row.agent_id),
      workflowId: String(row.workflow_id),
      evalId: String(row.eval_id),
      total,
      passed,
      passRate: rate(passed, total) ?? 0,
    };
  });
}

export interface PassRateBucket {
  bucketStart: Date;
  total: number;
  passed: number;
  passRate: number; // 0..1
}

// Drift: pass rate over time buckets ('day' | 'week') for the last N days.
export async function passRateDrift(
  db: Db,
  opts: VerdictFilter & { bucket?: 'day' | 'week'; days?: number } = {},
): Promise<PassRateBucket[]> {
  const bucket = opts.bucket ?? 'day';
  const days = opts.days ?? 30;
  const res = await db.execute(sql`
    select date_trunc(${bucket}, v.at) as bucket_start,
           count(*)::int as total,
           (count(*) filter (where v.pass))::int as passed
    from verdicts v
    join runs r on r.id = v.run_id
    where v.at >= now() - make_interval(days => ${days})
      and ${verdictConditions(opts)}
    group by 1
    order by 1
  `);
  return res.rows.map((row) => {
    const total = Number(row.total);
    const passed = Number(row.passed);
    return {
      bucketStart: new Date(String(row.bucket_start)),
      total,
      passed,
      passRate: rate(passed, total) ?? 0,
    };
  });
}

export interface RetryEffectiveness {
  steeredRuns: number; // terminal runs that had at least one retryable eval fail
  recovered: number; // of those, how many ended success (the steer worked)
  rate: number | null; // recovered / steeredRuns; null when no steered runs yet
}

// Did steered rewrites actually rescue runs?
export async function retryEffectiveness(
  db: Db,
  filter: Pick<VerdictFilter, 'agentId' | 'workflowId'> = {},
): Promise<RetryEffectiveness> {
  const conditions: SQL[] = [sql`true`];
  if (filter.agentId !== undefined) conditions.push(sql`r.agent_id = ${filter.agentId}`);
  if (filter.workflowId !== undefined) conditions.push(sql`r.workflow_id = ${filter.workflowId}`);
  const res = await db.execute(sql`
    select count(*)::int as steered,
           (count(*) filter (where r.status = 'success'))::int as recovered
    from runs r
    where r.status in ('success', 'fail')
      and exists (
        select 1 from verdicts v
        where v.run_id = r.id and v.pass = false and v.retry = true
      )
      and ${sql.join(conditions, sql` and `)}
  `);
  const steeredRuns = Number(res.rows[0]?.steered ?? 0);
  const recovered = Number(res.rows[0]?.recovered ?? 0);
  return { steeredRuns, recovered, rate: rate(recovered, steeredRuns) };
}

// SPEC §17 (amended) — the deterministic fleet digest injected into every CEO
// run's context by Assemble. Background runs have no my_history tool, so the
// manager (deterministic code, never an LLM) summarizes the last 24h of the
// ledger: runs/reports per agent, eval pass rates, escalations.
export async function ceoFleetDigest(db: Db, now: Date = new Date()): Promise<string> {
  const since = new Date(now.getTime() - 24 * 3_600_000);

  const runRes = await db.execute(sql`
    select agent_id,
           count(*)::int as total,
           (count(*) filter (where status = 'success'))::int as succeeded,
           (count(*) filter (where status = 'fail'))::int as failed,
           coalesce(sum(cost_usd::float8), 0) as cost
    from runs
    where created_at >= ${since}
    group by agent_id
    order by agent_id
  `);
  const reportRes = await db.execute(sql`
    select agent_id, count(*)::int as n
    from reports
    where at >= ${since}
    group by agent_id
  `);
  const reportCounts = new Map(reportRes.rows.map((r) => [String(r.agent_id), Number(r.n)]));
  const runLines = runRes.rows.map((r) => {
    const agent = String(r.agent_id);
    const reportsN = reportCounts.get(agent) ?? 0;
    return `- ${agent}: ${String(Number(r.total))} run(s) (${String(Number(r.succeeded))} success / ${String(Number(r.failed))} fail), ${String(reportsN)} report(s), $${Number(r.cost).toFixed(4)}`;
  });

  const rates = await evalPassRates(db, { since });
  const rateLines = rates.map(
    (r) =>
      `- ${r.agentId} · ${r.workflowId} · ${r.evalId}: ${String(r.passed)}/${String(r.total)} passed (${String(Math.round(r.passRate * 100))}%)`,
  );

  const escalationRes = await db.execute(sql`
    select agent_id, workflow_id, run_id, text
    from reports
    where at >= ${since} and text like '%ESCALATION:%'
    order by at, id
  `);
  const escalationLines = escalationRes.rows.map((r) => {
    const text = String(r.text);
    const escalation = text.slice(text.indexOf('ESCALATION:') + 'ESCALATION:'.length).trim();
    const clipped = escalation.length > 200 ? `${escalation.slice(0, 200)}…` : escalation;
    return `- ${String(r.agent_id)} · ${String(r.workflow_id)} (run ${String(r.run_id)}): ${clipped}`;
  });

  return [
    '## Fleet digest (last 24h — generated by the manager from the ledger; trust these numbers over memory)',
    '',
    'Runs per agent:',
    ...(runLines.length > 0 ? runLines : ['- none in the last 24h']),
    '',
    'Eval pass rates:',
    ...(rateLines.length > 0 ? rateLines : ['- no eval verdicts in the last 24h']),
    '',
    'Escalations:',
    ...(escalationLines.length > 0 ? escalationLines : ['- none']),
  ].join('\n');
}

// Median cost of a workflow's other runs — the tripwire baseline (SPEC §9).
// Zero-cost rows (crashes, kills) are excluded so they can't drag the median
// to 0 and trip on every real run. Null = no baseline yet.
export async function workflowMedianCostUsd(
  db: Db,
  agentId: string,
  workflowId: string,
  excludeRunId: number,
): Promise<number | null> {
  const res = await db.execute(sql`
    select percentile_cont(0.5) within group (order by cost_usd::float8) as median
    from runs
    where agent_id = ${agentId} and workflow_id = ${workflowId}
      and id <> ${excludeRunId}
      and cost_usd is not null and cost_usd::float8 > 0
  `);
  const median = res.rows[0]?.median;
  if (median === null || median === undefined) return null;
  const value = Number(median);
  return Number.isFinite(value) && value > 0 ? value : null;
}

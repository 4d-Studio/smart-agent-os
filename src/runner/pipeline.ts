import { readFile } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { posix } from 'node:path';
import { and, count, eq, notInArray, sql } from 'drizzle-orm';
import { getSetting } from '../config.js';
import { agents, attempts, runs } from '../db/schema.js';
import { CEO_AGENT_ID } from '../engine/ceo-template.js';
import { agentDefinitionSchema, type Workflow } from '../engine/definition.js';
import { agentHome, soulPath } from '../engine/soul.js';
import { ceoFleetDigest } from '../evals/queries.js';
import { runWorkflowEvals } from '../evals/run.js';
import { mergeSteering, truncate, verdictLine, type EvalOutcome } from '../evals/verdict.js';
import type { MemoryChoice } from '../memory/types.js';
import type { StatusHandle } from '../notify/types.js';
import { skillsPointer } from '../volume/seed.js';
import { checkOutputContract, type CheckResult } from './check.js';
import type { RunnerDeps, StepLike } from './deps.js';
import type { LiveRunHandle } from './kill.js';
import { recordRun, type RunOutcome } from './record.js';

// SPEC §9 — the runner, stages as durable steps: Arm → Assemble → Execute →
// Check → Judge → Record. Record ALWAYS runs: every path, including crashes
// and kills, funnels into a recordRun call.

interface Armed {
  runId: number;
  agentId: string;
  workflowId: string;
  reportType: string;
  homeTopic: number | null;
  statusHandle: StatusHandle;
  trigger: Record<string, unknown>;
  workflow: Workflow;
  memoryChoice: MemoryChoice;
}

interface AssembledContext {
  systemPrompt: string;
  cwd: string;
}

type ExecOutcome =
  | { kind: 'ok'; sessionRef: string; transcriptPath: string; costUsd: number; attemptCount: number }
  | { kind: 'killed'; costUsd: number; attemptCount: number }
  | { kind: 'crashed'; error: string; costUsd: number; attemptCount: number };

export const TERMINAL_RUN_STATUSES = ['success', 'fail', 'killed'] as const;
const TERMINAL = new Set<string>(TERMINAL_RUN_STATUSES);

async function isRunKilled(deps: RunnerDeps, runId: number): Promise<boolean> {
  const rows = await deps.db.select().from(runs).where(eq(runs.id, runId));
  return rows[0]?.status === 'killed';
}

// Every mid-pipeline status write is conditional on not-terminal: once the
// kill switch lands 'killed' on the row, no stage transition may undo it.
async function setRunStatus(
  deps: RunnerDeps,
  runId: number,
  status: 'running' | 'checking' | 'judging' | 'retrying',
): Promise<void> {
  await deps.db
    .update(runs)
    .set({ status })
    .where(and(eq(runs.id, runId), notInArray(runs.status, [...TERMINAL_RUN_STATUSES])));
}

// Stage 1 — Arm: claim the queued row, flip it to running, post the live
// status message. Skips runs that are already terminal (e.g. killed while
// queued — killAgentRuns recorded those).
async function arm(deps: RunnerDeps, runId: number): Promise<Armed | { skip: true }> {
  const runRows = await deps.db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];
  if (!run) throw new Error(`run ${runId} does not exist`);
  if (TERMINAL.has(run.status)) return { skip: true };

  const agentRows = await deps.db.select().from(agents).where(eq(agents.id, run.agentId));
  const agentRow = agentRows[0];
  if (!agentRow) throw new Error(`agent "${run.agentId}" does not exist`);
  const def = agentDefinitionSchema.parse(agentRow.definition);
  const workflow = def.workflows.find((w) => w.id === run.workflowId);
  if (!workflow) throw new Error(`workflow "${run.workflowId}" not found on agent "${run.agentId}"`);

  // A paused/draft agent must not run (SPEC §8 /pause disarms triggers) — an
  // event may still be in flight from before the pause. Refuse quietly: mark
  // the queued row killed (bookkeeping so /status stays honest), record nothing.
  if (agentRow.state !== 'active') {
    await deps.db
      .update(runs)
      .set({ status: 'killed', error: `agent "${run.agentId}" is ${agentRow.state} — run refused at arm` })
      .where(and(eq(runs.id, runId), eq(runs.status, 'queued')));
    return { skip: true };
  }

  // TOCTOU guard vs the kill switch: claim the row with a conditional UPDATE.
  // killAgentRuns lands rows in 'killed' (terminal) with the same style of
  // conditional update, so exactly one side ever wins this row.
  const claimed = await deps.db
    .update(runs)
    .set({ status: 'running', startedAt: run.startedAt ?? new Date() })
    .where(and(eq(runs.id, runId), notInArray(runs.status, [...TERMINAL_RUN_STATUSES])))
    .returning({ id: runs.id });
  if (claimed.length === 0) return { skip: true }; // killed (or finished) since we read it
  // SPEC §11 — event-routed runs say who woke them.
  const trigger = run.trigger as Record<string, unknown>;
  const wokenBy =
    trigger.type === 'agent_event' && typeof trigger.source === 'string'
      ? ` — woken by ${trigger.source}'s report`
      : '';
  const statusHandle = await deps.notifier.postRunStatus(
    agentRow.homeTopic,
    `▶ running ${workflow.id}${wokenBy}…`,
  );
  return {
    runId,
    agentId: run.agentId,
    workflowId: run.workflowId,
    reportType: workflow.report.type,
    homeTopic: agentRow.homeTopic,
    statusHandle,
    trigger: run.trigger as Record<string, unknown>,
    workflow,
    memoryChoice: def.memory,
  };
}

// Stage 2 — Assemble: SOUL.md + memory context (SPEC §16) + the shared-skills
// pointer (SPEC §14) + workflow instructions + trigger payload.
// NO auto-injected run history (explicit SPEC §9 decision) — with ONE
// sanctioned exception: the CEO's job IS the ledger, and background runs have
// no my_history tool, so its runs get a deterministic manager-generated fleet
// digest (SPEC §17; decision recorded in PLAN.md).
async function assemble(deps: RunnerDeps, a: Armed): Promise<AssembledContext> {
  let systemPrompt = await readFile(soulPath(deps.dataDir, a.agentId), 'utf8');
  // A memory backend outage must not brick the run (BUGS #48): proceed
  // memory-less with a visible one-line note instead of crashing Assemble.
  let memoryContext: string;
  try {
    memoryContext = deps.memory ? await deps.memory.context(a.agentId, a.memoryChoice) : '';
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[runner] memory context failed for ${a.agentId} (run ${String(a.runId)}):`, err);
    memoryContext = `memory unavailable: ${reason}`;
  }
  if (memoryContext !== '') systemPrompt += `\n\n## Memory\n\n${memoryContext}`;
  if (a.agentId === CEO_AGENT_ID) {
    try {
      systemPrompt += `\n\n${await ceoFleetDigest(deps.db)}`;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[runner] fleet digest failed for run ${String(a.runId)}:`, err);
      systemPrompt += `\n\n## Fleet digest\n\nfleet digest unavailable: ${reason}`;
    }
  }
  systemPrompt += `\n\n${await skillsPointer(deps.dataDir)}`;
  const cwd = join(agentHome(deps.dataDir, a.agentId), a.workflow.harness.cwd);
  await mkdir(cwd, { recursive: true });
  return { systemPrompt, cwd };
}

// Stage 3 — Execute with the infra-retry loop. side_effects: true means
// at-most-once: NO auto-retry (a crash after a possible side effect escalates
// instead). A kill races the substrate call so even a hung brain can't block
// the Record pass.
async function executeLoop(
  deps: RunnerDeps,
  a: Armed,
  ctx: AssembledContext,
  step: StepLike,
  live: LiveRunHandle,
): Promise<ExecOutcome> {
  const infraRetries = await getSetting(deps.db, 'runner.infra_retries');
  const maxAttempts = a.workflow.harness.side_effects ? 1 : 1 + infraRetries;
  // crashed attempts never report a cost (execute threw), so the run's cost
  // is the successful attempt's cost
  const cost = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await step.run(`execute-${attempt}`, async () => {
      await deps.db.insert(attempts).values({ runId: a.runId, index: attempt, startedAt: new Date() });
      const where = and(eq(attempts.runId, a.runId), eq(attempts.index, attempt));
      const substrate = deps.substrateFor(a.workflow.harness.substrate);
      const execPromise = substrate.execute({
        agentId: a.agentId,
        systemPrompt: ctx.systemPrompt,
        instructions: a.workflow.job.instructions,
        payload: a.trigger,
        cwd: ctx.cwd,
        ...(a.workflow.harness.model !== '' && { model: a.workflow.harness.model }),
      });
      // the race may abandon this promise; its rejection is handled below or never
      void execPromise.catch(() => undefined);
      try {
        const r = await Promise.race([execPromise, live.signal]);
        live.setSessionRef(r.sessionRef);
        await deps.db
          .update(attempts)
          .set({
            sessionRef: r.sessionRef,
            costUsd: r.costUsd.toFixed(6),
            finishedAt: new Date(),
            output: { transcriptPath: r.transcriptPath },
          })
          .where(where);
        return {
          ok: true as const,
          sessionRef: r.sessionRef,
          transcriptPath: r.transcriptPath,
          costUsd: r.costUsd,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await deps.db
          .update(attempts)
          .set({ finishedAt: new Date(), output: { error: message } })
          .where(where);
        return { ok: false as const, error: message };
      }
    });

    if (res.ok) {
      return {
        kind: 'ok',
        sessionRef: res.sessionRef,
        transcriptPath: res.transcriptPath,
        costUsd: cost + res.costUsd,
        attemptCount: attempt,
      };
    }
    if (await isRunKilled(deps, a.runId)) {
      return { kind: 'killed', costUsd: cost, attemptCount: attempt };
    }
    if (attempt < maxAttempts) {
      await setRunStatus(deps, a.runId, 'retrying');
      await step.sleep(`backoff-${attempt}`, 1000 * 2 ** (attempt - 1));
      await setRunStatus(deps, a.runId, 'running');
      continue;
    }
    return { kind: 'crashed', error: res.error, costUsd: cost, attemptCount: attempt };
  }
  throw new Error('unreachable: executeLoop exited without an outcome');
}

// Stage 4 — Check: mechanical output-contract check, no LLM.
async function runCheck(
  deps: RunnerDeps,
  a: Armed,
  exec: Extract<ExecOutcome, { kind: 'ok' }>,
): Promise<CheckResult> {
  await setRunStatus(deps, a.runId, 'checking');
  return checkOutputContract({
    contract: a.workflow.job.output_contract,
    home: agentHome(deps.dataDir, a.agentId),
    transcriptPath: exec.transcriptPath,
  });
}

function checkedOutcome(a: Armed, exec: Extract<ExecOutcome, { kind: 'ok' }>, check: CheckResult): RunOutcome {
  const contract = a.workflow.job.output_contract;
  const base = {
    costUsd: exec.costUsd,
    attemptCount: exec.attemptCount,
    transcriptPath: exec.transcriptPath,
  };
  if (!check.pass) {
    return {
      ...base,
      status: 'fail',
      reportStatus: 'fail',
      text: `Output contract failed: ${check.reason}`,
      artifacts: [],
      error: check.reason,
      // SPEC §9 stage 4: a contract fail is "report + escalation" — the job
      // didn't produce the thing, which is never eval-retryable (BUGS #58).
      escalation: `output contract failed (${check.reason}) — not eval-retryable; needs a human.`,
    };
  }
  const artifacts =
    contract.kind === 'artifact' ? [posix.join('agents', a.agentId, contract.path)] : [];
  const text =
    check.message !== undefined
      ? `Workflow ${a.workflowId} completed — ${contract.kind} contract satisfied.\n\n${check.message}`
      : `Workflow ${a.workflowId} completed — ${contract.kind} contract satisfied.`;
  return { ...base, status: 'success', reportStatus: 'success', text, artifacts };
}

function crashedOutcome(a: Armed, exec: Extract<ExecOutcome, { kind: 'crashed' }>): RunOutcome {
  const sideEffects = a.workflow.harness.side_effects;
  return {
    status: 'fail',
    reportStatus: 'fail',
    text: `Execute failed after ${exec.attemptCount} attempt(s): ${exec.error}`,
    artifacts: [],
    error: exec.error,
    costUsd: exec.costUsd,
    attemptCount: exec.attemptCount,
    ...(sideEffects && {
      escalation:
        'side_effects workflow crashed — the action may have happened; not retried (at-most-once). Needs a human check.',
    }),
  };
}

function killedOutcome(costUsd: number, attemptCount: number): RunOutcome {
  return {
    status: 'killed',
    reportStatus: 'fail',
    text: 'Run killed by user.',
    artifacts: [],
    error: 'killed',
    costUsd,
    attemptCount,
  };
}

// ---- Stage 5 — Judge (SPEC §9 stage 5, §10) --------------------------------

interface JudgedRound {
  attemptIndex: number;
  outcomes: EvalOutcome[];
}

// Escalation outcome: all attempts + verdicts attached to the report text.
function judgedFailOutcome(
  a: Armed,
  exec: Extract<ExecOutcome, { kind: 'ok' }>,
  rounds: JudgedRound[],
  totalCost: number,
  attemptCount: number,
  escalation: string,
): RunOutcome {
  const lines = rounds.flatMap((r) => r.outcomes.map((o) => `- attempt ${r.attemptIndex} · ${verdictLine(o)}`));
  return {
    status: 'fail',
    reportStatus: 'fail',
    text: `Workflow ${a.workflowId} failed quality checks.\n\nVerdicts:\n${lines.join('\n')}`,
    artifacts: [],
    error: escalation,
    costUsd: totalCost,
    attemptCount,
    transcriptPath: exec.transcriptPath,
    escalation,
    verdictLines: rounds.at(-1)?.outcomes.map(verdictLine) ?? [],
  };
}

// Run all evals in parallel, aggregate, steer-and-resume up to
// runner.max_steered_rewrites times, then escalate. Every round's verdicts
// are already rows by the time this returns (runWorkflowEvals records them).
async function judge(
  deps: RunnerDeps,
  a: Armed,
  exec: Extract<ExecOutcome, { kind: 'ok' }>,
  ctx: AssembledContext,
  firstCheck: CheckResult,
  step: StepLike,
  live: LiveRunHandle,
): Promise<RunOutcome> {
  const maxRewrites = await getSetting(deps.db, 'runner.max_steered_rewrites');
  const evalDeps = { db: deps.db, dataDir: deps.dataDir, substrateFor: deps.substrateFor };
  let attemptIndex = exec.attemptCount;
  let totalCost = exec.costUsd;
  let check = firstCheck;
  // claude-code forks to a NEW session id per resume; each steer step returns
  // (and persists) the latest ref so the chain survives a restart mid-judge.
  let sessionRef = exec.sessionRef;
  const rounds: JudgedRound[] = [];

  for (let rewrites = 0; ; rewrites++) {
    await setRunStatus(deps, a.runId, 'judging');
    let outcomes: EvalOutcome[];
    try {
      const judged = attemptIndex; // step names must be stable per round
      outcomes = await step.run(`judge-${judged}`, () => {
        const evalsPromise = runWorkflowEvals(evalDeps, {
          runId: a.runId,
          attemptIndex: judged,
          agentId: a.agentId,
          workflow: a.workflow,
          transcriptPath: exec.transcriptPath,
        });
        void evalsPromise.catch(() => undefined); // the race may abandon it
        return Promise.race([evalsPromise, live.signal]);
      });
    } catch (err) {
      if (await isRunKilled(deps, a.runId)) return killedOutcome(totalCost, attemptIndex);
      throw err;
    }
    totalCost += outcomes.reduce((sum, o) => sum + o.costUsd, 0);
    rounds.push({ attemptIndex, outcomes });

    // Aggregate (SPEC §9 stage 5). Infra-broken evals first: their verdicts
    // can't be trusted, so never steer on them — escalate.
    const infra = outcomes.filter((o) => o.infraFail !== undefined);
    if (infra.length > 0) {
      return judgedFailOutcome(
        a, exec, rounds, totalCost, attemptIndex,
        `eval infra-failure — ${infra.map((o) => `[${o.evalId}] ${o.infraFail ?? ''}`).join('; ')}. The verdict cannot be trusted; needs a human.`,
      );
    }
    const fails = outcomes.filter((o) => !o.pass);
    if (fails.length === 0) {
      const success = checkedOutcome(a, { ...exec, costUsd: totalCost, attemptCount: attemptIndex }, check);
      return { ...success, verdictLines: outcomes.map(verdictLine) };
    }
    const broken = fails.filter((o) => !o.retry);
    if (broken.length > 0) {
      return judgedFailOutcome(
        a, exec, rounds, totalCost, attemptIndex,
        `eval(s) ${broken.map((o) => o.evalId).join(', ')} failed with retry: false — broken, not steerable; needs a human.`,
      );
    }
    if (rewrites >= maxRewrites) {
      return judgedFailOutcome(
        a, exec, rounds, totalCost, attemptIndex,
        `still failing evals after ${maxRewrites} steered rewrite(s); needs a human.`,
      );
    }

    // Steered retry: merged steering → resume() into the SAME worker session.
    const steering = mergeSteering(outcomes);
    attemptIndex += 1;
    const attemptWhere = and(eq(attempts.runId, a.runId), eq(attempts.index, attemptIndex));
    try {
      const idx = attemptIndex;
      const priorRef = sessionRef;
      const steered = await step.run(`steer-${idx}`, async () => {
        await deps.db.insert(attempts).values({
          runId: a.runId,
          index: idx,
          sessionRef: priorRef,
          startedAt: new Date(),
        });
        await setRunStatus(deps, a.runId, 'retrying');
        const substrate = deps.substrateFor(a.workflow.harness.substrate);
        const resumePromise = substrate.resume(priorRef, steering, {
          agentId: a.agentId,
          cwd: ctx.cwd,
          transcriptPath: exec.transcriptPath,
          ...(a.workflow.harness.model !== '' && { model: a.workflow.harness.model }),
        });
        void resumePromise.catch(() => undefined); // the race may abandon it
        const r = await Promise.race([resumePromise, live.signal]);
        // persist the forked ref: kill can reach it, and a post-restart replay
        // resumes the latest session instead of the original fork point
        await deps.db
          .update(attempts)
          .set({
            costUsd: r.costUsd.toFixed(6),
            finishedAt: new Date(),
            sessionRef: r.sessionRef,
            output: { steeredRewrite: true },
          })
          .where(attemptWhere);
        return { costUsd: r.costUsd, sessionRef: r.sessionRef };
      });
      totalCost += steered.costUsd;
      sessionRef = steered.sessionRef;
      live.setSessionRef(steered.sessionRef);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await deps.db
        .update(attempts)
        .set({ finishedAt: new Date(), output: { error: message } })
        .where(attemptWhere);
      if (await isRunKilled(deps, a.runId)) return killedOutcome(totalCost, attemptIndex);
      return {
        status: 'fail',
        reportStatus: 'fail',
        text: `Steered retry (attempt ${attemptIndex}) crashed: ${message}`,
        artifacts: [],
        error: message,
        costUsd: totalCost,
        attemptCount: attemptIndex,
        transcriptPath: exec.transcriptPath,
        verdictLines: rounds.at(-1)?.outcomes.map(verdictLine) ?? [],
      };
    }

    // Re-Check the rewritten output; a contract fail here is terminal
    // (SPEC §9 stage 4 — not eval-retryable), then the loop re-Judges.
    const recheckIdx = attemptIndex;
    check = await step.run(`recheck-${recheckIdx}`, () => runCheck(deps, a, exec));
    if (!check.pass) {
      const failed = checkedOutcome(a, { ...exec, costUsd: totalCost, attemptCount: attemptIndex }, check);
      return { ...failed, verdictLines: rounds.at(-1)?.outcomes.map(verdictLine) ?? [] };
    }
  }
}

// SPEC §10.4 (as amended) — calibration: a workflow's first
// eval.calibration_runs JUDGED passing outputs also go to the human as a
// per-run "this passed — agree?" ping. Purely informational; only workflows
// with evals have a rubric to calibrate.
async function maybeSendCalibrationDigest(deps: RunnerDeps, a: Armed, outcome: RunOutcome): Promise<void> {
  // SPEC §12: every #General ping honors telegram.general_topic_pings.
  if (!(await getSetting(deps.db, 'telegram.general_topic_pings'))) return;
  const calibrationRuns = await getSetting(deps.db, 'eval.calibration_runs');
  // Count only runs that were actually judged (they have verdict rows):
  // successes recorded before the human wrote the workflow's evals never went
  // through the rubric, so they must not consume calibration slots (BUGS #60).
  const rows = await deps.db
    .select({ n: count() })
    .from(runs)
    .where(
      and(
        eq(runs.agentId, a.agentId),
        eq(runs.workflowId, a.workflowId),
        eq(runs.status, 'success'),
        sql`exists (select 1 from verdicts v where v.run_id = ${runs.id})`,
      ),
    );
  const passing = rows[0]?.n ?? 0; // includes this run (Record already flipped it)
  if (passing > calibrationRuns) return;
  const outputRef = outcome.artifacts[0] ?? truncate(outcome.text, 200);
  await deps.notifier.pingGeneral(
    `📋 calibration ${a.agentId} · ${a.workflowId} (passing run ${passing}/${calibrationRuns}): this passed — agree? If not, say so in the agent's topic and refine the eval rubric.\nOutput: ${outputRef}`,
  );
}

// Crash-of-the-runner path: best-effort context so Record still happens.
// Also reused by boot reconciliation (stale runs) and the Inngest onFailure
// hook (exhausted retries) — every abnormal end funnels into a Record.
export async function recordCrash(
  deps: RunnerDeps,
  runId: number,
  err: unknown,
  armed?: Armed,
): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  const runRows = await deps.db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];
  // Already success/fail = a Record pass completed for this run (only Record
  // lands those statuses) — a late crash (e.g. a retried record step that
  // failed on a non-essential tail) must not flip it and emit a second,
  // contradictory report/event. Mirrors the inngest onFailure hook's guard.
  // 'killed' stays recordable: the kill switch lands it mid-pipeline BEFORE
  // any report exists.
  if (run && (run.status === 'success' || run.status === 'fail')) return;
  const attemptCount = run?.attemptCount ?? 0;
  const killed = run?.status === 'killed';
  // The run may have burned real money before the crash/kill — the attempts
  // rows carry each execute/steer cost, so sum them instead of recording 0.
  const attemptRows = await deps.db.select().from(attempts).where(eq(attempts.runId, runId));
  const accruedCostUsd = attemptRows.reduce(
    (sum, a) => sum + (a.costUsd === null ? 0 : Number(a.costUsd)),
    0,
  );
  let reportType = armed?.reportType;
  let homeTopic = armed?.homeTopic ?? null;
  if (reportType === undefined && run) {
    const agentRows = await deps.db.select().from(agents).where(eq(agents.id, run.agentId));
    const parsed = agentRows[0] ? agentDefinitionSchema.safeParse(agentRows[0].definition) : undefined;
    const def = parsed?.success ? parsed.data : undefined;
    reportType = def?.workflows.find((w) => w.id === run.workflowId)?.report.type;
    homeTopic = agentRows[0]?.homeTopic ?? null;
  }
  await recordRun(deps, {
    runId,
    agentId: armed?.agentId ?? run?.agentId ?? 'unknown',
    workflowId: armed?.workflowId ?? run?.workflowId ?? 'unknown',
    reportType: reportType ?? 'unknown',
    homeTopic,
    ...(armed?.statusHandle && { statusHandle: armed.statusHandle }),
    outcome: killed
      ? killedOutcome(accruedCostUsd, attemptCount)
      : {
          status: 'fail',
          reportStatus: 'fail',
          text: `Run crashed: ${message}`,
          artifacts: [],
          error: message,
          costUsd: accruedCostUsd,
          attemptCount,
        },
  });
}

export async function runPipeline(deps: RunnerDeps, runId: number, step: StepLike): Promise<void> {
  let armed: Armed | { skip: true };
  try {
    armed = await step.run('arm', () => arm(deps, runId));
  } catch (err) {
    await step.run('record-arm-failure', () => recordCrash(deps, runId, err));
    return;
  }
  if ('skip' in armed) return;
  const a = armed;
  const live = deps.registry.register(runId, a.agentId);
  try {
    const ctx = await step.run('assemble', () => assemble(deps, a));
    const exec = await executeLoop(deps, a, ctx, step, live);
    let outcome: RunOutcome;
    if (exec.kind === 'ok') {
      const check = await step.run('check', () => runCheck(deps, a, exec));
      if (check.pass && a.workflow.evals.length > 0) {
        outcome = await judge(deps, a, exec, ctx, check, step, live);
      } else {
        outcome = checkedOutcome(a, exec, check);
      }
    } else if (exec.kind === 'killed') {
      outcome = killedOutcome(exec.costUsd, exec.attemptCount);
    } else {
      outcome = crashedOutcome(a, exec);
    }
    outcome = await step.run('record', async () => {
      // The kill switch may have marked the row killed in the gap before this
      // pipeline registered (TOCTOU) — never overwrite 'killed' with success.
      const finalOutcome =
        outcome.status !== 'killed' && (await isRunKilled(deps, a.runId))
          ? killedOutcome(outcome.costUsd, outcome.attemptCount)
          : outcome;
      await recordRun(deps, {
        runId: a.runId,
        agentId: a.agentId,
        workflowId: a.workflowId,
        reportType: a.reportType,
        homeTopic: a.homeTopic,
        statusHandle: a.statusHandle,
        outcome: finalOutcome,
      });
      return finalOutcome;
    });
    // SPEC §16 — ingest the run's exchange after Record. Best-effort like
    // calibration: the run is already recorded, so a memory-backend failure
    // must never trigger the crash path and double-record.
    if (deps.memory) {
      const memory = deps.memory;
      const recorded = outcome;
      await step.run('memory-ingest', async () => {
        try {
          await memory.ingest(a.agentId, a.memoryChoice, [
            {
              role: 'user',
              content: `[run ${String(a.runId)}] workflow ${a.workflowId} triggered by ${JSON.stringify(a.trigger)}:\n${a.workflow.job.instructions}`,
            },
            { role: 'assistant', content: recorded.text },
          ]);
        } catch (err) {
          console.error(`[runner] memory ingest failed for run ${String(a.runId)}:`, err);
        }
      });
    }
    if (outcome.status === 'success' && a.workflow.evals.length > 0) {
      // Informational only (SPEC §10.4): the run is already recorded — a
      // digest failure must not trigger the crash path and double-record.
      await step.run('calibration', async () => {
        try {
          await maybeSendCalibrationDigest(deps, a, outcome);
        } catch {
          // nothing blocks on calibration
        }
      });
    }
  } catch (err) {
    await step.run('record-crash', () => recordCrash(deps, runId, err, a));
  } finally {
    live.done();
  }
}

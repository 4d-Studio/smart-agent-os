import { and, eq, inArray, notInArray } from 'drizzle-orm';
import { agentDefinitionSchema } from '../engine/definition.js';
import { agents, attempts, runs } from '../db/schema.js';
import type { RunnerDeps } from './deps.js';
import { recordRun } from './record.js';

// SPEC §9 kill switch. In-process registry of live pipelines: a hung
// substrate.execute() has no sessionRef yet (the ref arrives on resolution),
// so each pipeline races its execute against a kill signal registered here.
// Single-process server in v1, so in-memory is the whole story; by-process
// kill inside the claude-code adapter is Pass B.

export class RunKilledError extends Error {
  constructor(runId: number) {
    super(`run ${runId} killed`);
    this.name = 'RunKilledError';
  }
}

interface LiveEntry {
  agentId: string;
  reject: (err: Error) => void;
  sessionRef?: string;
}

export interface LiveRunHandle {
  signal: Promise<never>;
  setSessionRef: (ref: string) => void;
  done: () => void;
}

export class LiveRunRegistry {
  private readonly live = new Map<number, LiveEntry>();

  register(runId: number, agentId: string): LiveRunHandle {
    let reject!: (err: Error) => void;
    const signal = new Promise<never>((_resolve, rej) => {
      reject = rej;
    });
    // the signal usually goes unused; don't let it surface as unhandled
    void signal.catch(() => undefined);
    const entry: LiveEntry = { agentId, reject };
    this.live.set(runId, entry);
    return {
      signal,
      setSessionRef: (ref) => {
        entry.sessionRef = ref;
      },
      done: () => {
        this.live.delete(runId);
      },
    };
  }

  liveRunsFor(agentId: string): number[] {
    return [...this.live.entries()].filter(([, e]) => e.agentId === agentId).map(([id]) => id);
  }

  killAgent(agentId: string): { runId: number; sessionRef?: string }[] {
    const hits: { runId: number; sessionRef?: string }[] = [];
    for (const [runId, entry] of this.live) {
      if (entry.agentId !== agentId) continue;
      hits.push({
        runId,
        ...(entry.sessionRef !== undefined && { sessionRef: entry.sessionRef }),
      });
      entry.reject(new RunKilledError(runId));
    }
    return hits;
  }
}

// Cancel queued runs (killed + a full Record pass) and kill live ones: mark
// their rows killed FIRST so the pipelines' Record sees it, then fire the
// in-process signals and substrate.kill() any session refs already known.
//
// TOCTOU vs Arm: a run read as 'queued' here may be claimed by a pipeline's
// arm() in the same instant. Both sides use conditional UPDATEs, so exactly
// one wins each row: if arm won, the run is treated as live below (killed row
// + registry signal + the pipeline's own Record); if we won, arm skips it.
export async function killAgentRuns(deps: RunnerDeps, agentId: string): Promise<void> {
  const { db } = deps;
  const open = await db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.agentId, agentId),
        inArray(runs.status, ['queued', 'running', 'checking', 'judging', 'retrying']),
      ),
    );
  if (open.length === 0) {
    deps.registry.killAgent(agentId);
    return;
  }

  const agentRows = await db.select().from(agents).where(eq(agents.id, agentId));
  const agentRow = agentRows[0];
  const parsed = agentRow ? agentDefinitionSchema.safeParse(agentRow.definition) : undefined;
  const def = parsed?.success ? parsed.data : undefined;
  const homeTopic = agentRow?.homeTopic ?? null;

  // Claim queued rows conditionally; losers were armed meanwhile → live.
  const killedQueued: typeof open = [];
  const live: typeof open = open.filter((r) => r.status !== 'queued');
  for (const run of open.filter((r) => r.status === 'queued')) {
    const claimed = await db
      .update(runs)
      .set({ status: 'killed', startedAt: run.startedAt ?? new Date() })
      .where(and(eq(runs.id, run.id), eq(runs.status, 'queued')))
      .returning({ id: runs.id });
    if (claimed.length > 0) killedQueued.push(run);
    else live.push(run);
  }

  if (live.length > 0) {
    await db
      .update(runs)
      .set({ status: 'killed' })
      .where(
        and(
          inArray(runs.id, live.map((r) => r.id)),
          notInArray(runs.status, ['success', 'fail', 'killed']),
        ),
      );
  }

  const hits = deps.registry.killAgent(agentId);

  // substrate.kill for every session ref we know (registry + attempts rows —
  // attempts carry the latest forked ref after each steered retry). Refs are
  // grouped PER RUN and killed on THAT run's workflow substrate: one agent may
  // mix substrates across workflows, so a single pass on the first run's
  // substrate would miss the others (BUGS #31).
  const refsByRun = new Map<number, Set<string>>();
  const addRef = (runId: number, ref: string): void => {
    const set = refsByRun.get(runId) ?? new Set<string>();
    set.add(ref);
    refsByRun.set(runId, set);
  };
  for (const h of hits) if (h.sessionRef !== undefined) addRef(h.runId, h.sessionRef);
  if (live.length > 0) {
    const attemptRows = await db
      .select()
      .from(attempts)
      .where(inArray(attempts.runId, live.map((r) => r.id)));
    for (const a of attemptRows) if (a.sessionRef) addRef(a.runId, a.sessionRef);
  }
  for (const run of live) {
    const wf = def?.workflows.find((w) => w.id === run.workflowId);
    const substrate = deps.substrateFor(wf?.harness.substrate ?? 'claude-code');
    for (const ref of refsByRun.get(run.id) ?? []) {
      try {
        await substrate.kill(ref);
      } catch {
        // best effort — the session may already be gone
      }
    }
  }

  // Queued runs never started a pipeline — this is their Record pass.
  for (const run of killedQueued) {
    const wf = def?.workflows.find((w) => w.id === run.workflowId);
    await recordRun(deps, {
      runId: run.id,
      agentId,
      workflowId: run.workflowId,
      reportType: wf?.report.type ?? 'unknown',
      homeTopic,
      outcome: {
        status: 'killed',
        reportStatus: 'fail',
        text: 'Run killed by user before it started.',
        artifacts: [],
        error: 'killed before start',
        costUsd: 0,
        attemptCount: 0,
      },
    });
  }
}

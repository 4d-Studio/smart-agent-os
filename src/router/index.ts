import { and, count, eq, gte, inArray, sql } from 'drizzle-orm';
import { getSetting } from '../config.js';
import type { Db } from '../db/client.js';
import { agents, events, runs } from '../db/schema.js';
import { agentDefinitionSchema } from '../engine/definition.js';
import type { Notifier } from '../notify/types.js';
import type { EnqueueArgs } from '../runner/enqueue.js';

// SPEC §11 — the event router. Recording a report emits an event
// (source_agent, workflow, report.status); this module matches it against all
// ACTIVE agents' agent_event triggers (source + on; report.any matches all),
// verifies the downstream agent lists the source in allowed_targets, and
// enqueues a downstream run with the report as payload. runs.chain = the
// upstream run's chain + the upstream run itself, so every run knows its
// full ancestry.
//
// Guards (all from settings):
// - chain depth > router.max_chain_depth → block + ping #General
// - same agent twice in one chain → block + ping (loop)
// - wakes > router.max_wakes_per_agent_per_hour → SKIP + ping. SPEC §11 says
//   "queue + ping"; v1 has no wake queue (deliberate simplification, noted in
//   the ping), so the wake is dropped — the next report can wake the agent
//   again once the hour rolls over.

export interface RouterDeps {
  db: Db;
  notifier: Notifier;
  enqueue: (args: EnqueueArgs) => Promise<number>;
}

export interface EmittedEvent {
  eventId: number;
  sourceAgent: string;
  workflowId: string; // the source workflow
  on: 'report.success' | 'report.partial' | 'report.fail';
  reportId: number;
  sourceRunId: number;
  chain: number[]; // the SOURCE run's upstream chain (run ids)
  report: unknown; // delivered downstream as the trigger payload
}

// Returns the downstream run ids (also written to events.routed).
export async function routeEvent(deps: RouterDeps, evt: EmittedEvent): Promise<number[]> {
  const { db, notifier } = deps;
  const newChain = [...evt.chain, evt.sourceRunId];

  const active = await db.select().from(agents).where(eq(agents.state, 'active'));

  // Settings + pings are resolved lazily inside the per-match try/catch below
  // (BUGS #51): a settings read or Telegram failure must cost ONE match, never
  // strand every remaining match of the event.
  let maxDepthCached: number | undefined;
  const maxDepth = async (): Promise<number> =>
    (maxDepthCached ??= await getSetting(db, 'router.max_chain_depth'));
  let maxWakesCached: number | undefined;
  const maxWakes = async (): Promise<number> =>
    (maxWakesCached ??= await getSetting(db, 'router.max_wakes_per_agent_per_hour'));
  // SPEC §12: every #General ping honors telegram.general_topic_pings.
  const ping = async (text: string): Promise<void> => {
    if (await getSetting(db, 'telegram.general_topic_pings')) await notifier.pingGeneral(text);
  };

  // Agents already in this chain (loop guard) — resolved lazily, once.
  let chainAgents: Set<string> | undefined;
  const getChainAgents = async (): Promise<Set<string>> => {
    if (chainAgents) return chainAgents;
    const rows =
      newChain.length === 0
        ? []
        : await db
            .select({ agentId: runs.agentId })
            .from(runs)
            .where(inArray(runs.id, newChain));
    chainAgents = new Set(rows.map((r) => r.agentId));
    return chainAgents;
  };

  // Wakes in the last hour per downstream agent (rate guard) — counted once,
  // then incremented locally as this event enqueues runs.
  const wakeCounts = new Map<string, number>();
  const wakesLastHour = async (agentId: string): Promise<number> => {
    const cached = wakeCounts.get(agentId);
    if (cached !== undefined) return cached;
    const rows = await db
      .select({ n: count() })
      .from(runs)
      .where(
        and(
          eq(runs.agentId, agentId),
          gte(runs.createdAt, new Date(Date.now() - 3_600_000)),
          sql`${runs.trigger}->>'type' = 'agent_event'`,
        ),
      );
    const n = rows[0]?.n ?? 0;
    wakeCounts.set(agentId, n);
    return n;
  };

  const routed: number[] = [];
  for (const agentRow of active) {
    const parsed = agentDefinitionSchema.safeParse(agentRow.definition);
    if (!parsed.success) continue; // should be impossible via the engine
    const def = parsed.data;
    for (const wf of def.workflows) {
      const match = wf.triggers.find(
        (t) =>
          t.type === 'agent_event' &&
          t.source === evt.sourceAgent &&
          (t.on === 'report.any' || t.on === evt.on),
      );
      if (!match) continue;

      // SPEC §11: the downstream agent must list the source in allowed_targets.
      // Save-time validation guarantees this; enforce again at route time so a
      // row written outside the engine still can't be woken by a stranger.
      if (!def.allowed_targets.includes(evt.sourceAgent)) {
        console.warn(
          `[router] ${def.id} · ${wf.id} has an agent_event trigger on ${evt.sourceAgent} but does not list it in allowed_targets — not waking it`,
        );
        continue;
      }

      try {
        // Depth guard: the downstream run would be run number newChain.length + 1
        // in its chain.
        if (newChain.length + 1 > (await maxDepth())) {
          await ping(
            `⛔ event chain blocked: ${evt.sourceAgent}'s report would wake ${def.id} · ${wf.id}, but the chain (${newChain.map((id) => `run ${String(id)}`).join(' → ')}) is already at router.max_chain_depth = ${String(await maxDepth())}.`,
          );
          continue;
        }

        // Loop guard: the same agent must not appear twice in one chain.
        if ((await getChainAgents()).has(def.id)) {
          await ping(
            `⛔ event loop blocked: ${def.id} already ran in this chain (${newChain.map((id) => `run ${String(id)}`).join(' → ')}) — ${evt.sourceAgent}'s report will not wake it again.`,
          );
          continue;
        }

        // Rate guard: skip (v1 has no wake queue) + ping.
        const wakes = await wakesLastHour(def.id);
        if (wakes >= (await maxWakes())) {
          await ping(
            `⚠️ wake rate limit: ${def.id} was already woken ${String(wakes)} time(s) in the last hour (router.max_wakes_per_agent_per_hour = ${String(await maxWakes())}) — skipping this wake from ${evt.sourceAgent}. v1 does not queue skipped wakes.`,
          );
          continue;
        }

        const runId = await deps.enqueue({
          agentId: def.id,
          workflowId: wf.id,
          trigger: {
            type: 'agent_event',
            source: evt.sourceAgent,
            sourceWorkflow: evt.workflowId,
            on: evt.on,
            reportId: evt.reportId,
            payload: evt.report,
          },
          chain: newChain,
        });
        routed.push(runId);
        wakeCounts.set(def.id, wakes + 1);
        // Persist routed after EVERY enqueue: routed is Record's replay guard
        // (a non-empty routed event is never routed again), so the window for
        // a crash-replay double-wake stays one enqueue wide, not the event.
        await db.update(events).set({ routed: [...routed] }).where(eq(events.id, evt.eventId));
      } catch (err) {
        // One broken match (guard query, ping, or enqueue — enqueueRun already
        // recorded its own failure) must not starve the other matches.
        console.error(`[router] routing failed for ${def.id} · ${wf.id}:`, err);
      }
    }
  }

  return routed;
}

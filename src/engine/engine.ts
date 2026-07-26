import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { agents } from '../db/schema.js';
import type { Notifier } from '../notify/types.js';
import { KERNEL_AGENT_ID } from '../sessions/manager.js';
import {
  agentDefinitionSchema,
  validateDefinition,
  type AgentDefinition,
  type Workflow,
} from './definition.js';
import { writeSoul } from './soul.js';

// SPEC §13 — the engine: a typed internal module, not a CLI. Every save:
// validate → persist → regenerate SOUL.md → reconcile triggers. Reconcile is
// implicit here by design: cron schedules are computed at tick time from the
// persisted definition (see runner/tick.ts), so the saved definition IS the
// schedule state — nothing derived to drift.

export type Actor = { kind: 'kernel' } | { kind: 'human' } | { kind: 'agent'; id: string };

export class ValidationRefusedError extends Error {
  constructor(readonly errors: string[]) {
    super(`invalid agent definition:\n${errors.map((e) => `- ${e}`).join('\n')}`);
    this.name = 'ValidationRefusedError';
  }
}

export class PermissionDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermissionDeniedError';
  }
}

export interface AgentRecord {
  id: string;
  definition: AgentDefinition;
  state: 'draft' | 'active' | 'paused' | 'invalid';
  homeTopic: number | null;
}

export interface EngineDeps {
  db: Db;
  dataDir: string;
  notifier: Notifier;
  // kill switch: cancel queued runs + kill live substrate sessions (runner/kill.ts)
  killRuns: (agentId: string) => Promise<void>;
}

// SPEC §10.2: a workflow with cron/webhook/agent_event triggers runs with no
// human watching — those are the ones that must not silently lose their evals.
function isUnattended(wf: Workflow): boolean {
  return wf.triggers.some((t) => t.type !== 'chat');
}

function toRecord(row: typeof agents.$inferSelect): AgentRecord {
  return {
    id: row.id,
    definition: agentDefinitionSchema.parse(row.definition),
    state: row.state,
    homeTopic: row.homeTopic,
  };
}

export function createEngine(deps: EngineDeps) {
  const { db, dataDir, notifier, killRuns } = deps;

  async function load(id: string): Promise<typeof agents.$inferSelect> {
    const rows = await db.select().from(agents).where(eq(agents.id, id));
    const row = rows[0];
    if (!row) throw new Error(`agent "${id}" does not exist`);
    return row;
  }

  async function assertMayEdit(actor: Actor, targetId: string): Promise<void> {
    if (actor.kind !== 'agent') return; // kernel/human may edit anyone
    if (actor.id === targetId) return; // an agent may edit itself
    const rows = await db.select().from(agents).where(eq(agents.id, actor.id));
    const row = rows[0];
    const targets = row ? agentDefinitionSchema.parse(row.definition).allowed_targets : [];
    if (!targets.includes(targetId)) {
      throw new PermissionDeniedError(
        `agent "${actor.id}" may not edit "${targetId}" (not itself and not in its allowed_targets)`,
      );
    }
  }

  async function knownAgentIds(): Promise<string[]> {
    const rows = await db.select({ id: agents.id }).from(agents);
    return rows.map((r) => r.id);
  }

  return {
    async createAgent(input: unknown): Promise<AgentRecord> {
      const result = validateDefinition(input, { knownAgents: await knownAgentIds() });
      if (!result.ok) throw new ValidationRefusedError(result.errors);
      const def = result.def;
      // 'kernel' is the system session's id (SPEC §8): an agent named kernel
      // would inherit the kernel's prompt + full engine tools in chat.
      if (def.id === KERNEL_AGENT_ID) {
        throw new ValidationRefusedError([`id "${KERNEL_AGENT_ID}" is reserved for the system`]);
      }
      const existing = await db.select().from(agents).where(eq(agents.id, def.id));
      if (existing.length > 0) {
        throw new ValidationRefusedError([`agent "${def.id}" already exists`]);
      }
      const [row] = await db
        .insert(agents)
        .values({ id: def.id, definition: def, state: 'draft' })
        .returning();
      await writeSoul(dataDir, def);
      if (!row) throw new Error(`insert of agent "${def.id}" returned no row`);
      return toRecord(row);
    },

    async getAgent(id: string): Promise<AgentRecord | undefined> {
      const rows = await db.select().from(agents).where(eq(agents.id, id));
      const row = rows[0];
      return row ? toRecord(row) : undefined;
    },

    async listAgents(): Promise<AgentRecord[]> {
      const rows = await db.select().from(agents);
      return rows.map(toRecord);
    },

    // Shallow-merges the patch over the current definition (top-level fields;
    // a patched `workflows` replaces the list wholesale), then validates the
    // FULL result before persisting (SPEC §13).
    async editAgent(
      id: string,
      patch: Record<string, unknown>,
      opts: { actor: Actor; confirmedNoEvalsUnattended?: boolean },
    ): Promise<AgentRecord> {
      await assertMayEdit(opts.actor, id);
      const row = await load(id);
      const current = agentDefinitionSchema.parse(row.definition);
      const merged = { ...current, ...patch };
      const result = validateDefinition(merged, { knownAgents: await knownAgentIds() });
      if (!result.ok) throw new ValidationRefusedError(result.errors);
      if (result.def.id !== id) {
        throw new ValidationRefusedError(['id is immutable — create a new agent instead']);
      }
      const oldById = new Map(current.workflows.map((w) => [w.id, w]));
      const newById = new Map(result.def.workflows.map((w) => [w.id, w]));
      // SPEC §10.2 hard rule: evals are HUMAN-authored — an agent actor may
      // flag a weak eval, never write, edit, or delete one. Kernel/human
      // actors transcribe the human, so they pass. (Both sides went through
      // the same zod schema, so JSON comparison is order-stable.)
      if (opts.actor.kind === 'agent') {
        for (const wf of result.def.workflows) {
          const old = oldById.get(wf.id);
          const unchanged = old
            ? JSON.stringify(old.evals) === JSON.stringify(wf.evals)
            : wf.evals.length === 0;
          if (!unchanged) {
            throw new PermissionDeniedError(
              `evals are human-authored (SPEC §10.2): agent "${opts.actor.id}" may not write or edit eval criteria (workflow "${wf.id}") — flag it in chat or file a proposal instead`,
            );
          }
        }
        // The other half of the gate (BUGS #47): deleting or renaming a
        // workflow that carries evals removes its quality gate just as surely
        // as editing the evals would — only the kernel/human may do that.
        for (const old of current.workflows) {
          if (old.evals.length > 0 && !newById.has(old.id)) {
            throw new PermissionDeniedError(
              `evals are human-authored (SPEC §10.2): agent "${opts.actor.id}" may not remove or rename workflow "${old.id}" — it carries evals; only the human/kernel can`,
            );
          }
        }
        // Self-granting ACL (BUGS #50): allowed_targets entries authorize this
        // agent to edit (and be woken by) others — an agent may drop its own
        // grants but never mint new ones.
        if (opts.actor.id === id) {
          const had = new Set(current.allowed_targets);
          const added = result.def.allowed_targets.filter((t) => !had.has(t));
          if (added.length > 0) {
            throw new PermissionDeniedError(
              `agent "${opts.actor.id}" may not add to its own allowed_targets (${added.join(', ')}) — only the human/kernel grants edit/wake authority`,
            );
          }
        }
      }
      // SPEC §10.2: skipping evals on an unattended workflow needs an explicit
      // human confirm — enforced here (not just in the create wizard) so an
      // edit can't quietly strip a quality gate or push a gate-less workflow
      // into unattended territory. Agents can never confirm for the human.
      const unconfirmed = result.def.workflows.filter((wf) => {
        if (wf.evals.length > 0 || !isUnattended(wf)) return false;
        const old = oldById.get(wf.id);
        if (!old) return true; // new unattended workflow with no evals
        return old.evals.length > 0 || !isUnattended(old); // lost its evals, or newly unattended
      });
      if (unconfirmed.length > 0) {
        const names = unconfirmed.map((w) => `"${w.id}"`).join(', ');
        if (opts.actor.kind === 'agent') {
          throw new PermissionDeniedError(
            `workflow(s) ${names} would run unattended (cron/webhook/agent_event) with no evals — an agent cannot confirm skipping the quality gate for the human (SPEC §10.2); file a proposal or ask the human in chat`,
          );
        }
        if (opts.confirmedNoEvalsUnattended !== true) {
          throw new ValidationRefusedError([
            `workflow(s) ${names} would run unattended (cron/webhook/agent_event) with no evals — ask the human the SPEC §10.2 question verbatim ("no quality gate — you'll only know it's bad by reading outputs") and retry with the confirm flag after an explicit yes`,
          ]);
        }
      }
      const [updated] = await db
        .update(agents)
        .set({ definition: result.def, updatedAt: new Date() })
        .where(eq(agents.id, id))
        .returning();
      await writeSoul(dataDir, result.def);
      if (!updated) throw new Error(`update of agent "${id}" returned no row`);
      return toRecord(updated);
    },

    // Kill switch (SPEC §9): pause stops triggers (tick only reads active
    // agents) and kills queued + live runs. Must be callable by the bot (Pass B).
    async pauseAgent(id: string): Promise<void> {
      await load(id);
      await db
        .update(agents)
        .set({ state: 'paused', updatedAt: new Date() })
        .where(eq(agents.id, id));
      await killRuns(id);
    },

    async resumeAgent(id: string): Promise<void> {
      const row = await load(id);
      if (row.state === 'draft') {
        throw new Error(`agent "${id}" is a draft — deploy it first`);
      }
      await db
        .update(agents)
        .set({ state: 'active', updatedAt: new Date() })
        .where(eq(agents.id, id));
    },

    // Create the Telegram topic, store it, and arm triggers (state active —
    // the cron tick picks the agent up from the definition).
    async deployAgent(id: string): Promise<number> {
      await load(id);
      const topicId = await notifier.createAgentTopic(id);
      await db
        .update(agents)
        .set({ homeTopic: topicId, state: 'active', updatedAt: new Date() })
        .where(eq(agents.id, id));
      return topicId;
    },
  };
}

export type Engine = ReturnType<typeof createEngine>;

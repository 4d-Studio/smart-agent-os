import { and, eq } from 'drizzle-orm';
import type { Bot } from 'grammy';
import { InlineKeyboard } from 'grammy';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { proposals } from '../db/schema.js';
import { agentDefinitionSchema, type AgentDefinition } from '../engine/definition.js';
import type { Engine } from '../engine/engine.js';
import { maybeOfferCeo } from './ceo-offer.js';

// SPEC §17 — proposals. Agents (the CEO above all) PROPOSE; only a human
// approves (one tap in Telegram); the ENGINE applies, as kernel. The decision
// logic is a plain function so tests drive it without grammY; the callback
// handler is a thin wrapper.
//
// Hard rule (SPEC §17, amended): a proposal may not author or touch evals —
// the apply path would run as kernel, which would launder agent-authored eval
// criteria past the SPEC §10.2 engine guard. Any such proposal is REJECTED at
// approval time, not applied.

export const editProposalBody = z.object({
  target: z.string().min(1),
  patch: z.record(z.string(), z.unknown()),
  rationale: z.string().optional(),
});

export const newAgentProposalBody = z.object({
  definition: z.record(z.string(), z.unknown()),
  rationale: z.string().optional(),
});

// Posting into #General with an inline keyboard is beyond the Notifier
// interface (plain text only), so proposal/offer posts go through this port.
// Best-effort like the notifier: a Telegram outage must not lose the DB row.
export type PostGeneral = (text: string, keyboard?: InlineKeyboard) => Promise<void>;

export interface GeneralPostApi {
  sendMessage(
    chatId: number,
    text: string,
    other?: { reply_markup?: InlineKeyboard },
  ): Promise<unknown>;
}

export function createGeneralPoster(
  api: GeneralPostApi,
  getGroupId: () => Promise<number | null>,
): PostGeneral {
  return async (text, keyboard) => {
    const groupId = await getGroupId();
    if (groupId === null) {
      console.warn(`[telegram] no group adopted; dropping general post: ${text}`);
      return;
    }
    try {
      await api.sendMessage(groupId, text, keyboard && { reply_markup: keyboard });
    } catch (err) {
      console.error('[telegram] general post failed:', err);
    }
  };
}

function clip(value: unknown, max = 900): string {
  const s = JSON.stringify(value, null, 2);
  return s.length > max ? `${s.slice(0, max)}\n… (truncated)` : s;
}

export function proposalKeyboard(proposalId: number): InlineKeyboard {
  return new InlineKeyboard()
    .text('✅ Approve', `prop:approve:${String(proposalId)}`)
    .text('❌ Reject', `prop:reject:${String(proposalId)}`);
}

// Insert the row, post it to #General with approve/reject buttons, and return
// the confirmation text for the proposing session.
export async function fileProposal(
  deps: { db: Db; postGeneral: PostGeneral },
  args: {
    authorAgent: string;
    kind: 'edit' | 'new_agent';
    body: z.infer<typeof editProposalBody> | z.infer<typeof newAgentProposalBody>;
  },
): Promise<string> {
  const [row] = await deps.db
    .insert(proposals)
    .values({ authorAgent: args.authorAgent, kind: args.kind, body: args.body })
    .returning();
  if (!row) throw new Error('proposals insert returned no row');

  const newAgentId =
    args.kind === 'new_agent'
      ? (args.body as z.infer<typeof newAgentProposalBody>).definition.id
      : undefined;
  const what =
    args.kind === 'edit'
      ? `edit ${(args.body as z.infer<typeof editProposalBody>).target}`
      : `new agent "${typeof newAgentId === 'string' ? newAgentId : '?'}"`;
  const lines = [
    `📋 proposal #${String(row.id)} from ${args.authorAgent} — ${what}`,
    ...(args.body.rationale !== undefined ? ['', args.body.rationale] : []),
    '',
    args.kind === 'edit'
      ? `patch:\n${clip((args.body as z.infer<typeof editProposalBody>).patch)}`
      : `definition:\n${clip((args.body as z.infer<typeof newAgentProposalBody>).definition)}`,
  ];
  await deps.postGeneral(lines.join('\n'), proposalKeyboard(row.id));
  return `Filed proposal #${String(row.id)} (${what}) — posted to #General for one-tap human approval.`;
}

export interface ProposalDeps {
  db: Db;
  engine: Engine;
  // Optional: lets an applied new_agent proposal trigger the one-time CEO
  // offer (SPEC §17 — the fleet may cross the ≥2 threshold via a proposal).
  postGeneral?: PostGeneral;
}

const EVALS_ARE_HUMAN_AUTHORED = 'evals are human-authored — edit them directly in chat';

function evalsByWorkflow(def: AgentDefinition): Map<string, string> {
  return new Map(def.workflows.map((w) => [w.id, JSON.stringify(w.evals)]));
}

// SPEC §17/§10.2 — does applying this proposal write or change eval criteria?
// Returns the rejection reason, or undefined when the proposal is clean.
// Unparseable bodies return undefined: the apply path refuses those with the
// exact validation errors, which is the more useful failure.
async function evalAuthorshipViolation(
  engine: Engine,
  row: { kind: 'edit' | 'new_agent'; body: unknown },
): Promise<string | undefined> {
  if (row.kind === 'new_agent') {
    const body = newAgentProposalBody.safeParse(row.body);
    if (!body.success) return undefined;
    const def = agentDefinitionSchema.safeParse(body.data.definition);
    if (!def.success) return undefined;
    return def.data.workflows.some((w) => w.evals.length > 0)
      ? EVALS_ARE_HUMAN_AUTHORED
      : undefined;
  }
  const body = editProposalBody.safeParse(row.body);
  if (!body.success) return undefined;
  const target = await engine.getAgent(body.data.target);
  if (!target) return undefined;
  const merged = agentDefinitionSchema.safeParse({ ...target.definition, ...body.data.patch });
  if (!merged.success) return undefined;
  const oldEvals = evalsByWorkflow(target.definition);
  const newEvals = evalsByWorkflow(merged.data);
  for (const [wfId, evals] of newEvals) {
    const old = oldEvals.get(wfId);
    if (old === undefined ? evals !== '[]' : old !== evals) return EVALS_ARE_HUMAN_AUTHORED;
  }
  for (const [wfId, evals] of oldEvals) {
    if (evals !== '[]' && !newEvals.has(wfId)) return EVALS_ARE_HUMAN_AUTHORED;
  }
  return undefined;
}

// Apply one proposal that is already claimed (status 'approved'). Shared by
// the one-tap approval and boot reprocessing (BUGS #65): `resumed: true`
// means a crash may have landed part of the apply already, so an existing
// agent counts as created rather than as a collision.
async function applyClaimedProposal(
  deps: ProposalDeps,
  row: typeof proposals.$inferSelect,
  opts: { resumed?: boolean } = {},
): Promise<string> {
  const { db, engine } = deps;
  const proposalId = row.id;

  try {
    const violation = await evalAuthorshipViolation(engine, row);
    if (violation !== undefined) {
      await db.update(proposals).set({ status: 'rejected' }).where(eq(proposals.id, proposalId));
      return `❌ proposal #${String(proposalId)} rejected — ${violation}.`;
    }

    if (row.kind === 'edit') {
      const body = editProposalBody.parse(row.body);
      await engine.editAgent(body.target, body.patch, { actor: { kind: 'kernel' } });
      await db.update(proposals).set({ status: 'applied' }).where(eq(proposals.id, proposalId));
      return `✅ proposal #${String(proposalId)} approved — edit applied to ${body.target}.`;
    }

    const body = newAgentProposalBody.parse(row.body);
    const proposedId = typeof body.definition.id === 'string' ? body.definition.id : undefined;
    const existing =
      opts.resumed === true && proposedId !== undefined
        ? await engine.getAgent(proposedId)
        : undefined;
    const record = existing ?? (await engine.createAgent(body.definition));
    let result: string;
    if (existing && existing.state !== 'draft') {
      result = `✅ proposal #${String(proposalId)} approved — agent ${record.id} already existed (apply resumed after a restart).`;
      await db.update(proposals).set({ status: 'applied' }).where(eq(proposals.id, proposalId));
    } else {
      // The agent row exists from here on: a deploy failure must NOT revert
      // the proposal to open (re-approving would hit "already exists"
      // forever) — mark it applied and tell the human how to finish.
      try {
        await engine.deployAgent(record.id);
        await db.update(proposals).set({ status: 'applied' }).where(eq(proposals.id, proposalId));
        result = `✅ proposal #${String(proposalId)} approved — agent ${record.id} created and deployed.`;
      } catch (deployErr) {
        await db.update(proposals).set({ status: 'applied' }).where(eq(proposals.id, proposalId));
        const message = deployErr instanceof Error ? deployErr.message : String(deployErr);
        result = `✅ proposal #${String(proposalId)} approved — agent ${record.id} created as a DRAFT, but deploy failed (${message}). Ask the kernel to deploy it once the cause is fixed.`;
      }
    }
    // SPEC §17: the CEO offer fires when the fleet crosses ≥2 agents — also
    // when the crossing agent arrived via an approved proposal (BUGS #63).
    if (deps.postGeneral) {
      const postGeneral = deps.postGeneral;
      await maybeOfferCeo({ db, engine, postGeneral }).catch((err: unknown) => {
        console.error('[proposals] CEO offer failed:', err);
      });
    }
    return result;
  } catch (err) {
    // Left open on purpose: the author can revise, or the human can reject.
    await db.update(proposals).set({ status: 'open' }).where(eq(proposals.id, proposalId));
    const message = err instanceof Error ? err.message : String(err);
    return `⚠️ proposal #${String(proposalId)} could not be applied — left open.\n${message}`;
  }
}

// One tap in Telegram → decide. Approve applies via the engine AS KERNEL;
// an apply that fails validation reverts the proposal to open (retry or
// reject) and reports the exact errors.
export async function decideProposal(
  deps: ProposalDeps,
  proposalId: number,
  decision: 'approve' | 'reject',
): Promise<string> {
  const { db } = deps;
  const rows = await db.select().from(proposals).where(eq(proposals.id, proposalId));
  const row = rows[0];
  if (!row) return `proposal #${String(proposalId)} does not exist`;

  if (decision === 'reject') {
    const updated = await db
      .update(proposals)
      .set({ status: 'rejected' })
      .where(and(eq(proposals.id, proposalId), eq(proposals.status, 'open')))
      .returning();
    return updated.length > 0
      ? `❌ proposal #${String(proposalId)} rejected.`
      : `proposal #${String(proposalId)} was already ${row.status}.`;
  }

  // Claim open → approved conditionally so a double tap applies exactly once.
  const claimed = await db
    .update(proposals)
    .set({ status: 'approved' })
    .where(and(eq(proposals.id, proposalId), eq(proposals.status, 'open')))
    .returning();
  const claimedRow = claimed[0];
  if (!claimedRow) return `proposal #${String(proposalId)} was already ${row.status}.`;

  return applyClaimedProposal(deps, claimedRow);
}

// Boot recovery (BUGS #65): a crash between the approve-claim and the apply
// strands the proposal in 'approved' forever — nothing retries it and the
// buttons are gone. Re-run the apply idempotently for every stuck row.
export async function reprocessApprovedProposals(deps: ProposalDeps): Promise<string[]> {
  const stuck = await deps.db.select().from(proposals).where(eq(proposals.status, 'approved'));
  const results: string[] = [];
  for (const row of stuck) {
    const result = await applyClaimedProposal(deps, row, { resumed: true });
    console.warn(`[proposals] boot-reprocessed stuck proposal #${String(row.id)}: ${result}`);
    results.push(result);
  }
  return results;
}

export function registerProposalCallbacks(bot: Bot, deps: ProposalDeps): void {
  bot.callbackQuery(/^prop:(approve|reject):(\d+)$/, async (ctx) => {
    const decision = ctx.match[1] as 'approve' | 'reject';
    const proposalId = Number(ctx.match[2]);
    let result: string;
    try {
      result = await decideProposal(deps, proposalId, decision);
    } catch (err) {
      console.error(`[proposals] decision failed for #${String(proposalId)}:`, err);
      result = `⚠️ ${err instanceof Error ? err.message : String(err)}`;
    }
    await ctx.answerCallbackQuery().catch(() => undefined);
    const original = ctx.callbackQuery.message;
    const originalText = original && 'text' in original ? original.text : undefined;
    try {
      // Fold the outcome into the proposal message and drop the buttons.
      await ctx.editMessageText(originalText ? `${originalText}\n\n${result}` : result);
    } catch {
      await ctx.reply(result).catch(() => undefined);
    }
  });
}

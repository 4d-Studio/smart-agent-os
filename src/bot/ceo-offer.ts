import { eq } from 'drizzle-orm';
import type { Bot } from 'grammy';
import { InlineKeyboard } from 'grammy';
import type { Db } from '../db/client.js';
import { settings } from '../db/schema.js';
import { CEO_AGENT_ID, ceoTemplate } from '../engine/ceo-template.js';
import type { Engine } from '../engine/engine.js';
import type { PostGeneral } from './proposals.js';

// SPEC §17 — once ≥2 agents exist, the kernel offers the CEO template ONCE
// (tracked in the settings table; not a §3.2 master setting — bookkeeping,
// not user-tunable, hence the raw row instead of the typed helpers).

const CEO_OFFER_KEY = 'kernel.ceo_offer_made';

async function offerMade(db: Db): Promise<boolean> {
  const rows = await db.select().from(settings).where(eq(settings.key, CEO_OFFER_KEY));
  return rows[0]?.value === true;
}

async function markOfferMade(db: Db): Promise<void> {
  await db
    .insert(settings)
    .values({ key: CEO_OFFER_KEY, value: true })
    .onConflictDoUpdate({ target: settings.key, set: { value: true } });
}

// Shared by the offer button and the kernel's create_ceo tool.
export async function createCeoAgent(engine: Engine): Promise<string> {
  if (await engine.getAgent(CEO_AGENT_ID)) {
    throw new Error(`agent "${CEO_AGENT_ID}" already exists`);
  }
  await engine.createAgent(ceoTemplate());
  await engine.deployAgent(CEO_AGENT_ID);
  return [
    `🤖 ceo is live — its topic exists; chat with it there.`,
    'It reads the whole fleet ledger (fleet-scoped my_history), posts a daily brief (9:00) and a weekly trend watch (Mon 9:00), and files proposals you approve with one tap.',
    'Honest note: the template ships with NO evals (evals are yours to write) — add them by chat in its topic if you want a gate on its briefs.',
  ].join('\n');
}

// Called after every create_agent: post the one-time offer when the fleet has
// ≥2 agents, no CEO exists, and it was never offered before. Marked as made
// at POST time — one-time means one-time even if the human ignores it.
export async function maybeOfferCeo(deps: {
  db: Db;
  engine: Engine;
  postGeneral: PostGeneral;
}): Promise<boolean> {
  const { db, engine, postGeneral } = deps;
  if (await offerMade(db)) return false;
  const fleet = await engine.listAgents();
  if (fleet.length < 2) return false;
  if (fleet.some((a) => a.id === CEO_AGENT_ID)) {
    await markOfferMade(db);
    return false;
  }
  await markOfferMade(db);
  await postGeneral(
    [
      `You now have ${String(fleet.length)} agents. Want a CEO?`,
      'A pre-written agent that reads the whole fleet ledger: daily brief every morning, weekly trend watch over eval verdicts, and improvement proposals you approve with one tap. Customize it by chat like any agent.',
      '(One-time offer — you can always ask me here to "create the ceo" later.)',
    ].join('\n'),
    new InlineKeyboard().text('🤖 Create the CEO', 'ceo:create'),
  );
  return true;
}

export function registerCeoOfferCallback(bot: Bot, deps: { engine: Engine }): void {
  bot.callbackQuery('ceo:create', async (ctx) => {
    let result: string;
    try {
      result = await createCeoAgent(deps.engine);
    } catch (err) {
      result = `⚠️ ${err instanceof Error ? err.message : String(err)}`;
    }
    await ctx.answerCallbackQuery().catch(() => undefined);
    const original = ctx.callbackQuery.message;
    const originalText = original && 'text' in original ? original.text : undefined;
    try {
      await ctx.editMessageText(originalText ? `${originalText}\n\n${result}` : result);
    } catch {
      await ctx.reply(result).catch(() => undefined);
    }
  });
}

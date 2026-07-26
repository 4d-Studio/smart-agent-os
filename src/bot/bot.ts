import { eq } from 'drizzle-orm';
import type { Bot, Context } from 'grammy';
import { getSetting } from '../config.js';
import type { Db } from '../db/client.js';
import { agents } from '../db/schema.js';
import { KERNEL_AGENT_ID } from '../sessions/manager.js';
import { mdToTelegramHtml } from './format.js';
import { chunkMessage } from './notifier.js';
import { agentStatusText, fleetStatusText } from './status.js';

// SPEC §8 — the Telegram surface. One forum supergroup; #General (no thread
// id) is the kernel, every other topic belongs to the agent whose homeTopic
// matches. First message in a forum supergroup adopts it (group id stored in
// settings — single-tenant, one group per deployment).

// The kernel session keeps an in-memory pointer keyed by this pseudo thread.
export const GENERAL_THREAD_ID = 0;

export interface EngineControls {
  pauseAgent(id: string): Promise<void>;
  resumeAgent(id: string): Promise<void>;
}

export interface BotSessions {
  chat(agentId: string, threadId: number, text: string): AsyncGenerator<string>;
  newSession(agentId: string, threadId: number): Promise<void>;
}

export interface BotDeps {
  db: Db;
  engine: EngineControls;
  sessions: BotSessions;
  getGroupId: () => Promise<number | null>;
  setGroupId: (id: number) => Promise<void>;
}

const WELCOME = [
  'Adopted this group as the Smart Agent OS home. 🎛',
  '',
  'This #General topic is the kernel — ask it what the fleet is doing.',
  'Each agent gets its own topic; chat there to talk to it.',
  'Commands: /status · /new · /pause · /resume (the last two in an agent topic).',
  '',
  'Say "create an agent" here to run the creation wizard.',
].join('\n');

interface Target {
  agentId: string;
  threadId: number;
}

// The topic a message belongs to. Telegram sets message_thread_id on ANY
// reply — including replies in the General topic, where is_topic_message stays
// false — so routing on message_thread_id alone misrouted #General replies to
// "not bound" (BUGS #29). Only is_topic_message marks a real forum topic.
function topicThreadId(ctx: Context): number | undefined {
  const message = ctx.message;
  if (!message || message.is_topic_message !== true) return undefined;
  return message.message_thread_id;
}

async function resolveTarget(db: Db, ctx: Context): Promise<Target | undefined> {
  const threadId = topicThreadId(ctx);
  if (threadId === undefined) return { agentId: KERNEL_AGENT_ID, threadId: GENERAL_THREAD_ID };
  const rows = await db.select().from(agents).where(eq(agents.homeTopic, threadId));
  const agent = rows[0];
  if (!agent) return undefined;
  return { agentId: agent.id, threadId };
}

async function replyIn(ctx: Context, text: string): Promise<void> {
  const threadId = topicThreadId(ctx);
  for (const chunk of chunkMessage(text)) {
    const thread = threadId !== undefined ? { message_thread_id: threadId } : {};
    try {
      await ctx.reply(mdToTelegramHtml(chunk), { ...thread, parse_mode: 'HTML' });
    } catch {
      // Telegram rejected the entities (unbalanced tags from chunking, etc.) —
      // plain text always delivers.
      await ctx.reply(chunk, thread);
    }
  }
}

// Telegram's typing indicator expires after ~5s; re-send until the work ends.
function typingLoop(ctx: Context, threadId: number): () => void {
  const send = (): void => {
    void ctx
      .replyWithChatAction('typing', {
        ...(threadId !== GENERAL_THREAD_ID && { message_thread_id: threadId }),
      })
      .catch(() => undefined); // cosmetic only
  };
  send();
  const timer = setInterval(send, 4500);
  return () => clearInterval(timer);
}

export function registerBotHandlers(bot: Bot, deps: BotDeps): void {
  // A middleware error must never stop long polling: bot.start() routes
  // errors here instead of letting them reject the polling loop.
  bot.catch((err) => {
    console.error('[bot] middleware error (polling continues):', err.error);
  });

  // Adoption gate: bind to the first forum supergroup that messages us;
  // afterwards, ignore every other chat (single-tenant). DB/Telegram calls
  // are wrapped: a flaky lookup drops ONE update, never the middleware chain.
  // Callback queries (proposal/CEO buttons — M3) must pass too: they carry no
  // ctx.message, and buttons only exist in the adopted group.
  bot.use(async (ctx, next) => {
    const chat = ctx.chat;
    if (!chat || (!ctx.message && !ctx.callbackQuery)) return;
    let groupId: number | null;
    try {
      groupId = await deps.getGroupId();
    } catch (err) {
      console.error('[bot] adoption gate: getGroupId failed; dropping update:', err);
      return;
    }
    if (groupId === null) {
      try {
        if (chat.type === 'supergroup' && chat.is_forum === true) {
          await deps.setGroupId(chat.id);
          await replyIn(ctx, WELCOME);
          await next();
          return;
        }
        if (chat.type === 'private') {
          await ctx.reply(
            'I live in a Telegram forum group. Create a group, enable Topics, add me, and send a message there.',
          );
        }
      } catch (err) {
        console.error('[bot] adoption failed; dropping update:', err);
      }
      return;
    }
    if (chat.id !== groupId) return;
    await next();
  });

  const guarded = (handler: (ctx: Context) => Promise<void>) => async (ctx: Context) => {
    try {
      await handler(ctx);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[bot] handler failed:', err);
      try {
        await replyIn(ctx, `⚠️ ${message}`);
      } catch {
        // Telegram itself failing — nothing more to do
      }
    }
  };

  bot.command(
    'new',
    guarded(async (ctx) => {
      const target = await resolveTarget(deps.db, ctx);
      if (!target) {
        await replyIn(ctx, 'This topic is not bound to an agent.');
        return;
      }
      await deps.sessions.newSession(target.agentId, target.threadId);
      await replyIn(ctx, 'Fresh session started — prior conversation context released.');
    }),
  );

  bot.command(
    'pause',
    guarded(async (ctx) => {
      const target = await resolveTarget(deps.db, ctx);
      if (!target || target.agentId === KERNEL_AGENT_ID) {
        await replyIn(ctx, 'Use /pause inside an agent’s topic to pause that agent.');
        return;
      }
      await deps.engine.pauseAgent(target.agentId);
      await replyIn(ctx, `⏸ ${target.agentId} paused — triggers disarmed, live runs killed.`);
    }),
  );

  bot.command(
    'resume',
    guarded(async (ctx) => {
      const target = await resolveTarget(deps.db, ctx);
      if (!target || target.agentId === KERNEL_AGENT_ID) {
        await replyIn(ctx, 'Use /resume inside an agent’s topic to re-arm that agent.');
        return;
      }
      await deps.engine.resumeAgent(target.agentId);
      await replyIn(ctx, `▶ ${target.agentId} resumed — triggers re-armed.`);
    }),
  );

  bot.command(
    'status',
    guarded(async (ctx) => {
      const target = await resolveTarget(deps.db, ctx);
      if (!target) {
        await replyIn(ctx, 'This topic is not bound to an agent.');
        return;
      }
      const text =
        target.agentId === KERNEL_AGENT_ID
          ? await fleetStatusText(deps.db)
          : await agentStatusText(deps.db, target.agentId);
      await replyIn(ctx, text);
    }),
  );

  // Everything else that is text → the topic's chat session (SPEC §8).
  // Dispatched WITHOUT awaiting: a slow or hung brain must never block the
  // update loop — commands (/pause above all) stay instant regardless of
  // in-flight chats. A per-reply timeout keeps the user informed either way.
  bot.on('message:text', (ctx) => {
    const text = ctx.message?.text;
    if (text === undefined || text.startsWith('/')) return; // unknown command — ignore
    void handleChatMessage(ctx, text).catch((err: unknown) => {
      console.error('[bot] chat dispatch failed:', err);
    });
  });

  async function handleChatMessage(ctx: Context, text: string): Promise<void> {
    try {
      const target = await resolveTarget(deps.db, ctx);
      if (!target) {
        await replyIn(ctx, 'This topic is not bound to an agent.');
        return;
      }
      const stopTyping = typingLoop(ctx, target.threadId);
      const timeoutSeconds = await getSetting(deps.db, 'session.chat_timeout_seconds');
      const collect = (async () => {
        let reply = '';
        for await (const chunk of deps.sessions.chat(target.agentId, target.threadId, text)) {
          reply += chunk;
        }
        return reply;
      })();
      const reply = await raceTimeout(collect, timeoutSeconds * 1000).finally(stopTyping);
      if (reply === TIMED_OUT) {
        void collect.catch(() => undefined); // late completion/failure — already answered
        await replyIn(
          ctx,
          `⚠️ ${target.agentId} did not reply within ${String(timeoutSeconds)}s. The session may still be working; try again or /new to start fresh.`,
        );
        return;
      }
      await replyIn(ctx, reply.trim() === '' ? '(no reply)' : reply);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error('[bot] chat handler failed:', err);
      try {
        await replyIn(ctx, `⚠️ ${message}`);
      } catch {
        // Telegram itself failing — nothing more to do
      }
    }
  }
}

const TIMED_OUT = Symbol('chat timed out');

async function raceTimeout<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
    timer.unref();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

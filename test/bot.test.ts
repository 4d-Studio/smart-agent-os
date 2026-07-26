import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Bot } from 'grammy';
import { eq } from 'drizzle-orm';
import { getSetting, setSetting } from '../src/config.js';
import { agents, settings } from '../src/db/schema.js';
import { registerBotHandlers, type BotDeps } from '../src/bot/bot.js';
import { registerProposalCallbacks } from '../src/bot/proposals.js';
import { createEngine } from '../src/engine/engine.js';
import { RecordingNotifier } from '../src/notify/recording.js';
import { KERNEL_AGENT_ID } from '../src/sessions/manager.js';
import { makeDef } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';

// SPEC §8 — forum-group adoption, command handling, and message routing.
// grammY is exercised via handleUpdate with a stubbed API transformer — no
// network, no real bot token.

const GROUP_ID = -100777;

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function makeBot(deps: BotDeps) {
  const bot = new Bot('42:dummy-token', {
    botInfo: {
      id: 42,
      is_bot: true,
      first_name: 'smartos',
      username: 'smartos_bot',
      can_join_groups: true,
      can_read_all_group_messages: true,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: false,
      allows_users_to_create_topics: false,
      can_manage_bots: false,
      supports_join_request_queries: false,
    },
  });
  const apiCalls: ApiCall[] = [];
  let messageId = 1000;
  bot.api.config.use((_prev, method, payload) => {
    apiCalls.push({ method, payload });
    const result =
      method === 'sendMessage'
        ? { message_id: messageId++, date: 0, chat: { id: GROUP_ID, type: 'supergroup' }, text: '' }
        : true;
    return Promise.resolve({ ok: true as const, result } as never);
  });
  registerBotHandlers(bot, deps);
  return { bot, apiCalls };
}

let updateId = 0;
let incomingId = 0;

function update(
  text: string,
  opts: {
    threadId?: number;
    // Telegram sets message_thread_id on replies in the General topic too,
    // with is_topic_message ABSENT/false (BUGS #29) — this models that shape.
    replyThreadId?: number;
    chatId?: number;
    chatType?: 'supergroup' | 'private';
  } = {},
) {
  const chatType = opts.chatType ?? 'supergroup';
  const chat =
    chatType === 'private'
      ? { id: opts.chatId ?? 5, type: 'private' as const, first_name: 'Ian' }
      : { id: opts.chatId ?? GROUP_ID, type: 'supergroup' as const, title: 'os', is_forum: true };
  return {
    update_id: ++updateId,
    message: {
      message_id: ++incomingId,
      date: 1700000000,
      chat,
      from: { id: 7, is_bot: false, first_name: 'Ian' },
      text,
      ...(opts.threadId !== undefined && {
        message_thread_id: opts.threadId,
        is_topic_message: true,
      }),
      ...(opts.replyThreadId !== undefined && { message_thread_id: opts.replyThreadId }),
      ...(text.startsWith('/') && {
        entities: [{ type: 'bot_command', offset: 0, length: (text.split(' ')[0] ?? '').length }],
      }),
    },
  } as never;
}

describe('grammY bot — adoption, commands, routing (SPEC §8)', () => {
  let testDb: TestDb;

  interface Recorded {
    chats: { agentId: string; threadId: number; text: string }[];
    news: { agentId: string; threadId: number }[];
    paused: string[];
    resumed: string[];
  }
  let recorded: Recorded;
  let deps: BotDeps;

  beforeAll(async () => {
    testDb = await startTestDb();
    await testDb.db
      .insert(agents)
      .values({ id: 'x-poster', definition: makeDef(), state: 'active', homeTopic: 77 });
  }, 180_000);

  afterAll(async () => {
    await testDb.stop();
  });

  beforeEach(async () => {
    // reset adoption between tests
    await testDb.db.delete(settings).where(eq(settings.key, 'telegram.group_id'));
    recorded = { chats: [], news: [], paused: [], resumed: [] };
    deps = {
      db: testDb.db,
      engine: {
        pauseAgent: (id) => {
          recorded.paused.push(id);
          return Promise.resolve();
        },
        resumeAgent: (id) => {
          recorded.resumed.push(id);
          return Promise.resolve();
        },
      },
      sessions: {
        // eslint-disable-next-line @typescript-eslint/require-await
        chat: async function* (agentId, threadId, text) {
          recorded.chats.push({ agentId, threadId, text });
          yield `pong from ${agentId}`;
        },
        newSession: (agentId, threadId) => {
          recorded.news.push({ agentId, threadId });
          return Promise.resolve();
        },
      },
      getGroupId: async () => await getSetting(testDb.db, 'telegram.group_id'),
      setGroupId: (id) => setSetting(testDb.db, 'telegram.group_id', id),
    };
  });

  async function adopt(bot: Bot) {
    await bot.handleUpdate(update('hello kernel'));
  }

  // Chat replies are dispatched WITHOUT awaiting (a hung brain must not block
  // /pause) — assertions on them wait for the async dispatch to land.
  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  it('adopts the first forum supergroup and routes #General to the kernel', async () => {
    const { bot, apiCalls } = makeBot(deps);
    await adopt(bot);
    expect(await getSetting(testDb.db, 'telegram.group_id')).toBe(GROUP_ID);
    await vi.waitFor(() => {
      expect(recorded.chats).toEqual([
        { agentId: KERNEL_AGENT_ID, threadId: 0, text: 'hello kernel' },
      ]);
      // welcome + kernel reply both sent
      const sent = apiCalls.filter((c) => c.method === 'sendMessage');
      expect(sent.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('ignores other chats once adopted (single-tenant)', async () => {
    const { bot } = makeBot(deps);
    await adopt(bot);
    await vi.waitFor(() => expect(recorded.chats).toHaveLength(1));
    await bot.handleUpdate(update('hi from elsewhere', { chatId: -100999 }));
    await settle();
    expect(recorded.chats).toHaveLength(1); // only the adoption message
  });

  it('guides private chats before adoption instead of adopting them', async () => {
    const { bot, apiCalls } = makeBot(deps);
    await bot.handleUpdate(update('hi', { chatType: 'private' }));
    expect(await getSetting(testDb.db, 'telegram.group_id')).toBeNull();
    expect(apiCalls.some((c) => String(c.payload.text).includes('forum group'))).toBe(true);
  });

  it("routes a topic message to that agent's chat session", async () => {
    const { bot } = makeBot(deps);
    await adopt(bot);
    await bot.handleUpdate(update('write me a tweet', { threadId: 77 }));
    await vi.waitFor(() => {
      expect(recorded.chats.at(-1)).toEqual({
        agentId: 'x-poster',
        threadId: 77,
        text: 'write me a tweet',
      });
    });
  });

  // regression: BUGS.md #29 — a REPLY in #General carries message_thread_id
  // (the replied-to message id) with is_topic_message false; routing on the
  // thread id alone answered "not bound to an agent" instead of the kernel.
  it('routes a reply in #General to the kernel, not "not bound"', async () => {
    const { bot, apiCalls } = makeBot(deps);
    await adopt(bot);
    await vi.waitFor(() => expect(recorded.chats).toHaveLength(1));
    await bot.handleUpdate(update('and what about costs?', { replyThreadId: 555 }));
    await vi.waitFor(() => {
      expect(recorded.chats.at(-1)).toEqual({
        agentId: KERNEL_AGENT_ID,
        threadId: 0,
        text: 'and what about costs?',
      });
    });
    expect(apiCalls.some((c) => String(c.payload.text).includes('not bound'))).toBe(false);
    // commands in a #General reply hit the kernel too
    await bot.handleUpdate(update('/status', { replyThreadId: 555 }));
    const status = apiCalls.filter((c) => c.method === 'sendMessage').at(-1);
    expect(String(status?.payload.text)).toContain('Fleet');
  });

  it('tells the user when a topic is not bound to an agent', async () => {
    const { bot, apiCalls } = makeBot(deps);
    await adopt(bot);
    await bot.handleUpdate(update('anyone home?', { threadId: 12345 }));
    await vi.waitFor(() => {
      expect(apiCalls.some((c) => String(c.payload.text).includes('not bound'))).toBe(true);
    });
    expect(recorded.chats.filter((c) => c.agentId !== KERNEL_AGENT_ID)).toHaveLength(0);
  });

  it('/new deactivates the session for the topic it is issued in', async () => {
    const { bot } = makeBot(deps);
    await adopt(bot);
    await bot.handleUpdate(update('/new', { threadId: 77 }));
    expect(recorded.news).toEqual([{ agentId: 'x-poster', threadId: 77 }]);
  });

  it('/pause and /resume hit the engine kill switch for the topic agent', async () => {
    const { bot, apiCalls } = makeBot(deps);
    await adopt(bot);
    await bot.handleUpdate(update('/pause', { threadId: 77 }));
    expect(recorded.paused).toEqual(['x-poster']);
    await bot.handleUpdate(update('/resume', { threadId: 77 }));
    expect(recorded.resumed).toEqual(['x-poster']);
    // in #General they only explain themselves
    await bot.handleUpdate(update('/pause'));
    expect(recorded.paused).toEqual(['x-poster']);
    expect(apiCalls.some((c) => String(c.payload.text).includes('inside an agent'))).toBe(true);
  });

  it('/status answers fleet-wide in #General and per-agent in a topic', async () => {
    const { bot, apiCalls } = makeBot(deps);
    await adopt(bot);
    await bot.handleUpdate(update('/status'));
    const fleet = apiCalls.filter((c) => c.method === 'sendMessage').at(-1);
    expect(String(fleet?.payload.text)).toContain('Fleet');
    expect(String(fleet?.payload.text)).toContain('x-poster');

    await bot.handleUpdate(update('/status', { threadId: 77 }));
    const agent = apiCalls.filter((c) => c.method === 'sendMessage').at(-1);
    expect(String(agent?.payload.text)).toContain('x-poster — active');
  });

  it('a failing chat session surfaces as an error reply, not a crash', async () => {
    deps.sessions.chat = (() => {
      throw new Error('substrate exploded');
    }) as never;
    const { bot, apiCalls } = makeBot(deps);
    await adopt(bot).catch(() => undefined);
    await bot.handleUpdate(update('boom', { threadId: 77 }));
    await vi.waitFor(() => {
      expect(apiCalls.some((c) => String(c.payload.text).includes('substrate exploded'))).toBe(true);
    });
  });

  // regression: BUGS.md #19 — sequential polling let one hung chat block every
  // command; /pause must be instant regardless of in-flight chats.
  it('/pause works instantly while a chat is hung', async () => {
    deps.sessions.chat = async function* () {
      await new Promise(() => undefined); // hangs forever
      yield '';
    };
    const { bot } = makeBot(deps);
    await adopt(bot);
    await bot.handleUpdate(update('take your time', { threadId: 77 }));
    await bot.handleUpdate(update('/pause', { threadId: 77 }));
    expect(recorded.paused).toEqual(['x-poster']);
  });

  // regression: BUGS.md #19 — a chat slower than session.chat_timeout_seconds
  // gets an error note instead of silence.
  it('replies with a timeout note when the chat exceeds session.chat_timeout_seconds', async () => {
    await setSetting(testDb.db, 'session.chat_timeout_seconds', 0.05);
    try {
      deps.sessions.chat = async function* () {
        await new Promise(() => undefined); // hangs forever
        yield '';
      };
      const { bot, apiCalls } = makeBot(deps);
      await adopt(bot);
      await bot.handleUpdate(update('hello?', { threadId: 77 }));
      await vi.waitFor(() => {
        expect(apiCalls.some((c) => String(c.payload.text).includes('did not reply within'))).toBe(
          true,
        );
      });
    } finally {
      await testDb.db.delete(settings).where(eq(settings.key, 'session.chat_timeout_seconds'));
    }
  });

  // regression: BUGS.md #19 — a DB error in the adoption middleware must drop
  // the update, not reject the polling loop.
  it('survives a failing group lookup in the adoption middleware', async () => {
    const { bot } = makeBot(deps);
    await adopt(bot);
    deps.getGroupId = () => Promise.reject(new Error('db down'));
    await expect(bot.handleUpdate(update('/status'))).resolves.toBeUndefined();
  });

  // regression (BUGS #42): the adoption gate required ctx.message, so callback
  // queries (proposal Approve/Reject, the CEO offer button — M3) were silently
  // swallowed and one-tap approval could never fire.
  it('lets callback queries from the adopted group through to their handlers', async () => {
    const { bot, apiCalls } = makeBot(deps);
    registerProposalCallbacks(bot, {
      db: testDb.db,
      engine: createEngine({
        db: testDb.db,
        dataDir: '/tmp/bot-test-unused',
        notifier: new RecordingNotifier(),
        killRuns: () => Promise.resolve(),
      }),
    });
    await adopt(bot);
    await bot.handleUpdate({
      update_id: 9_000_001,
      callback_query: {
        id: 'cb-1',
        from: { id: 7, is_bot: false, first_name: 'Ian' },
        chat_instance: 'ci-1',
        data: 'prop:approve:999',
        message: {
          message_id: 4242,
          date: 1700000000,
          chat: { id: GROUP_ID, type: 'supergroup', title: 'os', is_forum: true },
          text: '📋 proposal #999',
        },
      },
    } as never);
    expect(apiCalls.some((c) => c.method === 'answerCallbackQuery')).toBe(true);
    const edit = apiCalls.filter((c) => c.method === 'editMessageText').at(-1);
    expect(String(edit?.payload.text)).toContain('does not exist');
  });
});

import { describe, expect, it } from 'vitest';
import { chunkMessage, TelegramNotifier, type TelegramApi } from '../src/bot/notifier.js';

// TelegramNotifier: best-effort delivery (never throws into Record), in-place
// status edits, elapsed-time ticker, General = no thread id.

interface ApiCall {
  method: string;
  args: unknown[];
}

function fakeApi(overrides: Partial<TelegramApi> = {}) {
  const calls: ApiCall[] = [];
  let nextMessageId = 1;
  const api: TelegramApi = {
    sendMessage: (chatId, text, other) => {
      calls.push({ method: 'sendMessage', args: [chatId, text, other] });
      return Promise.resolve({ message_id: nextMessageId++ });
    },
    editMessageText: (chatId, messageId, text) => {
      calls.push({ method: 'editMessageText', args: [chatId, messageId, text] });
      return Promise.resolve(true);
    },
    createForumTopic: (chatId, name) => {
      calls.push({ method: 'createForumTopic', args: [chatId, name] });
      return Promise.resolve({ message_thread_id: 555 });
    },
    ...overrides,
  };
  return { api, calls };
}

const GROUP = -1001234;

describe('TelegramNotifier (SPEC §9/§12)', () => {
  it('createAgentTopic creates a forum topic named after the agent', async () => {
    const { api, calls } = fakeApi();
    const notifier = new TelegramNotifier(api, () => Promise.resolve(GROUP));
    await expect(notifier.createAgentTopic('x-poster')).resolves.toBe(555);
    expect(calls[0]).toEqual({ method: 'createForumTopic', args: [GROUP, 'x-poster'] });
  });

  it('createAgentTopic refuses when no group is adopted (deploy needs a topic)', async () => {
    const { api } = fakeApi();
    const notifier = new TelegramNotifier(api, () => Promise.resolve(null));
    await expect(notifier.createAgentTopic('x-poster')).rejects.toThrow(/no Telegram forum group/);
  });

  it('postRunStatus posts into the topic; editRunStatus edits in place', async () => {
    const { api, calls } = fakeApi();
    const notifier = new TelegramNotifier(api, () => Promise.resolve(GROUP));
    const handle = await notifier.postRunStatus(42, '▶ running daily-post…');
    expect(handle).toEqual({ topicId: 42, messageId: 1 });
    expect(calls[0]?.args).toEqual([GROUP, '▶ running daily-post…', { message_thread_id: 42 }]);

    await notifier.editRunStatus(handle, 'daily-post — success');
    expect(calls[1]).toEqual({
      method: 'editMessageText',
      args: [GROUP, 1, 'daily-post — success'],
    });
  });

  it('ticks live statuses with elapsed time until the final edit lands', async () => {
    const { api, calls } = fakeApi();
    let now = 0;
    const notifier = new TelegramNotifier(
      api,
      () => Promise.resolve(GROUP),
      () => now,
    );
    const handle = await notifier.postRunStatus(42, '▶ running daily-post…');

    now = 65_000;
    await notifier.tickLiveStatuses();
    expect(calls[1]?.args[2]).toBe('▶ running daily-post… (1m 05s elapsed)');

    await notifier.editRunStatus(handle, 'daily-post — success');
    await notifier.tickLiveStatuses(); // no longer live — nothing edited
    expect(calls.filter((c) => c.method === 'editMessageText')).toHaveLength(2);
  });

  it('pingGeneral posts WITHOUT a thread id (the General topic)', async () => {
    const { api, calls } = fakeApi();
    const notifier = new TelegramNotifier(api, () => Promise.resolve(GROUP));
    await notifier.pingGeneral('❌ x-poster · daily-post failed (run 3)');
    expect(calls[0]?.method).toBe('sendMessage');
    expect(calls[0]?.args[2]).toBeUndefined();
  });

  it('chunks reports over the 4096-char Telegram limit', async () => {
    const { api, calls } = fakeApi();
    const notifier = new TelegramNotifier(api, () => Promise.resolve(GROUP));
    await notifier.postReport(42, 'x'.repeat(5000));
    expect(calls).toHaveLength(2);
    expect(chunkMessage('short')).toEqual(['short']);
    const chunks = chunkMessage(`${'a'.repeat(4000)}\n${'b'.repeat(4000)}`);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4096);
    expect(chunks.join('')).toBe(`${'a'.repeat(4000)}\n${'b'.repeat(4000)}`);
  });

  it('never throws into the runner: API failures and missing group are swallowed', async () => {
    const failing = fakeApi({
      sendMessage: () => Promise.reject(new Error('telegram down')),
      editMessageText: () => Promise.reject(new Error('telegram down')),
    });
    const notifier = new TelegramNotifier(failing.api, () => Promise.resolve(GROUP));
    const handle = await notifier.postRunStatus(42, 'status');
    expect(handle.messageId).toBe(0);
    await expect(notifier.editRunStatus(handle, 'final')).resolves.toBeUndefined();
    await expect(notifier.postReport(42, 'report')).resolves.toBeUndefined();
    await expect(notifier.pingGeneral('ping')).resolves.toBeUndefined();

    const unadopted = new TelegramNotifier(fakeApi().api, () => Promise.resolve(null));
    await expect(unadopted.postReport(1, 'r')).resolves.toBeUndefined();
    await expect(unadopted.pingGeneral('p')).resolves.toBeUndefined();
  });
});

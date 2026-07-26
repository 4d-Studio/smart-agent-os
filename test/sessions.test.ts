import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agents, sessions } from '../src/db/schema.js';
import { ChatSessionManager, KERNEL_AGENT_ID } from '../src/sessions/manager.js';
import { MockSubstrate } from '../src/substrate/mock/adapter.js';
import { scenarioSchema } from '../src/substrate/mock/scenario.js';
import { makeDef } from './helpers/def.js';
import { startTestDb, type TestDb } from './helpers/pg.js';

// SPEC §8 sessions: pointer rows, warm reuse, /new semantics, idle release.

describe('sessions — pointers, warm reuse, /new, idle release (SPEC §8)', () => {
  let testDb: TestDb;
  let dataDir: string;

  beforeAll(async () => {
    testDb = await startTestDb();
    dataDir = await mkdtemp(join(tmpdir(), 'sessions-test-'));
    await testDb.db
      .insert(agents)
      .values({ id: 'x-poster', definition: makeDef(), state: 'active', homeTopic: 77 });
  }, 180_000);

  afterAll(async () => {
    await testDb.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  const nowMs = 1_000_000;

  function makeManager(chatSteps: number, agentId = 'x-poster') {
    const steps = Array.from({ length: chatSteps }, (_, i) => ({
      call: 'chat',
      agentId,
      behavior: { kind: 'output', output: `reply ${String(i + 1)}` },
    }));
    const mock = new MockSubstrate(scenarioSchema.parse({ name: 'sessions', steps }), dataDir);
    const manager = new ChatSessionManager({
      db: testDb.db,
      substrate: mock,
      systemPromptFor: (id) => Promise.resolve(`SOUL for ${id}`),
      idleReleaseMinutes: () => Promise.resolve(30),
      now: () => nowMs,
    });
    return { manager, mock };
  }

  async function collect(iter: AsyncIterable<string>): Promise<string> {
    let out = '';
    for await (const chunk of iter) out += chunk;
    return out;
  }

  async function activeRows(agentId: string, threadId: number) {
    return testDb.db
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.agentId, agentId),
          eq(sessions.telegramThreadId, threadId),
          eq(sessions.active, true),
        ),
      );
  }

  it('first message creates a pointer row and records the substrate session ref', async () => {
    const { manager, mock } = makeManager(2);
    const reply = await collect(manager.chat('x-poster', 77, 'hello'));
    expect(reply).toBe('reply 1');

    const rows = await activeRows('x-poster', 77);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.substrateSessionRef).toBe(mock.lastSessionRef);
    expect(rows[0]?.lastMessageAt).not.toBeNull();

    // second message reuses the SAME warm session — one openChat, two chats
    await collect(manager.chat('x-poster', 77, 'again'));
    const openChats = mock.calls.filter((c) => c.call === 'openChat');
    const chats = mock.calls.filter((c) => c.call === 'chat');
    expect(openChats).toHaveLength(1);
    expect(chats).toHaveLength(2);
    expect(chats[0]?.sessionRef).toBe(chats[1]?.sessionRef);
    expect(await activeRows('x-poster', 77)).toHaveLength(1);
  });

  it('/new deactivates the pointer; the next message starts a fresh session', async () => {
    const { manager, mock } = makeManager(2);
    await collect(manager.chat('x-poster', 78, 'first'));
    const [before] = await activeRows('x-poster', 78);
    const firstRef = before?.substrateSessionRef;

    await manager.newSession('x-poster', 78);
    expect(await activeRows('x-poster', 78)).toHaveLength(0);

    await collect(manager.chat('x-poster', 78, 'fresh start'));
    const rows = await activeRows('x-poster', 78);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).not.toBe(before?.id);
    expect(rows[0]?.substrateSessionRef).not.toBe(firstRef);
    // the fresh openChat carried NO prior session ref
    const lastOpen = mock.calls.filter((c) => c.call === 'openChat').at(-1);
    expect(lastOpen?.sessionRef).toBeUndefined();
  });

  it('idle release drops the warm session; the next message resumes via the stored ref', async () => {
    const { manager, mock } = makeManager(2);
    await collect(manager.chat('x-poster', 79, 'warm me up'));
    const [row] = await activeRows('x-poster', 79);
    const ref = row?.substrateSessionRef;
    expect(ref).toBeTruthy();
    expect(manager.warmCount()).toBeGreaterThan(0);

    // not idle long enough → stays warm
    await manager.sweepIdle(nowMs + 29 * 60_000);
    expect(manager.warmCount()).toBeGreaterThan(0);

    // past session.idle_release_minutes → released
    await manager.sweepIdle(nowMs + 31 * 60_000);
    expect(manager.warmCount()).toBe(0);
    // regression: BUGS.md #27 — releaseChat is on the Substrate interface and
    // idle release calls it (close the warm process WITHOUT poisoning the ref)
    const released = mock.calls.filter((c) => c.call === 'releaseChat');
    expect(released.map((c) => c.sessionRef)).toEqual([ref]);
    expect(mock.calls.filter((c) => c.call === 'kill')).toHaveLength(0);

    // pointer row is still active; the reopened chat resumes the stored ref
    await collect(manager.chat('x-poster', 79, 'welcome back'));
    const lastOpen = mock.calls.filter((c) => c.call === 'openChat').at(-1);
    expect(lastOpen?.sessionRef).toBe(ref);
    expect(await activeRows('x-poster', 79)).toHaveLength(1);
  });

  // regression: BUGS.md #20 — concurrent first messages (the bot dispatches
  // updates without awaiting) each inserted a pointer row + opened a session.
  it('concurrent first messages share ONE pointer row and ONE substrate session', async () => {
    const { manager, mock } = makeManager(2);
    const replies = await Promise.all([
      collect(manager.chat('x-poster', 90, 'first in')),
      collect(manager.chat('x-poster', 90, 'photo finish')),
    ]);
    expect(replies.sort()).toEqual(['reply 1', 'reply 2']);
    expect(await activeRows('x-poster', 90)).toHaveLength(1);
    const openChats = mock.calls.filter((c) => c.call === 'openChat');
    expect(openChats).toHaveLength(1);
    const chats = mock.calls.filter((c) => c.call === 'chat');
    expect(chats).toHaveLength(2);
    expect(chats[0]?.sessionRef).toBe(chats[1]?.sessionRef);
  });

  // SPEC §16 — memory context is appended to the system prompt at session
  // open; the segment's exchanges are ingested on /new and on idle release.
  describe('memory hooks', () => {
    function makeMemoryManager(chatSteps: number, agentId = 'x-poster') {
      const { mock } = makeManager(chatSteps, agentId);
      const ingested: { agentId: string; messages: { role: string; content: string }[] }[] = [];
      const manager = new ChatSessionManager({
        db: testDb.db,
        substrate: mock,
        systemPromptFor: (id) => Promise.resolve(`SOUL for ${id}`),
        idleReleaseMinutes: () => Promise.resolve(30),
        memory: {
          context: (agentId) =>
            Promise.resolve(agentId === 'x-poster' ? 'remembered: ship days are Fridays' : ''),
          ingest: (agentId, messages) => {
            ingested.push({ agentId, messages });
            return Promise.resolve();
          },
        },
        now: () => nowMs,
      });
      return { manager, mock, ingested };
    }

    it('appends memory context to the system prompt AFTER the soul', async () => {
      const { manager, mock } = makeMemoryManager(1);
      await collect(manager.chat('x-poster', 200, 'hello'));
      const open = mock.calls.find((c) => c.call === 'openChat');
      expect(open?.systemPrompt).toBe(
        'SOUL for x-poster\n\n## Memory\n\nremembered: ship days are Fridays',
      );
    });

    it('an empty context adds nothing (the kernel wiring returns "")', async () => {
      const { manager, mock } = makeMemoryManager(1, KERNEL_AGENT_ID);
      await collect(manager.chat(KERNEL_AGENT_ID, 0, 'hi'));
      const open = mock.calls.find((c) => c.call === 'openChat');
      expect(open?.systemPrompt).toBe(`SOUL for ${KERNEL_AGENT_ID}`);
    });

    it('/new ingests the conversation segment (user + assistant messages, in order)', async () => {
      const { manager, ingested } = makeMemoryManager(2);
      await collect(manager.chat('x-poster', 201, 'remember the launch'));
      await collect(manager.chat('x-poster', 201, 'and the retro'));
      expect(ingested).toHaveLength(0); // nothing until the segment ends

      await manager.newSession('x-poster', 201);
      expect(ingested).toHaveLength(1);
      expect(ingested[0]?.agentId).toBe('x-poster');
      expect(ingested[0]?.messages).toEqual([
        { role: 'user', content: 'remember the launch' },
        { role: 'assistant', content: 'reply 1' },
        { role: 'user', content: 'and the retro' },
        { role: 'assistant', content: 'reply 2' },
      ]);

      // a second /new with no new messages ingests nothing
      await manager.newSession('x-poster', 201);
      expect(ingested).toHaveLength(1);
    });

    it('idle release ingests too, and a resumed session starts a fresh segment', async () => {
      const { manager, ingested } = makeMemoryManager(2);
      await collect(manager.chat('x-poster', 202, 'first segment'));
      await manager.sweepIdle(nowMs + 31 * 60_000);
      expect(ingested).toHaveLength(1);
      expect(ingested[0]?.messages).toEqual([
        { role: 'user', content: 'first segment' },
        { role: 'assistant', content: 'reply 1' },
      ]);

      await collect(manager.chat('x-poster', 202, 'second segment'));
      await manager.sweepIdle(nowMs + 62 * 60_000);
      expect(ingested).toHaveLength(2);
      expect(ingested[1]?.messages).toEqual([
        { role: 'user', content: 'second segment' },
        { role: 'assistant', content: 'reply 2' },
      ]);
    });

    it('a memory ingest failure never breaks /new', async () => {
      const fresh = new MockSubstrate(
        scenarioSchema.parse({
          name: 'boom-mem',
          steps: [{ call: 'chat', behavior: { kind: 'output', output: 'ok' } }],
        }),
        dataDir,
      );
      const mgr = new ChatSessionManager({
        db: testDb.db,
        substrate: fresh,
        systemPromptFor: () => Promise.resolve('SOUL'),
        idleReleaseMinutes: () => Promise.resolve(30),
        memory: {
          context: () => Promise.resolve(''),
          ingest: () => Promise.reject(new Error('honcho down')),
        },
        now: () => nowMs,
      });
      await collect(mgr.chat('x-poster', 203, 'hi'));
      await expect(mgr.newSession('x-poster', 203)).resolves.toBeUndefined();
    });

    // BUGS #48 — a memory backend outage must not brick chat: the session
    // opens memory-less with a visible one-line note in the prompt.
    it('a failing memory context does not brick chat; the prompt notes it', async () => {
      const fresh = new MockSubstrate(
        scenarioSchema.parse({
          name: 'ctx-boom',
          steps: [{ call: 'chat', behavior: { kind: 'output', output: 'still here' } }],
        }),
        dataDir,
      );
      const mgr = new ChatSessionManager({
        db: testDb.db,
        substrate: fresh,
        systemPromptFor: () => Promise.resolve('SOUL'),
        idleReleaseMinutes: () => Promise.resolve(30),
        memory: {
          context: () => Promise.reject(new Error('honcho down')),
          ingest: () => Promise.resolve(),
        },
        now: () => nowMs,
      });
      const reply = await collect(mgr.chat('x-poster', 204, 'hi'));
      expect(reply).toBe('still here');
      const open = fresh.calls.find((c) => c.call === 'openChat');
      expect(open?.systemPrompt).toBe('SOUL\n\n## Memory\n\nmemory unavailable: honcho down');
    });
  });

  it('kernel sessions are in-memory only — no pointer rows', async () => {
    const { manager } = makeManager(1, KERNEL_AGENT_ID);
    const reply = await collect(manager.chat(KERNEL_AGENT_ID, 0, 'fleet status?'));
    expect(reply).toBe('reply 1');
    const rows = await testDb.db
      .select()
      .from(sessions)
      .where(eq(sessions.agentId, KERNEL_AGENT_ID));
    expect(rows).toHaveLength(0);
    await manager.newSession(KERNEL_AGENT_ID, 0); // must not throw on the FK
  });
});

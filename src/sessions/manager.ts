import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { sessions } from '../db/schema.js';
import type { MemoryMessage } from '../memory/types.js';
import type { ChatSession, Substrate } from '../substrate/types.js';

// SPEC §8 — sessions. A pointer row in `sessions` maps (agent, telegram
// thread) → substrate session ref; the warm in-process ChatSession lives here
// and is released after `session.idle_release_minutes` of idle (the substrate
// keeps the ref resumable). `/new` deactivates the pointer; the next message
// creates a fresh row and a fresh substrate session.
//
// SPEC §16 — memory: context() is appended to the system prompt (after
// SOUL.md) when a session opens; the exchanges since open are ingested when
// the conversation segment ends (/new or idle release). The hooks are
// choice-resolved by the caller (index.ts), so the manager stays ignorant of
// backends and of the kernel special case (the wiring returns ''/no-ops).
//
// The kernel (#General) is a special session (SPEC §8): it is not an agent row
// (sessions.agent_id has an FK), so its pointer is in-memory only.

export const KERNEL_AGENT_ID = 'kernel';

export interface SessionMemoryHooks {
  context(agentId: string): Promise<string>;
  ingest(agentId: string, messages: MemoryMessage[]): Promise<void>;
}

export interface SessionsDeps {
  db: Db;
  substrate: Substrate;
  systemPromptFor: (agentId: string) => Promise<string>;
  idleReleaseMinutes: () => Promise<number>;
  memory?: SessionMemoryHooks;
  now?: () => number;
}

interface WarmEntry {
  agentId: string;
  chat: ChatSession;
  lastUsedMs: number;
  // exchanges since the session opened, ingested on /new + idle release
  pending: MemoryMessage[];
  rowId?: number;
  lock?: Promise<void>;
}

export class ChatSessionManager {
  private readonly warm = new Map<string, WarmEntry>();
  // per-key acquire mutex: concurrent first messages must not each insert a
  // pointer row + open a session (the bot dispatches updates concurrently)
  private readonly acquiring = new Map<string, Promise<WarmEntry>>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: SessionsDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private key(agentId: string, threadId: number): string {
    return `${agentId}#${String(threadId)}`;
  }

  warmCount(): number {
    return this.warm.size;
  }

  // Route one user message into the agent's chat session; yields reply chunks.
  async *chat(agentId: string, threadId: number, text: string): AsyncGenerator<string> {
    const entry = await this.acquire(agentId, threadId);
    while (entry.lock) await entry.lock;
    let unlock!: () => void;
    entry.lock = new Promise((resolve) => {
      unlock = resolve;
    });
    let reply = '';
    try {
      for await (const chunk of this.deps.substrate.chat(entry.chat, text)) {
        reply += chunk;
        yield chunk;
      }
      entry.pending.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    } finally {
      delete entry.lock;
      unlock();
      entry.lastUsedMs = this.now();
      await this.persist(entry);
    }
  }

  private async acquire(agentId: string, threadId: number): Promise<WarmEntry> {
    const key = this.key(agentId, threadId);
    const existing = this.warm.get(key);
    if (existing) return existing;
    const inFlight = this.acquiring.get(key);
    if (inFlight) return inFlight;
    const p = this.doAcquire(agentId, threadId, key).finally(() => this.acquiring.delete(key));
    this.acquiring.set(key, p);
    return p;
  }

  private async doAcquire(agentId: string, threadId: number, key: string): Promise<WarmEntry> {
    let systemPrompt = await this.deps.systemPromptFor(agentId);
    // SPEC §16: memory context after SOUL.md, only when there is any. A memory
    // backend outage must not brick chat (BUGS #48): proceed memory-less with
    // a visible note instead of failing the acquire.
    let memoryContext: string;
    try {
      memoryContext = (await this.deps.memory?.context(agentId)) ?? '';
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[sessions] memory context failed for ${agentId}:`, err);
      memoryContext = `memory unavailable: ${reason}`;
    }
    if (memoryContext !== '') systemPrompt += `\n\n## Memory\n\n${memoryContext}`;
    let rowId: number | undefined;
    let priorRef: string | undefined;
    if (agentId !== KERNEL_AGENT_ID) {
      const rows = await this.deps.db
        .select()
        .from(sessions)
        .where(
          and(
            eq(sessions.agentId, agentId),
            eq(sessions.telegramThreadId, threadId),
            eq(sessions.active, true),
          ),
        );
      const row = rows[0];
      if (row) {
        rowId = row.id;
        priorRef = row.substrateSessionRef ?? undefined;
      } else {
        const [inserted] = await this.deps.db
          .insert(sessions)
          .values({ agentId, telegramThreadId: threadId, active: true, lastMessageAt: new Date() })
          .returning({ id: sessions.id });
        if (!inserted) throw new Error('sessions insert returned no row');
        rowId = inserted.id;
      }
    }
    const chat = this.deps.substrate.openChat(agentId, systemPrompt, priorRef);
    const entry: WarmEntry = {
      agentId,
      chat,
      lastUsedMs: this.now(),
      pending: [],
      ...(rowId !== undefined && { rowId }),
    };
    this.warm.set(key, entry);
    return entry;
  }

  // Best-effort memory ingest of a finished conversation segment (SPEC §16):
  // a memory-backend failure must never break /new or the idle sweep.
  private async ingestPending(entry: WarmEntry): Promise<void> {
    if (!this.deps.memory || entry.pending.length === 0) return;
    const messages = entry.pending;
    entry.pending = [];
    try {
      await this.deps.memory.ingest(entry.agentId, messages);
    } catch (err) {
      console.error(`[sessions] memory ingest failed for ${entry.agentId}:`, err);
    }
  }

  private async persist(entry: WarmEntry): Promise<void> {
    if (entry.rowId === undefined) return;
    await this.deps.db
      .update(sessions)
      .set({
        lastMessageAt: new Date(),
        ...(entry.chat.sessionRef !== undefined && {
          substrateSessionRef: entry.chat.sessionRef,
        }),
      })
      .where(eq(sessions.id, entry.rowId));
  }

  // /new (SPEC §8): deactivate the pointer; the next message starts fresh.
  async newSession(agentId: string, threadId: number): Promise<void> {
    const key = this.key(agentId, threadId);
    const entry = this.warm.get(key);
    this.warm.delete(key);
    if (entry) await this.ingestPending(entry);
    if (entry?.chat.sessionRef !== undefined) this.release(entry.chat.sessionRef);
    if (agentId !== KERNEL_AGENT_ID) {
      await this.deps.db
        .update(sessions)
        .set({ active: false })
        .where(
          and(
            eq(sessions.agentId, agentId),
            eq(sessions.telegramThreadId, threadId),
            eq(sessions.active, true),
          ),
        );
    }
  }

  // Release warm sessions idle longer than session.idle_release_minutes. The
  // pointer row stays active, so the next message resumes via priorSessionRef.
  async sweepIdle(nowMs = this.now()): Promise<void> {
    const idleMs = (await this.deps.idleReleaseMinutes()) * 60_000;
    for (const [key, entry] of this.warm) {
      if (entry.lock) continue; // mid-exchange — never release under a reply
      if (nowMs - entry.lastUsedMs < idleMs) continue;
      this.warm.delete(key);
      await this.ingestPending(entry);
      if (entry.chat.sessionRef !== undefined) this.release(entry.chat.sessionRef);
    }
  }

  // Close the warm process on idle release/new while keeping the session ref
  // resumable (SPEC §7 releaseChat). kill() would poison the ref instead.
  private release(sessionRef: string): void {
    void this.deps.substrate.releaseChat?.(sessionRef).catch((err: unknown) => {
      console.error('[sessions] releaseChat failed:', err);
    });
  }

  start(intervalMs = 60_000): void {
    this.timer = setInterval(() => {
      void this.sweepIdle().catch((err: unknown) => {
        console.error('[sessions] idle sweep failed:', err);
      });
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}

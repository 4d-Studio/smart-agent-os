import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SETTINGS_DEFAULTS } from '../src/config.js';
import {
  createMemoryService,
  honchoSessionId,
  MEMORY_DEFAULT_BACKEND,
  memoryPath,
  USER_PEER_ID,
  type HonchoLike,
  type HonchoPeerLike,
  type HonchoSessionLike,
} from '../src/memory/index.js';

// SPEC §16 — memory interface: ingest + context per backend, per-agent choice
// with a fleet default. Honcho is tested against a mocked client only (no
// live API in CI).

let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'smart-os-memory-'));
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('file backend', () => {
  it('context() returns MEMORY.md contents verbatim', async () => {
    const svc = createMemoryService({ dataDir });
    expect(await svc.context('writer', 'file')).toContain('MEMORY — your notebook'); // seeded on first read

    // the agent edits its notebook; context() reflects the edit verbatim
    await writeFile(memoryPath(dataDir, 'writer'), 'remember: Ian prefers brevity\n');
    expect(await svc.context('writer', 'file')).toBe('remember: Ian prefers brevity\n');
  });

  it('seeds the notebook on first context() and keeps it on disk (agent-writable)', async () => {
    const svc = createMemoryService({ dataDir });
    await svc.context('scout', 'file');
    const onDisk = await readFile(memoryPath(dataDir, 'scout'), 'utf8');
    expect(onDisk).toContain('This file is yours');
  });

  it('ingest() is a no-op — the agent maintains the file itself', async () => {
    const svc = createMemoryService({ dataDir });
    await svc.context('scout', 'file');
    const before = await readFile(memoryPath(dataDir, 'scout'), 'utf8');
    await svc.ingest('scout', 'file', [{ role: 'user', content: 'hello' }]);
    expect(await readFile(memoryPath(dataDir, 'scout'), 'utf8')).toBe(before);
  });

  it('query() points the caller at the notebook file', async () => {
    const svc = createMemoryService({ dataDir });
    expect(await svc.query('scout', 'file', 'what do you know?')).toContain(
      memoryPath(dataDir, 'scout'),
    );
  });
});

describe('none backend', () => {
  it('context() is empty and ingest() does nothing', async () => {
    const svc = createMemoryService({ dataDir });
    await svc.ingest('util', 'none', [{ role: 'assistant', content: 'x' }]);
    expect(await svc.context('util', 'none')).toBe('');
    expect(await svc.query('util', 'none', 'anything?')).toContain('no memory backend');
  });
});

describe("per-agent choice + fleet default ('default' resolves via the setting)", () => {
  it("resolves 'default' through the injected defaultBackend resolver", async () => {
    const svc = createMemoryService({ dataDir, defaultBackend: () => 'none' });
    expect(await svc.resolve('default')).toBe('none');
    expect(await svc.context('scout', 'default')).toBe('');
  });

  it("falls back to 'file' (the seeded setting default) without a resolver", async () => {
    const svc = createMemoryService({ dataDir });
    expect(await svc.resolve('default')).toBe('file');
  });

  it('an explicit per-agent choice wins over the fleet default', async () => {
    const svc = createMemoryService({ dataDir, defaultBackend: () => 'none' });
    expect(await svc.resolve('file')).toBe('file');
    expect(await svc.context('scout', 'file')).toContain('MEMORY');
  });

  it("the seeded `memory.default_backend` setting matches the module's fallback", () => {
    expect(SETTINGS_DEFAULTS['memory.default_backend']).toBe(MEMORY_DEFAULT_BACKEND);
  });
});

describe('honcho backend (mocked client — no live API)', () => {
  interface Recorded {
    peers: string[];
    sessions: string[];
    added: { peer: string; content: string }[];
    representationCalls: { peer: string; session: unknown }[];
    chatCalls: { peer: string; query: string }[];
  }

  function mockClient(rec: Recorded, opts?: { chatReturns?: string | null }): HonchoLike {
    const makePeer = (id: string): HonchoPeerLike => ({
      message: (content: string) => ({ peer: id, content }),
      representation: (options?: { session?: unknown }) => {
        rec.representationCalls.push({ peer: id, session: options?.session });
        return Promise.resolve(`curated context for ${id}`);
      },
      chat: (query: string) => {
        rec.chatCalls.push({ peer: id, query });
        return Promise.resolve(opts?.chatReturns === undefined ? `answer: ${query}` : opts.chatReturns);
      },
    });
    const sessions = new Map<string, HonchoSessionLike>();
    return {
      peer: (id: string) => {
        rec.peers.push(id);
        return Promise.resolve(makePeer(id));
      },
      session: (id: string) => {
        rec.sessions.push(id);
        let session = sessions.get(id);
        if (!session) {
          session = {
            addMessages: (messages: unknown[]) => {
              rec.added.push(...(messages as { peer: string; content: string }[]));
              return Promise.resolve(messages);
            },
          };
          sessions.set(id, session);
        }
        return Promise.resolve(session);
      },
    };
  }

  const record = (): Recorded => ({
    peers: [],
    sessions: [],
    added: [],
    representationCalls: [],
    chatCalls: [],
  });

  it('ingest() adds messages to the agent session — assistant as the agent peer, user as the shared user peer', async () => {
    const rec = record();
    const svc = createMemoryService({ dataDir, honchoClient: mockClient(rec) });
    await svc.ingest('scout', 'honcho', [
      { role: 'user', content: 'find launches' },
      { role: 'assistant', content: 'found three' },
    ]);
    expect(rec.sessions).toEqual([honchoSessionId('scout')]);
    expect(rec.added).toEqual([
      { peer: USER_PEER_ID, content: 'find launches' },
      { peer: 'scout', content: 'found three' },
    ]);
  });

  it('ingest() with no messages makes no API calls', async () => {
    const rec = record();
    const svc = createMemoryService({ dataDir, honchoClient: mockClient(rec) });
    await svc.ingest('scout', 'honcho', []);
    expect(rec.peers).toEqual([]);
    expect(rec.sessions).toEqual([]);
  });

  it("context() returns the agent peer's session-scoped representation", async () => {
    const rec = record();
    const svc = createMemoryService({ dataDir, honchoClient: mockClient(rec) });
    expect(await svc.context('scout', 'honcho')).toBe('curated context for scout');
    expect(rec.representationCalls).toHaveLength(1);
    expect(rec.representationCalls[0]?.peer).toBe('scout');
    expect(rec.representationCalls[0]?.session).toBeDefined();
  });

  it('query() runs dialectic chat against the agent peer', async () => {
    const rec = record();
    const svc = createMemoryService({ dataDir, honchoClient: mockClient(rec) });
    expect(await svc.query('scout', 'honcho', 'what did we learn?')).toBe(
      'answer: what did we learn?',
    );
    expect(rec.chatCalls).toEqual([{ peer: 'scout', query: 'what did we learn?' }]);
  });

  it("query() maps honcho's null (no answer) to ''", async () => {
    const rec = record();
    const svc = createMemoryService({
      dataDir,
      honchoClient: mockClient(rec, { chatReturns: null }),
    });
    expect(await svc.query('scout', 'honcho', 'anything?')).toBe('');
  });

  it('selecting honcho without a key or client fails loudly', async () => {
    const svc = createMemoryService({ dataDir });
    await expect(svc.context('scout', 'honcho')).rejects.toThrow(/HONCHO_API_KEY/);
  });
});

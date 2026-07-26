import { createFileBackend, memoryPath } from './file.js';
import { createHonchoBackend, createHonchoClient, type HonchoLike } from './honcho.js';
import type {
  MemoryBackend,
  MemoryBackendName,
  MemoryChoice,
  MemoryService,
} from './types.js';

export { memoryPath } from './file.js';
export { createHonchoBackend, honchoSessionId, USER_PEER_ID } from './honcho.js';
export type { HonchoLike, HonchoPeerLike, HonchoSessionLike } from './honcho.js';
export type {
  MemoryBackend,
  MemoryBackendName,
  MemoryChoice,
  MemoryMessage,
  MemoryService,
} from './types.js';

// Fleet default for the `memory.default_backend` setting (SPEC §16). The
// integration passes `() => getSetting(db, 'memory.default_backend')` as
// defaultBackend; this constant is the value that setting is seeded with.
export const MEMORY_DEFAULT_BACKEND: MemoryBackendName = 'file';

export interface MemoryServiceOptions {
  dataDir: string;
  // Resolves the fleet default for agents with `memory: default`. Wire to the
  // `memory.default_backend` setting; omitted (tests) → MEMORY_DEFAULT_BACKEND.
  defaultBackend?: () => Promise<MemoryBackendName> | MemoryBackendName;
  // Honcho is enabled by HONCHO_API_KEY (apiKey) — or inject a client (tests).
  honchoApiKey?: string;
  honchoClient?: HonchoLike;
}

const NONE_BACKEND: MemoryBackend = {
  ingest(): Promise<void> {
    return Promise.resolve();
  },
  context(): Promise<string> {
    return Promise.resolve('');
  },
};

export function createMemoryService(opts: MemoryServiceOptions): MemoryService {
  const fileBackend = createFileBackend(opts.dataDir);

  // Lazy + memoized: deployments without a key never load the SDK, and
  // an agent set to `honcho` without a key fails loudly, per call.
  let honcho: Promise<MemoryBackend> | undefined;
  function honchoBackend(): Promise<MemoryBackend> {
    honcho ??= (async () => {
      if (opts.honchoClient) return createHonchoBackend(opts.honchoClient);
      if (opts.honchoApiKey === undefined) {
        throw new Error(
          'memory backend "honcho" needs HONCHO_API_KEY — set it, or switch the agent to file/none',
        );
      }
      return createHonchoBackend(await createHonchoClient(opts.honchoApiKey));
    })();
    // a failed init must not poison later calls (e.g. key added, process kept)
    honcho.catch(() => {
      honcho = undefined;
    });
    return honcho;
  }

  async function resolve(choice: MemoryChoice): Promise<MemoryBackendName> {
    if (choice !== 'default') return choice;
    return opts.defaultBackend ? await opts.defaultBackend() : MEMORY_DEFAULT_BACKEND;
  }

  async function backendFor(choice: MemoryChoice): Promise<MemoryBackend> {
    const name = await resolve(choice);
    if (name === 'file') return fileBackend;
    if (name === 'honcho') return await honchoBackend();
    return NONE_BACKEND;
  }

  return {
    resolve,
    async ingest(agentId, choice, messages) {
      await (await backendFor(choice)).ingest(agentId, messages);
    },
    async context(agentId, choice) {
      return await (await backendFor(choice)).context(agentId);
    },
    async query(agentId, choice, question) {
      const backend = await backendFor(choice);
      if (!backend.query) {
        const name = await resolve(choice);
        return name === 'file'
          ? `This agent uses file memory — read ${memoryPath(opts.dataDir, agentId)} instead.`
          : 'This agent has no memory backend.';
      }
      return await backend.query(agentId, question);
    },
  };
}

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { agentHome } from '../engine/soul.js';
import type { MemoryBackend } from './types.js';

// SPEC §16 `file` backend — MEMORY.md in the agent home. The file is the
// agent's notebook: the AGENT reads and edits it freely (it is the one
// agent-writable identity file; SOUL.md is compiled, MEMORY.md is not).
// context() returns the file contents verbatim; ingest() is a no-op because
// the agent maintains the file itself. Zero dependencies.

export function memoryPath(dataDir: string, agentId: string): string {
  return join(agentHome(dataDir, agentId), 'MEMORY.md');
}

// Seeded on first context() so a fresh agent learns the notebook exists.
const STARTER = `# MEMORY — your notebook

This file is yours. Edit it whenever you learn something worth keeping
(durable facts, preferences, lessons, todo state). Its full contents are
injected into your context at the start of every session and run — keep it
curated, not a log.
`;

export function createFileBackend(dataDir: string): MemoryBackend {
  return {
    // The agent writes MEMORY.md itself; nothing to do here.
    async ingest(): Promise<void> {},

    async context(agentId: string): Promise<string> {
      const path = memoryPath(dataDir, agentId);
      try {
        return await readFile(path, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, STARTER, { flag: 'wx' }).catch((werr: unknown) => {
          // lost a create race — another session seeded it; fine
          if ((werr as NodeJS.ErrnoException).code !== 'EEXIST') throw werr;
        });
        return await readFile(path, 'utf8');
      }
    },
  };
}

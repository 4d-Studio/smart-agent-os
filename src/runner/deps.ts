import type { Db } from '../db/client.js';
import type { MemoryService } from '../memory/types.js';
import type { Notifier } from '../notify/types.js';
import type { Substrate } from '../substrate/types.js';
import type { SendEvent } from './enqueue.js';
import type { LiveRunRegistry } from './kill.js';

export type SubstrateName = 'mock' | 'claude-code';

export interface RunnerDeps {
  db: Db;
  dataDir: string;
  notifier: Notifier;
  substrateFor: (name: SubstrateName) => Substrate;
  registry: LiveRunRegistry;
  // Record routes each report's event to downstream agent_event workflows
  // (SPEC §11); routing enqueues runs, which needs the event bus. Optional so
  // narrow callers (and tests that don't exercise routing) can omit it — with
  // no send, events are still recorded but never routed.
  send?: SendEvent;
  // SPEC §16: context() into Assemble, ingest() after Record. Optional like
  // send — tests that don't exercise memory omit it; boot always wires it.
  memory?: MemoryService;
}

// The slice of Inngest's step API the pipeline uses. Tests pass a stub that
// invokes functions directly — no dev server needed (CI stays hermetic).
export interface StepLike {
  run<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, ms: number): Promise<void>;
}

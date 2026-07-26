// SPEC §16 — the memory interface. ingest(agentId, messages) after every
// session/run; context(agentId) at session start returns a string for the
// prompt ('' = nothing to inject). Backends per agent (definition `memory:`
// field) with a fleet default from the `memory.default_backend` setting.

export interface MemoryMessage {
  role: 'user' | 'assistant';
  content: string;
}

export type MemoryBackendName = 'file' | 'honcho' | 'none';
export type MemoryChoice = MemoryBackendName | 'default';

export interface MemoryBackend {
  ingest(agentId: string, messages: MemoryMessage[]): Promise<void>;
  context(agentId: string): Promise<string>;
  // Dialectic memory query — honcho only ("what do you remember about X?").
  query?(agentId: string, question: string): Promise<string>;
}

export interface MemoryService {
  ingest(agentId: string, choice: MemoryChoice, messages: MemoryMessage[]): Promise<void>;
  context(agentId: string, choice: MemoryChoice): Promise<string>;
  // Resolves 'default' via the fleet setting; exposed so callers (e.g. the
  // memory-query tool) can tell which backend an agent actually uses.
  resolve(choice: MemoryChoice): Promise<MemoryBackendName>;
  query(agentId: string, choice: MemoryChoice, question: string): Promise<string>;
}

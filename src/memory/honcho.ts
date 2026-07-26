import type { MemoryBackend, MemoryMessage } from './types.js';

// SPEC §16 `honcho` backend — each agent is a Honcho peer. ingest() adds the
// session's messages (the human/trigger side speaks as the shared `user`
// peer, the agent as its own peer) to one long-lived Honcho session per
// agent; context() returns Honcho's curated working representation of the
// agent; query() is the dialectic endpoint (natural-language memory chat).
// Enabled by HONCHO_API_KEY. SDK: @honcho-ai/sdk, pinned 2.2.0.
//
// The client is injected behind this narrow structural interface so tests
// mock it and CI never talks to the live API.

export interface HonchoPeerLike {
  message(content: string): unknown;
  representation(options?: { session?: unknown }): Promise<string>;
  chat(query: string, options?: { session?: unknown }): Promise<string | null>;
}

export interface HonchoSessionLike {
  addMessages(messages: unknown[]): Promise<unknown>;
}

export interface HonchoLike {
  peer(id: string): Promise<HonchoPeerLike>;
  session(id: string): Promise<HonchoSessionLike>;
}

// The peer the human (and any non-agent trigger payload) speaks as.
export const USER_PEER_ID = 'user';

export function honchoSessionId(agentId: string): string {
  return `agent-${agentId}`;
}

export function createHonchoBackend(client: HonchoLike): MemoryBackend {
  return {
    async ingest(agentId: string, messages: MemoryMessage[]): Promise<void> {
      if (messages.length === 0) return;
      const [agentPeer, userPeer, session] = await Promise.all([
        client.peer(agentId),
        client.peer(USER_PEER_ID),
        client.session(honchoSessionId(agentId)),
      ]);
      await session.addMessages(
        messages.map((m) => (m.role === 'assistant' ? agentPeer : userPeer).message(m.content)),
      );
    },

    async context(agentId: string): Promise<string> {
      const [agentPeer, session] = await Promise.all([
        client.peer(agentId),
        client.session(honchoSessionId(agentId)),
      ]);
      return await agentPeer.representation({ session });
    },

    async query(agentId: string, question: string): Promise<string> {
      const [agentPeer, session] = await Promise.all([
        client.peer(agentId),
        client.session(honchoSessionId(agentId)),
      ]);
      return (await agentPeer.chat(question, { session })) ?? '';
    },
  };
}

// Production client — lazy import so deployments without HONCHO_API_KEY never
// load the SDK. The cast is safe: HonchoLike is the SDK surface this backend
// calls with `unknown` where the SDK has stricter generics (message inputs,
// session-scoped options), and everything we pass came from the same client
// (peer.message() outputs into session.addMessages(), Session into options).
export async function createHonchoClient(apiKey: string): Promise<HonchoLike> {
  const { Honcho } = await import('@honcho-ai/sdk');
  return new Honcho({ apiKey }) as unknown as HonchoLike;
}

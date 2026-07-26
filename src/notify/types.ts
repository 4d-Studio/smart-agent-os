// The runner/engine talk to Telegram only through this interface. Pass B
// implements it with grammY; Pass A ships Noop (logs) + Recording (tests).

export interface StatusHandle {
  topicId: number | null;
  messageId: number;
}

export interface Notifier {
  // create the agent's forum topic on deploy; returns the topic (thread) id
  createAgentTopic(agentId: string): Promise<number>;
  // post "▶ running <workflow>…" — the handle allows in-place edits
  postRunStatus(topicId: number | null, text: string): Promise<StatusHandle>;
  editRunStatus(handle: StatusHandle, text: string): Promise<void>;
  postReport(topicId: number | null, text: string): Promise<void>;
  pingGeneral(text: string): Promise<void>;
}

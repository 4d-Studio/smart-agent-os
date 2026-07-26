// SPEC §7 — the interface every brain implements.

export interface ChatSession {
  agentId: string;
  systemPrompt: string;
  sessionRef?: string; // set after first exchange; substrate-owned (SPEC §7)
}

export interface ExecuteRequest {
  agentId: string;
  systemPrompt: string;
  instructions: string;
  payload?: unknown;
  cwd: string;
  model?: string;
}

export interface ExecuteResult {
  sessionRef: string;
  transcriptPath: string;
  costUsd: number;
}

// Steered-retry context (SPEC §7): the runner threads the workflow's model,
// resolved cwd, and agentId through so a resume routes/kills exactly like the
// execute it follows, and appends the exchange to the run's transcript.
export interface ResumeOptions {
  agentId: string;
  model?: string;
  cwd?: string;
  transcriptPath?: string;
}

export interface ResumeResult {
  costUsd: number;
  // Substrates may fork to a NEW session id per resume (claude-code does);
  // the runner persists this so the next resume chains off the latest ref.
  sessionRef: string;
}

export interface Substrate {
  // background workflow run (headless)
  execute(req: ExecuteRequest): Promise<ExecuteResult>;
  // steered retry: resume the SAME session with a follow-up message
  resume(sessionRef: string, message: string, opts: ResumeOptions): Promise<ResumeResult>;
  // interactive chat (warm, in-process)
  chat(session: ChatSession, userMessage: string): AsyncIterable<string>;
  openChat(agentId: string, systemPrompt: string, priorSessionRef?: string): ChatSession;
  kill(sessionRef: string): Promise<void>;
  // idle-release a warm chat without poisoning the ref (SPEC §7): the next
  // message may resume via priorSessionRef. kill() is the hard stop instead.
  releaseChat?(sessionRef: string): Promise<void>;
}

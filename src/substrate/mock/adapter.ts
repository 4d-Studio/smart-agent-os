import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type {
  ChatSession,
  ExecuteRequest,
  ExecuteResult,
  ResumeOptions,
  ResumeResult,
  Substrate,
} from '../types.js';
import type { MockBehavior, MockScenario, MockStep } from './scenario.js';

const DEFAULT_COST_USD = 0.01;
const MALFORMED_OUTPUT = '{{{ not json ]] <<garbage';

export class MockKilledError extends Error {
  constructor(sessionRef: string) {
    super(`session ${sessionRef} killed`);
    this.name = 'MockKilledError';
  }
}

export class MockScenarioExhaustedError extends Error {
  constructor(call: string, agentId: string | undefined) {
    super(`mock scenario has no remaining step for call=${call} agentId=${agentId ?? '*'}`);
    this.name = 'MockScenarioExhaustedError';
  }
}

interface CallRecord {
  call: 'execute' | 'resume' | 'chat' | 'openChat' | 'kill' | 'releaseChat';
  agentId?: string;
  sessionRef?: string;
  message?: string;
  instructions?: string; // execute calls — lets tests assert what a grader saw
  systemPrompt?: string; // execute/openChat — lets tests assert assembled context
  resumeOpts?: ResumeOptions; // resume calls — lets tests assert threading (model/cwd)
}

// SPEC §7 mock substrate: a scripted brain. A scenario file tells it what to
// do per call; the QA suite runs the whole OS against it.
export class MockSubstrate implements Substrate {
  readonly calls: CallRecord[] = [];
  lastSessionRef = '';

  private readonly steps: MockStep[];
  private nextRef = 0;
  private readonly killed = new Set<string>();
  // sessionRef → agentId, so resume() can match agentId-scoped steps
  private readonly agentBySession = new Map<string, string>();
  private readonly hanging = new Map<string, Set<() => void>>();

  constructor(
    scenario: MockScenario,
    private readonly dataDir: string,
  ) {
    this.steps = [...scenario.steps];
  }

  async execute(req: ExecuteRequest): Promise<ExecuteResult> {
    const sessionRef = this.newSessionRef();
    this.agentBySession.set(sessionRef, req.agentId);
    this.calls.push({
      call: 'execute',
      agentId: req.agentId,
      sessionRef,
      instructions: req.instructions,
      systemPrompt: req.systemPrompt,
    });
    const behavior = this.takeBehavior('execute', req.agentId, req.instructions);
    const output = await this.applyBehavior(behavior, sessionRef, req.cwd);
    const transcriptPath = this.transcriptPath(sessionRef);
    await mkdir(dirname(transcriptPath), { recursive: true });
    await writeFile(
      transcriptPath,
      behavior.kind === 'malformed'
        ? output
        : `${JSON.stringify({ type: 'output', text: output })}\n`,
    );
    return { sessionRef, transcriptPath, costUsd: costOf(behavior) };
  }

  async resume(sessionRef: string, message: string, opts?: ResumeOptions): Promise<ResumeResult> {
    const agentId = this.agentBySession.get(sessionRef) ?? opts?.agentId;
    if (agentId !== undefined) this.agentBySession.set(sessionRef, agentId);
    this.calls.push({
      call: 'resume',
      ...(agentId !== undefined && { agentId }),
      sessionRef,
      message,
      ...(opts !== undefined && { resumeOpts: opts }),
    });
    if (this.killed.has(sessionRef)) throw new MockKilledError(sessionRef);
    const behavior = this.takeBehavior('resume', agentId, message);
    const output = await this.applyBehavior(behavior, sessionRef, this.dataDir);
    // A real substrate appends the follow-up exchange to the session
    // transcript; mirror that so re-Check/graders see the steered rewrite.
    const transcriptPath = this.transcriptPath(sessionRef);
    await mkdir(dirname(transcriptPath), { recursive: true });
    await appendFile(
      transcriptPath,
      behavior.kind === 'malformed' ? output : `${JSON.stringify({ type: 'output', text: output })}\n`,
    );
    // the mock never forks session ids — the resumed ref stays the latest
    return { costUsd: costOf(behavior), sessionRef };
  }

  async *chat(session: ChatSession, userMessage: string): AsyncIterable<string> {
    // SPEC §7: sessionRef is set on the first exchange, not at openChat.
    session.sessionRef ??= this.newSessionRef();
    const sessionRef = session.sessionRef;
    this.agentBySession.set(sessionRef, session.agentId);
    this.calls.push({ call: 'chat', agentId: session.agentId, sessionRef, message: userMessage });
    if (this.killed.has(sessionRef)) throw new MockKilledError(sessionRef);
    const behavior = this.takeBehavior('chat', session.agentId, userMessage);
    const output = await this.applyBehavior(behavior, sessionRef, this.dataDir);
    // stream word by word like a real brain
    for (const chunk of output.split(/(?<= )/)) yield chunk;
  }

  openChat(agentId: string, systemPrompt: string, priorSessionRef?: string): ChatSession {
    this.calls.push({
      call: 'openChat',
      agentId,
      systemPrompt,
      ...(priorSessionRef !== undefined && { sessionRef: priorSessionRef }),
    });
    if (priorSessionRef !== undefined) {
      this.agentBySession.set(priorSessionRef, agentId);
      return { agentId, systemPrompt, sessionRef: priorSessionRef };
    }
    return { agentId, systemPrompt };
  }

  // Idle release (SPEC §7): bookkeeping only, never scripted — the ref stays
  // resumable (openChat with priorSessionRef), unlike kill().
  async releaseChat(sessionRef: string): Promise<void> {
    this.calls.push({ call: 'releaseChat', sessionRef });
    await Promise.resolve();
  }

  async kill(sessionRef: string): Promise<void> {
    this.calls.push({ call: 'kill', sessionRef });
    this.killed.add(sessionRef);
    for (const abort of this.hanging.get(sessionRef) ?? []) abort();
    this.hanging.delete(sessionRef);
    await Promise.resolve();
  }

  private newSessionRef(): string {
    this.nextRef += 1;
    this.lastSessionRef = `mock-${this.nextRef}`;
    return this.lastSessionRef;
  }

  private transcriptPath(sessionRef: string): string {
    return join(this.dataDir, 'transcripts', `${sessionRef}.jsonl`);
  }

  private takeBehavior(call: MockStep['call'], agentId: string | undefined, text: string): MockBehavior {
    const i = this.steps.findIndex(
      (s) =>
        s.call === call &&
        (s.agentId === undefined || s.agentId === agentId) &&
        (s.instructionsMatch === undefined || text.includes(s.instructionsMatch)),
    );
    if (i === -1) throw new MockScenarioExhaustedError(call, agentId);
    const step = this.steps.splice(i, 1)[0];
    if (!step) throw new MockScenarioExhaustedError(call, agentId);
    return step.behavior;
  }

  // Runs the behavior's side effects and returns the canned output text.
  private async applyBehavior(
    behavior: MockBehavior,
    sessionRef: string,
    cwd: string,
  ): Promise<string> {
    switch (behavior.kind) {
      case 'output':
        return behavior.output;
      case 'artifact': {
        const path = resolve(cwd, behavior.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, behavior.content);
        return behavior.output ?? `wrote ${behavior.path}`;
      }
      case 'crash':
        throw new Error(behavior.message ?? 'mock brain crashed');
      case 'hang': {
        await this.hangUntil(sessionRef, behavior.delayMs);
        return behavior.output ?? '';
      }
      case 'malformed':
        return behavior.output ?? MALFORMED_OUTPUT;
      case 'overspend':
        return behavior.output ?? 'overspent';
    }
  }

  // Resolves after delayMs, or never (until kill) when delayMs is undefined.
  // kill() rejects with MockKilledError.
  private hangUntil(sessionRef: string, delayMs: number | undefined): Promise<void> {
    return new Promise<void>((res, rej) => {
      const aborts = this.hanging.get(sessionRef) ?? new Set<() => void>();
      this.hanging.set(sessionRef, aborts);
      let timer: NodeJS.Timeout | undefined;
      const abort = () => {
        if (timer) clearTimeout(timer);
        rej(new MockKilledError(sessionRef));
      };
      aborts.add(abort);
      if (delayMs !== undefined) {
        timer = setTimeout(() => {
          aborts.delete(abort);
          res();
        }, delayMs);
      }
    });
  }
}

function costOf(behavior: MockBehavior): number {
  if ('costUsd' in behavior && behavior.costUsd !== undefined) return behavior.costUsd;
  return DEFAULT_COST_USD;
}

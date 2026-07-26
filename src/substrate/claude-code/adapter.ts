import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, unlink, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname, join } from 'node:path';
import {
  createSdkMcpServer,
  query as sdkQuery,
  type Options as SdkOptions,
  type Query,
  type SDKUserMessage,
  type SdkMcpToolDefinition,
} from '@anthropic-ai/claude-agent-sdk';
import { agentHome } from '../../engine/soul.js';
import type {
  ChatSession,
  ExecuteRequest,
  ExecuteResult,
  ResumeOptions,
  ResumeResult,
  Substrate,
} from '../types.js';

// SPEC §7 claude-code adapter.
// - execute/resume: headless CLI (`claude -p --output-format stream-json`),
//   API-key auth only, cost + session id parsed from the stream, transcript
//   written to $SMART_OS_DATA/transcripts/<sessionRef>.jsonl with a final
//   {type:'output',text} line (the mock's convention — Check reads it).
// - chat: Agent SDK query() held warm in-process; the sessions module decides
//   when to release (idle) via releaseChat(); kill() is the hard stop.
// - kill switch: live execute processes are tracked per agent so /pause can
//   SIGKILL them even before a sessionRef exists (killAgentProcesses).

export class ClaudeCodeKilledError extends Error {
  constructor(what: string) {
    super(`claude-code ${what} killed`);
    this.name = 'ClaudeCodeKilledError';
  }
}

export type SpawnFn = (
  command: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined> },
) => ChildLike;

// The slice of ChildProcess the adapter uses — tests inject a scripted fake.
export interface ChildLike {
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  stdin: { write(data: string): void; end(): void };
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'close', listener: (code: number | null) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
}

export type QueryFn = (params: {
  prompt: AsyncIterable<SDKUserMessage>;
  options?: SdkOptions;
}) => Query;

export interface ClaudeCodeConfig {
  dataDir: string;
  anthropicApiKey?: string;
  // Non-Claude models (provider-prefixed, e.g. "openrouter/x") route through
  // the LiteLLM sidecar via ANTHROPIC_BASE_URL (SPEC §7).
  litellm?: { baseUrl: string; masterKey: string };
  // The shared MCP config on the volume (SPEC §14) — mounted into every
  // session: --mcp-config on headless runs, mcpServers on SDK chats.
  mcpConfigPath?: string;
  // Extra in-process MCP tools for chat sessions (run_workflow, fleet_status).
  chatToolsFor?: (agentId: string) => SdkMcpToolDefinition[];
  claudeExecutable?: string;
  spawnFn?: SpawnFn;
  queryFn?: QueryFn;
}

// The system prompt (SOUL.md, often kilobytes) goes via --system-prompt-file,
// not argv: argv is size-limited and visible in the process list (BUGS #34).
// The flag is supported by the pinned CLI (2.1.215) — verified against its
// --help (listed under --bare) and an actual run.
export function buildExecuteArgs(req: {
  systemPromptFile: string;
  model?: string;
  mcpConfigPath?: string;
}): string[] {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    // Single-tenant OS: safety lives at the workflow level (SPEC §14), not in
    // per-tool permission prompts a headless run could never answer.
    '--dangerously-skip-permissions',
    '--system-prompt-file',
    req.systemPromptFile,
  ];
  if (req.model !== undefined && req.model !== '') args.push('--model', req.model);
  // SPEC §14: the shared MCP servers, in every session.
  if (req.mcpConfigPath !== undefined) args.push('--mcp-config', req.mcpConfigPath);
  return args;
}

export function buildResumeArgs(
  sessionRef: string,
  model?: string,
  mcpConfigPath?: string,
): string[] {
  const args = [
    '-p',
    '--resume',
    sessionRef,
    '--output-format',
    'stream-json',
    '--verbose',
    '--dangerously-skip-permissions',
  ];
  if (model !== undefined && model !== '') args.push('--model', model);
  if (mcpConfigPath !== undefined) args.push('--mcp-config', mcpConfigPath);
  return args;
}

export function buildPrompt(instructions: string, payload?: unknown): string {
  if (payload === undefined || payload === null) return instructions;
  return `${instructions}\n\n## Trigger payload\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
}

interface StreamOutcome {
  sessionId?: string;
  costUsd: number;
  resultText?: string;
  resultSubtype?: string;
  isError: boolean;
  errors: string[];
}

// Fold a headless stream-json transcript into { session id, cost, final text }.
export function parseStreamLines(lines: string[]): StreamOutcome {
  const out: StreamOutcome = { costUsd: 0, isError: false, errors: [] };
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof entry.session_id === 'string') out.sessionId = entry.session_id;
    if (entry.type === 'result') {
      if (typeof entry.total_cost_usd === 'number') out.costUsd = entry.total_cost_usd;
      if (typeof entry.subtype === 'string') out.resultSubtype = entry.subtype;
      out.isError = entry.is_error === true || entry.subtype !== 'success';
      if (typeof entry.result === 'string') out.resultText = entry.result;
      if (Array.isArray(entry.errors)) {
        out.errors = entry.errors.filter((e): e is string => typeof e === 'string');
      }
    }
  }
  return out;
}

// Streaming-input queue for the warm SDK chat session.
class AsyncQueue<T> implements AsyncIterable<T> {
  private buffer: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(value: T): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value, done: false });
    else this.buffer.push(value);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const buffered = this.buffer.shift();
        if (buffered !== undefined) return Promise.resolve({ value: buffered, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

interface WarmChat {
  input: AsyncQueue<SDKUserMessage>;
  q: Query;
}

interface LiveExecute {
  agentId: string;
  child: ChildLike;
  sessionRef?: string;
  killed: boolean;
}

export class ClaudeCodeSubstrate implements Substrate {
  private readonly spawnFn: SpawnFn;
  private readonly queryFn: QueryFn;
  private readonly executable: string;
  private readonly liveExecutes = new Set<LiveExecute>();
  private readonly warmBySession = new Map<ChatSession, WarmChat>();
  private readonly warmByRef = new Map<string, WarmChat>();
  private readonly killed = new Set<string>();
  // --resume forks to a new CLI session id; steered retries must chain off the
  // latest one. Falls back to the original ref after a restart (map is lost).
  private readonly latestRef = new Map<string, string>();
  private readonly cwdByRef = new Map<string, string>();

  constructor(private readonly config: ClaudeCodeConfig) {
    this.spawnFn = config.spawnFn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts));
    this.queryFn = config.queryFn ?? ((params) => sdkQuery(params));
    this.executable = config.claudeExecutable ?? 'claude';
  }

  private envFor(model?: string): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...process.env };
    // CLI session state (resume targets) must live on the volume, not in the
    // container's ephemeral home — sessions survive container recreation.
    env.CLAUDE_CONFIG_DIR = join(this.config.dataDir, 'claude');
    if (this.config.anthropicApiKey !== undefined) {
      env.ANTHROPIC_API_KEY = this.config.anthropicApiKey;
    } else if (this.config.litellm) {
      // OpenRouter-only install: no Anthropic key, so ALL traffic (default
      // chat + workflows) routes through the LiteLLM sidecar, whose config
      // maps claude-* names to the same models via OpenRouter (BUGS.md #37).
      env.ANTHROPIC_BASE_URL = this.config.litellm.baseUrl;
      env.ANTHROPIC_API_KEY = this.config.litellm.masterKey;
    }
    // Provider-prefixed model ⇒ LiteLLM sidecar (its config routes the prefix).
    if (model !== undefined && model.includes('/') && this.config.litellm) {
      env.ANTHROPIC_BASE_URL = this.config.litellm.baseUrl;
      env.ANTHROPIC_API_KEY = this.config.litellm.masterKey;
    }
    return env;
  }

  private transcriptPath(sessionRef: string): string {
    return join(this.config.dataDir, 'transcripts', `${sessionRef}.jsonl`);
  }

  private runChild(
    args: string[],
    opts: { cwd: string; env: Record<string, string | undefined>; stdin: string; agentId: string },
  ): Promise<{ lines: string[]; outcome: StreamOutcome }> {
    return new Promise((resolve, reject) => {
      const child = this.spawnFn(this.executable, args, { cwd: opts.cwd, env: opts.env });
      const live: LiveExecute = { agentId: opts.agentId, child, killed: false };
      this.liveExecutes.add(live);

      const lines: string[] = [];
      const stderr: string[] = [];
      const rl = createInterface({ input: child.stdout });
      rl.on('line', (line) => {
        lines.push(line);
        // Map the session id to the live process as soon as the CLI announces
        // it, so kill(sessionRef) can terminate a still-running execute.
        if (live.sessionRef === undefined) {
          try {
            const entry = JSON.parse(line) as { session_id?: unknown };
            if (typeof entry.session_id === 'string') live.sessionRef = entry.session_id;
          } catch {
            // not JSON — ignore
          }
        }
      });
      child.stderr.on('data', (chunk) => stderr.push(String(chunk)));
      child.on('error', (err) => {
        this.liveExecutes.delete(live);
        reject(new Error(`failed to spawn ${this.executable}: ${err.message}`));
      });
      child.on('close', (code) => {
        this.liveExecutes.delete(live);
        if (live.killed) {
          reject(new ClaudeCodeKilledError('execute'));
          return;
        }
        const outcome = parseStreamLines(lines);
        if (code !== 0) {
          const tail = stderr.join('').trim().split('\n').slice(-5).join('\n');
          reject(new Error(`claude exited with code ${String(code)}${tail ? `: ${tail}` : ''}`));
          return;
        }
        if (outcome.isError || outcome.resultText === undefined) {
          const why =
            outcome.errors.length > 0
              ? outcome.errors.join('; ')
              : (outcome.resultSubtype ?? 'no result in stream');
          reject(new Error(`claude run failed: ${why}`));
          return;
        }
        resolve({ lines, outcome });
      });

      child.stdin.write(opts.stdin);
      child.stdin.end();
    });
  }

  async execute(req: ExecuteRequest): Promise<ExecuteResult> {
    // Materialize the system prompt for --system-prompt-file; deleted after
    // the child exits (best effort — /data/tmp is cheap either way).
    const promptDir = join(this.config.dataDir, 'tmp');
    await mkdir(promptDir, { recursive: true });
    const systemPromptFile = join(promptDir, `system-prompt-${randomUUID()}.md`);
    await writeFile(systemPromptFile, req.systemPrompt);
    const args = buildExecuteArgs({
      systemPromptFile,
      ...(req.model !== undefined && { model: req.model }),
      ...(this.config.mcpConfigPath !== undefined && {
        mcpConfigPath: this.config.mcpConfigPath,
      }),
    });
    let lines: string[];
    let outcome: StreamOutcome;
    try {
      ({ lines, outcome } = await this.runChild(args, {
        cwd: req.cwd,
        env: this.envFor(req.model),
        stdin: buildPrompt(req.instructions, req.payload),
        agentId: req.agentId,
      }));
    } finally {
      await unlink(systemPromptFile).catch(() => undefined);
    }
    if (outcome.sessionId === undefined) {
      throw new Error('claude stream contained no session id');
    }
    const sessionRef = outcome.sessionId;
    const path = this.transcriptPath(sessionRef);
    await mkdir(dirname(path), { recursive: true });
    const body = [...lines, JSON.stringify({ type: 'output', text: outcome.resultText })].join('\n');
    await writeFile(path, `${body}\n`);
    this.latestRef.set(sessionRef, sessionRef);
    this.cwdByRef.set(sessionRef, req.cwd);
    return { sessionRef, transcriptPath: path, costUsd: outcome.costUsd };
  }

  async resume(sessionRef: string, message: string, opts: ResumeOptions): Promise<ResumeResult> {
    if (this.killed.has(sessionRef)) throw new ClaudeCodeKilledError('session');
    const latest = this.latestRef.get(sessionRef) ?? sessionRef;
    const cwd = opts.cwd ?? this.cwdByRef.get(sessionRef) ?? this.config.dataDir;
    const { lines, outcome } = await this.runChild(
      buildResumeArgs(latest, opts.model, this.config.mcpConfigPath),
      {
        cwd,
        env: this.envFor(opts.model),
        stdin: message,
        // real agentId (not a placeholder) so killAgentProcesses(agentId) can
        // SIGKILL a live steered retry — the kill switch must reach resumes too
        agentId: opts.agentId,
      },
    );
    const newRef = outcome.sessionId ?? latest;
    this.latestRef.set(sessionRef, newRef);
    this.latestRef.set(newRef, newRef); // callers may chain off the forked ref directly
    this.cwdByRef.set(newRef, cwd);
    // Append to the run's ORIGINAL transcript: Check re-reads it, and
    // readFinalOutput takes the LAST {type:'output'} line — the steered rewrite.
    const path = opts.transcriptPath ?? this.transcriptPath(sessionRef);
    await mkdir(dirname(path), { recursive: true });
    const body = [...lines, JSON.stringify({ type: 'output', text: outcome.resultText })].join('\n');
    await appendFile(path, `${body}\n`);
    return { costUsd: outcome.costUsd, sessionRef: newRef };
  }

  openChat(agentId: string, systemPrompt: string, priorSessionRef?: string): ChatSession {
    if (priorSessionRef !== undefined) return { agentId, systemPrompt, sessionRef: priorSessionRef };
    return { agentId, systemPrompt };
  }

  // The shared MCP servers from the volume config (SPEC §14). Read per chat
  // open so user edits apply to the next session; a broken user edit logs and
  // yields {} instead of bricking every chat.
  private sharedMcpServers(): Record<string, unknown> {
    if (this.config.mcpConfigPath === undefined) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.config.mcpConfigPath, 'utf8')) as {
        mcpServers?: Record<string, unknown>;
      };
      return parsed.mcpServers ?? {};
    } catch (err) {
      console.error(
        `[claude-code] could not read shared MCP config ${this.config.mcpConfigPath} — chat opens without shared servers:`,
        err,
      );
      return {};
    }
  }

  private startWarm(session: ChatSession): WarmChat {
    const input = new AsyncQueue<SDKUserMessage>();
    const tools = this.config.chatToolsFor?.(session.agentId) ?? [];
    const cwd = agentHome(this.config.dataDir, session.agentId);
    // A nonexistent cwd makes the SDK's spawn fail with a misleading
    // "binary failed to launch" error (BUGS.md #36) — the kernel has no
    // agent home until something creates it.
    mkdirSync(cwd, { recursive: true });
    // Shared servers (SPEC §14) + the in-process smart-os tool server.
    const mcpServers = {
      ...this.sharedMcpServers(),
      ...(tools.length > 0 && { 'smart-os': createSdkMcpServer({ name: 'smart-os', tools }) }),
    } as NonNullable<SdkOptions['mcpServers']>;
    const options: SdkOptions = {
      cwd,
      systemPrompt: session.systemPrompt,
      env: this.envFor(),
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      // The SDK's bundled native binary can mismatch the container libc
      // (musl/glibc); point it at the installed CLI instead when set.
      ...(process.env.CLAUDE_CODE_EXECUTABLE !== undefined &&
        process.env.CLAUDE_CODE_EXECUTABLE !== '' && {
          pathToClaudeCodeExecutable: process.env.CLAUDE_CODE_EXECUTABLE,
        }),
      ...(session.sessionRef !== undefined && { resume: session.sessionRef }),
      ...(Object.keys(mcpServers).length > 0 && { mcpServers }),
      ...(tools.length > 0 && {
        allowedTools: tools.map((t) => `mcp__smart-os__${t.name}`),
      }),
    };
    const q = this.queryFn({ prompt: input, options });
    const warm: WarmChat = { input, q };
    this.warmBySession.set(session, warm);
    if (session.sessionRef !== undefined) this.warmByRef.set(session.sessionRef, warm);
    return warm;
  }

  async *chat(session: ChatSession, userMessage: string): AsyncIterable<string> {
    if (session.sessionRef !== undefined && this.killed.has(session.sessionRef)) {
      throw new ClaudeCodeKilledError('session');
    }
    const warm = this.warmBySession.get(session) ?? this.startWarm(session);
    warm.input.push({
      type: 'user',
      message: { role: 'user', content: userMessage },
      parent_tool_use_id: null,
      session_id: session.sessionRef ?? '',
    });
    for (;;) {
      const { value, done } = await warm.q.next();
      if (done === true || value === undefined) {
        this.dropWarm(session, warm);
        throw new Error('claude-code chat session ended unexpectedly');
      }
      if ('session_id' in value && typeof value.session_id === 'string') {
        if (session.sessionRef === undefined) {
          session.sessionRef = value.session_id;
          this.warmByRef.set(session.sessionRef, warm);
        }
      }
      if (value.type === 'assistant') {
        for (const block of value.message.content) {
          if (block.type === 'text' && block.text.length > 0) yield block.text;
        }
      } else if (value.type === 'result') {
        return;
      }
    }
  }

  private dropWarm(session: ChatSession | undefined, warm: WarmChat): void {
    if (session) this.warmBySession.delete(session);
    for (const [ref, w] of this.warmByRef) if (w === warm) this.warmByRef.delete(ref);
    for (const [s, w] of this.warmBySession) if (w === warm) this.warmBySession.delete(s);
    warm.input.close();
    warm.q.close();
  }

  // Idle release (SPEC §3.2 session.idle_release_minutes): close the warm
  // process but keep the ref resumable — the next message reopens with
  // priorSessionRef. Called by the sessions module; NOT the kill switch.
  async releaseChat(sessionRef: string): Promise<void> {
    const warm = this.warmByRef.get(sessionRef);
    if (warm) this.dropWarm(undefined, warm);
    await Promise.resolve();
  }

  async kill(sessionRef: string): Promise<void> {
    this.killed.add(sessionRef);
    for (const live of this.liveExecutes) {
      if (live.sessionRef === sessionRef) {
        live.killed = true;
        live.child.kill('SIGKILL');
      }
    }
    const warm = this.warmByRef.get(sessionRef);
    if (warm) this.dropWarm(undefined, warm);
    await Promise.resolve();
  }

  // Kill-switch companion (SPEC §9): a live execute has no sessionRef until
  // the CLI's first stream line, and the runner's registry only learns it when
  // execute() resolves — so /pause also kills by agent, process-level.
  killAgentProcesses(agentId: string): void {
    for (const live of this.liveExecutes) {
      if (live.agentId !== agentId) continue;
      live.killed = true;
      if (live.sessionRef !== undefined) this.killed.add(live.sessionRef);
      live.child.kill('SIGKILL');
    }
  }

  // Shutdown path (SIGTERM in index.ts): SIGKILL every live headless process
  // and close every warm chat so node exits promptly with no orphans.
  killAllProcesses(): void {
    for (const live of this.liveExecutes) {
      live.killed = true;
      live.child.kill('SIGKILL');
    }
    const warms = new Set([...this.warmBySession.values(), ...this.warmByRef.values()]);
    for (const warm of warms) this.dropWarm(undefined, warm);
  }
}

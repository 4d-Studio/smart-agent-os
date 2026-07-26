import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Options as SdkOptions, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { readFinalOutput } from '../src/runner/check.js';
import {
  buildExecuteArgs,
  buildPrompt,
  buildResumeArgs,
  ClaudeCodeKilledError,
  ClaudeCodeSubstrate,
  parseStreamLines,
  type ChildLike,
  type ClaudeCodeConfig,
} from '../src/substrate/claude-code/adapter.js';

// The adapter is exercised against scripted fakes — no real CLI, no API calls
// in CI. The fixture stream mirrors `claude -p --output-format stream-json`.

class FakeChild implements ChildLike {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdinData = '';
  stdinEnded = false;
  killedWith: string | undefined;
  private closeListeners: ((code: number | null) => void)[] = [];

  stdin = {
    write: (data: string): void => {
      this.stdinData += data;
    },
    end: (): void => {
      this.stdinEnded = true;
    },
  };

  kill(signal?: NodeJS.Signals): boolean {
    this.killedWith = signal ?? 'SIGTERM';
    return true;
  }

  on(event: 'close' | 'error', listener: (arg: never) => void): void {
    if (event === 'close') this.closeListeners.push(listener as (code: number | null) => void);
  }

  emitLine(entry: unknown): void {
    this.stdout.write(`${JSON.stringify(entry)}\n`);
  }

  async close(code: number): Promise<void> {
    this.stdout.end();
    // let readline flush buffered lines before the close listener fires
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    for (const listener of this.closeListeners) listener(code);
  }
}

interface SpawnRecord {
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  child: FakeChild;
}

function makeAdapter(dataDir: string, overrides: Partial<ClaudeCodeConfig> = {}) {
  const spawns: SpawnRecord[] = [];
  const adapter = new ClaudeCodeSubstrate({
    dataDir,
    anthropicApiKey: 'sk-test',
    spawnFn: (_cmd, args, opts) => {
      const child = new FakeChild();
      spawns.push({ args, cwd: opts.cwd, env: opts.env, child });
      return child;
    },
    ...overrides,
  });
  return { adapter, spawns };
}

// execute() writes the --system-prompt-file before spawning (BUGS #34), so
// the spawn is a few async hops away. setImmediate ticks alone are flaky
// under full-suite parallelism (real fs I/O sits between the hops) — poll on
// wall clock instead.
async function waitForSpawn(spawns: SpawnRecord[], count = 1): Promise<void> {
  const deadline = Date.now() + 5000;
  while (spawns.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (spawns.length < count) throw new Error(`spawn ${String(count)} never happened`);
}

const INIT = (sessionId: string) => ({ type: 'system', subtype: 'init', session_id: sessionId });
const RESULT = (sessionId: string, text: string, cost = 0.42) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: cost,
  result: text,
  session_id: sessionId,
});

describe('claude-code adapter — headless execute/resume (SPEC §7)', () => {
  let dataDir: string;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'cc-adapter-'));
  });
  afterAll(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('builds headless args: print mode, stream-json, system prompt via file, model flag', () => {
    const args = buildExecuteArgs({ systemPromptFile: '/data/tmp/soul.md', model: 'claude-opus-4-8' });
    expect(args).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--dangerously-skip-permissions',
      '--system-prompt-file',
      '/data/tmp/soul.md',
      '--model',
      'claude-opus-4-8',
    ]);
    expect(buildExecuteArgs({ systemPromptFile: '/data/tmp/soul.md' })).not.toContain('--model');
    expect(buildResumeArgs('sess-9')).toContain('--resume');
    expect(buildResumeArgs('sess-9')).toContain('sess-9');
  });

  // SPEC §14 — the shared MCP config is mounted into every headless session.
  it('passes the shared MCP config to execute and resume args', () => {
    const withMcp = buildExecuteArgs({
      systemPromptFile: '/data/tmp/soul.md',
      mcpConfigPath: '/data/mcp.json',
    });
    expect(withMcp.slice(-2)).toEqual(['--mcp-config', '/data/mcp.json']);
    expect(buildExecuteArgs({ systemPromptFile: '/data/tmp/soul.md' })).not.toContain(
      '--mcp-config',
    );
    expect(buildResumeArgs('sess-9', undefined, '/data/mcp.json').slice(-2)).toEqual([
      '--mcp-config',
      '/data/mcp.json',
    ]);
  });

  it('embeds the trigger payload into the prompt', () => {
    expect(buildPrompt('do the job')).toBe('do the job');
    const withPayload = buildPrompt('do the job', { type: 'chat', payload: 'now please' });
    expect(withPayload).toContain('do the job');
    expect(withPayload).toContain('Trigger payload');
    expect(withPayload).toContain('"now please"');
  });

  it('parses session id + cost + final text from a fixture stream', () => {
    const outcome = parseStreamLines([
      JSON.stringify(INIT('abc')),
      JSON.stringify({ type: 'assistant', message: { content: [] }, session_id: 'abc' }),
      'not json at all',
      JSON.stringify(RESULT('abc', 'the tweet', 0.1234)),
    ]);
    expect(outcome).toMatchObject({
      sessionId: 'abc',
      costUsd: 0.1234,
      resultText: 'the tweet',
      isError: false,
    });
  });

  it('execute: returns sessionRef/cost, writes transcript readable by Check', async () => {
    const { adapter, spawns } = makeAdapter(dataDir);
    const promise = adapter.execute({
      agentId: 'x-poster',
      systemPrompt: 'SOUL',
      instructions: 'write the tweet',
      payload: { type: 'cron' },
      cwd: dataDir,
    });
    await waitForSpawn(spawns);
    const spawn = spawns[0]!;
    // BUGS #34: the system prompt travels via --system-prompt-file, not argv —
    // the file must hold the SOUL while the child runs (deleted after close)
    const fileFlag = spawn.args.indexOf('--system-prompt-file');
    expect(fileFlag).toBeGreaterThanOrEqual(0);
    const promptFile = spawn.args[fileFlag + 1]!;
    await expect(readFile(promptFile, 'utf8')).resolves.toBe('SOUL');
    expect(spawn.args).not.toContain('SOUL');
    spawn.child.emitLine(INIT('sess-1'));
    spawn.child.emitLine(RESULT('sess-1', 'final tweet text'));
    await spawn.child.close(0);

    const result = await promise;
    expect(result.sessionRef).toBe('sess-1');
    // the temp prompt file is cleaned up once the child exits
    await expect(readFile(promptFile, 'utf8')).rejects.toThrow();
    expect(result.costUsd).toBe(0.42);
    expect(result.transcriptPath).toBe(join(dataDir, 'transcripts', 'sess-1.jsonl'));
    // stdin carried the prompt; env carried the key
    expect(spawn.child.stdinData).toContain('write the tweet');
    expect(spawn.child.stdinEnded).toBe(true);
    expect(spawn.env.ANTHROPIC_API_KEY).toBe('sk-test');
    // Check's convention: last {type:'output'} line is the final output
    await expect(readFinalOutput(result.transcriptPath)).resolves.toBe('final tweet text');
  });

  it('execute: non-zero exit rejects with stderr tail', async () => {
    const { adapter, spawns } = makeAdapter(dataDir);
    const promise = adapter.execute({
      agentId: 'x-poster',
      systemPrompt: 'S',
      instructions: 'i',
      cwd: dataDir,
    });
    await waitForSpawn(spawns);
    spawns[0]!.child.stderr.write('boom: invalid api key');
    await spawns[0]!.child.close(1);
    await expect(promise).rejects.toThrow(/code 1.*invalid api key/s);
  });

  it('routes provider-prefixed models through the LiteLLM sidecar env', async () => {
    const { adapter, spawns } = makeAdapter(dataDir, {
      litellm: { baseUrl: 'http://litellm:4000', masterKey: 'sk-master' },
    });
    const promise = adapter.execute({
      agentId: 'x-poster',
      systemPrompt: 'S',
      instructions: 'i',
      cwd: dataDir,
      model: 'openrouter/deepseek-v3',
    });
    await waitForSpawn(spawns);
    const spawn = spawns[0]!;
    expect(spawn.env.ANTHROPIC_BASE_URL).toBe('http://litellm:4000');
    expect(spawn.env.ANTHROPIC_API_KEY).toBe('sk-master');
    expect(spawn.args).toContain('openrouter/deepseek-v3');
    spawn.child.emitLine(INIT('s'));
    spawn.child.emitLine(RESULT('s', 'ok'));
    await spawn.child.close(0);
    await promise;
  });

  it('killAgentProcesses terminates a live execute BEFORE any sessionRef exists', async () => {
    const { adapter, spawns } = makeAdapter(dataDir);
    const promise = adapter.execute({
      agentId: 'x-poster',
      systemPrompt: 'S',
      instructions: 'i',
      cwd: dataDir,
    });
    await waitForSpawn(spawns);
    adapter.killAgentProcesses('x-poster');
    expect(spawns[0]!.child.killedWith).toBe('SIGKILL');
    await spawns[0]!.child.close(137);
    await expect(promise).rejects.toBeInstanceOf(ClaudeCodeKilledError);
  });

  it('kill(sessionRef) terminates a live execute once the stream announced its id', async () => {
    const { adapter, spawns } = makeAdapter(dataDir);
    const promise = adapter.execute({
      agentId: 'x-poster',
      systemPrompt: 'S',
      instructions: 'i',
      cwd: dataDir,
    });
    await waitForSpawn(spawns);
    spawns[0]!.child.emitLine(INIT('sess-live'));
    await new Promise((resolve) => setImmediate(resolve));
    await adapter.kill('sess-live');
    expect(spawns[0]!.child.killedWith).toBe('SIGKILL');
    await spawns[0]!.child.close(137);
    await expect(promise).rejects.toBeInstanceOf(ClaudeCodeKilledError);
  });

  it('resume: chains off the latest CLI session id and appends to the ORIGINAL transcript', async () => {
    const { adapter, spawns } = makeAdapter(dataDir);
    const execPromise = adapter.execute({
      agentId: 'x-poster',
      systemPrompt: 'S',
      instructions: 'i',
      cwd: dataDir,
    });
    await waitForSpawn(spawns);
    spawns[0]!.child.emitLine(INIT('orig'));
    spawns[0]!.child.emitLine(RESULT('orig', 'first draft'));
    await spawns[0]!.child.close(0);
    const exec = await execPromise;

    const resume1 = adapter.resume('orig', 'fix the hook', { agentId: 'x-poster' });
    await waitForSpawn(spawns, 2);
    expect(spawns[1]!.args).toEqual(expect.arrayContaining(['--resume', 'orig']));
    expect(spawns[1]!.child.stdinData).toBe('fix the hook');
    spawns[1]!.child.emitLine(INIT('forked-1'));
    spawns[1]!.child.emitLine(RESULT('forked-1', 'second draft', 0.05));
    await spawns[1]!.child.close(0);
    // the FORKED ref comes back so the caller can persist the chain
    await expect(resume1).resolves.toEqual({ costUsd: 0.05, sessionRef: 'forked-1' });
    // Check re-reads the ORIGINAL transcript; the steered rewrite is last
    await expect(readFinalOutput(exec.transcriptPath)).resolves.toBe('second draft');

    // a second steered retry must resume the FORKED id, not the original
    const resume2 = adapter.resume('orig', 'again', { agentId: 'x-poster' });
    await waitForSpawn(spawns, 3);
    expect(spawns[2]!.args).toEqual(expect.arrayContaining(['--resume', 'forked-1']));
    spawns[2]!.child.emitLine(INIT('forked-2'));
    spawns[2]!.child.emitLine(RESULT('forked-2', 'third draft', 0.06));
    await spawns[2]!.child.close(0);
    await expect(resume2).resolves.toEqual({ costUsd: 0.06, sessionRef: 'forked-2' });
  });

  // regression: BUGS.md #17 — resume() registered its live process under the
  // placeholder agentId 'resume', so killAgentProcesses(agentId) never matched.
  it('killAgentProcesses reaches a live RESUME (kill switch covers steered retries)', async () => {
    const { adapter, spawns } = makeAdapter(dataDir);
    const execPromise = adapter.execute({
      agentId: 'x-poster',
      systemPrompt: 'S',
      instructions: 'i',
      cwd: dataDir,
    });
    await waitForSpawn(spawns);
    spawns[0]!.child.emitLine(INIT('orig'));
    spawns[0]!.child.emitLine(RESULT('orig', 'draft'));
    await spawns[0]!.child.close(0);
    await execPromise;

    const resumePromise = adapter.resume('orig', 'fix it', { agentId: 'x-poster' });
    await waitForSpawn(spawns, 2);
    adapter.killAgentProcesses('x-poster');
    expect(spawns[1]!.child.killedWith).toBe('SIGKILL');
    await spawns[1]!.child.close(137);
    await expect(resumePromise).rejects.toBeInstanceOf(ClaudeCodeKilledError);
  });

  // regression: BUGS.md #22 — resumes dropped the workflow model/cwd and the
  // LiteLLM routing the original execute had.
  it('resume threads model (flag + LiteLLM env), cwd, and the run transcript', async () => {
    const { adapter, spawns } = makeAdapter(dataDir, {
      litellm: { baseUrl: 'http://litellm:4000', masterKey: 'sk-master' },
    });
    const cwd = join(dataDir, 'resume-cwd');
    await mkdir(cwd, { recursive: true });
    const transcriptPath = join(dataDir, 'transcripts', 'route-orig.jsonl');
    const resumePromise = adapter.resume('route-orig', 'fix it', {
      agentId: 'x-poster',
      model: 'openrouter/deepseek-v3',
      cwd,
      transcriptPath,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const spawn = spawns[0]!;
    expect(spawn.args).toEqual(expect.arrayContaining(['--model', 'openrouter/deepseek-v3']));
    expect(spawn.cwd).toBe(cwd);
    expect(spawn.env.ANTHROPIC_BASE_URL).toBe('http://litellm:4000');
    expect(spawn.env.ANTHROPIC_API_KEY).toBe('sk-master');
    // CLI session state must live on the volume so sessions survive recreation
    expect(spawn.env.CLAUDE_CONFIG_DIR).toBe(join(dataDir, 'claude'));
    spawn.child.emitLine(INIT('route-forked'));
    spawn.child.emitLine(RESULT('route-forked', 'rewritten', 0.07));
    await spawn.child.close(0);
    await expect(resumePromise).resolves.toEqual({ costUsd: 0.07, sessionRef: 'route-forked' });
    await expect(readFinalOutput(transcriptPath)).resolves.toBe('rewritten');
  });
});

// ---------------------------------------------------------------------------
// chat via the Agent SDK query() — scripted fake query, warm session reuse.

interface FakeQueryRecord {
  options: (SdkOptions | undefined)[];
  closed: number;
}

function fakeQueryFn(record: FakeQueryRecord, sessionId = 'chat-sess-1') {
  return (params: { prompt: AsyncIterable<SDKUserMessage>; options?: SdkOptions }): Query => {
    record.options.push(params.options);
    const inputIter = params.prompt[Symbol.asyncIterator]();
    let queue: unknown[] = [];
    let closed = false;
    const q = {
      next: async (): Promise<IteratorResult<unknown>> => {
        if (closed) return { value: undefined, done: true };
        if (queue.length === 0) {
          const res = (await inputIter.next()) as IteratorResult<SDKUserMessage, undefined>;
          if (res.done === true) return { value: undefined, done: true };
          const value = res.value;
          const text =
            typeof value.message.content === 'string' ? value.message.content : '(blocks)';
          queue = [
            { type: 'system', subtype: 'init', session_id: sessionId },
            {
              type: 'assistant',
              message: { content: [{ type: 'text', text: `echo: ${text}` }] },
              session_id: sessionId,
            },
            { type: 'result', subtype: 'success', total_cost_usd: 0.01, session_id: sessionId },
          ];
        }
        return { value: queue.shift(), done: false };
      },
      close: (): void => {
        closed = true;
        record.closed += 1;
      },
    };
    return q as unknown as Query;
  };
}

async function collect(iter: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const chunk of iter) out += chunk;
  return out;
}

describe('claude-code adapter — warm SDK chat (SPEC §7/§8)', () => {
  let dataDir: string;
  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'cc-chat-'));
  });
  afterAll(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('streams assistant text, assigns sessionRef on first exchange, stays warm', async () => {
    const record: FakeQueryRecord = { options: [], closed: 0 };
    const adapter = new ClaudeCodeSubstrate({ dataDir, queryFn: fakeQueryFn(record) });
    const session = adapter.openChat('x-poster', 'SOUL PROMPT');
    expect(session.sessionRef).toBeUndefined();

    const reply1 = await collect(adapter.chat(session, 'hello'));
    expect(reply1).toBe('echo: hello');
    expect(session.sessionRef).toBe('chat-sess-1');
    expect(record.options[0]?.systemPrompt).toBe('SOUL PROMPT');

    const reply2 = await collect(adapter.chat(session, 'again'));
    expect(reply2).toBe('echo: again');
    // warm: ONE query process for both exchanges
    expect(record.options).toHaveLength(1);
  });

  it('reopening with a prior ref resumes; releaseChat closes the warm process', async () => {
    const record: FakeQueryRecord = { options: [], closed: 0 };
    const adapter = new ClaudeCodeSubstrate({ dataDir, queryFn: fakeQueryFn(record, 'sess-B') });
    const first = adapter.openChat('x-poster', 'SOUL');
    await collect(adapter.chat(first, 'hi'));
    expect(first.sessionRef).toBe('sess-B');

    await adapter.releaseChat('sess-B');
    expect(record.closed).toBe(1);

    const resumed = adapter.openChat('x-poster', 'SOUL', 'sess-B');
    await collect(adapter.chat(resumed, 'back'));
    expect(record.options).toHaveLength(2);
    expect(record.options[1]?.resume).toBe('sess-B');
  });

  it('wires chat tools as an in-process MCP server with allowedTools', async () => {
    const record: FakeQueryRecord = { options: [], closed: 0 };
    const adapter = new ClaudeCodeSubstrate({
      dataDir,
      queryFn: fakeQueryFn(record),
      chatToolsFor: () => [
        {
          name: 'run_workflow',
          description: 'run it',
          inputSchema: {},
          handler: () => Promise.resolve({ content: [] }),
        },
      ],
    });
    const session = adapter.openChat('x-poster', 'SOUL');
    await collect(adapter.chat(session, 'go'));
    const options = record.options[0];
    expect(options?.allowedTools).toEqual(['mcp__smart-os__run_workflow']);
    expect(options?.mcpServers).toHaveProperty('smart-os');
  });

  // SPEC §14 — the shared MCP config (volume mcp.json) is merged into every
  // SDK chat alongside the in-process smart-os server; a broken config file
  // logs and opens the chat without shared servers instead of bricking it.
  it('merges the shared mcp.json servers into SDK chat options', async () => {
    const mcpPath = join(dataDir, 'mcp.json');
    await writeFile(
      mcpPath,
      JSON.stringify({ mcpServers: { filesystem: { command: 'npx', args: ['fs-server'] } } }),
    );
    const record: FakeQueryRecord = { options: [], closed: 0 };
    const adapter = new ClaudeCodeSubstrate({
      dataDir,
      mcpConfigPath: mcpPath,
      queryFn: fakeQueryFn(record),
      chatToolsFor: () => [
        {
          name: 'run_workflow',
          description: 'run it',
          inputSchema: {},
          handler: () => Promise.resolve({ content: [] }),
        },
      ],
    });
    await collect(adapter.chat(adapter.openChat('x-poster', 'SOUL'), 'go'));
    const options = record.options[0];
    expect(options?.mcpServers).toHaveProperty('filesystem');
    expect(options?.mcpServers).toHaveProperty('smart-os');
    expect(options?.allowedTools).toEqual(['mcp__smart-os__run_workflow']);
  });

  it('a broken shared mcp.json opens the chat without shared servers (no brick)', async () => {
    const mcpPath = join(dataDir, 'broken-mcp.json');
    await writeFile(mcpPath, '{{{ not json');
    const record: FakeQueryRecord = { options: [], closed: 0 };
    const adapter = new ClaudeCodeSubstrate({
      dataDir,
      mcpConfigPath: mcpPath,
      queryFn: fakeQueryFn(record),
    });
    const reply = await collect(adapter.chat(adapter.openChat('x-poster', 'SOUL'), 'hi'));
    expect(reply).toBe('echo: hi');
    expect(record.options[0]?.mcpServers).toBeUndefined();
  });

  it('kill(sessionRef) closes the warm chat and refuses further messages', async () => {
    const record: FakeQueryRecord = { options: [], closed: 0 };
    const adapter = new ClaudeCodeSubstrate({ dataDir, queryFn: fakeQueryFn(record, 'sess-K') });
    const session = adapter.openChat('x-poster', 'SOUL');
    await collect(adapter.chat(session, 'hi'));
    await adapter.kill('sess-K');
    expect(record.closed).toBe(1);
    await expect(collect(adapter.chat(session, 'again'))).rejects.toBeInstanceOf(
      ClaudeCodeKilledError,
    );
  });
});

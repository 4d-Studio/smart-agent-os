import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MockKilledError,
  MockScenarioExhaustedError,
  MockSubstrate,
} from '../src/substrate/mock/adapter.js';
import { loadScenario, scenarioSchema, type MockScenario } from '../src/substrate/mock/scenario.js';
import { createSubstrateProvider, MOCK_SCENARIO_FILE } from '../src/substrate/registry.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mock-substrate-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function make(steps: MockScenario['steps']): MockSubstrate {
  return new MockSubstrate({ name: 'test', steps }, dir);
}

const req = (agentId = 'a1') => ({
  agentId,
  systemPrompt: 'soul',
  instructions: 'do the job',
  cwd: dir,
});

describe('canned output', () => {
  it('returns sessionRef, transcript with the canned output, and default cost', async () => {
    const mock = make([{ call: 'execute', behavior: { kind: 'output', output: 'hello world' } }]);
    const res = await mock.execute(req());
    expect(res.sessionRef).toBe('mock-1');
    expect(res.costUsd).toBe(0.01);
    const transcript = await readFile(res.transcriptPath, 'utf8');
    expect(JSON.parse(transcript.trim())).toEqual({ type: 'output', text: 'hello world' });
  });

  it('matches steps by agentId when specified', async () => {
    const mock = make([
      { call: 'execute', agentId: 'b', behavior: { kind: 'output', output: 'for b' } },
      { call: 'execute', agentId: 'a', behavior: { kind: 'output', output: 'for a' } },
    ]);
    const res = await mock.execute(req('a'));
    const transcript = await readFile(res.transcriptPath, 'utf8');
    expect(transcript).toContain('for a');
  });
});

describe('artifact', () => {
  it('writes the canned artifact file under cwd', async () => {
    const mock = make([
      {
        call: 'execute',
        behavior: { kind: 'artifact', path: 'out/tweet.md', content: 'the tweet' },
      },
    ]);
    await mock.execute(req());
    expect(await readFile(join(dir, 'out/tweet.md'), 'utf8')).toBe('the tweet');
  });
});

describe('crash', () => {
  it('rejects with the scripted error', async () => {
    const mock = make([{ call: 'execute', behavior: { kind: 'crash', message: 'api down' } }]);
    await expect(mock.execute(req())).rejects.toThrow('api down');
  });
});

describe('hang', () => {
  it('resolves after the configured delay', async () => {
    const mock = make([
      { call: 'execute', behavior: { kind: 'hang', delayMs: 50, output: 'slow but done' } },
    ]);
    const start = Date.now();
    const res = await mock.execute(req());
    expect(Date.now() - start).toBeGreaterThanOrEqual(45);
    expect(res.costUsd).toBe(0.01);
  });

  it('hangs forever without delayMs and is interruptible by kill()', async () => {
    const mock = make([{ call: 'execute', behavior: { kind: 'hang' } }]);
    const pending = mock.execute(req());
    let settled = false;
    void pending.catch(() => undefined).finally(() => (settled = true));
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    await mock.kill(mock.lastSessionRef);
    await expect(pending).rejects.toBeInstanceOf(MockKilledError);
  });
});

describe('malformed output', () => {
  it('writes a non-JSON transcript', async () => {
    const mock = make([{ call: 'execute', behavior: { kind: 'malformed' } }]);
    const res = await mock.execute(req());
    const transcript = await readFile(res.transcriptPath, 'utf8');
    expect(() => JSON.parse(transcript.trim()) as unknown).toThrow();
  });
});

describe('overspend', () => {
  it('reports the inflated costUsd', async () => {
    const mock = make([{ call: 'execute', behavior: { kind: 'overspend', costUsd: 42.5 } }]);
    const res = await mock.execute(req());
    expect(res.costUsd).toBe(42.5);
  });
});

describe('resume', () => {
  it('applies the next resume behavior and returns its cost', async () => {
    const mock = make([
      { call: 'execute', behavior: { kind: 'output', output: 'v1' } },
      { call: 'resume', behavior: { kind: 'output', output: 'v2', costUsd: 0.2 } },
    ]);
    const { sessionRef } = await mock.execute(req());
    const res = await mock.resume(sessionRef, 'fix the hook');
    expect(res.costUsd).toBe(0.2);
  });

  // regression: BUGS.md "resume() never matches agentId-scoped steps"
  it('matches agentId-scoped resume steps via the session that executed', async () => {
    const mock = make([
      { call: 'execute', agentId: 'a', behavior: { kind: 'output', output: 'v1' } },
      { call: 'resume', agentId: 'b', behavior: { kind: 'output', output: 'for b', costUsd: 9 } },
      { call: 'resume', agentId: 'a', behavior: { kind: 'output', output: 'for a', costUsd: 0.2 } },
    ]);
    const { sessionRef } = await mock.execute(req('a'));
    const res = await mock.resume(sessionRef, 'fix the hook');
    expect(res.costUsd).toBe(0.2); // must take the 'a' step, not b's or none
  });

  it('refuses to resume a killed session', async () => {
    const mock = make([{ call: 'execute', behavior: { kind: 'output', output: 'v1' } }]);
    const { sessionRef } = await mock.execute(req());
    await mock.kill(sessionRef);
    await expect(mock.resume(sessionRef, 'hello?')).rejects.toBeInstanceOf(MockKilledError);
  });
});

describe('chat', () => {
  it('streams the canned output in chunks', async () => {
    const mock = make([{ call: 'chat', behavior: { kind: 'output', output: 'hi there friend' } }]);
    const session = mock.openChat('a1', 'soul');
    const chunks: string[] = [];
    for await (const c of mock.chat(session, 'hello')) chunks.push(c);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe('hi there friend');
  });

  it('openChat reuses a prior session ref', () => {
    const mock = make([]);
    const session = mock.openChat('a1', 'soul', 'mock-99');
    expect(session.sessionRef).toBe('mock-99');
  });

  // regression: BUGS.md "openChat mints sessionRef eagerly (SPEC §7)"
  it('openChat leaves sessionRef unset; the first chat exchange assigns it', async () => {
    const mock = make([{ call: 'chat', behavior: { kind: 'output', output: 'hi' } }]);
    const session = mock.openChat('a1', 'soul');
    expect(session.sessionRef).toBeUndefined();
    for await (const c of mock.chat(session, 'hello')) void c;
    expect(session.sessionRef).toBe('mock-1');
  });

  // regression: BUGS.md "chat() ignores killed sessions"
  it('refuses to chat on a killed session', async () => {
    const mock = make([{ call: 'chat', behavior: { kind: 'output', output: 'hi' } }]);
    const session = mock.openChat('a1', 'soul', 'mock-9');
    await mock.kill('mock-9');
    const drain = async () => {
      for await (const c of mock.chat(session, 'hello?')) void c;
    };
    await expect(drain()).rejects.toBeInstanceOf(MockKilledError);
  });
});

describe('scenario system', () => {
  it('throws when the scenario has no step for a call', async () => {
    const mock = make([]);
    await expect(mock.execute(req())).rejects.toBeInstanceOf(MockScenarioExhaustedError);
  });

  it('loads and validates a scenario file', async () => {
    const scenario = await loadScenario(
      new URL('./fixtures/happy-path.scenario.json', import.meta.url).pathname,
    );
    const mock = new MockSubstrate(scenario, dir);
    const res = await mock.execute(req('x-poster'));
    expect(res.costUsd).toBe(0.05);
    expect(await readFile(join(dir, 'out/tweet.md'), 'utf8')).toBe(
      'Ship day. 4D Studio is live.',
    );
    const chunks: string[] = [];
    for await (const c of mock.chat(mock.openChat('x-poster', 'soul'), 'what happened?'))
      chunks.push(c);
    expect(chunks.join('')).toBe('Posted the daily tweet at 9am.');
  });

  // regression: BUGS.md "scenario schemas silently strip typo'd keys"
  it('rejects scenario steps with unknown keys instead of stripping them', () => {
    const typoStep = {
      name: 'typo',
      steps: [
        { call: 'execute', agentID: 'a', behavior: { kind: 'output', output: 'x' } }, // agentID ≠ agentId
      ],
    };
    expect(() => scenarioSchema.parse(typoStep)).toThrow();
    const typoBehavior = {
      name: 'typo',
      steps: [{ call: 'execute', behavior: { kind: 'output', output: 'x', costUSD: 1 } }],
    };
    expect(() => scenarioSchema.parse(typoBehavior)).toThrow();
  });

  it('records every call for assertions', async () => {
    const mock = make([{ call: 'execute', behavior: { kind: 'output', output: 'ok' } }]);
    await mock.execute(req());
    await mock.kill('mock-1');
    expect(mock.calls.map((c) => c.call)).toEqual(['execute', 'kill']);
  });
});

// regression: BUGS.md #33 — the CI smoke never executed a workflow. The
// production provider now lazily loads $SMART_OS_DATA/mock-scenario.json on
// the mock's FIRST use (written by `npm run smoke:run` after boot), so a real
// container can run a scripted end-to-end pipeline pass.
describe('substrate provider scenario file', () => {
  it('loads mock-scenario.json lazily on first mock use', async () => {
    const provider = createSubstrateProvider(dir);
    // file written AFTER provider creation — exactly the smoke's timing
    await writeFile(
      join(dir, MOCK_SCENARIO_FILE),
      JSON.stringify({
        name: 'ci-smoke',
        steps: [{ call: 'execute', behavior: { kind: 'output', output: 'smoke ok' } }],
      }),
    );
    const mock = provider('mock');
    const res = await (mock as MockSubstrate).execute(req());
    await expect(readFile(res.transcriptPath, 'utf8')).resolves.toContain('smoke ok');
    // the instance is cached: same substrate (and same consumed steps) next time
    expect(provider('mock')).toBe(mock);
  });

  it('without a scenario file the mock still fails loudly', async () => {
    const provider = createSubstrateProvider(dir);
    await expect((provider('mock') as MockSubstrate).execute(req())).rejects.toBeInstanceOf(
      MockScenarioExhaustedError,
    );
  });

  // BUGS #66 -- each smoke:run rewrites the scenario file; the provider must
  // pick up the fresh steps instead of serving the exhausted first load.
  it('reloads the scenario when the file changes (smoke re-runnable)', async () => {
    const provider = createSubstrateProvider(dir);
    const file = join(dir, MOCK_SCENARIO_FILE);
    await writeFile(
      file,
      JSON.stringify({
        name: 'run-1',
        steps: [{ call: 'execute', behavior: { kind: 'output', output: 'first run' } }],
      }),
    );
    const first = provider('mock') as MockSubstrate;
    await first.execute(req());
    await expect(first.execute(req())).rejects.toBeInstanceOf(MockScenarioExhaustedError);

    await writeFile(
      file,
      JSON.stringify({
        name: 'run-2',
        steps: [{ call: 'execute', behavior: { kind: 'output', output: 'second run' } }],
      }),
    );
    await utimes(file, new Date(), new Date(Date.now() + 5_000)); // force a distinct mtime
    const second = provider('mock') as MockSubstrate;
    expect(second).not.toBe(first);
    const res = await second.execute(req());
    await expect(readFile(res.transcriptPath, 'utf8')).resolves.toContain('second run');
  });
});

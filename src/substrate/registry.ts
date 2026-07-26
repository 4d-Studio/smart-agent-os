import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeCodeSubstrate } from './claude-code/adapter.js';
import { MockSubstrate } from './mock/adapter.js';
import { scenarioSchema, type MockScenario } from './mock/scenario.js';
import type { Substrate } from './types.js';

export type SubstrateName = 'mock' | 'claude-code';

// The production mock's scenario, when one exists: the CI smoke drives a real
// end-to-end run through the deployed container by writing this file and
// enqueueing a mock-substrate workflow (BUGS #33).
export const MOCK_SCENARIO_FILE = 'mock-scenario.json';

function loadMockScenario(dataDir: string): MockScenario {
  let raw: string;
  try {
    raw = readFileSync(join(dataDir, MOCK_SCENARIO_FILE), 'utf8');
  } catch {
    // No scenario file: any mock call fails loudly (MockScenarioExhaustedError).
    return { name: 'empty', steps: [] };
  }
  return scenarioSchema.parse(JSON.parse(raw)); // a broken file must fail loudly
}

function scenarioMtimeMs(dataDir: string): number | undefined {
  try {
    return statSync(join(dataDir, MOCK_SCENARIO_FILE)).mtimeMs;
  } catch {
    return undefined;
  }
}

// harness.substrate → adapter. The mock is constructed LAZILY on first use so
// a scenario file written after boot (the CI smoke does this) is picked up,
// and RELOADED whenever the file changes (BUGS #66: each smoke:run rewrites
// the scenario, so a second run must get fresh steps instead of the exhausted
// first load); tests inject their own provider with a scripted MockSubstrate.
// The claude-code adapter is built by the caller (boot wiring) so it carries
// API keys + chat tools; a bare one is constructed here only as a fallback
// for callers that don't need chat.
export function createSubstrateProvider(
  dataDir: string,
  claudeCode?: ClaudeCodeSubstrate,
): (name: SubstrateName) => Substrate {
  const cc = claudeCode ?? new ClaudeCodeSubstrate({ dataDir });
  let mock: MockSubstrate | undefined;
  let loadedMtimeMs: number | undefined;
  return (name) => {
    if (name !== 'mock') return cc;
    const mtimeMs = scenarioMtimeMs(dataDir);
    if (!mock || (mtimeMs !== undefined && mtimeMs !== loadedMtimeMs)) {
      mock = new MockSubstrate(loadMockScenario(dataDir), dataDir);
      loadedMtimeMs = mtimeMs;
    }
    return mock;
  };
}

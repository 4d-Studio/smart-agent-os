import { readFile } from 'node:fs/promises';
import { z } from 'zod';

// A scenario file scripts the mock brain: for each execute/resume/chat call
// (matched in order, optionally filtered by agentId), it says what to do.
// All schemas are strict: a typo'd key (e.g. `agentID`) must fail loudly,
// not silently turn a targeted step into a wildcard.

const behaviorSchema = z.discriminatedUnion('kind', [
  // return canned output (written to the transcript for execute calls)
  z.strictObject({
    kind: z.literal('output'),
    output: z.string(),
    costUsd: z.number().optional(),
  }),
  // write a canned artifact file (path relative to the call's cwd), then succeed
  z.strictObject({
    kind: z.literal('artifact'),
    path: z.string(),
    content: z.string(),
    output: z.string().optional(),
    costUsd: z.number().optional(),
  }),
  // throw (simulated adapter/brain crash)
  z.strictObject({
    kind: z.literal('crash'),
    message: z.string().optional(),
  }),
  // hang for delayMs then succeed; hang forever if delayMs is omitted.
  // A hang is interruptible by kill().
  z.strictObject({
    kind: z.literal('hang'),
    delayMs: z.number().optional(),
    output: z.string().optional(),
    costUsd: z.number().optional(),
  }),
  // succeed but emit garbage where structured output was expected
  z.strictObject({
    kind: z.literal('malformed'),
    output: z.string().optional(),
    costUsd: z.number().optional(),
  }),
  // succeed but report an inflated cost (tripwire testing)
  z.strictObject({
    kind: z.literal('overspend'),
    costUsd: z.number(),
    output: z.string().optional(),
  }),
]);

const stepSchema = z.strictObject({
  call: z.enum(['execute', 'resume', 'chat']),
  agentId: z.string().optional(), // match any agent when omitted
  // Substring match on the call's text (execute instructions / resume / chat
  // message). Lets a scenario target eval-grader spawns — which run under the
  // same agentId as the worker — without depending on call order (M2 evals).
  instructionsMatch: z.string().optional(),
  behavior: behaviorSchema,
});

export const scenarioSchema = z.strictObject({
  name: z.string(),
  steps: z.array(stepSchema),
});

export type MockBehavior = z.infer<typeof behaviorSchema>;
export type MockStep = z.infer<typeof stepSchema>;
export type MockScenario = z.infer<typeof scenarioSchema>;

export async function loadScenario(path: string): Promise<MockScenario> {
  const raw = await readFile(path, 'utf8');
  return scenarioSchema.parse(JSON.parse(raw));
}

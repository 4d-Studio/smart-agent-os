// Shared definition fixtures for the engine/runner tests.

export interface DefOverrides {
  id?: string;
  workflow?: Record<string, unknown>;
  harness?: Record<string, unknown>;
  output_contract?: Record<string, unknown>;
  triggers?: unknown[];
  [key: string]: unknown;
}

// A minimal valid definition (mock substrate) the tests specialize per case.
export function makeDef(overrides: DefOverrides = {}): Record<string, unknown> {
  const { id, workflow, harness, output_contract, triggers, ...rest } = overrides;
  return {
    id: id ?? 'x-poster',
    goal: {
      statement: 'Write and publish one high-quality tweet per day.',
      serves: 'Ian / the marketing org',
      out_of_scope: 'Does not reply to mentions; does not run ads.',
    },
    reports: [{ type: 'post_summary', description: 'What was posted and why.' }],
    workflows: [
      {
        id: 'daily-post',
        description: 'Draft and publish the daily tweet.',
        triggers: triggers ?? [{ type: 'chat' }],
        harness: { substrate: 'mock', ...harness },
        job: {
          instructions: 'Draft the tweet and save it.',
          output_contract: output_contract ?? { kind: 'message' },
        },
        report: { type: 'post_summary' },
        ...workflow,
      },
    ],
    ...rest,
  };
}

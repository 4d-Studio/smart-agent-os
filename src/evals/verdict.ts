import { z } from 'zod';

// SPEC §10 — the fixed output contract of every eval. An agent grader must
// return exactly { pass, retry, steering }; anything else is an eval
// infra-failure (escalate, never guess a verdict).

export const verdictSchema = z.strictObject({
  pass: z.boolean(),
  retry: z.boolean(),
  steering: z.string(),
});

export type Verdict = z.infer<typeof verdictSchema>;

// One eval's result for one judged attempt. `infraFail` set means the eval
// itself broke (grader crashed, malformed verdict, missing declared input) —
// the run escalates instead of steering on an untrusted verdict.
export interface EvalOutcome {
  evalId: string;
  kind: 'script' | 'agent';
  pass: boolean;
  retry: boolean;
  steering: string;
  costUsd: number;
  infraFail?: string;
}

// Strict parse of a grader's final output (SPEC §10.1: enforced structured output).
export function parseVerdict(text: string): { verdict: Verdict } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim());
  } catch {
    return { error: `not valid JSON: ${truncate(text, 120)}` };
  }
  const result = verdictSchema.safeParse(parsed);
  if (!result.success) {
    return {
      error: `not a { pass, retry, steering } verdict: ${result.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ')}`,
    };
  }
  return { verdict: result.data };
}

// SPEC §10.3 — deterministic steering merge, no LLM. Exact template:
// header, blank line, one line per failing eval, then the passed-checks line
// (omitted only when nothing passed — there is nothing to regress).
export function mergeSteering(outcomes: EvalOutcome[]): string {
  const fails = outcomes.filter((o) => !o.pass);
  const passes = outcomes.filter((o) => o.pass);
  const lines = [
    `Your output failed ${fails.length} of ${outcomes.length} quality checks. Fix ALL of the following, change nothing else:`,
    '',
    ...fails.map((f) => `[${f.evalId}] FAIL — ${f.steering}`),
  ];
  if (passes.length > 0) {
    lines.push(`(Checks you passed: ${passes.map((p) => p.evalId).join(', ')}. Don't regress them.)`);
  }
  return lines.join('\n');
}

// One report line per verdict (SPEC §12: eval verdicts, one line each).
export function verdictLine(o: EvalOutcome): string {
  if (o.infraFail !== undefined) return `[${o.evalId}] INFRA-FAIL — ${o.infraFail}`;
  if (o.pass) return `[${o.evalId}] PASS`;
  return `[${o.evalId}] FAIL${o.steering ? ` — ${o.steering}` : ''}`;
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

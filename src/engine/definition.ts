import { posix } from 'node:path';
import { CronExpressionParser } from 'cron-parser';
import { z } from 'zod';
import { schemaShapeErrors } from './json-schema.js';

// SPEC §5 — the agent definition. Stored as jsonb in agents.definition; this
// zod schema is the shape check, validateDefinition() adds the semantic rules.
// All objects are strict (BUGS #12: typo'd keys must fail loudly).
// Schema deltas honored: no `skills` field, `evals` is a list, harness has no
// tools/max_turns/loops, `side_effects` exists, `memory` picks a backend.

const slug = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'must be a slug (lowercase letters, digits, - or _)');

const goalSchema = z.strictObject({
  statement: z.string().min(1),
  serves: z.string(),
  out_of_scope: z.string(),
});

const reportCatalogEntrySchema = z.strictObject({
  type: z.string().min(1),
  description: z.string().min(1),
  consumer_notes: z.string().optional(),
});

const triggerSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('cron'), schedule: z.string().min(1) }),
  z.strictObject({ type: z.literal('chat') }),
  z.strictObject({
    type: z.literal('agent_event'),
    source: slug,
    // report.partial is reserved (nothing in v1 records a partial report, so a
    // trigger on it could never fire — SPEC §5/§11 as amended); the reports
    // table keeps the enum value for a future producer.
    on: z.enum(['report.success', 'report.fail', 'report.any']),
  }),
  z.strictObject({ type: z.literal('webhook'), route: z.string().min(1) }),
]);

const harnessSchema = z.strictObject({
  substrate: z.enum(['claude-code', 'mock']).default('claude-code'),
  model: z.string().default(''), // '' = substrate default; else via LiteLLM
  cwd: z.string().min(1).default('workspace'), // relative to the agent's home
  side_effects: z.boolean().default(false), // true = at-most-once: no auto-retry of Execute
});

const outputContractSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('artifact'), path: z.string().min(1) }),
  z.strictObject({ kind: z.literal('structured'), schema: z.record(z.string(), z.unknown()) }),
  z.strictObject({ kind: z.literal('message') }),
]);

const jobSchema = z.strictObject({
  instructions: z.string().min(1),
  output_contract: outputContractSchema,
});

const evalSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    id: slug,
    kind: z.literal('script'),
    run: z.string().min(1), // exit 0/1; stdout = steering
    // SPEC §10.1: "retry defaults true" — false marks a fail as broken-not-
    // steerable (escalate instead of a steered rewrite).
    retry: z.boolean().default(true),
  }),
  z.strictObject({
    id: slug,
    kind: z.literal('agent'),
    prompt: z.string().min(1),
    skills: z.array(z.string()).default([]),
    inputs: z.array(z.string()).default([]),
    context: z.enum(['fresh', 'worker']).default('fresh'),
    model: z.string().default(''),
  }),
]);

const workflowSchema = z.strictObject({
  id: slug,
  description: z.string().min(1),
  triggers: z.array(triggerSchema).min(1),
  harness: harnessSchema.default(() => harnessSchema.parse({})),
  job: jobSchema,
  evals: z.array(evalSchema).default([]),
  report: z.strictObject({ type: z.string().min(1) }),
});

export const agentDefinitionSchema = z.strictObject({
  id: slug,
  goal: goalSchema,
  memory: z.enum(['default', 'file', 'honcho', 'none']).default('default'),
  allowed_targets: z.array(slug).default([]),
  reports: z.array(reportCatalogEntrySchema).default([]),
  workflows: z.array(workflowSchema).min(1),
});

export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;
export type Workflow = AgentDefinition['workflows'][number];
export type WorkflowTrigger = Workflow['triggers'][number];
export type OutputContract = Workflow['job']['output_contract'];

// A definition-relative path must stay inside the agent home.
function insideHome(p: string): boolean {
  if (posix.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.includes('\\')) return false;
  const normalized = posix.normalize(p);
  return normalized !== '..' && !normalized.startsWith('../');
}

function duplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const v of values) (seen.has(v) ? dups : seen).add(v);
  return [...dups];
}

export type ValidationResult =
  | { ok: true; def: AgentDefinition }
  | { ok: false; errors: string[] };

export interface ValidateOptions {
  // When provided (the engine passes the fleet's ids at save time), every
  // allowed_targets entry must name a real agent — a made-up entry would be a
  // self-granted ACL slot that silently authorizes a future agent (BUGS #50).
  knownAgents?: readonly string[];
}

// SPEC §5 validation: shape via zod, then the semantic rules. All errors are
// collected (not first-fail) so an invalid save is refused with exact errors.
export function validateDefinition(input: unknown, opts: ValidateOptions = {}): ValidationResult {
  const parsed = agentDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    };
  }
  const def = parsed.data;
  const errors: string[] = [];

  if (opts.knownAgents !== undefined) {
    const known = new Set([...opts.knownAgents, def.id]);
    for (const target of def.allowed_targets) {
      if (!known.has(target)) {
        errors.push(`allowed_targets: agent "${target}" does not exist`);
      }
    }
  }

  for (const dup of duplicates(def.workflows.map((w) => w.id))) {
    errors.push(`workflows: duplicate workflow id "${dup}"`);
  }
  for (const dup of duplicates(def.reports.map((r) => r.type))) {
    errors.push(`reports: duplicate report type "${dup}"`);
  }

  const catalog = new Set(def.reports.map((r) => r.type));
  def.workflows.forEach((wf, i) => {
    const at = `workflows.${i} (${wf.id})`;
    if (!catalog.has(wf.report.type)) {
      errors.push(`${at}: report.type "${wf.report.type}" is not in the report catalog`);
    }
    for (const dup of duplicates(wf.evals.map((e) => e.id))) {
      errors.push(`${at}: duplicate eval id "${dup}"`);
    }
    wf.triggers.forEach((t, j) => {
      if (t.type === 'cron') {
        try {
          CronExpressionParser.parse(t.schedule);
        } catch (err) {
          errors.push(
            `${at}.triggers.${j}: cron schedule "${t.schedule}" does not parse (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      } else if (t.type === 'agent_event' && !def.allowed_targets.includes(t.source)) {
        errors.push(
          `${at}.triggers.${j}: agent_event source "${t.source}" is not in allowed_targets`,
        );
      }
    });
    const contract = wf.job.output_contract;
    if (contract.kind === 'artifact' && !insideHome(contract.path)) {
      errors.push(
        `${at}: output_contract.path "${contract.path}" must be a relative path inside the agent home`,
      );
    }
    if (contract.kind === 'structured') {
      // requireType: a type-less top-level schema would false-pass Check (BUGS #28)
      errors.push(
        ...schemaShapeErrors(contract.schema, `${at}.output_contract.schema`, { requireType: true }),
      );
    }
    if (!insideHome(wf.harness.cwd)) {
      errors.push(`${at}: harness.cwd "${wf.harness.cwd}" must stay inside the agent home`);
    }
  });

  return errors.length > 0 ? { ok: false, errors } : { ok: true, def };
}

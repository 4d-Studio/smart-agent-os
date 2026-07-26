import { describe, expect, it } from 'vitest';
import { validateDefinition } from '../src/engine/definition.js';
import { validateAgainstSchema } from '../src/engine/json-schema.js';
import { makeDef } from './helpers/def.js';

function errorsOf(input: unknown): string[] {
  const result = validateDefinition(input);
  if (result.ok) throw new Error('expected validation to fail');
  return result.errors;
}

describe('agent definition schema (SPEC §5)', () => {
  it('accepts a valid definition and fills defaults', () => {
    const result = validateDefinition(makeDef());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.def.memory).toBe('default');
    expect(result.def.allowed_targets).toEqual([]);
    const wf = result.def.workflows[0]!;
    expect(wf.harness.substrate).toBe('mock');
    expect(wf.harness.model).toBe('');
    expect(wf.harness.cwd).toBe('workspace');
    expect(wf.harness.side_effects).toBe(false);
    expect(wf.evals).toEqual([]);
  });

  it('defaults harness.substrate to claude-code when harness is omitted', () => {
    const def = makeDef();
    delete (def.workflows as Record<string, unknown>[])[0]!.harness;
    const result = validateDefinition(def);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.def.workflows[0]!.harness.substrate).toBe('claude-code');
  });

  it('rejects unknown keys loudly (strict objects)', () => {
    const errors = errorsOf(makeDef({ skillz: ['x'] }));
    expect(errors.join('\n')).toMatch(/skillz/);
  });

  it('has no skills field (SPEC §5 schema delta)', () => {
    const errors = errorsOf(makeDef({ skills: ['copywriting'] }));
    expect(errors.join('\n')).toMatch(/skills/);
  });

  it('rejects a workflow report.type missing from the catalog', () => {
    const errors = errorsOf(makeDef({ workflow: { report: { type: 'nope' } } }));
    expect(errors.join('\n')).toMatch(/report\.type "nope" is not in the report catalog/);
  });

  it('rejects agent_event sources not in allowed_targets', () => {
    const errors = errorsOf(
      makeDef({ triggers: [{ type: 'agent_event', source: 'scout', on: 'report.success' }] }),
    );
    expect(errors.join('\n')).toMatch(/agent_event source "scout" is not in allowed_targets/);

    const ok = validateDefinition(
      makeDef({
        allowed_targets: ['scout'],
        triggers: [{ type: 'agent_event', source: 'scout', on: 'report.any' }],
      }),
    );
    expect(ok.ok).toBe(true);
  });

  // BUGS #56 — nothing in v1 records a partial report, so a trigger on it
  // could never fire; the enum value is reserved, not accepted.
  it('refuses agent_event triggers on report.partial (reserved)', () => {
    const errors = errorsOf(
      makeDef({
        allowed_targets: ['scout'],
        triggers: [{ type: 'agent_event', source: 'scout', on: 'report.partial' }],
      }),
    );
    expect(errors.join('\n')).toMatch(/on/);
  });

  // BUGS #50 — with knownAgents provided (the engine's save path), every
  // allowed_targets entry must name a real agent; without it (pure schema
  // checks), the rule is skipped.
  it('rejects allowed_targets entries that are not known agents', () => {
    const def = makeDef({ allowed_targets: ['scout'] });
    const refused = validateDefinition(def, { knownAgents: ['other'] });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.errors.join('\n')).toMatch(/allowed_targets: agent "scout" does not exist/);
    }
    expect(validateDefinition(def, { knownAgents: ['scout'] }).ok).toBe(true);
    expect(validateDefinition(def).ok).toBe(true);
    // an agent may reference itself even before it exists
    const selfRef = makeDef({ id: 'looper', allowed_targets: ['looper'] });
    expect(validateDefinition(selfRef, { knownAgents: [] }).ok).toBe(true);
  });

  // BUGS #62 — SPEC §10.1's "retry defaults true" is now a real knob.
  it('script evals take an optional retry knob, default true', () => {
    const withDefault = validateDefinition(
      makeDef({ workflow: { evals: [{ id: 'gate', kind: 'script', run: 'true {output}' }] } }),
    );
    expect(withDefault.ok).toBe(true);
    if (withDefault.ok) {
      const ev = withDefault.def.workflows[0]!.evals[0]!;
      expect(ev.kind === 'script' && ev.retry).toBe(true);
    }
    const withFalse = validateDefinition(
      makeDef({
        workflow: { evals: [{ id: 'gate', kind: 'script', run: 'true {output}', retry: false }] },
      }),
    );
    expect(withFalse.ok).toBe(true);
    if (withFalse.ok) {
      const ev = withFalse.def.workflows[0]!.evals[0]!;
      expect(ev.kind === 'script' && ev.retry).toBe(false);
    }
  });

  it('rejects cron schedules that do not parse', () => {
    const errors = errorsOf(makeDef({ triggers: [{ type: 'cron', schedule: 'not a cron' }] }));
    expect(errors.join('\n')).toMatch(/cron schedule "not a cron" does not parse/);
  });

  it('rejects artifact paths escaping the agent home', () => {
    for (const path of ['../outside.md', '/etc/passwd', 'workspace/../../x.md']) {
      const errors = errorsOf(makeDef({ output_contract: { kind: 'artifact', path } }));
      expect(errors.join('\n')).toMatch(/must be a relative path inside the agent home/);
    }
  });

  it('accepts artifact paths inside the home', () => {
    const result = validateDefinition(
      makeDef({ output_contract: { kind: 'artifact', path: 'workspace/out/tweet.md' } }),
    );
    expect(result.ok).toBe(true);
  });

  it('rejects a harness.cwd escaping the agent home', () => {
    const errors = errorsOf(makeDef({ harness: { cwd: '../elsewhere' } }));
    expect(errors.join('\n')).toMatch(/harness\.cwd/);
  });

  it('rejects duplicate workflow ids, report types, and eval ids', () => {
    const def = makeDef();
    const workflows = def.workflows as Record<string, unknown>[];
    workflows.push({ ...workflows[0] });
    (def.reports as unknown[]).push({ type: 'post_summary', description: 'dup' });
    workflows[0]!.evals = [
      { id: 'voice', kind: 'script', run: 'check.sh {output}' },
      { id: 'voice', kind: 'script', run: 'check2.sh {output}' },
    ];
    const errors = errorsOf(def);
    expect(errors.join('\n')).toMatch(/duplicate workflow id "daily-post"/);
    expect(errors.join('\n')).toMatch(/duplicate report type "post_summary"/);
    expect(errors.join('\n')).toMatch(/duplicate eval id "voice"/);
  });

  it('rejects structured schemas using unsupported keywords', () => {
    const errors = errorsOf(
      makeDef({
        output_contract: { kind: 'structured', schema: { anyOf: [{ type: 'string' }] } },
      }),
    );
    expect(errors.join('\n')).toMatch(/anyOf: unsupported keyword/);
  });

  // regression: BUGS.md #28 — a structured schema with properties/required but
  // no top-level type accepted ANY non-object value (a bare string passed).
  it('rejects structured schemas without a top-level type', () => {
    const errors = errorsOf(
      makeDef({
        output_contract: {
          kind: 'structured',
          schema: { required: ['tweet'], properties: { tweet: { type: 'string' } } },
        },
      }),
    );
    expect(errors.join('\n')).toMatch(/schema\.type: required/);
  });

  it('accepts structured schemas in the supported subset', () => {
    const result = validateDefinition(
      makeDef({
        output_contract: {
          kind: 'structured',
          schema: {
            type: 'object',
            required: ['tweet'],
            properties: { tweet: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
          },
        },
      }),
    );
    expect(result.ok).toBe(true);
  });

  // regression: BUGS.md #28 — validateAgainstSchema let non-objects sail past
  // schemas that declared properties/required without type: 'object'.
  it('validateAgainstSchema enforces object-ness implied by properties/required', () => {
    const schema = { required: ['tweet'], properties: { tweet: { type: 'string' as const } } };
    expect(validateAgainstSchema('bare string', schema)).toEqual(['$: expected object, got string']);
    expect(validateAgainstSchema(42, schema)).toHaveLength(1);
    expect(validateAgainstSchema(['x'], schema)).toHaveLength(1);
    expect(validateAgainstSchema(null, schema)).toHaveLength(1);
    expect(validateAgainstSchema({ tweet: 'hi' }, schema)).toEqual([]);
    expect(validateAgainstSchema({}, schema)).toEqual(['$.tweet: required property missing']);
  });

  it('collects multiple errors in one refusal', () => {
    const errors = errorsOf(
      makeDef({
        workflow: { report: { type: 'nope' } },
        triggers: [
          { type: 'cron', schedule: 'garbage' },
          { type: 'agent_event', source: 'scout', on: 'report.fail' },
        ],
      }),
    );
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });
});

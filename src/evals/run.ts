import { exec } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Db } from '../db/client.js';
import { verdicts } from '../db/schema.js';
import type { Workflow } from '../engine/definition.js';
import { agentHome } from '../engine/soul.js';
import { readFinalOutput } from '../runner/check.js';
import type { Substrate } from '../substrate/types.js';
import { parseVerdict, type EvalOutcome } from './verdict.js';

// SPEC §10.1 — eval execution. Two kinds:
// - script: run the command with {output} → the output path, cwd = agent
//   home; exit 0 = pass, non-zero = fail, stdout = steering, retry from the
//   eval's optional `retry` knob (SPEC: "retry defaults true").
// - agent: spawn a grader brain that sees ONLY the declared inputs (fresh
//   context by default; context: worker may read the worker transcript) and
//   must emit exactly a JSON { pass, retry, steering } verdict.
// All of a workflow's evals run in PARALLEL; every result lands as a
// verdicts row keyed by (run, attempt_index, eval_id).

const execAsync = promisify(exec);

type WorkflowEval = Workflow['evals'][number];

export interface EvalDeps {
  db: Db;
  dataDir: string;
  substrateFor: (name: Workflow['harness']['substrate']) => Substrate;
}

export interface EvalRunArgs {
  runId: number;
  attemptIndex: number; // the attempt whose output is being judged
  agentId: string;
  workflow: Workflow;
  transcriptPath: string; // the WORKER's transcript for this run
}

interface ResolvedOutput {
  path: string; // what {output} substitutes to and what graders' "output" input reads
  text: string;
}

// The output under judgment. Artifact contracts point at the artifact file;
// message/structured contracts materialize the final output text into a file
// next to the transcripts so script evals always get a real path.
async function resolveOutput(deps: EvalDeps, args: EvalRunArgs): Promise<ResolvedOutput> {
  const contract = args.workflow.job.output_contract;
  if (contract.kind === 'artifact') {
    const path = join(agentHome(deps.dataDir, args.agentId), contract.path);
    return { path, text: await readFile(path, 'utf8') };
  }
  const text = await readFinalOutput(args.transcriptPath);
  const path = join(
    deps.dataDir,
    'transcripts',
    `run-${args.runId}-attempt-${args.attemptIndex}-output.txt`,
  );
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return { path, text };
}

async function runScriptEval(
  ev: Extract<WorkflowEval, { kind: 'script' }>,
  output: ResolvedOutput,
  home: string,
): Promise<EvalOutcome> {
  const command = ev.run.replaceAll('{output}', output.path);
  const base = { evalId: ev.id, kind: 'script' as const, retry: ev.retry, costUsd: 0 };
  try {
    const { stdout } = await execAsync(command, { cwd: home });
    return { ...base, pass: true, steering: stdout.trim() };
  } catch (err) {
    // non-zero exit = fail; stdout = steering (SPEC §10.1)
    const stdout = typeof (err as { stdout?: unknown }).stdout === 'string' ? (err as { stdout: string }).stdout : '';
    return { ...base, pass: false, steering: stdout.trim() };
  }
}

function graderSystemPrompt(ev: Extract<WorkflowEval, { kind: 'agent' }>, agentId: string): string {
  const lines = [
    `You are a quality evaluator (eval "${ev.id}") judging one output produced by agent "${agentId}".`,
    'Judge ONLY against the criteria you are given, using ONLY the declared inputs below them.',
  ];
  if (ev.skills.length > 0) {
    lines.push(`Skills you may use (shared skills folder at ../../skills/): ${ev.skills.join(', ')}.`);
  }
  lines.push(
    'Your FINAL output must be EXACTLY one JSON object — no prose, no code fences:',
    '{"pass": <true|false>, "retry": <true|false>, "steering": "<what to fix; empty string when pass>"}',
    '"retry": true means a steered rewrite could plausibly fix the problems; false means the output is broken beyond steering.',
  );
  return lines.join('\n');
}

// Assemble the grader's instructions: the eval prompt + ONLY the declared
// inputs ("output", or files under shared/ or the agent's home). The
// [eval:<id>] prefix also gives mock scenarios a stable match anchor.
async function graderInstructions(
  deps: EvalDeps,
  args: EvalRunArgs,
  ev: Extract<WorkflowEval, { kind: 'agent' }>,
  output: ResolvedOutput,
): Promise<string> {
  const sections: string[] = [];
  for (const input of ev.inputs) {
    if (input === 'output') {
      sections.push(`### output\n${output.text}`);
    } else {
      const path = input.startsWith('shared/')
        ? join(deps.dataDir, input)
        : join(agentHome(deps.dataDir, args.agentId), input);
      sections.push(`### ${input}\n${await readFile(path, 'utf8')}`);
    }
  }
  if (ev.context === 'worker') {
    sections.push(`### worker transcript\n${await readFile(args.transcriptPath, 'utf8')}`);
  }
  return [`[eval:${ev.id}] ${ev.prompt}`, '## Inputs (you see ONLY these)', ...sections].join('\n\n');
}

async function runAgentEval(
  deps: EvalDeps,
  args: EvalRunArgs,
  ev: Extract<WorkflowEval, { kind: 'agent' }>,
  output: ResolvedOutput,
): Promise<EvalOutcome> {
  const base = { evalId: ev.id, kind: 'agent' as const };
  const infraFail = (costUsd: number, reason: string): EvalOutcome => ({
    ...base,
    pass: false,
    retry: false,
    steering: '',
    costUsd,
    infraFail: reason,
  });

  let instructions: string;
  try {
    instructions = await graderInstructions(deps, args, ev, output);
  } catch (err) {
    return infraFail(0, `declared input unreadable: ${err instanceof Error ? err.message : String(err)}`);
  }

  const substrate = deps.substrateFor(args.workflow.harness.substrate);
  let res: { transcriptPath: string; costUsd: number };
  try {
    res = await substrate.execute({
      agentId: args.agentId,
      systemPrompt: graderSystemPrompt(ev, args.agentId),
      instructions,
      cwd: agentHome(deps.dataDir, args.agentId),
      ...(ev.model !== '' && { model: ev.model }),
    });
  } catch (err) {
    return infraFail(0, `grader crashed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const finalText = await readFinalOutput(res.transcriptPath);
  const parsed = parseVerdict(finalText);
  if ('error' in parsed) {
    return infraFail(res.costUsd, `grader output malformed — ${parsed.error}`);
  }
  return { ...base, ...parsed.verdict, costUsd: res.costUsd };
}

// Run all of the workflow's evals in parallel and record every verdict.
// Returns outcomes in definition order.
export async function runWorkflowEvals(deps: EvalDeps, args: EvalRunArgs): Promise<EvalOutcome[]> {
  const output = await resolveOutput(deps, args);
  const home = agentHome(deps.dataDir, args.agentId);
  const outcomes = await Promise.all(
    args.workflow.evals.map((ev) =>
      ev.kind === 'script'
        ? runScriptEval(ev, output, home)
        : runAgentEval(deps, args, ev, output),
    ),
  );
  for (const o of outcomes) {
    await deps.db.insert(verdicts).values({
      runId: args.runId,
      attemptIndex: args.attemptIndex,
      evalId: o.evalId,
      kind: o.kind,
      pass: o.pass,
      retry: o.retry,
      steering: o.infraFail !== undefined ? `eval infra-failure: ${o.infraFail}` : o.steering,
      costUsd: o.costUsd.toFixed(6),
    });
  }
  return outcomes;
}

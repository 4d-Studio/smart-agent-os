import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { OutputContract } from '../engine/definition.js';
import { validateAgainstSchema } from '../engine/json-schema.js';

// SPEC §9 stage 4 — mechanical output-contract check. No LLM. A fail here is
// terminal for the run (the job didn't produce the thing).

export type CheckResult = { pass: true; message?: string } | { pass: false; reason: string };

// The worker's final output text, read from the run transcript: last
// {type:'output'} JSONL line; if nothing on the transcript parses as JSONL,
// the raw content is the output (a brain that emitted plain text still said
// something — structured contracts then fail on JSON.parse, as they should).
export async function readFinalOutput(transcriptPath: string): Promise<string> {
  let raw: string;
  try {
    raw = await readFile(transcriptPath, 'utf8');
  } catch {
    return '';
  }
  const texts: string[] = [];
  let anyParsed = false;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as { type?: unknown; text?: unknown };
      anyParsed = true;
      if (entry.type === 'output' && typeof entry.text === 'string') texts.push(entry.text);
    } catch {
      // not a JSONL line
    }
  }
  const last = texts.at(-1);
  if (last !== undefined) return last;
  return anyParsed ? '' : raw.trim();
}

export async function checkOutputContract(opts: {
  contract: OutputContract;
  home: string; // the agent's home on the volume; contract paths resolve inside it
  transcriptPath: string;
}): Promise<CheckResult> {
  const { contract, home, transcriptPath } = opts;
  switch (contract.kind) {
    case 'artifact': {
      const path = join(home, contract.path);
      try {
        const s = await stat(path);
        if (s.size === 0) return { pass: false, reason: `artifact is empty: ${contract.path}` };
      } catch {
        return { pass: false, reason: `artifact missing: ${contract.path}` };
      }
      return { pass: true };
    }
    case 'structured': {
      const text = await readFinalOutput(transcriptPath);
      if (!text) return { pass: false, reason: 'no output produced for structured contract' };
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { pass: false, reason: 'structured output is not valid JSON' };
      }
      const errors = validateAgainstSchema(parsed, contract.schema);
      if (errors.length > 0) {
        return { pass: false, reason: `structured output fails schema: ${errors.join('; ')}` };
      }
      return { pass: true, message: text };
    }
    case 'message': {
      const text = await readFinalOutput(transcriptPath);
      if (!text) return { pass: false, reason: 'no message produced' };
      return { pass: true, message: text };
    }
  }
}

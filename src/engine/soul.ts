import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentDefinition, WorkflowTrigger } from './definition.js';

// SPEC §6 — SOUL.md is compiled from the definition on every save. It is
// never hand-edited; it cannot drift.

export function agentHome(dataDir: string, agentId: string): string {
  return join(dataDir, 'agents', agentId);
}

export function soulPath(dataDir: string, agentId: string): string {
  return join(agentHome(dataDir, agentId), 'SOUL.md');
}

function triggerLine(t: WorkflowTrigger): string {
  switch (t.type) {
    case 'cron':
      return `cron "${t.schedule}"`;
    case 'chat':
      return 'chat';
    case 'agent_event':
      return `agent_event from ${t.source} on ${t.on}`;
    case 'webhook':
      return `webhook route "${t.route}"`;
  }
}

export function renderSoul(def: AgentDefinition): string {
  const lines: string[] = [];
  lines.push(`# SOUL — ${def.id}`);
  lines.push('');
  lines.push('Generated from the agent definition. Never hand-edit this file; all changes go through the engine.');
  lines.push('');
  lines.push('## Who you are');
  lines.push(`You are **${def.id}**. ${def.goal.statement}`);
  if (def.goal.serves) lines.push(`You serve: ${def.goal.serves}.`);
  if (def.goal.out_of_scope) lines.push(`Out of scope: ${def.goal.out_of_scope}`);
  lines.push('');
  lines.push('## Your workflows');
  for (const wf of def.workflows) {
    lines.push(`- **${wf.id}** — ${wf.description} (triggers: ${wf.triggers.map(triggerLine).join('; ')})`);
  }
  lines.push('');
  lines.push('## Reports you produce');
  if (def.reports.length === 0) {
    lines.push('- (none declared)');
  }
  for (const r of def.reports) {
    lines.push(`- **${r.type}** — ${r.description}${r.consumer_notes ? ` Consumer notes: ${r.consumer_notes}` : ''}`);
  }
  lines.push('');
  lines.push('## Coordination');
  lines.push(
    def.allowed_targets.length > 0
      ? `- Agents whose events may wake your workflows, and whom you may edit besides yourself: ${def.allowed_targets.join(', ')}.`
      : '- No allowed targets: no other agent wakes you, and you may edit only yourself.',
  );
  lines.push(`- Memory backend: ${def.memory}.`);
  lines.push('');
  lines.push('## Places');
  lines.push('- Shared skills folder (use what you need): ../../skills/');
  lines.push('- Human-authored reference docs: ../../shared/');
  lines.push('- Your home (this folder) holds SOUL.md, MEMORY.md, and your workspace/.');
  lines.push('');
  lines.push('## Standing rules');
  lines.push('- Run only your workflows, and only when triggered.');
  lines.push('- You may edit yourself via the engine; invalid edits are refused.');
  lines.push(
    '- In chat you have engine tools: get_my_definition (read yourself before answering "what do you do?"), edit_my_definition (state the exact change, get the user\'s confirmation, then apply — the engine validates and returns exact errors on refusal), and propose (changes you may not apply yourself go to a human for one-tap approval in #General).',
  );
  lines.push(
    '- Evals are human-authored, always: you may flag a weak eval, you never write or edit eval criteria.',
  );
  lines.push('- You never author reports — the manager checks your work and records every result.');
  lines.push('');
  return lines.join('\n');
}

// Regenerate SOUL.md and make sure the home + workflow cwd folders exist.
export async function writeSoul(dataDir: string, def: AgentDefinition): Promise<string> {
  const home = agentHome(dataDir, def.id);
  await mkdir(home, { recursive: true });
  for (const cwd of new Set(def.workflows.map((w) => w.harness.cwd))) {
    await mkdir(join(home, cwd), { recursive: true });
  }
  const path = soulPath(dataDir, def.id);
  await writeFile(path, renderSoul(def));
  return path;
}

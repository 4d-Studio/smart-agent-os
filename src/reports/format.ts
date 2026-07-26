// SPEC §12 — the runner authors every report. This pure function turns a
// report envelope into the Telegram-ready text posted in the agent's topic.

export interface ReportEnvelope {
  agentId: string;
  workflowId: string;
  reportType: string;
  status: 'success' | 'partial' | 'fail';
  killed?: boolean; // runs.status === 'killed' (report status stays fail)
  text: string;
  costUsd: number;
  durationMs: number;
  artifacts: string[]; // volume-relative paths
  verdicts?: string[]; // eval verdicts, one line each (SPEC §12)
  escalation?: string;
  chain?: number[]; // upstream run ids
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

function icon(e: ReportEnvelope): string {
  if (e.killed) return '⛔';
  if (e.status === 'success') return '✅';
  if (e.status === 'partial') return '🟡';
  return '❌';
}

export function formatReport(e: ReportEnvelope): string {
  const lines: string[] = [];
  const outcome = e.killed ? 'killed' : e.status;
  lines.push(`${icon(e)} ${e.agentId} · ${e.workflowId} — ${outcome} (${e.reportType})`);
  if (e.text) {
    lines.push('');
    lines.push(e.text);
  }
  if (e.verdicts && e.verdicts.length > 0) {
    lines.push('');
    lines.push('Evals:');
    for (const v of e.verdicts) lines.push(`- ${v}`);
  }
  if (e.artifacts.length > 0) {
    lines.push('');
    lines.push('Artifacts:');
    for (const a of e.artifacts) lines.push(`- ${a}`);
  }
  lines.push('');
  lines.push(`cost $${e.costUsd.toFixed(4)} · ${formatDuration(e.durationMs)}`);
  if (e.escalation) {
    lines.push(`⚠️ escalation: ${e.escalation}`);
  }
  if (e.chain && e.chain.length > 0) {
    lines.push(`chain: ${e.chain.map((id) => `run ${id}`).join(' → ')} → this run`);
  }
  return lines.join('\n');
}

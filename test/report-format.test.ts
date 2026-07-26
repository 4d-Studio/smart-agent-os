import { describe, expect, it } from 'vitest';
import { formatDuration, formatReport } from '../src/reports/format.js';

describe('report formatting (SPEC §12)', () => {
  it('formats a success with artifacts, cost, and duration', () => {
    const text = formatReport({
      agentId: 'x-poster',
      workflowId: 'daily-post',
      reportType: 'post_summary',
      status: 'success',
      text: 'Workflow daily-post completed — artifact contract satisfied.',
      costUsd: 0.05,
      durationMs: 12_300,
      artifacts: ['agents/x-poster/workspace/out/tweet.md'],
    });
    expect(text).toContain('✅ x-poster · daily-post — success (post_summary)');
    expect(text).toContain('- agents/x-poster/workspace/out/tweet.md');
    expect(text).toContain('cost $0.0500 · 12.3s');
  });

  it('formats a fail with an escalation note', () => {
    const text = formatReport({
      agentId: 'x-poster',
      workflowId: 'daily-post',
      reportType: 'post_summary',
      status: 'fail',
      text: 'Execute failed after 1 attempt(s): boom',
      costUsd: 0,
      durationMs: 850,
      artifacts: [],
      escalation: 'side_effects workflow crashed — needs a human check.',
    });
    expect(text).toContain('❌ x-poster · daily-post — fail (post_summary)');
    expect(text).toContain('⚠️ escalation: side_effects workflow crashed');
    expect(text).toContain('850ms');
  });

  it('marks killed runs distinctly', () => {
    const text = formatReport({
      agentId: 'x-poster',
      workflowId: 'daily-post',
      reportType: 'post_summary',
      status: 'fail',
      killed: true,
      text: 'Run killed by user.',
      costUsd: 0.01,
      durationMs: 65_000,
      artifacts: [],
    });
    expect(text).toContain('⛔ x-poster · daily-post — killed (post_summary)');
    expect(text).toContain('1m 05s');
  });

  it('shows the upstream chain', () => {
    const text = formatReport({
      agentId: 'x-poster',
      workflowId: 'daily-post',
      reportType: 'post_summary',
      status: 'success',
      text: 'ok',
      costUsd: 0.01,
      durationMs: 100,
      artifacts: [],
      chain: [12, 34],
    });
    expect(text).toContain('chain: run 12 → run 34 → this run');
  });

  it('formats durations across ranges', () => {
    expect(formatDuration(20)).toBe('20ms');
    expect(formatDuration(2500)).toBe('2.5s');
    expect(formatDuration(125_000)).toBe('2m 05s');
  });
});

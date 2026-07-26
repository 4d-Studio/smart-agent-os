import { agentDefinitionSchema, type AgentDefinition } from './definition.js';

// SPEC §17 — the CEO template. Not special in the engine: just a pre-written
// agent definition. Its powers live in the session tools it is authorized for
// (fleet-scoped my_history + propose, wired in bot/chat-tools.ts). It has NO
// evals: evals are human-authored only (SPEC §10.2) and this template ships
// from code, so the human adds them by chat if they want a gate on the briefs.

export const CEO_AGENT_ID = 'ceo';

export function ceoTemplate(): AgentDefinition {
  return agentDefinitionSchema.parse({
    id: CEO_AGENT_ID,
    goal: {
      statement:
        'Watch the whole fleet: read every agent\'s runs, reports, and eval verdicts from the ledger, brief the human daily, and surface trends and weak spots weekly.',
      serves: 'the human operator',
      out_of_scope:
        'Never edits other agents directly and never writes or edits eval criteria (it may flag a weak eval, nothing more). Improvements go through the propose tool for one-tap human approval.',
    },
    memory: 'default',
    allowed_targets: [],
    reports: [
      {
        type: 'daily_brief',
        description:
          'What the fleet did in the last 24 hours: runs per agent, pass/fail counts, cost, and anything that needs a human.',
        consumer_notes: 'Numbers come from the ledger (my_history), never from memory.',
      },
      {
        type: 'trend_watch',
        description:
          'Weekly trends over eval verdicts: pass-rate drift, evals that keep failing or never fail, retry effectiveness.',
        consumer_notes: 'Flags weak evals for the HUMAN to rewrite; the CEO never authors eval criteria.',
      },
    ],
    workflows: [
      {
        id: 'daily-brief',
        description: 'Read the fleet ledger and write the daily brief.',
        triggers: [{ type: 'cron', schedule: '0 9 * * *' }, { type: 'chat' }],
        job: {
          instructions: [
            'Write the daily fleet brief covering the last 24 hours.',
            'Your context includes a "## Fleet digest" section — the manager\'s deterministic summary of the ledger (runs/reports per agent, eval pass rates, escalations). Work from it; never invent numbers. In a chat session you can also use your my_history tool (fleet scope) for detail.',
            'Cover: per-agent runs and outcomes, total cost, failures/escalations that need the human, and one line on anything unusual.',
            'Keep it under ~20 lines. End with a short "needs your attention" list (or "nothing needs you today").',
          ].join('\n'),
          output_contract: { kind: 'message' },
        },
        evals: [],
        report: { type: 'daily_brief' },
      },
      {
        id: 'weekly-trend-watch',
        description: 'Weekly look at eval verdicts for drift and weak quality gates.',
        triggers: [{ type: 'cron', schedule: '0 9 * * 1' }, { type: 'chat' }],
        job: {
          instructions: [
            'Review the last week of eval verdicts across the fleet — never invent numbers. Your context includes a "## Fleet digest" section (the manager\'s deterministic 24h ledger summary); use it as the starting point, and my_history (fleet scope) in chat sessions for the longer window.',
            'Look for: pass-rate drift per workflow, evals that always pass or always fail (weak gates), and whether steered retries actually fix failures.',
            'You may FLAG a weak eval and say why; you must NEVER draft or suggest replacement eval criteria — that is the human\'s job.',
            'For concrete definition improvements (schedules, instructions, targets), file them with the propose tool so the human can approve with one tap.',
          ].join('\n'),
          output_contract: { kind: 'message' },
        },
        evals: [],
        report: { type: 'trend_watch' },
      },
    ],
  });
}

import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getSetting, setSetting, SETTINGS_DEFAULTS, type SettingKey } from '../config.js';
import type { Db } from '../db/client.js';
import { agents } from '../db/schema.js';
import { CEO_AGENT_ID } from '../engine/ceo-template.js';
import { agentDefinitionSchema, validateDefinition } from '../engine/definition.js';
import type { Engine } from '../engine/engine.js';
import type { MemoryService } from '../memory/types.js';
import type { Notifier } from '../notify/types.js';
import { enqueueRun, type SendEvent } from '../runner/enqueue.js';
import { KERNEL_AGENT_ID } from '../sessions/manager.js';
import { myHistory, type HistoryArgs } from '../tools/history.js';
import { installSkill } from '../volume/seed.js';
import { createCeoAgent, maybeOfferCeo } from './ceo-offer.js';
import { fileProposal, type PostGeneral } from './proposals.js';
import { fleetStatusText } from './status.js';

// SPEC §8 — chat can trigger work: the brain gets a run_workflow tool; when
// the user's message amounts to "do your job now", the brain calls it and the
// manager runs the FULL pipeline with the message as payload. No keyword
// matching in the manager.
//
// SPEC §12 — every session also gets my_history: runs/reports/verdicts
// answered from Postgres, not vibes. Agent sessions are self-scoped; the CEO
// and the kernel are authorized for fleet scope (the kernel is the human's
// voice; the CEO watches everyone by design, SPEC §17).
//
// SPEC §13 — editing-by-chat is THE interface: every agent session gets
// get_my_definition + edit_my_definition (engine-validated, actor = the
// session's agent, permissions = self + allowed_targets enforced by the
// engine); the kernel session gets the full engine tool set (actor kernel).
//
// SPEC §17 — every agent session gets propose(); a human approves in #General.

interface ToolText {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

function text(t: string, isError = false): ToolText {
  return { content: [{ type: 'text', text: t }], ...(isError && { isError: true }) };
}

function errText(err: unknown): ToolText {
  return text(err instanceof Error ? err.message : String(err), true);
}

const historyWindowArgs = {
  limit: z
    .number()
    .int()
    .positive()
    .max(100)
    .optional()
    .describe('Max rows per section (runs/reports/verdicts). Default 20.'),
  since: z
    .string()
    .optional()
    .describe('ISO timestamp — only entries at or after this moment.'),
};

async function historyText(
  db: Db,
  args: HistoryArgs,
  window: { limit?: number | undefined; since?: string | undefined },
): Promise<ToolText> {
  let since: Date | undefined;
  if (window.since !== undefined) {
    since = new Date(window.since);
    if (Number.isNaN(since.getTime())) {
      return text(`since "${window.since}" is not a valid ISO timestamp`, true);
    }
  }
  const history = await myHistory(db, {
    ...args,
    ...(window.limit !== undefined && { limit: window.limit }),
    ...(since !== undefined && { since }),
  });
  return text(JSON.stringify(history, null, 2));
}

export interface ChatToolsDeps {
  db: Db;
  dataDir: string;
  send: SendEvent;
  notifier: Notifier;
  // Lazy: boot wiring is circular (substrate needs the tools, the engine's
  // kill switch needs the substrate). Tools only call it at handler time.
  engine: () => Engine;
  postGeneral: PostGeneral;
  // SPEC §16 memory_query — the dialectic memory tool in agent sessions.
  memory: MemoryService;
}

// SPEC §3.2 — master settings editable by chat, known keys only.
// telegram.group_id is deployment state (set by adoption), not a tunable.
const EDITABLE_SETTING_KEYS = Object.keys(SETTINGS_DEFAULTS).filter(
  (k) => k !== 'telegram.group_id',
) as SettingKey[];

const MEMORY_BACKENDS = ['file', 'honcho', 'none'] as const;

// Count/limit settings: whole numbers, and 0 (or negatives/fractions) would
// break the machinery they bound — e.g. max_chain_depth 0 blocks every wake,
// calibration_runs 0.5 never matches a count (BUGS #52).
const INTEGER_MIN_1_KEYS: readonly SettingKey[] = [
  'router.max_chain_depth',
  'router.max_wakes_per_agent_per_hour',
  'runner.infra_retries',
  'runner.max_steered_rewrites',
  'runner.stale_run_minutes',
  'eval.calibration_runs',
  'session.idle_release_minutes',
  'session.chat_timeout_seconds',
  'storage.transcript_retention_days',
];

// Value check against the default's type (the zod schema at the tool boundary
// is re-checked here so a direct handler call can't write a bad value).
function settingValueError(key: SettingKey, value: unknown): string | undefined {
  if (!EDITABLE_SETTING_KEYS.includes(key)) return `unknown or non-editable setting "${key}"`;
  if (key === 'memory.default_backend') {
    return (MEMORY_BACKENDS as readonly string[]).includes(value as string)
      ? undefined
      : `memory.default_backend must be one of: ${MEMORY_BACKENDS.join(', ')}`;
  }
  const expected = typeof SETTINGS_DEFAULTS[key];
  if (typeof value !== expected) return `"${key}" needs a ${expected} value`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return `"${key}" needs a finite number`;
    if (INTEGER_MIN_1_KEYS.includes(key) && (!Number.isInteger(value) || value < 1)) {
      return `"${key}" needs a whole number of at least 1`;
    }
    if (key === 'runner.cost_tripwire_multiplier' && value < 1) {
      return `"${key}" needs a number of at least 1 (it multiplies the workflow median)`;
    }
    if (value < 0) return `"${key}" needs a non-negative number`;
  }
  return undefined;
}

const definitionArg = z
  .record(z.string(), z.unknown())
  .describe('The full agent definition (SPEC §5 shape) as a JSON object.');

const patchArg = z
  .record(z.string(), z.unknown())
  .describe(
    'Top-level fields to change; each replaces the current value wholesale (patching `workflows` replaces the whole list). The merged result is validated before anything persists.',
  );

// ---- kernel tools (#General, SPEC §8/§13/§15) --------------------------------

function kernelTools(deps: ChatToolsDeps): SdkMcpToolDefinition[] {
  const { db, notifier, postGeneral } = deps;
  return [
    tool(
      'fleet_status',
      'Live status of every agent in the fleet: state, pass rate, eval pass rate + drift + retry effectiveness, last run. Query this instead of guessing.',
      {},
      async () => text(await fleetStatusText(db)),
    ),
    tool(
      'my_history',
      "Query any agent's runs, reports, and eval verdicts from the ledger (you speak for the human, so nothing is scoped away from you). Omit agent_id for the whole fleet.",
      {
        agent_id: z.string().optional().describe('Narrow to one agent; omit for everyone.'),
        ...historyWindowArgs,
      },
      async (args) =>
        historyText(
          db,
          {
            actor: KERNEL_AGENT_ID,
            scope: 'fleet',
            ...(args.agent_id !== undefined && { agentId: args.agent_id }),
          },
          args,
        ),
    ),
    tool(
      'list_agents',
      'Every agent in the fleet: id, state, goal, workflow ids. The definitive list — never invent agents.',
      {},
      async () => {
        const list = await deps.engine().listAgents();
        return text(
          JSON.stringify(
            list.map((a) => ({
              id: a.id,
              state: a.state,
              goal: a.definition.goal.statement,
              workflows: a.definition.workflows.map((w) => w.id),
              homeTopic: a.homeTopic,
            })),
            null,
            2,
          ),
        );
      },
    ),
    tool(
      'get_agent',
      "One agent's full definition + state, straight from the engine. Read this before proposing or applying any edit.",
      { agent_id: z.string() },
      async (args) => {
        const record = await deps.engine().getAgent(args.agent_id);
        if (!record) return text(`agent "${args.agent_id}" does not exist`, true);
        return text(JSON.stringify(record, null, 2));
      },
    ),
    tool(
      'create_agent',
      [
        'Create AND deploy a new agent from a complete definition (the end of the creation wizard). Validation failures return exact errors — fix only what they name and retry.',
        'HARD RULE: any workflow with an unattended trigger (cron/webhook/agent_event) and zero evals is refused unless confirmed_no_evals_unattended is true — set that ONLY after the human explicitly accepted the no-quality-gate warning.',
      ].join(' '),
      {
        definition: definitionArg,
        confirmed_no_evals_unattended: z
          .boolean()
          .optional()
          .describe(
            'True only if the human explicitly confirmed skipping evals on an unattended workflow (SPEC §10.2).',
          ),
      },
      async (args) => {
        const engine = deps.engine();
        const result = validateDefinition(args.definition);
        if (!result.ok) {
          return text(
            `invalid agent definition:\n${result.errors.map((e) => `- ${e}`).join('\n')}`,
            true,
          );
        }
        const unattended = result.def.workflows.filter(
          (wf) => wf.evals.length === 0 && wf.triggers.some((t) => t.type !== 'chat'),
        );
        if (unattended.length > 0 && args.confirmed_no_evals_unattended !== true) {
          return text(
            [
              `Refused: workflow(s) ${unattended.map((w) => `"${w.id}"`).join(', ')} run unattended (cron/webhook/agent_event) with no evals.`,
              'Read the human this warning verbatim and get an explicit yes: "no quality gate — you\'ll only know it\'s bad by reading outputs."',
              'If they accept, call create_agent again with confirmed_no_evals_unattended: true.',
            ].join('\n'),
            true,
          );
        }
        try {
          const record = await engine.createAgent(args.definition);
          let deployNote: string;
          try {
            const topicId = await engine.deployAgent(record.id);
            await notifier.pingGeneral(
              `🆕 ${record.id} is live — topic created; chat with it there.`,
            );
            deployNote = `deployed — topic ${String(topicId)} created`;
          } catch (err) {
            deployNote = `created as a DRAFT but deploy failed (${err instanceof Error ? err.message : String(err)}) — fix the cause and call deploy_agent`;
          }
          await maybeOfferCeo({ db, engine, postGeneral }).catch((err: unknown) => {
            console.error('[chat-tools] CEO offer failed:', err);
          });
          return text(`Agent "${record.id}" ${deployNote}.`);
        } catch (err) {
          return errText(err);
        }
      },
    ),
    tool(
      'edit_agent',
      [
        'Apply a validated patch to ANY agent (you act as the kernel). FLOW: state the exact change to the human first, apply after they confirm. Invalid patches are refused with exact errors — fix only what they name and retry.',
        'HARD RULE: an edit that leaves an unattended workflow (cron/webhook/agent_event) with zero evals is refused unless confirmed_no_evals_unattended is true — set that ONLY after reading the human the SPEC §10.2 warning verbatim ("no quality gate — you\'ll only know it\'s bad by reading outputs") and getting an explicit yes.',
      ].join(' '),
      {
        agent_id: z.string(),
        patch: patchArg,
        confirmed_no_evals_unattended: z
          .boolean()
          .optional()
          .describe(
            'True only if the human explicitly confirmed skipping evals on an unattended workflow (SPEC §10.2).',
          ),
      },
      async (args) => {
        try {
          const record = await deps.engine().editAgent(args.agent_id, args.patch, {
            actor: { kind: 'kernel' },
            ...(args.confirmed_no_evals_unattended !== undefined && {
              confirmedNoEvalsUnattended: args.confirmed_no_evals_unattended,
            }),
          });
          return text(
            `Edit applied to "${args.agent_id}" — definition validated, SOUL.md regenerated, triggers reconciled.\n${JSON.stringify(record.definition, null, 2)}`,
          );
        } catch (err) {
          return errText(err);
        }
      },
    ),
    tool(
      'pause_agent',
      'Kill switch for one agent: disarm its triggers, cancel queued runs, kill live ones. Instant.',
      { agent_id: z.string() },
      async (args) => {
        try {
          await deps.engine().pauseAgent(args.agent_id);
          return text(`⏸ ${args.agent_id} paused — triggers disarmed, live runs killed.`);
        } catch (err) {
          return errText(err);
        }
      },
    ),
    tool(
      'resume_agent',
      "Re-arm a paused agent's triggers.",
      { agent_id: z.string() },
      async (args) => {
        try {
          await deps.engine().resumeAgent(args.agent_id);
          return text(`▶ ${args.agent_id} resumed — triggers re-armed.`);
        } catch (err) {
          return errText(err);
        }
      },
    ),
    tool(
      'deploy_agent',
      'Deploy a DRAFT agent: create its Telegram topic and arm its triggers. (create_agent already does this; use this only when a deploy failed or an agent was created as a draft.)',
      { agent_id: z.string() },
      async (args) => {
        try {
          const topicId = await deps.engine().deployAgent(args.agent_id);
          await notifier.pingGeneral(
            `🆕 ${args.agent_id} is live — topic created; chat with it there.`,
          );
          return text(`Agent "${args.agent_id}" deployed — topic ${String(topicId)} created.`);
        } catch (err) {
          return errText(err);
        }
      },
    ),
    tool(
      'create_ceo',
      'Create and deploy the pre-written CEO agent (fleet watcher: daily brief, weekly trend watch, proposals). Use when the human asks for the CEO.',
      {},
      async () => {
        try {
          return text(await createCeoAgent(deps.engine()));
        } catch (err) {
          return errText(err);
        }
      },
    ),
    tool(
      'install_skill',
      [
        'Install a skill into the shared skills folder — available to EVERY agent immediately (SPEC §14).',
        'Pass the complete SKILL.md contents (--- frontmatter with name + description, then the instructions).',
        'When the human gives a URL, fetch it yourself first and pass the fetched SKILL.md here.',
      ].join(' '),
      {
        skill_md: z
          .string()
          .min(1)
          .describe('Full SKILL.md contents, including the `---` frontmatter block.'),
        overwrite: z
          .boolean()
          .optional()
          .describe('Replace an existing skill of the same name. Only after the human confirms.'),
      },
      async (args) => {
        try {
          const { name, path } = await installSkill(deps.dataDir, args.skill_md, {
            ...(args.overwrite !== undefined && { overwrite: args.overwrite }),
          });
          return text(`Installed skill "${name}" → ${path}. Every agent can use it immediately.`);
        } catch (err) {
          return errText(err);
        }
      },
    ),
    tool(
      'get_setting',
      'Read the master settings (SPEC §3.2). Omit key to list every setting with its current value.',
      {
        key: z
          .enum(EDITABLE_SETTING_KEYS as [SettingKey, ...SettingKey[]])
          .optional()
          .describe('One setting to read; omit for all of them.'),
      },
      async (args) => {
        try {
          const keys = args.key !== undefined ? [args.key] : EDITABLE_SETTING_KEYS;
          const entries = await Promise.all(
            keys.map(async (k) => [k, await getSetting(db, k)] as const),
          );
          return text(JSON.stringify(Object.fromEntries(entries), null, 2));
        } catch (err) {
          return errText(err);
        }
      },
    ),
    tool(
      'set_setting',
      [
        'Change one master setting (SPEC §3.2) — known keys only, validated.',
        'FLOW: state the exact change ("runner.infra_retries: 2 → 3") and apply after the human confirms.',
        'memory.default_backend takes file | honcho | none (honcho also needs HONCHO_API_KEY in the environment).',
      ].join(' '),
      {
        key: z.enum(EDITABLE_SETTING_KEYS as [SettingKey, ...SettingKey[]]),
        value: z.union([z.number(), z.boolean(), z.string()]),
      },
      async (args) => {
        const invalid = settingValueError(args.key, args.value);
        if (invalid !== undefined) return text(invalid, true);
        try {
          const before = await getSetting(db, args.key);
          await setSetting(db, args.key, args.value);
          return text(
            `Setting ${args.key} changed: ${JSON.stringify(before)} → ${JSON.stringify(args.value)}. Applies from the next read (no restart).`,
          );
        } catch (err) {
          return errText(err);
        }
      },
    ),
  ] as unknown as SdkMcpToolDefinition[];
}

// ---- agent-session tools (every agent topic; CEO gets fleet history) ---------

function agentTools(deps: ChatToolsDeps, agentId: string): SdkMcpToolDefinition[] {
  const { db, notifier, send, postGeneral } = deps;

  const historyTool =
    agentId === CEO_AGENT_ID
      ? tool(
          'my_history',
          "The whole fleet's runs, reports, and eval verdicts from the manager's database (you are the CEO — fleet scope is yours). Omit agent_id for everyone. Answer from this, never from memory.",
          {
            agent_id: z.string().optional().describe('Narrow to one agent; omit for everyone.'),
            ...historyWindowArgs,
          },
          async (args) =>
            historyText(
              db,
              {
                actor: agentId,
                scope: 'fleet',
                ...(args.agent_id !== undefined && { agentId: args.agent_id }),
              },
              args,
            ),
        )
      : tool(
          'my_history',
          'Your own runs, reports, and eval verdicts, straight from the manager\'s database. Answer "what did you do / how did it go?" from this, never from memory.',
          historyWindowArgs,
          async (args) => historyText(db, { actor: agentId, scope: 'self' }, args),
        );

  return [
    historyTool,
    tool(
      'memory_query',
      [
        'Ask your long-term memory a natural-language question ("what do we know about X?") — SPEC §16 dialectic query.',
        'Works against the honcho backend; with file memory it points you at your MEMORY.md notebook instead.',
      ].join(' '),
      {
        question: z.string().min(1).describe('What to ask your memory.'),
      },
      async (args) => {
        try {
          const rows = await db.select().from(agents).where(eq(agents.id, agentId));
          const row = rows[0];
          if (!row) return text(`agent "${agentId}" not found`, true);
          const def = agentDefinitionSchema.parse(row.definition);
          const answer = await deps.memory.query(agentId, def.memory, args.question);
          return text(answer === '' ? '(memory has no answer to that)' : answer);
        } catch (err) {
          return errText(err);
        }
      },
    ),
    tool(
      'run_workflow',
      'Run one of your workflows NOW as a real, durable background run (the manager will check and report it). Call this when the user asks you to do your job. The user message is passed to the run as its trigger payload.',
      {
        workflow_id: z
          .string()
          .optional()
          .describe('Which workflow to run. Omit to use your first chat-triggerable workflow.'),
        message: z.string().describe("The user's request, passed as the run's trigger payload."),
      },
      async (args) => {
        const rows = await db.select().from(agents).where(eq(agents.id, agentId));
        const row = rows[0];
        if (!row) return text(`agent "${agentId}" not found`, true);
        // /pause must stop chat-triggered work too (SPEC §8/§9 kill switch).
        if (row.state !== 'active') {
          return text(
            `agent "${agentId}" is ${row.state} — workflows cannot run until it is resumed (/resume in its topic)`,
            true,
          );
        }
        const def = agentDefinitionSchema.parse(row.definition);
        const chatWorkflows = def.workflows.filter((w) =>
          w.triggers.some((t) => t.type === 'chat'),
        );
        const workflow =
          args.workflow_id !== undefined
            ? def.workflows.find((w) => w.id === args.workflow_id)
            : chatWorkflows[0];
        if (!workflow) {
          return text(
            args.workflow_id !== undefined
              ? `workflow "${args.workflow_id}" does not exist on ${agentId}`
              : `no workflow on ${agentId} has a chat trigger`,
            true,
          );
        }
        if (!workflow.triggers.some((t) => t.type === 'chat')) {
          return text(`workflow "${workflow.id}" has no chat trigger — it cannot be run from chat`, true);
        }
        try {
          const runId = await enqueueRun(
            { db, notifier, send },
            {
              agentId,
              workflowId: workflow.id,
              trigger: { type: 'chat', payload: args.message },
            },
          );
          return text(
            `Queued run ${String(runId)} of workflow "${workflow.id}". The manager will post its report in this topic when it finishes.`,
          );
        } catch (err) {
          return text(
            `Could not queue workflow "${workflow.id}": ${err instanceof Error ? err.message : String(err)}`,
            true,
          );
        }
      },
    ),
    tool(
      'get_my_definition',
      'Your full agent definition (goal, workflows, triggers, evals, report catalog) — the source of truth about you. Answer "what do you do / when do you run?" from this, and read it before any edit.',
      {},
      async () => {
        const record = await deps.engine().getAgent(agentId);
        if (!record) return text(`agent "${agentId}" not found`, true);
        return text(JSON.stringify(record, null, 2));
      },
    ),
    tool(
      'edit_my_definition',
      [
        'Apply a validated patch to your own definition (or, via agent_id, to an agent in your allowed_targets — the engine enforces permissions).',
        'FLOW: state the exact change to the user first ("change the schedule to 8am → cron 0 8 * * *"), apply only after they confirm.',
        'Invalid patches are refused with exact errors — fix only what they name and retry.',
      ].join(' '),
      {
        agent_id: z
          .string()
          .optional()
          .describe('Target agent. Omit to edit yourself; others must be in your allowed_targets.'),
        patch: patchArg,
      },
      async (args) => {
        const target = args.agent_id ?? agentId;
        try {
          const record = await deps
            .engine()
            .editAgent(target, args.patch, { actor: { kind: 'agent', id: agentId } });
          return text(
            `Edit applied to "${target}" — definition validated, SOUL.md regenerated, triggers reconciled.\n${JSON.stringify(record.definition, null, 2)}`,
          );
        } catch (err) {
          return errText(err);
        }
      },
    ),
    tool(
      'propose',
      [
        'File a proposal for a HUMAN to approve with one tap in #General (SPEC §17). Use it for changes you may not apply yourself: edits to agents outside your allowed_targets, or a whole new agent.',
        'kind "edit" needs target_agent_id + patch; kind "new_agent" needs definition. Never propose eval criteria — evals are human-authored.',
      ].join(' '),
      {
        kind: z.enum(['edit', 'new_agent']),
        target_agent_id: z.string().optional().describe('The agent an "edit" proposal changes.'),
        patch: patchArg.optional(),
        definition: definitionArg.optional(),
        rationale: z.string().optional().describe('Why — shown to the human with the proposal.'),
      },
      async (args) => {
        try {
          if (args.kind === 'edit') {
            if (args.target_agent_id === undefined || args.patch === undefined) {
              return text('an "edit" proposal needs target_agent_id and patch', true);
            }
            return text(
              await fileProposal(
                { db, postGeneral },
                {
                  authorAgent: agentId,
                  kind: 'edit',
                  body: {
                    target: args.target_agent_id,
                    patch: args.patch,
                    ...(args.rationale !== undefined && { rationale: args.rationale }),
                  },
                },
              ),
            );
          }
          if (args.definition === undefined) {
            return text('a "new_agent" proposal needs definition', true);
          }
          return text(
            await fileProposal(
              { db, postGeneral },
              {
                authorAgent: agentId,
                kind: 'new_agent',
                body: {
                  definition: args.definition,
                  ...(args.rationale !== undefined && { rationale: args.rationale }),
                },
              },
            ),
          );
        } catch (err) {
          return errText(err);
        }
      },
    ),
  ] as unknown as SdkMcpToolDefinition[];
}

export function createChatToolsFactory(
  deps: ChatToolsDeps,
): (agentId: string) => SdkMcpToolDefinition[] {
  return (agentId: string): SdkMcpToolDefinition[] =>
    agentId === KERNEL_AGENT_ID ? kernelTools(deps) : agentTools(deps, agentId);
}

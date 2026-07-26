import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

// SPEC §4 — all persistent state. Files live on the volume, not here.

export const agents = pgTable('agents', {
  id: text('id').primaryKey(), // slug
  definition: jsonb('definition').notNull(), // full agent definition (SPEC §5) — THE source of truth
  state: text('state', { enum: ['draft', 'active', 'paused', 'invalid'] })
    .notNull()
    .default('draft'),
  homeTopic: integer('home_topic'), // Telegram thread id; null until deployed
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const runs = pgTable(
  'runs',
  {
    id: serial('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    workflowId: text('workflow_id').notNull(),
    trigger: jsonb('trigger').notNull(), // { type, payload ref }
    status: text('status', {
      enum: ['queued', 'running', 'checking', 'judging', 'retrying', 'success', 'fail', 'killed'],
    })
      .notNull()
      .default('queued'),
    attemptCount: integer('attempt_count').notNull().default(0),
    chain: jsonb('chain').notNull().default([]), // array of upstream run ids
    // enqueue time — boot reconciliation ages queued runs by it (started_at
    // is null until Arm claims the row)
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }),
    transcriptPath: text('transcript_path'),
    error: text('error'),
  },
  (t) => [index('runs_agent_idx').on(t.agentId), index('runs_status_idx').on(t.status)],
);

export const attempts = pgTable(
  'attempts',
  {
    id: serial('id').primaryKey(),
    runId: integer('run_id')
      .notNull()
      .references(() => runs.id),
    index: integer('index').notNull(),
    sessionRef: text('session_ref'),
    output: jsonb('output'), // summary
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [index('attempts_run_idx').on(t.runId)],
);

export const reports = pgTable(
  'reports',
  {
    id: serial('id').primaryKey(),
    runId: integer('run_id')
      .notNull()
      .references(() => runs.id),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    workflowId: text('workflow_id').notNull(),
    type: text('type').notNull(),
    status: text('status', { enum: ['success', 'partial', 'fail'] }).notNull(),
    text: text('text').notNull(),
    artifacts: jsonb('artifacts').notNull().default([]), // paths
    metrics: jsonb('metrics'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('reports_agent_idx').on(t.agentId)],
);

export const verdicts = pgTable(
  'verdicts',
  {
    id: serial('id').primaryKey(),
    runId: integer('run_id')
      .notNull()
      .references(() => runs.id),
    attemptIndex: integer('attempt_index').notNull(),
    evalId: text('eval_id').notNull(),
    kind: text('kind', { enum: ['script', 'agent'] }).notNull(),
    pass: boolean('pass').notNull(),
    retry: boolean('retry').notNull(),
    steering: text('steering'),
    costUsd: numeric('cost_usd', { precision: 12, scale: 6 }),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('verdicts_run_idx').on(t.runId)],
);

export const events = pgTable('events', {
  id: serial('id').primaryKey(),
  sourceAgent: text('source_agent')
    .notNull()
    .references(() => agents.id),
  workflowId: text('workflow_id').notNull(),
  on: text('on', { enum: ['report.success', 'report.partial', 'report.fail'] }).notNull(),
  reportId: integer('report_id')
    .notNull()
    .references(() => reports.id),
  routed: jsonb('routed').notNull().default([]), // downstream run ids
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});

export const sessions = pgTable(
  'sessions',
  {
    id: serial('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id),
    telegramThreadId: integer('telegram_thread_id').notNull(),
    substrateSessionRef: text('substrate_session_ref'),
    active: boolean('active').notNull().default(true),
    lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
  },
  (t) => [index('sessions_agent_thread_idx').on(t.agentId, t.telegramThreadId)],
);

export const proposals = pgTable('proposals', {
  id: serial('id').primaryKey(),
  authorAgent: text('author_agent')
    .notNull()
    .references(() => agents.id),
  kind: text('kind', { enum: ['edit', 'new_agent'] }).notNull(),
  body: jsonb('body').notNull(),
  status: text('status', { enum: ['open', 'approved', 'rejected', 'applied'] })
    .notNull()
    .default('open'),
  at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
});

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
});

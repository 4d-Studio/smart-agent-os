import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { loadEnv } from './config.js';
import { createDb } from './db/client.js';
import { agents, reports } from './db/schema.js';
import { agentDefinitionSchema } from './engine/definition.js';
import { writeSoul } from './engine/soul.js';
import { NoopNotifier } from './notify/noop.js';
import { enqueueRun } from './runner/enqueue.js';
import { inngest } from './runner/inngest.js';
import { MOCK_SCENARIO_FILE } from './substrate/registry.js';

// CI smoke driver (BUGS #33): run via `npm run smoke:run` INSIDE the server
// container after boot + inngest sync. It creates a throwaway agent on the
// mock substrate, enqueues a run directly (bypassing Telegram), and asserts
// the pipeline recorded a success report — engine → runner → Record, end to
// end, in the real image. A boot-log-only smoke hid a P0 (missing claude
// binary, BUGS #16); this can't.

const AGENT_ID = 'ci-smoke';
const WORKFLOW_ID = 'say-ok';
const TIMEOUT_MS = 120_000;

const env = loadEnv();
const db = createDb(env.databaseUrl);

async function fail(message: string): Promise<never> {
  console.error(`[smoke] FAIL — ${message}`);
  await db.$client.end().catch(() => undefined);
  process.exit(1);
}

const def = agentDefinitionSchema.parse({
  id: AGENT_ID,
  goal: {
    statement: 'Prove the pipeline records a run end to end inside the deployed container.',
    serves: 'CI',
    out_of_scope: 'Everything else.',
  },
  reports: [{ type: 'smoke_result', description: 'CI smoke outcome.' }],
  workflows: [
    {
      id: WORKFLOW_ID,
      description: 'Emit a canned message via the mock substrate.',
      triggers: [{ type: 'chat' }],
      harness: { substrate: 'mock' },
      job: { instructions: 'Say ok.', output_contract: { kind: 'message' } },
      report: { type: 'smoke_result' },
    },
  ],
});

// Scenario for the server's mock substrate (loaded lazily on its first use,
// which happens when the pipeline executes — after this write).
await writeFile(
  join(env.dataDir, MOCK_SCENARIO_FILE),
  JSON.stringify({
    name: 'ci-smoke',
    steps: [{ call: 'execute', agentId: AGENT_ID, behavior: { kind: 'output', output: 'smoke ok' } }],
  }),
);

await db
  .insert(agents)
  .values({ id: AGENT_ID, definition: def, state: 'active' })
  .onConflictDoUpdate({ target: agents.id, set: { definition: def, state: 'active' } });
await writeSoul(env.dataDir, def);

// The event goes to the same self-hosted Inngest the server synced with
// (INNGEST_BASE_URL/INNGEST_EVENT_KEY env), which calls back into the server.
const runId = await enqueueRun(
  { db, notifier: new NoopNotifier(), send: (event) => inngest.send(event) },
  { agentId: AGENT_ID, workflowId: WORKFLOW_ID, trigger: { type: 'chat', payload: 'ci smoke' } },
).catch(async (err: unknown) => fail(`enqueue failed: ${err instanceof Error ? err.message : String(err)}`));

console.log(`[smoke] enqueued run ${String(runId)}; waiting for the pipeline to record…`);

const deadline = Date.now() + TIMEOUT_MS;
for (;;) {
  const rows = await db.select().from(reports).where(eq(reports.runId, runId));
  const report = rows[0];
  if (report) {
    if (report.status !== 'success') {
      await fail(`report recorded with status "${report.status}": ${report.text}`);
    }
    console.log(`[smoke] OK — run ${String(runId)} recorded a success report (id ${String(report.id)})`);
    await db.$client.end();
    process.exit(0);
  }
  if (Date.now() > deadline) {
    await fail(`no report recorded within ${String(TIMEOUT_MS / 1000)}s (run ${String(runId)})`);
  }
  await sleep(2000);
}

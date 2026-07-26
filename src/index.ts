import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { count, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Bot } from 'grammy';
import { serve } from 'inngest/node';
import { registerBotHandlers } from './bot/bot.js';
import { registerCeoOfferCallback } from './bot/ceo-offer.js';
import { createChatToolsFactory } from './bot/chat-tools.js';
import { kernelSystemPrompt } from './bot/kernel.js';
import { TelegramNotifier } from './bot/notifier.js';
import {
  createGeneralPoster,
  registerProposalCallbacks,
  reprocessApprovedProposals,
} from './bot/proposals.js';
import { getSetting, loadEnv, setSetting } from './config.js';
import { createDb } from './db/client.js';
import { agents } from './db/schema.js';
import { seedSettings } from './db/seed.js';
import { agentDefinitionSchema } from './engine/definition.js';
import { createEngine } from './engine/engine.js';
import { soulPath } from './engine/soul.js';
import { createMemoryService } from './memory/index.js';
import type { MemoryChoice, MemoryMessage } from './memory/types.js';
import type { RunnerDeps } from './runner/deps.js';
import { createRunnerFunctions, inngest } from './runner/inngest.js';
import { killAgentRuns, LiveRunRegistry } from './runner/kill.js';
import { reconcileStaleRuns } from './runner/reconcile.js';
import { ChatSessionManager, KERNEL_AGENT_ID } from './sessions/manager.js';
import { ClaudeCodeSubstrate } from './substrate/claude-code/adapter.js';
import { createSubstrateProvider } from './substrate/registry.js';
import {
  linkSkillsForClaude,
  mcpConfigPath,
  seedMcpConfig,
  seedShared,
  seedSkills,
  skillsPointer,
} from './volume/seed.js';

const READY_MARKER = '/tmp/smart-agent-os.ready';
const SYNCED_MARKER = '/tmp/smart-agent-os.synced';

// The markers survive a crashed process inside a still-running container
// (compose restarts node, not the container), so a crash-looping server would
// read healthy from the previous boot's files. Remove them FIRST — before
// migrate — so health reflects THIS boot (BUGS #64).
await rm(READY_MARKER, { force: true });
await rm(SYNCED_MARKER, { force: true });

// Boot: migrate → seed (settings + volume) → reconcile stale runs → bot (long
// polling) + runner (Inngest serve + sync). Migrations run programmatically so
// a fresh `compose up` works with no CLI step (drizzle/ ships in the image).
const env = loadEnv();
const db = createDb(env.databaseUrl);
await migrate(db, { migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)) });
await seedSettings(db);

// SPEC §14/§4 — starter skills + shared MCP config + the shared/ reference
// library onto the volume (copy-if-absent), plus the claude-config symlink
// that makes every substrate session discover the shared skills natively.
// Seeding failures crash-loop with no hint otherwise (BUGS #67): fail loud
// but explained.
try {
  const seededSkills = await seedSkills(env.dataDir);
  const seededMcp = await seedMcpConfig(env.dataDir);
  const seededShared = await seedShared(env.dataDir);
  const linkedSkills = await linkSkillsForClaude(env.dataDir);
  console.log(
    `smart-agent-os: volume seeded — skills: ${seededSkills.length > 0 ? seededSkills.join(', ') : 'none new'}; mcp.json ${seededMcp ? 'seeded' : 'already present'}; shared/ ${seededShared ? 'created' : 'already present'}; claude skills link ${linkedSkills ? 'created' : 'already present'}.`,
  );
} catch (err) {
  console.error(
    `smart-agent-os: FATAL — seeding the data volume at ${env.dataDir} failed. This is usually a volume permissions problem: the container runs as user "node", so the mounted volume (SMART_OS_DATA) must be writable by it (e.g. chown the host dir, or recreate the named volume).`,
    err,
  );
  process.exit(1);
}

// SPEC §16 — one memory service for sessions, runner, and the memory_query
// chat tool; per-agent backend choice with the fleet default from settings.
const memory = createMemoryService({
  dataDir: env.dataDir,
  defaultBackend: () => getSetting(db, 'memory.default_backend'),
  ...(env.honchoApiKey !== undefined && { honchoApiKey: env.honchoApiKey }),
});
async function memoryChoiceFor(agentId: string): Promise<MemoryChoice> {
  const rows = await db.select().from(agents).where(eq(agents.id, agentId));
  const parsed = rows[0] ? agentDefinitionSchema.safeParse(rows[0].definition) : undefined;
  return parsed?.success ? parsed.data.memory : 'default';
}

// --- Telegram bot + notifier -------------------------------------------------
const bot = new Bot(env.telegramBotToken);
const getGroupId = async (): Promise<number | null> => await getSetting(db, 'telegram.group_id');
const setGroupId = (id: number): Promise<void> => setSetting(db, 'telegram.group_id', id);
const notifier = new TelegramNotifier(bot.api, getGroupId);
notifier.startTicker();

// --- Substrates --------------------------------------------------------------
// The tools need the engine, the engine's kill switch needs the substrate, the
// substrate carries the tools — resolved with a lazy getter (handlers only
// call it at tool-call time, long after boot finished wiring).
const postGeneral = createGeneralPoster(bot.api, getGroupId);
const claudeCode = new ClaudeCodeSubstrate({
  dataDir: env.dataDir,
  // SPEC §14: the shared MCP servers, mounted into every session.
  mcpConfigPath: mcpConfigPath(env.dataDir),
  ...(env.anthropicApiKey !== undefined && { anthropicApiKey: env.anthropicApiKey }),
  ...(env.litellmBaseUrl !== undefined &&
    env.litellmMasterKey !== undefined && {
      litellm: { baseUrl: env.litellmBaseUrl, masterKey: env.litellmMasterKey },
    }),
  chatToolsFor: createChatToolsFactory({
    db,
    dataDir: env.dataDir,
    send: (event) => inngest.send(event),
    notifier,
    engine: () => engine,
    postGeneral,
    memory,
  }),
});

// --- Runner + engine ---------------------------------------------------------
const deps: RunnerDeps = {
  db,
  dataDir: env.dataDir,
  notifier,
  substrateFor: createSubstrateProvider(env.dataDir, claudeCode),
  registry: new LiveRunRegistry(),
  // Record routes report events to downstream agent_event workflows (SPEC §11).
  send: (event) => inngest.send(event),
  // SPEC §16: context() in Assemble, ingest() after Record.
  memory,
};
const engine = createEngine({
  db,
  dataDir: env.dataDir,
  notifier,
  // SPEC §9 kill switch: cancel queued + live runs, then make sure any
  // still-running claude CLI processes are actually dead (they may not have a
  // sessionRef yet, so the registry alone can't reach them).
  killRuns: async (agentId) => {
    await killAgentRuns(deps, agentId);
    claudeCode.killAgentProcesses(agentId);
  },
});

// Runs stranded non-terminal by a crash before this boot must not lie in
// /status forever — reconcile anything older than runner.stale_run_minutes.
await reconcileStaleRuns(deps).catch((err: unknown) => {
  console.error('boot reconciliation failed (continuing — runs may look stale):', err);
});

// --- Sessions ----------------------------------------------------------------
const sessions = new ChatSessionManager({
  db,
  substrate: claudeCode,
  // Base prompt (kernel persona or SOUL.md) + the shared-skills pointer
  // (SPEC §14). The kernel prompt is onboarding-aware: with zero agents it
  // runs the SPEC §17 first-contact flow.
  systemPromptFor: async (agentId) => {
    let base: string;
    if (agentId === KERNEL_AGENT_ID) {
      const rows = await db.select({ n: count() }).from(agents);
      base = kernelSystemPrompt({ agentCount: rows[0]?.n ?? 0 });
    } else {
      base = await readFile(soulPath(env.dataDir, agentId), 'utf8');
    }
    return `${base}\n\n${await skillsPointer(env.dataDir)}`;
  },
  idleReleaseMinutes: () => getSetting(db, 'session.idle_release_minutes'),
  // SPEC §16: context at open, ingest at /new + idle release. The kernel is
  // not an agent row and keeps no OS-managed memory.
  memory: {
    context: async (agentId) =>
      agentId === KERNEL_AGENT_ID ? '' : memory.context(agentId, await memoryChoiceFor(agentId)),
    ingest: async (agentId, messages: MemoryMessage[]) => {
      if (agentId === KERNEL_AGENT_ID) return;
      await memory.ingest(agentId, await memoryChoiceFor(agentId), messages);
    },
  },
});
sessions.start();

registerBotHandlers(bot, { db, engine, sessions, getGroupId, setGroupId });
// One-tap approvals (SPEC §17): proposal Approve/Reject + the CEO offer button.
registerProposalCallbacks(bot, { db, engine, postGeneral });
registerCeoOfferCallback(bot, { engine });

// Proposals stranded in 'approved' by a crash between claim and apply are
// re-processed idempotently at boot (BUGS #65).
await reprocessApprovedProposals({ db, engine, postGeneral }).catch((err: unknown) => {
  console.error('boot proposal reprocessing failed (continuing):', err);
});

// --- Serve Inngest + sync with the self-hosted container ---------------------
const port = 3000;
const servePath = '/api/inngest';
const functions = createRunnerFunctions(deps);
const server = createServer(
  serve({
    client: inngest,
    functions,
    servePath,
    // The URL the inngest container uses to reach us (compose service name).
    serveOrigin: process.env.INNGEST_SERVE_HOST ?? `http://localhost:${String(port)}`,
  }),
);
server.listen(port);

let shuttingDown = false;

// A PUT against our own serve endpoint pushes the app + function config to the
// self-hosted inngest server (INNGEST_BASE_URL). Retries FOREVER with capped
// backoff — without a sync, cron/event runs never fire, so giving up would be
// a silent brick. /tmp/smart-agent-os.synced marks the first success.
async function syncInngest(): Promise<void> {
  let delayMs = 2000;
  for (let attempt = 1; !shuttingDown; attempt++) {
    try {
      const res = await fetch(`http://localhost:${String(port)}${servePath}`, { method: 'PUT' });
      if (res.ok) {
        console.log(`smart-agent-os: inngest app synced (attempt ${String(attempt)})`);
        await writeFile(SYNCED_MARKER, new Date().toISOString());
        return;
      }
      if (attempt === 1 || attempt % 10 === 0) {
        console.warn(`inngest sync attempt ${String(attempt)}: HTTP ${String(res.status)} — retrying`);
      }
    } catch (err) {
      if (attempt === 1 || attempt % 10 === 0) {
        console.warn(`inngest sync attempt ${String(attempt)} failed — retrying:`, err);
      }
    }
    await sleep(delayMs);
    delayMs = Math.min(delayMs * 2, 60_000);
  }
}
void syncInngest();

// Long polling, restarted with backoff if it dies: a transient Telegram error
// must not leave the bot silently dead. 401 (bad token) and 409 (another
// getUpdates consumer) are config problems — log loudly, retry slowly.
async function runBotForever(): Promise<void> {
  let backoffMs = 5_000;
  for (;;) {
    try {
      await bot.start({
        onStart: () => {
          backoffMs = 5_000;
          console.log('smart-agent-os: telegram bot polling');
        },
      });
      return; // bot.stop() during shutdown resolves start()
    } catch (err) {
      if (shuttingDown) return;
      const code = (err as { error_code?: number }).error_code;
      if (code === 401 || code === 409) {
        console.error(
          `telegram polling failed with ${String(code)} (${code === 401 ? 'bad TELEGRAM_BOT_TOKEN' : 'another process is polling this bot'}) — retrying in 60s`,
          err,
        );
        await sleep(60_000);
      } else {
        console.error(`telegram polling died — restarting in ${String(backoffMs)}ms:`, err);
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 60_000);
      }
    }
  }
}
void runBotForever();

// --- Shutdown ----------------------------------------------------------------
// node is PID 1 in the container (compose sets init: true so signals arrive
// and zombies reap): stop polling, kill live substrate processes, close the
// server, exit 0 — `docker compose stop` must be fast and leave no orphans.
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`smart-agent-os: ${signal} received — shutting down`);
  const hardExit = setTimeout(() => {
    console.error('shutdown timed out after 8s — exiting anyway');
    process.exit(1);
  }, 8_000);
  hardExit.unref();
  void (async () => {
    await bot.stop().catch((err: unknown) => {
      console.error('bot stop failed:', err);
    });
    sessions.stop();
    notifier.stopTicker();
    claudeCode.killAllProcesses();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await db.$client.end().catch((err: unknown) => {
      console.error('db pool end failed:', err);
    });
    console.log('smart-agent-os: shutdown complete');
    process.exit(0);
  })();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Ready = migrations applied, settings seeded, stale runs reconciled, HTTP
// serving. Kept at boot (not gated on bot/inngest) because both can be
// legitimately degraded (e.g. CI smoke's dummy token) while the server is
// still useful; first successful inngest sync writes the .synced marker.
await writeFile(READY_MARKER, new Date().toISOString());
console.log(
  `smart-agent-os: ready — migrations applied, settings seeded, bot polling, runner serving Inngest functions on :${String(port)}, data dir ${env.dataDir}.`,
);

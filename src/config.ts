import { eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { settings } from './db/schema.js';
import type { MemoryBackendName } from './memory/types.js';

// SPEC §3.1 — environment
export interface Env {
  anthropicApiKey?: string;
  openrouterApiKey?: string;
  telegramBotToken: string; // loadEnv throws without it
  honchoApiKey?: string;
  dataDir: string; // SMART_OS_DATA, default /data
  databaseUrl: string;
  litellmBaseUrl?: string; // LiteLLM sidecar base URL (SPEC §2 — non-Claude models)
  litellmMasterKey?: string;
}

// Compose passes optional vars as ${VAR:-}, so "" means unset — everywhere.
function present(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const anthropicApiKey = present(source.ANTHROPIC_API_KEY);
  const openrouterApiKey = present(source.OPENROUTER_API_KEY);
  if (!anthropicApiKey && !openrouterApiKey) {
    throw new Error('ANTHROPIC_API_KEY (or OPENROUTER_API_KEY) is required');
  }
  const telegramBotToken = present(source.TELEGRAM_BOT_TOKEN);
  if (!telegramBotToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is required');
  }
  const honchoApiKey = present(source.HONCHO_API_KEY);
  const litellmBaseUrl = present(source.LITELLM_BASE_URL);
  const litellmMasterKey = present(source.LITELLM_MASTER_KEY);
  return {
    ...(anthropicApiKey !== undefined && { anthropicApiKey }),
    ...(openrouterApiKey !== undefined && { openrouterApiKey }),
    telegramBotToken,
    ...(honchoApiKey !== undefined && { honchoApiKey }),
    dataDir: present(source.SMART_OS_DATA) ?? '/data',
    databaseUrl:
      present(source.DATABASE_URL) ?? 'postgres://smartos:smartos@localhost:5432/smartos',
    ...(litellmBaseUrl !== undefined && { litellmBaseUrl }),
    ...(litellmMasterKey !== undefined && { litellmMasterKey }),
  };
}

// Annotated so the setting's type is the backend union, not the literal 'file'.
const memoryDefaultBackend: MemoryBackendName = 'file';

// SPEC §3.2 — master settings defaults. Nothing else in the codebase hardcodes these.
export const SETTINGS_DEFAULTS = {
  'router.max_chain_depth': 5,
  'router.max_wakes_per_agent_per_hour': 10,
  'runner.infra_retries': 2,
  'runner.max_steered_rewrites': 2,
  'runner.cost_tripwire_multiplier': 3,
  // non-terminal runs older than this at boot are reconciled to fail
  'runner.stale_run_minutes': 120,
  'eval.calibration_runs': 10,
  'session.idle_release_minutes': 30,
  // max seconds a chat reply may take before the bot answers with an error note
  'session.chat_timeout_seconds': 300,
  // transcripts + materialized eval outputs older than this are deleted by the
  // hourly cleanup pass (unbounded volume growth otherwise)
  'storage.transcript_retention_days': 30,
  // fleet default for agents with `memory: default` (SPEC §16)
  'memory.default_backend': memoryDefaultBackend,
  'telegram.general_topic_pings': true,
  // The forum supergroup this deployment adopted (SPEC §8) — set on first
  // message in a forum group, null until then. Not user-tunable by hand.
  'telegram.group_id': null as number | null,
} as const satisfies Record<string, unknown>;

export type SettingKey = keyof typeof SETTINGS_DEFAULTS;

type Db = NodePgDatabase<Record<string, unknown>>;

export async function getSetting<K extends SettingKey>(
  db: Db,
  key: K,
): Promise<(typeof SETTINGS_DEFAULTS)[K]> {
  const rows = await db.select().from(settings).where(eq(settings.key, key));
  const row = rows[0];
  if (!row) return SETTINGS_DEFAULTS[key];
  return row.value as (typeof SETTINGS_DEFAULTS)[K];
}

export async function setSetting(db: Db, key: SettingKey, value: unknown): Promise<void> {
  await db
    .insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
}

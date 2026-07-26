import { SETTINGS_DEFAULTS } from '../config.js';
import { createDb } from './client.js';
import { settings } from './schema.js';

// Seed the settings table with SPEC §3.2 defaults. Idempotent: never
// overwrites values the user has changed. Null defaults (e.g.
// telegram.group_id, "unset until adopted") are not seeded — the value
// column is NOT NULL, and getSetting already falls back to the in-code
// default when no row exists.
export async function seedSettings(db: ReturnType<typeof createDb>): Promise<void> {
  const rows = Object.entries(SETTINGS_DEFAULTS)
    .filter(([, value]) => value !== null)
    .map(([key, value]) => ({ key, value }));
  await db.insert(settings).values(rows).onConflictDoNothing();
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() ?? '')) {
  const db = createDb(
    process.env.DATABASE_URL ?? 'postgres://smartos:smartos@localhost:5432/smartos',
  );
  await seedSettings(db);
  console.log('settings seeded');
  process.exit(0);
}

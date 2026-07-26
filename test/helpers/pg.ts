import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDb, type Db } from '../../src/db/client.js';
import { seedSettings } from '../../src/db/seed.js';

export interface TestDb {
  db: Db;
  stop: () => Promise<void>;
}

// One disposable Postgres per test file (files run in parallel workers), with
// the real drizzle migrations + settings seed applied.
export async function startTestDb(): Promise<TestDb> {
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer(
    'postgres:16-alpine',
  ).start();
  const db = createDb(container.getConnectionUri());
  await migrate(db, {
    migrationsFolder: fileURLToPath(new URL('../../drizzle', import.meta.url)),
  });
  await seedSettings(db);
  return {
    db,
    stop: async () => {
      await db.$client.end();
      await container.stop();
    },
  };
}

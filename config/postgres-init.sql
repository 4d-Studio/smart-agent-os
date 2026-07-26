-- Runs once on a fresh postgres volume (docker-entrypoint-initdb.d).
-- Inngest gets its own database so drizzle migrations on `smartos`
-- never collide with inngest-managed tables.
CREATE DATABASE inngest OWNER smartos;

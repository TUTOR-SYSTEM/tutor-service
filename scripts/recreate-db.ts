#!/usr/bin/env bun
/**
 * Drop the tables + enums that tutor-service owns, re-apply its migrations, seed test users.
 *
 * DESTRUCTIVE. The database is shared by all 4 services, so only objects created by the tutor
 * migrations (everything except 0_init) are dropped; `users` / `grades` must already exist.
 * Refuses to run when NODE_ENV=production or against a host other than this machine, and requires
 * the exact database name as `--confirm=<name>`.
 *
 * Usage: bun scripts/recreate-db.ts --confirm=<database name>
 */
import 'dotenv/config';
import { createPrisma } from './lib/prisma';
import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function resolveDatabaseUrl(): string {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) return databaseUrl;

  const host = process.env.POSTGRES_HOST?.trim() || 'localhost';
  const port = process.env.POSTGRES_PORT?.trim() || '5433';
  const db = process.env.POSTGRES_DB?.trim() || 'backends_db';
  const user = process.env.POSTGRES_USER?.trim() || 'postgres';
  const password = process.env.POSTGRES_PASSWORD?.trim() || 'postgres';

  const url = new URL(`postgres://${host}:${port}/${db}`);
  url.username = user;
  url.password = password;
  return url.toString();
}

/** Database name from the URL (never the URL itself: it carries the password). */
function databaseName(url: string): string {
  return new URL(url).pathname.replace(/^\//, '');
}

function assertSafeToRecreate(url: string): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('recreate-db refuses to run when NODE_ENV=production');
  }
  const host = new URL(url).hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
    throw new Error(`recreate-db only runs against a local database, not "${host}"`);
  }
  const dbName = databaseName(url);
  const confirmArg = process.argv.find((arg) => arg.startsWith('--confirm='));
  const confirmed = confirmArg?.slice('--confirm='.length);
  if (!dbName || confirmed !== dbName) {
    // the expected value is not echoed: the operator has to know which database this is
    throw new Error('recreate-db drops data. Re-run with --confirm=<database name> to proceed');
  }
}

/** Tables, enums and migration names that belong to tutor-service (all folders but 0_init). */
function tutorObjects(dir = join(__dirname, '../prisma/migrations')) {
  const migrations = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== '0_init')
    .map((entry) => entry.name);
  const sql = migrations.map((name) => readFileSync(join(dir, name, 'migration.sql'), 'utf8'));
  const names = (pattern: RegExp) => [
    ...new Set(sql.flatMap((text) => [...text.matchAll(pattern)].map((match) => match[1]))),
  ];
  // user-service's objects. ( is served by third-service but created by these
  // migrations, so it has to be dropped with the rest.)
  const shared = new Set(['users', 'grades', 'user_role', 'gender']);
  return {
    migrations,
    tables: names(/CREATE TABLE (?:IF NOT EXISTS )?(?:"public"\.)?"(\w+)"/g).filter(
      (name) => !shared.has(name),
    ),
    enums: names(/CREATE TYPE (?:"public"\.)?"(\w+)" AS ENUM/g).filter((name) => !shared.has(name)),
  };
}

async function main(): Promise<void> {
  const url = resolveDatabaseUrl();
  assertSafeToRecreate(url);
  console.log(`Recreating database "${databaseName(url)}"…`);
  const prisma = createPrisma();

  const [{ ready }] = await prisma.$queryRaw<{ ready: boolean }[]>`
    SELECT to_regclass('public.users') IS NOT NULL AND to_regclass('public.grades') IS NOT NULL
      AS ready`;
  if (!ready) {
    throw new Error('users/grades are missing: run the user-service migrations first');
  }

  const { migrations, tables, enums } = tutorObjects();
  // identifiers come from the migration files in this repo, never from user input
  for (const table of tables) {
    await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS "${table}" CASCADE`);
  }
  for (const name of enums) {
    await prisma.$executeRawUnsafe(`DROP TYPE IF EXISTS "${name}" CASCADE`);
  }
  console.log(`  Dropped ${tables.length} table(s), ${enums.length} enum(s)`);

  const [{ history }] = await prisma.$queryRaw<{ history: boolean }[]>`
    SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS history`;
  let baselined = false;
  if (history) {
    for (const name of migrations) {
      await prisma.$executeRaw`DELETE FROM _prisma_migrations WHERE migration_name = ${name}`;
    }
    const rows = await prisma.$queryRaw<unknown[]>`
      SELECT 1 FROM _prisma_migrations WHERE migration_name = '0_init' AND finished_at IS NOT NULL`;
    baselined = rows.length > 0;
  }
  await prisma.$disconnect();

  // Recreate the schema from the Prisma migrations
  console.log('\nApplying Prisma migrations…');
  const env = { ...process.env, DATABASE_URL: url };
  if (!baselined) {
    execSync('bunx prisma migrate resolve --applied 0_init', { stdio: 'inherit', env });
  }
  execSync('bunx prisma migrate deploy', { stdio: 'inherit', env });

  // Seed users
  console.log('\nSeeding users…');
  execSync('bun scripts/seed-user.ts', {
    env,
    stdio: 'inherit',
  });

  console.log('\nDone. Database recreated and seeded.');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});

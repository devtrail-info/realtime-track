// Test database helper: a fresh in-memory PostgreSQL (PGlite) per test file, with the task's SQL files applied.
//   const t = await createTestDb(new URL('./sql', import.meta.url));
//   beforeEach(() => t.reset());       // empty every table and restart the identity counters
//   after(() => t.close());
// `t.db` is a PGlite instance: `await t.db.query(sql, params)` gives `{ rows, affectedRows }`, and
// `t.db.transaction(async (tx) => { ... })` runs a transaction (commit on return, rollback on throw).
// The .sql files in the folder run in name order (001_schema.sql, 002_more.sql, ...).
// Published task repos depend on this file: add new helpers, never change existing ones.
import { PGlite } from '@electric-sql/pglite';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface TestDb {
  db: PGlite;
  /** Empties every table in the public schema (identities restart at 1). */
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function createTestDb(sqlDir: string | URL): Promise<TestDb> {
  const dir = typeof sqlDir === 'string' ? sqlDir : fileURLToPath(sqlDir);
  const db = new PGlite();
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(path.join(dir, name), 'utf8'));
  }

  async function reset(): Promise<void> {
    const { rows } = await db.query<{ name: string }>(
      "select quote_ident(tablename) as name from pg_tables where schemaname = 'public' order by tablename",
    );
    if (rows.length > 0) {
      await db.exec(`truncate table ${rows.map((r) => r.name).join(', ')} restart identity cascade`);
    }
  }

  return { db, reset, close: () => db.close() };
}

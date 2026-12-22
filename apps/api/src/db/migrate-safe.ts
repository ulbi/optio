/**
 * Safe migration runner that replaces Drizzle's built-in `migrate()`.
 *
 * Drizzle uses a watermark approach: it only applies migrations with a
 * `folderMillis` (from the journal `when` field) greater than the highest
 * `created_at` in `__drizzle_migrations`. This silently skips migrations
 * whose timestamps are lower than an already-applied migration — which
 * happens when switching from sequential prefixes (0001_, 0002_) to
 * unix-timestamp prefixes, because Drizzle assigned artificially high
 * `when` values to the old sequential entries.
 *
 * This module fixes two problems:
 *  1. **Out-of-order timestamps**: checks by hash, not watermark.
 *  2. **Multi-replica races**: uses a PostgreSQL advisory lock so only
 *     one pod runs migrations at a time.
 *
 * It also keeps the views over the runs table (`run-views.ts`) in step with
 * it: one pinned connection holds the session advisory lock and the lock
 * timeout while every pending migration runs in its own transaction, with
 * the views dropped and recreated around it. A failure rolls back only the
 * running migration; the next start resumes after the last committed one.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import type { Sql } from "postgres";
import type { Database } from "./client.js";
import { HAS_RUN_KINDS, RUN_VIEWS_CURRENT, RUN_VIEWS_SQL } from "./run-views.js";

interface MigrationEntry {
  sql: string[];
  folderMillis: number;
  hash: string;
}

const ADVISORY_LOCK_ID = 8_675_309; // arbitrary, unique to optio migrations
const MIGRATION_LOCK_TIMEOUT = "10s";

/**
 * Errors meaning the session behind the reserved connection is gone (socket
 * closed, backend killed). Queries sent to such a connection can crash the
 * process inside postgres.js, so after one no further query may touch it.
 */
const CONNECTION_LOST_CODES = new Set([
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECT_TIMEOUT",
  "PROTOCOL_SEQUENCE_TIMEOUT",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "57P01",
  "57P02",
  "57P03",
]);

function connectionLost(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && CONNECTION_LOST_CODES.has(code);
}

/** The items of a view statement's select list, trimmed. */
function selectList(stmt: string): { list: string[]; from: string } | null {
  const m = stmt.match(/SELECT([\s\S]*?)(\sFROM\s)/i);
  if (!m) return null;
  return {
    list: m[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    from: m[2],
  };
}

/** The source column of a select item (`"col"` or `"col" AS "alias"`), or null (`*`, expressions). */
function sourceColumn(item: string): string | null {
  const m = item.match(/^"([^"]+)"(?:\s+AS\s+"[^"]+")?$/i);
  return m ? m[1] : null;
}

/** The `tasks` columns a view statement selects (aliases are not columns). */
export function viewSourceColumns(stmt: string): string[] {
  const parsed = selectList(stmt);
  if (!parsed) return [];
  const names = new Set<string>();
  for (const item of parsed.list) {
    const col = sourceColumn(item);
    if (col) names.add(col);
  }
  return [...names];
}

/**
 * The view statement without the given source columns. A fresh install
 * remakes the views between every historical migration, before a later
 * migration has added a column the views select: the column is left out
 * until it exists, and nothing has to list which columns those are.
 */
export function withoutColumns(stmt: string, missing: string[]): string {
  if (missing.length === 0) return stmt;
  const parsed = selectList(stmt);
  if (!parsed) return stmt;
  const kept = parsed.list.filter((item) => {
    const col = sourceColumn(item);
    return !col || !missing.includes(col);
  });
  return stmt.replace(
    /SELECT([\s\S]*?)(\sFROM\s)/i,
    () => `SELECT ${kept.join(", ")}${parsed.from}`,
  );
}

/** The view columns the `tasks` table does not have yet. */
async function missingRunViewColumns(conn: Sql): Promise<string[]> {
  const rows = await conn.unsafe<{ column_name: string }[]>(`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'tasks'`);
  const present = new Set(rows.map((r) => r.column_name));
  const wanted = new Set(RUN_VIEWS_SQL.flatMap(viewSourceColumns));
  return [...wanted].filter((c) => !present.has(c));
}

/** Drop the run views if they are views (before the runs table, `workflow_runs` was a table). */
const DROP_RUN_VIEWS = `DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_views WHERE schemaname = current_schema() AND viewname = 'workflow_runs') THEN
    DROP VIEW "workflow_runs";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_views WHERE schemaname = current_schema() AND viewname = 'repo_tasks') THEN
    DROP VIEW "repo_tasks";
  END IF;
END $$`;

function readMigrations(migrationsFolder: string): MigrationEntry[] {
  const journalPath = `${migrationsFolder}/meta/_journal.json`;
  const journal = JSON.parse(fs.readFileSync(journalPath, "utf-8"));
  const migrations: MigrationEntry[] = [];

  for (const entry of journal.entries) {
    const filePath = `${migrationsFolder}/${entry.tag}.sql`;
    const query = fs.readFileSync(filePath, "utf-8");
    migrations.push({
      sql: query.split("--> statement-breakpoint"),
      folderMillis: entry.when,
      hash: crypto.createHash("sha256").update(query).digest("hex"),
    });
  }

  return migrations;
}

export async function migrateSafe(db: Database, migrationsFolder: string): Promise<number> {
  const migrations = readMigrations(migrationsFolder);

  let applied = 0;
  // One pinned connection carries the session advisory lock, the lock
  // timeout and every per-migration transaction; the lock ends with the
  // connection, so no pool query can land the lock state elsewhere.
  const conn = await db.$client.reserve();
  let timeoutSet = false;
  let locked = false;
  let dirty = false;
  try {
    await conn.unsafe(`SET lock_timeout = '${MIGRATION_LOCK_TIMEOUT}'`);
    timeoutSet = true;
    await conn.unsafe(`SELECT pg_advisory_lock(${ADVISORY_LOCK_ID})`);
    locked = true;

    await conn.unsafe(`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
    await conn.unsafe(`
      CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);

    // Get ALL applied hashes — not just the last one
    const rows = await conn.unsafe<{ hash: string }[]>(
      `SELECT hash FROM "drizzle"."__drizzle_migrations"`,
    );
    const appliedHashes = new Set(rows.map((r) => r.hash));

    for (const migration of migrations) {
      if (appliedHashes.has(migration.hash)) continue;

      await conn.unsafe("BEGIN");
      try {
        await conn.unsafe(DROP_RUN_VIEWS);
        for (const stmt of migration.sql) {
          const trimmed = stmt.trim();
          if (trimmed) await conn.unsafe(trimmed);
        }
        const [{ has }] = await conn.unsafe<{ has: boolean }[]>(HAS_RUN_KINDS);
        if (has) {
          await conn.unsafe(DROP_RUN_VIEWS);
          // A fresh install passes through historical migrations before new
          // run columns exist. Keep the intermediate views compatible until
          // the migration adding each column has run.
          const missing = await missingRunViewColumns(conn);
          for (const stmt of RUN_VIEWS_SQL) {
            await conn.unsafe(withoutColumns(stmt, missing));
          }
        }
        await conn`INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES (${migration.hash}, ${migration.folderMillis})`;
        await conn.unsafe("COMMIT");
      } catch (err) {
        await rollback(err);
        throw err;
      }

      applied++;
    }

    // The views' definition can change without a migration (run-views.ts).
    const [{ has: viewsHave }] = await conn.unsafe<{ has: boolean }[]>(HAS_RUN_KINDS);
    const [{ current }] = viewsHave
      ? await conn.unsafe<{ current: boolean }[]>(RUN_VIEWS_CURRENT)
      : [{ current: true }];
    if (!current) {
      await conn.unsafe("BEGIN");
      try {
        await conn.unsafe(DROP_RUN_VIEWS);
        for (const stmt of RUN_VIEWS_SQL) await conn.unsafe(stmt);
        await conn.unsafe("COMMIT");
      } catch (err) {
        await rollback(err);
        throw err;
      }
    }
  } finally {
    // Cleanup runs even after a failed migration so a live connection goes
    // back without the lock or the timeout. A connection known to be gone,
    // or whose cleanup fails, is not returned to the pool: the pool
    // reconnects it on demand, and releasing a dead one poisons it.
    if (!dirty && locked) {
      try {
        await conn.unsafe(`SELECT pg_advisory_unlock(${ADVISORY_LOCK_ID})`);
      } catch {
        dirty = true;
      }
    }
    if (!dirty && timeoutSet) {
      try {
        await conn.unsafe("RESET lock_timeout");
      } catch {
        dirty = true;
      }
    }
    if (!dirty) conn.release();
  }

  async function rollback(err: unknown): Promise<void> {
    if (connectionLost(err)) {
      dirty = true;
      return;
    }
    // The session is alive; a failed ROLLBACK leaves its state unknown, so
    // the connection must not go back to the pool either.
    try {
      await conn.unsafe("ROLLBACK");
    } catch {
      dirty = true;
    }
  }

  return applied;
}

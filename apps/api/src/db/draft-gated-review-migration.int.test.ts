import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import postgres, { type Sql } from "postgres";
import { startApiServer } from "../test-utils/e2e/api-server.js";
import { RUN_VIEWS_CURRENT } from "./run-views.js";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

const BEFORE = "1797800105_notify_chat";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type RepoColumn = {
  column_name: string;
  column_default: string | null;
  is_nullable: string;
  data_type: string;
};

async function databaseUrl(sql: Sql): Promise<string> {
  const admin = process.env.OPTIO_TEST_PG_URL;
  if (!admin) throw new Error("OPTIO_TEST_PG_URL fehlt");
  const [row] = (await sql`SELECT current_database() AS name`) as { name: string }[];
  const url = new URL(admin);
  url.pathname = `/${row.name}`;
  return url.toString();
}

async function waitForLockWaiter(observer: Sql, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [row] = (await observer`
      SELECT count(*)::int AS n
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND query ILIKE '%draft_gated_review%'`) as { n: number }[];
    if (row.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("migration never waited on the repos lock");
}

async function waitForQueryWaiter(observer: Sql, pattern: string, label: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const [row] = (await observer`
      SELECT count(*)::int AS n
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND query ILIKE ${`%${pattern}%`}`) as { n: number }[];
    if (row.n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`migration never waited on ${label}`);
}

function errorChain(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  return parts.join(" | ");
}

async function advisoryLocks(sql: Sql): Promise<number> {
  const [row] = (await sql`
    SELECT count(*)::int AS n
    FROM pg_locks
    WHERE locktype = 'advisory'
      AND objid = 8675309
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`) as unknown as {
    n: number;
  }[];
  return row.n;
}

async function appliedHashes(sql: Sql): Promise<string[]> {
  const rows = await sql`SELECT hash FROM "drizzle"."__drizzle_migrations" ORDER BY id`;
  return (rows as unknown as { hash: string }[]).map((r) => r.hash);
}

function fileHash(sqlText: string): string {
  return createHash("sha256").update(sqlText).digest("hex");
}

async function runViewsIntact(sql: Sql): Promise<void> {
  const [views] = (await sql`
    SELECT count(*)::int AS n
    FROM pg_views
    WHERE schemaname = current_schema() AND viewname IN ('workflow_runs', 'repo_tasks')`) as {
    n: number;
  }[];
  expect(views.n).toBe(2);
  const [current] = (await sql.unsafe<{ current: boolean }[]>(RUN_VIEWS_CURRENT)) as {
    current: boolean;
  }[];
  expect(current.current).toBe(true);
}

async function columnExists(sql: Sql, table: string, column: string): Promise<boolean> {
  const rows = await sql`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = ${table} AND column_name = ${column}`;
  return (rows as unknown[]).length > 0;
}

async function repoColumns(sql: Sql): Promise<RepoColumn[]> {
  const rows = await sql`
    SELECT column_name, column_default, is_nullable, data_type
    FROM information_schema.columns
    WHERE table_name = 'repos'
      AND column_name IN ('draft_gated_review', 'max_auto_rereviews')
    ORDER BY column_name`;
  return rows as unknown as RepoColumn[];
}

describe("1797900000_repos_draft_gated_review", () => {
  it("adds draft_gated_review default false not null and max_auto_rereviews nullable without default, leaving existing rows untouched", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const [repo] = await sql`
        INSERT INTO repos (repo_url, full_name)
        VALUES ('https://github.com/o/existing', 'o/existing')
        RETURNING id`;

      expect(await repoColumns(sql)).toEqual([]);

      await db.migrateRest();

      const cols = await repoColumns(sql);
      const byName = new Map(cols.map((c) => [c.column_name, c]));
      expect([...byName.keys()].sort()).toEqual(["draft_gated_review", "max_auto_rereviews"]);
      expect(byName.get("draft_gated_review")).toMatchObject({
        data_type: "boolean",
        is_nullable: "NO",
      });
      expect(byName.get("draft_gated_review")?.column_default).toBe("false");
      expect(byName.get("max_auto_rereviews")).toMatchObject({
        data_type: "integer",
        is_nullable: "YES",
      });
      expect(byName.get("max_auto_rereviews")?.column_default).toBeNull();

      const [after] = await sql`
        SELECT draft_gated_review, max_auto_rereviews FROM repos WHERE id = ${repo.id}`;
      expect(after.draft_gated_review).toBe(false);
      expect(after.max_auto_rereviews).toBeNull();

      const [fresh] = await sql`
        INSERT INTO repos (repo_url, full_name)
        VALUES ('https://github.com/o/fresh', 'o/fresh')
        RETURNING draft_gated_review, max_auto_rereviews`;
      expect(fresh.draft_gated_review).toBe(false);
      expect(fresh.max_auto_rereviews).toBeNull();
    } finally {
      await db.drop();
    }
  }, 90_000);

  it("waits for a competing lock holder on repos, then lands complete", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    const locked = deferred();
    const release = deferred();
    let holder: Promise<unknown> | undefined;
    try {
      const { sql } = db;
      holder = sql.begin(async (tx) => {
        await tx`LOCK TABLE repos IN ACCESS EXCLUSIVE MODE`;
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const migration = db.migrateRest();
      let migrationSettled = false;
      void migration.then(
        () => {
          migrationSettled = true;
        },
        () => {
          migrationSettled = true;
        },
      );
      await waitForLockWaiter(observer);
      expect(migrationSettled).toBe(false);
      expect(await repoColumns(observer)).toEqual([]);

      release.resolve();
      await holder;
      await migration;

      const cols = await repoColumns(observer);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "draft_gated_review",
        "max_auto_rereviews",
      ]);
    } finally {
      release.resolve();
      await holder?.catch(() => {});
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 90_000);

  it("API server boot waits for a held repos lock, then applies the pending migration and keeps existing rows", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    const [repo] = await db.sql`
      INSERT INTO repos (repo_url, full_name)
      VALUES ('https://github.com/o/boot', 'o/boot')
      RETURNING id`;
    const locked = deferred();
    const release = deferred();
    let holder: Promise<unknown> | undefined;
    let server: Awaited<ReturnType<typeof startApiServer>> | undefined;
    try {
      holder = db.sql.begin(async (tx) => {
        await tx`LOCK TABLE repos IN ACCESS EXCLUSIVE MODE`;
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const boot = startApiServer({ env: { DATABASE_URL: await databaseUrl(db.sql) } });
      let bootSettled = false;
      void boot.then(
        () => {
          bootSettled = true;
        },
        () => {
          bootSettled = true;
        },
      );
      await waitForLockWaiter(observer);
      expect(bootSettled).toBe(false);
      expect(await repoColumns(observer)).toEqual([]);

      release.resolve();
      await holder;
      server = await boot;
      const res = await fetch(`${server.baseUrl}/api/health`);
      expect(res.status).toBe(200);

      const cols = await repoColumns(observer);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "draft_gated_review",
        "max_auto_rereviews",
      ]);

      const [after] = await db.sql`
        SELECT draft_gated_review, max_auto_rereviews FROM repos WHERE id = ${repo.id}`;
      expect(after.draft_gated_review).toBe(false);
      expect(after.max_auto_rereviews).toBeNull();
    } finally {
      release.resolve();
      await holder?.catch(() => {});
      await server?.stop();
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 120_000);

  it("API server boot fails within the lock timeout instead of blocking indefinitely on a held repos lock", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    const locked = deferred();
    const release = deferred();
    let holder: Promise<unknown> | undefined;
    try {
      holder = db.sql.begin(async (tx) => {
        await tx`LOCK TABLE repos IN ACCESS EXCLUSIVE MODE`;
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const boot = startApiServer({ env: { DATABASE_URL: await databaseUrl(db.sql) } });
      await waitForLockWaiter(observer);
      const waitedAt = Date.now();
      await expect(boot).rejects.toThrow(/exited before becoming healthy[\s\S]*lock timeout/i);
      expect(Date.now() - waitedAt).toBeGreaterThanOrEqual(8_000);
      expect(await repoColumns(observer)).toEqual([]);
    } finally {
      release.resolve();
      await holder?.catch(() => {});
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 120_000);

  it("API server boot fails within the lock timeout when another session holds the migration advisory lock", async () => {
    const db = await stageDatabase(BEFORE);
    const url = await databaseUrl(db.sql);
    const holder = postgres(url, { max: 1, onnotice: () => {} });
    const observer = postgres(url, { max: 1, onnotice: () => {} });
    try {
      await holder`SELECT pg_advisory_lock(8675309)`;
      const boot = startApiServer({ env: { DATABASE_URL: url } });
      await waitForQueryWaiter(observer, "pg_advisory", "the migration advisory lock");
      const waitedAt = Date.now();
      await expect(boot).rejects.toThrow(/exited before becoming healthy[\s\S]*lock timeout/i);
      expect(Date.now() - waitedAt).toBeGreaterThanOrEqual(8_000);
      expect(await repoColumns(observer)).toEqual([]);
    } finally {
      await holder`SELECT pg_advisory_unlock(8675309)`.catch(() => {});
      await holder.end({ timeout: 5 });
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 120_000);

  it("migrateRest fails within the lock timeout with a warm pool and leaves the holder's lock untouched", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    const holder = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    try {
      await Promise.all([db.sql`SELECT pg_backend_pid()`, db.sql`SELECT pg_backend_pid()`]);
      await holder`SELECT pg_advisory_lock(8675309)`;
      const outcome = await Promise.race([
        db.migrateRest().then(
          () => "resolved",
          (err: unknown) => `rejected: ${errorChain(err)}`,
        ),
        new Promise((resolve) => setTimeout(() => resolve("hung"), 25_000)),
      ]);
      expect(outcome).toMatch(/rejected:[\s\S]*lock timeout/i);
      expect(await advisoryLocks(observer)).toBe(1);
      expect(await repoColumns(observer)).toEqual([]);
    } finally {
      await holder`SELECT pg_advisory_unlock(8675309)`.catch(() => {});
      await holder.end({ timeout: 5 });
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 90_000);

  it("applies pending migrations with a warm pool and releases its advisory lock", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    try {
      await Promise.all([db.sql`SELECT pg_backend_pid()`, db.sql`SELECT pg_backend_pid()`]);
      await db.migrateRest();
      const cols = await repoColumns(observer);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "draft_gated_review",
        "max_auto_rereviews",
      ]);
      expect(await advisoryLocks(observer)).toBe(0);
      const [connA, connB] = await Promise.all([
        db.sql.unsafe<{ v: string }[]>("SELECT current_setting('lock_timeout') AS v"),
        db.sql.unsafe<{ v: string }[]>("SELECT current_setting('lock_timeout') AS v"),
      ]);
      expect([connA[0].v, connB[0].v]).toEqual(["0", "0"]);
    } finally {
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 90_000);

  it("applies a later migration that uses an enum value an earlier pending migration added", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    try {
      await db.migrateWith([
        { tag: "9999999991_enum_create", sql: "CREATE TYPE optio_batch_enum AS ENUM ('open');" },
        { tag: "9999999992_enum_add", sql: "ALTER TYPE optio_batch_enum ADD VALUE 'closed';" },
        {
          tag: "9999999993_enum_use",
          sql: "CREATE TABLE optio_batch_enum_use (state optio_batch_enum NOT NULL DEFAULT 'closed');",
        },
      ]);
      const [{ def }] = await observer`
        SELECT column_default AS def FROM information_schema.columns
        WHERE table_name = 'optio_batch_enum_use' AND column_name = 'state'`;
      expect(def).toMatch(/closed/);
    } finally {
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 90_000);

  it("keeps earlier pending migrations when a later one fails, rolls the failed one back entirely, and resumes after it", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    try {
      const firstSql = "ALTER TABLE repos ADD COLUMN batch_probe text;";
      const failingSql =
        "ALTER TABLE repos ADD COLUMN batch_probe_partial text; --> statement-breakpoint\nSELECT 1 / 0;";
      let failure = "";
      try {
        await db.migrateWith([
          { tag: "9999999991_first_ok", sql: firstSql },
          { tag: "9999999992_failing", sql: failingSql },
        ]);
      } catch (err) {
        failure = errorChain(err);
      }
      expect(failure).toMatch(/division by zero/i);

      expect(await columnExists(observer, "repos", "batch_probe")).toBe(true);
      expect(await columnExists(observer, "repos", "batch_probe_partial")).toBe(false);
      const hashes = await appliedHashes(observer);
      expect(hashes).toContain(fileHash(firstSql));
      expect(hashes).not.toContain(fileHash(failingSql));
      expect(await advisoryLocks(observer)).toBe(0);
      await runViewsIntact(observer);

      await db.migrateWith([
        { tag: "9999999991_first_ok", sql: firstSql },
        { tag: "9999999992_fixed", sql: "ALTER TABLE repos ADD COLUMN batch_probe_fixed text;" },
      ]);
      expect(await columnExists(observer, "repos", "batch_probe_fixed")).toBe(true);
    } finally {
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 90_000);

  it("fails a later pending migration on a table lock after the earlier ones committed, then resumes after the lock is released", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    const locked = deferred();
    const release = deferred();
    let holder: Promise<unknown> | undefined;
    try {
      await db.sql`CREATE TABLE optio_lock_probe (id int)`;
      holder = db.sql.begin(async (tx) => {
        await tx`LOCK TABLE optio_lock_probe IN ACCESS EXCLUSIVE MODE`;
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const firstSql = "ALTER TABLE repos ADD COLUMN lock_probe_committed text;";
      const blockedSql = "ALTER TABLE optio_lock_probe ADD COLUMN blocked_after text;";
      let failure = "";
      try {
        await db.migrateWith([
          { tag: "9999999991_before_lock", sql: firstSql },
          { tag: "9999999992_blocked", sql: blockedSql },
        ]);
      } catch (err) {
        failure = errorChain(err);
      }
      expect(failure).toMatch(/lock timeout/i);
      expect(await columnExists(observer, "repos", "lock_probe_committed")).toBe(true);
      expect(await columnExists(observer, "optio_lock_probe", "blocked_after")).toBe(false);
      const hashes = await appliedHashes(observer);
      expect(hashes).toContain(fileHash(firstSql));
      expect(hashes).not.toContain(fileHash(blockedSql));
      expect(await advisoryLocks(observer)).toBe(0);
      await runViewsIntact(observer);

      release.resolve();
      await holder;
      holder = undefined;
      await db.migrateWith([
        { tag: "9999999991_before_lock", sql: firstSql },
        { tag: "9999999992_blocked", sql: blockedSql },
      ]);
      expect(await columnExists(observer, "optio_lock_probe", "blocked_after")).toBe(true);
    } finally {
      release.resolve();
      await holder?.catch(() => {});
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 90_000);

  it("survives a connection killed while waiting on a lock and completes on the next run", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    const locked = deferred();
    const release = deferred();
    let holder: Promise<unknown> | undefined;
    try {
      holder = db.sql.begin(async (tx) => {
        await tx`LOCK TABLE repos IN ACCESS EXCLUSIVE MODE`;
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const outcome = db.migrateRest().then(
        () => "resolved",
        (err: unknown) => `rejected: ${errorChain(err)}`,
      );
      await waitForLockWaiter(observer);
      await observer`
        SELECT pg_terminate_backend(pid)
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND query ILIKE '%draft_gated_review%'`;
      expect(await outcome).toMatch(
        /rejected:.*(terminating connection|CONNECTION_CLOSED|admin_shutdown|57P01)/i,
      );
      expect(await repoColumns(observer)).toEqual([]);
      expect(await advisoryLocks(observer)).toBe(0);
      await runViewsIntact(observer);

      release.resolve();
      await holder;
      holder = undefined;
      const [ping] = await db.sql`SELECT 1 AS ok`;
      expect(ping.ok).toBe(1);
      await db.migrateRest();
      const cols = await repoColumns(observer);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "draft_gated_review",
        "max_auto_rereviews",
      ]);
    } finally {
      release.resolve();
      await holder?.catch(() => {});
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 90_000);

  it("applies each pending migration once: a second run adds no hashes", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    try {
      await db.migrateRest();
      const hashes = await appliedHashes(observer);
      await db.migrateRest();
      expect(await appliedHashes(observer)).toEqual(hashes);
      expect(new Set(hashes).size).toBe(hashes.length);
    } finally {
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 90_000);

  it("survives a column an operator added by hand: the migration re-applies without failing", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    try {
      await db.sql`ALTER TABLE repos ADD COLUMN draft_gated_review boolean DEFAULT false NOT NULL`;
      await db.migrateRest();
      const cols = await repoColumns(observer);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "draft_gated_review",
        "max_auto_rereviews",
      ]);
    } finally {
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 90_000);

  it("API server boot fails within the lock timeout when a run view blocks DROP_RUN_VIEWS", async () => {
    const db = await stageDatabase(BEFORE);
    const observer = postgres(await databaseUrl(db.sql), { max: 1, onnotice: () => {} });
    const locked = deferred();
    const release = deferred();
    let holder: Promise<unknown> | undefined;
    try {
      holder = db.sql.begin(async (tx) => {
        await tx`LOCK TABLE workflow_runs IN ACCESS EXCLUSIVE MODE`;
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const boot = startApiServer({ env: { DATABASE_URL: await databaseUrl(db.sql) } });
      await waitForQueryWaiter(observer, 'DROP VIEW "workflow_runs"', "the run view drop");
      const waitedAt = Date.now();
      await expect(boot).rejects.toThrow(/exited before becoming healthy[\s\S]*lock timeout/i);
      expect(Date.now() - waitedAt).toBeGreaterThanOrEqual(8_000);
      expect(await repoColumns(observer)).toEqual([]);
    } finally {
      release.resolve();
      await holder?.catch(() => {});
      await observer.end({ timeout: 5 });
      await db.drop();
    }
  }, 120_000);
});

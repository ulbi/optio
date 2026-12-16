import { describe, expect, it } from "vitest";
import postgres from "postgres";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

const BEFORE = "1796000100_mcp_server_http_transport";

async function relaunchColumns(sql: postgres.Sql) {
  const rows = await sql`
    SELECT column_name, column_default, is_nullable
    FROM information_schema.columns
    WHERE table_name = 'pr_reviews'
      AND column_name IN ('failure_code', 'relaunch_count', 'relaunch_not_before')
    ORDER BY column_name`;
  return rows as unknown as Array<{
    column_name: string;
    column_default: string | null;
    is_nullable: string;
  }>;
}

describe("1796000200_pr_review_relaunch_cap", () => {
  it("adds failure_code, relaunch_count default 0 and relaunch_not_before, leaving existing rows untouched", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const [review] = await sql`
        INSERT INTO pr_reviews (pr_url, pr_number, repo_owner, repo_name, repo_url, head_sha, state)
        VALUES ('https://github.com/o/r/pull/1', 1, 'o', 'r', 'https://github.com/o/r', 'a1', 'failed')
        RETURNING id`;

      const before = await relaunchColumns(sql);
      expect(before.map((c) => c.column_name)).toEqual([]);

      await db.migrateRest();

      const cols = await relaunchColumns(sql);
      const byName = new Map(cols.map((c) => [c.column_name, c]));
      expect([...byName.keys()].sort()).toEqual([
        "failure_code",
        "relaunch_count",
        "relaunch_not_before",
      ]);
      expect(byName.get("relaunch_count")?.column_default).toContain("0");
      expect(byName.get("relaunch_not_before")?.is_nullable).toBe("YES");
      expect(byName.get("failure_code")?.is_nullable).toBe("YES");

      const [after] =
        await sql`SELECT failure_code, relaunch_count, relaunch_not_before FROM pr_reviews WHERE id = ${review.id}`;
      expect([after.failure_code, after.relaunch_count, after.relaunch_not_before]).toEqual([
        null,
        0,
        null,
      ]);
    } finally {
      await db.drop();
    }
  });

  it("waits out a competing lock holder on pr_reviews and lands complete", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const locker = sql.begin(async (tx) => {
        await tx`LOCK TABLE pr_reviews IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_sleep(2)`;
      });
      const started = Date.now();
      await Promise.all([locker, db.migrateRest()]);
      expect(Date.now() - started).toBeLessThan(20_000);

      const cols = await relaunchColumns(sql);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "failure_code",
        "relaunch_count",
        "relaunch_not_before",
      ]);
    } finally {
      await db.drop();
    }
  });

  it("fails fast on a held lock with lock_timeout instead of hanging, then applies cleanly once the lock is gone", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const holder = sql.begin(async (tx) => {
        await tx`LOCK TABLE pr_reviews IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_sleep(3)`;
      });

      const contender = postgres(
        process.env.OPTIO_TEST_PG_URL ??
          "postgres://optio_test:optio_test@127.0.0.1:54329/postgres",
        { max: 1, onnotice: () => {} },
      );
      const started = Date.now();
      let timedOut = false;
      try {
        await contender.unsafe(
          `SET lock_timeout = '1s'; ALTER TABLE pr_reviews ADD COLUMN IF NOT EXISTS failure_code text`,
        );
      } catch {
        timedOut = true;
      }
      expect(timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(3_000);
      await contender.end({ timeout: 5 });

      await holder;

      const midMigration = await relaunchColumns(sql);
      expect(midMigration.map((c) => c.column_name)).toEqual([]);

      await db.migrateRest();
      const cols = await relaunchColumns(sql);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "failure_code",
        "relaunch_count",
        "relaunch_not_before",
      ]);
    } finally {
      await db.drop();
    }
  });

  it("two concurrent relaunch CAS updates on a real database enqueue exactly one run", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      await db.migrateRest();
      const [review] = await sql`
        INSERT INTO pr_reviews (pr_url, pr_number, repo_owner, repo_name, repo_url, head_sha, state)
        VALUES ('https://github.com/o/r/pull/2', 2, 'o', 'r', 'https://github.com/o/r', 'a1', 'failed')
        RETURNING id`;

      // The same CAS `relaunchFailedReview` performs: reset FAILED only
      // while it is still the row both callers saw.
      const attempt = () =>
        sql.begin(async (tx) => {
          const updated = await tx`
            UPDATE pr_reviews
            SET state = 'queued',
                relaunch_count = relaunch_count + 1,
                error_message = NULL,
                updated_at = now()
            WHERE id = ${review.id} AND state = 'failed'
            RETURNING id`;
          if (updated.length === 0) return "raced" as const;
          await tx`
            INSERT INTO pr_review_events (pr_review_id, from_state, to_state, trigger)
            VALUES (${review.id}, 'failed', 'queued', 'auto_relaunch_transient_start_failure')`;
          return "launched" as const;
        });

      const outcomes = await Promise.all([attempt(), attempt()]);
      expect(outcomes.sort()).toEqual(["launched", "raced"]);

      const [row] = await sql`SELECT state, relaunch_count FROM pr_reviews WHERE id = ${review.id}`;
      expect(row.state).toBe("queued");
      expect(row.relaunch_count).toBe(1);
      const events =
        await sql`SELECT count(*)::int AS n FROM pr_review_events WHERE pr_review_id = ${review.id}`;
      expect(events[0].n).toBe(1);
    } finally {
      await db.drop();
    }
  });
});

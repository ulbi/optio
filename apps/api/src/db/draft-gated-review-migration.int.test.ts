import { describe, expect, it } from "vitest";
import type { Sql } from "postgres";
import { startApiServer } from "../test-utils/e2e/api-server.js";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

const BEFORE = "1797800105_notify_chat";

function pgErrorCode(err: unknown): string | undefined {
  for (let e = err as { code?: string; cause?: unknown } | undefined; e;) {
    if (typeof e.code === "string") return e.code;
    e = e.cause as { code?: string; cause?: unknown } | undefined;
  }
  return undefined;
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

  it("waits out a competing lock holder on repos and lands complete", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const locker = sql.begin(async (tx) => {
        await tx`LOCK TABLE repos IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_sleep(2)`;
      });
      const started = Date.now();
      await Promise.all([locker, db.migrateRest()]);
      expect(Date.now() - started).toBeLessThan(20_000);

      const cols = await repoColumns(sql);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "draft_gated_review",
        "max_auto_rereviews",
      ]);
    } finally {
      await db.drop();
    }
  }, 90_000);

  it("fails fast with lock_not_available on a held repos lock instead of hanging", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const holder = sql.begin(async (tx) => {
        await tx`LOCK TABLE repos IN ACCESS EXCLUSIVE MODE`;
        await tx`SELECT pg_sleep(3)`;
      });
      const started = Date.now();
      const err = await sql
        .begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '500ms'`;
          await tx`ALTER TABLE "repos" ADD COLUMN IF NOT EXISTS "draft_gated_review" boolean DEFAULT false NOT NULL`;
        })
        .catch((e) => e);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(pgErrorCode(err)).toBe("55P03");
      await holder;

      expect(await repoColumns(sql)).toEqual([]);
      await db.migrateRest();
      const cols = await repoColumns(sql);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "draft_gated_review",
        "max_auto_rereviews",
      ]);
    } finally {
      await db.drop();
    }
  }, 90_000);

  it("API server boot applies the pending migration without blocking and keeps existing rows", async () => {
    const db = await stageDatabase(BEFORE);
    const [repo] = await db.sql`
      INSERT INTO repos (repo_url, full_name)
      VALUES ('https://github.com/o/boot', 'o/boot')
      RETURNING id`;
    let server: Awaited<ReturnType<typeof startApiServer>> | undefined;
    try {
      server = await startApiServer({ env: { DATABASE_URL: await databaseUrl(db.sql) } });
      const res = await fetch(`${server.baseUrl}/api/health`);
      expect(res.status).toBe(200);

      const cols = await repoColumns(db.sql);
      expect(cols.map((c) => c.column_name).sort()).toEqual([
        "draft_gated_review",
        "max_auto_rereviews",
      ]);

      const [after] = await db.sql`
        SELECT draft_gated_review, max_auto_rereviews FROM repos WHERE id = ${repo.id}`;
      expect(after.draft_gated_review).toBe(false);
      expect(after.max_auto_rereviews).toBeNull();
    } finally {
      await server?.stop();
      await db.drop();
    }
  }, 120_000);
});

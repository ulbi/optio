import { describe, expect, it } from "vitest";
import { stageDatabase } from "../test-utils/integration/staged-migration.js";

const BEFORE = "1795992000_ticket_provider_workspace";

describe("1796000000_task_obligations", () => {
  it("adds the table and counters with existing rows untouched, and survives a competing lock holder", async () => {
    const db = await stageDatabase(BEFORE);
    try {
      const { sql } = db;
      const [task] = await sql`
        INSERT INTO tasks (title, prompt, repo_url, agent_type, state)
        VALUES ('old task', 'old prompt', 'https://github.com/o/r', 'claude', 'running')
        RETURNING id`;
      const beforeCols = await sql`
        SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_name = 'tasks' AND column_name = 'turns'`;
      expect(beforeCols[0].n).toBe(0);

      const locker = sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(8675309)`;
        await tx`SELECT pg_sleep(2)`;
      });
      const started = Date.now();
      const migration = db.migrateRest();
      await Promise.all([locker, migration]);
      expect(Date.now() - started).toBeLessThan(20_000);

      const [row] =
        await sql`SELECT turns, tool_calls, subagent_forks, subagent_completions FROM tasks WHERE id = ${task.id}`;
      expect([row.turns, row.tool_calls, row.subagent_forks, row.subagent_completions]).toEqual([
        0, 0, 0, 0,
      ]);

      await sql`INSERT INTO task_obligations (task_id, kind, child_ref) VALUES (${task.id}, 'subagent', 'child-1')`;
      const open =
        await sql`SELECT count(*)::int AS n FROM task_obligations WHERE task_id = ${task.id} AND state = 'open'`;
      expect(open[0].n).toBe(1);
    } finally {
      await db.drop();
    }
  });
});

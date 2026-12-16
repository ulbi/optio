import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { taskObligations, workRuns } from "../db/schema.js";
import { insertTask } from "../test-utils/integration/fixtures.js";
import {
  bumpObligationCounter,
  closeObligationsForTask,
  decideStale,
  findLiveObligations,
  readBaseline,
  registerObligation,
  registerSubagentObligation,
} from "./task-obligation-service.js";

describe("task obligations against real Postgres", () => {
  it("registers, counts and closes obligations with atomic counter bumps", async () => {
    const task = await insertTask({ state: "running" });
    await registerSubagentObligation(db, task.id, "child-1");
    await registerObligation(db, { taskId: task.id, kind: "monitor", childRef: "mon-1" });

    const open = await findLiveObligations(task.id);
    expect(open).toHaveLength(2);

    const [row] = await db
      .select({ forks: workRuns.subagentForks, turns: workRuns.turns })
      .from(workRuns)
      .where(eq(workRuns.id, task.id));
    expect(row?.forks).toBe(1);

    await Promise.all([
      bumpObligationCounter(db, task.id, "turns", 1),
      bumpObligationCounter(db, task.id, "turns", 1),
      bumpObligationCounter(db, task.id, "turns", 1),
    ]);
    const [after] = await db
      .select({ turns: workRuns.turns })
      .from(workRuns)
      .where(eq(workRuns.id, task.id));
    expect(after?.turns).toBe(3);

    await closeObligationsForTask(db, task.id);
    expect(await findLiveObligations(task.id)).toHaveLength(0);
    const [closed] = await db
      .select({ n: sql<number>`count(*)` })
      .from(taskObligations)
      .where(
        sql`${taskObligations.taskId} = ${task.id} AND ${taskObligations.state} = 'closed' AND ${taskObligations.closedAt} IS NOT NULL`,
      );
    expect(Number(closed?.n)).toBe(2);
  });

  it("stays stale only with no counter delta and no live obligation", async () => {
    const task = await insertTask({ state: "running" });
    const [before] = await db
      .select({
        turns: workRuns.turns,
        toolCalls: workRuns.toolCalls,
        inputTokens: workRuns.inputTokens,
        outputTokens: workRuns.outputTokens,
        consumedBytes: workRuns.consumedBytes,
        subagentForks: workRuns.subagentForks,
        subagentCompletions: workRuns.subagentCompletions,
      })
      .from(workRuns)
      .where(eq(workRuns.id, task.id));
    const baseline = readBaseline({ ...(before ?? {}), obligationsOpen: 0 });

    await bumpObligationCounter(db, task.id, "tool_calls", 1);
    const [moved] = await db
      .select({
        turns: workRuns.turns,
        toolCalls: workRuns.toolCalls,
        inputTokens: workRuns.inputTokens,
        outputTokens: workRuns.outputTokens,
        consumedBytes: workRuns.consumedBytes,
        subagentForks: workRuns.subagentForks,
        subagentCompletions: workRuns.subagentCompletions,
      })
      .from(workRuns)
      .where(eq(workRuns.id, task.id));
    expect(decideStale(baseline, readBaseline({ ...(moved ?? {}), obligationsOpen: 0 }))).toBe(
      false,
    );

    await registerSubagentObligation(db, task.id, "child-9");
    expect(decideStale(baseline, readBaseline({ ...(moved ?? {}), obligationsOpen: 1 }))).toBe(
      false,
    );
  });

  it("cascade-deletes obligations with the task", async () => {
    const task = await insertTask({ state: "running" });
    await registerSubagentObligation(db, task.id, "child-del");
    await db.delete(workRuns).where(eq(workRuns.id, task.id));
    expect(await findLiveObligations(task.id)).toHaveLength(0);
  });
});

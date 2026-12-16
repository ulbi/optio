import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { workRuns } from "../db/schema.js";
import { insertTask } from "../test-utils/integration/fixtures.js";
import {
  decideStale,
  findLiveObligations,
  readBaseline,
  registerSubagentObligation,
} from "./task-obligation-service.js";
import { createSubtask, onSubtaskComplete } from "./subtask-service.js";

async function snapshot(id: string) {
  const [fresh] = await db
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
    .where(eq(workRuns.id, id));
  const open = await findLiveObligations(id);
  return { current: readBaseline({ ...(fresh ?? {}), obligationsOpen: open.length }), open };
}

describe("subtask completion closes its obligation", () => {
  it("stale detection works again once the forked subtask completes", async () => {
    const parent = await insertTask({ state: "running" });
    const subtask = await createSubtask({
      parentTaskId: parent.id,
      title: "child",
      prompt: "child work",
    });

    const before = (await snapshot(parent.id)).current;

    await db
      .update(workRuns)
      .set({ state: "completed" as never })
      .where(eq(workRuns.id, subtask.id));
    await onSubtaskComplete(subtask.id);

    const after = await snapshot(parent.id);
    expect(after.open).toHaveLength(0);
    expect(after.current.subagentCompletions).toBe(before.subagentCompletions + 1);
    expect(after.current.subagentForks).toBe(before.subagentForks);
    expect(decideStale(after.current, after.current)).toBe(true);

    const [row] = await db
      .select({ forks: workRuns.subagentForks, completions: workRuns.subagentCompletions })
      .from(workRuns)
      .where(eq(workRuns.id, parent.id));
    expect(row?.forks).toBe(1);
    expect(row?.completions).toBe(1);

    expect(await findLiveObligations(parent.id)).toHaveLength(0);
    await registerSubagentObligation(db, parent.id, "child-other");
    expect(await findLiveObligations(parent.id)).toHaveLength(1);
  });
});

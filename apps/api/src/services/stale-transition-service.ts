import { eq, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { taskObligations, workRuns } from "../db/schema.js";
import { TaskState, InvalidTransitionError } from "@optio/shared";
import * as taskService from "./task-service.js";
import { StateRaceError } from "./task-service.js";
import { decideStale, readBaseline, type CounterBaseline } from "./task-obligation-service.js";

async function readFresh(
  exec: Pick<typeof db, "select">,
  taskId: string,
  forUpdate: boolean,
): Promise<CounterBaseline | null> {
  const [fresh] = await exec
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
    .where(eq(workRuns.id, taskId))
    .for(forUpdate ? "update" : "share");
  if (!fresh) return null;
  const [openRow] = await exec
    .select({ n: sql<number>`count(*)` })
    .from(taskObligations)
    .where(sql`${taskObligations.taskId} = ${taskId} AND ${taskObligations.state} = 'open'`);
  return readBaseline({ ...(fresh ?? {}), obligationsOpen: Number(openRow?.n ?? 0) });
}

/**
 * The stale sweep's transition: decide against the candidate row's baseline,
 * re-check under the row lock, and commit through the standard machinery —
 * writeTransition inside the lock transaction (CAS, event row, obligation
 * closing on terminal states) and the same post-commit announcement
 * (`announceTransition`) every other transition gets.
 */
export async function tryStaleTransition(
  taskId: string,
  toState: TaskState,
  baseline: CounterBaseline,
  message: string,
  beforeTransition?: (taskId: string) => Promise<void>,
): Promise<boolean> {
  const first = await db.transaction(async (tx) => {
    const fresh = await readFresh(tx as never, taskId, false);
    return fresh;
  });
  if (!first || !decideStale(baseline, first)) return false;

  await beforeTransition?.(taskId);

  const written = await db.transaction(async (tx) => {
    const locked = await readFresh(tx as never, taskId, true);
    if (!locked || !decideStale(baseline, locked)) return null;
    try {
      return await taskService.writeTransition(
        tx as never,
        taskId,
        toState,
        "stale_recovery_required",
        message,
      );
    } catch (err) {
      if (err instanceof StateRaceError || err instanceof InvalidTransitionError) return null;
      throw err;
    }
  });

  if (!written) return false;
  await taskService.announceTransition(written);
  return true;
}

import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { workRuns } from "../db/schema.js";
import { insertTask } from "../test-utils/integration/fixtures.js";
import { getTask } from "./task-service.js";
import { readBaseline } from "./task-obligation-service.js";
import { tryStaleTransition } from "./stale-transition-service.js";
import type * as taskServiceType from "./task-service.js";

// The stale sweep must not invent its own CAS/event/closing machinery: the
// failure branch runs through taskService's own writeTransition, so its
// obligations closing and event row carry over unchanged.
const realTaskService = vi.hoisted(() => ({
  writeTransitionCalls: [] as unknown[],
}));
vi.mock("./task-service.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./task-service.js")>();
  return {
    ...real,
    writeTransition: async (
      ...args: Parameters<typeof real.writeTransition>
    ): Promise<Awaited<ReturnType<typeof real.writeTransition>>> => {
      realTaskService.writeTransitionCalls.push(args);
      return real.writeTransition(...args);
    },
  };
});

describe("tryStaleTransition goes through the standard transition machinery", () => {
  it("fails a stale provisioning run via writeTransition, closing its obligations", async () => {
    const old = new Date(Date.now() - 20 * 60_000);
    const task = await insertTask({ state: "provisioning", updatedAt: old });
    const candidate = await getTask(task.id);
    if (!candidate) throw new Error("fixture missing");
    const baseline = readBaseline(candidate);
    realTaskService.writeTransitionCalls.length = 0;

    const marked = await tryStaleTransition(
      task.id,
      "failed" as never,
      baseline,
      "Execution stopped reporting progress.",
      async () => {},
    );

    expect(marked).toBe(true);
    expect(realTaskService.writeTransitionCalls.length).toBe(1);
    const [after] = await db
      .select({ state: workRuns.state })
      .from(workRuns)
      .where(eq(workRuns.id, task.id));
    expect(after?.state).toBe("failed");
  });
});

// Type-only import keeps the executor shape honest without runtime cost.
export type WriteTransitionArgs = Parameters<typeof taskServiceType.writeTransition>;

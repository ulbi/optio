import { eq, and, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { taskObligations, workRuns } from "../db/schema.js";

export const MONOTONE_COUNTERS = [
  "turns",
  "tool_calls",
  "subagent_forks",
  "subagent_completions",
] as const;

export type MonotoneCounter = (typeof MONOTONE_COUNTERS)[number];

export type ObligationKind = "monitor" | "background_run" | "subagent";

export type ObligationExecutor = {
  insert: typeof db.insert;
  update: typeof db.update;
  select: typeof db.select;
};

export type CounterSnapshot = {
  turns: number;
  toolCalls: number;
  tokens: number;
  subagentForks: number;
  subagentCompletions: number;
};

export function hasLiveObligation(rows: Array<{ state: string }>): boolean {
  return rows.some((row) => row.state === "open");
}

export function isStaleTask(
  before: CounterSnapshot,
  after: CounterSnapshot,
  obligations: Array<{ state: string }>,
): boolean {
  const moved =
    after.turns !== before.turns ||
    after.toolCalls !== before.toolCalls ||
    after.tokens !== before.tokens ||
    after.subagentForks !== before.subagentForks ||
    after.subagentCompletions !== before.subagentCompletions;
  return !moved && !hasLiveObligation(obligations);
}

export async function registerObligation(
  exec: ObligationExecutor,
  input: { taskId: string; kind: ObligationKind; childRef: string },
) {
  await exec.insert(taskObligations).values({
    taskId: input.taskId,
    kind: input.kind,
    childRef: input.childRef,
    state: "open",
  });
}

export async function registerSubagentObligation(
  exec: ObligationExecutor,
  taskId: string,
  childRef: string,
) {
  await registerObligation(exec, { taskId, kind: "subagent", childRef });
  await bumpObligationCounter(exec, taskId, "subagent_forks", 1);
}

export async function closeObligationsForTask(exec: ObligationExecutor, taskId: string) {
  await exec
    .update(taskObligations)
    .set({ state: "closed", closedAt: new Date() })
    .where(and(eq(taskObligations.taskId, taskId), eq(taskObligations.state, "open")));
}

export async function closeSubagentObligation(
  exec: ObligationExecutor,
  taskId: string,
  childRef: string,
) {
  await exec
    .update(taskObligations)
    .set({ state: "closed", closedAt: new Date() })
    .where(
      and(
        eq(taskObligations.taskId, taskId),
        eq(taskObligations.kind, "subagent"),
        eq(taskObligations.childRef, childRef),
        eq(taskObligations.state, "open"),
      ),
    );
}

export async function completeSubagentObligation(
  exec: ObligationExecutor & { transaction: typeof db.transaction },
  taskId: string,
  childRef: string,
) {
  await exec.transaction(async (tx) => {
    await closeSubagentObligation(tx, taskId, childRef);
    await bumpObligationCounter(tx, taskId, "subagent_completions", 1);
  });
}

const COUNTER_COLUMNS: Record<
  MonotoneCounter,
  { key: "turns" | "toolCalls" | "subagentForks" | "subagentCompletions"; column: unknown }
> = {
  turns: { key: "turns", column: workRuns.turns },
  tool_calls: { key: "toolCalls", column: workRuns.toolCalls },
  subagent_forks: { key: "subagentForks", column: workRuns.subagentForks },
  subagent_completions: { key: "subagentCompletions", column: workRuns.subagentCompletions },
};

export async function bumpObligationCounter(
  exec: ObligationExecutor,
  taskId: string,
  counter: MonotoneCounter,
  by: number,
) {
  const amount = Number.isFinite(by) && by > 0 ? Math.round(by) : 0;
  if (amount === 0) return;
  const { key, column } = COUNTER_COLUMNS[counter];
  await exec
    .update(workRuns)
    .set({ [key]: sql`COALESCE(${column as never}, 0) + ${amount}` } as never)
    .where(eq(workRuns.id, taskId));
}

export async function recordToolCall(
  exec: ObligationExecutor,
  taskId: string,
  toolName: string | undefined,
) {
  await bumpObligationCounter(exec, taskId, "tool_calls", 1);
}

export type CounterBaseline = {
  turns: number;
  toolCalls: number;
  tokens: number;
  subagentForks: number;
  subagentCompletions: number;
  obligationsOpen: number;
};

export function readBaseline(task: {
  turns?: number | null;
  toolCalls?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  consumedBytes?: number | null;
  subagentForks?: number | null;
  subagentCompletions?: number | null;
  obligationsOpen?: number | null;
}): CounterBaseline {
  return {
    turns: task.turns ?? 0,
    toolCalls: task.toolCalls ?? 0,
    tokens: (task.inputTokens ?? 0) + (task.outputTokens ?? 0) + (task.consumedBytes ?? 0),
    subagentForks: task.subagentForks ?? 0,
    subagentCompletions: task.subagentCompletions ?? 0,
    obligationsOpen: task.obligationsOpen ?? 0,
  };
}

export function decideStale(baseline: CounterBaseline, current: CounterBaseline): boolean {
  if (current.obligationsOpen > 0) return false;
  return (
    current.turns === baseline.turns &&
    current.toolCalls === baseline.toolCalls &&
    current.tokens === baseline.tokens &&
    current.subagentForks === baseline.subagentForks &&
    current.subagentCompletions === baseline.subagentCompletions
  );
}

export async function findLiveObligations(taskId: string) {
  return db
    .select()
    .from(taskObligations)
    .where(and(eq(taskObligations.taskId, taskId), eq(taskObligations.state, "open")));
}

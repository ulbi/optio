import { describe, expect, it, vi } from "vitest";

vi.mock("../db/client.js", () => ({ db: { insert: vi.fn(), update: vi.fn(), select: vi.fn() } }));

import {
  MONOTONE_COUNTERS,
  registerObligation,
  registerSubagentObligation,
  closeObligationsForTask,
  completeSubagentObligation,
  recordToolCall,
  hasLiveObligation,
  bumpObligationCounter,
  isStaleTask,
  type ObligationKind,
} from "./task-obligation-service.js";

describe("task-obligation-service pure decision helpers", () => {
  it("exposes monotone counter kinds (turns, tool calls, subagent forks/completions)", () => {
    expect([...MONOTONE_COUNTERS].sort()).toEqual([
      "subagent_completions",
      "subagent_forks",
      "tool_calls",
      "turns",
    ]);
  });

  it("treats only open obligations as live", () => {
    expect(hasLiveObligation([{ state: "open" }])).toBe(true);
    expect(hasLiveObligation([{ state: "open" }, { state: "closed" }])).toBe(true);
    expect(hasLiveObligation([{ state: "closed" }])).toBe(false);
    expect(hasLiveObligation([])).toBe(false);
  });

  it("declares a task stale only when no counter moved and no obligation is live", () => {
    const flat = { turns: 3, toolCalls: 10, tokens: 100, subagentForks: 1, subagentCompletions: 0 };
    const moved = { ...flat, toolCalls: 11 };
    expect(isStaleTask(flat, flat, [])).toBe(true);
    expect(isStaleTask(flat, moved, [])).toBe(false);
    expect(isStaleTask(flat, flat, [{ state: "open" }])).toBe(false);
  });

  it("registers obligations with kind, child ref and open state", async () => {
    const captured: { values?: unknown } = {};
    const insert = vi.fn(() => ({
      values: async (v: unknown) => {
        captured.values = v;
      },
    }));
    const kind: ObligationKind = "subagent";
    await registerObligation({ insert } as never, { taskId: "t-1", kind, childRef: "child-9" });
    expect(captured.values).toMatchObject({
      taskId: "t-1",
      kind,
      childRef: "child-9",
      state: "open",
    });
  });

  it("closes obligations and bumps counters through the injected executor", async () => {
    const updated: unknown[] = [];
    const update = vi.fn(() => ({
      set: (v: unknown) => {
        updated.push(v);
        return { where: async () => undefined };
      },
    }));
    const exec = { update } as never;
    await closeObligationsForTask(exec, "t-1");
    await bumpObligationCounter(exec, "t-1", "turns", 2);
    await bumpObligationCounter(exec, "t-1", "turns", 0);
    expect(update).toHaveBeenCalledTimes(2);
    expect(updated[0]).toMatchObject({ state: "closed" });
  });

  it("registers a subagent obligation and its fork counter", async () => {
    const captured: { values?: unknown } = {};
    const insert = vi.fn(() => ({
      values: async (v: unknown) => {
        captured.values = v;
      },
    }));
    const updated: unknown[] = [];
    const update = vi.fn(() => ({
      set: (v: unknown) => {
        updated.push(v);
        return { where: async () => undefined };
      },
    }));
    const exec = { insert, update } as never;
    await registerSubagentObligation(exec, "t-1", "child-7");
    expect(captured.values).toMatchObject({
      taskId: "t-1",
      kind: "subagent",
      childRef: "child-7",
      state: "open",
    });
    expect(update).toHaveBeenCalledTimes(1);
    expect(Object.keys(updated[0] as object)[0]).toBe("subagentForks");
  });

  it("ignores invalid counter increments", async () => {
    const update = vi.fn(() => ({
      set: () => ({ where: async () => undefined }),
    }));
    const exec = { update } as never;
    await bumpObligationCounter(exec, "t-1", "turns", -5);
    await bumpObligationCounter(exec, "t-1", "turns", Number.NaN);
    expect(update).not.toHaveBeenCalled();
  });

  it("counts every tool call as a tool call; forks come only from obligation registration", async () => {
    const updated: unknown[] = [];
    const update = vi.fn(() => ({
      set: (v: unknown) => {
        updated.push(v);
        return { where: async () => undefined };
      },
    }));
    const exec = { update } as never;
    await recordToolCall(exec, "t-1", "Bash");
    await recordToolCall(exec, "t-1", "Agent");
    await recordToolCall(exec, "t-1", "Read");
    expect(update).toHaveBeenCalledTimes(3);
    const keys = updated.map((v) => Object.keys(v as object)[0]).sort();
    expect(keys).toEqual(["toolCalls", "toolCalls", "toolCalls"]);
  });

  it("completes a subagent obligation and bumps only completions, in one transaction", async () => {
    const updated: unknown[] = [];
    const update = vi.fn(() => ({
      set: (v: unknown) => {
        updated.push(v);
        return { where: async () => undefined };
      },
    }));
    const seen: unknown[] = [];
    const exec = {
      update,
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        seen.push(update);
        return fn({ update });
      }),
    } as never;
    await completeSubagentObligation(exec, "t-1", "child-7");
    expect(seen).toHaveLength(1);
    expect(update).toHaveBeenCalledTimes(2);
    const keys = updated.map((v) => Object.keys(v as object)[0]).sort();
    expect(keys).toEqual(["state", "subagentCompletions"]);
  });

  it("survives concurrent counter bumps in one task", async () => {
    const seen: unknown[] = [];
    const update = vi.fn(() => ({
      set: (v: unknown) => {
        seen.push(v);
        return { where: async () => undefined };
      },
    }));
    const exec = { update } as never;
    await Promise.all([
      recordToolCall(exec, "t-1", "Bash"),
      recordToolCall(exec, "t-1", "Read"),
      bumpObligationCounter(exec, "t-1", "turns", 3),
    ]);
    expect(update).toHaveBeenCalledTimes(3);
    expect(seen).toHaveLength(3);
  });
});

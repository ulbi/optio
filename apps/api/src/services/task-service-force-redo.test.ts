import { describe, it, expect, vi, beforeEach } from "vitest";

const hoisted = vi.hoisted(() => ({
  selectRows: [] as unknown[][],
  txHook: null as (() => void) | null,
  txCalls: 0,
  returning: vi.fn(),
  updateSet: vi.fn(),
}));

vi.mock("../db/client.js", () => {
  const db: Record<string, unknown> = {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(async () => hoisted.selectRows.shift() ?? []),
      })),
    })),
    update: vi.fn(() => ({
      set: (...args: unknown[]) => {
        hoisted.updateSet(...args);
        return {
          where: vi.fn(() => ({ returning: hoisted.returning })),
        };
      },
    })),
    delete: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
    insert: vi.fn(() => ({ values: vi.fn().mockResolvedValue(undefined) })),
  };
  db.transaction = vi.fn(async (fn: (tx: unknown) => unknown) => {
    hoisted.txCalls++;
    hoisted.txHook?.();
    return fn(db);
  });
  return { db };
});

const mockResetRunAttempt = vi.fn();
const mockStopPreviousAttempt = vi.fn();
vi.mock("./run-log-service.js", () => ({
  resetRunAttempt: (...args: unknown[]) => mockResetRunAttempt(...args),
  stopPreviousAttempt: (...args: unknown[]) => mockStopPreviousAttempt(...args),
}));

vi.mock("./pruned-run.js", () => ({
  isPromptPruned: () => false,
  RunPrunedError: class RunPrunedError extends Error {},
}));

vi.mock("./event-bus.js", () => ({ publishEvent: vi.fn().mockResolvedValue(undefined) }));

vi.mock("../logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mockMarkPrDraftBeforeWork = vi.fn();
const mockRestorePrReadyIfWorkNotPending = vi.fn();
vi.mock("./pr-draft-sync.js", () => ({
  markPrDraftBeforeWork: (...args: unknown[]) => mockMarkPrDraftBeforeWork(...args),
  restorePrReadyIfWorkNotPending: (...args: unknown[]) =>
    mockRestorePrReadyIfWorkNotPending(...args),
}));

vi.mock("../db/schema.js", () => ({
  tasks: { id: "id", prUrl: "prUrl", metadata: "metadata", createdAt: "createdAt" },
  taskEvents: { taskId: "taskId", createdAt: "createdAt", userId: "userId" },
  taskLogs: { taskId: "taskId" },
  users: { id: "id" },
  repos: { repoUrl: "repoUrl" },
  workRuns: { id: "id" },
}));

import { forceRedoTask } from "./task-service.js";

function taskRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    state: "failed",
    workspaceId: "ws-1",
    repoUrl: "https://github.com/org/repo",
    prUrl: "https://github.com/org/repo/pull/12",
    prNumber: 12,
    settings: { cautiousMode: true },
    localTerminalId: null,
    metadata: null,
    ...overrides,
  };
}

describe("forceRedoTask draft gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.selectRows = [];
    hoisted.txHook = null;
    hoisted.txCalls = 0;
    mockResetRunAttempt.mockImplementation(
      async (_tx: unknown, _key: unknown, cb: (fresh: unknown) => unknown) => {
        await cb({});
        return { previous: null };
      },
    );
    hoisted.returning.mockResolvedValue([{ id: "task-1" }]);
  });

  it("marks the PR draft before clearing the task's PR fields", async () => {
    const events: string[] = [];
    hoisted.selectRows = [[taskRow()], [taskRow({ state: "queued", prUrl: null, prNumber: null })]];
    hoisted.txHook = () => events.push("transaction");
    mockMarkPrDraftBeforeWork.mockImplementation(async () => {
      events.push("draft");
    });

    await forceRedoTask("task-1");

    expect(events).toEqual(["draft", "transaction"]);
    expect(mockMarkPrDraftBeforeWork).toHaveBeenCalledWith({
      repoUrl: "https://github.com/org/repo",
      workspaceId: "ws-1",
      prUrl: "https://github.com/org/repo/pull/12",
      prNumber: 12,
      taskId: "task-1",
      settings: { cautiousMode: true },
    });
    expect(hoisted.updateSet).toHaveBeenCalledWith(
      expect.objectContaining({ state: "queued", prUrl: null, prNumber: null }),
    );
  });

  it("aborts without a transaction when the draft flip fails", async () => {
    hoisted.selectRows = [[taskRow()]];
    mockMarkPrDraftBeforeWork.mockRejectedValue(new Error("flip failed"));

    await expect(forceRedoTask("task-1")).rejects.toThrow("flip failed");

    expect(hoisted.txCalls).toBe(0);
    expect(hoisted.updateSet).not.toHaveBeenCalled();
    expect(mockResetRunAttempt).not.toHaveBeenCalled();
    expect(mockRestorePrReadyIfWorkNotPending).not.toHaveBeenCalled();
  });

  it("restores the PR ready when the reset transaction fails after marking it draft", async () => {
    hoisted.selectRows = [[taskRow()]];
    mockMarkPrDraftBeforeWork.mockResolvedValue(undefined);
    mockResetRunAttempt.mockRejectedValueOnce(new Error("db down"));

    await expect(forceRedoTask("task-1")).rejects.toThrow("db down");

    expect(mockRestorePrReadyIfWorkNotPending).toHaveBeenCalledWith({
      repoUrl: "https://github.com/org/repo",
      workspaceId: "ws-1",
      prUrl: "https://github.com/org/repo/pull/12",
      prNumber: 12,
      taskId: "task-1",
      settings: { cautiousMode: true },
    });
  });
});

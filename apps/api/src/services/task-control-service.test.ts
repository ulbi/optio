import { beforeEach, describe, expect, it, vi } from "vitest";

const getTask = vi.fn();
const transitionTask = vi.fn();
const forceRedoTask = vi.fn();
const queueAdd = vi.fn();
const queueGetJobs = vi.fn();
const markPrDraftBeforeWork = vi.fn();
const restorePrReadyIfWorkNotPending = vi.fn();
const dbUpdate = vi.fn();

vi.mock("./task-service.js", () => ({
  getTask: (...a: unknown[]) => getTask(...a),
  transitionTask: (...a: unknown[]) => transitionTask(...a),
  forceRedoTask: (...a: unknown[]) => forceRedoTask(...a),
}));
vi.mock("../workers/task-worker.js", () => ({
  taskQueue: {
    add: (...a: unknown[]) => queueAdd(...a),
    getJobs: (...a: unknown[]) => queueGetJobs(...a),
  },
}));
vi.mock("./pr-draft-sync.js", () => ({
  markPrDraftBeforeWork: (...a: unknown[]) => markPrDraftBeforeWork(...a),
  restorePrReadyIfWorkNotPending: (...a: unknown[]) => restorePrReadyIfWorkNotPending(...a),
}));
vi.mock("../db/client.js", () => ({
  db: { update: (...a: unknown[]) => dbUpdate(...a) },
}));
vi.mock("../db/schema.js", () => ({ tasks: { id: "id" } }));

const { controlTask } = await import("./task-control-service.js");

function task(over: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    state: "needs_attention",
    repoUrl: "https://github.com/acme/app",
    workspaceId: "ws-1",
    prUrl: "https://github.com/acme/app/pull/42",
    prNumber: 42,
    settings: { cautiousMode: false },
    sessionId: "sess-1",
    lastPodId: null,
    priority: 100,
    attempt: 1,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getTask.mockResolvedValue(task());
  transitionTask.mockResolvedValue({ id: "task-1", state: "queued" });
  strongReset();
});

function strongReset() {
  markPrDraftBeforeWork.mockResolvedValue(undefined);
  restorePrReadyIfWorkNotPending.mockResolvedValue(undefined);
  queueGetJobs.mockResolvedValue([]);
  const chain: Record<string, unknown> = {};
  chain.set = vi.fn().mockReturnValue(chain);
  chain.where = vi.fn().mockResolvedValue([]);
  dbUpdate.mockReturnValue(chain);
}

describe("controlTask draft gating", () => {
  it("marks the PR draft before user_retry and enqueues from the PR branch", async () => {
    await controlTask("task-1", "retry");

    expect(markPrDraftBeforeWork).toHaveBeenCalledWith({
      repoUrl: "https://github.com/acme/app",
      workspaceId: "ws-1",
      prUrl: "https://github.com/acme/app/pull/42",
      prNumber: 42,
      taskId: "task-1",
      settings: { cautiousMode: false },
    });
    expect(markPrDraftBeforeWork.mock.invocationCallOrder[0]).toBeLessThan(
      transitionTask.mock.invocationCallOrder[0],
    );
    expect(transitionTask).toHaveBeenCalledWith(
      "task-1",
      "queued",
      "user_retry",
      undefined,
      undefined,
    );
    expect(queueAdd).toHaveBeenCalledWith(
      "process-task",
      expect.objectContaining({ taskId: "task-1", restartFromBranch: true }),
      expect.any(Object),
    );
  });

  it("marks the PR draft before user_resume", async () => {
    await controlTask("task-1", "resume", { prompt: "fix it", userId: "u-1" });

    expect(markPrDraftBeforeWork).toHaveBeenCalledTimes(1);
    expect(markPrDraftBeforeWork.mock.invocationCallOrder[0]).toBeLessThan(
      transitionTask.mock.invocationCallOrder[0],
    );
    expect(transitionTask).toHaveBeenCalledWith("task-1", "queued", "user_resume", "fix it");
  });

  it("marks the PR draft before force_restart", async () => {
    await controlTask("task-1", "restart", { prompt: "restart" });

    expect(markPrDraftBeforeWork).toHaveBeenCalledTimes(1);
    expect(markPrDraftBeforeWork.mock.invocationCallOrder[0]).toBeLessThan(
      transitionTask.mock.invocationCallOrder[0],
    );
    expect(transitionTask).toHaveBeenCalledWith("task-1", "queued", "force_restart", "restart");
  });

  it("refuses retry in a state that cannot transition to queued before touching the PR", async () => {
    getTask.mockResolvedValue(task({ state: "completed" }));

    await expect(controlTask("task-1", "retry")).rejects.toBeInstanceOf(Error);

    expect(markPrDraftBeforeWork).not.toHaveBeenCalled();
    expect(transitionTask).not.toHaveBeenCalled();
  });

  it("leaves the task untouched and propagates the error when the draft toggle fails", async () => {
    markPrDraftBeforeWork.mockRejectedValueOnce(new Error("github down"));

    await expect(controlTask("task-1", "retry")).rejects.toThrow("github down");

    expect(transitionTask).not.toHaveBeenCalled();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it("restores the PR to ready when the transition loses a race after the draft flip", async () => {
    transitionTask.mockRejectedValueOnce(new Error("StateRaceError: needs_attention -> queued"));

    await expect(controlTask("task-1", "resume")).rejects.toThrow("StateRaceError");

    expect(restorePrReadyIfWorkNotPending).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        prUrl: "https://github.com/acme/app/pull/42",
      }),
      "task-1",
    );
  });

  it("does not restore the PR when the draft flip itself fails", async () => {
    markPrDraftBeforeWork.mockRejectedValueOnce(new Error("github down"));

    await expect(controlTask("task-1", "resume")).rejects.toThrow("github down");

    expect(restorePrReadyIfWorkNotPending).not.toHaveBeenCalled();
  });

  it("does not touch the draft state on cancel", async () => {
    await controlTask("task-1", "cancel");

    expect(markPrDraftBeforeWork).not.toHaveBeenCalled();
    expect(transitionTask).toHaveBeenCalledWith(
      "task-1",
      "cancelled",
      "user_cancel",
      undefined,
      undefined,
    );
  });

  it("does not touch the draft state on run-now", async () => {
    getTask.mockResolvedValue(task({ state: "queued" }));

    await controlTask("task-1", "run-now");

    expect(markPrDraftBeforeWork).not.toHaveBeenCalled();
    expect(queueAdd).toHaveBeenCalledWith("process-task", { taskId: "task-1" }, expect.any(Object));
  });
});

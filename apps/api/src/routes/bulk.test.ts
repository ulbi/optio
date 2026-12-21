import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildRouteTestApp } from "../test-utils/build-route-test-app.js";

// ─── Mocks ───

const mockTransitionTask = vi.fn();

vi.mock("../services/task-service.js", () => ({
  transitionTask: (...args: unknown[]) => mockTransitionTask(...args),
}));

const mockMarkPrDraftBeforeWork = vi.fn();
const mockRestorePrReadyIfWorkNotPending = vi.fn();
vi.mock("../services/pr-draft-sync.js", () => ({
  markPrDraftBeforeWork: (...args: unknown[]) => mockMarkPrDraftBeforeWork(...args),
  restorePrReadyIfWorkNotPending: (...args: unknown[]) =>
    mockRestorePrReadyIfWorkNotPending(...args),
}));

const mockQueueAdd = vi.fn().mockResolvedValue(undefined);
vi.mock("../workers/task-worker.js", () => ({
  taskQueue: {
    add: (...args: unknown[]) => mockQueueAdd(...args),
  },
}));

const mockDbSelect = vi.fn();
vi.mock("../db/client.js", () => ({
  db: {
    select: (...args: unknown[]) => mockDbSelect(...args),
  },
}));

vi.mock("../db/schema.js", () => ({
  tasks: {
    id: "id",
    state: "state",
    workspaceId: "workspaceId",
    ownerUserId: "ownerUserId",
    repoUrl: "repoUrl",
    prUrl: "prUrl",
    prNumber: "prNumber",
    settings: "settings",
  },
}));

import { bulkRoutes } from "./bulk.js";

// ─── Helpers ───

async function buildTestApp(): Promise<FastifyInstance> {
  return buildRouteTestApp(bulkRoutes);
}

describe("POST /api/tasks/bulk/retry-failed", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockMarkPrDraftBeforeWork.mockResolvedValue(undefined);
    mockRestorePrReadyIfWorkNotPending.mockResolvedValue(undefined);
    app = await buildTestApp();
  });

  it("retries all failed tasks", async () => {
    const chainable = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([{ id: "task-1" }, { id: "task-2" }]),
    };
    mockDbSelect.mockReturnValue(chainable);
    mockTransitionTask.mockResolvedValue(undefined);

    const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/retry-failed" });

    expect(res.statusCode).toBe(200);
    expect(res.json().retried).toBe(2);
    expect(res.json().total).toBe(2);
    expect(mockTransitionTask).toHaveBeenCalledTimes(2);
    expect(mockQueueAdd).toHaveBeenCalledTimes(2);
  });

  it("skips tasks that fail to transition", async () => {
    const chainable = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([{ id: "task-1" }, { id: "task-2" }]),
    };
    mockDbSelect.mockReturnValue(chainable);
    mockTransitionTask
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Invalid transition"));

    const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/retry-failed" });

    expect(res.statusCode).toBe(200);
    expect(res.json().retried).toBe(1);
    expect(res.json().total).toBe(2);
  });

  it("marks each task PR draft before transitioning it back to queued", async () => {
    const events: string[] = [];
    const failedTask = {
      id: "task-1",
      ownerUserId: null,
      workspaceId: "ws-1",
      repoUrl: "https://github.com/org/repo",
      prUrl: "https://github.com/org/repo/pull/7",
      prNumber: 7,
      settings: { cautiousMode: true },
    };
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([failedTask]),
    });
    mockMarkPrDraftBeforeWork.mockImplementation(async () => {
      events.push("draft");
    });
    mockTransitionTask.mockImplementation(async () => {
      events.push("transition");
    });

    const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/retry-failed" });

    expect(res.statusCode).toBe(200);
    expect(events).toEqual(["draft", "transition"]);
    expect(mockMarkPrDraftBeforeWork).toHaveBeenCalledWith({
      repoUrl: failedTask.repoUrl,
      workspaceId: "ws-1",
      prUrl: failedTask.prUrl,
      prNumber: 7,
      taskId: "task-1",
      settings: failedTask.settings,
    });
  });

  it("skips a task and does not transition it when the draft flip fails", async () => {
    const chainable = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([
        {
          id: "task-1",
          workspaceId: "ws-1",
          repoUrl: "https://github.com/org/repo",
          prUrl: "https://github.com/org/repo/pull/7",
          prNumber: 7,
        },
        {
          id: "task-2",
          workspaceId: "ws-1",
          repoUrl: "https://github.com/org/repo",
          prUrl: "https://github.com/org/repo/pull/8",
          prNumber: 8,
        },
      ]),
    };
    mockDbSelect.mockReturnValue(chainable);
    mockMarkPrDraftBeforeWork
      .mockRejectedValueOnce(new Error("flip failed"))
      .mockResolvedValueOnce(undefined);
    mockTransitionTask.mockResolvedValue(undefined);

    const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/retry-failed" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ retried: 1, total: 2 });
    expect(mockTransitionTask).toHaveBeenCalledTimes(1);
    expect(mockTransitionTask).toHaveBeenCalledWith("task-2", "queued", "bulk_retry");
    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    expect(mockRestorePrReadyIfWorkNotPending).not.toHaveBeenCalled();
  });

  it("restores the PR ready when a bulk retry transition fails after marking it draft", async () => {
    const failedTask = {
      id: "task-race",
      ownerUserId: null,
      workspaceId: "ws-1",
      repoUrl: "https://github.com/org/repo",
      prUrl: "https://github.com/org/repo/pull/7",
      prNumber: 7,
      settings: { cautiousMode: true },
    };
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([failedTask]),
    });
    mockMarkPrDraftBeforeWork.mockResolvedValue(undefined);
    mockTransitionTask.mockRejectedValueOnce(new Error("state race"));

    const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/retry-failed" });

    expect(res.statusCode).toBe(200);
    expect(res.json().retried).toBe(0);
    expect(mockRestorePrReadyIfWorkNotPending).toHaveBeenCalledWith({
      repoUrl: failedTask.repoUrl,
      workspaceId: "ws-1",
      prUrl: failedTask.prUrl,
      prNumber: 7,
      taskId: "task-race",
      settings: failedTask.settings,
    });
    expect(mockQueueAdd).not.toHaveBeenCalled();
  });

  it("re-enqueues a retried task with a PR from its branch", async () => {
    const chainable = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([
        {
          id: "task-pr",
          ownerUserId: null,
          workspaceId: "ws-1",
          repoUrl: "https://github.com/acme/app",
          prUrl: "https://github.com/acme/app/pull/5",
          prNumber: 5,
          settings: null,
        },
      ]),
    };
    mockDbSelect.mockReturnValue(chainable);
    mockTransitionTask.mockResolvedValue(undefined);

    const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/retry-failed" });

    expect(res.statusCode).toBe(200);
    expect(mockQueueAdd).toHaveBeenCalledWith(
      "process-task",
      expect.objectContaining({ taskId: "task-pr", restartFromBranch: true }),
      expect.any(Object),
    );
  });

  it("returns zero when no failed tasks exist", async () => {
    const chainable = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn().mockResolvedValue([]),
    };
    mockDbSelect.mockReturnValue(chainable);

    const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/retry-failed" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ retried: 0, total: 0 });
  });
});

describe("POST /api/tasks/bulk/cancel-active", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = await buildTestApp();
  });

  it("cancels all running and queued tasks", async () => {
    const chainable = {
      from: vi.fn().mockReturnThis(),
      where: vi.fn(),
    };
    chainable.where
      .mockResolvedValueOnce([{ id: "task-1", state: "running" }]) // running
      .mockResolvedValueOnce([{ id: "task-2", state: "queued" }]); // queued

    mockDbSelect.mockReturnValue(chainable);
    mockTransitionTask.mockResolvedValue(undefined);

    const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/cancel-active" });

    expect(res.statusCode).toBe(200);
    expect(res.json().cancelled).toBe(2);
    expect(res.json().total).toBe(2);
  });
});

describe("bulk task ownership", () => {
  it.each(["member", "admin"] as const)(
    "never retries someone else's personal work for a %s",
    async (workspaceRole) => {
      vi.clearAllMocks();
      mockDbSelect.mockReturnValue({
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue([
          { id: "org", ownerUserId: null },
          { id: "mine", ownerUserId: "user-1" },
          { id: "theirs", ownerUserId: "user-2" },
        ]),
      });
      mockTransitionTask.mockResolvedValue(undefined);
      const app = await buildRouteTestApp(bulkRoutes, {
        user: { id: "user-1", workspaceId: "ws-1", workspaceRole },
      });
      try {
        const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/retry-failed" });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ retried: 2, total: 2 });
        expect(mockTransitionTask.mock.calls.map(([id]) => id)).toEqual(["org", "mine"]);
      } finally {
        await app.close();
      }
    },
  );

  it("never cancels someone else's personal work", async () => {
    vi.clearAllMocks();
    const where = vi
      .fn()
      .mockResolvedValueOnce([{ id: "theirs", ownerUserId: "user-2" }])
      .mockResolvedValueOnce([{ id: "mine", ownerUserId: "user-1" }]);
    mockDbSelect.mockReturnValue({ from: vi.fn().mockReturnThis(), where });
    mockTransitionTask.mockResolvedValue(undefined);
    const app = await buildTestApp();
    try {
      const res = await app.inject({ method: "POST", url: "/api/tasks/bulk/cancel-active" });
      expect(res.json()).toEqual({ cancelled: 1, total: 1 });
      expect(mockTransitionTask.mock.calls.map(([id]) => id)).toEqual(["mine"]);
    } finally {
      await app.close();
    }
  });
});

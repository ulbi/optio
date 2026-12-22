import { describe, it, expect, vi, beforeEach } from "vitest";
import { PrReviewState, TaskState, WorkflowRunState } from "@optio/shared";
import type { Action, RepoAction, StandaloneAction, WorldSnapshot, Run } from "@optio/shared";

// ─── Mocks ───
vi.mock("./reconcile-snapshot.js", () => ({
  currentMergePolicy: async () => ({ reviewRequired: false }),
}));

const mockDbUpdate = vi.fn();
const mockTransitionTask = vi.fn();
const mockTaskQueueAdd = vi.fn();
const mockWorkflowQueueAdd = vi.fn();
const mockLaunchReview = vi.fn();
const mockMergePR = vi.fn();
const mockReadPR = vi.fn();
const mockReadReviews = vi.fn();
const mockReadChecks = vi.fn();
const mockRedisSet = vi.fn();
const mockRedisGet = vi.fn();
const mockGetPlatform = vi.fn();
const mockPublishWorkflowRunEvent = vi.fn();
const mockEnqueueWebhookEvent = vi.fn();
const mockGetWorkflowRun = vi.fn();
const mockGetWorkflow = vi.fn();
const mockMarkPrDraftBeforeWork = vi.fn();
const mockRestorePrReadyIfWorkNotPending = vi.fn();
const mockEnqueueReviewRun = vi.fn();
const mockSubmitReview = vi.fn();
const mockTransitionPrReview = vi.fn();
const mockMarkStale = vi.fn();
const mockAssertDraftGateForReview = vi.fn();

vi.mock("./pr-review-service.js", () => {
  class ReviewGateError extends Error {
    statusCode = 409;
    constructor(
      public reasonCode: string,
      message: string,
      public transient = false,
    ) {
      super(message);
      this.name = "ReviewGateError";
    }
  }
  return {
    ReviewGateError,
    enqueueReviewRun: (...a: unknown[]) => mockEnqueueReviewRun(...a),
    submitReview: (...a: unknown[]) => mockSubmitReview(...a),
    transitionPrReview: (...a: unknown[]) => mockTransitionPrReview(...a),
    markStale: (...a: unknown[]) => mockMarkStale(...a),
    assertDraftGateForReview: (...a: unknown[]) => mockAssertDraftGateForReview(...a),
  };
});

vi.mock("./pr-draft-sync.js", () => ({
  markPrDraftBeforeWork: (...a: unknown[]) => mockMarkPrDraftBeforeWork(...a),
  markPrReadyAfterWork: vi.fn(),
  markPrReadyAfterWorkWithRetry: vi.fn().mockResolvedValue(true),
  restorePrReadyIfWorkNotPending: (...a: unknown[]) => mockRestorePrReadyIfWorkNotPending(...a),
}));

function chainable(returning: unknown) {
  const obj: Record<string, unknown> = {};
  for (const m of ["set", "where"]) {
    obj[m] = vi.fn().mockReturnValue(obj);
  }
  obj.returning = vi.fn().mockResolvedValue(returning);
  return obj;
}

vi.mock("../db/client.js", () => ({
  db: {
    update: (...args: unknown[]) => mockDbUpdate(...args),
  },
}));

vi.mock("../db/schema.js", () => ({
  tasks: {
    id: "id",
    updatedAt: "updated_at",
    reconcileBackoffUntil: "reconcile_backoff_until",
    reconcileAttempts: "reconcile_attempts",
    errorMessage: "error_message",
  },
  workflowRuns: { id: "id", updatedAt: "updated_at", state: "state" },
  prReviews: {
    id: "id",
    updatedAt: "updated_at",
    reconcileBackoffUntil: "reconcile_backoff_until",
    reconcileAttempts: "reconcile_attempts",
    errorMessage: "error_message",
  },
}));

vi.mock("./task-service.js", () => ({
  transitionTask: (...args: unknown[]) => mockTransitionTask(...args),
}));

vi.mock("../workers/task-worker.js", () => ({
  taskQueue: { add: (...args: unknown[]) => mockTaskQueueAdd(...args) },
}));

vi.mock("../workers/workflow-worker.js", () => ({
  workflowRunQueue: { add: (...args: unknown[]) => mockWorkflowQueueAdd(...args) },
}));

vi.mock("./review-service.js", () => ({
  launchReview: (...args: unknown[]) => mockLaunchReview(...args),
}));

vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: (...args: unknown[]) => mockGetPlatform(...args),
}));

vi.mock("./event-bus.js", () => ({
  getRedisClient: () => ({ set: mockRedisSet, get: mockRedisGet }),
  publishWorkflowRunEvent: (...args: unknown[]) => mockPublishWorkflowRunEvent(...args),
}));

vi.mock("../workers/webhook-worker.js", () => ({
  enqueueWebhookEvent: (...args: unknown[]) => mockEnqueueWebhookEvent(...args),
}));

const mockTransitionWorkflowRunCas = vi.fn();
vi.mock("./workflow-service.js", () => ({
  getWorkflowRun: (...args: unknown[]) => mockGetWorkflowRun(...args),
  getWorkflow: (...args: unknown[]) => mockGetWorkflow(...args),
  transitionWorkflowRunCas: (...args: unknown[]) => mockTransitionWorkflowRunCas(...args),
}));

const mockEnqueueReconcile = vi.fn().mockResolvedValue(undefined);

vi.mock("./reconcile-queue.js", () => ({
  enqueueReconcile: (...args: unknown[]) => mockEnqueueReconcile(...args),
}));

vi.mock("../logger.js", () => ({
  logger: {
    child: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

// Import AFTER mocks
import { executeAction } from "./reconcile-executor.js";
import { GitHubApiError } from "./git-platform/github.js";
import { GitLabApiError, GitLabNotReadyError } from "./git-platform/gitlab.js";

// ─── Fixtures ───

const BASE_VERSION = new Date("2026-04-17T12:00:00Z");
const NOW = new Date("2026-04-17T12:05:00Z");

function repoSnapshot(overrides: Partial<WorldSnapshot> = {}): WorldSnapshot {
  const run: Run = {
    kind: "repo",
    ref: { kind: "repo", id: "task-1" },
    spec: {
      repoUrl: "https://github.com/acme/repo",
      repoBranch: "main",
      agentType: "claude-code",
      prompt: "fix",
      title: "Fix",
      taskType: "coding",
      maxRetries: 3,
      priority: 100,
      ignoreOffPeak: false,
      parentTaskId: null,
      blocksParent: false,
      workspaceId: "ws-1",
      runTarget: "cluster",
    },
    status: {
      state: TaskState.QUEUED,
      prUrl: null,
      prNumber: null,
      prState: null,
      prChecksStatus: null,
      prReviewStatus: null,
      prReviewComments: null,
      containerId: null,
      sessionId: null,
      worktreeState: null,
      lastPodId: null,
      lastActivityAt: null,
      retryCount: 0,
      errorMessage: null,
      costUsd: null,
      startedAt: null,
      completedAt: null,
      controlIntent: null,
      reconcileBackoffUntil: null,
      reconcileAttempts: 0,
      updatedAt: BASE_VERSION,
    },
  };
  return {
    now: NOW,
    run,
    pod: null,
    pr: null,
    dependencies: [],
    blockingSubtasks: [],
    capacity: { global: { running: 0, max: 5 } },
    heartbeat: { lastActivityAt: null, isStale: false, silentForMs: 0 },
    settings: {
      stallThresholdMs: 300_000,
      autoMerge: false,
      cautiousMode: false,
      autoResume: false,
      reviewEnabled: false,
      reviewTrigger: null,
      offPeakOnly: false,
      offPeakActive: false,
      hasReviewSubtask: false,
      maxAutoResumes: 10,
      recentAutoResumeCount: 0,
    },
    readErrors: [],
    ...overrides,
  };
}

function standaloneSnapshot(overrides: Partial<WorldSnapshot> = {}): WorldSnapshot {
  const run: Run = {
    kind: "standalone",
    ref: { kind: "standalone", id: "run-1" },
    spec: {
      workflowId: "wf-1",
      workflowEnabled: true,
      agentRuntime: "claude-code",
      promptRendered: "do",
      params: null,
      maxConcurrent: 5,
      maxRetries: 3,
      workspaceId: "ws-1",
      runTarget: "cluster",
    },
    status: {
      state: WorkflowRunState.QUEUED,
      costUsd: null,
      errorMessage: null,
      sessionId: null,
      podName: null,
      retryCount: 0,
      startedAt: null,
      finishedAt: null,
      controlIntent: null,
      reconcileBackoffUntil: null,
      reconcileAttempts: 0,
      updatedAt: BASE_VERSION,
    },
  };
  return {
    now: NOW,
    run,
    pod: null,
    pr: null,
    dependencies: [],
    blockingSubtasks: [],
    capacity: { global: { running: 0, max: 5 } },
    heartbeat: { lastActivityAt: null, isStale: false, silentForMs: 0 },
    settings: {
      stallThresholdMs: 300_000,
      autoMerge: false,
      cautiousMode: false,
      autoResume: false,
      reviewEnabled: false,
      reviewTrigger: null,
      offPeakOnly: false,
      offPeakActive: false,
      hasReviewSubtask: false,
      maxAutoResumes: 0,
      recentAutoResumeCount: 0,
    },
    readErrors: [],
    ...overrides,
  };
}

function prReviewSnapshot(): WorldSnapshot {
  return {
    now: NOW,
    run: {
      kind: "pr-review",
      ref: { kind: "pr-review", id: "review-1" },
      spec: {
        prUrl: "https://github.com/acme/repo/pull/3",
        prNumber: 3,
        repoOwner: "acme",
        repoName: "repo",
        repoUrl: "https://github.com/acme/repo",
        workspaceId: null,
        origin: "auto",
        userEngaged: false,
        autoSubmitted: false,
        headSha: "abc",
        autoSubmitOnReady: true,
        maxAutoRereviews: 3,
      },
      status: {
        state: PrReviewState.QUEUED,
        verdict: null,
        summary: null,
        fileComments: null,
        submittedAt: null,
        errorMessage: null,
        controlIntent: null,
        latestRunKind: null,
        latestRunState: null,
        recentAutoRereviewCount: 0,
        reconcileBackoffUntil: null,
        reconcileAttempts: 0,
        updatedAt: BASE_VERSION,
      },
    },
    pod: null,
    pr: null,
    dependencies: [],
    blockingSubtasks: [],
    capacity: { global: { running: 0, max: 5 } },
    heartbeat: { lastActivityAt: null, isStale: false, silentForMs: 0 },
    settings: {
      stallThresholdMs: 300_000,
      autoMerge: false,
      cautiousMode: false,
      autoResume: false,
      reviewEnabled: false,
      reviewTrigger: null,
      offPeakOnly: false,
      offPeakActive: false,
      hasReviewSubtask: false,
      maxAutoResumes: 10,
      recentAutoResumeCount: 0,
      draftGatedReview: true,
      maxAutoRereviews: 3,
    },
    readErrors: [],
  };
}

// ─── Tests ───

describe("reconcile-executor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("simple actions", () => {
    it("noop → skipped", async () => {
      const outcome = await executeAction({ kind: "noop", reason: "idle" }, repoSnapshot());
      expect(outcome.status).toBe("skipped");
      expect(outcome.reason).toBe("idle");
    });

    it("requeueSoon → skipped (worker re-enqueues)", async () => {
      const action: Action = {
        kind: "requeueSoon",
        delayMs: 10_000,
        reason: "capacity",
      };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("skipped");
      expect(mockDbUpdate).not.toHaveBeenCalled();
    });
  });

  describe("deferWithBackoff", () => {
    it("writes backoff_until and increments attempts for repo runs", async () => {
      const chain = chainable([{ id: "task-1" }]);
      mockDbUpdate.mockReturnValue(chain);

      const action: Action = {
        kind: "deferWithBackoff",
        untilMs: NOW.getTime() + 60_000,
        reason: "github_timeout",
      };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("applied");
      expect(chain.set).toHaveBeenCalledWith(
        expect.objectContaining({
          reconcileBackoffUntil: expect.any(Date),
          reconcileAttempts: 1,
        }),
      );
    });

    it("returns stale when CAS fails", async () => {
      mockDbUpdate.mockReturnValue(chainable([]));
      const action: Action = {
        kind: "deferWithBackoff",
        untilMs: NOW.getTime() + 60_000,
        reason: "x",
      };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("stale");
    });
  });

  describe("repo transition", () => {
    it("marks the PR draft before a pr_opened → needs_attention transition", async () => {
      mockDbUpdate.mockReturnValue(chainable([{ id: "task-1" }]));
      mockTransitionTask.mockResolvedValue({ id: "task-1", state: "needs_attention" });
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.prNumber = 42;

      const action: RepoAction = {
        kind: "transition",
        to: TaskState.NEEDS_ATTENTION,
        trigger: "review_changes_requested",
        reason: "changes requested",
      };
      const outcome = await executeAction(action, snap);
      expect(outcome.status).toBe("applied");
      expect(mockMarkPrDraftBeforeWork).toHaveBeenCalledWith({
        repoUrl: "https://github.com/acme/repo",
        workspaceId: "ws-1",
        prUrl: "https://github.com/acme/repo/pull/42",
        prNumber: 42,
        taskId: "task-1",
        settings: { cautiousMode: false },
      });
      expect(mockMarkPrDraftBeforeWork.mock.invocationCallOrder[0]).toBeLessThan(
        mockTransitionTask.mock.invocationCallOrder[0],
      );
    });

    it("marks the PR draft before a resume/retry transition to queued", async () => {
      mockDbUpdate.mockReturnValue(chainable([{ id: "task-1" }]));
      mockTransitionTask.mockResolvedValue({ id: "task-1", state: "queued" });
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.NEEDS_ATTENTION;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.prNumber = 42;
      snap.settings.cautiousMode = true;

      const action: RepoAction = {
        kind: "transition",
        to: TaskState.QUEUED,
        trigger: "auto_resume_ci-fix",
        reason: "resume",
      };
      const outcome = await executeAction(action, snap);
      expect(outcome.status).toBe("applied");
      expect(mockMarkPrDraftBeforeWork).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "task-1",
          prUrl: "https://github.com/acme/repo/pull/42",
          settings: { cautiousMode: true },
        }),
      );
      expect(mockMarkPrDraftBeforeWork.mock.invocationCallOrder[0]).toBeLessThan(
        mockTransitionTask.mock.invocationCallOrder[0],
      );
    });

    it("does not toggle the draft state when a PR is completed", async () => {
      mockDbUpdate.mockReturnValue(chainable([{ id: "task-1" }]));
      mockTransitionTask.mockResolvedValue({ id: "task-1", state: "completed" });
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";

      const action: RepoAction = {
        kind: "transition",
        to: TaskState.COMPLETED,
        trigger: "pr_merged",
        reason: "merged",
      };
      const outcome = await executeAction(action, snap);
      expect(outcome.status).toBe("applied");
      expect(mockMarkPrDraftBeforeWork).not.toHaveBeenCalled();
    });

    it("does not transition when the draft toggle fails", async () => {
      mockDbUpdate.mockReturnValue(chainable([{ id: "task-1" }]));
      mockMarkPrDraftBeforeWork.mockRejectedValueOnce(new Error("github down"));
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";

      const action: RepoAction = {
        kind: "transition",
        to: TaskState.NEEDS_ATTENTION,
        trigger: "review_changes_requested",
        reason: "changes requested",
      };
      const outcome = await executeAction(action, snap);
      expect(outcome.status).toBe("error");
      expect(mockTransitionTask).not.toHaveBeenCalled();
    });

    it("restores the PR to ready when the CAS goes stale after a successful draft flip", async () => {
      mockDbUpdate.mockReturnValue(chainable([]));
      mockMarkPrDraftBeforeWork.mockResolvedValueOnce(undefined);
      mockRestorePrReadyIfWorkNotPending.mockResolvedValueOnce(undefined);
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.prNumber = 42;

      const outcome = await executeAction(
        {
          kind: "transition",
          to: TaskState.NEEDS_ATTENTION,
          trigger: "review_changes_requested",
          reason: "changes requested",
        },
        snap,
      );

      expect(outcome.status).toBe("stale");
      expect(mockRestorePrReadyIfWorkNotPending).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "task-1",
          prUrl: "https://github.com/acme/repo/pull/42",
        }),
        "task-1",
        { expectedVersion: BASE_VERSION },
      );
    });

    it("restores the PR to ready when transitionTask loses a state race after the draft flip", async () => {
      const chain = chainable([{ id: "task-1" }]);
      mockDbUpdate.mockReturnValue(chain);
      mockMarkPrDraftBeforeWork.mockResolvedValueOnce(undefined);
      mockRestorePrReadyIfWorkNotPending.mockResolvedValueOnce(undefined);
      mockTransitionTask.mockRejectedValueOnce(new Error("StateRaceError: queued -> running"));
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.prNumber = 42;

      const outcome = await executeAction(
        {
          kind: "transition",
          to: TaskState.NEEDS_ATTENTION,
          trigger: "review_changes_requested",
          reason: "changes requested",
        },
        snap,
      );

      expect(outcome.status).toBe("stale");
      const newVersion = (chain.set as ReturnType<typeof vi.fn>).mock.calls[0][0].updatedAt;
      expect(newVersion).toBeInstanceOf(Date);
      expect(newVersion).not.toEqual(BASE_VERSION);
      expect(mockRestorePrReadyIfWorkNotPending).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "task-1" }),
        "task-1",
        { expectedVersion: newVersion },
      );
    });

    it("persists a GitHub cooldown when the draft flip is rate limited before a transition", async () => {
      const chain = chainable([{ id: "task-1" }]);
      mockDbUpdate.mockReturnValue(chain);
      mockMarkPrDraftBeforeWork.mockRejectedValueOnce(
        new GitHubApiError(403, "You have exceeded a secondary rate limit", {
          retryAfterMs: 120000,
        }),
      );
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.prNumber = 42;

      const action: RepoAction = {
        kind: "transition",
        to: TaskState.NEEDS_ATTENTION,
        trigger: "review_changes_requested",
        reason: "changes requested",
      };
      const outcome = await executeAction(action, snap);

      expect(outcome.status).toBe("applied");
      expect(outcome.reason).toContain("github_cooldown");
      expect(mockTransitionTask).not.toHaveBeenCalled();
      expect(chain.set).toHaveBeenCalledWith(
        expect.objectContaining({
          reconcileBackoffUntil: expect.anything(),
          errorMessage: expect.stringContaining("secondary rate limit"),
        }),
      );
      const enqueueArgs = mockEnqueueReconcile.mock.calls.at(-1)?.[1] as { delayMs: number };
      expect(enqueueArgs.delayMs).toBeGreaterThanOrEqual(120000);
    });

    it("applies patch + transitionTask on success", async () => {
      const chain = chainable([{ id: "task-1" }]);
      mockDbUpdate.mockReturnValue(chain);
      mockTransitionTask.mockResolvedValue({ id: "task-1", state: "cancelled" });

      const action: RepoAction = {
        kind: "transition",
        to: TaskState.CANCELLED,
        statusPatch: { errorMessage: "Cancelled by user" },
        clearControlIntent: true,
        trigger: "user_cancel",
        reason: "control_intent=cancel",
      };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("applied");
      expect(mockTransitionTask).toHaveBeenCalledWith(
        "task-1",
        TaskState.CANCELLED,
        "user_cancel",
        expect.any(String),
      );
    });

    it("bails before transitionTask when pre-patch CAS fails", async () => {
      mockDbUpdate.mockReturnValue(chainable([]));
      const action: RepoAction = {
        kind: "transition",
        to: TaskState.FAILED,
        statusPatch: { errorMessage: "oops" },
        trigger: "pr_closed",
        reason: "pr_closed",
      };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("stale");
      expect(mockTransitionTask).not.toHaveBeenCalled();
    });

    it("maps StateRaceError from transitionTask to stale", async () => {
      mockDbUpdate.mockReturnValue(chainable([{ id: "task-1" }]));
      mockTransitionTask.mockRejectedValue(new Error("StateRaceError: queued -> running"));

      const action: RepoAction = {
        kind: "transition",
        to: TaskState.RUNNING,
        trigger: "claim",
        reason: "claim",
      };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("stale");
    });
  });

  describe("standalone transition", () => {
    it("goes through the one Job-run transition, CAS'd on the observed state and version", async () => {
      mockTransitionWorkflowRunCas.mockResolvedValue({ id: "run-1", state: "failed" });
      const action: StandaloneAction = {
        kind: "transition",
        to: WorkflowRunState.FAILED,
        statusPatch: { errorMessage: "Cancelled by user" },
        clearControlIntent: true,
        trigger: "user_cancel",
        reason: "cancel",
      };
      const outcome = await executeAction(action, standaloneSnapshot());
      expect(outcome.status).toBe("applied");
      expect(mockTransitionWorkflowRunCas).toHaveBeenCalledWith(
        "run-1",
        WorkflowRunState.QUEUED,
        WorkflowRunState.FAILED,
        {
          reconcileBackoffUntil: null,
          reconcileAttempts: 0,
          errorMessage: "Cancelled by user",
          controlIntent: null,
        },
        { version: BASE_VERSION, wakeReconciler: false },
      );
    });

    it("returns stale when the transition finds a newer row", async () => {
      mockTransitionWorkflowRunCas.mockResolvedValue(null);
      const action: StandaloneAction = {
        kind: "transition",
        to: WorkflowRunState.RUNNING,
        trigger: "claim",
        reason: "claim",
      };
      const outcome = await executeAction(action, standaloneSnapshot());
      expect(outcome.status).toBe("stale");
      expect(mockEnqueueReconcile).not.toHaveBeenCalled();
    });

    it("schedules a delayed reconcile when statusPatch carries a future backoff", async () => {
      mockTransitionWorkflowRunCas.mockResolvedValue({ id: "run-1", state: "queued" });
      // scheduleBackoffReconcile uses Date.now(), not the snapshot's NOW,
      // so the backoff must be in the real wall-clock future.
      const futureBackoff = new Date(Date.now() + 30_000);
      const action: StandaloneAction = {
        kind: "transition",
        to: WorkflowRunState.QUEUED,
        statusPatch: {
          retryCount: 1,
          errorMessage: null,
          reconcileBackoffUntil: futureBackoff,
        },
        trigger: "auto_retry",
        reason: "auto_retry_1/3",
      };
      await executeAction(action, standaloneSnapshot());
      expect(mockEnqueueReconcile).toHaveBeenCalledWith(
        { kind: "standalone", id: "run-1" },
        expect.objectContaining({
          reason: "backoff_expired",
          delayMs: expect.any(Number),
        }),
      );
    });
  });

  describe("requeueForAgent", () => {
    it("enqueues to taskQueue without state change", async () => {
      const action: RepoAction = {
        kind: "requeueForAgent",
        trigger: "reconcile_queued",
        reason: "queued_capacity_available",
      };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("applied");
      expect(mockTaskQueueAdd).toHaveBeenCalledWith(
        "process-task",
        { taskId: "task-1" },
        expect.objectContaining({ priority: 100 }),
      );
      expect(mockTransitionTask).not.toHaveBeenCalled();
    });

    it("applies statusPatch CAS-gated before enqueueing", async () => {
      const chain = chainable([{ id: "task-1" }]);
      mockDbUpdate.mockReturnValue(chain);
      const action: RepoAction = {
        kind: "requeueForAgent",
        statusPatch: { lastActivityAt: NOW },
        trigger: "x",
        reason: "x",
      };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("applied");
      expect(chain.set).toHaveBeenCalledWith(expect.objectContaining({ lastActivityAt: NOW }));
      expect(mockTaskQueueAdd).toHaveBeenCalled();
    });
  });

  describe("enqueueAgent", () => {
    it("enqueues to workflowRunQueue", async () => {
      const action: StandaloneAction = {
        kind: "enqueueAgent",
        trigger: "reconcile_queued",
        reason: "queued_capacity_available",
      };
      const outcome = await executeAction(action, standaloneSnapshot());
      expect(outcome.status).toBe("applied");
      expect(mockWorkflowQueueAdd).toHaveBeenCalledWith(
        "process-workflow-run",
        { workflowRunId: "run-1" },
        expect.any(Object),
      );
    });
  });

  describe("launchReview", () => {
    it("calls launchReview with task id", async () => {
      mockLaunchReview.mockResolvedValue("review-task-id");
      const action: RepoAction = { kind: "launchReview", reason: "ci_pass" };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("applied");
      expect(mockLaunchReview).toHaveBeenCalledWith("task-1");
    });

    it("surfaces review-service errors", async () => {
      mockLaunchReview.mockRejectedValue(new Error("PR not found"));
      const action: RepoAction = { kind: "launchReview", reason: "ci_pass" };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("error");
    });
  });

  describe("autoMergePr", () => {
    beforeEach(() => {
      mockReadPR.mockResolvedValue({
        url: "https://github.com/Acme/Repo/pull/42",
        number: 42,
        headSha: "checked-head",
        state: "open",
        merged: false,
      });
      mockReadReviews.mockResolvedValue([]);
      mockReadChecks.mockResolvedValue([{ status: "completed", conclusion: "success" }]);
    });

    function mergeSnapshot() {
      const snap = repoSnapshot({
        pr: {
          url: "https://github.com/acme/repo/pull/42",
          number: 42,
          state: "open",
          merged: false,
          mergeable: true,
          checksStatus: "passing",
          reviewStatus: "none",
          latestReviewComments: null,
          headSha: "checked-head",
        },
      });
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.settings.autoMerge = true;
      snap.run.status.prUrl = snap.pr!.url;
      snap.run.status.state = TaskState.PR_OPENED;
      return snap;
    }

    it.each(["pending", "failing"])(
      "defers when CI becomes %s after the snapshot",
      async (state) => {
        mockGetPlatform.mockResolvedValue({
          platform: {
            type: "github",
            mergePullRequest: mockMergePR,
            getPullRequest: mockReadPR,
            getReviews: mockReadReviews,
            getCIChecks: mockReadChecks,
          },
          ri: { platform: "github", host: "github.com", owner: "acme", repo: "repo" },
        });
        mockReadChecks.mockResolvedValue([
          { status: state === "pending" ? "queued" : "completed", conclusion: "failure" },
        ]);
        const outcome = await executeAction(
          { kind: "autoMergePr", reason: "auto_merge_ready" },
          mergeSnapshot(),
        );
        expect(outcome).toEqual({ status: "stale", reason: `pr_checks_${state}` });
        expect(mockMergePR).not.toHaveBeenCalled();
        expect(mockTransitionTask).not.toHaveBeenCalled();
      },
    );

    it("does not merge when the CI recheck fails", async () => {
      mockGetPlatform.mockResolvedValue({
        platform: {
          type: "github",
          mergePullRequest: mockMergePR,
          getPullRequest: mockReadPR,
          getReviews: mockReadReviews,
          getCIChecks: mockReadChecks,
        },
        ri: { platform: "github", host: "github.com", owner: "acme", repo: "repo" },
      });
      mockReadChecks.mockRejectedValue(new Error("CI unavailable"));
      const outcome = await executeAction(
        { kind: "autoMergePr", reason: "auto_merge_ready" },
        mergeSnapshot(),
      );
      expect(outcome.status).toBe("error");
      expect(mockMergePR).not.toHaveBeenCalled();
      expect(mockTransitionTask).not.toHaveBeenCalled();
    });

    it("reconciles a new push instead of merging the unchecked head", async () => {
      mockGetPlatform.mockResolvedValue({
        platform: {
          type: "github",
          mergePullRequest: mockMergePR,
          getPullRequest: mockReadPR,
          getReviews: mockReadReviews,
          getCIChecks: mockReadChecks,
        },
        ri: { platform: "github", host: "github.com", owner: "acme", repo: "repo" },
      });
      mockReadPR.mockResolvedValue({ headSha: "new-head", state: "open", merged: false });
      const outcome = await executeAction(
        { kind: "autoMergePr", reason: "auto_merge_ready" },
        mergeSnapshot(),
      );
      expect(outcome).toEqual({ status: "stale", reason: "pr_head_changed" });
      expect(mockReadChecks).not.toHaveBeenCalled();
      expect(mockMergePR).not.toHaveBeenCalled();
    });

    it("waits on the first empty check result and schedules another pass", async () => {
      mockGetPlatform.mockResolvedValue({
        platform: {
          type: "github",
          mergePullRequest: mockMergePR,
          getPullRequest: mockReadPR,
          getReviews: mockReadReviews,
          getCIChecks: mockReadChecks,
        },
        ri: { platform: "github", host: "github.com", owner: "acme", repo: "repo" },
      });
      mockReadChecks.mockResolvedValue([]);
      mockRedisGet.mockImplementation(() => Promise.resolve(String(Date.now())));
      const outcome = await executeAction(
        { kind: "autoMergePr", reason: "auto_merge_ready" },
        mergeSnapshot(),
      );
      expect(outcome).toEqual({ status: "skipped", reason: "auto_merge_waiting_for_checks" });
      expect(mockMergePR).not.toHaveBeenCalled();
      expect(mockEnqueueReconcile).toHaveBeenCalledWith(
        { kind: "repo", id: "task-1" },
        {
          reason: "auto_merge_waiting_for_checks",
          delayMs: expect.any(Number),
        },
      );
    });

    it("keeps CodeCommit auto-merge immediate without CI", async () => {
      mockGetPlatform.mockResolvedValue({
        platform: {
          type: "codecommit",
          mergePullRequest: mockMergePR,
          getPullRequest: mockReadPR,
          getReviews: mockReadReviews,
          getCIChecks: mockReadChecks,
        },
        ri: { owner: "us-east-1", repo: "repo" },
      });
      mockReadChecks.mockResolvedValue([]);
      mockMergePR.mockResolvedValue(undefined);
      mockTransitionTask.mockResolvedValue({ id: "task-1" });
      mockDbUpdate.mockReturnValue(chainable([{ id: "task-1" }]));
      const outcome = await executeAction(
        { kind: "autoMergePr", reason: "auto_merge_ready" },
        mergeSnapshot(),
      );
      expect(outcome.status).toBe("applied");
      expect(mockRedisSet).not.toHaveBeenCalled();
      expect(mockMergePR).toHaveBeenCalled();
    });

    it("merges and transitions to COMPLETED on success", async () => {
      mockGetPlatform.mockResolvedValue({
        platform: {
          type: "github",
          mergePullRequest: mockMergePR,
          getPullRequest: mockReadPR,
          getReviews: mockReadReviews,
          getCIChecks: mockReadChecks,
        },
        ri: { platform: "github", host: "github.com", owner: "acme", repo: "repo" },
      });
      mockMergePR.mockResolvedValue(undefined);
      const chain = chainable([{ id: "task-1" }]);
      mockDbUpdate.mockReturnValue(chain);
      mockTransitionTask.mockResolvedValue({ id: "task-1" });

      const snap = mergeSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.state = TaskState.PR_OPENED;

      const action: RepoAction = { kind: "autoMergePr", reason: "auto_merge_ready" };
      const outcome = await executeAction(action, snap);
      expect(outcome.status).toBe("applied");
      expect(mockMergePR).toHaveBeenCalledWith(
        expect.objectContaining({ owner: "acme" }),
        42,
        "squash",
        "checked-head",
      );
      expect(mockTransitionTask).toHaveBeenCalledWith(
        "task-1",
        TaskState.COMPLETED,
        "auto_merged",
        expect.any(String),
      );
    });

    it("restores the PR to ready when handing changes-requested to a person loses a state race", async () => {
      mockGetPlatform.mockResolvedValue({
        platform: {
          type: "github",
          mergePullRequest: mockMergePR,
          getPullRequest: mockReadPR,
          getReviews: mockReadReviews,
          getCIChecks: mockReadChecks,
        },
        ri: { platform: "github", host: "github.com", owner: "acme", repo: "repo" },
      });
      mockReadReviews.mockResolvedValue([
        { author: "alice", authorId: "1", state: "CHANGES_REQUESTED" },
      ]);
      mockMarkPrDraftBeforeWork.mockResolvedValueOnce(undefined);
      mockTransitionTask.mockRejectedValueOnce(new Error("state race"));
      const snap = mergeSnapshot();
      snap.settings.mergeConfirmationRequired = true;
      snap.settings.autoMergeConfirmed = true;

      const outcome = await executeAction(
        { kind: "autoMergePr", reason: "auto_merge_ready" },
        snap,
      );

      expect(outcome).toEqual({ status: "stale", reason: "state race" });
      expect(mockMarkPrDraftBeforeWork).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "task-1" }),
      );
      expect(mockRestorePrReadyIfWorkNotPending).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "task-1",
          prUrl: "https://github.com/acme/repo/pull/42",
        }),
        "task-1",
        { expectedVersion: snap.run.status.updatedAt },
      );
    });

    it("returns error when merge throws", async () => {
      mockGetPlatform.mockResolvedValue({
        platform: {
          type: "github",
          mergePullRequest: mockMergePR,
          getPullRequest: mockReadPR,
          getReviews: mockReadReviews,
          getCIChecks: mockReadChecks,
        },
        ri: { platform: "github", host: "github.com", owner: "acme", repo: "repo" },
      });
      mockMergePR.mockRejectedValue(new Error("Merge conflict"));

      const snap = mergeSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";

      const action: RepoAction = { kind: "autoMergePr", reason: "auto_merge_ready" };
      const outcome = await executeAction(action, snap);
      expect(outcome.status).toBe("error");
      expect(mockTransitionTask).not.toHaveBeenCalled();
    });

    it("persists a cooldown and does not transition on a secondary rate limit", async () => {
      mockGetPlatform.mockResolvedValue({
        platform: {
          type: "github",
          mergePullRequest: mockMergePR,
          getPullRequest: mockReadPR,
          getReviews: mockReadReviews,
          getCIChecks: mockReadChecks,
        },
        ri: { platform: "github", host: "github.com", owner: "acme", repo: "repo" },
      });
      mockMergePR.mockRejectedValue(
        new GitHubApiError(403, "You have exceeded a secondary rate limit", {
          retryAfterMs: 120000,
        }),
      );
      const chain = chainable([{ id: "task-1" }]);
      mockDbUpdate.mockReturnValue(chain);

      const snap = mergeSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.state = TaskState.PR_OPENED;

      const outcome = await executeAction(
        { kind: "autoMergePr", reason: "auto_merge_ready" },
        snap,
      );

      // Applied (not error) so the worker won't fast-retry; run NOT advanced.
      expect(outcome.status).toBe("applied");
      expect(outcome.reason).toContain("github_cooldown");
      expect(mockTransitionTask).not.toHaveBeenCalled();
      expect(chain.set).toHaveBeenCalledWith(
        expect.objectContaining({
          reconcileBackoffUntil: expect.anything(),
          errorMessage: expect.stringContaining("secondary rate limit"),
        }),
      );
      // Single delayed wake honoring Retry-After (>=120s).
      const enqueueArgs = mockEnqueueReconcile.mock.calls.at(-1)?.[1] as { delayMs: number };
      expect(enqueueArgs.delayMs).toBeGreaterThanOrEqual(120000);
    });

    it("persists a long cooldown for an auth (bad credentials) failure", async () => {
      mockGetPlatform.mockResolvedValue({
        platform: {
          type: "github",
          mergePullRequest: mockMergePR,
          getPullRequest: mockReadPR,
          getReviews: mockReadReviews,
          getCIChecks: mockReadChecks,
        },
        ri: { platform: "github", host: "github.com", owner: "acme", repo: "repo" },
      });
      mockMergePR.mockRejectedValue(new GitHubApiError(401, '{"message":"Bad credentials"}'));
      mockDbUpdate.mockReturnValue(chainable([{ id: "task-1" }]));

      const snap = mergeSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.state = TaskState.PR_OPENED;

      const outcome = await executeAction(
        { kind: "autoMergePr", reason: "auto_merge_ready" },
        snap,
      );
      expect(outcome.status).toBe("applied");
      expect(outcome.reason).toContain("github_cooldown:auth");
      expect(mockTransitionTask).not.toHaveBeenCalled();
      const enqueueArgs = mockEnqueueReconcile.mock.calls.at(-1)?.[1] as { delayMs: number };
      expect(enqueueArgs.delayMs).toBeGreaterThanOrEqual(60_000);
    });
    it("holds the run on a GitLab rate limit until GitLab's reset, and on a refused token", async () => {
      mockGetPlatform.mockResolvedValue({
        platform: {
          type: "gitlab",
          mergePullRequest: mockMergePR,
          getPullRequest: mockReadPR,
          getCIChecks: mockReadChecks,
          getReviews: mockReadReviews,
        },
        ri: { owner: "acme", repo: "repo" },
      });
      const resetAt = Date.now() + 300_000;
      mockMergePR.mockRejectedValueOnce(
        new GitLabApiError(429, "Retry later", { rateLimitResetMs: resetAt }),
      );
      const chain = chainable([{ id: "task-1" }]);
      mockDbUpdate.mockReturnValue(chain);

      const snap = mergeSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.prUrl = "https://gitlab.com/acme/repo/-/merge_requests/42";
      snap.run.status.state = TaskState.PR_OPENED;

      const limited = await executeAction(
        { kind: "autoMergePr", reason: "auto_merge_ready" },
        snap,
      );
      expect(limited).toMatchObject({
        status: "applied",
        reason: "gitlab_cooldown:primary_rate_limit",
      });
      expect(mockTransitionTask).not.toHaveBeenCalled();
      const wait = mockEnqueueReconcile.mock.calls.at(-1)?.[1] as { delayMs: number };
      expect(wait.delayMs).toBeGreaterThan(250_000);

      mockMergePR.mockRejectedValueOnce(new GitLabApiError(403, '{"message":"403 Forbidden"}'));
      const refused = await executeAction(
        { kind: "autoMergePr", reason: "auto_merge_ready" },
        snap,
      );
      expect(refused.reason).toBe("gitlab_cooldown:permission");
      expect(chain.set).toHaveBeenCalledWith(
        expect.objectContaining({ errorMessage: expect.stringContaining("GitLab API error 403") }),
      );
    });

    describe("a GitLab MR that isn't ready to merge yet", () => {
      function gitlab() {
        mockGetPlatform.mockResolvedValue({
          platform: {
            type: "gitlab",
            mergePullRequest: mockMergePR,
            getPullRequest: mockReadPR,
            getCIChecks: mockReadChecks,
            getReviews: mockReadReviews,
          },
          ri: { owner: "acme", repo: "repo" },
        });
      }
      function gitlabSnapshot(waits = 0) {
        mockRedisGet.mockResolvedValue(waits ? String(waits) : null);
        const snap = mergeSnapshot();
        if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
        snap.run.status.prUrl = "https://gitlab.com/acme/repo/-/merge_requests/42";
        return snap;
      }
      const waitKey = "optio:auto-merge:not-ready:task-1:42:checked-head";

      it("a 405 that polling didn't clear waits and tries again — not an error", async () => {
        gitlab();
        mockMergePR.mockRejectedValue(new GitLabNotReadyError("checking"));
        const chain = chainable([{ id: "task-1" }]);
        mockDbUpdate.mockReturnValue(chain);
        const outcome = await executeAction(
          { kind: "autoMergePr", reason: "auto_merge_ready" },
          gitlabSnapshot(),
        );
        expect(outcome).toEqual({ status: "skipped", reason: "auto_merge_mr_not_ready" });
        expect(mockEnqueueReconcile).toHaveBeenLastCalledWith(
          { kind: "repo", id: "task-1" },
          { reason: "auto_merge_mr_not_ready", delayMs: 15_000 },
        );
        expect(chain.set).toHaveBeenCalledWith(
          expect.objectContaining({ reconcileBackoffUntil: null }),
        );
        expect(chain.set).not.toHaveBeenCalledWith(
          expect.objectContaining({ reconcileAttempts: expect.anything() }),
        );
        expect(mockRedisGet).toHaveBeenCalledWith(waitKey);
        expect(mockRedisSet).toHaveBeenCalledWith(waitKey, "1", "EX", 86_400);
        expect(mockTransitionTask).not.toHaveBeenCalled();
      });

      it("counts waits per head whatever reconcileAttempts and read deferrals say", async () => {
        gitlab();
        mockMergePR.mockRejectedValue(new GitLabNotReadyError("checking"));
        const chain = chainable([{ id: "task-1" }]);
        mockDbUpdate.mockReturnValue(chain);
        // A previous pass deferred on an unreadable review state: a backoff
        // and an unrelated attempt count. Neither touches the wait count.
        const snap = gitlabSnapshot(19);
        snap.run.status.reconcileBackoffUntil = new Date(0);
        snap.run.status.reconcileAttempts = 0;
        expect(
          await executeAction({ kind: "autoMergePr", reason: "auto_merge_ready" }, snap),
        ).toEqual({ status: "skipped", reason: "auto_merge_mr_not_ready" });
        expect(mockRedisSet).toHaveBeenCalledWith(waitKey, "20", "EX", 86_400);

        const next = gitlabSnapshot(20);
        next.run.status.reconcileBackoffUntil = new Date(0);
        next.run.status.reconcileAttempts = 0;
        mockTransitionTask.mockResolvedValue({ id: "task-1" });
        expect(
          await executeAction({ kind: "autoMergePr", reason: "auto_merge_ready" }, next),
        ).toEqual({ status: "applied", reason: "auto_merge_not_ready_needs_attention" });
      });

      it("a new head starts a new wait budget", async () => {
        gitlab();
        mockMergePR.mockRejectedValue(new GitLabNotReadyError("checking"));
        mockDbUpdate.mockReturnValue(chainable([{ id: "task-1" }]));
        mockReadPR.mockResolvedValue({ headSha: "new-head", state: "open", merged: false });
        const snap = gitlabSnapshot();
        snap.pr!.headSha = "new-head";
        await executeAction({ kind: "autoMergePr", reason: "auto_merge_ready" }, snap);
        expect(mockRedisGet).toHaveBeenCalledWith("optio:auto-merge:not-ready:task-1:42:new-head");
      });
      it("does not enqueue a stale merge wait", async () => {
        gitlab();
        mockMergePR.mockRejectedValue(new GitLabNotReadyError("checking"));
        mockDbUpdate.mockReturnValue(chainable([]));
        expect(
          await executeAction(
            { kind: "autoMergePr", reason: "auto_merge_ready" },
            gitlabSnapshot(),
          ),
        ).toEqual({ status: "stale", reason: "cas_failed_merge_wait" });
        expect(mockRedisSet).not.toHaveBeenCalled();
        expect(mockEnqueueReconcile).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ reason: "auto_merge_mr_not_ready" }),
        );
      });

      it("an MR GitLab is still checking isn't merged at all yet", async () => {
        gitlab();
        mockReadPR.mockResolvedValue({
          headSha: "checked-head",
          state: "open",
          merged: false,
          mergeable: null,
          mergeStatus: "unchecked",
        });
        mockDbUpdate.mockReturnValue(chainable([{ id: "task-1" }]));
        const outcome = await executeAction(
          { kind: "autoMergePr", reason: "auto_merge_ready" },
          gitlabSnapshot(),
        );
        expect(outcome).toEqual({ status: "skipped", reason: "auto_merge_mr_not_ready" });
        expect(mockMergePR).not.toHaveBeenCalled();
      });

      it("a blocker only a person clears asks a person at once", async () => {
        gitlab();
        mockMergePR.mockRejectedValue(new GitLabNotReadyError("not_approved"));
        mockTransitionTask.mockResolvedValue({ id: "task-1" });
        const outcome = await executeAction(
          { kind: "autoMergePr", reason: "auto_merge_ready" },
          gitlabSnapshot(0),
        );
        expect(outcome).toEqual({
          status: "applied",
          reason: "auto_merge_not_ready_needs_attention",
        });
        expect(mockTransitionTask).toHaveBeenCalledWith(
          "task-1",
          TaskState.NEEDS_ATTENTION,
          "auto_merge_not_ready",
          expect.stringContaining("(not_approved)"),
        );
      });

      it("restores the PR to ready when the transition loses a state race after the draft flip", async () => {
        gitlab();
        mockMergePR.mockRejectedValue(new GitLabNotReadyError("not_approved"));
        mockMarkPrDraftBeforeWork.mockResolvedValueOnce(undefined);
        mockTransitionTask.mockRejectedValueOnce(new Error("state race"));
        const outcome = await executeAction(
          { kind: "autoMergePr", reason: "auto_merge_ready" },
          gitlabSnapshot(0),
        );
        expect(outcome).toEqual({ status: "stale", reason: "state race" });
        expect(mockRestorePrReadyIfWorkNotPending).toHaveBeenCalledWith(
          expect.objectContaining({
            taskId: "task-1",
            prUrl: "https://gitlab.com/acme/repo/-/merge_requests/42",
          }),
          "task-1",
          { expectedVersion: BASE_VERSION },
        );
      });

      it("after 20 waits, asks a person instead of spinning", async () => {
        gitlab();
        mockMergePR.mockRejectedValue(new GitLabNotReadyError("conflict"));
        mockTransitionTask.mockResolvedValue({ id: "task-1" });
        const outcome = await executeAction(
          { kind: "autoMergePr", reason: "auto_merge_ready" },
          gitlabSnapshot(20),
        );
        expect(outcome).toEqual({
          status: "applied",
          reason: "auto_merge_not_ready_needs_attention",
        });
        expect(mockTransitionTask).toHaveBeenCalledWith(
          "task-1",
          TaskState.NEEDS_ATTENTION,
          "auto_merge_not_ready",
          expect.stringContaining("(conflict)"),
        );
        expect(mockEnqueueReconcile).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ reason: "auto_merge_mr_not_ready" }),
        );
      });
    });
  });

  describe("resumeAgent", () => {
    it("transitions through NEEDS_ATTENTION → QUEUED and enqueues with prompt", async () => {
      mockTransitionTask.mockResolvedValue({ id: "task-1" });
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.sessionId = "sess-99";

      const action: RepoAction = {
        kind: "resumeAgent",
        resumeReason: "ci_failure",
        reason: "ci_failing_auto_resume",
      };
      const outcome = await executeAction(action, snap);
      expect(outcome.status).toBe("applied");
      expect(mockTransitionTask).toHaveBeenNthCalledWith(
        1,
        "task-1",
        TaskState.NEEDS_ATTENTION,
        "ci_failing",
        expect.stringContaining("CI checks are failing"),
      );
      expect(mockTransitionTask).toHaveBeenNthCalledWith(
        2,
        "task-1",
        TaskState.QUEUED,
        "auto_resume_ci-fix",
      );
      expect(mockTaskQueueAdd).toHaveBeenCalledWith(
        "process-task",
        expect.objectContaining({
          taskId: "task-1",
          resumeSessionId: "sess-99",
          resumePrompt: expect.stringContaining("CI checks are failing"),
        }),
        expect.any(Object),
      );
    });

    it("marks the PR draft before both applyResumeAgent branches", async () => {
      for (const state of [TaskState.PR_OPENED, TaskState.NEEDS_ATTENTION]) {
        vi.clearAllMocks();
        mockTransitionTask.mockResolvedValue({ id: "task-1" });
        mockMarkPrDraftBeforeWork.mockResolvedValue(undefined);
        const snap = repoSnapshot();
        if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
        snap.run.status.state = state;
        snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
        snap.run.status.prNumber = 42;

        const action: RepoAction = {
          kind: "resumeAgent",
          resumeReason: "ci_failure",
          reason: "ci_failing_auto_resume",
        };
        const outcome = await executeAction(action, snap);
        expect(outcome.status).toBe("applied");
        expect(mockMarkPrDraftBeforeWork).toHaveBeenCalledWith({
          repoUrl: "https://github.com/acme/repo",
          workspaceId: "ws-1",
          prUrl: "https://github.com/acme/repo/pull/42",
          prNumber: 42,
          taskId: "task-1",
          settings: { cautiousMode: false },
        });
        expect(mockMarkPrDraftBeforeWork.mock.invocationCallOrder[0]).toBeLessThan(
          mockTransitionTask.mock.invocationCallOrder[0],
        );
      }
    });

    it("returns a GitHub cooldown without consuming the CI failure marker when the draft flip is rate limited", async () => {
      const chain = chainable([{ id: "task-1" }]);
      mockDbUpdate.mockReturnValue(chain);
      mockMarkPrDraftBeforeWork.mockRejectedValueOnce(
        new GitHubApiError(403, "You have exceeded a secondary rate limit", {
          retryAfterMs: 120000,
        }),
      );
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.prNumber = 42;
      snap.run.status.prChecksStatus = "pending";

      const outcome = await executeAction(
        {
          kind: "resumeAgent",
          resumeReason: "ci_failure",
          reason: "ci_failing_auto_resume",
        },
        snap,
      );

      expect(outcome).toMatchObject({ status: "applied" });
      expect(outcome.reason).toContain("github_cooldown");
      expect(mockTransitionTask).not.toHaveBeenCalled();
      expect(mockTaskQueueAdd).not.toHaveBeenCalled();
      expect(chain.set).not.toHaveBeenCalledWith(
        expect.objectContaining({ prChecksStatus: "failing" }),
      );
    });

    it("restores the PR to ready when applyResumeAgent loses a transition race after flipping draft", async () => {
      const chain = chainable([{ id: "task-1" }]);
      mockDbUpdate.mockReturnValue(chain);
      mockMarkPrDraftBeforeWork.mockResolvedValueOnce(undefined);
      mockRestorePrReadyIfWorkNotPending.mockResolvedValueOnce(undefined);
      mockTransitionTask.mockRejectedValueOnce(new Error("StateRaceError: pr_opened -> queued"));
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.prNumber = 42;

      const outcome = await executeAction(
        {
          kind: "resumeAgent",
          resumeReason: "review",
          reason: "review_changes_requested_auto_resume",
        },
        snap,
      );

      expect(outcome.status).toBe("stale");
      expect(chain.set).not.toHaveBeenCalledWith(
        expect.objectContaining({ updatedAt: expect.any(Date) }),
      );
      expect(mockRestorePrReadyIfWorkNotPending).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "task-1" }),
        "task-1",
        { expectedVersion: BASE_VERSION },
      );
    });

    it("does not transition or enqueue when the draft toggle fails in applyResumeAgent", async () => {
      mockMarkPrDraftBeforeWork.mockRejectedValueOnce(new Error("github down"));
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";

      const action: RepoAction = {
        kind: "resumeAgent",
        resumeReason: "review",
        reason: "review_changes_requested_auto_resume",
      };
      const outcome = await executeAction(action, snap);
      expect(outcome.status).toBe("error");
      expect(mockMarkPrDraftBeforeWork).toHaveBeenCalledTimes(1);
      expect(mockTransitionTask).not.toHaveBeenCalled();
      expect(mockTaskQueueAdd).not.toHaveBeenCalled();
    });

    it("uses fresh session for conflicts (no resumeSessionId)", async () => {
      mockTransitionTask.mockResolvedValue({ id: "task-1" });
      const snap = repoSnapshot();
      if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
      snap.run.status.state = TaskState.PR_OPENED;
      snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
      snap.run.status.sessionId = "sess-99";

      const action: RepoAction = {
        kind: "resumeAgent",
        resumeReason: "conflicts",
        reason: "pr_conflicts_auto_resume",
      };
      const outcome = await executeAction(action, snap);
      expect(outcome.status).toBe("applied");
      expect(mockTaskQueueAdd).toHaveBeenCalledWith(
        "process-task",
        expect.objectContaining({ resumeSessionId: undefined }),
        expect.any(Object),
      );
    });
  });

  describe("error paths", () => {
    it("DB exception produces error outcome", async () => {
      mockDbUpdate.mockImplementation(() => {
        throw new Error("db connection lost");
      });

      const action: Action = {
        kind: "deferWithBackoff",
        untilMs: NOW.getTime() + 60_000,
        reason: "x",
      };
      const outcome = await executeAction(action, repoSnapshot());
      expect(outcome.status).toBe("error");
    });
  });
});

// ─── Run attachment (docs/plans/scale-out.md §2) ───

describe("reconcile-executor — reattach and requeueRun", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const reattach = (runId: string): Action => ({
    kind: "reattach",
    runId,
    attempt: 1_760_000_000_000,
    reason: "running_unattached",
  });

  it("reattach checks the version, then asks the kind's queue for one attach job per expiry", async () => {
    mockDbUpdate.mockReturnValueOnce(chainable([{ id: "task-1" }]));
    const snap = repoSnapshot();
    snap.run.status.state = TaskState.RUNNING;

    const outcome = await executeAction(reattach("task-1"), snap);

    expect(outcome).toEqual({
      status: "applied",
      reason: "reattach:attach__task-1__1760000000000",
    });
    expect(mockTaskQueueAdd).toHaveBeenCalledWith(
      "attach-task",
      { taskId: "task-1" },
      { jobId: "attach__task-1__1760000000000", removeOnComplete: true, removeOnFail: true },
    );
  });

  it("reattach from a stale snapshot enqueues nothing", async () => {
    mockDbUpdate.mockReturnValueOnce(chainable([]));
    const outcome = await executeAction(reattach("task-1"), repoSnapshot());
    expect(outcome.status).toBe("stale");
    expect(mockTaskQueueAdd).not.toHaveBeenCalled();
  });

  it("reattach writes nothing but the version it checks (updated_at = updated_at)", async () => {
    const chain = chainable([{ id: "task-1" }]);
    mockDbUpdate.mockReturnValueOnce(chain);
    await executeAction(reattach("task-1"), repoSnapshot());
    const set = (chain.set as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(set)).toEqual(["updatedAt"]);
    expect(set.updatedAt).not.toBeInstanceOf(Date);
  });

  it("reattach of a Job run goes to the Job run queue", async () => {
    mockDbUpdate.mockReturnValueOnce(chainable([{ id: "run-1" }]));
    const outcome = await executeAction(reattach("run-1"), standaloneSnapshot());
    expect(outcome.status).toBe("applied");
    expect(mockWorkflowQueueAdd).toHaveBeenCalledWith(
      "attach-workflow-run",
      { workflowRunId: "run-1" },
      expect.objectContaining({ jobId: "attach__run-1__1760000000000" }),
    );
  });

  it("requeueRun puts a provisioning task back in the queue (the worker's provisioning retry)", async () => {
    mockDbUpdate.mockReturnValueOnce(chainable([{ id: "task-1" }]));
    mockTransitionTask.mockResolvedValueOnce({});
    const snap = repoSnapshot();
    snap.run.status.state = TaskState.PROVISIONING;

    const outcome = await executeAction(
      {
        kind: "requeueRun",
        runId: "task-1",
        trigger: "provisioning_interrupted",
        reason: "provisioning_unattached_never_started",
      },
      snap,
    );

    expect(outcome.status).toBe("applied");
    expect(mockTransitionTask).toHaveBeenCalledWith(
      "task-1",
      TaskState.QUEUED,
      "provisioning_interrupted",
      "provisioning_unattached_never_started",
    );
  });

  it("requeueRun takes a Job run through failed back to queued without spending a retry", async () => {
    mockTransitionWorkflowRunCas.mockResolvedValueOnce({ id: "run-1" });
    mockTransitionWorkflowRunCas.mockResolvedValueOnce({ id: "run-1" });
    const snap = standaloneSnapshot();
    snap.run.status.state = WorkflowRunState.RUNNING;

    const outcome = await executeAction(
      { kind: "requeueRun", runId: "run-1", trigger: "start_interrupted", reason: "r" },
      snap,
    );

    expect(outcome.status).toBe("applied");
    expect(mockTransitionWorkflowRunCas).toHaveBeenNthCalledWith(
      1,
      "run-1",
      WorkflowRunState.RUNNING,
      WorkflowRunState.FAILED,
      expect.objectContaining({
        errorMessage: expect.stringContaining("before its agent started"),
      }),
      { version: BASE_VERSION, wakeReconciler: false },
    );
    expect(mockTransitionWorkflowRunCas).toHaveBeenNthCalledWith(
      2,
      "run-1",
      WorkflowRunState.FAILED,
      WorkflowRunState.QUEUED,
      { errorMessage: null, finishedAt: null },
    );
    // No retryCount in either step: nothing ran.
    for (const call of mockTransitionWorkflowRunCas.mock.calls) {
      expect(call[3]).not.toHaveProperty("retryCount");
    }
  });

  it("requeueRun of a Job run from a stale snapshot stops at the first step", async () => {
    mockTransitionWorkflowRunCas.mockResolvedValueOnce(null);
    const outcome = await executeAction(
      { kind: "requeueRun", runId: "run-1", trigger: "start_interrupted", reason: "r" },
      standaloneSnapshot(),
    );
    expect(outcome.status).toBe("stale");
    expect(mockTransitionWorkflowRunCas).toHaveBeenCalledTimes(1);
  });

  it("requeueRun of a pr-review blocks when the draft gate rejects", async () => {
    const { ReviewGateError } = await import("./pr-review-service.js");
    mockAssertDraftGateForReview.mockRejectedValueOnce(
      new ReviewGateError("draft_gate", "Pull request is a draft"),
    );
    const outcome = await executeAction(
      { kind: "requeueRun", runId: "run-1", trigger: "start_interrupted", reason: "r" },
      prReviewSnapshot(),
    );
    expect(outcome).toEqual({ status: "skipped", reason: "review_gate:draft_gate" });
    expect(mockAssertDraftGateForReview).toHaveBeenCalledWith(
      "review-1",
      "requeue_start_interrupted",
    );
  });

  it("treats a transient draft-gate read error as an error so reconcile retries", async () => {
    const { ReviewGateError } = await import("./pr-review-service.js");
    mockAssertDraftGateForReview.mockRejectedValueOnce(
      new ReviewGateError(
        "draft_gate",
        "Could not verify whether the pull request is a draft",
        true,
      ),
    );
    const outcome = await executeAction(
      { kind: "requeueRun", runId: "run-1", trigger: "start_interrupted", reason: "r" },
      prReviewSnapshot(),
    );
    expect(outcome.status).toBe("error");
    expect(mockEnqueueReviewRun).not.toHaveBeenCalled();
  });

  it("returns a clean skip when the draft gate rejects a launchReviewRun", async () => {
    const { ReviewGateError } = await import("./pr-review-service.js");
    mockEnqueueReviewRun.mockRejectedValueOnce(
      new ReviewGateError("draft_gate", "Pull request is a draft"),
    );
    const snap = prReviewSnapshot();
    const outcome = await executeAction(
      {
        kind: "launchReviewRun",
        runKind: "initial",
        trigger: "launch_initial_review",
        reason: "queued_launch",
      },
      snap,
    );
    expect(outcome).toEqual({ status: "skipped", reason: "review_gate:draft_gate" });
  });

  it("returns a clean skip when the draft gate rejects submitReview", async () => {
    const { ReviewGateError } = await import("./pr-review-service.js");
    mockSubmitReview.mockRejectedValueOnce(
      new ReviewGateError("draft_gate", "Pull request is a draft"),
    );
    const outcome = await executeAction(
      { kind: "submitReview", trigger: "auto_submit_on_ready", reason: "auto_submit_ready" },
      prReviewSnapshot(),
    );
    expect(outcome).toEqual({ status: "skipped", reason: "review_gate:draft_gate" });
  });

  it("preserves controlIntent and skips the CAS when the draft flip fails before a transition", async () => {
    mockDbUpdate.mockReturnValue(chainable([{ id: "task-1" }]));
    mockMarkPrDraftBeforeWork.mockRejectedValueOnce(new Error("github down"));
    const snap = repoSnapshot();
    if (snap.run.kind !== "repo") throw new Error("fixture mismatch");
    snap.run.status.state = TaskState.NEEDS_ATTENTION;
    snap.run.status.controlIntent = "retry";
    snap.run.status.prUrl = "https://github.com/acme/repo/pull/42";
    snap.run.status.prNumber = 42;

    const outcome = await executeAction(
      {
        kind: "transition",
        to: TaskState.QUEUED,
        trigger: "user_retry",
        reason: "retry",
        clearControlIntent: true,
      },
      snap,
    );

    expect(outcome.status).toBe("error");
    expect(mockDbUpdate).not.toHaveBeenCalled();
    expect(mockTransitionTask).not.toHaveBeenCalled();
  });
});

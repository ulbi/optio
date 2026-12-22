import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseRepoUrl } from "@optio/shared";

const getRepoByUrl = vi.fn();
const getGitPlatformForRepo = vi.fn();
const setPullRequestDraft = vi.fn();
const logInfo = vi.fn();
const logError = vi.fn();
const selectTaskState = vi.fn();
const selectPending = vi.fn();
let pendingQuery = false;

const dbChain = {
  from: vi.fn(() => dbChain),
  where: vi.fn(() => dbChain),
  limit: vi.fn(() => (pendingQuery ? selectPending() : selectTaskState())),
};

vi.mock("../db/client.js", () => ({
  db: {
    select: vi.fn((fields: Record<string, unknown>) => {
      pendingQuery = Boolean(fields && "id" in fields);
      return dbChain;
    }),
  },
}));
vi.mock("../db/schema.js", () => ({
  tasks: { id: "id", state: "state", prUrl: "pr_url" },
}));

vi.mock("./repo-service.js", () => ({
  getRepoByUrl: (...a: unknown[]) => getRepoByUrl(...a),
}));
vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: (...a: unknown[]) => getGitPlatformForRepo(...a),
}));
vi.mock("../logger.js", () => ({
  logger: { info: logInfo, error: logError, warn: vi.fn(), debug: vi.fn() },
}));

const {
  markPrDraftBeforeWork,
  markPrReadyAfterWork,
  markPrReadyAfterWorkWithRetry,
  restorePrReadyIfWorkNotPending,
} = await import("./pr-draft-sync.js");

const REPO_URL = "https://github.com/acme/app";
const PR_URL = "https://github.com/acme/app/pull/42";

function repo(over: Record<string, unknown> = {}) {
  return {
    repoUrl: REPO_URL,
    workspaceId: "ws-1",
    gitPlatform: "github",
    draftGatedReview: true,
    cautiousMode: false,
    ...over,
  };
}

function target(over: Record<string, unknown> = {}) {
  return {
    repoUrl: REPO_URL,
    workspaceId: "ws-1",
    prUrl: PR_URL,
    prNumber: 42,
    taskId: "task-1",
    ...over,
  };
}

beforeEach(() => {
  getRepoByUrl.mockReset();
  getGitPlatformForRepo.mockReset();
  setPullRequestDraft.mockReset();
  logInfo.mockReset();
  logError.mockReset();
  selectTaskState.mockReset();
  selectTaskState.mockResolvedValue([]);
  selectPending.mockReset();
  selectPending.mockResolvedValue([]);
  getRepoByUrl.mockResolvedValue(repo());
  getGitPlatformForRepo.mockResolvedValue({
    platform: { setPullRequestDraft },
    ri: parseRepoUrl(REPO_URL, "github"),
    token: "tok",
  });
  setPullRequestDraft.mockResolvedValue(undefined);
});

describe("markPrDraftBeforeWork", () => {
  it("converts the open PR to draft when the repo flag is on and platform is GitHub", async () => {
    await markPrDraftBeforeWork(target());

    expect(getRepoByUrl).toHaveBeenCalledWith(REPO_URL, "ws-1");
    expect(getGitPlatformForRepo).toHaveBeenCalledWith(
      REPO_URL,
      expect.objectContaining({ server: true, workspaceId: "ws-1", platformHint: "github" }),
    );
    expect(setPullRequestDraft).toHaveBeenCalledWith(
      expect.objectContaining({ owner: "acme", repo: "app", platform: "github" }),
      42,
      true,
    );
    expect(logError).not.toHaveBeenCalled();
  });

  it("marks ready after work when flag on, GitHub, not cautious", async () => {
    await markPrReadyAfterWork(target());

    expect(setPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 42, false);
    expect(logError).not.toHaveBeenCalled();
  });

  it("keeps the PR draft when another task is still pending on it", async () => {
    selectPending.mockResolvedValue([{ id: "task-2" }]);

    await markPrReadyAfterWork(target());

    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        reasonCode: "draft_gate.skip",
        reason: "pr_work_pending",
        prUrl: PR_URL,
        taskId: "task-1",
      }),
      expect.any(String),
    );
  });

  it("still marks a PR draft before work while another task is pending", async () => {
    selectPending.mockResolvedValue([{ id: "task-2" }]);

    await markPrDraftBeforeWork(target());

    expect(setPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 42, true);
  });

  it("skips when the repo flag is off", async () => {
    getRepoByUrl.mockResolvedValue(repo({ draftGatedReview: false }));

    await markPrDraftBeforeWork(target());

    expect(getGitPlatformForRepo).not.toHaveBeenCalled();
    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        reasonCode: "draft_gate.skip",
        reason: "flag_off",
        prUrl: PR_URL,
        taskId: "task-1",
      }),
      expect.any(String),
    );
  });

  it("skips when the repo is not registered", async () => {
    getRepoByUrl.mockResolvedValue(null);

    await markPrReadyAfterWork(target());

    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: "draft_gate.skip", reason: "flag_off" }),
      expect.any(String),
    );
  });

  it("skips on non-GitHub platforms", async () => {
    getRepoByUrl.mockResolvedValue(
      repo({ gitPlatform: "gitlab", repoUrl: "https://gitlab.com/acme/app" }),
    );

    await markPrDraftBeforeWork(
      target({
        repoUrl: "https://gitlab.com/acme/app",
        prUrl: "https://gitlab.com/acme/app/-/merge_requests/7",
        prNumber: 7,
      }),
    );

    expect(getGitPlatformForRepo).not.toHaveBeenCalled();
    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: "draft_gate.skip", reason: "non_github" }),
      expect.any(String),
    );
  });

  it("never flips to ready when the repo cautiousMode is on", async () => {
    getRepoByUrl.mockResolvedValue(repo({ cautiousMode: true }));

    await markPrReadyAfterWork(target());

    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: "draft_gate.skip", reason: "cautious_mode" }),
      expect.any(String),
    );
  });

  it("never flips to ready when the task override cautiousMode is on", async () => {
    await markPrReadyAfterWork(target({ settings: { cautiousMode: true } }));

    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        reasonCode: "draft_gate.skip",
        reason: "cautious_mode",
        taskId: "task-1",
      }),
      expect.any(String),
    );
  });

  it("still marks a cautious PR as draft before work", async () => {
    await markPrDraftBeforeWork(target({ settings: { cautiousMode: true } }));

    expect(setPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 42, true);
  });

  it("still marks a repo-cautious PR as draft before work", async () => {
    getRepoByUrl.mockResolvedValue(repo({ cautiousMode: true }));

    await markPrDraftBeforeWork(target());

    expect(setPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 42, true);
  });

  it("skips when there is no PR", async () => {
    await markPrDraftBeforeWork(target({ prUrl: null, prNumber: null }));

    expect(getGitPlatformForRepo).not.toHaveBeenCalled();
    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: "draft_gate.skip", reason: "no_pr", taskId: "task-1" }),
      expect.any(String),
    );
  });

  it("skips a PR URL that belongs to another repository", async () => {
    await markPrDraftBeforeWork(
      target({ prUrl: "https://github.com/other/repo/pull/42", prNumber: 42 }),
    );

    expect(getGitPlatformForRepo).not.toHaveBeenCalled();
    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: "draft_gate.skip", reason: "repo_mismatch" }),
      expect.any(String),
    );
  });

  it("skips a PR URL on another host", async () => {
    await markPrDraftBeforeWork(
      target({ prUrl: "https://github.example/other/app/pull/42", prNumber: 42 }),
    );

    expect(getGitPlatformForRepo).not.toHaveBeenCalled();
    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: "draft_gate.skip", reason: "repo_mismatch" }),
      expect.any(String),
    );
  });

  it("works with explicit repo and PR coordinates without a task", async () => {
    await markPrDraftBeforeWork({
      repoUrl: REPO_URL,
      workspaceId: "ws-1",
      prUrl: PR_URL,
      prNumber: 42,
    });

    expect(setPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 42, true);
  });

  it("derives the PR number from the PR URL when no explicit number is given", async () => {
    await markPrDraftBeforeWork({ repoUrl: REPO_URL, workspaceId: "ws-1", prUrl: PR_URL });

    expect(setPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 42, true);
  });

  it("propagates a flip error and logs draft_gate.flip_error with correlation context", async () => {
    setPullRequestDraft.mockRejectedValue(new Error("boom"));

    await expect(markPrDraftBeforeWork(target())).rejects.toThrow("boom");

    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        reasonCode: "draft_gate.flip_error",
        prUrl: PR_URL,
        taskId: "task-1",
        attempt: 1,
        draft: true,
        error: "boom",
      }),
      expect.any(String),
    );
  });

  it("logs the attempt number on ready flip errors", async () => {
    setPullRequestDraft.mockRejectedValue(new Error("rate limited"));

    await expect(
      markPrReadyAfterWork(target({ prReviewId: "rev-9" }), { attempt: 3 }),
    ).rejects.toThrow("rate limited");

    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        reasonCode: "draft_gate.flip_error",
        prUrl: PR_URL,
        taskId: "task-1",
        prReviewId: "rev-9",
        attempt: 3,
        draft: false,
      }),
      expect.any(String),
    );
  });

  it("logs flip errors when platform resolution fails", async () => {
    getGitPlatformForRepo.mockRejectedValue(new Error("no token"));

    await expect(markPrDraftBeforeWork(target())).rejects.toThrow("no token");

    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: "draft_gate.flip_error", error: "no token" }),
      expect.any(String),
    );
  });
});

describe("restorePrReadyIfWorkNotPending", () => {
  it("marks the PR ready when the task is no longer in a work-pending state", async () => {
    selectTaskState.mockResolvedValueOnce([{ state: "cancelled" }]).mockResolvedValueOnce([]);

    await restorePrReadyIfWorkNotPending(target(), "task-1");

    expect(setPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 42, false);
  });

  it.each(["pending", "waiting_on_deps", "queued", "provisioning", "running", "needs_attention"])(
    "leaves the PR draft while the task is in %s",
    async (state) => {
      selectTaskState.mockResolvedValue([{ state }]);

      await restorePrReadyIfWorkNotPending(target(), "task-1");

      expect(setPullRequestDraft).not.toHaveBeenCalled();
    },
  );

  it("marks the PR ready when the task row is gone and no other work is pending on the PR", async () => {
    selectTaskState.mockResolvedValue([]);

    await restorePrReadyIfWorkNotPending(target(), "task-1");

    expect(setPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 42, false);
  });

  it("keeps the PR draft when the task row is gone but another task is pending on the PR", async () => {
    selectTaskState.mockResolvedValueOnce([]);
    selectPending.mockResolvedValueOnce([{ id: "task-2" }]);

    await restorePrReadyIfWorkNotPending(target(), "task-1");

    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "pr_work_pending" }),
      expect.any(String),
    );
  });

  it("keeps the PR draft when the task finished but another task is pending on the PR", async () => {
    selectTaskState.mockResolvedValueOnce([
      { state: "completed", updatedAt: new Date("2026-01-01T00:00:00Z") },
    ]);
    selectPending.mockResolvedValueOnce([{ id: "task-2" }]);

    await restorePrReadyIfWorkNotPending(target(), "task-1");

    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "pr_work_pending" }),
      expect.any(String),
    );
  });

  it("marks the PR ready when there is no task yet and nothing is pending on the PR", async () => {
    selectTaskState.mockResolvedValue([]);

    await restorePrReadyIfWorkNotPending(target({ taskId: null }));

    expect(setPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 42, false);
  });

  it("keeps the PR draft when no task id is given but work is pending on the PR", async () => {
    selectPending.mockResolvedValue([{ id: "task-2" }]);

    await restorePrReadyIfWorkNotPending(target({ taskId: null }));

    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logInfo).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "pr_work_pending" }),
      expect.any(String),
    );
  });

  it("skips the restore when the task changed since the expected version", async () => {
    selectTaskState.mockResolvedValue([
      { state: "cancelled", updatedAt: new Date("2026-01-02T00:00:00Z") },
    ]);

    await restorePrReadyIfWorkNotPending(target(), "task-1", {
      expectedVersion: new Date("2026-01-01T00:00:00Z"),
    });

    expect(setPullRequestDraft).not.toHaveBeenCalled();
  });

  it("restores when the task is still at the expected version", async () => {
    selectTaskState.mockResolvedValueOnce([
      { state: "cancelled", updatedAt: new Date("2026-01-01T00:00:00Z") },
    ]);

    await restorePrReadyIfWorkNotPending(target(), "task-1", {
      expectedVersion: new Date("2026-01-01T00:00:00Z"),
    });

    expect(setPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 42, false);
  });

  it("logs restore_error and does not throw when the task lookup fails", async () => {
    selectTaskState.mockRejectedValue(new Error("db down"));

    await expect(restorePrReadyIfWorkNotPending(target(), "task-1")).resolves.toBeUndefined();

    expect(setPullRequestDraft).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        reasonCode: "draft_gate.restore_error",
        taskId: "task-1",
        error: "db down",
      }),
      expect.any(String),
    );
  });
});

describe("markPrReadyAfterWorkWithRetry", () => {
  it("retries a failing ready flip and succeeds within the attempt budget", async () => {
    setPullRequestDraft
      .mockRejectedValueOnce(new Error("first"))
      .mockRejectedValueOnce(new Error("second"))
      .mockResolvedValueOnce(undefined);

    const ok = await markPrReadyAfterWorkWithRetry(target(), { attempts: 3, delayMs: 0 });

    expect(ok).toBe(true);
    expect(setPullRequestDraft).toHaveBeenCalledTimes(3);
    const attempts = logError.mock.calls.map(([fields]) => (fields as { attempt: number }).attempt);
    expect(attempts).toEqual([1, 2]);
  });

  it("returns false after the final failed attempt and logs the error with attempt", async () => {
    setPullRequestDraft.mockRejectedValue(new Error("still failing"));

    const ok = await markPrReadyAfterWorkWithRetry(target(), { attempts: 2, delayMs: 0 });

    expect(ok).toBe(false);
    expect(setPullRequestDraft).toHaveBeenCalledTimes(2);
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        reasonCode: "draft_gate.flip_error",
        prUrl: PR_URL,
        taskId: "task-1",
        attempt: 1,
        draft: false,
        error: "still failing",
      }),
      expect.any(String),
    );
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        reasonCode: "draft_gate.flip_error",
        attempt: 2,
        exhausted: true,
      }),
      expect.any(String),
    );
  });

  it("does not retry when the gate skips the flip", async () => {
    getRepoByUrl.mockResolvedValue(repo({ draftGatedReview: false }));

    const ok = await markPrReadyAfterWorkWithRetry(target(), { attempts: 3, delayMs: 0 });

    expect(ok).toBe(true);
    expect(setPullRequestDraft).not.toHaveBeenCalled();
  });
});

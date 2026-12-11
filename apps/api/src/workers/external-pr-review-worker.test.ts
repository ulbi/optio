import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("bullmq", () => ({
  Queue: class {
    upsertJobScheduler = vi.fn().mockResolvedValue({});
  },
  Worker: class {
    on = vi.fn();
    close = vi.fn().mockResolvedValue(undefined);
  },
}));
vi.mock("../services/redis-config.js", () => ({
  getBullMQOptions: () => ({ connection: {}, prefix: "bull" }),
}));
vi.mock("../services/repeat-jobs.js", () => ({
  scheduleRepeat: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../services/poller-lease.js", () => ({
  underPollerLease: vi.fn(async (_name: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock("../telemetry/instrument-worker.js", () => ({
  instrumentWorkerProcessor: vi.fn((_name: string, fn: unknown) => fn),
}));

const warn = vi.fn();
vi.mock("../logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: (...a: unknown[]) => warn(...a),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

const launchMock = vi.fn();
const relaunchMock = vi.fn().mockResolvedValue({ outcome: "launched" });
vi.mock("../services/pr-review-service.js", () => ({
  launchPrReview: (...a: unknown[]) => launchMock(...a),
  relaunchFailedReview: (...a: unknown[]) => relaunchMock(...a),
  isOptioAuthoredPr: vi.fn().mockResolvedValue(false),
  preferredReview: (a: unknown, b: unknown) => b ?? a,
}));

const selectMock = vi.fn();
vi.mock("../db/client.js", () => ({
  db: { select: (...a: unknown[]) => selectMock(...a) },
}));

const listOpenPullRequestsMock = vi.fn();
const getGitPlatformForRepoMock = vi.fn();
vi.mock("../services/git-token-service.js", () => ({
  getGitPlatformForRepo: (...a: unknown[]) => getGitPlatformForRepoMock(...a),
}));

const REPO = {
  id: "repo-1",
  repoUrl: "https://github.com/acme/repo",
  workspaceId: "ws-1",
  externalReviewMode: "on_pr_post",
  reviewEnabled: true,
  externalReviewFilters: null,
  externalReviewWaitForCi: false,
  maxAutoResumes: 3,
};

const PR = {
  url: "https://github.com/acme/repo/pull/88",
  number: 88,
  headSha: "abc123",
  draft: false,
  author: "bob",
  labels: [],
};

const UPDATED = new Date("2026-12-07T11:00:00Z");

function failedAutoReview(overrides: Record<string, unknown> = {}) {
  return {
    id: "review-1",
    prUrl: PR.url,
    prNumber: 88,
    repoOwner: "acme",
    repoName: "repo",
    repoUrl: REPO.repoUrl,
    headSha: "abc123",
    state: "failed",
    verdict: null,
    summary: null,
    fileComments: null,
    origin: "auto",
    userEngaged: false,
    autoSubmitted: false,
    submittedAt: null,
    errorMessage: "RunStartError: the run's start script ended without launching the agent",
    failureCode: "run_start_empty_output",
    relaunchCount: 0,
    relaunchNotBefore: null,
    createdBy: null,
    controlIntent: null,
    reconcileBackoffUntil: null,
    reconcileAttempts: 0,
    createdAt: new Date("2026-12-07T10:00:00Z"),
    updatedAt: UPDATED,
    ...overrides,
  };
}

type Review = ReturnType<typeof failedAutoReview>;

function mockDb(reviews: Review[]) {
  selectMock
    .mockReset()
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([REPO]),
      }),
    })
    .mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(reviews),
      }),
    });
  listOpenPullRequestsMock.mockReset().mockResolvedValue([PR]);
  getGitPlatformForRepoMock.mockReset().mockResolvedValue({
    platform: {
      listOpenPullRequests: (...a: unknown[]) => listOpenPullRequestsMock(...a),
      getCIChecks: vi.fn().mockResolvedValue([]),
    },
  });
}

describe("sweepExternalPrs — failed auto review relaunch", () => {
  beforeEach(() => {
    launchMock.mockReset().mockResolvedValue({ review: failedAutoReview(), raced: false });
    relaunchMock.mockReset().mockResolvedValue({ outcome: "launched" });
    warn.mockReset();
  });

  it("relaunches a failed auto review whose head is unchanged", async () => {
    mockDb([failedAutoReview()]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(relaunchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        prUrl: PR.url,
        seenVersion: UPDATED,
      }),
    );
  });

  it("does not relaunch a failed manual review", async () => {
    mockDb([{ ...failedAutoReview(), origin: "manual" }]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(relaunchMock).not.toHaveBeenCalled();
  });

  it("does not relaunch a failed user-engaged review", async () => {
    mockDb([{ ...failedAutoReview(), userEngaged: true }]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(relaunchMock).not.toHaveBeenCalled();
  });

  it("does not relaunch a queued review", async () => {
    mockDb([{ ...failedAutoReview(), state: "queued" }]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(relaunchMock).not.toHaveBeenCalled();
  });

  it("leaves a failed review FAILED with its errorMessage once the relaunch cap is reached", async () => {
    mockDb([failedAutoReview({ relaunchCount: 3 })]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(relaunchMock).not.toHaveBeenCalled();
  });

  it("defers a failed review whose relaunch backoff has not elapsed yet", async () => {
    mockDb([failedAutoReview({ relaunchNotBefore: new Date(Date.now() + 60_000) })]);
    const { sweepExternalPrs } = await import("./external-pr-review-worker.js");
    await sweepExternalPrs();
    expect(relaunchMock).not.toHaveBeenCalled();
  });
});

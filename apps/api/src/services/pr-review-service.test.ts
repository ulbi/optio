import { beforeEach, describe, expect, it, vi } from "vitest";

const updateMock = vi.fn();
const selectMock = vi.fn();
const insertMock = vi.fn();

function chainableUpdate(returning: unknown) {
  const obj: Record<string, unknown> = {};
  obj.set = vi.fn().mockReturnValue(obj);
  obj.where = vi.fn().mockReturnValue(obj);
  obj.returning = vi.fn().mockResolvedValue(returning);
  return obj;
}

function chainableSelect(returning: unknown) {
  const obj: Record<string, unknown> = {};
  obj.from = vi.fn().mockReturnValue(obj);
  obj.where = vi.fn().mockReturnValue(obj);
  obj.orderBy = vi.fn().mockReturnValue(obj);
  obj.limit = vi.fn().mockReturnValue(obj);
  obj.then = (
    resolve: ((value: unknown) => unknown) | null | undefined,
    reject: ((reason: unknown) => unknown) | null | undefined,
  ) => Promise.resolve(returning).then(resolve, reject);
  return obj;
}

function chainableInsert(returning: unknown) {
  const obj: Record<string, unknown> = {};
  obj.values = vi.fn().mockReturnValue(obj);
  obj.returning = vi.fn().mockResolvedValue(returning);
  return obj;
}

vi.mock("../db/client.js", () => ({
  db: {
    update: (...a: unknown[]) => updateMock(...a),
    select: (...a: unknown[]) => selectMock(...a),
    insert: (...a: unknown[]) => insertMock(...a),
  },
}));

vi.mock("../db/schema.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/schema.js")>();
  return actual;
});

vi.mock("./pr-conversation.js", () => ({ readPrConversation: vi.fn().mockResolvedValue({}) }));
vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: vi.fn().mockResolvedValue({
    platform: {
      getPullRequest: vi.fn().mockResolvedValue({ title: "T", body: "", headSha: "abc123" }),
    },
    ri: { platform: "github", owner: "acme", repo: "repo" },
  }),
}));
vi.mock("./repo-service.js", () => ({
  getRepoByUrl: vi.fn().mockResolvedValue({
    gitPlatform: null,
    defaultBranch: "main",
    reviewPromptTemplate: null,
    reviewModel: null,
    testCommand: null,
  }),
}));
vi.mock("./reconcile-queue.js", () => ({ enqueueReconcile: vi.fn().mockResolvedValue(undefined) }));
vi.mock("./run-log-service.js", () => ({}));
vi.mock("./event-bus.js", () => ({ publishEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../utils/db-errors.js", () => ({ isUniqueViolation: vi.fn().mockReturnValue(false) }));
vi.mock("../utils/pg-timestamp.js", () => ({
  updatedAtMatches: vi.fn().mockReturnValue(undefined),
}));
vi.mock("../logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../workers/pr-review-worker.js", () => ({
  prReviewRunQueue: { add: vi.fn().mockResolvedValue(undefined) },
}));

const { relaunchFailedReview } = await import("./pr-review-service.js");

const REV = {
  id: "review-1",
  prUrl: "https://github.com/acme/repo/pull/88",
  prNumber: 88,
  repoOwner: "acme",
  repoName: "repo",
  repoUrl: "https://github.com/acme/repo",
  headSha: "abc123",
  state: "failed",
  origin: "auto",
  userEngaged: false,
  relaunchCount: 3,
  relaunchNotBefore: null,
  updatedAt: new Date("2026-12-11T12:00:00Z"),
};

describe("relaunchFailedReview", () => {
  beforeEach(() => {
    updateMock.mockReset();
    selectMock.mockReset();
    insertMock.mockReset();
  });

  it("enqueues exactly one run when two callers race the same review", async () => {
    selectMock
      .mockReturnValueOnce(chainableSelect([REV]))
      .mockReturnValueOnce(chainableSelect([{ ...REV, state: "queued" }]))
      .mockReturnValueOnce(chainableSelect([{ ...REV, state: "reviewing" }]));
    updateMock.mockReturnValueOnce(
      chainableUpdate([{ ...REV, state: "queued", relaunchCount: 4 }]),
    );
    updateMock.mockReturnValueOnce(
      chainableUpdate([{ ...REV, state: "reviewing", relaunchCount: 4 }]),
    );
    insertMock.mockReturnValueOnce(chainableInsert([{ id: "evt-1" }]));
    insertMock.mockReturnValueOnce(chainableInsert([{ id: "run-1", prReviewId: REV.id }]));
    insertMock.mockReturnValueOnce(chainableInsert([{ id: "evt-2" }]));

    const outcome = await relaunchFailedReview({
      prUrl: REV.prUrl,
      expectedWorkspaceId: undefined,
      seenVersion: REV.updatedAt,
      maxAutoRereviews: 10,
    });

    expect(outcome.outcome).toBe("launched");
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it("reports raced when the CAS update matches no row", async () => {
    selectMock.mockReturnValueOnce(chainableSelect([REV]));
    updateMock.mockReturnValueOnce(chainableUpdate([]));
    selectMock.mockReturnValueOnce(chainableSelect([REV]));

    const outcome = await relaunchFailedReview({
      prUrl: REV.prUrl,
      seenVersion: REV.updatedAt,
      maxAutoRereviews: 10,
    });

    expect(outcome.outcome).toBe("raced");
    expect(insertMock).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const mockMarkPrReadyAfterWorkWithRetry = vi.fn();

vi.mock("../services/pr-draft-sync.js", () => ({
  markPrDraftBeforeWork: vi.fn(),
  markPrReadyAfterWork: vi.fn(),
  markPrReadyAfterWorkWithRetry: (...a: unknown[]) => mockMarkPrReadyAfterWorkWithRetry(...a),
}));

import { draftPromptVars, markPrReadyAtRunEnd, prReadyFlipAfterRun } from "./task-worker.js";

describe("draftPromptVars", () => {
  it("sets DRAFT_UNTIL_READY on a draft-gated GitHub repo without cautious mode", () => {
    expect(
      draftPromptVars({ cautious: false, draftGatedReview: true, platform: "github" }),
    ).toEqual({ DRAFT_PR: "false", DRAFT_UNTIL_READY: "true" });
  });

  it("keeps DRAFT_UNTIL_READY off when the flag is off or missing", () => {
    expect(
      draftPromptVars({ cautious: false, draftGatedReview: false, platform: "github" }),
    ).toEqual({ DRAFT_PR: "false", DRAFT_UNTIL_READY: "false" });
    expect(
      draftPromptVars({ cautious: false, draftGatedReview: undefined, platform: "github" }),
    ).toEqual({ DRAFT_PR: "false", DRAFT_UNTIL_READY: "false" });
  });

  it("keeps DRAFT_UNTIL_READY off on non-GitHub platforms", () => {
    expect(
      draftPromptVars({ cautious: false, draftGatedReview: true, platform: "gitlab" }),
    ).toEqual({ DRAFT_PR: "false", DRAFT_UNTIL_READY: "false" });
    expect(
      draftPromptVars({ cautious: false, draftGatedReview: true, platform: "codecommit" }),
    ).toEqual({ DRAFT_PR: "false", DRAFT_UNTIL_READY: "false" });
  });

  it("lets cautious mode keep a draft PR (DRAFT_PR wins, no orchestrator ready flip)", () => {
    expect(draftPromptVars({ cautious: true, draftGatedReview: true, platform: "github" })).toEqual(
      { DRAFT_PR: "true", DRAFT_UNTIL_READY: "false" },
    );
  });
});

describe("prReadyFlipAfterRun", () => {
  const url = "https://github.com/acme/app/pull/5";

  it("flips ready when a successful run detected a PR", () => {
    expect(
      prReadyFlipAfterRun({ outcomeKind: "pr_opened", success: true, detectedPrUrl: url }),
    ).toBe(url);
  });

  it("leaves the PR draft when the run failed", () => {
    expect(
      prReadyFlipAfterRun({ outcomeKind: "pr_opened", success: false, detectedPrUrl: url }),
    ).toBeNull();
  });

  it("returns null without a detected PR or for other outcomes", () => {
    expect(
      prReadyFlipAfterRun({ outcomeKind: "pr_opened", success: true, detectedPrUrl: undefined }),
    ).toBeNull();
    expect(
      prReadyFlipAfterRun({ outcomeKind: "success", success: true, detectedPrUrl: undefined }),
    ).toBeNull();
    expect(
      prReadyFlipAfterRun({ outcomeKind: "no_output", success: true, detectedPrUrl: url }),
    ).toBeNull();
  });
});

describe("markPrReadyAtRunEnd", () => {
  beforeEach(() => {
    mockMarkPrReadyAfterWorkWithRetry.mockReset();
  });

  const task = {
    id: "task-7",
    repoUrl: "https://github.com/acme/app",
    workspaceId: "ws-1",
    settings: { cautiousMode: false },
  };

  it("forwards the task's PR coordinates to the retrying ready helper", async () => {
    mockMarkPrReadyAfterWorkWithRetry.mockResolvedValue(true);

    const ok = await markPrReadyAtRunEnd(task, {
      url: "https://github.com/acme/app/pull/5",
      number: 5,
    });

    expect(ok).toBe(true);
    expect(mockMarkPrReadyAfterWorkWithRetry).toHaveBeenCalledWith({
      repoUrl: "https://github.com/acme/app",
      workspaceId: "ws-1",
      prUrl: "https://github.com/acme/app/pull/5",
      prNumber: 5,
      taskId: "task-7",
      settings: { cautiousMode: false },
    });
  });

  it("returns false when the retries are exhausted", async () => {
    mockMarkPrReadyAfterWorkWithRetry.mockResolvedValue(false);

    const ok = await markPrReadyAtRunEnd(task, { url: "https://github.com/acme/app/pull/5" });

    expect(ok).toBe(false);
  });
});

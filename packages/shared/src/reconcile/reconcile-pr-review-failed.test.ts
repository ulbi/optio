import { describe, it, expect } from "vitest";
import { reconcilePrReview } from "./reconcile-pr-review.js";
import type {
  PrReviewRunSpec,
  PrReviewRunStatus,
  PrStatus,
  Run,
  WorldSnapshot,
} from "./types.js";
import { PrReviewState, PrReviewRunState, TRANSIENT_RUN_START_FAILURE_CODE } from "../types/pr-review.js";

const NOW = new Date("2026-12-07T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

function reviewRun(status: Partial<PrReviewRunStatus>): Run {
  return {
    kind: "pr-review",
    ref: { kind: "pr-review", id: "review-1" },
    spec: {
      prUrl: "https://github.com/acme/repo/pull/88",
      prNumber: 88,
      repoOwner: "acme",
      repoName: "repo",
      repoUrl: "https://github.com/acme/repo",
      workspaceId: null,
      origin: "auto",
      userEngaged: false,
      autoSubmitted: false,
      headSha: "abc",
      autoSubmitOnReady: false,
      maxAutoRereviews: 3,
    },
    status: {
      state: PrReviewState.FAILED,
      verdict: null,
      summary: null,
      fileComments: null,
      submittedAt: null,
      errorMessage: "RunStartError: the run's start script ended without launching the agent",
      failureCode: TRANSIENT_RUN_START_FAILURE_CODE,
      controlIntent: null,
      latestRunKind: "initial",
      latestRunState: PrReviewRunState.FAILED,
      recentAutoRereviewCount: 0,
      relaunchCount: 0,
      relaunchNotBefore: null,
      reconcileBackoffUntil: null,
      reconcileAttempts: 0,
      updatedAt: ago(1_000),
      ...status,
    },
  };
}

function world(run: Run, extras: Partial<WorldSnapshot> = {}): WorldSnapshot {
  const pr: PrStatus = {
    url: "https://github.com/acme/repo/pull/88",
    number: 88,
    state: "open",
    merged: false,
    mergeable: true,
    checksStatus: "passing",
    reviewStatus: "none",
    latestReviewComments: null,
    headSha: "abc",
  };
  return {
    now: NOW,
    run,
    pod: null,
    pr,
    dependencies: [],
    blockingSubtasks: [],
    capacity: { global: { running: 1, max: 5 } },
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
    ...extras,
  };
}

describe("reconcilePrReview — FAILED relaunch", () => {
  it("auto review that failed with a transient start error relaunches", () => {
    const action = reconcilePrReview(world(reviewRun({})));
    expect(action.kind).toBe("launchReviewRun");
    if (action.kind === "launchReviewRun") {
      expect(action.runKind).toBe("rereview");
      expect(action.trigger).toBe("auto_relaunch_transient_start_failure");
    }
  });

  it("manual-origin failed review is not relaunched", () => {
    const manualRun = reviewRun({});
    const spec = manualRun.spec as PrReviewRunSpec;
    const manual: Run = {
      ...manualRun,
      spec: { ...spec, origin: "manual" },
    } as Run;
    expect(reconcilePrReview(world(manual)).kind).toBe("noop");
  });

  it("user-engaged failed review is not relaunched", () => {
    const run = reviewRun({});
    const spec = run.spec as PrReviewRunSpec;
    const engaged: Run = {
      ...run,
      spec: { ...spec, userEngaged: true },
    } as Run;
    expect(reconcilePrReview(world(engaged)).kind).toBe("noop");
  });

  it("non-transient failure is not relaunched", () => {
    expect(
      reconcilePrReview(
        world(reviewRun({ errorMessage: "agent crashed with model error", failureCode: null })),
      ).kind,
    ).toBe("noop");
  });

  it("a RunStartError message alone does not count as transient without the failure code", () => {
    expect(
      reconcilePrReview(world(reviewRun({ failureCode: null }))).kind,
    ).toBe("noop");
  });

  it("failed review above the auto-rereview cap is not relaunched", () => {
    expect(
      reconcilePrReview(
        world(reviewRun({ relaunchCount: 3 })),
      ).kind,
    ).toBe("noop");
  });

  it("failed review below the cap still relaunches", () => {
    expect(
      reconcilePrReview(
        world(reviewRun({ relaunchCount: 2 })),
      ).kind,
    ).toBe("launchReviewRun");
  });

  it("failed review at the persistent relaunch cap is not relaunched", () => {
    expect(
      reconcilePrReview(
        world(reviewRun({ relaunchCount: 3 })),
      ).kind,
    ).toBe("noop");
  });

  it("failed review inside the relaunch backoff is not relaunched", () => {
    expect(
      reconcilePrReview(
        world(reviewRun({ relaunchCount: 1, relaunchNotBefore: new Date(NOW.getTime() + 30_000) })),
      ).kind,
    ).toBe("noop");
  });
});

import { describe, expect, it } from "vitest";
import { reconcilePrReview } from "./reconcile-pr-review.js";
import type { PrReviewRunStatus, PrReviewRunSpec, Run, WorldSnapshot } from "./types.js";
import { PrReviewState, PrReviewRunState } from "../types/pr-review.js";

const NOW = new Date("2026-12-21T12:00:00Z");

function reviewRun(
  spec: Partial<PrReviewRunSpec> = {},
  status: Partial<PrReviewRunStatus> = {},
): Run {
  return {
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
      ...spec,
    },
    status: {
      state: PrReviewState.READY,
      verdict: "approve",
      summary: "ok",
      fileComments: null,
      submittedAt: null,
      errorMessage: null,
      controlIntent: null,
      latestRunKind: "initial",
      latestRunState: PrReviewRunState.COMPLETED,
      recentAutoRereviewCount: 0,
      reconcileBackoffUntil: null,
      reconcileAttempts: 0,
      updatedAt: new Date("2026-12-21T11:00:00Z"),
      ...status,
    },
  };
}

function snapshot(
  run: Run,
  opts: {
    draft?: boolean | undefined;
    noPr?: boolean;
    recentAutoResumeCount?: number;
    draftGatedReview?: boolean;
    readErrors?: WorldSnapshot["readErrors"];
  } = {},
): WorldSnapshot {
  const draft = opts.draft;
  const pr =
    opts.noPr === true
      ? null
      : {
          url: "https://github.com/acme/repo/pull/3",
          number: 3,
          state: "open" as const,
          merged: false,
          ...(draft === undefined ? {} : { draft }),
          mergeable: true,
          checksStatus: "passing" as const,
          reviewStatus: "none" as const,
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
      recentAutoResumeCount: opts.recentAutoResumeCount ?? 0,
      draftGatedReview: opts.draftGatedReview ?? true,
      maxAutoRereviews: 3,
    },
    readErrors: opts.readErrors ?? [],
  };
}

describe("reconcilePrReview ignores the draft flag (gate lives at chokepoints)", () => {
  it("queued draft still decides launchReviewRun", () => {
    const action = reconcilePrReview(
      snapshot(reviewRun({}, { state: PrReviewState.QUEUED }), { draft: true }),
    );
    expect(action.kind).toBe("launchReviewRun");
  });

  it("waiting_ci draft with CI cleared still decides launchReviewRun", () => {
    const action = reconcilePrReview(
      snapshot(reviewRun({}, { state: PrReviewState.WAITING_CI }), { draft: true }),
    );
    expect(action.kind).toBe("launchReviewRun");
  });

  it("ready draft with new commits still decides auto rereview", () => {
    const action = reconcilePrReview(snapshot(reviewRun({ headSha: "old" }), { draft: true }));
    expect(action.kind).toBe("launchReviewRun");
  });

  it("ready draft still decides submitReview", () => {
    const action = reconcilePrReview(snapshot(reviewRun(), { draft: true }));
    expect(action.kind).toBe("submitReview");
  });

  it("stale draft still decides auto rereview", () => {
    const action = reconcilePrReview(
      snapshot(reviewRun({}, { state: PrReviewState.STALE }), { draft: true }),
    );
    expect(action.kind).toBe("launchReviewRun");
  });

  it("submitted review advanced by commits decides the same regardless of draft", () => {
    const draftAction = reconcilePrReview(
      snapshot(reviewRun({ headSha: "old" }, { state: PrReviewState.SUBMITTED }), {
        draft: true,
      }),
    );
    const nonDraftAction = reconcilePrReview(
      snapshot(reviewRun({ headSha: "old" }, { state: PrReviewState.SUBMITTED }), {
        draft: false,
      }),
    );
    expect(draftAction).toEqual(nonDraftAction);
  });

  it("decisions are identical with flag on and off", () => {
    for (const state of [
      PrReviewState.QUEUED,
      PrReviewState.WAITING_CI,
      PrReviewState.READY,
      PrReviewState.STALE,
      PrReviewState.SUBMITTED,
    ]) {
      for (const draft of [true, false, undefined]) {
        expect(
          reconcilePrReview(snapshot(reviewRun({}, { state }), { draft, draftGatedReview: true })),
        ).toEqual(
          reconcilePrReview(snapshot(reviewRun({}, { state }), { draft, draftGatedReview: false })),
        );
      }
    }
  });

  it("honors maxAutoRereviews cap", () => {
    expect(
      reconcilePrReview(
        snapshot(reviewRun({}, { state: PrReviewState.STALE }), {
          draft: false,
          recentAutoResumeCount: 2,
        }),
      ).kind,
    ).toBe("launchReviewRun");
    expect(
      reconcilePrReview(
        snapshot(reviewRun({}, { state: PrReviewState.STALE }), {
          draft: false,
          recentAutoResumeCount: 3,
        }),
      ).kind,
    ).toBe("noop");
  });
});

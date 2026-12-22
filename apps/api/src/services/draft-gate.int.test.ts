import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../db/client.js";
import {
  prReviewEvents,
  prReviewRuns,
  prReviews,
  repos,
  users,
  workflowTriggers,
} from "../db/schema.js";
import { insertRepo, insertWorkflowTrigger } from "../test-utils/integration/fixtures.js";
import { logger } from "../logger.js";
import {
  assertDraftGateForReview,
  countRecentAutoRereviews,
  enqueueReviewRun,
  launchPrReview,
  markStale,
  parseReviewOutput,
  reReview,
  resolveMaxAutoRereviews,
  submitReview,
} from "./pr-review-service.js";
import { buildWorldSnapshot } from "./reconcile-snapshot.js";
import { sweepExternalPrs } from "../workers/external-pr-review-worker.js";
import { fireTrigger } from "./trigger-dispatch.js";
import { controlControllerReview, createControllerReview } from "./controller-reviews.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createControllerMcp } from "./controller-mcp.js";
import type { ControllerPrincipal } from "./controller-auth.js";

type PrFixture = {
  url: string;
  number: number;
  title: string;
  headSha: string;
  draft: boolean | undefined;
  author: string;
  labels: string[];
};

const outside = vi.hoisted(() => ({
  prs: [] as PrFixture[],
  failPrRead: false,
  submitCalls: [] as unknown[],
  ciChecks: [] as { status: string; conclusion: string | null }[],
}));

vi.mock("./git-token-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./git-token-service.js")>()),
  getGitPlatformForRepo: vi.fn(async () => ({
    ri: { platform: "github", host: "github.com", owner: "it-org", repo: "it-repo" },
    platform: {
      listOpenPullRequests: async () => outside.prs,
      getPullRequest: async (_ri: unknown, n: number) => {
        if (outside.failPrRead) throw new Error("PR read failed");
        const pr = outside.prs.find((p) => p.number === n);
        if (!pr) throw new Error(`PR ${n} not found`);
        return {
          title: pr.title,
          body: "",
          headSha: pr.headSha,
          ...(pr.draft === undefined ? {} : { draft: pr.draft }),
        };
      },
      getReviews: async () => [],
      getIssueComments: async () => [],
      getInlineComments: async () => [],
      getCIChecks: async () => outside.ciChecks,
      submitReview: async (...args: unknown[]) => {
        outside.submitCalls.push(args);
        return { url: "https://github.com/it-org/it-repo/pull/1#pullrequestreview-1" };
      },
    },
  })),
}));

const warnSpy = vi.spyOn(logger, "warn");

let seq = 1;
const nextSlug = (base: string) => `${base}-${seq++}`;
let prSeq = 1;
const nextPrNumber = () => 1000 + prSeq++;

function addPr(repoUrl: string, overrides: Partial<PrFixture> = {}): PrFixture {
  const number = overrides.number ?? nextPrNumber();
  const pr: PrFixture = {
    url: `${repoUrl}/pull/${number}`,
    number,
    title: "Synthetic PR",
    headSha: "abc123",
    draft: false,
    author: "alice",
    labels: [],
    ...overrides,
  };
  outside.prs.push(pr);
  return pr;
}

async function seedReview(
  repo: { repoUrl: string; fullName: string },
  values: Partial<typeof prReviews.$inferInsert> = {},
) {
  const prNumber = values.prNumber ?? nextPrNumber();
  const [row] = await db
    .insert(prReviews)
    .values({
      repoUrl: repo.repoUrl,
      repoOwner: "it-org",
      repoName: repo.fullName.split("/")[1],
      prUrl: values.prUrl ?? `${repo.repoUrl}/pull/${prNumber}`,
      prNumber,
      headSha: "abc123",
      state: "ready",
      origin: "auto",
      userEngaged: false,
      ...values,
    })
    .returning();
  return row;
}

const runsOf = (reviewId: string) =>
  db.select().from(prReviewRuns).where(eq(prReviewRuns.prReviewId, reviewId));

const eventsOf = (reviewId: string) =>
  db.select().from(prReviewEvents).where(eq(prReviewEvents.prReviewId, reviewId));

function gateLog(reasonCode: string, prUrl: string, prReviewId: string | null) {
  return warnSpy.mock.calls.some(
    ([obj, msg]) =>
      msg === "draft_gate.skip" &&
      obj &&
      typeof obj === "object" &&
      (obj as Record<string, unknown>).event === "draft_gate.skip" &&
      (obj as Record<string, unknown>).reasonCode === reasonCode &&
      (obj as Record<string, unknown>).prUrl === prUrl &&
      (obj as Record<string, unknown>).prReviewId === prReviewId,
  );
}

beforeEach(() => {
  outside.prs = [];
  outside.failPrRead = false;
  outside.submitCalls = [];
  outside.ciChecks = [];
  vi.clearAllMocks();
});

afterEach(async () => {
  await db.update(repos).set({ externalReviewMode: "off" }).where(eq(repos.reviewEnabled, true));
  vi.unstubAllEnvs();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  const { prReviewRunQueue } = await import("../workers/pr-review-worker.js");
  await prReviewRunQueue.close();
  const { reconcileQueue } = await import("./reconcile-queue.js");
  await reconcileQueue.close();
  const { getRedisClient } = await import("./event-bus.js");
  await getRedisClient().quit();
});

describe("WP 3.1 launchPrReview draft gate", () => {
  it("blocks a draft PR on GitHub with the flag on and creates no review or run", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: true });

    await expect(launchPrReview({ prUrl: pr.url })).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
    });

    expect(await db.select().from(prReviews).where(eq(prReviews.prUrl, pr.url))).toHaveLength(0);
    expect(gateLog("draft_gate", pr.url, null)).toBe(true);
    expect(
      warnSpy.mock.calls.some(([obj]) => {
        const o = obj as Record<string, unknown> | undefined;
        return o?.event === "draft_gate.skip" && typeof o.attempt === "string";
      }),
    ).toBe(true);
  });

  it("fails closed when the PR draft flag is missing", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: undefined });

    await expect(launchPrReview({ prUrl: pr.url })).rejects.toMatchObject({
      reasonCode: "draft_gate",
    });
    expect(await db.select().from(prReviews).where(eq(prReviews.prUrl, pr.url))).toHaveLength(0);
    expect(gateLog("draft_gate", pr.url, null)).toBe(true);
  });

  it("fails closed when the PR cannot be read", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: false });
    outside.failPrRead = true;

    await expect(launchPrReview({ prUrl: pr.url })).rejects.toMatchObject({
      reasonCode: "draft_gate",
    });
    expect(await db.select().from(prReviews).where(eq(prReviews.prUrl, pr.url))).toHaveLength(0);
    expect(gateLog("draft_gate", pr.url, null)).toBe(true);
  });

  it("leaves drafts untouched when the flag is off", async () => {
    const repo = await insertRepo({ draftGatedReview: false });
    const pr = addPr(repo.repoUrl, { draft: true });

    const { review, run } = await launchPrReview({ prUrl: pr.url });
    expect(review.prUrl).toBe(pr.url);
    expect(run?.kind).toBe("initial");
    expect(await runsOf(review.id)).toHaveLength(1);
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(false);
  });

  it("allows a draft when the repo is not on GitHub", async () => {
    const url = `https://gitlab.com/${nextSlug("it-org")}/repo`;
    const repo = await insertRepo({
      repoUrl: url,
      fullName: "it-org/repo",
      gitPlatform: "gitlab",
      draftGatedReview: true,
    });
    const pr = addPr(repo.repoUrl, {
      number: 5,
      url: `${repo.repoUrl}/-/merge_requests/5`,
      draft: true,
    });

    const { review, run } = await launchPrReview({ prUrl: pr.url });
    expect(review.id).toBeTruthy();
    expect(run?.kind).toBe("initial");
  });
});

describe("review launch concurrency and manual origin", () => {
  it("rejects a launch while the review is already reviewing and starts no second run", async () => {
    const repo = await insertRepo({ draftGatedReview: false });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "reviewing",
      origin: "auto",
      userEngaged: false,
    });

    await expect(launchPrReview({ prUrl: pr.url })).rejects.toMatchObject({
      reasonCode: "review_in_progress",
      statusCode: 409,
    });
    expect(await runsOf(review.id)).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("reviewing");
  });

  it("rejects a launch while the review is queued and starts no second run", async () => {
    const repo = await insertRepo({ draftGatedReview: false });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "queued",
      origin: "auto",
      userEngaged: false,
    });

    await expect(
      launchPrReview({ prUrl: pr.url, origin: "auto", seenVersion: review.updatedAt }),
    ).rejects.toMatchObject({ reasonCode: "review_in_progress", statusCode: 409 });
    expect(await runsOf(review.id)).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("queued");
  });

  it("a manual launch on an existing auto review marks it engaged even with the flag off", async () => {
    const repo = await insertRepo({ draftGatedReview: false });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    const result = await launchPrReview({ prUrl: pr.url });
    expect(result.review.origin).toBe("manual");
    expect(result.review.userEngaged).toBe(true);
    expect(await runsOf(review.id)).toHaveLength(1);
  });

  it("a manual launch on an existing auto review with draft gate on switches it to manual and engaged", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    const result = await launchPrReview({ prUrl: pr.url });
    expect(result.review.origin).toBe("manual");
    expect(result.review.userEngaged).toBe(true);
    expect(await runsOf(review.id)).toHaveLength(1);
  });

  it("fails closed when the review's repository is not configured", async () => {
    const owner = nextSlug("it-org");
    const repoUrl = `https://github.com/${owner}/missing`;
    const [review] = await db
      .insert(prReviews)
      .values({
        repoUrl,
        repoOwner: owner,
        repoName: "missing",
        prUrl: `${repoUrl}/pull/1`,
        prNumber: 1,
        headSha: "abc123",
        state: "ready",
        origin: "auto",
      })
      .returning();

    await expect(assertDraftGateForReview(review.id, "missing_repo")).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
      message: expect.stringContaining(`${owner}/missing is not configured in Optio`),
    });
  });

  it("fails closed with a gate error when launching for an unconfigured repository", async () => {
    const owner = nextSlug("it-org");
    const repoUrl = `https://github.com/${owner}/launch-missing`;
    const prUrl = `${repoUrl}/pull/1`;

    await expect(launchPrReview({ prUrl, origin: "auto" })).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
      message: expect.stringContaining(`${owner}/launch-missing is not configured in Optio`),
    });
    expect(await db.select().from(prReviews).where(eq(prReviews.prUrl, prUrl))).toHaveLength(0);
    expect(gateLog("draft_gate", prUrl, null)).toBe(true);
  });

  it("fails closed with a gate error when enqueueing for an unconfigured repository", async () => {
    const owner = nextSlug("it-org");
    const repoUrl = `https://github.com/${owner}/enqueue-missing`;
    const [review] = await db
      .insert(prReviews)
      .values({
        repoUrl,
        repoOwner: owner,
        repoName: "enqueue-missing",
        prUrl: `${repoUrl}/pull/1`,
        prNumber: 1,
        headSha: "abc123",
        state: "ready",
        origin: "auto",
      })
      .returning();

    await expect(enqueueReviewRun(review.id, "rereview", {})).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
      message: expect.stringContaining(`${owner}/enqueue-missing is not configured in Optio`),
    });
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("ready");
    expect(await runsOf(review.id)).toHaveLength(0);
    expect(gateLog("draft_gate", review.prUrl, review.id)).toBe(true);
  });

  it("fails closed at reReview for an unconfigured repository", async () => {
    const owner = nextSlug("it-org");
    const repoUrl = `https://github.com/${owner}/rereview-missing`;
    const [review] = await db
      .insert(prReviews)
      .values({
        repoUrl,
        repoOwner: owner,
        repoName: "rereview-missing",
        prUrl: `${repoUrl}/pull/1`,
        prNumber: 1,
        headSha: "abc123",
        state: "ready",
        origin: "auto",
      })
      .returning();

    await expect(reReview(review.id)).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
      message: expect.stringContaining(`${owner}/rereview-missing is not configured in Optio`),
    });
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("ready");
    expect(await runsOf(review.id)).toHaveLength(0);
    expect(gateLog("draft_gate", review.prUrl, review.id)).toBe(true);
  });

  it.each(["queued", "waiting_ci"] as const)(
    "rejects a manual re-review while the review is %s",
    async (state) => {
      const repo = await insertRepo({ draftGatedReview: false });
      const pr = addPr(repo.repoUrl, { draft: false });
      const review = await seedReview(repo, {
        prUrl: pr.url,
        prNumber: pr.number,
        state,
        origin: "manual",
        userEngaged: true,
      });

      await expect(
        reReview(review.id, undefined, undefined, { manual: true }),
      ).rejects.toMatchObject({ reasonCode: "review_in_progress", statusCode: 409 });
      expect(await runsOf(review.id)).toHaveLength(0);
      const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
      expect(after.state).toBe(state);
    },
  );

  it("does not auto-relaunch a manual review or consume the auto limit", async () => {
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
      maxAutoRereviews: 1,
    });
    const pr = addPr(repo.repoUrl, { headSha: "new222", draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      headSha: "old111",
      state: "ready",
      origin: "manual",
      userEngaged: false,
    });

    await sweepExternalPrs();

    expect(await runsOf(review.id)).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.origin).toBe("manual");
    expect(after.headSha).toBe("old111");
  });
});

describe("WP 3.2 launchPrReview auto re-review limit", () => {
  it("blocks an automatic relaunch once maxAutoRereviews is reached without touching the review", async () => {
    const repo = await insertRepo({ draftGatedReview: true, maxAutoRereviews: 2 });
    const pr = addPr(repo.repoUrl, { headSha: "new222", draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      headSha: "old111",
    });
    await db.insert(prReviewEvents).values([
      { prReviewId: review.id, toState: "reviewing", trigger: "auto_rereview_launch" },
      { prReviewId: review.id, toState: "reviewing", trigger: "auto_relaunch" },
    ]);

    await expect(
      launchPrReview({
        prUrl: pr.url,
        origin: "auto",
        seenVersion: review.updatedAt,
      }),
    ).rejects.toMatchObject({ reasonCode: "auto_rereview_limit", statusCode: 409 });

    expect(await runsOf(review.id)).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.headSha).toBe("old111");
    expect(after.state).toBe("ready");
    expect(await eventsOf(review.id)).toHaveLength(2);
    expect(gateLog("auto_rereview_limit", pr.url, review.id)).toBe(true);
  });

  it("blocked draft attempt writes no event and consumes no limit", async () => {
    const repo = await insertRepo({ draftGatedReview: true, maxAutoRereviews: 2 });
    const pr = addPr(repo.repoUrl, { headSha: "new222", draft: true });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      headSha: "old111",
    });
    await db
      .insert(prReviewEvents)
      .values({ prReviewId: review.id, toState: "reviewing", trigger: "auto_relaunch" });

    await expect(
      launchPrReview({ prUrl: pr.url, origin: "auto", seenVersion: review.updatedAt }),
    ).rejects.toMatchObject({ reasonCode: "draft_gate" });
    expect(await eventsOf(review.id)).toHaveLength(1);
    expect(await runsOf(review.id)).toHaveLength(0);

    pr.draft = false;
    const allowed = await launchPrReview({
      prUrl: pr.url,
      origin: "auto",
      seenVersion: review.updatedAt,
    });
    expect(allowed.run?.kind).toBe("initial");
    expect(await eventsOf(review.id)).toHaveLength(3);

    await db
      .update(prReviews)
      .set({ state: "ready", updatedAt: new Date() })
      .where(eq(prReviews.id, review.id));
    pr.headSha = "new333";
    const [refresh] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    await expect(
      launchPrReview({ prUrl: pr.url, origin: "auto", seenVersion: refresh.updatedAt }),
    ).rejects.toMatchObject({ reasonCode: "auto_rereview_limit" });
  });

  it("defaults maxAutoRereviews to 3 when the repo has no config", async () => {
    const repo = await insertRepo({ draftGatedReview: false });
    const pr = addPr(repo.repoUrl, { headSha: "new222", draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      headSha: "old111",
    });
    await db.insert(prReviewEvents).values(
      [1, 2, 3].map(() => ({
        prReviewId: review.id,
        toState: "reviewing" as const,
        trigger: "auto_rereview_launch",
      })),
    );

    await expect(
      launchPrReview({ prUrl: pr.url, origin: "auto", seenVersion: review.updatedAt }),
    ).rejects.toMatchObject({ reasonCode: "auto_rereview_limit" });
    expect(resolveMaxAutoRereviews(null)).toBe(3);
    expect(resolveMaxAutoRereviews({ defaultBranch: "main" })).toBe(3);
  });
});

describe("WP 3.1/3.2 enqueueReviewRun chokepoint and reReview", () => {
  it("blocks an automatic rereview reached through enqueue when the PR is a draft", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: true });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    await expect(enqueueReviewRun(review.id, "rereview", {})).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
    });
    expect(await runsOf(review.id)).toHaveLength(0);
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(true);
  });

  it("blocks a chat turn on a draft when the flag is active", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: true });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
    });

    await expect(
      enqueueReviewRun(review.id, "chat", { prompt: "explain this hunk" }),
    ).rejects.toMatchObject({ reasonCode: "draft_gate", statusCode: 409 });
    expect(await runsOf(review.id)).toHaveLength(0);
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(true);
  });

  it("fails closed at enqueue when the PR cannot be read", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    outside.failPrRead = true;

    await expect(enqueueReviewRun(review.id, "rereview", {})).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
      transient: true,
      message: "Could not verify whether the pull request is a draft",
    });
    expect(await runsOf(review.id)).toHaveLength(0);
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(true);
  });

  it("fails closed at chat enqueue when the PR cannot be read", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    outside.failPrRead = true;

    await expect(
      enqueueReviewRun(review.id, "chat", { prompt: "explain this hunk" }),
    ).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
      transient: true,
      message: "Could not verify whether the pull request is a draft",
    });
    expect(await runsOf(review.id)).toHaveLength(0);
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(true);
  });

  it("fails closed at reReview when the PR cannot be read", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    outside.failPrRead = true;

    await expect(reReview(review.id)).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
      transient: true,
      message: "Could not verify whether the pull request is a draft",
    });
    expect(await runsOf(review.id)).toHaveLength(0);
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(true);
  });

  it("records an auto rereview event and enforces the limit at enqueue", async () => {
    const repo = await insertRepo({ draftGatedReview: true, maxAutoRereviews: 1 });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    const run = await enqueueReviewRun(review.id, "rereview", {});
    expect(run.kind).toBe("rereview");
    const events = await eventsOf(review.id);
    expect(events.some((e) => e.trigger.startsWith("auto_rereview_"))).toBe(true);

    await db
      .update(prReviews)
      .set({ state: "ready", updatedAt: new Date() })
      .where(eq(prReviews.id, review.id));
    await expect(enqueueReviewRun(review.id, "rereview", {})).rejects.toMatchObject({
      reasonCode: "auto_rereview_limit",
    });
    expect(await runsOf(review.id)).toHaveLength(1);
  });

  it("reReview blocks a draft, leaves origin and engagement untouched, and logs", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: true });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    await expect(reReview(review.id)).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
    });
    expect(await runsOf(review.id)).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.origin).toBe("auto");
    expect(after.userEngaged).toBe(false);
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(true);
  });

  it("manual reReview is not blocked by the auto limit and resets the counter", async () => {
    const repo = await insertRepo({ draftGatedReview: true, maxAutoRereviews: 1 });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });
    await db
      .insert(prReviewEvents)
      .values({ prReviewId: review.id, toState: "reviewing", trigger: "auto_rereview_launch" });

    const result = await reReview(review.id);
    expect(result.run.kind).toBe("rereview");
    expect(result.review.origin).toBe("manual");
    expect(result.review.userEngaged).toBe(true);
    expect(await countRecentAutoRereviews(review.id)).toBe(0);
    const events = await eventsOf(review.id);
    expect(events.some((e) => e.trigger === "user_rereview")).toBe(true);
  });

  it("a user_submit event resets the automatic counter", async () => {
    const repo = await insertRepo({ draftGatedReview: false, maxAutoRereviews: 1 });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });
    const base = new Date();
    await db.insert(prReviewEvents).values([
      {
        prReviewId: review.id,
        toState: "reviewing",
        trigger: "auto_rereview_launch",
        createdAt: new Date(base.getTime() - 20_000),
      },
      {
        prReviewId: review.id,
        toState: "submitted",
        trigger: "user_submit",
        createdAt: new Date(base.getTime() - 10_000),
      },
    ]);

    expect(await countRecentAutoRereviews(review.id)).toBe(0);
  });

  it("a user_relaunch event resets the automatic counter", async () => {
    const repo = await insertRepo({ draftGatedReview: false, maxAutoRereviews: 1 });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });
    const base = new Date();
    await db.insert(prReviewEvents).values([
      {
        prReviewId: review.id,
        toState: "reviewing",
        trigger: "auto_rereview_launch",
        createdAt: new Date(base.getTime() - 20_000),
      },
      {
        prReviewId: review.id,
        toState: "reviewing",
        trigger: "user_relaunch",
        createdAt: new Date(base.getTime() - 10_000),
      },
    ]);

    expect(await countRecentAutoRereviews(review.id)).toBe(0);
  });

  it("manual rereview resets the counter for later automatic attempts", async () => {
    const repo = await insertRepo({ draftGatedReview: false, maxAutoRereviews: 1 });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });
    await db.insert(prReviewEvents).values([
      {
        prReviewId: review.id,
        toState: "reviewing",
        trigger: "auto_rereview_launch",
      },
    ]);
    expect(await countRecentAutoRereviews(review.id)).toBe(1);

    const manual = await reReview(review.id, undefined, undefined, { manual: true });
    expect(manual.run.kind).toBe("rereview");
    expect(await countRecentAutoRereviews(review.id)).toBe(0);

    await db
      .update(prReviews)
      .set({ state: "ready", origin: "auto", userEngaged: false })
      .where(eq(prReviews.id, review.id));
    const afterManual = await enqueueReviewRun(review.id, "rereview", {});
    expect(afterManual.kind).toBe("rereview");
    expect(await countRecentAutoRereviews(review.id)).toBe(1);

    await db.update(prReviews).set({ state: "ready" }).where(eq(prReviews.id, review.id));
    await expect(enqueueReviewRun(review.id, "rereview", {})).rejects.toMatchObject({
      reasonCode: "auto_rereview_limit",
    });
    expect(await countRecentAutoRereviews(review.id)).toBe(1);

    await db.insert(prReviewEvents).values([
      {
        prReviewId: review.id,
        toState: "ready",
        trigger: "user_cancel",
      },
    ]);
    expect(await countRecentAutoRereviews(review.id)).toBe(0);
    const afterReset = await enqueueReviewRun(review.id, "rereview", {});
    expect(afterReset.kind).toBe("rereview");
    expect(await countRecentAutoRereviews(review.id)).toBe(1);
  });
});

describe("WP 3.1 sweep external PR worker through the chokepoint", () => {
  it("does not create a review for a draft PR when the flag is on", async () => {
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
    });
    const pr = addPr(repo.repoUrl, { draft: true });

    await sweepExternalPrs();

    expect(await db.select().from(prReviews).where(eq(prReviews.prUrl, pr.url))).toHaveLength(0);
    expect(gateLog("draft_gate", pr.url, null)).toBe(true);
    expect(
      warnSpy.mock.calls.some(([, msg]) => msg === "external PR review: failed to process PR"),
    ).toBe(false);
  });

  it("creates a review for a non-draft PR when the flag is on", async () => {
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
    });
    const pr = addPr(repo.repoUrl, { draft: false });

    await sweepExternalPrs();

    const [review] = await db.select().from(prReviews).where(eq(prReviews.prUrl, pr.url));
    expect(review).toBeTruthy();
    expect(await runsOf(review.id)).toHaveLength(1);
  });

  it("skips a draft PR through the skipDrafts filter when the flag is on", async () => {
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
      externalReviewFilters: { skipDrafts: true },
    });
    const pr = addPr(repo.repoUrl, { draft: true });

    await sweepExternalPrs();

    expect(await db.select().from(prReviews).where(eq(prReviews.prUrl, pr.url))).toHaveLength(0);
    expect(gateLog("draft_gate", pr.url, null)).toBe(false);
  });

  it("skips a draft PR through the skipDrafts filter when the flag is off", async () => {
    const repo = await insertRepo({
      draftGatedReview: false,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
      externalReviewFilters: { skipDrafts: true },
    });
    const pr = addPr(repo.repoUrl, { draft: true });

    await sweepExternalPrs();

    expect(await db.select().from(prReviews).where(eq(prReviews.prUrl, pr.url))).toHaveLength(0);
  });

  it("treats a missing draft flag as a draft for skipDrafts when the flag is on", async () => {
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
      externalReviewFilters: { skipDrafts: true },
    });
    const pr = addPr(repo.repoUrl, { draft: undefined });

    await sweepExternalPrs();

    expect(await db.select().from(prReviews).where(eq(prReviews.prUrl, pr.url))).toHaveLength(0);
  });

  it("does not relaunch an existing review when new commits land on a draft", async () => {
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
    });
    const pr = addPr(repo.repoUrl, { headSha: "new222", draft: true });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      headSha: "old111",
      state: "ready",
      origin: "auto",
    });

    await sweepExternalPrs();

    expect(await runsOf(review.id)).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.headSha).toBe("old111");
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(true);
  });

  it("does not charge the initial waiting_ci promotion against the auto re-review limit", async () => {
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
      maxAutoRereviews: 1,
    });
    const pr = addPr(repo.repoUrl, { headSha: "same", draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      headSha: "same",
      state: "waiting_ci",
      origin: "auto",
      userEngaged: false,
    });

    await sweepExternalPrs();

    expect(await runsOf(review.id)).toHaveLength(1);
    expect((await runsOf(review.id))[0].kind).toBe("initial");
    expect(await countRecentAutoRereviews(review.id)).toBe(0);
    const promoted = await eventsOf(review.id);
    expect(promoted.some((e) => e.trigger === "auto_relaunch")).toBe(false);

    await db
      .update(prReviews)
      .set({ state: "ready", updatedAt: new Date() })
      .where(eq(prReviews.id, review.id));
    pr.headSha = "new222";
    await sweepExternalPrs();
    expect(await runsOf(review.id)).toHaveLength(2);
  });

  it("does not promote a waiting_ci review while the PR is a draft", async () => {
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
    });
    const pr = addPr(repo.repoUrl, { headSha: "same", draft: true });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      headSha: "same",
      state: "waiting_ci",
      origin: "auto",
      userEngaged: false,
    });

    await sweepExternalPrs();

    expect(await runsOf(review.id)).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("waiting_ci");
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(true);
  });
  it("keeps a waiting_ci review parked when new commits arrive while CI is pending", async () => {
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
    });
    const pr = addPr(repo.repoUrl, { headSha: "new222", draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      headSha: "old111",
      state: "waiting_ci",
      origin: "auto",
      userEngaged: false,
    });
    outside.ciChecks = [{ status: "in_progress", conclusion: null }];

    await sweepExternalPrs();

    expect(await runsOf(review.id)).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("waiting_ci");

    outside.ciChecks = [];
    await sweepExternalPrs();
    expect(await runsOf(review.id)).toHaveLength(1);
    const [launched] = await runsOf(review.id);
    expect(launched.kind).toBe("initial");
    const [launchedReview] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(launchedReview.headSha).toBe("new222");
  });

  it("wakes reconcile for a stale auto review once the PR is non-draft", async () => {
    const { reconcileQueue } = await import("./reconcile-queue.js");
    const addSpy = vi.spyOn(reconcileQueue, "add");
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
    });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "stale",
      origin: "auto",
      userEngaged: false,
    });

    await sweepExternalPrs();

    expect(addSpy).toHaveBeenCalledWith(
      "reconcile",
      expect.objectContaining({
        ref: { kind: "pr-review", id: review.id },
        reason: "external_sweep",
      }),
      expect.anything(),
    );
    addSpy.mockRestore();
  });

  it("wakes reconcile for a queued review on a non-draft PR", async () => {
    const { reconcileQueue } = await import("./reconcile-queue.js");
    const addSpy = vi.spyOn(reconcileQueue, "add");
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
    });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "queued",
      origin: "auto",
      userEngaged: false,
    });

    await sweepExternalPrs();

    expect(addSpy).toHaveBeenCalledWith(
      "reconcile",
      expect.objectContaining({
        ref: { kind: "pr-review", id: review.id },
        reason: "external_sweep",
      }),
      expect.anything(),
    );
    addSpy.mockRestore();
  });

  it("markStale wakes reconcile so auto rereview runs without waiting for resync", async () => {
    const { reconcileQueue } = await import("./reconcile-queue.js");
    const addSpy = vi.spyOn(reconcileQueue, "add");
    const repo = await insertRepo({ draftGatedReview: false });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    await markStale(review.id);

    expect(addSpy).toHaveBeenCalledWith(
      "reconcile",
      expect.objectContaining({ ref: { kind: "pr-review", id: review.id } }),
      expect.anything(),
    );
    addSpy.mockRestore();
  });

  it("keeps the legacy sweep behavior for flag-off repos: manual-origin reviews still relaunch on new commits", async () => {
    const repo = await insertRepo({
      draftGatedReview: false,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
    });
    const pr = addPr(repo.repoUrl, { headSha: "new222", draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      headSha: "old111",
      state: "ready",
      origin: "manual",
      userEngaged: false,
    });

    await sweepExternalPrs();

    const runs = await runsOf(review.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].kind).toBe("initial");
  });

  it("does not enqueue reconcile for flag-off repos with a queued review", async () => {
    const { reconcileQueue } = await import("./reconcile-queue.js");
    const addSpy = vi.spyOn(reconcileQueue, "add");
    const repo = await insertRepo({
      draftGatedReview: false,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
    });
    const pr = addPr(repo.repoUrl, { draft: false });
    await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "queued",
      origin: "auto",
      userEngaged: false,
    });

    await sweepExternalPrs();

    expect(addSpy).not.toHaveBeenCalledWith(
      "reconcile",
      expect.objectContaining({ ref: expect.objectContaining({ kind: "pr-review" }) }),
      expect.anything(),
    );
    addSpy.mockRestore();
  });

  it("wakes reconcile for a ready auto-submit review once the PR is non-draft", async () => {
    const { reconcileQueue } = await import("./reconcile-queue.js");
    const addSpy = vi.spyOn(reconcileQueue, "add");
    const repo = await insertRepo({
      draftGatedReview: true,
      reviewEnabled: true,
      externalReviewMode: "on_pr_post",
    });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    await sweepExternalPrs();

    expect(addSpy).toHaveBeenCalledWith(
      "reconcile",
      expect.objectContaining({
        ref: { kind: "pr-review", id: review.id },
        reason: "external_sweep",
      }),
      expect.anything(),
    );
    addSpy.mockRestore();
  });
});

describe("WP 3.1 controller and trigger callers", () => {
  it("MCP controller review creation rejects a draft through the chokepoint", async () => {
    const workspace = await import("../db/schema.js").then(async ({ workspaces }) => {
      const [ws] = await db
        .insert(workspaces)
        .values({ name: "it", slug: nextSlug("it") })
        .returning();
      return ws;
    });
    const repo = await insertRepo({ workspaceId: workspace.id, draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: true });

    await expect(
      createControllerReview(
        {
          actor: {
            workspaceId: workspace.id,
            userId: "00000000-0000-4000-8000-000000000001",
            isAdmin: true,
          },
          access: "manage",
          name: "It",
        },
        pr.url,
      ),
    ).rejects.toMatchObject({ reasonCode: "draft_gate" });
    expect(await db.select().from(prReviews).where(eq(prReviews.prUrl, pr.url))).toHaveLength(0);
  });

  it("MCP create_review surfaces the review gate reason code to the caller", async () => {
    vi.stubEnv("OPTIO_AUTH_DISABLED", "false");
    const workspace = await import("../db/schema.js").then(async ({ workspaces }) => {
      const [ws] = await db
        .insert(workspaces)
        .values({ name: "it", slug: nextSlug("it") })
        .returning();
      return ws;
    });
    const [actorUser] = await db
      .insert(users)
      .values({
        provider: "github",
        externalId: randomUUID(),
        email: `${randomUUID()}@test.invalid`,
        displayName: "It",
      })
      .returning();
    await import("../db/schema.js").then(({ workspaceMembers }) =>
      db.insert(workspaceMembers).values({
        workspaceId: workspace.id,
        userId: actorUser.id,
        role: "admin",
      }),
    );
    const repo = await insertRepo({ workspaceId: workspace.id, draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: true });
    const principal: ControllerPrincipal = {
      actor: {
        workspaceId: workspace.id,
        userId: actorUser.id,
        isAdmin: false,
      },
      access: "manage",
      name: "It",
    };
    const server = createControllerMcp(principal);
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    await client.connect(b);
    try {
      const result = await client.callTool({
        name: "optio_create_review",
        arguments: { prUrl: pr.url },
      });
      expect(result.isError).toBe(true);
      const payload = JSON.parse((result.content as Array<{ text: string }>)[0].text) as Record<
        string,
        unknown
      >;
      expect(payload).toEqual({
        error: `draft_gate: Pull request is a draft; reviews are draft-gated`,
        reasonCode: "draft_gate",
        status: 409,
      });
    } finally {
      await client.close();
      await server.close();
    }
    expect(await db.select().from(prReviews).where(eq(prReviews.prUrl, pr.url))).toHaveLength(0);
  });

  it("controller re-review is manual and succeeds at the auto limit", async () => {
    const workspace = await import("../db/schema.js").then(async ({ workspaces }) => {
      const [ws] = await db
        .insert(workspaces)
        .values({ name: "it", slug: nextSlug("it-r") })
        .returning();
      return ws;
    });
    const [actorUser] = await db
      .insert(users)
      .values({
        provider: "github",
        externalId: randomUUID(),
        email: `${randomUUID()}@test.invalid`,
        displayName: "It",
      })
      .returning();
    const repo = await insertRepo({
      workspaceId: workspace.id,
      draftGatedReview: false,
      maxAutoRereviews: 1,
    });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      workspaceId: workspace.id,
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
      controlIntent: "rereview",
    });
    await db
      .insert(prReviewEvents)
      .values({ prReviewId: review.id, toState: "reviewing", trigger: "auto_rereview_launch" });

    const result = await controlControllerReview(
      {
        actor: {
          workspaceId: workspace.id,
          userId: actorUser.id,
          isAdmin: true,
        },
        access: "manage",
        name: "It",
      },
      review.id,
      "rereview",
    );

    expect(result).toMatchObject({ id: review.id, action: "rereview", accepted: true });
    const runs = await runsOf(review.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].kind).toBe("rereview");
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.origin).toBe("manual");
    expect(after.userEngaged).toBe(true);
    const events = await eventsOf(review.id);
    expect(events.some((e) => e.trigger === "user_rereview")).toBe(true);
  });

  it("controller re-review rejects a draft without leaving a control intent", async () => {
    const workspace = await import("../db/schema.js").then(async ({ workspaces }) => {
      const [ws] = await db
        .insert(workspaces)
        .values({ name: "it", slug: nextSlug("it-d") })
        .returning();
      return ws;
    });
    const [actorUser] = await db
      .insert(users)
      .values({
        provider: "github",
        externalId: randomUUID(),
        email: `${randomUUID()}@test.invalid`,
        displayName: "It",
      })
      .returning();
    const repo = await insertRepo({ workspaceId: workspace.id, draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: true });
    const review = await seedReview(repo, {
      workspaceId: workspace.id,
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    await expect(
      controlControllerReview(
        {
          actor: {
            workspaceId: workspace.id,
            userId: actorUser.id,
            isAdmin: true,
          },
          access: "manage",
          name: "It",
        },
        review.id,
        "rereview",
      ),
    ).rejects.toMatchObject({ reasonCode: "draft_gate", statusCode: 409 });
    expect(await runsOf(review.id)).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.controlIntent).toBeNull();
  });

  it("trigger dispatch re-review rejects a draft through the chokepoint", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: true });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
    });
    const trigger = await insertWorkflowTrigger(review.id, {
      targetType: "pr_review",
      type: "schedule",
      config: {},
    });

    const result = await fireTrigger(trigger, { source: "schedule" });
    expect(result).toBeNull();
    expect(await runsOf(review.id)).toHaveLength(0);
    expect(
      warnSpy.mock.calls.some(
        ([obj, msg]) =>
          msg === "Trigger target review_gate:draft_gate, skipping" &&
          (obj as Record<string, unknown> | undefined)?.triggerId === trigger.id,
      ),
    ).toBe(true);
    const [stored] = await db
      .select()
      .from(workflowTriggers)
      .where(eq(workflowTriggers.id, trigger.id));
    expect(stored.lastFiredAt).toBeNull();
  });

  it("trigger dispatch rethrows transient gate read failures instead of skipping", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
    });
    const trigger = await insertWorkflowTrigger(review.id, {
      targetType: "pr_review",
      type: "schedule",
      config: {},
    });
    outside.failPrRead = true;

    await expect(fireTrigger(trigger, { source: "schedule" })).rejects.toMatchObject({
      reasonCode: "draft_gate",
      transient: true,
    });
    expect(await runsOf(review.id)).toHaveLength(0);
    expect(
      warnSpy.mock.calls.some(
        ([, msg]) => typeof msg === "string" && msg.startsWith("Trigger target review_gate:"),
      ),
    ).toBe(false);
  });

  it("scheduled trigger re-review is automatic and respects the auto limit", async () => {
    const repo = await insertRepo({ draftGatedReview: false, maxAutoRereviews: 1 });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });
    await db
      .insert(prReviewEvents)
      .values({ prReviewId: review.id, toState: "reviewing", trigger: "auto_rereview_launch" });
    const trigger = await insertWorkflowTrigger(review.id, {
      targetType: "pr_review",
      type: "schedule",
      config: {},
    });

    const result = await fireTrigger(trigger, { source: "schedule" });
    expect(result).toBeNull();
    expect(await runsOf(review.id)).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.origin).toBe("auto");
    expect(after.userEngaged).toBe(false);
    const [stored] = await db
      .select()
      .from(workflowTriggers)
      .where(eq(workflowTriggers.id, trigger.id));
    expect(stored.lastFiredAt).toBeNull();
  });

  it("scheduled trigger re-review keeps automatic origin and records an auto event", async () => {
    const repo = await insertRepo({ draftGatedReview: false });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });
    const trigger = await insertWorkflowTrigger(review.id, {
      targetType: "pr_review",
      type: "schedule",
      config: {},
    });

    await fireTrigger(trigger, { source: "schedule" });

    expect(await runsOf(review.id)).toHaveLength(1);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.origin).toBe("auto");
    expect(after.userEngaged).toBe(false);
    const events = await eventsOf(review.id);
    expect(events.some((e) => e.trigger === "auto_rereview_launch")).toBe(true);
    expect(events.some((e) => e.trigger === "user_rereview")).toBe(false);
  });
});

describe("WP 3.3 submit gate", () => {
  async function autoReview(
    repoOverrides: Partial<typeof repos.$inferInsert>,
    reviewOverrides: Partial<typeof prReviews.$inferInsert>,
    prDraft: boolean | undefined,
  ) {
    const repo = await insertRepo({
      draftGatedReview: true,
      externalReviewMode: "on_pr_post",
      ...repoOverrides,
    });
    const pr = addPr(repo.repoUrl, { draft: prDraft });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "reviewing",
      origin: "auto",
      userEngaged: false,
      ...reviewOverrides,
    });
    const [run] = await db
      .insert(prReviewRuns)
      .values({ prReviewId: review.id, kind: "initial", state: "running", prompt: "review" })
      .returning();
    return { repo, pr, review, run };
  }

  it("does not auto-submit when the PR became a draft while the review was running", async () => {
    const { pr, review, run } = await autoReview({}, {}, false);
    pr.draft = true;

    await parseReviewOutput(run.id, '```json\n{"verdict":"approve","summary":"ok"}\n```');

    expect(outside.submitCalls).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("ready");
    expect(after.autoSubmitted).toBe(false);
    expect(after.verdict).toBe("approve");
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(true);
    expect(
      warnSpy.mock.calls.some(([obj]) => {
        const o = obj as Record<string, unknown> | undefined;
        return o?.event === "draft_gate.skip" && o.attempt === "auto_submit";
      }),
    ).toBe(true);
  });

  it("fails closed at auto-submit when the PR cannot be read", async () => {
    const { review, run } = await autoReview({}, {}, false);
    outside.failPrRead = true;

    await parseReviewOutput(run.id, '```json\n{"verdict":"approve","summary":"ok"}\n```');

    expect(outside.submitCalls).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("ready");
    expect(after.autoSubmitted).toBe(false);
  });

  it("auto-submit does not reset the automatic re-review limit", async () => {
    const repo = await insertRepo({
      draftGatedReview: true,
      externalReviewMode: "on_pr_post",
      maxAutoRereviews: 1,
    });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "reviewing",
      origin: "auto",
      userEngaged: false,
    });
    await db
      .insert(prReviewEvents)
      .values({ prReviewId: review.id, toState: "reviewing", trigger: "auto_rereview_launch" });
    const [run] = await db
      .insert(prReviewRuns)
      .values({ prReviewId: review.id, kind: "rereview", state: "running", prompt: "review" })
      .returning();

    await parseReviewOutput(run.id, '```json\n{"verdict":"approve","summary":"ok"}\n```');

    expect(outside.submitCalls).toHaveLength(1);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("submitted");
    expect(after.autoSubmitted).toBe(true);
    const events = await eventsOf(review.id);
    expect(events.some((e) => e.trigger === "auto_submit")).toBe(true);
    expect(events.some((e) => e.trigger === "user_submit")).toBe(false);
    await expect(enqueueReviewRun(review.id, "rereview", {})).rejects.toMatchObject({
      reasonCode: "auto_rereview_limit",
    });
  });

  it("auto-submits a non-draft PR when the flag is on", async () => {
    const { review, run } = await autoReview({}, {}, false);

    await parseReviewOutput(run.id, '```json\n{"verdict":"approve","summary":"ok"}\n```');

    expect(outside.submitCalls).toHaveLength(1);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("submitted");
    expect(after.autoSubmitted).toBe(true);
  });

  it("auto-submits a draft PR when the flag is off", async () => {
    const { review, run } = await autoReview({ draftGatedReview: false }, {}, true);

    await parseReviewOutput(run.id, '```json\n{"verdict":"approve","summary":"ok"}\n```');

    expect(outside.submitCalls).toHaveLength(1);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("submitted");
  });

  it("fails closed at submit when the repo config cannot be resolved", async () => {
    const repo = await insertRepo({ draftGatedReview: false });
    const review = await seedReview(repo, {
      repoUrl: "https://github.com/unregistered/other",
      prUrl: "https://github.com/unregistered/other/pull/77",
      prNumber: 77,
      state: "ready",
      verdict: "approve",
      summary: "ok",
    });

    await expect(submitReview(review.id)).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
      message: expect.stringContaining("unregistered/other is not configured in Optio"),
    });
    expect(outside.submitCalls).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("ready");
  });

  it("manual submit rejects a draft with draft_gate and leaves the verdict ready", async () => {
    const repo = await insertRepo({ draftGatedReview: true });
    const pr = addPr(repo.repoUrl, { draft: true });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      verdict: "approve",
      summary: "ok",
    });

    await expect(submitReview(review.id)).rejects.toMatchObject({
      reasonCode: "draft_gate",
      statusCode: 409,
    });
    expect(outside.submitCalls).toHaveLength(0);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("ready");
    expect(gateLog("draft_gate", pr.url, review.id)).toBe(true);
  });
});

describe("WP 3.4 second derivation site and PR review snapshot default", () => {
  it("derives maxAutoRereviews = 3 in the PR review snapshot on an empty repo config", async () => {
    const repo = await insertRepo();
    const review = await seedReview(repo, { state: "ready" });

    const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: review.id });
    if (!snapshot) throw new Error("no snapshot");
    expect(snapshot.settings.maxAutoRereviews).toBe(3);
    expect(snapshot.settings.maxAutoResumes).toBe(3);
    expect(snapshot.run.kind === "pr-review" && snapshot.run.spec.maxAutoRereviews).toBe(3);
  });

  it("counts auto rereview events in the PR review snapshot", async () => {
    const repo = await insertRepo({ maxAutoRereviews: 5, draftGatedReview: true });
    const review = await seedReview(repo, { state: "ready" });
    await db.insert(prReviewEvents).values([
      { prReviewId: review.id, toState: "reviewing", trigger: "auto_rereview_launch" },
      { prReviewId: review.id, toState: "reviewing", trigger: "auto_relaunch" },
    ]);

    const snapshot = await buildWorldSnapshot({ kind: "pr-review", id: review.id });
    if (!snapshot) throw new Error("no snapshot");
    expect(snapshot.settings.recentAutoResumeCount).toBe(2);
    expect(snapshot.settings.draftGatedReview).toBe(true);
  });

  it("rejects a second enqueue while the review is already reviewing", async () => {
    const repo = await insertRepo({ draftGatedReview: false, maxAutoRereviews: 5 });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    const first = await enqueueReviewRun(review.id, "rereview", { manual: true });
    expect(first.kind).toBe("rereview");
    await expect(enqueueReviewRun(review.id, "rereview", { manual: true })).rejects.toThrow(
      /already in progress/,
    );
    expect(await runsOf(review.id)).toHaveLength(1);
    const [after] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(after.state).toBe("reviewing");
    const events = await eventsOf(review.id);
    expect(events.filter((e) => e.trigger === "user_rereview")).toHaveLength(1);
    expect(events.map((e) => e.trigger)).toEqual(["user_rereview"]);
  });

  it("admits only one of two concurrent automatic rereviews against the limit", async () => {
    const repo = await insertRepo({ draftGatedReview: true, maxAutoRereviews: 1 });
    const pr = addPr(repo.repoUrl, { draft: false });
    const review = await seedReview(repo, {
      prUrl: pr.url,
      prNumber: pr.number,
      state: "ready",
      origin: "auto",
      userEngaged: false,
    });

    const results = await Promise.allSettled([
      enqueueReviewRun(review.id, "rereview", {}),
      enqueueReviewRun(review.id, "rereview", {}),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = rejected[0];
    expect(reason.reason).toMatchObject({ reasonCode: "auto_rereview_limit" });
    expect(await runsOf(review.id)).toHaveLength(1);
    const events = await eventsOf(review.id);
    expect(events.filter((e) => e.trigger.startsWith("auto_rereview_"))).toHaveLength(1);
  });
});

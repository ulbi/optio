/**
 * Race reproduction: two concurrent submitReview() calls for the same
 * pr_reviews row in state `ready` must result in exactly ONE GitHub submit.
 *
 * Background (ulbi/optio PR #14, 2026-12-16):
 * The external review poller created one pr_reviews row (origin=auto,
 * userEngaged=false, head_sha=f1f28b33). One agent run completed and set
 * state=ready. Two reconcile jobs then read the same READY snapshot and both
 * decided `submitReview`. Both entered submitReview(), both passed the
 * state check (`ready`), both called `platform.submitReview()` on GitHub
 * (two CHANGES_REQUESTED review events 2s apart, identical inline comments),
 * and only then did the state change to `submitted`.
 *
 * Root cause: the state transition to `submitted` happens AFTER the GitHub
 * call, with no atomic claim. submitReview() is:
 *   1. SELECT row
 *   2. check state in (ready, stale)
 *   3. platform.submitReview(...)  <-- GitHub side effect
 *   4. UPDATE submittedAt
 *   5. transitionPrReview(submitted)
 * Steps 2-3 are not atomic: two concurrent callers both see `ready` at step
 * 2 and both execute step 3.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { parseRepoUrl } from "@optio/shared";
import { db } from "../db/client.js";
import { prReviews } from "../db/schema.js";
import { getRedisClient } from "./event-bus.js";
import { reconcileQueue } from "./reconcile-queue.js";
import { insertRepo } from "../test-utils/integration/fixtures.js";

// The platform submit is the externally visible side effect we count.
const platformSubmit = vi.hoisted(() => vi.fn());

vi.mock("./git-token-service.js", () => ({
  getGitPlatformForRepo: async (repoUrl: string) => ({
    platform: {
      type: "github",
      submitReview: platformSubmit,
    },
    ri: parseRepoUrl(repoUrl),
  }),
}));

afterAll(async () => {
  await reconcileQueue.close();
  await getRedisClient().quit();
});

async function readyReview() {
  const repo = await insertRepo();
  const prUrl = `${repo.repoUrl}/pull/14`;
  const [row] = await db
    .insert(prReviews)
    .values({
      prUrl,
      prNumber: 14,
      repoOwner: "it-org",
      repoName: repo.fullName.split("/")[1] ?? "it-repo",
      repoUrl: repo.repoUrl,
      headSha: "f1f28b33d0255bbc5902526154ae6dcff4d39209",
      state: "ready",
      verdict: "request_changes",
      summary: "CHANGES_REQUESTED Refs #3",
      fileComments: [
        { path: "src/a.ts", line: 1, body: "issue 1" },
        { path: "src/b.ts", line: 2, body: "issue 2" },
      ],
      origin: "auto",
      userEngaged: false,
      autoSubmitted: false,
    })
    .returning();
  return row;
}

describe("submitReview race — two concurrent submits, one GitHub call", () => {
  it("calls platform.submitReview exactly once; the second caller is rejected", async () => {
    const review = await readyReview();

    // Slow GitHub: both callers observe `ready` before either writes
    // `submitted`, unless the claim is atomic. That is the incident window:
    // two review events seconds apart with identical payloads.
    platformSubmit.mockImplementation(
      () =>
        new Promise<{ url: string }>((resolve) => {
          // Resolve shortly after both callers have entered.
          setTimeout(() => resolve({ url: "https://github.com/o/r/pull/14#review-x" }), 200);
        }),
    );

    const { submitReview } = await import("./pr-review-service.js");

    const results = await Promise.allSettled([submitReview(review.id), submitReview(review.id)]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    // Red today, green after the fix: exactly one caller wins.
    expect(platformSubmit).toHaveBeenCalledTimes(1);
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("submitted");
    expect(row.submittedAt).toBeInstanceOf(Date);
  });

  it("releases the claim when GitHub refuses the submit, so a retry can post", async () => {
    const review = await readyReview();
    platformSubmit.mockRejectedValueOnce(new Error("GitHub is down"));
    const { submitReview } = await import("./pr-review-service.js");

    await expect(submitReview(review.id)).rejects.toThrow("GitHub is down");

    const [row] = await db.select().from(prReviews).where(eq(prReviews.id, review.id));
    expect(row.state).toBe("ready");
    expect(row.submittedAt).toBeNull();

    platformSubmit.mockResolvedValueOnce({ url: "https://github.com/o/r/pull/14#review-y" });
    await expect(submitReview(review.id)).resolves.toMatchObject({
      review: { state: "submitted" },
    });
    expect(platformSubmit).toHaveBeenCalledTimes(2); // one failed call, one retry
  });
});

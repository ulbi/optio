/**
 * The pull-request panel against a real database: the viewer's handles, the
 * join with Optio tasks (task_prs and tasks.pr_url) and reviews, private
 * tasks staying private, the per-repo cache, and "Send to agent" creating a
 * task that tracks the PR before it is queued.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { parseRepoUrl, type PrFacts } from "@optio/shared";
import { db } from "../db/client.js";
import { prReviews, taskPrs, tasks, users } from "../db/schema.js";
import { insertRepo, insertTask, insertWorkspace } from "../test-utils/integration/fixtures.js";

const fetchFacts = vi.fn<(...a: unknown[]) => Promise<PrFacts[]>>();
const mockSetPullRequestDraft = vi.fn();
vi.mock("./git-platform/github-pr-facts.js", () => ({
  fetchGitHubPrFacts: (...a: unknown[]) => fetchFacts(...a),
}));
vi.mock("./git-token-service.js", async (orig) => ({
  ...(await orig<typeof import("./git-token-service.js")>()),
  getGitPlatformForRepo: async (repoUrl: string) => ({
    platform: {
      getPullRequest: async () => {
        throw new Error("offline");
      },
      setPullRequestDraft: (...a: unknown[]) => mockSetPullRequestDraft(...a),
    },
    ri: parseRepoUrl(repoUrl),
    token: "tok",
  }),
}));

const inbox = await import("./pr-inbox-service.js");
const taskService = await import("./task-service.js");

function facts(url: string, over: Partial<PrFacts> = {}): PrFacts {
  return {
    url,
    number: Number(url.split("/").pop()),
    title: "A change",
    platform: "github",
    repoFullName: "acme/app",
    author: "jon",
    draft: false,
    createdAt: "2026-10-30T10:00:00Z",
    updatedAt: "2026-11-01T10:00:00Z",
    headBranch: "feature",
    baseBranch: "main",
    headSha: "abc",
    isFork: false,
    lastPushAt: "2026-10-30T10:00:00Z",
    checks: "failing",
    failingChecks: ["lint"],
    mergeState: "clean",
    reviewDecision: "review_required",
    reviews: [],
    requestedReviewers: ["kim"],
    requestedTeams: [],
    assignees: [],
    threads: [],
    comments: [],
    bodyMentions: [],
    ...over,
  };
}

async function insertUser(over: Partial<typeof users.$inferInsert> = {}) {
  const [u] = await db
    .insert(users)
    .values({
      provider: "google",
      externalId: `ext-${Math.random()}`,
      email: "p@example.com",
      displayName: "P",
      ...over,
    })
    .returning();
  return u;
}

describe("pr-inbox-service", () => {
  beforeEach(() => {
    inbox.clearPrInboxCache();
    fetchFacts.mockReset();
    mockSetPullRequestDraft.mockReset();
    mockSetPullRequestDraft.mockResolvedValue(undefined);
  });

  it("handles: sign-in username for GitHub accounts, linked handles over it, cleared again", async () => {
    const gh = await insertUser({ provider: "github", username: "jonw" });
    expect(await inbox.viewerHandles(gh.id)).toEqual({ handles: ["jonw"], source: "sign-in" });
    const google = await insertUser();
    expect(await inbox.viewerHandles(google.id)).toEqual({ handles: [], source: "none" });
    expect(await inbox.setViewerHandles(google.id, { github: "@Kim" })).toEqual({
      handles: ["Kim"],
      source: "linked",
    });
    await expect(inbox.setViewerHandles(google.id, { github: "no spaces" })).rejects.toThrow(
      /valid handle/,
    );
    expect(await inbox.setViewerHandles(google.id, { github: null })).toEqual({
      handles: [],
      source: "none",
    });
  });

  it("joins tasks and reviews, hides others' private tasks, and derives per viewer", async () => {
    const ws = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "kim" });
    const other = await insertUser({ provider: "github", username: "lee" });
    const repo = await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/app",
      fullName: "acme/app",
    });
    const base = "https://github.com/acme/app/pull";
    fetchFacts.mockResolvedValue([
      facts(`${base}/1`, { checks: "passing" }),
      facts(`${base}/2`, { author: "optio[bot]" }),
      facts(`${base}/3`),
      facts(`${base}/4`, { checks: "passing" }),
    ]);
    // #2: my agent, running; tracked through task_prs
    const mine = await insertTask({
      workspaceId: ws.id,
      repoUrl: repo.repoUrl,
      state: "running",
      createdBy: me.id,
      title: "Fix lint",
    });
    await db.insert(taskPrs).values({
      taskId: mine.id,
      repoUrl: repo.repoUrl,
      number: 2,
      url: `${base}/2`,
      source: "attached",
    });
    // #3: someone else's private task — not shown
    await insertTask({
      workspaceId: ws.id,
      repoUrl: repo.repoUrl,
      state: "running",
      createdBy: other.id,
      ownerUserId: other.id,
      prUrl: `${base}/3`,
    });
    // #4: a finished task doesn't count; an Optio review does
    await insertTask({
      workspaceId: ws.id,
      repoUrl: repo.repoUrl,
      state: "completed",
      prUrl: `${base}/4`,
    });
    await db.insert(prReviews).values({
      workspaceId: ws.id,
      prUrl: `${base}/4`,
      prNumber: 4,
      repoOwner: "acme",
      repoName: "app",
      repoUrl: repo.repoUrl,
      headSha: "abc",
      state: "ready",
    });

    const res = await inbox.getPrInbox({ workspaceId: ws.id, userId: me.id });
    expect(res.viewer).toEqual({ handles: ["kim"], source: "sign-in", suggestedHandle: null });
    expect(res.errors).toEqual([]);
    const by = Object.fromEntries(res.items.map((i) => [i.facts.number, i]));
    expect(by[2].agent).toMatchObject({ taskId: mine.id, startedByViewer: true, state: "running" });
    expect(by[2].status).toMatchObject({ action: "agent_working", owner: "agent", role: "author" });
    expect(by[3].agent).toBeNull();
    expect(by[4].agent).toBeNull();
    expect(by[4].optioReview).toMatchObject({ state: "ready" });
    expect(by[4].status.action).toBe("optio_review_ready");
    expect(by[1].status.action).toBe("review");
    // Sorted: the viewer's moves first.
    expect(res.items[0].status.owner).toBe("you");

    // Cached: a second read doesn't go to the platform; refresh within 10s doesn't either.
    await inbox.getPrInbox({ workspaceId: ws.id, userId: me.id });
    await inbox.getPrInbox({ workspaceId: ws.id, userId: me.id, refresh: true });
    expect(fetchFacts).toHaveBeenCalledTimes(1);
    inbox.invalidatePrInboxRepo("https://github.com/acme/app.git");
    await inbox.getPrInbox({ workspaceId: ws.id, userId: me.id });
    expect(fetchFacts).toHaveBeenCalledTimes(2);
  });

  it("reports a repository it can't read and keeps the rest", async () => {
    const ws = await insertWorkspace();
    await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/ok",
      fullName: "acme/ok",
    });
    await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/no",
      fullName: "acme/no",
    });
    fetchFacts.mockImplementation(async (ri: any) => {
      if (ri.repo === "no") throw new Error("GitHub API error 401: Bad credentials");
      return [facts("https://github.com/acme/ok/pull/1")];
    });
    const res = await inbox.getPrInbox({ workspaceId: ws.id, userId: null });
    expect(res.items).toHaveLength(1);
    expect(res.errors).toEqual([
      { repo: "acme/no", message: "Optio's token for this repository was rejected" },
    ]);
  });

  it("send to agent: a new task on the PR's branch, tracking the PR before it runs", async () => {
    const ws = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "jon" });
    const repo = await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/web",
      fullName: "acme/web",
    });
    const url = "https://github.com/acme/web/pull/9";
    fetchFacts.mockResolvedValue([facts(url, { repoFullName: "acme/web", headBranch: "fix-it" })]);
    const actor = { userId: me.id, workspaceId: ws.id, isAdmin: false };

    const res = await inbox.sendPrToAgent({
      prUrl: url,
      action: "fix_ci",
      actor,
      agentType: "claude-code",
    });
    expect(res.mode).toBe("created");
    const [task] = await db.select().from(tasks).where(eq(tasks.id, res.taskId));
    expect(task).toMatchObject({
      repoUrl: repo.repoUrl,
      repoBranch: "fix-it",
      prUrl: url,
      createdBy: me.id,
      state: "queued",
    });
    expect(task.title).toBe("Fix CI on #9: A change");
    expect(task.prompt).toContain("git checkout -B fix-it origin/fix-it");
    expect(task.prompt).toContain("Do not create another branch or open a new pull request");
    expect(task.prompt).toContain("(lint)");

    // Now the task owns the PR: asking again while it's queued is a 409.
    await expect(
      inbox.sendPrToAgent({ prUrl: url, action: "fix_ci", actor, agentType: "claude-code" }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("send to agent: marks a new task's PR draft before it queues when the repo is draft-gated", async () => {
    const ws = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "jon" });
    await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/draft",
      fullName: "acme/draft",
      draftGatedReview: true,
    });
    const url = "https://github.com/acme/draft/pull/9";
    fetchFacts.mockResolvedValue([
      facts(url, { repoFullName: "acme/draft", headBranch: "fix-it" }),
    ]);
    const actor = { userId: me.id, workspaceId: ws.id, isAdmin: false };

    const res = await inbox.sendPrToAgent({
      prUrl: url,
      action: "fix_ci",
      actor,
      agentType: "claude-code",
    });

    expect(res.mode).toBe("created");
    expect(mockSetPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 9, true);
  });

  it("send to agent: creates no task when marking the PR draft fails", async () => {
    const ws = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "jon" });
    const repo = await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/draft-fail",
      fullName: "acme/draft-fail",
      draftGatedReview: true,
    });
    const url = "https://github.com/acme/draft-fail/pull/9";
    fetchFacts.mockResolvedValue([
      facts(url, { repoFullName: "acme/draft-fail", headBranch: "fix-it" }),
    ]);
    mockSetPullRequestDraft.mockRejectedValueOnce(new Error("draft flip failed"));
    const actor = { userId: me.id, workspaceId: ws.id, isAdmin: false };

    await expect(
      inbox.sendPrToAgent({ prUrl: url, action: "fix_ci", actor, agentType: "claude-code" }),
    ).rejects.toThrow("draft flip failed");

    const rows = await db.select().from(tasks).where(eq(tasks.workspaceId, ws.id));
    expect(rows).toEqual([]);
    expect(repo.repoUrl).toBe("https://github.com/acme/draft-fail");
  });

  it("send to agent: restores the PR ready when submitting the new task fails after marking it draft", async () => {
    const ws = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "jon" });
    await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/draft-submit-fail",
      fullName: "acme/draft-submit-fail",
      draftGatedReview: true,
    });
    const url = "https://github.com/acme/draft-submit-fail/pull/9";
    fetchFacts.mockResolvedValue([
      facts(url, { repoFullName: "acme/draft-submit-fail", headBranch: "fix-it" }),
    ]);
    const actor = { userId: me.id, workspaceId: ws.id, isAdmin: false };
    const spy = vi
      .spyOn(taskService, "submitTask")
      .mockRejectedValueOnce(new Error("submit failed"));
    try {
      await expect(
        inbox.sendPrToAgent({ prUrl: url, action: "fix_ci", actor, agentType: "claude-code" }),
      ).rejects.toThrow("submit failed");
    } finally {
      spy.mockRestore();
    }

    expect(mockSetPullRequestDraft.mock.calls.map(([, , draft]) => draft)).toEqual([true, false]);
    const rows = await db.select().from(tasks).where(eq(tasks.workspaceId, ws.id));
    expect(rows).toEqual([]);
  });

  it("send to agent: leaves the PR draft when submit failed after the task was created", async () => {
    const ws = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "jon" });
    await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/draft-queued",
      fullName: "acme/draft-queued",
      draftGatedReview: true,
    });
    const url = "https://github.com/acme/draft-queued/pull/9";
    fetchFacts.mockResolvedValue([
      facts(url, { repoFullName: "acme/draft-queued", headBranch: "fix-it" }),
    ]);
    const actor = { userId: me.id, workspaceId: ws.id, isAdmin: false };
    let createdId: string | undefined;
    const spy = vi
      .spyOn(taskService, "submitTask")
      .mockImplementationOnce(async (input, _userId, beforeQueue) => {
        createdId = input.id;
        const created = await insertTask({
          id: input.id,
          workspaceId: ws.id,
          repoUrl: "https://github.com/acme/draft-queued",
          prUrl: url,
          state: "pending",
          createdBy: me.id,
        });
        if (beforeQueue) await beforeQueue(created);
        throw new Error("post-queue failure");
      });
    try {
      await expect(
        inbox.sendPrToAgent({ prUrl: url, action: "fix_ci", actor, agentType: "claude-code" }),
      ).rejects.toThrow("post-queue failure");
    } finally {
      spy.mockRestore();
    }

    expect(createdId).toEqual(expect.any(String));
    expect(mockSetPullRequestDraft.mock.calls.map(([, , draft]) => draft)).toEqual([true]);
    const rows = await db.select().from(tasks).where(eq(tasks.workspaceId, ws.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(createdId);
    expect(rows[0].state).toBe("pending");
  });

  it("send to agent: a real submit failure after marking draft removes the orphan task and restores the PR ready", async () => {
    const ws = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "jon" });
    await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/draft-real-fail",
      fullName: "acme/draft-real-fail",
      draftGatedReview: true,
    });
    const url = "https://github.com/acme/draft-real-fail/pull/9";
    fetchFacts.mockResolvedValue([
      facts(url, { repoFullName: "acme/draft-real-fail", headBranch: "fix-it" }),
    ]);
    const actor = { userId: me.id, workspaceId: ws.id, isAdmin: false };
    const { taskQueue } = await import("../workers/task-worker.js");
    const addSpy = vi.spyOn(taskQueue, "add").mockRejectedValueOnce(new Error("queue down"));
    try {
      await expect(
        inbox.sendPrToAgent({ prUrl: url, action: "fix_ci", actor, agentType: "claude-code" }),
      ).rejects.toThrow("queue down");
    } finally {
      addSpy.mockRestore();
    }

    expect(mockSetPullRequestDraft.mock.calls.map(([, , draft]) => draft)).toEqual([true, false]);
    expect(await db.select().from(tasks).where(eq(tasks.workspaceId, ws.id))).toEqual([]);
    expect(
      await db
        .select()
        .from(taskPrs)
        .where(eq(taskPrs.repoUrl, "https://github.com/acme/draft-real-fail")),
    ).toEqual([]);
  });

  it("send to agent: keeps the PR draft when the submit failed and another task tracks the PR only in task_prs", async () => {
    const ws = await insertWorkspace();
    const otherWs = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "jon" });
    await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/draft-secondary",
      fullName: "acme/draft-secondary",
      draftGatedReview: true,
    });
    const url = "https://github.com/acme/draft-secondary/pull/9";
    fetchFacts.mockResolvedValue([
      facts(url, { repoFullName: "acme/draft-secondary", headBranch: "fix-it" }),
    ]);
    const other = await insertTask({
      workspaceId: otherWs.id,
      repoUrl: "https://github.com/acme/draft-secondary",
      state: "running",
      createdBy: me.id,
    });
    await db.insert(taskPrs).values({
      taskId: other.id,
      repoUrl: "https://github.com/acme/draft-secondary",
      number: 9,
      url,
      source: "attached",
    });
    const actor = { userId: me.id, workspaceId: ws.id, isAdmin: false };
    const spy = vi
      .spyOn(taskService, "submitTask")
      .mockRejectedValueOnce(new Error("submit failed"));
    try {
      await expect(
        inbox.sendPrToAgent({ prUrl: url, action: "fix_ci", actor, agentType: "claude-code" }),
      ).rejects.toThrow("submit failed");
    } finally {
      spy.mockRestore();
    }

    expect(mockSetPullRequestDraft.mock.calls.map(([, , draft]) => draft)).toEqual([true]);
  });

  it("send to agent: keeps the PR draft when the submit failed and work on the PR is pending in another workspace", async () => {
    const ws = await insertWorkspace();
    const otherWs = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "jon" });
    await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/draft-xws",
      fullName: "acme/draft-xws",
      draftGatedReview: true,
    });
    const url = "https://github.com/acme/draft-xws/pull/9";
    fetchFacts.mockResolvedValue([
      facts(url, { repoFullName: "acme/draft-xws", headBranch: "fix-it" }),
    ]);
    await insertTask({
      workspaceId: otherWs.id,
      repoUrl: "https://github.com/acme/draft-xws",
      prUrl: url,
      state: "queued",
      createdBy: me.id,
    });
    const actor = { userId: me.id, workspaceId: ws.id, isAdmin: false };
    const spy = vi
      .spyOn(taskService, "submitTask")
      .mockRejectedValueOnce(new Error("submit failed"));
    try {
      await expect(
        inbox.sendPrToAgent({ prUrl: url, action: "fix_ci", actor, agentType: "claude-code" }),
      ).rejects.toThrow("submit failed");
    } finally {
      spy.mockRestore();
    }

    expect(mockSetPullRequestDraft.mock.calls.map(([, , draft]) => draft)).toEqual([true]);
    const rows = await db.select().from(tasks).where(eq(tasks.workspaceId, ws.id));
    expect(rows).toEqual([]);
  });

  it("send to agent: restores the PR ready when the submit failed and the created task already finished", async () => {
    const ws = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "jon" });
    await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/draft-done",
      fullName: "acme/draft-done",
      draftGatedReview: true,
    });
    const url = "https://github.com/acme/draft-done/pull/9";
    fetchFacts.mockResolvedValue([
      facts(url, { repoFullName: "acme/draft-done", headBranch: "fix-it" }),
    ]);
    const actor = { userId: me.id, workspaceId: ws.id, isAdmin: false };
    const spy = vi
      .spyOn(taskService, "submitTask")
      .mockImplementationOnce(async (input, _userId, beforeQueue) => {
        const created = await insertTask({
          id: input.id,
          workspaceId: ws.id,
          repoUrl: "https://github.com/acme/draft-done",
          prUrl: url,
          state: "pending",
          createdBy: me.id,
        });
        if (beforeQueue) await beforeQueue(created);
        await db.update(tasks).set({ state: "completed" }).where(eq(tasks.id, created.id));
        throw new Error("post-queue failure");
      });
    try {
      await expect(
        inbox.sendPrToAgent({ prUrl: url, action: "fix_ci", actor, agentType: "claude-code" }),
      ).rejects.toThrow("post-queue failure");
    } finally {
      spy.mockRestore();
    }

    expect(mockSetPullRequestDraft.mock.calls.map(([, , draft]) => draft)).toEqual([true, false]);
  });

  it("send to agent: resumes the owning task after marking its PR draft", async () => {
    const ws = await insertWorkspace();
    const me = await insertUser({ provider: "github", username: "jon" });
    const repo = await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/owned",
      fullName: "acme/owned",
      draftGatedReview: true,
    });
    const url = "https://github.com/acme/owned/pull/11";
    fetchFacts.mockResolvedValue([
      facts(url, { repoFullName: "acme/owned", headBranch: "fix-it", number: 11 }),
    ]);
    const task = await insertTask({
      workspaceId: ws.id,
      repoUrl: repo.repoUrl,
      state: "needs_attention",
      prUrl: url,
      sessionId: "session-1",
      createdBy: me.id,
      title: "Owning task",
    });
    const actor = { userId: me.id, workspaceId: ws.id, isAdmin: false };

    const res = await inbox.sendPrToAgent({
      prUrl: url,
      action: "fix_ci",
      actor,
      agentType: "claude-code",
    });

    expect(res).toEqual({ taskId: task.id, mode: "resumed" });
    expect(mockSetPullRequestDraft).toHaveBeenCalledWith(expect.anything(), 11, true);
    const [updated] = await db.select().from(tasks).where(eq(tasks.id, task.id));
    expect(updated.state).toBe("queued");
  });

  it("send to agent: refuses forks and PRs outside the workspace", async () => {
    const ws = await insertWorkspace();
    await insertRepo({
      workspaceId: ws.id,
      repoUrl: "https://github.com/acme/f",
      fullName: "acme/f",
    });
    fetchFacts.mockResolvedValue([facts("https://github.com/acme/f/pull/1", { isFork: true })]);
    const actor = { userId: null, workspaceId: ws.id, isAdmin: true };
    await expect(
      inbox.sendPrToAgent({ prUrl: "https://github.com/acme/f/pull/1", action: "fix_ci", actor }),
    ).rejects.toThrow(/fork/);
    await expect(
      inbox.sendPrToAgent({ prUrl: "https://github.com/other/f/pull/1", action: "fix_ci", actor }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

afterAll(async () => {
  const { taskQueue } = await import("../workers/task-worker.js");
  await taskQueue.close();
  const { getRedisClient } = await import("./event-bus.js");
  await getRedisClient().quit();
});

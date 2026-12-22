import { TaskState, parsePrUrl, parseRepoUrl, resolveRepoPlatform } from "@optio/shared";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { tasks } from "../db/schema.js";
import { logger } from "../logger.js";
import { getGitPlatformForRepo } from "./git-token-service.js";
import { getRepoByUrl } from "./repo-service.js";

export interface PrDraftTarget {
  repoUrl?: string | null;
  workspaceId?: string | null;
  prUrl?: string | null;
  prNumber?: number | null;
  taskId?: string | null;
  prReviewId?: string | null;
  settings?: { cautiousMode?: boolean | null } | null;
}

export interface PrDraftSyncOptions {
  attempt?: number;
}

interface ResolvedTarget {
  repoUrl: string;
  workspaceId: string | null;
  prUrl: string | null;
  prNumber: number;
  taskId: string | null;
  prReviewId: string | null;
}

function logContext(target: PrDraftTarget, prNumber: number | null) {
  return {
    repoUrl: target.repoUrl ?? null,
    prUrl: target.prUrl ?? null,
    prNumber,
    taskId: target.taskId ?? null,
    prReviewId: target.prReviewId ?? null,
  };
}

function skip(target: PrDraftTarget, reason: string, prNumber: number | null): void {
  logger.info(
    { reasonCode: "draft_gate.skip", reason, ...logContext(target, prNumber) },
    "Skipping PR draft state toggle",
  );
}

async function syncPrDraft(
  target: PrDraftTarget,
  draft: boolean,
  options: PrDraftSyncOptions = {},
): Promise<void> {
  const parsedPr = target.prUrl ? parsePrUrl(target.prUrl) : null;
  const prNumber = parsedPr?.prNumber ?? target.prNumber ?? null;
  const repoUrl = target.repoUrl ?? null;
  if (!repoUrl || prNumber === null) {
    skip(target, "no_pr", prNumber);
    return;
  }

  const repo = await getRepoByUrl(repoUrl, target.workspaceId ?? null);
  if (!repo || repo.draftGatedReview !== true) {
    skip(target, "flag_off", prNumber);
    return;
  }
  if (draft === false && (repo.cautiousMode === true || target.settings?.cautiousMode === true)) {
    skip(target, "cautious_mode", prNumber);
    return;
  }
  if (draft === false && (await hasPendingWorkOnPr(target, target.taskId ?? null))) {
    skip(target, "pr_work_pending", prNumber);
    return;
  }
  if (resolveRepoPlatform(repoUrl, repo.gitPlatform) !== "github") {
    skip(target, "non_github", prNumber);
    return;
  }
  const parsedRepo = parseRepoUrl(repoUrl, "github");
  if (
    parsedPr &&
    (!parsedRepo ||
      parsedPr.host.toLowerCase() !== parsedRepo.host.toLowerCase() ||
      parsedPr.owner.toLowerCase() !== parsedRepo.owner.toLowerCase() ||
      parsedPr.repo.toLowerCase() !== parsedRepo.repo.toLowerCase())
  ) {
    skip(target, "repo_mismatch", prNumber);
    return;
  }

  const resolved: ResolvedTarget = {
    repoUrl,
    workspaceId: target.workspaceId ?? null,
    prUrl: target.prUrl ?? null,
    prNumber,
    taskId: target.taskId ?? null,
    prReviewId: target.prReviewId ?? null,
  };
  const attempt = options.attempt ?? 1;
  try {
    const { platform, ri } = await getGitPlatformForRepo(repoUrl, {
      server: true,
      workspaceId: resolved.workspaceId,
      repoUrl,
      platformHint: "github",
    });
    const identifier = parsedPr ?? parseRepoUrl(repoUrl, "github") ?? ri;
    await platform.setPullRequestDraft(identifier, prNumber, draft);
  } catch (err) {
    logger.error(
      {
        reasonCode: "draft_gate.flip_error",
        ...logContext(resolved, prNumber),
        draft,
        attempt,
        error: err instanceof Error ? err.message : String(err),
      },
      draft ? "Failed to mark PR as draft" : "Failed to mark PR ready for review",
    );
    throw err;
  }
}

export async function markPrDraftBeforeWork(
  target: PrDraftTarget,
  options: PrDraftSyncOptions = {},
): Promise<void> {
  await syncPrDraft(target, true, options);
}

export async function markPrReadyAfterWork(
  target: PrDraftTarget,
  options: PrDraftSyncOptions = {},
): Promise<void> {
  await syncPrDraft(target, false, options);
}

const WORK_PENDING_STATES = new Set<string>([
  TaskState.PENDING,
  TaskState.WAITING_ON_DEPS,
  TaskState.QUEUED,
  TaskState.PROVISIONING,
  TaskState.RUNNING,
  TaskState.NEEDS_ATTENTION,
]);

async function hasPendingWorkOnPr(
  target: PrDraftTarget,
  excludeTaskId: string | null,
): Promise<boolean> {
  if (!target.prUrl) return false;
  const [row] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        or(
          eq(tasks.prUrl, target.prUrl),
          sql`EXISTS (SELECT 1 FROM task_prs tp WHERE tp.task_id = ${tasks.id} AND tp.url = ${target.prUrl})`,
        ),
        inArray(tasks.state, [...WORK_PENDING_STATES] as (
          "pending" | "waiting_on_deps" | "queued" | "provisioning" | "running" | "needs_attention"
        )[]),
        ...(excludeTaskId ? [ne(tasks.id, excludeTaskId)] : []),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function restorePrReadyIfWorkNotPending(
  target: PrDraftTarget,
  taskId?: string | null,
  opts: { expectedVersion?: Date } = {},
): Promise<void> {
  const id = taskId ?? target.taskId;
  try {
    if (!id) {
      if (await hasPendingWorkOnPr(target, null)) {
        skip(target, "pr_work_pending", target.prNumber ?? null);
        return;
      }
      await markPrReadyAfterWorkWithRetry(target);
      return;
    }
    const [row] = await db
      .select({ state: tasks.state, updatedAt: tasks.updatedAt })
      .from(tasks)
      .where(eq(tasks.id, id))
      .limit(1);
    if (row && WORK_PENDING_STATES.has(row.state)) return;
    if (row && opts.expectedVersion && row.updatedAt.getTime() !== opts.expectedVersion.getTime()) {
      skip(target, "task_changed", target.prNumber ?? null);
      return;
    }
    if (await hasPendingWorkOnPr(target, id)) {
      skip(target, "pr_work_pending", target.prNumber ?? null);
      return;
    }
    await markPrReadyAfterWorkWithRetry(target);
  } catch (err) {
    logger.error(
      {
        reasonCode: "draft_gate.restore_error",
        ...logContext(target, target.prNumber ?? null),
        taskId: id,
        error: err instanceof Error ? err.message : String(err),
      },
      "Failed to restore PR ready state after a failed work transition",
    );
  }
}

export async function markPrReadyAfterWorkWithRetry(
  target: PrDraftTarget,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<boolean> {
  const attempts = opts.attempts ?? 3;
  const delayMs = opts.delayMs ?? 1000;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await markPrReadyAfterWork(target, { attempt });
      return true;
    } catch (err) {
      if (attempt >= attempts) {
        const parsedPr = target.prUrl ? parsePrUrl(target.prUrl) : null;
        const prNumber = parsedPr?.prNumber ?? target.prNumber ?? null;
        logger.error(
          {
            reasonCode: "draft_gate.flip_error",
            ...logContext(target, prNumber),
            draft: false,
            attempt,
            exhausted: true,
            error: err instanceof Error ? err.message : String(err),
          },
          "Giving up marking PR ready for review after retries",
        );
        return false;
      }
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return false;
}

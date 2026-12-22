# Pull requests

The **Pull requests** page (`/reviews`) lists every open pull request (GitLab:
merge request) in the workspace's repositories, and for each one answers a
single question: _whose move is it, and what is it?_

The page has three layers, top to bottom:

1. **Lenses**: which PRs, by your relation to them. **Needs me** (your moves,
   plus every PR of yours, including those waiting for review or CI, listed
   under Waiting; its count is your moves only), **Review
   requested** (you're asked, or nobody has picked up an outside
   contribution), **My PRs** (you opened it, or an Optio agent you started
   did), **Reviewed by me**, and **All on my repos**.
2. **Headline numbers**, counted within the lens: **Ready to merge**
   (approved, green, mergeable, not a draft), **CI failing**, **Needs rebase**
   (conflicts, or behind a base that branch rules require it to be on), **Open
   comments** (unresolved threads, or a reply you owe), **Needs review** and
   **Agents working**. Click one to narrow the list to it (`?bucket=`; click
   again to clear). A narrowed list offers **bulk actions** for the PRs they
   apply to, each confirmed with the list of PRs first: merge all, re-run
   failed checks, fix with agents, update branches, resolve conflicts with
   agents, draft reviews with Optio, address comments with agents.
3. **The list**, grouped by whose move it is:

| Section          | Means                                                                            |
| ---------------- | -------------------------------------------------------------------------------- |
| **Your move**    | Something only you can do: fix CI, address a review, reply, review, merge, …     |
| **Agents on it** | An Optio task is working on the PR right now                                     |
| **Waiting**      | Reviewers, CI or the author have the move, or it's a draft still being worked on |

Each row shows its next action, why, and labelled chips for CI (passing /
failing / running / none), reviews (approved / changes requested), merge state
(conflicts / behind / blocked) and open threads. A row's age turns amber when
it has waited too long: a day when it's your move, two when it's someone
else's. A PR you have no part in is labelled by its plain state (CI failing,
Changes requested, Approved, …).

GitHub issues stay in the **Inbox** (`/issues`).

## Inspect individual CI checks

Select the **CI** chip to see the current commit and each check's status.
Failures appear first, followed by work in progress. A linked check opens
the job on GitHub or GitLab in a new tab. The same control appears on task
and review details and next to open PRs in Local and pod sessions. The PR
number still opens the pull request.

While open, the panel polls every 30 seconds after successful reads. Use **Refresh checks** for
an immediate update. Press Escape or click outside to close it. A fresh read
can show a newer commit than the cached row. The panel is informational and
has no effect on merge or retry decisions.

`GET /api/pull-requests/checks?prUrl=…` normally reads repositories registered
in the active workspace. With sign-in off, this lookup is limited to repositories
in the default workspace or with no workspace, even if the inbox shows more.

On a deployment with **sign-in disabled**, a Local or pod session can also
show checks for a private GitHub.com PR whose repository isn't in **Repos**.
The session supplies its ID alongside the PR URL. Optio verifies the link
belongs to that session, confirms its current head with GitHub, and reads
the individual jobs and external statuses using the same access as the badge.
This works for a bare `#123` that GitHub identified as a PR and for a merged
PR tracked in a pod session.

In a coding task’s **Overview**, Optio can also show checks for the primary
PR it detected through a branch or tool call. The task and the PR record
must identify the same repository and PR. For a Local task, the checkout
on the paired machine must still report that repository as its remote.
This also works for a pod task created by API with an unregistered repository.
If detailed reads fail, Optio can show the badge’s results for that same commit. They may summarize entire workflows
or omit external checks. **View checks on GitHub** opens the full list.

For full details across the workspace, add the repository under **Repos**
and give the installation or token read access to pull requests, checks
and commit statuses. If the server lacks the checks endpoint, make
sure the web app and API are running the same release.

Task and review pages say **CI checks** when the watcher lacks a verdict.
External status checks can exist even when the watcher saw no native runs.

GitHub reports check runs and external commit statuses. If the token can read
Actions but lacks Checks access, Optio reads up to 100 workflows for the head
commit and up to 100 jobs each for the first five workflows. A **Workflow**
row shows the overall result when a job list is unavailable, empty or
incomplete. The panel warns that other checks may be missing because Actions
cannot report every third-party check.

GitLab reports pipeline jobs and downstream triggers, including manual jobs
and allowed failures. A warning also appears if a source failed or the
five-page limit on check runs, statuses or GitLab jobs may have omitted
checks. CodeCommit has no native checks.

## Fine-grained GitHub tokens for PR monitoring

Include the repository in the token's access list. To monitor private PRs, grant
**Pull requests** read access for the PR and its reviews, and **Actions** read
access for [workflow runs](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository)
when GitHub refuses the check-runs request. To see external
[commit statuses](https://docs.github.com/en/rest/commits/statuses#list-commit-statuses-for-a-reference)
in the checks panel, also grant **Commit statuses** read access. These are the
permissions for monitoring. Agents that push changes and open PRs also need
**Contents** and **Pull requests** write access.

When a PR status read defers a task that's monitoring an open PR, look in the
task log for **Could not refresh PR status**. Each warning shows when the
reconciler can retry. A GitHub 403 can mean the token lacks a repository
permission or that the API rate limit was reached. After correcting access,
allow time for the next poll after the indicated deadline.

## Who "you" are

Optio matches PRs to you by your handle on the platform: the GitHub / GitLab
username you signed in with, or the one you link on the page ("Who are you on
GitHub?", `PUT /api/pr-inbox/handles`, stored on `users.git_handles`). People
who sign in with Google, OIDC or LDAP link theirs once. Until a handle is set
only **All on my repos** is available. When the deployment's GitHub token belongs to a
person (a PAT, not an App), the page offers that account as a one-click guess.

## The next action

`derivePrStatus` (`packages/shared/src/pr-inbox/status.ts`) turns the platform's
facts into one action. The first rule that applies wins.

**When you opened it** (or an Optio agent you started did):

1. **Fix CI**: a check failed (named in the row).
2. **Draft**: it's a draft. Listed under Waiting: nobody is waiting on it yet.
3. **Resolve conflicts**: it can't merge until conflicts are resolved.
4. **Address changes**: a reviewer requested changes and nothing was pushed since.
5. **Reply**: an unresolved review thread where someone else spoke last, or a
   conversation comment after your last word. Bots (`[bot]`, dependabot,
   renovate, codecov, …) never need a reply.
6. **Update branch**: branch rules require it to be up to date with its base.
7. **CI running**: checks are still going (someone else's move).
8. **Merge**: approved, green and mergeable. Approved but blocked by branch
   rules, or with mergeability not computed yet, waits instead.
9. **Awaiting review**: reviewers are requested, or you pushed after changes
   were requested. **Request review** when nobody is asked yet.

**When you're a reviewer**:

- **Review**: you're asked and haven't reviewed yet (**Optio review ready**
  when Optio's own review has a draft waiting). While its CI is red it's the
  **Author's move** instead: most teams don't review a red PR.
- **Re-review**: you're asked again, or new commits landed since you requested
  changes and CI is green. While that CI runs it's **CI running**; if it
  failed, the **Author's move**.
- **Reply**: someone answered your thread.
- **Author's move**: you requested changes and nothing new has happened.
- **Merge**: a contributor's fork PR you approved, once it's green (its author
  can't merge it).

**Assigned or mentioned**: **Reply** to a fresh mention, else Watching.

**Nobody's yet**: an outside contribution (a fork PR, not a draft) with no
reviewer and no review four hours after it was opened is **Needs a reviewer**
for everyone in the workspace, so it doesn't get lost.

An **Optio task** on the PR overrides all of this: queued, starting or running
is **Agent working**; stopped and waiting on a person is **Agent needs you**,
for the person who started it only.

## Buttons

- **Fix with agent / Address with agent / Resolve with agent / Update with
  agent** (`POST /api/pr-inbox/agent`): the Optio task that owns the PR resumes
  (when it's waiting on you) or starts a fresh session on its branch (when it's
  idle with its PR open). A PR no task owns gets a new Repo Task that checks out
  the PR's own branch, pushes there and never opens another PR. The PR is
  attached to the task before it queues, so the task follows that PR's
  lifecycle (auto-resume, complete on merge). Not offered for a fork's PR:
  Optio can't push to it.
- **Review** opens the PR's diff on GitHub / GitLab; **Draft with Optio**
  beside it starts an Optio review, and **Optio's draft** opens one.
- **Merge** asks first (target branch, CI, approvers), uses the repository's
  preferred merge method (squash when allowed), and passes the head commit the
  page saw: GitHub refuses the merge if someone pushed since.

Every row also has a **⋯** menu with everything its state allows, whoever's
move it is: open the diff or the Optio task, merge (when ready), **Update
branch** (GitHub "Update branch" / GitLab rebase), **Re-run failed checks**
(GitHub Actions' failed jobs / the GitLab pipeline), the agent actions,
**Approve** (not your own PR, nor one you already approved), Optio's review,
and copy link. Update, re-run and approve go through `POST
/api/pr-inbox/actions` with your own git token where you have one, like
merging.

## Draft-gated review

`draftGatedReview` is a per-repository switch (default `false`) that splits
implementation and review across two Optio deployments. The implementation
instance (A) owns tasks; the review instance (R) owns PR reviews. Each has its
own database; GitHub is their only shared interface, and the PR's draft state is
the only signal A sends to R. With the switch off, draft toggling is inactive
on both instances; the round limits and the single-active-run guard below still
apply.

### Implementation instance (A)

- The agent opens the first PR only when implementation is complete, as a draft
  (`DRAFT_UNTIL_READY`).
- A sets `draft=false` when a task enters `pr_opened` after a run that ended
  without error, and on `existing_pr_detected` without an agent run. The ready
  flip is skipped while any other task tracks the PR in a pending state
  (`pending`, `waiting_on_deps`, `queued`, `provisioning`, `running`,
  `needs_attention`) through `tasks.pr_url` or `task_prs`, across workspaces;
  the PR then stays a draft.
- Before a task leaves `pr_opened` (changes requested, failed CI, merge
  conflict) or resumes with an open PR in any other way (`controlTask`,
  `sendPrToAgent`, message resume, Slack and bulk retry, `forceRedoTask`), A sets
  `draft=true`. The flip happens before the state transition.
- `sendPrToAgent` removes the task row it created when submission fails before
  or during queueing (task events and PR links included). If the failed submit
  had already flipped the PR to draft and no pending work tracks the PR, the
  ready flip restores it; pending work keeps the PR a draft.
- Work (commits and pushes) occurs only while no PR exists or the PR is a draft.
  R never writes the draft state.
- A failed draft flip prevents the transition: reconciler paths retry on the
  next reconcile, API paths return the error to the caller. A failed ready flip
  leaves the task in `pr_opened`, retries a bounded number of times and leaves
  the PR a draft for a person to mark ready. A process crash between the
  transition and the ready flip has the same outcome: the PR stays a draft.
- While `cautiousMode` is active (repository setting or task override), A never
  sets `draft=false`.

### Review instance (R)

- R starts a review only for a PR with `draft=false`, and never while a run is
  active (`queued`, `reviewing`). `waiting_ci` is not an active run: a launch
  through `launchPrReview` continues the same review and records `user_relaunch`
  for a person or `auto_promote_waiting_ci` for an automatic launch; the
  reconciler's promote path records `launch_initial`. None of these consumes
  automatic re-review budget. The re-review enqueue path (`enqueueReviewRun`
  with kind `rereview`, `reReview`) refuses `waiting_ci` with
  `review_in_progress`. Per PR at most one active review run and one active
  `pr_reviews` row exist.
- The check sits at the launch chokepoints (`launchPrReview`, `enqueueReviewRun`,
  `reReview` and the reconciler requeue/relaunch paths), covering every start
  path: sweep launches, reconciler decisions, requeue and relaunch, the manual
  review route, review chat, the MCP controller and the `pr_review` trigger. A
  launch blocked by the gate answers HTTP 409 with `{ error, reasonCode }`,
  reason code `draft_gate`, `auto_rereview_limit` or `review_in_progress`. A
  repository that is not configured fails closed with `draft_gate` 409 even
  when the switch is off, because the draft state cannot be verified without
  repository configuration; the message names the repository
  (`Repository <owner>/<repo> is not configured in Optio. Add it first.`). The
  MCP controller checks repository membership first: review creation for an
  unconfigured repository answers its own 404 (`Repository not found in this
workspace`). Gate blocks from other controller review tools are returned as
  tool results with `{ error, reasonCode, status: 409 }`, not as HTTP errors,
  and controller chat on an unfinished review returns its own wait error (409).
- Review chat on a review that has not finished keeps its existing 400; when
  the gate is active and the PR is a draft, the 409 `draft_gate` takes
  precedence.
- A scheduled `pr_review` trigger fires as an automatic re-review: it consumes
  `maxAutoRereviews` on a review no person has taken over, while a manual or
  engaged review launches without consuming the limit. When the gate rejects a
  trigger firing (`draft_gate`, `auto_rereview_limit`, `review_in_progress`),
  the dispatcher logs `Trigger target review_gate:<reason>, skipping` with the
  trigger id and returns no run, so the scheduler does not fail the firing. A
  transient gate read failure is rethrown instead of skipped, so durable
  trigger delivery retries the firing. Automatic paths without an HTTP caller
  (reconciler, sweep, trigger) log the skip with its reason code. A manual re-review, submit, relaunch, or an
  applied cancel resets the counter; the cancel event is written when the
  reconciler applies the cancel, so the reset is eventual, not immediate.
- Unknown or unreadable PR state fails closed while the gate is active: no
  review starts. With the switch off, no PR state is read for the gate.
- The submit gate re-reads `pr.draft` before an automatic verdict is posted
  (`on_pr_post`). If the PR became a draft during the review, the verdict is not
  posted and stays in R. A running review is not cancelled or paused by a draft
  flip.

### Round limits

| Round                       | Instance | Setting                                                                                    | Default                                                                        |
| --------------------------- | -------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| Automatic fixes per task    | A        | `maxAutoResumes` (repository setting plus task override, never above the repository value) | Optio default 10; the OptioDev stack sets 3 in both `repo-defaults.yaml` files |
| Automatic re-reviews per PR | R        | `maxAutoRereviews` (repository setting, integer 1–100, nullable)                           | 3; the OptioDev stack sets 3                                                   |

- `maxAutoResumes` counts every automatic resume of a task: failed CI, merge
  conflict and review changes requested. On reaching the limit, A moves the task
  to `needs_attention` for a person.
- `maxAutoRereviews` counts per PR since the last manual action (a manual
  re-review, submit, relaunch or an applied cancel resets the counter, the
  latter eventual — the `user_cancel` event lands when the reconciler applies
  the cancel), and infrastructure relaunches (`auto_relaunch*`) count. On
  reaching the limit, R starts no further review and the review stays `stale`
  or `ready` for a person. A launch blocked by the draft gate writes no event
  and does not consume the limit.

### Prerequisites per repository

Required for a repository with `draftGatedReview: true`:

- GitHub repositories only. On GitLab and CodeCommit the switch has no effect
  and `DRAFT_UNTIL_READY` is not rendered.
- R: `externalReviewMode: on_pr_post` is mandatory. With `on_pr_hold` the verdict
  stays in R's database, A never sees `CHANGES_REQUESTED` on GitHub and never
  starts follow-up work. `skipOptioAuthored` remains unchanged.
- A: `reviewEnabled: false` and no auto-merge for those PRs; otherwise A reviews
  or merges its own gated PRs.
- CI must run on draft PRs, since neither instance otherwise observes the
  current state.
- `cautiousMode` takes precedence when both are set at repository or task
  level: the PR stays a draft and no `draft=false` occurs. The repository
  settings page warns when both are set on the repository; a task-level
  cautious override is not visible there.
- The switch is set for the same repository on both instances. One-sided
  activation is invalid: A without R toggles without gating, R without A skips
  drafts that never become `draft=false`.
- Marking a PR ready for review asks GitHub for code-owner reviews again, so
  each ready flip notifies code owners and human reviewers.
- The schema migration (`draft_gated_review` boolean not null default `false`,
  `max_auto_rereviews` nullable integer) runs at API boot on one pinned
  connection that holds a session-scoped migration advisory lock and sets a
  10-second `lock_timeout` for its whole run — bounding advisory-lock
  acquisition, the run view drop and the lock waits of every migration
  statement; statement runtimes themselves are not bounded. Each pending
  migration runs in its own transaction on that connection, with the run
  views dropped before and recreated after it (once the runs table has its
  kind column) and the migration's hash inserted in the same transaction.
  While another session holds a conflicting lock (migration advisory lock,
  run view or `repos`), boot waits on it; when a wait exceeds the timeout,
  the wait fails, the running migration's transaction rolls back if it had
  begun, and the process exits. The next start resumes after the last
  committed migration. Existing rows get `false` / null without a backfill.
- The repository settings page states the two-instance roles and that Cautious
  Mode takes precedence: while it is on, A never marks a PR ready and the PR
  stays a draft.

### Accepted residual risks

- Manual draft changes by people and agent outliers running `gh pr ready` are
  not intercepted; the prompt instruction is a convention, not an enforced
  mechanism.
- TOCTOU: R can start from a slightly stale snapshot value (`draft=false`) while
  A flips to draft. The window between snapshot and launch is small, and the
  submit gate blocks the post.
- A running review (`reviewing`) is not cancelled or paused on a draft flip; the
  submit gate only prevents the post.
- PR replacement by the agent (old PR closed, a new one opened) is not covered.
- A failed-work restore with a version mismatch (the task changed since the
  snapshot) or with work still pending skips the ready flip: the PR stays a
  draft until a person marks it ready. Fail-closed by design, but with no
  automatic follow-up.
- A run that ends with a non-zero exit does not flip the PR ready; it stays a
  draft for a person.
- A task restored from `needs_attention` keeps the PR a draft until it reaches
  `pr_opened` after a clean run.
- Orphan-task cleanup on a failed `submitTask` runs in one transaction under a
  row lock and only deletes a task still in `pending` or `queued`, including
  its events, comments and PR links. A task that already advanced is left
  untouched. If cleanup fails, the failure is logged and the original submit
  error is returned; the row can remain and the PR stays a draft because the
  task counts as pending work.
- Pending-work detection for the ready flip reads the instance's own database;
  a pending task tracking the PR only on the other instance's database is not
  seen.
- Pending-work detection covers all workspaces for a PR URL. A task in another
  workspace that tracks the same PR keeps it a draft; task creation and PR
  attachment do not verify that the repository belongs to the caller's
  workspace, so another workspace can hold a PR draft by creating such a task.
- A review launch for a repository not configured in R fails closed with
  `draft_gate` even when `draftGatedReview` is off; repositories must be
  registered in both instances.
- There is no liveness or acknowledgement mechanism between the instances. On a
  reached limit or a failed instance, the existing states (`needs_attention` on
  A, `stale` or `ready` on R) show the standstill.
- Local runs are not covered; the stack uses none.
- GitLab and CodeCommit have no draft support for this flow; their platform
  implementations are no-ops and the switch has no effect there.
- Any session holding a conflicting lock — a second replica's migration run,
  a long query or maintenance on `repos` or the run views — makes boot exit
  after the 10-second lock timeout and retry on its next start; it
  crash-loops until the lock is released. Earlier releases waited on such a
  lock without a bound. The chart deploys the API with `Recreate` and one
  replica.
- A failure or crash rolls back only the migration that was running;
  migrations committed earlier in the same boot stay applied and hashed, and
  the next start resumes after the last committed one. A migration file that
  adds an enum value and uses it in the same file still fails: PostgreSQL
  rejects using a value the transaction that adds it has not committed;
  splitting it across two migration files works because each commits
  separately.

## Where the data comes from

`GET /api/pr-inbox` (`apps/api/src/services/pr-inbox-service.ts`) reads each
repository with the deployment's token:

- **GitHub**: one GraphQL query per 25 open PRs (checks rollup, merge state,
  latest reviews, review threads, recent comments; `github-pr-facts.ts`).
  GitHub Enterprise uses `https://<host>/api/graphql`.
- **GitLab**: the open MR list, then per MR its detail (`head_pipeline`,
  `detailed_merge_status`), reviewers, discussions and newest commit
  (`gitlab-pr-facts.ts`), at most 40 MRs per project.
- **CodeCommit**: the plain list; no checks, reviews or threads.

Each repository's answer is cached for 60 seconds per API instance. Any GitHub
or GitLab webhook delivery for the repository drops it, and **Refresh** re-reads
anything older than 10 seconds. A repository that can't be read is named on
the page with the reason; the rest still show.

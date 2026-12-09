/**
 * Webhook wakes run through hidden Paperclip operation issues, one issue per wake.
 *
 * `ctx.agents.invoke` takes no task key, so every wake of one agent lands in the same scope and a
 * second wake merges into the run already queued or running for the first: under load the earlier
 * prompt is lost without an error. A wake tied to its own issue gets its own task key, so wakes for
 * different pull requests queue and run in parallel up to the agent's `maxConcurrentRuns`.
 *
 * The issues use an `:operation` origin, which keeps them out of Paperclip's default issue lists.
 * The agent sets its issue to done when the work is finished. A scheduled sweep closes issues whose
 * last run succeeded but were left open, wakes again issues whose run was lost, failed or timed out,
 * with backoff, and blocks an issue after {@link GITHUB_WAKE_MAX_ATTEMPTS} wakes so a person or a
 * monitoring agent sees it. Only failed or lost runs are retried, so no finished work is paid twice.
 */
import type { PluginContext } from '@paperclipai/plugin-sdk';
import type { GitHubEventRoute, GitHubEventSubject } from './github-webhooks.ts';
import { GITHUB_SYNC_PLUGIN_ID } from './plugin-id.ts';

export const GITHUB_WAKE_ISSUE_ORIGIN_KIND = `plugin:${GITHUB_SYNC_PLUGIN_ID}:operation:wake`;
export const GITHUB_WAKE_RECONCILE_JOB_KEY = 'wakes.reconcile';
export const GITHUB_WAKE_RECONCILE_SCHEDULE = '*/5 * * * *';
/** Wakes per issue, the first one included, before the sweep blocks the issue. */
export const GITHUB_WAKE_MAX_ATTEMPTS = 3;
/** Time after a wake before the sweep looks at the issue again; doubles with every attempt. */
export const GITHUB_WAKE_RECHECK_AFTER_MS = 10 * 60 * 1000;

const OPEN_WAKE_STATUSES = ['todo', 'in_progress', 'blocked'] as const;
const ACTIVE_RUN_STATUSES = new Set(['queued', 'scheduled_retry', 'running']);
const LIST_LIMIT = 1000;

type WakeIssueContext = Pick<PluginContext, 'issues' | 'state' | 'logger'>;
type WakeIssue = Awaited<ReturnType<PluginContext['issues']['list']>>[number];
type WakeIssueRun = Awaited<ReturnType<PluginContext['issues']['summaries']['getOrchestration']>>['runs'][number];

interface GitHubWakeState {
  attempts: number;
  lastWakeAt: string;
  /** Set when the sweep blocked the issue, so a person reopening it starts a fresh round. */
  blocked?: boolean;
  /**
   * When a person reopened the issue the sweep had blocked. Runs that succeeded before it do not
   * count as finished work; without it, every run of the issue counts.
   */
  roundStartedAt?: string;
}

function wakeStateKey(issueId: string) {
  return { scopeKind: 'issue' as const, scopeId: issueId, stateKey: 'github-wake' };
}

async function readWakeState(ctx: WakeIssueContext, issueId: string): Promise<GitHubWakeState | undefined> {
  const saved = await ctx.state.get(wakeStateKey(issueId));
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
    return undefined;
  }
  const record = saved as Record<string, unknown>;
  return typeof record.attempts === 'number' && typeof record.lastWakeAt === 'string'
    ? {
        attempts: record.attempts,
        lastWakeAt: record.lastWakeAt,
        ...(record.blocked === true ? { blocked: true } : {}),
        ...(typeof record.roundStartedAt === 'string' ? { roundStartedAt: record.roundStartedAt } : {})
      }
    : undefined;
}

async function writeWakeState(ctx: WakeIssueContext, issueId: string, state: GitHubWakeState): Promise<void> {
  await ctx.state.set(wakeStateKey(issueId), { ...state });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wake issues use an operation origin, which the host lists only when a filter such as
 * `originKind` asks for it. Paperclip 2026.1117 applies `offset` twice (in SQL and again in
 * memory), so one large page is read instead of paging, and a full page is logged.
 */
async function listWakeIssues(
  ctx: WakeIssueContext,
  filter: { companyId: string; status: WakeIssue['status']; originId?: string }
): Promise<WakeIssue[]> {
  const issues = await ctx.issues.list({
    ...filter,
    originKind: GITHUB_WAKE_ISSUE_ORIGIN_KIND,
    includePluginOperations: true,
    limit: LIST_LIMIT
  });
  if (issues.length >= LIST_LIMIT) {
    ctx.logger.warn('More GitHub wake issues have this status than one sweep reads; the rest are not reconciled.', {
      companyId: filter.companyId,
      status: filter.status,
      limit: LIST_LIMIT
    });
  }
  return issues;
}

function toTime(value: Date | string | null | undefined): number {
  if (!value) {
    return 0;
  }
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? time : 0;
}

/** Runs created this long before a recorded wake still belong to it: the wake is recorded after the call. */
const RUN_CLOCK_SLACK_MS = 60 * 1000;

function runTime(run: WakeIssueRun): number {
  return toTime(run.finishedAt ?? run.startedAt ?? run.createdAt);
}

async function readIssueRuns(
  ctx: WakeIssueContext,
  issueId: string,
  companyId: string,
  since = 0
): Promise<{ active: boolean; last?: WakeIssueRun; succeededSince: boolean }> {
  const { runs } = await ctx.issues.summaries.getOrchestration({ issueId, companyId });
  const own = runs.filter((run) => run.issueId === issueId);
  const recent = own.filter((run) => toTime(run.createdAt) >= since - RUN_CLOCK_SLACK_MS);
  const last = [...recent].sort((left, right) => runTime(right) - runTime(left))[0];
  return {
    active: own.some((run) => ACTIVE_RUN_STATUSES.has(run.status)),
    succeededSince: recent.some((run) => run.status === 'succeeded'),
    ...(last ? { last } : {})
  };
}

/** Groups every wake of one route for one pull request or issue. */
export function getGitHubWakeIssueOriginId(route: GitHubEventRoute, subject: GitHubEventSubject): string {
  return `${route.id}|${subject.repository}#${subject.number}`;
}

/** Built from trusted fields only: the title is shown without the untrusted-data warning. */
export function renderGitHubWakeIssueTitle(route: GitHubEventRoute, subject: GitHubEventSubject): string {
  const head = subject.event === 'ci_completed' && subject.headSha ? ` @ ${subject.headSha.slice(0, 7)}` : '';
  return `GitHub ${route.id}: ${subject.repository}#${subject.number}${head}`;
}

const WAKE_ISSUE_DESCRIPTION_FOOTER = [
  '',
  '---',
  'This Paperclip issue tracks one GitHub wake. Set it to done when the work is finished or there is nothing to do.',
  'If you already finished this work, for example for the same head commit, set the issue to done without repeating it.'
].join('\n');

export function renderGitHubWakeIssueDescription(prompt: string): string {
  return `${prompt}\n${WAKE_ISSUE_DESCRIPTION_FOOTER}`;
}

/** Comment events folded into one queued wake, the first one included, before a new wake is started. */
export const GITHUB_WAKE_MAX_FOLDED_EVENTS = 20;
const FOLDED_EVENT_SEPARATOR = '\n\n===\nAnother GitHub event for this item arrived before your run started. Handle it in this same run, together with the ones above:\n\n';
/** Runs that have not started yet: a wake whose only runs are these has not read its issue. */
const WAITING_RUN_STATUSES = new Set(['queued', 'scheduled_retry']);

function countFoldedEvents(description: string): number {
  return description.split(FOLDED_EVENT_SEPARATOR).length;
}

async function isWaitingToRun(ctx: WakeIssueContext, issueId: string, companyId: string): Promise<boolean> {
  const { runs } = await ctx.issues.summaries.getOrchestration({ issueId, companyId });
  const own = runs.filter((run) => run.issueId === issueId);
  return own.length > 0 && own.every((run) => WAITING_RUN_STATUSES.has(run.status));
}

/**
 * Adds a comment event's prompt to a wake of the same route and item that is still waiting for its
 * run, so a burst of comments (for example a reply to every inline thread of a review) costs one
 * run instead of one each. Returns the wake's issue id, or undefined when no wake is waiting. The
 * run is checked again after the write: if it started in between, the agent may have read the
 * description before the new prompt, so a wake of its own is started instead.
 */
async function foldIntoWaitingWake(
  ctx: WakeIssueContext,
  companyId: string,
  originId: string,
  prompt: string
): Promise<string | undefined> {
  const waiting = await listWakeIssues(ctx, { companyId, status: 'todo', originId });
  for (const issue of waiting.sort((left, right) => toTime(right.createdAt) - toTime(left.createdAt))) {
    const description = issue.description ?? '';
    if (!description.endsWith(WAKE_ISSUE_DESCRIPTION_FOOTER) || countFoldedEvents(description) >= GITHUB_WAKE_MAX_FOLDED_EVENTS) {
      continue;
    }
    if (!(await isWaitingToRun(ctx, issue.id, companyId))) {
      continue;
    }
    const prompts = description.slice(0, -WAKE_ISSUE_DESCRIPTION_FOOTER.length).replace(/\n$/, '');
    await ctx.issues.update(issue.id, { description: renderGitHubWakeIssueDescription(`${prompts}${FOLDED_EVENT_SEPARATOR}${prompt}`) }, companyId);
    if (await isWaitingToRun(ctx, issue.id, companyId)) {
      return issue.id;
    }
    return undefined;
  }
  return undefined;
}

export interface GitHubWakeRequest {
  companyId: string;
  route: GitHubEventRoute;
  subject: GitHubEventSubject;
  prompt: string;
  reason: string;
}

/**
 * Creates the wake's issue and wakes its agent. If the wakeup fails, the issue is cancelled so a
 * redelivery does not leave two issues for one event. A new CI wake for a pull request then cancels
 * that route's older wakes for the same pull request that have no run yet, since they would review
 * an outdated head. Other events keep every wake, because each carries its own comment or action;
 * when a wake of the same route and item is still waiting for its run, the event's prompt is added
 * to that wake instead, so the agent handles them all in one run.
 */
export async function wakeGitHubAgentThroughIssue(
  ctx: WakeIssueContext,
  request: GitHubWakeRequest,
  now: Date = new Date()
): Promise<{ issueId: string; runId: string | null; folded?: true }> {
  const { companyId, route, subject } = request;
  const originId = getGitHubWakeIssueOriginId(route, subject);

  if (subject.event !== 'ci_completed') {
    try {
      const foldedInto = await foldIntoWaitingWake(ctx, companyId, originId, request.prompt);
      if (foldedInto) {
        return { issueId: foldedInto, runId: null, folded: true };
      }
    } catch (error) {
      ctx.logger.warn('A GitHub event could not join a waiting wake; it starts its own.', {
        companyId,
        originId,
        error: errorMessage(error)
      });
    }
  }

  const issue = await ctx.issues.create({
    companyId,
    title: renderGitHubWakeIssueTitle(route, subject),
    description: renderGitHubWakeIssueDescription(request.prompt),
    status: 'todo',
    assigneeAgentId: route.agentId,
    originKind: GITHUB_WAKE_ISSUE_ORIGIN_KIND,
    originId
  });

  let runId: string | null;
  try {
    // Plugin-created issues are not woken on creation, so the wake is requested explicitly.
    ({ runId } = await ctx.issues.requestWakeup(issue.id, companyId, {
      reason: request.reason,
      idempotencyKey: `${issue.id}|1`
    }));
  } catch (error) {
    try {
      await ctx.issues.update(issue.id, { status: 'cancelled' }, companyId);
    } catch (cancelError) {
      ctx.logger.warn('A GitHub wake issue whose wakeup failed could not be cancelled.', {
        companyId,
        issueId: issue.id,
        error: errorMessage(cancelError)
      });
    }
    throw error;
  }

  try {
    await writeWakeState(ctx, issue.id, { attempts: 1, lastWakeAt: now.toISOString() });
  } catch (error) {
    // The sweep falls back to the issue's creation time.
    ctx.logger.warn('A GitHub wake was requested but its attempt could not be recorded.', {
      companyId,
      issueId: issue.id,
      error: errorMessage(error)
    });
  }

  if (subject.event === 'ci_completed') {
    try {
      for (const older of await listWakeIssues(ctx, { companyId, status: 'todo', originId })) {
        if (older.id === issue.id || (await readIssueRuns(ctx, older.id, companyId)).active) {
          continue;
        }
        await ctx.issues.update(older.id, { status: 'cancelled' }, companyId);
      }
    } catch (error) {
      ctx.logger.warn('Outdated GitHub wake issues could not be cancelled.', {
        companyId,
        originId,
        error: errorMessage(error)
      });
    }
  }

  return { issueId: issue.id, runId };
}

export interface GitHubWakeReconcileSummary {
  open: number;
  closed: number;
  rewoken: number;
  blocked: number;
  failed: number;
}

/**
 * Looks at every open wake issue of a company whose last wake is older than its backoff and that
 * has no queued or running run:
 *
 * - the last run succeeded: the agent finished but left the issue open, so the sweep closes it, or
 *   leaves it alone when the agent blocked it on purpose;
 * - a run of this round succeeded (since the issue was created, or since a person reopened it)
 *   but a later one failed: Paperclip's own follow-up run for
 *   the open issue failed after the work was done, so the sweep closes it, even when blocked;
 * - there is no run, or the last one failed, timed out or was cancelled: the sweep wakes the agent
 *   again, and blocks the issue after {@link GITHUB_WAKE_MAX_ATTEMPTS} wakes.
 *
 * An issue the sweep blocked is left alone until a person moves it back to `todo`, which starts a
 * fresh round of wakes. When it blocks one, `onGiveUp` tells people on GitHub; its failure is logged.
 */
export type GitHubWakeGiveUp = (wake: { issueId: string; originId: string; attempts: number }) => Promise<void>;

/** Splits a wake issue's origin id (`<route id>|<owner/repo>#<number>`) into its parts. */
export function parseGitHubWakeIssueOriginId(
  originId: string | null | undefined
): { routeId: string; repository: string; number: number } | undefined {
  const match = /^(.+)\|([^|#\s]+\/[^|#\s]+)#(\d+)$/.exec(originId ?? '');
  return match ? { routeId: match[1]!, repository: match[2]!, number: Number(match[3]) } : undefined;
}

export async function reconcileGitHubWakeIssues(
  ctx: WakeIssueContext,
  companyId: string,
  now: Date = new Date(),
  onGiveUp?: GitHubWakeGiveUp
): Promise<GitHubWakeReconcileSummary> {
  const summary: GitHubWakeReconcileSummary = { open: 0, closed: 0, rewoken: 0, blocked: 0, failed: 0 };

  for (const status of OPEN_WAKE_STATUSES) {
    for (const issue of await listWakeIssues(ctx, { companyId, status })) {
      summary.open += 1;
      try {
        await reconcileWakeIssue(ctx, companyId, issue, now, summary, onGiveUp);
      } catch (error) {
        summary.failed += 1;
        ctx.logger.warn('A GitHub wake issue could not be reconciled.', {
          companyId,
          issueId: issue.id,
          error: errorMessage(error)
        });
      }
    }
  }

  return summary;
}

async function reconcileWakeIssue(
  ctx: WakeIssueContext,
  companyId: string,
  issue: WakeIssue,
  now: Date,
  summary: GitHubWakeReconcileSummary,
  onGiveUp?: GitHubWakeGiveUp
): Promise<void> {
  const state = await readWakeState(ctx, issue.id);
  if (state?.blocked && issue.status === 'blocked') {
    return;
  }
  // A person moved an issue the sweep had blocked back to work: start a fresh round of wakes.
  const reopened = state?.blocked === true;
  const attempts = reopened ? 0 : state?.attempts ?? 1;
  const lastWakeAt = reopened ? 0 : state ? toTime(state.lastWakeAt) : toTime(issue.createdAt);
  const backoff = GITHUB_WAKE_RECHECK_AFTER_MS * 2 ** (Math.max(Math.min(attempts, GITHUB_WAKE_MAX_ATTEMPTS), 1) - 1);
  if (now.getTime() - lastWakeAt < backoff) {
    return;
  }

  // Count every success of this round, not only those after the last wake: a retry the sweep
  // started after a successful run must not hide that the work was done.
  const roundStartedAt = reopened ? now.toISOString() : state?.roundStartedAt;
  const runs = await readIssueRuns(ctx, issue.id, companyId, roundStartedAt ? toTime(roundStartedAt) : 0);
  if (runs.active) {
    return;
  }

  if (!reopened && runs.last?.status === 'succeeded') {
    if (issue.status !== 'blocked') {
      await ctx.issues.update(issue.id, { status: 'done' }, companyId);
      summary.closed += 1;
    }
    return;
  }

  // The agent finished, then Paperclip's own follow-up run (continuation or recovery after the
  // issue was left open) failed and may have blocked the issue. The work is done: close it.
  if (!reopened && runs.succeededSince) {
    await ctx.issues.update(issue.id, { status: 'done' }, companyId);
    summary.closed += 1;
    return;
  }

  if (attempts >= GITHUB_WAKE_MAX_ATTEMPTS) {
    await ctx.issues.update(issue.id, { status: 'blocked' }, companyId);
    await writeWakeState(ctx, issue.id, {
      attempts,
      lastWakeAt: state?.lastWakeAt ?? now.toISOString(),
      blocked: true,
      ...(roundStartedAt ? { roundStartedAt } : {})
    });
    summary.blocked += 1;
    ctx.logger.warn('A GitHub wake failed on every attempt; its issue is now blocked.', {
      companyId,
      issueId: issue.id,
      originId: issue.originId,
      attempts,
      lastRunStatus: runs.last?.status ?? null
    });
    // Tell people on GitHub, once per blocked round, so the item does not wait on nobody.
    if (onGiveUp && issue.originId) {
      try {
        await onGiveUp({ issueId: issue.id, originId: issue.originId, attempts });
      } catch (error) {
        ctx.logger.warn('A GitHub wake was given up but GitHub could not be told.', {
          companyId,
          issueId: issue.id,
          originId: issue.originId,
          error: errorMessage(error)
        });
      }
    }
    return;
  }

  if (issue.status === 'blocked') {
    await ctx.issues.update(issue.id, { status: 'todo' }, companyId);
  }
  await ctx.issues.requestWakeup(issue.id, companyId, {
    reason: 'github:wake-retry',
    idempotencyKey: `${issue.id}|${now.toISOString()}`
  });
  await writeWakeState(ctx, issue.id, {
    attempts: attempts + 1,
    lastWakeAt: now.toISOString(),
    ...(roundStartedAt ? { roundStartedAt } : {})
  });
  summary.rewoken += 1;
  ctx.logger.info('A GitHub wake had no successful run and was woken again.', {
    companyId,
    issueId: issue.id,
    originId: issue.originId,
    attempt: attempts + 1,
    lastRunStatus: runs.last?.status ?? null
  });
}

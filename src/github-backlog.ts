/**
 * The backlog drip: routes only wake on new events, so items that were already open when a route
 * was added never reach its agent. A route with `backlogPerDay` gets, each UTC day, at most that
 * many of those items, newest first, each once (or again after `backlogRetryAfterDays` while it
 * still matches). The items still go through the route's own filters.
 */
import {
  explainGitHubRouteMismatch,
  type GitHubEventRoute,
  type GitHubEventSubject
} from './github-webhooks.ts';

export const GITHUB_BACKLOG_JOB_KEY = 'wakes.backlog';
export const GITHUB_BACKLOG_SCHEDULE = '17 * * * *';
export const GITHUB_BACKLOG_ACTION = 'backlog';
/** Items remembered per route, so each is woken once; older entries fall off. */
export const GITHUB_BACKLOG_MEMORY_PER_ROUTE = 5000;

function quoteLabel(label: string): string {
  return `"${label.replace(/"/g, '')}"`;
}

/**
 * GitHub search queries for a route's backlog, one per repository pattern (`owner/repo` or
 * `owner/*`). Labels narrow the search; everything else is checked on each item.
 */
export function buildGitHubBacklogQueries(route: GitHubEventRoute): string[] {
  const parts = route.event === 'issues'
    ? ['is:issue', 'is:open']
    : ['is:pr', 'is:open', ...(route.includeDrafts ? [] : ['draft:false'])];
  if (route.handoffLabels.length > 0) {
    // A comma-separated label list matches any of them.
    parts.push(`label:${route.handoffLabels.map(quoteLabel).join(',')}`);
  }
  for (const label of route.requiredLabels) {
    parts.push(`label:${quoteLabel(label)}`);
  }
  for (const label of route.excludedLabels) {
    parts.push(`-label:${quoteLabel(label)}`);
  }
  const scopes = route.repositories.map((pattern) => pattern.endsWith('/*') ? `org:${pattern.slice(0, -2)}` : `repo:${pattern}`);
  return scopes.map((scope) => [scope, ...parts].join(' '));
}

/** The handoff label a backlog item carries, which stands in for the label that would have been added. */
export function pickGitHubBacklogLabel(route: GitHubEventRoute, labels: string[]): string | undefined {
  const present = new Set(labels.map((label) => label.toLowerCase()));
  return route.handoffLabels.find((label) => present.has(label));
}

/**
 * Why a backlog item does not apply to the route, or undefined when it does. The plugin itself
 * starts a backlog wake, so a handoff label counts as added by a writer and the item's last
 * sender does not matter.
 */
export function explainGitHubBacklogMismatch(
  route: GitHubEventRoute,
  subject: GitHubEventSubject,
  appSlug: string | undefined
): string | undefined {
  if (isGitHubBacklogRouteWithoutScope(route)) return 'repository';
  const label = route.handoffLabels.length > 0 ? pickGitHubBacklogLabel(route, subject.labels) : undefined;
  if (route.handoffLabels.length > 0 && !label) return 'not_handoff_label';
  return explainGitHubRouteMismatch(
    { ...route, actions: [subject.action.toLowerCase()] },
    { ...subject, senderLogin: undefined, ...(label ? { label } : {}) },
    { appSlug, senderCanWrite: true }
  );
}

/** A backlog over every repository the App sees is too broad to search; such routes need repositories. */
export function isGitHubBacklogRouteWithoutScope(route: GitHubEventRoute): boolean {
  return route.repositories.length === 0;
}

export interface GitHubBacklogState {
  day: string;
  counts: Record<string, number>;
  woken: Record<string, string[]>;
}

export function readGitHubBacklogState(value: unknown, day: string): GitHubBacklogState {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const woken: Record<string, string[]> = {};
  if (record.woken && typeof record.woken === 'object' && !Array.isArray(record.woken)) {
    for (const [routeId, items] of Object.entries(record.woken as Record<string, unknown>)) {
      if (Array.isArray(items)) woken[routeId] = items.filter((item): item is string => typeof item === 'string');
    }
  }
  const counts: Record<string, number> = {};
  if (record.day === day && record.counts && typeof record.counts === 'object') {
    for (const [routeId, count] of Object.entries(record.counts as Record<string, unknown>)) {
      if (typeof count === 'number' && Number.isInteger(count) && count >= 0) counts[routeId] = count;
    }
  }
  return { day, counts, woken };
}

/** Entries are `<item>@<UTC day>`; entries from before retries were recorded have no day. */
function backlogEntryItem(entry: string): string {
  const at = entry.lastIndexOf('@');
  return at > 0 && /^\d{4}-\d{2}-\d{2}$/.test(entry.slice(at + 1)) ? entry.slice(0, at) : entry;
}

function backlogEntryDay(entry: string): string | undefined {
  const at = entry.lastIndexOf('@');
  const day = at > 0 ? entry.slice(at + 1) : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined;
}

/** Whether the backlog may wake the route for this item today. */
export function isGitHubBacklogItemDue(state: GitHubBacklogState, route: GitHubEventRoute, item: string): boolean {
  const entry = [...(state.woken[route.id] ?? [])].reverse().find((candidate) => backlogEntryItem(candidate) === item);
  if (entry === undefined) return true;
  if (!route.backlogRetryAfterDays) return false;
  const day = backlogEntryDay(entry);
  if (!day) return true;
  const elapsed = (Date.parse(`${state.day}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000;
  return elapsed >= route.backlogRetryAfterDays;
}

export function rememberGitHubBacklogWake(state: GitHubBacklogState, routeId: string, item: string): void {
  const items = [...(state.woken[routeId] ?? []).filter((entry) => backlogEntryItem(entry) !== item), `${item}@${state.day}`];
  state.woken[routeId] = items.slice(-GITHUB_BACKLOG_MEMORY_PER_ROUTE);
  state.counts[routeId] = (state.counts[routeId] ?? 0) + 1;
}

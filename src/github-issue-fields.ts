/**
 * Keeps GitHub's built-in issue Type and Status in step with the labels the agents and maintainers
 * already use. Labels stay the source of truth (routes, release notes and the issue-type workflow
 * read them); the fields only mirror them, so people can filter and plan with GitHub's own UI.
 *
 * The plugin does this itself on webhook events, with no agent run. It never closes or reopens an
 * issue: it sets open statuses only, and leaves closed issues to GitHub, which moves them to Done,
 * Not planned or Duplicate from the close reason.
 */
import type { Octokit } from '@octokit/rest';

const GITHUB_API_VERSION = '2022-11-28';
const OPEN_STATUS_CATEGORIES = new Set(['backlog', 'planned', 'started']);
const CLOSING_REFERENCE = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi;

export interface GitHubIssueFieldSync {
  /** `owner/repo` or `owner/*`; empty means every repository of the installation. */
  repositories: string[];
  skipPrivateRepositories: boolean;
  /** Label to issue type name, e.g. `type: bug` to `Bug`. Lowercase keys. */
  typeByLabel: Record<string, string>;
  /** Label to status name, in precedence order: the first label the issue carries wins. */
  statusByLabel: Array<{ label: string; status: string }>;
  /** Status of an open issue that carries none of the status labels. */
  defaultStatus?: string;
  /** Status of an open issue that an open, non-draft pull request closes. */
  pullRequestStatus?: string;
}

export type GitHubIssueFieldSyncByCompanyId = Record<string, GitHubIssueFieldSync>;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function asName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function normalizeGitHubIssueFieldSync(value: unknown): GitHubIssueFieldSync | undefined {
  const record = asRecord(value);
  if (Object.keys(record).length === 0) {
    return undefined;
  }
  const repositories = Array.isArray(record.repositories)
    ? [...new Set(record.repositories.map(asName).filter((entry): entry is string => Boolean(entry)).map((entry) => entry.toLowerCase()))]
    : [];
  const typeByLabel = Object.fromEntries(Object.entries(asRecord(record.typeByLabel))
    .map(([label, type]) => [label.trim().toLowerCase(), asName(type)] as const)
    .filter((entry): entry is readonly [string, string] => Boolean(entry[0] && entry[1])));
  const statusByLabel = (Array.isArray(record.statusByLabel) ? record.statusByLabel : [])
    .map((entry) => ({ label: asName(asRecord(entry).label)?.toLowerCase(), status: asName(asRecord(entry).status) }))
    .filter((entry): entry is { label: string; status: string } => Boolean(entry.label && entry.status));
  const defaultStatus = asName(record.defaultStatus);
  const pullRequestStatus = asName(record.pullRequestStatus);
  if (Object.keys(typeByLabel).length === 0 && statusByLabel.length === 0 && !defaultStatus && !pullRequestStatus) {
    return undefined;
  }
  return {
    repositories,
    skipPrivateRepositories: record.skipPrivateRepositories === true,
    typeByLabel,
    statusByLabel,
    ...(defaultStatus ? { defaultStatus } : {}),
    ...(pullRequestStatus ? { pullRequestStatus } : {})
  };
}

export function normalizeGitHubIssueFieldSyncByCompanyId(value: unknown): GitHubIssueFieldSyncByCompanyId | undefined {
  const entries = Object.entries(asRecord(value))
    .map(([companyId, sync]) => [companyId.trim(), normalizeGitHubIssueFieldSync(sync)] as const)
    .filter((entry): entry is readonly [string, GitHubIssueFieldSync] => Boolean(entry[0] && entry[1]));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** What a webhook delivery asks the sync to look at. */
export interface GitHubIssueFieldWork {
  repository: string;
  /** Issues whose type follows the label just added. */
  typeIssue?: { number: number; type: string };
  /** Issues whose status should be worked out again. */
  statusIssues: number[];
  /** Issues whose status is set only when they have none yet (just opened). */
  onlyWhenUnset: boolean;
  /**
   * Pull request events: whether the pull request that names the issues is open and not a draft.
   * GitHub links closing references only for pull requests to the default branch, so the event,
   * not the issue's links, says whether a fix to a maintenance branch is in review.
   */
  pullRequestOpen?: boolean;
}

function repositoryMatches(patterns: string[], repository: string): boolean {
  if (patterns.length === 0) {
    return true;
  }
  const [owner] = repository.split('/');
  return patterns.some((pattern) => pattern === repository || pattern === `${owner}/*`);
}

/** The issue numbers a pull request body closes in its own repository. */
export function parseClosingIssueNumbers(body: string | undefined): number[] {
  const numbers = new Set<number>();
  for (const match of (body ?? '').matchAll(CLOSING_REFERENCE)) {
    numbers.add(Number(match[1]));
  }
  return [...numbers];
}

const STATUS_PULL_REQUEST_ACTIONS = new Set(['opened', 'reopened', 'ready_for_review', 'converted_to_draft', 'closed', 'edited']);

/** Works out what a delivery changes for the issue fields, or nothing. Pure, so it is tested alone. */
export function describeGitHubIssueFieldWork(
  sync: GitHubIssueFieldSync,
  event: string,
  payload: unknown
): GitHubIssueFieldWork | undefined {
  const body = asRecord(payload);
  const repositoryRecord = asRecord(body.repository);
  const repository = asName(repositoryRecord.full_name)?.toLowerCase();
  if (!repository || !repositoryMatches(sync.repositories, repository)) {
    return undefined;
  }
  if (sync.skipPrivateRepositories && repositoryRecord.private === true) {
    return undefined;
  }
  const action = asName(body.action) ?? '';
  const statusLabels = new Set(sync.statusByLabel.map((entry) => entry.label));
  const hasStatusRules = statusLabels.size > 0 || Boolean(sync.defaultStatus) || Boolean(sync.pullRequestStatus);

  if (event === 'issues') {
    const issue = asRecord(body.issue);
    const number = typeof issue.number === 'number' ? issue.number : undefined;
    if (!number || Object.keys(asRecord(issue.pull_request)).length > 0 || issue.state !== 'open') {
      return undefined;
    }
    const label = asName(asRecord(body.label).name)?.toLowerCase();
    if (action === 'labeled' && label) {
      const type = sync.typeByLabel[label];
      const status = statusLabels.has(label);
      if (!type && !status) {
        return undefined;
      }
      return {
        repository,
        ...(type ? { typeIssue: { number, type } } : {}),
        statusIssues: status ? [number] : [],
        onlyWhenUnset: false
      };
    }
    if (action === 'unlabeled' && label && statusLabels.has(label)) {
      return { repository, statusIssues: [number], onlyWhenUnset: false };
    }
    if ((action === 'opened' || action === 'reopened') && hasStatusRules) {
      const labels = (Array.isArray(issue.labels) ? issue.labels : []).map((entry) => asName(asRecord(entry).name)?.toLowerCase());
      const typeLabel = labels.find((entry): entry is string => Boolean(entry && sync.typeByLabel[entry]));
      return {
        repository,
        ...(typeLabel && !asRecord(issue.type).name ? { typeIssue: { number, type: sync.typeByLabel[typeLabel] } } : {}),
        statusIssues: [number],
        onlyWhenUnset: action === 'opened'
      };
    }
    return undefined;
  }

  if (event === 'pull_request' && sync.pullRequestStatus && STATUS_PULL_REQUEST_ACTIONS.has(action)) {
    const pullRequest = asRecord(body.pull_request);
    const number = typeof pullRequest.number === 'number' ? pullRequest.number : undefined;
    if (!number) {
      return undefined;
    }
    const issues = parseClosingIssueNumbers(asName(pullRequest.body));
    if (action === 'edited') {
      // Only an edit of the body can change which issues the pull request closes.
      const previous = asName(asRecord(asRecord(asRecord(body.changes).body)).from);
      if (previous === undefined) {
        return undefined;
      }
      issues.push(...parseClosingIssueNumbers(previous).filter((entry) => !issues.includes(entry)));
    }
    // A merged pull request closes its issues on the default branch; on a maintenance branch the
    // issue stays in review until a maintainer closes it.
    if (issues.length === 0 || pullRequest.merged === true) {
      return undefined;
    }
    return {
      repository,
      statusIssues: issues.slice(0, 10),
      onlyWhenUnset: false,
      pullRequestOpen: pullRequest.state === 'open' && pullRequest.draft !== true
    };
  }

  return undefined;
}

export interface GitHubIssueFieldState {
  id: string;
  open: boolean;
  labels: string[];
  status?: { id: string; name: string; category: string };
  typeName?: string;
  /** Whether an open, non-draft pull request closes the issue. */
  hasOpenPullRequest: boolean;
}

/**
 * The status an open issue should have, or undefined to leave it alone. `pullRequestOpen` is set
 * on pull request events only; on label events an issue in review stays in review, since its pull
 * request may target a maintenance branch, which GitHub does not link.
 */
export function chooseGitHubIssueStatus(
  sync: GitHubIssueFieldSync,
  issue: GitHubIssueFieldState,
  pullRequestOpen?: boolean
): string | undefined {
  if (!issue.open) {
    return undefined;
  }
  if (issue.status && !OPEN_STATUS_CATEGORIES.has(issue.status.category)) {
    return undefined;
  }
  if (sync.pullRequestStatus) {
    const inReview = issue.status?.name.toLowerCase() === sync.pullRequestStatus.toLowerCase();
    if (pullRequestOpen === true || issue.hasOpenPullRequest || (pullRequestOpen === undefined && inReview)) {
      return sync.pullRequestStatus;
    }
  }
  const labels = new Set(issue.labels.map((label) => label.toLowerCase()));
  return sync.statusByLabel.find((entry) => labels.has(entry.label))?.status ?? sync.defaultStatus;
}

const ISSUE_FIELDS_QUERY = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      planningStatuses(first: 50) { nodes { id name category { key } } }
      issue(number: $number) {
        id
        state
        labels(first: 100) { nodes { name } }
        status { id name category { key } }
        issueType { name }
        closedByPullRequestsReferences(first: 10, includeClosedPrs: false) { nodes { state isDraft } }
      }
    }
  }
`;

const SET_ISSUE_STATUS_MUTATION = `
  mutation($issueId: ID!, $statusId: ID!) {
    setIssueStatus(input: { issueId: $issueId, statusId: $statusId }) { issue { id } }
  }
`;

interface IssueFieldsQueryResult {
  repository?: {
    planningStatuses?: { nodes?: Array<{ id: string; name: string; category?: { key?: string } } | null> } | null;
    issue?: {
      id: string;
      state: string;
      labels?: { nodes?: Array<{ name: string } | null> };
      status?: { id: string; name: string; category?: { key?: string } } | null;
      issueType?: { name: string } | null;
      closedByPullRequestsReferences?: { nodes?: Array<{ state: string; isDraft: boolean } | null> };
    } | null;
  } | null;
}

export interface GitHubIssueFieldChange {
  number: number;
  type?: string;
  status?: string;
}

/**
 * Applies the work: sets the type through REST and the status through GraphQL, each only when it
 * differs. Returns what changed. Throws on API errors; the caller logs them and never fails the
 * delivery's wakes over them.
 */
export async function applyGitHubIssueFieldWork(
  octokit: Octokit,
  sync: GitHubIssueFieldSync,
  work: GitHubIssueFieldWork
): Promise<GitHubIssueFieldChange[]> {
  const [owner, name] = work.repository.split('/');
  const headers = { 'X-GitHub-Api-Version': GITHUB_API_VERSION };
  const changes: GitHubIssueFieldChange[] = [];
  const numbers = [...new Set([...(work.typeIssue ? [work.typeIssue.number] : []), ...work.statusIssues])];

  for (const number of numbers) {
    const result = await octokit.graphql<IssueFieldsQueryResult>(ISSUE_FIELDS_QUERY, { owner, name, number });
    const issue = result.repository?.issue;
    if (!issue) {
      continue;
    }
    const change: GitHubIssueFieldChange = { number };

    if (work.typeIssue?.number === number && issue.issueType?.name?.toLowerCase() !== work.typeIssue.type.toLowerCase()) {
      await octokit.request('PATCH /repos/{owner}/{repo}/issues/{issue_number}', {
        owner,
        repo: name,
        issue_number: number,
        type: work.typeIssue.type,
        headers
      });
      change.type = work.typeIssue.type;
    }

    if (work.statusIssues.includes(number) && !(work.onlyWhenUnset && issue.status)) {
      const statuses = (result.repository?.planningStatuses?.nodes ?? []).filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
      const state: GitHubIssueFieldState = {
        id: issue.id,
        open: issue.state === 'OPEN',
        labels: (issue.labels?.nodes ?? []).map((entry) => entry?.name ?? '').filter(Boolean),
        ...(issue.status ? { status: { id: issue.status.id, name: issue.status.name, category: issue.status.category?.key ?? '' } } : {}),
        hasOpenPullRequest: (issue.closedByPullRequestsReferences?.nodes ?? [])
          .some((entry) => entry?.state === 'OPEN' && !entry.isDraft)
      };
      const wanted = chooseGitHubIssueStatus(sync, state, work.pullRequestOpen);
      const target = wanted ? statuses.find((entry) => entry.name.toLowerCase() === wanted.toLowerCase()) : undefined;
      // Only open statuses: setting a closed one would close the issue.
      if (target && OPEN_STATUS_CATEGORIES.has(target.category?.key ?? '') && target.id !== issue.status?.id) {
        await octokit.graphql(SET_ISSUE_STATUS_MUTATION, { issueId: issue.id, statusId: target.id });
        change.status = target.name;
      }
    }

    if (change.type || change.status) {
      changes.push(change);
    }
  }
  return changes;
}

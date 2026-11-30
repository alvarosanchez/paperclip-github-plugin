import { strict as assert } from 'node:assert';
import test from 'node:test';

import {
  applyGitHubIssueFieldWork,
  chooseGitHubIssueStatus,
  describeGitHubIssueFieldWork,
  normalizeGitHubIssueFieldSync,
  parseClosingIssueNumbers,
  type GitHubIssueFieldState
} from '../src/github-issue-fields.ts';

const sync = normalizeGitHubIssueFieldSync({
  repositories: ['micronaut-projects/*'],
  skipPrivateRepositories: true,
  typeByLabel: { 'type: bug': 'Bug', 'Type: Enhancement': 'Feature', 'type: docs': 'Task' },
  statusByLabel: [
    { label: 'status: in progress', status: 'In progress' },
    { label: 'status: validated', status: 'Todo' },
    { label: 'status: acknowledged', status: 'Todo' }
  ],
  defaultStatus: 'Backlog',
  pullRequestStatus: 'In review'
})!;

const repository = { full_name: 'micronaut-projects/micronaut-serialization', private: false };
const issue = (labels: string[] = [], extra: Record<string, unknown> = {}) => ({
  number: 7, state: 'open', labels: labels.map((name) => ({ name })), ...extra
});

test('config is normalized: lowercase labels, empty config is off', () => {
  assert.equal(sync.typeByLabel['type: enhancement'], 'Feature');
  assert.equal(normalizeGitHubIssueFieldSync({}), undefined);
  assert.equal(normalizeGitHubIssueFieldSync({ repositories: ['a/b'] }), undefined);
});

test('a type label sets the type; a status label works out the status', () => {
  assert.deepEqual(describeGitHubIssueFieldWork(sync, 'issues', { action: 'labeled', label: { name: 'type: bug' }, repository, issue: issue() }), {
    repository: 'micronaut-projects/micronaut-serialization', typeIssue: { number: 7, type: 'Bug' }, statusIssues: [], onlyWhenUnset: false
  });
  assert.deepEqual(describeGitHubIssueFieldWork(sync, 'issues', { action: 'unlabeled', label: { name: 'status: in progress' }, repository, issue: issue() })?.statusIssues, [7]);
});

test('other labels, closed issues, pull requests, private and unlisted repositories are left alone', () => {
  assert.equal(describeGitHubIssueFieldWork(sync, 'issues', { action: 'labeled', label: { name: 'help wanted' }, repository, issue: issue() }), undefined);
  assert.equal(describeGitHubIssueFieldWork(sync, 'issues', { action: 'labeled', label: { name: 'type: bug' }, repository, issue: issue([], { state: 'closed' }) }), undefined);
  assert.equal(describeGitHubIssueFieldWork(sync, 'issues', { action: 'labeled', label: { name: 'type: bug' }, repository, issue: issue([], { pull_request: { url: 'x' } }) }), undefined);
  assert.equal(describeGitHubIssueFieldWork(sync, 'issues', { action: 'labeled', label: { name: 'type: bug' }, repository: { ...repository, private: true }, issue: issue() }), undefined);
  assert.equal(describeGitHubIssueFieldWork(sync, 'issues', { action: 'labeled', label: { name: 'type: bug' }, repository: { full_name: 'other/repo' }, issue: issue() }), undefined);
});

test('a new issue gets a status only when it has none, and its type from a label', () => {
  const work = describeGitHubIssueFieldWork(sync, 'issues', { action: 'opened', repository, issue: issue(['type: docs']) });
  assert.deepEqual(work, {
    repository: 'micronaut-projects/micronaut-serialization', typeIssue: { number: 7, type: 'Task' }, statusIssues: [7], onlyWhenUnset: true
  });
  assert.equal(describeGitHubIssueFieldWork(sync, 'issues', { action: 'reopened', repository, issue: issue() })?.onlyWhenUnset, false);
});

test('pull request events name the issues their body closes and whether the pull request is open', () => {
  assert.deepEqual(parseClosingIssueNumbers('Fixes #12\n\nAlso closes #13, resolves: #12 and mentions #14'), [12, 13]);
  const pullRequest = { number: 99, state: 'open', draft: false, merged: false, body: 'Fixes #12' };
  assert.deepEqual(describeGitHubIssueFieldWork(sync, 'pull_request', { action: 'opened', repository, pull_request: pullRequest }), {
    repository: 'micronaut-projects/micronaut-serialization', statusIssues: [12], onlyWhenUnset: false, pullRequestOpen: true
  });
  assert.equal(describeGitHubIssueFieldWork(sync, 'pull_request', { action: 'converted_to_draft', repository, pull_request: { ...pullRequest, draft: true } })?.pullRequestOpen, false);
  assert.equal(describeGitHubIssueFieldWork(sync, 'pull_request', { action: 'closed', repository, pull_request: { ...pullRequest, state: 'closed', merged: true } }), undefined);
  assert.equal(describeGitHubIssueFieldWork(sync, 'pull_request', { action: 'edited', repository, pull_request: pullRequest, changes: { title: { from: 'x' } } }), undefined);
  assert.deepEqual(describeGitHubIssueFieldWork(sync, 'pull_request', { action: 'edited', repository, pull_request: pullRequest, changes: { body: { from: 'Fixes #11' } } })?.statusIssues, [12, 11]);
});

const state = (labels: string[], status?: string, category = 'planned'): GitHubIssueFieldState => ({
  id: 'I_1', open: true, labels, hasOpenPullRequest: false, ...(status ? { status: { id: 'S', name: status, category } } : {})
});

test('the status follows the first status label, an open pull request, or the default', () => {
  assert.equal(chooseGitHubIssueStatus(sync, state([])), 'Backlog');
  assert.equal(chooseGitHubIssueStatus(sync, state(['status: acknowledged'])), 'Todo');
  assert.equal(chooseGitHubIssueStatus(sync, state(['status: acknowledged', 'Status: In progress'])), 'In progress');
  assert.equal(chooseGitHubIssueStatus(sync, state(['status: in progress']), true), 'In review');
  assert.equal(chooseGitHubIssueStatus(sync, { ...state(['status: in progress']), hasOpenPullRequest: true }), 'In review');
});

test('an issue in review stays there on label events and leaves it when its pull request closes', () => {
  assert.equal(chooseGitHubIssueStatus(sync, state(['status: in progress'], 'In review', 'started')), 'In review');
  assert.equal(chooseGitHubIssueStatus(sync, state(['status: validated'], 'In review', 'started'), false), 'Todo');
});

test('closed statuses and closed issues are never changed', () => {
  assert.equal(chooseGitHubIssueStatus(sync, state([], 'Done', 'completed')), undefined);
  assert.equal(chooseGitHubIssueStatus(sync, { ...state([]), open: false }), undefined);
});

function fakeOctokit(issueData: Record<string, unknown>) {
  const calls: Array<{ kind: string; args: unknown }> = [];
  const octokit = {
    graphql: async (query: string, variables: Record<string, unknown>) => {
      calls.push({ kind: query.includes('setIssueStatus') ? 'setStatus' : 'query', args: variables });
      return query.includes('setIssueStatus') ? {} : {
        repository: {
          planningStatuses: { nodes: [
            { id: 'IS_backlog', name: 'Backlog', category: { key: 'backlog' } },
            { id: 'IS_todo', name: 'Todo', category: { key: 'planned' } },
            { id: 'IS_review', name: 'In review', category: { key: 'started' } },
            { id: 'IS_done', name: 'Done', category: { key: 'completed' } }
          ] },
          issue: issueData
        }
      };
    },
    request: async (route: string, args: unknown) => {
      calls.push({ kind: route, args });
      return {};
    }
  };
  return { octokit: octokit as never, calls };
}

test('apply sets the type over REST and the status over GraphQL, only when they differ', async () => {
  const { octokit, calls } = fakeOctokit({
    id: 'I_7', state: 'OPEN', labels: { nodes: [{ name: 'status: acknowledged' }] },
    status: { id: 'IS_backlog', name: 'Backlog', category: { key: 'backlog' } }, issueType: null,
    closedByPullRequestsReferences: { nodes: [] }
  });
  const changes = await applyGitHubIssueFieldWork(octokit, sync, {
    repository: 'micronaut-projects/micronaut-serialization', typeIssue: { number: 7, type: 'Bug' }, statusIssues: [7], onlyWhenUnset: false
  });
  assert.deepEqual(changes, [{ number: 7, type: 'Bug', status: 'Todo' }]);
  assert.deepEqual(calls.map((call) => call.kind), ['query', 'PATCH /repos/{owner}/{repo}/issues/{issue_number}', 'setStatus']);
  assert.deepEqual(calls[2].args, { issueId: 'I_7', statusId: 'IS_todo' });

  const unchanged = fakeOctokit({
    id: 'I_7', state: 'OPEN', labels: { nodes: [{ name: 'status: acknowledged' }] },
    status: { id: 'IS_todo', name: 'Todo', category: { key: 'planned' } }, issueType: { name: 'Bug' },
    closedByPullRequestsReferences: { nodes: [] }
  });
  assert.deepEqual(await applyGitHubIssueFieldWork(unchanged.octokit, sync, {
    repository: 'micronaut-projects/micronaut-serialization', typeIssue: { number: 7, type: 'bug' }, statusIssues: [7], onlyWhenUnset: false
  }), []);
  assert.equal(unchanged.calls.length, 1);
});

test('a new issue that already has a status keeps it', async () => {
  const { octokit, calls } = fakeOctokit({
    id: 'I_7', state: 'OPEN', labels: { nodes: [] },
    status: { id: 'IS_todo', name: 'Todo', category: { key: 'planned' } }, issueType: null,
    closedByPullRequestsReferences: { nodes: [] }
  });
  assert.deepEqual(await applyGitHubIssueFieldWork(octokit, sync, {
    repository: 'micronaut-projects/micronaut-serialization', statusIssues: [7], onlyWhenUnset: true
  }), []);
  assert.equal(calls.length, 1);
});

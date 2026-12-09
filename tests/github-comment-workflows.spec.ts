import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isGitHubCommentCommandCandidate,
  normalizeGitHubCommentWorkflows,
  readGitHubCommentCommand,
  runGitHubCommentCommand,
  type GitHubCommentWorkflowOctokit
} from '../src/github-comment-workflows.ts';

const quiet = { info: () => undefined, warn: () => undefined };
const configs = normalizeGitHubCommentWorkflows([{ command: '/sonar', workflow: 'sonar-pr.yml', repositories: ['micronaut-projects/*'], mode: 'enforce' }]);
const SHA = 'A'.repeat(40);

function comment(body: string, extra: Record<string, unknown> = {}) {
  return {
    action: 'created',
    repository: { full_name: 'micronaut-projects/micronaut-core', default_branch: '5.0.x' },
    issue: { number: 12, pull_request: { url: 'x' } },
    comment: { id: 99, body, user: { login: 'maintainer' } },
    ...extra
  };
}

function fakeOctokit(dispatchError?: Error) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const octokit: GitHubCommentWorkflowOctokit = {
    rest: {
      actions: {
        createWorkflowDispatch: async (parameters) => {
          calls.push(['dispatch', parameters]);
          if (dispatchError) {
            throw dispatchError;
          }
        }
      },
      reactions: { createForIssueComment: async (parameters) => { calls.push(['reaction', parameters]); } },
      issues: { createComment: async (parameters) => { calls.push(['comment', parameters]); } }
    }
  };
  return { octokit, calls };
}

test('the config needs a command, a workflow file and repositories; mode defaults to shadow', () => {
  assert.equal(configs[0].mode, 'enforce');
  assert.equal(normalizeGitHubCommentWorkflows([{ command: '/sonar', workflow: 's.yml', repositories: ['o/*'] }])[0].mode, 'shadow');
  assert.throws(() => normalizeGitHubCommentWorkflows([{ command: 'sonar', workflow: 's.yml', repositories: ['o/*'] }]), /command/);
  assert.throws(() => normalizeGitHubCommentWorkflows([{ command: '/sonar', workflow: 'a/s.yml', repositories: ['o/*'] }]), /workflow/);
  assert.throws(() => normalizeGitHubCommentWorkflows([{ command: '/sonar', workflow: 's.yml', repositories: [] }]), /repositories/);
});

test('only a new pull request comment whose first word is a configured command counts', () => {
  assert.ok(isGitHubCommentCommandCandidate('issue_comment', comment('/sonar')));
  assert.ok(!isGitHubCommentCommandCandidate('issue_comment', comment('/sonar', { action: 'edited' })));
  assert.ok(!isGitHubCommentCommandCandidate('issue_comment', comment('/sonar', { issue: { number: 12 } })));
  assert.ok(!isGitHubCommentCommandCandidate('issue_comment', comment('please run /sonar')));
  assert.equal(readGitHubCommentCommand(configs, 'issue_comment', comment('/sonarx'))?.config, undefined);
  assert.equal(readGitHubCommentCommand(configs, 'issue_comment', comment('/sonar', {
    repository: { full_name: 'other/repo', default_branch: 'main' }
  })), undefined);
  const plain = readGitHubCommentCommand(configs, 'issue_comment', comment('  /sonar  \r\nthanks'));
  assert.equal(plain?.pullRequest, 12);
  assert.equal(plain?.sha, undefined);
  assert.equal(plain?.problem, undefined);
  assert.equal(readGitHubCommentCommand(configs, 'issue_comment', comment(`/sonar ${SHA}`))?.sha, 'a'.repeat(40));
  assert.match(readGitHubCommentCommand(configs, 'issue_comment', comment('/sonar abc123'))?.problem ?? '', /40 character/);
});

test('a command from someone with write access dispatches the workflow on the default branch and reacts', async () => {
  const command = readGitHubCommentCommand(configs, 'issue_comment', comment(`/sonar ${SHA}`))!;
  const { octokit, calls } = fakeOctokit();
  assert.equal(await runGitHubCommentCommand(command, true, octokit, quiet), 'dispatched');
  assert.deepEqual(calls.map(([kind]) => kind), ['dispatch', 'reaction']);
  assert.equal(calls[0][1].workflow_id, 'sonar-pr.yml');
  assert.equal(calls[0][1].ref, '5.0.x');
  assert.deepEqual(calls[0][1].inputs, { pr: '12', sha: 'a'.repeat(40), requested_by: 'maintainer' });
  assert.equal(calls[1][1].content, 'eyes');
});

test('no write access, shadow mode, a bad SHA and a refused dispatch never run the workflow silently', async () => {
  const command = readGitHubCommentCommand(configs, 'issue_comment', comment('/sonar'))!;
  const outsider = fakeOctokit();
  assert.equal(await runGitHubCommentCommand(command, false, outsider.octokit, quiet), 'ignored');
  assert.equal(outsider.calls.length, 0);

  const shadow = fakeOctokit();
  assert.equal(await runGitHubCommentCommand({ ...command, config: { ...command.config, mode: 'shadow' } }, true, shadow.octokit, quiet), 'would dispatch');
  assert.equal(shadow.calls.length, 0);

  const bad = readGitHubCommentCommand(configs, 'issue_comment', comment('/sonar abc'))!;
  const refused = fakeOctokit();
  assert.equal(await runGitHubCommentCommand(bad, true, refused.octokit, quiet), 'refused');
  assert.deepEqual(refused.calls.map(([kind]) => kind), ['comment']);

  const broken = fakeOctokit(Object.assign(new Error('Forbidden'), { status: 403 }));
  assert.equal(await runGitHubCommentCommand(command, true, broken.octokit, quiet), 'failed');
  assert.deepEqual(broken.calls.map(([kind]) => kind), ['dispatch', 'comment']);
});

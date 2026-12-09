import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dispatchGitHubScheduledWorkflow,
  isGitHubScheduledWorkflowDue,
  normalizeGitHubScheduledWorkflows,
  runGitHubScheduledWorkflow,
  type GitHubScheduledWorkflowOctokit
} from '../src/github-scheduled-workflows.ts';

const quiet = { info: () => undefined, warn: () => undefined };
const [snapshots] = normalizeGitHubScheduledWorkflows([{
  id: 'snapshots', workflow: 'publish-snapshot.yml', repositories: ['micronaut-projects/*'], hourUtc: 23, mode: 'enforce'
}]);

function fakeOctokit(options: { head?: string; run?: Record<string, unknown>; missing?: boolean; repositories?: unknown[] }) {
  const dispatched: Array<Record<string, unknown>> = [];
  const octokit: GitHubScheduledWorkflowOctokit = {
    paginate: async () => options.repositories ?? [],
    rest: {
      apps: { listReposAccessibleToInstallation: () => undefined },
      repos: { getBranch: async () => ({ data: { commit: { sha: options.head ?? 'head' } } }) },
      actions: {
        listWorkflowRuns: async () => {
          if (options.missing) {
            throw Object.assign(new Error('Not Found'), { status: 404 });
          }
          return { data: { workflow_runs: options.run ? [options.run] : [] } };
        },
        createWorkflowDispatch: async (parameters) => {
          dispatched.push(parameters);
        }
      }
    }
  };
  return { octokit, dispatched };
}

const core = { owner: 'micronaut-projects', repo: 'micronaut-core', defaultBranch: '5.0.x' };

test('the config needs an id, a workflow file, repository patterns and an hour; mode defaults to shadow', () => {
  assert.equal(snapshots.mode, 'enforce');
  assert.equal(snapshots.skipPrivateRepositories, true);
  assert.equal(normalizeGitHubScheduledWorkflows([{ id: 'a', workflow: 'a.yml', repositories: ['o/*'], hourUtc: 0 }])[0].mode, 'shadow');
  assert.throws(() => normalizeGitHubScheduledWorkflows([{ id: 'a', workflow: '../a.yml', repositories: ['o/*'], hourUtc: 0 }]), /workflow/);
  assert.throws(() => normalizeGitHubScheduledWorkflows([{ id: 'a', workflow: 'a.yml', repositories: [], hourUtc: 0 }]), /repositories/);
  assert.throws(() => normalizeGitHubScheduledWorkflows([{ id: 'a', workflow: 'a.yml', repositories: ['o/*'], hourUtc: 24 }]), /hourUtc/);
  assert.throws(() => normalizeGitHubScheduledWorkflows([
    { id: 'a', workflow: 'a.yml', repositories: ['o/*'], hourUtc: 1 },
    { id: 'a', workflow: 'b.yml', repositories: ['o/*'], hourUtc: 1 }
  ]), /unique id/);
});

test('a workflow is due once a UTC day, at or after its hour', () => {
  assert.equal(isGitHubScheduledWorkflowDue(snapshots, undefined, new Date('2026-12-09T22:59:00Z')), false);
  assert.equal(isGitHubScheduledWorkflowDue(snapshots, undefined, new Date('2026-12-09T23:07:00Z')), true);
  assert.equal(isGitHubScheduledWorkflowDue(snapshots, '2026-12-09', new Date('2026-12-09T23:07:00Z')), false);
  assert.equal(isGitHubScheduledWorkflowDue(snapshots, '2026-12-08', new Date('2026-12-09T23:07:00Z')), true);
});

test('dispatches only when the default branch moved since the last successful run', async () => {
  const moved = fakeOctokit({ head: 'new', run: { head_sha: 'old', status: 'completed', conclusion: 'success' } });
  assert.equal(await dispatchGitHubScheduledWorkflow(snapshots, core, moved.octokit, quiet), 'dispatched');
  assert.deepEqual(moved.dispatched.map((call) => [call.repo, call.workflow_id, call.ref]), [['micronaut-core', 'publish-snapshot.yml', '5.0.x']]);

  const same = fakeOctokit({ head: 'old', run: { head_sha: 'old', status: 'completed', conclusion: 'success' } });
  assert.equal(await dispatchGitHubScheduledWorkflow(snapshots, core, same.octokit, quiet), 'unchanged');
  assert.equal(same.dispatched.length, 0);

  const running = fakeOctokit({ head: 'old', run: { head_sha: 'old', status: 'in_progress', conclusion: null } });
  assert.equal(await dispatchGitHubScheduledWorkflow(snapshots, core, running.octokit, quiet), 'running');

  const failed = fakeOctokit({ head: 'old', run: { head_sha: 'old', status: 'completed', conclusion: 'failure' } });
  assert.equal(await dispatchGitHubScheduledWorkflow(snapshots, core, failed.octokit, quiet), 'dispatched');

  const never = fakeOctokit({});
  assert.equal(await dispatchGitHubScheduledWorkflow(snapshots, core, never.octokit, quiet), 'dispatched');

  const missing = fakeOctokit({ missing: true });
  assert.equal(await dispatchGitHubScheduledWorkflow(snapshots, core, missing.octokit, quiet), 'no workflow');
  assert.equal(missing.dispatched.length, 0);

  const shadow = fakeOctokit({ head: 'new' });
  assert.equal(await dispatchGitHubScheduledWorkflow({ ...snapshots, mode: 'shadow' }, core, shadow.octokit, quiet), 'would dispatch');
  assert.equal(shadow.dispatched.length, 0);
});

test('a run skips archived, private and unmatched repositories', async () => {
  const repository = (name: string, extra: Record<string, unknown> = {}) => ({ full_name: name, default_branch: 'main', private: false, archived: false, ...extra });
  const { octokit, dispatched } = fakeOctokit({ repositories: [
    repository('micronaut-projects/micronaut-core'),
    repository('micronaut-projects/micronaut-old', { archived: true }),
    repository('micronaut-projects/micronaut-secret', { private: true }),
    repository('someone-else/repo')
  ] });
  const counts = await runGitHubScheduledWorkflow(snapshots, octokit, quiet);
  assert.equal(counts.dispatched, 1);
  assert.deepEqual(dispatched.map((call) => call.repo), ['micronaut-core']);
});

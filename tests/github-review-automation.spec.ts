import { strict as assert } from 'node:assert';
import test from 'node:test';

import {
  GITHUB_MARK_READY_DEFAULT_BASE_BRANCHES,
  markGitHubPullRequestReadyIfApproved,
  matchesGitHubMarkReadyBase,
  readGitHubAppVerdict,
  buildGitHubReviewArguments,
  clearGitHubReviewFileCache,
  describeGitHubReviewWork,
  collectGitHubReviewSweepTargets,
  GitHubReviewQueue,
  isGitHubSyncPullRequest,
  mergeGitHubSyncPullRequest,
  readGitHubChecksVerdict,
  normalizeGitHubReviewAutomationConfig,
  readGitHubReviewOutcome,
  resolveGitHubReviewHeadPullRequests,
  runGitHubReviewJob,
  runGitHubReviewScript,
  shadowGitHubReviewOutcome,
  type GitHubReviewOctokit,
  type GitHubReviewRunInput,
  type GitHubReviewRunResult
} from '../src/github-review-automation.ts';
import { GitHubRateLimitPausedError } from '../src/github-rate-limit.ts';

const SHA = 'd1142b3b108d5cd32e233c1356b6281e0a1fcd7d';
const config = normalizeGitHubReviewAutomationConfig({
  repositories: ['micronaut-projects/*'],
  scriptRef: SHA,
  typesafeApiKeyRef: 'secret-1'
})!;
const repository = { full_name: 'micronaut-projects/micronaut-core', private: false };

test('config needs repositories and a full commit SHA, and defaults to shadow mode', () => {
  assert.equal(config.mode, 'shadow');
  assert.equal(config.rulesRef, 'master');
  assert.equal(config.scriptRepository, 'micronaut-projects/micronaut-project-template');
  assert.deepEqual(config.commands, ['event', 'review', 'issue', 'automerge']);
  assert.throws(() => normalizeGitHubReviewAutomationConfig({ repositories: ['micronaut-projects/*'], scriptRef: 'master' }), /full commit SHA/);
  assert.throws(() => normalizeGitHubReviewAutomationConfig({ repositories: [], scriptRef: SHA }), /at least one/);
  assert.equal(normalizeGitHubReviewAutomationConfig(undefined), undefined);
  assert.equal(normalizeGitHubReviewAutomationConfig({
    repositories: ['micronaut-projects/*'], scriptRef: SHA, typesafeApiKeyRef: { type: 'secret_ref', secretId: 'secret-2' }
  })?.typesafeApiKeyRef, 'secret-2');
});

test('pull request events run the classification and the review policy, as the workflows did', () => {
  const pullRequest = { number: 5, state: 'open', draft: false };
  const opened = describeGitHubReviewWork(config, 'pull_request', { action: 'opened', repository, pull_request: pullRequest }, 'cliponaut');
  assert.deepEqual(opened?.jobs.map((job) => job.command), ['event', 'review']);

  const draft = describeGitHubReviewWork(config, 'pull_request', { action: 'opened', repository, pull_request: { ...pullRequest, draft: true } }, 'cliponaut');
  assert.deepEqual(draft?.jobs.map((job) => job.command), ['review']);

  const otherLabel = describeGitHubReviewWork(config, 'pull_request', {
    action: 'labeled', repository, pull_request: pullRequest, label: { name: 'type: bug' }
  }, 'cliponaut');
  assert.deepEqual(otherLabel?.jobs.map((job) => job.command), ['review']);

  for (const name of ['risk-tier: T1', 'ai-use: assisted', 'type: breaking', 'Type: Merge-Up']) {
    const work = describeGitHubReviewWork(config, 'pull_request', { action: 'unlabeled', repository, pull_request: pullRequest, label: { name } }, 'cliponaut');
    assert.deepEqual(work?.jobs.map((job) => job.command), ['event', 'review'], name);
  }

  const requested = describeGitHubReviewWork(config, 'pull_request', { action: 'review_requested', repository, pull_request: pullRequest }, 'cliponaut');
  assert.deepEqual(requested?.jobs.map((job) => job.command), ['review']);

  assert.equal(describeGitHubReviewWork(config, 'pull_request', { action: 'closed', repository, pull_request: pullRequest }, 'cliponaut'), undefined);
  assert.equal(describeGitHubReviewWork(config, 'pull_request', {
    action: 'opened', repository: { full_name: 'other/repo' }, pull_request: pullRequest
  }, 'cliponaut'), undefined);
  assert.equal(describeGitHubReviewWork(config, 'pull_request', {
    action: 'opened', repository: { ...repository, private: true }, pull_request: pullRequest
  }, 'cliponaut'), undefined);
});

test('the App\'s own reviews reclassify before the review policy runs', () => {
  const payload = { action: 'submitted', repository, pull_request: { number: 5 }, review: { user: { login: 'cliponaut[bot]' } } };
  assert.deepEqual(
    describeGitHubReviewWork(config, 'pull_request_review', payload, 'cliponaut')?.jobs,
    [{ command: 'event', repository: repository.full_name, number: 5, payload }, { command: 'review', repository: repository.full_name, number: 5 }]
  );
  const dismissed = { ...payload, action: 'dismissed' };
  assert.equal(describeGitHubReviewWork(config, 'pull_request_review', dismissed, 'cliponaut')?.jobs[0].command, 'event');
  const person = { ...payload, review: { user: { login: 'sdelamo' } } };
  assert.deepEqual(describeGitHubReviewWork(config, 'pull_request_review', person, 'cliponaut')?.jobs.map((job) => job.command), ['review']);
});

test('reviews, issues and finished checks of other apps are picked up; the App\'s own checks are not', () => {
  assert.deepEqual(
    describeGitHubReviewWork(config, 'pull_request_review', { action: 'submitted', repository, pull_request: { number: 5 } }, 'cliponaut')?.jobs,
    [{ command: 'review', repository: repository.full_name, number: 5 }]
  );
  assert.equal(
    describeGitHubReviewWork(config, 'issues', { action: 'opened', repository, issue: { number: 9 } }, 'cliponaut')?.jobs[0].command,
    'issue'
  );
  const suite = describeGitHubReviewWork(config, 'check_suite', {
    action: 'completed', repository, check_suite: { head_sha: 'abc', app: { slug: 'github-actions' }, pull_requests: [{ number: 5 }] }
  }, 'cliponaut');
  assert.deepEqual(suite?.head, { repository: repository.full_name, headSha: 'abc', pullRequestNumbers: [5] });
  assert.equal(describeGitHubReviewWork(config, 'check_run', {
    action: 'completed', repository, check_run: { head_sha: 'abc', app: { slug: 'cliponaut' }, pull_requests: [] }
  }, 'cliponaut'), undefined);
  assert.equal(describeGitHubReviewWork(config, 'status', { repository, sha: 'abc', state: 'pending' }, 'cliponaut'), undefined);
  assert.deepEqual(describeGitHubReviewWork(config, 'status', { repository, sha: 'abc', state: 'success' }, 'cliponaut')?.head?.pullRequestNumbers, []);
});

test('the outcome comes from the result file, else from the exit code and the ::error line', () => {
  assert.deepEqual(
    readGitHubReviewOutcome('event', 1, JSON.stringify({ conclusion: 'failure', title: 'Declared risk tier too low', summary: 'S' }), '', ''),
    { conclusion: 'failure', title: 'Declared risk tier too low', summary: 'S' }
  );
  const legacy = readGitHubReviewOutcome('review', 1, undefined, 'summary', '::error title=Missing reviews::T2 needs an owner');
  assert.equal(legacy.conclusion, 'failure');
  assert.equal(legacy.title, 'Missing reviews');
  assert.equal(readGitHubReviewOutcome('review', 0, 'not json', '', '').conclusion, 'success');

  const shadow = shadowGitHubReviewOutcome({ conclusion: 'failure', title: 'Missing reviews', summary: 'x' });
  assert.equal(shadow.conclusion, 'neutral');
  assert.match(shadow.title, /^Shadow, would fail: Missing reviews/);

  const waiting = readGitHubReviewOutcome('review', 1, JSON.stringify({ conclusion: 'pending', title: 'Review policy not met yet: waiting', summary: 'S' }), '', '');
  assert.equal(waiting.conclusion, 'pending');
  assert.equal(shadowGitHubReviewOutcome(waiting).conclusion, 'neutral');
  assert.match(shadowGitHubReviewOutcome(waiting).title, /^Shadow, would wait: /);
});

test('shadow mode never changes labels or asks for reviewers', () => {
  assert.ok(buildGitHubReviewArguments('event', 'shadow').includes('--dry-run'));
  assert.ok(buildGitHubReviewArguments('issue', 'shadow').includes('--dry-run'));
  assert.ok(!buildGitHubReviewArguments('review', 'shadow').includes('--request'));
  assert.ok(!buildGitHubReviewArguments('event', 'enforce').includes('--dry-run'));
  assert.ok(buildGitHubReviewArguments('review', 'enforce').includes('--request'));
});

// A stand-in for risk-tier.py: reports what it was given, and adds a label to the state's record.
const FAKE_SCRIPT = `
import json, os, sys
state = os.environ["RISK_TIER_STATE"]
labels_path = os.path.join(state, "labels.json")
labels = json.load(open(labels_path)) if os.path.exists(labels_path) else []
labels.append("risk-tier: T1")
json.dump(labels, open(labels_path, "w"))
seen = {
  "args": sys.argv[1:],
  "actor": os.environ.get("RISK_TIER_ACTOR"),
  "key": os.environ.get("TYPESAFE_API_KEY"),
  "secret_env": os.environ.get("SECRET_IN_WORKER"),
  "rules": os.path.isfile(".github/risk-tiers.toml"),
  "state_json": open(os.path.join(state, "state.json")).read() if os.path.exists(os.path.join(state, "state.json")) else None,
  "number": json.load(open(os.environ["GITHUB_EVENT_PATH"]))["pull_request"]["number"],
}
json.dump({"conclusion": "failure", "title": "Missing reviews", "summary": json.dumps(seen)}, open(os.environ["RISK_TIER_RESULT"], "w"))
sys.exit(1)
`;

test('the script runs with only the variables it reads, and its whole state directory is kept', async () => {
  process.env.SECRET_IN_WORKER = 'leak';
  try {
    const input: GitHubReviewRunInput = {
      command: 'review',
      mode: 'enforce',
      script: FAKE_SCRIPT,
      globalRules: '',
      baseFiles: { '.github/risk-tiers.toml': '', '../escape.toml': 'x' },
      event: { pull_request: { number: 5 } },
      repository: repository.full_name,
      token: 'token',
      typesafeApiKey: 'jev',
      appLogin: 'cliponaut[bot]',
      state: { 'state.json': '{"answer":1}', 'labels.json': '["ai-use: none"]', '../evil.json': '1' }
    };
    const first = await runGitHubReviewScript(input);
    assert.equal(first.exitCode, 1);
    assert.equal(first.outcome.conclusion, 'failure');
    const seen = JSON.parse(first.outcome.summary);
    assert.deepEqual(seen.args.slice(-2), ['review', '--request']);
    assert.equal(seen.actor, 'cliponaut[bot]');
    assert.equal(seen.key, 'jev');
    assert.equal(seen.secret_env, null);
    assert.equal(seen.rules, true);
    assert.equal(seen.state_json, '{"answer":1}');
    assert.equal(seen.number, 5);
    assert.deepEqual(first.state, { 'state.json': '{"answer":1}', 'labels.json': '["ai-use: none", "risk-tier: T1"]' });

    const shadow = await runGitHubReviewScript({ ...input, mode: 'shadow', state: first.state });
    assert.equal(shadow.outcome.conclusion, 'neutral');
    assert.deepEqual(JSON.parse(shadow.state!['labels.json']), ['ai-use: none', 'risk-tier: T1', 'risk-tier: T1']);
  } finally {
    delete process.env.SECRET_IN_WORKER;
  }
});

test('a script that cannot start gives a neutral check', async () => {
  const result = await runGitHubReviewScript({
    command: 'review', mode: 'enforce', script: '', globalRules: '', baseFiles: {}, event: {},
    repository: repository.full_name, token: 't', python: '/nonexistent/python3'
  });
  assert.equal(result.outcome.conclusion, 'neutral');
  assert.equal(result.outcome.title, 'The review automation could not run');
});

function fakeOctokit(
  files: Record<string, string>,
  pullRequest: Record<string, unknown>,
  ci: { runs?: unknown[]; statuses?: unknown[]; mergeError?: unknown; rules?: unknown[]; reviews?: unknown[]; graphqlError?: unknown } = {}
) {
  const graphqlCalls: Array<Record<string, unknown>> = [];
  const checks: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  const statusPosts: Array<Record<string, unknown>> = [];
  const comments: Array<{ action: string } & Record<string, unknown>> = [];
  const reads: string[] = [];
  const merges: Array<Record<string, unknown>> = [];
  const deletedRefs: string[] = [];
  const octokit: GitHubReviewOctokit = {
    graphql: (async (_query: string, variables?: Record<string, unknown>) => {
      if (ci.graphqlError) {
        throw ci.graphqlError;
      }
      graphqlCalls.push(variables ?? {});
      return {};
    }) as GitHubReviewOctokit['graphql'],
    rest: {
      pulls: {
        get: async () => ({ data: pullRequest }),
        listReviews: async () => ({ data: ci.reviews ?? [] }),
        merge: async (params) => {
          if (ci.mergeError) {
            throw ci.mergeError;
          }
          merges.push(params as unknown as Record<string, unknown>);
          return {};
        }
      },
      git: { deleteRef: async ({ ref }) => { deletedRefs.push(ref); return {}; } },
      issues: {
        get: async () => ({ data: { number: 9, state: 'open' } }),
        createComment: async (params) => {
          comments.push({ action: 'create', ...params });
          return { data: { id: 77, html_url: 'https://github.com/c/77' } };
        },
        updateComment: async (params) => { comments.push({ action: 'update', ...params }); return {}; },
        deleteComment: async (params) => { comments.push({ action: 'delete', ...params }); return {}; }
      },
      repos: {
        getContent: async ({ owner, repo, path, ref }) => {
          const key = `${owner}/${repo}@${ref ?? 'default'}:${path}`;
          reads.push(key);
          if (!(key in files)) {
            throw Object.assign(new Error('Not Found'), { status: 404 });
          }
          return { data: { type: 'file', content: Buffer.from(files[key]).toString('base64') } };
        },
        listPullRequestsAssociatedWithCommit: async () => ({
          data: [
            { number: 5, state: 'open', head: { sha: 'head' } },
            { number: 6, state: 'closed', head: { sha: 'head' } },
            { number: 7, state: 'open', head: { sha: 'other' } }
          ]
        }),
        getBranchRules: async () => ({ data: ci.rules ?? [] }),
        getCombinedStatusForRef: async () => ({ data: { statuses: ci.statuses ?? [] } }),
        createCommitStatus: async (params) => { statusPosts.push(params as unknown as Record<string, unknown>); return {}; }
      },
      checks: {
        listForRef: async (params) => ({
          data: { check_runs: (ci.runs ?? []).filter((run) => !params.check_name || (run as { name?: string }).name === params.check_name) }
        }),
        update: async (params) => { updates.push(params as unknown as Record<string, unknown>); return {}; },
        create: async (params) => { checks.push(params as unknown as Record<string, unknown>); return {}; }
      }
    }
  };
  return { octokit, checks, updates, statusPosts, comments, reads, merges, deletedRefs, graphqlCalls };
}

function reviewDeps(octokit: GitHubReviewOctokit, outcome: Record<string, unknown>, saved: Record<string, Record<string, string>> = {}, state?: Record<string, string>) {
  return {
    octokit,
    token: 'token',
    appLogin: 'cliponaut[bot]',
    logger: { info() {}, warn() {} },
    loadState: async () => state,
    saveState: async (key: string, value: Record<string, string>) => { saved[key] = value; },
    run: async () => ({ outcome: outcome as unknown as GitHubReviewRunResult['outcome'], exitCode: 0, stdout: '', stderr: '' })
  };
}

test('the review policy can be reported as a commit status, with a comment where the script asks for one', async () => {
  clearGitHubReviewFileCache();
  const template = 'micronaut-projects/micronaut-project-template';
  const files = {
    [`${template}@${SHA}:.github/scripts/risk-tier.py`]: 'script',
    [`${template}@master:.github/risk-tiers.global.toml`]: 'global'
  };
  const pull = { number: 5, state: 'open', html_url: 'https://github.com/pr/5', head: { sha: 'head' }, base: { sha: 'base' }, labels: [] };
  const statusConfig = { ...config, reviewReport: 'status' as const };
  const own = { slug: 'cliponaut' };
  const fake = fakeOctokit(files, pull, {
    runs: [
      { id: 1, name: 'review-policy', status: 'in_progress', app: own },
      { id: 2, name: 'review-policy', status: 'in_progress', app: { slug: 'github-actions' } }
    ]
  });
  const saved: Record<string, Record<string, string>> = {};
  await runGitHubReviewJob(statusConfig, { command: 'review', repository: repository.full_name, number: 5 }, reviewDeps(fake.octokit, {
    conclusion: 'pending',
    title: 'Review policy not met yet: T1 needs one approval from a maintainer',
    summary: 's',
    description: 'T1 needs one approval from a maintainer',
    comment: 'The review declaration says T0, but this pull request is T1.'
  }, saved));
  assert.equal(fake.checks.length, 0);
  assert.equal(fake.statusPosts.length, 1);
  assert.equal(fake.statusPosts[0].context, 'required-reviews');
  assert.equal(fake.statusPosts[0].state, 'pending');
  assert.equal(fake.statusPosts[0].description, 'T1 needs one approval from a maintainer');
  assert.equal(fake.statusPosts[0].target_url, 'https://github.com/c/77');
  assert.equal(fake.comments.length, 1);
  assert.equal(fake.comments[0].action, 'create');
  assert.ok(String(fake.comments[0].body).startsWith('<!-- cliponaut:review-policy -->'));
  assert.deepEqual(fake.updates.map((update) => [update.check_run_id, update.conclusion]), [[1, 'neutral']]);
  const kept = saved['micronaut-projects/micronaut-core#5'];
  assert.equal(JSON.parse(kept['review-comment.json']).id, 77);

  // The same comment and status are not posted again; a comment the script no longer wants is deleted.
  const again = fakeOctokit(files, pull, {
    statuses: [{ context: 'required-reviews', state: 'success', description: 'Reviews done', target_url: 'https://github.com/pr/5' }]
  });
  const savedAgain: Record<string, Record<string, string>> = {};
  await runGitHubReviewJob(statusConfig, { command: 'review', repository: repository.full_name, number: 5 }, reviewDeps(again.octokit, {
    conclusion: 'success', title: 'Review policy met', summary: 's', description: 'Reviews done', comment: null
  }, savedAgain, kept));
  assert.deepEqual(again.comments.map((comment) => [comment.action, comment.comment_id]), [['delete', 77]]);
  assert.equal(again.statusPosts.length, 0);
  assert.equal(savedAgain['micronaut-projects/micronaut-core#5']['review-comment.json'], undefined);
});

test('in both mode the review policy is posted as the check and the status', async () => {
  clearGitHubReviewFileCache();
  const template = 'micronaut-projects/micronaut-project-template';
  const fake = fakeOctokit({
    [`${template}@${SHA}:.github/scripts/risk-tier.py`]: 'script',
    [`${template}@master:.github/risk-tiers.global.toml`]: 'global'
  }, { number: 5, state: 'open', head: { sha: 'head' }, base: { sha: 'base' }, labels: [] });
  await runGitHubReviewJob({ ...config, reviewReport: 'both' }, { command: 'review', repository: repository.full_name, number: 5 },
    reviewDeps(fake.octokit, { conclusion: 'success', title: 'Review policy met', summary: 's' }));
  assert.equal(fake.checks.length, 1);
  assert.equal(fake.statusPosts.length, 1);
  assert.equal(fake.statusPosts[0].state, 'success');
  assert.equal(fake.statusPosts[0].description, 'Review policy met');
  assert.equal(fake.comments.length, 0);
});

test('the sweep lists the open pull requests of the covered repositories, page by page', async () => {
  const queries: string[] = [];
  const page1 = Array.from({ length: 100 }, (_, index) => ({ number: index + 1, repository_url: 'https://api.github.com/repos/micronaut-projects/micronaut-core' }));
  const targets = await collectGitHubReviewSweepTargets({ ...config, repositories: ['micronaut-projects/micronaut-core'] }, async (query, page) => {
    queries.push(`${query}|${page}`);
    return page === 1 ? page1 : [
      { number: 101, repository_url: 'https://api.github.com/repos/micronaut-projects/micronaut-core' },
      { number: 7, repository_url: 'https://api.github.com/repos/micronaut-projects/micronaut-data' }
    ];
  });
  assert.deepEqual(queries, ['is:pr is:open archived:false user:micronaut-projects is:public|1', 'is:pr is:open archived:false user:micronaut-projects is:public|2']);
  assert.equal(targets.length, 101);
  assert.ok(targets.every((target) => target.repository === 'micronaut-projects/micronaut-core'));
});

test('the sweep goes past the search\'s 1000 results with a query for older pull requests', async () => {
  const queries: string[] = [];
  const core = 'https://api.github.com/repos/micronaut-projects/micronaut-core';
  // 1250 open pull requests, newest first, created one second apart.
  const all = Array.from({ length: 1250 }, (_, index) => ({
    number: 1250 - index,
    repository_url: core,
    created_at: new Date(Date.UTC(2026, 0, 1) + (1250 - index) * 1000).toISOString().replace('.000Z', 'Z')
  }));
  const targets = await collectGitHubReviewSweepTargets({ ...config, repositories: ['micronaut-projects/micronaut-core'] }, async (query, page) => {
    queries.push(`${query}|${page}`);
    const upTo = /created:<=(\S+)/.exec(query)?.[1];
    const window = upTo ? all.filter((item) => item.created_at <= upTo) : all;
    return window.slice((page - 1) * 100, page * 100);
  });
  assert.equal(targets.length, 1250);
  assert.equal(queries.length, 13);
  assert.equal(queries[10], `is:pr is:open archived:false user:micronaut-projects is:public created:<=${all[999].created_at}|1`);
});

test('the sweep stops when a full window does not reach older pull requests', async () => {
  let calls = 0;
  const same = Array.from({ length: 100 }, (_, index) => ({
    number: index + 1, repository_url: 'https://api.github.com/repos/micronaut-projects/micronaut-core', created_at: '2026-01-01T00:00:00Z'
  }));
  await collectGitHubReviewSweepTargets({ ...config, repositories: ['micronaut-projects/micronaut-core'] }, async () => {
    calls += 1;
    return same;
  });
  assert.equal(calls, 20);
});

test('the outcome carries the status line and the comment the review command asks for', () => {
  const outcome = readGitHubReviewOutcome('review', 1, JSON.stringify({ conclusion: 'pending', title: 'T', summary: 'S', description: 'D', comment: null }), '', '');
  assert.equal(outcome.description, 'D');
  assert.equal(outcome.comment, null);
  assert.equal('comment' in readGitHubReviewOutcome('review', 0, JSON.stringify({ conclusion: 'success', title: 'T', summary: 'S' }), '', ''), false);
});

test('the App\'s own review status does not run the policy again', () => {
  assert.equal(describeGitHubReviewWork({ ...config, mode: 'enforce' }, 'status',
    { repository, sha: 'head', state: 'success', context: 'required-reviews' }, 'cliponaut'), undefined);
});

test('the classification posts no check and retires the App\'s open or failed risk-tier runs on the head', async () => {
  clearGitHubReviewFileCache();
  const template = 'micronaut-projects/micronaut-project-template';
  const own = { slug: 'cliponaut' };
  const { octokit, checks, updates } = fakeOctokit({
    [`${template}@${SHA}:.github/scripts/risk-tier.py`]: 'script',
    [`${template}@master:.github/risk-tiers.global.toml`]: 'global'
  }, { number: 5, state: 'open', head: { sha: 'head' }, base: { sha: 'base' }, labels: [] }, {
    runs: [
      { id: 1, name: 'risk-tier', status: 'completed', conclusion: 'failure', app: own },
      { id: 2, name: 'risk-tier', status: 'in_progress', app: own },
      { id: 3, name: 'risk-tier', status: 'completed', conclusion: 'success', app: own },
      { id: 4, name: 'risk-tier', status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } },
      { id: 5, name: 'build', status: 'completed', conclusion: 'failure', app: own }
    ]
  });
  const outcome = await runGitHubReviewJob(config, { command: 'event', repository: repository.full_name, number: 5, payload: { action: 'synchronize' } }, {
    octokit,
    token: 'token',
    appLogin: 'cliponaut[bot]',
    logger: { info() {}, warn() {} },
    loadState: async () => undefined,
    saveState: async () => {},
    run: async () => ({ outcome: { conclusion: 'success', title: 'Risk tier T1', summary: 's' }, exitCode: 0, stdout: '', stderr: '' })
  });
  assert.equal(outcome?.title, 'Risk tier T1');
  assert.equal(checks.length, 0);
  assert.deepEqual(updates.map((update) => update.check_run_id), [1, 2]);
  assert.equal(updates[0].conclusion, 'neutral');
  assert.equal((updates[0].output as Record<string, unknown>).title, 'Replaced by review-policy');
});

test('a review run retires the App\'s failed risk-tier runs on the head too', async () => {
  clearGitHubReviewFileCache();
  const template = 'micronaut-projects/micronaut-project-template';
  const own = { slug: 'cliponaut' };
  const { octokit, checks, updates } = fakeOctokit({
    [`${template}@${SHA}:.github/scripts/risk-tier.py`]: 'script',
    [`${template}@master:.github/risk-tiers.global.toml`]: 'global'
  }, { number: 5, state: 'open', head: { sha: 'head' }, base: { sha: 'base' }, labels: [] }, {
    runs: [{ id: 1, name: 'risk-tier', status: 'completed', conclusion: 'failure', app: own }]
  });
  await runGitHubReviewJob(config, { command: 'review', repository: repository.full_name, number: 5 }, {
    octokit,
    token: 'token',
    appLogin: 'cliponaut[bot]',
    logger: { info() {}, warn() {} },
    loadState: async () => undefined,
    saveState: async () => {},
    run: async () => ({ outcome: { conclusion: 'pending', title: 'T1 needs one approval', summary: 's' }, exitCode: 0, stdout: '', stderr: '' })
  });
  assert.equal(checks.length, 1);
  assert.deepEqual(updates.map((update) => update.check_run_id), [1]);
  assert.equal((updates[0].output as Record<string, unknown>).title, 'Replaced by review-policy');
});

test('a job reads the pinned script, the live rules and the base branch files, keeps state and posts a check', async () => {
  clearGitHubReviewFileCache();
  const template = 'micronaut-projects/micronaut-project-template';
  const { octokit, checks, reads } = fakeOctokit({
    [`${template}@${SHA}:.github/scripts/risk-tier.py`]: 'script',
    [`${template}@master:.github/risk-tiers.global.toml`]: 'global',
    'micronaut-projects/micronaut-core@base:.github/CODEOWNERS': '* @owner'
  }, { number: 5, state: 'open', head: { sha: 'head' }, base: { sha: 'base' }, labels: [] });
  const saved: Record<string, Record<string, string>> = {};
  let input: GitHubReviewRunInput | undefined;
  const outcome = await runGitHubReviewJob(config, { command: 'review', repository: repository.full_name, number: 5 }, {
    octokit,
    token: 'token',
    appLogin: 'cliponaut[bot]',
    logger: { info() {}, warn() {} },
    loadState: async () => ({ 'labels.json': '[]' }),
    saveState: async (key, state) => { saved[key] = state; },
    run: async (given) => {
      input = given;
      return { outcome: { conclusion: 'neutral', title: 'Shadow, would fail: x', summary: 's' }, exitCode: 1, state: { 'labels.json': '["a"]' }, stdout: '', stderr: '' };
    }
  });
  assert.equal(outcome?.conclusion, 'neutral');
  assert.equal(input?.script, 'script');
  assert.equal(input?.globalRules, 'global');
  assert.deepEqual(input?.baseFiles, { '.github/CODEOWNERS': '* @owner' });
  assert.deepEqual(input?.state, { 'labels.json': '[]' });
  assert.equal((input?.event.pull_request as Record<string, unknown>).number, 5);
  assert.deepEqual(saved, { 'micronaut-projects/micronaut-core#5': { 'labels.json': '["a"]' } });
  assert.equal(checks.length, 1);
  assert.equal(checks[0].name, 'review-policy');
  assert.equal(checks[0].head_sha, 'head');
  assert.equal(checks[0].status, 'completed');
  assert.equal(checks[0].conclusion, 'neutral');
  assert.ok(reads.includes(`${template}@${SHA}:.github/scripts/risk-tier.py`));
});

test('an unmet review policy leaves the check in progress instead of failing it', async () => {
  clearGitHubReviewFileCache();
  const template = 'micronaut-projects/micronaut-project-template';
  const { octokit, checks } = fakeOctokit({
    [`${template}@${SHA}:.github/scripts/risk-tier.py`]: 'script',
    [`${template}@master:.github/risk-tiers.global.toml`]: 'global'
  }, { number: 5, state: 'open', head: { sha: 'head' }, base: { sha: 'base' }, labels: [] });
  const outcome = await runGitHubReviewJob(config, { command: 'review', repository: repository.full_name, number: 5 }, {
    octokit,
    token: 'token',
    appLogin: 'cliponaut[bot]',
    logger: { info() {}, warn() {} },
    loadState: async () => ({}),
    saveState: async () => {},
    run: async () => ({ outcome: { conclusion: 'pending', title: 'Review policy not met yet: waiting for the AI reviewer', summary: 's' }, exitCode: 1, state: {}, stdout: '', stderr: '' })
  });
  assert.equal(outcome?.conclusion, 'pending');
  assert.equal(checks.length, 1);
  assert.equal(checks[0].status, 'in_progress');
  assert.equal(checks[0].conclusion, undefined);
  assert.equal(checks[0].completed_at, undefined);
  assert.equal((checks[0].output as Record<string, unknown>).title, 'Review policy not met yet: waiting for the AI reviewer');
});

test('a run that a GitHub rate limit stopped posts no check and asks to run again after the reset', async () => {
  clearGitHubReviewFileCache();
  const template = 'micronaut-projects/micronaut-project-template';
  const { octokit, checks } = fakeOctokit({
    [`${template}@${SHA}:.github/scripts/risk-tier.py`]: 'script',
    [`${template}@master:.github/risk-tiers.global.toml`]: 'global'
  }, { number: 5, state: 'open', head: { sha: 'head' }, base: { sha: 'base' }, labels: [] });
  await assert.rejects(runGitHubReviewJob(config, { command: 'review', repository: repository.full_name, number: 5 }, {
    octokit, token: 't', logger: { info() {}, warn() {} }, loadState: async () => undefined, saveState: async () => {},
    run: async () => ({
      outcome: { conclusion: 'failure', title: 'x', summary: 's' }, exitCode: 1, stdout: '',
      stderr: '::error::GitHub API rate limit reached (HTTP 403); it resets at 2099-01-01T00:00:00Z'
    })
  }), (error: unknown) => error instanceof GitHubRateLimitPausedError && error.resetAt === Date.parse('2099-01-01T00:00:00Z'));
  assert.equal(checks.length, 0);
});

test('closed pull requests are skipped and a commit\'s open pull requests are found', async () => {
  clearGitHubReviewFileCache();
  const { octokit, checks } = fakeOctokit({}, { number: 5, state: 'closed' });
  const outcome = await runGitHubReviewJob(config, { command: 'review', repository: repository.full_name, number: 5 }, {
    octokit, token: 't', logger: { info() {}, warn() {} }, loadState: async () => undefined, saveState: async () => {},
    run: async () => { throw new Error('must not run'); }
  });
  assert.equal(outcome, undefined);
  assert.equal(checks.length, 0);
  assert.deepEqual(await resolveGitHubReviewHeadPullRequests(octokit, { repository: repository.full_name, headSha: 'head', pullRequestNumbers: [] }), [5]);
  assert.deepEqual(await resolveGitHubReviewHeadPullRequests(octokit, { repository: repository.full_name, headSha: 'head', pullRequestNumbers: [3] }), [3]);
});

test('a burst of jobs for one key costs at most two runs', async () => {
  const queue = new GitHubReviewQueue(1, 0);
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  queue.enqueue('a', async () => { runs += 1; await gate; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  for (let index = 0; index < 5; index += 1) {
    queue.enqueue('a', async () => { runs += 1; });
  }
  release();
  await queue.idle();
  assert.equal(runs, 2);
});

const syncConfig = normalizeGitHubReviewAutomationConfig({
  repositories: ['micronaut-projects/*'],
  scriptRef: SHA,
  mode: 'enforce',
  syncMerge: { authors: ['micronaut-build'], headPrefix: 'sync-files-' }
})!;
const syncPullRequest = {
  number: 8,
  state: 'open',
  draft: false,
  user: { login: 'micronaut-build' },
  head: { sha: 'head', ref: 'sync-files-123', repo: { full_name: 'micronaut-projects/micronaut-core' } },
  base: { sha: 'base', ref: '5.0.x', repo: { full_name: 'micronaut-projects/micronaut-core' } }
};
const quietDeps = (octokit: GitHubReviewOctokit) => ({
  octokit, token: 't', logger: { info() {}, warn() {} }, loadState: async () => undefined, saveState: async () => {}
});

test('only sync pull requests from a sync author and branch of the same repository count', () => {
  assert.throws(() => normalizeGitHubReviewAutomationConfig({ repositories: ['a/*'], scriptRef: SHA, syncMerge: { authors: [] } }), /syncMerge/);
  assert.equal(syncConfig.syncMerge?.mergeMethod, 'squash');
  assert.ok(isGitHubSyncPullRequest(syncConfig.syncMerge!, syncPullRequest));
  assert.ok(!isGitHubSyncPullRequest(syncConfig.syncMerge!, { ...syncPullRequest, user: { login: 'someone' } }));
  assert.ok(!isGitHubSyncPullRequest(syncConfig.syncMerge!, { ...syncPullRequest, draft: true }));
  assert.ok(!isGitHubSyncPullRequest(syncConfig.syncMerge!, { ...syncPullRequest, head: { ...syncPullRequest.head, ref: 'feature' } }));
  assert.ok(!isGitHubSyncPullRequest(syncConfig.syncMerge!, {
    ...syncPullRequest, head: { ...syncPullRequest.head, repo: { full_name: 'fork/micronaut-core' } }
  }));
});

test('checks pass only when the newest run of every check and every status passed', () => {
  const run = (id: number, name: string, conclusion: string | null, status = 'completed', app = 1) => ({ id, name, conclusion, status, app: { id: app } });
  assert.equal(readGitHubChecksVerdict([], []).state, 'waiting');
  assert.equal(readGitHubChecksVerdict([run(1, 'build', 'failure'), run(2, 'build', 'success')], []).state, 'passed');
  assert.equal(readGitHubChecksVerdict([run(1, 'build', 'success'), run(2, 'build', 'failure', 'completed', 2)], []).state, 'failed');
  assert.equal(readGitHubChecksVerdict([run(1, 'build', null, 'in_progress')], []).state, 'waiting');
  assert.equal(readGitHubChecksVerdict([run(1, 'build', 'neutral')], [{ context: 'license/cla', state: 'pending' }]).state, 'waiting');
  assert.equal(readGitHubChecksVerdict([run(1, 'build', 'skipped')], [{ context: 'license/cla', state: 'error' }]).state, 'failed');
});

test('a green sync pull request is merged at its head and its branch deleted; shadow mode only logs', async () => {
  const green = { runs: [{ id: 1, name: 'Java CI passed', status: 'completed', conclusion: 'success', app: { id: 15368 } }], statuses: [{ context: 'license/cla', state: 'success' }] };
  const merged = fakeOctokit({}, syncPullRequest, green);
  assert.equal(await mergeGitHubSyncPullRequest(syncConfig, 'micronaut-projects/micronaut-core', syncPullRequest, quietDeps(merged.octokit)), 'merged');
  assert.deepEqual(merged.merges.map((merge) => [merge.pull_number, merge.sha, merge.merge_method]), [[8, 'head', 'squash']]);
  assert.deepEqual(merged.deletedRefs, ['heads/sync-files-123']);

  const shadow = fakeOctokit({}, syncPullRequest, green);
  assert.equal(await mergeGitHubSyncPullRequest({ ...syncConfig, mode: 'shadow' }, 'micronaut-projects/micronaut-core', syncPullRequest, quietDeps(shadow.octokit)), 'would merge');
  assert.equal(shadow.merges.length, 0);

  const red = fakeOctokit({}, syncPullRequest, { runs: [{ id: 1, name: 'Java CI passed', status: 'completed', conclusion: 'failure', app: { id: 1 } }] });
  assert.equal(await mergeGitHubSyncPullRequest(syncConfig, 'micronaut-projects/micronaut-core', syncPullRequest, quietDeps(red.octokit)), 'left open');
  assert.equal(red.merges.length, 0);

  const refused = fakeOctokit({}, syncPullRequest, { ...green, mergeError: Object.assign(new Error('Required status check is expected'), { status: 405 }) });
  assert.equal(await mergeGitHubSyncPullRequest(syncConfig, 'micronaut-projects/micronaut-core', syncPullRequest, quietDeps(refused.octokit)), 'left open');
  assert.deepEqual(refused.deletedRefs, []);
});

test('with required checks on the base branch, only those decide', async () => {
  const run = (id: number, name: string, conclusion: string, app: number) => ({ id, name, conclusion, status: 'completed', app: { id: app } });
  const required = [{ context: 'Java CI passed', integrationId: 15368 }, { context: 'license/cla' }];
  assert.equal(readGitHubChecksVerdict([run(1, 'Java CI passed', 'success', 15368), run(2, 'sonar', 'failure', 9)],
    [{ context: 'license/cla', state: 'success' }], required).state, 'passed');
  assert.equal(readGitHubChecksVerdict([run(1, 'Java CI passed', 'success', 99)], [{ context: 'license/cla', state: 'success' }], required).state, 'waiting');
  assert.equal(readGitHubChecksVerdict([run(1, 'Java CI passed', 'failure', 15368)], [], required).state, 'failed');
  // A stale failed run of the same name from another app (an old workflow) makes GitHub refuse the merge.
  const pinned = [{ context: 'review-policy', integrationId: 5956191 }];
  const shadowed = readGitHubChecksVerdict([run(1, 'review-policy', 'failure', 15368), run(2, 'review-policy', 'success', 5956191)], [], pinned);
  assert.equal(shadowed.state, 'failed');
  assert.match(shadowed.reason, /another app/);
  assert.equal(readGitHubChecksVerdict([run(1, 'review-policy', 'skipped', 15368), run(2, 'review-policy', 'success', 5956191)], [], pinned).state, 'passed');

  const rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Java CI passed', integration_id: 15368 }] } }];
  const merged = fakeOctokit({}, syncPullRequest, { rules, runs: [run(1, 'Java CI passed', 'success', 15368), run(2, 'sonar', 'failure', 9)] });
  assert.equal(await mergeGitHubSyncPullRequest(syncConfig, 'micronaut-projects/micronaut-core', syncPullRequest, quietDeps(merged.octokit)), 'merged');
});

test('a T0 pull request runs the script\'s automerge for itself after its review check', async () => {
  clearGitHubReviewFileCache();
  const template = 'micronaut-projects/micronaut-project-template';
  const enforce = normalizeGitHubReviewAutomationConfig({ repositories: ['micronaut-projects/*'], scriptRef: SHA, mode: 'enforce' })!;
  const { octokit } = fakeOctokit({
    [`${template}@${SHA}:.github/scripts/risk-tier.py`]: 'script',
    [`${template}@master:.github/risk-tiers.global.toml`]: 'global'
  }, { number: 5, state: 'open', head: { sha: 'head' }, base: { sha: 'base' }, labels: [{ name: 'risk-tier: T0' }] });
  const commands: Array<[string, number | undefined, Record<string, string> | undefined]> = [];
  await runGitHubReviewJob(enforce, { command: 'review', repository: repository.full_name, number: 5 }, {
    ...quietDeps(octokit),
    loadState: async () => ({ 'labels.json': '["risk-tier: T0"]' }),
    run: async (given) => {
      commands.push([given.command, given.number, given.state]);
      return { outcome: { conclusion: 'success', title: 'ok', summary: 'merged' }, exitCode: 0, stdout: '', stderr: '' };
    }
  });
  assert.deepEqual(commands, [
    ['review', undefined, { 'labels.json': '["risk-tier: T0"]' }],
    ['automerge', 5, { 'labels.json': '["risk-tier: T0"]' }]
  ]);
  assert.deepEqual(buildGitHubReviewArguments('automerge', 'enforce', 'micronaut-projects/micronaut-core', 5).slice(-7),
    ['automerge', '--owner', 'micronaut-projects', '--repository', 'micronaut-core', '--number', '5']);
  assert.ok(buildGitHubReviewArguments('automerge', 'shadow', 'micronaut-projects/micronaut-core', 5).includes('--dry-run'));
});

function draft(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 5, state: 'open', draft: true, node_id: 'PR_node', head: { sha: 'head' }, base: { sha: 'base', ref: '4.10.x' },
    labels: [], ...overrides
  };
}

const markReadyDeps = (octokit: GitHubReviewOctokit, logs: string[] = []) => ({
  octokit,
  token: 'token',
  appLogin: 'cliponaut[bot]',
  logger: { info: (message: string) => { logs.push(message); }, warn: (message: string) => { logs.push(message); } },
  loadState: async () => undefined,
  saveState: async () => {}
});

test('markReady is optional and defaults to shadow on release branches', () => {
  const base = { repositories: ['micronaut-projects/*'], scriptRef: SHA };
  assert.equal(normalizeGitHubReviewAutomationConfig(base)?.markReady, undefined);
  assert.deepEqual(normalizeGitHubReviewAutomationConfig({ ...base, markReady: {} })?.markReady,
    { mode: 'shadow', baseBranches: ['master', 'main', '[0-9]+\\.[0-9]+\\.x'] });
  assert.equal(normalizeGitHubReviewAutomationConfig({ ...base, markReady: { mode: 'enforce' } })?.markReady?.mode, 'enforce');
  assert.throws(() => normalizeGitHubReviewAutomationConfig({ ...base, markReady: { baseBranches: ['('] } }), /not a valid regular expression/);
});

test('the base branch patterns match release branches only', () => {
  const config = { mode: 'enforce' as const, baseBranches: GITHUB_MARK_READY_DEFAULT_BASE_BRANCHES };
  for (const branch of ['master', 'main', '4.10.x', '10.0.x']) {
    assert.equal(matchesGitHubMarkReadyBase(config, branch), true, branch);
  }
  for (const branch of ['stack/02-common-tags', 'python/x', 'claude/dev-reload', '4.10.x-fix', 'xmaster', undefined]) {
    assert.equal(matchesGitHubMarkReadyBase(config, branch), false, String(branch));
  }
});

test('the App verdict is its last approval or change request; comments do not count, a dismissal takes it back', () => {
  const app = (state: string, commit = 'c') => ({ user: { login: 'cliponaut[bot]' }, state, commit_id: commit });
  assert.deepEqual(readGitHubAppVerdict([app('CHANGES_REQUESTED', 'a'), app('APPROVED', 'b'), app('COMMENTED', 'c')], 'cliponaut[bot]'),
    { state: 'APPROVED', commitId: 'b' });
  assert.deepEqual(readGitHubAppVerdict([app('APPROVED', 'a'), app('CHANGES_REQUESTED', 'b')], 'cliponaut[bot]'),
    { state: 'CHANGES_REQUESTED', commitId: 'b' });
  assert.equal(readGitHubAppVerdict([app('APPROVED', 'a'), app('DISMISSED', 'a')], 'cliponaut[bot]'), undefined);
  assert.equal(readGitHubAppVerdict([{ user: { login: 'someone' }, state: 'APPROVED', commit_id: 'a' }], 'cliponaut[bot]'), undefined);
});

test('a draft whose head the App approved is marked ready on a release branch', async () => {
  const { octokit, graphqlCalls } = fakeOctokit({}, {}, {
    reviews: [{ user: { login: 'cliponaut[bot]' }, state: 'APPROVED', commit_id: 'head' }]
  });
  const result = await markGitHubPullRequestReadyIfApproved({ mode: 'enforce', baseBranches: GITHUB_MARK_READY_DEFAULT_BASE_BRANCHES },
    'micronaut-projects/micronaut-core', draft(), markReadyDeps(octokit));
  assert.equal(result, 'marked ready');
  assert.deepEqual(graphqlCalls, [{ pullRequestId: 'PR_node' }]);
});

test('shadow mode only logs; stacked drafts, older approvals and change requests stay drafts', async () => {
  const approvedHead = [{ user: { login: 'cliponaut[bot]' }, state: 'APPROVED', commit_id: 'head' }];
  const config = { mode: 'enforce' as const, baseBranches: GITHUB_MARK_READY_DEFAULT_BASE_BRANCHES };
  const cases: Array<[string, Record<string, unknown>, unknown[], string, 'shadow' | 'enforce']> = [
    ['shadow', draft(), approvedHead, 'would mark ready', 'shadow'],
    ['stacked', draft({ base: { sha: 'base', ref: 'stack/02-common-tags' } }), approvedHead, 'stacked', 'enforce'],
    ['older commit', draft(), [{ user: { login: 'cliponaut[bot]' }, state: 'APPROVED', commit_id: 'older' }], 'not approved', 'enforce'],
    ['changes requested', draft(), [...approvedHead, { user: { login: 'cliponaut[bot]' }, state: 'CHANGES_REQUESTED', commit_id: 'head' }], 'not approved', 'enforce'],
    ['not a draft', draft({ draft: false }), approvedHead, 'skipped', 'enforce']
  ];
  for (const [name, pullRequest, reviews, expected, mode] of cases) {
    const { octokit, graphqlCalls } = fakeOctokit({}, {}, { reviews });
    const result = await markGitHubPullRequestReadyIfApproved({ ...config, mode }, 'micronaut-projects/micronaut-core', pullRequest, markReadyDeps(octokit));
    assert.equal(result, expected, name);
    assert.equal(graphqlCalls.length, 0, name);
  }
});

test('a draft whose head the App gave up on is marked ready, unless it asked for changes on that head', async () => {
  const config = { mode: 'enforce' as const, baseBranches: GITHUB_MARK_READY_DEFAULT_BASE_BRANCHES };
  const gaveUp = { user: { login: 'cliponaut[bot]' }, state: 'COMMENTED', commit_id: 'head',
    body: 'AI review could not finish: this pull request had its 4 AI reviews, so a maintainer decides.' };
  const cases: Array<[string, unknown[], string]> = [
    ['budget used after approvals of older commits', [{ user: { login: 'cliponaut[bot]' }, state: 'APPROVED', commit_id: 'older' }, gaveUp], 'marked ready'],
    ['gave up after a change request on an older commit', [{ user: { login: 'cliponaut[bot]' }, state: 'CHANGES_REQUESTED', commit_id: 'older' }, gaveUp], 'marked ready'],
    ['changes requested on the head', [gaveUp, { user: { login: 'cliponaut[bot]' }, state: 'CHANGES_REQUESTED', commit_id: 'head' }], 'not approved'],
    ['gave up on an older commit', [{ ...gaveUp, commit_id: 'older' }], 'not approved'],
    ['an ordinary comment', [{ ...gaveUp, body: 'Thanks, fixed.' }], 'not approved'],
    ['someone else', [{ ...gaveUp, user: { login: 'someone' } }], 'not approved']
  ];
  for (const [name, reviews, expected] of cases) {
    const { octokit, graphqlCalls } = fakeOctokit({}, {}, { reviews });
    const result = await markGitHubPullRequestReadyIfApproved(config, 'micronaut-projects/micronaut-core', draft(), markReadyDeps(octokit));
    assert.equal(result, expected, name);
    assert.equal(graphqlCalls.length, expected === 'marked ready' ? 1 : 0, name);
  }
});

test('a refused mark-ready call leaves the draft and is logged', async () => {
  const logs: string[] = [];
  const { octokit } = fakeOctokit({}, {}, {
    reviews: [{ user: { login: 'cliponaut[bot]' }, state: 'APPROVED', commit_id: 'head' }],
    graphqlError: new Error('Resource not accessible by integration')
  });
  const result = await markGitHubPullRequestReadyIfApproved({ mode: 'enforce', baseBranches: GITHUB_MARK_READY_DEFAULT_BASE_BRANCHES },
    'micronaut-projects/micronaut-core', draft(), markReadyDeps(octokit, logs));
  assert.equal(result, 'skipped');
  assert.match(logs.join('\n'), /stays a draft/);
});

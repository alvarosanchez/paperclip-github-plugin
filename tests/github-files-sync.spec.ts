import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isGitHubFilesSyncDue,
  normalizeGitHubFilesSyncConfig,
  parseGitHubFilesSyncManifest,
  planGitHubFilesSync,
  syncGitHubRepositoryFiles,
  type GitHubFilesSyncOctokit,
  type GitHubFilesSyncTemplate,
  type GitHubTree
} from '../src/github-files-sync.ts';

const quiet = { info: () => undefined, warn: () => undefined };
const manifest = parseGitHubFilesSyncManifest(JSON.stringify({
  repositories: ['micronaut-core'],
  workflows: { directory: '.github/workflows', exclude: ['files-sync.yml', '.rsync-filter'] },
  files: ['gradlew', 'MAINTAINING.md', '.github/renovate.json'],
  mirror: ['.agents/skills'],
  remove: ['.github/workflows/risk-tier.yml', '.github/stale.yml'],
  pullRequest: { branchPrefix: 'sync-files-', commitMessage: 'Update common files', title: '[{repository}] Update common files for branch {branch}', labels: ['relates-to: build'] }
}));

const tree = (entries: Record<string, string>): GitHubTree =>
  new Map(Object.entries(entries).map(([path, sha]) => [path, { sha, mode: path === 'gradlew' ? '100755' : '100644' }]));

const template = tree({
  '.github/workflows/gradle.yml': 'g2',
  '.github/workflows/files-sync.yml': 'fs',
  '.github/workflows/.rsync-filter': 'rf',
  'gradlew': 'w2',
  'MAINTAINING.md': 'm2',
  '.github/renovate.json': 'r1',
  '.agents/skills/coding/SKILL.md': 's2',
  '.agents/skills/docs/SKILL.md': 'd1',
  'README.md': 'readme'
});

test('the config and the manifest are validated', () => {
  assert.equal(normalizeGitHubFilesSyncConfig({ templateRepository: 'o/t' })?.mode, 'shadow');
  assert.equal(normalizeGitHubFilesSyncConfig({ templateRepository: 'o/t' })?.manifestPath, '.github/files-sync.json');
  assert.throws(() => normalizeGitHubFilesSyncConfig({ templateRepository: 'nope' }), /owner\/repo/);
  assert.throws(() => normalizeGitHubFilesSyncConfig({ templateRepository: 'o/t', manifestPath: '../x' }), /relative/);
  assert.throws(() => parseGitHubFilesSyncManifest(JSON.stringify({ repositories: ['a'], workflows: { directory: '.github/workflows' }, files: ['../etc'], pullRequest: { branchPrefix: 'sync-' } })), /files/);
  assert.equal(manifest.labels[0], 'relates-to: build');
});

test('the plan copies workflows but the excluded ones, listed and mirrored files, honours locks, deletes and removes', () => {
  const target = tree({
    '.github/workflows/gradle.yml': 'g1',
    '.github/workflows/risk-tier.yml': 'old',
    '.github/workflows/own.yml': 'mine',
    'gradlew': 'w2',
    'MAINTAINING.md': 'local',
    'MAINTAINING.md.lock': 'x',
    '.agents/skills/coding/SKILL.md': 's1',
    '.agents/skills/gone/SKILL.md': 'g',
    '.agents/skills/local/SKILL.md': 'l',
    '.agents/skills/local/SKILL.md.lock': 'x',
    'README.md': 'theirs'
  });
  const plan = planGitHubFilesSync(manifest, template, target);
  assert.deepEqual(plan.map((change) => [change.path, change.source?.sha ?? 'delete']), [
    ['.agents/skills/coding/SKILL.md', 's2'],
    ['.agents/skills/docs/SKILL.md', 'd1'],
    ['.agents/skills/gone/SKILL.md', 'delete'],
    ['.github/renovate.json', 'r1'],
    ['.github/workflows/gradle.yml', 'g2'],
    ['.github/workflows/risk-tier.yml', 'delete']
  ]);
  // Nothing left to do once the target matches.
  const synced = new Map(target);
  for (const change of plan) {
    if (change.source) {
      synced.set(change.path, change.source);
    } else {
      synced.delete(change.path);
    }
  }
  assert.deepEqual(planGitHubFilesSync(manifest, template, synced), []);
});

test('a mode change alone is a change', () => {
  const target = tree({ 'gradlew': 'w2' });
  target.set('gradlew', { sha: 'w2', mode: '100644' });
  assert.deepEqual(planGitHubFilesSync({ ...manifest, mirror: [], workflows: { directory: 'none', exclude: [] } }, template, target)
    .map((change) => [change.path, change.source?.mode]), [['.github/renovate.json', '100644'], ['gradlew', '100755'], ['MAINTAINING.md', '100644']]);
});

test('a run is due when the template moved or once a day at its hour', () => {
  const config = normalizeGitHubFilesSyncConfig({ templateRepository: 'o/t', hourUtc: 0 })!;
  const now = new Date('2026-12-10T08:00:00Z');
  assert.ok(isGitHubFilesSyncDue(config, {}, 'a', now));
  assert.ok(isGitHubFilesSyncDue(config, { templateSha: 'a', day: '2026-12-09' }, 'a', now));
  assert.ok(!isGitHubFilesSyncDue(config, { templateSha: 'a', day: '2026-12-10' }, 'a', now));
  assert.ok(isGitHubFilesSyncDue(config, { templateSha: 'a', day: '2026-12-10' }, 'b', now));
});

function fakeOctokit(targetTree: Record<string, string>, open?: { number: number; headSha: string; tree: Record<string, string> }) {
  const calls: string[] = [];
  const toEntries = (entries: Record<string, string>) => Object.entries(entries).map(([path, sha]) => ({ path, sha, type: 'blob', mode: path === 'gradlew' ? '100755' : '100644' }));
  const octokit: GitHubFilesSyncOctokit = {
    rest: {
      repos: {
        get: async () => ({ data: { default_branch: '5.0.x', archived: false } }),
        getBranch: async () => ({ data: { commit: { sha: 'head', commit: { tree: { sha: 'tree' } } } } }),
        getContent: async () => ({ data: {} })
      },
      git: {
        getTree: async (parameters) => ({ data: { tree: toEntries(parameters.tree_sha === open?.headSha ? open!.tree : targetTree) } }),
        getBlob: async (parameters) => ({ data: { content: Buffer.from(String(parameters.file_sha)).toString('base64') } }),
        createBlob: async (parameters) => {
          calls.push(`blob ${Buffer.from(String(parameters.content), 'base64').toString()}`);
          return { data: { sha: Buffer.from(String(parameters.content), 'base64').toString() } };
        },
        createTree: async (parameters) => {
          calls.push(`tree ${(parameters.tree as Array<Record<string, unknown>>).map((entry) => `${entry.path}=${entry.sha}`).join(',')}`);
          return { data: { sha: 'newtree' } };
        },
        createCommit: async (parameters) => {
          calls.push(`commit ${String((parameters.parents as string[])[0])}`);
          return { data: { sha: 'newcommit' } };
        },
        getRef: async () => {
          if (!open) {
            throw Object.assign(new Error('Not Found'), { status: 404 });
          }
          return { data: {} };
        },
        createRef: async (parameters) => { calls.push(`createRef ${String(parameters.ref)}`); return { data: {} }; },
        updateRef: async (parameters) => { calls.push(`updateRef ${String(parameters.ref)} force=${String(parameters.force)}`); return { data: {} }; },
        deleteRef: async (parameters) => { calls.push(`deleteRef ${String(parameters.ref)}`); }
      },
      pulls: {
        list: async () => ({ data: open ? [{ number: open.number, head: { sha: open.headSha } }] : [] }),
        create: async (parameters) => { calls.push(`pr ${String(parameters.head)} -> ${String(parameters.base)}: ${String(parameters.title)}`); return { data: { number: 9 } }; },
        update: async (parameters) => { calls.push(`close ${String(parameters.pull_number)}`); }
      },
      issues: { addLabels: async (parameters) => { calls.push(`labels ${(parameters.labels as string[]).join(',')}`); } }
    }
  };
  return { octokit, calls };
}

const syncTemplate: GitHubFilesSyncTemplate = { owner: 'micronaut-projects', repo: 'micronaut-project-template', sha: 'tpl', manifest, tree: template };
const enforce = normalizeGitHubFilesSyncConfig({ templateRepository: 'micronaut-projects/micronaut-project-template', mode: 'enforce' })!;
const upToDate = { '.github/workflows/gradle.yml': 'g2', 'gradlew': 'w2', 'MAINTAINING.md': 'm2', '.github/renovate.json': 'r1', '.agents/skills/coding/SKILL.md': 's2', '.agents/skills/docs/SKILL.md': 'd1' };

test('enforce mode commits the changes on the sync branch and opens a labelled pull request', async () => {
  const { octokit, calls } = fakeOctokit({ ...upToDate, '.github/workflows/gradle.yml': 'g1', '.github/stale.yml': 'x' });
  assert.deepEqual(await syncGitHubRepositoryFiles(enforce, syncTemplate, 'micronaut-core', octokit, quiet), { outcome: 'opened', changes: 2 });
  assert.deepEqual(calls, [
    'blob g2',
    'tree .github/stale.yml=null,.github/workflows/gradle.yml=g2',
    'commit head',
    'createRef refs/heads/sync-files-5.0.x',
    'pr sync-files-5.0.x -> 5.0.x: [micronaut-core] Update common files for branch 5.0.x',
    'labels relates-to: build'
  ]);
});

test('an open pull request is updated, left alone when it already matches, and closed when nothing differs', async () => {
  const stale = fakeOctokit({ ...upToDate, 'gradlew': 'w1' }, { number: 4, headSha: 'old', tree: { ...upToDate, 'gradlew': 'w0' } });
  assert.equal((await syncGitHubRepositoryFiles(enforce, syncTemplate, 'micronaut-core', stale.octokit, quiet)).outcome, 'updated');
  assert.ok(stale.calls.includes('updateRef heads/sync-files-5.0.x force=true'));

  const current = fakeOctokit({ ...upToDate, 'gradlew': 'w1' }, { number: 4, headSha: 'synced', tree: upToDate });
  assert.equal((await syncGitHubRepositoryFiles(enforce, syncTemplate, 'micronaut-core', current.octokit, quiet)).outcome, 'up to date');
  assert.deepEqual(current.calls, []);

  const done = fakeOctokit(upToDate, { number: 4, headSha: 'old', tree: {} });
  assert.equal((await syncGitHubRepositoryFiles(enforce, syncTemplate, 'micronaut-core', done.octokit, quiet)).outcome, 'closed');
  assert.deepEqual(done.calls, ['close 4', 'deleteRef heads/sync-files-5.0.x']);
});

test('shadow mode only reports what it would do', async () => {
  const shadow = { ...enforce, mode: 'shadow' as const };
  const { octokit, calls } = fakeOctokit({ ...upToDate, 'gradlew': 'w1' });
  assert.deepEqual(await syncGitHubRepositoryFiles(shadow, syncTemplate, 'micronaut-core', octokit, quiet), { outcome: 'would open', changes: 1 });
  assert.deepEqual(calls, []);
});

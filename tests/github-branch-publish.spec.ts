import { strict as assert } from 'node:assert';
import test from 'node:test';

import type { Octokit } from '@octokit/rest';

import { assertAgentBranch, getAgentBranchPrefix, normalizeAgentBranchFiles, pushAgentBranchFiles } from '../src/github-branch-publish.ts';

interface FakeTreeEntry { path: string; mode: string; type: string; sha: string }

/** An Octokit stand-in with just the Git data calls the push makes, recording what it was asked. */
function fakeOctokit(options: {
  refs: Record<string, string>;
  trees: Record<string, FakeTreeEntry[]>;
  compareFiles?: string[];
}) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const record = (name: string, args: Record<string, unknown>) => calls.push({ name, args });
  const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });
  const octokit = {
    rest: {
      repos: {
        compareCommitsWithBasehead: async (args: Record<string, unknown>) => {
          record('compare', args);
          return { data: { files: (options.compareFiles ?? []).map((filename) => ({ filename })) } };
        }
      },
      git: {
        getRef: async (args: { ref: string }) => {
          record('getRef', args);
          const sha = options.refs[args.ref.replace(/^heads\//, '')];
          if (!sha) throw notFound();
          return { data: { object: { sha } } };
        },
        getCommit: async (args: { commit_sha: string }) => {
          record('getCommit', args);
          return { data: { tree: { sha: `tree-of-${args.commit_sha}` } } };
        },
        getTree: async (args: { tree_sha: string }) => {
          record('getTree', args);
          return { data: { tree: options.trees[args.tree_sha] ?? [] } };
        },
        createTree: async (args: Record<string, unknown>) => {
          record('createTree', args);
          return { data: { sha: 'new-tree' } };
        },
        createCommit: async (args: Record<string, unknown>) => {
          record('createCommit', args);
          return { data: { sha: 'new-commit' } };
        },
        createRef: async (args: Record<string, unknown>) => {
          record('createRef', args);
          return { data: {} };
        },
        updateRef: async (args: Record<string, unknown>) => {
          record('updateRef', args);
          return { data: {} };
        }
      }
    }
  };
  return { octokit: octokit as unknown as Octokit, calls };
}

const ROOT_TREE: FakeTreeEntry[] = [
  { path: 'gradlew', mode: '100755', type: 'blob', sha: 'g' },
  { path: 'README.md', mode: '100644', type: 'blob', sha: 'r' },
  { path: 'src', mode: '040000', type: 'tree', sha: 'src-tree' },
  { path: 'docs', mode: '120000', type: 'blob', sha: 'link' },
  { path: 'vendor', mode: '160000', type: 'commit', sha: 'sub' }
];

test('agent branches must sit under agent/ and be safe ref names', () => {
  assert.equal(assertAgentBranch('refs/heads/agent/issue-12'), 'agent/issue-12');
  for (const branch of ['main', 'agent/', 'agent/../main', 'agent/x.lock', 'agent/a b', 'agents/x', 'agent/x/']) {
    assert.throws(() => assertAgentBranch(branch), /agent\//, branch);
  }
});

test('an App names the agent branch prefix, and only branches under the given prefixes are accepted', async () => {
  assert.equal(getAgentBranchPrefix('cliponaut'), 'cliponaut/');
  assert.equal(getAgentBranchPrefix('CliPonaut'), 'cliponaut/');
  assert.equal(getAgentBranchPrefix(undefined), 'agent/');
  assert.equal(getAgentBranchPrefix('../x'), 'agent/');
  assert.equal(assertAgentBranch('cliponaut/issue-12', 'branch', ['cliponaut/']), 'cliponaut/issue-12');
  assert.throws(() => assertAgentBranch('agent/issue-12', 'branch', ['cliponaut/']), /under cliponaut\//);
  assert.equal(assertAgentBranch('agent/repro-1', 'branch', ['cliponaut/', 'agent/']), 'agent/repro-1');

  const { octokit } = fakeOctokit({ refs: { main: 'base-sha' }, trees: { 'tree-of-base-sha': ROOT_TREE } });
  const input = { owner: 'o', repo: 'r', baseBranch: 'main', message: 'm', files: [{ path: 'a', content: 'a' }], branchPrefix: 'cliponaut/' };
  await assert.rejects(pushAgentBranchFiles(octokit, { ...input, branch: 'agent/issue-12' }), /under cliponaut\//);
  assert.equal((await pushAgentBranchFiles(octokit, { ...input, branch: 'cliponaut/issue-12' })).branch, 'cliponaut/issue-12');
});

test('files must stay inside the repository and away from CI definitions', () => {
  assert.deepEqual(normalizeAgentBranchFiles([{ path: './src/A.java', content: 'x' }, { path: 'old.txt', delete: true }]), [
    { path: 'src/A.java', content: 'x' },
    { path: 'old.txt', delete: true }
  ]);
  const refused: [unknown, RegExp][] = [
    [[], /at least one/],
    [[{ path: '../x', content: '' }], /relative path/],
    [[{ path: '/etc/passwd', content: '' }], /relative path/],
    [[{ path: '.git/config', content: '' }], /relative path/],
    [[{ path: 'a//b', content: '' }], /relative path/],
    [[{ path: '.github/workflows/ci.yml', content: '' }], /agents may not change/],
    [[{ path: '.GitHub/Workflows/ci.yml', content: '' }], /agents may not change/],
    [[{ path: '.github/actions/setup/action.yml', content: '' }], /agents may not change/],
    [[{ path: 'a', content: '' }, { path: 'a', content: '' }], /listed twice/],
    [[{ path: 'a', content: 'x', delete: true }], /cannot both/],
    [[{ path: 'a' }], /content is required/],
    [[{ path: 'a', content: 'x'.repeat(1024 * 1024 + 1) }], /larger than/]
  ];
  for (const [files, error] of refused) {
    assert.throws(() => normalizeAgentBranchFiles(files), error, JSON.stringify(files).slice(0, 80));
  }
});

test('a new branch is created from baseBranch and keeps the executable bit of existing files', async () => {
  const { octokit, calls } = fakeOctokit({
    refs: { '4.7.x': 'base-sha' },
    trees: { 'tree-of-base-sha': ROOT_TREE, 'src-tree': [{ path: 'A.java', mode: '100644', type: 'blob', sha: 'a' }] }
  });
  const result = await pushAgentBranchFiles(octokit, {
    owner: 'o',
    repo: 'r',
    branch: 'agent/issue-12',
    baseBranch: '4.7.x',
    message: 'Fix the lookup',
    files: [
      { path: 'gradlew', content: '#!/bin/sh\n' },
      { path: 'src/A.java', content: 'class A {}' },
      { path: 'src/B.java', content: 'class B {}' },
      { path: 'README.md', delete: true }
    ]
  });

  assert.deepEqual(result, { branch: 'agent/issue-12', commitSha: 'new-commit', parentSha: 'base-sha', created: true, files: 4 });
  const tree = calls.find((call) => call.name === 'createTree')!.args;
  assert.equal(tree.base_tree, 'tree-of-base-sha');
  assert.deepEqual(tree.tree, [
    { path: 'gradlew', mode: '100755', type: 'blob', content: '#!/bin/sh\n' },
    { path: 'src/A.java', mode: '100644', type: 'blob', content: 'class A {}' },
    { path: 'src/B.java', mode: '100644', type: 'blob', content: 'class B {}' },
    { path: 'README.md', mode: '100644', type: 'blob', sha: null }
  ]);
  assert.equal(calls.filter((call) => call.name === 'getTree').length, 2, 'each directory is listed once');
  assert.deepEqual(calls.find((call) => call.name === 'createCommit')!.args.parents, ['base-sha']);
  assert.equal(calls.find((call) => call.name === 'createRef')!.args.ref, 'refs/heads/agent/issue-12');
  assert.ok(!calls.some((call) => call.name === 'updateRef'));
});

test('an existing branch moves forward without force, and only from the expected head', async () => {
  const { octokit, calls } = fakeOctokit({ refs: { 'agent/issue-12': 'head-sha' }, trees: { 'tree-of-head-sha': ROOT_TREE } });
  await pushAgentBranchFiles(octokit, {
    owner: 'o', repo: 'r', branch: 'agent/issue-12', expectedHeadSha: 'HEAD-SHA', message: 'More', files: [{ path: 'NOTES.md', content: 'n' }]
  });
  assert.deepEqual(calls.find((call) => call.name === 'updateRef')!.args, {
    owner: 'o', repo: 'r', ref: 'heads/agent/issue-12', sha: 'new-commit', force: false, headers: { 'X-GitHub-Api-Version': '2022-11-28' }
  });

  await assert.rejects(pushAgentBranchFiles(octokit, {
    owner: 'o', repo: 'r', branch: 'agent/issue-12', expectedHeadSha: 'other', message: 'More', files: [{ path: 'NOTES.md', content: 'n' }]
  }), /is at head-sha, not other/);
});

test('pushes that would write through a link, a submodule or a missing file are refused before any write', async () => {
  const cases: [string, { path: string; content?: string; delete?: boolean }, RegExp][] = [
    ['link directory', { path: 'docs/workflows/x.yml', content: 'x' }, /not a directory/],
    ['link itself', { path: 'docs', content: 'x' }, /symbolic link/],
    ['submodule', { path: 'vendor', content: 'x' }, /submodule/],
    ['directory', { path: 'src', content: 'x' }, /directory/],
    ['missing delete', { path: 'nope.txt', delete: true }, /does not exist/]
  ];
  for (const [name, file, error] of cases) {
    const { octokit, calls } = fakeOctokit({ refs: { 'agent/x': 'head-sha' }, trees: { 'tree-of-head-sha': ROOT_TREE } });
    await assert.rejects(pushAgentBranchFiles(octokit, { owner: 'o', repo: 'r', branch: 'agent/x', message: 'm', files: [file] }), error, name);
    assert.ok(!calls.some((call) => ['createTree', 'createCommit', 'createRef', 'updateRef'].includes(call.name)), name);
  }
});

test('a missing branch needs an existing baseBranch, and a message is required', async () => {
  const { octokit } = fakeOctokit({ refs: {}, trees: {} });
  const input = { owner: 'o', repo: 'r', branch: 'agent/x', message: 'm', files: [{ path: 'a', content: 'a' }] };
  await assert.rejects(pushAgentBranchFiles(octokit, input), /give baseBranch/);
  await assert.rejects(pushAgentBranchFiles(octokit, { ...input, baseBranch: 'main' }), /Base branch main does not exist/);
  await assert.rejects(pushAgentBranchFiles(octokit, { ...input, message: '  ' }), /message is required/);
});

test('a merge commit starts from the merged branch and must carry every change of the branch', async () => {
  const { octokit, calls } = fakeOctokit({
    refs: { 'agent/issue-12': 'head-sha', '4.9.x': 'base-sha' },
    trees: { 'tree-of-base-sha': ROOT_TREE },
    compareFiles: ['README.md', 'src/Fix.java']
  });
  const result = await pushAgentBranchFiles(octokit, {
    owner: 'o', repo: 'r', branch: 'agent/issue-12', mergeBranch: '4.9.x', message: 'Merge 4.9.x',
    files: [{ path: 'README.md', content: 'merged' }, { path: 'src/Fix.java', content: 'fix' }, { path: 'gone.txt', delete: true }]
  });
  assert.equal(result.mergedSha, 'base-sha');
  assert.equal(calls.find((call) => call.name === 'compare')!.args.basehead, '4.9.x...agent/issue-12');
  assert.equal(calls.find((call) => call.name === 'createTree')!.args.base_tree, 'tree-of-base-sha');
  // A delete of a file the merged branch no longer has is dropped, not refused.
  assert.deepEqual((calls.find((call) => call.name === 'createTree')!.args.tree as { path: string }[]).map((entry) => entry.path), ['README.md', 'src/Fix.java']);
  assert.deepEqual(calls.find((call) => call.name === 'createCommit')!.args.parents, ['head-sha', 'base-sha']);
  assert.equal(calls.find((call) => call.name === 'updateRef')!.args.force, false);

  const missing = fakeOctokit({ refs: { 'agent/issue-12': 'head-sha', '4.9.x': 'base-sha' }, trees: {}, compareFiles: ['README.md', 'src/Fix.java'] });
  await assert.rejects(pushAgentBranchFiles(missing.octokit, {
    owner: 'o', repo: 'r', branch: 'agent/issue-12', mergeBranch: '4.9.x', message: 'm', files: [{ path: 'README.md', content: 'x' }]
  }), /missing: src\/Fix.java/);
  assert.ok(!missing.calls.some((call) => ['createTree', 'createCommit', 'updateRef'].includes(call.name)));

  const fresh = fakeOctokit({ refs: { '4.9.x': 'base-sha' }, trees: {} });
  await assert.rejects(pushAgentBranchFiles(fresh.octokit, {
    owner: 'o', repo: 'r', branch: 'agent/new', baseBranch: '4.9.x', mergeBranch: '4.9.x', message: 'm', files: [{ path: 'a', content: 'a' }]
  }), /nothing to merge/);
});

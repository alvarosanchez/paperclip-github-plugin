/**
 * Publishing agent work: commits to `agent/*` branches through the Git data API, and pull requests
 * from them. Agents never get a token or a push URL; these checks are the only way their changes
 * reach GitHub, so they refuse every branch outside the prefix and every path that could change
 * what CI runs with secrets.
 */
import type { Octokit } from '@octokit/rest';

import { GITHUB_AGENT_BRANCH_PREFIX } from './github-agent-tools.ts';

const GITHUB_API_VERSION = '2022-11-28';
const MAX_FILES = 50;
const MAX_FILE_BYTES = 1024 * 1024;
/** CI definitions run with the repository's secrets; an agent must never write them. */
const FORBIDDEN_PATH_PREFIXES = ['.github/workflows/', '.github/actions/'];

export interface AgentBranchFile {
  path: string;
  content?: string;
  delete?: boolean;
}

export interface PushAgentBranchInput {
  owner: string;
  repo: string;
  branch: string;
  baseBranch?: string;
  expectedHeadSha?: string;
  /**
   * Makes the commit a merge of this branch into the branch with `mergeBranch`, such as the pull
   * request's base when it conflicts. The commit's tree is `mergeBranch`'s tree plus `files`, so
   * `files` must hold the merged content of every file this branch changes against `mergeBranch`.
   */
  mergeBranch?: string;
  message: string;
  files: AgentBranchFile[];
  /** Branch prefix the agent may push to, such as `cliponaut/`; defaults to `agent/`. */
  branchPrefix?: string;
}

export interface PushAgentBranchResult {
  branch: string;
  commitSha: string;
  parentSha: string;
  mergedSha?: string;
  created: boolean;
  files: number;
}

/** The branch prefix for an App's agents (`<app slug>/`), or `agent/` without an App. */
export function getAgentBranchPrefix(appSlug?: string): string {
  const slug = appSlug?.trim().toLowerCase();
  return slug && /^[a-z0-9][a-z0-9-]*$/.test(slug) ? `${slug}/` : GITHUB_AGENT_BRANCH_PREFIX;
}

export function assertAgentBranch(branch: string, field = 'branch', prefixes: string[] = [GITHUB_AGENT_BRANCH_PREFIX]): string {
  const name = branch.trim().replace(/^refs\/heads\//, '');
  const prefix = prefixes.find((candidate) => name.startsWith(candidate));
  if (
    !prefix
    || name.length === prefix.length
    || !/^[A-Za-z0-9._/-]+$/.test(name)
    || name.includes('..')
    || name.endsWith('/')
    || name.endsWith('.lock')
  ) {
    throw new Error(`${field} must be a branch under ${prefixes[0]}, such as ${prefixes[0]}issue-123.`);
  }
  return name;
}

/** Validates the files to commit and returns them with normalized paths. */
export function normalizeAgentBranchFiles(files: unknown): AgentBranchFile[] {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('files must list at least one file.');
  }
  if (files.length > MAX_FILES) {
    throw new Error(`At most ${MAX_FILES} files can be pushed at once.`);
  }
  const seen = new Set<string>();
  return files.map((entry, index) => {
    const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const path = typeof record.path === 'string' ? record.path.trim().replace(/^\.\//, '') : '';
    const segments = path.split('/');
    if (!path || path.startsWith('/') || segments.some((segment) => segment === '' || segment === '.' || segment === '..') || segments[0] === '.git') {
      throw new Error(`files[${index}].path must be a relative path inside the repository.`);
    }
    if (FORBIDDEN_PATH_PREFIXES.some((prefix) => path.toLowerCase().startsWith(prefix))) {
      throw new Error(`files[${index}].path is under ${FORBIDDEN_PATH_PREFIXES.join(' or ')}, which agents may not change.`);
    }
    if (seen.has(path)) {
      throw new Error(`files[${index}].path ${path} is listed twice.`);
    }
    seen.add(path);
    const remove = record.delete === true;
    if (remove && record.content !== undefined) {
      throw new Error(`files[${index}] cannot both delete the file and give its content.`);
    }
    if (!remove && typeof record.content !== 'string') {
      throw new Error(`files[${index}].content is required unless delete is true.`);
    }
    if (!remove && Buffer.byteLength(record.content as string, 'utf8') > MAX_FILE_BYTES) {
      throw new Error(`files[${index}].content is larger than ${MAX_FILE_BYTES} bytes.`);
    }
    return remove ? { path, delete: true } : { path, content: record.content as string };
  });
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { status?: number }).status === 404);
}

async function readBranchSha(octokit: Octokit, owner: string, repo: string, branch: string): Promise<string | undefined> {
  try {
    const { data } = await octokit.rest.git.getRef({ owner, repo, ref: `heads/${branch}`, headers: { 'X-GitHub-Api-Version': GITHUB_API_VERSION } });
    return data.object.sha;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

type TreeEntryMode = '100644' | '100755';

/**
 * Reads the mode of each path in the parent commit, one directory listing per directory, so an
 * executable such as gradlew stays executable. Refuses a path whose directory is a symbolic link or a
 * submodule, and a path that is itself one, since writing through them could land outside the path given.
 */
async function readExistingModes(
  octokit: Octokit,
  owner: string,
  repo: string,
  rootTreeSha: string,
  paths: string[],
  headers: Record<string, string>
): Promise<Map<string, TreeEntryMode | undefined>> {
  const listings = new Map<string, Promise<Map<string, { mode: string; sha: string; type: string }>>>();
  const list = (treeSha: string) => {
    let listing = listings.get(treeSha);
    if (!listing) {
      listing = octokit.rest.git.getTree({ owner, repo, tree_sha: treeSha, headers }).then(({ data }) =>
        new Map(data.tree.map((entry) => [entry.path ?? '', { mode: entry.mode ?? '', sha: entry.sha ?? '', type: entry.type ?? '' }])));
      listings.set(treeSha, listing);
    }
    return listing;
  };
  const modes = new Map<string, TreeEntryMode | undefined>();
  for (const path of paths) {
    const segments = path.split('/');
    let treeSha: string | undefined = rootTreeSha;
    for (let index = 0; index < segments.length && treeSha; index += 1) {
      const entry = (await list(treeSha)).get(segments[index]);
      const last = index === segments.length - 1;
      if (!entry) {
        treeSha = undefined;
        if (last) modes.set(path, undefined);
      } else if (!last) {
        if (entry.type !== 'tree') {
          throw new Error(`${path} goes through ${segments.slice(0, index + 1).join('/')}, which is not a directory.`);
        }
        treeSha = entry.sha;
      } else if (entry.mode === '100644' || entry.mode === '100755') {
        modes.set(path, entry.mode);
      } else {
        throw new Error(`${path} is a ${entry.mode === '120000' ? 'symbolic link' : entry.type === 'tree' ? 'directory' : 'submodule'}, which agents may not change.`);
      }
    }
    if (!modes.has(path)) modes.set(path, undefined);
  }
  return modes;
}

/**
 * Commits the files on top of the branch, or on top of baseBranch when the branch does not exist
 * yet, and moves the branch to the new commit without forcing it.
 */
export async function pushAgentBranchFiles(octokit: Octokit, input: PushAgentBranchInput): Promise<PushAgentBranchResult> {
  const branch = assertAgentBranch(input.branch, 'branch', [input.branchPrefix ?? GITHUB_AGENT_BRANCH_PREFIX]);
  const files = normalizeAgentBranchFiles(input.files);
  const message = input.message.trim();
  if (!message) {
    throw new Error('message is required.');
  }
  const { owner, repo } = input;
  const headers = { 'X-GitHub-Api-Version': GITHUB_API_VERSION };

  let parentSha = await readBranchSha(octokit, owner, repo, branch);
  const created = parentSha === undefined;
  if (parentSha === undefined) {
    const baseBranch = input.baseBranch?.trim();
    if (!baseBranch) {
      throw new Error(`Branch ${branch} does not exist yet; give baseBranch to create it.`);
    }
    parentSha = await readBranchSha(octokit, owner, repo, baseBranch);
    if (parentSha === undefined) {
      throw new Error(`Base branch ${baseBranch} does not exist.`);
    }
  } else if (input.expectedHeadSha && input.expectedHeadSha.trim().toLowerCase() !== parentSha.toLowerCase()) {
    throw new Error(`Branch ${branch} is at ${parentSha}, not ${input.expectedHeadSha}; read it again before pushing.`);
  }

  const mergeBranch = input.mergeBranch?.trim();
  let mergedSha: string | undefined;
  if (mergeBranch) {
    if (created) {
      throw new Error(`Branch ${branch} does not exist yet, so there is nothing to merge ${mergeBranch} into.`);
    }
    mergedSha = await readBranchSha(octokit, owner, repo, mergeBranch);
    if (mergedSha === undefined) {
      throw new Error(`Branch ${mergeBranch} does not exist.`);
    }
    await assertMergeKeepsBranchChanges(octokit, owner, repo, mergeBranch, branch, files, headers);
  }

  // A merge starts from the merged branch's tree; every change of this branch comes from files.
  const { data: parent } = await octokit.rest.git.getCommit({ owner, repo, commit_sha: mergedSha ?? parentSha, headers });
  const modes = await readExistingModes(octokit, owner, repo, parent.tree.sha, files.map((file) => file.path), headers);
  for (const file of files) {
    if (file.delete && !modes.get(file.path) && !mergedSha) {
      throw new Error(`${file.path} cannot be deleted: it does not exist in the commit it would change.`);
    }
  }
  const treeFiles = mergedSha ? files.filter((file) => !file.delete || modes.get(file.path)) : files;
  const { data: tree } = await octokit.rest.git.createTree({
    owner,
    repo,
    base_tree: parent.tree.sha,
    tree: treeFiles.map((file) => {
      const mode = modes.get(file.path) ?? '100644';
      return file.delete
        ? { path: file.path, mode, type: 'blob' as const, sha: null }
        : { path: file.path, mode, type: 'blob' as const, content: file.content! };
    }),
    headers
  });
  const { data: commit } = await octokit.rest.git.createCommit({ owner, repo, message, tree: tree.sha, parents: mergedSha ? [parentSha, mergedSha] : [parentSha], headers });
  if (created) {
    await octokit.rest.git.createRef({ owner, repo, ref: `refs/heads/${branch}`, sha: commit.sha, headers });
  } else {
    await octokit.rest.git.updateRef({ owner, repo, ref: `heads/${branch}`, sha: commit.sha, force: false, headers });
  }
  return { branch, commitSha: commit.sha, parentSha, ...(mergedSha ? { mergedSha } : {}), created, files: files.length };
}

/**
 * Refuses a merge whose files leave out a file the branch changes against the merged branch:
 * since the merge starts from the merged branch's tree, a left-out change would be silently lost.
 */
async function assertMergeKeepsBranchChanges(
  octokit: Octokit,
  owner: string,
  repo: string,
  mergeBranch: string,
  branch: string,
  files: AgentBranchFile[],
  headers: Record<string, string>
): Promise<void> {
  const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${mergeBranch}...${branch}`,
    per_page: 100,
    headers
  });
  const changed = (data.files ?? []).map((file) => file.filename);
  if (changed.length >= 300) {
    throw new Error(`${branch} changes too many files against ${mergeBranch} to merge it this way.`);
  }
  const listed = new Set(files.map((file) => file.path));
  const missing = changed.filter((path) => !listed.has(path));
  if (missing.length > 0) {
    throw new Error(`A merge of ${mergeBranch} must list the merged content of every file ${branch} changes; missing: ${missing.slice(0, 20).join(', ')}.`);
  }
}

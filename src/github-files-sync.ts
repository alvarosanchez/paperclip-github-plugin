/**
 * Files sync: keeps common files of many repositories in step with a template repository, as the
 * template's files-sync workflow did with a nightly matrix of Actions jobs. What to sync stays in
 * the template, in a JSON manifest; the plugin reads it at the template's head, compares Git blob
 * SHAs through the API (no clone, no runner) and opens or updates one pull request per repository
 * only where a file differs.
 *
 * Writing `.github/workflows/` needs the App's Workflows permission. Agents never reach this code:
 * it only copies files that are already on the template's default branch.
 */
const GITHUB_API_HEADERS = { 'X-GitHub-Api-Version': '2022-11-28' };

export const GITHUB_FILES_SYNC_JOB_KEY = 'files.sync';
export const GITHUB_FILES_SYNC_SCHEDULE = '37 * * * *';
export const GITHUB_FILES_SYNC_STATE_KEY = 'paperclip-github-plugin-files-sync';
const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+$/;
const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9_.\/@+-]+$/;
const LOCK_SUFFIX = '.lock';

export interface GitHubFilesSyncConfig {
  /** owner/repo of the template, such as micronaut-projects/micronaut-project-template. */
  templateRepository: string;
  /** The manifest in the template, read at its default branch head. */
  manifestPath: string;
  /** The UTC hour of the daily run, which also catches drift; a new template commit runs at once. */
  hourUtc: number;
  mode: 'shadow' | 'enforce';
}

/** The template's `.github/files-sync.json`. */
export interface GitHubFilesSyncManifest {
  /** Repository names in the template's owner. */
  repositories: string[];
  /** Every file directly under this directory is copied, except `exclude` (as `rsync -F` with the old filter). */
  workflows: { directory: string; exclude: string[] };
  /** Single files, copied unless the target has `<file>.lock`. */
  files: string[];
  /** Directories mirrored with deletion; a target file with a `<file>.lock` beside it is left alone. */
  mirror: string[];
  /** Paths removed from the target when present. */
  remove: string[];
  branchPrefix: string;
  commitMessage: string;
  title: string;
  body: string;
  labels: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown, label: string, pattern = SAFE_PATH): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string' && pattern.test(entry))) {
    throw new Error(`${label} must be a list of relative paths or names.`);
  }
  return value as string[];
}

export function normalizeGitHubFilesSyncConfig(value: unknown, label = 'files sync'): GitHubFilesSyncConfig | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const templateRepository = typeof value.templateRepository === 'string' ? value.templateRepository.trim() : '';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(templateRepository)) {
    throw new Error(`${label}: templateRepository must be owner/repo.`);
  }
  const manifestPath = typeof value.manifestPath === 'string' ? value.manifestPath.trim() : '.github/files-sync.json';
  if (!SAFE_PATH.test(manifestPath)) {
    throw new Error(`${label}: manifestPath must be a relative path.`);
  }
  const hourUtc = value.hourUtc === undefined ? 0 : value.hourUtc;
  if (typeof hourUtc !== 'number' || !Number.isInteger(hourUtc) || hourUtc < 0 || hourUtc > 23) {
    throw new Error(`${label}: hourUtc must be a whole hour from 0 to 23.`);
  }
  return { templateRepository, manifestPath, hourUtc, mode: value.mode === 'enforce' ? 'enforce' : 'shadow' };
}

export function parseGitHubFilesSyncManifest(text: string): GitHubFilesSyncManifest {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value) || !isRecord(value.workflows) || !isRecord(value.pullRequest)) {
    throw new Error('The files sync manifest needs repositories, workflows, files, mirror, remove and pullRequest.');
  }
  const pullRequest = value.pullRequest;
  const directory = typeof value.workflows.directory === 'string' ? value.workflows.directory : '';
  const branchPrefix = typeof pullRequest.branchPrefix === 'string' ? pullRequest.branchPrefix : '';
  if (!SAFE_PATH.test(directory)) {
    throw new Error('workflows.directory must be a relative path.');
  }
  if (!/^[A-Za-z0-9._-]+$/.test(branchPrefix)) {
    throw new Error('pullRequest.branchPrefix must be a branch name prefix such as sync-files-.');
  }
  const text_ = (key: string) => (typeof pullRequest[key] === 'string' ? pullRequest[key] as string : '');
  return {
    repositories: stringList(value.repositories, 'repositories', REPOSITORY_NAME),
    workflows: { directory: directory.replace(/\/$/, ''), exclude: stringList(value.workflows.exclude ?? [], 'workflows.exclude', REPOSITORY_NAME) },
    files: stringList(value.files, 'files'),
    mirror: stringList(value.mirror ?? [], 'mirror').map((entry) => entry.replace(/\/$/, '')),
    remove: stringList(value.remove ?? [], 'remove'),
    branchPrefix,
    commitMessage: text_('commitMessage') || 'Update common files',
    title: text_('title') || '[{repository}] Update common files for branch {branch}',
    body: text_('body') || 'Update common files',
    labels: Array.isArray(pullRequest.labels) ? pullRequest.labels.filter((entry): entry is string => typeof entry === 'string') : []
  };
}

export interface GitHubTreeEntry {
  sha: string;
  mode: string;
}

/** A tree's blobs by path (`git/trees?recursive=1`, blobs only). */
export type GitHubTree = Map<string, GitHubTreeEntry>;

export function readGitHubTree(entries: unknown[]): GitHubTree {
  const tree: GitHubTree = new Map();
  for (const entry of entries.filter(isRecord)) {
    if (entry.type === 'blob' && typeof entry.path === 'string' && typeof entry.sha === 'string' && typeof entry.mode === 'string') {
      tree.set(entry.path, { sha: entry.sha, mode: entry.mode });
    }
  }
  return tree;
}

export interface GitHubFilesSyncChange {
  path: string;
  /** The template blob to copy, or undefined to delete the path. */
  source?: GitHubTreeEntry;
}

/**
 * What a target needs to match the template: the files to write (with the template's blob and
 * mode) and the files to delete. Files and their `.lock` markers follow the old workflow: a listed
 * file or a mirrored file with `<file>.lock` beside it in the target is left as it is.
 */
export function planGitHubFilesSync(manifest: GitHubFilesSyncManifest, template: GitHubTree, target: GitHubTree): GitHubFilesSyncChange[] {
  const desired = new Map<string, GitHubTreeEntry>();
  const locked = (path: string) => target.has(`${path}${LOCK_SUFFIX}`);
  const workflowPrefix = `${manifest.workflows.directory}/`;
  for (const [path, entry] of template) {
    if (path.startsWith(workflowPrefix)) {
      const name = path.slice(workflowPrefix.length);
      // rsync -a copies subdirectories too; the filter names files by their base name.
      const base = name.split('/').pop()!;
      if (!manifest.workflows.exclude.includes(base)) {
        desired.set(path, entry);
      }
    }
  }
  for (const path of manifest.files) {
    const entry = template.get(path);
    if (entry && !locked(path)) {
      desired.set(path, entry);
    }
  }
  const deletions = new Set<string>();
  for (const directory of manifest.mirror) {
    const prefix = `${directory}/`;
    for (const [path, entry] of template) {
      if (path.startsWith(prefix) && !path.endsWith(LOCK_SUFFIX) && !locked(path)) {
        desired.set(path, entry);
      }
    }
    for (const path of target.keys()) {
      if (path.startsWith(prefix) && !path.endsWith(LOCK_SUFFIX) && !locked(path) && !template.has(path)) {
        deletions.add(path);
      }
    }
  }
  for (const path of manifest.remove) {
    if (target.has(path)) {
      deletions.add(path);
      desired.delete(path);
    }
  }
  const changes: GitHubFilesSyncChange[] = [];
  for (const [path, entry] of desired) {
    const current = target.get(path);
    if (!current || current.sha !== entry.sha || current.mode !== entry.mode) {
      changes.push({ path, source: entry });
    }
  }
  for (const path of deletions) {
    changes.push({ path });
  }
  return changes.sort((left, right) => left.path.localeCompare(right.path));
}

export interface GitHubFilesSyncOctokit {
  rest: {
    repos: {
      get: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      getBranch: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      getContent: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
    };
    git: {
      getTree: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      getBlob: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      createBlob: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      createTree: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      createCommit: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      getRef: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      createRef: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      updateRef: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      deleteRef: (parameters: Record<string, unknown>) => Promise<unknown>;
    };
    pulls: {
      list: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      create: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      update: (parameters: Record<string, unknown>) => Promise<unknown>;
    };
    issues: { addLabels: (parameters: Record<string, unknown>) => Promise<unknown> };
  };
}

export interface GitHubFilesSyncLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

export interface GitHubFilesSyncTemplate {
  owner: string;
  repo: string;
  sha: string;
  manifest: GitHubFilesSyncManifest;
  tree: GitHubTree;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** Reads the template's head, its manifest and its tree. */
export async function readGitHubFilesSyncTemplate(config: GitHubFilesSyncConfig, octokit: GitHubFilesSyncOctokit): Promise<GitHubFilesSyncTemplate> {
  const [owner, repo] = config.templateRepository.split('/');
  const target = { owner, repo, headers: GITHUB_API_HEADERS };
  const { data: repository } = await octokit.rest.repos.get(target);
  const branch = String(asRecord(repository).default_branch ?? '');
  const { data: head } = await octokit.rest.repos.getBranch({ ...target, branch });
  const sha = String(asRecord(asRecord(head).commit).sha ?? '');
  const { data: content } = await octokit.rest.repos.getContent({ ...target, path: config.manifestPath, ref: sha });
  const encoded = String(asRecord(content).content ?? '');
  const manifest = parseGitHubFilesSyncManifest(Buffer.from(encoded, 'base64').toString('utf8'));
  const { data: tree } = await octokit.rest.git.getTree({ ...target, tree_sha: sha, recursive: '1' });
  if (asRecord(tree).truncated === true) {
    throw new Error(`The tree of ${config.templateRepository}@${sha} is too large to read in one call.`);
  }
  return { owner, repo, sha, manifest, tree: readGitHubTree(Array.isArray(asRecord(tree).tree) ? asRecord(tree).tree as unknown[] : []) };
}

export type GitHubFilesSyncOutcome = 'opened' | 'updated' | 'up to date' | 'closed' | 'would open' | 'would update' | 'would close' | 'failed';

function render(template: string, repository: string, branch: string): string {
  return template.replace(/\{repository\}/g, repository).replace(/\{branch\}/g, branch);
}

/**
 * Brings one repository's default branch in step: plans the changes, and in enforce mode commits
 * them on `<branchPrefix><branch>` (reset onto the current head each time, as the workflow's
 * pull request action did) and opens or updates the pull request. With nothing to change, an open
 * sync pull request is closed and its branch deleted.
 */
export async function syncGitHubRepositoryFiles(
  config: GitHubFilesSyncConfig,
  template: GitHubFilesSyncTemplate,
  repo: string,
  octokit: GitHubFilesSyncOctokit,
  logger: GitHubFilesSyncLogger
): Promise<{ outcome: GitHubFilesSyncOutcome; changes: number }> {
  const owner = template.owner;
  const target = { owner, repo, headers: GITHUB_API_HEADERS };
  const meta: Record<string, unknown> = { repository: `${owner}/${repo}`, templateSha: template.sha };
  try {
    const { data: repository } = await octokit.rest.repos.get(target);
    if (asRecord(repository).archived === true) {
      return { outcome: 'up to date', changes: 0 };
    }
    const base = String(asRecord(repository).default_branch ?? '');
    const { data: head } = await octokit.rest.repos.getBranch({ ...target, branch: base });
    const commit = asRecord(asRecord(head).commit);
    const headSha = String(commit.sha ?? '');
    const baseTreeSha = String(asRecord(asRecord(commit.commit).tree).sha ?? '');
    const { data: treeData } = await octokit.rest.git.getTree({ ...target, tree_sha: headSha, recursive: '1' });
    if (asRecord(treeData).truncated === true) {
      throw new Error('the tree is too large to read in one call');
    }
    const tree = readGitHubTree(Array.isArray(asRecord(treeData).tree) ? asRecord(treeData).tree as unknown[] : []);
    const changes = planGitHubFilesSync(template.manifest, template.tree, tree);
    const branch = `${template.manifest.branchPrefix}${base}`;
    const { data: openList } = await octokit.rest.pulls.list({ ...target, state: 'open', head: `${owner}:${branch}`, base, per_page: 10 });
    const open = (Array.isArray(openList) ? openList : []).filter(isRecord)[0];
    Object.assign(meta, { base, branch, changes: changes.length, paths: changes.slice(0, 20).map((change) => change.path) });

    if (changes.length === 0) {
      if (!open) {
        return { outcome: 'up to date', changes: 0 };
      }
      if (config.mode === 'shadow') {
        logger.info('Files sync would close a sync pull request with nothing left to change (shadow mode).', { ...meta, number: open.number });
        return { outcome: 'would close', changes: 0 };
      }
      await octokit.rest.pulls.update({ ...target, pull_number: open.number, state: 'closed' });
      await octokit.rest.git.deleteRef({ ...target, ref: `heads/${branch}` }).catch(() => undefined);
      logger.info('Files sync closed a sync pull request with nothing left to change.', { ...meta, number: open.number });
      return { outcome: 'closed', changes: 0 };
    }

    if (config.mode === 'shadow') {
      logger.info(`Files sync would ${open ? 'update' : 'open'} a sync pull request (shadow mode).`, meta);
      return { outcome: open ? 'would update' : 'would open', changes: changes.length };
    }

    // An open pull request whose branch already holds exactly this content needs no new commit.
    if (open) {
      const branchHead = asRecord(asRecord(open).head).sha;
      if (typeof branchHead === 'string') {
        const { data: branchTree } = await octokit.rest.git.getTree({ ...target, tree_sha: branchHead, recursive: '1' });
        const branchChanges = planGitHubFilesSync(template.manifest, template.tree,
          readGitHubTree(Array.isArray(asRecord(branchTree).tree) ? asRecord(branchTree).tree as unknown[] : []));
        if (branchChanges.length === 0) {
          return { outcome: 'up to date', changes: changes.length };
        }
      }
    }

    const entries: Array<Record<string, unknown>> = [];
    for (const change of changes) {
      if (!change.source) {
        entries.push({ path: change.path, mode: '100644', type: 'blob', sha: null });
        continue;
      }
      const { data: blob } = await octokit.rest.git.getBlob({ owner: template.owner, repo: template.repo, file_sha: change.source.sha, headers: GITHUB_API_HEADERS });
      const { data: created } = await octokit.rest.git.createBlob({ ...target, content: String(asRecord(blob).content ?? ''), encoding: 'base64' });
      if (asRecord(created).sha !== change.source.sha) {
        throw new Error(`the copy of ${change.path} does not match the template's blob`);
      }
      entries.push({ path: change.path, mode: change.source.mode, type: 'blob', sha: change.source.sha });
    }
    const { data: newTree } = await octokit.rest.git.createTree({ ...target, base_tree: baseTreeSha, tree: entries });
    const { data: newCommit } = await octokit.rest.git.createCommit({
      ...target,
      message: template.manifest.commitMessage,
      tree: String(asRecord(newTree).sha),
      parents: [headSha]
    });
    const commitSha = String(asRecord(newCommit).sha);
    let exists = true;
    try {
      await octokit.rest.git.getRef({ ...target, ref: `heads/${branch}` });
    } catch (error) {
      if (isRecord(error) && error.status === 404) {
        exists = false;
      } else {
        throw error;
      }
    }
    if (exists) {
      // The sync branch belongs to this job; it is reset onto the current head, as before.
      await octokit.rest.git.updateRef({ ...target, ref: `heads/${branch}`, sha: commitSha, force: true });
    } else {
      await octokit.rest.git.createRef({ ...target, ref: `refs/heads/${branch}`, sha: commitSha });
    }
    if (open) {
      logger.info('Files sync updated a sync pull request.', { ...meta, number: open.number, commitSha });
      return { outcome: 'updated', changes: changes.length };
    }
    const { data: pull } = await octokit.rest.pulls.create({
      ...target,
      head: branch,
      base,
      title: render(template.manifest.title, repo, base),
      body: render(template.manifest.body, repo, base)
    });
    const number = asRecord(pull).number;
    if (template.manifest.labels.length > 0) {
      await octokit.rest.issues.addLabels({ ...target, issue_number: number, labels: template.manifest.labels }).catch(() => undefined);
    }
    logger.info('Files sync opened a sync pull request.', { ...meta, number, commitSha });
    return { outcome: 'opened', changes: changes.length };
  } catch (error) {
    logger.warn('Files sync failed for a repository.', {
      ...meta,
      status: isRecord(error) ? error.status : undefined,
      error: error instanceof Error ? error.message : String(error)
    });
    return { outcome: 'failed', changes: 0 };
  }
}

/**
 * Whether a run is due: once a UTC day, at or after its hour. Template changes wait for it, so a day's template merges
 * reach each repository as one push to its sync pull request, and one CI run, rather than one each.
 */
export function isGitHubFilesSyncDue(config: GitHubFilesSyncConfig, state: { day?: string }, now: Date): boolean {
  return now.getUTCHours() >= config.hourUtc && state.day !== now.toISOString().slice(0, 10);
}

export async function runGitHubFilesSync(
  config: GitHubFilesSyncConfig,
  template: GitHubFilesSyncTemplate,
  octokit: GitHubFilesSyncOctokit,
  logger: GitHubFilesSyncLogger,
  pause: (milliseconds: number) => Promise<void> = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))
): Promise<Record<GitHubFilesSyncOutcome, number>> {
  const counts: Record<GitHubFilesSyncOutcome, number> = {
    opened: 0, updated: 0, 'up to date': 0, closed: 0, 'would open': 0, 'would update': 0, 'would close': 0, failed: 0
  };
  for (const repo of template.manifest.repositories) {
    const { outcome } = await syncGitHubRepositoryFiles(config, template, repo, octokit, logger);
    counts[outcome] += 1;
    if (outcome === 'opened' || outcome === 'updated') {
      // GitHub limits how fast content is created; the workflow waited 3 minutes per repository.
      await pause(5000);
    }
  }
  logger.info('Files sync ran.', { templateRepository: config.templateRepository, templateSha: template.sha, mode: config.mode, ...counts });
  return counts;
}

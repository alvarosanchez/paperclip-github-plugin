/**
 * Scheduled workflow dispatch: instead of a cron trigger in every repository, which starts a
 * runner each night whether or not anything changed, the plugin dispatches a workflow once a day
 * on the default branch of each matching repository, and only when that branch moved since the
 * workflow last ran successfully there (such as publishing snapshots).
 */
export const GITHUB_SCHEDULED_WORKFLOWS_JOB_KEY = 'workflows.scheduled';
export const GITHUB_SCHEDULED_WORKFLOWS_SCHEDULE = '7 * * * *';
const GITHUB_API_HEADERS = { 'X-GitHub-Api-Version': '2022-11-28' };
const WORKFLOW_FILE_PATTERN = /^[A-Za-z0-9_.-]+\.ya?ml$/;
const REPOSITORY_PATTERN = /^[a-z0-9_.-]+\/([a-z0-9_.-]+|\*)$/;

export interface GitHubScheduledWorkflowConfig {
  /** Stable id, used to remember the day it last ran. */
  id: string;
  /** The workflow file under .github/workflows, such as publish-snapshot.yml. It needs a workflow_dispatch trigger. */
  workflow: string;
  /** owner/repo or owner/* patterns. */
  repositories: string[];
  /** The UTC hour (0-23) it runs at, once a day. */
  hourUtc: number;
  /** Shadow mode only logs what it would dispatch. */
  mode: 'shadow' | 'enforce';
  skipPrivateRepositories: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeGitHubScheduledWorkflows(value: unknown, label = 'scheduled workflows'): GitHubScheduledWorkflowConfig[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const ids = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`${label}[${index}] must be an object.`);
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    const workflow = typeof entry.workflow === 'string' ? entry.workflow.trim() : '';
    const repositories = Array.isArray(entry.repositories)
      ? entry.repositories.filter((item): item is string => typeof item === 'string').map((item) => item.trim().toLowerCase())
      : [];
    const hourUtc = entry.hourUtc;
    if (!id || ids.has(id)) {
      throw new Error(`${label}[${index}] needs a unique id.`);
    }
    if (!WORKFLOW_FILE_PATTERN.test(workflow)) {
      throw new Error(`${label}[${index}].workflow must be a workflow file name, such as publish-snapshot.yml.`);
    }
    if (repositories.length === 0 || !repositories.every((item) => REPOSITORY_PATTERN.test(item))) {
      throw new Error(`${label}[${index}].repositories must name owner/repo or owner/* patterns.`);
    }
    if (typeof hourUtc !== 'number' || !Number.isInteger(hourUtc) || hourUtc < 0 || hourUtc > 23) {
      throw new Error(`${label}[${index}].hourUtc must be a whole hour from 0 to 23.`);
    }
    ids.add(id);
    return {
      id,
      workflow,
      repositories,
      hourUtc,
      mode: entry.mode === 'enforce' ? 'enforce' : 'shadow',
      skipPrivateRepositories: entry.skipPrivateRepositories !== false
    };
  });
}

export function matchesGitHubScheduledWorkflowRepository(config: GitHubScheduledWorkflowConfig, repository: string): boolean {
  const name = repository.toLowerCase();
  const owner = name.split('/')[0];
  return config.repositories.some((pattern) => pattern === name || pattern === `${owner}/*`);
}

/** Whether a workflow is due: at or after its hour on a UTC day it has not run yet. */
export function isGitHubScheduledWorkflowDue(config: GitHubScheduledWorkflowConfig, lastDay: string | undefined, now: Date): boolean {
  return now.getUTCHours() >= config.hourUtc && lastDay !== now.toISOString().slice(0, 10);
}

export interface GitHubScheduledWorkflowOctokit {
  paginate: (method: any, parameters: Record<string, unknown>) => Promise<unknown[]>;
  rest: {
    apps: { listReposAccessibleToInstallation: any };
    repos: { getBranch: (parameters: Record<string, unknown>) => Promise<{ data: unknown }> };
    actions: {
      listWorkflowRuns: (parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
      createWorkflowDispatch: (parameters: Record<string, unknown>) => Promise<unknown>;
    };
  };
}

export interface GitHubScheduledWorkflowLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

export type GitHubScheduledWorkflowDecision = 'dispatched' | 'would dispatch' | 'unchanged' | 'running' | 'no workflow' | 'failed';

/**
 * Dispatches the workflow on the repository's default branch unless its newest run there is for
 * the branch's current head and succeeded or is still going. A failed run at the same head is
 * dispatched again, as the nightly cron did.
 */
export async function dispatchGitHubScheduledWorkflow(
  config: GitHubScheduledWorkflowConfig,
  repository: { owner: string; repo: string; defaultBranch: string },
  octokit: GitHubScheduledWorkflowOctokit,
  logger: GitHubScheduledWorkflowLogger
): Promise<GitHubScheduledWorkflowDecision> {
  const target = { owner: repository.owner, repo: repository.repo, headers: GITHUB_API_HEADERS };
  const meta = { repository: `${repository.owner}/${repository.repo}`, workflow: config.workflow, branch: repository.defaultBranch };
  try {
    let runs: unknown[];
    try {
      const { data } = await octokit.rest.actions.listWorkflowRuns({
        ...target, workflow_id: config.workflow, branch: repository.defaultBranch, per_page: 1
      });
      runs = isRecord(data) && Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
    } catch (error) {
      if (isRecord(error) && error.status === 404) {
        return 'no workflow';
      }
      throw error;
    }
    const { data: branch } = await octokit.rest.repos.getBranch({ ...target, branch: repository.defaultBranch });
    const head = isRecord(branch) && isRecord(branch.commit) ? branch.commit.sha : undefined;
    const latest = runs.find(isRecord);
    if (latest && head && latest.head_sha === head) {
      if (latest.status !== 'completed') {
        return 'running';
      }
      if (latest.conclusion === 'success') {
        return 'unchanged';
      }
    }
    if (config.mode === 'shadow') {
      logger.info('A scheduled workflow would be dispatched (shadow mode).', { ...meta, head });
      return 'would dispatch';
    }
    await octokit.rest.actions.createWorkflowDispatch({ ...target, workflow_id: config.workflow, ref: repository.defaultBranch });
    logger.info('A scheduled workflow was dispatched.', { ...meta, head });
    return 'dispatched';
  } catch (error) {
    logger.warn('A scheduled workflow could not be dispatched.', {
      ...meta,
      status: isRecord(error) ? error.status : undefined,
      error: error instanceof Error ? error.message : String(error)
    });
    return 'failed';
  }
}

/** Runs one scheduled workflow over every repository of the installation that it matches. */
export async function runGitHubScheduledWorkflow(
  config: GitHubScheduledWorkflowConfig,
  octokit: GitHubScheduledWorkflowOctokit,
  logger: GitHubScheduledWorkflowLogger
): Promise<Record<GitHubScheduledWorkflowDecision, number>> {
  const counts: Record<GitHubScheduledWorkflowDecision, number> = {
    dispatched: 0, 'would dispatch': 0, unchanged: 0, running: 0, 'no workflow': 0, failed: 0
  };
  const repositories = await octokit.paginate(octokit.rest.apps.listReposAccessibleToInstallation, { per_page: 100, headers: GITHUB_API_HEADERS });
  for (const repository of repositories.filter(isRecord)) {
    const fullName = typeof repository.full_name === 'string' ? repository.full_name : '';
    const [owner, repo] = fullName.split('/');
    if (!owner || !repo || repository.archived === true || repository.disabled === true
      || (config.skipPrivateRepositories && repository.private === true)
      || !matchesGitHubScheduledWorkflowRepository(config, fullName)
      || typeof repository.default_branch !== 'string') {
      continue;
    }
    counts[await dispatchGitHubScheduledWorkflow(config, { owner, repo, defaultBranch: repository.default_branch }, octokit, logger)] += 1;
  }
  logger.info('A scheduled workflow ran.', { id: config.id, workflow: config.workflow, mode: config.mode, ...counts });
  return counts;
}

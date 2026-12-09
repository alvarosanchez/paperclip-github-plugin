/**
 * Comment commands: a pull request comment such as `/sonar <sha>` from someone with write access
 * dispatches a workflow, instead of an `issue_comment` trigger that starts a workflow run on every
 * comment of every issue and pull request only to skip it.
 */
const GITHUB_API_HEADERS = { 'X-GitHub-Api-Version': '2022-11-28' };
const WORKFLOW_FILE_PATTERN = /^[A-Za-z0-9_.-]+\.ya?ml$/;
const REPOSITORY_PATTERN = /^[a-z0-9_.-]+\/([a-z0-9_.-]+|\*)$/;
const COMMAND_PATTERN = /^\/[a-z][a-z0-9-]*$/;

export interface GitHubCommentWorkflowConfig {
  /** The command, the first word of the comment's first line, such as /sonar. */
  command: string;
  /** The workflow file dispatched on the default branch. It takes the inputs pr, sha and requested_by. */
  workflow: string;
  repositories: string[];
  /** Shadow mode only logs what it would dispatch. */
  mode: 'shadow' | 'enforce';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeGitHubCommentWorkflows(value: unknown, label = 'comment workflows'): GitHubCommentWorkflowConfig[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const commands = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`${label}[${index}] must be an object.`);
    }
    const command = typeof entry.command === 'string' ? entry.command.trim().toLowerCase() : '';
    const workflow = typeof entry.workflow === 'string' ? entry.workflow.trim() : '';
    const repositories = Array.isArray(entry.repositories)
      ? entry.repositories.filter((item): item is string => typeof item === 'string').map((item) => item.trim().toLowerCase())
      : [];
    if (!COMMAND_PATTERN.test(command) || commands.has(command)) {
      throw new Error(`${label}[${index}].command must be a unique command such as /sonar.`);
    }
    if (!WORKFLOW_FILE_PATTERN.test(workflow)) {
      throw new Error(`${label}[${index}].workflow must be a workflow file name, such as sonar-pr.yml.`);
    }
    if (repositories.length === 0 || !repositories.every((item) => REPOSITORY_PATTERN.test(item))) {
      throw new Error(`${label}[${index}].repositories must name owner/repo or owner/* patterns.`);
    }
    commands.add(command);
    return { command, workflow, repositories, mode: entry.mode === 'enforce' ? 'enforce' : 'shadow' };
  });
}

export interface GitHubCommentCommand {
  config: GitHubCommentWorkflowConfig;
  repository: string;
  owner: string;
  repo: string;
  defaultBranch: string;
  pullRequest: number;
  commentId: number;
  commenter: string;
  /** The full commit SHA the commenter reviewed, when given. */
  sha?: string;
  /** Why the command is refused before anything is dispatched, such as an abbreviated SHA. */
  problem?: string;
}

/** Whether a delivery could carry a comment command: a new comment on a pull request starting with '/'. */
export function isGitHubCommentCommandCandidate(event: string, payload: Record<string, unknown>): boolean {
  return event === 'issue_comment'
    && payload.action === 'created'
    && isRecord(payload.issue) && isRecord(payload.issue.pull_request)
    && isRecord(payload.comment) && typeof payload.comment.body === 'string'
    && payload.comment.body.trimStart().startsWith('/');
}

/** The command a comment carries for one of the configured workflows, or undefined. */
export function readGitHubCommentCommand(
  configs: GitHubCommentWorkflowConfig[],
  event: string,
  payload: Record<string, unknown>
): GitHubCommentCommand | undefined {
  if (!isGitHubCommentCommandCandidate(event, payload)) {
    return undefined;
  }
  const repository = isRecord(payload.repository) ? payload.repository : {};
  const fullName = typeof repository.full_name === 'string' ? repository.full_name : '';
  const [owner, repo] = fullName.split('/');
  const defaultBranch = typeof repository.default_branch === 'string' ? repository.default_branch : '';
  const comment = payload.comment as Record<string, unknown>;
  const issue = payload.issue as Record<string, unknown>;
  const commenter = isRecord(comment.user) && typeof comment.user.login === 'string' ? comment.user.login : '';
  if (!owner || !repo || !defaultBranch || !commenter || typeof issue.number !== 'number' || typeof comment.id !== 'number') {
    return undefined;
  }
  const words = String(comment.body).replace(/\r/g, '').split('\n')[0].trim().split(/\s+/);
  const name = (words[0] ?? '').toLowerCase();
  const lowerName = fullName.toLowerCase();
  const config = configs.find((entry) => entry.command === name
    && entry.repositories.some((pattern) => pattern === lowerName || pattern === `${owner.toLowerCase()}/*`));
  if (!config) {
    return undefined;
  }
  const command: GitHubCommentCommand = {
    config, repository: fullName, owner, repo, defaultBranch, pullRequest: issue.number, commentId: comment.id, commenter
  };
  const sha = words[1];
  if (sha !== undefined) {
    // The full 40 characters: a short prefix is cheap to grind, so it would not pin the reviewed commit.
    if (!/^[0-9a-fA-F]{40}$/.test(sha)) {
      command.problem = `\`${sha}\` is not a full 40 character commit SHA.`;
    } else {
      command.sha = sha.toLowerCase();
    }
  }
  return command;
}

export interface GitHubCommentWorkflowOctokit {
  rest: {
    actions: { createWorkflowDispatch: (parameters: Record<string, unknown>) => Promise<unknown> };
    reactions: { createForIssueComment: (parameters: Record<string, unknown>) => Promise<unknown> };
    issues: { createComment: (parameters: Record<string, unknown>) => Promise<unknown> };
  };
}

export interface GitHubCommentWorkflowLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

/**
 * Runs a comment command whose author the caller found to have write access: dispatches the
 * workflow with the pull request, the reviewed commit and the commenter, and acknowledges the
 * comment with an eyes reaction. A refused command gets a reply that says why.
 */
export async function runGitHubCommentCommand(
  command: GitHubCommentCommand,
  commenterCanWrite: boolean,
  octokit: GitHubCommentWorkflowOctokit,
  logger: GitHubCommentWorkflowLogger
): Promise<'dispatched' | 'would dispatch' | 'refused' | 'ignored' | 'failed'> {
  const target = { owner: command.owner, repo: command.repo, headers: GITHUB_API_HEADERS };
  const meta = { repository: command.repository, pullRequest: command.pullRequest, command: command.config.command, commenter: command.commenter };
  if (!commenterCanWrite) {
    // As before: only people with write access may run a command; anyone else gets nothing.
    logger.info('A comment command from someone without write access was ignored.', meta);
    return 'ignored';
  }
  if (command.config.mode === 'shadow') {
    logger.info('A comment command would be dispatched (shadow mode).', { ...meta, sha: command.sha, problem: command.problem });
    return 'would dispatch';
  }
  if (command.problem) {
    await octokit.rest.issues.createComment({
      ...target,
      issue_number: command.pullRequest,
      body: `@${command.commenter} ${command.problem} Pass the full SHA, or no SHA to use the current head.`
    }).catch(() => undefined);
    logger.info('A comment command was refused.', { ...meta, problem: command.problem });
    return 'refused';
  }
  try {
    await octokit.rest.actions.createWorkflowDispatch({
      ...target,
      workflow_id: command.config.workflow,
      ref: command.defaultBranch,
      inputs: { pr: String(command.pullRequest), sha: command.sha ?? '', requested_by: command.commenter }
    });
  } catch (error) {
    logger.warn('A comment command could not dispatch its workflow.', {
      ...meta,
      status: isRecord(error) ? error.status : undefined,
      error: error instanceof Error ? error.message : String(error)
    });
    await octokit.rest.issues.createComment({
      ...target,
      issue_number: command.pullRequest,
      body: `@${command.commenter} \`${command.config.workflow}\` could not be started; a maintainer can run it from the Actions tab.`
    }).catch(() => undefined);
    return 'failed';
  }
  await octokit.rest.reactions.createForIssueComment({ ...target, comment_id: command.commentId, content: 'eyes' }).catch(() => undefined);
  logger.info('A comment command dispatched its workflow.', { ...meta, sha: command.sha });
  return 'dispatched';
}

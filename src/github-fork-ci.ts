/**
 * Approving the workflow runs of a fork pull request, which GitHub holds for first-time
 * contributors until a maintainer approves them. An agent may approve them only when this file
 * gate passes: the pull request must not change anything that runs before or around the tests (CI
 * definitions, the build, the Gradle wrapper, scripts) and must not add binaries. The gate is plain
 * code, so text in the pull request cannot talk it into anything; the agent's own reading of the
 * diff comes on top of it, never instead of it.
 */
import type { Octokit } from '@octokit/rest';

const GITHUB_API_VERSION = '2022-11-28';
export const FORK_CI_MAX_FILES = 100;
export const FORK_CI_MAX_CHANGED_LINES = 2000;

/** Paths that change what CI runs or how the build runs. */
const BUILD_PATH_PATTERNS: Array<[RegExp, string]> = [
  [/^\.github\//, 'changes CI definitions or repository automation (.github/)'],
  [/(^|\/)buildSrc\//, 'changes build logic (buildSrc/)'],
  [/^gradle\//, 'changes the Gradle wrapper or version catalog (gradle/)'],
  [/(^|\/)gradlew(\.bat)?$/, 'changes the Gradle wrapper script'],
  [/(^|\/)[^/]+\.gradle(\.kts)?$/, 'changes a Gradle build script'],
  [/(^|\/)gradle\.properties$/, 'changes gradle.properties'],
  [/(^|\/)\.mvn\//, 'changes the Maven wrapper (.mvn/)'],
  [/(^|\/)(mvnw(\.cmd)?|pom\.xml|Makefile|Dockerfile|docker-compose\.ya?ml|package\.json|package-lock\.json)$/, 'changes a build or container definition']
];

/** Files that run as code outside the Java/Kotlin/Groovy compilation, or are not source at all. */
const SCRIPT_OR_BINARY = /\.(sh|bash|zsh|bat|cmd|ps1|py|rb|pl|js|mjs|cjs|ts|jar|war|zip|tar|gz|tgz|7z|class|so|dylib|dll|exe|bin|wasm)$/i;

export interface ForkCiChangedFile {
  filename: string;
  previous_filename?: string;
  status?: string;
  additions?: number;
  deletions?: number;
  patch?: string;
}

/** Reasons the gate refuses the pull request; empty when its files may run in CI without a maintainer. */
export function explainForkCiRisk(files: ForkCiChangedFile[], totalFiles = files.length): string[] {
  const reasons = new Set<string>();
  if (totalFiles > FORK_CI_MAX_FILES || files.length >= 3000) {
    reasons.add(`changes more than ${FORK_CI_MAX_FILES} files`);
  }
  let changedLines = 0;
  for (const file of files) {
    changedLines += (file.additions ?? 0) + (file.deletions ?? 0);
    for (const path of [file.filename, file.previous_filename].filter((value): value is string => Boolean(value))) {
      for (const [pattern, reason] of BUILD_PATH_PATTERNS) {
        if (pattern.test(path)) reasons.add(`${reason}: ${path}`);
      }
      if (SCRIPT_OR_BINARY.test(path)) reasons.add(`adds or changes a script or binary file: ${path}`);
    }
    // GitHub sends no patch for binary files (and for very large diffs).
    if (file.status !== 'removed' && file.patch === undefined && ((file.additions ?? 0) + (file.deletions ?? 0) > 0 || file.status === 'added')) {
      reasons.add(`has a file without a readable diff (binary or too large): ${file.filename}`);
    }
  }
  if (changedLines > FORK_CI_MAX_CHANGED_LINES) {
    reasons.add(`changes more than ${FORK_CI_MAX_CHANGED_LINES} lines`);
  }
  return [...reasons];
}

export interface ForkCiApprovalResult {
  pullRequestNumber: number;
  headSha: string;
  fork: boolean;
  refused: string[];
  approvedRunIds: number[];
}

/**
 * Checks the gate, then approves the pull request's head-commit workflow runs that wait for
 * approval. Nothing is approved when the gate refuses or the pull request is not from a fork.
 */
export async function approveForkPullRequestWorkflows(
  octokit: Octokit,
  owner: string,
  repo: string,
  pullRequestNumber: number
): Promise<ForkCiApprovalResult> {
  const headers = { 'X-GitHub-Api-Version': GITHUB_API_VERSION };
  const { data: pullRequest } = await octokit.rest.pulls.get({ owner, repo, pull_number: pullRequestNumber, headers });
  const headSha = pullRequest.head.sha;
  const headRepository = pullRequest.head.repo?.full_name?.toLowerCase();
  const baseRepository = pullRequest.base.repo.full_name.toLowerCase();
  const fork = Boolean(headRepository) && headRepository !== baseRepository;
  const result: ForkCiApprovalResult = { pullRequestNumber, headSha, fork, refused: [], approvedRunIds: [] };
  if (pullRequest.state !== 'open') {
    result.refused.push('the pull request is not open');
    return result;
  }
  if (!fork) {
    result.refused.push('the pull request is not from a fork, so GitHub holds none of its runs for approval');
    return result;
  }

  const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner, repo, pull_number: pullRequestNumber, per_page: 100, headers
  }) as ForkCiChangedFile[];
  result.refused.push(...explainForkCiRisk(files, pullRequest.changed_files ?? files.length));
  if (result.refused.length > 0) {
    return result;
  }

  const { data } = await octokit.rest.actions.listWorkflowRunsForRepo({
    owner, repo, head_sha: headSha, status: 'action_required', per_page: 100, headers
  });
  for (const run of data.workflow_runs) {
    if (run.head_sha !== headSha || run.head_repository?.full_name?.toLowerCase() !== headRepository) {
      continue;
    }
    await octokit.rest.actions.approveWorkflowRun({ owner, repo, run_id: run.id, headers });
    result.approvedRunIds.push(run.id);
  }
  return result;
}

/**
 * Review automation: runs the Micronaut template's `.github/scripts/risk-tier.py` on webhook
 * events, as the template's Actions workflows did, and posts the review policy as the App's own
 * `review-policy` check run (the classification sets labels and has no check of its own). The script stays the one source of the review logic; the
 * plugin only decides when to run it, gives it the files it reads, and reports what it returned.
 *
 * The script runs at a commit pinned in the config, never at a moving branch, so a template merge
 * changes nothing here until the config moves the pin. The rules it reads are data and come live
 * from `rulesRef` (the template's global rules) and the base branch (the repository's own rules
 * and CODEOWNERS).
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { Buffer } from 'node:buffer';
import { dirname, join } from 'node:path';
import { GitHubRateLimitPausedError, readGitHubScriptRateLimit } from './github-rate-limit.ts';

export type GitHubReviewAutomationMode = 'shadow' | 'enforce';
export type GitHubReviewAutomationCommand = 'event' | 'review' | 'issue' | 'automerge';

export interface GitHubReviewAutomationConfig {
  /** owner/repo or owner/* patterns the automation covers. */
  repositories: string[];
  /** `shadow` computes and reports without changing labels or requesting reviewers. */
  mode: GitHubReviewAutomationMode;
  /** Repository holding the script and the global rules, owner/repo. */
  scriptRepository: string;
  /** Commit the script is run at: a full SHA. */
  scriptRef: string;
  /** Ref the global rules are read at, `master` by default. */
  rulesRef: string;
  /** Secret holding TypeSafe's Jev API key. */
  typesafeApiKeyRef?: string;
  skipPrivateRepositories: boolean;
  /** The commands to run; all three by default. */
  commands: GitHubReviewAutomationCommand[];
  /** Merges files-sync pull requests once every check on their head passed. Enforce mode only. */
  syncMerge?: GitHubSyncMergeConfig;
  /** Marks draft pull requests ready for review once the App's review approved their head. */
  markReady?: GitHubMarkReadyConfig;
  /**
   * How the review policy is reported: `check` (the `review-policy` check run, the default), `both`
   * (also the `required-reviews` commit status, while the rulesets move to it) or `status` (only the
   * status; the App's open `review-policy` runs are retired). A pending status reads as a gate, where
   * an in-progress check run read as a job still running.
   */
  reviewReport: GitHubReviewReport;
}

export type GitHubReviewReport = 'check' | 'both' | 'status';

export interface GitHubMarkReadyConfig {
  /** `shadow` only logs which pull requests it would mark ready; `enforce` marks them. */
  mode: GitHubReviewAutomationMode;
  /**
   * Base branches whose drafts are marked ready, as anchored regular expressions. A pull request
   * stacked on another one's branch matches none, so it stays a draft until it is retargeted.
   */
  baseBranches: string[];
}

export const GITHUB_MARK_READY_DEFAULT_BASE_BRANCHES = ['master', 'main', '[0-9]+\\.[0-9]+\\.x'];

export interface GitHubSyncMergeConfig {
  /** Logins whose pull requests are sync pull requests, such as micronaut-build. */
  authors: string[];
  /** The head branch prefix of sync pull requests, such as sync-files-. */
  headPrefix: string;
  mergeMethod: 'squash' | 'merge' | 'rebase';
}

export const GITHUB_REVIEW_SCRIPT_PATH = '.github/scripts/risk-tier.py';
export const GITHUB_REVIEW_GLOBAL_RULES_PATH = '.github/risk-tiers.global.toml';
export const GITHUB_REVIEW_REPOSITORY_RULES_PATH = '.github/risk-tiers.toml';
/** Where read_codeowners looks, relative to the working directory. */
export const GITHUB_REVIEW_CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];
export const GITHUB_REVIEW_CHECK_NAMES: Record<'review', string> = {
  review: 'review-policy'
};
/**
 * The check the classification (`event`) posted before review-policy took it over. It posts none now:
 * the script keeps its summary for review-policy to show. Its open or failed runs are retired.
 */
export const GITHUB_RETIRED_RISK_TIER_CHECK = 'risk-tier';
/** The commit status the review policy is reported as, which the rulesets require from the App. */
export const GITHUB_REVIEW_STATUS_CONTEXT = 'required-reviews';
/** GitHub cuts commit status descriptions at 140 characters. */
const STATUS_DESCRIPTION_LIMIT = 140;
/** Marks the one comment the review policy keeps on a pull request, edited in place. */
export const GITHUB_REVIEW_COMMENT_MARKER = '<!-- cliponaut:review-policy -->';
/** The state file the App keeps the id of that comment in, beside the script's own files. */
const REVIEW_COMMENT_STATE_FILE = 'review-comment.json';
/** Labels whose change re-classifies a pull request, as the risk-tier workflow filters them. */
const RECLASSIFYING_LABEL_PREFIXES = ['risk-tier: ', 'ai-use: '];
const RECLASSIFYING_LABELS = new Set(['type: breaking', 'type: merge-up']);
const PULL_REQUEST_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'edited', 'labeled', 'unlabeled', 'ready_for_review', 'review_requested']);
/** Actions that only the review policy reads: it takes back review requests made before a pull request is ready. */
const REVIEW_ONLY_PULL_REQUEST_ACTIONS = new Set(['review_requested']);
const REVIEW_ACTIONS = new Set(['submitted', 'dismissed']);
const ISSUE_ACTIONS = new Set(['opened', 'edited']);
const ALL_COMMANDS: GitHubReviewAutomationCommand[] = ['event', 'review', 'issue', 'automerge'];
/** The label the script's automerge looks for. */
const T0_LABEL = 'risk-tier: t0';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function normalizeGitHubReviewAutomationConfig(value: unknown, label = 'review automation'): GitHubReviewAutomationConfig | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const repositories = Array.isArray(value.repositories)
    ? value.repositories.map(asString).filter((entry): entry is string => Boolean(entry)).map((entry) => entry.toLowerCase())
    : [];
  for (const repository of repositories) {
    if (!/^[a-z0-9_.-]+\/([a-z0-9_.-]+|\*)$/.test(repository)) {
      throw new Error(`${label}: repository "${repository}" must be owner/repo or owner/*.`);
    }
  }
  if (repositories.length === 0) {
    throw new Error(`${label}: repositories must name at least one owner/repo or owner/*.`);
  }
  const scriptRepository = asString(value.scriptRepository)?.toLowerCase() ?? 'micronaut-projects/micronaut-project-template';
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(scriptRepository)) {
    throw new Error(`${label}: scriptRepository must be owner/repo.`);
  }
  const scriptRef = asString(value.scriptRef)?.toLowerCase();
  if (!scriptRef || !/^[0-9a-f]{40}$/.test(scriptRef)) {
    throw new Error(`${label}: scriptRef must be a full commit SHA, so a template merge changes nothing until the pin moves.`);
  }
  const mode = value.mode === 'enforce' ? 'enforce' : 'shadow';
  const commands = Array.isArray(value.commands)
    ? ALL_COMMANDS.filter((command) => (value.commands as unknown[]).includes(command))
    : ALL_COMMANDS;
  // A secret id, or the `{ type: "secret_ref", secretId }` binding Paperclip stores it as.
  let syncMerge: GitHubSyncMergeConfig | undefined;
  if (isRecord(value.syncMerge)) {
    const authors = Array.isArray(value.syncMerge.authors)
      ? value.syncMerge.authors.map(asString).filter((entry): entry is string => Boolean(entry)).map((entry) => entry.toLowerCase())
      : [];
    const headPrefix = asString(value.syncMerge.headPrefix);
    if (authors.length === 0 || !headPrefix) {
      throw new Error(`${label}: syncMerge needs authors and a headPrefix, so it can only ever merge sync pull requests.`);
    }
    const method = value.syncMerge.mergeMethod;
    syncMerge = { authors, headPrefix, mergeMethod: method === 'merge' || method === 'rebase' ? method : 'squash' };
  }
  let markReady: GitHubMarkReadyConfig | undefined;
  if (isRecord(value.markReady)) {
    const baseBranches = Array.isArray(value.markReady.baseBranches)
      ? value.markReady.baseBranches.map(asString).filter((entry): entry is string => Boolean(entry))
      : GITHUB_MARK_READY_DEFAULT_BASE_BRANCHES;
    for (const pattern of baseBranches) {
      try {
        new RegExp(`^(?:${pattern})$`);
      } catch {
        throw new Error(`${label}: markReady base branch pattern "${pattern}" is not a valid regular expression.`);
      }
    }
    if (baseBranches.length === 0) {
      throw new Error(`${label}: markReady needs at least one base branch pattern.`);
    }
    markReady = { mode: value.markReady.mode === 'enforce' ? 'enforce' : 'shadow', baseBranches };
  }
  const typesafeApiKeyRef = asString(value.typesafeApiKeyRef)
    ?? (isRecord(value.typesafeApiKeyRef) && value.typesafeApiKeyRef.type === 'secret_ref' ? asString(value.typesafeApiKeyRef.secretId) : undefined);
  return {
    repositories,
    mode,
    scriptRepository,
    scriptRef,
    rulesRef: asString(value.rulesRef) ?? 'master',
    ...(typesafeApiKeyRef ? { typesafeApiKeyRef } : {}),
    skipPrivateRepositories: value.skipPrivateRepositories !== false,
    commands,
    ...(syncMerge ? { syncMerge } : {}),
    ...(markReady ? { markReady } : {}),
    reviewReport: value.reviewReport === 'both' || value.reviewReport === 'status' ? value.reviewReport : 'check'
  };
}

/** Search returns at most 1000 results for a query: ten pages of 100. */
const GITHUB_REVIEW_SWEEP_PAGES = 10;

/**
 * The open pull requests the automation covers, newest first, from the search API: one query per
 * owner of its repository patterns, public repositories only when private ones are skipped. The
 * search sorts by creation, newest first, and stops at 1000 results, so a query that fills all ten
 * pages goes on with a query for the pull requests created up to the oldest one it saw.
 */
export async function collectGitHubReviewSweepTargets(
  config: GitHubReviewAutomationConfig,
  search: (query: string, page: number) => Promise<Record<string, unknown>[]>
): Promise<Array<{ repository: string; number: number }>> {
  const found = new Map<string, { repository: string; number: number }>();
  const owners = [...new Set(config.repositories.map((pattern) => pattern.split('/')[0]))];
  for (const owner of owners) {
    const base = `is:pr is:open archived:false user:${owner}${config.skipPrivateRepositories ? ' is:public' : ''}`;
    let createdUpTo: string | undefined;
    for (;;) {
      const query = createdUpTo ? `${base} created:<=${createdUpTo}` : base;
      let oldest: string | undefined;
      let full = true;
      for (let page = 1; page <= GITHUB_REVIEW_SWEEP_PAGES; page += 1) {
        const items = await search(query, page);
        for (const item of items) {
          const repository = (asString(item.repository_url) ?? '').replace(/^.*\/repos\//, '').toLowerCase();
          if (typeof item.number === 'number' && matchesGitHubReviewRepository(config, repository)) {
            found.set(`${repository}#${item.number}`, { repository, number: item.number });
          }
          oldest = asString(item.created_at) ?? oldest;
        }
        if (items.length < 100) {
          full = false;
          break;
        }
      }
      // A full window whose oldest pull request is where it started would repeat itself forever.
      if (!full || !oldest || oldest === createdUpTo) {
        break;
      }
      createdUpTo = oldest.replace(/\.\d+Z$/, 'Z');
    }
  }
  return [...found.values()];
}

export function matchesGitHubReviewRepository(config: GitHubReviewAutomationConfig, repository: string): boolean {
  const name = repository.toLowerCase();
  const [owner] = name.split('/');
  return config.repositories.some((pattern) => pattern === name || pattern === `${owner}/*`);
}

/** One run of the script for one pull request or issue. */
export interface GitHubReviewJob {
  command: GitHubReviewAutomationCommand;
  repository: string;
  number: number;
  /** The delivery's payload, for commands that read the event itself (event, issue). */
  payload?: Record<string, unknown>;
}

/** A commit whose checks changed: the review policy of its open pull requests runs again. */
export interface GitHubReviewHeadChange {
  repository: string;
  headSha: string;
  pullRequestNumbers: number[];
}

export interface GitHubReviewWork {
  jobs: GitHubReviewJob[];
  head?: GitHubReviewHeadChange;
}

/**
 * Which script runs a delivery asks for. Check and status events of the App itself are left out,
 * since its own `review-policy` check would otherwise start the policy again.
 */
export function describeGitHubReviewWork(
  config: GitHubReviewAutomationConfig,
  event: string,
  payload: Record<string, unknown>,
  appSlug: string | undefined
): GitHubReviewWork | undefined {
  const repositoryRecord = isRecord(payload.repository) ? payload.repository : {};
  const repository = asString(repositoryRecord.full_name);
  if (!repository || !matchesGitHubReviewRepository(config, repository)) {
    return undefined;
  }
  if (config.skipPrivateRepositories && repositoryRecord.private === true) {
    return undefined;
  }
  const action = asString(payload.action) ?? '';
  const wants = (command: GitHubReviewAutomationCommand) => config.commands.includes(command);
  const ownApp = (record: unknown) => isRecord(record) && isRecord(record.app) && appSlug !== undefined
    && asString(record.app.slug)?.toLowerCase() === appSlug.toLowerCase();

  if (event === 'pull_request' && isRecord(payload.pull_request) && PULL_REQUEST_ACTIONS.has(action)) {
    const pullRequest = payload.pull_request;
    const number = typeof pullRequest.number === 'number' ? pullRequest.number : undefined;
    if (!number || pullRequest.state === 'closed') {
      return undefined;
    }
    const labelName = isRecord(payload.label) ? asString(payload.label.name)?.toLowerCase() : undefined;
    const labelEvent = action === 'labeled' || action === 'unlabeled';
    const reclassifies = !REVIEW_ONLY_PULL_REQUEST_ACTIONS.has(action) && (!labelEvent || (labelName !== undefined
      && (RECLASSIFYING_LABEL_PREFIXES.some((prefix) => labelName.startsWith(prefix)) || RECLASSIFYING_LABELS.has(labelName))));
    // The script's own label changes come back as label events; the review policy reads labels, so
    // it runs on every label change, and the classification only on the ones that change it.
    const jobs: GitHubReviewJob[] = [];
    if (wants('event') && reclassifies && pullRequest.draft !== true) {
      jobs.push({ command: 'event', repository, number, payload });
    }
    if (wants('review')) {
      jobs.push({ command: 'review', repository, number });
    }
    return jobs.length > 0 ? { jobs } : undefined;
  }

  if (event === 'pull_request_review' && isRecord(payload.pull_request) && REVIEW_ACTIONS.has(action)) {
    const number = typeof payload.pull_request.number === 'number' ? payload.pull_request.number : undefined;
    if (!number) {
      return undefined;
    }
    const jobs: GitHubReviewJob[] = [];
    // The App's own reviews can carry the tier its AI reviewer assessed (or take it back when dismissed
    // or superseded), so they reclassify the pull request first. Jev is not asked again: the script
    // treats a review event as one that changes nothing Jev reads.
    const reviewer = isRecord(payload.review) && isRecord(payload.review.user) ? asString(payload.review.user.login)?.toLowerCase() : undefined;
    if (wants('event') && appSlug !== undefined && reviewer === `${appSlug.toLowerCase()}[bot]` && payload.pull_request.draft !== true) {
      jobs.push({ command: 'event', repository, number, payload });
    }
    if (wants('review')) {
      jobs.push({ command: 'review', repository, number });
    }
    return jobs.length > 0 ? { jobs } : undefined;
  }

  if (event === 'issues' && isRecord(payload.issue) && ISSUE_ACTIONS.has(action) && wants('issue')) {
    const number = typeof payload.issue.number === 'number' ? payload.issue.number : undefined;
    return number ? { jobs: [{ command: 'issue', repository, number, payload }] } : undefined;
  }

  if (!wants('review')) {
    return undefined;
  }
  if ((event === 'check_suite' || event === 'check_run') && action === 'completed') {
    const record = isRecord(payload[event]) ? payload[event] as Record<string, unknown> : undefined;
    if (!record || ownApp(record) || (event === 'check_run' && isRecord(record.check_suite) && ownApp(record.check_suite))) {
      return undefined;
    }
    const headSha = asString(record.head_sha);
    const pullRequests = Array.isArray(record.pull_requests) ? record.pull_requests : [];
    return headSha ? {
      jobs: [],
      head: {
        repository,
        headSha,
        pullRequestNumbers: pullRequests.map((entry) => (isRecord(entry) && typeof entry.number === 'number' ? entry.number : 0)).filter(Boolean)
      }
    } : undefined;
  }
  if (event === 'status') {
    if (payload.context === GITHUB_REVIEW_STATUS_CONTEXT) {
      // The App's own review status: running the policy again would only post it again.
      return undefined;
    }
    const headSha = asString(payload.sha);
    const state = asString(payload.state);
    // A pending status cannot make the policy pass or fail any differently: wait for its result.
    return headSha && state !== 'pending' ? { jobs: [], head: { repository, headSha, pullRequestNumbers: [] } } : undefined;
  }
  return undefined;
}

/**
 * What one script run returned, as RISK_TIER_RESULT or, from older scripts, the exit code and step summary.
 * `pending` is not a GitHub conclusion: the check is left in progress, as a wait that blocks the merge without
 * reading as failed CI (an unmet review policy).
 */
export interface GitHubReviewOutcome {
  conclusion: 'success' | 'failure' | 'neutral' | 'pending';
  title: string;
  summary: string;
  /** The review command's one line for the commit status. */
  description?: string;
  /** The comment the review command wants on the pull request; null removes the App's earlier one. */
  comment?: string | null;
}

const CHECK_SUMMARY_LIMIT = 60_000;

/** Reads the script's result file, falling back to the exit code and step summary when it has none. */
export function readGitHubReviewOutcome(
  command: GitHubReviewAutomationCommand,
  exitCode: number,
  resultJson: string | undefined,
  stepSummary: string,
  stdout: string
): GitHubReviewOutcome {
  if (resultJson) {
    try {
      const parsed = JSON.parse(resultJson) as Record<string, unknown>;
      const conclusion = parsed.conclusion === 'success' || parsed.conclusion === 'failure' || parsed.conclusion === 'neutral'
        || parsed.conclusion === 'pending'
        ? parsed.conclusion
        : undefined;
      if (conclusion) {
        const description = asString(parsed.description);
        return {
          conclusion,
          title: asString(parsed.title) ?? defaultTitle(command, conclusion),
          summary: (asString(parsed.summary) ?? stepSummary).slice(0, CHECK_SUMMARY_LIMIT),
          ...(description ? { description } : {}),
          ...('comment' in parsed ? { comment: typeof parsed.comment === 'string' && parsed.comment.trim() ? parsed.comment : null } : {})
        };
      }
    } catch {
      // An unreadable result file falls back to the exit code below.
    }
  }
  const conclusion = exitCode === 0 ? 'success' : 'failure';
  const error = /^::error(?: title=([^:]*))?::(.*)$/m.exec(stdout);
  return {
    conclusion,
    title: error ? (error[1] || error[2]).slice(0, 200) : defaultTitle(command, conclusion),
    summary: (stepSummary || stdout).slice(0, CHECK_SUMMARY_LIMIT)
  };
}

function defaultTitle(command: GitHubReviewAutomationCommand, conclusion: GitHubReviewOutcome['conclusion']): string {
  const what = command === 'review' ? 'Review policy' : command === 'event' ? 'Risk tier' : command === 'automerge' ? 'T0 automerge' : 'Issue type';
  return conclusion === 'success' ? `${what}: passed`
    : conclusion === 'neutral' ? `${what}: no verdict`
      : conclusion === 'pending' ? `${what}: waiting` : `${what}: failed`;
}

/**
 * In shadow mode the checks never fail or wait: a failure or a wait is reported as neutral, so that a shadow check
 * cannot hold anything up while the Actions workflows still decide.
 */
export function shadowGitHubReviewOutcome(outcome: GitHubReviewOutcome): GitHubReviewOutcome {
  if (outcome.conclusion !== 'failure' && outcome.conclusion !== 'pending') {
    return outcome;
  }
  const would = outcome.conclusion === 'pending' ? 'wait' : 'fail';
  return {
    conclusion: 'neutral',
    title: `Shadow, would ${would}: ${outcome.title}`.slice(0, 200),
    summary: `This check runs in shadow mode and never fails. Enforced, it would ${would}:\n\n${outcome.summary}`.slice(0, CHECK_SUMMARY_LIMIT)
  };
}

/** The script arguments for a command. Shadow mode never changes labels or requests reviewers. */
export function buildGitHubReviewArguments(
  command: GitHubReviewAutomationCommand,
  mode: GitHubReviewAutomationMode,
  repository?: string,
  number?: number
): string[] {
  const args = ['--rules', 'global-rules.toml', '--repository-rules', GITHUB_REVIEW_REPOSITORY_RULES_PATH, command];
  if (command === 'automerge' && repository && number) {
    // One pull request, not every [automerge] repository of the organisation.
    const [owner, name] = repository.split('/');
    args.push('--owner', owner, '--repository', name, '--number', String(number));
  }
  if (mode === 'shadow' && (command === 'event' || command === 'issue' || command === 'automerge')) {
    args.push('--dry-run');
  }
  if (mode === 'enforce' && command === 'review') {
    args.push('--request');
  }
  return args;
}

export interface GitHubReviewRunInput {
  command: GitHubReviewAutomationCommand;
  mode: GitHubReviewAutomationMode;
  script: string;
  globalRules: string;
  /** Files read from the base branch, by path relative to the repository root. */
  baseFiles: Record<string, string>;
  event: Record<string, unknown>;
  repository: string;
  token: string;
  typesafeApiKey?: string;
  appLogin?: string;
  /**
   * The script's RISK_TIER_STATE directory for this pull request or issue, by file name
   * (state.json holds Jev's last answer, labels.json the labels the script set itself).
   */
  state?: Record<string, string>;
  /** The pull request or issue, for commands that take it as arguments (automerge). */
  number?: number;
  python?: string;
  timeoutMs?: number;
}

export interface GitHubReviewRunResult {
  outcome: GitHubReviewOutcome;
  exitCode: number;
  /** The state directory after the run, to keep for the next one; absent when nothing changed. */
  state?: Record<string, string>;
  stdout: string;
  stderr: string;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const STATE_FILE_LIMIT = 256 * 1024;

/** State files are plain names the script writes, such as state.json and labels.json. */
function isStateFileName(name: string): boolean {
  return /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.json$/.test(name);
}

function sameState(left: Record<string, string>, right: Record<string, string>): boolean {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => right[key] === left[key]);
}
const OUTPUT_LIMIT = 4 * 1024 * 1024;

/**
 * Runs the script once in a fresh directory, with only the variables it reads. Its working
 * directory holds the base branch's rules and CODEOWNERS and nothing else, and is removed after.
 */
export async function runGitHubReviewScript(input: GitHubReviewRunInput): Promise<GitHubReviewRunResult> {
  const directory = await mkdtemp(join(tmpdir(), 'paperclip-review-'));
  try {
    await writeFile(join(directory, 'risk-tier.py'), input.script);
    await writeFile(join(directory, 'global-rules.toml'), input.globalRules);
    await writeFile(join(directory, 'event.json'), JSON.stringify(input.event));
    for (const [path, content] of Object.entries(input.baseFiles)) {
      const target = join(directory, path);
      if (!target.startsWith(directory + '/')) {
        continue;
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    const stateDirectory = join(directory, 'state');
    await mkdir(stateDirectory);
    for (const [name, content] of Object.entries(input.state ?? {})) {
      if (isStateFileName(name)) {
        await writeFile(join(stateDirectory, name), content);
      }
    }
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: directory,
      LANG: 'C.UTF-8',
      PYTHONDONTWRITEBYTECODE: '1',
      GITHUB_API_URL: 'https://api.github.com',
      GITHUB_REPOSITORY: input.repository,
      GITHUB_EVENT_PATH: join(directory, 'event.json'),
      GITHUB_STEP_SUMMARY: join(directory, 'summary.md'),
      GITHUB_OUTPUT: join(directory, 'output.txt'),
      RISK_TIER_STATE: stateDirectory,
      RISK_TIER_RESULT: join(directory, 'result.json'),
      GITHUB_TOKEN: input.token,
      ...(input.appLogin ? { RISK_TIER_ACTOR: input.appLogin } : {}),
      ...(input.typesafeApiKey ? { TYPESAFE_API_KEY: input.typesafeApiKey } : {})
    };
    const args = ['-I', join(directory, 'risk-tier.py'), ...buildGitHubReviewArguments(input.command, input.mode, input.repository, input.number)];
    const { exitCode, stdout, stderr } = await new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve) => {
      execFile(input.python ?? 'python3', args, {
        cwd: directory,
        env,
        timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: OUTPUT_LIMIT,
        encoding: 'utf8'
      }, (error, out, err) => {
        const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
          ? (error as unknown as { code: number }).code
          : -1) : 0;
        resolve({ exitCode: code, stdout: String(out ?? ''), stderr: String(err ?? '') || (error && code === -1 ? error.message : '') });
      });
    });
    const read = async (name: string) => readFile(join(directory, name), 'utf8').catch(() => undefined);
    const resultJson = await read('result.json');
    const stepSummary = (await read('summary.md')) ?? '';
    const state: Record<string, string> = {};
    for (const name of await readdir(stateDirectory).catch(() => [] as string[])) {
      const content = isStateFileName(name) ? await read(join('state', name)) : undefined;
      if (content !== undefined && content.length <= STATE_FILE_LIMIT) {
        state[name] = content;
      }
    }
    let outcome = readGitHubReviewOutcome(input.command, exitCode, resultJson, stepSummary, stdout);
    if (exitCode === -1) {
      outcome = {
        conclusion: 'neutral',
        title: 'The review automation could not run',
        summary: (stderr || 'The script did not finish.').slice(0, CHECK_SUMMARY_LIMIT)
      };
    }
    if (input.mode === 'shadow') {
      outcome = shadowGitHubReviewOutcome(outcome);
    }
    return {
      outcome,
      exitCode,
      ...(sameState(state, input.state ?? {}) ? {} : { state }),
      stdout,
      stderr
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Runs jobs one key at a time: a job for a pull request and command that is already queued or
 * running is folded into one more run after it, so a burst of events costs at most two runs.
 */
export class GitHubReviewQueue {
  private readonly pending = new Map<string, { job: () => Promise<void>; rerun: boolean; running: boolean }>();
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly concurrency = 2, private readonly delayMs = 5_000) {}

  enqueue(key: string, job: () => Promise<void>): void {
    const existing = this.pending.get(key);
    if (existing) {
      existing.job = job;
      if (existing.running) {
        existing.rerun = true;
      }
      return;
    }
    const entry = { job, rerun: false, running: false };
    this.pending.set(key, entry);
    void this.start(key, entry);
  }

  /** Resolves once nothing is queued or running. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  private async start(key: string, entry: { job: () => Promise<void>; rerun: boolean; running: boolean }): Promise<void> {
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    await this.acquire();
    try {
      do {
        entry.rerun = false;
        entry.running = true;
        try {
          await entry.job();
        } catch {
          // The job logs its own failure.
        }
      } while (entry.rerun);
    } finally {
      this.pending.delete(key);
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.concurrency) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active += 1;
  }

  private release(): void {
    this.active -= 1;
    this.waiting.shift()?.();
  }
}

const GITHUB_API_HEADERS = { 'X-GitHub-Api-Version': '2026-03-10' };
/** Stands for the repository's default branch when reading a file. */
const DEFAULT_BRANCH_REF = 'HEAD';

/** The few Octokit calls the automation makes, so tests can stand in for GitHub. */
export interface GitHubReviewOctokit {
  graphql?: <T = unknown>(query: string, variables?: Record<string, unknown>) => Promise<T>;
  rest: {
    pulls: {
      get(params: { owner: string; repo: string; pull_number: number; headers?: Record<string, string> }): Promise<{ data: unknown }>;
      listReviews(params: { owner: string; repo: string; pull_number: number; per_page?: number; page?: number; headers?: Record<string, string> }): Promise<{ data: unknown }>;
      merge(params: { owner: string; repo: string; pull_number: number; sha: string; merge_method: 'squash' | 'merge' | 'rebase'; headers?: Record<string, string> }): Promise<unknown>;
    };
    git: {
      deleteRef(params: { owner: string; repo: string; ref: string; headers?: Record<string, string> }): Promise<unknown>;
    };
    issues: {
      get(params: { owner: string; repo: string; issue_number: number; headers?: Record<string, string> }): Promise<{ data: unknown }>;
      createComment(params: { owner: string; repo: string; issue_number: number; body: string; headers?: Record<string, string> }): Promise<{ data: unknown }>;
      updateComment(params: { owner: string; repo: string; comment_id: number; body: string; headers?: Record<string, string> }): Promise<unknown>;
      deleteComment(params: { owner: string; repo: string; comment_id: number; headers?: Record<string, string> }): Promise<unknown>;
    };
    repos: {
      getContent(params: { owner: string; repo: string; path: string; ref?: string; headers?: Record<string, string> }): Promise<{ data: unknown }>;
      listPullRequestsAssociatedWithCommit(params: { owner: string; repo: string; commit_sha: string; headers?: Record<string, string> }): Promise<{ data: unknown }>;
      getBranchRules(params: { owner: string; repo: string; branch: string; per_page?: number; headers?: Record<string, string> }): Promise<{ data: unknown }>;
      getCombinedStatusForRef(params: { owner: string; repo: string; ref: string; per_page?: number; headers?: Record<string, string> }): Promise<{ data: unknown }>;
      createCommitStatus(params: {
        owner: string;
        repo: string;
        sha: string;
        state: 'pending' | 'success' | 'failure' | 'error';
        context: string;
        description: string;
        target_url?: string;
        headers?: Record<string, string>;
      }): Promise<unknown>;
    };
    checks: {
      listForRef(params: { owner: string; repo: string; ref: string; check_name?: string; filter?: 'latest'; per_page?: number; page?: number; headers?: Record<string, string> }): Promise<{ data: unknown }>;
      update(params: {
        owner: string;
        repo: string;
        check_run_id: number;
        status: 'completed';
        conclusion: 'neutral' | 'success';
        completed_at: string;
        output: { title: string; summary: string };
        headers?: Record<string, string>;
      }): Promise<unknown>;
      create(params: {
        owner: string;
        repo: string;
        name: string;
        head_sha: string;
        status: 'completed' | 'in_progress';
        conclusion?: Exclude<GitHubReviewOutcome['conclusion'], 'pending'>;
        completed_at?: string;
        output: { title: string; summary: string };
        headers?: Record<string, string>;
      }): Promise<unknown>;
    };
  };
}

export interface GitHubReviewLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface GitHubReviewDependencies {
  octokit: GitHubReviewOctokit;
  /** The installation token the script calls GitHub with. */
  token: string;
  /** The App's bot login, such as cliponaut[bot]: the labels the script records as its own. */
  appLogin?: string;
  typesafeApiKey?: string;
  logger: GitHubReviewLogger;
  loadState(key: string): Promise<Record<string, string> | undefined>;
  saveState(key: string, state: Record<string, string>): Promise<void>;
  run?: (input: GitHubReviewRunInput) => Promise<GitHubReviewRunResult>;
}

function splitRepository(repository: string): { owner: string; repo: string } {
  const [owner, repo] = repository.split('/');
  return { owner, repo };
}

function isNotFound(error: unknown): boolean {
  return isRecord(error) && error.status === 404;
}

/** A file's text at a ref, or undefined when the file is not there. */
async function readGitHubFile(octokit: GitHubReviewOctokit, repository: string, path: string, ref: string): Promise<string | undefined> {
  try {
    const { data } = await octokit.rest.repos.getContent({
      ...splitRepository(repository),
      path,
      ...(ref === DEFAULT_BRANCH_REF ? {} : { ref }),
      headers: GITHUB_API_HEADERS
    });
    if (isRecord(data) && data.type === 'file' && typeof data.content === 'string') {
      return Buffer.from(data.content, 'base64').toString('utf8');
    }
    return undefined;
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

const FILE_CACHE_LIMIT = 200;
const RULES_CACHE_TTL_MS = 5 * 60_000;
/** Files at a commit never change, so they are kept until the cache is full; files at a branch for five minutes. */
const fileCache = new Map<string, { value: string | undefined; expiresAt: number }>();

async function readCachedGitHubFile(
  octokit: GitHubReviewOctokit,
  repository: string,
  path: string,
  ref: string
): Promise<string | undefined> {
  const key = `${repository}@${ref}:${path}`;
  const cached = fileCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const value = await readGitHubFile(octokit, repository, path, ref);
  const pinned = /^[0-9a-f]{40}$/.test(ref);
  fileCache.set(key, { value, expiresAt: pinned ? Number.POSITIVE_INFINITY : Date.now() + RULES_CACHE_TTL_MS });
  if (fileCache.size > FILE_CACHE_LIMIT) {
    fileCache.delete(fileCache.keys().next().value as string);
  }
  return value;
}

/** For tests. */
export function clearGitHubReviewFileCache(): void {
  fileCache.clear();
}

/** The key the script's state directory is kept under for one pull request or issue. */
export function getGitHubReviewStateKey(repository: string, number: number): string {
  return `${repository.toLowerCase()}#${number}`;
}

/** The open pull requests whose head is a commit, when the delivery did not list them (forks, statuses). */
export async function resolveGitHubReviewHeadPullRequests(
  octokit: GitHubReviewOctokit,
  head: GitHubReviewHeadChange
): Promise<number[]> {
  if (head.pullRequestNumbers.length > 0) {
    return head.pullRequestNumbers;
  }
  const { data } = await octokit.rest.repos.listPullRequestsAssociatedWithCommit({
    ...splitRepository(head.repository),
    commit_sha: head.headSha,
    headers: GITHUB_API_HEADERS
  });
  return (Array.isArray(data) ? data : [])
    .filter((pullRequest) => isRecord(pullRequest) && pullRequest.state === 'open'
      && isRecord(pullRequest.head) && pullRequest.head.sha === head.headSha && typeof pullRequest.number === 'number')
    .map((pullRequest) => (pullRequest as { number: number }).number);
}

/**
 * Runs one job: reads the pull request or issue as it is now, runs the script with the files it
 * reads, keeps its state directory, and posts its outcome as a completed check run on the head.
 * Issues have no head: their outcome is only logged.
 */
export async function runGitHubReviewJob(
  config: GitHubReviewAutomationConfig,
  job: GitHubReviewJob,
  deps: GitHubReviewDependencies
): Promise<GitHubReviewOutcome | undefined> {
  const { octokit } = deps;
  const target = splitRepository(job.repository);
  let event: Record<string, unknown>;
  let headSha: string | undefined;
  let baseSha: string;
  if (job.command === 'issue') {
    const { data: issue } = await octokit.rest.issues.get({ ...target, issue_number: job.number, headers: GITHUB_API_HEADERS });
    if (!isRecord(issue) || issue.state !== 'open' || isRecord(issue.pull_request)) {
      return undefined;
    }
    event = { ...(job.payload ?? {}), issue };
    baseSha = config.rulesRef;
  } else {
    const { data: pullRequest } = await octokit.rest.pulls.get({ ...target, pull_number: job.number, headers: GITHUB_API_HEADERS });
    if (!isRecord(pullRequest) || pullRequest.state !== 'open') {
      return undefined;
    }
    if (job.command === 'event' && pullRequest.draft === true) {
      return undefined;
    }
    if (job.command === 'review' && pullRequest.draft === true && config.markReady) {
      // A draft the App approved is marked ready; GitHub's ready_for_review event then runs the
      // classification, CI and the review policy. The policy still runs on this draft now.
      await markGitHubPullRequestReadyIfApproved(config.markReady, job.repository, pullRequest, deps);
    }
    headSha = isRecord(pullRequest.head) ? asString(pullRequest.head.sha) : undefined;
    const base = isRecord(pullRequest.base) ? asString(pullRequest.base.sha) : undefined;
    if (!headSha || !base) {
      return undefined;
    }
    baseSha = base;
    // The delivery's copy of the pull request can be stale (a coalesced burst, labels the last run set).
    event = { ...(job.payload ?? { action: 'synchronize' }), pull_request: pullRequest };
  }

  const script = await readCachedGitHubFile(octokit, config.scriptRepository, GITHUB_REVIEW_SCRIPT_PATH, config.scriptRef);
  const globalRules = await readCachedGitHubFile(octokit, config.scriptRepository, GITHUB_REVIEW_GLOBAL_RULES_PATH, config.rulesRef);
  if (!script || !globalRules) {
    throw new Error(`${config.scriptRepository} has no ${!script ? `${GITHUB_REVIEW_SCRIPT_PATH} at ${config.scriptRef}` : `${GITHUB_REVIEW_GLOBAL_RULES_PATH} at ${config.rulesRef}`}.`);
  }
  const baseFiles: Record<string, string> = {};
  const basePaths = job.command === 'review'
    ? [GITHUB_REVIEW_REPOSITORY_RULES_PATH, ...GITHUB_REVIEW_CODEOWNERS_PATHS]
    : [GITHUB_REVIEW_REPOSITORY_RULES_PATH];
  // Issues read the repository's rules at its default branch: there is no base commit.
  const baseRef = job.command === 'issue' ? undefined : baseSha;
  for (const path of basePaths) {
    const content = await readCachedGitHubFile(octokit, job.repository, path, baseRef ?? DEFAULT_BRANCH_REF);
    if (content !== undefined) {
      baseFiles[path] = content;
    }
  }

  const stateKey = getGitHubReviewStateKey(job.repository, job.number);
  const state = await deps.loadState(stateKey);
  const result = await (deps.run ?? runGitHubReviewScript)({
    command: job.command,
    mode: config.mode,
    script,
    globalRules,
    baseFiles,
    event,
    repository: job.repository,
    token: deps.token,
    ...(deps.typesafeApiKey ? { typesafeApiKey: deps.typesafeApiKey } : {}),
    ...(deps.appLogin ? { appLogin: deps.appLogin } : {}),
    ...(state ? { state } : {})
  });
  if (result.state) {
    await deps.saveState(stateKey, result.state);
  }
  // A run that GitHub's rate limit stopped decided nothing: no check, so the job runs again after the reset.
  const limitedUntil = readGitHubScriptRateLimit(result.exitCode, result.stderr);
  if (limitedUntil !== undefined) {
    throw new GitHubRateLimitPausedError(limitedUntil);
  }

  const meta = {
    repository: job.repository,
    number: job.number,
    command: job.command,
    mode: config.mode,
    exitCode: result.exitCode,
    conclusion: result.outcome.conclusion,
    title: result.outcome.title
  };
  if (job.command === 'event' && headSha) {
    // The classification has no check of its own: the label is the result, and review-policy, which
    // runs next, shows why (or why it could not classify) and waits for it.
    deps.logger.info('Review automation classified the pull request.', { ...meta, headSha });
    await retireGitHubRiskTierChecks(job.repository, headSha, deps);
    return result.outcome;
  }
  if (job.command !== 'review' || !headSha) {
    deps.logger.info('Review automation ran.', meta);
    return result.outcome;
  }
  const pullRequest = event.pull_request as Record<string, unknown>;
  if (config.reviewReport !== 'status') {
    await octokit.rest.checks.create({
      ...target,
      name: GITHUB_REVIEW_CHECK_NAMES.review,
      head_sha: headSha,
      // A wait stays in progress: as a required check it blocks the merge without showing as failed.
      ...(result.outcome.conclusion === 'pending'
        ? { status: 'in_progress' as const }
        : { status: 'completed' as const, conclusion: result.outcome.conclusion, completed_at: new Date().toISOString() }),
      output: { title: result.outcome.title.slice(0, 200), summary: result.outcome.summary || result.outcome.title },
      headers: GITHUB_API_HEADERS
    });
  }
  let commentUrl: string | undefined;
  if (config.reviewReport !== 'check') {
    const kept = await syncGitHubReviewComment(job.repository, job.number, result.outcome, result.state ?? state ?? {}, deps);
    commentUrl = kept.url;
    if (kept.state) {
      await deps.saveState(stateKey, kept.state);
    }
    await postGitHubReviewStatus(job.repository, headSha, result.outcome, commentUrl ?? asString(pullRequest.html_url), deps);
  }
  if (config.reviewReport === 'status') {
    await retireGitHubReviewPolicyChecks(job.repository, headSha, result.outcome, deps);
  }
  // A head classified before the risk-tier check was dropped keeps its old run until it is classified
  // again; the review policy runs far more often (checks, reviews, the sweep), so it retires them too.
  await retireGitHubRiskTierChecks(job.repository, headSha, deps);
  deps.logger.info('Review automation posted its check.', { ...meta, headSha, report: config.reviewReport });
  if (job.command === 'review' && config.syncMerge && isGitHubSyncPullRequest(config.syncMerge, pullRequest)) {
    await mergeGitHubSyncPullRequest(config, job.repository, pullRequest, deps);
  } else if (job.command === 'review' && config.commands.includes('automerge') && hasGitHubLabel(pullRequest, T0_LABEL)) {
    // The script decides: the classifier's T0 label, an AI approval of the head, and every check passed.
    const merge = await (deps.run ?? runGitHubReviewScript)({
      command: 'automerge',
      mode: config.mode,
      script,
      globalRules,
      baseFiles: {},
      event,
      repository: job.repository,
      number: job.number,
      token: deps.token,
      ...(deps.appLogin ? { appLogin: deps.appLogin } : {}),
      ...((result.state ?? state) ? { state: result.state ?? state } : {})
    });
    const mergeLimitedUntil = readGitHubScriptRateLimit(merge.exitCode, merge.stderr);
    if (mergeLimitedUntil !== undefined) {
      throw new GitHubRateLimitPausedError(mergeLimitedUntil);
    }
    deps.logger.info('T0 automerge ran.', {
      repository: job.repository,
      number: job.number,
      mode: config.mode,
      exitCode: merge.exitCode,
      summary: merge.outcome.summary.slice(0, 500)
    });
  }
  return result.outcome;
}

/**
 * Completes this App's open or failed `risk-tier` runs on a head as neutral, pointing to review-policy, so
 * that a check which no longer exists does not read as failed or unfinished CI. Passed runs stay.
 */
async function retireGitHubRiskTierChecks(repository: string, headSha: string, deps: GitHubReviewDependencies): Promise<void> {
  const appSlug = deps.appLogin?.toLowerCase().replace(/\[bot\]$/, '');
  if (!appSlug) {
    return;
  }
  const target = splitRepository(repository);
  const { data } = await deps.octokit.rest.checks.listForRef({
    ...target,
    ref: headSha,
    check_name: GITHUB_RETIRED_RISK_TIER_CHECK,
    per_page: 100,
    headers: GITHUB_API_HEADERS
  });
  const runs = isRecord(data) && Array.isArray(data.check_runs) ? data.check_runs : [];
  for (const run of runs) {
    if (!isRecord(run) || typeof run.id !== 'number' || !isRecord(run.app)
      || asString(run.app.slug)?.toLowerCase() !== appSlug
      || (run.status === 'completed' && PASSING_CONCLUSIONS.has(asString(run.conclusion) ?? ''))) {
      continue;
    }
    await deps.octokit.rest.checks.update({
      ...target,
      check_run_id: run.id,
      status: 'completed',
      conclusion: 'neutral',
      completed_at: new Date().toISOString(),
      output: {
        title: 'Replaced by review-policy',
        summary: 'The risk tier no longer has a check of its own. The `risk-tier:` label is the classification, and the review-policy check shows why the pull request got its tier.'
      },
      headers: GITHUB_API_HEADERS
    });
    deps.logger.info('Retired an old risk-tier check run.', { repository, headSha, checkRunId: run.id });
  }
}

/** The commit status state for a review outcome: a wait is pending, and only a failure is red. */
function getGitHubReviewStatusState(outcome: GitHubReviewOutcome): 'pending' | 'success' | 'failure' {
  return outcome.conclusion === 'pending' ? 'pending' : outcome.conclusion === 'failure' ? 'failure' : 'success';
}

function getGitHubReviewStatusDescription(outcome: GitHubReviewOutcome): string {
  const text = (outcome.description ?? outcome.title).replace(/\s+/g, ' ').trim();
  return text.length <= STATUS_DESCRIPTION_LIMIT ? text : `${text.slice(0, STATUS_DESCRIPTION_LIMIT - 1).trimEnd()}…`;
}

/**
 * Posts the review policy as the `required-reviews` commit status, unless the head already carries
 * the same state and description from the App: every post adds an entry, and GitHub keeps at most
 * 1000 per commit and context.
 */
async function postGitHubReviewStatus(
  repository: string,
  headSha: string,
  outcome: GitHubReviewOutcome,
  targetUrl: string | undefined,
  deps: GitHubReviewDependencies
): Promise<void> {
  const target = splitRepository(repository);
  const state = getGitHubReviewStatusState(outcome);
  const description = getGitHubReviewStatusDescription(outcome);
  const { data } = await deps.octokit.rest.repos.getCombinedStatusForRef({ ...target, ref: headSha, per_page: 100, headers: GITHUB_API_HEADERS });
  const statuses = isRecord(data) && Array.isArray(data.statuses) ? data.statuses : [];
  const current = statuses.find((status) => isRecord(status) && status.context === GITHUB_REVIEW_STATUS_CONTEXT);
  if (isRecord(current) && current.state === state && current.description === description
    && (targetUrl === undefined || current.target_url === targetUrl)) {
    return;
  }
  await deps.octokit.rest.repos.createCommitStatus({
    ...target,
    sha: headSha,
    state,
    context: GITHUB_REVIEW_STATUS_CONTEXT,
    description,
    ...(targetUrl ? { target_url: targetUrl } : {}),
    headers: GITHUB_API_HEADERS
  });
}

/**
 * Keeps the review policy's one comment on a pull request in step with what the script asks for:
 * created or edited when it has something a person should read, deleted when it no longer does. An
 * older script that says nothing about comments leaves it alone. Returns the comment's link and the
 * state to keep, when that changed.
 */
async function syncGitHubReviewComment(
  repository: string,
  number: number,
  outcome: GitHubReviewOutcome,
  state: Record<string, string>,
  deps: GitHubReviewDependencies
): Promise<{ url?: string; state?: Record<string, string> }> {
  if (outcome.comment === undefined) {
    return {};
  }
  const target = splitRepository(repository);
  let kept: { id?: number; url?: string; body?: string } = {};
  try {
    const parsed = JSON.parse(state[REVIEW_COMMENT_STATE_FILE] ?? '{}') as Record<string, unknown>;
    kept = {
      ...(typeof parsed.id === 'number' ? { id: parsed.id } : {}),
      ...(typeof parsed.url === 'string' ? { url: parsed.url } : {}),
      ...(typeof parsed.body === 'string' ? { body: parsed.body } : {})
    };
  } catch {
    kept = {};
  }
  const withState = (value: { id?: number; url?: string; body?: string } | undefined) => {
    const next = { ...state };
    if (value) {
      next[REVIEW_COMMENT_STATE_FILE] = JSON.stringify(value);
    } else {
      delete next[REVIEW_COMMENT_STATE_FILE];
    }
    return next;
  };
  const isGone = (error: unknown) => isNotFound(error);
  if (outcome.comment === null) {
    if (kept.id === undefined) {
      return {};
    }
    try {
      await deps.octokit.rest.issues.deleteComment({ ...target, comment_id: kept.id, headers: GITHUB_API_HEADERS });
    } catch (error) {
      if (!isGone(error)) {
        throw error;
      }
    }
    return { state: withState(undefined) };
  }
  const body = `${GITHUB_REVIEW_COMMENT_MARKER}\n${outcome.comment}`;
  if (kept.id !== undefined && kept.body === body) {
    return { url: kept.url };
  }
  if (kept.id !== undefined) {
    try {
      await deps.octokit.rest.issues.updateComment({ ...target, comment_id: kept.id, body, headers: GITHUB_API_HEADERS });
      return { url: kept.url, state: withState({ ...kept, body }) };
    } catch (error) {
      if (!isGone(error)) {
        throw error;
      }
    }
  }
  const { data } = await deps.octokit.rest.issues.createComment({ ...target, issue_number: number, body, headers: GITHUB_API_HEADERS });
  const id = isRecord(data) && typeof data.id === 'number' ? data.id : undefined;
  const url = isRecord(data) ? asString(data.html_url) : undefined;
  return { ...(url ? { url } : {}), state: withState(id !== undefined ? { id, ...(url ? { url } : {}), body } : undefined) };
}

/**
 * Once the review policy is a status, completes the App's `review-policy` runs on the head that are
 * still open or did not pass, so the old check neither keeps a job looking unfinished nor reads as
 * failed. A run completes as success when the policy is met, and as neutral otherwise: the rulesets
 * no longer require it, and the status carries the wait.
 */
async function retireGitHubReviewPolicyChecks(
  repository: string,
  headSha: string,
  outcome: GitHubReviewOutcome,
  deps: GitHubReviewDependencies
): Promise<void> {
  const appSlug = deps.appLogin?.toLowerCase().replace(/\[bot\]$/, '');
  if (!appSlug) {
    return;
  }
  const target = splitRepository(repository);
  const { data } = await deps.octokit.rest.checks.listForRef({
    ...target,
    ref: headSha,
    check_name: GITHUB_REVIEW_CHECK_NAMES.review,
    per_page: 100,
    headers: GITHUB_API_HEADERS
  });
  const runs = isRecord(data) && Array.isArray(data.check_runs) ? data.check_runs : [];
  for (const run of runs) {
    if (!isRecord(run) || typeof run.id !== 'number' || !isRecord(run.app)
      || asString(run.app.slug)?.toLowerCase() !== appSlug
      || (run.status === 'completed' && PASSING_CONCLUSIONS.has(asString(run.conclusion) ?? ''))) {
      continue;
    }
    await deps.octokit.rest.checks.update({
      ...target,
      check_run_id: run.id,
      status: 'completed',
      conclusion: outcome.conclusion === 'success' ? 'success' : 'neutral',
      completed_at: new Date().toISOString(),
      output: {
        title: `Replaced by the ${GITHUB_REVIEW_STATUS_CONTEXT} status`,
        summary: `The review policy is reported as the \`${GITHUB_REVIEW_STATUS_CONTEXT}\` commit status now, which shows what it waits for.`
      },
      headers: GITHUB_API_HEADERS
    });
  }
}

function hasGitHubLabel(item: Record<string, unknown>, name: string): boolean {
  return Array.isArray(item.labels) && item.labels.some((label) => isRecord(label) && asString(label.name)?.toLowerCase() === name);
}

/** A sync pull request: opened by a sync author from a sync branch of the same repository, not a draft. */
export function isGitHubSyncPullRequest(sync: GitHubSyncMergeConfig, pullRequest: Record<string, unknown>): boolean {
  const author = isRecord(pullRequest.user) ? asString(pullRequest.user.login)?.toLowerCase() : undefined;
  const head = isRecord(pullRequest.head) ? pullRequest.head : {};
  const base = isRecord(pullRequest.base) ? pullRequest.base : {};
  const headRepository = isRecord(head.repo) ? asString(head.repo.full_name)?.toLowerCase() : undefined;
  const baseRepository = isRecord(base.repo) ? asString(base.repo.full_name)?.toLowerCase() : undefined;
  return pullRequest.state === 'open'
    && pullRequest.draft !== true
    && author !== undefined && sync.authors.includes(author)
    && (asString(head.ref) ?? '').startsWith(sync.headPrefix)
    && headRepository !== undefined && headRepository === baseRepository;
}

const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

/**
 * Whether every check and commit status on a commit passed: the newest run of each app and name
 * counts, as the script's checks_verdict does. Returns why not, or undefined when all passed.
 */
export interface GitHubRequiredCheck {
  context: string;
  integrationId?: number;
}

export function readGitHubChecksVerdict(
  checkRuns: unknown[],
  statuses: unknown[],
  required: GitHubRequiredCheck[] = []
): { state: 'passed' | 'waiting' | 'failed'; reason: string } {
  const latest = new Map<string, Record<string, unknown>>();
  for (const run of checkRuns.filter(isRecord).sort((left, right) => Number(left.id ?? 0) - Number(right.id ?? 0))) {
    const appId = isRecord(run.app) ? String(run.app.id ?? '') : '';
    latest.set(`${appId}|${String(run.name ?? '')}`, run);
  }
  if (required.length > 0) {
    // As the sync workflow did: a branch with required checks waits for those alone.
    const failed: string[] = [];
    const pending: string[] = [];
    for (const check of required) {
      const runs = [...latest.values()].filter((run) => run.name === check.context
        && (check.integrationId === undefined || (isRecord(run.app) && Number(run.app.id) === check.integrationId)));
      const contextStatuses = check.integrationId === undefined
        ? statuses.filter(isRecord).filter((status) => status.context === check.context)
        : [];
      const results = [
        ...runs.map((run) => run.status !== 'completed' ? 'pending' : PASSING_CONCLUSIONS.has(String(run.conclusion)) ? 'passed' : 'failed'),
        ...contextStatuses.map((status) => status.state === 'success' ? 'passed' : status.state === 'pending' ? 'pending' : 'failed')
      ];
      // GitHub refuses the merge while another app's newest run of the same name failed, even when
      // the rule pins the passing app, so such a run blocks too.
      const shadowed = check.integrationId !== undefined && [...latest.values()].some((run) => run.name === check.context
        && !(isRecord(run.app) && Number(run.app.id) === check.integrationId)
        && run.status === 'completed' && !PASSING_CONCLUSIONS.has(String(run.conclusion)));
      if (shadowed) {
        failed.push(`${check.context} (a failed run of another app)`);
        continue;
      }
      if (results.includes('passed')) {
        continue;
      }
      (results.includes('failed') ? failed : pending).push(check.context);
    }
    if (failed.length > 0) {
      return { state: 'failed', reason: `${failed.sort().join(', ')} failed` };
    }
    if (pending.length > 0) {
      return { state: 'waiting', reason: `${pending.sort().join(', ')} not passed yet` };
    }
    return { state: 'passed', reason: 'every required check passed' };
  }
  const failed: string[] = [];
  const pending: string[] = [];
  for (const run of latest.values()) {
    const name = String(run.name ?? 'a check');
    if (run.status !== 'completed') {
      pending.push(name);
    } else if (!PASSING_CONCLUSIONS.has(String(run.conclusion))) {
      failed.push(name);
    }
  }
  for (const status of statuses.filter(isRecord)) {
    const name = String(status.context ?? 'a status');
    if (status.state === 'pending') {
      pending.push(name);
    } else if (status.state !== 'success') {
      failed.push(name);
    }
  }
  if (failed.length > 0) {
    return { state: 'failed', reason: `${[...new Set(failed)].sort().join(', ')} failed` };
  }
  if (pending.length > 0) {
    return { state: 'waiting', reason: `${[...new Set(pending)].sort().join(', ')} still running` };
  }
  if (latest.size === 0 && statuses.length === 0) {
    return { state: 'waiting', reason: 'no checks yet' };
  }
  return { state: 'passed', reason: 'every check passed' };
}

/**
 * Merges a sync pull request whose head passed every check, at that head only, and deletes its
 * branch. Shadow mode only logs what it would do. A refused merge is logged and left open.
 */
export async function mergeGitHubSyncPullRequest(
  config: GitHubReviewAutomationConfig,
  repository: string,
  pullRequest: Record<string, unknown>,
  deps: GitHubReviewDependencies
): Promise<'merged' | 'would merge' | 'waiting' | 'left open'> {
  const sync = config.syncMerge!;
  const target = splitRepository(repository);
  const number = Number(pullRequest.number);
  const head = isRecord(pullRequest.head) ? pullRequest.head : {};
  const headSha = asString(head.sha)!;
  const runs: unknown[] = [];
  for (let page = 1; page <= 5; page += 1) {
    const { data } = await deps.octokit.rest.checks.listForRef({ ...target, ref: headSha, filter: 'latest', per_page: 100, page, headers: GITHUB_API_HEADERS });
    const pageRuns = isRecord(data) && Array.isArray(data.check_runs) ? data.check_runs : [];
    runs.push(...pageRuns);
    if (pageRuns.length < 100) {
      break;
    }
  }
  const { data: combined } = await deps.octokit.rest.repos.getCombinedStatusForRef({ ...target, ref: headSha, per_page: 100, headers: GITHUB_API_HEADERS });
  const statuses = isRecord(combined) && Array.isArray(combined.statuses) ? combined.statuses : [];
  const baseRef = isRecord(pullRequest.base) ? asString(pullRequest.base.ref) : undefined;
  const required: GitHubRequiredCheck[] = [];
  if (baseRef) {
    const { data: rules } = await deps.octokit.rest.repos.getBranchRules({ ...target, branch: baseRef, per_page: 100, headers: GITHUB_API_HEADERS });
    for (const rule of Array.isArray(rules) ? rules : []) {
      const checks = isRecord(rule) && rule.type === 'required_status_checks' && isRecord(rule.parameters)
        && Array.isArray(rule.parameters.required_status_checks) ? rule.parameters.required_status_checks : [];
      for (const check of checks) {
        if (isRecord(check) && asString(check.context)) {
          required.push({
            context: asString(check.context)!,
            ...(typeof check.integration_id === 'number' ? { integrationId: check.integration_id } : {})
          });
        }
      }
    }
  }
  const verdict = readGitHubChecksVerdict(runs, statuses, required);
  const meta = { repository, number, headSha, reason: verdict.reason };
  if (verdict.state !== 'passed') {
    deps.logger.info(`Sync pull request ${verdict.state === 'failed' ? 'left open' : 'waiting'}.`, meta);
    return verdict.state === 'failed' ? 'left open' : 'waiting';
  }
  if (config.mode === 'shadow') {
    deps.logger.info('Sync pull request would be merged (shadow mode).', meta);
    return 'would merge';
  }
  try {
    await deps.octokit.rest.pulls.merge({ ...target, pull_number: number, sha: headSha, merge_method: sync.mergeMethod, headers: GITHUB_API_HEADERS });
  } catch (error) {
    const status = isRecord(error) ? error.status : undefined;
    deps.logger.warn('Sync pull request could not be merged; it is left open.', {
      ...meta,
      status,
      error: error instanceof Error ? error.message : String(error)
    });
    return 'left open';
  }
  deps.logger.info('Sync pull request merged.', meta);
  const ref = asString(head.ref);
  if (ref) {
    await deps.octokit.rest.git.deleteRef({ ...target, ref: `heads/${ref}`, headers: GITHUB_API_HEADERS }).catch(() => undefined);
  }
  return 'merged';
}

const MARK_READY_MUTATION = `
  mutation GitHubMarkPullRequestReady($pullRequestId: ID!) {
    markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
      pullRequest { isDraft }
    }
  }
`;

/** The App's last verdict on a pull request: its last review that approved or asked for changes. */
export function readGitHubAppVerdict(
  reviews: unknown[],
  appLogin: string
): { state: 'APPROVED' | 'CHANGES_REQUESTED'; commitId?: string } | undefined {
  let verdict: { state: 'APPROVED' | 'CHANGES_REQUESTED'; commitId?: string } | undefined;
  for (const review of reviews.filter(isRecord)) {
    const login = isRecord(review.user) ? asString(review.user.login)?.toLowerCase() : undefined;
    const state = asString(review.state)?.toUpperCase();
    if (login !== appLogin.toLowerCase()) {
      continue;
    }
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED') {
      verdict = { state, ...(asString(review.commit_id) ? { commitId: asString(review.commit_id)!.toLowerCase() } : {}) };
    } else if (state === 'DISMISSED') {
      verdict = undefined;
    }
  }
  return verdict;
}

/** The body a review starts with when the AI reviewer gives up on a commit; the review policy reads it. */
export const GITHUB_UNFINISHED_REVIEW = 'AI review could not finish';

/**
 * Whether the App gave up on a commit: a comment-only review of it that starts with
 * GITHUB_UNFINISHED_REVIEW (its review budget was used, or every review run failed). The review
 * policy then hands the commit to maintainers.
 */
export function gitHubAppGaveUpOn(reviews: unknown[], appLogin: string, headSha: string): boolean {
  return reviews.filter(isRecord).some((review) => {
    const login = isRecord(review.user) ? asString(review.user.login)?.toLowerCase() : undefined;
    return login === appLogin.toLowerCase()
      && asString(review.state)?.toUpperCase() === 'COMMENTED'
      && asString(review.commit_id)?.toLowerCase() === headSha
      && (asString(review.body) ?? '').startsWith(GITHUB_UNFINISHED_REVIEW);
  });
}

export function matchesGitHubMarkReadyBase(config: GitHubMarkReadyConfig, baseRef: string | undefined): boolean {
  return baseRef !== undefined && config.baseBranches.some((pattern) => new RegExp(`^(?:${pattern})$`).test(baseRef));
}

/**
 * Marks a draft ready for review when the App's last verdict approves its head commit, or the App gave
 * up on that commit (see gitHubAppGaveUpOn), and it targets a release branch. Never converts anything to draft. Shadow mode only logs. A refused call is
 * logged and the draft stays as it is, so the author can still mark it ready.
 */
export async function markGitHubPullRequestReadyIfApproved(
  config: GitHubMarkReadyConfig,
  repository: string,
  pullRequest: Record<string, unknown>,
  deps: GitHubReviewDependencies
): Promise<'marked ready' | 'would mark ready' | 'not approved' | 'stacked' | 'skipped'> {
  if (pullRequest.state !== 'open' || pullRequest.draft !== true || !deps.appLogin) {
    return 'skipped';
  }
  const number = Number(pullRequest.number);
  const headSha = isRecord(pullRequest.head) ? asString(pullRequest.head.sha)?.toLowerCase() : undefined;
  const baseRef = isRecord(pullRequest.base) ? asString(pullRequest.base.ref) : undefined;
  const meta = { repository, number, headSha, baseRef, mode: config.mode };
  if (!matchesGitHubMarkReadyBase(config, baseRef)) {
    return 'stacked';
  }
  const target = splitRepository(repository);
  const reviews: unknown[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const { data } = await deps.octokit.rest.pulls.listReviews({ ...target, pull_number: number, per_page: 100, page, headers: GITHUB_API_HEADERS });
    const pageReviews = Array.isArray(data) ? data : [];
    reviews.push(...pageReviews);
    if (pageReviews.length < 100) {
      break;
    }
  }
  const verdict = readGitHubAppVerdict(reviews, deps.appLogin);
  // A head the App gave up on goes to maintainers, who need CI: it is marked ready too, unless the
  // App's verdict on that same head asks for changes.
  const gaveUp = Boolean(headSha) && gitHubAppGaveUpOn(reviews, deps.appLogin, headSha!)
    && !(verdict?.state === 'CHANGES_REQUESTED' && verdict.commitId === headSha);
  if (!headSha || ((verdict?.state !== 'APPROVED' || verdict.commitId !== headSha) && !gaveUp)) {
    return 'not approved';
  }
  if (config.mode === 'shadow') {
    deps.logger.info('Draft pull request would be marked ready for review (shadow mode).', meta);
    return 'would mark ready';
  }
  const nodeId = asString(pullRequest.node_id);
  if (!nodeId || !deps.octokit.graphql) {
    deps.logger.warn('Draft pull request could not be marked ready: no node id or GraphQL client.', meta);
    return 'skipped';
  }
  try {
    await deps.octokit.graphql(MARK_READY_MUTATION, { pullRequestId: nodeId });
  } catch (error) {
    deps.logger.warn('Draft pull request could not be marked ready; it stays a draft.', {
      ...meta,
      error: error instanceof Error ? error.message : String(error)
    });
    return 'skipped';
  }
  deps.logger.info('Draft pull request marked ready for review after the App approved it or gave up on it.', { ...meta, gaveUp });
  return 'marked ready';
}

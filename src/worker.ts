import { Buffer } from 'node:buffer';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Octokit } from '@octokit/rest';
import { retry } from '@octokit/plugin-retry';
import { throttling } from '@octokit/plugin-throttling';
import { definePlugin, startWorkerRpcHost, type EnvSecretRefBinding, type PluginEntityRecord, type PluginPerformActionContext, type PluginWebhookInput, type ToolResult, type ToolRunContext } from '@paperclipai/plugin-sdk';
import { getGitHubAgentToolDeclaration, GITHUB_AGENT_BRANCH_PREFIX } from './github-agent-tools.ts';
import { approveForkPullRequestWorkflows } from './github-fork-ci.ts';
import {
  applyGitHubIssueFieldWork,
  describeGitHubIssueFieldWork,
  normalizeGitHubIssueFieldSyncByCompanyId,
  type GitHubIssueFieldSync,
  type GitHubIssueFieldSyncByCompanyId
} from './github-issue-fields.ts';
import { assertAgentBranch, getAgentBranchPrefix, pushAgentBranchFiles } from './github-branch-publish.ts';
import { getSandboxRun, isFullCommitSha, normalizeSandboxRunInput, normalizeSandboxRunnerUrl, normalizeSandboxWait, startSandboxRun, type SandboxRunResult } from './sandbox-runner.ts';
import {
  describeGitHubCiCompletion,
  isGitHubCiApprovalRequest,
  getGitHubRouteLabelsToAdd,
  describeGitHubEvent,
  getGitHubTrustLevel,
  isGitHubHandoffRoute,
  getGitHubWakeDedupeKey,
  GITHUB_WEBHOOK_ENDPOINT_KEY,
  isGitHubCiFinished,
  explainGitHubRouteMismatch,
  matchGitHubEventRoutes,
  mentionsGitHubApp,
  normalizeGitHubEventRoutesLenient,
  readGitHubWebhookHeaders,
  renderGitHubEventPrompt,
  summarizeGitHubCiConclusion,
  type GitHubCheckRunSummary,
  type GitHubCiCompletion,
  type GitHubEventRoute,
  type GitHubEventSubject
} from './github-webhooks.ts';
import {
  AGENT_MEMORY_ANY_REPOSITORY,
  AGENT_MEMORY_ENTITY_TYPE,
  AGENT_MEMORY_MAX_ENTRIES_PER_COMPANY,
  buildAgentMemoryEntry,
  getAgentMemoryKey,
  normalizeAgentMemoryRepository,
  normalizeAgentMemoryTopic,
  readAgentMemoryEntry,
  recallAgentMemories,
  type AgentMemoryEntry
} from './agent-memory.ts';
import { verifyGitHubWebhookSignature } from './github-webhook-signature.ts';
import {
  describeGitHubReviewWork,
  GITHUB_REVIEW_CHECK_NAMES,
  GITHUB_REVIEW_STATUS_CONTEXT,
  GitHubReviewQueue,
  normalizeGitHubReviewAutomationConfig,
  collectGitHubReviewSweepTargets,
  resolveGitHubReviewHeadPullRequests,
  runGitHubReviewJob,
  type GitHubReviewAutomationConfig,
  type GitHubReviewJob,
  type GitHubReviewOctokit
} from './github-review-automation.ts';
import { GITHUB_WAKE_RECONCILE_JOB_KEY, parseGitHubWakeIssueOriginId, reconcileGitHubWakeIssues, wakeGitHubAgentThroughIssue } from './github-wake-issues.ts';
import {
  GITHUB_SCHEDULED_WORKFLOWS_JOB_KEY,
  isGitHubScheduledWorkflowDue,
  normalizeGitHubScheduledWorkflows,
  runGitHubScheduledWorkflow,
  type GitHubScheduledWorkflowConfig,
  type GitHubScheduledWorkflowOctokit
} from './github-scheduled-workflows.ts';
import {
  GITHUB_FILES_SYNC_JOB_KEY,
  GITHUB_FILES_SYNC_STATE_KEY,
  isGitHubFilesSyncDue,
  normalizeGitHubFilesSyncConfig,
  readGitHubFilesSyncTemplate,
  runGitHubFilesSync,
  type GitHubFilesSyncConfig,
  type GitHubFilesSyncOctokit
} from './github-files-sync.ts';
import {
  GITHUB_RATE_LIMIT_MAX_WAIT_MS,
  GITHUB_REVIEW_DEFERRED_JOB_KEY,
  GitHubRateLimitPausedError,
  githubRateLimitGate
} from './github-rate-limit.ts';
import {
  isGitHubCommentCommandCandidate,
  normalizeGitHubCommentWorkflows,
  readGitHubCommentCommand,
  runGitHubCommentCommand,
  type GitHubCommentWorkflowConfig,
  type GitHubCommentWorkflowOctokit
} from './github-comment-workflows.ts';
import {
  GITHUB_BACKLOG_ACTION,
  GITHUB_BACKLOG_MAX_RETRIES,
  GITHUB_BACKLOG_JOB_KEY,
  buildGitHubBacklogQueries,
  explainGitHubBacklogMismatch,
  isGitHubBacklogRouteWithoutScope,
  readGitHubBacklogState,
  rememberGitHubBacklogWake,
  retryGitHubBacklogItem
} from './github-backlog.ts';
import {
  createGitHubInstallationToken,
  describeGitHubApp,
  GitHubInstallationTokenCache,
  normalizeGitHubAppId,
  normalizeGitHubAppInstallationId,
  normalizeGitHubAppPrivateKey
} from './github-app-auth.ts';
import { parseRepositoryReference, type ParsedRepositoryReference } from './github-repo.ts';
import { withInvocationScopeRetry } from './invocation-scope-retry.ts';
import { PRIVATE_MIRROR_MAX_WAIT_SECONDS, PrivateMirrorSyncer } from './github-private-mirror.ts';

const SETTINGS_SCOPE = {
  scopeKind: 'instance' as const,
  stateKey: 'paperclip-github-plugin-settings'
};
const GITHUB_API_VERSION = '2026-03-10';
const PROJECT_PULL_REQUEST_GITHUB_INSIGHT_CACHE_TTL_MS = 60 * 60_000;
const GITHUB_SECONDARY_RATE_LIMIT_FALLBACK_MS = 60_000;
const MISSING_GITHUB_ACCESS_MESSAGE = 'Configure GitHub access (a GitHub App or a token) in the plugin settings first.';
const AI_AUTHORED_LEGACY_FOOTER_PATTERN = /\n\n---\nCreated by a Paperclip AI agent(?: using [^\n]+)?\.\s*$/;
const AI_AUTHORED_MARKDOWN_FOOTER_PATTERN =
  /\n\n---\n###### ✨ This (?:comment|review|issue description|pull request description) was AI-generated(?: using [^\n]+)?\s*$/;
const MAX_PULL_REQUEST_ASSET_BYTES = 10 * 1024 * 1024;
const DEFAULT_PULL_REQUEST_ASSET_MIME_TYPE = 'application/octet-stream';
const PULL_REQUEST_ASSET_MIME_TYPE_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
  xml: 'application/xml',
  zip: 'application/zip',
  gz: 'application/gzip',
  tgz: 'application/gzip'
};
const PULL_REQUEST_ASSET_EXTENSION_BY_MIME_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/json': 'json',
  'text/csv': 'csv',
  'application/xml': 'xml',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'application/octet-stream': 'bin'
};

type PluginSetupContext = Parameters<Parameters<typeof definePlugin>[0]['setup']>[0];
type GitHubTokenRefs = Record<string, string>;
type GitHubTokensByCompanyId = Record<string, string>;

interface GitHubAppConfig {
  appId: string;
  installationId: number;
  slug?: string;
}

type GitHubAppsByCompanyId = Record<string, GitHubAppConfig>;
type GitHubTokenLoginByCompanyId = Record<string, string>;
let pluginRuntimeContext: PluginSetupContext | null = null;
// Paperclip 2026.831 delivers plugin config per company (one `configChanged` per configured
// company right after startup, then on every save). The worker remembers the last delivered
// config per company so proactive paths (scheduled jobs, unscoped actions) can still resolve
// company-keyed settings when the host cannot derive a company scope for `ctx.config.get()`.
const rememberedTrustedConfigByCompanyId = new Map<string, Record<string, unknown>>();
let rememberedTrustedInstanceConfig: Record<string, unknown> | null = null;
const reportedTrustedConfigReadFailures = new Set<string>();

interface CacheEntry<TValue> {
  expiresAt: number;
  value: TValue;
}

interface GitHubOctokitLogContext {
  companyId?: string;
  logFailures?: boolean;
  operation?: string;
  repositoryUrl?: string;
  toolName?: string;
}

interface RepositoryMapping {
  id: string;
  repositoryUrl: string;
  paperclipProjectName: string;
  paperclipProjectId?: string;
  companyId?: string;
}

interface GitHubRateLimitPauseDetails {
  resetAt: string;
  resource?: string;
}


type GitHubPullRequestStatusSnapshotCache = Map<string, GitHubPullRequestStatusSnapshot>;

interface GitHubSyncSettings {
  githubTokenRefs?: GitHubTokenRefs;
  githubTokenLoginByCompanyId?: GitHubTokenLoginByCompanyId;
  githubTokenRef?: string;
  githubTokenLogin?: string;
  updatedAt?: string;
}

type GitHubEventRoutesByCompanyId = Record<string, GitHubEventRoute[]>;

interface GitHubSyncConfig {
  githubAppsByCompanyId?: GitHubAppsByCompanyId;
  githubAppPrivateKeyRefs?: GitHubTokenRefs;
  githubWebhookSecretRefs?: GitHubTokenRefs;
  githubEventRoutesByCompanyId?: GitHubEventRoutesByCompanyId;
  githubIssueFieldsByCompanyId?: GitHubIssueFieldSyncByCompanyId;
  /** Company id to the review automation that runs the template's risk-tier script on events. */
  githubReviewAutomationByCompanyId?: Record<string, GitHubReviewAutomationConfig>;
  /** Company id to the workflows the plugin dispatches once a day where the default branch moved. */
  githubScheduledWorkflowsByCompanyId?: Record<string, GitHubScheduledWorkflowConfig[]>;
  /** Company id to the files sync that keeps common files of the template's repositories in step. */
  githubFilesSyncByCompanyId?: Record<string, GitHubFilesSyncConfig>;
  /** Company id to the pull request comment commands that dispatch a workflow, such as /sonar. */
  githubCommentWorkflowsByCompanyId?: Record<string, GitHubCommentWorkflowConfig[]>;
  githubTokenRefs?: GitHubTokenRefs;
  githubTokenRef?: string;
  githubToken?: string;
  githubTokensByCompanyId?: GitHubTokensByCompanyId;
  /** Build sandbox runner URL per company. */
  sandboxRunnerUrls?: Record<string, string>;
  /** Secret holding the build sandbox runner's bearer token, per company. */
  sandboxRunnerTokenRefs?: GitHubTokenRefs;
  /**
   * Company id to the private repositories (`owner/repo`) the worker mirrors for agents through
   * `sync_private_mirror`, because anonymous clones cannot reach them.
   */
  githubReadTokenRepositoriesByCompanyId?: Record<string, string[]>;
}

interface ResolvedGitHubTokenSource {
  secretRef?: string;
  configPath?: string;
  token?: string;
  fallbackToken?: string;
}

interface GitHubRepositoryTokenCapabilityAudit {
  repositoryUrl: string;
  repositoryLabel: string;
  checkedAt: string;
  status: 'verified' | 'missing_permissions' | 'unverifiable';
  samplePullRequestNumber?: number;
  canComment: boolean;
  canReview: boolean;
  canClose: boolean;
  canUpdateBranch: boolean;
  canMerge: boolean;
  canRerunCi: boolean;
  missingPermissions: string[];
  warnings: string[];
}

function normalizeCompanyId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function normalizeActionRecord(input: unknown, context?: PluginPerformActionContext | null): Record<string, unknown> {
  const record = input && typeof input === 'object' ? { ...(input as Record<string, unknown>) } : {};
  const scopedCompanyId = normalizeCompanyId(context?.companyId);

  if (scopedCompanyId) {
    record.companyId = scopedCompanyId;
  }

  return record;
}
let activeExternalConfigWarningKey: string | null = null;
const activeGitHubPullRequestStatusSnapshotCache = new Map<string, CacheEntry<GitHubPullRequestStatusSnapshot>>();
const activeGitHubPullRequestStatusSnapshotPromiseCache = new Map<string, Promise<GitHubPullRequestStatusSnapshot>>();
const activeGitHubPullRequestReviewThreadSummaryCache = new Map<string, CacheEntry<GitHubProjectPullRequestReviewThreadSummary>>();
const activeGitHubPullRequestReviewThreadSummaryPromiseCache =
  new Map<string, Promise<GitHubProjectPullRequestReviewThreadSummary>>();
const activeGitHubRepositoryTokenCapabilityAuditCache =
  new Map<string, CacheEntry<GitHubRepositoryTokenCapabilityAudit>>();
const activeGitHubRepositoryTokenCapabilityAuditPromiseCache =
  new Map<string, Promise<GitHubRepositoryTokenCapabilityAudit>>();

interface GitHubIssueRecord {
  id: number;
  number: number;
  title: string;
  body: string | null;
  htmlUrl: string;
  authorLogin?: string;
  authorUrl?: string;
  authorAvatarUrl?: string;
  authorAssociation?: string;
  authorIsBot?: boolean;
  labels: GitHubIssueLabelRecord[];
  state: 'open' | 'closed';
  stateReason?: GitHubIssueStateReason;
  commentsCount: number;
}

interface GitHubIssueLabelRecord {
  name: string;
  color?: string;
}

interface TokenValidationResult {
  login: string;
}

interface GitHubApiIssueRecord {
  id: number;
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  user?: {
    login?: string | null;
    html_url?: string | null;
    avatar_url?: string | null;
    type?: string | null;
  } | null;
  state: string;
  comments?: number;
  state_reason?: string | null;
  author_association?: string | null;
  labels?: GitHubApiIssueLabelRecord[];
  pull_request?: unknown;
}

type GitHubApiIssueLabelRecord =
  | string
  | {
      name?: string | null;
      color?: string | null;
    };

type GitHubIssueStateReason = 'completed' | 'not_planned' | 'duplicate';
type GitHubIssueMutationStateReason = GitHubIssueStateReason | 'reopened';
type GitHubPullRequestCiState = 'green' | 'red' | 'unfinished';
type GitHubPullRequestMergeability = 'mergeable' | 'conflicting' | 'unknown';
type GitHubPullRequestReviewDecision = 'approved' | 'changes_requested' | 'review_required' | 'unknown';
type GitHubPullRequestMergeStateStatus =
  | 'behind'
  | 'blocked'
  | 'clean'
  | 'dirty'
  | 'draft'
  | 'has_hooks'
  | 'unknown'
  | 'unstable';

interface GitHubPullRequestReference {
  number: number;
  repositoryUrl: string;
}

interface GitHubLinkedPullRequestRecord extends GitHubPullRequestReference {
  state: 'OPEN' | 'CLOSED' | 'MERGED';
}

interface GitHubPullRequestStatusSnapshot extends GitHubPullRequestReference {
  headSha?: string;
  hasUnresolvedReviewThreads: boolean;
  ciState: GitHubPullRequestCiState;
  mergeability: GitHubPullRequestMergeability;
  mergeStateStatus: GitHubPullRequestMergeStateStatus;
  reviewDecision: GitHubPullRequestReviewDecision;
}

interface GitHubPageInfo {
  hasNextPage?: boolean | null;
  endCursor?: string | null;
}

interface GitHubIssueStatusSnapshotQueryResult {
  repository?: {
    issue?: {
      number?: number | null;
      state?: string | null;
      stateReason?: string | null;
      comments?: {
        totalCount?: number | null;
      } | null;
      closedByPullRequestsReferences?: {
        pageInfo?: GitHubPageInfo | null;
        nodes?: Array<{
          number?: number | null;
          state?: 'OPEN' | 'CLOSED' | 'MERGED' | null;
          repository?: {
            name?: string | null;
            owner?: {
              login?: string | null;
            } | null;
          } | null;
        } | null> | null;
      } | null;
    } | null;
  } | null;
}

interface GitHubPullRequestCiContextsQueryResult {
  repository?: {
    pullRequest?: {
      headRefOid?: string | null;
      mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
      mergeStateStatus?: string | null;
      reviewDecision?: string | null;
      statusCheckRollup?: {
        contexts?: {
          pageInfo?: GitHubPageInfo | null;
          nodes?: Array<GitHubCiContextNode | null> | null;
        } | null;
      } | null;
    } | null;
  } | null;
}

interface GitHubPullRequestReviewThreadsDetailedQueryResult {
  repository?: {
    pullRequest?: {
      reviewThreads?: {
        pageInfo?: GitHubPageInfo | null;
        nodes?: Array<{
          id?: string | null;
          isResolved?: boolean | null;
          isOutdated?: boolean | null;
          path?: string | null;
          line?: number | null;
          originalLine?: number | null;
          startLine?: number | null;
          originalStartLine?: number | null;
          comments?: {
            totalCount?: number | null;
            nodes?: Array<{
              id?: string | null;
              databaseId?: number | null;
              body?: string | null;
              url?: string | null;
              createdAt?: string | null;
              author?: {
                login?: string | null;
              } | null;
              replyTo?: {
                id?: string | null;
              } | null;
            } | null> | null;
          } | null;
        } | null> | null;
      } | null;
    } | null;
  } | null;
}

interface GitHubAddPullRequestReviewThreadReplyMutationResult {
  addPullRequestReviewThreadReply?: {
    comment?: {
      id?: string | null;
      body?: string | null;
      url?: string | null;
      createdAt?: string | null;
      author?: {
        login?: string | null;
      } | null;
    } | null;
  } | null;
}

interface GitHubResolveReviewThreadMutationResult {
  resolveReviewThread?: {
    thread?: {
      id?: string | null;
      isResolved?: boolean | null;
    } | null;
  } | null;
}

interface GitHubUnresolveReviewThreadMutationResult {
  unresolveReviewThread?: {
    thread?: {
      id?: string | null;
      isResolved?: boolean | null;
    } | null;
  } | null;
}

interface GitHubConvertPullRequestToDraftMutationResult {
  convertPullRequestToDraft?: {
    pullRequest?: {
      id?: string | null;
      number?: number | null;
      isDraft?: boolean | null;
      url?: string | null;
    } | null;
  } | null;
}

interface GitHubMarkPullRequestReadyForReviewMutationResult {
  markPullRequestReadyForReview?: {
    pullRequest?: {
      id?: string | null;
      number?: number | null;
      isDraft?: boolean | null;
      url?: string | null;
    } | null;
  } | null;
}

interface GitHubCiContextRecord {
  type: 'checkRun' | 'statusContext';
  identity?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  startedAt?: string;
  completedAt?: string;
  createdAt?: string;
  updatedAt?: string;
}

type GitHubCiContextNode =
  | {
      __typename?: 'CheckRun';
      name?: string | null;
      status?: string | null;
      conclusion?: string | null;
      startedAt?: string | null;
      completedAt?: string | null;
      checkSuite?: {
        createdAt?: string | null;
        app?: {
          id?: string | null;
          slug?: string | null;
        } | null;
        workflowRun?: {
          workflow?: {
            id?: string | null;
          } | null;
        } | null;
      } | null;
    }
  | {
      __typename?: 'StatusContext';
      context?: string | null;
      state?: string | null;
      createdAt?: string | null;
      updatedAt?: string | null;
    };

interface GitHubIssueCommentRecord {
  id: number;
  body: string;
  url?: string;
  authorLogin?: string;
  authorAssociation?: string;
  authorIsBot?: boolean;
  authorUrl?: string;
  authorAvatarUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

interface GitHubReviewThreadCommentRecord {
  id: string;
  databaseId?: number;
  body: string;
  url?: string;
  createdAt?: string;
  authorLogin?: string;
  replyToId?: string;
}

interface GitHubReviewThreadRecord {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path?: string;
  line?: number;
  originalLine?: number;
  startLine?: number;
  originalStartLine?: number;
  comments: GitHubReviewThreadCommentRecord[];
  totalCommentCount?: number;
}

interface GitHubProjectV2OwnerRecord {
  __typename?: string | null;
  login?: string | null;
}

interface GitHubProjectV2Node {
  id?: string | null;
  number?: number | null;
  title?: string | null;
  shortDescription?: string | null;
  url?: string | null;
  closed?: boolean | null;
  updatedAt?: string | null;
  owner?: GitHubProjectV2OwnerRecord | null;
}

interface GitHubOrganizationProjectsQueryResult {
  organization?: {
    projectsV2?: {
      pageInfo?: GitHubPageInfo | null;
      nodes?: Array<GitHubProjectV2Node | null> | null;
    } | null;
  } | null;
}

interface GitHubOrganizationProjectByNumberQueryResult {
  organization?: {
    projectV2?: GitHubProjectV2Node | null;
  } | null;
}

interface GitHubPullRequestProjectItemsQueryResult {
  repository?: {
    pullRequest?: {
      id?: string | null;
      number?: number | null;
      title?: string | null;
      url?: string | null;
      projectItems?: {
        pageInfo?: GitHubPageInfo | null;
        nodes?: Array<{
          id?: string | null;
          project?: GitHubProjectV2Node | null;
        } | null> | null;
      } | null;
    } | null;
  } | null;
}

interface GitHubAddPullRequestToProjectMutationResult {
  addProjectV2ItemById?: {
    item?: {
      id?: string | null;
      project?: GitHubProjectV2Node | null;
    } | null;
  } | null;
}

interface GitHubProjectPullRequestReviewThreadSummary {
  unresolvedReviewThreads: number;
  copilotUnresolvedReviewThreads: number;
}

interface GitHubProjectRecord {
  id: string;
  number: number;
  title: string;
  url: string;
  closed: boolean;
  shortDescription?: string;
  updatedAt?: string;
  ownerLogin?: string;
}

interface GitHubPullRequestProjectItemRecord {
  id: string;
  project: GitHubProjectRecord;
}

const SUCCESSFUL_CHECK_RUN_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILED_CHECK_RUN_CONCLUSIONS = new Set([
  'ACTION_REQUIRED',
  'CANCELLED',
  'FAILURE',
  'STALE',
  'STARTUP_FAILURE',
  'TIMED_OUT'
]);
const SUCCESSFUL_STATUS_CONTEXT_STATES = new Set(['SUCCESS']);
const FAILED_STATUS_CONTEXT_STATES = new Set(['ERROR', 'FAILURE']);
const PENDING_STATUS_CONTEXT_STATES = new Set(['EXPECTED', 'PENDING']);

const GITHUB_ISSUE_STATUS_SNAPSHOT_QUERY = `
  query GitHubIssueStatusSnapshot($owner: String!, $repo: String!, $issueNumber: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      issue(number: $issueNumber) {
        number
        state
        stateReason(enableDuplicate: true)
        comments {
          totalCount
        }
        closedByPullRequestsReferences(first: 20, includeClosedPrs: true, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            number
            state
            repository {
              owner {
                login
              }
              name
            }
          }
        }
      }
    }
  }
`;

const GITHUB_PULL_REQUEST_CI_CONTEXTS_QUERY = `
  query GitHubPullRequestCiContexts($owner: String!, $repo: String!, $pullRequestNumber: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $pullRequestNumber) {
        headRefOid
        mergeable
        mergeStateStatus
        reviewDecision
        statusCheckRollup {
          contexts(first: 100, after: $after) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              __typename
              ... on CheckRun {
                name
                status
                conclusion
                startedAt
                completedAt
                checkSuite {
                  createdAt
                  app {
                    id
                    slug
                  }
                  workflowRun {
                    workflow {
                      id
                    }
                  }
                }
              }
              ... on StatusContext {
                context
                state
                createdAt
                updatedAt
              }
            }
          }
        }
      }
    }
  }
`;

const GITHUB_PULL_REQUEST_REVIEW_THREADS_DETAILED_QUERY = `
  query GitHubPullRequestReviewThreadsDetailed($owner: String!, $repo: String!, $pullRequestNumber: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $pullRequestNumber) {
        reviewThreads(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            isResolved
            isOutdated
            path
            line
            originalLine
            startLine
            originalStartLine
            comments(first: 100) {
              totalCount
              nodes {
                id
                databaseId
                body
                url
                createdAt
                author {
                  login
                }
                replyTo {
                  id
                }
              }
            }
          }
        }
      }
    }
  }
`;

const GITHUB_ORGANIZATION_PROJECTS_QUERY = `
  query GitHubOrganizationProjects($organization: String!, $after: String, $first: Int!) {
    organization(login: $organization) {
      projectsV2(first: $first, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          number
          title
          shortDescription
          url
          closed
          updatedAt
        }
      }
    }
  }
`;

const GITHUB_ORGANIZATION_PROJECT_BY_NUMBER_QUERY = `
  query GitHubOrganizationProjectByNumber($organization: String!, $projectNumber: Int!) {
    organization(login: $organization) {
      projectV2(number: $projectNumber) {
        id
        number
        title
        url
        closed
        owner {
          __typename
          ... on Organization {
            login
          }
          ... on User {
            login
          }
        }
      }
    }
  }
`;

const GITHUB_PULL_REQUEST_PROJECT_ITEMS_QUERY = `
  query GitHubPullRequestProjectItems($owner: String!, $repo: String!, $pullRequestNumber: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $pullRequestNumber) {
        id
        number
        title
        url
        projectItems(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            id
            project {
              id
              number
              title
              url
              closed
              owner {
                __typename
                ... on Organization {
                  login
                }
                ... on User {
                  login
                }
              }
            }
          }
        }
      }
    }
  }
`;

const GITHUB_ADD_PULL_REQUEST_TO_PROJECT_MUTATION = `
  mutation GitHubAddPullRequestToProject($projectId: ID!, $contentId: ID!) {
    addProjectV2ItemById(input: {
      projectId: $projectId
      contentId: $contentId
    }) {
      item {
        id
        project {
          id
          number
          title
          url
          closed
          owner {
            __typename
            ... on Organization {
              login
            }
            ... on User {
              login
            }
          }
        }
      }
    }
  }
`;

const GITHUB_ADD_PULL_REQUEST_REVIEW_THREAD_REPLY_MUTATION = `
  mutation GitHubAddPullRequestReviewThreadReply($pullRequestReviewThreadId: ID!, $body: String!) {
    addPullRequestReviewThreadReply(input: {
      pullRequestReviewThreadId: $pullRequestReviewThreadId
      body: $body
    }) {
      comment {
        id
        body
        url
        createdAt
        author {
          login
        }
      }
    }
  }
`;

const GITHUB_RESOLVE_REVIEW_THREAD_MUTATION = `
  mutation GitHubResolveReviewThread($threadId: ID!) {
    resolveReviewThread(input: {
      threadId: $threadId
    }) {
      thread {
        id
        isResolved
      }
    }
  }
`;

const GITHUB_UNRESOLVE_REVIEW_THREAD_MUTATION = `
  mutation GitHubUnresolveReviewThread($threadId: ID!) {
    unresolveReviewThread(input: {
      threadId: $threadId
    }) {
      thread {
        id
        isResolved
      }
    }
  }
`;

const GITHUB_CONVERT_PULL_REQUEST_TO_DRAFT_MUTATION = `
  mutation GitHubConvertPullRequestToDraft($pullRequestId: ID!) {
    convertPullRequestToDraft(input: {
      pullRequestId: $pullRequestId
    }) {
      pullRequest {
        id
        number
        isDraft
        url
      }
    }
  }
`;

const GITHUB_MARK_PULL_REQUEST_READY_FOR_REVIEW_MUTATION = `
  mutation GitHubMarkPullRequestReadyForReview($pullRequestId: ID!) {
    markPullRequestReadyForReview(input: {
      pullRequestId: $pullRequestId
    }) {
      pullRequest {
        id
        number
        isDraft
        url
      }
    }
  }
`;

const DEFAULT_SETTINGS: GitHubSyncSettings = {};

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stripNullBytes(value: string): string {
  return value.replace(/\u0000/g, '');
}

function getErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('status' in error)) {
    return undefined;
  }

  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') {
      return message;
    }
  }

  return String(error);
}

function isCompanyScopeDeniedError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  const errorName = error instanceof Error ? error.name : '';
  return (
    errorName === 'InvocationScopeDeniedError'
    || message.includes('invocationscopedenied')
    || message.includes('company context is required')
    || message.includes('companyid is required for plugin secret resolution')
  );
}

function isPluginSecretReferenceUnavailableError(error: unknown): boolean {
  const message = getErrorMessage(error).toLowerCase();
  const code = getErrorCode(error)?.toLowerCase();
  return (
    // Paperclip 2026.626 rejected every plugin secret ref.
    (message.includes('plugin secret reference') && message.includes('disabled'))
    || message.includes('company-scoped plugin config lands')
    // Paperclip 2026.831 fails closed for refs that are not bound to this plugin for the
    // company (legacy bare-UUID refs, config not mirrored yet) and for legacy string refs.
    || code === 'binding_missing'
    || message.includes('not bound to plugin')
    || message.includes('invalid secret reference for plugin')
    || isCompanyScopeDeniedError(error)
  );
}

function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.trim() ? code.trim() : undefined;
}

function getErrorResponseHeaders(error: unknown): Record<string, string> {
  if (!error || typeof error !== 'object' || !('response' in error)) {
    return {};
  }

  const response = (error as { response?: unknown }).response;
  if (!response || typeof response !== 'object' || !('headers' in response)) {
    return {};
  }

  const rawHeaders = (response as { headers?: unknown }).headers;
  if (!rawHeaders) {
    return {};
  }

  if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
    return Object.fromEntries([...rawHeaders.entries()].map(([key, value]) => [key.toLowerCase(), String(value)]));
  }

  if (typeof rawHeaders !== 'object') {
    return {};
  }

  return Object.fromEntries(
    Object.entries(rawHeaders as Record<string, unknown>)
      .filter(([, value]) => typeof value === 'string' || typeof value === 'number')
      .map(([key, value]) => [key.toLowerCase(), String(value)])
  );
}

function getErrorResponseDataMessage(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('response' in error)) {
    return undefined;
  }

  const response = (error as { response?: unknown }).response;
  if (!response || typeof response !== 'object' || !('data' in response)) {
    return undefined;
  }

  const data = (response as { data?: unknown }).data;
  if (!data || typeof data !== 'object') {
    return undefined;
  }

  const message = (data as { message?: unknown }).message;
  return typeof message === 'string' && message.trim() ? message.trim() : undefined;
}

function getGitHubRequestId(error: unknown): string | undefined {
  const requestId = getErrorResponseHeaders(error)['x-github-request-id']?.trim();
  return requestId || undefined;
}

function buildGitHubOctokitLogMetadata(context: GitHubOctokitLogContext): Record<string, unknown> {
  const metadata: Record<string, unknown> = {};
  const companyId = normalizeCompanyId(context.companyId);
  const operation = normalizeOptionalString(context.operation);
  const repositoryUrl = normalizeOptionalString(context.repositoryUrl);
  const toolName = normalizeOptionalString(context.toolName);

  if (companyId) {
    metadata.companyId = companyId;
  }

  if (operation) {
    metadata.operation = operation;
  }

  if (repositoryUrl) {
    metadata.repositoryUrl = repositoryUrl;
  }


  if (toolName) {
    metadata.toolName = toolName;
  }

  return metadata;
}

function getGitHubOctokitRequestPath(url: unknown, baseUrl: unknown): string | undefined {
  if (typeof url !== 'string' || !url.trim()) {
    return undefined;
  }

  const trimmedUrl = url.trim();
  if (typeof baseUrl === 'string' && baseUrl.trim() && trimmedUrl.startsWith(baseUrl.trim())) {
    return trimmedUrl.slice(baseUrl.trim().length) || '/';
  }

  try {
    const parsed = new URL(trimmedUrl);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return trimmedUrl;
  }
}

/** Octokit with GitHub's recommended throttling (rate limit waits) and retries (5xx, network). */
const RateLimitedOctokit = Octokit.plugin(retry, throttling);

/**
 * Asks to retry a request that hit a rate limit only when the wait is short; a longer one pauses
 * the installation, so every Octokit of the company fails fast until the reset.
 */
function handleGitHubRateLimit(
  ctx: Pick<PluginSetupContext, 'logger'>,
  context: GitHubOctokitLogContext,
  kind: 'primary' | 'secondary',
  retryAfterSeconds: number,
  options: { method?: string; url?: string },
  retryCount: number
): boolean {
  const waitMs = Math.max(retryAfterSeconds, 1) * 1_000;
  const retrying = retryCount < 2 && waitMs <= GITHUB_RATE_LIMIT_MAX_WAIT_MS;
  if (context.companyId) {
    githubRateLimitGate.pause(context.companyId, Date.now() + waitMs);
  }
  ctx.logger.warn(retrying ? 'GitHub rate limit hit; retrying after the wait.' : 'GitHub rate limit hit; pausing until it resets.', {
    ...buildGitHubOctokitLogMetadata(context),
    kind,
    method: options.method,
    path: getGitHubOctokitRequestPath(options.url, undefined),
    retryAfterSeconds,
    retryCount,
    resetAt: new Date(Date.now() + waitMs).toISOString()
  });
  return retrying;
}

export function createGitHubOctokit(
  ctx: Pick<PluginSetupContext, 'logger'>,
  token: string,
  context: GitHubOctokitLogContext = {},
  fetchForTests?: typeof fetch
): Octokit {
  const octokit: Octokit = new RateLimitedOctokit({
    auth: token,
    ...(fetchForTests ? { request: { fetch: fetchForTests } } : {}),
    throttle: {
      onRateLimit: (retryAfter: number, options: { method?: string; url?: string }, _octokit: unknown, retryCount: number) =>
        handleGitHubRateLimit(ctx, context, 'primary', retryAfter, options, retryCount),
      onSecondaryRateLimit: (retryAfter: number, options: { method?: string; url?: string }, _octokit: unknown, retryCount: number) =>
        handleGitHubRateLimit(ctx, context, 'secondary', retryAfter, options, retryCount)
    },
    // The throttling plugin owns rate limit answers (403 and 429); this one retries 5xx and network errors.
    retry: { doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451], retries: 2 },
    log: {
      debug: () => undefined,
      info: () => undefined,
      warn: (message) => {
        ctx.logger.warn('GitHub Octokit warning.', {
          ...buildGitHubOctokitLogMetadata(context),
          message
        });
      },
      error: () => undefined
    }
  });

  const gateKey = context.companyId;
  if (gateKey) {
    // Outermost: a paused installation spends no call, and every answer's budget is recorded.
    octokit.hook.wrap('request', async (request, options) => {
      let pause = githubRateLimitGate.pausedUntil(gateKey);
      if (pause && pause.until - Date.now() <= GITHUB_RATE_LIMIT_MAX_WAIT_MS) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(pause!.until - Date.now(), 0)));
        pause = githubRateLimitGate.pausedUntil(gateKey);
      }
      if (pause) {
        throw new GitHubRateLimitPausedError(pause.until, pause.resource);
      }
      try {
        const response = await request(options);
        githubRateLimitGate.observe(gateKey, response.headers, ctx.logger, buildGitHubOctokitLogMetadata(context));
        return response;
      } catch (error) {
        const headers = isPlainRecord(error) && isPlainRecord(error.response) ? error.response.headers : undefined;
        githubRateLimitGate.observe(gateKey, headers, ctx.logger, buildGitHubOctokitLogMetadata(context));
        throw error;
      }
    });
  }

  if (context.logFailures === false) {
    return octokit;
  }

  octokit.hook.wrap('request', async (request, options) => {
    const start = Date.now();
    const requestOptions = octokit.request.endpoint.parse(options);

    try {
      return await request(options);
    } catch (error) {
      if (error instanceof GitHubRateLimitPausedError) {
        throw error;
      }
      const responseMessage = getErrorResponseDataMessage(error);
      const remaining = getErrorResponseHeaders(error)['x-ratelimit-remaining'];
      ctx.logger.warn('GitHub API request failed.', {
        ...buildGitHubOctokitLogMetadata(context),
        method: requestOptions.method,
        path: getGitHubOctokitRequestPath(requestOptions.url, options.baseUrl),
        status: getErrorStatus(error) ?? null,
        requestId: getGitHubRequestId(error) ?? null,
        durationMs: Date.now() - start,
        error: getErrorMessage(error),
        ...(remaining !== undefined ? { rateLimitRemaining: remaining } : {}),
        ...(responseMessage ? { responseMessage } : {})
      });
      throw error;
    }
  });

  return octokit;
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (!value?.trim()) {
    return undefined;
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return undefined;
  }

  return Math.floor(parsed);
}

function parseRetryAfterTimestamp(value: string | undefined, now = Date.now()): number | undefined {
  if (!value?.trim()) {
    return undefined;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return now + Math.ceil(seconds * 1_000);
  }

  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function clearGitHubRepositoryTokenCapabilityAudits(): void {
  activeGitHubRepositoryTokenCapabilityAuditCache.clear();
  activeGitHubRepositoryTokenCapabilityAuditPromiseCache.clear();
}

const SECRET_ID_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSecretRefBinding(value: unknown): value is EnvSecretRefBinding {
  return (
    isPlainRecord(value)
    && value.type === 'secret_ref'
    && typeof value.secretId === 'string'
    && Boolean(value.secretId.trim())
  );
}

/**
 * Plugin config and state may carry a secret id either as the Paperclip 2026.831 shared
 * `{ type: "secret_ref", secretId }` binding or as the pre-2026.831 bare id string. The worker
 * keeps the bare id internally and rebuilds the binding when it asks the host to resolve it.
 */
function normalizeSecretRef(value: unknown): string | undefined {
  if (isSecretRefBinding(value)) {
    return value.secretId.trim();
  }

  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isLegacySecretRefString(value: unknown): boolean {
  return typeof value === 'string' && SECRET_ID_UUID_PATTERN.test(value.trim());
}

function toSecretRefBinding(secretId: string): EnvSecretRefBinding {
  return { type: 'secret_ref', secretId };
}

function getGitHubTokenRefConfigPath(companyId: string): string {
  return `githubTokenRefs.${companyId}`;
}

function readCompanyScopedConfigValue(config: Record<string, unknown>, key: string, companyId: string): unknown {
  const map = config[key];
  return isPlainRecord(map) ? map[companyId] : undefined;
}

/**
 * Resolves a saved secret id through the host. Paperclip 2026.831 requires the shared binding
 * object plus the company scope; `configPath` pins the resolution to the plugin config path
 * the host bound the secret at when the settings UI mirrored it.
 */
/**
 * Resolved secrets are kept for a few minutes. Paperclip allows a plugin 30 secret resolutions a
 * minute per company, and a CI burst delivers more webhooks than that, each needing the webhook
 * secret. Config changes clear the cache, so a rotated secret is picked up at once.
 */
const PLUGIN_SECRET_CACHE_TTL_MS = 5 * 60 * 1000;
const resolvedPluginSecrets = new Map<string, { value: string; expiresAt: number }>();

function clearResolvedPluginSecrets(): void {
  resolvedPluginSecrets.clear();
}

async function resolvePluginSecret(
  ctx: PluginSetupContext,
  secretId: string,
  options: { companyId?: string; configPath?: string } = {}
): Promise<string> {
  const companyId = normalizeCompanyId(options.companyId);
  const cacheKey = JSON.stringify([companyId ?? null, options.configPath ?? null, secretId]);
  const cached = resolvedPluginSecrets.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const value = await ctx.secrets.resolve(toSecretRefBinding(secretId), {
    ...(companyId ? { companyId } : {}),
    ...(options.configPath ? { configPath: options.configPath } : {})
  });
  resolvedPluginSecrets.set(cacheKey, { value, expiresAt: Date.now() + PLUGIN_SECRET_CACHE_TTL_MS });
  return value;
}

function normalizeGitHubLowercaseString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = stripNullBytes(value).trim();
  return trimmed ? trimmed.toLowerCase() : undefined;
}

function normalizeGitHubUserLogin(value: unknown): string | undefined {
  return normalizeGitHubLowercaseString(value);
}

function normalizeGitHubTokenRef(value: unknown): string | undefined {
  return normalizeSecretRef(value);
}

function normalizeGitHubTokenRefs(value: unknown): GitHubTokenRefs | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, secretRef]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedSecretRef = normalizeGitHubTokenRef(secretRef);
      return normalizedCompanyId && normalizedSecretRef
        ? [normalizedCompanyId, normalizedSecretRef] as const
        : null;
    })
    .filter((entry): entry is readonly [string, string] => entry !== null);

  if (entries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(entries);
}

function normalizeGitHubAppsByCompanyId(value: unknown): GitHubAppsByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, appConfig]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      if (!normalizedCompanyId || !appConfig || typeof appConfig !== 'object') {
        return null;
      }

      const record = appConfig as Record<string, unknown>;
      const appId = normalizeGitHubAppId(record.appId);
      const installationId = normalizeGitHubAppInstallationId(record.installationId);
      const slug = typeof record.slug === 'string' && record.slug.trim() ? record.slug.trim() : undefined;
      return appId && installationId
        ? [normalizedCompanyId, { appId, installationId, ...(slug ? { slug } : {}) }] as const
        : null;
    })
    .filter((entry): entry is readonly [string, GitHubAppConfig] => entry !== null);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function getGitHubAppPrivateKeyRefConfigPath(companyId: string): string {
  return `githubAppPrivateKeyRefs.${companyId}`;
}

/**
 * Returns the company's GitHub App configuration when App authentication is fully configured: an
 * App ID, an installation and a private-key secret. App authentication takes precedence over a
 * saved token for that company; other companies keep using their own token.
 */
function getConfiguredGitHubApp(
  config: GitHubSyncConfig,
  companyId?: string
): (GitHubAppConfig & { privateKeyRef: string; companyId: string }) | undefined {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return undefined;
  }

  const app = config.githubAppsByCompanyId?.[normalizedCompanyId];
  const privateKeyRef = normalizeSecretRef(config.githubAppPrivateKeyRefs?.[normalizedCompanyId]);
  return app && privateKeyRef ? { ...app, privateKeyRef, companyId: normalizedCompanyId } : undefined;
}

function normalizeGitHubEventRoutesByCompanyId(value: unknown): GitHubEventRoutesByCompanyId | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }

  const entries = Object.entries(value)
    .map(([companyId, routes]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedRoutes = normalizeGitHubEventRoutesLenient(routes);
      return normalizedCompanyId && normalizedRoutes.length > 0 ? [normalizedCompanyId, normalizedRoutes] as const : null;
    })
    .filter((entry): entry is readonly [string, GitHubEventRoute[]] => entry !== null);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function getGitHubWebhookSecretRefConfigPath(companyId: string): string {
  return `githubWebhookSecretRefs.${companyId}`;
}

const GITHUB_WEBHOOK_WAKES_SCOPE = {
  scopeKind: 'instance' as const,
  stateKey: 'paperclip-github-plugin-webhook-wakes'
};
const GITHUB_WEBHOOK_WAKE_HISTORY_LIMIT = 2000;
/** Five pages of 100 check runs covers even the largest Micronaut build matrices. */
const GITHUB_WEBHOOK_CHECK_RUN_PAGE_LIMIT = 5;
const recentGitHubWebhookWakeKeys = new Set<string>();

/**
 * Records a wake key and reports whether it was new. Keys live in memory and in plugin state so
 * GitHub redeliveries, retries after a restart, and several CI suites finishing on one commit
 * wake an agent once.
 */
async function claimGitHubWebhookWake(ctx: PluginSetupContext, key: string): Promise<boolean> {
  if (recentGitHubWebhookWakeKeys.has(key)) {
    return false;
  }
  recentGitHubWebhookWakeKeys.add(key);

  const saved = await ctx.state.get(GITHUB_WEBHOOK_WAKES_SCOPE);
  const keys = isPlainRecord(saved) && Array.isArray(saved.keys)
    ? saved.keys.filter((entry): entry is string => typeof entry === 'string')
    : [];
  if (keys.includes(key)) {
    return false;
  }
  keys.push(key);
  await ctx.state.set(GITHUB_WEBHOOK_WAKES_SCOPE, { keys: keys.slice(-GITHUB_WEBHOOK_WAKE_HISTORY_LIMIT) });
  if (recentGitHubWebhookWakeKeys.size > GITHUB_WEBHOOK_WAKE_HISTORY_LIMIT) {
    recentGitHubWebhookWakeKeys.delete(recentGitHubWebhookWakeKeys.values().next().value as string);
  }
  return true;
}

/** The workflow token: only workflows of the repository itself can write with it. */
const GITHUB_ACTIONS_BOT_LOGIN = 'github-actions[bot]';
const GITHUB_WRITE_PERMISSIONS = new Set(['admin', 'maintain', 'write']);

/**
 * Whether the sender of a label event may hand work to an agent: a person with write access, or
 * a workflow of the repository. Any lookup failure counts as no.
 */
async function canGitHubSenderWrite(
  ctx: PluginSetupContext,
  companyId: string,
  repositoryName: string,
  login: string | undefined
): Promise<boolean> {
  if (!login) {
    return false;
  }
  if (login.toLowerCase() === GITHUB_ACTIONS_BOT_LOGIN) {
    return true;
  }
  try {
    const repository = requireRepositoryReference(`https://github.com/${repositoryName}`);
    const octokit = await createGitHubToolOctokit(ctx, companyId, {
      toolName: 'github_webhook',
      repositoryUrl: repository.url
    });
    const { data } = await octokit.rest.repos.getCollaboratorPermissionLevel({
      owner: repository.owner,
      repo: repository.repo,
      username: login,
      headers: { 'X-GitHub-Api-Version': GITHUB_API_VERSION }
    });
    return [data.permission, (data as { role_name?: string }).role_name]
      .some((value) => GITHUB_WRITE_PERMISSIONS.has(String(value ?? '').toLowerCase()));
  } catch (error) {
    ctx.logger.warn('A GitHub sender\'s permission could not be read; the handoff or mention is skipped.', {
      companyId,
      repository: repositoryName,
      sender: login,
      error: getErrorMessage(error)
    });
    return false;
  }
}

const GITHUB_AUTHOR_WAKES_STATE_KEY = 'paperclip-github-plugin-external-author-wakes';

/**
 * Counts a wake against an external author's daily allowance for one route, and reports whether
 * it fits. Counts live in company state by UTC day, so one account cannot flood an agent.
 */
async function takeGitHubExternalAuthorWake(
  ctx: PluginSetupContext,
  companyId: string,
  routeId: string,
  author: string,
  limit: number,
  now: Date = new Date()
): Promise<boolean> {
  const day = now.toISOString().slice(0, 10);
  const scope = { scopeKind: 'company' as const, scopeId: companyId, stateKey: GITHUB_AUTHOR_WAKES_STATE_KEY };
  const saved = await ctx.state.get(scope);
  const counts = isPlainRecord(saved) && saved.day === day && isPlainRecord(saved.counts) ? { ...saved.counts } : {};
  const key = `${routeId}|${author.toLowerCase()}`;
  const used = typeof counts[key] === 'number' ? counts[key] as number : 0;
  if (used >= limit) {
    return false;
  }
  counts[key] = used + 1;
  await ctx.state.set(scope, { day, counts });
  return true;
}

async function releaseGitHubWebhookWake(ctx: PluginSetupContext, key: string): Promise<void> {
  recentGitHubWebhookWakeKeys.delete(key);
  try {
    const saved = await ctx.state.get(GITHUB_WEBHOOK_WAKES_SCOPE);
    const keys = isPlainRecord(saved) && Array.isArray(saved.keys)
      ? saved.keys.filter((entry): entry is string => typeof entry === 'string')
      : [];
    if (keys.includes(key)) {
      await ctx.state.set(GITHUB_WEBHOOK_WAKES_SCOPE, { keys: keys.filter((entry) => entry !== key) });
    }
  } catch (error) {
    ctx.logger.warn('A GitHub wake key could not be released; the next delivery for it is skipped.', {
      key,
      error: getErrorMessage(error)
    });
  }
}

interface GitHubWebhookCompany {
  companyId: string;
  appSlug?: string;
  routes: GitHubEventRoute[];
  issueFields?: GitHubIssueFieldSync;
  reviewAutomation?: GitHubReviewAutomationConfig;
  commentWorkflows?: GitHubCommentWorkflowConfig[];
}

/**
 * Finds the companies that use the App installation the delivery came from and whose webhook
 * secret verifies the delivery's signature. The installation id only selects which secrets to try;
 * nothing in the payload is trusted until a signature matches.
 */
async function listWebhookCandidateCompanyIds(ctx: PluginSetupContext): Promise<string[]> {
  const companyIds = new Set(getRememberedConfiguredCompanyIds());
  try {
    for (const company of await ctx.companies.list({ limit: 500 })) {
      const companyId = normalizeCompanyId(company.id);
      if (companyId) {
        companyIds.add(companyId);
      }
    }
  } catch (error) {
    ctx.logger.debug('The GitHub plugin could not list companies for a webhook delivery; using the companies whose config the host delivered.', {
      error: getErrorMessage(error)
    });
  }
  return [...companyIds].sort((left, right) => left.localeCompare(right));
}

async function resolveVerifiedGitHubWebhookCompanies(
  ctx: PluginSetupContext,
  installationId: number,
  rawBody: string,
  signature: string
): Promise<{ companies: GitHubWebhookCompany[]; candidates: number }> {
  // A webhook delivery carries no company context, and Paperclip refuses instance-wide config
  // reads from it. Read each company's own config instead: the host admits company-scoped calls
  // for the companies the plugin is configured in.
  const candidates: Array<{ companyId: string; app: GitHubAppConfig; config: GitHubSyncConfig }> = [];
  for (const companyId of await listWebhookCandidateCompanyIds(ctx)) {
    const config = await getResolvedConfig(ctx, companyId);
    const app = config.githubAppsByCompanyId?.[companyId];
    if (app && app.installationId === installationId) {
      candidates.push({ companyId, app, config });
    }
  }

  const companies: GitHubWebhookCompany[] = [];
  for (const { companyId, app, config } of candidates) {
    const secretRef = normalizeSecretRef(config.githubWebhookSecretRefs?.[companyId]);
    if (!secretRef) {
      continue;
    }
    const secret = await resolvePluginSecret(ctx, secretRef, {
      companyId,
      configPath: getGitHubWebhookSecretRefConfigPath(companyId)
    });
    if (verifyGitHubWebhookSignature(rawBody, signature, secret.trim())) {
      companies.push({
        companyId,
        ...(app.slug ? { appSlug: app.slug } : {}),
        routes: config.githubEventRoutesByCompanyId?.[companyId] ?? [],
        ...(config.githubIssueFieldsByCompanyId?.[companyId] ? { issueFields: config.githubIssueFieldsByCompanyId[companyId] } : {}),
        ...(config.githubReviewAutomationByCompanyId?.[companyId]
          ? { reviewAutomation: config.githubReviewAutomationByCompanyId[companyId] }
          : {}),
        ...(config.githubCommentWorkflowsByCompanyId?.[companyId]
          ? { commentWorkflows: config.githubCommentWorkflowsByCompanyId[companyId] }
          : {})
      });
    }
  }

  return { companies, candidates: candidates.length };
}

/** Every latest check run on a commit, as the CI-finished logic needs them. */
async function readGitHubCheckRunSummaries(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  headSha: string
): Promise<GitHubCheckRunSummary[]> {
  const headers = { 'X-GitHub-Api-Version': GITHUB_API_VERSION };
  const checkRuns: Awaited<ReturnType<typeof octokit.rest.checks.listForRef>>['data']['check_runs'] = [];
  for (let page = 1; page <= GITHUB_WEBHOOK_CHECK_RUN_PAGE_LIMIT; page += 1) {
    const { data } = await octokit.rest.checks.listForRef({
      owner: repository.owner,
      repo: repository.repo,
      ref: headSha,
      filter: 'latest',
      per_page: 100,
      page,
      headers
    });
    checkRuns.push(...data.check_runs);
    if (checkRuns.length >= data.total_count || data.check_runs.length < 100) {
      break;
    }
  }
  return checkRuns.map((run) => ({
    name: run.name,
    status: run.status,
    conclusion: run.conclusion,
    appSlug: run.app?.slug ?? undefined
  }));
}

async function resolveGitHubCiSubjects(
  ctx: PluginSetupContext,
  company: GitHubWebhookCompany,
  ci: GitHubCiCompletion,
  payload: Record<string, unknown>
): Promise<GitHubEventSubject[]> {
  if (company.appSlug && ci.appSlug === company.appSlug) {
    return [];
  }

  const repository = requireRepositoryReference(`https://github.com/${ci.repository}`);
  const octokit = await createGitHubToolOctokit(ctx, company.companyId, {
    toolName: 'github_webhook',
    repositoryUrl: repository.url
  });
  const headers = { 'X-GitHub-Api-Version': GITHUB_API_VERSION };
  const approval = isGitHubCiApprovalRequest(ci);
  // A run waiting for approval has not run anything, so there is no CI result to wait for.
  const summaries = approval ? [] : await readGitHubCheckRunSummaries(octokit, repository, ci.headSha);
  if (!approval && !isGitHubCiFinished(summaries, company.appSlug)) {
    return [];
  }

  let pullRequestNumbers = ci.pullRequestNumbers;
  if (pullRequestNumbers.length === 0) {
    // Pull requests from forks are not listed on CI events; ask which open PRs have this head.
    const associated = await octokit.rest.repos.listPullRequestsAssociatedWithCommit({
      owner: repository.owner,
      repo: repository.repo,
      commit_sha: ci.headSha,
      headers
    });
    pullRequestNumbers = associated.data
      .filter((pullRequest) => pullRequest.state === 'open' && pullRequest.head?.sha === ci.headSha)
      .map((pullRequest) => pullRequest.number);
  }

  const conclusion = approval ? 'action_required' : summarizeGitHubCiConclusion(summaries, company.appSlug);
  const subjects: GitHubEventSubject[] = [];
  for (const number of pullRequestNumbers) {
    const { data: pullRequest } = await octokit.rest.pulls.get({
      owner: repository.owner,
      repo: repository.repo,
      pull_number: number,
      headers
    });
    if (pullRequest.state !== 'open' || pullRequest.head.sha !== ci.headSha) {
      continue;
    }
    const subject = describeGitHubEvent('pull_request', {
      action: 'completed',
      repository: payload.repository,
      sender: payload.sender,
      pull_request: pullRequest
    });
    if (subject) {
      subjects.push({ ...subject, event: approval ? 'ci_approval_requested' : 'ci_completed', ci: { conclusion, source: ci.source } });
    }
  }
  return subjects;
}

/**
 * Handles one GitHub App webhook delivery: verify it, work out what it is about, and wake the
 * agent of every matching route once. Throwing makes the host record a failed delivery, which
 * GitHub shows on the App's delivery log, so only signature and configuration problems throw.
 */
/**
 * Adds a route's `addLabels` to the item it just woke an agent for. A failure is logged and never
 * undoes the wake: the label only makes the wake visible on GitHub.
 */
async function addGitHubRouteLabels(
  ctx: PluginSetupContext,
  companyId: string,
  route: GitHubEventRoute,
  subject: GitHubEventSubject,
  octokit?: Octokit
): Promise<void> {
  const labels = getGitHubRouteLabelsToAdd(route, subject);
  if (labels.length === 0) {
    return;
  }
  try {
    const client = octokit ?? await createGitHubToolOctokit(ctx, companyId, { toolName: 'github_route_labels' });
    const repository = requireRepositoryReference(`https://github.com/${subject.repository}`);
    await client.rest.issues.addLabels({
      owner: repository.owner,
      repo: repository.repo,
      issue_number: subject.number,
      labels,
      headers: { 'X-GitHub-Api-Version': GITHUB_API_VERSION }
    });
  } catch (error) {
    ctx.logger.warn('A route woke its agent but its labels could not be added.', {
      companyId,
      route: route.id,
      repository: subject.repository,
      number: subject.number,
      labels,
      error: getErrorMessage(error)
    });
  }
}

/**
 * Mirrors type and status labels into GitHub's issue Type and Status fields. A failure is logged
 * and never fails the delivery: the labels, which the routes read, are already right.
 */
async function syncGitHubIssueFields(
  ctx: PluginSetupContext,
  companyId: string,
  sync: GitHubIssueFieldSync,
  event: string,
  payload: Record<string, unknown>
): Promise<void> {
  const work = describeGitHubIssueFieldWork(sync, event, payload);
  if (!work) {
    return;
  }
  try {
    const octokit = await createGitHubToolOctokit(ctx, companyId, { toolName: 'github_issue_fields' });
    const changes = await applyGitHubIssueFieldWork(octokit, sync, work);
    if (changes.length > 0) {
      ctx.logger.info('GitHub issue fields updated from labels.', { companyId, repository: work.repository, changes });
    }
  } catch (error) {
    ctx.logger.warn('GitHub issue fields could not be updated.', {
      companyId,
      repository: work.repository,
      issues: work.statusIssues,
      error: getErrorMessage(error)
    });
  }
}

/** Events the review automation reads, beyond those that can wake an agent. */
const GITHUB_REVIEW_AUTOMATION_EVENTS = new Set(['pull_request', 'pull_request_review', 'issues', 'check_suite', 'check_run', 'status']);
const GITHUB_REVIEW_STATE_KEY_PREFIX = 'paperclip-github-plugin-review-state:';
const githubReviewQueue = new GitHubReviewQueue();

/** A config with a bad entry keeps the other companies' scheduled workflows. */
function normalizeGitHubScheduledWorkflowsByCompanyId(value: unknown): Record<string, GitHubScheduledWorkflowConfig[]> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const entries: Array<[string, GitHubScheduledWorkflowConfig[]]> = [];
  for (const [rawCompanyId, entry] of Object.entries(value)) {
    const companyId = normalizeCompanyId(rawCompanyId);
    if (!companyId) {
      continue;
    }
    try {
      const workflows = normalizeGitHubScheduledWorkflows(entry, `githubScheduledWorkflowsByCompanyId.${companyId}`);
      if (workflows.length > 0) {
        entries.push([companyId, workflows]);
      }
    } catch (error) {
      pluginRuntimeContext?.logger.warn('The scheduled workflows config is invalid and is ignored.', {
        companyId,
        error: getErrorMessage(error)
      });
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

const GITHUB_SCHEDULED_WORKFLOWS_STATE_KEY = 'paperclip-github-plugin-scheduled-workflows';

/** A config with a bad entry keeps the other companies' files sync. */
function normalizeGitHubFilesSyncByCompanyId(value: unknown): Record<string, GitHubFilesSyncConfig> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const entries: Array<[string, GitHubFilesSyncConfig]> = [];
  for (const [rawCompanyId, entry] of Object.entries(value)) {
    const companyId = normalizeCompanyId(rawCompanyId);
    if (!companyId) {
      continue;
    }
    try {
      const config = normalizeGitHubFilesSyncConfig(entry, `githubFilesSyncByCompanyId.${companyId}`);
      if (config) {
        entries.push([companyId, config]);
      }
    } catch (error) {
      pluginRuntimeContext?.logger.warn('The files sync config is invalid and is ignored.', { companyId, error: getErrorMessage(error) });
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Hourly: syncs the template's common files once a UTC day, at or after the configured hour. */
async function runGitHubFilesSyncJob(ctx: PluginSetupContext, now: Date = new Date()): Promise<void> {
  for (const companyId of await listWebhookCandidateCompanyIds(ctx)) {
    const config = (await getResolvedConfig(ctx, companyId)).githubFilesSyncByCompanyId?.[companyId];
    if (!config) {
      continue;
    }
    const scope = { scopeKind: 'company' as const, scopeId: companyId, stateKey: GITHUB_FILES_SYNC_STATE_KEY };
    const stored = await ctx.state.get(scope);
    const state = isPlainRecord(stored)
      ? { day: typeof stored.day === 'string' ? stored.day : undefined }
      : {};
    try {
      if (!isGitHubFilesSyncDue(config, state, now)) {
        continue;
      }
      // Remembered first, so a failing run is not repeated every hour; the next day runs again.
      await ctx.state.set(scope, { day: now.toISOString().slice(0, 10) });
    } catch (error) {
      ctx.logger.warn('Files sync failed.', { companyId, error: getErrorMessage(error) });
      continue;
    }
    const hitsBefore = githubRateLimitGate.hits(companyId);
    try {
      const octokit = await createGitHubToolOctokit(ctx, companyId, { toolName: 'github_files_sync' }) as unknown as GitHubFilesSyncOctokit;
      const template = await readGitHubFilesSyncTemplate(config, octokit);
      await runGitHubFilesSync(config, template, octokit, ctx.logger);
    } catch (error) {
      ctx.logger.warn('Files sync failed.', { companyId, error: getErrorMessage(error) });
    }
    if (githubRateLimitGate.hits(companyId) > hitsBefore) {
      // A rate limit stopped some repositories: the next hourly run after the reset syncs again.
      ctx.logger.warn('Files sync hit a GitHub rate limit; it runs again next hour.', { companyId });
      await ctx.state.set(scope, state);
    }
  }
}

/** Hourly: runs each scheduled workflow once a UTC day, at or after its hour. */
async function runGitHubScheduledWorkflows(ctx: PluginSetupContext, now: Date = new Date()): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  for (const companyId of await listWebhookCandidateCompanyIds(ctx)) {
    const config = await getResolvedConfig(ctx, companyId);
    const workflows = config.githubScheduledWorkflowsByCompanyId?.[companyId] ?? [];
    if (workflows.length === 0) {
      continue;
    }
    const scope = { scopeKind: 'company' as const, scopeId: companyId, stateKey: GITHUB_SCHEDULED_WORKFLOWS_STATE_KEY };
    const stored = await ctx.state.get(scope);
    const lastDays: Record<string, string> = isPlainRecord(stored)
      ? Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {};
    const previousDays = { ...lastDays };
    const due = workflows.filter((workflow) => isGitHubScheduledWorkflowDue(workflow, lastDays[workflow.id], now));
    if (due.length === 0) {
      continue;
    }
    let octokit: Octokit;
    try {
      octokit = await createGitHubToolOctokit(ctx, companyId, { toolName: 'github_scheduled_workflows' });
    } catch (error) {
      ctx.logger.warn('Scheduled workflows could not get GitHub access.', { companyId, error: getErrorMessage(error) });
      continue;
    }
    for (const workflow of due) {
      // Remembered first, so a failure is not retried every hour; tomorrow runs again.
      lastDays[workflow.id] = day;
      await ctx.state.set(scope, lastDays);
      const hitsBefore = githubRateLimitGate.hits(companyId);
      try {
        await runGitHubScheduledWorkflow(workflow, octokit as unknown as GitHubScheduledWorkflowOctokit, ctx.logger);
      } catch (error) {
        ctx.logger.warn('A scheduled workflow run failed.', { companyId, id: workflow.id, error: getErrorMessage(error) });
      }
      if (githubRateLimitGate.hits(companyId) > hitsBefore) {
        // A rate limit stopped some repositories: the next hourly run after the reset dispatches again.
        ctx.logger.warn('A scheduled workflow hit a GitHub rate limit; it runs again next hour.', { companyId, id: workflow.id });
        if (previousDays[workflow.id] === undefined) {
          delete lastDays[workflow.id];
        } else {
          lastDays[workflow.id] = previousDays[workflow.id]!;
        }
        await ctx.state.set(scope, lastDays);
      }
    }
  }
}

/** A config with a bad entry keeps the other companies' comment commands. */
function normalizeGitHubCommentWorkflowsByCompanyId(value: unknown): Record<string, GitHubCommentWorkflowConfig[]> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const entries: Array<[string, GitHubCommentWorkflowConfig[]]> = [];
  for (const [rawCompanyId, entry] of Object.entries(value)) {
    const companyId = normalizeCompanyId(rawCompanyId);
    if (!companyId) {
      continue;
    }
    try {
      const workflows = normalizeGitHubCommentWorkflows(entry, `githubCommentWorkflowsByCompanyId.${companyId}`);
      if (workflows.length > 0) {
        entries.push([companyId, workflows]);
      }
    } catch (error) {
      pluginRuntimeContext?.logger.warn('The comment workflows config is invalid and is ignored.', {
        companyId,
        error: getErrorMessage(error)
      });
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** Runs a pull request comment command, such as /sonar, that one of the company's comment workflows names. */
async function handleGitHubCommentCommand(
  ctx: PluginSetupContext,
  company: GitHubWebhookCompany,
  event: string,
  payload: Record<string, unknown>
): Promise<void> {
  const command = readGitHubCommentCommand(company.commentWorkflows ?? [], event, payload);
  if (!command) {
    return;
  }
  try {
    const commenterCanWrite = await canGitHubSenderWrite(ctx, company.companyId, command.repository, command.commenter);
    const octokit = await createGitHubToolOctokit(ctx, company.companyId, {
      toolName: 'github_comment_command',
      repositoryUrl: `https://github.com/${command.repository}`
    });
    await runGitHubCommentCommand(command, commenterCanWrite, octokit as unknown as GitHubCommentWorkflowOctokit, ctx.logger);
  } catch (error) {
    ctx.logger.warn('A comment command failed.', { companyId: company.companyId, repository: command.repository, error: getErrorMessage(error) });
  }
}

/** A config with a bad entry keeps the other companies' automation. */
function normalizeGitHubReviewAutomationByCompanyId(value: unknown): Record<string, GitHubReviewAutomationConfig> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const entries: Array<[string, GitHubReviewAutomationConfig]> = [];
  for (const [rawCompanyId, entry] of Object.entries(value)) {
    const companyId = normalizeCompanyId(rawCompanyId);
    if (!companyId) {
      continue;
    }
    try {
      const config = normalizeGitHubReviewAutomationConfig(entry, `githubReviewAutomationByCompanyId.${companyId}`);
      if (config) {
        entries.push([companyId, config]);
      }
    } catch (error) {
      pluginRuntimeContext?.logger.warn('The review automation config is invalid and is ignored.', {
        companyId,
        error: getErrorMessage(error)
      });
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Queues the script runs a delivery asks for. The delivery returns at once: runs take seconds to
 * minutes, and a burst of events on one pull request is folded into at most two runs. A failure
 * is logged and never fails the delivery, since the routes' wakes do not depend on it.
 */
async function scheduleGitHubReviewAutomation(
  ctx: PluginSetupContext,
  company: GitHubWebhookCompany,
  event: string,
  payload: Record<string, unknown>
): Promise<void> {
  const config = company.reviewAutomation!;
  const work = describeGitHubReviewWork(config, event, payload, company.appSlug);
  if (!work) {
    return;
  }
  const enqueue = (job: GitHubReviewJob) => enqueueGitHubReviewJob(ctx, company, job);
  work.jobs.forEach(enqueue);
  if (work.head) {
    try {
      const octokit = await createGitHubToolOctokit(ctx, company.companyId, { toolName: 'github_review_automation' });
      const numbers = await resolveGitHubReviewHeadPullRequests(octokit as unknown as GitHubReviewOctokit, work.head);
      for (const number of numbers) {
        enqueue({ command: 'review', repository: work.head.repository, number });
      }
    } catch (error) {
      ctx.logger.warn('Review automation could not find the pull requests of a commit.', {
        companyId: company.companyId,
        repository: work.head.repository,
        headSha: work.head.headSha,
        error: getErrorMessage(error)
      });
    }
  }
}

function getGitHubReviewJobKey(job: Pick<GitHubReviewJob, 'command' | 'repository' | 'number'>): string {
  return `${job.command}|${job.repository.toLowerCase()}#${job.number}`;
}

/**
 * Queues one review automation run. While the company's installation is paused by a rate limit,
 * or when one stops the run, the job is stored and runs again after the reset.
 */
function enqueueGitHubReviewJob(ctx: PluginSetupContext, company: GitHubWebhookCompany, job: GitHubReviewJob): void {
  const config = company.reviewAutomation!;
  githubReviewQueue.enqueue(`${company.companyId}|${getGitHubReviewJobKey(job)}`, async () => {
    const pause = githubRateLimitGate.pausedUntil(company.companyId);
    if (pause) {
      await deferGitHubReviewJob(ctx, company.companyId, job, pause.until);
      return;
    }
    try {
      await runGitHubReviewJob(config, job, await createGitHubReviewDependencies(ctx, company, config));
    } catch (error) {
      const rateLimit = getGitHubRateLimitPauseDetails(error);
      if (rateLimit) {
        const until = Date.parse(rateLimit.resetAt);
        githubRateLimitGate.pause(company.companyId, until, rateLimit.resource);
        await deferGitHubReviewJob(ctx, company.companyId, job, until);
        return;
      }
      ctx.logger.warn('Review automation could not run.', {
        companyId: company.companyId,
        repository: job.repository,
        number: job.number,
        command: job.command,
        error: getErrorMessage(error)
      });
    }
  });
}

interface GitHubDeferredReviewJob {
  key: string;
  command: GitHubReviewJob['command'];
  repository: string;
  number: number;
  notBefore: string;
  hasPayload: boolean;
}

const GITHUB_REVIEW_DEFERRED_STATE_KEY = 'paperclip-github-plugin-review-deferred';
const GITHUB_REVIEW_DEFERRED_PAYLOAD_STATE_KEY_PREFIX = 'paperclip-github-plugin-review-deferred-payload:';
/** Deferred jobs kept per company; the oldest go first when more pile up. */
const GITHUB_REVIEW_DEFERRED_LIMIT = 500;
/** Deferred jobs requeued per run of the job, so a backlog after a reset does not spend the new budget at once. */
const GITHUB_REVIEW_DEFERRED_BATCH = 50;

function getGitHubReviewDeferredScope(companyId: string) {
  return { scopeKind: 'company' as const, scopeId: companyId, stateKey: GITHUB_REVIEW_DEFERRED_STATE_KEY };
}

function getGitHubReviewDeferredPayloadScope(companyId: string, key: string) {
  return { scopeKind: 'company' as const, scopeId: companyId, stateKey: `${GITHUB_REVIEW_DEFERRED_PAYLOAD_STATE_KEY_PREFIX}${key}` };
}

async function readGitHubDeferredReviewJobs(ctx: PluginSetupContext, companyId: string): Promise<GitHubDeferredReviewJob[]> {
  const stored = await ctx.state.get(getGitHubReviewDeferredScope(companyId));
  const jobs = isPlainRecord(stored) && Array.isArray(stored.jobs) ? stored.jobs : [];
  return jobs.filter((job): job is GitHubDeferredReviewJob => isPlainRecord(job)
    && typeof job.key === 'string' && typeof job.command === 'string' && typeof job.repository === 'string'
    && typeof job.number === 'number' && typeof job.notBefore === 'string');
}

/** Serializes changes to the deferred list, since webhooks and the job change it concurrently. */
let githubReviewDeferredLock: Promise<unknown> = Promise.resolve();

function withGitHubReviewDeferredLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = githubReviewDeferredLock.then(fn, fn);
  githubReviewDeferredLock = next.catch(() => undefined);
  return next;
}

async function deferGitHubReviewJob(ctx: PluginSetupContext, companyId: string, job: GitHubReviewJob, until: number): Promise<void> {
  const key = getGitHubReviewJobKey(job);
  const notBefore = new Date(Math.max(until, Date.now() + 1_000)).toISOString();
  try {
    await withGitHubReviewDeferredLock(async () => {
      const jobs = (await readGitHubDeferredReviewJobs(ctx, companyId)).filter((entry) => entry.key !== key);
      if (job.payload) {
        await ctx.state.set(getGitHubReviewDeferredPayloadScope(companyId, key), job.payload);
      }
      jobs.push({ key, command: job.command, repository: job.repository, number: job.number, notBefore, hasPayload: Boolean(job.payload) });
      const dropped = jobs.splice(0, Math.max(jobs.length - GITHUB_REVIEW_DEFERRED_LIMIT, 0));
      for (const entry of dropped) {
        if (entry.hasPayload) {
          await ctx.state.delete(getGitHubReviewDeferredPayloadScope(companyId, entry.key));
        }
      }
      await ctx.state.set(getGitHubReviewDeferredScope(companyId), { jobs });
    });
    ctx.logger.warn('Review automation deferred until the GitHub rate limit resets.', {
      companyId,
      repository: job.repository,
      number: job.number,
      command: job.command,
      notBefore
    });
  } catch (error) {
    ctx.logger.warn('Review automation could not defer a rate-limited job.', {
      companyId,
      repository: job.repository,
      number: job.number,
      command: job.command,
      error: getErrorMessage(error)
    });
  }
}

/** Every 5 minutes: queues again the review automation jobs a rate limit deferred, once it has reset. */
async function runGitHubDeferredReviewJobs(ctx: PluginSetupContext, now = Date.now()): Promise<void> {
  for (const companyId of await listWebhookCandidateCompanyIds(ctx)) {
    if (githubRateLimitGate.pausedUntil(companyId)) {
      continue;
    }
    const config = await getResolvedConfig(ctx, companyId);
    const reviewAutomation = config.githubReviewAutomationByCompanyId?.[companyId];
    const due = await withGitHubReviewDeferredLock(async () => {
      const jobs = await readGitHubDeferredReviewJobs(ctx, companyId);
      if (jobs.length === 0) {
        return [];
      }
      const ready = (reviewAutomation ? jobs.filter((job) => Date.parse(job.notBefore) <= now) : jobs).slice(0, GITHUB_REVIEW_DEFERRED_BATCH);
      if (ready.length === 0) {
        return [];
      }
      const taken = new Set(ready.map((job) => job.key));
      await ctx.state.set(getGitHubReviewDeferredScope(companyId), { jobs: jobs.filter((job) => !taken.has(job.key)) });
      const withPayloads: GitHubReviewJob[] = [];
      for (const job of ready) {
        let payload: Record<string, unknown> | undefined;
        if (job.hasPayload) {
          const scope = getGitHubReviewDeferredPayloadScope(companyId, job.key);
          const stored = await ctx.state.get(scope);
          payload = isPlainRecord(stored) ? stored : undefined;
          await ctx.state.delete(scope);
        }
        withPayloads.push({ command: job.command, repository: job.repository, number: job.number, ...(payload ? { payload } : {}) });
      }
      return withPayloads;
    });
    if (!reviewAutomation) {
      continue;
    }
    const company: GitHubWebhookCompany = {
      companyId,
      routes: [],
      reviewAutomation,
      ...(config.githubAppsByCompanyId?.[companyId]?.slug ? { appSlug: config.githubAppsByCompanyId[companyId].slug } : {})
    };
    if (due.length > 0) {
      ctx.logger.info('Review automation runs deferred jobs again.', { companyId, count: due.length });
      due.forEach((job) => enqueueGitHubReviewJob(ctx, company, job));
    }
    try {
      await runGitHubReviewStatusSweep(ctx, company);
    } catch (error) {
      ctx.logger.warn('Review automation could not sweep open pull requests.', { companyId, error: getErrorMessage(error) });
    }
  }
}

const GITHUB_REVIEW_SWEEP_STATE_KEY = 'paperclip-github-plugin-review-status-sweep';
/** Review runs queued per run of the job, so a sweep spends the rate limit gradually. */
const GITHUB_REVIEW_SWEEP_BATCH = 25;

interface GitHubReviewSweepState {
  /** The report the sweep was done for: a new one sweeps again. */
  report?: string;
  /** Set once the sweep is no longer cut at the search's 1000 results. */
  uncapped?: boolean;
  pending: Array<{ repository: string; number: number }>;
}

/**
 * Sweeps before the search went past 1000 results covered the newest 1000 open pull requests.
 * Catching up runs the rest, from a little before that cut, since pull requests opened since
 * then moved it.
 */
const GITHUB_REVIEW_SWEEP_CAPPED_COVERAGE = 900;

/**
 * When the review policy starts being reported as a commit status, open pull requests that get no
 * new event would carry no status, and a ruleset that requires it would block them. So the first
 * run for a new report lists every open pull request the automation covers and runs the review
 * policy on them, a batch per run of the deferred job.
 */
export async function runGitHubReviewStatusSweep(ctx: PluginSetupContext, company: GitHubWebhookCompany): Promise<void> {
  const config = company.reviewAutomation!;
  if (config.reviewReport === 'check') {
    return;
  }
  const scope = { scopeKind: 'company' as const, scopeId: company.companyId, stateKey: GITHUB_REVIEW_SWEEP_STATE_KEY };
  const stored = await ctx.state.get(scope);
  const state: GitHubReviewSweepState = isPlainRecord(stored) && Array.isArray(stored.pending)
    ? {
      ...(typeof stored.report === 'string' ? { report: stored.report } : {}),
      ...(stored.uncapped === true ? { uncapped: true } : {}),
      pending: stored.pending as GitHubReviewSweepState['pending']
    }
    : { pending: [] };
  const catchUp = state.report === config.reviewReport && !state.uncapped;
  if (state.report !== config.reviewReport || catchUp) {
    const octokit = await createGitHubToolOctokit(ctx, company.companyId, { toolName: 'github_review_automation' });
    const found = await collectGitHubReviewSweepTargets(config, async (q, page) => {
      const { data } = await octokit.rest.search.issuesAndPullRequests({
        q,
        sort: 'created',
        order: 'desc',
        per_page: 100,
        page,
        headers: { 'X-GitHub-Api-Version': GITHUB_API_VERSION }
      });
      return (data.items ?? []) as unknown as Record<string, unknown>[];
    });
    if (catchUp) {
      const queued = new Set(state.pending.map((job) => `${job.repository}#${job.number}`));
      state.pending.push(...found.slice(GITHUB_REVIEW_SWEEP_CAPPED_COVERAGE).filter((job) => !queued.has(`${job.repository}#${job.number}`)));
    } else {
      state.pending = found;
    }
    state.report = config.reviewReport;
    state.uncapped = true;
    ctx.logger.info('Review automation sweeps open pull requests for the review status.', { companyId: company.companyId, count: state.pending.length, found: found.length, catchUp });
    await ctx.state.set(scope, state);
  }
  if (state.pending.length === 0) {
    return;
  }
  const batch = state.pending.slice(0, GITHUB_REVIEW_SWEEP_BATCH);
  await ctx.state.set(scope, { report: state.report, uncapped: true, pending: state.pending.slice(batch.length) });
  for (const job of batch) {
    enqueueGitHubReviewJob(ctx, company, { command: 'review', repository: job.repository, number: job.number });
  }
}

async function createGitHubReviewDependencies(
  ctx: PluginSetupContext,
  company: GitHubWebhookCompany,
  config: GitHubReviewAutomationConfig
) {
  const { companyId } = company;
  const token = (await resolveGithubToken(ctx, { companyId })).trim();
  if (!token) {
    throw new Error(MISSING_GITHUB_ACCESS_MESSAGE);
  }
  const octokit = await createGitHubToolOctokit(ctx, companyId, { toolName: 'github_review_automation' });
  const typesafeApiKey = config.typesafeApiKeyRef
    ? (await resolvePluginSecret(ctx, config.typesafeApiKeyRef, {
      companyId,
      configPath: `githubReviewAutomationByCompanyId.${companyId}.typesafeApiKeyRef`
    })).trim()
    : undefined;
  const scope = (key: string) => ({ scopeKind: 'company' as const, scopeId: companyId, stateKey: `${GITHUB_REVIEW_STATE_KEY_PREFIX}${key}` });
  return {
    octokit: octokit as unknown as GitHubReviewOctokit,
    token,
    ...(company.appSlug ? { appLogin: `${company.appSlug}[bot]`.toLowerCase() } : {}),
    ...(typesafeApiKey ? { typesafeApiKey } : {}),
    logger: {
      info: (message: string, meta?: Record<string, unknown>) => ctx.logger.info(message, { companyId, ...meta }),
      warn: (message: string, meta?: Record<string, unknown>) => ctx.logger.warn(message, { companyId, ...meta })
    },
    async loadState(key: string) {
      const saved = await ctx.state.get(scope(key));
      if (!isPlainRecord(saved) || !isPlainRecord(saved.files)) {
        return undefined;
      }
      return Object.fromEntries(Object.entries(saved.files).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    },
    async saveState(key: string, files: Record<string, string>) {
      await ctx.state.set(scope(key), { files, updatedAt: new Date().toISOString() });
    }
  };
}

async function handleGitHubWebhook(ctx: PluginSetupContext, input: PluginWebhookInput): Promise<void> {
  if (input.endpointKey !== GITHUB_WEBHOOK_ENDPOINT_KEY) {
    throw new Error(`Unknown webhook endpoint "${input.endpointKey}".`);
  }

  const headers = readGitHubWebhookHeaders(input.headers);
  let payload: Record<string, unknown>;
  try {
    const parsed = input.parsedBody ?? JSON.parse(input.rawBody);
    payload = isPlainRecord(parsed) ? parsed : {};
  } catch {
    throw new Error('GitHub webhook body is not JSON.');
  }

  const installationId = normalizeGitHubAppInstallationId(
    isPlainRecord(payload.installation) ? payload.installation.id : undefined
  );
  if (!installationId) {
    throw new Error('GitHub webhook delivery has no App installation. Deliveries must come from a GitHub App.');
  }

  // Most deliveries (CI started or in progress, events no route handles) cannot wake anyone. They
  // are dropped before the signature check, which saves a secret resolution, since nothing in them
  // is used.
  const ci = describeGitHubCiCompletion(headers.event, payload);
  const directSubject = ci ? undefined : describeGitHubEvent(headers.event, payload);
  if (!ci && !directSubject && headers.event !== 'ping' && !GITHUB_REVIEW_AUTOMATION_EVENTS.has(headers.event)
    && !isGitHubCommentCommandCandidate(headers.event, payload)) {
    return;
  }

  const { companies, candidates } = await resolveVerifiedGitHubWebhookCompanies(
    ctx,
    installationId,
    input.rawBody,
    headers.signature
  );
  if (companies.length === 0) {
    throw new Error(candidates === 0
      ? `No company uses GitHub App installation ${installationId} with a webhook secret.`
      : 'GitHub webhook signature did not match any saved webhook secret.');
  }

  if (headers.event === 'ping') {
    ctx.logger.info('GitHub App webhook verified.', { installationId, companies: companies.map((company) => company.companyId) });
    return;
  }

  const failures: string[] = [];
  for (const company of companies) {
    if (company.reviewAutomation) {
      await scheduleGitHubReviewAutomation(ctx, company, headers.event, payload);
    }
    if (company.commentWorkflows) {
      await handleGitHubCommentCommand(ctx, company, headers.event, payload);
    }
    if (company.issueFields && !ci) {
      await syncGitHubIssueFields(ctx, company.companyId, company.issueFields, headers.event, payload);
    }
    const ciRouteEvent = ci ? (isGitHubCiApprovalRequest(ci) ? 'ci_approval_requested' : 'ci_completed') : undefined;
    const routes = company.routes.filter((route) => (ciRouteEvent
      ? route.event === ciRouteEvent
      : route.event !== 'ci_completed' && route.event !== 'ci_approval_requested'));
    // Events read only by the review automation, such as a check run that is not a finished CI run, wake no agent.
    if (routes.length === 0 || (!ci && !directSubject)) {
      continue;
    }

    let subjects: GitHubEventSubject[];
    try {
      subjects = ci ? await resolveGitHubCiSubjects(ctx, company, ci, payload) : [directSubject!];
    } catch (error) {
      ctx.logger.warn('GitHub webhook could not resolve the pull request for a CI event.', {
        companyId: company.companyId,
        repository: ci?.repository,
        headSha: ci?.headSha,
        error: getErrorMessage(error)
      });
      failures.push(`CI ${ci?.repository ?? 'unknown'}@${ci?.headSha ?? 'unknown'}: ${getErrorMessage(error)}`);
      continue;
    }

    for (const subject of subjects) {
      // Only a handoff label added by someone other than the App needs the sender's permission.
      const needsSenderCheck = subject.action === 'labeled'
        && Boolean(subject.label)
        && subject.senderLogin?.toLowerCase() !== (company.appSlug ? `${company.appSlug}[bot]`.toLowerCase() : undefined)
        && routes.some((route) => isGitHubHandoffRoute(route) && route.handoffLabels.includes(subject.label!.toLowerCase()));
      const senderCanWrite = needsSenderCheck
        ? await canGitHubSenderWrite(ctx, company.companyId, subject.repository, subject.senderLogin)
        : undefined;

      // A mention wakes an agent only when its author can write to the repository; so does any
      // comment on a followUp route.
      const mentioned = mentionsGitHubApp(subject.comment?.body ?? '', company.appSlug);
      const isAppComment = subject.comment?.authorLogin?.toLowerCase() === (company.appSlug ? `${company.appSlug}[bot]`.toLowerCase() : undefined);
      const followUpRoutes = routes.filter((route) => route.followUp && route.event === subject.event);
      const needsCommenterCheck = Boolean(subject.comment?.authorLogin)
        && !isAppComment
        && ((mentioned && routes.some((route) => route.requireMention && route.event === subject.event))
          || (followUpRoutes.length > 0 && !subject.comment?.authorIsBot));
      const commenterCanWrite = needsCommenterCheck
        ? await canGitHubSenderWrite(ctx, company.companyId, subject.repository, subject.comment?.authorLogin)
        : undefined;
      // Only a followUp route that would match but for the App's earlier activity needs the lookup.
      const appActedOnItem = commenterCanWrite && !mentioned
        && followUpRoutes.some((route) => explainGitHubRouteMismatch(route, subject, { appSlug: company.appSlug, commenterCanWrite }) === 'no_app_activity')
        ? await hasGitHubAppActedOnItem(ctx, company.companyId, subject, company.appSlug)
        : undefined;

      for (const route of matchGitHubEventRoutes(routes, subject, { appSlug: company.appSlug, senderCanWrite, commenterCanWrite, appActedOnItem })) {
        const key = `${company.companyId}|${getGitHubWakeDedupeKey(route, subject, headers.deliveryId || input.requestId)}`;
        if (!await claimGitHubWebhookWake(ctx, key)) {
          continue;
        }
        // The person whose text starts the wake: the commenter on comment events, else the author.
        const actor = subject.comment ? subject.comment.authorLogin : subject.authorLogin;
        const actorAssociation = subject.comment ? subject.comment.authorAssociation : subject.authorAssociation;
        // A handoff is started by the App or a person with write access, so it is never limited.
        if (
          route.maxWakesPerExternalAuthorPerDay
          && !isGitHubHandoffRoute(route)
          && actor
          && getGitHubTrustLevel(actorAssociation) === 'external'
          && !await takeGitHubExternalAuthorWake(ctx, company.companyId, route.id, actor, route.maxWakesPerExternalAuthorPerDay)
        ) {
          ctx.logger.info('An external author reached the daily wake limit of a route; the event is skipped.', {
            companyId: company.companyId,
            route: route.id,
            repository: subject.repository,
            number: subject.number,
            author: actor
          });
          continue;
        }
        try {
          const { issueId, runId, folded } = await wakeGitHubAgentThroughIssue(ctx, {
            companyId: company.companyId,
            route,
            subject,
            prompt: renderGitHubEventPrompt(route, subject),
            reason: `github:${subject.event}.${subject.action}`
          });
          await addGitHubRouteLabels(ctx, company.companyId, route, subject);
          ctx.logger.info(folded ? 'GitHub event joined a wake still waiting for its run.' : 'GitHub event woke an agent.', {
            companyId: company.companyId,
            route: route.id,
            agentId: route.agentId,
            repository: subject.repository,
            number: subject.number,
            event: `${subject.event}.${subject.action}`,
            issueId,
            runId
          });
        } catch (error) {
          // Release the key so a redelivery, or the next CI suite on the same commit, tries again.
          await releaseGitHubWebhookWake(ctx, key);
          failures.push(`${route.id} ${subject.repository}#${subject.number}: ${getErrorMessage(error)}`);
          ctx.logger.warn('GitHub event matched a route but the agent could not be woken.', {
            companyId: company.companyId,
            route: route.id,
            agentId: route.agentId,
            repository: subject.repository,
            number: subject.number,
            error: getErrorMessage(error)
          });
        }
      }
    }
  }

  if (failures.length > 0) {
    // Failing the delivery shows it in the App's delivery log, where it can be redelivered.
    throw new Error(`GitHub event could not wake ${failures.length === 1 ? 'an agent' : `${failures.length} agents`}: ${failures.join('; ')}`);
  }
}

/**
 * Whether the App already commented on, or reviewed, an issue or pull request: what makes a
 * maintainer's plain comment there a message to the agent. Reads at most 3 pages of each list; a
 * failed lookup counts as no.
 */
async function hasGitHubAppActedOnItem(
  ctx: PluginSetupContext,
  companyId: string,
  subject: GitHubEventSubject,
  appSlug: string | undefined
): Promise<boolean> {
  if (!appSlug) {
    return false;
  }
  const appLogin = `${appSlug}[bot]`.toLowerCase();
  const byApp = (items: Array<{ user?: { login?: string } | null }>) => items.some((item) => item.user?.login?.toLowerCase() === appLogin);
  try {
    const repository = requireRepositoryReference(`https://github.com/${subject.repository}`);
    const octokit = await createGitHubToolOctokit(ctx, companyId, { toolName: 'github_webhook', repositoryUrl: repository.url });
    const target = { owner: repository.owner, repo: repository.repo, per_page: 100, headers: { 'X-GitHub-Api-Version': GITHUB_API_VERSION } };
    for (let page = 1; page <= 3; page += 1) {
      const { data } = await octokit.rest.issues.listComments({ ...target, issue_number: subject.number, page });
      if (byApp(data)) return true;
      if (data.length < 100) break;
    }
    if (subject.kind === 'pull_request') {
      for (let page = 1; page <= 3; page += 1) {
        const { data } = await octokit.rest.pulls.listReviews({ ...target, pull_number: subject.number, page });
        if (byApp(data)) return true;
        if (data.length < 100) break;
      }
    }
    return false;
  } catch (error) {
    ctx.logger.warn('Whether the App worked on a GitHub item could not be read; the comment wakes nobody.', {
      companyId,
      repository: subject.repository,
      number: subject.number,
      error: getErrorMessage(error)
    });
    return false;
  }
}

/** The body a review starts with when the AI reviewer gives up on a commit; the review policy reads it. */
const GITHUB_UNFINISHED_REVIEW = 'AI review could not finish';

/**
 * Tells people on GitHub that the plugin gave up on a wake that failed on every attempt, so the item
 * does not wait on nobody: it removes the route's `addLabels` (the agent is no longer on it), adds its
 * `giveUpLabels`, and comments once. On a pull request a review route (`ci_completed`, not the App's
 * own pull requests) posts a comment-only review on the head that starts with "AI review could not
 * finish", which the review policy reads as an unavailable AI pass, so maintainers decide.
 */
async function giveUpGitHubWake(
  ctx: PluginSetupContext,
  companyId: string,
  wake: { issueId: string; originId: string; attempts: number }
): Promise<void> {
  const origin = parseGitHubWakeIssueOriginId(wake.originId);
  if (!origin) {
    return;
  }
  const config = await getResolvedConfig(ctx, companyId);
  const route = (config.githubEventRoutesByCompanyId?.[companyId] ?? []).find((entry) => entry.id === origin.routeId);
  if (!route) {
    return;
  }
  const appSlug = config.githubAppsByCompanyId?.[companyId]?.slug;
  const repository = requireRepositoryReference(`https://github.com/${origin.repository}`);
  const octokit = await createGitHubToolOctokit(ctx, companyId, { toolName: 'github_wake_give_up', repositoryUrl: repository.url });
  const target = { owner: repository.owner, repo: repository.repo, headers: { 'X-GitHub-Api-Version': GITHUB_API_VERSION } };
  const { data: item } = await octokit.rest.issues.get({ ...target, issue_number: origin.number });
  if (item.state !== 'open') {
    return;
  }
  const present = new Set((item.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name ?? '').toLowerCase()));
  for (const label of route.addLabels) {
    if (!present.has(label.toLowerCase())) {
      continue;
    }
    try {
      await octokit.rest.issues.removeLabel({ ...target, issue_number: origin.number, name: label });
    } catch (error) {
      ctx.logger.warn('A given-up wake\'s label could not be removed.', { companyId, route: route.id, item: `${origin.repository}#${origin.number}`, label, error: getErrorMessage(error) });
    }
  }
  const giveUpLabels = (route.giveUpLabels ?? []).filter((label) => !present.has(label.toLowerCase()));
  if (giveUpLabels.length > 0) {
    await octokit.rest.issues.addLabels({ ...target, issue_number: origin.number, labels: giveUpLabels });
  }

  const retry = appSlug ? ` Mention @${appSlug} to try again.` : '';
  if (item.pull_request && (route.event === 'ci_completed' || route.draftsOnly) && !route.ownPullRequestsOnly) {
    const { data: pullRequest } = await octokit.rest.pulls.get({ ...target, pull_number: origin.number });
    await octokit.rest.pulls.createReview({
      ...target,
      pull_number: origin.number,
      commit_id: pullRequest.head.sha,
      event: 'COMMENT',
      body: `${GITHUB_UNFINISHED_REVIEW}: the review run failed on every attempt (${wake.attempts}), so a maintainer decides.${retry}`
    });
  } else {
    await octokit.rest.issues.createComment({
      ...target,
      issue_number: origin.number,
      body: `The agent working on this (${route.id}) failed on every attempt (${wake.attempts}), so a maintainer needs to take it from here.`
    });
  }
  ctx.logger.info('A given-up GitHub wake was handed to people on GitHub.', { companyId, route: route.id, item: `${origin.repository}#${origin.number}`, issueId: wake.issueId });
}

async function reconcileGitHubWakes(ctx: PluginSetupContext): Promise<void> {
  for (const companyId of await listWebhookCandidateCompanyIds(ctx)) {
    try {
      const summary = await reconcileGitHubWakeIssues(ctx, companyId, new Date(), (wake) => giveUpGitHubWake(ctx, companyId, wake));
      if (summary.rewoken > 0 || summary.blocked > 0 || summary.failed > 0) {
        ctx.logger.info('GitHub wake issues reconciled.', { companyId, ...summary });
      }
    } catch (error) {
      ctx.logger.warn('GitHub wake issues could not be listed for reconciliation.', {
        companyId,
        error: getErrorMessage(error)
      });
    }
  }
}

const GITHUB_BACKLOG_STATE_KEY = 'paperclip-github-plugin-backlog';
const GITHUB_REQUEUE_STATE_KEY = 'paperclip-github-plugin-requeues';
/** Requeues remembered per company, so an item is requeued once per route. */
const GITHUB_REQUEUE_MEMORY = 2000;
const GITHUB_BACKLOG_SEARCH_PAGE_SIZE = 50;
/** Pages read per query and hour, so items that were woken or do not match do not hide older ones. */
const GITHUB_BACKLOG_SEARCH_PAGES = 5;

/** The backlog item as a route subject, or undefined when it is not ready (CI still running). */
async function describeGitHubBacklogItem(
  octokit: Octokit,
  route: GitHubEventRoute,
  repositoryName: string,
  item: Record<string, unknown>,
  appSlug: string | undefined
): Promise<GitHubEventSubject | undefined> {
  if (route.event === 'issues') {
    return describeGitHubEvent('issues', { action: GITHUB_BACKLOG_ACTION, repository: { full_name: repositoryName }, issue: item });
  }
  const repository = requireRepositoryReference(`https://github.com/${repositoryName}`);
  const number = typeof item.number === 'number' ? item.number : 0;
  const { data: pullRequest } = await octokit.rest.pulls.get({
    owner: repository.owner,
    repo: repository.repo,
    pull_number: number,
    headers: { 'X-GitHub-Api-Version': GITHUB_API_VERSION }
  });
  if (pullRequest.state !== 'open') {
    return undefined;
  }
  const summaries = await readGitHubCheckRunSummaries(octokit, repository, pullRequest.head.sha);
  if (!isGitHubCiFinished(summaries, appSlug)) {
    return undefined;
  }
  const subject = describeGitHubEvent('pull_request', { action: 'completed', repository: { full_name: repositoryName }, pull_request: pullRequest });
  return subject
    ? { ...subject, event: 'ci_completed', ci: { conclusion: summarizeGitHubCiConclusion(summaries, appSlug), source: GITHUB_BACKLOG_ACTION } }
    : undefined;
}

/**
 * Wakes routes with `backlogPerDay` for open items that predate them, newest first, each item once
 * and at most that many a UTC day per route. Runs hourly so a day's quota fills even when an item
 * is not ready yet.
 */
async function runGitHubBacklog(ctx: PluginSetupContext, now: Date = new Date()): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  for (const companyId of await listWebhookCandidateCompanyIds(ctx)) {
    const config = await getResolvedConfig(ctx, companyId);
    const routes = (config.githubEventRoutesByCompanyId?.[companyId] ?? []).filter((route) => route.backlogPerDay);
    if (routes.length === 0) {
      continue;
    }
    const appSlug = config.githubAppsByCompanyId?.[companyId]?.slug;
    const scope = { scopeKind: 'company' as const, scopeId: companyId, stateKey: GITHUB_BACKLOG_STATE_KEY };
    const state = readGitHubBacklogState(await ctx.state.get(scope), day);
    let octokit: Octokit;
    try {
      octokit = await createGitHubToolOctokit(ctx, companyId, { toolName: 'github_backlog' });
    } catch (error) {
      ctx.logger.warn('The GitHub backlog could not get GitHub access.', { companyId, error: getErrorMessage(error) });
      continue;
    }

    for (const route of routes) {
      if (isGitHubBacklogRouteWithoutScope(route)) {
        ctx.logger.warn('A route with backlogPerDay needs repositories; its backlog is skipped.', { companyId, route: route.id });
        continue;
      }
      let remaining = (route.backlogPerDay ?? 0) - (state.counts[route.id] ?? 0);
      for (const query of buildGitHubBacklogQueries(route)) {
        if (remaining <= 0) {
          break;
        }
        for (let page = 1; page <= GITHUB_BACKLOG_SEARCH_PAGES && remaining > 0; page += 1) {
          let items: Record<string, unknown>[];
          try {
            const { data } = await octokit.rest.search.issuesAndPullRequests({
              q: query,
              sort: 'created',
              order: 'desc',
              per_page: GITHUB_BACKLOG_SEARCH_PAGE_SIZE,
              page,
              headers: { 'X-GitHub-Api-Version': GITHUB_API_VERSION }
            });
            items = data.items as unknown as Record<string, unknown>[];
          } catch (error) {
            ctx.logger.warn('The GitHub backlog search failed.', { companyId, route: route.id, query, error: getErrorMessage(error) });
            break;
          }
          for (const item of items) {
            if (remaining <= 0) {
              break;
            }
            const repositoryName = String(item.repository_url ?? '').replace(/^https:\/\/api\.github\.com\/repos\//, '').toLowerCase();
            const itemKey = `${repositoryName}#${String(item.number)}`;
            if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+#\d+$/.test(itemKey) || state.woken[route.id]?.includes(itemKey)) {
              continue;
            }
            let subject: GitHubEventSubject | undefined;
            try {
              subject = await describeGitHubBacklogItem(octokit, route, repositoryName, item, appSlug);
            } catch (error) {
              ctx.logger.warn('A GitHub backlog item could not be read.', { companyId, route: route.id, item: itemKey, error: getErrorMessage(error) });
              continue;
            }
            if (!subject || explainGitHubBacklogMismatch(route, subject, appSlug)) {
              continue;
            }
            // CI wakes share the webhook's per-commit key, so a commit is never reviewed twice.
            const key = `${companyId}|${route.event === 'ci_completed' ? getGitHubWakeDedupeKey(route, subject, GITHUB_BACKLOG_ACTION) : `backlog|${route.id}|${itemKey}`}`;
            if (!await claimGitHubWebhookWake(ctx, key)) {
              rememberGitHubBacklogWake(state, route.id, itemKey);
              state.counts[route.id] -= 1;
              continue;
            }
            try {
              const { issueId } = await wakeGitHubAgentThroughIssue(ctx, {
                companyId,
                route,
                subject,
                prompt: renderGitHubEventPrompt(route, subject),
                reason: `github:${subject.event}.${GITHUB_BACKLOG_ACTION}`
              });
              rememberGitHubBacklogWake(state, route.id, itemKey);
              remaining -= 1;
              await ctx.state.set(scope, state);
              await addGitHubRouteLabels(ctx, companyId, route, subject, octokit);
              ctx.logger.info('A GitHub backlog item woke an agent.', { companyId, route: route.id, agentId: route.agentId, item: itemKey, issueId });
            } catch (error) {
              await releaseGitHubWebhookWake(ctx, key);
              ctx.logger.warn('A GitHub backlog item matched a route but the agent could not be woken.', { companyId, route: route.id, item: itemKey, error: getErrorMessage(error) });
            }
          }
          if (items.length < GITHUB_BACKLOG_SEARCH_PAGE_SIZE) {
            break;
          }
        }
      }
    }
    await ctx.state.set(scope, state);
  }
}

const githubAppInstallationTokenCache = new GitHubInstallationTokenCache((input, init) => fetch(input, init));

function normalizeGitHubReadTokenRepositoriesByCompanyId(value: unknown): Record<string, string[]> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }

  const entries = Object.entries(value)
    .map(([companyId, repositories]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const list = Array.isArray(repositories)
        ? [...new Set(repositories
          .map((entry) => typeof entry === 'string' ? entry.trim().toLowerCase() : '')
          // Exact repositories only: a wildcard would hand out the contents of every private repository.
          .filter((entry) => /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(entry)))]
        : [];
      return normalizedCompanyId && list.length > 0 ? [normalizedCompanyId, list] as const : null;
    })
    .filter((entry): entry is readonly [string, string[]] => entry !== null);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Mints a token that can only read the contents of one repository, for the worker's own fetch into
 * a private mirror. It never leaves the worker, and is never cached.
 */
async function assertPrivateMirrorAllowed(
  ctx: PluginSetupContext,
  companyId: string | undefined,
  repository: ParsedRepositoryReference
): Promise<GitHubSyncConfig> {
  const config = await getResolvedConfig(ctx, companyId);
  const normalizedCompanyId = normalizeCompanyId(companyId);
  const fullName = `${repository.owner}/${repository.repo}`.toLowerCase();
  const allowed = normalizedCompanyId ? config.githubReadTokenRepositoriesByCompanyId?.[normalizedCompanyId] ?? [] : [];
  if (!allowed.includes(fullName)) {
    throw new Error(`${fullName} is not listed in githubReadTokenRepositoriesByCompanyId for this company, so the plugin does not mirror it.`);
  }
  return config;
}

let privateMirrorSyncer: PrivateMirrorSyncer | undefined;

/**
 * Mirrors live under <PAPERCLIP_HOME, or else the worker's home directory>/.cache/github-private-mirrors,
 * which an agent's sandbox can mount read-only. Plugin workers do not always get PAPERCLIP_HOME, so this
 * does not fall back to <home>/.paperclip as getPaperclipHomeDirectory does: in the Docker image the home
 * directory is the Paperclip home (/paperclip), the same folder the agents see as PAPERCLIP_HOME.
 */
export function getPrivateMirrorRoot(env: NodeJS.ProcessEnv = process.env, home: () => string = homedir): string {
  const base = env.PAPERCLIP_HOME?.trim() || home();
  return join(resolve(base), '.cache', 'github-private-mirrors');
}

function getPrivateMirrorSyncer(): PrivateMirrorSyncer {
  privateMirrorSyncer ??= new PrivateMirrorSyncer(getPrivateMirrorRoot());
  return privateMirrorSyncer;
}

/** Test hook: mirrors under another root, or with a fake git. */
export function setPrivateMirrorSyncerForTests(syncer: PrivateMirrorSyncer | undefined): void {
  privateMirrorSyncer = syncer;
}

async function createGitHubRepositoryReadToken(
  ctx: PluginSetupContext,
  companyId: string | undefined,
  repository: ParsedRepositoryReference
): Promise<{ token: string; expiresAt: number }> {
  const config = await assertPrivateMirrorAllowed(ctx, companyId, repository);
  const app = getConfiguredGitHubApp(config, companyId);
  if (!app) {
    throw new Error('Repository read tokens need GitHub App authentication for this company.');
  }
  const rawPrivateKey = await resolvePluginSecret(ctx, app.privateKeyRef, {
    companyId: app.companyId,
    configPath: getGitHubAppPrivateKeyRefConfigPath(app.companyId)
  });
  const privateKey = normalizeGitHubAppPrivateKey(rawPrivateKey);
  if (!privateKey) {
    throw new Error('The saved GitHub App private key is not a valid RSA private key. Save the App credentials again in the GitHub plugin settings.');
  }
  return createGitHubInstallationToken(
    (input, init) => fetch(input, init),
    { appId: app.appId, installationId: app.installationId, privateKey },
    { repositories: [repository.repo], permissions: { contents: 'read' } }
  );
}

async function resolveGitHubAppInstallationToken(
  ctx: PluginSetupContext,
  app: GitHubAppConfig & { privateKeyRef: string; companyId: string }
): Promise<string> {
  const rawPrivateKey = await resolvePluginSecret(ctx, app.privateKeyRef, {
    companyId: app.companyId,
    configPath: getGitHubAppPrivateKeyRefConfigPath(app.companyId)
  });
  const privateKey = normalizeGitHubAppPrivateKey(rawPrivateKey);
  if (!privateKey) {
    throw new Error('The saved GitHub App private key is not a valid RSA private key. Save the App credentials again in the GitHub plugin settings.');
  }

  return githubAppInstallationTokenCache.getToken({
    appId: app.appId,
    installationId: app.installationId,
    privateKey
  });
}

function normalizeGitHubTokensByCompanyId(value: unknown): GitHubTokensByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, token]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedToken = normalizeGitHubToken(token);
      return normalizedCompanyId && normalizedToken
        ? [normalizedCompanyId, normalizedToken] as const
        : null;
    })
    .filter((entry): entry is readonly [string, string] => entry !== null);

  if (entries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(entries);
}

function formatUtcTimestamp(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }

  const year = parsed.getUTCFullYear();
  const month = String(parsed.getUTCMonth() + 1).padStart(2, '0');
  const day = String(parsed.getUTCDate()).padStart(2, '0');
  const hours = String(parsed.getUTCHours()).padStart(2, '0');
  const minutes = String(parsed.getUTCMinutes()).padStart(2, '0');
  const seconds = String(parsed.getUTCSeconds()).padStart(2, '0');

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds} UTC`;
}

function formatGitHubRateLimitResource(resource?: string): string | undefined {
  switch (resource?.trim().toLowerCase()) {
    case 'core':
      return 'REST API';
    case 'graphql':
      return 'GraphQL API';
    case 'search':
      return 'Search API';
    default:
      return resource?.trim() ? `GitHub ${resource.trim()} API` : undefined;
  }
}

function getGitHubRateLimitPauseDetails(
  error: unknown,
  now = Date.now()
): GitHubRateLimitPauseDetails | null {
  const status = getErrorStatus(error);
  if (status !== 403 && status !== 429) {
    return null;
  }

  const headers = getErrorResponseHeaders(error);
  const remaining = headers['x-ratelimit-remaining']?.trim();
  const resetAtSeconds = parsePositiveInteger(headers['x-ratelimit-reset']);
  const retryAfterTimestamp = parseRetryAfterTimestamp(headers['retry-after'], now);
  const responseMessage = getErrorResponseDataMessage(error);
  const rawMessage = [getErrorMessage(error), responseMessage]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(' ')
    .toLowerCase();
  const hasPrimaryLimitHeaders = remaining === '0' && resetAtSeconds !== undefined;
  const hasRetryAfterLimitHint = retryAfterTimestamp !== undefined;
  const hasRateLimitMessage = rawMessage.includes('rate limit');
  const looksRateLimited =
    status === 429 ||
    hasPrimaryLimitHeaders ||
    hasRetryAfterLimitHint ||
    hasRateLimitMessage;

  if (!looksRateLimited) {
    return null;
  }

  const resetTimeMs =
    (resetAtSeconds !== undefined ? resetAtSeconds * 1_000 : undefined) ??
    retryAfterTimestamp ??
    now + GITHUB_SECONDARY_RATE_LIMIT_FALLBACK_MS;

  return {
    resetAt: new Date(Math.max(resetTimeMs, now + 1_000)).toISOString(),
    ...(headers['x-ratelimit-resource']?.trim()
      ? { resource: headers['x-ratelimit-resource'].trim().toLowerCase() }
      : {})
  };
}

function getGitHubTokenLogin(
  settings: Pick<GitHubSyncSettings, 'githubTokenLoginByCompanyId' | 'githubTokenLogin'>,
  companyId?: string
): string | undefined {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return undefined;
  }

  return normalizeOptionalString(settings.githubTokenLoginByCompanyId?.[normalizedCompanyId])
    ?? normalizeOptionalString(settings.githubTokenLogin);
}

function normalizeConfig(value: unknown): GitHubSyncConfig {
  if (!value || typeof value !== 'object') {
    return {};
  }

  const record = value as Record<string, unknown>;
  const githubTokenRefs = normalizeGitHubTokenRefs(record.githubTokenRefs);
  const githubTokenRef = normalizeGitHubTokenRef(record.githubTokenRef);
  const githubToken = normalizeGitHubToken(record.githubToken);
  const githubTokensByCompanyId = normalizeGitHubTokensByCompanyId(record.githubTokensByCompanyId);
  const githubAppsByCompanyId = normalizeGitHubAppsByCompanyId(record.githubAppsByCompanyId);
  const githubAppPrivateKeyRefs = normalizeGitHubTokenRefs(record.githubAppPrivateKeyRefs);
  const githubWebhookSecretRefs = normalizeGitHubTokenRefs(record.githubWebhookSecretRefs);
  const githubEventRoutesByCompanyId = normalizeGitHubEventRoutesByCompanyId(record.githubEventRoutesByCompanyId);
  const githubIssueFieldsByCompanyId = normalizeGitHubIssueFieldSyncByCompanyId(record.githubIssueFieldsByCompanyId);
  const githubReviewAutomationByCompanyId = normalizeGitHubReviewAutomationByCompanyId(record.githubReviewAutomationByCompanyId);
  const githubScheduledWorkflowsByCompanyId = normalizeGitHubScheduledWorkflowsByCompanyId(record.githubScheduledWorkflowsByCompanyId);
  const githubFilesSyncByCompanyId = normalizeGitHubFilesSyncByCompanyId(record.githubFilesSyncByCompanyId);
  const githubCommentWorkflowsByCompanyId = normalizeGitHubCommentWorkflowsByCompanyId(record.githubCommentWorkflowsByCompanyId);
  const sandboxRunnerTokenRefs = normalizeGitHubTokenRefs(record.sandboxRunnerTokenRefs);
  const githubReadTokenRepositoriesByCompanyId = normalizeGitHubReadTokenRepositoriesByCompanyId(record.githubReadTokenRepositoriesByCompanyId);
  const sandboxRunnerUrls = isPlainRecord(record.sandboxRunnerUrls)
    ? Object.fromEntries(Object.entries(record.sandboxRunnerUrls)
      .map(([companyId, url]) => [normalizeCompanyId(companyId), normalizeSandboxRunnerUrl(url)] as const)
      .filter((entry): entry is readonly [string, string] => Boolean(entry[0] && entry[1])))
    : undefined;

  return {
    ...(sandboxRunnerTokenRefs ? { sandboxRunnerTokenRefs } : {}),
    ...(githubReadTokenRepositoriesByCompanyId ? { githubReadTokenRepositoriesByCompanyId } : {}),
    ...(sandboxRunnerUrls && Object.keys(sandboxRunnerUrls).length > 0 ? { sandboxRunnerUrls } : {}),
    ...(githubAppsByCompanyId ? { githubAppsByCompanyId } : {}),
    ...(githubAppPrivateKeyRefs ? { githubAppPrivateKeyRefs } : {}),
    ...(githubWebhookSecretRefs ? { githubWebhookSecretRefs } : {}),
    ...(githubEventRoutesByCompanyId ? { githubEventRoutesByCompanyId } : {}),
    ...(githubIssueFieldsByCompanyId ? { githubIssueFieldsByCompanyId } : {}),
    ...(githubReviewAutomationByCompanyId ? { githubReviewAutomationByCompanyId } : {}),
    ...(githubScheduledWorkflowsByCompanyId ? { githubScheduledWorkflowsByCompanyId } : {}),
    ...(githubFilesSyncByCompanyId ? { githubFilesSyncByCompanyId } : {}),
    ...(githubCommentWorkflowsByCompanyId ? { githubCommentWorkflowsByCompanyId } : {}),
    ...(githubTokenRefs ? { githubTokenRefs } : {}),
    ...(githubTokenRef ? { githubTokenRef } : {}),
    ...(githubToken ? { githubToken } : {}),
    ...(githubTokensByCompanyId ? { githubTokensByCompanyId } : {})
  };
}

function normalizeGitHubToken(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function getExternalConfigFilePath(): string | undefined {
  const paperclipHomeDirectory = getPaperclipHomeDirectory();
  return paperclipHomeDirectory ? join(paperclipHomeDirectory, 'plugins', 'github-sync', 'config.json') : undefined;
}

function getPaperclipHomeDirectory(): string | undefined {
  const configuredPaperclipHome = process.env.PAPERCLIP_HOME?.trim();
  if (configuredPaperclipHome) {
    return resolve(configuredPaperclipHome);
  }

  try {
    const resolvedHomeDirectory = homedir();
    return typeof resolvedHomeDirectory === 'string' && resolvedHomeDirectory.trim()
      ? join(resolvedHomeDirectory, '.paperclip')
      : undefined;
  } catch {
    return undefined;
  }
}

function warnOnceAboutExternalConfig(
  ctx: PluginSetupContext,
  warningKey: string,
  message: string,
  metadata: Record<string, unknown>
): void {
  if (activeExternalConfigWarningKey === warningKey) {
    return;
  }

  activeExternalConfigWarningKey = warningKey;
  ctx.logger.warn(message, metadata);
}

async function readExternalConfig(ctx: PluginSetupContext): Promise<GitHubSyncConfig> {
  const externalConfigFilePath = getExternalConfigFilePath();
  if (!externalConfigFilePath) {
    activeExternalConfigWarningKey = null;
    return {};
  }

  try {
    const rawConfig = await readFile(externalConfigFilePath, 'utf8');
    const parsedConfig = JSON.parse(rawConfig) as unknown;
    activeExternalConfigWarningKey = null;
    return normalizeConfig(parsedConfig);
  } catch (error) {
    const errorCode = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (errorCode === 'ENOENT') {
      activeExternalConfigWarningKey = null;
      return {};
    }

    if (error instanceof SyntaxError) {
      warnOnceAboutExternalConfig(
        ctx,
        `syntax:${externalConfigFilePath}`,
        'Ignoring the GitHub plugin external config file because it is not valid JSON.',
        {
          filePath: externalConfigFilePath,
          error: error.message
        }
      );
      return {};
    }

    warnOnceAboutExternalConfig(
      ctx,
      `read:${externalConfigFilePath}:${String(errorCode ?? 'unknown')}`,
      'Ignoring the GitHub plugin external config file because it could not be read.',
      {
        filePath: externalConfigFilePath,
        error: getErrorMessage(error)
      }
    );
    return {};
  }
}

async function readExternalConfigRecordForWrite(
  ctx: PluginSetupContext,
  filePath: string
): Promise<Record<string, unknown>> {
  try {
    const rawConfig = await readFile(filePath, 'utf8');
    const parsedConfig = JSON.parse(rawConfig) as unknown;
    return parsedConfig && typeof parsedConfig === 'object' && !Array.isArray(parsedConfig)
      ? { ...(parsedConfig as Record<string, unknown>) }
      : {};
  } catch (error) {
    const errorCode = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (errorCode === 'ENOENT') {
      return {};
    }

    if (error instanceof SyntaxError) {
      ctx.logger.warn('Ignoring the GitHub plugin worker-local token fallback config file because it is not valid JSON.', {
        filePath,
        error: error.message
      });
      return {};
    }

    throw error;
  }
}

async function writeExternalCompanyGitHubTokenFallback(
  ctx: PluginSetupContext,
  companyId: string,
  token: string
): Promise<void> {
  const externalConfigFilePath = getExternalConfigFilePath();
  if (!externalConfigFilePath) {
    throw new Error('Could not resolve a Paperclip home directory for the GitHub plugin fallback token config.');
  }

  const currentRecord = await readExternalConfigRecordForWrite(ctx, externalConfigFilePath);
  const currentCompanyTokens = normalizeGitHubTokensByCompanyId(currentRecord.githubTokensByCompanyId) ?? {};
  const nextRecord = {
    ...currentRecord,
    githubTokensByCompanyId: {
      ...currentCompanyTokens,
      [companyId]: token
    }
  };

  await mkdir(dirname(externalConfigFilePath), { recursive: true });
  await writeFile(externalConfigFilePath, `${JSON.stringify(nextRecord, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });

  try {
    await chmod(externalConfigFilePath, 0o600);
  } catch (error) {
    ctx.logger.warn('The GitHub plugin could not tighten permissions on the worker-local token fallback file.', {
      filePath: externalConfigFilePath,
      error: getErrorMessage(error)
    });
  }
}

function normalizeGitHubTokenLoginByCompanyId(
  value: unknown
): GitHubTokenLoginByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, login]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedLogin = normalizeOptionalString(login);
      return normalizedCompanyId && normalizedLogin
        ? [normalizedCompanyId, normalizedLogin] as const
        : null;
    })
    .filter((entry): entry is readonly [string, string] => entry !== null);

  if (entries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(entries);
}

function normalizeGitHubUsername(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = stripNullBytes(value).trim().replace(/^@+/, '');
  return trimmed ? trimmed.toLowerCase() : undefined;
}

function getNormalizedMappingRepositoryUrl(mapping: Pick<RepositoryMapping, 'repositoryUrl'>): string {
  return parseRepositoryReference(mapping.repositoryUrl)?.url ?? mapping.repositoryUrl.trim();
}

function normalizeSettings(value: unknown): GitHubSyncSettings {
  if (!value || typeof value !== 'object') {
    return DEFAULT_SETTINGS;
  }

  // Settings written by releases that synced issues also hold mappings, sync state and board
  // access; only the GitHub token fields still mean anything.
  const record = value as Record<string, unknown>;
  const githubTokenRefs = normalizeGitHubTokenRefs(record.githubTokenRefs);
  const githubTokenLoginByCompanyId = normalizeGitHubTokenLoginByCompanyId(record.githubTokenLoginByCompanyId);
  const githubTokenRef = normalizeGitHubTokenRef(record.githubTokenRef);
  const githubTokenLogin = normalizeOptionalString(record.githubTokenLogin);

  return {
    ...(githubTokenRefs ? { githubTokenRefs } : {}),
    ...(githubTokenLoginByCompanyId ? { githubTokenLoginByCompanyId } : {}),
    ...(githubTokenRef ? { githubTokenRef } : {}),
    ...(githubTokenLogin ? { githubTokenLogin } : {}),
    ...(typeof record.updatedAt === 'string' ? { updatedAt: record.updatedAt } : {})
  };
}

function hasAnyScopedValue<T>(valueByCompanyId: Record<string, T> | undefined): boolean {
  return Boolean(valueByCompanyId && Object.keys(valueByCompanyId).length > 0);
}

function requireRepositoryReference(repositoryInput: string): ParsedRepositoryReference {
  const parsed = parseRepositoryReference(repositoryInput);
  if (!parsed) {
    throw new Error(`Invalid GitHub repository: ${repositoryInput}. Use owner/repo or https://github.com/owner/repo.`);
  }

  return parsed;
}

function normalizeLabelName(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeHexColor(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  const candidate = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
  return /^#(?:[0-9a-fA-F]{6})$/.test(candidate) ? candidate.toLowerCase() : undefined;
}

function normalizeGitHubIssueLabels(value: GitHubApiIssueRecord['labels']): GitHubIssueLabelRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();
  const labels: GitHubIssueLabelRecord[] = [];

  for (const entry of value) {
    const name =
      typeof entry === 'string'
        ? stripNullBytes(entry).trim()
        : entry && typeof entry === 'object' && typeof entry.name === 'string'
          ? stripNullBytes(entry.name).trim()
          : '';

    if (!name) {
      continue;
    }

    const key = normalizeLabelName(name);
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    labels.push({
      name,
      color:
        entry && typeof entry === 'object' && 'color' in entry ? normalizeHexColor(entry.color ?? undefined) : undefined
    });
  }

  return labels;
}

function normalizeGitHubIssueRecord(issue: GitHubApiIssueRecord): GitHubIssueRecord {
  const authorLogin = normalizeGitHubUsername(issue.user?.login);
  const authorUrl =
    typeof issue.user?.html_url === 'string' && issue.user.html_url.trim() ? issue.user.html_url.trim() : undefined;
  const authorAvatarUrl =
    typeof issue.user?.avatar_url === 'string' && issue.user.avatar_url.trim()
      ? issue.user.avatar_url.trim()
      : undefined;

  return {
    id: issue.id,
    number: issue.number,
    title: stripNullBytes(issue.title),
    body: typeof issue.body === 'string' ? stripNullBytes(issue.body) : null,
    htmlUrl: issue.html_url,
    ...(authorLogin ? { authorLogin } : {}),
    ...(authorUrl ? { authorUrl } : {}),
    ...(authorAvatarUrl ? { authorAvatarUrl } : {}),
    ...(normalizeGitHubLowercaseString(issue.author_association)
      ? { authorAssociation: normalizeGitHubLowercaseString(issue.author_association) }
      : {}),
    ...(issue.user?.type === 'Bot' ? { authorIsBot: true } : {}),
    labels: normalizeGitHubIssueLabels(issue.labels),
    state: issue.state === 'closed' ? 'closed' : 'open',
    stateReason: normalizeGitHubIssueStateReason(issue.state_reason),
    commentsCount: typeof issue.comments === 'number' && issue.comments >= 0 ? Math.floor(issue.comments) : 0
  };
}

function normalizeGitHubIssueStateReason(value: string | null | undefined): GitHubIssueStateReason | undefined {
  switch (value) {
    case 'COMPLETED':
    case 'completed':
      return 'completed';
    case 'NOT_PLANNED':
    case 'not_planned':
      return 'not_planned';
    case 'DUPLICATE':
    case 'duplicate':
      return 'duplicate';
    default:
      return undefined;
  }
}

function getPageCursor(pageInfo: GitHubPageInfo | null | undefined): string | undefined {
  if (!pageInfo?.hasNextPage || !pageInfo.endCursor) {
    return undefined;
  }

  return pageInfo.endCursor;
}

function getFreshCacheValue<TValue>(
  cache: Map<string, CacheEntry<TValue>>,
  key: string,
  now = Date.now()
): TValue | null {
  const entry = cache.get(key);
  if (!entry) {
    return null;
  }

  if (entry.expiresAt <= now) {
    cache.delete(key);
    return null;
  }

  return entry.value;
}

function setCacheValue<TValue>(
  cache: Map<string, CacheEntry<TValue>>,
  key: string,
  value: TValue,
  ttlMs: number,
  now = Date.now()
): TValue {
  cache.set(key, {
    expiresAt: now + ttlMs,
    value
  });

  return value;
}

function isCopilotActorLogin(value: string | null | undefined): boolean {
  const normalizedLogin = normalizeGitHubUsername(value);
  return Boolean(normalizedLogin && normalizedLogin.includes('copilot'));
}

function getDetailedPullRequestReviewThreadStarterLogin(thread: GitHubReviewThreadRecord): string | undefined {
  const rootComment = thread.comments.find((comment) => !comment.replyToId) ?? thread.comments[0];
  return normalizeGitHubUsername(rootComment?.authorLogin);
}

function summarizeDetailedPullRequestReviewThreads(
  threads: GitHubReviewThreadRecord[]
): GitHubProjectPullRequestReviewThreadSummary {
  let unresolvedReviewThreads = 0;
  let copilotUnresolvedReviewThreads = 0;

  for (const thread of threads) {
    if (thread.isResolved) {
      continue;
    }

    unresolvedReviewThreads += 1;
    if (isCopilotActorLogin(getDetailedPullRequestReviewThreadStarterLogin(thread))) {
      copilotUnresolvedReviewThreads += 1;
    }
  }

  return {
    unresolvedReviewThreads,
    copilotUnresolvedReviewThreads
  };
}

function getGitHubCiContextAttemptTimestamp(context: GitHubCiContextRecord): number | undefined {
  const value = context.type === 'checkRun'
    // Completion time is not attempt order: an older long-running check can finish
    // after a newer check. A queued check without start/suite creation time remains
    // ungrouped below rather than being allowed to hide another attempt.
    ? context.startedAt ?? context.createdAt
    : context.updatedAt ?? context.createdAt;
  if (!value) {
    return undefined;
  }

  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function getEffectiveGitHubCiContexts(contexts: GitHubCiContextRecord[]): GitHubCiContextRecord[] {
  const ungroupedContexts: GitHubCiContextRecord[] = [];
  const latestContexts = new Map<string, { contexts: GitHubCiContextRecord[]; timestamp: number }>();

  for (const context of contexts) {
    const timestamp = getGitHubCiContextAttemptTimestamp(context);
    if (!context.identity || timestamp === undefined) {
      // Without both a stable check identity and an ordering timestamp, retaining the
      // context is safer than accidentally hiding a distinct required check.
      ungroupedContexts.push(context);
      continue;
    }

    const existing = latestContexts.get(context.identity);
    if (!existing) {
      latestContexts.set(context.identity, { contexts: [context], timestamp });
      continue;
    }

    if (timestamp > existing.timestamp) {
      latestContexts.set(context.identity, { contexts: [context], timestamp });
      continue;
    }

    if (timestamp === existing.timestamp) {
      // GitHub can report separate checks with an equal timestamp. They are all
      // current attempts only when the tie is at the latest timestamp for this
      // identity; older tied attempts were superseded and must not affect CI state.
      existing.contexts.push(context);
    }
  }

  return [...ungroupedContexts, ...[...latestContexts.values()].flatMap(({ contexts: latest }) => latest)];
}

function classifyGitHubPullRequestCiState(contexts: GitHubCiContextRecord[]): GitHubPullRequestCiState {
  const effectiveContexts = getEffectiveGitHubCiContexts(contexts);
  if (effectiveContexts.length === 0) {
    return 'unfinished';
  }

  let hasPendingContext = false;

  for (const context of effectiveContexts) {
    if (context.type === 'statusContext') {
      const state = context.state?.toUpperCase();
      if (!state) {
        hasPendingContext = true;
        continue;
      }

      if (FAILED_STATUS_CONTEXT_STATES.has(state)) {
        return 'red';
      }

      if (PENDING_STATUS_CONTEXT_STATES.has(state)) {
        hasPendingContext = true;
        continue;
      }

      if (!SUCCESSFUL_STATUS_CONTEXT_STATES.has(state)) {
        hasPendingContext = true;
      }
      continue;
    }

    const status = context.status?.toUpperCase();
    if (status !== 'COMPLETED') {
      hasPendingContext = true;
      continue;
    }

    const conclusion = context.conclusion?.toUpperCase();
    if (!conclusion) {
      hasPendingContext = true;
      continue;
    }

    if (FAILED_CHECK_RUN_CONCLUSIONS.has(conclusion)) {
      return 'red';
    }

    if (!SUCCESSFUL_CHECK_RUN_CONCLUSIONS.has(conclusion)) {
      hasPendingContext = true;
    }
  }

  return hasPendingContext ? 'unfinished' : 'green';
}

async function listLinkedPullRequestsForIssue(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  issueNumber: number
): Promise<GitHubLinkedPullRequestRecord[]> {
  const linkedPullRequests: GitHubLinkedPullRequestRecord[] = [];
  const seenPullRequestKeys = new Set<string>();

  let after: string | undefined;

  do {
    const response = await octokit.graphql<GitHubIssueStatusSnapshotQueryResult>(GITHUB_ISSUE_STATUS_SNAPSHOT_QUERY, {
      owner: repository.owner,
      repo: repository.repo,
      issueNumber,
      after
    });

    const nextLinkedPullRequests = collectGitHubLinkedPullRequests(
      response.repository?.issue?.closedByPullRequestsReferences?.nodes ?? [],
      repository,
      seenPullRequestKeys
    );

    linkedPullRequests.push(...nextLinkedPullRequests);
    after = getPageCursor(response.repository?.issue?.closedByPullRequestsReferences?.pageInfo);
  } while (after);

  return linkedPullRequests;
}

function collectGitHubLinkedPullRequests(
  nodes: Array<{
    number?: number | null;
    state?: 'OPEN' | 'CLOSED' | 'MERGED' | null;
    repository?: {
      name?: string | null;
      owner?: {
        login?: string | null;
      } | null;
    } | null;
  } | null>,
  repository: ParsedRepositoryReference,
  seenPullRequestKeys = new Set<string>()
): GitHubLinkedPullRequestRecord[] {
  const linkedPullRequests: GitHubLinkedPullRequestRecord[] = [];

  for (const node of nodes) {
    if (!node || typeof node.number !== 'number' || !node.state) {
      continue;
    }

    const pullRequestOwner = node.repository?.owner?.login?.trim();
    const pullRequestRepo = node.repository?.name?.trim();
    const pullRequestRepository =
      pullRequestOwner && pullRequestRepo
        ? parseRepositoryReference(`${pullRequestOwner}/${pullRequestRepo}`)
        : repository;
    if (!pullRequestRepository) {
      continue;
    }

    const pullRequestKey = buildGitHubPullRequestReferenceKey({
      number: node.number,
      repositoryUrl: pullRequestRepository.url
    });
    if (seenPullRequestKeys.has(pullRequestKey)) {
      continue;
    }

    seenPullRequestKeys.add(pullRequestKey);
    linkedPullRequests.push({
      number: node.number,
      state: node.state,
      repositoryUrl: pullRequestRepository.url
    });
  }

  return linkedPullRequests;
}

function extractGitHubCiContextRecords(
  nodes: Array<GitHubCiContextNode | null>
): GitHubCiContextRecord[] {
  const contexts: GitHubCiContextRecord[] = [];

  for (const node of nodes) {
    if (!node?.__typename) {
      continue;
    }

    if (node.__typename === 'CheckRun') {
      const app = node.checkSuite?.app;
      const appId = typeof app?.id === 'string' && app.id.trim() ? app.id.trim() : undefined;
      const appSlug = typeof app?.slug === 'string' && app.slug.trim() ? app.slug.trim() : undefined;
      // The review automation's review-policy check is a review gate, not CI: it waits in progress until the
      // reviews are in, so counting it would keep CI unfinished (or red, from older plugins) after every build passed.
      if (node.name === GITHUB_REVIEW_CHECK_NAMES.review && appSlug !== 'github-actions') {
        continue;
      }
      const producerIdentity = appId
        ? `app:${appId}`
        : appSlug
          ? `appSlug:${appSlug}`
          : undefined;

      const workflowId = node.checkSuite?.workflowRun?.workflow?.id?.trim();
      contexts.push({
        type: 'checkRun',
        // A rendered check name is stable only within its producer and workflow.
        // If GitHub omits workflow provenance, retain the context instead of
        // accidentally hiding a distinct required check with the same name.
        ...(typeof node.name === 'string' && node.name.trim() && producerIdentity && workflowId
          ? { identity: `checkRun:${producerIdentity}:${workflowId}:${node.name.trim()}` }
          : {}),
        status: node.status ?? undefined,
        conclusion: node.conclusion ?? undefined,
        startedAt: node.startedAt ?? undefined,
        completedAt: node.completedAt ?? undefined,
        createdAt: node.checkSuite?.createdAt ?? undefined
      });
      continue;
    }

    if (node.__typename === 'StatusContext') {
      // The review automation's review status is a review gate, not CI, like its review-policy check.
      if (node.context === GITHUB_REVIEW_STATUS_CONTEXT) {
        continue;
      }
      contexts.push({
        type: 'statusContext',
        ...(typeof node.context === 'string' && node.context.trim()
          ? { identity: `statusContext:${node.context.trim()}` }
          : {}),
        state: node.state ?? undefined,
        createdAt: node.createdAt ?? undefined,
        updatedAt: node.updatedAt ?? undefined
      });
    }
  }

  return contexts;
}

function normalizeGitHubPullRequestMergeability(value: unknown): GitHubPullRequestMergeability {
  if (value === 'MERGEABLE') {
    return 'mergeable';
  }

  if (value === 'CONFLICTING') {
    return 'conflicting';
  }

  return 'unknown';
}

function normalizeGitHubPullRequestMergeStateStatus(value: unknown): GitHubPullRequestMergeStateStatus {
  switch (typeof value === 'string' ? value.trim().toLowerCase() : '') {
    case 'behind':
      return 'behind';
    case 'blocked':
      return 'blocked';
    case 'clean':
      return 'clean';
    case 'dirty':
      return 'dirty';
    case 'draft':
      return 'draft';
    case 'has_hooks':
      return 'has_hooks';
    case 'unstable':
      return 'unstable';
    default:
      return 'unknown';
  }
}

function normalizeGitHubPullRequestReviewDecision(value: unknown): GitHubPullRequestReviewDecision {
  switch (typeof value === 'string' ? value.trim().toLowerCase() : '') {
    case 'approved':
      return 'approved';
    case 'changes_requested':
      return 'changes_requested';
    case 'review_required':
      return 'review_required';
    default:
      return 'unknown';
  }
}

async function getGitHubPullRequestCiSnapshot(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number
): Promise<{
  headSha?: string;
  ciState: GitHubPullRequestCiState;
  mergeability: GitHubPullRequestMergeability;
  mergeStateStatus: GitHubPullRequestMergeStateStatus;
  reviewDecision: GitHubPullRequestReviewDecision;
}> {
  const contexts: GitHubCiContextRecord[] = [];
  let headSha: string | undefined;
  let mergeability: GitHubPullRequestMergeability = 'unknown';
  let mergeStateStatus: GitHubPullRequestMergeStateStatus = 'unknown';
  let reviewDecision: GitHubPullRequestReviewDecision = 'unknown';
  let after: string | undefined;

  do {
    const response = await octokit.graphql<GitHubPullRequestCiContextsQueryResult>(GITHUB_PULL_REQUEST_CI_CONTEXTS_QUERY, {
      owner: repository.owner,
      repo: repository.repo,
      pullRequestNumber,
      after
    });

    mergeability = normalizeGitHubPullRequestMergeability(response.repository?.pullRequest?.mergeable);
    mergeStateStatus = normalizeGitHubPullRequestMergeStateStatus(response.repository?.pullRequest?.mergeStateStatus);
    reviewDecision = normalizeGitHubPullRequestReviewDecision(response.repository?.pullRequest?.reviewDecision);
    const responseHeadSha = response.repository?.pullRequest?.headRefOid;
    if (typeof responseHeadSha === 'string' && responseHeadSha.trim()) {
      headSha = responseHeadSha.trim().toLowerCase();
    }

    const connection = response.repository?.pullRequest?.statusCheckRollup?.contexts;
    contexts.push(...extractGitHubCiContextRecords(connection?.nodes ?? []));

    after = getPageCursor(connection?.pageInfo);
  } while (after);

  return {
    ...(headSha ? { headSha } : {}),
    ciState: classifyGitHubPullRequestCiState(contexts),
    mergeability,
    mergeStateStatus,
    reviewDecision
  };
}

async function getGitHubPullRequestStatusSnapshot(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number,
  pullRequestStatusCache: GitHubPullRequestStatusSnapshotCache,
  options?: {
    reviewThreadSummary?: GitHubProjectPullRequestReviewThreadSummary | null;
    ciState?: GitHubPullRequestCiState | null;
    mergeability?: GitHubPullRequestMergeability;
    mergeStateStatus?: GitHubPullRequestMergeStateStatus;
    reviewDecision?: GitHubPullRequestReviewDecision;
  }
): Promise<GitHubPullRequestStatusSnapshot> {
  const cached = getCachedGitHubPullRequestStatusSnapshot(pullRequestStatusCache, repository, pullRequestNumber);
  if (cached) {
    return cached;
  }

  const cacheKey = buildRepositoryPullRequestRecordCacheKey(repository, pullRequestNumber, 'status');
  const cachedSnapshot = getFreshCacheValue(activeGitHubPullRequestStatusSnapshotCache, cacheKey);
  if (cachedSnapshot) {
    setCachedGitHubPullRequestStatusSnapshot(pullRequestStatusCache, cachedSnapshot);
    return cachedSnapshot;
  }

  if (
    options?.reviewThreadSummary
    && options.ciState
    && options.mergeability !== undefined
    && options.mergeStateStatus !== undefined
    && options.reviewDecision !== undefined
  ) {
    const snapshot = cacheGitHubPullRequestStatusSnapshot(repository, {
      number: pullRequestNumber,
      repositoryUrl: repository.url,
      hasUnresolvedReviewThreads: options.reviewThreadSummary.unresolvedReviewThreads > 0,
      ciState: options.ciState,
      mergeability: options.mergeability,
      mergeStateStatus: options.mergeStateStatus,
      reviewDecision: options.reviewDecision
    });
    setCachedGitHubPullRequestStatusSnapshot(pullRequestStatusCache, snapshot);
    return snapshot;
  }

  const inFlightSnapshot = activeGitHubPullRequestStatusSnapshotPromiseCache.get(cacheKey);
  if (inFlightSnapshot) {
    const snapshot = await inFlightSnapshot;
    setCachedGitHubPullRequestStatusSnapshot(pullRequestStatusCache, snapshot);
    return snapshot;
  }

  const loadSnapshotPromise = (async () => {
    const [reviewThreadSummary, ciSnapshot] = await Promise.all([
      options?.reviewThreadSummary
        ?? getOrLoadCachedGitHubPullRequestReviewThreadSummary(octokit, repository, pullRequestNumber),
      options?.ciState
        && options.mergeability !== undefined
        && options.mergeStateStatus !== undefined
        && options.reviewDecision !== undefined
        ? {
            ciState: options.ciState,
            mergeability: options.mergeability,
            mergeStateStatus: options.mergeStateStatus,
            reviewDecision: options.reviewDecision
          }
        : getGitHubPullRequestCiSnapshot(octokit, repository, pullRequestNumber)
    ]);

    return cacheGitHubPullRequestStatusSnapshot(repository, {
      number: pullRequestNumber,
      repositoryUrl: repository.url,
      ...('headSha' in ciSnapshot && ciSnapshot.headSha ? { headSha: ciSnapshot.headSha } : {}),
      hasUnresolvedReviewThreads: reviewThreadSummary.unresolvedReviewThreads > 0,
      ciState: ciSnapshot.ciState,
      mergeability: ciSnapshot.mergeability,
      mergeStateStatus: ciSnapshot.mergeStateStatus,
      reviewDecision: ciSnapshot.reviewDecision
    });
  })();
  activeGitHubPullRequestStatusSnapshotPromiseCache.set(cacheKey, loadSnapshotPromise);

  try {
    const snapshot = await loadSnapshotPromise;
    setCachedGitHubPullRequestStatusSnapshot(pullRequestStatusCache, snapshot);
    return snapshot;
  } finally {
    if (activeGitHubPullRequestStatusSnapshotPromiseCache.get(cacheKey) === loadSnapshotPromise) {
      activeGitHubPullRequestStatusSnapshotPromiseCache.delete(cacheKey);
    }
  }
}

function buildGitHubPullRequestReferenceKey(pullRequest: Pick<GitHubPullRequestReference, 'number' | 'repositoryUrl'>): string {
  return `${getNormalizedMappingRepositoryUrl({ repositoryUrl: pullRequest.repositoryUrl }).toLowerCase()}#${Math.max(1, Math.floor(pullRequest.number))}`;
}

function getCachedGitHubPullRequestStatusSnapshot(
  pullRequestStatusCache: GitHubPullRequestStatusSnapshotCache,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number
): GitHubPullRequestStatusSnapshot | undefined {
  return pullRequestStatusCache.get(
    buildGitHubPullRequestReferenceKey({
      number: pullRequestNumber,
      repositoryUrl: repository.url
    })
  );
}

function setCachedGitHubPullRequestStatusSnapshot(
  pullRequestStatusCache: GitHubPullRequestStatusSnapshotCache,
  snapshot: GitHubPullRequestStatusSnapshot
): void {
  pullRequestStatusCache.set(buildGitHubPullRequestReferenceKey(snapshot), snapshot);
}

function rememberTrustedConfig(companyId: string | null | undefined, value: unknown): void {
  const record = isPlainRecord(value) ? { ...value } : {};
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (normalizedCompanyId) {
    rememberedTrustedConfigByCompanyId.set(normalizedCompanyId, record);
  } else {
    rememberedTrustedInstanceConfig = record;
  }
}

function getRememberedConfiguredCompanyIds(): string[] {
  return [...rememberedTrustedConfigByCompanyId.keys()].sort((left, right) => left.localeCompare(right));
}

/**
 * Merges every delivered company config into one instance-wide view. Company-keyed maps such as
 * `githubTokenRefs` combine across companies; scalar keys keep the first delivered value.
 */
function mergeRememberedTrustedConfig(): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(rememberedTrustedInstanceConfig ?? {}) };
  for (const companyId of getRememberedConfiguredCompanyIds()) {
    const config = rememberedTrustedConfigByCompanyId.get(companyId) ?? {};
    for (const [key, value] of Object.entries(config)) {
      const existing = merged[key];
      if (isPlainRecord(existing) && isPlainRecord(value)) {
        merged[key] = { ...existing, ...value };
      } else if (existing === undefined) {
        merged[key] = value;
      }
    }
  }

  return merged;
}

/**
 * Reads the company-scoped plugin config from the host. Paperclip 2026.831 requires a company
 * scope for `ctx.config.get()`; when the host cannot derive one (webhook deliveries, actions
 * without a company, companies without a saved config row) the worker falls back to the config
 * the host delivered through `configChanged` so company-keyed settings still resolve.
 */
async function readTrustedConfig(
  ctx: PluginSetupContext,
  companyId?: string
): Promise<Record<string, unknown>> {
  const normalizedCompanyId = normalizeCompanyId(companyId);

  try {
    const value = await ctx.config.get(normalizedCompanyId);
    const record = isPlainRecord(value) ? value : {};
    if (normalizedCompanyId) {
      rememberedTrustedConfigByCompanyId.set(normalizedCompanyId, { ...record });
    }
    return record;
  } catch (error) {
    const remembered = normalizedCompanyId
      ? rememberedTrustedConfigByCompanyId.get(normalizedCompanyId)
      : mergeRememberedTrustedConfig();
    const warningKey = `${normalizedCompanyId ?? '<instance>'}:${getErrorMessage(error)}`;
    if (!reportedTrustedConfigReadFailures.has(warningKey)) {
      reportedTrustedConfigReadFailures.add(warningKey);
      ctx.logger.warn(
        'The GitHub plugin could not read company-scoped plugin config from the Paperclip host; using the last config the host delivered for this scope.',
        {
          companyId: normalizedCompanyId ?? null,
          usingDeliveredConfig: Boolean(remembered && Object.keys(remembered).length > 0),
          error: getErrorMessage(error)
        }
      );
    }
    return remembered ?? {};
  }
}

async function getResolvedConfig(
  ctx: PluginSetupContext,
  companyId?: string
): Promise<GitHubSyncConfig> {
  const [savedConfig, externalConfig] = await Promise.all([
    readTrustedConfig(ctx, companyId),
    readExternalConfig(ctx)
  ]);

  return {
    ...externalConfig,
    ...normalizeConfig(savedConfig)
  };
}

function getConfiguredGithubTokenSource(
  settings: Pick<GitHubSyncSettings, 'githubTokenRefs' | 'githubTokenRef'> | null | undefined,
  config: GitHubSyncConfig,
  companyId?: string
): ResolvedGitHubTokenSource {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  const companyFallbackToken = normalizedCompanyId
    ? normalizeGitHubToken(config.githubTokensByCompanyId?.[normalizedCompanyId])
    : undefined;
  const hasScopedGitHubTokenRefs =
    hasAnyScopedValue(settings?.githubTokenRefs)
    || hasAnyScopedValue(config.githubTokenRefs);
  const companyScopedSecretRef = normalizedCompanyId
    ? normalizeSecretRef(config.githubTokenRefs?.[normalizedCompanyId])
      ?? normalizeSecretRef(settings?.githubTokenRefs?.[normalizedCompanyId])
    : undefined;
  const secretRef = normalizedCompanyId
    ? companyScopedSecretRef
      ?? (!hasScopedGitHubTokenRefs
        ? normalizeGitHubTokenRef(config.githubTokenRef)
          ?? normalizeGitHubTokenRef(settings?.githubTokenRef)
        : undefined)
    : normalizeGitHubTokenRef(config.githubTokenRef)
      ?? normalizeGitHubTokenRef(settings?.githubTokenRef)
      ?? (() => {
        const configuredRefs = [
          ...Object.values(config.githubTokenRefs ?? {}),
          ...Object.values(settings?.githubTokenRefs ?? {})
        ]
          .map((value) => normalizeGitHubTokenRef(value))
          .filter((value): value is string => Boolean(value));
        const uniqueRefs = [...new Set(configuredRefs)];
        return uniqueRefs.length === 1 ? uniqueRefs[0] : undefined;
      })();
  if (secretRef) {
    return {
      secretRef,
      ...(normalizedCompanyId && companyScopedSecretRef === secretRef
        ? { configPath: getGitHubTokenRefConfigPath(normalizedCompanyId) }
        : {}),
      ...(companyFallbackToken ? { fallbackToken: companyFallbackToken } : {})
    };
  }

  const token = companyFallbackToken
    ?? (!normalizedCompanyId || !hasScopedGitHubTokenRefs
      ? normalizeGitHubToken(config.githubToken)
      : undefined);
  return token ? { token } : {};
}

function hasConfiguredGithubToken(
  settings: Pick<GitHubSyncSettings, 'githubTokenRefs' | 'githubTokenRef'> | null | undefined,
  config: GitHubSyncConfig,
  companyId?: string
): boolean {
  if (getConfiguredGitHubApp(config, companyId)) {
    return true;
  }

  const configuredTokenSource = getConfiguredGithubTokenSource(settings, config, companyId);
  if (configuredTokenSource.secretRef ?? configuredTokenSource.token ?? configuredTokenSource.fallbackToken) {
    return true;
  }

  if (normalizeCompanyId(companyId)) {
    return false;
  }

  return Boolean(
    (settings?.githubTokenRefs && Object.keys(settings.githubTokenRefs).length > 0)
    || (config.githubTokenRefs && Object.keys(config.githubTokenRefs).length > 0)
  );
}

function getSavedGitHubTokenRef(
  settings: Pick<GitHubSyncSettings, 'githubTokenRefs'> | null | undefined,
  companyId?: string
): string | undefined {
  if (!companyId) {
    return undefined;
  }

  return normalizeSecretRef(settings?.githubTokenRefs?.[companyId]);
}

function getConfiguredGitHubTokenRef(
  config: Pick<GitHubSyncConfig, 'githubTokenRefs'> | null | undefined,
  companyId?: string
): string | undefined {
  if (!companyId) {
    return undefined;
  }

  return normalizeSecretRef(config?.githubTokenRefs?.[companyId]);
}

async function resolveGithubToken(
  ctx: PluginSetupContext,
  options: {
    companyId?: string;
    settings?: Pick<GitHubSyncSettings, 'githubTokenRefs' | 'githubTokenRef'> | null | undefined;
    config?: GitHubSyncConfig;
  } = {}
): Promise<string> {
  const settings = options.settings ?? normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const config = options.config ?? await getResolvedConfig(ctx, options.companyId);
  const configuredApp = getConfiguredGitHubApp(config, options.companyId);
  if (configuredApp) {
    return resolveGitHubAppInstallationToken(ctx, configuredApp);
  }

  const configuredTokenSource = getConfiguredGithubTokenSource(settings, config, options.companyId);
  if (configuredTokenSource.secretRef) {
    try {
      const token = (await resolvePluginSecret(ctx, configuredTokenSource.secretRef, {
        companyId: options.companyId,
        ...(configuredTokenSource.configPath ? { configPath: configuredTokenSource.configPath } : {})
      })).trim();
      if (token) {
        return token;
      }

      return configuredTokenSource.fallbackToken ?? '';
    } catch (error) {
      if (configuredTokenSource.fallbackToken && isPluginSecretReferenceUnavailableError(error)) {
        ctx.logger.warn('The GitHub plugin is using a worker-local company token fallback because plugin secret refs are unavailable in this host.', {
          companyId: normalizeCompanyId(options.companyId),
          secretRef: configuredTokenSource.secretRef,
          error: getErrorMessage(error)
        });
        return configuredTokenSource.fallbackToken;
      }

      throw error;
    }
  }

  return configuredTokenSource.token ?? '';
}

function getToolInputRecord(params: unknown): Record<string, unknown> {
  return params && typeof params === 'object' ? params as Record<string, unknown> : {};
}

function normalizeOptionalToolString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function normalizeToolPositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * The people whose latest approving or change-requesting review approves, in review order.
 * Comment-only reviews do not change a reviewer's stand; dismissed reviews withdraw it; bots are left out.
 */
export function listPeopleWhoApprove(
  reviews: Array<{ state?: string | null; user?: { login?: string | null; type?: string | null } | null }>
): string[] {
  const stands = new Map<string, string>();
  for (const review of reviews) {
    const login = review.user?.login;
    if (!login || review.user?.type === 'Bot') {
      continue;
    }
    const state = review.state ?? '';
    if (state === 'APPROVED' || state === 'CHANGES_REQUESTED' || state === 'DISMISSED') {
      stands.delete(login);
      stands.set(login, state);
    }
  }
  return [...stands].filter(([, state]) => state === 'APPROVED').map(([login]) => login);
}

function normalizeToolStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const seen = new Set<string>();
  const normalizedValues: string[] = [];

  for (const entry of value) {
    if (typeof entry !== 'string') {
      continue;
    }

    const trimmed = entry.trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) {
      continue;
    }

    seen.add(key);
    normalizedValues.push(trimmed);
  }

  return normalizedValues;
}

function formatRepositoryLabel(repository: Pick<ParsedRepositoryReference, 'owner' | 'repo'>): string {
  return `${repository.owner}/${repository.repo}`;
}

function sanitizeRepositoryScopedSearchQuery(query: string): string {
  return query
    .replace(/(^|\s)(?:repo|org|user):(?:"[^"]+"|\S+)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildToolSuccessResult(content: string, data: unknown): ToolResult {
  return {
    content,
    data
  };
}

function normalizePullRequestAssetMimeType(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:;\s*[a-z0-9!#$&^_.+-]+=[a-z0-9!#$&^_.+-]+)*$/.test(normalized)) {
    return undefined;
  }

  return normalized.split(';', 1)[0];
}

function getPullRequestAssetMimeTypeFromFileName(fileName: string): string | undefined {
  const extensionMatch = fileName.trim().toLowerCase().match(/\.([a-z0-9]+)$/);
  if (!extensionMatch) {
    return undefined;
  }

  return PULL_REQUEST_ASSET_MIME_TYPE_BY_EXTENSION[extensionMatch[1]];
}

function getPullRequestAssetExtension(fileName: string): string | undefined {
  const extensionMatch = fileName.trim().toLowerCase().match(/\.([a-z0-9]+)$/);
  return extensionMatch?.[1];
}

function sanitizePullRequestAssetFileName(fileNameInput: unknown, mimeType: string): string {
  const inferredExtension = PULL_REQUEST_ASSET_EXTENSION_BY_MIME_TYPE[mimeType] ?? 'bin';
  const fallbackBaseName = `asset.${inferredExtension}`;
  const rawFileName = normalizeOptionalString(fileNameInput) ?? fallbackBaseName;
  const lastSegment = rawFileName.split(/[\\/]+/).filter(Boolean).at(-1) ?? fallbackBaseName;
  const extension = getPullRequestAssetExtension(lastSegment) ?? inferredExtension;
  const withoutExtension = lastSegment.replace(/\.[A-Za-z0-9]+$/, '');
  const sanitizedBaseName = withoutExtension
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/[-_.]+$/g, '')
    .replace(/^[-_.]+/g, '')
    .slice(0, 80)
    || 'asset';

  return `${sanitizedBaseName}.${extension}`;
}

function sanitizePullRequestAssetLabel(value: unknown, fallbackFileName: string): string {
  const normalized = normalizeOptionalString(value);
  return (normalized ?? fallbackFileName.replace(/[-_.]+/g, ' ')).slice(0, 200);
}

function sanitizePullRequestAssetArtifactBranch(value: unknown, pullRequestNumber: number): string {
  const normalized = normalizeOptionalString(value);
  const candidate = normalized ?? `paperclip-artifacts-pr-${pullRequestNumber}`;
  const sanitized = candidate
    .replace(/[^A-Za-z0-9._/-]+/g, '-')
    .replace(/\.\.+/g, '.')
    .replace(/\/{2,}/g, '/')
    .replace(/^[-/.]+|[-/.]+$/g, '');
  if (!sanitized || sanitized.includes('..') || sanitized.startsWith('/') || sanitized.endsWith('.lock')) {
    throw new Error('artifactBranch must be a safe Git branch name.');
  }

  return sanitized;
}

function decodePullRequestAssetContent(payload: Record<string, unknown>): {
  bytes: Buffer;
  mimeType: string;
} {
  const dataUrl = normalizeOptionalString(payload.dataUrl);
  let contentBase64 = normalizeOptionalString(payload.contentBase64);
  let mimeType = normalizePullRequestAssetMimeType(payload.mimeType);

  if (dataUrl) {
    const match = dataUrl.match(/^data:([^;,]+(?:;[^,]+)?);base64,(.+)$/is);
    if (!match) {
      throw new Error('dataUrl must be a base64 data URL.');
    }

    const dataUrlMimeType = normalizePullRequestAssetMimeType(match[1]);
    if (!dataUrlMimeType) {
      throw new Error('dataUrl MIME type must be a valid MIME type such as image/png or application/pdf.');
    }

    mimeType = dataUrlMimeType;
    contentBase64 = match[2].replace(/\s+/g, '');
  }

  if (!contentBase64) {
    throw new Error('contentBase64 or dataUrl is required.');
  }

  mimeType = mimeType ?? getPullRequestAssetMimeTypeFromFileName(normalizeOptionalString(payload.fileName) ?? '') ?? DEFAULT_PULL_REQUEST_ASSET_MIME_TYPE;

  const normalizedBase64 = contentBase64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalizedBase64) || normalizedBase64.length % 4 === 1) {
    throw new Error('Asset content must be valid base64.');
  }

  const bytes = Buffer.from(normalizedBase64, 'base64');
  if (bytes.length === 0) {
    throw new Error('Asset content must not be empty.');
  }
  if (bytes.length > MAX_PULL_REQUEST_ASSET_BYTES) {
    throw new Error(`Asset content exceeds the ${MAX_PULL_REQUEST_ASSET_BYTES} byte limit.`);
  }

  return {
    bytes,
    mimeType
  };
}

function buildPullRequestAssetMarkdown(label: string, rawUrl: string, mimeType: string): string {
  const normalizedLabel = label.replace(/[\]\n\r]/g, ' ').trim();
  if (mimeType.startsWith('image/')) {
    return `![${normalizedLabel}](${rawUrl})`;
  }

  return `[${normalizedLabel}](${rawUrl})`;
}

async function uploadPullRequestAssetArtifact(params: {
  octokit: Octokit;
  repository: ParsedRepositoryReference;
  pullRequestNumber: number;
  payload: Record<string, unknown>;
}): Promise<Record<string, unknown>> {
  const { bytes, mimeType } = decodePullRequestAssetContent(params.payload);
  const fileName = sanitizePullRequestAssetFileName(params.payload.fileName, mimeType);
  const label = sanitizePullRequestAssetLabel(params.payload.label ?? params.payload.alt, fileName);
  const caption = normalizeOptionalString(params.payload.caption);
  const artifactBranch = sanitizePullRequestAssetArtifactBranch(params.payload.artifactBranch, params.pullRequestNumber);
  const pullRequestResponse = await params.octokit.rest.pulls.get({
    owner: params.repository.owner,
    repo: params.repository.repo,
    pull_number: params.pullRequestNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const headSha = pullRequestResponse.data.head.sha;
  const shortHeadSha = headSha.slice(0, 12);
  const contentPath = `assets/pr-${params.pullRequestNumber}/${shortHeadSha}/${fileName}`;

  let branchSha: string | undefined;
  try {
    const branchRefResponse = await params.octokit.rest.git.getRef({
      owner: params.repository.owner,
      repo: params.repository.repo,
      ref: `heads/${artifactBranch}`,
      headers: {
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });
    branchSha = branchRefResponse.data.object.sha;
  } catch (error) {
    if (getErrorStatus(error) !== 404) {
      throw error;
    }
  }

  if (!branchSha) {
    await params.octokit.rest.git.createRef({
      owner: params.repository.owner,
      repo: params.repository.repo,
      ref: `refs/heads/${artifactBranch}`,
      sha: pullRequestResponse.data.base.sha,
      headers: {
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });
  }

  let existingFileSha: string | undefined;
  try {
    const existingContentResponse = await params.octokit.rest.repos.getContent({
      owner: params.repository.owner,
      repo: params.repository.repo,
      path: contentPath,
      ref: artifactBranch,
      headers: {
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });
    if (!Array.isArray(existingContentResponse.data) && existingContentResponse.data.type === 'file') {
      existingFileSha = existingContentResponse.data.sha;
    }
  } catch (error) {
    if (getErrorStatus(error) !== 404) {
      throw error;
    }
  }

  const updateResponse = await params.octokit.rest.repos.createOrUpdateFileContents({
    owner: params.repository.owner,
    repo: params.repository.repo,
    path: contentPath,
    message: `Add asset for PR #${params.pullRequestNumber}`,
    content: bytes.toString('base64'),
    branch: artifactBranch,
    ...(existingFileSha ? { sha: existingFileSha } : {}),
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const commitSha = updateResponse.data.commit.sha;
  const rawUrl = `https://raw.githubusercontent.com/${params.repository.owner}/${params.repository.repo}/${commitSha}/${contentPath}`;
  const markdown = buildPullRequestAssetMarkdown(label, rawUrl, mimeType);

  return {
    repository: params.repository.url,
    pullRequestNumber: params.pullRequestNumber,
    artifactBranch,
    path: contentPath,
    fileName,
    mimeType,
    sizeBytes: bytes.length,
    commitSha,
    rawUrl,
    markdown,
    label,
    ...(mimeType.startsWith('image/') ? { alt: label } : {}),
    ...(caption ? { caption } : {})
  };
}

function buildToolErrorResult(error: unknown): ToolResult {
  const rateLimitPause = getGitHubRateLimitPauseDetails(error);
  if (rateLimitPause) {
    const resourceLabel = formatGitHubRateLimitResource(rateLimitPause.resource) ?? 'GitHub API';
    return {
      error: `${resourceLabel} rate limit reached. Wait until ${formatUtcTimestamp(rateLimitPause.resetAt)} before retrying.`
    };
  }

  return {
    error: getErrorMessage(error)
  };
}

async function executeGitHubTool(
  fn: () => Promise<ToolResult>
): Promise<ToolResult> {
  try {
    return await fn();
  } catch (error) {
    return buildToolErrorResult(error);
  }
}

async function createGitHubToolOctokit(
  ctx: PluginSetupContext,
  companyId?: string,
  context: Pick<GitHubOctokitLogContext, 'repositoryUrl' | 'toolName'> = {}
): Promise<Octokit> {
  const token = (await resolveGithubToken(ctx, { companyId })).trim();
  if (!token) {
    throw new Error(MISSING_GITHUB_ACCESS_MESSAGE);
  }

  return createGitHubOctokit(ctx, token, {
    companyId,
    operation: 'github-api',
    ...context
  });
}


async function resolveGitHubToolRepository(
  _ctx: PluginSetupContext,
  _runCtx: ToolRunContext,
  input: Record<string, unknown>
): Promise<ParsedRepositoryReference> {
  const explicitRepository = normalizeOptionalToolString(input.repository);
  if (!explicitRepository) {
    throw new Error('repository is required, as owner/repo or https://github.com/owner/repo.');
  }

  return requireRepositoryReference(explicitRepository);
}

async function resolveGitHubIssueToolTarget(
  ctx: PluginSetupContext,
  runCtx: ToolRunContext,
  input: Record<string, unknown>
): Promise<{
  repository: ParsedRepositoryReference;
  issueNumber: number;
}> {
  const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
  const issueNumber = normalizeToolPositiveInteger(input.issueNumber);
  if (issueNumber === undefined) {
    throw new Error('issueNumber is required.');
  }

  return {
    repository,
    issueNumber
  };
}

async function resolveGitHubPullRequestToolTarget(
  ctx: PluginSetupContext,
  runCtx: ToolRunContext,
  input: Record<string, unknown>
): Promise<{
  repository: ParsedRepositoryReference;
  pullRequestNumber: number;
}> {
  const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (pullRequestNumber === undefined) {
    throw new Error('pullRequestNumber is required.');
  }

  return {
    repository,
    pullRequestNumber
  };
}

function normalizeGitHubProjectRecord(
  project: GitHubProjectV2Node | null | undefined,
  fallbackOwnerLogin?: string
): GitHubProjectRecord | null {
  const id = normalizeOptionalString(project?.id);
  const title = normalizeOptionalString(project?.title);
  const url = normalizeOptionalString(project?.url);
  const number =
    typeof project?.number === 'number' && Number.isInteger(project.number) && project.number > 0
      ? Math.floor(project.number)
      : null;

  if (!id || !title || !url || number === null) {
    return null;
  }

  const shortDescription = normalizeOptionalString(project?.shortDescription);
  const updatedAt = normalizeOptionalString(project?.updatedAt);
  const ownerLogin = normalizeOptionalString(project?.owner?.login) ?? fallbackOwnerLogin;

  return {
    id,
    number,
    title,
    url,
    closed: project?.closed === true,
    ...(shortDescription ? { shortDescription } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(ownerLogin ? { ownerLogin } : {})
  };
}

function buildGitHubProjectToolData(
  project: GitHubProjectRecord,
  options?: {
    includeOwnerLogin?: boolean;
  }
): Record<string, unknown> {
  return {
    id: project.id,
    number: project.number,
    title: project.title,
    ...(project.shortDescription ? { shortDescription: project.shortDescription } : {}),
    url: project.url,
    closed: project.closed,
    ...(project.updatedAt ? { updatedAt: project.updatedAt } : {}),
    ...(options?.includeOwnerLogin && project.ownerLogin ? { ownerLogin: project.ownerLogin } : {})
  };
}

function matchesGitHubProjectFilter(project: GitHubProjectRecord, query?: string): boolean {
  const normalizedQuery = normalizeOptionalString(query)?.toLowerCase();
  if (!normalizedQuery) {
    return true;
  }

  return [project.title, project.shortDescription]
    .filter((value): value is string => Boolean(value))
    .some((value) => value.toLowerCase().includes(normalizedQuery));
}

async function listGitHubOrganizationProjects(
  octokit: Octokit,
  organization: string,
  options?: {
    includeClosed?: boolean;
    query?: string;
    limit?: number;
  }
): Promise<GitHubProjectRecord[]> {
  const normalizedOrganization = normalizeOptionalString(organization);
  if (!normalizedOrganization) {
    throw new Error('organization is required.');
  }

  const includeClosed = options?.includeClosed === true;
  const limit = Math.min(normalizeToolPositiveInteger(options?.limit) ?? 20, 100);
  const projects: GitHubProjectRecord[] = [];
  let after: string | undefined;

  do {
    const response = await octokit.graphql<GitHubOrganizationProjectsQueryResult>(
      GITHUB_ORGANIZATION_PROJECTS_QUERY,
      {
        organization: normalizedOrganization,
        first: Math.min(50, Math.max(1, limit)),
        after
      }
    );

    if (!response.organization) {
      throw new Error(`GitHub organization ${normalizedOrganization} was not found or is not visible to the configured token.`);
    }

    const connection = response.organization.projectsV2;
    for (const node of connection?.nodes ?? []) {
      const project = normalizeGitHubProjectRecord(node, normalizedOrganization);
      if (!project) {
        continue;
      }

      if (!includeClosed && project.closed) {
        continue;
      }

      if (!matchesGitHubProjectFilter(project, options?.query)) {
        continue;
      }

      projects.push(project);
      if (projects.length >= limit) {
        return projects;
      }
    }

    after = getPageCursor(connection?.pageInfo);
  } while (after);

  return projects;
}

async function resolveGitHubProjectToolTarget(
  octokit: Octokit,
  input: Record<string, unknown>
): Promise<{
  projectId: string;
  project?: GitHubProjectRecord;
}> {
  const explicitProjectId = normalizeOptionalString(input.projectId);
  if (explicitProjectId) {
    return {
      projectId: explicitProjectId
    };
  }

  const organization = normalizeOptionalToolString(input.organization);
  const projectNumber = normalizeToolPositiveInteger(input.projectNumber);
  if (!organization || projectNumber === undefined) {
    throw new Error('Provide either projectId or both organization and projectNumber.');
  }

  const response = await octokit.graphql<GitHubOrganizationProjectByNumberQueryResult>(
    GITHUB_ORGANIZATION_PROJECT_BY_NUMBER_QUERY,
    {
      organization,
      projectNumber
    }
  );
  const project = normalizeGitHubProjectRecord(response.organization?.projectV2, organization);
  if (!project) {
    throw new Error(`GitHub organization project #${projectNumber} was not found in ${organization}.`);
  }

  return {
    projectId: project.id,
    project
  };
}

async function getGitHubPullRequestProjectItems(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number
): Promise<{
  pullRequestId: string;
  pullRequest: {
    number: number;
    title: string;
    url: string;
  };
  projectItems: GitHubPullRequestProjectItemRecord[];
}> {
  const projectItems: GitHubPullRequestProjectItemRecord[] = [];
  let after: string | undefined;
  let pullRequestId: string | undefined;
  let pullRequestTitle: string | undefined;
  let pullRequestUrl: string | undefined;

  do {
    const response = await octokit.graphql<GitHubPullRequestProjectItemsQueryResult>(
      GITHUB_PULL_REQUEST_PROJECT_ITEMS_QUERY,
      {
        owner: repository.owner,
        repo: repository.repo,
        pullRequestNumber,
        after
      }
    );

    const pullRequest = response.repository?.pullRequest;
    const currentPullRequestId = normalizeOptionalString(pullRequest?.id);
    const currentPullRequestTitle = normalizeOptionalString(pullRequest?.title);
    const currentPullRequestUrl = normalizeOptionalString(pullRequest?.url);

    if (!currentPullRequestId || !currentPullRequestTitle || !currentPullRequestUrl) {
      throw new Error(`GitHub pull request #${pullRequestNumber} was not found in ${formatRepositoryLabel(repository)}.`);
    }

    pullRequestId ??= currentPullRequestId;
    pullRequestTitle ??= currentPullRequestTitle;
    pullRequestUrl ??= currentPullRequestUrl;

    const connection = response.repository?.pullRequest?.projectItems;
    for (const node of connection?.nodes ?? []) {
      const itemId = normalizeOptionalString(node?.id);
      const project = normalizeGitHubProjectRecord(node?.project);
      if (!itemId || !project) {
        continue;
      }

      projectItems.push({
        id: itemId,
        project
      });
    }

    after = getPageCursor(connection?.pageInfo);
  } while (after);

  if (!pullRequestId || !pullRequestTitle || !pullRequestUrl) {
    throw new Error(`GitHub pull request #${pullRequestNumber} was not found in ${formatRepositoryLabel(repository)}.`);
  }

  return {
    pullRequestId,
    pullRequest: {
      number: pullRequestNumber,
      title: pullRequestTitle,
      url: pullRequestUrl
    },
    projectItems
  };
}

function stripAiAuthorshipFooter(body: string): string {
  let strippedBody = body;

  while (true) {
    const nextBody = strippedBody
      .replace(AI_AUTHORED_LEGACY_FOOTER_PATTERN, '')
      .replace(AI_AUTHORED_MARKDOWN_FOOTER_PATTERN, '');
    if (nextBody === strippedBody) {
      return strippedBody;
    }

    strippedBody = nextBody;
  }
}

/** Trims an agent-written body and drops any AI footer an earlier plugin version appended. */
function prepareAgentBody(body: string): string {
  const trimmedBody = stripAiAuthorshipFooter(body).trim();
  if (!trimmedBody) {
    throw new Error('Comment body cannot be empty.');
  }

  return trimmedBody;
}

/** Like prepareAgentBody, but a body that is empty after trimming means "leave it unchanged". */
function prepareOptionalAgentBody(body: string): string | undefined {
  return stripAiAuthorshipFooter(body).trim() || undefined;
}

type PullRequestReviewEvent = 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE';

/** The marker the template's risk-tier.py reads from an AI reviewer's approval (AI_TIER_MARKER). */
const AI_RISK_TIER_MARKER = /<!--\s*ai-risk-tier:[\s\S]*?-->/g;

/**
 * Adds the tier the AI reviewer assessed to an approving review: a visible line, and the marker
 * the classification applies. Markers the agent wrote itself are removed, so only the tool's
 * arguments can set one, and only on an approval.
 */
export function withAiRiskTier(body: string, event: PullRequestReviewEvent, tier?: string, reason?: string): string {
  const stripped = body.replace(AI_RISK_TIER_MARKER, '').trim();
  if (tier === undefined) {
    if (reason !== undefined) {
      throw new Error('riskTierReason needs riskTier.');
    }
    return stripped;
  }
  if (tier !== 'T0' && tier !== 'T1' && tier !== 'T2') {
    throw new Error('riskTier must be T0, T1 or T2.');
  }
  if (event !== 'APPROVE') {
    throw new Error('riskTier is only accepted with APPROVE: a tier holds only together with an approval of the reviewed commit.');
  }
  const why = (reason ?? '').replace(/<!--|-->/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!why) {
    throw new Error('riskTier needs riskTierReason.');
  }
  return `${stripped}\n\nAI risk tier: ${tier}. ${why}\n\n<!-- ai-risk-tier: ${tier}; reason: ${why} -->`;
}

interface PullRequestReviewCommentInput {
  path: string;
  line: number;
  side: 'LEFT' | 'RIGHT';
  start_line?: number;
  start_side?: 'LEFT' | 'RIGHT';
  body: string;
}

const PULL_REQUEST_REVIEW_MAX_INLINE_COMMENTS = 50;

/** Agents may comment, request changes or approve; an approval must name the reviewed commit. */
function normalizePullRequestReviewEvent(value: unknown): PullRequestReviewEvent {
  if (value === undefined || value === null || value === '') {
    return 'COMMENT';
  }
  const normalized = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (normalized === 'COMMENT' || normalized === 'REQUEST_CHANGES' || normalized === 'APPROVE') {
    return normalized;
  }
  throw new Error('event must be COMMENT, REQUEST_CHANGES or APPROVE.');
}

function normalizeReviewCommentSide(value: unknown, fallback: 'LEFT' | 'RIGHT'): 'LEFT' | 'RIGHT' {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  if (value === 'LEFT' || value === 'RIGHT') {
    return value;
  }
  throw new Error('Inline comment side must be LEFT or RIGHT.');
}

function normalizePullRequestReviewComments(value: unknown): PullRequestReviewCommentInput[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('comments must be an array.');
  }
  if (value.length > PULL_REQUEST_REVIEW_MAX_INLINE_COMMENTS) {
    throw new Error(`A review can carry at most ${PULL_REQUEST_REVIEW_MAX_INLINE_COMMENTS} inline comments.`);
  }

  return value.map((entry, index) => {
    const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const path = normalizeOptionalToolString(record.path);
    const line = normalizeToolPositiveInteger(record.line);
    const body = typeof record.body === 'string' ? record.body.trim() : '';
    if (!path || line === undefined || !body) {
      throw new Error(`Inline comment ${index + 1} needs path, line, and a non-empty body.`);
    }
    const side = normalizeReviewCommentSide(record.side, 'RIGHT');
    const startLine = normalizeToolPositiveInteger(record.startLine);
    if (startLine !== undefined && startLine >= line) {
      throw new Error(`Inline comment ${index + 1}: startLine must be before line.`);
    }

    return {
      path,
      line,
      side,
      ...(startLine !== undefined
        ? { start_line: startLine, start_side: normalizeReviewCommentSide(record.startSide, side) }
        : {}),
      body
    };
  });
}

const CHECK_RUN_STATUSES = new Set(['queued', 'in_progress', 'completed']);
const CHECK_RUN_CONCLUSIONS = new Set(['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required']);
const CHECK_RUN_SUMMARY_MAX_LENGTH = 65535;

interface CheckRunFields {
  status?: 'queued' | 'in_progress' | 'completed';
  conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required';
  completed_at?: string;
  details_url?: string;
  external_id?: string;
  output?: { title: string; summary: string; text?: string };
}

function normalizeCheckRunFields(input: Record<string, unknown>, now: Date = new Date()): CheckRunFields {
  const fields: CheckRunFields = {};
  const status = normalizeOptionalToolString(input.status);
  const conclusion = normalizeOptionalToolString(input.conclusion);
  if (status !== undefined && !CHECK_RUN_STATUSES.has(status)) {
    throw new Error('status must be queued, in_progress, or completed.');
  }
  if (conclusion !== undefined && !CHECK_RUN_CONCLUSIONS.has(conclusion)) {
    throw new Error('conclusion must be one of success, failure, neutral, cancelled, skipped, timed_out, or action_required.');
  }
  if (conclusion !== undefined && status !== undefined && status !== 'completed') {
    throw new Error('A conclusion can only be set when status is completed.');
  }
  if (status === 'completed' && conclusion === undefined) {
    throw new Error('conclusion is required when status is completed.');
  }
  if (conclusion !== undefined) {
    fields.status = 'completed';
    fields.conclusion = conclusion as CheckRunFields['conclusion'];
    fields.completed_at = now.toISOString();
  } else if (status !== undefined) {
    fields.status = status as CheckRunFields['status'];
  }

  const title = normalizeOptionalToolString(input.title);
  const summary = typeof input.summary === 'string' && input.summary.trim() ? input.summary : undefined;
  const text = typeof input.text === 'string' && input.text.trim() ? input.text : undefined;
  if ((title === undefined) !== (summary === undefined)) {
    throw new Error('title and summary must be provided together.');
  }
  if (text !== undefined && title === undefined) {
    throw new Error('text requires title and summary.');
  }
  if (title !== undefined && summary !== undefined) {
    if (summary.length > CHECK_RUN_SUMMARY_MAX_LENGTH || (text?.length ?? 0) > CHECK_RUN_SUMMARY_MAX_LENGTH) {
      throw new Error(`summary and text are limited to ${CHECK_RUN_SUMMARY_MAX_LENGTH} characters each.`);
    }
    fields.output = { title, summary, ...(text !== undefined ? { text } : {}) };
  }

  const detailsUrl = normalizeOptionalToolString(input.detailsUrl);
  if (detailsUrl !== undefined) {
    if (!/^https?:\/\//i.test(detailsUrl)) {
      throw new Error('detailsUrl must be an http(s) URL.');
    }
    fields.details_url = detailsUrl;
  }
  const externalId = normalizeOptionalToolString(input.externalId);
  if (externalId !== undefined) {
    fields.external_id = externalId;
  }

  return fields;
}

/** GitHub only lets GitHub Apps write check runs; a personal token gets a 403 that is easy to misread. */
async function withCheckRunPermissionHint<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (getErrorStatus(error) === 403) {
      throw new Error(`GitHub refused to write the check run (${getErrorMessage(error)}). Check runs can only be written when the plugin authenticates as a GitHub App with the checks: write permission.`);
    }
    throw error;
  }
}

function formatCheckRunResult(data: {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion?: string | null;
  html_url?: string | null;
  details_url?: string | null;
}): Record<string, unknown> {
  return {
    id: data.id,
    name: data.name,
    headSha: data.head_sha,
    status: data.status,
    conclusion: data.conclusion ?? undefined,
    url: data.html_url ?? undefined,
    detailsUrl: data.details_url ?? undefined
  };
}

const REVIEWER_CANDIDATE_ASSOCIATIONS = new Set(['owner', 'member', 'collaborator']);

interface GitHubIssueParticipant {
  login: string;
  role: 'author' | 'commenter';
  association?: string;
  isBot: boolean;
  url?: string;
}

function buildGitHubIssueParticipants(
  issue: GitHubIssueRecord,
  comments: GitHubIssueCommentRecord[]
): { participants: GitHubIssueParticipant[]; reviewerCandidates: string[] } {
  const participants: GitHubIssueParticipant[] = [];
  const seen = new Set<string>();
  if (issue.authorLogin) {
    participants.push({
      login: issue.authorLogin,
      role: 'author',
      ...(issue.authorAssociation ? { association: issue.authorAssociation } : {}),
      isBot: issue.authorIsBot === true,
      ...(issue.authorUrl ? { url: issue.authorUrl } : {})
    });
    seen.add(issue.authorLogin.toLowerCase());
  }
  for (const comment of comments) {
    const login = comment.authorLogin;
    if (!login || seen.has(login.toLowerCase())) {
      continue;
    }
    seen.add(login.toLowerCase());
    participants.push({
      login,
      role: 'commenter',
      ...(comment.authorAssociation ? { association: comment.authorAssociation } : {}),
      isBot: comment.authorIsBot === true,
      ...(comment.authorUrl ? { url: comment.authorUrl } : {})
    });
  }
  const reviewerCandidates = participants
    .filter((participant) =>
      !participant.isBot
      && participant.association !== undefined
      && REVIEWER_CANDIDATE_ASSOCIATIONS.has(participant.association))
    .map((participant) => participant.login);
  return { participants, reviewerCandidates };
}

async function listAllGitHubIssueComments(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  issueNumber: number
): Promise<GitHubIssueCommentRecord[]> {
  const comments: GitHubIssueCommentRecord[] = [];

  for await (const response of octokit.paginate.iterator(octokit.rest.issues.listComments, {
    owner: repository.owner,
    repo: repository.repo,
    issue_number: issueNumber,
    per_page: 100,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  })) {
    for (const comment of response.data) {
      comments.push({
        id: comment.id,
        body: typeof comment.body === 'string' ? stripNullBytes(comment.body) : '',
        url: comment.html_url ?? undefined,
        authorLogin: normalizeGitHubUserLogin(comment.user?.login),
        ...(normalizeGitHubLowercaseString(comment.author_association)
          ? { authorAssociation: normalizeGitHubLowercaseString(comment.author_association) }
          : {}),
        ...((comment.user as { type?: string | null } | null | undefined)?.type === 'Bot' ? { authorIsBot: true } : {}),
        authorUrl: comment.user?.html_url ?? undefined,
        authorAvatarUrl: comment.user?.avatar_url ?? undefined,
        createdAt: comment.created_at ?? undefined,
        updatedAt: comment.updated_at ?? undefined
      });
    }
  }

  return comments;
}

function buildRepositoryPullRequestCacheScopeKey(
  repository: ParsedRepositoryReference
): string {
  return `${repository.owner.toLowerCase()}/${repository.repo.toLowerCase()}`;
}

function buildRepositoryPullRequestCollectionCacheKey(
  repository: ParsedRepositoryReference,
  suffix: string
): string {
  return `${buildRepositoryPullRequestCacheScopeKey(repository)}:${suffix}`;
}

function buildRepositoryPullRequestRecordCacheKey(
  repository: ParsedRepositoryReference,
  pullRequestNumber: number,
  suffix: string
): string {
  return `${buildRepositoryPullRequestCollectionCacheKey(repository, 'pull-request')}:${Math.max(1, Math.floor(pullRequestNumber))}:${suffix}`;
}

function cacheGitHubPullRequestReviewThreadSummary(
  repository: ParsedRepositoryReference,
  pullRequestNumber: number,
  summary: GitHubProjectPullRequestReviewThreadSummary
): GitHubProjectPullRequestReviewThreadSummary {
  return setCacheValue(
    activeGitHubPullRequestReviewThreadSummaryCache,
    buildRepositoryPullRequestRecordCacheKey(repository, pullRequestNumber, 'review-threads'),
    summary,
    PROJECT_PULL_REQUEST_GITHUB_INSIGHT_CACHE_TTL_MS
  );
}

function cacheGitHubPullRequestStatusSnapshot(
  repository: ParsedRepositoryReference,
  snapshot: GitHubPullRequestStatusSnapshot
): GitHubPullRequestStatusSnapshot {
  return setCacheValue(
    activeGitHubPullRequestStatusSnapshotCache,
    buildRepositoryPullRequestRecordCacheKey(repository, snapshot.number, 'status'),
    snapshot,
    PROJECT_PULL_REQUEST_GITHUB_INSIGHT_CACHE_TTL_MS
  );
}

async function getOrLoadCachedGitHubPullRequestReviewThreadSummary(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number,
  inlineSummary?: GitHubProjectPullRequestReviewThreadSummary | null
): Promise<GitHubProjectPullRequestReviewThreadSummary> {
  const cacheKey = buildRepositoryPullRequestRecordCacheKey(repository, pullRequestNumber, 'review-threads');
  const cachedSummary = getFreshCacheValue(activeGitHubPullRequestReviewThreadSummaryCache, cacheKey);
  if (cachedSummary) {
    return cachedSummary;
  }

  if (inlineSummary) {
    return cacheGitHubPullRequestReviewThreadSummary(repository, pullRequestNumber, inlineSummary);
  }

  const inFlightSummary = activeGitHubPullRequestReviewThreadSummaryPromiseCache.get(cacheKey);
  if (inFlightSummary) {
    return inFlightSummary;
  }

  const loadSummaryPromise = (async () =>
    cacheGitHubPullRequestReviewThreadSummary(
      repository,
      pullRequestNumber,
      summarizeDetailedPullRequestReviewThreads(
        await listDetailedPullRequestReviewThreads(octokit, repository, pullRequestNumber)
      )
    ))();
  activeGitHubPullRequestReviewThreadSummaryPromiseCache.set(cacheKey, loadSummaryPromise);

  try {
    return await loadSummaryPromise;
  } finally {
    if (activeGitHubPullRequestReviewThreadSummaryPromiseCache.get(cacheKey) === loadSummaryPromise) {
      activeGitHubPullRequestReviewThreadSummaryPromiseCache.delete(cacheKey);
    }
  }
}

async function listAllPullRequestFiles(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number
): Promise<Array<{
  filename: string;
  status?: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  blobUrl?: string;
}>> {
  const files: Array<{
    filename: string;
    status?: string;
    additions: number;
    deletions: number;
    changes: number;
    patch?: string;
    blobUrl?: string;
  }> = [];

  for await (const response of octokit.paginate.iterator(octokit.rest.pulls.listFiles, {
    owner: repository.owner,
    repo: repository.repo,
    pull_number: pullRequestNumber,
    per_page: 100,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  })) {
    for (const file of response.data) {
      files.push({
        filename: file.filename,
        status: file.status ?? undefined,
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        patch: file.patch ?? undefined,
        blobUrl: file.blob_url ?? undefined
      });
    }
  }

  return files;
}

function normalizeGitHubReviewThreadComment(
  value: {
    id?: string | null;
    databaseId?: number | null;
    body?: string | null;
    url?: string | null;
    createdAt?: string | null;
    author?: {
      login?: string | null;
    } | null;
    replyTo?: {
      id?: string | null;
    } | null;
  } | null | undefined
): GitHubReviewThreadCommentRecord | null {
  if (!value?.id) {
    return null;
  }

  return {
    id: value.id,
    ...(typeof value.databaseId === 'number' ? { databaseId: value.databaseId } : {}),
    body: value.body ?? '',
    ...(value.url ? { url: value.url } : {}),
    ...(value.createdAt ? { createdAt: value.createdAt } : {}),
    ...(value.author?.login ? { authorLogin: value.author.login } : {}),
    ...(value.replyTo?.id ? { replyToId: value.replyTo.id } : {})
  };
}

function normalizeGitHubReviewThread(
  value: {
    id?: string | null;
    isResolved?: boolean | null;
    isOutdated?: boolean | null;
    path?: string | null;
    line?: number | null;
    originalLine?: number | null;
    startLine?: number | null;
    originalStartLine?: number | null;
    comments?: {
      totalCount?: number | null;
      nodes?: Array<{
        id?: string | null;
        databaseId?: number | null;
        body?: string | null;
        url?: string | null;
        createdAt?: string | null;
        author?: {
          login?: string | null;
        } | null;
        replyTo?: {
          id?: string | null;
        } | null;
      } | null> | null;
    } | null;
  } | null | undefined
): GitHubReviewThreadRecord | null {
  if (!value?.id) {
    return null;
  }

  const comments = (value.comments?.nodes ?? [])
    .map((comment) => normalizeGitHubReviewThreadComment(comment))
    .filter((comment): comment is GitHubReviewThreadCommentRecord => comment !== null);

  return {
    id: value.id,
    isResolved: value.isResolved === true,
    isOutdated: value.isOutdated === true,
    ...(value.path ? { path: value.path } : {}),
    ...(typeof value.line === 'number' ? { line: value.line } : {}),
    ...(typeof value.originalLine === 'number' ? { originalLine: value.originalLine } : {}),
    ...(typeof value.startLine === 'number' ? { startLine: value.startLine } : {}),
    ...(typeof value.originalStartLine === 'number' ? { originalStartLine: value.originalStartLine } : {}),
    comments,
    ...(typeof value.comments?.totalCount === 'number' ? { totalCommentCount: value.comments.totalCount } : {})
  };
}

async function listDetailedPullRequestReviewThreads(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number
): Promise<GitHubReviewThreadRecord[]> {
  const threads: GitHubReviewThreadRecord[] = [];
  let after: string | undefined;

  do {
    const response = await octokit.graphql<GitHubPullRequestReviewThreadsDetailedQueryResult>(
      GITHUB_PULL_REQUEST_REVIEW_THREADS_DETAILED_QUERY,
      {
        owner: repository.owner,
        repo: repository.repo,
        pullRequestNumber,
        after
      }
    );

    const connection = response.repository?.pullRequest?.reviewThreads;
    for (const node of connection?.nodes ?? []) {
      const thread = normalizeGitHubReviewThread(node);
      if (thread) {
        threads.push(thread);
      }
    }

    after = getPageCursor(connection?.pageInfo);
  } while (after);

  return threads;
}

async function updatePullRequestDraftState(
  octokit: Octokit,
  pullRequestNodeId: string,
  isDraft: boolean
): Promise<void> {
  if (isDraft) {
    await octokit.graphql<GitHubConvertPullRequestToDraftMutationResult>(
      GITHUB_CONVERT_PULL_REQUEST_TO_DRAFT_MUTATION,
      {
        pullRequestId: pullRequestNodeId
      }
    );
    return;
  }

  await octokit.graphql<GitHubMarkPullRequestReadyForReviewMutationResult>(
    GITHUB_MARK_PULL_REQUEST_READY_FOR_REVIEW_MUTATION,
    {
      pullRequestId: pullRequestNodeId
    }
  );
}

function mergeNamedValues(
  currentValues: string[],
  params: {
    setValues: string[];
    addValues: string[];
    removeValues: string[];
  }
): string[] {
  if (params.setValues.length > 0) {
    return params.setValues;
  }

  const values = new Map(currentValues.map((value) => [value.toLowerCase(), value] as const));
  for (const value of params.addValues) {
    values.set(value.toLowerCase(), value);
  }

  for (const value of params.removeValues) {
    values.delete(value.toLowerCase());
  }

  return [...values.values()];
}

function sameNamedValues(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const normalizedLeft = left.map((value) => value.toLowerCase()).sort();
  const normalizedRight = right.map((value) => value.toLowerCase()).sort();
  return normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

async function validateGithubToken(ctx: PluginSetupContext, token: string): Promise<TokenValidationResult> {
  const octokit = createGitHubOctokit(ctx, token.trim(), {
    logFailures: false,
    operation: 'settings.validateToken'
  });

  try {
    const response = await octokit.rest.users.getAuthenticated();
    return {
      login: response.data.login
    };
  } catch (error) {
    const rateLimitPause = getGitHubRateLimitPauseDetails(error);
    if (rateLimitPause) {
      throw new Error(`GitHub rate limit reached. Wait until ${formatUtcTimestamp(rateLimitPause.resetAt)} before validating again.`);
    }

    const status = getErrorStatus(error);

    if (status === 401 || status === 403) {
      throw new Error('GitHub rejected this token. Check that it is valid and has API access.');
    }

    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to reach GitHub with this token. ${message}`);
  }
}

async function executeTrackedGitHubMutation(
  _ctx: PluginSetupContext,
  _action: string,
  _params: unknown,
  _runCtx: ToolRunContext,
  fn: () => Promise<ToolResult>
): Promise<ToolResult> {
  return executeGitHubTool(fn);
}

/**
 * Lists the company's memory records. The host may ignore scope filters, so callers still check
 * the company id stored in each record through readAgentMemoryEntry.
 */
async function listAgentMemoryRecords(ctx: PluginSetupContext, companyId: string): Promise<PluginEntityRecord[]> {
  const records: PluginEntityRecord[] = [];
  const pageSize = 500;
  for (let offset = 0; offset < AGENT_MEMORY_MAX_ENTRIES_PER_COMPANY * 4; offset += pageSize) {
    const page = await ctx.entities.list({
      entityType: AGENT_MEMORY_ENTITY_TYPE,
      scopeKind: 'company',
      scopeId: companyId,
      limit: pageSize,
      offset
    });
    records.push(...page.filter((record) => record.entityType === AGENT_MEMORY_ENTITY_TYPE));
    if (page.length < pageSize) {
      break;
    }
  }
  return records;
}

function registerGitHubAgentTools(ctx: PluginSetupContext): void {
  async function createAgentToolOctokit(
    runCtx: ToolRunContext,
    toolName: string,
    repository?: ParsedRepositoryReference
  ): Promise<Octokit> {
    return createGitHubToolOctokit(ctx, runCtx.companyId, {
      toolName,
      ...(repository ? { repositoryUrl: repository.url } : {})
    });
  }

  ctx.tools.register(
    'search_repository_items',
    getGitHubAgentToolDeclaration('search_repository_items'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      // `organization` searches every public repository of one organization at once (the Steward's
      // weekly lists), instead of one repository at a time.
      const organization = normalizeOptionalToolString(input.organization);
      if (organization && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(organization)) {
        throw new Error('organization must be a GitHub organization login, such as micronaut-projects.');
      }
      if (organization && normalizeOptionalToolString(input.repository)) {
        throw new Error('Pass repository or organization, not both.');
      }
      const repository = organization ? undefined : await resolveGitHubToolRepository(ctx, runCtx, input);
      const scopeLabel = repository ? formatRepositoryLabel(repository) : `the public repositories of ${organization}`;
      const octokit = await createAgentToolOctokit(runCtx, 'search_repository_items', repository);
      const rawQuery = normalizeOptionalToolString(input.query);
      if (!rawQuery) {
        throw new Error('query is required.');
      }
      const query = sanitizeRepositoryScopedSearchQuery(rawQuery);
      if (!query) {
        throw new Error('query must include free-text search terms after removing repository or org qualifiers.');
      }

      const type = input.type === 'issue' || input.type === 'pull_request' || input.type === 'all'
        ? input.type
        : 'all';
      const state = input.state === 'open' || input.state === 'closed' || input.state === 'all'
        ? input.state
        : 'all';
      const labels = normalizeToolStringArray(input.labels);
      const limit = normalizeToolPositiveInteger(input.limit) ?? 10;
      const searchTerms = [
        repository ? `repo:${formatRepositoryLabel(repository)}` : `org:${organization} is:public`,
        query.trim(),
        type === 'issue' ? 'is:issue' : type === 'pull_request' ? 'is:pr' : '',
        state === 'open' ? 'is:open' : state === 'closed' ? 'is:closed' : '',
        normalizeOptionalToolString(input.author) ? `author:${normalizeOptionalToolString(input.author)}` : '',
        normalizeOptionalToolString(input.assignee) ? `assignee:${normalizeOptionalToolString(input.assignee)}` : '',
        ...labels.map((label) => `label:"${label.replace(/"/g, '\\"')}"`)
      ].filter(Boolean);
      const response = await octokit.rest.search.issuesAndPullRequests({
        q: searchTerms.join(' '),
        per_page: Math.min(limit, 50),
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });
      const items = response.data.items.map((item) => ({
        repository: item.repository_url.replace(/^.*\/repos\//, ''),
        number: item.number,
        title: item.title,
        kind: item.pull_request ? 'pull_request' as const : 'issue' as const,
        state: item.state,
        url: item.html_url,
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        authorLogin: item.user?.login ?? undefined,
        labels: (item.labels ?? []).map((label) => {
          if (typeof label === 'string') {
            return {
              name: label
            };
          }

          return {
            name: label.name ?? '',
            color: label.color ?? undefined
          };
        }).filter((label) => label.name)
      }));

      return buildToolSuccessResult(
        `Found ${items.length} matching GitHub ${items.length === 1 ? 'item' : 'items'} in ${scopeLabel}.`,
        {
          ...(repository ? { repository: repository.url } : { organization }),
          query,
          type,
          state,
          items
        }
      );
    })
  );

  ctx.tools.register(
    'get_issue',
    getGitHubAgentToolDeclaration('get_issue'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubIssueToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'get_issue', target.repository);
      const response = await octokit.rest.issues.get({
        owner: target.repository.owner,
        repo: target.repository.repo,
        issue_number: target.issueNumber,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });
      const issue = normalizeGitHubIssueRecord(response.data as GitHubApiIssueRecord);
      const linkedPullRequests = await listLinkedPullRequestsForIssue(octokit, target.repository, target.issueNumber);
      let issueComments: GitHubIssueCommentRecord[] = [];
      let participantsWarning: string | undefined;
      try {
        issueComments = await listAllGitHubIssueComments(octokit, target.repository, target.issueNumber);
      } catch (error) {
        participantsWarning = `Issue comments could not be listed, so participants only include the author: ${getErrorMessage(error)}`;
      }
      const { participants, reviewerCandidates } = buildGitHubIssueParticipants(issue, issueComments);
      const assignees = (response.data.assignees ?? [])
        .map((assignee) => assignee?.login ?? '')
        .filter(Boolean);
      const milestone = response.data.milestone
        ? {
            number: response.data.milestone.number,
            title: response.data.milestone.title,
            state: response.data.milestone.state,
            description: response.data.milestone.description ?? undefined,
            dueOn: response.data.milestone.due_on ?? undefined,
            url: response.data.milestone.html_url ?? undefined
          }
        : null;

      return buildToolSuccessResult(
        `Loaded GitHub issue #${issue.number} from ${formatRepositoryLabel(target.repository)}.`,
        {
          repository: target.repository.url,
          issue: {
            number: issue.number,
            title: issue.title,
            body: issue.body,
            url: issue.htmlUrl,
            state: issue.state,
            stateReason: issue.stateReason,
            author: issue.authorLogin
              ? {
                  login: issue.authorLogin,
                  ...(issue.authorUrl ? { url: issue.authorUrl } : {}),
                  ...(issue.authorAssociation ? { association: issue.authorAssociation } : {}),
                  isBot: issue.authorIsBot === true
                }
              : null,
            participants,
            reviewerCandidates,
            ...(participantsWarning ? { participantsWarning } : {}),
            labels: issue.labels,
            assignees,
            milestone,
            commentsCount: issue.commentsCount,
            linkedPullRequests
          }
        }
      );
    })
  );

  ctx.tools.register(
    'list_issue_comments',
    getGitHubAgentToolDeclaration('list_issue_comments'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubIssueToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'list_issue_comments', target.repository);
      const comments = await listAllGitHubIssueComments(octokit, target.repository, target.issueNumber);

      return buildToolSuccessResult(
        `Loaded ${comments.length} GitHub ${comments.length === 1 ? 'comment' : 'comments'} from issue #${target.issueNumber}.`,
        {
          repository: target.repository.url,
          issueNumber: target.issueNumber,
          comments
        }
      );
    })
  );

  ctx.tools.register(
    'update_issue',
    getGitHubAgentToolDeclaration('update_issue'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'update_issue', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const state = input.state === 'open' || input.state === 'closed' ? input.state : undefined;
      const stateReason = input.stateReason === 'completed'
        || input.stateReason === 'not_planned'
        || input.stateReason === 'duplicate'
        || input.stateReason === 'reopened'
        ? input.stateReason as GitHubIssueMutationStateReason
        : undefined;
      const stateReasonRequested = Object.prototype.hasOwnProperty.call(input, 'stateReason');
      const duplicateIssueNumberRequested = Object.prototype.hasOwnProperty.call(input, 'duplicateIssueNumber');
      const duplicateIssueNumber = duplicateIssueNumberRequested
        ? normalizeToolPositiveInteger(input.duplicateIssueNumber)
        : undefined;
      if (stateReasonRequested && !stateReason) {
        throw new Error('stateReason must be completed, not_planned, duplicate, or reopened.');
      }
      if (stateReason && !state) {
        throw new Error('stateReason requires state.');
      }
      if (stateReason === 'reopened' && state !== 'open') {
        throw new Error('stateReason reopened requires state=open.');
      }
      if (stateReason && stateReason !== 'reopened' && state !== 'closed') {
        throw new Error(`stateReason ${stateReason} requires state=closed.`);
      }
      if (stateReason === 'duplicate' && duplicateIssueNumber === undefined) {
        throw new Error('stateReason duplicate requires duplicateIssueNumber.');
      }
      if (duplicateIssueNumberRequested && stateReason !== 'duplicate') {
        throw new Error('duplicateIssueNumber requires stateReason=duplicate.');
      }
      const target = await resolveGitHubIssueToolTarget(ctx, runCtx, input);
      if (duplicateIssueNumber === target.issueNumber) {
        throw new Error('An issue cannot be marked as a duplicate of itself.');
      }
      const octokit = await createAgentToolOctokit(runCtx, 'update_issue', target.repository);
      const currentResponse = await octokit.rest.issues.get({
        owner: target.repository.owner,
        repo: target.repository.repo,
        issue_number: target.issueNumber,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });
      const currentIssue = currentResponse.data;
      const currentLabels = normalizeGitHubIssueLabels((currentIssue as GitHubApiIssueRecord).labels).map((label) => label.name);
      const currentAssignees = (currentIssue.assignees ?? [])
        .map((assignee) => assignee?.login ?? '')
        .filter(Boolean);
      const nextLabels = mergeNamedValues(currentLabels, {
        setValues: normalizeToolStringArray(input.setLabels),
        addValues: normalizeToolStringArray(input.addLabels),
        removeValues: normalizeToolStringArray(input.removeLabels)
      });
      const nextAssignees = mergeNamedValues(currentAssignees, {
        setValues: normalizeToolStringArray(input.setAssignees),
        addValues: normalizeToolStringArray(input.addAssignees),
        removeValues: normalizeToolStringArray(input.removeAssignees)
      });
      const title = Object.prototype.hasOwnProperty.call(input, 'title') && typeof input.title === 'string'
        ? input.title
        : undefined;
      const body = Object.prototype.hasOwnProperty.call(input, 'body') && typeof input.body === 'string'
        ? prepareOptionalAgentBody(input.body)
        : undefined;
      const milestoneNumber = Object.prototype.hasOwnProperty.call(input, 'milestoneNumber')
        ? input.milestoneNumber === null
          ? null
          : normalizeToolPositiveInteger(input.milestoneNumber)
        : undefined;

      const milestoneRequested = Object.prototype.hasOwnProperty.call(input, 'milestoneNumber');
      const currentMilestoneNumber = currentIssue.milestone?.number ?? null;
      const currentStateReason = normalizeGitHubIssueStateReason((currentIssue as GitHubApiIssueRecord).state_reason);
      if (
        stateReason
        && state === currentIssue.state
        && state === 'closed'
        && stateReason !== currentStateReason
      ) {
        throw new Error(
          `GitHub only applies stateReason when state changes; reopen issue #${target.issueNumber} before closing it as ${stateReason}.`
        );
      }
      if (
        stateReason === 'duplicate'
        && state === currentIssue.state
        && currentStateReason === 'duplicate'
      ) {
        throw new Error(
          `GitHub does not expose the current canonical duplicate target; reopen issue #${target.issueNumber} before marking it as a duplicate again.`
        );
      }
      const effectiveStateReason = state === currentIssue.state ? currentStateReason : stateReason;
      const hasChanges =
        (title !== undefined && title !== currentIssue.title) ||
        (body !== undefined && body !== (currentIssue.body ?? '')) ||
        (state !== undefined && state !== currentIssue.state) ||
        (milestoneRequested && milestoneNumber !== currentMilestoneNumber) ||
        !sameNamedValues(nextLabels, currentLabels) ||
        !sameNamedValues(nextAssignees, currentAssignees);

      const duplicateIssueId = hasChanges && stateReason === 'duplicate' && duplicateIssueNumber !== undefined
        ? (await octokit.rest.issues.get({
            owner: target.repository.owner,
            repo: target.repository.repo,
            issue_number: duplicateIssueNumber,
            headers: {
              'X-GitHub-Api-Version': GITHUB_API_VERSION
            }
          })).data.id
        : undefined;
      const updatedResponse = hasChanges
        ? await octokit.rest.issues.update({
            owner: target.repository.owner,
            repo: target.repository.repo,
            issue_number: target.issueNumber,
            ...(title !== undefined ? { title } : {}),
            ...(body !== undefined ? { body } : {}),
            ...(state ? { state } : {}),
            ...(stateReason ? { state_reason: stateReason } : {}),
            ...(duplicateIssueId !== undefined ? { duplicate_issue_id: duplicateIssueId } : {}),
            ...(milestoneRequested ? { milestone: milestoneNumber } : {}),
            labels: nextLabels,
            assignees: nextAssignees,
            headers: {
              'X-GitHub-Api-Version': GITHUB_API_VERSION
            }
          })
        : currentResponse;
      const updatedIssue = normalizeGitHubIssueRecord(updatedResponse.data as GitHubApiIssueRecord);

      return buildToolSuccessResult(
        hasChanges
          ? `Updated GitHub issue #${updatedIssue.number} in ${formatRepositoryLabel(target.repository)}.`
          : `No GitHub issue changes were requested for #${updatedIssue.number}.`,
        {
          repository: target.repository.url,
          issue: {
            number: updatedIssue.number,
            title: updatedIssue.title,
            body: updatedIssue.body,
            url: updatedIssue.htmlUrl,
            state: updatedIssue.state,
            stateReason: updatedIssue.stateReason ?? effectiveStateReason,
            labels: normalizeGitHubIssueLabels((updatedResponse.data as GitHubApiIssueRecord).labels),
            assignees: (updatedResponse.data.assignees ?? []).map((assignee) => assignee?.login ?? '').filter(Boolean),
            milestone: updatedResponse.data.milestone
              ? {
                  number: updatedResponse.data.milestone.number,
                  title: updatedResponse.data.milestone.title,
                  state: updatedResponse.data.milestone.state,
                  url: updatedResponse.data.milestone.html_url ?? undefined
                }
              : null
          }
        }
      );
    })
  );

  ctx.tools.register(
    'assign_to_current_user',
    getGitHubAgentToolDeclaration('assign_to_current_user'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'assign_to_current_user', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubIssueToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'assign_to_current_user', target.repository);
      const [currentResponse, authenticatedUserResponse] = await Promise.all([
        octokit.rest.issues.get({
          owner: target.repository.owner,
          repo: target.repository.repo,
          issue_number: target.issueNumber,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        }),
        octokit.rest.users.getAuthenticated({
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        }).catch((error: unknown) => {
          if (getErrorStatus(error) === 403) {
            throw new Error('This company authenticates to GitHub as a GitHub App, and GitHub does not let an App assign issues to itself. Assign a person instead.');
          }

          throw error;
        })
      ]);
      const assignedLogin = normalizeOptionalToolString(authenticatedUserResponse.data.login);
      if (!assignedLogin) {
        throw new Error('GitHub did not return the login for the saved token.');
      }

      const currentAssignees = (currentResponse.data.assignees ?? [])
        .map((assignee) => assignee?.login ?? '')
        .filter(Boolean);
      const nextAssignees = mergeNamedValues(currentAssignees, {
        setValues: [],
        addValues: [assignedLogin],
        removeValues: []
      });
      const alreadyAssigned = nextAssignees.length === currentAssignees.length
        && nextAssignees.every((assignee, index) => assignee.toLowerCase() === currentAssignees[index]?.toLowerCase());
      const updatedResponse = alreadyAssigned
        ? currentResponse
        : await octokit.rest.issues.update({
            owner: target.repository.owner,
            repo: target.repository.repo,
            issue_number: target.issueNumber,
            assignees: nextAssignees,
            headers: {
              'X-GitHub-Api-Version': GITHUB_API_VERSION
            }
          });
      const updatedIssue = normalizeGitHubIssueRecord(updatedResponse.data as GitHubApiIssueRecord);

      return buildToolSuccessResult(
        alreadyAssigned
          ? `GitHub issue #${updatedIssue.number} in ${formatRepositoryLabel(target.repository)} was already assigned to ${assignedLogin}.`
          : `Assigned GitHub issue #${updatedIssue.number} in ${formatRepositoryLabel(target.repository)} to ${assignedLogin}.`,
        {
          repository: target.repository.url,
          assignedLogin,
          issue: {
            number: updatedIssue.number,
            title: updatedIssue.title,
            url: updatedIssue.htmlUrl,
            state: updatedIssue.state,
            labels: normalizeGitHubIssueLabels((updatedResponse.data as GitHubApiIssueRecord).labels),
            assignees: (updatedResponse.data.assignees ?? []).map((assignee) => assignee?.login ?? '').filter(Boolean)
          }
        }
      );
    })
  );

  ctx.tools.register(
    'add_issue_comment',
    getGitHubAgentToolDeclaration('add_issue_comment'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'add_issue_comment', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubIssueToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'add_issue_comment', target.repository);
      const body = prepareAgentBody(String(input.body ?? ''));
      const response = await octokit.rest.issues.createComment({
        owner: target.repository.owner,
        repo: target.repository.repo,
        issue_number: target.issueNumber,
        body,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });

      return buildToolSuccessResult(
        `Posted a GitHub comment on issue #${target.issueNumber}.`,
        {
          repository: target.repository.url,
          issueNumber: target.issueNumber,
          comment: {
            id: response.data.id,
            url: response.data.html_url ?? undefined,
            body: response.data.body ?? '',
            authorLogin: response.data.user?.login ?? undefined,
            createdAt: response.data.created_at ?? undefined
          }
        }
      );
    })
  );

  ctx.tools.register(
    'get_pull_request',
    getGitHubAgentToolDeclaration('get_pull_request'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'get_pull_request', target.repository);
      const response = await octokit.rest.pulls.get({
        owner: target.repository.owner,
        repo: target.repository.repo,
        pull_number: target.pullRequestNumber,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });
      const snapshot = await getGitHubPullRequestStatusSnapshot(
        octokit,
        target.repository,
        target.pullRequestNumber,
        new Map()
      );
      const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, {
        owner: target.repository.owner,
        repo: target.repository.repo,
        pull_number: target.pullRequestNumber,
        per_page: 100,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });
      const headRepository = response.data.head.repo?.full_name ?? undefined;
      const appSlug = getConfiguredGitHubApp(await getResolvedConfig(ctx, runCtx.companyId), runCtx.companyId)?.slug;
      const ownLogin = appSlug ? `${appSlug}[bot]`.toLowerCase() : undefined;
      // The App's own reviews let an agent with no local state see what it already reviewed.
      const ownReviews = ownLogin
        ? reviews
          .filter((review) => review.user?.login?.toLowerCase() === ownLogin)
          .map((review) => ({
            state: review.state,
            commitId: review.commit_id ?? undefined,
            submittedAt: review.submitted_at ?? undefined,
            bodyStart: (review.body ?? '').slice(0, 200)
          }))
        : [];

      return buildToolSuccessResult(
        `Loaded pull request #${response.data.number} from ${formatRepositoryLabel(target.repository)}.`,
        {
          repository: target.repository.url,
          pullRequest: {
            number: response.data.number,
            title: response.data.title,
            body: response.data.body ?? '',
            url: response.data.html_url,
            state: response.data.state,
            isDraft: response.data.draft,
            merged: response.data.merged,
            mergeable: response.data.mergeable,
            mergeableState: response.data.mergeable_state,
            headRefName: response.data.head.ref,
            headSha: response.data.head.sha,
            headRepository,
            fromFork: headRepository?.toLowerCase() !== response.data.base.repo?.full_name?.toLowerCase(),
            baseRefName: response.data.base.ref,
            authorLogin: response.data.user?.login ?? undefined,
            labels: (response.data.labels ?? []).map((label) => label.name).filter(Boolean),
            approvedBy: listPeopleWhoApprove(reviews),
            ownReviews,
            requestedReviewers: (response.data.requested_reviewers ?? []).map((reviewer) => reviewer?.login ?? '').filter(Boolean),
            requestedTeams: (response.data.requested_teams ?? []).map((team) => team?.slug ?? '').filter(Boolean),
            ciState: snapshot.ciState,
            hasUnresolvedReviewThreads: snapshot.hasUnresolvedReviewThreads
          }
        }
      );
    })
  );

  ctx.tools.register(
    'update_pull_request',
    getGitHubAgentToolDeclaration('update_pull_request'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'update_pull_request', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'update_pull_request', target.repository);
      let currentResponse = await octokit.rest.pulls.get({
        owner: target.repository.owner,
        repo: target.repository.repo,
        pull_number: target.pullRequestNumber,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });
      const title = Object.prototype.hasOwnProperty.call(input, 'title') && typeof input.title === 'string'
        ? input.title
        : undefined;
      const body = Object.prototype.hasOwnProperty.call(input, 'body') && typeof input.body === 'string'
        ? prepareOptionalAgentBody(input.body)
        : undefined;
      const base = normalizeOptionalToolString(input.base);
      const state = input.state === 'open' || input.state === 'closed' ? input.state : undefined;
      const isDraft = typeof input.isDraft === 'boolean' ? input.isDraft : undefined;

      let changed = false;
      const update: { title?: string; body?: string; base?: string; state?: 'open' | 'closed' } = {
        ...(title !== undefined && title !== currentResponse.data.title ? { title } : {}),
        ...(body !== undefined && body !== (currentResponse.data.body ?? '') ? { body } : {}),
        ...(base !== undefined && base !== currentResponse.data.base.ref ? { base } : {}),
        ...(state !== undefined && state !== currentResponse.data.state ? { state } : {})
      };
      if (Object.keys(update).length > 0) {
        currentResponse = await octokit.rest.pulls.update({
          owner: target.repository.owner,
          repo: target.repository.repo,
          pull_number: target.pullRequestNumber,
          ...update,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        });
        changed = true;
      }

      if (isDraft !== undefined && currentResponse.data.draft !== isDraft) {
        if (!currentResponse.data.node_id) {
          throw new Error('GitHub did not return a pull request node id, so draft state cannot be updated.');
        }

        await updatePullRequestDraftState(octokit, currentResponse.data.node_id, isDraft);
        changed = true;
        currentResponse = await octokit.rest.pulls.get({
          owner: target.repository.owner,
          repo: target.repository.repo,
          pull_number: target.pullRequestNumber,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        });
      }

      let labels: string[] | undefined;
      if (Array.isArray(input.labels)) {
        const requestedLabels = normalizeToolStringArray(input.labels);
        const currentLabels = (currentResponse.data.labels ?? [])
          .map((label) => (typeof label === 'string' ? label : label?.name ?? ''))
          .filter(Boolean);
        if ([...requestedLabels].sort().join('\n') !== [...currentLabels].sort().join('\n')) {
          const labelResponse = await octokit.rest.issues.setLabels({
            owner: target.repository.owner,
            repo: target.repository.repo,
            issue_number: target.pullRequestNumber,
            labels: requestedLabels,
            headers: {
              'X-GitHub-Api-Version': GITHUB_API_VERSION
            }
          });
          labels = (labelResponse.data ?? [])
            .map((label) => (typeof label === 'string' ? label : label?.name ?? ''))
            .filter(Boolean);
          changed = true;
        } else {
          labels = currentLabels;
        }
      }

      return buildToolSuccessResult(
        changed
          ? `Updated pull request #${currentResponse.data.number} in ${formatRepositoryLabel(target.repository)}.`
          : `No GitHub pull request changes were requested for #${currentResponse.data.number} in ${formatRepositoryLabel(target.repository)}.`,
        {
          repository: target.repository.url,
          pullRequest: {
            number: currentResponse.data.number,
            title: currentResponse.data.title,
            body: currentResponse.data.body ?? '',
            url: currentResponse.data.html_url,
            state: currentResponse.data.state,
            isDraft: currentResponse.data.draft,
            baseRefName: currentResponse.data.base.ref,
            ...(labels ? { labels } : {})
          }
        }
      );
    })
  );

  ctx.tools.register(
    'push_branch_files',
    getGitHubAgentToolDeclaration('push_branch_files'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'push_branch_files', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'push_branch_files', repository);
      const result = await pushAgentBranchFiles(octokit, {
        owner: repository.owner,
        repo: repository.repo,
        branch: typeof input.branch === 'string' ? input.branch : '',
        baseBranch: normalizeOptionalToolString(input.baseBranch),
        expectedHeadSha: normalizeOptionalToolString(input.expectedHeadSha),
        mergeBranch: normalizeOptionalToolString(input.mergeBranch),
        message: typeof input.message === 'string' ? input.message : '',
        files: input.files as never,
        branchPrefix: await resolveAgentBranchPrefix(runCtx.companyId)
      });
      return buildToolSuccessResult(
        `${result.created ? 'Created' : 'Updated'} ${result.branch} in ${formatRepositoryLabel(repository)} at ${result.commitSha} (${result.files} file${result.files === 1 ? '' : 's'}).`,
        { repository: repository.url, ...result }
      );
    })
  );

  ctx.tools.register(
    'delete_agent_branch',
    getGitHubAgentToolDeclaration('delete_agent_branch'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'delete_agent_branch', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
      // Branches from before the App prefix (agent/) can still be cleaned up.
      const branch = assertAgentBranch(typeof input.branch === 'string' ? input.branch : '', 'branch', [await resolveAgentBranchPrefix(runCtx.companyId), GITHUB_AGENT_BRANCH_PREFIX]);
      const octokit = await createAgentToolOctokit(runCtx, 'delete_agent_branch', repository);
      const headers = { 'X-GitHub-Api-Version': GITHUB_API_VERSION };
      const { data: openPullRequests } = await octokit.rest.pulls.list({
        owner: repository.owner,
        repo: repository.repo,
        state: 'open',
        head: `${repository.owner}:${branch}`,
        per_page: 1,
        headers
      });
      if (openPullRequests.length > 0) {
        throw new Error(`${branch} is the head of open pull request #${openPullRequests[0].number}; it is not deleted.`);
      }
      let deleted = true;
      try {
        await octokit.rest.git.deleteRef({ owner: repository.owner, repo: repository.repo, ref: `heads/${branch}`, headers });
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status !== 404 && status !== 422) {
          throw error;
        }
        deleted = false;
      }
      return buildToolSuccessResult(
        deleted
          ? `Deleted ${branch} in ${formatRepositoryLabel(repository)}.`
          : `${branch} does not exist in ${formatRepositoryLabel(repository)}; nothing to delete.`,
        { repository: repository.url, branch, deleted }
      );
    })
  );

  ctx.tools.register(
    'create_pull_request',
    getGitHubAgentToolDeclaration('create_pull_request'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'create_pull_request', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
      const head = assertAgentBranch(typeof input.head === 'string' ? input.head : '', 'head', [await resolveAgentBranchPrefix(runCtx.companyId)]);
      const base = normalizeOptionalToolString(input.base);
      const title = normalizeOptionalToolString(input.title);
      if (!base || !title) {
        throw new Error('base and title are required.');
      }
      const body = typeof input.body === 'string'
        ? prepareOptionalAgentBody(input.body)
        : undefined;
      if (!body) {
        throw new Error('body is required.');
      }
      const octokit = await createAgentToolOctokit(runCtx, 'create_pull_request', repository);
      const headers = { 'X-GitHub-Api-Version': GITHUB_API_VERSION };
      const response = await octokit.rest.pulls.create({
        owner: repository.owner,
        repo: repository.repo,
        head,
        base,
        title,
        body,
        draft: input.draft === true,
        headers
      });
      const requestedLabels = Array.isArray(input.labels) ? normalizeToolStringArray(input.labels) : [];
      let labels: string[] = [];
      if (requestedLabels.length > 0) {
        const labelResponse = await octokit.rest.issues.addLabels({
          owner: repository.owner,
          repo: repository.repo,
          issue_number: response.data.number,
          labels: requestedLabels,
          headers
        });
        labels = (labelResponse.data ?? []).map((label) => label?.name ?? '').filter(Boolean);
      }
      return buildToolSuccessResult(
        `Opened pull request #${response.data.number} in ${formatRepositoryLabel(repository)}: ${response.data.html_url}`,
        {
          repository: repository.url,
          pullRequest: {
            number: response.data.number,
            title: response.data.title,
            url: response.data.html_url,
            isDraft: response.data.draft ?? false,
            headRefName: response.data.head.ref,
            headSha: response.data.head.sha,
            baseRefName: response.data.base.ref,
            labels
          }
        }
      );
    })
  );

  /** `<app slug>/` for a company with a GitHub App, else `agent/`. */
  async function resolveAgentBranchPrefix(companyId: string): Promise<string> {
    const normalizedCompanyId = normalizeCompanyId(companyId);
    const config = await getResolvedConfig(ctx, normalizedCompanyId);
    return getAgentBranchPrefix(normalizedCompanyId ? config.githubAppsByCompanyId?.[normalizedCompanyId]?.slug : undefined);
  }

  async function resolveSandboxRunner(companyId: string): Promise<{ url: string; token: string }> {
    const normalizedCompanyId = normalizeCompanyId(companyId);
    const config = await getResolvedConfig(ctx, normalizedCompanyId);
    const url = normalizedCompanyId ? config.sandboxRunnerUrls?.[normalizedCompanyId] : undefined;
    const tokenRef = normalizedCompanyId ? normalizeSecretRef(config.sandboxRunnerTokenRefs?.[normalizedCompanyId]) : undefined;
    if (!normalizedCompanyId || !url || !tokenRef) {
      throw new Error('No build sandbox runner is configured for this company (sandboxRunnerUrls and sandboxRunnerTokenRefs).');
    }
    const token = (await resolvePluginSecret(ctx, tokenRef, {
      companyId: normalizedCompanyId,
      configPath: `sandboxRunnerTokenRefs.${normalizedCompanyId}`
    })).trim();
    if (!token) {
      throw new Error('The build sandbox runner token secret is empty.');
    }
    return { url, token };
  }

  function sandboxRunToolResult(prefix: string, run: SandboxRunResult, data: Record<string, unknown> = {}): ToolResult {
    const finished = !['queued', 'running'].includes(run.status);
    return buildToolSuccessResult(
      finished
        ? `${prefix}Sandbox run ${run.runId} ${run.status}${typeof run.exitCode === 'number' ? ` (exit ${run.exitCode})` : ''}.`
        : `${prefix}Sandbox run ${run.runId} is ${run.status}; call get_sandbox_run with this runId to keep waiting.`,
      { ...data, run }
    );
  }

  ctx.tools.register(
    'approve_pull_request_workflows',
    getGitHubAgentToolDeclaration('approve_pull_request_workflows'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'approve_pull_request_workflows', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'approve_pull_request_workflows', target.repository);
      const result = await approveForkPullRequestWorkflows(octokit, target.repository.owner, target.repository.repo, target.pullRequestNumber);
      const label = `pull request #${target.pullRequestNumber} in ${formatRepositoryLabel(target.repository)}`;
      const content = result.refused.length > 0
        ? `Approved nothing for ${label}: ${result.refused.join('; ')}. A maintainer has to approve its workflow runs.`
        : result.approvedRunIds.length > 0
          ? `Approved ${result.approvedRunIds.length} workflow run(s) for ${label} at ${result.headSha.slice(0, 7)}.`
          : `No workflow run of ${label} waits for approval at ${result.headSha.slice(0, 7)}.`;
      return buildToolSuccessResult(content, { repository: target.repository.url, ...result });
    })
  );

  ctx.tools.register(
    'sync_private_mirror',
    getGitHubAgentToolDeclaration('sync_private_mirror'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
      const waitSeconds = typeof input.waitSeconds === 'number' && Number.isFinite(input.waitSeconds)
        ? input.waitSeconds
        : PRIVATE_MIRROR_MAX_WAIT_SECONDS;
      // Refuse before starting anything when the repository is not listed.
      await assertPrivateMirrorAllowed(ctx, runCtx.companyId, repository);
      const state = await getPrivateMirrorSyncer().sync(
        formatRepositoryLabel(repository),
        async () => (await createGitHubRepositoryReadToken(ctx, runCtx.companyId, repository)).token,
        waitSeconds
      );
      const label = formatRepositoryLabel(repository);
      const content = state.status === 'ready'
        ? `The mirror of ${label} is up to date at ${state.mirrorPath}.`
        : state.status === 'syncing'
          ? `The mirror of ${label} is still syncing; call again to keep waiting.`
          : `Syncing the mirror of ${label} failed: ${state.error ?? 'unknown error'}.`;
      return state.status === 'failed'
        ? { error: content, data: state }
        : buildToolSuccessResult(content, state);
    })
  );

  ctx.tools.register(
    'run_in_sandbox',
    getGitHubAgentToolDeclaration('run_in_sandbox'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
      const { tasks, tests } = normalizeSandboxRunInput(input);
      const waitSeconds = normalizeSandboxWait(input.waitSeconds);
      const ref = normalizeOptionalToolString(input.ref);
      if (!ref) {
        throw new Error('ref is required.');
      }
      const runner = await resolveSandboxRunner(runCtx.companyId);
      let sha = ref.toLowerCase();
      if (!isFullCommitSha(sha)) {
        // Resolving through the App also proves the App can see the repository.
        const octokit = await createAgentToolOctokit(runCtx, 'run_in_sandbox', repository);
        const { data } = await octokit.rest.git.getRef({
          owner: repository.owner,
          repo: repository.repo,
          ref: `heads/${ref.replace(/^refs\/heads\//, '')}`,
          headers: { 'X-GitHub-Api-Version': GITHUB_API_VERSION }
        });
        sha = data.object.sha;
      }
      const run = await startSandboxRun((url, init) => fetch(url, init), runner, {
        repository: `${repository.owner}/${repository.repo}`.toLowerCase(),
        ref: sha,
        tasks,
        tests
      }, waitSeconds);
      return sandboxRunToolResult('', run, { repository: repository.url, ref: sha, tasks, tests });
    })
  );

  ctx.tools.register(
    'get_sandbox_run',
    getGitHubAgentToolDeclaration('get_sandbox_run'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const runId = normalizeOptionalToolString(input.runId);
      if (!runId) {
        throw new Error('runId is required.');
      }
      const runner = await resolveSandboxRunner(runCtx.companyId);
      const run = await getSandboxRun((url, init) => fetch(url, init), runner, runId, normalizeSandboxWait(input.waitSeconds));
      return sandboxRunToolResult('', run);
    })
  );

  ctx.tools.register(
    'retry_later',
    getGitHubAgentToolDeclaration('retry_later'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
      const issueNumber = normalizeToolPositiveInteger(input.issueNumber);
      const reason = normalizeOptionalToolString(input.reason)?.slice(0, 500);
      if (!issueNumber || !reason) {
        throw new Error('issueNumber and reason are required.');
      }
      const companyId = normalizeCompanyId(runCtx.companyId);
      const config = await getResolvedConfig(ctx, companyId);
      const routes = (companyId ? config.githubEventRoutesByCompanyId?.[companyId] ?? [] : [])
        .filter((route) => route.agentId === runCtx.agentId && route.event === 'issues' && route.backlogPerDay);
      if (!companyId || routes.length === 0) {
        throw new Error('None of your routes has a backlog, so this issue cannot be retried later; hand it to a maintainer.');
      }
      const itemKey = `${repository.owner}/${repository.repo}#${issueNumber}`.toLowerCase();
      const scope = { scopeKind: 'company' as const, scopeId: companyId, stateKey: GITHUB_BACKLOG_STATE_KEY };
      const saved = await ctx.state.get(scope);
      const state = readGitHubBacklogState(saved, isPlainRecord(saved) && typeof saved.day === 'string' ? saved.day : new Date().toISOString().slice(0, 10));
      let attempt: number | undefined;
      for (const route of routes) {
        const routeAttempt = retryGitHubBacklogItem(state, route.id, itemKey);
        if (routeAttempt !== undefined) {
          attempt = Math.max(attempt ?? 0, routeAttempt);
          await releaseGitHubWebhookWake(ctx, `${companyId}|backlog|${route.id}|${itemKey}`);
        }
      }
      await ctx.state.set(scope, state);
      ctx.logger.warn('An agent handed a GitHub issue back to its backlog after an infrastructure failure.', {
        companyId, agentId: runCtx.agentId, item: itemKey, attempt: attempt ?? null, reason
      });
      if (attempt === undefined) {
        return buildToolSuccessResult(
          `No retries left for ${itemKey} (${GITHUB_BACKLOG_MAX_RETRIES} used). Hand it to a maintainer now: say on the issue what kept failing.`,
          { item: itemKey, retried: false, maxRetries: GITHUB_BACKLOG_MAX_RETRIES }
        );
      }
      return buildToolSuccessResult(
        `${itemKey} goes back to your backlog (retry ${attempt} of ${GITHUB_BACKLOG_MAX_RETRIES}); a later hourly backlog run wakes you on it again. Write nothing on GitHub about the failure; finish this run.`,
        { item: itemKey, retried: true, attempt, maxRetries: GITHUB_BACKLOG_MAX_RETRIES }
      );
    })
  );

  ctx.tools.register(
    'requeue_for_agent',
    getGitHubAgentToolDeclaration('requeue_for_agent'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
      const number = normalizeToolPositiveInteger(input.number);
      const routeId = normalizeOptionalToolString(input.routeId);
      const reason = normalizeOptionalToolString(input.reason)?.replace(/\s+/g, ' ').slice(0, 300);
      if (!number || !routeId || !reason) {
        throw new Error('number, routeId and reason are required.');
      }
      const companyId = normalizeCompanyId(runCtx.companyId);
      if (!companyId) {
        throw new Error('A company is required.');
      }
      const config = await getResolvedConfig(ctx, companyId);
      const route = (config.githubEventRoutesByCompanyId?.[companyId] ?? []).find((entry) => entry.id === routeId);
      if (!route || (route.event !== 'issues' && route.event !== 'ci_completed')) {
        throw new Error(`No issues or ci_completed route has the id "${routeId}".`);
      }
      if (route.agentId === runCtx.agentId) {
        throw new Error('requeue_for_agent wakes another agent; use retry_later for your own work.');
      }
      const repositoryName = `${repository.owner}/${repository.repo}`.toLowerCase();
      const itemKey = `${repositoryName}#${number}`;
      const scope = { scopeKind: 'company' as const, scopeId: companyId, stateKey: GITHUB_REQUEUE_STATE_KEY };
      const saved = await ctx.state.get(scope);
      const requeued: Record<string, string> = isPlainRecord(saved) && isPlainRecord(saved.requeued)
        ? Object.fromEntries(Object.entries(saved.requeued).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
        : {};
      const requeueKey = `${route.id}|${itemKey}`;
      if (requeued[requeueKey]) {
        return buildToolSuccessResult(
          `${itemKey} was already requeued for ${route.id} on ${requeued[requeueKey].slice(0, 10)} and stalled again. Hand it to a person instead.`,
          { item: itemKey, route: route.id, requeued: false, previous: requeued[requeueKey] }
        );
      }

      const octokit = await createGitHubToolOctokit(ctx, companyId, { toolName: 'requeue_for_agent' });
      let subject: GitHubEventSubject | undefined;
      if (route.event === 'issues') {
        const { data: issue } = await octokit.rest.issues.get({
          owner: repository.owner,
          repo: repository.repo,
          issue_number: number,
          headers: { 'X-GitHub-Api-Version': GITHUB_API_VERSION }
        });
        if (issue.state !== 'open') {
          throw new Error(`${itemKey} is closed; nothing to requeue.`);
        }
        subject = await describeGitHubBacklogItem(octokit, route, repositoryName, issue as unknown as Record<string, unknown>, config.githubAppsByCompanyId?.[companyId]?.slug);
      } else {
        subject = await describeGitHubBacklogItem(octokit, route, repositoryName, { number }, config.githubAppsByCompanyId?.[companyId]?.slug);
      }
      const mismatch = subject ? explainGitHubBacklogMismatch(route, subject, config.githubAppsByCompanyId?.[companyId]?.slug) : 'not_ready';
      if (!subject || mismatch) {
        throw new Error(`${itemKey} does not match route ${route.id} now (${mismatch}), so its agent would not act on it.`);
      }

      const key = `${companyId}|requeue|${route.id}|${itemKey}`;
      if (!await claimGitHubWebhookWake(ctx, key)) {
        throw new Error(`${itemKey} is already being requeued for ${route.id}.`);
      }
      const wakeSubject: GitHubEventSubject = { ...subject, action: 'requeued' };
      try {
        await wakeGitHubAgentThroughIssue(ctx, {
          companyId,
          route,
          subject: wakeSubject,
          prompt: `${renderGitHubEventPrompt(route, wakeSubject)}\n\nRequeued by the Steward because it stalled: ${reason}`,
          reason: `github:${subject.event}.requeued`
        });
      } catch (error) {
        await releaseGitHubWebhookWake(ctx, key);
        throw error;
      }
      requeued[requeueKey] = new Date().toISOString();
      const kept = Object.entries(requeued).sort((left, right) => left[1].localeCompare(right[1])).slice(-GITHUB_REQUEUE_MEMORY);
      await ctx.state.set(scope, { requeued: Object.fromEntries(kept) });
      ctx.logger.info('An agent requeued a stalled GitHub item for another route.', { companyId, agentId: runCtx.agentId, route: route.id, item: itemKey, reason });
      return buildToolSuccessResult(
        `${itemKey} is requeued: the agent of ${route.id} is woken on it now. This happens once per item and route.`,
        { item: itemKey, route: route.id, requeued: true }
      );
    })
  );

  ctx.tools.register(
    'list_pull_request_files',
    getGitHubAgentToolDeclaration('list_pull_request_files'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'list_pull_request_files', target.repository);
      const files = await listAllPullRequestFiles(octokit, target.repository, target.pullRequestNumber);

      return buildToolSuccessResult(
        `Loaded ${files.length} changed ${files.length === 1 ? 'file' : 'files'} from pull request #${target.pullRequestNumber}.`,
        {
          repository: target.repository.url,
          pullRequestNumber: target.pullRequestNumber,
          files
        }
      );
    })
  );

  ctx.tools.register(
    'get_pull_request_checks',
    getGitHubAgentToolDeclaration('get_pull_request_checks'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'get_pull_request_checks', target.repository);
      const pullRequestResponse = await octokit.rest.pulls.get({
        owner: target.repository.owner,
        repo: target.repository.repo,
        pull_number: target.pullRequestNumber,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });
      const headSha = pullRequestResponse.data.head.sha;
      const [snapshotResult, checksResult, statusResult, workflowRunsResult] = await Promise.allSettled([
        getGitHubPullRequestStatusSnapshot(octokit, target.repository, target.pullRequestNumber, new Map()),
        octokit.rest.checks.listForRef({
          owner: target.repository.owner,
          repo: target.repository.repo,
          ref: headSha,
          per_page: 100,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        }),
        octokit.rest.repos.getCombinedStatusForRef({
          owner: target.repository.owner,
          repo: target.repository.repo,
          ref: headSha,
          per_page: 100,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        }),
        octokit.rest.actions.listWorkflowRunsForRepo({
          owner: target.repository.owner,
          repo: target.repository.repo,
          head_sha: headSha,
          per_page: 20,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        })
      ]);
      const warnings = [
        checksResult.status === 'rejected' ? `check_runs_unavailable: ${getErrorMessage(checksResult.reason)}` : null,
        statusResult.status === 'rejected' ? `status_contexts_unavailable: ${getErrorMessage(statusResult.reason)}` : null,
        workflowRunsResult.status === 'rejected' ? `workflow_runs_unavailable: ${getErrorMessage(workflowRunsResult.reason)}` : null
      ].filter((warning): warning is string => warning !== null);
      const snapshot = snapshotResult.status === 'fulfilled'
        ? snapshotResult.value
        : {
            number: target.pullRequestNumber,
            repositoryUrl: target.repository.url,
            hasUnresolvedReviewThreads: false,
            ciState: 'unfinished' as const
          };

      return buildToolSuccessResult(
        `Loaded CI status for pull request #${target.pullRequestNumber} in ${formatRepositoryLabel(target.repository)}.`,
        {
          repository: target.repository.url,
          pullRequestNumber: target.pullRequestNumber,
          headSha,
          ciState: snapshot.ciState,
          hasUnresolvedReviewThreads: snapshot.hasUnresolvedReviewThreads,
          checkRuns: checksResult.status === 'fulfilled'
            ? checksResult.value.data.check_runs.map((checkRun) => ({
                id: checkRun.id,
                name: checkRun.name,
                status: checkRun.status,
                conclusion: checkRun.conclusion ?? undefined,
                detailsUrl: checkRun.details_url ?? undefined,
                startedAt: checkRun.started_at ?? undefined,
                completedAt: checkRun.completed_at ?? undefined,
                appName: checkRun.app?.name ?? undefined
              }))
            : [],
          statusContexts: statusResult.status === 'fulfilled'
            ? statusResult.value.data.statuses.map((statusEntry) => ({
                context: statusEntry.context,
                state: statusEntry.state,
                description: statusEntry.description ?? undefined,
                targetUrl: statusEntry.target_url ?? undefined,
                createdAt: statusEntry.created_at ?? undefined,
                updatedAt: statusEntry.updated_at ?? undefined
              }))
            : [],
          workflowRuns: workflowRunsResult.status === 'fulfilled'
            ? workflowRunsResult.value.data.workflow_runs.map((workflowRun) => ({
                id: workflowRun.id,
                name: workflowRun.name,
                displayTitle: workflowRun.display_title ?? undefined,
                status: workflowRun.status,
                conclusion: workflowRun.conclusion ?? undefined,
                event: workflowRun.event,
                url: workflowRun.html_url,
                headBranch: workflowRun.head_branch,
                runNumber: workflowRun.run_number
              }))
            : [],
          warnings
        }
      );
    })
  );

  ctx.tools.register(
    'list_pull_request_review_threads',
    getGitHubAgentToolDeclaration('list_pull_request_review_threads'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'list_pull_request_review_threads', target.repository);
      const threads = await listDetailedPullRequestReviewThreads(octokit, target.repository, target.pullRequestNumber);

      return buildToolSuccessResult(
        `Loaded ${threads.length} review ${threads.length === 1 ? 'thread' : 'threads'} from pull request #${target.pullRequestNumber}.`,
        {
          repository: target.repository.url,
          pullRequestNumber: target.pullRequestNumber,
          threads
        }
      );
    })
  );

  ctx.tools.register(
    'reply_to_review_thread',
    getGitHubAgentToolDeclaration('reply_to_review_thread'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'reply_to_review_thread', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const threadId = normalizeOptionalToolString(input.threadId);
      if (!threadId) {
        throw new Error('threadId is required.');
      }

      const body = prepareAgentBody(String(input.body ?? ''));
      const octokit = await createAgentToolOctokit(runCtx, 'reply_to_review_thread');
      const response = await octokit.graphql<GitHubAddPullRequestReviewThreadReplyMutationResult>(
        GITHUB_ADD_PULL_REQUEST_REVIEW_THREAD_REPLY_MUTATION,
        {
          pullRequestReviewThreadId: threadId,
          body
        }
      );
      const comment = response.addPullRequestReviewThreadReply?.comment;
      if (!comment?.id) {
        throw new Error('GitHub did not return the created review-thread reply.');
      }

      return buildToolSuccessResult(
        'Posted a reply to the GitHub review thread.',
        {
          comment: {
            id: comment.id,
            body: comment.body ?? '',
            url: comment.url ?? undefined,
            createdAt: comment.createdAt ?? undefined,
            authorLogin: comment.author?.login ?? undefined
          }
        }
      );
    })
  );

  ctx.tools.register(
    'resolve_review_thread',
    getGitHubAgentToolDeclaration('resolve_review_thread'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'resolve_review_thread', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const threadId = normalizeOptionalToolString(input.threadId);
      if (!threadId) {
        throw new Error('threadId is required.');
      }

      const octokit = await createAgentToolOctokit(runCtx, 'resolve_review_thread');
      const response = await octokit.graphql<GitHubResolveReviewThreadMutationResult>(
        GITHUB_RESOLVE_REVIEW_THREAD_MUTATION,
        {
          threadId
        }
      );
      const thread = response.resolveReviewThread?.thread;
      if (!thread?.id) {
        throw new Error('GitHub did not return the updated review thread.');
      }

      return buildToolSuccessResult(
        'Resolved the GitHub review thread.',
        {
          thread: {
            id: thread.id,
            isResolved: thread.isResolved === true
          }
        }
      );
    })
  );

  ctx.tools.register(
    'unresolve_review_thread',
    getGitHubAgentToolDeclaration('unresolve_review_thread'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'unresolve_review_thread', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const threadId = normalizeOptionalToolString(input.threadId);
      if (!threadId) {
        throw new Error('threadId is required.');
      }

      const octokit = await createAgentToolOctokit(runCtx, 'unresolve_review_thread');
      const response = await octokit.graphql<GitHubUnresolveReviewThreadMutationResult>(
        GITHUB_UNRESOLVE_REVIEW_THREAD_MUTATION,
        {
          threadId
        }
      );
      const thread = response.unresolveReviewThread?.thread;
      if (!thread?.id) {
        throw new Error('GitHub did not return the updated review thread.');
      }

      return buildToolSuccessResult(
        'Reopened the GitHub review thread.',
        {
          thread: {
            id: thread.id,
            isResolved: thread.isResolved === true
          }
        }
      );
    })
  );

  ctx.tools.register(
    'request_pull_request_reviewers',
    getGitHubAgentToolDeclaration('request_pull_request_reviewers'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'request_pull_request_reviewers', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const userReviewers = normalizeToolStringArray(input.userReviewers);
      const teamReviewers = normalizeToolStringArray(input.teamReviewers);
      if (userReviewers.length === 0 && teamReviewers.length === 0) {
        throw new Error('Provide at least one user reviewer or team reviewer.');
      }

      const octokit = await createAgentToolOctokit(runCtx, 'request_pull_request_reviewers', target.repository);
      const response = await octokit.rest.pulls.requestReviewers({
        owner: target.repository.owner,
        repo: target.repository.repo,
        pull_number: target.pullRequestNumber,
        reviewers: userReviewers,
        team_reviewers: teamReviewers,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });

      return buildToolSuccessResult(
        `Requested reviewers for pull request #${target.pullRequestNumber}.`,
        {
          repository: target.repository.url,
          pullRequestNumber: target.pullRequestNumber,
          requestedReviewers: (response.data.requested_reviewers ?? []).map((reviewer) => reviewer?.login ?? '').filter(Boolean),
          requestedTeams: (response.data.requested_teams ?? []).map((team) => team?.slug ?? '').filter(Boolean)
        }
      );
    })
  );

  ctx.tools.register(
    'submit_pull_request_review',
    getGitHubAgentToolDeclaration('submit_pull_request_review'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'submit_pull_request_review', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const event = normalizePullRequestReviewEvent(input.event);
      const comments = normalizePullRequestReviewComments(input.comments);
      const commitId = normalizeOptionalToolString(input.commitId);
      if (event === 'APPROVE' && !commitId) {
        throw new Error('APPROVE requires commitId, the head commit that was reviewed.');
      }
      const body = withAiRiskTier(
        prepareAgentBody(String(input.body ?? '')),
        event,
        normalizeOptionalToolString(input.riskTier),
        normalizeOptionalToolString(input.riskTierReason)
      );
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'submit_pull_request_review', target.repository);
      const response = await octokit.rest.pulls.createReview({
        owner: target.repository.owner,
        repo: target.repository.repo,
        pull_number: target.pullRequestNumber,
        event,
        body,
        ...(commitId ? { commit_id: commitId } : {}),
        ...(comments.length > 0 ? { comments } : {}),
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });

      return buildToolSuccessResult(
        `Submitted a ${event === 'REQUEST_CHANGES' ? 'changes-requested' : event === 'APPROVE' ? 'approving' : 'comment'} review on pull request #${target.pullRequestNumber}${comments.length > 0 ? ` with ${comments.length} inline comment${comments.length === 1 ? '' : 's'}` : ''}.`,
        {
          repository: target.repository.url,
          pullRequestNumber: target.pullRequestNumber,
          review: {
            id: response.data.id,
            state: response.data.state,
            url: response.data.html_url ?? undefined,
            commitId: response.data.commit_id ?? undefined,
            authorLogin: response.data.user?.login ?? undefined,
            submittedAt: response.data.submitted_at ?? undefined,
            inlineCommentCount: comments.length
          }
        }
      );
    })
  );

  ctx.tools.register(
    'create_check_run',
    getGitHubAgentToolDeclaration('create_check_run'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'create_check_run', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const name = normalizeOptionalToolString(input.name);
      if (!name) {
        throw new Error('name is required.');
      }
      const fields = normalizeCheckRunFields(input);
      const explicitHeadSha = normalizeOptionalToolString(input.headSha);
      const hasPullRequestTarget = normalizeToolPositiveInteger(input.pullRequestNumber) !== undefined;
      const target = hasPullRequestTarget
        ? await resolveGitHubPullRequestToolTarget(ctx, runCtx, input)
        : undefined;
      const repository = target?.repository ?? await resolveGitHubToolRepository(ctx, runCtx, input);
      if (!explicitHeadSha && !target) {
        throw new Error('Provide headSha or pullRequestNumber.');
      }
      const octokit = await createAgentToolOctokit(runCtx, 'create_check_run', repository);
      const headSha = explicitHeadSha ?? (await octokit.rest.pulls.get({
        owner: repository.owner,
        repo: repository.repo,
        pull_number: target!.pullRequestNumber,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      })).data.head.sha;
      const response = await withCheckRunPermissionHint(() => octokit.rest.checks.create({
        owner: repository.owner,
        repo: repository.repo,
        name,
        head_sha: headSha,
        ...fields,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      }));

      return buildToolSuccessResult(
        `Created check run "${name}" (${response.data.status}${response.data.conclusion ? `, ${response.data.conclusion}` : ''}) on ${headSha.slice(0, 7)}.`,
        {
          repository: repository.url,
          ...(target ? { pullRequestNumber: target.pullRequestNumber } : {}),
          checkRun: formatCheckRunResult(response.data)
        }
      );
    })
  );

  ctx.tools.register(
    'update_check_run',
    getGitHubAgentToolDeclaration('update_check_run'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'update_check_run', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const checkRunId = normalizeToolPositiveInteger(input.checkRunId);
      if (checkRunId === undefined) {
        throw new Error('checkRunId is required.');
      }
      const fields = normalizeCheckRunFields(input);
      if (Object.keys(fields).length === 0) {
        throw new Error('Provide at least one field to update.');
      }
      const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'update_check_run', repository);
      const response = await withCheckRunPermissionHint(() => octokit.rest.checks.update({
        owner: repository.owner,
        repo: repository.repo,
        check_run_id: checkRunId,
        ...fields,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      }));

      return buildToolSuccessResult(
        `Updated check run "${response.data.name}" (${response.data.status}${response.data.conclusion ? `, ${response.data.conclusion}` : ''}).`,
        {
          repository: repository.url,
          checkRun: formatCheckRunResult(response.data)
        }
      );
    })
  );

  ctx.tools.register(
    'add_pull_request_labels',
    getGitHubAgentToolDeclaration('add_pull_request_labels'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'add_pull_request_labels', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const labels = normalizeToolStringArray(input.labels);
      if (labels.length === 0) {
        throw new Error('Provide at least one label.');
      }
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'add_pull_request_labels', target.repository);
      const response = await octokit.rest.issues.addLabels({
        owner: target.repository.owner,
        repo: target.repository.repo,
        issue_number: target.pullRequestNumber,
        labels,
        headers: {
          'X-GitHub-Api-Version': GITHUB_API_VERSION
        }
      });

      return buildToolSuccessResult(
        `Added ${labels.join(', ')} to pull request #${target.pullRequestNumber}.`,
        {
          repository: target.repository.url,
          pullRequestNumber: target.pullRequestNumber,
          labels: response.data.map((label) => label.name)
        }
      );
    })
  );

  ctx.tools.register(
    'remove_pull_request_labels',
    getGitHubAgentToolDeclaration('remove_pull_request_labels'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'remove_pull_request_labels', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const labels = normalizeToolStringArray(input.labels);
      if (labels.length === 0) {
        throw new Error('Provide at least one label.');
      }
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'remove_pull_request_labels', target.repository);
      const removed: string[] = [];
      const notPresent: string[] = [];
      for (const label of labels) {
        try {
          await octokit.rest.issues.removeLabel({
            owner: target.repository.owner,
            repo: target.repository.repo,
            issue_number: target.pullRequestNumber,
            name: label,
            headers: {
              'X-GitHub-Api-Version': GITHUB_API_VERSION
            }
          });
          removed.push(label);
        } catch (error) {
          if (getErrorStatus(error) !== 404) {
            throw error;
          }
          notPresent.push(label);
        }
      }

      return buildToolSuccessResult(
        removed.length > 0
          ? `Removed ${removed.join(', ')} from pull request #${target.pullRequestNumber}.`
          : `Pull request #${target.pullRequestNumber} had none of those labels.`,
        {
          repository: target.repository.url,
          pullRequestNumber: target.pullRequestNumber,
          removed,
          notPresent
        }
      );
    })
  );

  ctx.tools.register(
    'list_organization_projects',
    getGitHubAgentToolDeclaration('list_organization_projects'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const organization = normalizeOptionalToolString(input.organization);
      if (!organization) {
        throw new Error('organization is required.');
      }

      const octokit = await createAgentToolOctokit(runCtx, 'list_organization_projects');
      const projects = await listGitHubOrganizationProjects(octokit, organization, {
        includeClosed: input.includeClosed === true,
        query: normalizeOptionalToolString(input.query),
        limit: normalizeToolPositiveInteger(input.limit)
      });

      return buildToolSuccessResult(
        `Loaded ${projects.length} GitHub organization ${projects.length === 1 ? 'project' : 'projects'} from ${organization}.`,
        {
          organization,
          projects: projects.map((project) => buildGitHubProjectToolData(project))
        }
      );
    })
  );

  ctx.tools.register(
    'add_pull_request_to_project',
    getGitHubAgentToolDeclaration('add_pull_request_to_project'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'add_pull_request_to_project', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'add_pull_request_to_project', target.repository);
      const projectTarget = await resolveGitHubProjectToolTarget(octokit, input);
      const pullRequest = await getGitHubPullRequestProjectItems(
        octokit,
        target.repository,
        target.pullRequestNumber
      );
      const existingProjectItem = pullRequest.projectItems.find((item) => item.project.id === projectTarget.projectId);

      if (existingProjectItem) {
        return buildToolSuccessResult(
          `Pull request #${target.pullRequestNumber} is already associated with GitHub project #${existingProjectItem.project.number}.`,
          {
            repository: target.repository.url,
            pullRequest: pullRequest.pullRequest,
            project: buildGitHubProjectToolData(existingProjectItem.project, {
              includeOwnerLogin: true
            }),
            projectItem: {
              id: existingProjectItem.id
            },
            alreadyAssociated: true
          }
        );
      }

      const response = await octokit.graphql<GitHubAddPullRequestToProjectMutationResult>(
        GITHUB_ADD_PULL_REQUEST_TO_PROJECT_MUTATION,
        {
          projectId: projectTarget.projectId,
          contentId: pullRequest.pullRequestId
        }
      );
      const projectItemId = normalizeOptionalString(response.addProjectV2ItemById?.item?.id);
      const project =
        normalizeGitHubProjectRecord(
          response.addProjectV2ItemById?.item?.project,
          projectTarget.project?.ownerLogin
        ) ?? projectTarget.project;

      if (!projectItemId || !project) {
        throw new Error('GitHub did not return the created project item.');
      }

      return buildToolSuccessResult(
        `Added pull request #${target.pullRequestNumber} to GitHub project #${project.number}.`,
        {
          repository: target.repository.url,
          pullRequest: pullRequest.pullRequest,
          project: buildGitHubProjectToolData(project, {
            includeOwnerLogin: true
          }),
          projectItem: {
            id: projectItemId
          },
          alreadyAssociated: false
        }
      );
    })
  );

  ctx.tools.register(
    'upload_pull_request_asset',
    getGitHubAgentToolDeclaration('upload_pull_request_asset'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'upload_pull_request_asset', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      const octokit = await createAgentToolOctokit(runCtx, 'upload_pull_request_asset', target.repository);
      const asset = await uploadPullRequestAssetArtifact({
        octokit,
        repository: target.repository,
        pullRequestNumber: target.pullRequestNumber,
        payload: input
      });

      return buildToolSuccessResult(
        `Uploaded asset ${asset.fileName} for pull request #${target.pullRequestNumber}.`,
        {
          asset
        }
      );
    })
  );

  ctx.tools.register(
    'remember_memory',
    getGitHubAgentToolDeclaration('remember_memory'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const agentId = normalizeOptionalToolString((runCtx as unknown as Record<string, unknown>).agentId);
      const entry = buildAgentMemoryEntry(runCtx.companyId, input, agentId ? { agentId } : {});
      const key = getAgentMemoryKey(entry.repository, entry.topic);
      const existing = await listAgentMemoryRecords(ctx, runCtx.companyId);
      const replacing = existing.some((record) => record.externalId === key && readAgentMemoryEntry(record.data, runCtx.companyId));
      const liveCount = existing.filter((record) => readAgentMemoryEntry(record.data, runCtx.companyId)).length;
      if (!replacing && liveCount >= AGENT_MEMORY_MAX_ENTRIES_PER_COMPANY) {
        throw new Error(`The company memory is full (${AGENT_MEMORY_MAX_ENTRIES_PER_COMPANY} notes). Forget outdated notes first.`);
      }
      await ctx.entities.upsert({
        entityType: AGENT_MEMORY_ENTITY_TYPE,
        scopeKind: 'company',
        scopeId: runCtx.companyId,
        externalId: key,
        title: entry.topic,
        status: 'active',
        data: entry as unknown as Record<string, unknown>
      });

      return buildToolSuccessResult(
        `${replacing ? 'Updated' : 'Saved'} the note "${entry.topic}"${entry.repository === AGENT_MEMORY_ANY_REPOSITORY ? ' for the whole company' : ` for ${entry.repository}`}.`,
        { note: entry, replaced: replacing }
      );
    })
  );

  ctx.tools.register(
    'recall_memories',
    getGitHubAgentToolDeclaration('recall_memories'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const entries = (await listAgentMemoryRecords(ctx, runCtx.companyId))
        .map((record) => readAgentMemoryEntry(record.data, runCtx.companyId))
        .filter((entry): entry is AgentMemoryEntry => entry !== undefined);
      const notes = recallAgentMemories(entries, {
        query: normalizeOptionalToolString(input.query),
        repository: normalizeOptionalToolString(input.repository),
        tags: normalizeToolStringArray(input.tags),
        limit: normalizeToolPositiveInteger(input.limit)
      });

      return buildToolSuccessResult(
        notes.length === 0
          ? 'No matching notes in the company memory.'
          : notes.map((note) => `- [${note.repository === AGENT_MEMORY_ANY_REPOSITORY ? 'company' : note.repository}] ${note.topic}: ${note.content}`).join('\n'),
        { notes: notes.map(({ companyId: _companyId, ...note }) => note) }
      );
    })
  );

  ctx.tools.register(
    'forget_memory',
    getGitHubAgentToolDeclaration('forget_memory'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const input = getToolInputRecord(params);
      const repository = normalizeAgentMemoryRepository(input.repository);
      const topic = normalizeAgentMemoryTopic(input.topic);
      const key = getAgentMemoryKey(repository, topic);
      const record = (await listAgentMemoryRecords(ctx, runCtx.companyId))
        .find((entry) => entry.externalId === key && readAgentMemoryEntry(entry.data, runCtx.companyId));
      if (!record) {
        return buildToolSuccessResult(`There is no note "${topic}" to forget.`, { forgotten: false });
      }
      await ctx.entities.upsert({
        entityType: AGENT_MEMORY_ENTITY_TYPE,
        scopeKind: 'company',
        scopeId: runCtx.companyId,
        externalId: key,
        title: topic,
        status: 'forgotten',
        data: { ...record.data, forgotten: true, updatedAt: new Date().toISOString() }
      });

      return buildToolSuccessResult(`Forgot the note "${topic}".`, { forgotten: true });
    })
  );
}

export function shouldStartWorkerHost(moduleUrl: string, entry = process.argv[1]): boolean {
  if (typeof entry !== 'string' || !entry.trim()) {
    return false;
  }

  const modulePath = fileURLToPath(moduleUrl);

  try {
    return realpathSync(entry) === realpathSync(modulePath);
  } catch {
    return resolve(entry) === resolve(modulePath);
  }
}

export const __testing = {
  createGitHubToolOctokit,
  resolveGithubToken
};

const plugin = definePlugin({
  async onWebhook(input) {
    if (!pluginRuntimeContext) {
      throw new Error('The GitHub plugin is still starting.');
    }
    await handleGitHubWebhook(pluginRuntimeContext, input);
  },
  // The plugin serves every company on the instance from one worker; Paperclip 2026.831 delivers
  // one company-scoped config per configured company and rejects that fan-out unless the plugin
  // declares it keys config by company.
  multiCompanyConfig: true,
  async onConfigChanged(newConfig, context) {
    const companyId = normalizeCompanyId(context?.companyId) ?? null;
    rememberTrustedConfig(companyId, newConfig);
    // Token audits are keyed by the resolved token, so a new secret ref must invalidate them.
    clearGitHubRepositoryTokenCapabilityAudits();
    clearResolvedPluginSecrets();
    pluginRuntimeContext?.logger.debug('The GitHub plugin received company-scoped plugin config.', {
      companyId,
      configKeys: Object.keys(isPlainRecord(newConfig) ? newConfig : {})
    });
  },
  async setup(hostCtx) {
    // Webhook and job handlers run outside a host invocation; see invocation-scope-retry.ts.
    const ctx = withInvocationScopeRetry(hostCtx, {
      onRetry: (details) => hostCtx.logger.debug('Retrying a host call refused for a missing invocation scope.', details)
    });
    pluginRuntimeContext = ctx;

    ctx.data.register('settings.registration', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      const companyId = normalizeCompanyId(record.companyId);
      const settings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
      const [config, rawTrustedConfig] = await Promise.all([
        getResolvedConfig(ctx, companyId),
        readTrustedConfig(ctx, companyId)
      ]);
      const trustedConfig = normalizeConfig(rawTrustedConfig);
      const configuredGitHubTokenRef = getConfiguredGitHubTokenRef(trustedConfig, companyId);
      const savedGitHubTokenRef = getSavedGitHubTokenRef(settings, companyId);
      // Paperclip 2026.831 only binds (and resolves) secret refs stored as `{ type: "secret_ref" }`
      // objects; a bare UUID left behind by an older release must be mirrored again by the UI.
      const configuredGitHubTokenRefIsLegacy = Boolean(
        companyId
        && isLegacySecretRefString(readCompanyScopedConfigValue(rawTrustedConfig, 'githubTokenRefs', companyId))
      );
      const githubTokenLogin = getGitHubTokenLogin(settings, companyId);

      return {
        ...(githubTokenLogin ? { githubTokenLogin } : {}),
        ...(settings.updatedAt ? { updatedAt: settings.updatedAt } : {}),
        githubTokenConfigured: hasConfiguredGithubToken(settings, config, companyId),
        ...(savedGitHubTokenRef ? { githubTokenConfigSyncRef: savedGitHubTokenRef } : {}),
        githubTokenNeedsConfigSync: Boolean(
          savedGitHubTokenRef
          && (configuredGitHubTokenRef !== savedGitHubTokenRef || configuredGitHubTokenRefIsLegacy)
        )
      };
    });

    ctx.data.register('settings.githubWebhooks', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      const companyId = normalizeCompanyId(record.companyId);
      if (!companyId) {
        return { companyConfigured: false, appConfigured: false, webhookSecretConfigured: false, routes: [], agents: [] };
      }
      const [config, rawConfig] = await Promise.all([
        getResolvedConfig(ctx, companyId),
        readTrustedConfig(ctx, companyId)
      ]);
      const app = config.githubAppsByCompanyId?.[companyId];
      const savedRoutes = readCompanyScopedConfigValue(rawConfig, 'githubEventRoutesByCompanyId', companyId);
      let agents: Array<{ id: string; name: string; status?: string }> = [];
      try {
        agents = (await ctx.agents.list({ companyId, limit: 500 }))
          .filter((agent) => agent.status !== 'terminated')
          .map((agent) => ({ id: agent.id, name: agent.name, ...(agent.status ? { status: agent.status } : {}) }));
      } catch {
        agents = [];
      }
      return {
        companyConfigured: true,
        appConfigured: Boolean(getConfiguredGitHubApp(config, companyId)),
        ...(app?.slug ? { appSlug: app.slug } : {}),
        webhookSecretConfigured: Boolean(normalizeSecretRef(config.githubWebhookSecretRefs?.[companyId])),
        routes: Array.isArray(savedRoutes) ? savedRoutes : [],
        agents
      };
    });

    ctx.actions.register('settings.saveRegistration', async (input, actionContext) => {
      const previous = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
      const record = normalizeActionRecord(input, actionContext);
      const companyId = normalizeCompanyId(record.companyId);
      if (!companyId) {
        throw new Error('Company context is required to save GitHub access.');
      }

      const githubTokenRefs = { ...(previous.githubTokenRefs ?? {}) };
      const githubTokenRef = normalizeGitHubTokenRefs(record.githubTokenRefs)?.[companyId]
        ?? ('githubTokenRef' in record ? normalizeGitHubTokenRef(record.githubTokenRef) : undefined);
      if (githubTokenRef) {
        githubTokenRefs[companyId] = githubTokenRef;
      }

      const githubTokenLoginByCompanyId = { ...(previous.githubTokenLoginByCompanyId ?? {}) };
      if ('githubTokenLogin' in record) {
        const githubTokenLogin = normalizeOptionalString(record.githubTokenLogin);
        if (githubTokenLogin) {
          githubTokenLoginByCompanyId[companyId] = githubTokenLogin;
        } else {
          delete githubTokenLoginByCompanyId[companyId];
        }
      }

      const next: GitHubSyncSettings = {
        ...previous,
        githubTokenRefs,
        githubTokenLoginByCompanyId,
        updatedAt: new Date().toISOString()
      };
      await ctx.state.set(SETTINGS_SCOPE, next);
      clearGitHubRepositoryTokenCapabilityAudits();
      const githubTokenLogin = getGitHubTokenLogin(next, companyId);
      return {
        ...(githubTokenLogin ? { githubTokenLogin } : {}),
        updatedAt: next.updatedAt
      };
    });

    ctx.actions.register('settings.validateToken', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      const token = 'token' in record ? record.token : undefined;
      const trimmedToken = typeof token === 'string' ? token.trim() : '';

      if (!trimmedToken) {
        throw new Error('Enter a GitHub token.');
      }

      return validateGithubToken(ctx, trimmedToken);
    });

    ctx.actions.register('settings.validateGitHubApp', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      const appId = normalizeGitHubAppId(record.appId);
      const privateKey = normalizeGitHubAppPrivateKey(record.privateKey);

      if (!appId) {
        throw new Error('Enter the numeric App ID from the GitHub App settings page.');
      }

      if (!privateKey) {
        throw new Error('Paste the App private key (.pem) exactly as GitHub downloaded it.');
      }

      return describeGitHubApp((url, init) => fetch(url, init), appId, privateKey);
    });

    ctx.actions.register('settings.ensureGitHubTokenAvailable', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      const companyId = normalizeCompanyId(record.companyId);
      const githubTokenRef = normalizeSecretRef(record.githubTokenRef);
      const token = normalizeGitHubToken(record.token);

      if (!companyId) {
        throw new Error('Company context is required to verify worker access to the GitHub token.');
      }

      if (!githubTokenRef) {
        throw new Error('A GitHub token secret ref is required to verify worker token access.');
      }

      if (!token) {
        throw new Error('A validated GitHub token is required to prepare the worker token fallback.');
      }

      try {
        const resolvedToken = (await resolvePluginSecret(ctx, githubTokenRef, {
          companyId,
          configPath: getGitHubTokenRefConfigPath(companyId)
        })).trim();
        if (resolvedToken) {
          return {
            secretResolvable: true,
            fallbackStored: false
          };
        }
      } catch (error) {
        if (!isPluginSecretReferenceUnavailableError(error)) {
          throw error;
        }

        await writeExternalCompanyGitHubTokenFallback(ctx, companyId, token);
        return {
          secretResolvable: false,
          fallbackStored: true
        };
      }

      await writeExternalCompanyGitHubTokenFallback(ctx, companyId, token);
      return {
        secretResolvable: false,
        fallbackStored: true
      };
    });

    registerGitHubAgentTools(ctx);
    ctx.jobs.register(GITHUB_WAKE_RECONCILE_JOB_KEY, () => reconcileGitHubWakes(ctx));
    ctx.jobs.register(GITHUB_BACKLOG_JOB_KEY, () => runGitHubBacklog(ctx));
    ctx.jobs.register(GITHUB_SCHEDULED_WORKFLOWS_JOB_KEY, () => runGitHubScheduledWorkflows(ctx));
    ctx.jobs.register(GITHUB_FILES_SYNC_JOB_KEY, () => runGitHubFilesSyncJob(ctx));
    ctx.jobs.register(GITHUB_REVIEW_DEFERRED_JOB_KEY, () => runGitHubDeferredReviewJobs(ctx));
  },
  async onShutdown() {
    pluginRuntimeContext = null;
  }
});

export default plugin;

if (shouldStartWorkerHost(import.meta.url)) {
  startWorkerRpcHost({ plugin });
}

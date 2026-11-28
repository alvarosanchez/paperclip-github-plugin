import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Octokit } from '@octokit/rest';
import {
  definePlugin,
  startWorkerRpcHost,
  type Agent,
  type EnvSecretRefBinding,
  type Issue,
  type IssueComment,
  type PluginApiRequestInput,
  type PluginEntityRecord,
  type PluginApiResponse,
  type PluginPerformActionContext,
  type PluginWebhookInput,
  type ToolResult,
  type ToolRunContext
} from '@paperclipai/plugin-sdk';

import { getGitHubAgentToolDeclaration, GITHUB_AGENT_TOOLS } from './github-agent-tools.ts';
import {
  describeGitHubCiCompletion,
  describeGitHubEvent,
  getGitHubWakeDedupeKey,
  GITHUB_WEBHOOK_ENDPOINT_KEY,
  isGitHubCiFinished,
  matchGitHubEventRoutes,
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
  describeGitHubApp,
  GitHubInstallationTokenCache,
  normalizeGitHubAppId,
  normalizeGitHubAppInstallationId,
  normalizeGitHubAppPrivateKey
} from './github-app-auth.ts';
import {
  publishLocalBranchForPullRequest,
  type PublishLocalBranchInput,
  type PublishedBranch
} from './git-branch-publisher.ts';
import { parseRepositoryReference, type ParsedRepositoryReference } from './github-repo.ts';
import {
  buildIssueInteractionSummary,
  ISSUE_INTERACTION_ENTITY_TYPE,
  ISSUE_INTERACTION_MAX_LIST_ROWS,
  ISSUE_INTERACTION_MAX_SCAN_ROWS,
  parseIssueInteractionRange,
  sanitizeIssueInteractionEvent,
  type IssueInteractionEvent
} from './issue-interactions.ts';
import {
  COMPANY_METRIC_API_ROUTE_KEY,
  GITHUB_SYNC_PLUGIN_ID,
} from './kpi-contract.ts';
import { normalizePaperclipHealthResponse, requiresPaperclipBoardAccess } from './paperclip-health.ts';

const GITHUB_SYNC_BASE_ORIGIN_KIND = `plugin:${GITHUB_SYNC_PLUGIN_ID}` as const;
const GITHUB_ISSUE_ORIGIN_KIND = `plugin:${GITHUB_SYNC_PLUGIN_ID}:github-issue` as const;
const GITHUB_PULL_REQUEST_ORIGIN_KIND = `plugin:${GITHUB_SYNC_PLUGIN_ID}:github-pull-request` as const;

type CreatePullRequestBranchPublisher = (
  input: PublishLocalBranchInput
) => Promise<PublishedBranch>;

let createPullRequestBranchPublisher: CreatePullRequestBranchPublisher = publishLocalBranchForPullRequest;

const SETTINGS_SCOPE = {
  scopeKind: 'instance' as const,
  stateKey: 'paperclip-github-plugin-settings'
};

const SYNC_STATE_SCOPE = {
  scopeKind: 'instance' as const,
  stateKey: 'paperclip-github-plugin-last-sync'
};

const SYNC_CANCELLATION_SCOPE = {
  scopeKind: 'instance' as const,
  stateKey: 'paperclip-github-plugin-sync-cancel-request'
};

const IMPORT_REGISTRY_SCOPE = {
  scopeKind: 'instance' as const,
  stateKey: 'paperclip-github-plugin-import-registry'
};

const REMOTE_ACTION_REGISTRY_SCOPE = {
  scopeKind: 'instance' as const,
  stateKey: 'paperclip-github-plugin-remote-action-registry'
};

const COMPANY_KPI_SCOPE = {
  scopeKind: 'instance' as const,
  stateKey: 'paperclip-github-plugin-company-kpis'
};

const EXTERNAL_LINK_COMPANY_INDEX_SCOPE = {
  scopeKind: 'instance' as const,
  stateKey: 'paperclip-github-plugin-external-link-companies'
};

const DEFAULT_SCHEDULE_FREQUENCY_MINUTES = 15;
const DEFAULT_IMPORTED_ISSUE_STATUS: PaperclipIssueStatus = 'backlog';
const DEFAULT_IGNORED_GITHUB_ISSUE_USERNAMES = ['renovate'];
const GITHUB_API_VERSION = '2026-03-10';
const DEFAULT_PAPERCLIP_LABEL_COLOR = '#6366f1';
const PAPERCLIP_LABEL_PAGE_SIZE = 100;
const PROJECT_PULL_REQUEST_SUMMARY_CONCURRENCY = 8;
const PROJECT_PULL_REQUEST_PAGE_SIZE = 10;
const PROJECT_PULL_REQUEST_METRICS_BATCH_SIZE = 100;
const PROJECT_PULL_REQUEST_SUMMARY_BATCH_SIZE = 50;
const PROJECT_PULL_REQUEST_PAGE_CACHE_TTL_MS = 30 * 60_000;
const PROJECT_PULL_REQUEST_SUMMARY_CACHE_TTL_MS = 60 * 60_000;
const PROJECT_PULL_REQUEST_DETAIL_CACHE_TTL_MS = 30 * 60_000;
const PROJECT_PULL_REQUEST_ISSUE_LOOKUP_CACHE_TTL_MS = 60 * 60_000;
const PROJECT_PULL_REQUEST_GITHUB_INSIGHT_CACHE_TTL_MS = 60 * 60_000;
const PROJECT_PULL_REQUEST_BRANCH_COMPARE_CACHE_TTL_MS = 30 * 60_000;
const GITHUB_TOKEN_PERMISSION_AUDIT_CACHE_TTL_MS = 5 * 60_000;
const MANUAL_SYNC_RESPONSE_GRACE_PERIOD_MS = 500;
const RUNNING_SYNC_MESSAGE = 'GitHub sync is running in the background. This page will update when it finishes.';
const CANCELLING_SYNC_MESSAGE = 'Cancellation requested. GitHub sync will stop after the current step finishes.';
const INTERRUPTED_SYNC_MESSAGE =
  'GitHub sync stopped unexpectedly before it finished. The worker restarted while the sync was running.';
const INTERRUPTED_SYNC_ACTION =
  'Run GitHub sync again. If it stops on the same repository or issue, retry that narrower scope to isolate the failing step.';
const SYNC_PROGRESS_PERSIST_INTERVAL_MS = 250;
const MAX_SYNC_FAILURE_LOG_ENTRIES = 25;
const GITHUB_SECONDARY_RATE_LIMIT_FALLBACK_MS = 60_000;
const IMPORTED_ISSUE_WAKEUP_CONCURRENCY = 1;
const MAX_REMOTE_ACTION_REGISTRY_RECORDS = 256;
const MAX_PULL_REQUEST_COMMENT_WATERMARKS = 128;
const COMPANY_KPI_CHART_WINDOW_DAYS = 14;
const COMPANY_KPI_COMPARISON_WINDOW_DAYS = 30;
const MAX_COMPANY_BACKLOG_SNAPSHOTS = 180;
const MAX_COMPANY_ACTIVITY_ROLLUPS = 365;
const MAX_COMPANY_METRIC_EVENT_KEYS = 2_000;
const MISSING_GITHUB_TOKEN_SYNC_MESSAGE = 'Configure a GitHub token before running sync.';
const MISSING_GITHUB_TOKEN_SYNC_ACTION =
  'Open settings and save a GitHub token secret, or create $PAPERCLIP_HOME/plugins/github-sync/config.json (or ~/.paperclip/plugins/github-sync/config.json when PAPERCLIP_HOME is unset) with a "githubToken" value, and then run sync again.';
const MISSING_MAPPING_SYNC_MESSAGE = 'Save at least one mapping with a created Paperclip project before running sync.';
const MISSING_MAPPING_SYNC_ACTION =
  'Open settings, add a repository mapping, let Paperclip create the target project, and then retry sync.';
const MISSING_BOARD_ACCESS_SYNC_MESSAGE =
  'Connect Paperclip board access before running sync on this authenticated deployment.';
const MISSING_BOARD_ACCESS_SYNC_ACTION =
  'Open plugin settings for each mapped company that sync will touch, connect Paperclip board access, approve the flow, and then run sync again.';
const IMPORTED_ISSUE_WAKE_REASON = 'GitHub Sync imported an assigned issue that is ready for work.';
const STATUS_TRANSITION_WAKE_REASON = 'GitHub Sync moved an assigned issue into its next active state.';
const PULL_REQUEST_MERGED_WAKE_REASON =
  'GitHub Sync: the linked pull request was merged. Finish the post-merge work and the merge handover, then close the issue.';
const PULL_REQUEST_CLOSED_WAKE_REASON =
  'GitHub Sync: the linked pull request was closed without merge. Decide how the issue continues.';
const ISSUE_LINK_ENTITY_TYPE = 'paperclip-github-plugin.issue-link';
const PULL_REQUEST_LINK_ENTITY_TYPE = 'paperclip-github-plugin.pull-request-link';
const COMMENT_ANNOTATION_ENTITY_TYPE = 'paperclip-github-plugin.comment-annotation';
const AI_AUTHORED_FOOTER_MARKDOWN_PREFIX = '###### \u2728 This ';
const AI_AUTHORED_LEGACY_FOOTER_PATTERN = /\n\n---\nCreated by a Paperclip AI agent(?: using [^\n]+)?\.\s*$/;
const AI_AUTHORED_MARKDOWN_FOOTER_PATTERN =
  /\n\n---\n###### ✨ This (?:comment|issue description|pull request description) was AI-generated(?: using [^\n]+)?\s*$/;
const HIDDEN_GITHUB_IMPORT_MARKER_PREFIX = '<!-- paperclip-github-plugin-imported-from: ';
const HIDDEN_GITHUB_IMPORT_MARKER_SUFFIX = ' -->';
const EMPTY_GITHUB_ISSUE_DESCRIPTION_PLACEHOLDER = '_No description provided on GitHub._';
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
type PaperclipIssueStatus = Issue['status'];
type PaperclipIssueLabel = NonNullable<Issue['labels']>[number];
type PaperclipAgentStatus = Agent['status'];
type PaperclipIssueUpdatePatchWithLabels = Parameters<PluginSetupContext['issues']['update']>[1] & {
  labelIds?: string[];
  labels?: PaperclipIssueLabel[];
};
type PaperclipLabelDirectory = Map<string, PaperclipIssueLabel[]>;
type GitHubTokenRefs = Record<string, string>;
type GitHubTokensByCompanyId = Record<string, string>;

interface GitHubAppConfig {
  appId: string;
  installationId: number;
  slug?: string;
}

type GitHubAppsByCompanyId = Record<string, GitHubAppConfig>;
type PaperclipBoardApiTokenRefs = Record<string, string>;
type PaperclipBoardApiTokensByCompanyId = Record<string, string>;
type GitHubTokenLoginByCompanyId = Record<string, string>;
type PaperclipBoardAccessIdentityByCompanyId = Record<string, string>;
type PaperclipBoardAccessUserIdByCompanyId = Record<string, string>;
type CompanyAdvancedSettingsByCompanyId = Record<string, GitHubSyncAdvancedSettings>;
type ProjectPullRequestFilter = 'all' | 'mergeable' | 'reviewable' | 'failing';
type ProjectPullRequestUpToDateStatus = 'up_to_date' | 'can_update' | 'conflicts' | 'unknown';
type ProjectPullRequestCopilotAction = 'fix_ci' | 'rebase' | 'address_review_feedback' | 'review';

const COMPANY_SCOPE_DENIED_SYNC_MESSAGE =
  'Paperclip denied GitHub Sync worker access for this company because it has no saved GitHub Sync plugin config. Open GitHub Sync settings inside the company and save settings once so the host registers it.';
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

interface PaperclipApiOperationFailure {
  status?: number;
  errorMessage?: string;
  requiresAuthentication?: boolean;
}

interface PaperclipApiJsonReadResult<T> {
  data?: T;
  failure?: PaperclipApiOperationFailure;
}

interface GitHubOctokitLogContext {
  companyId?: string;
  logFailures?: boolean;
  operation?: string;
  repositoryUrl?: string;
  syncTrigger?: 'manual' | 'schedule' | 'retry';
  toolName?: string;
}

interface PaperclipLabelCreationAttempt {
  label: PaperclipIssueLabel | null;
  failure?: PaperclipApiOperationFailure;
}

interface PaperclipLabelLookupResult {
  directory: PaperclipLabelDirectory | null;
  failure?: PaperclipApiOperationFailure;
}

interface ResolvedPaperclipLabelResult {
  label: PaperclipIssueLabel | null;
  failure?: PaperclipApiOperationFailure;
}

interface PaperclipIssueLabelResolutionResult {
  labels: PaperclipIssueLabel[];
  unresolvedGitHubLabels: GitHubIssueLabelRecord[];
  failure?: PaperclipApiOperationFailure;
}

interface PaperclipIssueCreateResult {
  id: string;
  unresolvedGitHubLabels: GitHubIssueLabelRecord[];
  labelResolutionFailure?: PaperclipApiOperationFailure;
}

interface RepositoryMapping {
  id: string;
  repositoryUrl: string;
  paperclipProjectName: string;
  paperclipProjectId?: string;
  companyId?: string;
}

interface GitHubSyncAdvancedSettings {
  defaultAssigneeAgentId?: string;
  defaultAssigneeUserId?: string;
  executorAssigneeAgentId?: string;
  executorAssigneeUserId?: string;
  reviewerAssigneeAgentId?: string;
  reviewerAssigneeUserId?: string;
  approverAssigneeAgentId?: string;
  approverAssigneeUserId?: string;
  defaultStatus: PaperclipIssueStatus;
  ignoredIssueAuthorUsernames: string[];
}

interface GitHubSyncAssigneeOption {
  kind: 'agent' | 'user';
  id: string;
  name: string;
  title?: string;
  status?: PaperclipAgentStatus;
}

type PaperclipIssueExecutionStageType = 'review' | 'approval';

type PaperclipIssueAssigneePrincipal =
  | { kind: 'agent'; id: string }
  | { kind: 'user'; id: string };

interface PaperclipIssueExecutionStage {
  id?: string;
  type: PaperclipIssueExecutionStageType;
  participants: PaperclipIssueAssigneePrincipal[];
}

interface PaperclipIssueExecutionPolicy {
  stages: PaperclipIssueExecutionStage[];
}

interface PaperclipIssueExecutionState {
  status?: string;
  currentStageId: string | null;
  currentStageIndex: number | null;
  currentStageType: PaperclipIssueExecutionStageType | null;
  currentParticipant: PaperclipIssueAssigneePrincipal | null;
  returnAssignee: PaperclipIssueAssigneePrincipal | null;
  completedStageIds: string[];
  lastDecisionId?: string | null;
  lastDecisionOutcome?: string | null;
}

interface PaperclipIssueSyncContext {
  assignee: PaperclipIssueAssigneePrincipal | null;
  executionPolicy: PaperclipIssueExecutionPolicy | null;
  executionState: PaperclipIssueExecutionState | null;
}

type SyncTransitionAssigneeRole = 'executor' | 'reviewer' | 'approver';

interface SyncTransitionAssigneeResolution {
  principal: PaperclipIssueAssigneePrincipal;
  role: SyncTransitionAssigneeRole;
}

interface PaperclipIssueDrawerAgentSummary {
  id: string;
  name: string;
  title?: string;
}

interface PaperclipIssueDrawerCommentRecord {
  id: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  authorLabel: string;
  authorKind: 'agent' | 'user' | 'system';
  authorTitle?: string;
}

interface SyncRunState {
  status: 'idle' | 'running' | 'success' | 'error' | 'cancelled';
  message?: string;
  checkedAt?: string;
  syncedIssuesCount?: number;
  createdIssuesCount?: number;
  skippedIssuesCount?: number;
  erroredIssuesCount?: number;
  lastRunTrigger?: 'manual' | 'schedule' | 'retry';
  cancelRequestedAt?: string;
  progress?: SyncProgressState;
  errorDetails?: SyncErrorDetails;
  recentFailures?: SyncFailureLogEntry[];
}

type SyncFailurePhase =
  | 'configuration'
  | 'loading_paperclip_labels'
  | 'listing_github_issues'
  | 'building_import_plan'
  | 'importing_issue'
  | 'syncing_labels'
  | 'syncing_description'
  | 'evaluating_github_status'
  | 'updating_paperclip_status';

type SyncConfigurationIssue = 'missing_token' | 'missing_mapping' | 'missing_board_access';

type SyncProgressPhase = 'preparing' | 'importing' | 'syncing';

interface SyncProgressState {
  phase?: SyncProgressPhase;
  totalRepositoryCount?: number;
  currentRepositoryIndex?: number;
  currentRepositoryUrl?: string;
  completedIssueCount?: number;
  totalIssueCount?: number;
  currentIssueNumber?: number;
  detailLabel?: string;
}

interface SyncErrorDetails {
  phase?: SyncFailurePhase;
  configurationIssue?: SyncConfigurationIssue;
  repositoryUrl?: string;
  githubIssueNumber?: number;
  rawMessage?: string;
  suggestedAction?: string;
  rateLimitResetAt?: string;
  rateLimitResource?: string;
}

interface SyncFailureLogEntry extends SyncErrorDetails {
  message: string;
  occurredAt: string;
}

interface GitHubRateLimitPauseDetails {
  resetAt: string;
  resource?: string;
}

interface SyncFailureContext {
  phase?: SyncFailurePhase;
  repositoryUrl?: string;
  githubIssueNumber?: number;
}

interface ImportedIssueRecord {
  mappingId: string;
  githubIssueId: number;
  githubIssueNumber?: number;
  paperclipIssueId: string;
  importedAt: string;
  lastSeenCommentCount?: number;
  lastSeenGitHubState?: 'open' | 'closed';
  linkedPullRequestCommentCounts?: GitHubPullRequestCommentCountRecord[];
  remoteActionFingerprint?: string;
  selectedPullRequestGate?: GitHubPullRequestReference;
  pendingRemoteActionWake?: PendingRemoteActionWake;
  /** External PR state the last time sync pulled this issue out of `blocked`. See shouldPreserveDeliberateBlockedWait. */
  unblockedExternalStateHash?: string;
  activationPending?: boolean;
  repositoryUrl?: string;
  paperclipProjectId?: string;
  companyId?: string;
}

interface PendingRemoteActionWake {
  fingerprint: string;
  assigneeAgentId: string;
  reason: string;
  mutation: 'import' | 'status_transition';
  previousStatus?: PaperclipIssueStatus;
  nextStatus?: PaperclipIssueStatus;
}

function isPendingWakeApplied(
  pendingWake: PendingRemoteActionWake,
  status: PaperclipIssueStatus,
  assignee: PaperclipIssueAssigneePrincipal | null | undefined
): boolean {
  return (!pendingWake.nextStatus || pendingWake.nextStatus === status)
    && assignee?.kind === 'agent'
    && assignee.id === pendingWake.assigneeAgentId;
}

function reuseOrCreatePendingWake<T extends Omit<PendingRemoteActionWake, 'fingerprint'>>(
  existing: PendingRemoteActionWake | undefined,
  next: T,
  createFingerprint: () => string
): T & { fingerprint: string } {
  if (
    existing
    && existing.assigneeAgentId === next.assigneeAgentId
    && existing.mutation === next.mutation
    && existing.reason === next.reason
    && existing.nextStatus === next.nextStatus
  ) {
    return existing as T & { fingerprint: string };
  }
  return { fingerprint: createFingerprint(), ...next };
}

function canReservePendingWake(
  registry: RemoteActionRecord[],
  currentRecord: RemoteActionRecord
): boolean {
  return Boolean(currentRecord.pendingWake)
    || registry.filter((record) => record.pendingWake).length < MAX_REMOTE_ACTION_REGISTRY_RECORDS;
}

interface RemoteActionRecord {
  key: string;
  fingerprint?: string;
  pendingWake?: PendingRemoteActionWake;
  linkedPullRequestCommentCounts?: GitHubPullRequestCommentCountRecord[];
  selectedPullRequestGate?: GitHubPullRequestReference;
  /** External PR state the last time sync pulled this issue out of `blocked`. See shouldPreserveDeliberateBlockedWait. */
  unblockedExternalStateHash?: string;
}

function createRemoteActionWakeFingerprint(remoteActionFingerprint: string): string {
  return createHash('sha256').update(JSON.stringify({
    remoteActionFingerprint,
    wakeEpisodeId: randomUUID()
  })).digest('hex');
}

interface GitHubIssueLinkEntityData {
  companyId?: string;
  paperclipProjectId?: string;
  repositoryUrl: string;
  githubIssueId: number;
  githubIssueNumber: number;
  githubIssueUrl: string;
  creatorLogin?: string;
  creatorUrl?: string;
  creatorAvatarUrl?: string;
  githubIssueState: 'open' | 'closed';
  githubIssueStateReason?: GitHubIssueStateReason;
  commentsCount: number;
  linkedPullRequestNumbers: number[];
  linkedPullRequests: GitHubPullRequestReference[];
  labels: GitHubIssueLabelRecord[];
  syncedAt: string;
}

interface GitHubIssueLinkRecord {
  paperclipIssueId: string;
  externalId?: string;
  createdAt?: string;
  updatedAt?: string;
  title?: string;
  status?: string;
  data: GitHubIssueLinkEntityData;
}

interface GitHubIssueLinkTarget {
  companyId?: string;
  paperclipProjectId?: string;
  repositoryUrl: string;
}

interface ResolvedPaperclipIssueGitHubLink {
  source: 'entity' | 'import_registry' | 'description' | 'issue_origin';
  companyId?: string;
  paperclipProjectId?: string;
  repositoryUrl: string;
  githubIssueId?: number;
  githubIssueNumber: number;
  githubIssueUrl: string;
  linkedPullRequestNumbers: number[];
  linkedPullRequests: GitHubPullRequestReference[];
  entityRecord?: GitHubIssueLinkRecord;
}

interface ResolvedPaperclipPullRequestOriginLink {
  source: 'issue_origin';
  repositoryUrl: string;
  githubPullRequestNumber: number;
  githubPullRequestUrl: string;
}

interface StoredStatusTransitionCommentAnnotation {
  companyId?: string;
  paperclipIssueId: string;
  repositoryUrl: string;
  githubIssueNumber: number;
  githubIssueUrl: string;
  linkedPullRequestNumbers: number[];
  linkedPullRequests: GitHubPullRequestReference[];
  previousStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  reason: string;
  createdAt: string;
}

interface StatusTransitionCommentAnnotationInput {
  repository: ParsedRepositoryReference;
  snapshot: GitHubIssueStatusSnapshot;
  previousStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  reason: string;
}

type AiAuthorshipFooterSubject = 'comment' | 'review' | 'issue description' | 'pull request description';

type GitHubPullRequestStatusSnapshotCache = Map<string, GitHubPullRequestStatusSnapshot>;

interface ResolvedSyncTarget {
  kind: 'company' | 'project' | 'issue';
  companyId: string;
  projectId?: string;
  issueId?: string;
  repositoryUrl?: string;
  githubIssueId?: number;
  githubIssueNumber?: number;
  githubIssueUrl?: string;
  githubPullRequestNumber?: number;
  githubPullRequestUrl?: string;
  displayLabel: string;
}

interface GitHubSyncSettings {
  mappings: RepositoryMapping[];
  syncState: SyncRunState;
  syncStateByCompanyId?: SyncStateByCompanyId;
  scheduleFrequencyMinutes: number;
  scheduleFrequencyMinutesByCompanyId?: ScheduleFrequencyMinutesByCompanyId;
  paperclipApiBaseUrl?: string;
  paperclipApiBaseUrlByCompanyId?: PaperclipApiBaseUrlByCompanyId;
  githubTokenRefs?: GitHubTokenRefs;
  githubTokenLoginByCompanyId?: GitHubTokenLoginByCompanyId;
  githubTokenRef?: string;
  githubTokenLogin?: string;
  paperclipBoardApiTokenRefs?: PaperclipBoardApiTokenRefs;
  paperclipBoardAccessIdentityByCompanyId?: PaperclipBoardAccessIdentityByCompanyId;
  paperclipBoardAccessUserIdByCompanyId?: PaperclipBoardAccessUserIdByCompanyId;
  companyAdvancedSettingsByCompanyId?: CompanyAdvancedSettingsByCompanyId;
  totalSyncedIssuesCount?: number;
  updatedAt?: string;
}

type GitHubEventRoutesByCompanyId = Record<string, GitHubEventRoute[]>;

interface GitHubSyncConfig {
  githubAppsByCompanyId?: GitHubAppsByCompanyId;
  githubAppPrivateKeyRefs?: GitHubTokenRefs;
  githubWebhookSecretRefs?: GitHubTokenRefs;
  githubEventRoutesByCompanyId?: GitHubEventRoutesByCompanyId;
  githubTokenRefs?: GitHubTokenRefs;
  githubTokenRef?: string;
  githubToken?: string;
  githubTokensByCompanyId?: GitHubTokensByCompanyId;
  paperclipBoardApiTokenRefs?: PaperclipBoardApiTokenRefs;
  paperclipBoardApiTokensByCompanyId?: PaperclipBoardApiTokensByCompanyId;
  paperclipApiBaseUrl?: string;
}

type CompanyActivityMetricName =
  | 'githubIssuesClosedCount'
  | 'paperclipPullRequestsCreatedCount';

interface CompanyBacklogSnapshot {
  day: string;
  capturedAt: string;
  openIssueCount: number;
  repositoryCount: number;
}

interface CompanyActivityRollup {
  day: string;
  updatedAt: string;
  githubIssuesClosedCount: number;
  paperclipPullRequestsCreatedCount: number;
  paperclipPullRequestsMergedCount?: number;
}

interface CompanyMetricEventKeyRecord {
  key: string;
  recordedAt: string;
}

type CompanyBacklogSnapshotsByCompanyId = Record<string, CompanyBacklogSnapshot[]>;
type CompanyActivityRollupsByCompanyId = Record<string, CompanyActivityRollup[]>;
type CompanyMetricEventKeysByCompanyId = Record<string, CompanyMetricEventKeyRecord[]>;

interface CompanyKpiState {
  backlogSnapshotsByCompanyId?: CompanyBacklogSnapshotsByCompanyId;
  activityRollupsByCompanyId?: CompanyActivityRollupsByCompanyId;
  metricEventKeysByCompanyId?: CompanyMetricEventKeysByCompanyId;
}

type SyncStateByCompanyId = Record<string, SyncRunState>;
type ScheduleFrequencyMinutesByCompanyId = Record<string, number>;
type PaperclipApiBaseUrlByCompanyId = Record<string, string>;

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

interface GitHubTokenPermissionAuditSummary {
  status: 'ready' | 'missing_token' | 'error';
  allRequiredPermissionsGranted: boolean;
  repositories: GitHubRepositoryTokenCapabilityAudit[];
  missingPermissions: string[];
  warnings: string[];
  message?: string;
}

interface SyncCancellationRequest {
  requestedAt: string;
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

let activeSyncPromise: Promise<GitHubSyncSettings> | null = null;
let activeRunningSyncState: GitHubSyncSettings | null = null;
let activeRunningSyncCompanyId: string | undefined;
let activePaperclipApiAuthTokensByCompanyId: Map<string, string> | null = null;
let activeExternalConfigWarningKey: string | null = null;
const activeProjectPullRequestPageCache = new Map<string, CacheEntry<Record<string, unknown>>>();
const activeProjectPullRequestCountCache = new Map<string, CacheEntry<number>>();
const activeProjectPullRequestCountPromiseCache = new Map<string, Promise<number>>();
const activeProjectPullRequestMetricsCache = new Map<string, CacheEntry<CachedProjectPullRequestMetrics>>();
const activeProjectPullRequestMetricsPromiseCache = new Map<string, Promise<CachedProjectPullRequestMetrics>>();
const activeProjectPullRequestSummaryCache = new Map<string, CacheEntry<CachedProjectPullRequestSummary>>();
const activeProjectPullRequestSummaryPromiseCache = new Map<string, Promise<CachedProjectPullRequestSummary>>();
const activeProjectPullRequestSummaryRecordCache = new Map<string, CacheEntry<Record<string, unknown>>>();
const activeProjectPullRequestDetailCache = new Map<string, CacheEntry<Record<string, unknown> | null>>();
const activeProjectPullRequestIssueLookupCache = new Map<string, CacheEntry<ProjectPullRequestIssueLookup>>();
const activeGitHubPullRequestStatusSnapshotCache = new Map<string, CacheEntry<GitHubPullRequestStatusSnapshot>>();
const activeGitHubPullRequestStatusSnapshotPromiseCache = new Map<string, Promise<GitHubPullRequestStatusSnapshot>>();
const activeGitHubPullRequestReviewSummaryCache = new Map<string, CacheEntry<GitHubProjectPullRequestReviewSummary>>();
const activeGitHubPullRequestReviewSummaryPromiseCache = new Map<string, Promise<GitHubProjectPullRequestReviewSummary>>();
const activeGitHubPullRequestReviewThreadSummaryCache = new Map<string, CacheEntry<GitHubProjectPullRequestReviewThreadSummary>>();
const activeGitHubPullRequestReviewThreadSummaryPromiseCache =
  new Map<string, Promise<GitHubProjectPullRequestReviewThreadSummary>>();
const activeGitHubPullRequestBehindCountCache = new Map<string, CacheEntry<number | null>>();
const activeGitHubPullRequestBehindCountPromiseCache = new Map<string, Promise<number | null>>();
const activeGitHubRepositoryTokenCapabilityAuditCache =
  new Map<string, CacheEntry<GitHubRepositoryTokenCapabilityAudit>>();
const activeGitHubRepositoryTokenCapabilityAuditPromiseCache =
  new Map<string, Promise<GitHubRepositoryTokenCapabilityAudit>>();

class PaperclipLabelSyncError extends Error {
  readonly name = 'PaperclipLabelSyncError';
  readonly status?: number;
  readonly paperclipApiBaseUrl?: string;
  readonly requiresAuthentication: boolean;
  readonly labelNames: string[];

  constructor(params: {
    labelNames: string[];
    paperclipApiBaseUrl?: string;
    failure?: PaperclipApiOperationFailure;
  }) {
    const labelNames = [...new Set(params.labelNames.map((value) => value.trim()).filter(Boolean))];
    const failure = params.failure;
    const labelList = labelNames.map((value) => `"${value}"`).join(', ');
    const labelSubject =
      labelNames.length === 1 ? `the GitHub label ${labelList}` : `the GitHub labels ${labelList}`;
    const location = params.paperclipApiBaseUrl ? ` at ${params.paperclipApiBaseUrl}` : '';

    let message: string;
    if (failure?.requiresAuthentication) {
      message =
        `Could not map ${labelSubject} because the worker reached an authenticated Paperclip API response${location} instead of JSON. `
        + 'Connect Paperclip board access in plugin settings, set Worker Paperclip API URL to a worker-accessible Paperclip API origin, or expose the local Paperclip API to the worker without browser-session auth.';
    } else if (failure?.status === 404 || failure?.status === 405) {
      message =
        `Could not map ${labelSubject} because the Paperclip label API${location} is not available to the worker. `
        + 'Set Worker Paperclip API URL to a worker-accessible Paperclip API origin, then retry sync.';
    } else if (failure?.errorMessage) {
      message = `Could not map ${labelSubject} because the Paperclip label API${location} failed: ${failure.errorMessage}`;
    } else if (params.paperclipApiBaseUrl) {
      message = `Could not map ${labelSubject} because the Paperclip label API at ${params.paperclipApiBaseUrl} is unavailable to the worker.`;
    } else {
      message =
        `Could not map ${labelSubject} because no worker-accessible Paperclip label API is configured. `
        + 'Set Worker Paperclip API URL to a worker-accessible Paperclip API origin, then retry sync.';
    }

    super(message);

    this.status = failure?.status;
    this.paperclipApiBaseUrl = params.paperclipApiBaseUrl;
    this.requiresAuthentication = Boolean(failure?.requiresAuthentication);
    this.labelNames = labelNames;
  }
}

class SyncCancellationError extends Error {
  readonly name = 'SyncCancellationError';
  readonly requestedAt: string;

  constructor(requestedAt: string) {
    super(CANCELLING_SYNC_MESSAGE);
    this.requestedAt = requestedAt;
  }
}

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

interface RepositorySyncPlan {
  mapping: RepositoryMapping;
  advancedSettings: GitHubSyncAdvancedSettings;
  repository: ParsedRepositoryReference;
  repositoryIndex: number;
  allIssues: GitHubIssueRecord[];
  issues: GitHubIssueRecord[];
  allIssuesById: Map<number, GitHubIssueRecord>;
  pullRequestLinks: GitHubPullRequestLinkRecord[];
  trackedIssueCount: number;
}

interface ExternalGitHubLinkSyncWork {
  issueLinks: GitHubIssueLinkRecord[];
  pullRequestLinks: GitHubPullRequestLinkRecord[];
}

interface ExternalGitHubLinkCompanyIndex {
  companyIds: string[];
  updatedAt?: string;
}

interface GitHubIssueLabelRecord {
  name: string;
  color?: string;
}

interface TokenValidationResult {
  login: string;
}

interface ParsedGitHubIssueReference {
  owner: string;
  repo: string;
  repositoryUrl: string;
  issueNumber: number;
  issueUrl: string;
}

interface ParsedGitHubPullRequestReference {
  owner: string;
  repo: string;
  repositoryUrl: string;
  pullRequestNumber: number;
  pullRequestUrl: string;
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

type GitHubDirectPullRequestLifecycleState = 'open' | 'closed' | 'merged';

interface GitHubDirectPullRequestSyncSnapshot {
  pullRequestLink: GitHubPullRequestLinkRecord;
  repository: ParsedRepositoryReference;
  lifecycleState: GitHubDirectPullRequestLifecycleState;
  pullRequest?: GitHubPullRequestStatusSnapshot;
  authorLogin?: string;
  commentCounts?: GitHubPullRequestCommentCountRecord;
}

interface GitHubIssueStatusSnapshot {
  issueNumber: number;
  state: 'open' | 'closed';
  stateReason?: GitHubIssueStateReason;
  commentCount: number;
  linkedPullRequests: GitHubPullRequestStatusSnapshot[];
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

interface GitHubPullRequestReviewThreadsQueryResult {
  repository?: {
    pullRequest?: {
      reviewThreads?: {
        pageInfo?: GitHubPageInfo | null;
        nodes?: Array<{
          isResolved?: boolean | null;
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

interface GitHubRepositoryOpenIssueLinkedPullRequestsQueryResult {
  repository?: {
    issues?: {
      pageInfo?: GitHubPageInfo | null;
      nodes?: Array<{
        number?: number | null;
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
      } | null> | null;
    } | null;
  } | null;
}

interface GitHubRepositoryOpenPullRequestStatusesQueryResult {
  repository?: {
    pullRequests?: {
      pageInfo?: GitHubPageInfo | null;
      nodes?: Array<{
        number?: number | null;
        headRefOid?: string | null;
        mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
        mergeStateStatus?: string | null;
        reviewDecision?: string | null;
        reviewThreads?: {
          pageInfo?: GitHubPageInfo | null;
          nodes?: Array<{
            isResolved?: boolean | null;
          } | null> | null;
        } | null;
        statusCheckRollup?: {
          contexts?: {
            pageInfo?: GitHubPageInfo | null;
            nodes?: Array<GitHubCiContextNode | null> | null;
          } | null;
        } | null;
      } | null> | null;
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

interface GitHubRequestPullRequestCopilotReviewMutationResult {
  requestReviews?: {
    pullRequest?: {
      id?: string | null;
      number?: number | null;
      url?: string | null;
    } | null;
    requestedReviewers?: {
      edges?: Array<{
        node?: {
          __typename?: string | null;
          login?: string | null;
        } | null;
      } | null> | null;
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

interface GitHubPullRequestCommentCountRecord extends GitHubPullRequestReference {
  topLevelCommentCount: number;
  reviewCommentCount: number;
}

interface GitHubTrustedPullRequestCommentSource extends GitHubPullRequestReference {
  kind: 'top_level' | 'review';
}

function canonicalizeGitHubPullRequestCommentCounts(
  records: GitHubPullRequestCommentCountRecord[]
): GitHubPullRequestCommentCountRecord[] {
  return [...records].sort((left, right) =>
    left.repositoryUrl.localeCompare(right.repositoryUrl) || left.number - right.number
  );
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

interface GitHubPullRequestLinkEntityData {
  companyId?: string;
  paperclipProjectId?: string;
  repositoryUrl: string;
  githubPullRequestNumber: number;
  githubPullRequestUrl: string;
  githubPullRequestState: 'open' | 'closed';
  title?: string;
  followThroughAssigneeAgentId?: string;
  followThroughAssigneeUpdatedAt?: string;
  syncedAt: string;
}

interface GitHubPullRequestLinkRecord {
  paperclipIssueId: string;
  externalId?: string;
  createdAt?: string;
  updatedAt?: string;
  title?: string;
  status?: string;
  data: GitHubPullRequestLinkEntityData;
}

interface GitHubProjectPullRequestReviewSummary {
  approvals: number;
  changesRequested: number;
}

interface GitHubProjectPullRequestReviewThreadSummary {
  unresolvedReviewThreads: number;
  copilotUnresolvedReviewThreads: number;
}

interface CachedProjectPullRequestSummary {
  totalOpenPullRequests: number;
  defaultBranchName?: string;
  pullRequests: Record<string, unknown>[];
  metrics: CachedProjectPullRequestMetrics;
}

interface CachedProjectPullRequestPageSeed {
  totalOpenPullRequests: number;
  defaultBranchName?: string;
  pullRequests: Record<string, unknown>[];
  hasNextPage: boolean;
  nextCursor?: string;
}

interface ProjectPullRequestMetrics {
  totalOpenPullRequests: number;
  defaultBranchName?: string;
  mergeablePullRequests: number;
  reviewablePullRequests: number;
  failingPullRequests: number;
}

interface CachedProjectPullRequestMetrics extends ProjectPullRequestMetrics {
  mergeablePullRequestNumbers: number[];
  reviewablePullRequestNumbers: number[];
  failingPullRequestNumbers: number[];
}

interface ProjectPullRequestIssueLookup {
  linkedIssuesByGitHubIssueUrl: Map<string, LinkedPaperclipIssueForPullRequest>;
  fallbackIssuesByPullRequestNumber: Map<number, LinkedPaperclipIssueForPullRequest>;
}

interface GitHubProjectPullRequestsQueryResult {
  repository?: {
    nameWithOwner?: string | null;
    url?: string | null;
    defaultBranchRef?: {
      name?: string | null;
    } | null;
    pullRequests?: {
      totalCount?: number | null;
      pageInfo?: GitHubPageInfo | null;
      nodes?: Array<{
        id?: string | null;
        number?: number | null;
        title?: string | null;
        url?: string | null;
        state?: 'OPEN' | 'CLOSED' | 'MERGED' | null;
        mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
        mergeStateStatus?: string | null;
        reviewDecision?: string | null;
        createdAt?: string | null;
        updatedAt?: string | null;
        baseRefName?: string | null;
        headRefName?: string | null;
        headRepositoryOwner?: {
          login?: string | null;
        } | null;
        changedFiles?: number | null;
        commits?: {
          totalCount?: number | null;
        } | null;
        author?: {
          login?: string | null;
          url?: string | null;
          avatarUrl?: string | null;
        } | null;
        labels?: {
          nodes?: Array<{
            name?: string | null;
            color?: string | null;
          } | null> | null;
        } | null;
        comments?: {
          totalCount?: number | null;
        } | null;
        closingIssuesReferences?: {
          nodes?: Array<{
            number?: number | null;
            url?: string | null;
          } | null> | null;
        } | null;
        reviews?: {
          pageInfo?: GitHubPageInfo | null;
          nodes?: Array<{
            state?: string | null;
            author?: {
              login?: string | null;
            } | null;
          } | null> | null;
        } | null;
        reviewThreads?: {
          totalCount?: number | null;
          pageInfo?: GitHubPageInfo | null;
          nodes?: Array<{
            isResolved?: boolean | null;
            comments?: {
              nodes?: Array<{
                author?: {
                  login?: string | null;
                } | null;
              } | null> | null;
            } | null;
          } | null> | null;
        } | null;
        statusCheckRollup?: {
          contexts?: {
            pageInfo?: GitHubPageInfo | null;
            nodes?: Array<GitHubCiContextNode | null> | null;
          } | null;
        } | null;
      } | null> | null;
    } | null;
  } | null;
}

type GitHubProjectPullRequestSummaryNode = NonNullable<
  NonNullable<
    NonNullable<GitHubProjectPullRequestsQueryResult['repository']>['pullRequests']
  >['nodes']
>[number];

interface GitHubProjectPullRequestMetricsQueryResult {
  repository?: {
    defaultBranchRef?: {
      name?: string | null;
    } | null;
    pullRequests?: {
      totalCount?: number | null;
      pageInfo?: GitHubPageInfo | null;
      nodes?: Array<{
        number?: number | null;
        mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
        mergeStateStatus?: string | null;
        reviewDecision?: string | null;
        baseRefName?: string | null;
        reviews?: {
          pageInfo?: GitHubPageInfo | null;
          nodes?: Array<{
            state?: string | null;
            author?: {
              login?: string | null;
            } | null;
          } | null> | null;
        } | null;
        reviewThreads?: {
          pageInfo?: GitHubPageInfo | null;
          nodes?: Array<{
            isResolved?: boolean | null;
            comments?: {
              nodes?: Array<{
                author?: {
                  login?: string | null;
                } | null;
              } | null> | null;
            } | null;
          } | null> | null;
        } | null;
        statusCheckRollup?: {
          contexts?: {
            pageInfo?: GitHubPageInfo | null;
            nodes?: Array<GitHubCiContextNode | null> | null;
          } | null;
        } | null;
      } | null> | null;
    } | null;
  } | null;
}

interface GitHubProjectPullRequestCountQueryResult {
  repository?: {
    pullRequests?: {
      totalCount?: number | null;
    } | null;
  } | null;
}

interface SyncProcessingFailure {
  error: unknown;
  context: SyncFailureContext;
  occurredAt: string;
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
const GITHUB_REPOSITORY_MAINTAINER_WARMUP_CONCURRENCY = 4;
const GITHUB_REPOSITORY_MAINTAINER_ROLE_NAMES = new Set(['admin', 'maintain']);
const GITHUB_REPOSITORY_TRUSTED_AUTHOR_ASSOCIATIONS = new Set(['collaborator', 'member', 'owner']);
const ACTION_REQUIRED_GITHUB_PULL_REQUEST_MERGE_STATE_STATUSES = new Set<GitHubPullRequestMergeStateStatus>([
  'behind',
  'blocked',
  'dirty',
  'draft',
  'unstable'
]);
const REVIEW_READY_GITHUB_PULL_REQUEST_MERGE_STATE_STATUSES = new Set<GitHubPullRequestMergeStateStatus>([
  'clean',
  'has_hooks'
]);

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

const GITHUB_PULL_REQUEST_REVIEW_THREADS_QUERY = `
  query GitHubPullRequestReviewThreads($owner: String!, $repo: String!, $pullRequestNumber: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $pullRequestNumber) {
        reviewThreads(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            isResolved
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

const GITHUB_REPOSITORY_OPEN_ISSUE_LINKED_PULL_REQUESTS_QUERY = `
  query GitHubRepositoryOpenIssueLinkedPullRequests($owner: String!, $repo: String!, $after: String) {
    repository(owner: $owner, name: $repo) {
      issues(first: 100, after: $after, states: [OPEN]) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          number
          closedByPullRequestsReferences(first: 20, includeClosedPrs: true) {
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
  }
`;

const GITHUB_REPOSITORY_OPEN_PULL_REQUEST_STATUSES_QUERY = `
  query GitHubRepositoryOpenPullRequestStatuses($owner: String!, $repo: String!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequests(first: 100, after: $after, states: [OPEN]) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          number
          headRefOid
          mergeable
          mergeStateStatus
          reviewDecision
          reviewThreads(first: 100) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              isResolved
            }
          }
          statusCheckRollup {
            contexts(first: 100) {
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
  }
`;

const GITHUB_PROJECT_PULL_REQUEST_BASE_FIELDS = `
          id
          number
          title
          url
          state
          mergeable
          mergeStateStatus
          reviewDecision
          createdAt
          updatedAt
          baseRefName
          headRefName
          headRepositoryOwner {
            login
          }
          changedFiles
          commits {
            totalCount
          }
          author {
            login
            url
            avatarUrl
          }
          labels(first: 20) {
            nodes {
              name
              color
            }
          }
          comments {
            totalCount
          }
          closingIssuesReferences(first: 10) {
            nodes {
              number
              url
            }
          }
`;

const GITHUB_PROJECT_PULL_REQUEST_INSIGHT_FIELDS = `
          reviews(first: 100) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              state
              author {
                login
              }
            }
          }
          reviewThreads(first: 100) {
            totalCount
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              isResolved
              comments(first: 1) {
                nodes {
                  author {
                    login
                  }
                }
              }
            }
          }
          statusCheckRollup {
            contexts(first: 100) {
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
`;

const GITHUB_PROJECT_PULL_REQUEST_SUMMARY_FIELDS =
  `${GITHUB_PROJECT_PULL_REQUEST_BASE_FIELDS}${GITHUB_PROJECT_PULL_REQUEST_INSIGHT_FIELDS}`;

const GITHUB_PROJECT_PULL_REQUEST_METRICS_FIELDS = `
          number
          mergeable
          mergeStateStatus
          reviewDecision
          baseRefName
          reviews(first: 100) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              state
              author {
                login
              }
            }
          }
          reviewThreads(first: 100) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              isResolved
              comments(first: 1) {
                nodes {
                  author {
                    login
                  }
                }
              }
            }
          }
          statusCheckRollup {
            contexts(first: 100) {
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
`;

const GITHUB_PROJECT_PULL_REQUESTS_QUERY = `
  query GitHubProjectPullRequests($owner: String!, $repo: String!, $after: String, $first: Int!) {
    repository(owner: $owner, name: $repo) {
      nameWithOwner
      url
      defaultBranchRef {
        name
      }
      pullRequests(first: $first, after: $after, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
${GITHUB_PROJECT_PULL_REQUEST_SUMMARY_FIELDS}
        }
      }
    }
  }
`;

const GITHUB_PROJECT_PULL_REQUEST_METRICS_QUERY = `
  query GitHubProjectPullRequestMetrics($owner: String!, $repo: String!, $after: String, $first: Int!) {
    repository(owner: $owner, name: $repo) {
      defaultBranchRef {
        name
      }
      pullRequests(first: $first, after: $after, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
        totalCount
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
${GITHUB_PROJECT_PULL_REQUEST_METRICS_FIELDS}
        }
      }
    }
  }
`;

function buildGitHubProjectPullRequestByNumberAlias(pullRequestNumber: number): string {
  return `pr_${Math.max(1, Math.floor(pullRequestNumber))}`;
}

function buildGitHubProjectPullRequestsByNumberQuery(pullRequestNumbers: number[]): string {
  const normalizedNumbers = [
    ...new Set(
      pullRequestNumbers
        .map((value) => Math.floor(value))
        .filter((value) => Number.isFinite(value) && value > 0)
    )
  ];
  if (normalizedNumbers.length === 0) {
    throw new Error('At least one pull request number is required.');
  }

  const selections = normalizedNumbers.map((pullRequestNumber) => `
      ${buildGitHubProjectPullRequestByNumberAlias(pullRequestNumber)}: pullRequest(number: ${pullRequestNumber}) {
${GITHUB_PROJECT_PULL_REQUEST_BASE_FIELDS}
      }`
  ).join('\n');

  return `
    query GitHubProjectPullRequestsByNumber($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) {
${selections}
      }
    }
  `;
}

const GITHUB_PROJECT_OPEN_PULL_REQUEST_COUNT_QUERY = `
  query GitHubProjectOpenPullRequestCount($owner: String!, $repo: String!) {
    repository(owner: $owner, name: $repo) {
      pullRequests(first: 1, states: [OPEN]) {
        totalCount
      }
    }
  }
`;

const GITHUB_PULL_REQUEST_CLOSING_ISSUES_QUERY = `
  query GitHubPullRequestClosingIssues($owner: String!, $repo: String!, $pullRequestNumber: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $pullRequestNumber) {
        closingIssuesReferences(first: 10) {
          nodes {
            number
            url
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

const GITHUB_REQUEST_PULL_REQUEST_COPILOT_REVIEW_MUTATION = `
  mutation GitHubRequestPullRequestCopilotReview($pullRequestId: ID!, $botLogins: [String!]!) {
    requestReviews(input: {
      pullRequestId: $pullRequestId
      botLogins: $botLogins
    }) {
      pullRequest {
        id
        number
        url
      }
      requestedReviewers(first: 10) {
        edges {
          node {
            __typename
            ... on Bot {
              login
            }
          }
        }
      }
    }
  }
`;

const DEFAULT_SETTINGS: GitHubSyncSettings = {
  mappings: [],
  syncState: {
    status: 'idle'
  },
  scheduleFrequencyMinutes: DEFAULT_SCHEDULE_FREQUENCY_MINUTES
};

const PAPERCLIP_ISSUE_STATUSES: PaperclipIssueStatus[] = [
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'blocked',
  'cancelled'
];

const DEFAULT_ADVANCED_SETTINGS: GitHubSyncAdvancedSettings = {
  defaultStatus: DEFAULT_IMPORTED_ISSUE_STATUS,
  ignoredIssueAuthorUsernames: DEFAULT_IGNORED_GITHUB_ISSUE_USERNAMES
};

function createMappingId(index: number): string {
  return `mapping-${index + 1}`;
}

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

function createIdleSyncState(): SyncRunState {
  return {
    status: 'idle'
  };
}

function createCancelledSyncState(params: {
  message: string;
  trigger: 'manual' | 'schedule' | 'retry';
  syncedIssuesCount: number;
  createdIssuesCount: number;
  skippedIssuesCount: number;
  erroredIssuesCount?: number;
  progress?: SyncProgressState;
}): SyncRunState {
  const { message, trigger, syncedIssuesCount, createdIssuesCount, skippedIssuesCount, erroredIssuesCount, progress } = params;

  return {
    status: 'cancelled',
    message,
    checkedAt: new Date().toISOString(),
    syncedIssuesCount,
    createdIssuesCount,
    skippedIssuesCount,
    erroredIssuesCount,
    lastRunTrigger: trigger,
    ...(progress ? { progress: normalizeSyncProgress(progress) } : {})
  };
}

interface GitHubPullRequestClosingIssuesQueryResult {
  repository?: {
    pullRequest?: {
      closingIssuesReferences?: {
        nodes?: Array<{
          number?: number | null;
          url?: string | null;
        } | null> | null;
      } | null;
    } | null;
  } | null;
}

function formatGitHubIssueCountLabel(count: number): string {
  const normalizedCount = Math.max(0, Math.floor(count));
  return `${normalizedCount} GitHub ${normalizedCount === 1 ? 'issue' : 'issues'}`;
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

function getErrorCause(error: unknown): unknown {
  if (!error || typeof error !== 'object' || !('cause' in error)) {
    return undefined;
  }

  return (error as { cause?: unknown }).cause;
}

function getErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.trim() ? code.trim() : undefined;
}

function getErrorDiagnosticMessage(error: unknown): string {
  const primaryMessage = getErrorMessage(error).trim();
  const cause = getErrorCause(error);
  const causeMessage = cause ? getErrorMessage(cause).trim() : '';
  const errorCode = getErrorCode(error);
  const causeCode = cause ? getErrorCode(cause) : undefined;
  const code = errorCode ?? causeCode;
  const parts = [primaryMessage || String(error)];

  if (causeMessage && causeMessage !== primaryMessage) {
    parts.push(`cause: ${causeMessage}`);
  }

  if (code) {
    parts.push(`code: ${code}`);
  }

  return parts.join(' | ');
}

function formatPaperclipApiFetchErrorMessage(error: unknown, url: string, init?: RequestInit): string {
  const method = typeof init?.method === 'string' && init.method.trim()
    ? init.method.trim().toUpperCase()
    : 'GET';
  return `Paperclip API fetch failed (${method} ${url}): ${getErrorDiagnosticMessage(error)}`;
}

function isPaperclipLabelSyncError(error: unknown): error is PaperclipLabelSyncError {
  return error instanceof PaperclipLabelSyncError;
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

  if (context.syncTrigger) {
    metadata.syncTrigger = context.syncTrigger;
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

function createGitHubOctokit(
  ctx: Pick<PluginSetupContext, 'logger'>,
  token: string,
  context: GitHubOctokitLogContext = {}
): Octokit {
  const octokit = new Octokit({
    auth: token,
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

  if (context.logFailures === false) {
    return octokit;
  }

  octokit.hook.wrap('request', async (request, options) => {
    const start = Date.now();
    const requestOptions = octokit.request.endpoint.parse(options);

    try {
      return await request(options);
    } catch (error) {
      const responseMessage = getErrorResponseDataMessage(error);
      ctx.logger.warn('GitHub API request failed.', {
        ...buildGitHubOctokitLogMetadata(context),
        method: requestOptions.method,
        path: getGitHubOctokitRequestPath(requestOptions.url, options.baseUrl),
        status: getErrorStatus(error) ?? null,
        requestId: getGitHubRequestId(error) ?? null,
        durationMs: Date.now() - start,
        error: getErrorMessage(error),
        ...(responseMessage ? { responseMessage } : {})
      });
      throw error;
    }
  });

  return octokit;
}

function getErrorResponseDataErrors(error: unknown): unknown[] {
  if (!error || typeof error !== 'object' || !('response' in error)) {
    return [];
  }

  const response = (error as { response?: unknown }).response;
  if (!response || typeof response !== 'object' || !('data' in response)) {
    return [];
  }

  const data = (response as { data?: unknown }).data;
  if (!data || typeof data !== 'object' || !('errors' in data)) {
    return [];
  }

  const errors = (data as { errors?: unknown }).errors;
  return Array.isArray(errors) ? errors : [];
}

function getGitHubValidationErrorSummary(error: unknown): string | undefined {
  const entries = getErrorResponseDataErrors(error);
  if (entries.length === 0) {
    return undefined;
  }

  const summaries = new Set<string>();

  for (const entry of entries) {
    if (typeof entry === 'string' && entry.trim()) {
      summaries.add(entry.trim());
      continue;
    }

    if (!entry || typeof entry !== 'object') {
      continue;
    }

    const explicitMessage =
      'message' in entry && typeof (entry as { message?: unknown }).message === 'string'
        ? (entry as { message: string }).message.trim()
        : '';
    if (explicitMessage) {
      summaries.add(explicitMessage);
      continue;
    }

    const resource =
      'resource' in entry && typeof (entry as { resource?: unknown }).resource === 'string'
        ? (entry as { resource: string }).resource.trim()
        : '';
    const field =
      'field' in entry && typeof (entry as { field?: unknown }).field === 'string'
        ? (entry as { field: string }).field.trim()
        : '';
    const code =
      'code' in entry && typeof (entry as { code?: unknown }).code === 'string'
        ? (entry as { code: string }).code.trim().replace(/_/g, ' ')
        : '';

    const parts = [
      resource ? resource.replace(/([a-z])([A-Z])/g, '$1 $2') : '',
      field ? `field "${field}"` : '',
      code
    ].filter(Boolean);

    if (parts.length > 0) {
      summaries.add(parts.join(' '));
    }
  }

  return summaries.size > 0 ? [...summaries].join('; ') : undefined;
}

function formatGitHubPermissionsHeader(value: string | undefined): string | undefined {
  if (!value?.trim()) {
    return undefined;
  }

  const parts = value
    .replace(/;/g, ',')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [name, level] = entry.split('=').map((part) => part.trim());
      if (!name) {
        return '';
      }

      const normalizedName = name.replace(/_/g, ' ');
      return level ? `${normalizedName}: ${level}` : normalizedName;
    })
    .filter(Boolean);

  return parts.length > 0 ? parts.join(', ') : undefined;
}

function getAcceptedGitHubPermissionsSummary(error: unknown): string | undefined {
  const headers = getErrorResponseHeaders(error);
  return (
    formatGitHubPermissionsHeader(headers['x-accepted-github-permissions'])
    ?? formatGitHubPermissionsHeader(headers['x-accepted-oauth-scopes'])
  );
}

function buildGitHubPullRequestWriteActionError(params: {
  action: 'comment' | 'review' | 'update_branch';
  error: unknown;
  repositoryLabel: string;
  reviewType?: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  body?: string;
}): Error {
  const rateLimitPause = getGitHubRateLimitPauseDetails(params.error);
  if (rateLimitPause) {
    const resourceLabel = formatGitHubRateLimitResource(rateLimitPause.resource) ?? 'GitHub API';
    return new Error(`${resourceLabel} rate limit reached. Wait until ${formatUtcTimestamp(rateLimitPause.resetAt)} before retrying.`);
  }

  const actionLabel =
    params.action === 'comment'
      ? 'comment'
      : params.action === 'review'
        ? 'review'
        : 'branch update';
  const rawMessage = getErrorMessage(params.error).trim();
  const responseMessage = getErrorResponseDataMessage(params.error);
  const validationSummary = getGitHubValidationErrorSummary(params.error);
  const permissionsSummary = getAcceptedGitHubPermissionsSummary(params.error);
  const status = getErrorStatus(params.error);
  const combinedMessage = [rawMessage, responseMessage]
    .filter((value): value is string => Boolean(value?.trim()))
    .join(' ')
    .toLowerCase();

  if (
    params.action === 'review'
    && params.reviewType === 'REQUEST_CHANGES'
    && !params.body?.trim()
    && status === 422
  ) {
    return new Error('Add a review summary before requesting changes. GitHub requires a comment for this action.');
  }

  if (
    (status === 403 || status === 404)
    && (combinedMessage.includes('resource not accessible') || combinedMessage.includes('not accessible by'))
  ) {
    const requiredAccess = params.action === 'comment' ? 'Issues: write' : 'Pull requests: write';
    const permissionSuffix = permissionsSummary ? ` GitHub reported required permissions: ${permissionsSummary}.` : '';
    return new Error(
      `GitHub rejected this ${actionLabel} because the configured token cannot write to ${params.repositoryLabel}. `
      + `Reconnect a token with ${requiredAccess} access and repository visibility for this repo, then retry.${permissionSuffix}`
    );
  }

  if (params.action === 'update_branch' && status === 422) {
    if (
      combinedMessage.includes('expected head sha')
      || validationSummary?.toLowerCase().includes('expected_head_sha')
    ) {
      return new Error('This pull request changed while the branch update was being requested. Refresh the queue and try again.');
    }

    if (combinedMessage.includes('merge conflict') || combinedMessage.includes('conflict')) {
      return new Error('This pull request needs conflict resolution before it can be updated with the base branch.');
    }
  }

  if (responseMessage === 'Validation Failed' && validationSummary) {
    return new Error(`GitHub rejected this ${actionLabel}: ${validationSummary}.`);
  }

  if (responseMessage && responseMessage !== rawMessage) {
    const validationSuffix = validationSummary ? ` ${validationSummary}.` : '';
    return new Error(`GitHub rejected this ${actionLabel}: ${responseMessage}.${validationSuffix}`);
  }

  if (validationSummary) {
    return new Error(`GitHub rejected this ${actionLabel}: ${validationSummary}.`);
  }

  if (rawMessage) {
    return new Error(rawMessage);
  }

  return new Error(`GitHub rejected this ${actionLabel}.`);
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

function buildGitHubRepositoryTokenCapabilityAuditCacheKey(
  repository: ParsedRepositoryReference,
  samplePullRequestNumber?: number
): string {
  return `${repository.url.toLowerCase()}::${typeof samplePullRequestNumber === 'number' ? samplePullRequestNumber : 'none'}`;
}

function clearGitHubRepositoryTokenCapabilityAudits(): void {
  activeGitHubRepositoryTokenCapabilityAuditCache.clear();
  activeGitHubRepositoryTokenCapabilityAuditPromiseCache.clear();
}

function getGitHubCapabilityMissingPermissionLabel(capability:
  | 'comment'
  | 'review'
  | 'close'
  | 'update_branch'
  | 'merge'
  | 'rerun_ci'
): string {
  switch (capability) {
    case 'comment':
      return 'Issues: write or Pull requests: write';
    case 'review':
    case 'close':
    case 'update_branch':
      return 'Pull requests: write';
    case 'merge':
      return 'Contents: write';
    case 'rerun_ci':
      return 'Checks: write';
  }
}

function classifyGitHubCapabilityProbeError(
  error: unknown,
  options: {
    grantedStatuses?: number[];
    allowNotFoundAsGranted?: boolean;
  } = {}
): 'granted' | 'missing' | 'unknown' {
  const status = getErrorStatus(error);
  if (status && options.grantedStatuses?.includes(status)) {
    return 'granted';
  }

  if (status === 404 && options.allowNotFoundAsGranted) {
    return 'granted';
  }

  if (status === 401 || status === 403 || status === 404) {
    return 'missing';
  }

  return 'unknown';
}

function buildGitHubRepositoryTokenCapabilityAudit(params: {
  repository: ParsedRepositoryReference;
  samplePullRequestNumber?: number;
  canComment: boolean;
  canReview: boolean;
  canClose: boolean;
  canUpdateBranch: boolean;
  canMerge: boolean;
  canRerunCi: boolean;
  missingPermissions: string[];
  warnings?: string[];
}): GitHubRepositoryTokenCapabilityAudit {
  const warnings = [...new Set((params.warnings ?? []).map((warning) => warning.trim()).filter(Boolean))];
  return {
    repositoryUrl: params.repository.url,
    repositoryLabel: formatRepositoryLabel(params.repository),
    checkedAt: new Date().toISOString(),
    status:
      params.missingPermissions.length > 0
        ? 'missing_permissions'
        : warnings.length > 0
          ? 'unverifiable'
          : 'verified',
    ...(typeof params.samplePullRequestNumber === 'number' ? { samplePullRequestNumber: params.samplePullRequestNumber } : {}),
    canComment: params.canComment,
    canReview: params.canReview,
    canClose: params.canClose,
    canUpdateBranch: params.canUpdateBranch,
    canMerge: params.canMerge,
    canRerunCi: params.canRerunCi,
    missingPermissions: [...new Set(params.missingPermissions)].sort((left, right) => left.localeCompare(right)),
    warnings
  };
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

function getPaperclipBoardApiTokenRefConfigPath(companyId: string): string {
  return `paperclipBoardApiTokenRefs.${companyId}`;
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
async function resolvePluginSecret(
  ctx: PluginSetupContext,
  secretId: string,
  options: { companyId?: string; configPath?: string } = {}
): Promise<string> {
  const companyId = normalizeCompanyId(options.companyId);
  return ctx.secrets.resolve(toSecretRefBinding(secretId), {
    ...(companyId ? { companyId } : {}),
    ...(options.configPath ? { configPath: options.configPath } : {})
  });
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

interface GitHubWebhookCompany {
  companyId: string;
  appSlug?: string;
  routes: GitHubEventRoute[];
}

/**
 * Finds the companies that use the App installation the delivery came from and whose webhook
 * secret verifies the delivery's signature. The installation id only selects which secrets to try;
 * nothing in the payload is trusted until a signature matches.
 */
async function resolveVerifiedGitHubWebhookCompanies(
  ctx: PluginSetupContext,
  installationId: number,
  rawBody: string,
  signature: string
): Promise<{ companies: GitHubWebhookCompany[]; candidates: number }> {
  const config = await getResolvedConfig(ctx);
  const candidates = Object.entries(config.githubAppsByCompanyId ?? {})
    .filter(([, app]) => app.installationId === installationId)
    .map(([companyId, app]) => ({ companyId, app }));

  const companies: GitHubWebhookCompany[] = [];
  for (const { companyId, app } of candidates) {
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
        routes: config.githubEventRoutesByCompanyId?.[companyId] ?? []
      });
    }
  }

  return { companies, candidates: candidates.length };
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
  const checkRuns: Awaited<ReturnType<typeof octokit.rest.checks.listForRef>>['data']['check_runs'] = [];
  for (let page = 1; page <= GITHUB_WEBHOOK_CHECK_RUN_PAGE_LIMIT; page += 1) {
    const { data } = await octokit.rest.checks.listForRef({
      owner: repository.owner,
      repo: repository.repo,
      ref: ci.headSha,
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
  const summaries: GitHubCheckRunSummary[] = checkRuns.map((run) => ({
    name: run.name,
    status: run.status,
    conclusion: run.conclusion,
    appSlug: run.app?.slug ?? undefined
  }));
  if (!isGitHubCiFinished(summaries, company.appSlug)) {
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

  const conclusion = summarizeGitHubCiConclusion(summaries, company.appSlug);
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
      subjects.push({ ...subject, event: 'ci_completed', ci: { conclusion, source: ci.source } });
    }
  }
  return subjects;
}

/**
 * Handles one GitHub App webhook delivery: verify it, work out what it is about, and wake the
 * agent of every matching route once. Throwing makes the host record a failed delivery, which
 * GitHub shows on the App's delivery log, so only signature and configuration problems throw.
 */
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

  const ci = describeGitHubCiCompletion(headers.event, payload);
  const directSubject = ci ? undefined : describeGitHubEvent(headers.event, payload);
  if (!ci && !directSubject) {
    return;
  }

  for (const company of companies) {
    const routes = company.routes.filter((route) => (ci ? route.event === 'ci_completed' : route.event !== 'ci_completed'));
    if (routes.length === 0) {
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
      continue;
    }

    for (const subject of subjects) {
      for (const route of matchGitHubEventRoutes(routes, subject, { appSlug: company.appSlug })) {
        const key = `${company.companyId}|${getGitHubWakeDedupeKey(route, subject, headers.deliveryId || input.requestId)}`;
        if (!await claimGitHubWebhookWake(ctx, key)) {
          continue;
        }
        try {
          const { runId } = await ctx.agents.invoke(route.agentId, company.companyId, {
            prompt: renderGitHubEventPrompt(route, subject),
            reason: `github:${subject.event}.${subject.action}`
          });
          ctx.logger.info('GitHub event woke an agent.', {
            companyId: company.companyId,
            route: route.id,
            agentId: route.agentId,
            repository: subject.repository,
            number: subject.number,
            event: `${subject.event}.${subject.action}`,
            runId
          });
        } catch (error) {
          ctx.logger.warn('GitHub event matched a route but the agent could not be woken.', {
            companyId: company.companyId,
            route: route.id,
            agentId: route.agentId,
            error: getErrorMessage(error)
          });
        }
      }
    }
  }
}

const githubAppInstallationTokenCache = new GitHubInstallationTokenCache((input, init) => fetch(input, init));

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
    throw new Error('The saved GitHub App private key is not a valid RSA private key. Save the App credentials again in GitHub Sync settings.');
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

function normalizePaperclipBoardApiTokensByCompanyId(value: unknown): PaperclipBoardApiTokensByCompanyId | undefined {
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

function isGitHubRateLimitError(error: unknown): boolean {
  return getGitHubRateLimitPauseDetails(error) !== null;
}

function getActiveGitHubRateLimitPause(
  syncState: SyncRunState,
  referenceTimeMs = Date.now()
): GitHubRateLimitPauseDetails | null {
  if (syncState.status !== 'error') {
    return null;
  }

  const resetAt = syncState.errorDetails?.rateLimitResetAt?.trim();
  if (!resetAt) {
    return null;
  }

  const resetTimeMs = Date.parse(resetAt);
  if (!Number.isFinite(resetTimeMs) || resetTimeMs <= referenceTimeMs) {
    return null;
  }

  return {
    resetAt,
    ...(syncState.errorDetails?.rateLimitResource ? { resource: syncState.errorDetails.rateLimitResource } : {})
  };
}

function normalizeSyncFailurePhase(value: unknown): SyncFailurePhase | undefined {
  switch (value) {
    case 'configuration':
    case 'loading_paperclip_labels':
    case 'listing_github_issues':
    case 'building_import_plan':
    case 'importing_issue':
    case 'syncing_labels':
    case 'syncing_description':
    case 'evaluating_github_status':
    case 'updating_paperclip_status':
      return value;
    default:
      return undefined;
  }
}

function normalizeSyncConfigurationIssue(value: unknown): SyncConfigurationIssue | undefined {
  switch (value) {
    case 'missing_token':
    case 'missing_mapping':
    case 'missing_board_access':
      return value;
    default:
      return undefined;
  }
}

function normalizeSyncProgressPhase(value: unknown): SyncProgressPhase | undefined {
  switch (value) {
    case 'preparing':
    case 'importing':
    case 'syncing':
      return value;
    default:
      return undefined;
  }
}

function normalizeSyncProgress(value: unknown): SyncProgressState | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const phase = normalizeSyncProgressPhase(record.phase);
  const totalRepositoryCount =
    typeof record.totalRepositoryCount === 'number' && Number.isFinite(record.totalRepositoryCount)
      ? Math.max(0, Math.floor(record.totalRepositoryCount))
      : undefined;
  const currentRepositoryIndex =
    typeof record.currentRepositoryIndex === 'number' && Number.isFinite(record.currentRepositoryIndex)
      ? Math.max(0, Math.floor(record.currentRepositoryIndex))
      : undefined;
  const currentRepositoryUrl =
    typeof record.currentRepositoryUrl === 'string' && record.currentRepositoryUrl.trim()
      ? getNormalizedMappingRepositoryUrl({
          repositoryUrl: record.currentRepositoryUrl
        })
      : undefined;
  const completedIssueCount =
    typeof record.completedIssueCount === 'number' && Number.isFinite(record.completedIssueCount)
      ? Math.max(0, Math.floor(record.completedIssueCount))
      : undefined;
  const totalIssueCount =
    typeof record.totalIssueCount === 'number' && Number.isFinite(record.totalIssueCount)
      ? Math.max(0, Math.floor(record.totalIssueCount))
      : undefined;
  const currentIssueNumber =
    typeof record.currentIssueNumber === 'number' && Number.isFinite(record.currentIssueNumber)
      ? Math.max(0, Math.floor(record.currentIssueNumber))
      : undefined;
  const detailLabel =
    typeof record.detailLabel === 'string' && record.detailLabel.trim() ? record.detailLabel.trim() : undefined;

  if (
    phase === undefined &&
    totalRepositoryCount === undefined &&
    currentRepositoryIndex === undefined &&
    currentRepositoryUrl === undefined &&
    completedIssueCount === undefined &&
    totalIssueCount === undefined &&
    currentIssueNumber === undefined &&
    detailLabel === undefined
  ) {
    return undefined;
  }

  return {
    ...(phase ? { phase } : {}),
    ...(totalRepositoryCount !== undefined ? { totalRepositoryCount } : {}),
    ...(currentRepositoryIndex !== undefined ? { currentRepositoryIndex } : {}),
    ...(currentRepositoryUrl ? { currentRepositoryUrl } : {}),
    ...(completedIssueCount !== undefined ? { completedIssueCount } : {}),
    ...(totalIssueCount !== undefined ? { totalIssueCount } : {}),
    ...(currentIssueNumber !== undefined ? { currentIssueNumber } : {}),
    ...(detailLabel ? { detailLabel } : {})
  };
}

function normalizeSyncErrorDetails(value: unknown): SyncErrorDetails | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const phase = normalizeSyncFailurePhase(record.phase);
  const configurationIssue = normalizeSyncConfigurationIssue(record.configurationIssue);
  const repositoryUrl =
    typeof record.repositoryUrl === 'string' && record.repositoryUrl.trim()
      ? getNormalizedMappingRepositoryUrl({
          repositoryUrl: record.repositoryUrl
        })
      : undefined;
  const githubIssueNumber =
    typeof record.githubIssueNumber === 'number' && record.githubIssueNumber > 0
      ? Math.floor(record.githubIssueNumber)
      : undefined;
  const rawMessage =
    typeof record.rawMessage === 'string' && record.rawMessage.trim() ? record.rawMessage.trim() : undefined;
  const suggestedAction =
    typeof record.suggestedAction === 'string' && record.suggestedAction.trim()
      ? record.suggestedAction.trim()
      : undefined;
  const rateLimitResetAt =
    typeof record.rateLimitResetAt === 'string' && record.rateLimitResetAt.trim()
      ? record.rateLimitResetAt.trim()
      : undefined;
  const rateLimitResource =
    typeof record.rateLimitResource === 'string' && record.rateLimitResource.trim()
      ? record.rateLimitResource.trim().toLowerCase()
      : undefined;

  if (
    !phase &&
    !configurationIssue &&
    !repositoryUrl &&
    githubIssueNumber === undefined &&
    !rawMessage &&
    !suggestedAction &&
    !rateLimitResetAt &&
    !rateLimitResource
  ) {
    return undefined;
  }

  return {
    ...(phase ? { phase } : {}),
    ...(configurationIssue ? { configurationIssue } : {}),
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(githubIssueNumber !== undefined ? { githubIssueNumber } : {}),
    ...(rawMessage ? { rawMessage } : {}),
    ...(suggestedAction ? { suggestedAction } : {}),
    ...(rateLimitResetAt ? { rateLimitResetAt } : {}),
    ...(rateLimitResource ? { rateLimitResource } : {})
  };
}

function normalizeSyncFailureLogEntry(value: unknown): SyncFailureLogEntry | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const details = normalizeSyncErrorDetails(record);
  const message =
    typeof record.message === 'string' && record.message.trim() ? record.message.trim() : undefined;
  const occurredAt =
    typeof record.occurredAt === 'string' && record.occurredAt.trim() ? record.occurredAt.trim() : undefined;

  if (!message || !occurredAt) {
    return undefined;
  }

  return {
    message,
    occurredAt,
    ...(details ?? {})
  };
}

function normalizeSyncFailureLogEntries(value: unknown): SyncFailureLogEntry[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const entries = value
    .map((entry) => normalizeSyncFailureLogEntry(entry))
    .filter((entry): entry is SyncFailureLogEntry => entry !== undefined)
    .slice(-MAX_SYNC_FAILURE_LOG_ENTRIES);

  return entries.length > 0 ? entries : undefined;
}

function formatSyncFailurePhase(phase?: SyncFailurePhase): string {
  switch (phase) {
    case 'configuration':
      return 'checking sync configuration';
    case 'loading_paperclip_labels':
      return 'loading Paperclip labels';
    case 'listing_github_issues':
      return 'listing GitHub issues';
    case 'building_import_plan':
      return 'building the GitHub import plan';
    case 'importing_issue':
      return 'importing a GitHub issue';
    case 'syncing_labels':
      return 'syncing issue labels';
    case 'syncing_description':
      return 'syncing issue descriptions';
    case 'evaluating_github_status':
      return 'checking GitHub review and CI status';
    case 'updating_paperclip_status':
      return 'updating Paperclip issue status';
    default:
      return 'processing the sync';
  }
}

function formatRepositoryForSyncFailure(repositoryUrl?: string): string | undefined {
  if (!repositoryUrl) {
    return undefined;
  }

  const parsed = parseRepositoryReference(repositoryUrl);
  if (parsed) {
    return `${parsed.owner}/${parsed.repo}`;
  }

  return repositoryUrl.trim() || undefined;
}

function buildSyncFailureMessage(error: unknown, context: SyncFailureContext): string {
  const rawMessage = getErrorMessage(error).trim();
  const repositoryLabel = formatRepositoryForSyncFailure(context.repositoryUrl);
  const phaseLabel = formatSyncFailurePhase(context.phase);
  const rateLimitPause = getGitHubRateLimitPauseDetails(error);

  if (rateLimitPause) {
    const resourceLabel = formatGitHubRateLimitResource(rateLimitPause.resource);
    const prefix = resourceLabel ? `${resourceLabel} rate limit reached` : 'GitHub API rate limit reached';
    const resetLabel = formatUtcTimestamp(rateLimitPause.resetAt);

    if (repositoryLabel && context.githubIssueNumber !== undefined) {
      return `${prefix} while ${phaseLabel} for ${repositoryLabel} issue #${context.githubIssueNumber}. Sync paused until ${resetLabel}.`;
    }

    if (repositoryLabel) {
      return `${prefix} while ${phaseLabel} for ${repositoryLabel}. Sync paused until ${resetLabel}.`;
    }

    if (context.githubIssueNumber !== undefined) {
      return `${prefix} while ${phaseLabel} for GitHub issue #${context.githubIssueNumber}. Sync paused until ${resetLabel}.`;
    }

    if (context.phase) {
      return `${prefix} while ${phaseLabel}. Sync paused until ${resetLabel}.`;
    }

    return `${prefix}. Sync paused until ${resetLabel}.`;
  }

  if (!repositoryLabel && context.githubIssueNumber === undefined && !context.phase) {
    return rawMessage;
  }

  if (isPaperclipLabelSyncError(error)) {
    if (repositoryLabel && context.githubIssueNumber !== undefined) {
      return `Sync failed while ${phaseLabel} for ${repositoryLabel} issue #${context.githubIssueNumber}. ${rawMessage}`;
    }

    if (repositoryLabel) {
      return `Sync failed while ${phaseLabel} for ${repositoryLabel}. ${rawMessage}`;
    }

    if (context.githubIssueNumber !== undefined) {
      return `Sync failed while ${phaseLabel} for GitHub issue #${context.githubIssueNumber}. ${rawMessage}`;
    }

    return `Sync failed while ${phaseLabel}. ${rawMessage}`;
  }

  if (repositoryLabel && context.githubIssueNumber !== undefined) {
    return `Sync failed while ${phaseLabel} for ${repositoryLabel} issue #${context.githubIssueNumber}.`;
  }

  if (repositoryLabel) {
    return `Sync failed while ${phaseLabel} for ${repositoryLabel}.`;
  }

  if (context.githubIssueNumber !== undefined) {
    return `Sync failed while ${phaseLabel} for GitHub issue #${context.githubIssueNumber}.`;
  }

  return `Sync failed while ${phaseLabel}.`;
}

function buildRecoverableSyncFailureMessage(
  error: unknown,
  context: SyncFailureContext,
  failureCount: number
): string {
  const baseMessage = buildSyncFailureMessage(error, context);
  if (failureCount <= 1) {
    return baseMessage;
  }

  return `${baseMessage} ${failureCount - 1} additional issue failure${failureCount - 1 === 1 ? '' : 's'} also occurred, but the rest of the sync continued.`;
}

function getSyncFailureSuggestedAction(error: unknown, context: SyncFailureContext): string | undefined {
  const rateLimitPause = getGitHubRateLimitPauseDetails(error);
  if (rateLimitPause) {
    return `GitHub rate limiting paused the sync. Wait until ${formatUtcTimestamp(rateLimitPause.resetAt)} before retrying.`;
  }

  if (isPaperclipLabelSyncError(error)) {
    if (error.requiresAuthentication || error.status === 401 || error.status === 403) {
      return 'The worker could not reuse the board login session for the Paperclip label API. Connect Paperclip board access in settings, or set Worker Paperclip API URL to a worker-accessible Paperclip API origin, then retry sync.';
    }

    if (error.paperclipApiBaseUrl) {
      return `Confirm that the Paperclip label API at ${error.paperclipApiBaseUrl} is reachable from the plugin worker and returns JSON, then retry sync.`;
    }

    return 'Set Worker Paperclip API URL to a worker-accessible Paperclip API origin, then retry sync.';
  }

  const rawMessage = getErrorMessage(error).trim().toLowerCase();

  if (rawMessage.includes('could not resolve to a pullrequest')) {
    return 'Open the linked GitHub issue and confirm its linked pull requests still exist, then run sync again.';
  }

  if (rawMessage.includes('resource not accessible')) {
    return 'The configured GitHub token could not access part of this repository. Revalidate the token scopes in settings, then retry.';
  }

  switch (context.phase) {
    case 'configuration':
      return 'Open settings, validate the GitHub token, and save at least one repository mapping before retrying.';
    case 'loading_paperclip_labels':
      return 'Retry sync. If this keeps failing, confirm the mapped Paperclip company and label API are available.';
    case 'listing_github_issues':
      return 'Check that the mapped repository still exists and that the configured GitHub token can read its issues.';
    case 'building_import_plan':
      return 'Retry sync. If it keeps failing, open the repository on GitHub and confirm its issues are still accessible.';
    case 'importing_issue':
      return 'Open the GitHub issue on GitHub and confirm its title and body can still be read.';
    case 'syncing_labels':
      return 'Retry sync. If it keeps failing, confirm the Paperclip issue still exists and that GitHub labels are available.';
    case 'syncing_description':
      return 'Retry sync. If it keeps failing, confirm the Paperclip issue still exists and can still be updated.';
    case 'evaluating_github_status':
      return 'Open the GitHub issue and its linked pull requests to confirm review threads and CI are still accessible.';
    case 'updating_paperclip_status':
      return 'Retry sync. If it keeps failing, confirm the mapped Paperclip issue still exists and accepts status updates.';
    default:
      return undefined;
  }
}

function buildSyncErrorDetails(error: unknown, context: SyncFailureContext): SyncErrorDetails | undefined {
  const rawMessage = getErrorMessage(error).trim();
  const repositoryUrl = context.repositoryUrl?.trim() ? getNormalizedMappingRepositoryUrl({
    repositoryUrl: context.repositoryUrl
  }) : undefined;
  const suggestedAction = getSyncFailureSuggestedAction(error, context);
  const rateLimitPause = getGitHubRateLimitPauseDetails(error);

  if (
    !context.phase &&
    !repositoryUrl &&
    context.githubIssueNumber === undefined &&
    !rawMessage &&
    !suggestedAction &&
    !rateLimitPause
  ) {
    return undefined;
  }

  return {
    ...(context.phase ? { phase: context.phase } : {}),
    ...(repositoryUrl ? { repositoryUrl } : {}),
    ...(context.githubIssueNumber !== undefined ? { githubIssueNumber: context.githubIssueNumber } : {}),
    ...(rawMessage ? { rawMessage } : {}),
    ...(suggestedAction ? { suggestedAction } : {}),
    ...(rateLimitPause?.resetAt ? { rateLimitResetAt: rateLimitPause.resetAt } : {}),
    ...(rateLimitPause?.resource ? { rateLimitResource: rateLimitPause.resource } : {})
  };
}

function createSyncFailureLogEntry(params: {
  message: string;
  occurredAt?: string;
  errorDetails?: SyncErrorDetails;
}): SyncFailureLogEntry | undefined {
  const message = params.message.trim();
  const occurredAt =
    typeof params.occurredAt === 'string' && params.occurredAt.trim()
      ? params.occurredAt.trim()
      : new Date().toISOString();
  const errorDetails = normalizeSyncErrorDetails(params.errorDetails);

  if (!message) {
    return undefined;
  }

  return {
    message,
    occurredAt,
    ...(errorDetails ?? {})
  };
}

function buildSyncFailureLogEntry(
  error: unknown,
  context: SyncFailureContext,
  occurredAt?: string
): SyncFailureLogEntry | undefined {
  return createSyncFailureLogEntry({
    message: buildSyncFailureMessage(error, context),
    occurredAt,
    errorDetails: buildSyncErrorDetails(error, context)
  });
}

function buildRecentSyncFailureLogEntries(failures: SyncProcessingFailure[]): SyncFailureLogEntry[] | undefined {
  const entries = failures
    .slice(-MAX_SYNC_FAILURE_LOG_ENTRIES)
    .map((failure) => buildSyncFailureLogEntry(failure.error, failure.context, failure.occurredAt))
    .filter((entry): entry is SyncFailureLogEntry => entry !== undefined);

  return entries.length > 0 ? entries : undefined;
}

function appendRecentSyncFailureLogEntry(
  entries: SyncFailureLogEntry[] | undefined,
  entry: SyncFailureLogEntry | undefined
): SyncFailureLogEntry[] | undefined {
  if (!entry) {
    return entries;
  }

  return [...(entries ?? []), entry].slice(-MAX_SYNC_FAILURE_LOG_ENTRIES);
}

function createErrorSyncState(params: {
  message: string;
  trigger: 'manual' | 'schedule' | 'retry';
  syncedIssuesCount: number;
  createdIssuesCount: number;
  skippedIssuesCount: number;
  erroredIssuesCount?: number;
  progress?: SyncProgressState;
  errorDetails?: SyncErrorDetails;
  recentFailures?: SyncFailureLogEntry[];
}): SyncRunState {
  const {
    message,
    trigger,
    syncedIssuesCount,
    createdIssuesCount,
    skippedIssuesCount,
    erroredIssuesCount,
    progress,
    errorDetails,
    recentFailures
  } = params;
  const normalizedRecentFailures = normalizeSyncFailureLogEntries(recentFailures);

  return {
    status: 'error',
    message,
    checkedAt: new Date().toISOString(),
    syncedIssuesCount,
    createdIssuesCount,
    skippedIssuesCount,
    erroredIssuesCount,
    lastRunTrigger: trigger,
    ...(progress ? { progress: normalizeSyncProgress(progress) } : {}),
    ...(errorDetails ? { errorDetails } : {}),
    ...(normalizedRecentFailures ? { recentFailures: normalizedRecentFailures } : {})
  };
}

function createRunningSyncState(
  previous: SyncRunState,
  trigger: 'manual' | 'schedule' | 'retry',
  options: {
    syncedIssuesCount?: number;
    createdIssuesCount?: number;
    skippedIssuesCount?: number;
    erroredIssuesCount?: number;
    progress?: SyncProgressState;
    message?: string;
    cancelRequestedAt?: string;
    recentFailures?: SyncFailureLogEntry[];
  } = {}
): SyncRunState {
  const previousRunningState = previous.status === 'running' ? previous : undefined;
  const nextMessage = options.message ?? previousRunningState?.message ?? RUNNING_SYNC_MESSAGE;
  const nextCancelRequestedAt = options.cancelRequestedAt ?? previousRunningState?.cancelRequestedAt;
  const normalizedRecentFailures = normalizeSyncFailureLogEntries(options.recentFailures);

  return {
    status: 'running',
    message: nextMessage,
    checkedAt: previous.checkedAt,
    syncedIssuesCount: options.syncedIssuesCount ?? 0,
    createdIssuesCount: options.createdIssuesCount ?? 0,
    skippedIssuesCount: options.skippedIssuesCount ?? 0,
    erroredIssuesCount: options.erroredIssuesCount ?? 0,
    lastRunTrigger: trigger,
    ...(nextCancelRequestedAt ? { cancelRequestedAt: nextCancelRequestedAt } : {}),
    ...(options.progress ? { progress: normalizeSyncProgress(options.progress) } : {}),
    ...(normalizedRecentFailures ? { recentFailures: normalizedRecentFailures } : {})
  };
}

function getSyncableMappings(mappings: RepositoryMapping[]): RepositoryMapping[] {
  return mappings.filter((mapping) => mapping.repositoryUrl.trim() && mapping.paperclipProjectId && mapping.companyId);
}

function filterMappingsByCompany(
  mappings: RepositoryMapping[],
  companyId?: string
): RepositoryMapping[] {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return mappings;
  }

  return mappings.filter((mapping) => normalizeCompanyId(mapping.companyId) === normalizedCompanyId);
}

function getSyncableMappingsForTarget(
  mappings: RepositoryMapping[],
  target?: ResolvedSyncTarget
): RepositoryMapping[] {
  const syncableMappings = getSyncableMappings(mappings);

  if (!target) {
    return syncableMappings;
  }

  switch (target.kind) {
    case 'company':
      return syncableMappings.filter((mapping) => mapping.companyId === target.companyId);
    case 'project':
      return syncableMappings.filter((mapping) =>
        mapping.companyId === target.companyId &&
        mapping.paperclipProjectId === target.projectId
      );
    case 'issue':
      return syncableMappings.filter((mapping) => {
        if (mapping.companyId !== target.companyId) {
          return false;
        }

        if (target.projectId && mapping.paperclipProjectId !== target.projectId) {
          return false;
        }

        if (target.repositoryUrl && getNormalizedMappingRepositoryUrl(mapping) !== target.repositoryUrl) {
          return false;
        }

        return true;
      });
    default:
      return syncableMappings;
  }
}

function normalizeProjectNameForComparison(value: string | undefined): string {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function hydrateResolvedProjectMapping(
  mapping: RepositoryMapping,
  context: {
    companyId: string;
    projectId: string;
    projectName?: string;
  }
): RepositoryMapping {
  const resolvedProjectName = mapping.paperclipProjectName.trim() || context.projectName?.trim() || mapping.paperclipProjectName;

  return {
    ...mapping,
    companyId: mapping.companyId ?? context.companyId,
    paperclipProjectId: mapping.paperclipProjectId ?? context.projectId,
    paperclipProjectName: resolvedProjectName
  };
}

function getProjectRepositoryUrlFromProjectRecord(project: {
  codebase?: {
    repoUrl?: string | null;
  } | null;
  primaryWorkspace?: {
    repoUrl?: string | null;
  } | null;
  workspaces?: Array<{
    repoUrl?: string | null;
  } | null> | null;
} | null | undefined): string | undefined {
  if (!project) {
    return undefined;
  }

  const repositoryCandidates = [
    project.codebase?.repoUrl,
    project.primaryWorkspace?.repoUrl,
    ...(Array.isArray(project.workspaces) ? project.workspaces.map((workspace) => workspace?.repoUrl) : [])
  ];

  for (const repositoryUrl of repositoryCandidates) {
    if (typeof repositoryUrl !== 'string' || !repositoryUrl.trim()) {
      continue;
    }

    const normalizedRepositoryUrl = parseRepositoryReference(repositoryUrl)?.url ?? repositoryUrl.trim();
    if (parseRepositoryReference(normalizedRepositoryUrl)) {
      return normalizedRepositoryUrl;
    }
  }

  return undefined;
}

async function resolveProjectScopedMappings(
  ctx: PluginSetupContext,
  mappings: RepositoryMapping[],
  params: {
    companyId: string;
    projectId: string;
  }
): Promise<RepositoryMapping[]> {
  const companyId = normalizeCompanyId(params.companyId);
  const projectId = typeof params.projectId === 'string' && params.projectId.trim() ? params.projectId.trim() : undefined;

  if (!companyId || !projectId) {
    return [];
  }

  const candidateMappings = mappings.filter((mapping) => mapping.repositoryUrl.trim());
  const exactMatches = candidateMappings
    .filter((mapping) =>
      mapping.paperclipProjectId === projectId &&
      (!mapping.companyId || mapping.companyId === companyId)
    )
    .map((mapping) => hydrateResolvedProjectMapping(mapping, {
      companyId,
      projectId
    }));

  if (exactMatches.length > 0) {
    return exactMatches;
  }

  const namedFallbackCandidates = candidateMappings.filter((mapping) =>
    !mapping.paperclipProjectId &&
    mapping.companyId === companyId &&
    Boolean(normalizeProjectNameForComparison(mapping.paperclipProjectName))
  );

  let projectName = '';
  let projectRepositoryUrl: string | undefined;
  try {
    const project = await ctx.projects.get(projectId, companyId);
    projectName = typeof project?.name === 'string' ? project.name.trim() : '';
    projectRepositoryUrl = getProjectRepositoryUrlFromProjectRecord(project);
  } catch (error) {
    ctx.logger.warn('Unable to resolve Paperclip project metadata for GitHub project mapping fallback.', {
      companyId,
      projectId,
      error: getErrorMessage(error)
    });
    return [];
  }

  const normalizedProjectName = normalizeProjectNameForComparison(projectName);
  if (normalizedProjectName) {
    const namedFallbackMatches = namedFallbackCandidates
      .filter((mapping) => normalizeProjectNameForComparison(mapping.paperclipProjectName) === normalizedProjectName)
      .map((mapping) => hydrateResolvedProjectMapping(mapping, {
        companyId,
        projectId,
        projectName
      }));

    if (namedFallbackMatches.length > 0) {
      return namedFallbackMatches;
    }
  }

  if (!projectRepositoryUrl) {
    return [];
  }

  return [{
    id: `project-repo:${companyId}:${projectId}`,
    repositoryUrl: projectRepositoryUrl,
    paperclipProjectName: projectName || 'Project',
    paperclipProjectId: projectId,
    companyId
  }];
}

function doesGitHubIssueMatchTarget(
  issue: Pick<GitHubIssueRecord, 'id' | 'number' | 'htmlUrl'>,
  target?: ResolvedSyncTarget
): boolean {
  if (!target || target.kind !== 'issue') {
    return true;
  }

  const normalizedIssueUrl = normalizeGitHubIssueHtmlUrl(issue.htmlUrl) ?? issue.htmlUrl;
  return (target.githubIssueId !== undefined && issue.id === target.githubIssueId) ||
    (target.githubIssueNumber !== undefined && issue.number === target.githubIssueNumber) ||
    (target.githubIssueUrl !== undefined && normalizedIssueUrl === target.githubIssueUrl);
}

function doesImportedIssueMatchTarget(
  issue: ImportedIssueRecord,
  target?: ResolvedSyncTarget
): boolean {
  if (!target || target.kind !== 'issue') {
    return true;
  }

  return (target.issueId !== undefined && issue.paperclipIssueId === target.issueId) ||
    (target.githubIssueId !== undefined && issue.githubIssueId === target.githubIssueId) ||
    (target.githubIssueNumber !== undefined && issue.githubIssueNumber === target.githubIssueNumber);
}

function resolvePaperclipIssueOriginGitHubIssueLink(
  issue: Issue | null | undefined,
  companyId: string
): ResolvedPaperclipIssueGitHubLink | null {
  if (issue?.originKind !== GITHUB_ISSUE_ORIGIN_KIND || typeof issue.originId !== 'string') {
    return null;
  }

  const reference = parseGitHubIssueHtmlUrl(issue.originId);
  if (!reference) {
    return null;
  }

  return {
    source: 'issue_origin',
    companyId,
    paperclipProjectId: issue.projectId ?? undefined,
    repositoryUrl: reference.repositoryUrl,
    githubIssueNumber: reference.issueNumber,
    githubIssueUrl: reference.issueUrl,
    linkedPullRequestNumbers: [],
    linkedPullRequests: []
  };
}

function resolvePaperclipIssueOriginGitHubPullRequestLink(
  issue: Issue | null | undefined
): ResolvedPaperclipPullRequestOriginLink | null {
  if (issue?.originKind !== GITHUB_PULL_REQUEST_ORIGIN_KIND || typeof issue.originId !== 'string') {
    return null;
  }

  const reference = parseGitHubPullRequestHtmlUrl(issue.originId);
  if (!reference) {
    return null;
  }

  return {
    source: 'issue_origin',
    repositoryUrl: reference.repositoryUrl,
    githubPullRequestNumber: reference.pullRequestNumber,
    githubPullRequestUrl: reference.pullRequestUrl
  };
}

async function resolvePaperclipIssueGitHubLink(
  ctx: PluginSetupContext,
  issueId: string,
  companyId: string,
  options: {
    linkRecords?: GitHubIssueLinkRecord[];
    paperclipIssue?: Issue | null;
  } = {}
): Promise<ResolvedPaperclipIssueGitHubLink | null> {
  const linkRecords = options.linkRecords ?? await listGitHubIssueLinkRecords(ctx, {
    paperclipIssueId: issueId
  });
  const entityMatch = linkRecords.find((record) => !record.data.companyId || record.data.companyId === companyId);
  if (entityMatch) {
    return {
      source: 'entity',
      companyId: entityMatch.data.companyId,
      paperclipProjectId: entityMatch.data.paperclipProjectId,
      repositoryUrl: entityMatch.data.repositoryUrl,
      githubIssueId: entityMatch.data.githubIssueId,
      githubIssueNumber: entityMatch.data.githubIssueNumber,
      githubIssueUrl: entityMatch.data.githubIssueUrl,
      linkedPullRequestNumbers: entityMatch.data.linkedPullRequestNumbers,
      linkedPullRequests: entityMatch.data.linkedPullRequests,
      entityRecord: entityMatch
    };
  }

  const importRegistry = normalizeImportRegistry(await ctx.state.get(IMPORT_REGISTRY_SCOPE));
  const registryMatch = importRegistry.find((entry) =>
    entry.paperclipIssueId === issueId &&
    entry.githubIssueNumber !== undefined &&
    entry.repositoryUrl &&
    (!entry.companyId || entry.companyId === companyId)
  );
  if (registryMatch?.repositoryUrl && registryMatch.githubIssueNumber !== undefined) {
    const githubIssueUrl = buildGitHubIssueUrlFromRepository(
      registryMatch.repositoryUrl,
      registryMatch.githubIssueNumber
    );
    if (githubIssueUrl) {
      const fallbackLink = {
        source: 'import_registry',
        companyId: registryMatch.companyId,
        paperclipProjectId: registryMatch.paperclipProjectId,
        repositoryUrl: registryMatch.repositoryUrl,
        githubIssueId: registryMatch.githubIssueId,
        githubIssueNumber: registryMatch.githubIssueNumber,
        githubIssueUrl,
        linkedPullRequestNumbers: [],
        linkedPullRequests: []
      } satisfies ResolvedPaperclipIssueGitHubLink;

      return await hydrateRecoveredPaperclipIssueGitHubLink(ctx, issueId, fallbackLink) ?? fallbackLink;
    }
  }

  const issue = options.paperclipIssue ?? await ctx.issues.get(issueId, companyId);
  const issueOriginLink = resolvePaperclipIssueOriginGitHubIssueLink(issue, companyId);
  if (issueOriginLink) {
    return await hydrateRecoveredPaperclipIssueGitHubLink(ctx, issueId, issueOriginLink) ?? issueOriginLink;
  }

  const githubIssueUrl = extractImportedGitHubIssueUrlFromDescription(issue?.description);
  const githubIssueReference = githubIssueUrl ? parseGitHubIssueHtmlUrl(githubIssueUrl) : null;
  if (!githubIssueReference) {
    return null;
  }

  const fallbackLink = {
    source: 'description',
    companyId,
    paperclipProjectId: issue?.projectId ?? undefined,
    repositoryUrl: githubIssueReference.repositoryUrl,
    githubIssueNumber: githubIssueReference.issueNumber,
    githubIssueUrl: githubIssueReference.issueUrl,
    linkedPullRequestNumbers: [],
    linkedPullRequests: []
  } satisfies ResolvedPaperclipIssueGitHubLink;

  return await hydrateRecoveredPaperclipIssueGitHubLink(ctx, issueId, fallbackLink) ?? fallbackLink;
}

async function listPaperclipIssueGitHubPullRequestLinks(
  ctx: PluginSetupContext,
  issueId: string,
  companyId: string
): Promise<GitHubPullRequestLinkRecord[]> {
  const links = await listGitHubPullRequestLinkRecords(ctx, {
    paperclipIssueId: issueId
  });

  return links
    .filter((record) => !record.data.companyId || record.data.companyId === companyId)
    .sort((left, right) => {
      const rightTimestamp = Date.parse(right.updatedAt ?? right.createdAt ?? '');
      const leftTimestamp = Date.parse(left.updatedAt ?? left.createdAt ?? '');
      const safeRightTimestamp = Number.isFinite(rightTimestamp) ? rightTimestamp : 0;
      const safeLeftTimestamp = Number.isFinite(leftTimestamp) ? leftTimestamp : 0;
      return safeRightTimestamp - safeLeftTimestamp;
    });
}

async function resolvePaperclipIssueGitHubPullRequestLink(
  ctx: PluginSetupContext,
  issueId: string,
  companyId: string
): Promise<GitHubPullRequestLinkRecord | null> {
  return (await listPaperclipIssueGitHubPullRequestLinks(ctx, issueId, companyId))[0] ?? null;
}

async function hydrateRecoveredPaperclipIssueGitHubLink(
  ctx: PluginSetupContext,
  issueId: string,
  fallbackLink: ResolvedPaperclipIssueGitHubLink
): Promise<ResolvedPaperclipIssueGitHubLink | null> {
  const repository = parseRepositoryReference(fallbackLink.repositoryUrl);
  if (!repository) {
    return null;
  }

  let octokit: Octokit;
  try {
    octokit = await createGitHubToolOctokit(ctx, fallbackLink.companyId);
  } catch {
    return null;
  }

  try {
    const response = await octokit.rest.issues.get({
      owner: repository.owner,
      repo: repository.repo,
      issue_number: fallbackLink.githubIssueNumber,
      headers: {
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });
    const githubIssue = normalizeGitHubIssueRecord(response.data as GitHubApiIssueRecord);
    const linkedPullRequests = await listLinkedPullRequestsForIssue(octokit, repository, githubIssue.number);
    const linkedPullRequestNumbers = linkedPullRequests.map((pullRequest) => pullRequest.number);

    const entityRecord = buildGitHubIssueLinkRecord(
      {
        companyId: fallbackLink.companyId,
        paperclipProjectId: fallbackLink.paperclipProjectId,
        repositoryUrl: fallbackLink.repositoryUrl
      },
      issueId,
      githubIssue,
      linkedPullRequests
    );
    await upsertGitHubIssueLinkRecord(
      ctx,
      {
        companyId: fallbackLink.companyId,
        paperclipProjectId: fallbackLink.paperclipProjectId,
        repositoryUrl: fallbackLink.repositoryUrl
      },
      issueId,
      githubIssue,
      linkedPullRequests
    );

    return {
      source: 'entity',
      companyId: fallbackLink.companyId,
      paperclipProjectId: fallbackLink.paperclipProjectId,
      repositoryUrl: fallbackLink.repositoryUrl,
      githubIssueId: githubIssue.id,
      githubIssueNumber: githubIssue.number,
      githubIssueUrl: normalizeGitHubIssueHtmlUrl(githubIssue.htmlUrl) ?? githubIssue.htmlUrl,
      linkedPullRequestNumbers,
      linkedPullRequests: normalizeLinkedPullRequestReferences(linkedPullRequests, fallbackLink.repositoryUrl),
      entityRecord
    };
  } catch (error) {
    ctx.logger.warn('Unable to hydrate recovered GitHub issue metadata for a Paperclip issue fallback link.', {
      issueId,
      companyId: fallbackLink.companyId,
      repositoryUrl: fallbackLink.repositoryUrl,
      githubIssueNumber: fallbackLink.githubIssueNumber,
      error: getErrorMessage(error)
    });
    return null;
  }
}

async function resolveManualSyncTarget(
  ctx: PluginSetupContext,
  settings: GitHubSyncSettings,
  input: {
    companyId?: string;
    projectId?: string;
    issueId?: string;
  }
): Promise<ResolvedSyncTarget | undefined> {
  if (input.issueId) {
    const companyId = input.companyId?.trim();
    if (!companyId) {
      throw new Error('A company id is required to sync a specific issue.');
    }

    const link = await resolvePaperclipIssueGitHubLink(ctx, input.issueId, companyId);
    if (!link) {
      const pullRequestLink = await resolvePaperclipIssueGitHubPullRequestLink(ctx, input.issueId, companyId);
      if (!pullRequestLink) {
        throw new Error('This Paperclip issue is not linked to a GitHub issue or pull request yet. Run a broader sync first.');
      }

      return {
        kind: 'issue',
        companyId,
        projectId: pullRequestLink.data.paperclipProjectId,
        issueId: input.issueId,
        repositoryUrl: pullRequestLink.data.repositoryUrl,
        githubPullRequestNumber: pullRequestLink.data.githubPullRequestNumber,
        githubPullRequestUrl: pullRequestLink.data.githubPullRequestUrl,
        displayLabel: `pull request #${pullRequestLink.data.githubPullRequestNumber}`
      };
    }

    return {
      kind: 'issue',
      companyId,
      projectId: link.paperclipProjectId,
      issueId: input.issueId,
      repositoryUrl: link.repositoryUrl,
      githubIssueId: link.githubIssueId,
      githubIssueNumber: link.githubIssueNumber,
      githubIssueUrl: link.githubIssueUrl,
      displayLabel: `issue #${link.githubIssueNumber}`
    };
  }

  if (input.projectId) {
    const companyId = input.companyId?.trim();
    if (!companyId) {
      throw new Error('A company id is required to sync a specific project.');
    }

    const candidateMappings = getSyncableMappingsForTarget(settings.mappings, {
      kind: 'project',
      companyId,
      projectId: input.projectId,
      displayLabel: 'project'
    });
    if (candidateMappings.length === 0) {
      throw new Error('No saved GitHub repository mapping matches this Paperclip project.');
    }

    return {
      kind: 'project',
      companyId,
      projectId: input.projectId,
      displayLabel: candidateMappings.length === 1 ? 'project' : `${candidateMappings.length} repositories`
    };
  }

  const companyId = input.companyId?.trim();
  if (!companyId) {
    return undefined;
  }

  return {
    kind: 'company',
    companyId,
    displayLabel: 'company'
  };
}

function getSyncTargetRunningMessage(target?: ResolvedSyncTarget): string {
  if (!target) {
    return RUNNING_SYNC_MESSAGE;
  }

  if (target.kind === 'issue' && target.githubIssueNumber !== undefined) {
    return `GitHub sync is running for issue #${target.githubIssueNumber}. This page will update when it finishes.`;
  }

  if (target.kind === 'project') {
    return 'GitHub sync is running for this project. This page will update when it finishes.';
  }

  if (target.kind === 'company') {
    return 'GitHub sync is running for this company. This page will update when it finishes.';
  }

  return RUNNING_SYNC_MESSAGE;
}

function buildCommentAnnotationLinksFromStoredData(annotation: StoredStatusTransitionCommentAnnotation): Array<{
  type: 'issue' | 'pull_request';
  label: string;
  href: string;
}> {
  const links: Array<{
    type: 'issue' | 'pull_request';
    label: string;
    href: string;
  }> = [
    {
      type: 'issue',
      label: `Issue #${annotation.githubIssueNumber}`,
      href: annotation.githubIssueUrl
    }
  ];

  const linkedPullRequests = annotation.linkedPullRequests.length > 0
    ? annotation.linkedPullRequests
    : normalizeLinkedPullRequestReferences(annotation.linkedPullRequestNumbers, annotation.repositoryUrl);
  for (const pullRequest of linkedPullRequests) {
    links.push({
      type: 'pull_request',
      label: formatLinkedPullRequestReferenceLabel(pullRequest, annotation.repositoryUrl),
      href: `${pullRequest.repositoryUrl}/pull/${pullRequest.number}`
    });
  }

  return links;
}

function extractGitHubLinksFromCommentBody(body: string): Array<{
  type: 'issue' | 'pull_request';
  label: string;
  href: string;
}> {
  const matches = [...body.matchAll(/https:\/\/github\.com\/([^/\s)]+)\/([^/\s)]+)\/(issues|pull)\/(\d+)/gi)];
  const links = new Map<string, {
    type: 'issue' | 'pull_request';
    label: string;
    href: string;
  }>();

  for (const match of matches) {
    const href = `https://github.com/${match[1]}/${match[2]}/${match[3]}/${match[4]}`;
    const type = match[3].toLowerCase() === 'pull' ? 'pull_request' : 'issue';
    links.set(href, {
      type,
      label: `${type === 'pull_request' ? 'PR' : 'Issue'} #${match[4]}`,
      href
    });
  }

  return [...links.values()];
}

async function buildToolbarSyncState(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const companyId = typeof input.companyId === 'string' && input.companyId.trim() ? input.companyId.trim() : undefined;
  const settings = await getActiveOrCurrentSyncState(ctx, companyId);
  const config = await getResolvedConfig(ctx, companyId);
  const githubTokenConfigured = hasConfiguredGithubToken(settings, config, companyId);
  const entityId = typeof input.entityId === 'string' && input.entityId.trim() ? input.entityId.trim() : undefined;
  const entityType = typeof input.entityType === 'string' && input.entityType.trim() ? input.entityType.trim() : undefined;
  const savedMappingCount = companyId
    ? getSyncableMappingsForTarget(settings.mappings, {
        kind: 'company',
        companyId,
        displayLabel: 'company'
      }).length
    : getSyncableMappings(settings.mappings).length;

  if (entityType === 'project' && entityId && companyId) {
    const mappings = getSyncableMappingsForTarget(settings.mappings, {
      kind: 'project',
      companyId,
      projectId: entityId,
      displayLabel: 'project'
    });

    return {
      kind: 'project',
      visible: mappings.length > 0,
      canRun: githubTokenConfigured && mappings.length > 0,
      label: 'Sync project',
      message: mappings.length > 0 ? `Sync ${mappings.length === 1 ? 'the mapped repository' : `${mappings.length} mapped repositories`} for this project.` : 'No GitHub repository is mapped to this Paperclip project.',
      syncState: settings.syncState,
      githubTokenConfigured,
      savedMappingCount
    };
  }

  if (entityType === 'issue' && entityId && companyId) {
    const link = await resolvePaperclipIssueGitHubLink(ctx, entityId, companyId);
    if (link) {
      return {
        kind: 'issue',
        visible: false,
        canRun: githubTokenConfigured,
        label: `Sync #${link.githubIssueNumber}`,
        message: `Sync ${link.repositoryUrl.replace(/^https:\/\/github\.com\//, '')} issue #${link.githubIssueNumber}.`,
        syncState: settings.syncState,
        githubTokenConfigured,
        savedMappingCount
      };
    }

    const pullRequestLink = await resolvePaperclipIssueGitHubPullRequestLink(ctx, entityId, companyId);

    return {
      kind: 'issue',
      visible: false,
      canRun: githubTokenConfigured && Boolean(pullRequestLink),
      label: pullRequestLink?.data.githubPullRequestNumber
        ? `Sync PR #${pullRequestLink.data.githubPullRequestNumber}`
        : 'Sync issue',
      message: pullRequestLink
        ? `Sync ${pullRequestLink.data.repositoryUrl.replace(/^https:\/\/github\.com\//, '')} pull request #${pullRequestLink.data.githubPullRequestNumber}.`
        : 'This Paperclip issue is not linked to GitHub yet.',
      syncState: settings.syncState,
      githubTokenConfigured,
      savedMappingCount
    };
  }

  return {
    kind: 'global',
    visible: true,
    canRun: githubTokenConfigured && savedMappingCount > 0,
    label: 'Sync GitHub',
    message: !githubTokenConfigured
      ? MISSING_GITHUB_TOKEN_SYNC_MESSAGE
      : savedMappingCount === 0
        ? companyId
          ? 'No GitHub repositories are mapped for this company.'
          : MISSING_MAPPING_SYNC_MESSAGE
        : companyId
          ? 'Run a GitHub sync across every saved repository mapping for this company.'
          : 'Run a GitHub sync across every saved repository mapping.',
    syncState: settings.syncState,
    githubTokenConfigured,
    savedMappingCount
  };
}

function shiftIsoDay(day: string, offsetDays: number): string {
  const parsed = new Date(`${day}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + offsetDays);
  return parsed.toISOString().slice(0, 10);
}

function listIsoDayWindow(endDay: string, days: number): string[] {
  return Array.from({ length: Math.max(0, days) }, (_, index) =>
    shiftIsoDay(endDay, index - (days - 1))
  );
}

function getBacklogValueOnOrBeforeDay(
  snapshots: CompanyBacklogSnapshot[],
  day: string
): number | undefined {
  let currentValue: number | undefined;

  for (const snapshot of snapshots) {
    if (snapshot.day > day) {
      break;
    }

    currentValue = snapshot.openIssueCount;
  }

  return currentValue;
}

function buildBacklogHistorySeries(
  snapshots: CompanyBacklogSnapshot[],
  endDay: string,
  days: number
): Array<{ day: string; value: number }> {
  const series: Array<{ day: string; value: number }> = [];
  for (const day of listIsoDayWindow(endDay, days)) {
    const value = getBacklogValueOnOrBeforeDay(snapshots, day);
    if (value === undefined) {
      continue;
    }

    series.push({
      day,
      value
    });
  }

  return series;
}

function getCompanyActivityMetricValue(
  rollup: CompanyActivityRollup,
  metric: CompanyActivityMetricName
): number {
  return metric === 'githubIssuesClosedCount'
    ? rollup.githubIssuesClosedCount
    : rollup.paperclipPullRequestsCreatedCount;
}

function buildActivityHistorySeries(
  rollups: CompanyActivityRollup[],
  metric: CompanyActivityMetricName,
  endDay: string,
  days: number
): Array<{ day: string; value: number }> {
  const rollupsByDay = new Map(rollups.map((rollup) => [rollup.day, rollup] as const));
  return listIsoDayWindow(endDay, days).map((day) => ({
    day,
    value: getCompanyActivityMetricValue(
      rollupsByDay.get(day) ?? createEmptyCompanyActivityRollup(day, `${day}T00:00:00.000Z`),
      metric
    )
  }));
}

function sumActivityMetricForWindow(
  rollups: CompanyActivityRollup[],
  metric: CompanyActivityMetricName,
  endDay: string,
  days: number
): number {
  return buildActivityHistorySeries(rollups, metric, endDay, days).reduce((sum, point) => sum + point.value, 0);
}

async function buildDashboardMetricsData(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const companyId = normalizeCompanyId(input.companyId);
  if (!companyId) {
    return {
      status: 'company_required',
      historyWindowDays: COMPANY_KPI_CHART_WINDOW_DAYS,
      comparisonWindowDays: COMPANY_KPI_COMPARISON_WINDOW_DAYS,
      notes: {
        backlogHistoryAvailable: false,
        activityHistoryAvailable: false
      }
    };
  }

  const settings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const mappings = getSyncableMappingsForScope(settings.mappings, companyId);
  const companyKpis = normalizeCompanyKpiState(await ctx.state.get(COMPANY_KPI_SCOPE));
  const backlogSnapshots = getCompanyBacklogSnapshots(companyKpis, companyId);
  const activityRollups = getCompanyActivityRollups(companyKpis, companyId);
  const latestBacklogSnapshot = backlogSnapshots.at(-1);
  const latestActivityRollup = activityRollups.at(-1);
  const backlogEndDay = latestBacklogSnapshot?.day;
  const activityEndDay = latestActivityRollup?.day;

  return {
    status: mappings.length > 0 ? 'ready' : 'no_mappings',
    companyId,
    mappedRepositoryCount: mappings.length,
    historyWindowDays: COMPANY_KPI_CHART_WINDOW_DAYS,
    comparisonWindowDays: COMPANY_KPI_COMPARISON_WINDOW_DAYS,
    backlog: {
      ...(latestBacklogSnapshot ? { lastCapturedAt: latestBacklogSnapshot.capturedAt } : {}),
      ...(latestBacklogSnapshot ? { currentOpenIssueCount: latestBacklogSnapshot.openIssueCount } : {}),
      ...(backlogEndDay
        ? {
            comparisonOpenIssueCount: getBacklogValueOnOrBeforeDay(
              backlogSnapshots,
              shiftIsoDay(backlogEndDay, -(COMPANY_KPI_COMPARISON_WINDOW_DAYS - 1))
            )
          }
        : {}),
      history: backlogEndDay
        ? buildBacklogHistorySeries(backlogSnapshots, backlogEndDay, COMPANY_KPI_CHART_WINDOW_DAYS)
        : []
    },
    githubIssuesClosed: {
      ...(latestActivityRollup ? { lastRecordedAt: latestActivityRollup.updatedAt } : {}),
      currentPeriodCount: activityEndDay
        ? sumActivityMetricForWindow(
            activityRollups,
            'githubIssuesClosedCount',
            activityEndDay,
            COMPANY_KPI_COMPARISON_WINDOW_DAYS
          )
        : 0,
      previousPeriodCount: activityEndDay
        ? sumActivityMetricForWindow(
            activityRollups,
            'githubIssuesClosedCount',
            shiftIsoDay(activityEndDay, -COMPANY_KPI_COMPARISON_WINDOW_DAYS),
            COMPANY_KPI_COMPARISON_WINDOW_DAYS
          )
        : 0,
      history: activityEndDay
        ? buildActivityHistorySeries(
            activityRollups,
            'githubIssuesClosedCount',
            activityEndDay,
            COMPANY_KPI_CHART_WINDOW_DAYS
          )
        : []
    },
    paperclipPullRequestsCreated: {
      ...(latestActivityRollup ? { lastRecordedAt: latestActivityRollup.updatedAt } : {}),
      currentPeriodCount: activityEndDay
        ? sumActivityMetricForWindow(
            activityRollups,
            'paperclipPullRequestsCreatedCount',
            activityEndDay,
            COMPANY_KPI_COMPARISON_WINDOW_DAYS
          )
        : 0,
      previousPeriodCount: activityEndDay
        ? sumActivityMetricForWindow(
            activityRollups,
            'paperclipPullRequestsCreatedCount',
            shiftIsoDay(activityEndDay, -COMPANY_KPI_COMPARISON_WINDOW_DAYS),
            COMPANY_KPI_COMPARISON_WINDOW_DAYS
          )
        : 0,
      history: activityEndDay
        ? buildActivityHistorySeries(
            activityRollups,
            'paperclipPullRequestsCreatedCount',
            activityEndDay,
            COMPANY_KPI_CHART_WINDOW_DAYS
          )
        : []
    },
    notes: {
      backlogHistoryAvailable: backlogSnapshots.length > 0,
      activityHistoryAvailable: activityRollups.length > 0
    }
  };
}

async function buildIssueGitHubDetails(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const issueId = typeof input.issueId === 'string' && input.issueId.trim() ? input.issueId.trim() : undefined;
  const companyId = typeof input.companyId === 'string' && input.companyId.trim() ? input.companyId.trim() : undefined;
  if (!issueId || !companyId) {
    return null;
  }

  const linkRecords = await listGitHubIssueLinkRecords(ctx, {
    paperclipIssueId: issueId
  });
  const link = await resolvePaperclipIssueGitHubLink(ctx, issueId, companyId, {
    linkRecords
  });
  if (link?.entityRecord) {
    const entityMatch = link.entityRecord;
    return {
      paperclipIssueId: issueId,
      kind: 'issue',
      source: 'entity',
      githubIssueNumber: entityMatch.data.githubIssueNumber,
      githubIssueUrl: entityMatch.data.githubIssueUrl,
      repositoryUrl: entityMatch.data.repositoryUrl,
      ...(entityMatch.data.creatorLogin
        ? {
            creator: buildProjectPullRequestPerson({
              login: entityMatch.data.creatorLogin,
              url: entityMatch.data.creatorUrl,
              avatarUrl: entityMatch.data.creatorAvatarUrl
            })
          }
        : {}),
      githubIssueState: entityMatch.data.githubIssueState,
      githubIssueStateReason: entityMatch.data.githubIssueStateReason,
      commentsCount: entityMatch.data.commentsCount,
      linkedPullRequestNumbers: entityMatch.data.linkedPullRequestNumbers,
      linkedPullRequests: entityMatch.data.linkedPullRequests,
      labels: entityMatch.data.labels,
      syncedAt: entityMatch.data.syncedAt
    };
  }

  if (link) {
    return {
      paperclipIssueId: issueId,
      kind: 'issue',
      source: link.source,
      githubIssueNumber: link.githubIssueNumber,
      githubIssueUrl: link.githubIssueUrl,
      repositoryUrl: link.repositoryUrl,
      linkedPullRequestNumbers: link.linkedPullRequestNumbers,
      linkedPullRequests: link.linkedPullRequests
    };
  }

  const pullRequestLinks = await listGitHubPullRequestLinkRecords(ctx, {
    paperclipIssueId: issueId
  });
  const pullRequestLink = pullRequestLinks
    .filter((record) => !record.data.companyId || record.data.companyId === companyId)
    .sort((left, right) => {
      const rightTimestamp = Date.parse(right.updatedAt ?? right.createdAt ?? '');
      const leftTimestamp = Date.parse(left.updatedAt ?? left.createdAt ?? '');
      const safeRightTimestamp = Number.isFinite(rightTimestamp) ? rightTimestamp : 0;
      const safeLeftTimestamp = Number.isFinite(leftTimestamp) ? leftTimestamp : 0;
      return safeRightTimestamp - safeLeftTimestamp;
    })[0];
  if (pullRequestLink) {
    return {
      paperclipIssueId: issueId,
      kind: 'pull_request',
      source: 'pull_request_entity',
      repositoryUrl: pullRequestLink.data.repositoryUrl,
      githubPullRequestNumber: pullRequestLink.data.githubPullRequestNumber,
      githubPullRequestUrl: pullRequestLink.data.githubPullRequestUrl,
      githubPullRequestState: pullRequestLink.data.githubPullRequestState,
      title: pullRequestLink.data.title,
      linkedPullRequestNumbers: [pullRequestLink.data.githubPullRequestNumber],
      linkedPullRequests: [
        {
          number: pullRequestLink.data.githubPullRequestNumber,
          repositoryUrl: pullRequestLink.data.repositoryUrl
        }
      ],
      syncedAt: pullRequestLink.data.syncedAt
    };
  }

  const paperclipIssue = await ctx.issues.get(issueId, companyId);
  const pullRequestOriginLink = resolvePaperclipIssueOriginGitHubPullRequestLink(paperclipIssue);
  if (!pullRequestOriginLink) {
    return null;
  }

  return {
    paperclipIssueId: issueId,
    kind: 'pull_request',
    source: pullRequestOriginLink.source,
    repositoryUrl: pullRequestOriginLink.repositoryUrl,
    githubPullRequestNumber: pullRequestOriginLink.githubPullRequestNumber,
    githubPullRequestUrl: pullRequestOriginLink.githubPullRequestUrl,
    linkedPullRequestNumbers: [pullRequestOriginLink.githubPullRequestNumber],
    linkedPullRequests: [
      {
        number: pullRequestOriginLink.githubPullRequestNumber,
        repositoryUrl: pullRequestOriginLink.repositoryUrl
      }
    ]
  };
}

async function resolveIssueByIdentifier(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const companyId = typeof input.companyId === 'string' && input.companyId.trim() ? input.companyId.trim() : undefined;
  const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : undefined;
  const issueIdentifier =
    typeof input.issueIdentifier === 'string' && input.issueIdentifier.trim() ? input.issueIdentifier.trim() : undefined;

  if (!companyId || !issueIdentifier) {
    return null;
  }

  const normalizedIdentifier = issueIdentifier.toLowerCase();

  for (let offset = 0; ; ) {
    const issues = await ctx.issues.list({
      companyId,
      ...(projectId ? { projectId } : {}),
      limit: PAPERCLIP_LABEL_PAGE_SIZE,
      offset
    });

    const match = issues.find((issue) => issue.identifier?.trim().toLowerCase() === normalizedIdentifier);
    if (match) {
      return {
        issueId: match.id,
        issueIdentifier: match.identifier ?? issueIdentifier
      };
    }

    if (issues.length < PAPERCLIP_LABEL_PAGE_SIZE) {
      break;
    }

    offset += issues.length;
  }

  return null;
}

async function buildCommentAnnotationData(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const parentIssueId =
    typeof input.parentIssueId === 'string' && input.parentIssueId.trim() ? input.parentIssueId.trim() : undefined;
  const commentId = typeof input.commentId === 'string' && input.commentId.trim() ? input.commentId.trim() : undefined;
  const companyId = typeof input.companyId === 'string' && input.companyId.trim() ? input.companyId.trim() : undefined;
  if (!parentIssueId || !commentId) {
    return null;
  }

  const annotation = await findStoredStatusTransitionCommentAnnotation(ctx, {
    issueId: parentIssueId,
    commentId
  });
  if (annotation) {
    return {
      source: 'entity',
      links: buildCommentAnnotationLinksFromStoredData(annotation),
      previousStatus: annotation.previousStatus,
      nextStatus: annotation.nextStatus,
      reason: annotation.reason
    };
  }

  if (!companyId || !ctx.issues || typeof ctx.issues.listComments !== 'function') {
    return null;
  }

  const comments = await ctx.issues.listComments(parentIssueId, companyId);
  const comment = comments.find((entry) => entry.id === commentId);
  if (!comment) {
    return null;
  }

  const links = extractGitHubLinksFromCommentBody(comment.body);
  if (links.length === 0) {
    return null;
  }

  return {
    source: 'comment_body',
    links
  };
}

function getLegacySyncConfigurationIssue(syncState: SyncRunState): SyncConfigurationIssue | null {
  if (syncState.status !== 'error' || syncState.errorDetails?.phase !== 'configuration') {
    return null;
  }

  const message = syncState.message?.trim();
  const suggestedAction = syncState.errorDetails?.suggestedAction?.trim();

  if (message === MISSING_GITHUB_TOKEN_SYNC_MESSAGE || suggestedAction === MISSING_GITHUB_TOKEN_SYNC_ACTION) {
    return 'missing_token';
  }

  if (message === MISSING_MAPPING_SYNC_MESSAGE || suggestedAction === MISSING_MAPPING_SYNC_ACTION) {
    return 'missing_mapping';
  }

  if (message === MISSING_BOARD_ACCESS_SYNC_MESSAGE || suggestedAction === MISSING_BOARD_ACCESS_SYNC_ACTION) {
    return 'missing_board_access';
  }

  return null;
}

function getSyncConfigurationIssue(syncState: SyncRunState): SyncConfigurationIssue | null {
  return syncState.errorDetails?.configurationIssue ?? getLegacySyncConfigurationIssue(syncState);
}

function clearResolvedSetupConfigurationSyncState(
  syncState: SyncRunState,
  setup: {
    hasToken: boolean;
    hasMappings: boolean;
    hasBoardAccess?: boolean;
  }
): SyncRunState {
  const configurationIssue = getSyncConfigurationIssue(syncState);
  if (!configurationIssue) {
    return syncState;
  }

  if (configurationIssue === 'missing_token' && setup.hasToken) {
    return createIdleSyncState();
  }

  if (configurationIssue === 'missing_mapping' && setup.hasMappings) {
    return createIdleSyncState();
  }

  if (configurationIssue === 'missing_board_access' && setup.hasBoardAccess) {
    return createIdleSyncState();
  }

  return syncState;
}

function sanitizeSettingsForCurrentSetup(
  settings: GitHubSyncSettings,
  setup: {
    hasToken: boolean;
    hasMappings: boolean;
    hasBoardAccess?: boolean;
  }
): GitHubSyncSettings {
  const syncState = clearResolvedSetupConfigurationSyncState(settings.syncState, setup);
  return syncState === settings.syncState
    ? settings
    : {
        ...settings,
        syncState
      };
}

function getPublicSettings(
  settings: GitHubSyncSettings
): Omit<
  GitHubSyncSettings,
  'githubTokenRefs'
  | 'githubTokenLoginByCompanyId'
  | 'githubTokenRef'
  | 'paperclipBoardApiTokenRefs'
  | 'paperclipBoardAccessIdentityByCompanyId'
  | 'paperclipBoardAccessUserIdByCompanyId'
  | 'companyAdvancedSettingsByCompanyId'
  | 'syncStateByCompanyId'
  | 'scheduleFrequencyMinutesByCompanyId'
  | 'paperclipApiBaseUrlByCompanyId'
> {
  const {
    githubTokenRefs: _githubTokenRefs,
    githubTokenLoginByCompanyId: _githubTokenLoginByCompanyId,
    githubTokenRef: _githubTokenRef,
    paperclipBoardApiTokenRefs: _paperclipBoardApiTokenRefs,
    paperclipBoardAccessIdentityByCompanyId: _paperclipBoardAccessIdentityByCompanyId,
    paperclipBoardAccessUserIdByCompanyId: _paperclipBoardAccessUserIdByCompanyId,
    companyAdvancedSettingsByCompanyId: _companyAdvancedSettingsByCompanyId,
    syncStateByCompanyId: _syncStateByCompanyId,
    scheduleFrequencyMinutesByCompanyId: _scheduleFrequencyMinutesByCompanyId,
    paperclipApiBaseUrlByCompanyId: _paperclipApiBaseUrlByCompanyId,
    ...publicSettings
  } = settings;
  return publicSettings;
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

function getPaperclipBoardAccessIdentity(
  settings: Pick<GitHubSyncSettings, 'paperclipBoardAccessIdentityByCompanyId'>,
  companyId?: string
): string | undefined {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return undefined;
  }

  return normalizeOptionalString(settings.paperclipBoardAccessIdentityByCompanyId?.[normalizedCompanyId]);
}

function getPaperclipBoardAccessUserId(
  settings: Pick<GitHubSyncSettings, 'paperclipBoardAccessUserIdByCompanyId'>,
  companyId?: string
): string | undefined {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return undefined;
  }

  return normalizeOptionalString(settings.paperclipBoardAccessUserIdByCompanyId?.[normalizedCompanyId]);
}

function getPublicSettingsForScope(
  settings: GitHubSyncSettings,
  companyId?: string
): Omit<
  GitHubSyncSettings,
  'githubTokenRefs'
  | 'githubTokenLoginByCompanyId'
  | 'githubTokenRef'
  | 'paperclipBoardApiTokenRefs'
  | 'paperclipBoardAccessIdentityByCompanyId'
  | 'paperclipBoardAccessUserIdByCompanyId'
  | 'companyAdvancedSettingsByCompanyId'
  | 'syncStateByCompanyId'
  | 'scheduleFrequencyMinutesByCompanyId'
  | 'paperclipApiBaseUrlByCompanyId'
> & {
  advancedSettings: GitHubSyncAdvancedSettings;
  githubTokenLogin?: string;
  paperclipBoardAccessIdentity?: string;
} {
  const publicSettings = getPublicSettings(settings);
  const githubTokenLogin = getGitHubTokenLogin(settings, companyId);
  const paperclipBoardAccessIdentity = getPaperclipBoardAccessIdentity(settings, companyId);

  return {
    ...publicSettings,
    mappings: filterMappingsByCompany(publicSettings.mappings, companyId),
    advancedSettings: getCompanyAdvancedSettings(settings, companyId),
    ...(githubTokenLogin ? { githubTokenLogin } : {}),
    ...(paperclipBoardAccessIdentity ? { paperclipBoardAccessIdentity } : {})
  };
}

function compareGitHubSyncAssigneeOptions(
  left: GitHubSyncAssigneeOption,
  right: GitHubSyncAssigneeOption
): number {
  if (left.kind !== right.kind) {
    return left.kind === 'user' ? -1 : 1;
  }

  return left.name.localeCompare(right.name);
}

function sortGitHubSyncAssigneeOptions(
  options: GitHubSyncAssigneeOption[]
): GitHubSyncAssigneeOption[] {
  return [...options].sort(compareGitHubSyncAssigneeOptions);
}

function getConnectedBoardUserAssigneeOption(
  settings: Pick<GitHubSyncSettings, 'paperclipBoardAccessIdentityByCompanyId' | 'paperclipBoardAccessUserIdByCompanyId'>,
  companyId: string
): GitHubSyncAssigneeOption | null {
  const userId = getPaperclipBoardAccessUserId(settings, companyId);
  if (!userId) {
    return null;
  }

  const identityLabel = getPaperclipBoardAccessIdentity(settings, companyId);
  return {
    kind: 'user',
    id: userId,
    name: 'Me',
    ...(identityLabel ? { title: identityLabel } : {})
  };
}

async function listAvailableAssignees(
  ctx: PluginSetupContext,
  companyId: string,
  settings?: Pick<GitHubSyncSettings, 'paperclipBoardAccessIdentityByCompanyId' | 'paperclipBoardAccessUserIdByCompanyId'>
): Promise<GitHubSyncAssigneeOption[]> {
  const connectedBoardUserOption = settings
    ? getConnectedBoardUserAssigneeOption(settings, companyId)
    : null;

  try {
    const agents = await ctx.agents.list({
      companyId,
      limit: 500
    });

    const assignees: GitHubSyncAssigneeOption[] = agents
      .filter((agent) => agent.status !== 'terminated')
      .map((agent) => ({
        kind: 'agent' as const,
        id: agent.id,
        name: agent.name,
        ...(agent.title?.trim() ? { title: agent.title.trim() } : {}),
        ...(agent.status ? { status: agent.status } : {})
      }));

    if (connectedBoardUserOption) {
      assignees.push(connectedBoardUserOption);
    }

    return sortGitHubSyncAssigneeOptions(
      [...new Map(assignees.map((assignee) => [`${assignee.kind}:${assignee.id}`, assignee] as const)).values()]
    );
  } catch (error) {
    ctx.logger.warn('Unable to list company agents for GitHub Sync advanced settings.', {
      companyId,
      error: getErrorMessage(error)
    });
    return connectedBoardUserOption ? [connectedBoardUserOption] : [];
  }
}

async function resolvePaperclipIssueDrawerAgents(
  ctx: PluginSetupContext,
  companyId: string,
  agentIds: Array<string | null | undefined>
): Promise<Map<string, PaperclipIssueDrawerAgentSummary>> {
  const normalizedAgentIds = [
    ...new Set(
      agentIds
        .filter((agentId): agentId is string => typeof agentId === 'string' && agentId.trim().length > 0)
        .map((agentId) => agentId.trim())
    )
  ];
  const agentsById = new Map<string, PaperclipIssueDrawerAgentSummary>();
  if (normalizedAgentIds.length === 0 || !ctx.agents || typeof ctx.agents.get !== 'function') {
    return agentsById;
  }

  await Promise.all(
    normalizedAgentIds.map(async (agentId) => {
      try {
        const agent = await ctx.agents.get(agentId, companyId);
        if (!agent) {
          return;
        }

        agentsById.set(agent.id, {
          id: agent.id,
          name: agent.name,
          ...(agent.title?.trim() ? { title: agent.title.trim() } : {})
        });
      } catch (error) {
        ctx.logger.warn('Unable to load Paperclip agent for pull request issue drawer.', {
          companyId,
          agentId,
          error: getErrorMessage(error)
        });
      }
    })
  );

  return agentsById;
}

async function buildProjectPullRequestPaperclipIssueData(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const issueId = typeof input.issueId === 'string' && input.issueId.trim() ? input.issueId.trim() : undefined;
  const companyId = typeof input.companyId === 'string' && input.companyId.trim() ? input.companyId.trim() : undefined;
  if (!issueId || !companyId) {
    return null;
  }

  const issue = await ctx.issues.get(issueId, companyId);
  if (!issue) {
    return null;
  }

  const comments: IssueComment[] =
    ctx.issues && typeof ctx.issues.listComments === 'function'
      ? await ctx.issues.listComments(issue.id, companyId)
      : [];
  const agentsById = await resolvePaperclipIssueDrawerAgents(ctx, companyId, [
    issue.assigneeAgentId,
    issue.createdByAgentId,
    ...comments.map((comment) => comment.authorAgentId)
  ]);
  const assignee = issue.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) ?? null : null;
  const orderedComments = [...comments].sort(
    (left, right) => coerceDate(left.createdAt).getTime() - coerceDate(right.createdAt).getTime()
  );

  return {
    issueId: issue.id,
    ...(issue.identifier?.trim() ? { issueIdentifier: issue.identifier.trim() } : {}),
    title: issue.title,
    description: issue.description ?? '',
    status: issue.status,
    priority: issue.priority,
    projectName: issue.project?.name ?? undefined,
    createdAt: coerceDate(issue.createdAt).toISOString(),
    updatedAt: coerceDate(issue.updatedAt).toISOString(),
    labels: Array.isArray(issue.labels)
      ? issue.labels
          .map((label) => ({
            name: label.name,
            color: label.color
          }))
          .filter((label) => label.name.trim().length > 0)
      : [],
    assignee: assignee
      ? {
          id: assignee.id,
          name: assignee.name,
          ...(assignee.title ? { title: assignee.title } : {})
        }
      : null,
    commentCount: orderedComments.length,
    comments: orderedComments.map((comment) => {
      const author = comment.authorAgentId ? agentsById.get(comment.authorAgentId) : null;
      return {
        id: comment.id,
        body: comment.body ?? '',
        createdAt: coerceDate(comment.createdAt).toISOString(),
        updatedAt: coerceDate(comment.updatedAt).toISOString(),
        authorLabel: author?.name ?? (comment.authorUserId ? 'Team member' : 'Paperclip'),
        authorKind: author ? 'agent' : comment.authorUserId ? 'user' : 'system',
        ...(author?.title ? { authorTitle: author.title } : {})
      } satisfies PaperclipIssueDrawerCommentRecord;
    })
  };
}

function createSetupConfigurationErrorSyncState(
  issue: SyncConfigurationIssue,
  trigger: 'manual' | 'schedule' | 'retry'
): SyncRunState {
  switch (issue) {
    case 'missing_token':
      return createErrorSyncState({
        message: MISSING_GITHUB_TOKEN_SYNC_MESSAGE,
        trigger,
        syncedIssuesCount: 0,
        createdIssuesCount: 0,
        skippedIssuesCount: 0,
        erroredIssuesCount: 0,
        errorDetails: {
          phase: 'configuration',
          configurationIssue: 'missing_token',
          suggestedAction: MISSING_GITHUB_TOKEN_SYNC_ACTION
        },
        recentFailures: [
          {
            message: MISSING_GITHUB_TOKEN_SYNC_MESSAGE,
            occurredAt: new Date().toISOString(),
            phase: 'configuration',
            configurationIssue: 'missing_token',
            suggestedAction: MISSING_GITHUB_TOKEN_SYNC_ACTION
          }
        ]
      });
    case 'missing_mapping':
      return createErrorSyncState({
        message: MISSING_MAPPING_SYNC_MESSAGE,
        trigger,
        syncedIssuesCount: 0,
        createdIssuesCount: 0,
        skippedIssuesCount: 0,
        erroredIssuesCount: 0,
        errorDetails: {
          phase: 'configuration',
          configurationIssue: 'missing_mapping',
          suggestedAction: MISSING_MAPPING_SYNC_ACTION
        },
        recentFailures: [
          {
            message: MISSING_MAPPING_SYNC_MESSAGE,
            occurredAt: new Date().toISOString(),
            phase: 'configuration',
            configurationIssue: 'missing_mapping',
            suggestedAction: MISSING_MAPPING_SYNC_ACTION
          }
        ]
      });
    case 'missing_board_access':
      return createErrorSyncState({
        message: MISSING_BOARD_ACCESS_SYNC_MESSAGE,
        trigger,
        syncedIssuesCount: 0,
        createdIssuesCount: 0,
        skippedIssuesCount: 0,
        erroredIssuesCount: 0,
        errorDetails: {
          phase: 'configuration',
          configurationIssue: 'missing_board_access',
          suggestedAction: MISSING_BOARD_ACCESS_SYNC_ACTION
        },
        recentFailures: [
          {
            message: MISSING_BOARD_ACCESS_SYNC_MESSAGE,
            occurredAt: new Date().toISOString(),
            phase: 'configuration',
            configurationIssue: 'missing_board_access',
            suggestedAction: MISSING_BOARD_ACCESS_SYNC_ACTION
          }
        ]
      });
  }
}

async function saveSettingsSyncState(
  ctx: PluginSetupContext,
  settings: GitHubSyncSettings,
  syncState: SyncRunState,
  companyId?: string
): Promise<GitHubSyncSettings> {
  const next = upsertScopedSyncState(normalizeSettings(settings), syncState, companyId);

  await ctx.state.set(SETTINGS_SCOPE, next);
  await ctx.state.set(SYNC_STATE_SCOPE, syncState);
  return materializeScopedSettings(next, null, companyId);
}

async function setSyncCancellationRequest(
  ctx: PluginSetupContext,
  request: SyncCancellationRequest | null
): Promise<void> {
  if (request) {
    await ctx.state.set(SYNC_CANCELLATION_SCOPE, request);
    return;
  }

  await ctx.state.delete(SYNC_CANCELLATION_SCOPE);
}

async function getSyncCancellationRequest(
  ctx: PluginSetupContext
): Promise<SyncCancellationRequest | null> {
  const activeRequestedAt = activeRunningSyncState?.syncState.cancelRequestedAt?.trim();
  if (activeRunningSyncState?.syncState.status === 'running' && activeRequestedAt) {
    return {
      requestedAt: activeRequestedAt
    };
  }

  return normalizeSyncCancellationRequest(await ctx.state.get(SYNC_CANCELLATION_SCOPE));
}

function buildInterruptedSyncMessage(progress: SyncProgressState | undefined): string {
  const completedIssueCount =
    typeof progress?.completedIssueCount === 'number' ? Math.max(0, progress.completedIssueCount) : undefined;
  const totalIssueCount =
    typeof progress?.totalIssueCount === 'number' ? Math.max(0, progress.totalIssueCount) : undefined;
  const completionSummary =
    completedIssueCount !== undefined && totalIssueCount !== undefined
      ? ` Completed ${Math.min(completedIssueCount, totalIssueCount)} of ${totalIssueCount} issues before the worker restarted.`
      : '';

  return `${INTERRUPTED_SYNC_MESSAGE}${completionSummary}`;
}

function getInterruptedSyncFailurePhase(progress: SyncProgressState | undefined): SyncFailurePhase | undefined {
  switch (progress?.phase) {
    case 'preparing':
      return 'building_import_plan';
    case 'importing':
      return 'importing_issue';
    case 'syncing':
      return 'evaluating_github_status';
    default:
      return undefined;
  }
}

function getActiveRunningSyncForScope(companyId?: string): GitHubSyncSettings | null {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (activeRunningSyncState?.syncState.status !== 'running') {
    return null;
  }

  const activeSyncMatchesScope =
    normalizedCompanyId === undefined
    || activeRunningSyncCompanyId === undefined
    || activeRunningSyncCompanyId === normalizedCompanyId;
  if (!activeSyncMatchesScope) {
    return null;
  }

  return materializeScopedSettings(activeRunningSyncState, null, normalizedCompanyId);
}

async function reconcileOrphanedRunningSyncState(
  ctx: PluginSetupContext,
  companyId?: string,
  resolution: 'error' | 'cancelled' = 'error'
): Promise<GitHubSyncSettings> {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  const activeRunningSync = getActiveRunningSyncForScope(normalizedCompanyId);
  if (activeRunningSync) {
    return activeRunningSync;
  }

  const current = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const scopedSyncState = getScopedSyncState(current, normalizedCompanyId);
  if (scopedSyncState.status !== 'running') {
    return materializeScopedSettings(current, null, normalizedCompanyId);
  }

  const trigger = scopedSyncState.lastRunTrigger ?? 'manual';
  const progress = normalizeSyncProgress(scopedSyncState.progress);
  const syncCounts = {
    syncedIssuesCount: scopedSyncState.syncedIssuesCount ?? 0,
    createdIssuesCount: scopedSyncState.createdIssuesCount ?? 0,
    skippedIssuesCount: scopedSyncState.skippedIssuesCount ?? 0,
    erroredIssuesCount: scopedSyncState.erroredIssuesCount ?? 0
  };

  const nextSyncState =
    resolution === 'cancelled' || Boolean(scopedSyncState.cancelRequestedAt?.trim())
      ? createCancelledSyncState({
          message: buildCancelledSyncMessage(undefined, progress),
          trigger,
          ...syncCounts,
          ...(progress ? { progress } : {})
        })
      : (() => {
          const errorDetails = normalizeSyncErrorDetails({
            ...(getInterruptedSyncFailurePhase(progress) ? { phase: getInterruptedSyncFailurePhase(progress) } : {}),
            ...(progress?.currentRepositoryUrl ? { repositoryUrl: progress.currentRepositoryUrl } : {}),
            ...(typeof progress?.currentIssueNumber === 'number'
              ? { githubIssueNumber: progress.currentIssueNumber }
              : {}),
            rawMessage: INTERRUPTED_SYNC_MESSAGE,
            suggestedAction: INTERRUPTED_SYNC_ACTION
          });
          const message = buildInterruptedSyncMessage(progress);

          return createErrorSyncState({
            message,
            trigger,
            ...syncCounts,
            ...(progress ? { progress } : {}),
            ...(errorDetails ? { errorDetails } : {}),
            recentFailures: appendRecentSyncFailureLogEntry(
              scopedSyncState.recentFailures,
              createSyncFailureLogEntry({
                message,
                ...(errorDetails ? { errorDetails } : {})
              })
            )
          });
        })();

  const next = await saveSettingsSyncState(ctx, current, nextSyncState, normalizedCompanyId);
  await setSyncCancellationRequest(ctx, null);
  return next;
}

function resolvePersistedRunningSyncCompanyId(
  settings: Pick<GitHubSyncSettings, 'syncState' | 'syncStateByCompanyId'>
): string | undefined | null {
  if (normalizeSyncState(settings.syncState).status === 'running') {
    return undefined;
  }

  const runningCompanyIds = Object.entries(settings.syncStateByCompanyId ?? {})
    .flatMap(([companyId, syncState]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      return normalizedCompanyId && normalizeSyncState(syncState).status === 'running'
        ? [normalizedCompanyId]
        : [];
    });

  return runningCompanyIds.length === 1 ? runningCompanyIds[0] : null;
}

function buildCancelledSyncMessage(
  target: ResolvedSyncTarget | undefined,
  progress: SyncProgressState | undefined
): string {
  const completedIssueCount =
    typeof progress?.completedIssueCount === 'number' ? Math.max(0, progress.completedIssueCount) : undefined;
  const totalIssueCount =
    typeof progress?.totalIssueCount === 'number' ? Math.max(0, progress.totalIssueCount) : undefined;
  const scopeLabel = target ? `GitHub sync for ${target.displayLabel}` : 'GitHub sync';
  const completionSummary =
    completedIssueCount !== undefined && totalIssueCount !== undefined
      ? ` Completed ${Math.min(completedIssueCount, totalIssueCount)} of ${totalIssueCount} issues before stopping.`
      : '';

  return `${scopeLabel} was cancelled before it finished.${completionSummary}`;
}

async function createUnexpectedSyncErrorResult(
  ctx: PluginSetupContext,
  trigger: 'manual' | 'schedule' | 'retry',
  error: unknown,
  companyId?: string
): Promise<GitHubSyncSettings> {
  const settings = materializeScopedSettings(normalizeSettings(await ctx.state.get(SETTINGS_SCOPE)), null, companyId);
  const errorDetails = buildSyncErrorDetails(error, {
    phase: 'configuration'
  });
  const message = isGitHubRateLimitError(error)
    ? buildSyncFailureMessage(error, {
        phase: 'configuration'
      })
    : isCompanyScopeDeniedError(error)
      ? COMPANY_SCOPE_DENIED_SYNC_MESSAGE
      : getErrorMessage(error).trim() || 'Unable to run GitHub sync.';

  return saveSettingsSyncState(
    ctx,
    settings,
    createErrorSyncState({
      message,
      trigger,
      syncedIssuesCount: settings.syncState.syncedIssuesCount ?? 0,
      createdIssuesCount: settings.syncState.createdIssuesCount ?? 0,
      skippedIssuesCount: settings.syncState.skippedIssuesCount ?? 0,
      erroredIssuesCount: 0,
      errorDetails,
      recentFailures: appendRecentSyncFailureLogEntry(
        undefined,
        createSyncFailureLogEntry({
          message,
          errorDetails
        })
      )
    }),
    companyId
  );
}

async function waitForSyncResultWithinGracePeriod(
  promise: Promise<GitHubSyncSettings>,
  timeoutMs: number
): Promise<GitHubSyncSettings | null> {
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;

  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = globalThis.setTimeout(() => resolve(null), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== null) {
      globalThis.clearTimeout(timer);
    }
  }
}

async function getActiveOrCurrentSyncState(
  ctx: PluginSetupContext,
  companyId?: string
): Promise<GitHubSyncSettings> {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  const activeRunningSync = getActiveRunningSyncForScope(normalizedCompanyId);
  if (activeRunningSync) {
    return activeRunningSync;
  }

  return reconcileOrphanedRunningSyncState(ctx, normalizedCompanyId);
}

function updateSyncFailureContext(
  current: SyncFailureContext,
  next: Partial<SyncFailureContext>
): void {
  if ('phase' in next) {
    current.phase = next.phase;
  }

  if ('repositoryUrl' in next) {
    current.repositoryUrl = next.repositoryUrl;
  }

  if ('githubIssueNumber' in next) {
    current.githubIssueNumber = next.githubIssueNumber;
  }
}

function cloneSyncFailureContext(context: SyncFailureContext): SyncFailureContext {
  return {
    ...(context.phase ? { phase: context.phase } : {}),
    ...(context.repositoryUrl ? { repositoryUrl: context.repositoryUrl } : {}),
    ...(context.githubIssueNumber !== undefined ? { githubIssueNumber: context.githubIssueNumber } : {})
  };
}

function recordRecoverableSyncFailure(
  ctx: PluginSetupContext,
  failures: SyncProcessingFailure[],
  error: unknown,
  context: SyncFailureContext
): void {
  const snapshot = cloneSyncFailureContext(context);
  failures.push({
    error,
    context: snapshot,
    occurredAt: new Date().toISOString()
  });

  ctx.logger.warn('GitHub sync skipped a failed item and continued.', {
    phase: snapshot.phase,
    repositoryUrl: snapshot.repositoryUrl,
    githubIssueNumber: snapshot.githubIssueNumber,
    error: getErrorMessage(error)
  });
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
  const paperclipBoardApiTokenRefs = normalizePaperclipBoardApiTokenRefs(record.paperclipBoardApiTokenRefs);
  const paperclipBoardApiTokensByCompanyId = normalizePaperclipBoardApiTokensByCompanyId(record.paperclipBoardApiTokensByCompanyId);
  const paperclipApiBaseUrl = normalizePaperclipApiBaseUrl(record.paperclipApiBaseUrl);
  const githubAppsByCompanyId = normalizeGitHubAppsByCompanyId(record.githubAppsByCompanyId);
  const githubAppPrivateKeyRefs = normalizeGitHubTokenRefs(record.githubAppPrivateKeyRefs);
  const githubWebhookSecretRefs = normalizeGitHubTokenRefs(record.githubWebhookSecretRefs);
  const githubEventRoutesByCompanyId = normalizeGitHubEventRoutesByCompanyId(record.githubEventRoutesByCompanyId);

  return {
    ...(githubAppsByCompanyId ? { githubAppsByCompanyId } : {}),
    ...(githubAppPrivateKeyRefs ? { githubAppPrivateKeyRefs } : {}),
    ...(githubWebhookSecretRefs ? { githubWebhookSecretRefs } : {}),
    ...(githubEventRoutesByCompanyId ? { githubEventRoutesByCompanyId } : {}),
    ...(githubTokenRefs ? { githubTokenRefs } : {}),
    ...(githubTokenRef ? { githubTokenRef } : {}),
    ...(githubToken ? { githubToken } : {}),
    ...(githubTokensByCompanyId ? { githubTokensByCompanyId } : {}),
    ...(paperclipBoardApiTokenRefs ? { paperclipBoardApiTokenRefs } : {}),
    ...(paperclipBoardApiTokensByCompanyId ? { paperclipBoardApiTokensByCompanyId } : {}),
    ...(paperclipApiBaseUrl ? { paperclipApiBaseUrl } : {})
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
        'Ignoring the GitHub Sync external config file because it is not valid JSON.',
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
      'Ignoring the GitHub Sync external config file because it could not be read.',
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
      ctx.logger.warn('Ignoring the GitHub Sync worker-local token fallback config file because it is not valid JSON.', {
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
    throw new Error('Could not resolve a Paperclip home directory for the GitHub Sync fallback token config.');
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
    ctx.logger.warn('GitHub Sync could not tighten permissions on the worker-local token fallback file.', {
      filePath: externalConfigFilePath,
      error: getErrorMessage(error)
    });
  }
}

async function writeExternalCompanyPaperclipBoardApiTokenFallback(
  ctx: PluginSetupContext,
  companyId: string,
  token: string
): Promise<void> {
  const externalConfigFilePath = getExternalConfigFilePath();
  if (!externalConfigFilePath) {
    throw new Error('Could not resolve a Paperclip home directory for the GitHub Sync fallback token config.');
  }

  const currentRecord = await readExternalConfigRecordForWrite(ctx, externalConfigFilePath);
  const currentCompanyTokens = normalizePaperclipBoardApiTokensByCompanyId(currentRecord.paperclipBoardApiTokensByCompanyId) ?? {};
  const nextRecord = {
    ...currentRecord,
    paperclipBoardApiTokensByCompanyId: {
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
    ctx.logger.warn('GitHub Sync could not tighten permissions on the worker-local token fallback file.', {
      filePath: externalConfigFilePath,
      error: getErrorMessage(error)
    });
  }
}

async function clearExternalCompanyPaperclipBoardApiTokenFallback(
  ctx: PluginSetupContext,
  companyId: string
): Promise<void> {
  const externalConfigFilePath = getExternalConfigFilePath();
  if (!externalConfigFilePath) {
    return;
  }

  const currentRecord = await readExternalConfigRecordForWrite(ctx, externalConfigFilePath);
  const currentCompanyTokens = normalizePaperclipBoardApiTokensByCompanyId(currentRecord.paperclipBoardApiTokensByCompanyId) ?? {};
  if (!(companyId in currentCompanyTokens)) {
    return;
  }

  const nextCompanyTokens = { ...currentCompanyTokens };
  delete nextCompanyTokens[companyId];
  const nextRecord = { ...currentRecord };
  if (Object.keys(nextCompanyTokens).length > 0) {
    nextRecord.paperclipBoardApiTokensByCompanyId = nextCompanyTokens;
  } else {
    delete nextRecord.paperclipBoardApiTokensByCompanyId;
  }

  await mkdir(dirname(externalConfigFilePath), { recursive: true });
  await writeFile(externalConfigFilePath, `${JSON.stringify(nextRecord, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });

  try {
    await chmod(externalConfigFilePath, 0o600);
  } catch (error) {
    ctx.logger.warn('GitHub Sync could not tighten permissions on the worker-local token fallback file.', {
      filePath: externalConfigFilePath,
      error: getErrorMessage(error)
    });
  }
}

async function shouldSeedExternalPaperclipBoardTokenFallback(
  ctx: PluginSetupContext,
  companyId: string,
  secretRef: string
): Promise<boolean> {
  try {
    return !(await resolvePluginSecret(ctx, secretRef, {
      companyId,
      configPath: getPaperclipBoardApiTokenRefConfigPath(companyId)
    })).trim();
  } catch (error) {
    ctx.logger.warn('Unable to resolve the saved Paperclip board API token while checking worker fallback necessity.', {
      companyId,
      secretRef,
      error: getErrorMessage(error)
    });
    return true;
  }
}

function normalizePaperclipBoardApiTokenRefs(value: unknown): PaperclipBoardApiTokenRefs | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, secretRef]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedSecretRef = normalizeSecretRef(secretRef);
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

function normalizePaperclipBoardAccessIdentityByCompanyId(
  value: unknown
): PaperclipBoardAccessIdentityByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, identityLabel]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedIdentityLabel = normalizeOptionalString(identityLabel);
      return normalizedCompanyId && normalizedIdentityLabel
        ? [normalizedCompanyId, normalizedIdentityLabel] as const
        : null;
    })
    .filter((entry): entry is readonly [string, string] => entry !== null);

  if (entries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(entries);
}

function normalizePaperclipBoardAccessUserIdByCompanyId(
  value: unknown
): PaperclipBoardAccessUserIdByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, userId]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedUserId = normalizeOptionalString(userId);
      return normalizedCompanyId && normalizedUserId
        ? [normalizedCompanyId, normalizedUserId] as const
        : null;
    })
    .filter((entry): entry is readonly [string, string] => entry !== null);

  if (entries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(entries);
}

function normalizeSyncCancellationRequest(value: unknown): SyncCancellationRequest | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const requestedAt =
    typeof (value as { requestedAt?: unknown }).requestedAt === 'string'
      ? (value as { requestedAt: string }).requestedAt.trim()
      : '';

  return requestedAt ? { requestedAt } : null;
}

function normalizeSyncState(value: unknown): SyncRunState {
  if (!value || typeof value !== 'object') {
    return DEFAULT_SETTINGS.syncState;
  }

  const record = value as Record<string, unknown>;
  const status = record.status;
  const lastRunTrigger = record.lastRunTrigger;
  const progress = normalizeSyncProgress(record.progress);
  const errorDetails = normalizeSyncErrorDetails(record.errorDetails);
  const recentFailures = normalizeSyncFailureLogEntries(record.recentFailures);

  return {
    status: status === 'running' || status === 'success' || status === 'error' || status === 'cancelled' ? status : 'idle',
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    ...(typeof record.checkedAt === 'string' ? { checkedAt: record.checkedAt } : {}),
    ...(typeof record.syncedIssuesCount === 'number' ? { syncedIssuesCount: record.syncedIssuesCount } : {}),
    ...(typeof record.createdIssuesCount === 'number' ? { createdIssuesCount: record.createdIssuesCount } : {}),
    ...(typeof record.skippedIssuesCount === 'number' ? { skippedIssuesCount: record.skippedIssuesCount } : {}),
    ...(typeof record.erroredIssuesCount === 'number' ? { erroredIssuesCount: record.erroredIssuesCount } : {}),
    ...(lastRunTrigger === 'manual' || lastRunTrigger === 'schedule' || lastRunTrigger === 'retry'
      ? { lastRunTrigger }
      : {}),
    ...(typeof record.cancelRequestedAt === 'string' ? { cancelRequestedAt: record.cancelRequestedAt } : {}),
    ...(progress ? { progress } : {}),
    ...(errorDetails ? { errorDetails } : {}),
    ...(recentFailures ? { recentFailures } : {})
  };
}

function normalizeMappings(value: unknown): RepositoryMapping[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.map((entry, index) => {
    const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
    const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : createMappingId(index);
    const repositoryInput = typeof record.repositoryUrl === 'string' ? record.repositoryUrl : '';
    const paperclipProjectName = typeof record.paperclipProjectName === 'string' ? record.paperclipProjectName : '';
    const paperclipProjectId = typeof record.paperclipProjectId === 'string' ? record.paperclipProjectId : undefined;
    const companyId = normalizeCompanyId(record.companyId);
    const parsedRepository = parseRepositoryReference(repositoryInput);

    return {
      id,
      repositoryUrl: parsedRepository?.url ?? repositoryInput.trim(),
      paperclipProjectName,
      paperclipProjectId,
      companyId
    };
  });
}

function coercePaperclipIssueStatus(value: unknown): PaperclipIssueStatus {
  return normalizePaperclipIssueStatus(value) ?? DEFAULT_IMPORTED_ISSUE_STATUS;
}

function normalizeGitHubUsername(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = stripNullBytes(value).trim().replace(/^@+/, '');
  return trimmed ? trimmed.toLowerCase() : undefined;
}

function buildGitHubUsernameAliases(value: unknown): string[] {
  const normalized = normalizeGitHubUsername(value);
  if (!normalized) {
    return [];
  }

  const aliases = new Set([normalized]);
  if (normalized.endsWith('[bot]')) {
    const withoutBotSuffix = normalized.slice(0, -'[bot]'.length);
    if (withoutBotSuffix) {
      aliases.add(withoutBotSuffix);
    }
  } else {
    aliases.add(`${normalized}[bot]`);
  }

  return [...aliases];
}

function parseIgnoredIssueAuthorUsernames(value: string): string[] {
  return value
    .split(/[\s,]+/g)
    .map((entry) => normalizeGitHubUsername(entry))
    .filter((entry): entry is string => Boolean(entry));
}

function normalizeIgnoredIssueAuthorUsernames(value: unknown): string[] {
  const entries = Array.isArray(value)
    ? value
      .map((entry) => normalizeGitHubUsername(entry))
      .filter((entry): entry is string => Boolean(entry))
    : typeof value === 'string'
      ? parseIgnoredIssueAuthorUsernames(value)
      : [];

  return [...new Set(entries)];
}

function normalizeAgentIds(value: unknown): string[] {
  const entries = Array.isArray(value)
    ? value
      .map((entry) => normalizeOptionalString(entry))
      .filter((entry): entry is string => Boolean(entry))
    : [];

  return [...new Set(entries)].sort((left, right) => left.localeCompare(right));
}

function normalizeAdvancedSettingsAssigneeOverride(
  record: Record<string, unknown>,
  keys: {
    agentId: keyof GitHubSyncAdvancedSettings;
    userId: keyof GitHubSyncAdvancedSettings;
  }
): Partial<GitHubSyncAdvancedSettings> {
  const userId = normalizeOptionalString(record[keys.userId as string]);
  if (userId) {
    return {
      [keys.userId]: userId
    } as Partial<GitHubSyncAdvancedSettings>;
  }

  const agentId = normalizeOptionalString(record[keys.agentId as string]);
  if (agentId) {
    return {
      [keys.agentId]: agentId
    } as Partial<GitHubSyncAdvancedSettings>;
  }

  return {};
}

function normalizeAdvancedSettings(value: unknown): GitHubSyncAdvancedSettings {
  if (!value || typeof value !== 'object') {
    return DEFAULT_ADVANCED_SETTINGS;
  }

  const record = value as Record<string, unknown>;
  const defaultStatus =
    'defaultStatus' in record
      ? coercePaperclipIssueStatus(record.defaultStatus)
      : DEFAULT_ADVANCED_SETTINGS.defaultStatus;
  const ignoredIssueAuthorUsernames =
    'ignoredIssueAuthorUsernames' in record
      ? normalizeIgnoredIssueAuthorUsernames(record.ignoredIssueAuthorUsernames)
      : DEFAULT_ADVANCED_SETTINGS.ignoredIssueAuthorUsernames;
  return {
    ...normalizeAdvancedSettingsAssigneeOverride(record, {
      agentId: 'defaultAssigneeAgentId',
      userId: 'defaultAssigneeUserId'
    }),
    ...normalizeAdvancedSettingsAssigneeOverride(record, {
      agentId: 'executorAssigneeAgentId',
      userId: 'executorAssigneeUserId'
    }),
    ...normalizeAdvancedSettingsAssigneeOverride(record, {
      agentId: 'reviewerAssigneeAgentId',
      userId: 'reviewerAssigneeUserId'
    }),
    ...normalizeAdvancedSettingsAssigneeOverride(record, {
      agentId: 'approverAssigneeAgentId',
      userId: 'approverAssigneeUserId'
    }),
    defaultStatus,
    ignoredIssueAuthorUsernames
  };
}

function normalizeCompanyAdvancedSettingsByCompanyId(value: unknown): CompanyAdvancedSettingsByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, settings]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      return normalizedCompanyId
        ? [normalizedCompanyId, normalizeAdvancedSettings(settings)] as const
        : null;
    })
    .filter((entry): entry is readonly [string, GitHubSyncAdvancedSettings] => entry !== null);

  if (entries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(entries);
}

function getCompanyAdvancedSettings(
  settings: Pick<GitHubSyncSettings, 'companyAdvancedSettingsByCompanyId'>,
  companyId?: string
): GitHubSyncAdvancedSettings {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return DEFAULT_ADVANCED_SETTINGS;
  }

  return normalizeAdvancedSettings(settings.companyAdvancedSettingsByCompanyId?.[normalizedCompanyId]);
}

function getNormalizedMappingRepositoryUrl(mapping: Pick<RepositoryMapping, 'repositoryUrl'>): string {
  return parseRepositoryReference(mapping.repositoryUrl)?.url ?? mapping.repositoryUrl.trim();
}

function normalizeScheduleFrequencyMinutes(value: unknown): number {
  const numericValue =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value.trim())
        : NaN;

  if (!Number.isFinite(numericValue) || numericValue < 1) {
    return DEFAULT_SCHEDULE_FREQUENCY_MINUTES;
  }

  return Math.floor(numericValue);
}

function normalizeSyncStateByCompanyId(value: unknown): SyncStateByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, syncState]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      return normalizedCompanyId
        ? [normalizedCompanyId, normalizeSyncState(syncState)] as const
        : null;
    })
    .filter((entry): entry is readonly [string, SyncRunState] => entry !== null);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function normalizeScheduleFrequencyMinutesByCompanyId(value: unknown): ScheduleFrequencyMinutesByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, scheduleFrequencyMinutes]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      return normalizedCompanyId
        ? [normalizedCompanyId, normalizeScheduleFrequencyMinutes(scheduleFrequencyMinutes)] as const
        : null;
    })
    .filter((entry): entry is readonly [string, number] => entry !== null);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function normalizePaperclipApiBaseUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    return new URL(trimmed).origin;
  } catch {
    return undefined;
  }
}

function normalizePaperclipApiBaseUrlByCompanyId(value: unknown): PaperclipApiBaseUrlByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, paperclipApiBaseUrl]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedPaperclipApiBaseUrl = normalizePaperclipApiBaseUrl(paperclipApiBaseUrl);
      return normalizedCompanyId && normalizedPaperclipApiBaseUrl
        ? [normalizedCompanyId, normalizedPaperclipApiBaseUrl] as const
        : null;
    })
    .filter((entry): entry is readonly [string, string] => entry !== null);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function resolvePaperclipApiBaseUrl(...values: unknown[]): string | undefined {
  for (const value of values) {
    const normalizedValue = normalizePaperclipApiBaseUrl(value);
    if (normalizedValue) {
      return normalizedValue;
    }
  }

  return undefined;
}

function getConfiguredPaperclipApiBaseUrl(
  settings: Pick<GitHubSyncSettings, 'paperclipApiBaseUrl' | 'paperclipApiBaseUrlByCompanyId'> | null | undefined,
  config: Pick<GitHubSyncConfig, 'paperclipApiBaseUrl'> | null | undefined,
  companyId?: string
): string | undefined {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  return normalizedCompanyId
    ? resolvePaperclipApiBaseUrl(
        config?.paperclipApiBaseUrl,
        settings?.paperclipApiBaseUrlByCompanyId?.[normalizedCompanyId],
        settings?.paperclipApiBaseUrl
      )
    : resolvePaperclipApiBaseUrl(config?.paperclipApiBaseUrl, settings?.paperclipApiBaseUrl);
}

function resolveTrustedPaperclipApiBaseUrlInput(
  value: unknown,
  settings: Pick<GitHubSyncSettings, 'paperclipApiBaseUrl' | 'paperclipApiBaseUrlByCompanyId'> | null | undefined,
  config: Pick<GitHubSyncConfig, 'paperclipApiBaseUrl'> | null | undefined,
  companyId?: string
): string | undefined {
  const requestedPaperclipApiBaseUrl = normalizePaperclipApiBaseUrl(value);
  const configuredPaperclipApiBaseUrl = normalizePaperclipApiBaseUrl(config?.paperclipApiBaseUrl);
  const normalizedCompanyId = normalizeCompanyId(companyId);
  const savedCompanyPaperclipApiBaseUrl = normalizedCompanyId
    ? normalizePaperclipApiBaseUrl(settings?.paperclipApiBaseUrlByCompanyId?.[normalizedCompanyId])
    : undefined;
  const savedPaperclipApiBaseUrl = normalizePaperclipApiBaseUrl(settings?.paperclipApiBaseUrl);

  if (!requestedPaperclipApiBaseUrl) {
    return configuredPaperclipApiBaseUrl ?? savedCompanyPaperclipApiBaseUrl ?? savedPaperclipApiBaseUrl;
  }

  if (configuredPaperclipApiBaseUrl) {
    if (requestedPaperclipApiBaseUrl !== configuredPaperclipApiBaseUrl) {
      throw new Error(
        'Paperclip API URL must match the trusted plugin config origin. Open GitHub Sync from the current Paperclip host and try again.'
      );
    }

    return configuredPaperclipApiBaseUrl;
  }

  if (savedCompanyPaperclipApiBaseUrl && requestedPaperclipApiBaseUrl === savedCompanyPaperclipApiBaseUrl) {
    return savedCompanyPaperclipApiBaseUrl;
  }

  if (savedPaperclipApiBaseUrl && requestedPaperclipApiBaseUrl === savedPaperclipApiBaseUrl) {
    return savedPaperclipApiBaseUrl;
  }

  throw new Error(
    'Paperclip API URL is not trusted yet. Open GitHub Sync settings inside Paperclip from the current host before retrying.'
  );
}

function normalizeSettings(value: unknown): GitHubSyncSettings {
  if (!value || typeof value !== 'object') {
    return DEFAULT_SETTINGS;
  }

  const record = value as Record<string, unknown>;
  const syncStateByCompanyId = normalizeSyncStateByCompanyId(record.syncStateByCompanyId);
  const scheduleFrequencyMinutesByCompanyId = normalizeScheduleFrequencyMinutesByCompanyId(
    record.scheduleFrequencyMinutesByCompanyId
  );
  const paperclipApiBaseUrl = resolvePaperclipApiBaseUrl(record.paperclipApiBaseUrl);
  const paperclipApiBaseUrlByCompanyId = normalizePaperclipApiBaseUrlByCompanyId(record.paperclipApiBaseUrlByCompanyId);
  const githubTokenRefs = normalizeGitHubTokenRefs(record.githubTokenRefs);
  const githubTokenLoginByCompanyId = normalizeGitHubTokenLoginByCompanyId(record.githubTokenLoginByCompanyId);
  const githubTokenRef = normalizeGitHubTokenRef(record.githubTokenRef);
  const githubTokenLogin = normalizeOptionalString(record.githubTokenLogin);
  const paperclipBoardApiTokenRefs = normalizePaperclipBoardApiTokenRefs(record.paperclipBoardApiTokenRefs);
  const paperclipBoardAccessIdentityByCompanyId = normalizePaperclipBoardAccessIdentityByCompanyId(
    record.paperclipBoardAccessIdentityByCompanyId
  );
  const paperclipBoardAccessUserIdByCompanyId = normalizePaperclipBoardAccessUserIdByCompanyId(
    record.paperclipBoardAccessUserIdByCompanyId
  );
  const companyAdvancedSettingsByCompanyId = normalizeCompanyAdvancedSettingsByCompanyId(record.companyAdvancedSettingsByCompanyId);

  return {
    mappings: normalizeMappings(record.mappings),
    syncState: normalizeSyncState(record.syncState),
    ...(syncStateByCompanyId ? { syncStateByCompanyId } : {}),
    scheduleFrequencyMinutes: normalizeScheduleFrequencyMinutes(record.scheduleFrequencyMinutes),
    ...(scheduleFrequencyMinutesByCompanyId ? { scheduleFrequencyMinutesByCompanyId } : {}),
    ...(paperclipApiBaseUrl ? { paperclipApiBaseUrl } : {}),
    ...(paperclipApiBaseUrlByCompanyId ? { paperclipApiBaseUrlByCompanyId } : {}),
    ...(githubTokenRefs ? { githubTokenRefs } : {}),
    ...(githubTokenLoginByCompanyId ? { githubTokenLoginByCompanyId } : {}),
    ...(githubTokenRef ? { githubTokenRef } : {}),
    ...(githubTokenLogin ? { githubTokenLogin } : {}),
    ...(paperclipBoardApiTokenRefs ? { paperclipBoardApiTokenRefs } : {}),
    ...(paperclipBoardAccessIdentityByCompanyId ? { paperclipBoardAccessIdentityByCompanyId } : {}),
    ...(paperclipBoardAccessUserIdByCompanyId ? { paperclipBoardAccessUserIdByCompanyId } : {}),
    ...(companyAdvancedSettingsByCompanyId ? { companyAdvancedSettingsByCompanyId } : {}),
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : undefined
  };
}

function getIsoDayString(value: unknown): string {
  return coerceDate(value).toISOString().slice(0, 10);
}

function parseDateValue(value: unknown): Date | undefined {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value;
  }

  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }

  return undefined;
}

function normalizeIsoDayString(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }

  return parseDateValue(value.trim())?.toISOString().slice(0, 10);
}

function normalizeIsoTimestampString(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }

  return parseDateValue(value.trim())?.toISOString();
}

function normalizeCompanyBacklogSnapshot(value: unknown): CompanyBacklogSnapshot | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const day = normalizeIsoDayString(record.day);
  const capturedAt = normalizeIsoTimestampString(record.capturedAt);
  const openIssueCount =
    typeof record.openIssueCount === 'number' && record.openIssueCount >= 0
      ? Math.floor(record.openIssueCount)
      : NaN;
  const repositoryCount =
    typeof record.repositoryCount === 'number' && record.repositoryCount >= 0
      ? Math.floor(record.repositoryCount)
      : NaN;

  if (!day || !capturedAt || Number.isNaN(openIssueCount) || Number.isNaN(repositoryCount)) {
    return null;
  }

  return {
    day,
    capturedAt,
    openIssueCount,
    repositoryCount
  };
}

function normalizeCompanyBacklogSnapshots(value: unknown): CompanyBacklogSnapshot[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const snapshotsByDay = new Map<string, CompanyBacklogSnapshot>();
  for (const entry of value) {
    const snapshot = normalizeCompanyBacklogSnapshot(entry);
    if (!snapshot) {
      continue;
    }

    const existing = snapshotsByDay.get(snapshot.day);
    if (!existing || existing.capturedAt.localeCompare(snapshot.capturedAt) <= 0) {
      snapshotsByDay.set(snapshot.day, snapshot);
    }
  }

  return [...snapshotsByDay.values()]
    .sort((left, right) => left.day.localeCompare(right.day))
    .slice(-MAX_COMPANY_BACKLOG_SNAPSHOTS);
}

function createEmptyCompanyActivityRollup(day: string, updatedAt: string): CompanyActivityRollup {
  return {
    day,
    updatedAt,
    githubIssuesClosedCount: 0,
    paperclipPullRequestsCreatedCount: 0
  };
}

function normalizeCompanyActivityRollup(value: unknown): CompanyActivityRollup | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const day = normalizeIsoDayString(record.day);
  const updatedAt = normalizeIsoTimestampString(record.updatedAt);
  const githubIssuesClosedCount =
    typeof record.githubIssuesClosedCount === 'number' && record.githubIssuesClosedCount >= 0
      ? Math.floor(record.githubIssuesClosedCount)
      : 0;
  const paperclipPullRequestsCreatedCount =
    typeof record.paperclipPullRequestsCreatedCount === 'number' && record.paperclipPullRequestsCreatedCount >= 0
      ? Math.floor(record.paperclipPullRequestsCreatedCount)
      : 0;
  const paperclipPullRequestsMergedCount =
    typeof record.paperclipPullRequestsMergedCount === 'number' && record.paperclipPullRequestsMergedCount >= 0
      ? Math.floor(record.paperclipPullRequestsMergedCount)
      : undefined;

  if (!day || !updatedAt) {
    return null;
  }

  return {
    day,
    updatedAt,
    githubIssuesClosedCount,
    paperclipPullRequestsCreatedCount,
    ...(paperclipPullRequestsMergedCount !== undefined
      ? { paperclipPullRequestsMergedCount }
      : {})
  };
}

function normalizeCompanyActivityRollups(value: unknown): CompanyActivityRollup[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const rollupsByDay = new Map<string, CompanyActivityRollup>();
  for (const entry of value) {
    const rollup = normalizeCompanyActivityRollup(entry);
    if (!rollup) {
      continue;
    }

    const existing = rollupsByDay.get(rollup.day);
    if (!existing || existing.updatedAt.localeCompare(rollup.updatedAt) <= 0) {
      rollupsByDay.set(rollup.day, rollup);
    }
  }

  return [...rollupsByDay.values()]
    .sort((left, right) => left.day.localeCompare(right.day))
    .slice(-MAX_COMPANY_ACTIVITY_ROLLUPS);
}

function normalizeCompanyMetricEventKeyRecord(value: unknown): CompanyMetricEventKeyRecord | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const key = typeof record.key === 'string' && record.key.trim() ? record.key.trim() : '';
  const recordedAt = typeof record.recordedAt === 'string' ? coerceDate(record.recordedAt).toISOString() : undefined;
  if (!key || !recordedAt) {
    return null;
  }

  return {
    key,
    recordedAt
  };
}

function normalizeCompanyMetricEventKeyRecords(value: unknown): CompanyMetricEventKeyRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const entries = value
    .map((entry) => normalizeCompanyMetricEventKeyRecord(entry))
    .filter((entry): entry is CompanyMetricEventKeyRecord => entry !== null)
    .sort((left, right) => left.recordedAt.localeCompare(right.recordedAt));
  const keys = new Set<string>();
  const deduped: CompanyMetricEventKeyRecord[] = [];

  for (const entry of entries) {
    if (keys.has(entry.key)) {
      continue;
    }

    keys.add(entry.key);
    deduped.push(entry);
  }

  return deduped.slice(-MAX_COMPANY_METRIC_EVENT_KEYS);
}

function normalizeCompanyBacklogSnapshotsByCompanyId(value: unknown): CompanyBacklogSnapshotsByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, snapshots]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedSnapshots = normalizeCompanyBacklogSnapshots(snapshots);
      return normalizedCompanyId && normalizedSnapshots.length > 0
        ? [normalizedCompanyId, normalizedSnapshots] as const
        : null;
    })
    .filter((entry): entry is readonly [string, CompanyBacklogSnapshot[]] => entry !== null);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function normalizeCompanyActivityRollupsByCompanyId(value: unknown): CompanyActivityRollupsByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, rollups]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedRollups = normalizeCompanyActivityRollups(rollups);
      return normalizedCompanyId && normalizedRollups.length > 0
        ? [normalizedCompanyId, normalizedRollups] as const
        : null;
    })
    .filter((entry): entry is readonly [string, CompanyActivityRollup[]] => entry !== null);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function normalizeCompanyMetricEventKeysByCompanyId(value: unknown): CompanyMetricEventKeysByCompanyId | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const entries = Object.entries(value as Record<string, unknown>)
    .map(([companyId, records]) => {
      const normalizedCompanyId = normalizeCompanyId(companyId);
      const normalizedRecords = normalizeCompanyMetricEventKeyRecords(records);
      return normalizedCompanyId && normalizedRecords.length > 0
        ? [normalizedCompanyId, normalizedRecords] as const
        : null;
    })
    .filter((entry): entry is readonly [string, CompanyMetricEventKeyRecord[]] => entry !== null);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function normalizeCompanyKpiState(value: unknown): CompanyKpiState {
  if (!value || typeof value !== 'object') {
    return {};
  }

  const record = value as Record<string, unknown>;
  const backlogSnapshotsByCompanyId = normalizeCompanyBacklogSnapshotsByCompanyId(record.backlogSnapshotsByCompanyId);
  const activityRollupsByCompanyId = normalizeCompanyActivityRollupsByCompanyId(record.activityRollupsByCompanyId);
  const metricEventKeysByCompanyId = normalizeCompanyMetricEventKeysByCompanyId(record.metricEventKeysByCompanyId);

  return {
    ...(backlogSnapshotsByCompanyId ? { backlogSnapshotsByCompanyId } : {}),
    ...(activityRollupsByCompanyId ? { activityRollupsByCompanyId } : {}),
    ...(metricEventKeysByCompanyId ? { metricEventKeysByCompanyId } : {})
  };
}

function getScopedSyncState(
  settings: Pick<GitHubSyncSettings, 'syncState' | 'syncStateByCompanyId'>,
  companyId?: string
): SyncRunState {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return normalizeSyncState(settings.syncState);
  }

  const scopedSyncState = settings.syncStateByCompanyId?.[normalizedCompanyId];
  return scopedSyncState ? normalizeSyncState(scopedSyncState) : normalizeSyncState(settings.syncState);
}

function getScopedScheduleFrequencyMinutes(
  settings: Pick<GitHubSyncSettings, 'scheduleFrequencyMinutes' | 'scheduleFrequencyMinutesByCompanyId'>,
  companyId?: string
): number {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return normalizeScheduleFrequencyMinutes(settings.scheduleFrequencyMinutes);
  }

  const scopedScheduleFrequencyMinutes = settings.scheduleFrequencyMinutesByCompanyId?.[normalizedCompanyId];
  return scopedScheduleFrequencyMinutes !== undefined
    ? normalizeScheduleFrequencyMinutes(scopedScheduleFrequencyMinutes)
    : normalizeScheduleFrequencyMinutes(settings.scheduleFrequencyMinutes);
}

function materializeScopedSettings(
  settings: GitHubSyncSettings,
  config: Pick<GitHubSyncConfig, 'paperclipApiBaseUrl'> | null | undefined,
  companyId?: string
): GitHubSyncSettings {
  const syncState = getScopedSyncState(settings, companyId);
  const scheduleFrequencyMinutes = getScopedScheduleFrequencyMinutes(settings, companyId);
  const paperclipApiBaseUrl = getConfiguredPaperclipApiBaseUrl(settings, config, companyId);

  return {
    ...settings,
    syncState,
    scheduleFrequencyMinutes,
    ...(paperclipApiBaseUrl ? { paperclipApiBaseUrl } : {})
  };
}

function upsertScopedSyncState(
  settings: GitHubSyncSettings,
  syncState: SyncRunState,
  companyId?: string
): GitHubSyncSettings {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return {
      ...settings,
      syncState
    };
  }

  return {
    ...settings,
    syncState,
    syncStateByCompanyId: {
      ...(settings.syncStateByCompanyId ?? {}),
      [normalizedCompanyId]: syncState
    }
  };
}

function upsertScopedScheduleFrequencyMinutes(
  settings: GitHubSyncSettings,
  scheduleFrequencyMinutes: number,
  companyId?: string
): GitHubSyncSettings {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return {
      ...settings,
      scheduleFrequencyMinutes
    };
  }

  return {
    ...settings,
    scheduleFrequencyMinutes,
    scheduleFrequencyMinutesByCompanyId: {
      ...(settings.scheduleFrequencyMinutesByCompanyId ?? {}),
      [normalizedCompanyId]: scheduleFrequencyMinutes
    }
  };
}

function upsertScopedPaperclipApiBaseUrl(
  settings: GitHubSyncSettings,
  paperclipApiBaseUrl: string | undefined,
  companyId?: string
): GitHubSyncSettings {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return {
      ...settings,
      ...(paperclipApiBaseUrl ? { paperclipApiBaseUrl } : {})
    };
  }

  const nextPaperclipApiBaseUrlByCompanyId = {
    ...(settings.paperclipApiBaseUrlByCompanyId ?? {})
  };
  if (paperclipApiBaseUrl) {
    nextPaperclipApiBaseUrlByCompanyId[normalizedCompanyId] = paperclipApiBaseUrl;
  } else {
    delete nextPaperclipApiBaseUrlByCompanyId[normalizedCompanyId];
  }

  return {
    ...settings,
    ...(paperclipApiBaseUrl ? { paperclipApiBaseUrl } : {}),
    ...(Object.keys(nextPaperclipApiBaseUrlByCompanyId).length > 0
      ? { paperclipApiBaseUrlByCompanyId: nextPaperclipApiBaseUrlByCompanyId }
      : {})
  };
}

function getScopedSyncTarget(companyId: string): ResolvedSyncTarget {
  return {
    kind: 'company',
    companyId,
    displayLabel: 'this company'
  };
}

function getSyncableMappingsForScope(mappings: RepositoryMapping[], companyId?: string): RepositoryMapping[] {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  return normalizedCompanyId
    ? getSyncableMappingsForTarget(mappings, getScopedSyncTarget(normalizedCompanyId))
    : getSyncableMappings(mappings);
}

function hasAnyScopedValue<T>(valueByCompanyId: Record<string, T> | undefined): boolean {
  return Boolean(valueByCompanyId && Object.keys(valueByCompanyId).length > 0);
}

function getCompanyBacklogSnapshots(state: CompanyKpiState, companyId?: string): CompanyBacklogSnapshot[] {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return [];
  }

  return normalizeCompanyBacklogSnapshots(state.backlogSnapshotsByCompanyId?.[normalizedCompanyId]);
}

function getCompanyActivityRollups(state: CompanyKpiState, companyId?: string): CompanyActivityRollup[] {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return [];
  }

  return normalizeCompanyActivityRollups(state.activityRollupsByCompanyId?.[normalizedCompanyId]);
}

function upsertCompanyBacklogSnapshot(
  state: CompanyKpiState,
  companyId: string,
  snapshot: CompanyBacklogSnapshot
): CompanyKpiState {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return state;
  }

  const nextSnapshots = [
    ...getCompanyBacklogSnapshots(state, normalizedCompanyId).filter((entry) => entry.day !== snapshot.day),
    snapshot
  ]
    .sort((left, right) => left.day.localeCompare(right.day))
    .slice(-MAX_COMPANY_BACKLOG_SNAPSHOTS);

  return {
    ...state,
    backlogSnapshotsByCompanyId: {
      ...(state.backlogSnapshotsByCompanyId ?? {}),
      [normalizedCompanyId]: nextSnapshots
    }
  };
}

function incrementCompanyActivityRollup(
  state: CompanyKpiState,
  params: {
    companyId: string;
    metric: CompanyActivityMetricName;
    count?: number;
    occurredAt?: string;
  }
): CompanyKpiState {
  const normalizedCompanyId = normalizeCompanyId(params.companyId);
  if (!normalizedCompanyId) {
    return state;
  }

  const occurredAt = coerceDate(params.occurredAt ?? new Date()).toISOString();
  const day = getIsoDayString(occurredAt);
  const count = Math.max(1, Math.floor(params.count ?? 1));
  const nextRollups = [...getCompanyActivityRollups(state, normalizedCompanyId)];
  const existingIndex = nextRollups.findIndex((entry) => entry.day === day);
  const existing = existingIndex >= 0 ? nextRollups[existingIndex] : createEmptyCompanyActivityRollup(day, occurredAt);
  const updated: CompanyActivityRollup = {
    ...existing,
    updatedAt: occurredAt,
    [params.metric]: existing[params.metric] + count
  };

  if (existingIndex >= 0) {
    nextRollups.splice(existingIndex, 1, updated);
  } else {
    nextRollups.push(updated);
  }

  nextRollups.sort((left, right) => left.day.localeCompare(right.day));

  return {
    ...state,
    activityRollupsByCompanyId: {
      ...(state.activityRollupsByCompanyId ?? {}),
      [normalizedCompanyId]: nextRollups.slice(-MAX_COMPANY_ACTIVITY_ROLLUPS)
    }
  };
}

function hasRecordedCompanyMetricEventKey(
  state: CompanyKpiState,
  companyId: string,
  eventKey: string
): boolean {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId || !eventKey.trim()) {
    return false;
  }

  return (state.metricEventKeysByCompanyId?.[normalizedCompanyId] ?? []).some((entry) => entry.key === eventKey);
}

function rememberCompanyMetricEventKey(
  state: CompanyKpiState,
  companyId: string,
  eventKey: string,
  recordedAt: string
): CompanyKpiState {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  const trimmedKey = eventKey.trim();
  if (!normalizedCompanyId || !trimmedKey) {
    return state;
  }

  const nextRecords = [
    ...(state.metricEventKeysByCompanyId?.[normalizedCompanyId] ?? []).filter((entry) => entry.key !== trimmedKey),
    {
      key: trimmedKey,
      recordedAt
    }
  ]
    .sort((left, right) => left.recordedAt.localeCompare(right.recordedAt))
    .slice(-MAX_COMPANY_METRIC_EVENT_KEYS);

  return {
    ...state,
    metricEventKeysByCompanyId: {
      ...(state.metricEventKeysByCompanyId ?? {}),
      [normalizedCompanyId]: nextRecords
    }
  };
}

function buildCompanyMetricEventKey(params: {
  metric: CompanyActivityMetricName;
  eventKey?: string;
  repositoryUrl?: string;
  pullRequestNumber?: number;
  pullRequestUrl?: string;
}): string | undefined {
  const pullRequestUrl = normalizeGitHubPullRequestHtmlUrl(params.pullRequestUrl);
  if (pullRequestUrl) {
    return `${params.metric}:${pullRequestUrl}`;
  }

  const repository = typeof params.repositoryUrl === 'string' ? parseRepositoryReference(params.repositoryUrl) : null;
  const pullRequestNumber =
    typeof params.pullRequestNumber === 'number' && params.pullRequestNumber >= 1
      ? Math.floor(params.pullRequestNumber)
      : undefined;
  if (repository && pullRequestNumber) {
    return `${params.metric}:${repository.url}/pull/${pullRequestNumber}`;
  }

  const explicitEventKey = normalizeOptionalString(params.eventKey);
  if (explicitEventKey) {
    return `${params.metric}:${explicitEventKey}`;
  }

  return undefined;
}

function recordCompanyActivityMetricEvent(
  state: CompanyKpiState,
  params: {
    companyId: string;
    metric: CompanyActivityMetricName;
    count?: number;
    occurredAt?: string;
    eventKey?: string;
    repositoryUrl?: string;
    pullRequestNumber?: number;
    pullRequestUrl?: string;
  }
): {
  state: CompanyKpiState;
  recorded: boolean;
  eventKey?: string;
} {
  const normalizedCompanyId = normalizeCompanyId(params.companyId);
  if (!normalizedCompanyId) {
    return {
      state,
      recorded: false
    };
  }

  const occurredAt = coerceDate(params.occurredAt ?? new Date()).toISOString();
  const eventKey = buildCompanyMetricEventKey({
    metric: params.metric,
    eventKey: params.eventKey,
    repositoryUrl: params.repositoryUrl,
    pullRequestNumber: params.pullRequestNumber,
    pullRequestUrl: params.pullRequestUrl
  });

  if (eventKey && hasRecordedCompanyMetricEventKey(state, normalizedCompanyId, eventKey)) {
    return {
      state,
      recorded: false,
      eventKey
    };
  }

  let nextState = incrementCompanyActivityRollup(state, {
    companyId: normalizedCompanyId,
    metric: params.metric,
    count: params.count,
    occurredAt
  });
  if (eventKey) {
    nextState = rememberCompanyMetricEventKey(nextState, normalizedCompanyId, eventKey, occurredAt);
  }

  return {
    state: nextState,
    recorded: true,
    ...(eventKey ? { eventKey } : {})
  };
}

function normalizeSelectedPullRequestGate(value: unknown): GitHubPullRequestReference | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const repositoryUrl = normalizeOptionalString(record.repositoryUrl);
  const number = typeof record.number === 'number' && Number.isInteger(record.number) && record.number > 0
    ? record.number
    : undefined;
  if (!repositoryUrl || !number) return undefined;
  try {
    return {
      repositoryUrl: getNormalizedMappingRepositoryUrl({ repositoryUrl }).toLowerCase(),
      number
    };
  } catch {
    return undefined;
  }
}

function normalizeImportRegistry(value: unknown): ImportedIssueRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry) => {
      if (!entry || typeof entry !== 'object') {
        return null;
      }

      const record = entry as Record<string, unknown>;
      const mappingId = typeof record.mappingId === 'string' ? record.mappingId : '';
      const githubIssueId = typeof record.githubIssueId === 'number' ? record.githubIssueId : NaN;
      const githubIssueNumber = typeof record.githubIssueNumber === 'number' ? record.githubIssueNumber : undefined;
      const paperclipIssueId = typeof record.paperclipIssueId === 'string' ? record.paperclipIssueId : '';
      const importedAt = typeof record.importedAt === 'string' ? record.importedAt : '';
      const repositoryUrl =
        typeof record.repositoryUrl === 'string' && record.repositoryUrl.trim()
          ? getNormalizedMappingRepositoryUrl({
              repositoryUrl: record.repositoryUrl
            })
          : undefined;
      const paperclipProjectId =
        typeof record.paperclipProjectId === 'string' && record.paperclipProjectId.trim()
          ? record.paperclipProjectId.trim()
          : undefined;
      const companyId =
        typeof record.companyId === 'string' && record.companyId.trim() ? record.companyId.trim() : undefined;
      const lastSeenCommentCount =
        typeof record.lastSeenCommentCount === 'number' && record.lastSeenCommentCount >= 0
          ? Math.floor(record.lastSeenCommentCount)
          : undefined;
      const lastSeenGitHubState =
        record.lastSeenGitHubState === 'open' || record.lastSeenGitHubState === 'closed'
          ? record.lastSeenGitHubState
          : undefined;
      const linkedPullRequestCommentCounts = normalizeGitHubPullRequestCommentCountRecords(
        record.linkedPullRequestCommentCounts
      );
      const remoteActionFingerprint =
        typeof record.remoteActionFingerprint === 'string' && /^[a-f0-9]{64}$/.test(record.remoteActionFingerprint)
          ? record.remoteActionFingerprint
          : undefined;
      const selectedPullRequestGate = normalizeSelectedPullRequestGate(record.selectedPullRequestGate);
      const pendingRemoteActionWake = normalizePendingRemoteActionWake(record.pendingRemoteActionWake);
      const activationPending = record.activationPending === true;

      if (!mappingId || Number.isNaN(githubIssueId) || !paperclipIssueId || !importedAt) {
        return null;
      }

      return {
        mappingId,
        githubIssueId,
        ...(githubIssueNumber !== undefined ? { githubIssueNumber } : {}),
        paperclipIssueId,
        importedAt,
        ...(repositoryUrl ? { repositoryUrl } : {}),
        ...(paperclipProjectId ? { paperclipProjectId } : {}),
        ...(companyId ? { companyId } : {}),
        ...(lastSeenCommentCount !== undefined ? { lastSeenCommentCount } : {}),
        ...(lastSeenGitHubState ? { lastSeenGitHubState } : {}),
        ...(linkedPullRequestCommentCounts.length > 0 ? { linkedPullRequestCommentCounts } : {}),
        ...(remoteActionFingerprint ? { remoteActionFingerprint } : {}),
        ...(selectedPullRequestGate ? { selectedPullRequestGate } : {}),
        ...(pendingRemoteActionWake ? { pendingRemoteActionWake } : {}),
        ...(activationPending ? { activationPending: true } : {})
      };
    })
    .filter((entry): entry is ImportedIssueRecord => entry !== null);
}

function normalizePendingRemoteActionWake(value: unknown): PendingRemoteActionWake | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const fingerprint = typeof record.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(record.fingerprint)
    ? record.fingerprint
    : undefined;
  const assigneeAgentId = normalizeOptionalString(record.assigneeAgentId);
  const reason = normalizeOptionalString(record.reason);
  const mutation = record.mutation === 'import' ? 'import' : 'status_transition';
  const previousStatus = normalizePaperclipIssueStatus(record.previousStatus);
  const nextStatus = normalizePaperclipIssueStatus(record.nextStatus);
  if (!fingerprint || !assigneeAgentId || !reason) return undefined;
  return {
    fingerprint,
    assigneeAgentId,
    reason: reason.slice(0, 500),
    mutation,
    ...(previousStatus ? { previousStatus } : {}),
    ...(nextStatus ? { nextStatus } : {})
  };
}

function normalizeRemoteActionRegistry(value: unknown): RemoteActionRecord[] {
  if (!Array.isArray(value)) return [];
  const recordsByKey = new Map<string, RemoteActionRecord>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const key = normalizeOptionalString(record.key);
    if (!key || key.length > 500) continue;
    const fingerprint = typeof record.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(record.fingerprint)
      ? record.fingerprint
      : undefined;
    const pendingWake = normalizePendingRemoteActionWake(record.pendingWake);
    const linkedPullRequestCommentCounts = normalizeGitHubPullRequestCommentCountRecords(
      record.linkedPullRequestCommentCounts
    );
    const selectedPullRequestGate = normalizeSelectedPullRequestGate(record.selectedPullRequestGate);
    const previous = recordsByKey.get(key);
    recordsByKey.set(key, {
      key,
      ...(fingerprint ? { fingerprint } : previous?.fingerprint ? { fingerprint: previous.fingerprint } : {}),
      ...(pendingWake ? { pendingWake } : previous?.pendingWake ? { pendingWake: previous.pendingWake } : {}),
      ...(linkedPullRequestCommentCounts.length > 0
        ? { linkedPullRequestCommentCounts }
        : previous?.linkedPullRequestCommentCounts
          ? { linkedPullRequestCommentCounts: previous.linkedPullRequestCommentCounts }
          : {}),
      ...(selectedPullRequestGate
        ? { selectedPullRequestGate }
        : previous?.selectedPullRequestGate
          ? { selectedPullRequestGate: previous.selectedPullRequestGate }
          : {})
    });
  }

  const records = [...recordsByKey.values()];
  const pendingRecords = records
    .filter((record) => record.pendingWake)
    .sort((left, right) => left.key.localeCompare(right.key));
  if (pendingRecords.length > MAX_REMOTE_ACTION_REGISTRY_RECORDS) {
    throw new Error(
      `Remote action registry contains ${pendingRecords.length} pending wakes; maximum is ${MAX_REMOTE_ACTION_REGISTRY_RECORDS}`
    );
  }
  const retainedKeys = new Set(pendingRecords.map((record) => record.key));
  for (const record of records.sort((left, right) => left.key.localeCompare(right.key))) {
    if (retainedKeys.size >= MAX_REMOTE_ACTION_REGISTRY_RECORDS) break;
    retainedKeys.add(record.key);
  }
  return records
    .filter((record) => retainedKeys.has(record.key))
    .sort((left, right) => left.key.localeCompare(right.key));
}

function normalizeExternalGitHubLinkCompanyIndex(value: unknown): ExternalGitHubLinkCompanyIndex {
  const rawCompanyIds = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as Record<string, unknown>).companyIds)
      ? (value as { companyIds: unknown[] }).companyIds
      : [];
  const companyIds = [
    ...new Set(
      rawCompanyIds
        .map((entry) => normalizeCompanyId(entry))
        .filter((companyId): companyId is string => Boolean(companyId))
    )
  ].sort();
  const updatedAt =
    value && typeof value === 'object' && typeof (value as Record<string, unknown>).updatedAt === 'string'
      ? ((value as Record<string, unknown>).updatedAt as string).trim()
      : undefined;

  return {
    companyIds,
    ...(updatedAt ? { updatedAt } : {})
  };
}

async function getExternalGitHubLinkCompanyIds(ctx: PluginSetupContext): Promise<string[]> {
  return normalizeExternalGitHubLinkCompanyIndex(await ctx.state.get(EXTERNAL_LINK_COMPANY_INDEX_SCOPE)).companyIds;
}

async function rememberExternalGitHubLinkCompany(ctx: PluginSetupContext, companyId: string | undefined): Promise<void> {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return;
  }

  const index = normalizeExternalGitHubLinkCompanyIndex(await ctx.state.get(EXTERNAL_LINK_COMPANY_INDEX_SCOPE));
  if (index.companyIds.includes(normalizedCompanyId)) {
    return;
  }

  await ctx.state.set(EXTERNAL_LINK_COMPANY_INDEX_SCOPE, {
    companyIds: [...index.companyIds, normalizedCompanyId].sort(),
    updatedAt: new Date().toISOString()
  });
}

async function forgetExternalGitHubLinkCompanyIfEmpty(
  ctx: PluginSetupContext,
  companyId: string | undefined
): Promise<void> {
  const normalizedCompanyId = normalizeCompanyId(companyId);
  if (!normalizedCompanyId) {
    return;
  }

  const [issueLinks, pullRequestLinks] = await Promise.all([
    listGitHubIssueLinkRecords(ctx),
    listGitHubPullRequestLinkRecords(ctx)
  ]);
  const hasRemainingLinks =
    issueLinks.some((record) => record.data.companyId === normalizedCompanyId)
    || pullRequestLinks.some((record) => record.data.companyId === normalizedCompanyId);
  if (hasRemainingLinks) {
    return;
  }

  const index = normalizeExternalGitHubLinkCompanyIndex(await ctx.state.get(EXTERNAL_LINK_COMPANY_INDEX_SCOPE));
  if (!index.companyIds.includes(normalizedCompanyId)) {
    return;
  }

  await ctx.state.set(EXTERNAL_LINK_COMPANY_INDEX_SCOPE, {
    companyIds: index.companyIds.filter((entry) => entry !== normalizedCompanyId),
    updatedAt: new Date().toISOString()
  });
}

function requireRepositoryReference(repositoryInput: string): ParsedRepositoryReference {
  const parsed = parseRepositoryReference(repositoryInput);
  if (!parsed) {
    throw new Error(`Invalid GitHub repository: ${repositoryInput}. Use owner/repo or https://github.com/owner/repo.`);
  }

  return parsed;
}

function areRepositoriesEqual(
  left: Pick<ParsedRepositoryReference, 'owner' | 'repo'>,
  right: Pick<ParsedRepositoryReference, 'owner' | 'repo'>
): boolean {
  return left.owner.trim().toLowerCase() === right.owner.trim().toLowerCase() &&
    left.repo.trim().toLowerCase() === right.repo.trim().toLowerCase();
}

function doesImportedIssueRecordMatchMapping(entry: ImportedIssueRecord, mapping: RepositoryMapping): boolean {
  if (entry.mappingId === mapping.id) {
    return true;
  }

  if (!entry.repositoryUrl || !entry.paperclipProjectId || !entry.companyId || !mapping.paperclipProjectId || !mapping.companyId) {
    return false;
  }

  return entry.companyId === mapping.companyId &&
    entry.paperclipProjectId === mapping.paperclipProjectId &&
    entry.repositoryUrl === getNormalizedMappingRepositoryUrl(mapping);
}

function countImportedIssuesForMappings(
  importRegistry: ImportedIssueRecord[],
  mappings: RepositoryMapping[]
): number {
  const uniqueImportedIssueIds = new Set<string>();

  for (const entry of importRegistry) {
    const matchingMapping = mappings.find((mapping) => doesImportedIssueRecordMatchMapping(entry, mapping));
    if (!matchingMapping) {
      continue;
    }

    const mappingKey =
      matchingMapping.companyId && matchingMapping.paperclipProjectId
        ? `${matchingMapping.companyId}:${matchingMapping.paperclipProjectId}:${getNormalizedMappingRepositoryUrl(matchingMapping)}`
        : `${matchingMapping.id}:${getNormalizedMappingRepositoryUrl(matchingMapping)}`;

    uniqueImportedIssueIds.add(`${mappingKey}:${entry.githubIssueId}`);
  }

  return uniqueImportedIssueIds.size;
}

function buildTrackedIssueProgressKey(mapping: RepositoryMapping, githubIssueId: number): string {
  return `${mapping.id}:${githubIssueId}`;
}

function buildTrackedPullRequestIssueProgressKey(
  mapping: RepositoryMapping,
  record: GitHubPullRequestLinkRecord
): string {
  return `${mapping.id}:pull-request:${record.paperclipIssueId}:${buildGitHubPullRequestReferenceKey({
    number: record.data.githubPullRequestNumber,
    repositoryUrl: record.data.repositoryUrl
  })}`;
}

function buildImportedIssueRecord(
  mapping: RepositoryMapping,
  issue: GitHubIssueRecord,
  paperclipIssueId: string,
  importedAt: string,
  activationPending = false
): ImportedIssueRecord {
  return {
    mappingId: mapping.id,
    githubIssueId: issue.id,
    githubIssueNumber: issue.number,
    paperclipIssueId,
    importedAt,
    lastSeenCommentCount: issue.commentsCount,
    lastSeenGitHubState: issue.state,
    linkedPullRequestCommentCounts: [],
    repositoryUrl: getNormalizedMappingRepositoryUrl(mapping),
    paperclipProjectId: mapping.paperclipProjectId,
    companyId: mapping.companyId,
    ...(activationPending ? { activationPending: true } : {})
  };
}

function refreshImportedIssueRecordForMapping(
  record: ImportedIssueRecord,
  mapping: RepositoryMapping,
  issue: GitHubIssueRecord
): void {
  record.mappingId = mapping.id;
  record.githubIssueNumber = issue.number;
  record.lastSeenCommentCount ??= issue.commentsCount;
  record.lastSeenGitHubState ??= issue.state;
  record.repositoryUrl = getNormalizedMappingRepositoryUrl(mapping);
  record.paperclipProjectId = mapping.paperclipProjectId;
  record.companyId = mapping.companyId;
}

function upsertImportedIssueRecord(nextRegistry: ImportedIssueRecord[], record: ImportedIssueRecord): ImportedIssueRecord {
  const index = nextRegistry.findIndex((entry) => {
    if (entry.paperclipIssueId === record.paperclipIssueId) {
      return true;
    }

    if (entry.githubIssueId !== record.githubIssueId) {
      return false;
    }

    return doesImportedIssueRecordMatchMapping(entry, {
      id: record.mappingId,
      repositoryUrl: record.repositoryUrl ?? '',
      paperclipProjectName: '',
      paperclipProjectId: record.paperclipProjectId,
      companyId: record.companyId
    });
  });

  if (index === -1) {
    nextRegistry.push(record);
    return record;
  }

  nextRegistry[index] = {
    ...nextRegistry[index],
    ...record
  };
  return nextRegistry[index];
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

async function mapWithConcurrency<TInput, TOutput>(
  items: TInput[],
  concurrency: number,
  mapper: (item: TInput, index: number) => Promise<TOutput>
): Promise<TOutput[]> {
  if (items.length === 0) {
    return [];
  }

  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<TOutput>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex] as TInput, currentIndex);
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(limit, items.length) },
      async () => worker()
    )
  );

  return results;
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

function getFreshCacheEntry<TValue>(
  cache: Map<string, CacheEntry<TValue>>,
  key: string,
  now = Date.now()
): CacheEntry<TValue> | null {
  const entry = cache.get(key);
  if (!entry) {
    return null;
  }

  if (entry.expiresAt <= now) {
    cache.delete(key);
    return null;
  }

  return entry;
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

function normalizeProjectPullRequestFilter(value: unknown): ProjectPullRequestFilter {
  switch (value) {
    case 'mergeable':
    case 'reviewable':
    case 'failing':
      return value;
    default:
      return 'all';
  }
}

function normalizeProjectPullRequestPageIndex(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }

  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }

  return 0;
}

function isCopilotActorLogin(value: string | null | undefined): boolean {
  const normalizedLogin = normalizeGitHubUsername(value);
  return Boolean(normalizedLogin && normalizedLogin.includes('copilot'));
}

function getProjectPullRequestReviewThreadStarterLogin(node: {
  comments?: {
    nodes?: Array<{
      author?: {
        login?: string | null;
      } | null;
    } | null> | null;
  } | null;
} | null | undefined): string | undefined {
  return normalizeGitHubUsername(
    node?.comments?.nodes?.find((comment) => comment?.author?.login)?.author?.login
  );
}

function getDetailedPullRequestReviewThreadStarterLogin(thread: GitHubReviewThreadRecord): string | undefined {
  const rootComment = thread.comments.find((comment) => !comment.replyToId) ?? thread.comments[0];
  return normalizeGitHubUsername(rootComment?.authorLogin);
}

function summarizeProjectPullRequestReviewThreadsFromConnection(connection: {
  nodes?: Array<{
    isResolved?: boolean | null;
    comments?: {
      nodes?: Array<{
        author?: {
          login?: string | null;
        } | null;
      } | null> | null;
    } | null;
  } | null> | null;
} | null | undefined): GitHubProjectPullRequestReviewThreadSummary {
  let unresolvedReviewThreads = 0;
  let copilotUnresolvedReviewThreads = 0;

  for (const thread of connection?.nodes ?? []) {
    if (thread?.isResolved !== false) {
      continue;
    }

    unresolvedReviewThreads += 1;
    if (isCopilotActorLogin(getProjectPullRequestReviewThreadStarterLogin(thread))) {
      copilotUnresolvedReviewThreads += 1;
    }
  }

  return {
    unresolvedReviewThreads,
    copilotUnresolvedReviewThreads
  };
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

function normalizeProjectPullRequestClosingIssues(
  repository: ParsedRepositoryReference,
  nodes: Array<{
    number?: number | null;
    url?: string | null;
  } | null> | null | undefined
): Array<{
  number: number;
  url: string;
}> {
  const seen = new Set<string>();
  const issues: Array<{
    number: number;
    url: string;
  }> = [];

  for (const node of nodes ?? []) {
    const issueNumber = typeof node?.number === 'number' && node.number > 0 ? Math.floor(node.number) : undefined;
    const issueUrl =
      typeof node?.url === 'string' && node.url.trim()
        ? normalizeGitHubIssueHtmlUrl(node.url)
        : issueNumber !== undefined
          ? buildGitHubIssueUrlFromRepository(repository.url, issueNumber)
          : undefined;

    if (issueNumber === undefined || !issueUrl || seen.has(issueUrl)) {
      continue;
    }

    seen.add(issueUrl);
    issues.push({
      number: issueNumber,
      url: issueUrl
    });
  }

  return issues;
}

function resolveProjectPullRequestReviewable(
  record: Pick<Record<string, unknown>, 'checksStatus' | 'copilotUnresolvedReviewThreads' | 'githubMergeable'>
): boolean {
  return record.githubMergeable === true &&
    record.checksStatus === 'passed' &&
    typeof record.copilotUnresolvedReviewThreads === 'number' &&
    record.copilotUnresolvedReviewThreads === 0;
}

function resolveProjectPullRequestTargetsDefaultBranch(
  record: Pick<Record<string, unknown>, 'baseBranch' | 'defaultBranchName'>
): boolean {
  const baseBranch = normalizeOptionalString(record.baseBranch);
  const defaultBranchName = normalizeOptionalString(record.defaultBranchName);

  return Boolean(baseBranch && defaultBranchName && baseBranch === defaultBranchName);
}

function resolveProjectPullRequestMergeable(
  record: Pick<
    Record<string, unknown>,
    'checksStatus'
    | 'reviewApprovals'
    | 'reviewChangesRequested'
    | 'unresolvedReviewThreads'
    | 'githubMergeable'
    | 'baseBranch'
    | 'defaultBranchName'
  >
): boolean {
  return record.githubMergeable === true &&
    record.checksStatus === 'passed' &&
    typeof record.reviewApprovals === 'number' &&
    record.reviewApprovals > 0 &&
    typeof record.reviewChangesRequested === 'number' &&
    record.reviewChangesRequested === 0 &&
    typeof record.unresolvedReviewThreads === 'number' &&
    record.unresolvedReviewThreads === 0 &&
    resolveProjectPullRequestTargetsDefaultBranch(record);
}

function resolveProjectPullRequestUpToDateStatus(
  record: Pick<Record<string, unknown>, 'mergeStateStatus' | 'mergeable' | 'behindBy'>
): ProjectPullRequestUpToDateStatus {
  const mergeStateStatus = typeof record.mergeStateStatus === 'string' ? record.mergeStateStatus : null;
  if (mergeStateStatus === 'DIRTY' || record.mergeable === 'CONFLICTING') {
    return 'conflicts';
  }

  if (typeof record.behindBy === 'number' && Number.isFinite(record.behindBy) && record.behindBy > 0) {
    return 'can_update';
  }

  if (typeof record.behindBy === 'number' && Number.isFinite(record.behindBy) && record.behindBy === 0) {
    return 'up_to_date';
  }

  if (mergeStateStatus === 'BEHIND') {
    return 'can_update';
  }

  return 'unknown';
}

function normalizeProjectPullRequestCopilotAction(value: unknown): ProjectPullRequestCopilotAction | null {
  switch (typeof value === 'string' ? value.trim().toLowerCase() : '') {
    case 'fix_ci':
      return 'fix_ci';
    case 'rebase':
      return 'rebase';
    case 'address_review_feedback':
      return 'address_review_feedback';
    case 'review':
      return 'review';
    default:
      return null;
  }
}

function getProjectPullRequestCopilotActionLabel(action: ProjectPullRequestCopilotAction): string {
  switch (action) {
    case 'fix_ci':
      return 'Fix CI';
    case 'rebase':
      return 'Rebase';
    case 'address_review_feedback':
      return 'Address review feedback';
    case 'review':
      return 'Review';
  }
}

function matchesProjectPullRequestFilter(
  record: Record<string, unknown>,
  filter: ProjectPullRequestFilter
): boolean {
  switch (filter) {
    case 'mergeable':
      return record.mergeable === true;
    case 'reviewable':
      return record.reviewable === true;
    case 'failing':
      return record.checksStatus === 'failed';
    default:
      return true;
  }
}

function getProjectPullRequestNumber(record: Record<string, unknown>): number | null {
  const number = record.number;
  if (typeof number !== 'number' || !Number.isFinite(number) || number <= 0) {
    return null;
  }

  return Math.floor(number);
}

function getProjectPullRequestUpdatedAtTimestamp(record: Record<string, unknown>): number {
  const updatedAt = typeof record.updatedAt === 'string' ? Date.parse(record.updatedAt) : Number.NaN;
  return Number.isFinite(updatedAt) ? updatedAt : 0;
}

function sortProjectPullRequestRecordsByUpdatedAt(records: Record<string, unknown>[]): Record<string, unknown>[] {
  return [...records].sort((left, right) => {
    const timestampDelta = getProjectPullRequestUpdatedAtTimestamp(right) - getProjectPullRequestUpdatedAtTimestamp(left);
    if (timestampDelta !== 0) {
      return timestampDelta;
    }

    return (getProjectPullRequestNumber(right) ?? 0) - (getProjectPullRequestNumber(left) ?? 0);
  });
}

function getLinkedPaperclipIssueFromProjectPullRequestRecord(
  record: Record<string, unknown>
): LinkedPaperclipIssueForPullRequest | undefined {
  const paperclipIssueId =
    typeof record.paperclipIssueId === 'string' && record.paperclipIssueId.trim()
      ? record.paperclipIssueId.trim()
      : undefined;
  if (!paperclipIssueId) {
    return undefined;
  }

  return {
    paperclipIssueId,
    ...(typeof record.paperclipIssueKey === 'string' && record.paperclipIssueKey.trim()
      ? { paperclipIssueKey: record.paperclipIssueKey.trim() }
      : {})
  };
}

function buildProjectPullRequestMetrics(
  pullRequests: Record<string, unknown>[],
  totalOpenPullRequests: number,
  defaultBranchName?: string
): CachedProjectPullRequestMetrics {
  const mergeablePullRequestNumbers: number[] = [];
  const reviewablePullRequestNumbers: number[] = [];
  const failingPullRequestNumbers: number[] = [];

  for (const pullRequest of pullRequests) {
    const number = getProjectPullRequestNumber(pullRequest);
    if (number === null) {
      continue;
    }

    if (pullRequest.mergeable === true) {
      mergeablePullRequestNumbers.push(number);
    }

    if (pullRequest.reviewable === true) {
      reviewablePullRequestNumbers.push(number);
    }

    if (pullRequest.checksStatus === 'failed') {
      failingPullRequestNumbers.push(number);
    }
  }

  return {
    totalOpenPullRequests,
    ...(defaultBranchName ? { defaultBranchName } : {}),
    mergeablePullRequests: mergeablePullRequestNumbers.length,
    reviewablePullRequests: reviewablePullRequestNumbers.length,
    failingPullRequests: failingPullRequestNumbers.length,
    mergeablePullRequestNumbers,
    reviewablePullRequestNumbers,
    failingPullRequestNumbers
  };
}

function getPublicProjectPullRequestMetrics(metrics: CachedProjectPullRequestMetrics): ProjectPullRequestMetrics {
  return {
    totalOpenPullRequests: metrics.totalOpenPullRequests,
    ...(metrics.defaultBranchName ? { defaultBranchName: metrics.defaultBranchName } : {}),
    mergeablePullRequests: metrics.mergeablePullRequests,
    reviewablePullRequests: metrics.reviewablePullRequests,
    failingPullRequests: metrics.failingPullRequests
  };
}

function sliceProjectPullRequestRecords(
  pullRequests: Record<string, unknown>[],
  pageIndex: number,
  pageSize = PROJECT_PULL_REQUEST_PAGE_SIZE
): {
  pullRequests: Record<string, unknown>[];
  pageIndex: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
} {
  const effectivePageSize = Math.max(1, Math.floor(pageSize));
  const maxPageIndex = Math.max(0, Math.ceil(pullRequests.length / effectivePageSize) - 1);
  const normalizedPageIndex = Math.min(Math.max(0, Math.floor(pageIndex)), maxPageIndex);
  const start = normalizedPageIndex * effectivePageSize;
  const end = start + effectivePageSize;

  return {
    pullRequests: pullRequests.slice(start, end),
    pageIndex: normalizedPageIndex,
    hasNextPage: end < pullRequests.length,
    hasPreviousPage: normalizedPageIndex > 0
  };
}

function sliceProjectPullRequestNumbers(
  pullRequestNumbers: number[],
  pageIndex: number,
  pageSize = PROJECT_PULL_REQUEST_PAGE_SIZE
): {
  pullRequestNumbers: number[];
  pageIndex: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
} {
  const effectivePageSize = Math.max(1, Math.floor(pageSize));
  const maxPageIndex = Math.max(0, Math.ceil(pullRequestNumbers.length / effectivePageSize) - 1);
  const normalizedPageIndex = Math.min(Math.max(0, Math.floor(pageIndex)), maxPageIndex);
  const start = normalizedPageIndex * effectivePageSize;
  const end = start + effectivePageSize;

  return {
    pullRequestNumbers: pullRequestNumbers.slice(start, end),
    pageIndex: normalizedPageIndex,
    hasNextPage: end < pullRequestNumbers.length,
    hasPreviousPage: normalizedPageIndex > 0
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

function resolvePaperclipStatusFromLinkedPullRequests(
  linkedPullRequests: GitHubPullRequestStatusSnapshot[],
  options?: {
    preferInProgress?: boolean;
    preserveTransientUnknownMergeabilityWait?: boolean;
  }
): PaperclipIssueStatus {
  if (
    linkedPullRequests.some(
      (pullRequest) =>
        pullRequest.hasUnresolvedReviewThreads
        || pullRequest.ciState === 'red'
        || isGitHubPullRequestActionRequiredForSync(pullRequest)
    )
  ) {
    return options?.preferInProgress ? 'in_progress' : 'todo';
  }

  if (
    linkedPullRequests.length > 0 &&
    linkedPullRequests.every((pullRequest) =>
      isGitHubPullRequestReviewReadyForSync(pullRequest)
      || (
        options?.preserveTransientUnknownMergeabilityWait === true
        && isGitHubPullRequestTransientUnknownMergeabilityWait(pullRequest)
      )
    )
  ) {
    return 'in_review';
  }

  return 'in_progress';
}

type EffectiveDirectPullRequestGateCondition =
  | 'conflict'
  | 'ci_failed'
  | 'review_actionable'
  | 'action_required'
  | 'trusted_comment'
  | 'waiting'
  | 'ready';

interface EffectiveDirectPullRequestGate {
  repositoryUrl: string;
  number: number;
  headSha: string | null;
  condition: EffectiveDirectPullRequestGateCondition;
  remoteCondition: Exclude<EffectiveDirectPullRequestGateCondition, 'trusted_comment'>;
  trustedCommentKinds: Array<GitHubTrustedPullRequestCommentSource['kind']>;
  ownerCandidate?: string;
  pullRequest: GitHubPullRequestStatusSnapshot;
}

function getEffectiveDirectPullRequestGatePriority(condition: EffectiveDirectPullRequestGateCondition): number {
  switch (condition) {
    case 'conflict': return 0;
    case 'ci_failed': return 1;
    case 'review_actionable': return 2;
    case 'action_required': return 3;
    case 'trusted_comment': return 4;
    case 'waiting': return 5;
    case 'ready': return 6;
  }
}

function getEffectiveDirectPullRequestGateCondition(
  pullRequest: GitHubPullRequestStatusSnapshot,
  hasTrustedPullRequestComment: boolean
): {
  condition: EffectiveDirectPullRequestGateCondition;
  remoteCondition: Exclude<EffectiveDirectPullRequestGateCondition, 'trusted_comment'>;
} {
  const baseCondition = getEffectivePullRequestActionCondition(pullRequest);
  const remoteCondition: Exclude<EffectiveDirectPullRequestGateCondition, 'trusted_comment'> =
    baseCondition === 'conflict' || baseCondition === 'ci_failed' || baseCondition === 'review_actionable'
      ? baseCondition
      : isGitHubPullRequestActionRequiredForSync(pullRequest)
        ? 'action_required'
        : baseCondition;
  return {
    condition: hasTrustedPullRequestComment && (remoteCondition === 'ready' || remoteCondition === 'waiting')
      ? 'trusted_comment'
      : remoteCondition,
    remoteCondition
  };
}

function selectHighestPriorityEffectivePullRequestGate(
  gates: EffectiveDirectPullRequestGate[],
  preferredGate?: GitHubPullRequestReference
): EffectiveDirectPullRequestGate | undefined {
  const preferredGateKey = preferredGate ? buildGitHubPullRequestReferenceKey(preferredGate) : undefined;
  return [...gates].sort((left, right) =>
    getEffectiveDirectPullRequestGatePriority(left.condition)
      - getEffectiveDirectPullRequestGatePriority(right.condition)
    || Number(buildGitHubPullRequestReferenceKey(right) === preferredGateKey)
      - Number(buildGitHubPullRequestReferenceKey(left) === preferredGateKey)
    || left.repositoryUrl.localeCompare(right.repositoryUrl)
    || left.number - right.number
  )[0];
}

function buildTrustedCommentKindsByPullRequest(
  trustedCommentSources: GitHubTrustedPullRequestCommentSource[]
): Map<string, Array<GitHubTrustedPullRequestCommentSource['kind']>> {
  const kindsByPullRequest = new Map<string, Set<GitHubTrustedPullRequestCommentSource['kind']>>();
  for (const source of trustedCommentSources) {
    const key = buildGitHubPullRequestReferenceKey(source);
    const kinds = kindsByPullRequest.get(key) ?? new Set<GitHubTrustedPullRequestCommentSource['kind']>();
    kinds.add(source.kind);
    kindsByPullRequest.set(key, kinds);
  }
  return new Map([...kindsByPullRequest].map(([key, kinds]) => [key, [...kinds].sort()]));
}

function selectEffectiveDirectPullRequestGate(
  pullRequests: GitHubDirectPullRequestSyncSnapshot[],
  trustedCommentSources: GitHubTrustedPullRequestCommentSource[],
  preferredGate?: GitHubPullRequestReference
): EffectiveDirectPullRequestGate | undefined {
  const trustedCommentKindsByPullRequest = buildTrustedCommentKindsByPullRequest(trustedCommentSources);
  return selectHighestPriorityEffectivePullRequestGate(pullRequests
    .filter((entry): entry is GitHubDirectPullRequestSyncSnapshot & { pullRequest: GitHubPullRequestStatusSnapshot } =>
      entry.lifecycleState === 'open' && Boolean(entry.pullRequest)
    )
    .map((entry): EffectiveDirectPullRequestGate => {
      const repositoryUrl = getNormalizedMappingRepositoryUrl({ repositoryUrl: entry.repository.url }).toLowerCase();
      const number = entry.pullRequestLink.data.githubPullRequestNumber;
      const trustedCommentKinds = trustedCommentKindsByPullRequest.get(
        buildGitHubPullRequestReferenceKey({ repositoryUrl, number })
      ) ?? [];
      const { condition, remoteCondition } = getEffectiveDirectPullRequestGateCondition(
        entry.pullRequest,
        trustedCommentKinds.length > 0
      );
      return {
        repositoryUrl,
        number,
        headSha: entry.pullRequest.headSha ?? null,
        condition,
        remoteCondition,
        trustedCommentKinds,
        ownerCandidate: entry.pullRequestLink.data.followThroughAssigneeAgentId,
        pullRequest: entry.pullRequest
      };
    }), preferredGate);
}

function selectEffectiveIssueLinkedPullRequestGate(
  pullRequests: GitHubPullRequestStatusSnapshot[],
  trustedCommentSources: GitHubTrustedPullRequestCommentSource[],
  hasTrustedIssueComment: boolean,
  pullRequestLinks: GitHubPullRequestLinkRecord[] = [],
  preferredGate?: GitHubPullRequestReference
): EffectiveDirectPullRequestGate | undefined {
  const trustedCommentKindsByPullRequest = buildTrustedCommentKindsByPullRequest(trustedCommentSources);
  const ownerByPullRequest = new Map(pullRequestLinks.map((link) => [
    buildGitHubPullRequestReferenceKey({
      repositoryUrl: link.data.repositoryUrl,
      number: link.data.githubPullRequestNumber
    }),
    link.data.followThroughAssigneeAgentId
  ]));

  return selectHighestPriorityEffectivePullRequestGate(pullRequests.map((pullRequest) => {
    const repositoryUrl = getNormalizedMappingRepositoryUrl({ repositoryUrl: pullRequest.repositoryUrl }).toLowerCase();
    const number = pullRequest.number;
    const key = buildGitHubPullRequestReferenceKey({ repositoryUrl, number });
    const trustedCommentKinds = trustedCommentKindsByPullRequest.get(key) ?? [];
    const { condition, remoteCondition } = getEffectiveDirectPullRequestGateCondition(
      pullRequest,
      hasTrustedIssueComment || trustedCommentKinds.length > 0
    );
    return {
      repositoryUrl,
      number,
      headSha: pullRequest.headSha ?? null,
      condition,
      remoteCondition,
      trustedCommentKinds,
      ownerCandidate: ownerByPullRequest.get(key),
      pullRequest
    };
  }), preferredGate);
}

function selectEffectiveIssueLinkedPullRequestAction(
  pullRequests: GitHubPullRequestStatusSnapshot[],
  trustedCommentSources: GitHubTrustedPullRequestCommentSource[],
  hasTrustedIssueComment: boolean
): GitHubPullRequestStatusSnapshot | undefined {
  return selectEffectiveIssueLinkedPullRequestGate(
    pullRequests,
    trustedCommentSources,
    hasTrustedIssueComment
  )?.pullRequest;
}

/**
 * The PR group's terminal outcome once no linked PR is open, with the follow-through owner of a PR
 * that decided it: any merged PR decides a merge, otherwise every PR was closed without merge.
 */
function selectClosedDirectPullRequestHandoff(
  snapshots: GitHubDirectPullRequestSyncSnapshot[]
): { outcome: 'merged' | 'closed'; ownerCandidate?: string } | undefined {
  if (snapshots.length === 0 || snapshots.some((entry) => entry.lifecycleState === 'open')) {
    return undefined;
  }
  const outcome = snapshots.some((entry) => entry.lifecycleState === 'merged') ? 'merged' : 'closed';
  const ownerCandidate = snapshots
    .filter((entry) => entry.lifecycleState === outcome)
    .map((entry) => entry.pullRequestLink.data)
    .sort((left, right) =>
      left.repositoryUrl.localeCompare(right.repositoryUrl)
      || left.githubPullRequestNumber - right.githubPullRequestNumber
    )
    .find((link) => link.followThroughAssigneeAgentId)?.followThroughAssigneeAgentId;
  return { outcome, ...(ownerCandidate ? { ownerCandidate } : {}) };
}

function isActionableDirectPullRequestGate(
  gate: EffectiveDirectPullRequestGate | undefined
): boolean {
  return Boolean(gate && gate.condition !== 'ready' && gate.condition !== 'waiting');
}

async function resolveValidFollowThroughAssigneeAgentId(
  ctx: PluginSetupContext,
  companyId: string,
  candidate: string | undefined
): Promise<string | undefined> {
  if (!candidate) return undefined;
  const agent = await ctx.agents.get(candidate, companyId);
  return agent?.companyId === companyId ? candidate : undefined;
}

function formatPaperclipIssueStatus(status: PaperclipIssueStatus): string {
  switch (status) {
    case 'backlog':
      return 'backlog';
    case 'todo':
      return 'todo';
    case 'in_progress':
      return 'in progress';
    case 'in_review':
      return 'in review';
    case 'done':
      return 'done';
    case 'blocked':
      return 'blocked';
    case 'cancelled':
      return 'cancelled';
    default:
      return status;
  }
}

function normalizePaperclipIssueStatus(value: unknown): PaperclipIssueStatus | undefined {
  return PAPERCLIP_ISSUE_STATUSES.includes(value as PaperclipIssueStatus)
    ? value as PaperclipIssueStatus
    : undefined;
}

function normalizePaperclipIssueExecutionStageType(value: unknown): PaperclipIssueExecutionStageType | undefined {
  return value === 'review' || value === 'approval' ? value : undefined;
}

function normalizePaperclipIssueAssigneePrincipal(value: unknown): PaperclipIssueAssigneePrincipal | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const normalizedKind = normalizeOptionalString(record.kind);
  const normalizedId = normalizeOptionalString(record.id);
  if ((normalizedKind === 'agent' || normalizedKind === 'user') && normalizedId) {
    return { kind: normalizedKind, id: normalizedId };
  }

  const principalType = normalizeOptionalString(record.type);
  const agentId = normalizeOptionalString(record.agentId);
  const userId = normalizeOptionalString(record.userId);

  if ((principalType === undefined || principalType === 'agent') && agentId) {
    return {
      kind: 'agent',
      id: agentId
    };
  }

  if ((principalType === undefined || principalType === 'user') && userId) {
    return {
      kind: 'user',
      id: userId
    };
  }

  return null;
}

function normalizePaperclipIssueExecutionStage(value: unknown): PaperclipIssueExecutionStage | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const type = normalizePaperclipIssueExecutionStageType(record.type);
  const participants = Array.isArray(record.participants)
    ? record.participants
      .map((participant) => normalizePaperclipIssueAssigneePrincipal(participant))
      .filter((participant): participant is PaperclipIssueAssigneePrincipal => participant !== null)
    : [];

  if (!type || participants.length === 0) {
    return null;
  }

  const id = normalizeOptionalString(record.id);

  return {
    ...(id ? { id } : {}),
    type,
    participants
  };
}

function normalizePaperclipIssueExecutionPolicy(value: unknown): PaperclipIssueExecutionPolicy | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const rawStages = (value as { stages?: unknown }).stages;
  const stages = Array.isArray(rawStages)
    ? rawStages
      .map((stage) => normalizePaperclipIssueExecutionStage(stage))
      .filter((stage): stage is PaperclipIssueExecutionStage => stage !== null)
    : [];

  return stages.length > 0
    ? {
        stages
      }
    : null;
}

function normalizePaperclipIssueExecutionState(value: unknown): PaperclipIssueExecutionState | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const status = normalizeOptionalString(record.status);
  const currentStageId = normalizeOptionalString(record.currentStageId) ?? null;
  const currentStageIndex =
    typeof record.currentStageIndex === 'number' && Number.isInteger(record.currentStageIndex)
      ? record.currentStageIndex
      : null;
  const currentStageType = normalizePaperclipIssueExecutionStageType(record.currentStageType) ?? null;
  const currentParticipant = normalizePaperclipIssueAssigneePrincipal(record.currentParticipant);
  const returnAssignee = normalizePaperclipIssueAssigneePrincipal(record.returnAssignee);
  const lastDecisionId = normalizeOptionalString(record.lastDecisionId) ?? null;
  const lastDecisionOutcome = normalizeOptionalString(record.lastDecisionOutcome) ?? null;
  const completedStageIds = Array.isArray(record.completedStageIds)
    ? record.completedStageIds
      .map((stageId) => normalizeOptionalString(stageId))
      .filter((stageId): stageId is string => Boolean(stageId))
    : [];

  if (
    !status
    && currentStageId === null
    && currentStageIndex === null
    && currentStageType === null
    && currentParticipant === null
    && returnAssignee === null
    && completedStageIds.length === 0
    && lastDecisionId === null
    && lastDecisionOutcome === null
  ) {
    return null;
  }

  return {
    ...(status ? { status } : {}),
    currentStageId,
    currentStageIndex,
    currentStageType,
    currentParticipant,
    returnAssignee,
    completedStageIds,
    ...(lastDecisionId !== null ? { lastDecisionId } : {}),
    ...(lastDecisionOutcome !== null ? { lastDecisionOutcome } : {})
  };
}

/**
 * The human assignee exactly as the host stores it. `getPaperclipIssueAssigneePrincipal`
 * answers "who owns this", which resolves to the agent whenever both ids are set; when the
 * question is "is a person parked here", only the raw field is a safe answer.
 */
function readPaperclipIssueAssigneeUserId(issue: Issue | null | undefined): string | null {
  if (!issue) return null;
  return normalizeOptionalString((issue as unknown as Record<string, unknown>).assigneeUserId) ?? null;
}

function getPaperclipIssueAssigneePrincipal(issue: Issue): PaperclipIssueAssigneePrincipal | null {
  const record = issue as unknown as Record<string, unknown>;
  const assigneeAgentId = normalizeOptionalString(record.assigneeAgentId);

  if (assigneeAgentId) {
    return {
      kind: 'agent',
      id: assigneeAgentId
    };
  }

  const assigneeUserId = normalizeOptionalString(record.assigneeUserId);
  return assigneeUserId
    ? {
        kind: 'user',
        id: assigneeUserId
      }
    : null;
}

function getPaperclipIssueSyncContext(issue: Issue): PaperclipIssueSyncContext {
  const record = issue as unknown as Record<string, unknown>;

  return {
    assignee: getPaperclipIssueAssigneePrincipal(issue),
    executionPolicy: normalizePaperclipIssueExecutionPolicy(record.executionPolicy),
    executionState: normalizePaperclipIssueExecutionState(record.executionState)
  };
}

function hasUnresolvedPaperclipIssueBlockerSummary(blockers: unknown): boolean {
  if (!Array.isArray(blockers)) {
    return false;
  }

  return blockers.some((blocker) => {
    if (!blocker || typeof blocker !== 'object') {
      return true;
    }

    const status = (blocker as Record<string, unknown>).status;
    return status !== 'done' && status !== 'cancelled';
  });
}

function isMissingIssueRelationsReadCapabilityError(error: unknown): boolean {
  const message = getErrorMessage(error);

  return (
    /missing required capability/i.test(message)
    && /issue\.relations\.read/i.test(message)
    && /issues\.relations\.get/i.test(message)
  );
}

async function hasUnresolvedPaperclipIssueBlocker(
  ctx: PluginSetupContext,
  issue: Issue,
  companyId: string
): Promise<boolean> {
  const record = issue as unknown as Record<string, unknown>;
  if (hasUnresolvedPaperclipIssueBlockerSummary(record.blockedBy)) {
    return true;
  }

  if (typeof ctx.issues.relations?.get !== 'function') {
    return false;
  }

  try {
    const relations = await ctx.issues.relations.get(issue.id, companyId);
    return hasUnresolvedPaperclipIssueBlockerSummary(relations.blockedBy);
  } catch (error) {
    if (isMissingIssueRelationsReadCapabilityError(error)) {
      return false;
    }

    throw error;
  }
}

function isSamePaperclipIssueAssigneePrincipal(
  left: PaperclipIssueAssigneePrincipal | null | undefined,
  right: PaperclipIssueAssigneePrincipal | null | undefined
): boolean {
  if (!left || !right) {
    return !left && !right;
  }

  return left.kind === right.kind && left.id === right.id;
}

function serializePaperclipIssueAssigneePrincipal(
  principal: PaperclipIssueAssigneePrincipal | null
): Record<string, string | null> | null {
  if (!principal) {
    return null;
  }

  return principal.kind === 'agent'
    ? {
        type: 'agent',
        agentId: principal.id,
        userId: null
      }
    : {
        type: 'user',
        agentId: null,
        userId: principal.id
      };
}

function selectPaperclipIssueExecutionStageParticipant(
  stage: PaperclipIssueExecutionStage,
  options: {
    preferred?: PaperclipIssueAssigneePrincipal | null;
    exclude?: PaperclipIssueAssigneePrincipal | null;
  } = {}
): PaperclipIssueAssigneePrincipal | null {
  const participants = stage.participants.filter((participant) => !isSamePaperclipIssueAssigneePrincipal(
    participant,
    options.exclude
  ));
  if (participants.length === 0) {
    return null;
  }

  if (options.preferred) {
    const preferredParticipant = participants.find((participant) => isSamePaperclipIssueAssigneePrincipal(
      participant,
      options.preferred
    ));
    if (preferredParticipant) {
      return preferredParticipant;
    }
  }

  return participants[0] ?? null;
}

function findPaperclipIssueExecutionStageMatch(
  executionPolicy: PaperclipIssueExecutionPolicy | null,
  executionState: PaperclipIssueExecutionState | null
): { stage: PaperclipIssueExecutionStage; index: number } | null {
  const stages = executionPolicy?.stages ?? [];
  if (stages.length === 0) {
    return null;
  }

  const currentStageId = executionState?.currentStageId;
  if (currentStageId) {
    const matchedStageIndex = stages.findIndex((stage) => stage.id === currentStageId);
    if (matchedStageIndex >= 0) {
      const matchedStage = stages[matchedStageIndex];
      if (matchedStage) {
        return {
          stage: matchedStage,
          index: matchedStageIndex
        };
      }
    }
  }

  const currentStageIndex = executionState?.currentStageIndex;
  if (
    typeof currentStageIndex === 'number'
    && currentStageIndex >= 0
    && currentStageIndex < stages.length
  ) {
    const matchedStage = stages[currentStageIndex];
    if (matchedStage) {
      return {
        stage: matchedStage,
        index: currentStageIndex
      };
    }
  }

  const completedStageIds = new Set(executionState?.completedStageIds ?? []);
  for (const [stageIndex, stage] of stages.entries()) {
    if (!stage.id || !completedStageIds.has(stage.id)) {
      return {
        stage,
        index: stageIndex
      };
    }
  }

  const firstStage = stages[0];
  return firstStage
    ? {
        stage: firstStage,
        index: 0
      }
    : null;
}

function findPaperclipIssueExecutionStage(
  executionPolicy: PaperclipIssueExecutionPolicy | null,
  executionState: PaperclipIssueExecutionState | null
): PaperclipIssueExecutionStage | null {
  return findPaperclipIssueExecutionStageMatch(executionPolicy, executionState)?.stage ?? null;
}

function getConfiguredAdvancedAssigneePrincipal(
  advancedSettings: GitHubSyncAdvancedSettings,
  role: 'default' | SyncTransitionAssigneeRole
): PaperclipIssueAssigneePrincipal | null {
  switch (role) {
    case 'default':
      return advancedSettings.defaultAssigneeUserId
        ? { kind: 'user', id: advancedSettings.defaultAssigneeUserId }
        : advancedSettings.defaultAssigneeAgentId
          ? { kind: 'agent', id: advancedSettings.defaultAssigneeAgentId }
          : null;
    case 'executor':
      return advancedSettings.executorAssigneeUserId
        ? { kind: 'user', id: advancedSettings.executorAssigneeUserId }
        : advancedSettings.executorAssigneeAgentId
          ? { kind: 'agent', id: advancedSettings.executorAssigneeAgentId }
          : null;
    case 'reviewer':
      return advancedSettings.reviewerAssigneeUserId
        ? { kind: 'user', id: advancedSettings.reviewerAssigneeUserId }
        : advancedSettings.reviewerAssigneeAgentId
          ? { kind: 'agent', id: advancedSettings.reviewerAssigneeAgentId }
          : null;
    case 'approver':
      return advancedSettings.approverAssigneeUserId
        ? { kind: 'user', id: advancedSettings.approverAssigneeUserId }
        : advancedSettings.approverAssigneeAgentId
          ? { kind: 'agent', id: advancedSettings.approverAssigneeAgentId }
          : null;
  }
}

function resolvePaperclipIssueReviewAssignee(
  syncContext: PaperclipIssueSyncContext,
  advancedSettings: GitHubSyncAdvancedSettings
): SyncTransitionAssigneeResolution | null {
  const currentParticipant = syncContext.executionState?.currentParticipant;
  const currentStageType = syncContext.executionState?.currentStageType;

  if (currentParticipant && currentStageType) {
    return {
      principal: currentParticipant,
      role: currentStageType === 'approval' ? 'approver' : 'reviewer'
    };
  }

  const nextStageMatch = findPaperclipIssueExecutionStageMatch(syncContext.executionPolicy, syncContext.executionState);
  const nextStage = nextStageMatch?.stage ?? null;
  const nextStageParticipant = nextStage
    ? selectPaperclipIssueExecutionStageParticipant(nextStage, {
        exclude: syncContext.executionState?.returnAssignee ?? syncContext.assignee
      })
    : null;
  if (nextStage && nextStageParticipant) {
    return {
      principal: nextStageParticipant,
      role: nextStage.type === 'approval' ? 'approver' : 'reviewer'
    };
  }

  const reviewStageType = nextStage?.type ?? currentStageType;
  if (!reviewStageType && !syncContext.executionPolicy) {
    return null;
  }

  const approverOverride = getConfiguredAdvancedAssigneePrincipal(advancedSettings, 'approver');
  if (reviewStageType === 'approval' && approverOverride) {
    return {
      principal: approverOverride,
      role: 'approver'
    };
  }

  const reviewerOverride = getConfiguredAdvancedAssigneePrincipal(advancedSettings, 'reviewer');
  if (reviewStageType !== 'approval' && reviewerOverride) {
    return {
      principal: reviewerOverride,
      role: 'reviewer'
    };
  }

  if (approverOverride) {
    return {
      principal: approverOverride,
      role: 'approver'
    };
  }

  return null;
}

function resolvePaperclipIssueExecutorAssignee(
  syncContext: PaperclipIssueSyncContext,
  advancedSettings: GitHubSyncAdvancedSettings,
  followThroughAssigneeAgentId?: string
): SyncTransitionAssigneeResolution | null {
  const returnAssignee = syncContext.executionState?.returnAssignee;
  if (
    returnAssignee
    && (
      syncContext.executionState?.status === 'pending'
      || syncContext.executionState?.status === 'changes_requested'
    )
  ) {
    return {
      principal: returnAssignee,
      role: 'executor'
    };
  }

  if (followThroughAssigneeAgentId) {
    return {
      principal: { kind: 'agent', id: followThroughAssigneeAgentId },
      role: 'executor'
    };
  }

  const executorOverride = getConfiguredAdvancedAssigneePrincipal(advancedSettings, 'executor');
  if (executorOverride) {
    return {
      principal: executorOverride,
      role: 'executor'
    };
  }

  const defaultOverride = getConfiguredAdvancedAssigneePrincipal(advancedSettings, 'default');
  if (defaultOverride) {
    return {
      principal: defaultOverride,
      role: 'executor'
    };
  }

  return null;
}

function resolveSyncTransitionAssignee(params: {
  currentStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  syncContext: PaperclipIssueSyncContext;
  advancedSettings: GitHubSyncAdvancedSettings;
  followThroughAssigneeAgentId?: string;
}): SyncTransitionAssigneeResolution | null {
  const { currentStatus, nextStatus, syncContext, advancedSettings, followThroughAssigneeAgentId } = params;

  if (isHealthyMaintainerWaitTransition({ currentStatus, nextStatus, syncContext })) {
    return null;
  }

  if (nextStatus === 'in_review') {
    return resolvePaperclipIssueReviewAssignee(syncContext, advancedSettings);
  }

  if (nextStatus === 'todo' || nextStatus === 'in_progress') {
    return resolvePaperclipIssueExecutorAssignee(
      syncContext,
      advancedSettings,
      followThroughAssigneeAgentId
    );
  }

  return null;
}

function isHealthyMaintainerWaitTransition(params: {
  currentStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  syncContext: PaperclipIssueSyncContext;
}): boolean {
  const { currentStatus, nextStatus, syncContext } = params;

  return nextStatus === 'in_review'
    && (currentStatus === 'done' || currentStatus === 'in_review')
    && isClearableMaintainerWaitExecutionState(syncContext.executionState);
}

function isClearableMaintainerWaitExecutionState(
  executionState: PaperclipIssueExecutionState | null
): boolean {
  if (executionState === null || executionState.status === 'completed') {
    return true;
  }

  if (
    executionState.currentParticipant !== null ||
    executionState.returnAssignee !== null ||
    executionState.currentStageId !== null ||
    executionState.currentStageIndex !== null ||
    executionState.currentStageType !== null ||
    executionState.completedStageIds.length > 0 ||
    executionState.lastDecisionId ||
    executionState.lastDecisionOutcome
  ) {
    return false;
  }

  return !executionState.status || executionState.status === 'idle' || executionState.status === 'completed';
}

function shouldPreserveImportedTriageAssignee(params: {
  currentStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  wasImportedThisRun: boolean;
  maintainerAuthoredImportedIssue?: boolean;
}): boolean {
  return params.wasImportedThisRun
    && params.maintainerAuthoredImportedIssue === true
    && params.currentStatus === 'backlog'
    && params.nextStatus === 'todo';
}

function doesPaperclipIssueAssigneeMatch(
  currentAssignee: PaperclipIssueAssigneePrincipal | null,
  nextAssignee: PaperclipIssueAssigneePrincipal | null
): boolean {
  return isSamePaperclipIssueAssigneePrincipal(currentAssignee, nextAssignee);
}

function isActionablePaperclipIssueStatus(status: PaperclipIssueStatus): boolean {
  return status === 'todo' || status === 'in_progress' || status === 'in_review';
}

function buildPaperclipPendingExecutionState(params: {
  previousState: PaperclipIssueExecutionState | null;
  stage: PaperclipIssueExecutionStage;
  stageIndex: number;
  participant: PaperclipIssueAssigneePrincipal;
  returnAssignee: PaperclipIssueAssigneePrincipal | null;
}): Record<string, unknown> {
  const { previousState, stage, stageIndex, participant, returnAssignee } = params;

  return {
    status: 'pending',
    currentStageId: stage.id ?? null,
    currentStageIndex: stageIndex,
    currentStageType: stage.type,
    currentParticipant: serializePaperclipIssueAssigneePrincipal(participant),
    returnAssignee: serializePaperclipIssueAssigneePrincipal(returnAssignee),
    completedStageIds: [...(previousState?.completedStageIds ?? [])],
    lastDecisionId: previousState?.lastDecisionId ?? null,
    lastDecisionOutcome: previousState?.lastDecisionOutcome ?? null
  };
}

function buildPaperclipChangesRequestedExecutionState(params: {
  previousState: PaperclipIssueExecutionState;
  stage: PaperclipIssueExecutionStage;
  stageIndex: number;
}): Record<string, unknown> {
  const { previousState, stage, stageIndex } = params;

  return {
    status: 'changes_requested',
    currentStageId: stage.id ?? previousState.currentStageId ?? null,
    currentStageIndex: stageIndex,
    currentStageType: stage.type,
    currentParticipant: serializePaperclipIssueAssigneePrincipal(previousState.currentParticipant),
    returnAssignee: serializePaperclipIssueAssigneePrincipal(previousState.returnAssignee),
    completedStageIds: [...previousState.completedStageIds],
    lastDecisionId: previousState.lastDecisionId ?? null,
    lastDecisionOutcome: 'changes_requested'
  };
}

function buildSyncFallbackExecutionStatePatch(params: {
  currentStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  syncContext: PaperclipIssueSyncContext;
  nextAssignee?: PaperclipIssueAssigneePrincipal | null;
}): Record<string, unknown> | null | undefined {
  const { currentStatus, nextStatus, syncContext, nextAssignee } = params;
  const previousState = syncContext.executionState;

  if (
    (currentStatus === 'done' || currentStatus === 'cancelled')
    && nextStatus !== 'done'
    && nextStatus !== 'cancelled'
  ) {
    return previousState ? null : undefined;
  }

  if (nextStatus === 'done' || nextStatus === 'cancelled') {
    return previousState ? null : undefined;
  }

  if (nextStatus === 'in_review' && syncContext.executionPolicy) {
    const nextStageMatch = findPaperclipIssueExecutionStageMatch(syncContext.executionPolicy, previousState);
    if (!nextStageMatch) {
      return previousState ? null : undefined;
    }

    const returnAssignee = previousState?.returnAssignee ?? syncContext.assignee;
    const participant = selectPaperclipIssueExecutionStageParticipant(nextStageMatch.stage, {
      preferred:
        previousState?.status === 'changes_requested'
          ? nextAssignee ?? previousState.currentParticipant
          : nextAssignee ?? previousState?.currentParticipant,
      exclude: returnAssignee
    });

    if (!participant) {
      return previousState ? null : undefined;
    }

    return buildPaperclipPendingExecutionState({
      previousState,
      stage: nextStageMatch.stage,
      stageIndex: nextStageMatch.index,
      participant,
      returnAssignee
    });
  }

  if ((nextStatus === 'todo' || nextStatus === 'in_progress') && currentStatus === 'in_review') {
    const currentStageMatch = findPaperclipIssueExecutionStageMatch(syncContext.executionPolicy, previousState);
    if (previousState?.status === 'pending' && previousState.returnAssignee && currentStageMatch) {
      return buildPaperclipChangesRequestedExecutionState({
        previousState,
        stage: currentStageMatch.stage,
        stageIndex: currentStageMatch.index
      });
    }

    return previousState ? null : undefined;
  }

  return undefined;
}

function describeGitHubLinkedPullRequestsStatusReason(
  linkedPullRequests: GitHubPullRequestStatusSnapshot[]
): string {
  const linkedPullRequestSubject = linkedPullRequests.length === 1 ? 'the linked pull request' : 'linked pull requests';
  const linkedPullRequestVerb = linkedPullRequests.length === 1 ? 'has' : 'have';
  const blockingConditions = [...new Set(
    linkedPullRequests.flatMap((pullRequest) => listGitHubPullRequestSyncBlockingConditions(pullRequest))
  )];
  const hasUnfinishedCi = linkedPullRequests.some((pullRequest) => pullRequest.ciState === 'unfinished');
  const hasUnknownMergeability = linkedPullRequests.some(
    (pullRequest) => pullRequest.mergeStateStatus === 'unknown'
  );

  if (blockingConditions.length > 0) {
    return `${linkedPullRequestSubject} ${linkedPullRequestVerb} ${formatPlainTextList(blockingConditions)}`;
  }

  if (hasUnfinishedCi) {
    return `${linkedPullRequestSubject} still ${linkedPullRequestVerb} unfinished CI jobs`;
  }

  if (hasUnknownMergeability) {
    return `${linkedPullRequestSubject} ${linkedPullRequestVerb} unknown mergeability`;
  }

  return `${linkedPullRequestSubject} ${linkedPullRequestVerb} green CI with all review threads resolved`;
}

function describeGitHubStatusTransitionReason(params: {
  snapshot: GitHubIssueStatusSnapshot;
  hasTrustedNewComment?: boolean;
  maintainerAuthoredImportedIssue?: boolean;
}): string {
  const { snapshot, hasTrustedNewComment, maintainerAuthoredImportedIssue } = params;

  if (snapshot.state === 'closed') {
    switch (snapshot.stateReason) {
      case 'duplicate':
        return 'the GitHub issue was closed as a duplicate';
      case 'not_planned':
        return 'the GitHub issue was closed as not planned';
      default:
        return 'the GitHub issue was closed as completed work';
    }
  }

  if (hasTrustedNewComment) {
    return 'a new GitHub comment from the issue author or a repository maintainer was added';
  }

  if (snapshot.linkedPullRequests.length === 0) {
    if (maintainerAuthoredImportedIssue) {
      return 'the GitHub issue is open with no linked pull requests and was created by a repository maintainer';
    }

    return 'the GitHub issue is open with no linked pull requests';
  }

  return describeGitHubLinkedPullRequestsStatusReason(snapshot.linkedPullRequests);
}

function buildStatusTransitionCommentAnnotation(params: StatusTransitionCommentAnnotationInput): StoredStatusTransitionCommentAnnotation {
  const { repository, snapshot, previousStatus, nextStatus, reason } = params;
  const linkedPullRequests = normalizeLinkedPullRequestReferences(snapshot.linkedPullRequests);

  return {
    repositoryUrl: repository.url,
    githubIssueNumber: snapshot.issueNumber,
    githubIssueUrl: `${repository.url}/issues/${snapshot.issueNumber}`,
    linkedPullRequestNumbers: normalizeLinkedPullRequestNumbers(linkedPullRequests.map((pullRequest) => pullRequest.number)),
    linkedPullRequests,
    previousStatus,
    nextStatus,
    reason,
    createdAt: new Date().toISOString(),
    paperclipIssueId: ''
  };
}

function buildPaperclipIssueStatusTransitionComment(params: {
  previousStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  repository: ParsedRepositoryReference;
  snapshot: GitHubIssueStatusSnapshot;
  hasTrustedNewComment?: boolean;
  maintainerAuthoredImportedIssue?: boolean;
}): {
  body: string;
  annotation: StoredStatusTransitionCommentAnnotation;
} {
  const {
    previousStatus,
    nextStatus,
    repository,
    snapshot,
    hasTrustedNewComment,
    maintainerAuthoredImportedIssue
  } = params;
  const reason = describeGitHubStatusTransitionReason({
    snapshot,
    hasTrustedNewComment,
    maintainerAuthoredImportedIssue
  });

  return {
    body: `GitHub Sync updated the status from \`${formatPaperclipIssueStatus(previousStatus)}\` to \`${formatPaperclipIssueStatus(nextStatus)}\` because ${reason}.`,
    annotation: buildStatusTransitionCommentAnnotation({
      repository,
      snapshot,
      previousStatus,
      nextStatus,
      reason
    })
  };
}

function buildPaperclipPullRequestIssueStatusTransitionComment(params: {
  previousStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  pullRequests: GitHubDirectPullRequestSyncSnapshot[];
}): string {
  const reason = describeGitHubDirectPullRequestIssueStatusReason(params.pullRequests);
  return `GitHub Sync updated the status from \`${formatPaperclipIssueStatus(params.previousStatus)}\` to \`${formatPaperclipIssueStatus(params.nextStatus)}\` because ${reason}.`;
}

function describeGitHubDirectPullRequestIssueStatusReason(
  pullRequests: GitHubDirectPullRequestSyncSnapshot[]
): string {
  const openPullRequests = pullRequests
    .map((entry) => entry.pullRequest)
    .filter((pullRequest): pullRequest is GitHubPullRequestStatusSnapshot => Boolean(pullRequest));
  if (openPullRequests.length > 0) {
    return describeGitHubLinkedPullRequestsStatusReason(openPullRequests);
  }

  if (pullRequests.some((entry) => entry.lifecycleState === 'merged')) {
    return pullRequests.length === 1
      ? 'the linked pull request was merged'
      : 'at least one linked pull request was merged';
  }

  return pullRequests.length === 1
    ? 'the linked pull request was closed without merge'
    : 'all linked pull requests were closed without merge';
}

function resolvePaperclipIssueStatus(params: {
  currentStatus: PaperclipIssueStatus;
  snapshot: GitHubIssueStatusSnapshot;
  effectiveGate?: EffectiveDirectPullRequestGate;
  hasTrustedNewComment?: boolean;
  wasImportedThisRun: boolean;
  defaultImportedStatus: PaperclipIssueStatus;
  maintainerAuthoredImportedIssue?: boolean;
  hasExecutorHandoffTarget?: boolean;
}): PaperclipIssueStatus {
  const {
    currentStatus,
    snapshot,
    effectiveGate,
    hasTrustedNewComment,
    wasImportedThisRun,
    defaultImportedStatus,
    maintainerAuthoredImportedIssue,
    hasExecutorHandoffTarget
  } = params;

  if (snapshot.state === 'closed') {
    return snapshot.stateReason === 'duplicate' || snapshot.stateReason === 'not_planned' ? 'cancelled' : 'done';
  }

  // Backlog is manual-only for open issues after the initial import. A real
  // Paperclip host can create fresh issues in backlog, so first-sync status
  // mapping still needs to run for newly imported issues.
  if (currentStatus === 'backlog' && !wasImportedThisRun) {
    return 'backlog';
  }

  if (hasTrustedNewComment && snapshot.linkedPullRequests.length === 0) {
    return hasExecutorHandoffTarget ? 'in_progress' : 'todo';
  }

  if (effectiveGate) {
    if (effectiveGate.condition === 'trusted_comment') {
      return hasExecutorHandoffTarget ? 'in_progress' : 'todo';
    }
    if (isActionableDirectPullRequestGate(effectiveGate)) {
      if (shouldPreserveBlockedExternalPullRequestWait({
        currentStatus,
        linkedPullRequests: [effectiveGate.pullRequest]
      })) {
        return 'blocked';
      }
      return hasExecutorHandoffTarget ? 'in_progress' : 'todo';
    }
    if (effectiveGate.condition === 'waiting') {
      return (currentStatus === 'done' || currentStatus === 'in_review')
        && isGitHubPullRequestTransientUnknownMergeabilityWait(effectiveGate.pullRequest)
        ? 'in_review'
        : 'in_progress';
    }
    return 'in_review';
  }

  if (snapshot.linkedPullRequests.length > 0) {
    return resolvePaperclipStatusFromLinkedPullRequests(snapshot.linkedPullRequests, {
      preferInProgress: hasExecutorHandoffTarget,
      preserveTransientUnknownMergeabilityWait: currentStatus === 'done' || currentStatus === 'in_review'
    });
  }

  if (wasImportedThisRun) {
    return maintainerAuthoredImportedIssue ? 'todo' : defaultImportedStatus;
  }

  if (currentStatus === 'done' || currentStatus === 'cancelled') {
    return 'todo';
  }

  return currentStatus;
}

function resolvePaperclipPullRequestIssueStatus(params: {
  currentStatus: PaperclipIssueStatus;
  pullRequest: GitHubPullRequestStatusSnapshot;
  hasExecutorHandoffTarget?: boolean;
}): PaperclipIssueStatus {
  const { currentStatus, pullRequest, hasExecutorHandoffTarget } = params;

  if (shouldPreserveBlockedExternalPullRequestWait({
    currentStatus,
    linkedPullRequests: [pullRequest]
  })) {
    return 'blocked';
  }

  return resolvePaperclipStatusFromLinkedPullRequests([pullRequest], {
    preferInProgress: hasExecutorHandoffTarget,
    preserveTransientUnknownMergeabilityWait: currentStatus === 'done' || currentStatus === 'in_review'
  });
}

function resolvePaperclipDirectPullRequestIssueStatus(params: {
  currentStatus: PaperclipIssueStatus;
  pullRequests: GitHubDirectPullRequestSyncSnapshot[];
  effectiveGate?: EffectiveDirectPullRequestGate;
  hasExecutorHandoffTarget?: boolean;
}): PaperclipIssueStatus {
  const { currentStatus, pullRequests, effectiveGate, hasExecutorHandoffTarget } = params;

  if (effectiveGate) {
    if (effectiveGate.condition === 'trusted_comment') {
      return currentStatus === 'backlog'
        ? 'backlog'
        : hasExecutorHandoffTarget ? 'in_progress' : 'todo';
    }
    if (isActionableDirectPullRequestGate(effectiveGate)) {
      if (shouldPreserveBlockedExternalPullRequestWait({
        currentStatus,
        linkedPullRequests: [effectiveGate.pullRequest]
      })) {
        return 'blocked';
      }
      return hasExecutorHandoffTarget ? 'in_progress' : 'todo';
    }
    if (effectiveGate.condition === 'waiting') {
      return (currentStatus === 'done' || currentStatus === 'in_review')
        && isGitHubPullRequestTransientUnknownMergeabilityWait(effectiveGate.pullRequest)
        ? 'in_review'
        : 'in_progress';
    }
    return 'in_review';
  }

  return pullRequests.some((entry) => entry.lifecycleState === 'merged') ? 'done' : 'cancelled';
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

async function loadLinkedPullRequestsForOpenIssues(
  octokit: Octokit,
  repository: ParsedRepositoryReference
): Promise<Map<number, GitHubLinkedPullRequestRecord[]>> {
  const linkedPullRequestsByIssueNumber = new Map<number, GitHubLinkedPullRequestRecord[]>();
  let after: string | undefined;

  do {
    const response = await octokit.graphql<GitHubRepositoryOpenIssueLinkedPullRequestsQueryResult>(
      GITHUB_REPOSITORY_OPEN_ISSUE_LINKED_PULL_REQUESTS_QUERY,
      {
        owner: repository.owner,
        repo: repository.repo,
        after
      }
    );

    const issues = response.repository?.issues;
    for (const node of issues?.nodes ?? []) {
      if (!node || typeof node.number !== 'number') {
        continue;
      }

      const linkedPullRequests = node.closedByPullRequestsReferences;
      if (linkedPullRequests?.pageInfo?.hasNextPage) {
        continue;
      }

      linkedPullRequestsByIssueNumber.set(
        node.number,
        collectGitHubLinkedPullRequests(linkedPullRequests?.nodes ?? [], repository)
      );
    }

    after = getPageCursor(issues?.pageInfo);
  } while (after);

  return linkedPullRequestsByIssueNumber;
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

function isGitHubPullRequestActionRequiredForSync(
  pullRequest: Pick<GitHubPullRequestStatusSnapshot, 'mergeability' | 'mergeStateStatus' | 'reviewDecision'>
): boolean {
  return pullRequest.mergeability === 'conflicting'
    || ACTION_REQUIRED_GITHUB_PULL_REQUEST_MERGE_STATE_STATUSES.has(pullRequest.mergeStateStatus);
}

function isGitHubPullRequestPendingExternalWaitForSync(
  pullRequest: Pick<GitHubPullRequestStatusSnapshot, 'ciState' | 'hasUnresolvedReviewThreads' | 'mergeability' | 'mergeStateStatus'>
): boolean {
  return pullRequest.ciState === 'unfinished'
    && !pullRequest.hasUnresolvedReviewThreads
    && pullRequest.mergeability !== 'conflicting'
    && (pullRequest.mergeStateStatus === 'blocked' || pullRequest.mergeStateStatus === 'unstable');
}

function isGitHubPullRequestBlockedMaintainerApprovalWaitForSync(
  pullRequest: Pick<GitHubPullRequestStatusSnapshot, 'ciState' | 'hasUnresolvedReviewThreads' | 'mergeability' | 'mergeStateStatus' | 'reviewDecision'>
): boolean {
  return pullRequest.ciState === 'green'
    && !pullRequest.hasUnresolvedReviewThreads
    && pullRequest.mergeability !== 'conflicting'
    && pullRequest.mergeStateStatus === 'blocked'
    && (pullRequest.reviewDecision === 'unknown' || pullRequest.reviewDecision === 'review_required');
}

/**
 * Hash of everything about the linked pull requests that sync reacts to. Two passes that produce
 * the same hash saw the same GitHub, so any status decision they disagree on came from somewhere
 * else — normally an agent that deliberately re-blocked the issue.
 */
function buildExternalPullRequestStateHash(
  pullRequests: Pick<
    GitHubPullRequestStatusSnapshot,
    'repositoryUrl' | 'number' | 'headSha' | 'ciState' | 'mergeability' | 'mergeStateStatus' | 'reviewDecision' | 'hasUnresolvedReviewThreads'
  >[]
): string | undefined {
  if (pullRequests.length === 0) return undefined;
  const normalized = pullRequests
    .map((pullRequest) => ({
      repositoryUrl: pullRequest.repositoryUrl,
      number: pullRequest.number,
      headSha: pullRequest.headSha ?? null,
      ciState: pullRequest.ciState,
      mergeability: pullRequest.mergeability,
      mergeStateStatus: pullRequest.mergeStateStatus,
      reviewDecision: pullRequest.reviewDecision,
      hasUnresolvedReviewThreads: pullRequest.hasUnresolvedReviewThreads
    }))
    .sort((left, right) =>
      left.repositoryUrl.localeCompare(right.repositoryUrl) || left.number - right.number
    );
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * `blocked` is a deliberate decision by an agent or a human, and GitHub Sync owns *changes* in
 * GitHub, not steady state. Without this guard a PR whose blocking condition nobody in this
 * company can clear — the contributor CLA gate is the case that bit us, but an upstream baseline
 * failure or an unreleased dependency behave the same — produced an endless loop: sync sees the
 * red required check and moves the issue back to active work, the assignee wakes, re-establishes
 * that it is still blocked externally, and the next sync pass repeats it. That loop wrote 3,233
 * `blocked -> in progress` transition comments across 40 issues on this instance.
 *
 * So: once sync has moved an issue out of `blocked`, it may not do so again until the external
 * state it reacted to actually changes. A new head SHA, a CI result, a review, a resolved
 * conflict — anything sync can see — changes the hash and normal routing resumes immediately.
 */
/**
 * Next value for the recorded "state sync last unblocked on", given what this pass decided.
 *
 * - leaving `blocked`: record the state we reacted to, so an identical later pass is a no-op;
 * - entering `blocked` from elsewhere: a fresh block starts a fresh budget;
 * - staying `blocked`: keep the recorded value. Clearing it here would drop the budget with no
 *   external change and let the next pass re-open on the same PR state.
 */
function resolveUnblockedExternalStateHash(params: {
  currentStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  currentExternalStateHash?: string;
  previousHash?: string;
}): string | undefined {
  const { currentStatus, nextStatus, currentExternalStateHash, previousHash } = params;
  if (currentStatus === 'blocked' && nextStatus !== 'blocked') return currentExternalStateHash;
  if (currentStatus !== 'blocked' && nextStatus === 'blocked') return undefined;
  return previousHash;
}

function shouldPreserveDeliberateBlockedWait(params: {
  currentStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  currentExternalStateHash?: string;
  unblockedExternalStateHash?: string;
}): boolean {
  return params.currentStatus === 'blocked'
    && params.nextStatus !== 'blocked'
    && params.currentExternalStateHash !== undefined
    && params.unblockedExternalStateHash === params.currentExternalStateHash;
}

function shouldPreserveBlockedExternalPullRequestWait(params: {
  currentStatus: PaperclipIssueStatus;
  linkedPullRequests: GitHubPullRequestStatusSnapshot[];
}): boolean {
  return params.currentStatus === 'blocked'
    && params.linkedPullRequests.length > 0
    && params.linkedPullRequests.every((pullRequest) =>
      isGitHubPullRequestPendingExternalWaitForSync(pullRequest)
      || isGitHubPullRequestBlockedMaintainerApprovalWaitForSync(pullRequest)
    );
}

function isGitHubPullRequestTransientUnknownMergeabilityWait(
  pullRequest: Pick<GitHubPullRequestStatusSnapshot, 'ciState' | 'hasUnresolvedReviewThreads' | 'mergeability' | 'mergeStateStatus'>
): boolean {
  return pullRequest.ciState === 'green'
    && !pullRequest.hasUnresolvedReviewThreads
    && pullRequest.mergeability !== 'conflicting'
    && pullRequest.mergeStateStatus === 'unknown';
}

function isGitHubPullRequestReviewReadyForSync(
  pullRequest: Pick<GitHubPullRequestStatusSnapshot, 'ciState' | 'hasUnresolvedReviewThreads' | 'mergeability' | 'mergeStateStatus' | 'reviewDecision'>
): boolean {
  if (
    pullRequest.ciState !== 'green'
    || pullRequest.hasUnresolvedReviewThreads
  ) {
    return false;
  }

  return REVIEW_READY_GITHUB_PULL_REQUEST_MERGE_STATE_STATUSES.has(pullRequest.mergeStateStatus);
}

function listGitHubPullRequestSyncBlockingConditions(
  pullRequest: Pick<GitHubPullRequestStatusSnapshot, 'ciState' | 'hasUnresolvedReviewThreads' | 'mergeability' | 'mergeStateStatus' | 'reviewDecision'>
): string[] {
  const conditions: string[] = [];

  if (pullRequest.ciState === 'red') {
    conditions.push('failing CI');
  }

  if (pullRequest.mergeability === 'conflicting' || pullRequest.mergeStateStatus === 'dirty') {
    conditions.push('merge conflicts');
  } else {
    switch (pullRequest.mergeStateStatus) {
      case 'behind':
        conditions.push('out-of-date branch state');
        break;
      case 'blocked':
        conditions.push('blocked merge requirements');
        break;
      case 'draft':
        conditions.push('draft status');
        break;
      case 'unstable':
        conditions.push('unstable merge requirements');
        break;
      default:
        break;
    }
  }

  if (pullRequest.hasUnresolvedReviewThreads) {
    conditions.push('unresolved review threads');
  }

  return conditions;
}

function tryBuildGitHubPullRequestStatusSnapshotFromBatchNode(node: {
  number?: number | null;
  headRefOid?: string | null;
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null;
  mergeStateStatus?: string | null;
  reviewDecision?: string | null;
  reviewThreads?: {
    pageInfo?: GitHubPageInfo | null;
    nodes?: Array<{
      isResolved?: boolean | null;
    } | null> | null;
  } | null;
  statusCheckRollup?: {
    contexts?: {
      pageInfo?: GitHubPageInfo | null;
      nodes?: Array<GitHubCiContextNode | null> | null;
    } | null;
  } | null;
}, repository: ParsedRepositoryReference): GitHubPullRequestStatusSnapshot | null {
  if (typeof node.number !== 'number') {
    return null;
  }

  const reviewThreadSummary = node.reviewThreads?.pageInfo?.hasNextPage
    ? null
    : summarizeProjectPullRequestReviewThreadsFromConnection(node.reviewThreads);
  const ciState = tryBuildGitHubPullRequestCiStateFromBatchNode(node);
  if (!reviewThreadSummary || !ciState) {
    return null;
  }

  return {
    number: node.number,
    repositoryUrl: repository.url,
    ...(typeof node.headRefOid === 'string' && node.headRefOid.trim()
      ? { headSha: node.headRefOid.trim().toLowerCase() }
      : {}),
    hasUnresolvedReviewThreads: reviewThreadSummary.unresolvedReviewThreads > 0,
    ciState,
    mergeability: normalizeGitHubPullRequestMergeability(node.mergeable),
    mergeStateStatus: normalizeGitHubPullRequestMergeStateStatus(node.mergeStateStatus),
    reviewDecision: normalizeGitHubPullRequestReviewDecision(node.reviewDecision)
  };
}

function tryBuildGitHubPullRequestCiStateFromBatchNode(node: {
  statusCheckRollup?: {
    contexts?: {
      pageInfo?: GitHubPageInfo | null;
      nodes?: Array<GitHubCiContextNode | null> | null;
    } | null;
  } | null;
}): GitHubPullRequestCiState | null {
  const ciContexts = node.statusCheckRollup?.contexts;
  if (ciContexts?.pageInfo?.hasNextPage) {
    return null;
  }

  return classifyGitHubPullRequestCiState(extractGitHubCiContextRecords(ciContexts?.nodes ?? []));
}

async function warmGitHubPullRequestStatusCache(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  targetPullRequestNumbers: Set<number>,
  pullRequestStatusCache: GitHubPullRequestStatusSnapshotCache
): Promise<void> {
  if (targetPullRequestNumbers.size === 0) {
    return;
  }

  const remainingNumbers = new Set(
    [...targetPullRequestNumbers].filter(
      (pullRequestNumber) => !getCachedGitHubPullRequestStatusSnapshot(pullRequestStatusCache, repository, pullRequestNumber)
    )
  );
  if (remainingNumbers.size === 0) {
    return;
  }

  let after: string | undefined;

  do {
    const response = await octokit.graphql<GitHubRepositoryOpenPullRequestStatusesQueryResult>(
      GITHUB_REPOSITORY_OPEN_PULL_REQUEST_STATUSES_QUERY,
      {
        owner: repository.owner,
        repo: repository.repo,
        after
      }
    );

    const pullRequests = response.repository?.pullRequests;
    for (const node of pullRequests?.nodes ?? []) {
      if (!node || typeof node.number !== 'number' || !remainingNumbers.has(node.number)) {
        continue;
      }

      remainingNumbers.delete(node.number);
      const snapshot = tryBuildGitHubPullRequestStatusSnapshotFromBatchNode(node, repository);
      if (snapshot) {
        setCachedGitHubPullRequestStatusSnapshot(pullRequestStatusCache, snapshot);
        cacheGitHubPullRequestStatusSnapshot(repository, snapshot);
      }
    }

    if (remainingNumbers.size === 0) {
      return;
    }

    after = getPageCursor(pullRequests?.pageInfo);
  } while (after);
}

async function getGitHubPullRequestCiState(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number
): Promise<GitHubPullRequestCiState> {
  return (await getGitHubPullRequestCiSnapshot(octokit, repository, pullRequestNumber)).ciState;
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

async function getGitHubIssueStatusSnapshot(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  issueNumber: number,
  githubIssue: GitHubIssueRecord | undefined,
  linkedPullRequestsByIssueNumber: Map<number, GitHubLinkedPullRequestRecord[]>,
  issueStatusSnapshotCache: Map<number, GitHubIssueStatusSnapshot | null>,
  pullRequestStatusCache: GitHubPullRequestStatusSnapshotCache
): Promise<GitHubIssueStatusSnapshot | null> {
  if (issueStatusSnapshotCache.has(issueNumber)) {
    return issueStatusSnapshotCache.get(issueNumber) ?? null;
  }

  if (!githubIssue) {
    issueStatusSnapshotCache.set(issueNumber, null);
    return null;
  }

  if (githubIssue.state === 'closed') {
    const snapshot = {
      issueNumber: githubIssue.number,
      state: 'closed' as const,
      stateReason: githubIssue.stateReason,
      commentCount: githubIssue.commentsCount,
      linkedPullRequests: []
    } satisfies GitHubIssueStatusSnapshot;

    issueStatusSnapshotCache.set(issueNumber, snapshot);
    return snapshot;
  }

  const linkedPullRequests = linkedPullRequestsByIssueNumber.has(githubIssue.number)
    ? linkedPullRequestsByIssueNumber.get(githubIssue.number) ?? []
    : await listLinkedPullRequestsForIssue(octokit, repository, githubIssue.number);

  const linkedPullRequestSnapshots: GitHubPullRequestStatusSnapshot[] = [];
  for (const pullRequest of linkedPullRequests) {
    if (pullRequest.state !== 'OPEN') {
      continue;
    }

    const linkedPullRequestRepository = requireRepositoryReference(pullRequest.repositoryUrl);
    linkedPullRequestSnapshots.push(
      await getGitHubPullRequestStatusSnapshot(
        octokit,
        linkedPullRequestRepository,
        pullRequest.number,
        pullRequestStatusCache
      )
    );
  }

  const snapshot = {
    issueNumber: githubIssue.number,
    state: githubIssue.state,
    stateReason: githubIssue.stateReason,
    commentCount: githubIssue.commentsCount,
    linkedPullRequests: linkedPullRequestSnapshots
  } satisfies GitHubIssueStatusSnapshot;

  issueStatusSnapshotCache.set(issueNumber, snapshot);
  return snapshot;
}

function buildGitHubRepositoryActorCacheKey(
  repository: ParsedRepositoryReference,
  login: string
): string {
  return `${repository.owner.toLowerCase()}/${repository.repo.toLowerCase()}:${login}`;
}

function getGitHubRepositoryTrustedAuthorStatusFromAssociation(
  authorAssociation: string | null | undefined
): boolean | undefined {
  const normalizedAssociation = normalizeGitHubLowercaseString(authorAssociation);
  if (!normalizedAssociation) {
    return undefined;
  }

  return GITHUB_REPOSITORY_TRUSTED_AUTHOR_ASSOCIATIONS.has(normalizedAssociation);
}

function cacheGitHubRepositoryTrustedAuthorStatusFromAssociation(
  repository: ParsedRepositoryReference,
  login: string | null | undefined,
  authorAssociation: string | null | undefined,
  cache: Map<string, boolean>
): boolean | undefined {
  const normalizedLogin = normalizeGitHubUserLogin(login);
  const trustedAuthorStatus = getGitHubRepositoryTrustedAuthorStatusFromAssociation(authorAssociation);
  if (!normalizedLogin || trustedAuthorStatus === undefined) {
    return trustedAuthorStatus;
  }

  cache.set(buildGitHubRepositoryActorCacheKey(repository, normalizedLogin), trustedAuthorStatus);
  return trustedAuthorStatus;
}

async function isGitHubUserRepositoryMaintainer(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  login: string,
  cache: Map<string, boolean>
): Promise<boolean> {
  const normalizedLogin = normalizeGitHubUserLogin(login);
  if (!normalizedLogin) {
    return false;
  }

  const cacheKey = buildGitHubRepositoryActorCacheKey(repository, normalizedLogin);
  const cachedValue = cache.get(cacheKey);
  if (cachedValue !== undefined) {
    return cachedValue;
  }

  try {
    const response = await octokit.rest.repos.getCollaboratorPermissionLevel({
      owner: repository.owner,
      repo: repository.repo,
      username: normalizedLogin,
      headers: {
        accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });
    const permission =
      response.data && typeof response.data === 'object' && 'permission' in response.data
        ? normalizeGitHubLowercaseString((response.data as { permission?: unknown }).permission)
        : undefined;
    const roleName =
      response.data && typeof response.data === 'object' && 'role_name' in response.data
        ? normalizeGitHubLowercaseString((response.data as { role_name?: unknown }).role_name)
        : undefined;
    const isMaintainer =
      (permission ? GITHUB_REPOSITORY_MAINTAINER_ROLE_NAMES.has(permission) : false)
      || (roleName ? GITHUB_REPOSITORY_MAINTAINER_ROLE_NAMES.has(roleName) : false);
    cache.set(cacheKey, isMaintainer);
    return isMaintainer;
  } catch (error) {
    if (getErrorStatus(error) === 404) {
      cache.set(cacheKey, false);
      return false;
    }

    throw error;
  }
}

async function listNewGitHubIssueCommentsSinceCount(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  issueNumber: number,
  previousCommentCount: number,
  currentCommentCount: number
): Promise<GitHubIssueCommentRecord[]> {
  const normalizedPreviousCommentCount = Math.max(0, Math.floor(previousCommentCount));
  const normalizedCurrentCommentCount = Math.max(0, Math.floor(currentCommentCount));
  if (normalizedCurrentCommentCount <= normalizedPreviousCommentCount) {
    return [];
  }

  const newCommentCount = normalizedCurrentCommentCount - normalizedPreviousCommentCount;
  const comments: GitHubIssueCommentRecord[] = [];
  const perPage = 100;
  let page = Math.floor(normalizedPreviousCommentCount / perPage) + 1;
  let remainingOffset = normalizedPreviousCommentCount % perPage;

  while (comments.length < newCommentCount) {
    const response = await octokit.rest.issues.listComments({
      owner: repository.owner,
      repo: repository.repo,
      issue_number: issueNumber,
      page,
      per_page: perPage,
      headers: {
        accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });

    if (response.data.length === 0) {
      break;
    }

    for (const comment of response.data.slice(remainingOffset)) {
      comments.push({
        id: comment.id,
        body: typeof comment.body === 'string' ? stripNullBytes(comment.body) : '',
        url: comment.html_url ?? undefined,
        authorLogin: normalizeGitHubUserLogin(comment.user?.login),
        ...(normalizeGitHubLowercaseString(comment.author_association)
          ? { authorAssociation: normalizeGitHubLowercaseString(comment.author_association) }
          : {}),
        createdAt: comment.created_at ?? undefined,
        updatedAt: comment.updated_at ?? undefined
      });

      if (comments.length >= newCommentCount) {
        break;
      }
    }

    if (response.data.length < perPage) {
      break;
    }

    page += 1;
    remainingOffset = 0;
  }

  return comments;
}

async function listNewGitHubPullRequestReviewCommentsSinceCount(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number,
  previousCommentCount: number,
  currentCommentCount: number
): Promise<GitHubIssueCommentRecord[]> {
  const normalizedPreviousCommentCount = Math.max(0, Math.floor(previousCommentCount));
  const normalizedCurrentCommentCount = Math.max(0, Math.floor(currentCommentCount));
  if (normalizedCurrentCommentCount <= normalizedPreviousCommentCount) {
    return [];
  }

  const newCommentCount = normalizedCurrentCommentCount - normalizedPreviousCommentCount;
  const comments: GitHubIssueCommentRecord[] = [];
  const perPage = 100;
  let page = Math.floor(normalizedPreviousCommentCount / perPage) + 1;
  let remainingOffset = normalizedPreviousCommentCount % perPage;

  while (comments.length < newCommentCount) {
    const response = await octokit.rest.pulls.listReviewComments({
      owner: repository.owner,
      repo: repository.repo,
      pull_number: pullRequestNumber,
      page,
      per_page: perPage,
      headers: {
        accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });

    if (response.data.length === 0) {
      break;
    }

    for (const comment of response.data.slice(remainingOffset)) {
      comments.push({
        id: comment.id,
        body: typeof comment.body === 'string' ? stripNullBytes(comment.body) : '',
        url: comment.html_url ?? undefined,
        authorLogin: normalizeGitHubUserLogin(comment.user?.login),
        ...(normalizeGitHubLowercaseString(comment.author_association)
          ? { authorAssociation: normalizeGitHubLowercaseString(comment.author_association) }
          : {}),
        createdAt: comment.created_at ?? undefined,
        updatedAt: comment.updated_at ?? undefined
      });

      if (comments.length >= newCommentCount) {
        break;
      }
    }

    if (response.data.length < perPage) {
      break;
    }

    page += 1;
    remainingOffset = 0;
  }

  return comments;
}

async function hasTrustedGitHubCommentRecords(params: {
  octokit: Octokit;
  repository: ParsedRepositoryReference;
  comments: GitHubIssueCommentRecord[];
  originalPosterLogin?: string;
  maintainerCache: Map<string, boolean>;
}): Promise<boolean> {
  const originalPosterLogin = normalizeGitHubUserLogin(params.originalPosterLogin);
  const unseenAuthors = new Set<string>();

  for (const comment of params.comments) {
    const authorLogin = normalizeGitHubUserLogin(comment.authorLogin);
    if (!authorLogin) {
      continue;
    }

    if (originalPosterLogin && authorLogin === originalPosterLogin) {
      return true;
    }

    const trustedAuthorStatus = cacheGitHubRepositoryTrustedAuthorStatusFromAssociation(
      params.repository,
      authorLogin,
      comment.authorAssociation,
      params.maintainerCache
    );
    if (trustedAuthorStatus === true) {
      return true;
    }
    if (trustedAuthorStatus === false) {
      continue;
    }

    unseenAuthors.add(authorLogin);
  }

  for (const authorLogin of unseenAuthors) {
    if (await isGitHubUserRepositoryMaintainer(
      params.octokit,
      params.repository,
      authorLogin,
      params.maintainerCache
    )) {
      return true;
    }
  }

  return false;
}

async function hasTrustedNewGitHubIssueComment(params: {
  octokit: Octokit;
  repository: ParsedRepositoryReference;
  githubIssue: GitHubIssueRecord;
  previousCommentCount?: number;
  currentCommentCount: number;
  maintainerCache: Map<string, boolean>;
}): Promise<boolean> {
  const normalizedPreviousCommentCount =
    typeof params.previousCommentCount === 'number' && params.previousCommentCount >= 0
      ? Math.floor(params.previousCommentCount)
      : params.currentCommentCount;
  const normalizedCurrentCommentCount = Math.max(0, Math.floor(params.currentCommentCount));
  if (normalizedCurrentCommentCount <= normalizedPreviousCommentCount) {
    return false;
  }

  const newComments = await listNewGitHubIssueCommentsSinceCount(
    params.octokit,
    params.repository,
    params.githubIssue.number,
    normalizedPreviousCommentCount,
    normalizedCurrentCommentCount
  );
  if (newComments.length === 0) {
    return false;
  }

  return hasTrustedGitHubCommentRecords({
    octokit: params.octokit,
    repository: params.repository,
    comments: newComments,
    originalPosterLogin: params.githubIssue.authorLogin,
    maintainerCache: params.maintainerCache
  });
}

async function getGitHubPullRequestCommentCountRecord(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number,
  cache: Map<string, GitHubPullRequestCommentCountRecord>
): Promise<GitHubPullRequestCommentCountRecord> {
  const pullRequestReference = {
    number: pullRequestNumber,
    repositoryUrl: repository.url
  } satisfies GitHubPullRequestReference;
  const cacheKey = buildGitHubPullRequestReferenceKey(pullRequestReference);
  const cachedRecord = cache.get(cacheKey);
  if (cachedRecord) {
    return cachedRecord;
  }

  const response = await octokit.rest.pulls.get({
    owner: repository.owner,
    repo: repository.repo,
    pull_number: pullRequestNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const record = {
    ...pullRequestReference,
    topLevelCommentCount:
      typeof response.data.comments === 'number' && response.data.comments >= 0
        ? Math.floor(response.data.comments)
        : 0,
    reviewCommentCount:
      typeof response.data.review_comments === 'number' && response.data.review_comments >= 0
        ? Math.floor(response.data.review_comments)
        : 0
  } satisfies GitHubPullRequestCommentCountRecord;
  cache.set(cacheKey, record);
  return record;
}

async function listGitHubPullRequestCommentCountRecords(
  octokit: Octokit,
  linkedPullRequests: GitHubPullRequestReference[],
  cache: Map<string, GitHubPullRequestCommentCountRecord>
): Promise<GitHubPullRequestCommentCountRecord[]> {
  const commentCounts: GitHubPullRequestCommentCountRecord[] = [];

  for (const pullRequest of linkedPullRequests) {
    commentCounts.push(
      await getGitHubPullRequestCommentCountRecord(
        octokit,
        requireRepositoryReference(pullRequest.repositoryUrl),
        pullRequest.number,
        cache
      )
    );
  }

  return normalizeGitHubPullRequestCommentCountRecords(commentCounts);
}

async function listTrustedNewLinkedPullRequestCommentSources(params: {
  octokit: Octokit;
  originalPosterLogin?: string;
  previousCommentCounts?: GitHubPullRequestCommentCountRecord[];
  currentCommentCounts: GitHubPullRequestCommentCountRecord[];
  maintainerCache: Map<string, boolean>;
}): Promise<GitHubTrustedPullRequestCommentSource[]> {
  if ((params.currentCommentCounts?.length ?? 0) === 0 || (params.previousCommentCounts?.length ?? 0) === 0) {
    return [];
  }

  const sources: GitHubTrustedPullRequestCommentSource[] = [];
  const previousCommentCountsByKey = new Map(
    (params.previousCommentCounts ?? []).map((record) => [buildGitHubPullRequestReferenceKey(record), record])
  );

  for (const currentCommentCount of params.currentCommentCounts) {
    const previousCommentCount = previousCommentCountsByKey.get(buildGitHubPullRequestReferenceKey(currentCommentCount));
    if (!previousCommentCount) {
      continue;
    }

    const pullRequestRepository = requireRepositoryReference(currentCommentCount.repositoryUrl);
    const repositoryUrl = getNormalizedMappingRepositoryUrl({ repositoryUrl: currentCommentCount.repositoryUrl });

    if (currentCommentCount.topLevelCommentCount > previousCommentCount.topLevelCommentCount) {
      const newTopLevelComments = await listNewGitHubIssueCommentsSinceCount(
        params.octokit,
        pullRequestRepository,
        currentCommentCount.number,
        previousCommentCount.topLevelCommentCount,
        currentCommentCount.topLevelCommentCount
      );
      if (await hasTrustedGitHubCommentRecords({
        octokit: params.octokit,
        repository: pullRequestRepository,
        comments: newTopLevelComments,
        originalPosterLogin: params.originalPosterLogin,
        maintainerCache: params.maintainerCache
      })) {
        sources.push({ repositoryUrl, number: currentCommentCount.number, kind: 'top_level' });
      }
    }

    if (currentCommentCount.reviewCommentCount > previousCommentCount.reviewCommentCount) {
      const newReviewComments = await listNewGitHubPullRequestReviewCommentsSinceCount(
        params.octokit,
        pullRequestRepository,
        currentCommentCount.number,
        previousCommentCount.reviewCommentCount,
        currentCommentCount.reviewCommentCount
      );
      if (await hasTrustedGitHubCommentRecords({
        octokit: params.octokit,
        repository: pullRequestRepository,
        comments: newReviewComments,
        originalPosterLogin: params.originalPosterLogin,
        maintainerCache: params.maintainerCache
      })) {
        sources.push({ repositoryUrl, number: currentCommentCount.number, kind: 'review' });
      }
    }
  }

  return sources.sort((left, right) =>
    buildGitHubPullRequestReferenceKey(left).localeCompare(buildGitHubPullRequestReferenceKey(right))
    || left.kind.localeCompare(right.kind)
  );
}

async function isMaintainerAuthoredGitHubIssue(params: {
  octokit: Octokit;
  repository: ParsedRepositoryReference;
  githubIssue: GitHubIssueRecord;
  maintainerCache: Map<string, boolean>;
}): Promise<boolean> {
  const authorLogin = normalizeGitHubUserLogin(params.githubIssue.authorLogin);
  if (!authorLogin) {
    return false;
  }

  const trustedAuthorStatus = cacheGitHubRepositoryTrustedAuthorStatusFromAssociation(
    params.repository,
    authorLogin,
    params.githubIssue.authorAssociation,
    params.maintainerCache
  );
  if (trustedAuthorStatus !== undefined) {
    return trustedAuthorStatus;
  }

  return isGitHubUserRepositoryMaintainer(
    params.octokit,
    params.repository,
    authorLogin,
    params.maintainerCache
  );
}

async function warmGitHubRepositoryMaintainerCache(params: {
  octokit: Octokit;
  repository: ParsedRepositoryReference;
  githubIssues: GitHubIssueRecord[];
  maintainerCache: Map<string, boolean>;
}): Promise<void> {
  const uniqueAuthorLogins = [...new Set(
    params.githubIssues.flatMap((issue) => {
      const authorLogin = normalizeGitHubUserLogin(issue.authorLogin);
      if (!authorLogin) {
        return [];
      }

      const trustedAuthorStatus = cacheGitHubRepositoryTrustedAuthorStatusFromAssociation(
        params.repository,
        authorLogin,
        issue.authorAssociation,
        params.maintainerCache
      );
      return trustedAuthorStatus === undefined ? [authorLogin] : [];
    })
  )].filter((authorLogin) => !params.maintainerCache.has(buildGitHubRepositoryActorCacheKey(params.repository, authorLogin)));

  if (uniqueAuthorLogins.length === 0) {
    return;
  }

  await mapWithConcurrency(uniqueAuthorLogins, GITHUB_REPOSITORY_MAINTAINER_WARMUP_CONCURRENCY, async (authorLogin) => {
    try {
      await isGitHubUserRepositoryMaintainer(
        params.octokit,
        params.repository,
        authorLogin,
        params.maintainerCache
      );
    } catch (error) {
      if (isGitHubRateLimitError(error)) {
        throw error;
      }

      // Keep non-rate-limit failures recoverable by letting the later
      // per-issue path retry and attach any resulting failure to the
      // affected issue instead of failing the whole warmup step.
    }
  });
}

function parseGitHubIssueHtmlUrl(value: string): ParsedGitHubIssueReference | undefined {
  try {
    const url = new URL(value.trim());
    const hostname = url.hostname.trim().toLowerCase();
    if (hostname !== 'github.com' && hostname !== 'www.github.com') {
      return undefined;
    }

    const match = url.pathname.match(/^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)\/?$/);
    if (!match) {
      return undefined;
    }

    return {
      owner: match[1],
      repo: match[2],
      repositoryUrl: `https://github.com/${match[1]}/${match[2]}`,
      issueNumber: Number(match[3]),
      issueUrl: `https://github.com/${match[1]}/${match[2]}/issues/${match[3]}`
    };
  } catch {
    return undefined;
  }
}

function normalizeGitHubIssueHtmlUrl(value: string): string | undefined {
  return parseGitHubIssueHtmlUrl(value)?.issueUrl;
}

function parseGitHubPullRequestHtmlUrl(value: string): ParsedGitHubPullRequestReference | undefined {
  try {
    const url = new URL(value.trim());
    const hostname = url.hostname.trim().toLowerCase();
    if (hostname !== 'github.com' && hostname !== 'www.github.com') {
      return undefined;
    }

    const match = url.pathname.match(/^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/);
    if (!match) {
      return undefined;
    }

    return {
      owner: match[1],
      repo: match[2],
      repositoryUrl: `https://github.com/${match[1]}/${match[2]}`,
      pullRequestNumber: Number(match[3]),
      pullRequestUrl: `https://github.com/${match[1]}/${match[2]}/pull/${match[3]}`
    };
  } catch {
    return undefined;
  }
}

function normalizeGitHubPullRequestHtmlUrl(value?: string): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }

  return parseGitHubPullRequestHtmlUrl(value)?.pullRequestUrl;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getHiddenGitHubImportMarkerPattern(): RegExp {
  return new RegExp(
    `${escapeRegExp(HIDDEN_GITHUB_IMPORT_MARKER_PREFIX)}(\\S+?)${escapeRegExp(HIDDEN_GITHUB_IMPORT_MARKER_SUFFIX)}`,
    'i'
  );
}

function buildGitHubIssueMarkdownLink(issueReference: ParsedGitHubIssueReference): string {
  return `[#${issueReference.issueNumber}](${issueReference.issueUrl})`;
}

function buildGitHubIssueMarkdownLinkForRepository(
  repository: ParsedRepositoryReference,
  issueNumber: number
): string {
  return `[#${issueNumber}](${repository.url}/issues/${issueNumber})`;
}

function buildGitHubPullRequestMarkdownLink(
  repository: Pick<ParsedRepositoryReference, 'url'>,
  pullRequestNumber: number
): string {
  return `[#${pullRequestNumber}](${repository.url}/pull/${pullRequestNumber})`;
}

function formatMarkdownLinkList(links: string[]): string {
  if (links.length === 0) {
    return '';
  }

  if (links.length === 1) {
    return links[0];
  }

  if (links.length === 2) {
    return `${links[0]} and ${links[1]}`;
  }

  return `${links.slice(0, -1).join(', ')}, and ${links.at(-1)}`;
}

function formatPlainTextList(items: string[]): string {
  if (items.length === 0) {
    return '';
  }

  if (items.length === 1) {
    return items[0];
  }

  if (items.length === 2) {
    return `${items[0]} and ${items[1]}`;
  }

  return `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
}

function formatGitHubPullRequestReferences(
  repository: Pick<ParsedRepositoryReference, 'url'>,
  pullRequests: Array<Pick<GitHubPullRequestStatusSnapshot, 'number'>>
): string {
  const numbers = normalizeLinkedPullRequestNumbers(pullRequests.map((pullRequest) => pullRequest.number));
  const noun = numbers.length === 1 ? 'pull request' : 'pull requests';
  const links = numbers.map((pullRequestNumber) => buildGitHubPullRequestMarkdownLink(repository, pullRequestNumber));

  return `${noun} ${formatMarkdownLinkList(links)}`;
}

function normalizeLinkedPullRequestNumbers(values: number[]): number[] {
  return [...new Set(
    values.filter((pullRequestNumber) => Number.isInteger(pullRequestNumber) && pullRequestNumber > 0)
  )].sort((left, right) => left - right);
}

function buildGitHubPullRequestReferenceKey(pullRequest: Pick<GitHubPullRequestReference, 'number' | 'repositoryUrl'>): string {
  return `${getNormalizedMappingRepositoryUrl({ repositoryUrl: pullRequest.repositoryUrl }).toLowerCase()}#${Math.max(1, Math.floor(pullRequest.number))}`;
}

function normalizeGitHubPullRequestCommentCountRecords(value: unknown): GitHubPullRequestCommentCountRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const recordsByKey = new Map<string, GitHubPullRequestCommentCountRecord>();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }

    const record = entry as Record<string, unknown>;
    const pullRequestNumber =
      typeof record.number === 'number' && Number.isInteger(record.number) && record.number > 0
        ? Math.floor(record.number)
        : undefined;
    const repositoryUrl =
      typeof record.repositoryUrl === 'string' && record.repositoryUrl.trim()
        ? getNormalizedMappingRepositoryUrl({
            repositoryUrl: record.repositoryUrl
          })
        : undefined;
    const topLevelCommentCount =
      typeof record.topLevelCommentCount === 'number' && record.topLevelCommentCount >= 0
        ? Math.floor(record.topLevelCommentCount)
        : undefined;
    const reviewCommentCount =
      typeof record.reviewCommentCount === 'number' && record.reviewCommentCount >= 0
        ? Math.floor(record.reviewCommentCount)
        : undefined;

    if (
      pullRequestNumber === undefined
      || !repositoryUrl
      || topLevelCommentCount === undefined
      || reviewCommentCount === undefined
    ) {
      continue;
    }

    const normalizedRecord = {
      number: pullRequestNumber,
      repositoryUrl,
      topLevelCommentCount,
      reviewCommentCount
    } satisfies GitHubPullRequestCommentCountRecord;
    recordsByKey.set(buildGitHubPullRequestReferenceKey(normalizedRecord), normalizedRecord);
  }

  return [...recordsByKey.values()].sort((left, right) => {
    const repositoryComparison = left.repositoryUrl.toLowerCase().localeCompare(right.repositoryUrl.toLowerCase());
    if (repositoryComparison !== 0) {
      return repositoryComparison;
    }

    return left.number - right.number;
  }).slice(0, MAX_PULL_REQUEST_COMMENT_WATERMARKS);
}

function normalizeLinkedPullRequestReferences(
  values: Array<
    | number
    | (Partial<GitHubPullRequestReference> & {
        number?: number | null;
        repositoryUrl?: string | null;
      })
    | null
    | undefined
  >,
  fallbackRepositoryUrl?: string
): GitHubPullRequestReference[] {
  const references: GitHubPullRequestReference[] = [];
  const seenKeys = new Set<string>();
  const normalizedFallbackRepositoryUrl =
    typeof fallbackRepositoryUrl === 'string' && fallbackRepositoryUrl.trim()
      ? getNormalizedMappingRepositoryUrl({
          repositoryUrl: fallbackRepositoryUrl
        })
      : undefined;

  for (const value of values) {
    const number =
      typeof value === 'number'
        ? Math.floor(value)
        : value && typeof value === 'object' && typeof value.number === 'number'
          ? Math.floor(value.number)
          : undefined;
    const repositoryUrl =
      value && typeof value === 'object' && typeof value.repositoryUrl === 'string' && value.repositoryUrl.trim()
        ? getNormalizedMappingRepositoryUrl({
            repositoryUrl: value.repositoryUrl
          })
        : normalizedFallbackRepositoryUrl;

    if (!number || number < 1 || !repositoryUrl) {
      continue;
    }

    const referenceKey = buildGitHubPullRequestReferenceKey({
      number,
      repositoryUrl
    });
    if (seenKeys.has(referenceKey)) {
      continue;
    }

    seenKeys.add(referenceKey);
    references.push({
      number,
      repositoryUrl
    });
  }

  references.sort((left, right) => {
    const repositoryUrlComparison = left.repositoryUrl.toLowerCase().localeCompare(right.repositoryUrl.toLowerCase());
    if (repositoryUrlComparison !== 0) {
      return repositoryUrlComparison;
    }

    return left.number - right.number;
  });

  return references;
}

function formatLinkedPullRequestReferenceLabel(
  pullRequest: GitHubPullRequestReference,
  issueRepositoryUrl?: string
): string {
  const pullRequestRepository = parseRepositoryReference(pullRequest.repositoryUrl);
  if (!pullRequestRepository) {
    return `PR #${pullRequest.number}`;
  }

  if (issueRepositoryUrl) {
    const issueRepository = parseRepositoryReference(issueRepositoryUrl);
    if (issueRepository && areRepositoriesEqual(issueRepository, pullRequestRepository)) {
      return `PR #${pullRequest.number}`;
    }
  }

  return `${formatRepositoryLabel(pullRequestRepository)}#${pullRequest.number}`;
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

function extractImportedGitHubIssueUrlFromDescription(description: string | null | undefined): string | undefined {
  if (typeof description !== 'string') {
    return undefined;
  }

  const hiddenMarkerMatch = description.match(getHiddenGitHubImportMarkerPattern());
  if (hiddenMarkerMatch) {
    return normalizeGitHubIssueHtmlUrl(hiddenMarkerMatch[1]);
  }

  const markdownMetadataMatch = description.match(/^\*\s+GitHub issue:\s+\[[^\]]+\]\(([^)]+)\)/m);
  if (markdownMetadataMatch) {
    return normalizeGitHubIssueHtmlUrl(markdownMetadataMatch[1]);
  }

  const legacyMatch = description.match(/^Imported from (\S+)/m);
  if (!legacyMatch) {
    return undefined;
  }

  return normalizeGitHubIssueHtmlUrl(legacyMatch[1]);
}

function removeGitHubIssueLinkMetadataFromDescription(description: string | null | undefined): string | undefined {
  if (typeof description !== 'string') {
    return undefined;
  }

  let next = description;
  const hiddenMarkerPattern = getHiddenGitHubImportMarkerPattern();
  while (hiddenMarkerPattern.test(next)) {
    next = next.replace(hiddenMarkerPattern, '');
  }

  next = next
    .replace(/^\*\s+GitHub issue:\s+\[[^\]]+\]\([^)]+\)\s*$/gm, '')
    .replace(/^Imported from https:\/\/github\.com\/[^\s)]+\/[^\s)]+\/issues\/\d+\.?\s*$/gim, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return next === description ? undefined : next;
}

interface ImportedPaperclipIssueReference {
  id: string;
  createdAt?: unknown;
}

function compareImportedPaperclipIssueCreatedAt(
  left: ImportedPaperclipIssueReference,
  right: ImportedPaperclipIssueReference
): number {
  const leftTime = Date.parse(String(left.createdAt ?? ''));
  const rightTime = Date.parse(String(right.createdAt ?? ''));

  if (Number.isNaN(leftTime) && Number.isNaN(rightTime)) {
    return left.id.localeCompare(right.id);
  }

  if (Number.isNaN(leftTime)) {
    return 1;
  }

  if (Number.isNaN(rightTime)) {
    return -1;
  }

  return leftTime - rightTime;
}

/**
 * `unlinkPaperclipIssueFromGitHub` tombstones the link record (status `unlinked`) and drops the
 * import-registry entry to say "this Paperclip issue is no longer the one for this GitHub issue".
 * Nothing used to read that status back, so the registry-repair lookup re-adopted the very issue
 * an operator had just detached and no fresh issue was ever imported. A tombstone is not a link.
 */
function isLiveGitHubIssueLinkRecord(record: Pick<GitHubIssueLinkRecord, 'status'>): boolean {
  return record.status !== 'unlinked';
}

async function listImportedPaperclipIssuesForMapping(
  ctx: PluginSetupContext,
  mapping: RepositoryMapping
): Promise<Map<string, ImportedPaperclipIssueReference>> {
  if (
    !mapping.companyId ||
    !mapping.paperclipProjectId ||
    !ctx.issues ||
    typeof ctx.issues.list !== 'function'
  ) {
    return new Map();
  }

  const importedIssuesByGitHubUrl = new Map<string, ImportedPaperclipIssueReference>();
  const normalizedRepositoryUrl = getNormalizedMappingRepositoryUrl(mapping);
  const linkedIssueRecords = await listGitHubIssueLinkRecords(ctx);

  for (const record of linkedIssueRecords) {
    if (!isLiveGitHubIssueLinkRecord(record)) {
      continue;
    }

    if (record.data.repositoryUrl !== normalizedRepositoryUrl) {
      continue;
    }

    if (record.data.companyId && record.data.companyId !== mapping.companyId) {
      continue;
    }

    if (record.data.paperclipProjectId && record.data.paperclipProjectId !== mapping.paperclipProjectId) {
      continue;
    }

    importedIssuesByGitHubUrl.set(record.data.githubIssueUrl, {
      id: record.paperclipIssueId,
      createdAt: record.createdAt
    });
  }

  for (let offset = 0; ; ) {
    const page = await ctx.issues.list({
      companyId: mapping.companyId,
      limit: PAPERCLIP_LABEL_PAGE_SIZE,
      offset
    });

    if (page.length === 0) {
      break;
    }

    for (const issue of page) {
      if (issue.projectId !== mapping.paperclipProjectId) {
        continue;
      }

      const originLink = resolvePaperclipIssueOriginGitHubIssueLink(issue, mapping.companyId);
      const githubIssueUrl = originLink?.repositoryUrl === normalizedRepositoryUrl
        ? originLink.githubIssueUrl
        : extractImportedGitHubIssueUrlFromDescription(issue.description);
      if (!githubIssueUrl) {
        continue;
      }

      const existing = importedIssuesByGitHubUrl.get(githubIssueUrl);
      if (!existing || compareImportedPaperclipIssueCreatedAt(issue, existing) < 0) {
        importedIssuesByGitHubUrl.set(githubIssueUrl, {
          id: issue.id,
          createdAt: issue.createdAt
        });
      }
    }

    if (page.length < PAPERCLIP_LABEL_PAGE_SIZE) {
      break;
    }

    offset += page.length;
  }

  return importedIssuesByGitHubUrl;
}

function decodeMinimalHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function parseHtmlTagAttribute(tag: string, attributeName: string): string | undefined {
  const pattern = new RegExp(`${attributeName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, 'i');
  const match = tag.match(pattern);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = decodeMinimalHtmlEntities(value).trim();
  return trimmed ? trimmed : undefined;
}

function stripHtmlTags(value: string): string {
  return decodeMinimalHtmlEntities(value.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
}

function buildMarkdownImageFromHtmlTag(tag: string): string {
  const src = parseHtmlTagAttribute(tag, 'src');
  const alt = parseHtmlTagAttribute(tag, 'alt');

  if (src && alt) {
    return `![${alt}](${src})`;
  }

  if (src) {
    return `[Image](${src})`;
  }

  return alt ?? '';
}

function normalizeGitHubIssueBodyForPaperclip(body: string | null | undefined): string | undefined {
  if (typeof body !== 'string') {
    return undefined;
  }

  const trimmed = stripNullBytes(body).trim();
  if (!trimmed) {
    return undefined;
  }

  // Paperclip's multiline issue renderer drops some GitHub raw HTML blocks
  // entirely, so normalize the known problematic tags into markdown first.
  let next = trimmed.replace(/\r\n?/g, '\n');

  next = next.replace(/<!--[\s\S]*?-->/g, '');
  next = next.replace(/<br\s*\/?>/gi, '\n');
  next = next.replace(/<hr\s*\/?>/gi, '\n\n---\n\n');
  next = next.replace(/<img\b[^>]*>/gi, (tag) => {
    const markdownImage = buildMarkdownImageFromHtmlTag(tag);
    return markdownImage ? `\n\n${markdownImage}\n\n` : '\n\n';
  });
  next = next.replace(/<summary\b[^>]*>([\s\S]*?)<\/summary>/gi, (_match, summaryContent: string) => {
    const summary = stripHtmlTags(summaryContent);
    return summary ? `\n\n### ${summary}\n\n` : '\n\n';
  });
  next = next.replace(/<\/?details\b[^>]*>/gi, '');
  next = next.replace(/<source\b[^>]*>/gi, '');
  next = next.replace(/<\/?(figure|figcaption|picture)\b[^>]*>/gi, '');
  next = next.replace(/\n[ \t]+\n/g, '\n\n');
  next = next.replace(/\n{3,}/g, '\n\n');

  return next.trim();
}

function buildPaperclipIssueDescription(issue: GitHubIssueRecord, linkedPullRequestNumbers: number[] = []): string {
  const normalizedBody = normalizeGitHubIssueBodyForPaperclip(issue.body);
  const hiddenImportMarker = buildHiddenGitHubImportMarker(issue.htmlUrl);
  void linkedPullRequestNumbers;
  if (!hiddenImportMarker) {
    return normalizedBody ?? '';
  }

  if (!normalizedBody) {
    return `${EMPTY_GITHUB_ISSUE_DESCRIPTION_PLACEHOLDER}\n\n${hiddenImportMarker}`;
  }

  return `${normalizedBody}\n\n${hiddenImportMarker}`;
}

function buildHiddenGitHubImportMarker(githubIssueUrl: string | null | undefined): string | undefined {
  if (typeof githubIssueUrl !== 'string') {
    return undefined;
  }

  const normalizedIssueUrl = normalizeGitHubIssueHtmlUrl(githubIssueUrl);
  if (!normalizedIssueUrl) {
    return undefined;
  }

  return `${HIDDEN_GITHUB_IMPORT_MARKER_PREFIX}${normalizedIssueUrl}${HIDDEN_GITHUB_IMPORT_MARKER_SUFFIX}`;
}

function normalizeIssueDescriptionValue(value: string | null | undefined): string {
  return typeof value === 'string' ? value : '';
}

function buildGitHubIssueUrlFromRepository(repositoryUrl: string, issueNumber: number): string | undefined {
  const repository = parseRepositoryReference(repositoryUrl);
  if (!repository || !Number.isInteger(issueNumber) || issueNumber <= 0) {
    return undefined;
  }

  return `${repository.url}/issues/${issueNumber}`;
}

function normalizeStoredGitHubIssueLabels(value: unknown): GitHubIssueLabelRecord[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry) => {
      if (!entry || typeof entry !== 'object') {
        return null;
      }

      const record = entry as Record<string, unknown>;
      const name = typeof record.name === 'string' ? record.name.trim() : '';
      if (!name) {
        return null;
      }

      const color = normalizeHexColor(typeof record.color === 'string' ? record.color : undefined);
      return {
        name,
        ...(color ? { color } : {})
      };
    })
    .filter((entry): entry is GitHubIssueLabelRecord => entry !== null);
}

function normalizeGitHubIssueLinkEntityData(value: unknown): GitHubIssueLinkEntityData | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const repositoryUrl =
    typeof record.repositoryUrl === 'string' && record.repositoryUrl.trim()
      ? getNormalizedMappingRepositoryUrl({
          repositoryUrl: record.repositoryUrl
        })
      : undefined;
  const githubIssueId = typeof record.githubIssueId === 'number' && record.githubIssueId > 0 ? Math.floor(record.githubIssueId) : undefined;
  const githubIssueNumber =
    typeof record.githubIssueNumber === 'number' && record.githubIssueNumber > 0 ? Math.floor(record.githubIssueNumber) : undefined;
  const githubIssueUrl =
    typeof record.githubIssueUrl === 'string' ? normalizeGitHubIssueHtmlUrl(record.githubIssueUrl) : undefined;
  const creatorLogin =
    typeof record.creatorLogin === 'string' ? normalizeGitHubUsername(record.creatorLogin) : undefined;
  const creatorUrl =
    typeof record.creatorUrl === 'string' && record.creatorUrl.trim() ? record.creatorUrl.trim() : undefined;
  const creatorAvatarUrl =
    typeof record.creatorAvatarUrl === 'string' && record.creatorAvatarUrl.trim()
      ? record.creatorAvatarUrl.trim()
      : undefined;
  const githubIssueState = record.githubIssueState === 'closed' ? 'closed' : record.githubIssueState === 'open' ? 'open' : undefined;
  const commentsCount =
    typeof record.commentsCount === 'number' && record.commentsCount >= 0 ? Math.floor(record.commentsCount) : 0;
  const syncedAt = typeof record.syncedAt === 'string' && record.syncedAt.trim() ? record.syncedAt.trim() : undefined;
  const githubIssueStateReason =
    typeof record.githubIssueStateReason === 'string'
      ? normalizeGitHubIssueStateReason(record.githubIssueStateReason)
      : undefined;

  if (!repositoryUrl || githubIssueId === undefined || githubIssueNumber === undefined || !githubIssueUrl || !githubIssueState || !syncedAt) {
    return null;
  }

  const linkedPullRequestNumbers = normalizeLinkedPullRequestNumbers(
    Array.isArray(record.linkedPullRequestNumbers)
      ? record.linkedPullRequestNumbers.filter((entry): entry is number => typeof entry === 'number')
      : []
  );
  const rawLinkedPullRequests = Array.isArray(record.linkedPullRequests) ? record.linkedPullRequests : [];
  const linkedPullRequests = normalizeLinkedPullRequestReferences(
    rawLinkedPullRequests.length > 0 ? rawLinkedPullRequests : linkedPullRequestNumbers,
    repositoryUrl
  );

  return {
    ...(typeof record.companyId === 'string' && record.companyId.trim() ? { companyId: record.companyId.trim() } : {}),
    ...(typeof record.paperclipProjectId === 'string' && record.paperclipProjectId.trim()
      ? { paperclipProjectId: record.paperclipProjectId.trim() }
      : {}),
    repositoryUrl,
    githubIssueId,
    githubIssueNumber,
    githubIssueUrl,
    ...(creatorLogin ? { creatorLogin } : {}),
    ...(creatorUrl ? { creatorUrl } : {}),
    ...(creatorAvatarUrl ? { creatorAvatarUrl } : {}),
    githubIssueState,
    ...(githubIssueStateReason ? { githubIssueStateReason } : {}),
    commentsCount,
    linkedPullRequestNumbers,
    linkedPullRequests,
    labels: normalizeStoredGitHubIssueLabels(record.labels),
    syncedAt
  };
}

function normalizeGitHubPullRequestLinkEntityData(value: unknown): GitHubPullRequestLinkEntityData | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const repositoryUrl =
    typeof record.repositoryUrl === 'string' && record.repositoryUrl.trim()
      ? getNormalizedMappingRepositoryUrl({
          repositoryUrl: record.repositoryUrl
        })
      : undefined;
  const githubPullRequestNumber =
    typeof record.githubPullRequestNumber === 'number' && record.githubPullRequestNumber > 0
      ? Math.floor(record.githubPullRequestNumber)
      : undefined;
  const githubPullRequestUrl =
    typeof record.githubPullRequestUrl === 'string' && record.githubPullRequestUrl.trim()
      ? record.githubPullRequestUrl.trim()
      : undefined;
  const githubPullRequestState =
    record.githubPullRequestState === 'closed'
      ? 'closed'
      : record.githubPullRequestState === 'open'
        ? 'open'
        : undefined;
  const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim() : undefined;
  const followThroughAssigneeAgentId = normalizeOptionalString(record.followThroughAssigneeAgentId);
  const followThroughAssigneeUpdatedAt = normalizeOptionalString(record.followThroughAssigneeUpdatedAt);
  const syncedAt = typeof record.syncedAt === 'string' && record.syncedAt.trim() ? record.syncedAt.trim() : undefined;

  if (!repositoryUrl || githubPullRequestNumber === undefined || !githubPullRequestUrl || !githubPullRequestState || !syncedAt) {
    return null;
  }

  return {
    ...(typeof record.companyId === 'string' && record.companyId.trim() ? { companyId: record.companyId.trim() } : {}),
    ...(typeof record.paperclipProjectId === 'string' && record.paperclipProjectId.trim()
      ? { paperclipProjectId: record.paperclipProjectId.trim() }
      : {}),
    repositoryUrl,
    githubPullRequestNumber,
    githubPullRequestUrl,
    githubPullRequestState,
    ...(title ? { title } : {}),
    ...(followThroughAssigneeAgentId ? { followThroughAssigneeAgentId } : {}),
    ...(followThroughAssigneeUpdatedAt ? { followThroughAssigneeUpdatedAt } : {}),
    syncedAt
  };
}

function normalizeStoredStatusTransitionCommentAnnotation(value: unknown): StoredStatusTransitionCommentAnnotation | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const repositoryUrl =
    typeof record.repositoryUrl === 'string' && record.repositoryUrl.trim()
      ? getNormalizedMappingRepositoryUrl({
          repositoryUrl: record.repositoryUrl
        })
      : undefined;
  const githubIssueNumber =
    typeof record.githubIssueNumber === 'number' && record.githubIssueNumber > 0 ? Math.floor(record.githubIssueNumber) : undefined;
  const githubIssueUrl =
    typeof record.githubIssueUrl === 'string' ? normalizeGitHubIssueHtmlUrl(record.githubIssueUrl) : undefined;
  const previousStatus = normalizePaperclipIssueStatus(record.previousStatus);
  const nextStatus = normalizePaperclipIssueStatus(record.nextStatus);
  const reason = typeof record.reason === 'string' && record.reason.trim() ? record.reason.trim() : undefined;
  const createdAt = typeof record.createdAt === 'string' && record.createdAt.trim() ? record.createdAt.trim() : undefined;
  const paperclipIssueId =
    typeof record.paperclipIssueId === 'string' && record.paperclipIssueId.trim() ? record.paperclipIssueId.trim() : undefined;

  if (!repositoryUrl || githubIssueNumber === undefined || !githubIssueUrl || !previousStatus || !nextStatus || !reason || !createdAt || !paperclipIssueId) {
    return null;
  }

  const linkedPullRequestNumbers = normalizeLinkedPullRequestNumbers(
    Array.isArray(record.linkedPullRequestNumbers)
      ? record.linkedPullRequestNumbers.filter((entry): entry is number => typeof entry === 'number')
      : []
  );
  const rawLinkedPullRequests = Array.isArray(record.linkedPullRequests) ? record.linkedPullRequests : [];
  const linkedPullRequests = normalizeLinkedPullRequestReferences(
    rawLinkedPullRequests.length > 0 ? rawLinkedPullRequests : linkedPullRequestNumbers,
    repositoryUrl
  );

  return {
    ...(typeof record.companyId === 'string' && record.companyId.trim() ? { companyId: record.companyId.trim() } : {}),
    paperclipIssueId,
    repositoryUrl,
    githubIssueNumber,
    githubIssueUrl,
    linkedPullRequestNumbers,
    linkedPullRequests,
    previousStatus,
    nextStatus,
    reason,
    createdAt
  };
}

async function listGitHubIssueLinkRecords(
  ctx: PluginSetupContext,
  query: {
    paperclipIssueId?: string;
  } = {}
): Promise<GitHubIssueLinkRecord[]> {
  const records: GitHubIssueLinkRecord[] = [];
  const requestedIssueId = query.paperclipIssueId?.trim() || undefined;

  for (let offset = 0; ; ) {
    const page = await ctx.entities.list({
      entityType: ISSUE_LINK_ENTITY_TYPE,
      scopeKind: 'issue',
      ...(requestedIssueId ? { scopeId: requestedIssueId } : {}),
      limit: PAPERCLIP_LABEL_PAGE_SIZE,
      offset
    });

    if (page.length === 0) {
      break;
    }

    for (const entry of page) {
      if (entry.scopeKind !== 'issue' || !entry.scopeId) {
        continue;
      }

      if (requestedIssueId && entry.scopeId !== requestedIssueId) {
        continue;
      }

      const data = normalizeGitHubIssueLinkEntityData(entry.data);
      if (!data) {
        continue;
      }

      records.push({
        paperclipIssueId: entry.scopeId,
        ...(typeof entry.externalId === 'string' && entry.externalId.trim() ? { externalId: entry.externalId.trim() } : {}),
        ...(typeof entry.createdAt === 'string' ? { createdAt: entry.createdAt } : {}),
        ...(typeof entry.updatedAt === 'string' ? { updatedAt: entry.updatedAt } : {}),
        ...(typeof entry.title === 'string' && entry.title.trim() ? { title: entry.title.trim() } : {}),
        ...(typeof entry.status === 'string' && entry.status.trim() ? { status: entry.status.trim() } : {}),
        data
      });
    }

    if (page.length < PAPERCLIP_LABEL_PAGE_SIZE || (requestedIssueId && records.length > 0)) {
      break;
    }

    offset += page.length;
  }

  return records;
}

async function listGitHubPullRequestLinkRecords(
  ctx: PluginSetupContext,
  query: {
    paperclipIssueId?: string;
    externalId?: string;
  } = {}
): Promise<GitHubPullRequestLinkRecord[]> {
  const records: GitHubPullRequestLinkRecord[] = [];
  const requestedIssueId = query.paperclipIssueId?.trim() || undefined;
  const requestedExternalId = query.externalId?.trim() || undefined;

  for (let offset = 0; ; ) {
    const page = await ctx.entities.list({
      entityType: PULL_REQUEST_LINK_ENTITY_TYPE,
      scopeKind: 'issue',
      ...(requestedIssueId ? { scopeId: requestedIssueId } : {}),
      ...(requestedExternalId ? { externalId: requestedExternalId } : {}),
      limit: PAPERCLIP_LABEL_PAGE_SIZE,
      offset
    });

    if (page.length === 0) {
      break;
    }

    for (const entry of page) {
      if (entry.scopeKind !== 'issue' || !entry.scopeId) {
        continue;
      }

      if (requestedIssueId && entry.scopeId !== requestedIssueId) {
        continue;
      }

      if (requestedExternalId && entry.externalId !== requestedExternalId) {
        continue;
      }

      const data = normalizeGitHubPullRequestLinkEntityData(entry.data);
      if (!data) {
        continue;
      }

      records.push({
        paperclipIssueId: entry.scopeId,
        ...(typeof entry.externalId === 'string' && entry.externalId.trim() ? { externalId: entry.externalId.trim() } : {}),
        ...(typeof entry.createdAt === 'string' ? { createdAt: entry.createdAt } : {}),
        ...(typeof entry.updatedAt === 'string' ? { updatedAt: entry.updatedAt } : {}),
        ...(typeof entry.title === 'string' && entry.title.trim() ? { title: entry.title.trim() } : {}),
        ...(typeof entry.status === 'string' && entry.status.trim() ? { status: entry.status.trim() } : {}),
        data
      });
    }

    if (
      page.length < PAPERCLIP_LABEL_PAGE_SIZE
      || (requestedIssueId && records.length > 0)
      || (requestedExternalId && page.length < PAPERCLIP_LABEL_PAGE_SIZE)
    ) {
      break;
    }

    offset += page.length;
  }

  return records;
}

function doesGitHubPullRequestLinkRecordMatchMapping(
  record: GitHubPullRequestLinkRecord,
  mapping: RepositoryMapping
): boolean {
  if (record.data.repositoryUrl !== getNormalizedMappingRepositoryUrl(mapping)) {
    return false;
  }

  if (record.data.companyId && record.data.companyId !== mapping.companyId) {
    return false;
  }

  if (record.data.paperclipProjectId && record.data.paperclipProjectId !== mapping.paperclipProjectId) {
    return false;
  }

  return Boolean(mapping.companyId && mapping.paperclipProjectId);
}

function doesGitHubPullRequestLinkRecordMatchTarget(
  record: GitHubPullRequestLinkRecord,
  target?: ResolvedSyncTarget
): boolean {
  if (!target) {
    return true;
  }

  switch (target.kind) {
    case 'company':
      return !record.data.companyId || record.data.companyId === target.companyId;
    case 'project':
      return (!record.data.companyId || record.data.companyId === target.companyId)
        && (!record.data.paperclipProjectId || record.data.paperclipProjectId === target.projectId);
    case 'issue':
      return Boolean(target.issueId && record.paperclipIssueId === target.issueId)
        && (!record.data.companyId || record.data.companyId === target.companyId);
    default:
      return true;
  }
}

async function listGitHubPullRequestIssueLinksForMapping(
  ctx: PluginSetupContext,
  mapping: RepositoryMapping,
  target?: ResolvedSyncTarget
): Promise<GitHubPullRequestLinkRecord[]> {
  const records = await listGitHubPullRequestLinkRecords(ctx, {
    ...(target?.kind === 'issue' && target.issueId ? { paperclipIssueId: target.issueId } : {})
  });
  const recordsByKey = new Map<string, GitHubPullRequestLinkRecord>();

  for (const record of records) {
    if (
      !doesGitHubPullRequestLinkRecordMatchMapping(record, mapping)
      || !doesGitHubPullRequestLinkRecordMatchTarget(record, target)
    ) {
      continue;
    }

    recordsByKey.set(
      `${record.paperclipIssueId}:${buildGitHubPullRequestReferenceKey({
        number: record.data.githubPullRequestNumber,
        repositoryUrl: record.data.repositoryUrl
      })}`,
      record
    );
  }

  return [...recordsByKey.values()];
}

async function listGitHubIssueLinkedPaperclipIssueIdsForMapping(
  ctx: PluginSetupContext,
  mapping: RepositoryMapping,
  importedIssueRecords: ImportedIssueRecord[],
  target?: ResolvedSyncTarget
): Promise<Set<string>> {
  const issueIds = new Set<string>(
    importedIssueRecords.map((record) => record.paperclipIssueId).filter(Boolean)
  );

  if (target?.kind === 'issue' && target.issueId && target.githubIssueNumber) {
    issueIds.add(target.issueId);
  }

  const issueLinks = await listGitHubIssueLinkRecords(ctx, {
    ...(target?.kind === 'issue' && target.issueId ? { paperclipIssueId: target.issueId } : {})
  });
  for (const record of issueLinks) {
    if (
      doesGitHubIssueLinkRecordMatchMapping(record, mapping)
      && doesGitHubIssueLinkRecordMatchTarget(record, target)
    ) {
      issueIds.add(record.paperclipIssueId);
    }
  }

  return issueIds;
}

function doesGitHubIssueLinkRecordMatchMapping(
  record: GitHubIssueLinkRecord,
  mapping: RepositoryMapping
): boolean {
  if (record.data.repositoryUrl !== getNormalizedMappingRepositoryUrl(mapping)) {
    return false;
  }

  if (record.data.companyId && record.data.companyId !== mapping.companyId) {
    return false;
  }

  if (record.data.paperclipProjectId && record.data.paperclipProjectId !== mapping.paperclipProjectId) {
    return false;
  }

  return Boolean(mapping.companyId && mapping.paperclipProjectId);
}

function doesGitHubIssueLinkRecordMatchTarget(
  record: GitHubIssueLinkRecord,
  target?: ResolvedSyncTarget
): boolean {
  if (!target) {
    return true;
  }

  switch (target.kind) {
    case 'company':
      return !record.data.companyId || record.data.companyId === target.companyId;
    case 'project':
      return (!record.data.companyId || record.data.companyId === target.companyId)
        && (!record.data.paperclipProjectId || record.data.paperclipProjectId === target.projectId);
    case 'issue':
      return Boolean(target.issueId && record.paperclipIssueId === target.issueId)
        && (!record.data.companyId || record.data.companyId === target.companyId);
    default:
      return true;
  }
}

function isGitHubIssueLinkCoveredByMappings(
  record: GitHubIssueLinkRecord,
  mappings: RepositoryMapping[]
): boolean {
  return mappings.some((mapping) => doesGitHubIssueLinkRecordMatchMapping(record, mapping));
}

function isGitHubPullRequestLinkCoveredByMappings(
  record: GitHubPullRequestLinkRecord,
  mappings: RepositoryMapping[]
): boolean {
  return mappings.some((mapping) => doesGitHubPullRequestLinkRecordMatchMapping(record, mapping));
}

async function listExternalGitHubLinkSyncWork(
  ctx: PluginSetupContext,
  mappings: RepositoryMapping[],
  target?: ResolvedSyncTarget
): Promise<ExternalGitHubLinkSyncWork> {
  const syncableMappings = getSyncableMappingsForTarget(mappings, target);
  const issueLinksByKey = new Map<string, GitHubIssueLinkRecord>();
  const pullRequestLinksByKey = new Map<string, GitHubPullRequestLinkRecord>();
  const issueLinkedPaperclipIssueIds = new Set<string>();
  const [issueLinks, pullRequestLinks] = await Promise.all([
    listGitHubIssueLinkRecords(ctx, {
      ...(target?.kind === 'issue' && target.issueId ? { paperclipIssueId: target.issueId } : {})
    }),
    listGitHubPullRequestLinkRecords(ctx, {
      ...(target?.kind === 'issue' && target.issueId ? { paperclipIssueId: target.issueId } : {})
    })
  ]);

  for (const record of issueLinks) {
    if (!doesGitHubIssueLinkRecordMatchTarget(record, target)) {
      continue;
    }

    issueLinkedPaperclipIssueIds.add(record.paperclipIssueId);
    if (isGitHubIssueLinkCoveredByMappings(record, syncableMappings)) {
      continue;
    }

    issueLinksByKey.set(
      `${record.paperclipIssueId}:${record.data.githubIssueUrl}`,
      record
    );
  }

  for (const record of pullRequestLinks) {
    if (
      !doesGitHubPullRequestLinkRecordMatchTarget(record, target)
      || issueLinkedPaperclipIssueIds.has(record.paperclipIssueId)
      || isGitHubPullRequestLinkCoveredByMappings(record, syncableMappings)
    ) {
      continue;
    }

    pullRequestLinksByKey.set(
      `${record.paperclipIssueId}:${buildGitHubPullRequestReferenceKey({
        number: record.data.githubPullRequestNumber,
        repositoryUrl: record.data.repositoryUrl
      })}`,
      record
    );
  }

  return {
    issueLinks: [...issueLinksByKey.values()],
    pullRequestLinks: [...pullRequestLinksByKey.values()]
  };
}

function buildExternalLinkAuthMappings(work: ExternalGitHubLinkSyncWork): RepositoryMapping[] {
  const mappingsByKey = new Map<string, RepositoryMapping>();
  const addMapping = (params: {
    companyId?: string;
    projectId?: string;
    repositoryUrl: string;
  }): void => {
    const companyId = normalizeCompanyId(params.companyId);
    if (!companyId) {
      return;
    }

    const repositoryUrl = getNormalizedMappingRepositoryUrl({
      repositoryUrl: params.repositoryUrl
    });
    const key = `${companyId}:${params.projectId ?? ''}:${repositoryUrl}`;
    mappingsByKey.set(key, {
      id: `external-link:${key}`,
      repositoryUrl,
      paperclipProjectName: '',
      ...(params.projectId ? { paperclipProjectId: params.projectId } : {}),
      companyId
    });
  };

  for (const link of work.issueLinks) {
    addMapping({
      companyId: link.data.companyId,
      projectId: link.data.paperclipProjectId,
      repositoryUrl: link.data.repositoryUrl
    });
  }

  for (const link of work.pullRequestLinks) {
    addMapping({
      companyId: link.data.companyId,
      projectId: link.data.paperclipProjectId,
      repositoryUrl: link.data.repositoryUrl
    });
  }

  return [...mappingsByKey.values()];
}

function countExternalLinkRepositories(work: ExternalGitHubLinkSyncWork): number {
  const repositories = new Set<string>();

  for (const link of work.issueLinks) {
    if (link.data.companyId) {
      repositories.add(`${link.data.companyId}:${link.data.repositoryUrl}`);
    }
  }

  for (const link of work.pullRequestLinks) {
    if (link.data.companyId) {
      repositories.add(`${link.data.companyId}:${link.data.repositoryUrl}`);
    }
  }

  return repositories.size;
}

async function findStoredStatusTransitionCommentAnnotation(
  ctx: PluginSetupContext,
  params: {
    issueId: string;
    commentId: string;
  }
): Promise<StoredStatusTransitionCommentAnnotation | null> {
  const issueId = params.issueId.trim();
  const commentId = params.commentId.trim();

  for (let offset = 0; ; ) {
    const page = await ctx.entities.list({
      entityType: COMMENT_ANNOTATION_ENTITY_TYPE,
      scopeKind: 'issue',
      scopeId: issueId,
      externalId: commentId,
      limit: PAPERCLIP_LABEL_PAGE_SIZE,
      offset
    });

    if (page.length === 0) {
      break;
    }

    const match = page.find((entry) => {
      if (entry.scopeKind !== 'issue' || entry.scopeId !== issueId) {
        return false;
      }

      const externalId =
        'externalId' in entry && typeof (entry as { externalId?: unknown }).externalId === 'string'
          ? (entry as { externalId?: string }).externalId
          : undefined;
      return externalId === commentId;
    });
    const annotation = match ? normalizeStoredStatusTransitionCommentAnnotation(match.data) : null;
    if (annotation) {
      return annotation;
    }

    if (page.length < PAPERCLIP_LABEL_PAGE_SIZE) {
      break;
    }

    offset += page.length;
  }

  return null;
}

function buildGitHubIssueLinkRecord(
  target: GitHubIssueLinkTarget,
  issueId: string,
  githubIssue: GitHubIssueRecord,
  linkedPullRequests: GitHubPullRequestReference[]
): GitHubIssueLinkRecord {
  const githubIssueUrl = normalizeGitHubIssueHtmlUrl(githubIssue.htmlUrl) ?? githubIssue.htmlUrl;
  const repositoryUrl = parseRepositoryReference(target.repositoryUrl)?.url ?? target.repositoryUrl.trim();
  const normalizedLinkedPullRequests = normalizeLinkedPullRequestReferences(linkedPullRequests, repositoryUrl);

  return {
    paperclipIssueId: issueId,
    title: `GitHub issue #${githubIssue.number}`,
    status: githubIssue.state,
    data: {
      ...(target.companyId ? { companyId: target.companyId } : {}),
      ...(target.paperclipProjectId ? { paperclipProjectId: target.paperclipProjectId } : {}),
      repositoryUrl,
      githubIssueId: githubIssue.id,
      githubIssueNumber: githubIssue.number,
      githubIssueUrl,
      ...(githubIssue.authorLogin ? { creatorLogin: githubIssue.authorLogin } : {}),
      ...(githubIssue.authorUrl ? { creatorUrl: githubIssue.authorUrl } : {}),
      ...(githubIssue.authorAvatarUrl ? { creatorAvatarUrl: githubIssue.authorAvatarUrl } : {}),
      githubIssueState: githubIssue.state,
      ...(githubIssue.stateReason ? { githubIssueStateReason: githubIssue.stateReason } : {}),
      commentsCount: githubIssue.commentsCount,
      linkedPullRequestNumbers: normalizeLinkedPullRequestNumbers(
        normalizedLinkedPullRequests.map((pullRequest) => pullRequest.number)
      ),
      linkedPullRequests: normalizedLinkedPullRequests,
      labels: githubIssue.labels,
      syncedAt: new Date().toISOString()
    }
  };
}

async function upsertGitHubIssueLinkRecord(
  ctx: PluginSetupContext,
  target: GitHubIssueLinkTarget,
  issueId: string,
  githubIssue: GitHubIssueRecord,
  linkedPullRequests: GitHubPullRequestReference[]
): Promise<void> {
  const record = buildGitHubIssueLinkRecord(target, issueId, githubIssue, linkedPullRequests);

  await withPullRequestLinkMutationLock(issueLinkMutationLockKey(target.companyId, issueId), () =>
    ctx.entities.upsert({
      entityType: ISSUE_LINK_ENTITY_TYPE,
      scopeKind: 'issue',
      scopeId: issueId,
      externalId: record.data.githubIssueUrl,
      ...(record.title ? { title: record.title } : {}),
      ...(record.status ? { status: record.status } : {}),
      data: record.data as unknown as Record<string, unknown>
    })
  );
}

const pullRequestLinkMutationTails = new Map<string, Promise<void>>();

async function withPullRequestLinkMutationLock<T>(key: string, mutation: () => Promise<T>): Promise<T> {
  const previousTail = pullRequestLinkMutationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const currentMutation = new Promise<void>((resolve) => {
    release = resolve;
  });
  const currentTail = previousTail.catch(() => undefined).then(() => currentMutation);
  pullRequestLinkMutationTails.set(key, currentTail);
  await previousTail.catch(() => undefined);
  try {
    return await mutation();
  } finally {
    release();
    if (pullRequestLinkMutationTails.get(key) === currentTail) {
      pullRequestLinkMutationTails.delete(key);
    }
  }
}

async function appendPullRequestToGitHubIssueLinkRecords(
  ctx: PluginSetupContext,
  input: {
    companyId: string;
    issueId: string;
    repositoryUrl: string;
    pullRequestNumber: number;
  }
): Promise<boolean> {
  return withPullRequestLinkMutationLock(issueLinkMutationLockKey(input.companyId, input.issueId), async () => {
  const repositoryUrl = parseRepositoryReference(input.repositoryUrl)?.url ?? input.repositoryUrl.trim();
  const records = await listGitHubIssueLinkRecords(ctx, { paperclipIssueId: input.issueId });
  let changed = false;

  for (const record of records) {
    if (record.data.companyId && record.data.companyId !== input.companyId) {
      continue;
    }
    const alreadyLinked = record.data.linkedPullRequests.some((pullRequest) =>
      pullRequest.number === input.pullRequestNumber
      && (parseRepositoryReference(pullRequest.repositoryUrl)?.url ?? pullRequest.repositoryUrl) === repositoryUrl
    );
    if (alreadyLinked) {
      continue;
    }

    const linkedPullRequests = normalizeLinkedPullRequestReferences(
      [...record.data.linkedPullRequests, { number: input.pullRequestNumber, repositoryUrl }],
      record.data.repositoryUrl
    );
    await ctx.entities.upsert({
      entityType: ISSUE_LINK_ENTITY_TYPE,
      scopeKind: 'issue',
      scopeId: input.issueId,
      externalId: record.data.githubIssueUrl,
      ...(record.title ? { title: record.title } : {}),
      ...(record.status ? { status: record.status } : {}),
      data: {
        ...record.data,
        linkedPullRequestNumbers: normalizeLinkedPullRequestNumbers(
          linkedPullRequests.map((pullRequest) => pullRequest.number)
        ),
        linkedPullRequests
      } as unknown as Record<string, unknown>
    });
    changed = true;
  }

  return changed;
  });
}

function issueLinkMutationLockKey(companyId: string | undefined, issueId: string): string {
  return `issue-link:${companyId ?? ''}:${issueId}`;
}

async function upsertGitHubPullRequestLinkRecord(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    projectId?: string;
    issueId: string;
    repositoryUrl: string;
    pullRequestNumber: number;
    pullRequestUrl: string;
    pullRequestTitle: string;
    pullRequestState: 'open' | 'closed';
    followThroughAssigneeAgentId?: string | null;
  }
): Promise<GitHubPullRequestLinkEntityData> {
  const repositoryUrl = getNormalizedMappingRepositoryUrl({ repositoryUrl: params.repositoryUrl });
  const referenceKey = buildGitHubPullRequestReferenceKey({
    repositoryUrl,
    number: params.pullRequestNumber
  });
  const mutationKey = `${params.companyId}:${params.issueId}:${referenceKey}`;
  return withPullRequestLinkMutationLock(mutationKey, async () => {
    const findMatchingRecord = (records: GitHubPullRequestLinkRecord[]) => records.find((record) =>
      buildGitHubPullRequestReferenceKey({
        repositoryUrl: record.data.repositoryUrl,
        number: record.data.githubPullRequestNumber
      }) === referenceKey
    );
    const exactExternalIdMatch = findMatchingRecord(await listGitHubPullRequestLinkRecords(ctx, {
      paperclipIssueId: params.issueId,
      externalId: params.pullRequestUrl
    }));
    const existing = exactExternalIdMatch ?? findMatchingRecord(await listGitHubPullRequestLinkRecords(ctx, {
      paperclipIssueId: params.issueId
    }));
    const previousOwner = existing?.data.followThroughAssigneeAgentId;
    const nextOwner = params.followThroughAssigneeAgentId === undefined
      ? previousOwner
      : params.followThroughAssigneeAgentId ?? undefined;
    const ownerChanged = params.followThroughAssigneeAgentId !== undefined && previousOwner !== nextOwner;
    const data: GitHubPullRequestLinkEntityData = {
      companyId: params.companyId,
      ...(params.projectId ? { paperclipProjectId: params.projectId } : {}),
      repositoryUrl,
      githubPullRequestNumber: params.pullRequestNumber,
      githubPullRequestUrl: params.pullRequestUrl,
      githubPullRequestState: params.pullRequestState,
      title: params.pullRequestTitle,
      ...(nextOwner ? { followThroughAssigneeAgentId: nextOwner } : {}),
      ...(ownerChanged
        ? { followThroughAssigneeUpdatedAt: new Date().toISOString() }
        : existing?.data.followThroughAssigneeUpdatedAt
          ? { followThroughAssigneeUpdatedAt: existing.data.followThroughAssigneeUpdatedAt }
          : {}),
      syncedAt: new Date().toISOString()
    };
    await ctx.entities.upsert({
      entityType: PULL_REQUEST_LINK_ENTITY_TYPE,
      scopeKind: 'issue',
      scopeId: params.issueId,
      externalId: existing?.externalId ?? params.pullRequestUrl,
      title: `GitHub pull request #${params.pullRequestNumber}`,
      status: params.pullRequestState,
      data: data as unknown as Record<string, unknown>
    });
    return data;
  });
}

async function validateFollowThroughAssigneeAgentId(
  ctx: PluginSetupContext,
  companyId: string,
  value: unknown
): Promise<string | null | undefined> {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const agentId = normalizeOptionalString(value);
  if (!agentId) {
    throw new Error('followThroughAssigneeAgentId must be a Paperclip agent id or null.');
  }
  const agent = await ctx.agents.get(agentId, companyId);
  if (!agent || agent.companyId !== companyId) {
    throw new Error('followThroughAssigneeAgentId must identify an agent in the same Paperclip company.');
  }
  return agentId;
}

function normalizeIssueGitHubLinkKind(value: unknown): 'issue' | 'pull_request' | null {
  if (value === 'issue' || value === 'github_issue') {
    return 'issue';
  }

  if (value === 'pull_request' || value === 'pr' || value === 'github_pull_request') {
    return 'pull_request';
  }

  return null;
}

function getGitHubPullRequestStateForLink(value: {
  state?: string | null;
  merged?: boolean | null;
}): 'open' | 'closed' {
  return getPullRequestApiState(value) === 'open' ? 'open' : 'closed';
}

async function assertPaperclipIssueHasNoManualGitHubLink(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
  }
): Promise<void> {
  const existingIssueLink = await resolvePaperclipIssueGitHubLink(ctx, params.issueId, params.companyId);
  if (existingIssueLink) {
    throw new Error('This Paperclip issue is already linked to a GitHub issue.');
  }

  const existingPullRequestLinks = await listGitHubPullRequestLinkRecords(ctx, {
    paperclipIssueId: params.issueId
  });
  const matchingPullRequestLink = existingPullRequestLinks.find((record) =>
    !record.data.companyId || record.data.companyId === params.companyId
  );
  if (matchingPullRequestLink) {
    throw new Error('This Paperclip issue is already linked to a GitHub pull request.');
  }
}

async function resolveIssueGitHubLinkScope(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    repositoryUrl?: string;
    allowUnmapped?: boolean;
  }
): Promise<{
  issue: Issue;
  projectId?: string;
  mapping?: RepositoryMapping;
  repository: ParsedRepositoryReference;
}> {
  if (!params.allowUnmapped) {
    const mappedScope = await resolveIssueGitHubLinkMapping(ctx, params);
    return {
      issue: mappedScope.issue,
      projectId: mappedScope.projectId,
      mapping: mappedScope.mapping,
      repository: mappedScope.repository
    };
  }

  const issue = await ctx.issues.get(params.issueId, params.companyId);
  if (!issue) {
    throw new Error('Paperclip issue was not found.');
  }

  const projectId = typeof issue.projectId === 'string' && issue.projectId.trim() ? issue.projectId.trim() : undefined;
  const settings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const requestedRepository = params.repositoryUrl ? parseRepositoryReference(params.repositoryUrl) : null;
  if (params.repositoryUrl && !requestedRepository) {
    throw new Error(`Invalid GitHub repository: ${params.repositoryUrl}. Use owner/repo or https://github.com/owner/repo.`);
  }

  const candidateMappings = projectId
    ? await resolveProjectScopedMappings(ctx, settings.mappings, {
        companyId: params.companyId,
        projectId
      })
    : [];
  const matchingMappings = requestedRepository
    ? candidateMappings.filter((mapping) =>
        areRepositoriesEqual(requireRepositoryReference(mapping.repositoryUrl), requestedRepository)
      )
    : candidateMappings;

  if (matchingMappings.length === 1) {
    const mapping = matchingMappings[0];
    return {
      issue,
      projectId,
      mapping,
      repository: requestedRepository ?? requireRepositoryReference(mapping.repositoryUrl)
    };
  }

  if (matchingMappings.length > 1 && !requestedRepository) {
    throw new Error('This Paperclip issue project has multiple GitHub repositories. Enter the full GitHub URL.');
  }

  if (!requestedRepository) {
    throw new Error(
      'Enter a full GitHub URL or repository because this Paperclip issue project is not mapped to that repository.'
    );
  }

  return {
    issue,
    ...(projectId ? { projectId } : {}),
    repository: requestedRepository
  };
}

async function resolveIssueGitHubLinkMapping(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    repositoryUrl?: string;
  }
): Promise<{
  issue: Issue;
  projectId: string;
  mapping: RepositoryMapping;
  repository: ParsedRepositoryReference;
}> {
  const issue = await ctx.issues.get(params.issueId, params.companyId);
  if (!issue) {
    throw new Error('Paperclip issue was not found.');
  }

  const projectId = typeof issue.projectId === 'string' && issue.projectId.trim() ? issue.projectId.trim() : undefined;
  if (!projectId) {
    throw new Error('This Paperclip issue is not in a project that can be mapped to a GitHub repository.');
  }

  const settings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const mappings = await resolveProjectScopedMappings(ctx, settings.mappings, {
    companyId: params.companyId,
    projectId
  });

  if (mappings.length === 0) {
    throw new Error('This Paperclip issue project is not mapped to a GitHub repository.');
  }

  const requestedRepository = params.repositoryUrl ? parseRepositoryReference(params.repositoryUrl) : null;
  if (params.repositoryUrl && !requestedRepository) {
    throw new Error(`Invalid GitHub repository: ${params.repositoryUrl}. Use owner/repo or https://github.com/owner/repo.`);
  }

  const matchingMappings = requestedRepository
    ? mappings.filter((mapping) =>
        areRepositoriesEqual(requireRepositoryReference(mapping.repositoryUrl), requestedRepository)
      )
    : mappings;

  if (matchingMappings.length === 0 && requestedRepository) {
    throw new Error('The current Paperclip issue project is not mapped to the selected GitHub repository.');
  }

  if (matchingMappings.length > 1 && !requestedRepository) {
    throw new Error('This Paperclip issue project has multiple GitHub repositories. Enter the full GitHub URL.');
  }

  const mapping = matchingMappings[0];
  if (!mapping) {
    throw new Error('This Paperclip issue project is not mapped to a GitHub repository.');
  }

  return {
    issue,
    projectId,
    mapping,
    repository: requestedRepository ?? requireRepositoryReference(mapping.repositoryUrl)
  };
}

function resolveGitHubIssueLinkReference(input: {
  kind: 'issue';
  reference?: unknown;
  repositoryUrl?: string;
  issueNumber?: unknown;
}): {
  repositoryUrl?: string;
  issueNumber: number;
  issueUrl?: string;
} {
  const reference = normalizeOptionalString(input.reference);
  if (reference) {
    const parsedIssueUrl = parseGitHubIssueHtmlUrl(reference);
    if (parsedIssueUrl) {
      return {
        repositoryUrl: parsedIssueUrl.repositoryUrl,
        issueNumber: parsedIssueUrl.issueNumber,
        issueUrl: parsedIssueUrl.issueUrl
      };
    }

    if (parseGitHubPullRequestHtmlUrl(reference)) {
      throw new Error('That reference is a GitHub pull request. Choose pull request instead.');
    }

    const referenceNumber = normalizePositiveIntegerReference(reference);
    if (referenceNumber) {
      return {
        repositoryUrl: input.repositoryUrl,
        issueNumber: referenceNumber
      };
    }
  }

  const explicitIssueNumber = normalizePositiveIntegerReference(input.issueNumber);
  if (explicitIssueNumber) {
    return {
      repositoryUrl: input.repositoryUrl,
      issueNumber: explicitIssueNumber
    };
  }

  throw new Error('Enter a GitHub issue number or full GitHub issue URL.');
}

function resolveGitHubPullRequestLinkReference(input: {
  reference?: unknown;
  repositoryUrl?: string;
  pullRequestNumber?: unknown;
  pullRequestUrl?: unknown;
}): {
  repositoryUrl?: string;
  pullRequestNumber: number;
  pullRequestUrl?: string;
} {
  const explicitPullRequestUrl = normalizeGitHubPullRequestHtmlUrl(normalizeOptionalString(input.pullRequestUrl));
  const parsedExplicitPullRequestUrl = explicitPullRequestUrl
    ? parseGitHubPullRequestHtmlUrl(explicitPullRequestUrl)
    : undefined;
  const reference = normalizeOptionalString(input.reference);
  const parsedReferenceUrl = reference ? parseGitHubPullRequestHtmlUrl(reference) : undefined;

  if (reference && parseGitHubIssueHtmlUrl(reference)) {
    throw new Error('That reference is a GitHub issue. Choose issue instead.');
  }

  const parsedUrl = parsedReferenceUrl ?? parsedExplicitPullRequestUrl;
  const explicitPullRequestNumber = normalizePositiveIntegerReference(input.pullRequestNumber);
  const referenceNumber = reference && !parsedReferenceUrl ? normalizePositiveIntegerReference(reference) : undefined;
  const pullRequestNumber = parsedUrl?.pullRequestNumber ?? explicitPullRequestNumber ?? referenceNumber;
  const repositoryUrl = parsedUrl?.repositoryUrl ?? input.repositoryUrl;

  if (!pullRequestNumber) {
    throw new Error('Enter a GitHub pull request number or full GitHub pull request URL.');
  }

  if (parsedUrl && explicitPullRequestNumber && explicitPullRequestNumber !== parsedUrl.pullRequestNumber) {
    throw new Error('pullRequestNumber must match the supplied GitHub pull request URL.');
  }

  if (parsedUrl && input.repositoryUrl) {
    const requestedRepository = parseRepositoryReference(input.repositoryUrl);
    const urlRepository = parseRepositoryReference(parsedUrl.repositoryUrl);
    if (requestedRepository && urlRepository && !areRepositoriesEqual(requestedRepository, urlRepository)) {
      throw new Error('repository must match the supplied GitHub pull request URL.');
    }
  }

  return {
    repositoryUrl,
    pullRequestNumber,
    ...(parsedUrl?.pullRequestUrl ? { pullRequestUrl: parsedUrl.pullRequestUrl } : {})
  };
}

async function linkPaperclipIssueToGitHubIssue(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    reference?: unknown;
    repositoryUrl?: string;
    issueNumber?: unknown;
    requireUnlinked?: boolean;
    allowUnmapped?: boolean;
  }
): Promise<Record<string, unknown>> {
  const companyId = normalizeCompanyId(params.companyId);
  const issueId = normalizeOptionalString(params.issueId);
  if (!companyId || !issueId) {
    throw new Error('companyId and issueId are required.');
  }

  if (params.requireUnlinked) {
    await assertPaperclipIssueHasNoManualGitHubLink(ctx, {
      companyId,
      issueId
    });
  }

  const reference = resolveGitHubIssueLinkReference({
    kind: 'issue',
    reference: params.reference,
    repositoryUrl: params.repositoryUrl,
    issueNumber: params.issueNumber
  });
  const scope = await resolveIssueGitHubLinkScope(ctx, {
    companyId,
    issueId,
    repositoryUrl: reference.repositoryUrl,
    allowUnmapped: params.allowUnmapped
  });
  const octokit = await createGitHubToolOctokit(ctx, companyId);
  const response = await octokit.rest.issues.get({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    issue_number: reference.issueNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const rawIssue = response.data as GitHubApiIssueRecord;
  if (rawIssue.pull_request) {
    throw new Error('That GitHub number is a pull request. Choose pull request instead.');
  }

  const githubIssue = normalizeGitHubIssueRecord(rawIssue);
  const linkedPullRequests = await listLinkedPullRequestsForIssue(octokit, scope.repository, githubIssue.number);
  const linkTarget = {
    companyId,
    ...(scope.mapping?.paperclipProjectId ?? scope.projectId
      ? { paperclipProjectId: scope.mapping?.paperclipProjectId ?? scope.projectId }
      : {}),
    repositoryUrl: scope.repository.url
  };
  await upsertGitHubIssueLinkRecord(ctx, linkTarget, issueId, githubIssue, linkedPullRequests);
  await rememberExternalGitHubLinkCompany(ctx, companyId);

  if (scope.mapping) {
    const importRegistry = normalizeImportRegistry(await ctx.state.get(IMPORT_REGISTRY_SCOPE));
    upsertImportedIssueRecord(
      importRegistry,
      buildImportedIssueRecord(scope.mapping, githubIssue, issueId, new Date().toISOString())
    );
    await ctx.state.set(IMPORT_REGISTRY_SCOPE, importRegistry);
  }

  const projectIdForCacheInvalidation = scope.mapping?.paperclipProjectId ?? scope.projectId;
  if (projectIdForCacheInvalidation) {
    invalidateProjectPullRequestCaches({
      companyId,
      projectId: projectIdForCacheInvalidation,
      repository: scope.repository
    });
  }

  return {
    kind: 'issue',
    paperclipIssueId: issueId,
    repositoryUrl: scope.repository.url,
    githubIssueNumber: githubIssue.number,
    githubIssueUrl: normalizeGitHubIssueHtmlUrl(githubIssue.htmlUrl) ?? githubIssue.htmlUrl,
    linkedPullRequestNumbers: linkedPullRequests.map((pullRequest) => pullRequest.number)
  };
}

async function linkPaperclipIssueToGitHubPullRequest(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    reference?: unknown;
    repositoryUrl?: string;
    pullRequestNumber?: unknown;
    pullRequestUrl?: unknown;
    requireUnlinked?: boolean;
    allowUnmapped?: boolean;
    followThroughAssigneeAgentId?: unknown;
  }
): Promise<Record<string, unknown>> {
  const companyId = normalizeCompanyId(params.companyId);
  const issueId = normalizeOptionalString(params.issueId);
  if (!companyId || !issueId) {
    throw new Error('companyId and issueId are required.');
  }

  if (params.requireUnlinked) {
    await assertPaperclipIssueHasNoManualGitHubLink(ctx, {
      companyId,
      issueId
    });
  }

  const reference = resolveGitHubPullRequestLinkReference({
    reference: params.reference,
    repositoryUrl: params.repositoryUrl,
    pullRequestNumber: params.pullRequestNumber,
    pullRequestUrl: params.pullRequestUrl
  });
  const scope = await resolveIssueGitHubLinkScope(ctx, {
    companyId,
    issueId,
    repositoryUrl: reference.repositoryUrl,
    allowUnmapped: params.allowUnmapped
  });
  const followThroughAssigneeAgentId = await validateFollowThroughAssigneeAgentId(
    ctx,
    companyId,
    params.followThroughAssigneeAgentId
  );
  const octokit = await createGitHubToolOctokit(ctx, companyId);
  const response = await octokit.rest.pulls.get({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    pull_number: reference.pullRequestNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const pullRequestUrl =
    normalizeGitHubPullRequestHtmlUrl(response.data.html_url ?? reference.pullRequestUrl)
    ?? reference.pullRequestUrl
    ?? `${scope.repository.url}/pull/${reference.pullRequestNumber}`;
  const pullRequestState = getGitHubPullRequestStateForLink({
    state: response.data.state,
    merged: response.data.merged
  });

  const storedLink = await upsertGitHubPullRequestLinkRecord(ctx, {
    companyId,
    projectId: scope.mapping?.paperclipProjectId ?? scope.projectId,
    issueId,
    repositoryUrl: scope.repository.url,
    pullRequestNumber: reference.pullRequestNumber,
    pullRequestUrl,
    pullRequestTitle: response.data.title || `Pull request #${reference.pullRequestNumber}`,
    pullRequestState,
    followThroughAssigneeAgentId
  });
  await rememberExternalGitHubLinkCompany(ctx, companyId);

  const projectIdForCacheInvalidation = scope.mapping?.paperclipProjectId ?? scope.projectId;
  if (projectIdForCacheInvalidation) {
    invalidateProjectPullRequestCaches({
      companyId,
      projectId: projectIdForCacheInvalidation,
      repository: scope.repository
    });
  }

  return {
    kind: 'pull_request',
    paperclipIssueId: issueId,
    repositoryUrl: scope.repository.url,
    githubPullRequestNumber: reference.pullRequestNumber,
    githubPullRequestUrl: pullRequestUrl,
    githubPullRequestState: pullRequestState,
    ...(storedLink.followThroughAssigneeAgentId
      ? { followThroughAssigneeAgentId: storedLink.followThroughAssigneeAgentId }
      : {}),
    ...(storedLink.followThroughAssigneeUpdatedAt
      ? { followThroughAssigneeUpdatedAt: storedLink.followThroughAssigneeUpdatedAt }
      : {})
  };
}

function invalidateGitHubLinkCachesForTarget(params: {
  companyId?: string;
  projectId?: string;
  repositoryUrl?: string;
}): void {
  if (!params.companyId || !params.projectId || !params.repositoryUrl) {
    return;
  }

  const repository = parseRepositoryReference(params.repositoryUrl);
  if (!repository) {
    return;
  }

  invalidateProjectPullRequestCaches({
    companyId: params.companyId,
    projectId: params.projectId,
    repository
  });
}

async function tombstoneGitHubIssueLinkRecord(
  ctx: PluginSetupContext,
  record: GitHubIssueLinkRecord,
  unlinkedAt: string
): Promise<void> {
  await ctx.entities.upsert({
    entityType: ISSUE_LINK_ENTITY_TYPE,
    scopeKind: 'issue',
    scopeId: record.paperclipIssueId,
    externalId: record.externalId ?? record.data.githubIssueUrl,
    title: record.title ?? `GitHub issue #${record.data.githubIssueNumber}`,
    status: 'unlinked',
    data: {
      kind: 'issue',
      paperclipIssueId: record.paperclipIssueId,
      repositoryUrl: record.data.repositoryUrl,
      githubIssueNumber: record.data.githubIssueNumber,
      githubIssueUrl: record.data.githubIssueUrl,
      ...(record.data.companyId ? { companyId: record.data.companyId } : {}),
      ...(record.data.paperclipProjectId ? { paperclipProjectId: record.data.paperclipProjectId } : {}),
      unlinkedAt
    }
  });
}

async function tombstoneGitHubPullRequestLinkRecord(
  ctx: PluginSetupContext,
  record: GitHubPullRequestLinkRecord,
  unlinkedAt: string
): Promise<void> {
  await ctx.entities.upsert({
    entityType: PULL_REQUEST_LINK_ENTITY_TYPE,
    scopeKind: 'issue',
    scopeId: record.paperclipIssueId,
    externalId: record.externalId ?? record.data.githubPullRequestUrl,
    title: record.title ?? `GitHub pull request #${record.data.githubPullRequestNumber}`,
    status: 'unlinked',
    data: {
      kind: 'pull_request',
      paperclipIssueId: record.paperclipIssueId,
      repositoryUrl: record.data.repositoryUrl,
      githubPullRequestNumber: record.data.githubPullRequestNumber,
      githubPullRequestUrl: record.data.githubPullRequestUrl,
      ...(record.data.companyId ? { companyId: record.data.companyId } : {}),
      ...(record.data.paperclipProjectId ? { paperclipProjectId: record.data.paperclipProjectId } : {}),
      unlinkedAt
    }
  });
}

async function unlinkPaperclipIssueFromGitHub(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
  }
): Promise<Record<string, unknown>> {
  const companyId = normalizeCompanyId(params.companyId);
  const issueId = normalizeOptionalString(params.issueId);
  if (!companyId || !issueId) {
    throw new Error('companyId and issueId are required.');
  }

  const issue = await ctx.issues.get(issueId, companyId);
  if (!issue) {
    throw new Error('Paperclip issue was not found.');
  }

  const issueLinkRecords = (await listGitHubIssueLinkRecords(ctx, {
    paperclipIssueId: issueId
  })).filter((record) => !record.data.companyId || record.data.companyId === companyId);
  const pullRequestLinkRecords = (await listGitHubPullRequestLinkRecords(ctx, {
    paperclipIssueId: issueId
  })).filter((record) => !record.data.companyId || record.data.companyId === companyId);
  const importRegistry = normalizeImportRegistry(await ctx.state.get(IMPORT_REGISTRY_SCOPE));
  const removedImportRegistryEntries = importRegistry.filter((entry) =>
    entry.paperclipIssueId === issueId && (!entry.companyId || entry.companyId === companyId)
  );
  const nextImportRegistry = importRegistry.filter((entry) =>
    !(entry.paperclipIssueId === issueId && (!entry.companyId || entry.companyId === companyId))
  );
  const unlinkedAt = new Date().toISOString();
  const shouldClearGitHubOrigin =
    issue.originKind === GITHUB_ISSUE_ORIGIN_KIND || issue.originKind === GITHUB_PULL_REQUEST_ORIGIN_KIND;
  const nextDescription = removeGitHubIssueLinkMetadataFromDescription(issue.description);
  const issuePatch: Partial<Pick<Issue, 'description' | 'originKind' | 'originId' | 'originRunId'>> = {};
  if (shouldClearGitHubOrigin) {
    issuePatch.originKind = GITHUB_SYNC_BASE_ORIGIN_KIND;
    issuePatch.originId = null;
    issuePatch.originRunId = null;
  }

  if (nextDescription !== undefined) {
    issuePatch.description = nextDescription;
  }

  if (Object.keys(issuePatch).length > 0) {
    await ctx.issues.update(issueId, issuePatch, companyId);
  }

  for (const record of issueLinkRecords) {
    await tombstoneGitHubIssueLinkRecord(ctx, record, unlinkedAt);
    invalidateGitHubLinkCachesForTarget({
      companyId: record.data.companyId ?? companyId,
      projectId: record.data.paperclipProjectId ?? issue.projectId ?? undefined,
      repositoryUrl: record.data.repositoryUrl
    });
  }

  for (const record of pullRequestLinkRecords) {
    await tombstoneGitHubPullRequestLinkRecord(ctx, record, unlinkedAt);
    invalidateGitHubLinkCachesForTarget({
      companyId: record.data.companyId ?? companyId,
      projectId: record.data.paperclipProjectId ?? issue.projectId ?? undefined,
      repositoryUrl: record.data.repositoryUrl
    });
  }

  for (const entry of removedImportRegistryEntries) {
    invalidateGitHubLinkCachesForTarget({
      companyId: entry.companyId ?? companyId,
      projectId: entry.paperclipProjectId ?? issue.projectId ?? undefined,
      repositoryUrl: entry.repositoryUrl
    });
  }

  if (removedImportRegistryEntries.length > 0) {
    await ctx.state.set(IMPORT_REGISTRY_SCOPE, nextImportRegistry);
  }

  await forgetExternalGitHubLinkCompanyIfEmpty(ctx, companyId);

  return {
    paperclipIssueId: issueId,
    unlinked: issueLinkRecords.length > 0
      || pullRequestLinkRecords.length > 0
      || removedImportRegistryEntries.length > 0
      || shouldClearGitHubOrigin
      || nextDescription !== undefined,
    unlinkedIssueLinksCount: issueLinkRecords.length,
    unlinkedPullRequestLinksCount: pullRequestLinkRecords.length,
    removedImportRegistryEntriesCount: removedImportRegistryEntries.length,
    clearedIssueOrigin: shouldClearGitHubOrigin,
    removedDescriptionMetadata: nextDescription !== undefined
  };
}

async function upsertStatusTransitionCommentAnnotation(
  ctx: PluginSetupContext,
  params: {
    issueId: string;
    commentId: string;
    annotation: StoredStatusTransitionCommentAnnotation;
  }
): Promise<void> {
  const { issueId, commentId, annotation } = params;

  await ctx.entities.upsert({
    entityType: COMMENT_ANNOTATION_ENTITY_TYPE,
    scopeKind: 'issue',
    scopeId: issueId,
    externalId: commentId,
    title: `GitHub Sync status transition for issue #${annotation.githubIssueNumber}`,
    status: annotation.nextStatus,
    data: {
      ...annotation
    }
  });
}

function coerceDate(value: unknown): Date {
  return parseDateValue(value) ?? new Date();
}

function parsePaperclipIssueLabel(value: unknown, expectedCompanyId?: string): PaperclipIssueLabel | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id : '';
  const companyId = typeof record.companyId === 'string' ? record.companyId : expectedCompanyId;
  const name = typeof record.name === 'string' ? record.name.trim() : '';
  const color = normalizeHexColor(typeof record.color === 'string' ? record.color : undefined);

  if (!id || !companyId || !name || !color) {
    return null;
  }

  return {
    id,
    companyId,
    name,
    color,
    createdAt: coerceDate(record.createdAt),
    updatedAt: coerceDate(record.updatedAt)
  };
}

function addPaperclipLabelToDirectory(directory: PaperclipLabelDirectory, label: PaperclipIssueLabel) {
  const key = normalizeLabelName(label.name);
  if (!key) {
    return;
  }

  const existing = directory.get(key) ?? [];
  if (existing.some((candidate) => candidate.id === label.id)) {
    return;
  }

  existing.push(label);
  directory.set(key, existing);
}

function mergePaperclipLabelDirectories(target: PaperclipLabelDirectory, source: PaperclipLabelDirectory) {
  for (const labels of source.values()) {
    for (const label of labels) {
      addPaperclipLabelToDirectory(target, label);
    }
  }
}

function selectPaperclipLabelForGitHubLabel(
  githubLabel: GitHubIssueLabelRecord,
  directory: PaperclipLabelDirectory
): PaperclipIssueLabel | undefined {
  const candidates = directory.get(normalizeLabelName(githubLabel.name)) ?? [];
  const normalizedGithubColor = normalizeHexColor(githubLabel.color);

  if (normalizedGithubColor) {
    const exactColorMatch = candidates.find((candidate) => normalizeHexColor(candidate.color) === normalizedGithubColor);
    if (exactColorMatch) {
      return exactColorMatch;
    }
  }

  return candidates[0];
}

function getPaperclipLabelsEndpoint(baseUrl: string, companyId: string): string {
  return new URL(`/api/companies/${companyId}/labels`, baseUrl).toString();
}

function getPaperclipIssueEndpoint(baseUrl: string, issueId: string): string {
  return new URL(`/api/issues/${issueId}`, baseUrl).toString();
}

function getPaperclipHealthEndpoint(baseUrl: string): string {
  return new URL('/api/health', baseUrl).toString();
}

function getPaperclipAgentWakeupEndpoint(baseUrl: string, agentId: string): string {
  return new URL(`/api/agents/${agentId}/wakeup`, baseUrl).toString();
}

function getPaperclipEffectiveAgentToolProfilesEndpoint(baseUrl: string, companyId: string, agentId: string): string {
  return new URL(
    `/api/companies/${encodeURIComponent(companyId)}/tools/profiles/effective/agents/${encodeURIComponent(agentId)}`,
    baseUrl
  ).toString();
}

function getActivePaperclipApiAuthToken(companyId?: string): string | undefined {
  if (!companyId) {
    return undefined;
  }

  const token = activePaperclipApiAuthTokensByCompanyId?.get(companyId);
  return typeof token === 'string' && token.trim() ? token.trim() : undefined;
}

function applyPaperclipApiAuthentication(
  init: RequestInit | undefined,
  companyId?: string
): RequestInit | undefined {
  const token = getActivePaperclipApiAuthToken(companyId);
  if (!token) {
    return init;
  }

  const headers = new Headers(init?.headers ?? undefined);
  if (!headers.has('authorization')) {
    headers.set('authorization', `Bearer ${token}`);
  }

  return {
    ...init,
    headers
  };
}

async function fetchPaperclipApi(
  url: string,
  init?: RequestInit,
  options?: {
    companyId?: string;
  }
): Promise<Response> {
  // Use direct worker-side fetch here. The host-managed `ctx.http.fetch(...)`
  // proxy rejects loopback/private IPs such as `127.0.0.1`, but the local
  // Paperclip REST API is intentionally served from the host machine.
  const authenticatedInit = applyPaperclipApiAuthentication(init, options?.companyId);
  try {
    return await fetch(url, authenticatedInit);
  } catch (error) {
    throw new Error(formatPaperclipApiFetchErrorMessage(error, url, authenticatedInit), {
      cause: error
    });
  }
}

async function detectPaperclipBoardAccessRequirement(paperclipApiBaseUrl?: string): Promise<boolean> {
  if (!paperclipApiBaseUrl) {
    return false;
  }

  try {
    const response = await fetchPaperclipApi(getPaperclipHealthEndpoint(paperclipApiBaseUrl), {
      method: 'GET',
      headers: {
        accept: 'application/json'
      }
    });
    const payloadResult = await readPaperclipApiJsonResponse<unknown>(response, {
      operationLabel: 'health'
    });
    const health = normalizePaperclipHealthResponse(payloadResult.data);
    return Boolean(health && requiresPaperclipBoardAccess(health));
  } catch {
    return false;
  }
}

async function wakePaperclipIssueAssignee(
  ctx: PluginSetupContext,
  params: {
    assigneeAgentId?: string | null;
    paperclipIssueId: string;
    companyId?: string;
    paperclipApiBaseUrl?: string;
    reason: string;
    mutation: 'import' | 'status_transition';
    actionFingerprint?: string;
    previousStatus?: PaperclipIssueStatus;
    nextStatus?: PaperclipIssueStatus;
  }
): Promise<boolean> {
  if (!params.assigneeAgentId) {
    return false;
  }

  if (ctx.issues && typeof ctx.issues.requestWakeup === 'function' && params.companyId) {
    try {
      const result = await ctx.issues.requestWakeup(params.paperclipIssueId, params.companyId, {
        reason: params.reason,
        contextSource: `github-sync.${params.mutation}`,
        ...(params.actionFingerprint
          ? { idempotencyKey: ['github-sync', params.mutation, params.paperclipIssueId, params.actionFingerprint].join(':') }
          : params.mutation === 'import'
            ? { idempotencyKey: ['github-sync', params.mutation, params.paperclipIssueId].join(':') }
            : {})
      });
      return result?.queued !== false;
    } catch (error) {
      if (!params.paperclipApiBaseUrl) {
        throw new Error(
          `GitHub sync could not wake the assignee for Paperclip issue ${params.paperclipIssueId} through the SDK: ${getErrorMessage(error)}`,
          { cause: error }
        );
      }

      ctx.logger.warn('GitHub sync could not wake the assignee through the SDK. Falling back to the local Paperclip API.', {
        issueId: params.paperclipIssueId,
        agentId: params.assigneeAgentId,
        companyId: params.companyId,
        mutation: params.mutation,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  if (!params.paperclipApiBaseUrl) {
    throw new Error(`GitHub sync has no available wakeup transport for Paperclip issue ${params.paperclipIssueId}.`);
  }

  try {
    const response = await fetchPaperclipApi(
      getPaperclipAgentWakeupEndpoint(params.paperclipApiBaseUrl, params.assigneeAgentId),
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          source: 'assignment',
          triggerDetail: 'system',
          reason: params.reason,
          ...(params.actionFingerprint
            ? { idempotencyKey: ['github-sync', params.mutation, params.paperclipIssueId, params.actionFingerprint].join(':') }
            : params.mutation === 'import'
              ? { idempotencyKey: ['github-sync', params.mutation, params.paperclipIssueId].join(':') }
              : {}),
          payload: {
            issueId: params.paperclipIssueId,
            mutation: params.mutation,
            ...(params.previousStatus ? { previousStatus: params.previousStatus } : {}),
            ...(params.nextStatus ? { nextStatus: params.nextStatus } : {})
          }
        })
      },
      {
        companyId: params.companyId
      }
    );

    if (!response.ok) {
      throw new Error(`Wakeup request failed with status ${response.status}.`);
    }
    return true;
  } catch (error) {
    throw new Error(
      `GitHub sync could not wake the assignee for Paperclip issue ${params.paperclipIssueId}: ${getErrorMessage(error)}`,
      { cause: error }
    );
  }
}

function parsePaperclipIssueDescription(value: unknown): string | null | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const description = (value as { description?: unknown }).description;
  if (typeof description === 'string') {
    return description;
  }

  if (description === null) {
    return null;
  }

  return undefined;
}

function isJsonContentType(value: string | null | undefined): boolean {
  if (!value) {
    return false;
  }

  const normalized = value.trim().toLowerCase();
  return normalized.includes('/json') || normalized.includes('+json');
}

function looksLikeHtmlDocument(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }

  return /^<!doctype html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed) || /<\/body>/i.test(trimmed);
}

function looksLikeLoginHtmlDocument(value: string): boolean {
  if (!looksLikeHtmlDocument(value)) {
    return false;
  }

  const normalized = value.toLowerCase();
  return (
    normalized.includes('sign in')
    || normalized.includes('signin')
    || normalized.includes('log in')
    || normalized.includes('login')
    || normalized.includes('password')
  );
}

function extractPaperclipApiErrorMessageFromText(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    return extractPaperclipApiErrorMessage(JSON.parse(trimmed)) ?? undefined;
  } catch {
    if (looksLikeHtmlDocument(trimmed)) {
      return undefined;
    }

    return trimmed;
  }
}

function buildUnexpectedPaperclipApiPayloadFailure(
  response: Response,
  operationLabel: string,
  bodyText: string
): PaperclipApiOperationFailure {
  const contentType = response.headers.get('content-type')?.trim();
  const looksLikeLogin = looksLikeLoginHtmlDocument(bodyText);
  const looksLikeHtml = looksLikeHtmlDocument(bodyText);

  let errorMessage: string;
  if (looksLikeLogin) {
    errorMessage = `Expected JSON from the Paperclip ${operationLabel} API but received an HTML sign-in page.`;
  } else if (looksLikeHtml) {
    errorMessage = `Expected JSON from the Paperclip ${operationLabel} API but received HTML.`;
  } else if (contentType) {
    errorMessage = `Expected JSON from the Paperclip ${operationLabel} API but received ${contentType}.`;
  } else {
    errorMessage = `Expected JSON from the Paperclip ${operationLabel} API but received an unreadable payload.`;
  }

  return {
    status: response.status,
    errorMessage,
    requiresAuthentication:
      response.status === 401
      || response.status === 403
      || response.redirected
      || looksLikeLogin
  };
}

async function readPaperclipApiJsonResponse<T>(
  response: Response,
  options: {
    operationLabel: string;
    bodyRequired?: boolean;
  }
): Promise<PaperclipApiJsonReadResult<T>> {
  const text = await response.text().catch(() => '');
  const trimmed = text.trim();

  if (!response.ok) {
    return {
      failure: {
        status: response.status,
        errorMessage:
          extractPaperclipApiErrorMessageFromText(trimmed)
          ?? (response.status === 401 || response.status === 403 ? 'Paperclip API authentication failed.' : undefined)
          ?? (response.statusText.trim() || undefined),
        requiresAuthentication:
          response.status === 401
          || response.status === 403
          || response.redirected
          || looksLikeLoginHtmlDocument(trimmed)
      }
    };
  }

  if (!trimmed) {
    if (options.bodyRequired ?? true) {
      return {
        failure: {
          status: response.status,
          errorMessage: `The Paperclip ${options.operationLabel} API responded successfully but did not return the expected JSON payload.`
        }
      };
    }

    return {};
  }

  const contentType = response.headers.get('content-type');
  if (contentType && !isJsonContentType(contentType)) {
    return {
      failure: buildUnexpectedPaperclipApiPayloadFailure(response, options.operationLabel, trimmed)
    };
  }

  try {
    return {
      data: JSON.parse(trimmed) as T
    };
  } catch {
    return {
      failure: buildUnexpectedPaperclipApiPayloadFailure(response, options.operationLabel, trimmed)
    };
  }
}

type IssueDescriptionUpdatePath = 'local_api' | 'sdk';
type IssueDescriptionDiagnosticReason = 'create_response_mismatch' | 'current_description_missing' | 'next_description_empty';

interface IssueDescriptionDiagnosticSummary {
  state: 'undefined' | 'null' | 'blank' | 'text';
  length: number;
  hasGitHubMetadata: boolean;
  hasHorizontalRule: boolean;
  bodyLength: number;
}

function summarizeIssueDescriptionForLogging(value: string | null | undefined): IssueDescriptionDiagnosticSummary {
  if (value === undefined) {
    return {
      state: 'undefined',
      length: 0,
      hasGitHubMetadata: false,
      hasHorizontalRule: false,
      bodyLength: 0
    };
  }

  if (value === null) {
    return {
      state: 'null',
      length: 0,
      hasGitHubMetadata: false,
      hasHorizontalRule: false,
      bodyLength: 0
    };
  }

  const divider = '\n\n---\n\n';
  const trimmed = value.trim();
  const dividerIndex = value.indexOf(divider);
  const body =
    dividerIndex >= 0 ? value.slice(dividerIndex + divider.length).trim() : trimmed;

  return {
    state: trimmed ? 'text' : 'blank',
    length: value.length,
    hasGitHubMetadata: /^\*\s+GitHub issue:/m.test(value),
    hasHorizontalRule: dividerIndex >= 0,
    bodyLength: body.length
  };
}

function buildIssueDescriptionDiagnosticMeta(params: {
  companyId: string;
  issueId?: string;
  paperclipApiBaseUrl?: string;
  githubIssue: GitHubIssueRecord;
  linkedPullRequestNumbers: number[];
  currentDescription?: string | null;
  nextDescription: string;
  reason: IssueDescriptionDiagnosticReason;
  createPath?: IssueDescriptionUpdatePath;
  updatePath?: IssueDescriptionUpdatePath;
  status?: number;
  errorMessage?: string;
}) {
  const {
    companyId,
    issueId,
    paperclipApiBaseUrl,
    githubIssue,
    linkedPullRequestNumbers,
    currentDescription,
    nextDescription,
    reason,
    createPath,
    updatePath,
    status,
    errorMessage
  } = params;

  return {
    companyId,
    ...(issueId ? { issueId } : {}),
    paperclipApiBaseUrl,
    githubIssueNumber: githubIssue.number,
    githubIssueUrl: githubIssue.htmlUrl,
    githubIssueBodyLength: githubIssue.body?.length ?? 0,
    linkedPullRequestCount: linkedPullRequestNumbers.length,
    reason,
    ...(createPath ? { createPath } : {}),
    ...(updatePath ? { updatePath } : {}),
    currentDescription: summarizeIssueDescriptionForLogging(currentDescription),
    nextDescription: summarizeIssueDescriptionForLogging(nextDescription),
    ...(status !== undefined ? { status } : {}),
    ...(errorMessage ? { error: errorMessage } : {})
  };
}

function getIssueDescriptionDiagnosticReason(
  currentDescription: string | null | undefined,
  nextDescription: string,
  explicitReason?: IssueDescriptionDiagnosticReason
): IssueDescriptionDiagnosticReason | undefined {
  if (explicitReason) {
    return explicitReason;
  }

  const currentSummary = summarizeIssueDescriptionForLogging(currentDescription);
  if (currentSummary.state !== 'text') {
    return 'current_description_missing';
  }

  const nextSummary = summarizeIssueDescriptionForLogging(nextDescription);
  if (nextSummary.state !== 'text') {
    return 'next_description_empty';
  }

  return undefined;
}

function extractPaperclipApiErrorMessage(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed || undefined;
  }

  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const record = value as Record<string, unknown>;

  return (
    extractPaperclipApiErrorMessage(record.message) ??
    extractPaperclipApiErrorMessage(record.detail) ??
    extractPaperclipApiErrorMessage(record.error) ??
    extractPaperclipApiErrorMessage(record.errorContext) ??
    extractPaperclipApiErrorMessage(record.cause)
  );
}

async function readPaperclipApiErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const text = (await response.text()).trim();
    if (!text) {
      return undefined;
    }

    try {
      return extractPaperclipApiErrorMessage(JSON.parse(text)) ?? text;
    } catch {
      return text;
    }
  } catch {
    return undefined;
  }
}

function logPaperclipLabelCreateFailure(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    paperclipApiBaseUrl?: string;
    labelName: string;
    color: string;
    failure?: PaperclipApiOperationFailure;
  }
) {
  const { companyId, paperclipApiBaseUrl, labelName, color, failure } = params;

  ctx.logger.warn('Unable to create a Paperclip label through the local API.', {
    companyId,
    paperclipApiBaseUrl,
    labelName,
    color,
    ...(failure?.status !== undefined ? { status: failure.status } : {}),
    ...(failure?.errorMessage ? { error: failure.errorMessage } : {}),
    ...(failure?.requiresAuthentication ? { requiresAuthentication: true } : {})
  });
}

function logPaperclipIssueStatusUpdateFailure(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    paperclipApiBaseUrl?: string;
    nextStatus: PaperclipIssueStatus;
    status?: number;
    errorMessage?: string;
  }
) {
  const { companyId, issueId, paperclipApiBaseUrl, nextStatus, status, errorMessage } = params;

  ctx.logger.warn('Unable to update a Paperclip issue status through the local API. Falling back to direct issue mutation.', {
    companyId,
    issueId,
    paperclipApiBaseUrl,
    nextStatus,
    ...(status !== undefined ? { status } : {}),
    ...(errorMessage ? { error: errorMessage } : {})
  });
}

function logPaperclipIssueDescriptionUpdateFailure(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    paperclipApiBaseUrl?: string;
    githubIssue?: GitHubIssueRecord;
    linkedPullRequestNumbers?: number[];
    currentDescription?: string | null;
    nextDescription?: string;
    reason?: IssueDescriptionDiagnosticReason;
    updatePath?: IssueDescriptionUpdatePath;
    status?: number;
    errorMessage?: string;
  }
) {
  const {
    companyId,
    issueId,
    paperclipApiBaseUrl,
    githubIssue,
    linkedPullRequestNumbers,
    currentDescription,
    nextDescription,
    reason,
    updatePath,
    status,
    errorMessage
  } = params;

  ctx.logger.warn('Unable to update a Paperclip issue description through the local API. Falling back to direct issue mutation.', {
    ...(githubIssue && nextDescription
      ? buildIssueDescriptionDiagnosticMeta({
          companyId,
          issueId,
          paperclipApiBaseUrl,
          githubIssue,
          linkedPullRequestNumbers: linkedPullRequestNumbers ?? [],
          currentDescription,
          nextDescription,
          reason: reason ?? getIssueDescriptionDiagnosticReason(currentDescription, nextDescription) ?? 'current_description_missing',
          ...(updatePath ? { updatePath } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(errorMessage ? { errorMessage } : {})
        })
      : {
          companyId,
          issueId,
          paperclipApiBaseUrl,
          ...(status !== undefined ? { status } : {}),
          ...(errorMessage ? { error: errorMessage } : {})
        })
  });
}

function logIssueDescriptionDiagnostic(
  ctx: PluginSetupContext,
  level: 'info' | 'warn',
  message: string,
  params: {
    companyId: string;
    issueId?: string;
    paperclipApiBaseUrl?: string;
    githubIssue: GitHubIssueRecord;
    linkedPullRequestNumbers: number[];
    currentDescription?: string | null;
    nextDescription: string;
    reason: IssueDescriptionDiagnosticReason;
    createPath?: IssueDescriptionUpdatePath;
    updatePath?: IssueDescriptionUpdatePath;
    status?: number;
    errorMessage?: string;
  }
) {
  const meta = buildIssueDescriptionDiagnosticMeta(params);

  if (level === 'warn') {
    ctx.logger.warn(message, meta);
    return;
  }

  ctx.logger.info(message, meta);
}

function logIssueDescriptionVerificationFailure(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    paperclipApiBaseUrl?: string;
    githubIssue: GitHubIssueRecord;
    linkedPullRequestNumbers: number[];
    currentDescription?: string | null;
    nextDescription: string;
    reason: IssueDescriptionDiagnosticReason;
    updatePath: IssueDescriptionUpdatePath;
  }
) {
  ctx.logger.warn(
    'GitHub sync found that the local Paperclip issue response still did not contain the expected description. Falling back to direct issue mutation.',
    buildIssueDescriptionDiagnosticMeta(params)
  );
}

async function listPaperclipLabelsViaApi(
  ctx: PluginSetupContext,
  companyId: string,
  paperclipApiBaseUrl?: string
): Promise<PaperclipLabelLookupResult> {
  if (!paperclipApiBaseUrl) {
    return {
      directory: null
    };
  }

  try {
    const response = await fetchPaperclipApi(
      getPaperclipLabelsEndpoint(paperclipApiBaseUrl, companyId),
      {
        method: 'GET',
        headers: {
          accept: 'application/json'
        }
      },
      {
        companyId
      }
    );

    const payloadResult = await readPaperclipApiJsonResponse<unknown>(response, {
      operationLabel: 'label list'
    });

    if (payloadResult.failure) {
      if (payloadResult.failure.status !== 404 && payloadResult.failure.status !== 405) {
        ctx.logger.warn('Unable to list Paperclip labels through the local API.', {
          companyId,
          paperclipApiBaseUrl,
          ...(payloadResult.failure.status !== undefined ? { status: payloadResult.failure.status } : {}),
          ...(payloadResult.failure.errorMessage ? { error: payloadResult.failure.errorMessage } : {}),
          ...(payloadResult.failure.requiresAuthentication ? { requiresAuthentication: true } : {})
        });
      }
      return {
        directory: null,
        failure: payloadResult.failure
      };
    }

    const payload = payloadResult.data;
    if (!Array.isArray(payload)) {
      return {
        directory: null,
        failure: {
          status: response.status,
          errorMessage: 'The Paperclip label API returned an unreadable label payload.'
        }
      };
    }

    const directory: PaperclipLabelDirectory = new Map();
    for (const entry of payload) {
      const label = parsePaperclipIssueLabel(entry, companyId);
      if (label) {
        addPaperclipLabelToDirectory(directory, label);
      }
    }

    return {
      directory
    };
  } catch (error) {
    ctx.logger.warn('Unable to list Paperclip labels through the local API.', {
      companyId,
      paperclipApiBaseUrl,
      error: error instanceof Error ? error.message : String(error)
    });
    return {
      directory: null,
      failure: {
        errorMessage: error instanceof Error ? error.message : String(error)
      }
    };
  }
}

async function buildPaperclipLabelDirectory(
  ctx: PluginSetupContext,
  companyId: string,
  paperclipApiBaseUrl?: string
): Promise<PaperclipLabelDirectory> {
  const directory: PaperclipLabelDirectory = new Map();
  const apiDirectory = await listPaperclipLabelsViaApi(ctx, companyId, paperclipApiBaseUrl);
  if (apiDirectory.directory) {
    mergePaperclipLabelDirectories(directory, apiDirectory.directory);
  }

  if (!ctx.issues || typeof ctx.issues.list !== 'function') {
    return directory;
  }

  for (let offset = 0; ; ) {
    const page = await ctx.issues.list({
      companyId,
      limit: PAPERCLIP_LABEL_PAGE_SIZE,
      offset
    });

    if (page.length === 0) {
      break;
    }

    for (const issue of page) {
      for (const label of issue.labels ?? []) {
        addPaperclipLabelToDirectory(directory, label);
      }
    }

    if (page.length < PAPERCLIP_LABEL_PAGE_SIZE) {
      break;
    }

    offset += page.length;
  }

  return directory;
}

async function createPaperclipLabelViaApi(
  ctx: PluginSetupContext,
  companyId: string,
  githubLabel: GitHubIssueLabelRecord,
  paperclipApiBaseUrl?: string
): Promise<PaperclipLabelCreationAttempt> {
  if (!paperclipApiBaseUrl) {
    return {
      label: null
    };
  }

  const color = normalizeHexColor(githubLabel.color) ?? DEFAULT_PAPERCLIP_LABEL_COLOR;

  try {
    const response = await fetchPaperclipApi(
      getPaperclipLabelsEndpoint(paperclipApiBaseUrl, companyId),
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          name: githubLabel.name,
          color
        })
      },
      {
        companyId
      }
    );

    const payloadResult = await readPaperclipApiJsonResponse<unknown>(response, {
      operationLabel: 'label create'
    });

    if (payloadResult.failure) {
      return {
        label: null,
        failure: payloadResult.failure
      };
    }

    const createdLabel = parsePaperclipIssueLabel(payloadResult.data, companyId);
    if (!createdLabel) {
      return {
        label: null,
        failure: {
          status: response.status,
          errorMessage: 'The Paperclip label API returned an unreadable label payload.'
        }
      };
    }

    return {
      label: createdLabel
    };
  } catch (error) {
    return {
      label: null,
      failure: {
        errorMessage: error instanceof Error ? error.message : String(error)
      }
    };
  }
}

async function ensurePaperclipLabelForGitHubLabel(
  ctx: PluginSetupContext,
  companyId: string,
  githubLabel: GitHubIssueLabelRecord,
  directory: PaperclipLabelDirectory,
  paperclipApiBaseUrl?: string
): Promise<ResolvedPaperclipLabelResult> {
  const matchedBeforeCreate = selectPaperclipLabelForGitHubLabel(githubLabel, directory);
  if (matchedBeforeCreate) {
    return {
      label: matchedBeforeCreate
    };
  }

  const refreshedDirectoryBeforeCreate = await listPaperclipLabelsViaApi(ctx, companyId, paperclipApiBaseUrl);
  if (refreshedDirectoryBeforeCreate.directory) {
    mergePaperclipLabelDirectories(directory, refreshedDirectoryBeforeCreate.directory);
  }

  const matchedAfterRefresh = selectPaperclipLabelForGitHubLabel(githubLabel, directory);
  if (matchedAfterRefresh) {
    return {
      label: matchedAfterRefresh
    };
  }

  const creationAttempt = await createPaperclipLabelViaApi(ctx, companyId, githubLabel, paperclipApiBaseUrl);
  if (creationAttempt.label) {
    addPaperclipLabelToDirectory(directory, creationAttempt.label);
    return {
      label: creationAttempt.label
    };
  }

  const refreshedDirectory = await listPaperclipLabelsViaApi(ctx, companyId, paperclipApiBaseUrl);
  if (refreshedDirectory.directory) {
    mergePaperclipLabelDirectories(directory, refreshedDirectory.directory);
  }

  const matchedAfterCreateFailure = selectPaperclipLabelForGitHubLabel(githubLabel, directory);
  if (matchedAfterCreateFailure) {
    return {
      label: matchedAfterCreateFailure
    };
  }

  const failure = creationAttempt.failure ?? refreshedDirectory.failure ?? refreshedDirectoryBeforeCreate.failure;
  if (failure?.status !== undefined || failure?.errorMessage) {
    logPaperclipLabelCreateFailure(ctx, {
      companyId,
      paperclipApiBaseUrl,
      labelName: githubLabel.name,
      color: normalizeHexColor(githubLabel.color) ?? DEFAULT_PAPERCLIP_LABEL_COLOR,
      failure
    });
  }

  return {
    label: null,
    ...(failure ? { failure } : {})
  };
}

async function ensurePaperclipLabelsForIssue(
  ctx: PluginSetupContext,
  companyId: string,
  issue: GitHubIssueRecord,
  directory: PaperclipLabelDirectory,
  paperclipApiBaseUrl?: string
): Promise<PaperclipIssueLabelResolutionResult> {
  const matchedLabels: PaperclipIssueLabel[] = [];
  const unresolvedGitHubLabels: GitHubIssueLabelRecord[] = [];
  const seenIds = new Set<string>();
  let failure: PaperclipApiOperationFailure | undefined;

  for (const githubLabel of issue.labels) {
    const resolution = await ensurePaperclipLabelForGitHubLabel(
      ctx,
      companyId,
      githubLabel,
      directory,
      paperclipApiBaseUrl
    );

    if (!resolution.label) {
      unresolvedGitHubLabels.push(githubLabel);
      failure ??= resolution.failure;
      continue;
    }

    if (seenIds.has(resolution.label.id)) {
      continue;
    }

    seenIds.add(resolution.label.id);
    matchedLabels.push(resolution.label);
  }

  return {
    labels: matchedLabels,
    unresolvedGitHubLabels,
    ...(failure ? { failure } : {})
  };
}

async function applyPaperclipLabelsToIssue(
  ctx: PluginSetupContext,
  companyId: string,
  issueId: string,
  labels: PaperclipIssueLabel[],
  options?: {
    allowEmpty?: boolean;
  }
): Promise<void> {
  if ((!labels.length && !options?.allowEmpty) || !ctx.issues || typeof ctx.issues.update !== 'function') {
    return;
  }

  // `labelIds` is supported by the host issue schema, but the current SDK
  // `ctx.issues.update(...)` type hasn't caught up yet.
  const patch = {
    labelIds: labels.map((label) => label.id),
    labels
  } as unknown as PaperclipIssueUpdatePatchWithLabels;

  await ctx.issues.update(issueId, patch, companyId);
}

function getPaperclipIssueLabelIds(issue: Issue): string[] {
  if (Array.isArray(issue.labelIds) && issue.labelIds.length > 0) {
    return issue.labelIds.filter((labelId): labelId is string => typeof labelId === 'string');
  }

  return (issue.labels ?? [])
    .map((label) => label.id)
    .filter((labelId): labelId is string => typeof labelId === 'string');
}

function doPaperclipIssueLabelsMatch(issue: Issue, nextLabels: PaperclipIssueLabel[]): boolean {
  const currentIds = [...new Set(getPaperclipIssueLabelIds(issue))].sort();
  const nextIds = [...new Set(nextLabels.map((label) => label.id))].sort();

  if (currentIds.length !== nextIds.length) {
    return false;
  }

  return currentIds.every((labelId, index) => labelId === nextIds[index]);
}

async function synchronizePaperclipIssueLabels(
  ctx: PluginSetupContext,
  companyId: string,
  paperclipIssue: Issue,
  githubIssue: GitHubIssueRecord,
  availableLabels: PaperclipLabelDirectory,
  paperclipApiBaseUrl?: string
): Promise<boolean> {
  const labelResolution = await ensurePaperclipLabelsForIssue(
    ctx,
    companyId,
    githubIssue,
    availableLabels,
    paperclipApiBaseUrl
  );

  if (labelResolution.unresolvedGitHubLabels.length > 0) {
    throw new PaperclipLabelSyncError({
      labelNames: labelResolution.unresolvedGitHubLabels.map((label) => label.name),
      paperclipApiBaseUrl,
      failure: labelResolution.failure
    });
  }

  const nextLabels = labelResolution.labels;

  if (doPaperclipIssueLabelsMatch(paperclipIssue, nextLabels)) {
    return false;
  }

  await applyPaperclipLabelsToIssue(ctx, companyId, paperclipIssue.id, nextLabels, {
    allowEmpty: true
  });
  return true;
}

async function synchronizePaperclipIssueDescription(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    currentDescription?: string | null;
    githubIssue: GitHubIssueRecord;
    linkedPullRequestNumbers: number[];
    paperclipApiBaseUrl?: string;
    diagnosticReason?: IssueDescriptionDiagnosticReason;
  }
): Promise<boolean> {
  const {
    companyId,
    issueId,
    currentDescription,
    githubIssue,
    linkedPullRequestNumbers,
    paperclipApiBaseUrl,
    diagnosticReason
  } = params;

  if (!paperclipApiBaseUrl && (!ctx.issues || typeof ctx.issues.update !== 'function')) {
    return false;
  }

  const nextDescription = buildPaperclipIssueDescription(githubIssue, linkedPullRequestNumbers);
  if (normalizeIssueDescriptionValue(currentDescription) === nextDescription) {
    return false;
  }

  const resolvedDiagnosticReason = getIssueDescriptionDiagnosticReason(
    currentDescription,
    nextDescription,
    diagnosticReason
  );

  if (resolvedDiagnosticReason) {
    logIssueDescriptionDiagnostic(ctx, 'info', 'GitHub sync is attempting to repair a Paperclip issue description.', {
      companyId,
      issueId,
      paperclipApiBaseUrl,
      githubIssue,
      linkedPullRequestNumbers,
      currentDescription,
      nextDescription,
      reason: resolvedDiagnosticReason,
      ...(paperclipApiBaseUrl ? { updatePath: 'local_api' as const } : { updatePath: 'sdk' as const })
    });
  }

  if (paperclipApiBaseUrl) {
    try {
      const response = await fetchPaperclipApi(
        getPaperclipIssueEndpoint(paperclipApiBaseUrl, issueId),
        {
          method: 'PATCH',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            description: nextDescription
          })
        },
        {
          companyId
        }
      );

      const payloadResult = await readPaperclipApiJsonResponse<unknown>(response, {
        operationLabel: 'issue update',
        bodyRequired: false
      });

      if (!payloadResult.failure) {
        const updatedDescription = parsePaperclipIssueDescription(payloadResult.data);
        if (updatedDescription === undefined || updatedDescription === nextDescription) {
          if (resolvedDiagnosticReason) {
            logIssueDescriptionDiagnostic(ctx, 'info', 'GitHub sync repaired a Paperclip issue description through the local Paperclip API.', {
              companyId,
              issueId,
              paperclipApiBaseUrl,
              githubIssue,
              linkedPullRequestNumbers,
              currentDescription,
              nextDescription,
              reason: resolvedDiagnosticReason,
              updatePath: 'local_api'
            });
          }
          return true;
        }

        logIssueDescriptionVerificationFailure(ctx, {
          companyId,
          issueId,
          paperclipApiBaseUrl,
          githubIssue,
          linkedPullRequestNumbers,
          currentDescription: updatedDescription,
          nextDescription,
          reason: resolvedDiagnosticReason ?? 'current_description_missing',
          updatePath: 'local_api'
        });
      }

      if ((payloadResult.failure?.status ?? response.status) !== 404 && (payloadResult.failure?.status ?? response.status) !== 405) {
        logPaperclipIssueDescriptionUpdateFailure(ctx, {
          companyId,
          issueId,
          paperclipApiBaseUrl,
          githubIssue,
          linkedPullRequestNumbers,
          currentDescription,
          nextDescription,
          reason: resolvedDiagnosticReason,
          updatePath: 'local_api',
          status: payloadResult.failure?.status ?? response.status,
          errorMessage: payloadResult.failure?.errorMessage
        });
      }
    } catch (error) {
      logPaperclipIssueDescriptionUpdateFailure(ctx, {
        companyId,
        issueId,
        paperclipApiBaseUrl,
        githubIssue,
        linkedPullRequestNumbers,
        currentDescription,
        nextDescription,
        reason: resolvedDiagnosticReason,
        updatePath: 'local_api',
        errorMessage: getErrorMessage(error)
      });
    }
  }

  if (!ctx.issues || typeof ctx.issues.update !== 'function') {
    return false;
  }

  await ctx.issues.update(issueId, { description: nextDescription }, companyId);
  if (resolvedDiagnosticReason) {
    logIssueDescriptionDiagnostic(ctx, 'info', 'GitHub sync repaired a Paperclip issue description through the SDK bridge.', {
      companyId,
      issueId,
      paperclipApiBaseUrl,
      githubIssue,
      linkedPullRequestNumbers,
      currentDescription,
      nextDescription,
      reason: resolvedDiagnosticReason,
      updatePath: 'sdk'
    });
  }
  return true;
}

function doIssueNumberListsMatch(left: number[], right: number[]): boolean {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((value, index) => value === right[index]);
}

function getEffectivePullRequestActionCondition(
  pullRequest: GitHubPullRequestStatusSnapshot
): 'conflict' | 'ci_failed' | 'review_actionable' | 'ready' | 'waiting' {
  if (pullRequest.mergeability === 'conflicting' || pullRequest.mergeStateStatus === 'dirty') return 'conflict';
  if (pullRequest.ciState === 'red') return 'ci_failed';
  if (pullRequest.hasUnresolvedReviewThreads) return 'review_actionable';
  if (pullRequest.ciState === 'green' && pullRequest.mergeability === 'mergeable') return 'ready';
  return 'waiting';
}

function buildRemoteActionFingerprint(
  snapshot: GitHubIssueStatusSnapshot,
  effectiveGate = snapshot.state === 'closed'
    ? undefined
    : selectEffectiveIssueLinkedPullRequestGate(snapshot.linkedPullRequests, [], false)
): string {
  const gate = snapshot.state === 'closed' || !effectiveGate
    ? null
    : {
        repositoryUrl: effectiveGate.repositoryUrl,
        number: effectiveGate.number,
        headSha: effectiveGate.headSha,
        condition: effectiveGate.remoteCondition
      };
  const reasonCode = snapshot.state === 'closed'
    ? `issue_closed_${snapshot.stateReason ?? 'completed'}`
    : gate
      ? `pr_${gate.condition}`
      : 'issue_open';

  return createHash('sha256').update(JSON.stringify({
    version: 4,
    issue: {
      state: snapshot.state,
      stateReason: snapshot.stateReason ?? null
    },
    gate,
    reasonCode
  })).digest('hex');
}

function buildDirectPullRequestActionFingerprint(
  snapshots: GitHubDirectPullRequestSyncSnapshot[],
  effectiveGate: EffectiveDirectPullRequestGate | undefined
): string {
  const terminalOutcome = effectiveGate
    ? null
    : snapshots.some((entry) => entry.lifecycleState === 'merged') ? 'merged' : 'closed';
  const gate = effectiveGate
    ? {
        repositoryUrl: effectiveGate.repositoryUrl,
        number: effectiveGate.number,
        headSha: effectiveGate.headSha,
        condition: effectiveGate.remoteCondition
      }
    : null;
  return createHash('sha256').update(JSON.stringify({
    version: 4,
    terminalOutcome,
    gate
  })).digest('hex');
}

function classifyIssueInteractionReason(value: string): string {
  const reason = value.toLowerCase();
  if (reason.includes('new github comment')) return 'trusted_comment';
  if (reason.includes('green ci') && reason.includes('review thread')) return 'pr_ready';
  if (reason.includes('merge conflict')) return 'pr_merge_conflict';
  if (reason.includes('failing ci')) return 'pr_ci_failed';
  if (reason.includes('unfinished ci')) return 'pr_ci_unfinished';
  if (reason.includes('unknown mergeability')) return 'pr_mergeability_unknown';
  if (reason.includes('closed as completed')) return 'issue_closed_completed';
  if (reason.includes('closed') && reason.includes('not planned')) return 'issue_closed_not_planned';
  if (reason.includes('duplicate')) return 'issue_closed_duplicate';
  if (reason.includes('open with no linked pull request')) return 'issue_ready_for_triage';
  return 'github_sync_status_decision';
}

function isPaperclipIssuePatchApplied(params: {
  currentStatus: PaperclipIssueStatus;
  syncContext: PaperclipIssueSyncContext;
  issuePatch: Record<string, unknown>;
}): boolean {
  const { currentStatus, syncContext, issuePatch } = params;
  if (issuePatch.status !== currentStatus) return false;

  const hasAgentAssignee = Object.prototype.hasOwnProperty.call(issuePatch, 'assigneeAgentId');
  const hasUserAssignee = Object.prototype.hasOwnProperty.call(issuePatch, 'assigneeUserId');
  if (hasAgentAssignee || hasUserAssignee) {
    const expectedAssignee = typeof issuePatch.assigneeAgentId === 'string'
      ? { kind: 'agent', id: issuePatch.assigneeAgentId }
      : typeof issuePatch.assigneeUserId === 'string'
        ? { kind: 'user', id: issuePatch.assigneeUserId }
        : null;
    if (JSON.stringify(syncContext.assignee) !== JSON.stringify(expectedAssignee)) return false;
  }

  if (
    Object.prototype.hasOwnProperty.call(issuePatch, 'executionPolicy')
    && JSON.stringify(syncContext.executionPolicy) !== JSON.stringify(
      normalizePaperclipIssueExecutionPolicy(issuePatch.executionPolicy)
    )
  ) return false;
  if (
    Object.prototype.hasOwnProperty.call(issuePatch, 'executionState')
    && JSON.stringify(syncContext.executionState) !== JSON.stringify(
      normalizePaperclipIssueExecutionState(issuePatch.executionState)
    )
  ) return false;

  return true;
}

/**
 * Finds a previous attempt in the same interaction family that already settled as a no-op.
 *
 * `interactionFamilyBase` hashes every input the status decision depends on - company, issue,
 * action fingerprint, current and next status, current issue state and the patch - so an
 * identical family carrying a `noop` result means an earlier pass reached the same conclusion
 * from the same state.
 *
 * Reusing that attempt's dedupe key *and* its timestamp is what makes the intent and result
 * writes content-identical to the stored rows: interaction events are content-addressed over the
 * whole sanitized event, so a reused dedupe key with a fresh `occurredAt` would still append a
 * new row.
 *
 * Only call this once the caller has established that the pass is genuinely a no-op.
 */
function findSettledNoopAttempt(
  events: IssueInteractionEvent[],
  attemptPrefix: string
): { dedupeBase: string; occurredAt: string } | undefined {
  const resultSuffix = ':result:noop';
  const settled = events
    .filter((candidate) => {
      if (!candidate.dedupeKey.startsWith(attemptPrefix)) return false;
      // Attempt ids never contain ':', so this rejects keys from nested phases that merely end
      // with the same suffix, such as ':mutation:result:noop'.
      return /^[^:]+:result:noop$/.test(candidate.dedupeKey.slice(attemptPrefix.length));
    })
    .sort((left, right) =>
      right.occurredAt.localeCompare(left.occurredAt)
      || right.dedupeKey.localeCompare(left.dedupeKey)
    );
  for (const event of settled) {
    const dedupeBase = event.dedupeKey.slice(0, -resultSuffix.length);
    const intent = events.find((candidate) => candidate.dedupeKey === `${dedupeBase}:intent`);
    // Without the matching intent the pair could not be reproduced exactly and a new row would be
    // appended anyway, so fall through to a fresh attempt instead.
    if (intent) return { dedupeBase, occurredAt: intent.occurredAt };
  }
  return undefined;
}

async function updatePaperclipIssueState(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    currentStatus: PaperclipIssueStatus;
    syncContext: PaperclipIssueSyncContext;
    nextStatus: PaperclipIssueStatus;
    nextAssignee?: PaperclipIssueAssigneePrincipal | null;
    clearAssignee?: boolean;
    clearExecutionPolicy?: boolean;
    transitionComment: string;
    transitionCommentAnnotation?: StoredStatusTransitionCommentAnnotation;
    actionFingerprint?: string;
    paperclipApiBaseUrl?: string;
  }
): Promise<void> {
  const {
    companyId,
    issueId,
    currentStatus,
    syncContext,
    nextStatus,
    nextAssignee,
    clearAssignee,
    clearExecutionPolicy,
    transitionComment,
    transitionCommentAnnotation,
    actionFingerprint,
    paperclipApiBaseUrl
  } = params;
  const trimmedTransitionComment = transitionComment.trim();
  let interactionOccurredAt = new Date().toISOString();
  const statusWillChange = currentStatus !== nextStatus;
  let createdTransitionComment: IssueComment | null = null;
  let transitionCommentComplete = false;
  let issueUpdated = false;
  const syncExecutionStatePatch = buildSyncFallbackExecutionStatePatch({
    currentStatus,
    nextStatus,
    syncContext,
    nextAssignee
  });
  const liveIssue = await ctx.issues.get(issueId, companyId);
  const liveCurrentStatus = liveIssue?.status ?? currentStatus;
  const liveSyncContext = liveIssue ? getPaperclipIssueSyncContext(liveIssue) : syncContext;
  const issuePatch: Record<string, unknown> = {
    status: nextStatus,
    ...(syncExecutionStatePatch !== undefined ? { executionState: syncExecutionStatePatch } : {}),
    ...(clearExecutionPolicy ? { executionPolicy: null, executionState: null } : {})
  };

  if (nextAssignee) {
    if (nextAssignee.kind === 'agent') {
      issuePatch.assigneeAgentId = nextAssignee.id;
      issuePatch.assigneeUserId = null;
    } else {
      issuePatch.assigneeAgentId = null;
      issuePatch.assigneeUserId = nextAssignee.id;
    }
  } else if (clearAssignee) {
    issuePatch.assigneeAgentId = null;
    // Clearing the assignee means "no agent owns this any more", not "nobody owns this".
    // A human assignee on an issue parked in maintainer wait is deliberate routing (the
    // reviewer the work is waiting on), so keep it instead of unassigning the issue on
    // every sync pass. Read the raw field rather than the normalized principal: the
    // principal collapses to the agent whenever both ids are set, which would silently
    // wipe the human. Patch it explicitly so the already-applied check still recognises
    // the settled state and does not re-patch (and re-ledger) an unchanged issue.
    issuePatch.assigneeUserId = readPaperclipIssueAssigneeUserId(liveIssue)
      ?? (syncContext.assignee?.kind === 'user' ? syncContext.assignee.id : null);
  }

  if (statusWillChange && !trimmedTransitionComment) {
    throw new Error('GitHub Sync refused to update a Paperclip issue status without an explanatory transition comment.');
  }
  if (statusWillChange && typeof ctx.issues.createComment !== 'function') {
    throw new Error('This Paperclip runtime does not expose issue comment creation, so GitHub Sync refused to update a Paperclip issue status without an explanatory comment.');
  }

  const issuePatchAlreadyApplied = isPaperclipIssuePatchApplied({
    currentStatus: liveCurrentStatus,
    syncContext: liveSyncContext,
    issuePatch
  });
  const reasonCode = classifyIssueInteractionReason(transitionCommentAnnotation?.reason ?? trimmedTransitionComment);
  const interactionFamilyBase = actionFingerprint
    ? `sync:${createHash('sha256').update(JSON.stringify({
        companyId,
        issueId,
        mutation: 'status_transition',
        actionFingerprint,
        currentStatus,
        nextStatus,
        currentIssueState: syncContext,
        issuePatch
      })).digest('hex')}`
    : undefined;
  const mutationFamilyBase = actionFingerprint
    ? `sync:${createHash('sha256').update(JSON.stringify({
        companyId,
        issueId,
        mutation: 'status_transition',
        actionFingerprint,
        nextStatus
      })).digest('hex')}`
    : `sync:${issueId}:${interactionOccurredAt}:${currentStatus}:${nextStatus}`;
  const hasAssigneePatch = Object.prototype.hasOwnProperty.call(issuePatch, 'assigneeAgentId')
    || Object.prototype.hasOwnProperty.call(issuePatch, 'assigneeUserId');
  const mutationExpectedState = {
    status: issuePatch.status ?? liveCurrentStatus,
    assignee: hasAssigneePatch
      ? normalizePaperclipIssueAssigneePrincipal({
          agentId: issuePatch.assigneeAgentId,
          userId: issuePatch.assigneeUserId
        })
      : liveSyncContext.assignee,
    executionPolicy: Object.prototype.hasOwnProperty.call(issuePatch, 'executionPolicy')
      ? normalizePaperclipIssueExecutionPolicy(issuePatch.executionPolicy)
      : liveSyncContext.executionPolicy,
    executionState: Object.prototype.hasOwnProperty.call(issuePatch, 'executionState')
      ? normalizePaperclipIssueExecutionState(issuePatch.executionState)
      : liveSyncContext.executionState
  };
  const liveMutationState = {
    status: liveCurrentStatus,
    assignee: liveSyncContext.assignee,
    executionPolicy: liveSyncContext.executionPolicy,
    executionState: liveSyncContext.executionState
  };
  const mutationExpectedStateFingerprint = createHash('sha256')
    .update(JSON.stringify(mutationExpectedState))
    .digest('hex')
    .slice(0, 32);
  const liveMutationStateFingerprint = createHash('sha256')
    .update(JSON.stringify(liveMutationState))
    .digest('hex')
    .slice(0, 32);
  let existingInteractionEvents: IssueInteractionEvent[] = [];
  let interactionDedupeBase = mutationFamilyBase;
  let reconciliationAttemptId: string | undefined;
  if (actionFingerprint && interactionFamilyBase) {
    const ledger = await listIssueInteractionEvents(ctx, companyId, issueId, {
      from: '1970-01-01T00:00:00.000Z',
      to: '9999-12-31T23:59:59.999Z'
    });
    if (
      ledger.integrity.malformedRows > 0
      || ledger.integrity.conflictingKeys > 0
      || ledger.integrity.scanTruncated
    ) {
      throw new Error('GitHub Sync refused a status transition because its issue interaction ledger is incomplete or conflicting.');
    }
    existingInteractionEvents = ledger.events;
    const attemptPrefix = `${interactionFamilyBase}:attempt:`;
    const latestOpenAttemptIntent = existingInteractionEvents
      .filter((event) => {
        if (!event.dedupeKey.startsWith(attemptPrefix)) return false;
        const suffix = event.dedupeKey.slice(attemptPrefix.length);
        return /^[^:]+:intent$/.test(suffix);
      })
      .sort((left, right) =>
        right.occurredAt.localeCompare(left.occurredAt)
        || right.dedupeKey.localeCompare(left.dedupeKey)
      )
      .find((intent) => {
        const attemptBase = intent.dedupeKey.slice(0, -':intent'.length);
        return !existingInteractionEvents.some((event) =>
          event.dedupeKey.startsWith(`${attemptBase}:result:`)
          && !event.dedupeKey.endsWith(':result:failed')
        );
      });
    if (latestOpenAttemptIntent) {
      interactionDedupeBase = latestOpenAttemptIntent.dedupeKey.slice(0, -':intent'.length);
      reconciliationAttemptId = interactionDedupeBase.slice(attemptPrefix.length);
      interactionOccurredAt = latestOpenAttemptIntent.occurredAt;
    } else {
      // A sync pass with nothing to do still records the decision it reached. Without this, every
      // pass minted a fresh attempt id and appended a new intent/`noop` pair, so an issue whose
      // state never changed grew the ledger by two rows per sync, forever.
      const settledNoopAttempt = !statusWillChange && issuePatchAlreadyApplied
        ? findSettledNoopAttempt(existingInteractionEvents, attemptPrefix)
        : undefined;
      if (settledNoopAttempt) {
        interactionDedupeBase = settledNoopAttempt.dedupeBase;
        reconciliationAttemptId = interactionDedupeBase.slice(attemptPrefix.length);
        interactionOccurredAt = settledNoopAttempt.occurredAt;
      } else {
        reconciliationAttemptId = randomUUID();
        interactionDedupeBase = `${attemptPrefix}${reconciliationAttemptId}`;
      }
    }
  }
  const mutationPatchBase = `${mutationFamilyBase}${reconciliationAttemptId ? `:attempt:${reconciliationAttemptId}` : ''}:patch:${createHash('sha256')
    .update(JSON.stringify(issuePatch))
    .digest('hex')
    .slice(0, 32)}:applied:${mutationExpectedStateFingerprint}`;
  const mutationDedupeBase = mutationPatchBase;
  await persistIssueInteractionEvent(ctx, {
    schemaVersion: 1,
    companyId,
    paperclipIssueId: issueId,
    occurredAt: interactionOccurredAt,
    category: 'sync',
    action: 'status_decision',
    source: 'sync',
    ...(transitionCommentAnnotation ? {
      remote: {
        repositoryUrl: transitionCommentAnnotation.repositoryUrl,
        kind: 'issue',
        number: transitionCommentAnnotation.githubIssueNumber,
        url: transitionCommentAnnotation.githubIssueUrl
      }
    } : {}),
    transition: { from: currentStatus, to: nextStatus, reasonCode },
    outcome: 'observed',
    dedupeKey: `${interactionDedupeBase}:intent`
  });

  const persistSyncResult = (outcome: 'changed' | 'noop' | 'failed') => persistIssueInteractionEvent(ctx, {
    schemaVersion: 1,
    companyId,
    paperclipIssueId: issueId,
    occurredAt: interactionOccurredAt,
    category: 'sync',
    action: 'status_decision',
    source: 'sync',
    ...(transitionCommentAnnotation ? {
      remote: {
        repositoryUrl: transitionCommentAnnotation.repositoryUrl,
        kind: 'issue' as const,
        number: transitionCommentAnnotation.githubIssueNumber,
        url: transitionCommentAnnotation.githubIssueUrl
      }
    } : {}),
    transition: { from: currentStatus, to: nextStatus, reasonCode },
    outcome,
    dedupeKey: `${interactionDedupeBase}:result:${outcome}`
  });
  const persistMutationPhase = (
    outcome: 'observed' | 'changed' | 'failed',
    dedupeBase = mutationDedupeBase
  ) => persistIssueInteractionEvent(ctx, {
    schemaVersion: 1,
    companyId,
    paperclipIssueId: issueId,
    occurredAt: interactionOccurredAt,
    category: 'sync',
    action: 'update_issue',
    source: 'sync',
    ...(transitionCommentAnnotation ? {
      remote: {
        repositoryUrl: transitionCommentAnnotation.repositoryUrl,
        kind: 'issue' as const,
        number: transitionCommentAnnotation.githubIssueNumber,
        url: transitionCommentAnnotation.githubIssueUrl
      }
    } : {}),
    outcome,
    dedupeKey: `${dedupeBase}:mutation:${outcome === 'observed' ? 'intent' : `result:${outcome}`}`
  });
  const priorMutationIntent = existingInteractionEvents.find((event) => event.dedupeKey === `${mutationDedupeBase}:mutation:intent`);
  const priorMutationChanged = existingInteractionEvents.find((event) => event.dedupeKey === `${mutationDedupeBase}:mutation:result:changed`);
  const priorMutationFailed = existingInteractionEvents.find((event) => event.dedupeKey === `${mutationDedupeBase}:mutation:result:failed`);
  let mutationAttemptStarted = false;
  let mutationReturned = false;
  let mutationComplete = issuePatchAlreadyApplied;
  if (issuePatchAlreadyApplied) {
    const intentSuffix = ':mutation:intent';
    for (const intent of existingInteractionEvents.filter((event) =>
      event.dedupeKey.startsWith(`${mutationFamilyBase}:`)
      && event.dedupeKey.includes(`:applied:${liveMutationStateFingerprint}:`)
      && event.dedupeKey.endsWith(intentSuffix)
    )) {
      const dedupeBase = intent.dedupeKey.slice(0, -intentSuffix.length);
      const hasResult = existingInteractionEvents.some((event) =>
        event.dedupeKey === `${dedupeBase}:mutation:result:changed`
        || event.dedupeKey === `${dedupeBase}:mutation:result:failed`
      );
      if (!hasResult) await persistMutationPhase('changed', dedupeBase);
    }
  }

  try {
  if (statusWillChange) {
    const commentIntentKey = `${interactionDedupeBase}:comment:intent`;
    const commentChangedKey = `${interactionDedupeBase}:comment:result:changed`;
    const commentFailedBeforeReturnKey = `${interactionDedupeBase}:comment:result:failed-before-return`;
    const priorCommentIntent = existingInteractionEvents.find((event) => event.dedupeKey === commentIntentKey);
    const priorCommentChanged = existingInteractionEvents.find((event) => event.dedupeKey === commentChangedKey);
    const priorCommentFailedBeforeReturn = existingInteractionEvents.find(
      (event) => event.dedupeKey === commentFailedBeforeReturnKey
    );
    if (priorCommentChanged) {
      transitionCommentComplete = true;
    } else if (priorCommentIntent && !priorCommentFailedBeforeReturn) {
      throw new Error('GitHub Sync refused to repeat an uncertain transition comment; reconcile the durable interaction intent before retrying.');
    } else {
      const commentEventBase = {
        schemaVersion: 1 as const,
        companyId,
        paperclipIssueId: issueId,
        occurredAt: interactionOccurredAt,
        category: 'comment' as const,
        action: 'add_issue_comment',
        source: 'sync' as const,
        ...(transitionCommentAnnotation ? {
          remote: {
            repositoryUrl: transitionCommentAnnotation.repositoryUrl,
            kind: 'issue' as const,
            number: transitionCommentAnnotation.githubIssueNumber,
            url: transitionCommentAnnotation.githubIssueUrl
          }
        } : {})
      };
      await persistIssueInteractionEvent(ctx, {
        ...commentEventBase,
        outcome: 'observed',
        dedupeKey: commentIntentKey
      });
      let commentReturned = false;
      try {
        createdTransitionComment = await ctx.issues.createComment(issueId, trimmedTransitionComment, companyId);
        commentReturned = true;
        if (transitionCommentAnnotation) {
          await upsertStatusTransitionCommentAnnotation(ctx, {
            issueId,
            commentId: createdTransitionComment.id,
            annotation: {
              ...transitionCommentAnnotation,
              companyId,
              paperclipIssueId: issueId
            }
          });
        }
        await persistIssueInteractionEvent(ctx, {
          ...commentEventBase,
          outcome: 'changed',
          dedupeKey: commentChangedKey
        });
        transitionCommentComplete = true;
      } catch (error) {
        await persistIssueInteractionEvent(ctx, {
          ...commentEventBase,
          outcome: 'failed',
          dedupeKey: commentReturned
            ? `${interactionDedupeBase}:comment:result:failed-after-return`
            : commentFailedBeforeReturnKey
        });
        throw error;
      }
    }
  }

  if (!mutationComplete) {
    if (priorMutationIntent && !priorMutationChanged && !priorMutationFailed) {
      throw new Error('GitHub Sync refused to repeat an uncertain issue mutation; reconcile the durable mutation intent before retrying.');
    }
    await persistMutationPhase('observed');
    mutationAttemptStarted = true;

  if (paperclipApiBaseUrl) {
    try {
      const response = await fetchPaperclipApi(
        getPaperclipIssueEndpoint(paperclipApiBaseUrl, issueId),
        {
          method: 'PATCH',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json'
          },
          body: JSON.stringify(issuePatch)
        },
        {
          companyId
        }
      );

      const payloadResult = await readPaperclipApiJsonResponse<unknown>(response, {
        operationLabel: 'issue update',
        bodyRequired: false
      });

      if (!payloadResult.failure) {
        issueUpdated = true;
        if (
          issuePatch.executionState === null &&
          ctx.issues &&
          typeof ctx.issues.update === 'function'
        ) {
          try {
            await ctx.issues.update(
              issueId,
              { executionState: null } as PaperclipIssueUpdatePatchWithLabels,
              companyId
            );
          } catch (error) {
            issueUpdated = false;
            ctx.logger.warn('GitHub sync could not clear Paperclip issue execution state after the local API update. Falling back to direct issue mutation.', {
              companyId,
              issueId,
              paperclipApiBaseUrl,
              nextStatus,
              error: getErrorMessage(error)
            });
          }
        }
      }

      if (payloadResult.failure && (payloadResult.failure.status ?? response.status) !== 404 && (payloadResult.failure.status ?? response.status) !== 405) {
        logPaperclipIssueStatusUpdateFailure(ctx, {
          companyId,
          issueId,
          paperclipApiBaseUrl,
          nextStatus,
          status: payloadResult.failure.status ?? response.status,
          errorMessage: payloadResult.failure.errorMessage
        });
      }
    } catch (error) {
      logPaperclipIssueStatusUpdateFailure(ctx, {
        companyId,
        issueId,
        paperclipApiBaseUrl,
        nextStatus,
        errorMessage: getErrorMessage(error)
      });
    }
  }

  if (!issueUpdated) {
    const preserveExistingUserAssigneeWithoutLocalApi = nextAssignee?.kind === 'user' && !paperclipApiBaseUrl;
    const sdkIssuePatch: Record<string, unknown> = {
      ...issuePatch,
      ...(syncExecutionStatePatch !== undefined ? { executionState: syncExecutionStatePatch } : {})
    };

    if (preserveExistingUserAssigneeWithoutLocalApi) {
      delete sdkIssuePatch.assigneeAgentId;
      delete sdkIssuePatch.assigneeUserId;
      ctx.logger.warn('GitHub sync could not reassign a Paperclip issue to a user without the local Paperclip API. Preserving the existing assignee.', {
        companyId,
        issueId,
        nextStatus,
        assigneeUserId: nextAssignee.id
      });
    }

    await ctx.issues.update(issueId, sdkIssuePatch as PaperclipIssueUpdatePatchWithLabels, companyId);
  }
  mutationReturned = true;
  await persistMutationPhase('changed');
  mutationComplete = true;
  }
  if (!statusWillChange && trimmedTransitionComment && typeof ctx.issues.createComment === 'function') {
    const createdComment = await ctx.issues.createComment(issueId, trimmedTransitionComment, companyId);
    if (transitionCommentAnnotation) {
      await upsertStatusTransitionCommentAnnotation(ctx, {
        issueId,
        commentId: createdComment.id,
        annotation: {
          ...transitionCommentAnnotation,
          companyId,
          paperclipIssueId: issueId
        }
      });
    }
  }
  if (statusWillChange && !transitionCommentComplete) {
    throw new Error('GitHub Sync refused to complete a status transition without a durable transition comment result.');
  }

  } catch (error) {
    if (mutationAttemptStarted && !mutationReturned) {
      try {
        await persistMutationPhase('failed');
      } catch (mutationLedgerError) {
        throw new AggregateError([error, mutationLedgerError], 'GitHub Sync issue mutation failed and its mutation result could not be persisted.');
      }
    }
    try {
      await persistSyncResult('failed');
    } catch (ledgerError) {
      throw new AggregateError([error, ledgerError], 'GitHub Sync mutation failed and its result event could not be persisted.');
    }
    throw error;
  }

  await persistSyncResult(statusWillChange ? 'changed' : 'noop');
}

function sortIssuesForImport(issues: GitHubIssueRecord[]): GitHubIssueRecord[] {
  return [...issues].sort((left, right) => {
    return left.number - right.number;
  });
}

async function listRepositoryIssues(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  state: 'open' | 'all' = 'open',
  options: {
    onProgress?: (progress: {
      loadedIssueCount: number;
    }) => Promise<void>;
  } = {}
): Promise<GitHubIssueRecord[]> {
  const normalizedIssues: GitHubIssueRecord[] = [];
  for await (const response of octokit.paginate.iterator(octokit.rest.issues.listForRepo, {
    owner: repository.owner,
    repo: repository.repo,
    state,
    per_page: 100,
    headers: {
      accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  })) {
    for (const issue of response.data as GitHubApiIssueRecord[]) {
      if ('pull_request' in issue) {
        continue;
      }

      normalizedIssues.push(normalizeGitHubIssueRecord(issue));
    }

    if (options.onProgress) {
      await options.onProgress({
        loadedIssueCount: normalizedIssues.length
      });
    }
  }

  return normalizedIssues;
}

async function listRepositoryIssuesForSyncTarget(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  state: 'open' | 'all',
  target: ResolvedSyncTarget | undefined,
  options: {
    onProgress?: (progress: {
      loadedIssueCount: number;
    }) => Promise<void>;
  } = {}
): Promise<GitHubIssueRecord[]> {
  if (target?.kind !== 'issue') {
    return listRepositoryIssues(octokit, repository, state, options);
  }

  if (target.githubIssueNumber === undefined) {
    if (options.onProgress) {
      await options.onProgress({
        loadedIssueCount: 0
      });
    }

    return [];
  }

  const response = await octokit.rest.issues.get({
    owner: repository.owner,
    repo: repository.repo,
    issue_number: target.githubIssueNumber,
    headers: {
      accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const issue = response.data as GitHubApiIssueRecord;
  if ('pull_request' in issue) {
    return [];
  }

  const normalizedIssue = normalizeGitHubIssueRecord(issue);
  const issues = state === 'open' && normalizedIssue.state !== 'open' ? [] : [normalizedIssue];
  if (options.onProgress) {
    await options.onProgress({
      loadedIssueCount: issues.length
    });
  }

  return issues;
}

async function listRepositoryIssuesForImport(
  allIssues: GitHubIssueRecord[]
): Promise<GitHubIssueRecord[]> {
  return sortIssuesForImport(allIssues.filter((issue) => issue.state === 'open'));
}

function shouldIgnoreGitHubIssue(
  issue: GitHubIssueRecord,
  advancedSettings: GitHubSyncAdvancedSettings
): boolean {
  if (!issue.authorLogin || advancedSettings.ignoredIssueAuthorUsernames.length === 0) {
    return false;
  }

  const issueAuthorAliases = new Set(buildGitHubUsernameAliases(issue.authorLogin));
  return advancedSettings.ignoredIssueAuthorUsernames.some((ignoredUsername) =>
    buildGitHubUsernameAliases(ignoredUsername).some((alias) => issueAuthorAliases.has(alias))
  );
}

async function assignImportedPaperclipIssueToUser(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    assigneeUserId: string;
    paperclipApiBaseUrl?: string;
  }
): Promise<void> {
  if (!params.paperclipApiBaseUrl) {
    ctx.logger.warn('GitHub sync could not assign a newly imported Paperclip issue to a user without the local Paperclip API. Preserving the imported issue assignment.', {
      companyId: params.companyId,
      issueId: params.issueId,
      assigneeUserId: params.assigneeUserId
    });
    return;
  }

  try {
    const response = await fetchPaperclipApi(
      getPaperclipIssueEndpoint(params.paperclipApiBaseUrl, params.issueId),
      {
        method: 'PATCH',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          assigneeAgentId: null,
          assigneeUserId: params.assigneeUserId
        })
      },
      {
        companyId: params.companyId
      }
    );

    const payloadResult = await readPaperclipApiJsonResponse<unknown>(response, {
      operationLabel: 'issue update',
      bodyRequired: false
    });
    if (!payloadResult.failure) {
      return;
    }

    throw new Error(payloadResult.failure.errorMessage ?? `Issue update failed with status ${payloadResult.failure.status ?? response.status}.`);
  } catch (error) {
    ctx.logger.warn('GitHub sync could not assign a newly imported Paperclip issue to a Paperclip user.', {
      companyId: params.companyId,
      issueId: params.issueId,
      assigneeUserId: params.assigneeUserId,
      paperclipApiBaseUrl: params.paperclipApiBaseUrl,
      error: getErrorMessage(error)
    });
  }
}

async function ensurePaperclipIssueStandardWorkMode(
  ctx: PluginSetupContext,
  issue: Issue,
  companyId: string
): Promise<Issue> {
  if (!('workMode' in issue) || issue.workMode === 'standard') {
    return issue;
  }

  return ctx.issues.update(
    issue.id,
    { workMode: 'standard' } as unknown as Parameters<PluginSetupContext['issues']['update']>[1],
    companyId
  );
}

async function createPaperclipIssue(
  ctx: PluginSetupContext,
  mapping: RepositoryMapping,
  advancedSettings: GitHubSyncAdvancedSettings,
  issue: GitHubIssueRecord,
  availableLabels: PaperclipLabelDirectory,
  paperclipApiBaseUrl: string | undefined,
  syncFailureContext?: SyncFailureContext
): Promise<PaperclipIssueCreateResult> {
  if (!mapping.companyId || !mapping.paperclipProjectId) {
    throw new Error(`Mapping ${mapping.id} is missing resolved Paperclip project identifiers.`);
  }

  const title = issue.title;
  const description = buildPaperclipIssueDescription(issue);
  const createdIssue = await ensurePaperclipIssueStandardWorkMode(
    ctx,
    await ctx.issues.create({
      companyId: mapping.companyId,
      projectId: mapping.paperclipProjectId,
      title,
      ...(description ? { description } : {}),
      status: 'backlog',
      originKind: GITHUB_ISSUE_ORIGIN_KIND,
      originId: normalizeGitHubIssueHtmlUrl(issue.htmlUrl) ?? issue.htmlUrl
    }),
    mapping.companyId
  );
  const ensuredCreatedIssueId = createdIssue.id;
  const normalizedCreatedIssueDescription = createdIssue.description ?? undefined;
  const createPath: IssueDescriptionUpdatePath = 'sdk';

  if (normalizeIssueDescriptionValue(normalizedCreatedIssueDescription) !== description) {
    logIssueDescriptionDiagnostic(
      ctx,
      'warn',
      'GitHub sync detected a missing or mismatched Paperclip issue description immediately after issue creation.',
      {
        companyId: mapping.companyId,
        issueId: ensuredCreatedIssueId,
        paperclipApiBaseUrl,
        githubIssue: issue,
        linkedPullRequestNumbers: [],
        currentDescription: normalizedCreatedIssueDescription,
        nextDescription: description,
        reason: 'create_response_mismatch',
        createPath
      }
    );

    await synchronizePaperclipIssueDescription(
      ctx,
      {
        companyId: mapping.companyId,
        issueId: ensuredCreatedIssueId,
        currentDescription: normalizedCreatedIssueDescription,
        githubIssue: issue,
        linkedPullRequestNumbers: [],
        paperclipApiBaseUrl,
        diagnosticReason: 'create_response_mismatch'
      }
    );
  }

  await upsertGitHubIssueLinkRecord(ctx, mapping, ensuredCreatedIssueId, issue, []);

  if (syncFailureContext) {
    updateSyncFailureContext(syncFailureContext, {
      phase: 'syncing_labels',
      repositoryUrl: mapping.repositoryUrl,
      githubIssueNumber: issue.number
    });
  }

  const labelResolution = await ensurePaperclipLabelsForIssue(
    ctx,
    mapping.companyId,
    issue,
    availableLabels,
    paperclipApiBaseUrl
  );
  await applyPaperclipLabelsToIssue(
    ctx,
    mapping.companyId,
    ensuredCreatedIssueId,
    labelResolution.labels
  );

  return {
    id: ensuredCreatedIssueId,
    unresolvedGitHubLabels: labelResolution.unresolvedGitHubLabels,
    ...(labelResolution.failure ? { labelResolutionFailure: labelResolution.failure } : {})
  };
}

async function ensurePaperclipIssueImported(
  ctx: PluginSetupContext,
  mapping: RepositoryMapping,
  advancedSettings: GitHubSyncAdvancedSettings,
  issue: GitHubIssueRecord,
  availableLabels: PaperclipLabelDirectory,
  paperclipApiBaseUrl: string | undefined,
  importRegistryByIssueId: Map<number, ImportedIssueRecord>,
  existingImportedPaperclipIssuesByUrl: Map<string, ImportedPaperclipIssueReference>,
  nextRegistry: ImportedIssueRecord[],
  ensuredPaperclipIssueIds: Map<number, string>,
  createdIssueIds: Set<number>,
  skippedIssueIds: Set<number>,
  syncFailureContext: SyncFailureContext
): Promise<string> {
  updateSyncFailureContext(syncFailureContext, {
    phase: 'importing_issue',
    repositoryUrl: mapping.repositoryUrl,
    githubIssueNumber: issue.number
  });

  const ensuredPaperclipIssueId = ensuredPaperclipIssueIds.get(issue.id);
  if (ensuredPaperclipIssueId) {
    return ensuredPaperclipIssueId;
  }

  const importedIssue = importRegistryByIssueId.get(issue.id);
  if (importedIssue) {
    refreshImportedIssueRecordForMapping(importedIssue, mapping, issue);
    skippedIssueIds.add(issue.id);
    ensuredPaperclipIssueIds.set(issue.id, importedIssue.paperclipIssueId);
    return importedIssue.paperclipIssueId;
  }

  const existingImportedPaperclipIssue = existingImportedPaperclipIssuesByUrl.get(
    normalizeGitHubIssueHtmlUrl(issue.htmlUrl) ?? issue.htmlUrl
  );
  if (existingImportedPaperclipIssue) {
    await upsertGitHubIssueLinkRecord(
      ctx,
      mapping,
      existingImportedPaperclipIssue.id,
      issue,
      []
    );
    const repairedRecord = upsertImportedIssueRecord(
      nextRegistry,
      buildImportedIssueRecord(
        mapping,
        issue,
        existingImportedPaperclipIssue.id,
        coerceDate(existingImportedPaperclipIssue.createdAt ?? new Date()).toISOString(),
        true
      )
    );

    importRegistryByIssueId.set(issue.id, repairedRecord);
    skippedIssueIds.add(issue.id);
    ensuredPaperclipIssueIds.set(issue.id, existingImportedPaperclipIssue.id);
    return existingImportedPaperclipIssue.id;
  }

  const createdIssue = await createPaperclipIssue(
    ctx,
    mapping,
    advancedSettings,
    issue,
    availableLabels,
    paperclipApiBaseUrl,
    syncFailureContext
  );
  const registryRecord = upsertImportedIssueRecord(
    nextRegistry,
    buildImportedIssueRecord(mapping, issue, createdIssue.id, new Date().toISOString(), true)
  );
  importRegistryByIssueId.set(issue.id, registryRecord);
  ensuredPaperclipIssueIds.set(issue.id, createdIssue.id);
  createdIssueIds.add(issue.id);

  if (createdIssue.unresolvedGitHubLabels.length > 0) {
    throw new PaperclipLabelSyncError({
      labelNames: createdIssue.unresolvedGitHubLabels.map((label) => label.name),
      paperclipApiBaseUrl,
      failure: createdIssue.labelResolutionFailure
    });
  }

  return createdIssue.id;
}

function getGitHubIssueRepositoryReference(issue: GitHubIssueRecord): ParsedGitHubIssueReference | undefined {
  return parseGitHubIssueHtmlUrl(issue.htmlUrl);
}

function findTransferredIssueTargetMapping(
  mappings: RepositoryMapping[],
  params: {
    companyId?: string;
    repositoryUrl: string;
  }
): RepositoryMapping | undefined {
  const companyId = normalizeCompanyId(params.companyId);
  const repository = parseRepositoryReference(params.repositoryUrl);
  if (!companyId || !repository) {
    return undefined;
  }

  return getSyncableMappings(mappings).find((mapping) => {
    if (normalizeCompanyId(mapping.companyId) !== companyId) {
      return false;
    }

    const mappingRepository = parseRepositoryReference(mapping.repositoryUrl);
    return Boolean(mappingRepository && areRepositoriesEqual(mappingRepository, repository));
  });
}

async function patchPaperclipIssueForGitHubIssueTransfer(
  ctx: PluginSetupContext,
  params: {
    companyId: string;
    issueId: string;
    projectId: string;
    githubIssue: GitHubIssueRecord;
    currentDescription?: string | null;
    paperclipApiBaseUrl?: string;
  }
): Promise<{
  descriptionUpdated: boolean;
}> {
  const nextDescription = buildPaperclipIssueDescription(params.githubIssue, []);
  const nextOriginId = normalizeGitHubIssueHtmlUrl(params.githubIssue.htmlUrl) ?? params.githubIssue.htmlUrl;
  const descriptionUpdated = normalizeIssueDescriptionValue(params.currentDescription) !== nextDescription;
  const patch: Record<string, unknown> = {
    projectId: params.projectId,
    originKind: GITHUB_ISSUE_ORIGIN_KIND,
    originId: nextOriginId,
    ...(descriptionUpdated ? { description: nextDescription } : {})
  };
  let issueUpdated = false;

  if (params.paperclipApiBaseUrl) {
    try {
      const response = await fetchPaperclipApi(
        getPaperclipIssueEndpoint(params.paperclipApiBaseUrl, params.issueId),
        {
          method: 'PATCH',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json'
          },
          body: JSON.stringify(patch)
        },
        {
          companyId: params.companyId
        }
      );
      const payloadResult = await readPaperclipApiJsonResponse<unknown>(response, {
        operationLabel: 'issue update',
        bodyRequired: false
      });
      issueUpdated = !payloadResult.failure;
    } catch {
      issueUpdated = false;
    }
  }

  if (!issueUpdated) {
    await ctx.issues.update(
      params.issueId,
      patch as unknown as PaperclipIssueUpdatePatchWithLabels,
      params.companyId
    );
  }

  return {
    descriptionUpdated
  };
}

async function moveImportedIssueToTransferredGitHubMapping(
  ctx: PluginSetupContext,
  params: {
    sourceMapping: RepositoryMapping;
    targetMapping: RepositoryMapping;
    importedIssue: ImportedIssueRecord;
    githubIssue: GitHubIssueRecord;
    nextRegistry: ImportedIssueRecord[];
    paperclipApiBaseUrl?: string;
  }
): Promise<{
  updatedDescriptionsCount: number;
}> {
  const companyId = normalizeCompanyId(params.targetMapping.companyId);
  const projectId = normalizeOptionalString(params.targetMapping.paperclipProjectId);
  if (!companyId || !projectId) {
    return {
      updatedDescriptionsCount: 0
    };
  }

  const paperclipIssue = await ctx.issues.get(params.importedIssue.paperclipIssueId, companyId);
  if (!paperclipIssue) {
    return {
      updatedDescriptionsCount: 0
    };
  }

  const transferPatchResult = await patchPaperclipIssueForGitHubIssueTransfer(ctx, {
    companyId,
    issueId: params.importedIssue.paperclipIssueId,
    projectId,
    githubIssue: params.githubIssue,
    currentDescription: paperclipIssue.description,
    paperclipApiBaseUrl: params.paperclipApiBaseUrl
  });
  const nextGitHubIssueUrl = normalizeGitHubIssueHtmlUrl(params.githubIssue.htmlUrl) ?? params.githubIssue.htmlUrl;
  const existingLinks = await listGitHubIssueLinkRecords(ctx, {
    paperclipIssueId: params.importedIssue.paperclipIssueId
  });
  const unlinkedAt = new Date().toISOString();
  for (const link of existingLinks) {
    if (
      (!link.data.companyId || link.data.companyId === companyId)
      && link.data.githubIssueUrl !== nextGitHubIssueUrl
    ) {
      await tombstoneGitHubIssueLinkRecord(ctx, link, unlinkedAt);
    }
  }

  await upsertGitHubIssueLinkRecord(
    ctx,
    params.targetMapping,
    params.importedIssue.paperclipIssueId,
    params.githubIssue,
    []
  );
  upsertImportedIssueRecord(
    params.nextRegistry,
    buildImportedIssueRecord(
      params.targetMapping,
      params.githubIssue,
      params.importedIssue.paperclipIssueId,
      params.importedIssue.importedAt
    )
  );
  invalidateGitHubLinkCachesForTarget({
    companyId,
    projectId: params.sourceMapping.paperclipProjectId ?? paperclipIssue.projectId ?? undefined,
    repositoryUrl: params.sourceMapping.repositoryUrl
  });
  invalidateGitHubLinkCachesForTarget({
    companyId,
    projectId,
    repositoryUrl: params.targetMapping.repositoryUrl
  });

  return {
    updatedDescriptionsCount: transferPatchResult.descriptionUpdated ? 1 : 0
  };
}

function buildUnmappedTransferredIssueCancellationComment(params: {
  previousStatus: PaperclipIssueStatus;
  nextStatus: PaperclipIssueStatus;
  transferredRepository: ParsedRepositoryReference;
}): string {
  return `GitHub Sync updated the status from \`${formatPaperclipIssueStatus(params.previousStatus)}\` to \`${formatPaperclipIssueStatus(params.nextStatus)}\` because the linked GitHub issue was transferred to \`${formatRepositoryLabel(params.transferredRepository)}\`, which is not mapped to a Paperclip project. The GitHub link was removed so sync will stop updating this Paperclip issue.`;
}

async function cancelUnmappedTransferredGitHubIssue(
  ctx: PluginSetupContext,
  params: {
    mapping: RepositoryMapping;
    importedIssue: ImportedIssueRecord;
    transferredRepository: ParsedRepositoryReference;
    paperclipApiBaseUrl?: string;
  }
): Promise<{
  updatedStatusesCount: number;
}> {
  const companyId = normalizeCompanyId(params.mapping.companyId);
  if (!companyId) {
    return {
      updatedStatusesCount: 0
    };
  }

  const paperclipIssue = await ctx.issues.get(params.importedIssue.paperclipIssueId, companyId);
  if (!paperclipIssue) {
    return {
      updatedStatusesCount: 0
    };
  }

  const paperclipIssueSyncContext = getPaperclipIssueSyncContext(paperclipIssue);
  const nextStatus: PaperclipIssueStatus = 'cancelled';
  await updatePaperclipIssueState(ctx, {
    companyId,
    issueId: params.importedIssue.paperclipIssueId,
    currentStatus: paperclipIssue.status,
    syncContext: paperclipIssueSyncContext,
    nextStatus,
    transitionComment: paperclipIssue.status === nextStatus
      ? ''
      : buildUnmappedTransferredIssueCancellationComment({
          previousStatus: paperclipIssue.status,
          nextStatus,
          transferredRepository: params.transferredRepository
        }),
    actionFingerprint: `transferred-unmapped:${params.transferredRepository.url}`,
    paperclipApiBaseUrl: params.paperclipApiBaseUrl
  });

  await unlinkPaperclipIssueFromGitHub(ctx, {
    companyId,
    issueId: params.importedIssue.paperclipIssueId
  });

  return {
    updatedStatusesCount: paperclipIssue.status === nextStatus ? 0 : 1
  };
}

async function fetchTransferredGitHubIssueForImportedRecord(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  importedIssue: ImportedIssueRecord
): Promise<{
  githubIssue: GitHubIssueRecord;
  transferredRepository: ParsedRepositoryReference;
} | null> {
  if (importedIssue.githubIssueNumber === undefined) {
    return null;
  }

  const response = await octokit.rest.issues.get({
    owner: repository.owner,
    repo: repository.repo,
    issue_number: importedIssue.githubIssueNumber,
    headers: {
      accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const rawIssue = response.data as GitHubApiIssueRecord;
  if (rawIssue.pull_request) {
    return null;
  }

  const githubIssue = normalizeGitHubIssueRecord(rawIssue);
  const transferredIssueReference = getGitHubIssueRepositoryReference(githubIssue);
  const transferredRepository = transferredIssueReference
    ? parseRepositoryReference(transferredIssueReference.repositoryUrl)
    : undefined;
  if (!transferredRepository || areRepositoriesEqual(repository, transferredRepository)) {
    return null;
  }

  return {
    githubIssue,
    transferredRepository
  };
}

async function reconcileTransferredImportedIssues(
  ctx: PluginSetupContext,
  params: {
    octokit: Octokit;
    sourceMapping: RepositoryMapping;
    sourceRepository: ParsedRepositoryReference;
    allMappings: RepositoryMapping[];
    importedIssues: ImportedIssueRecord[];
    allIssuesById: Map<number, GitHubIssueRecord>;
    nextRegistry: ImportedIssueRecord[];
    paperclipApiBaseUrl?: string;
    syncFailureContext: SyncFailureContext;
    failures: SyncProcessingFailure[];
  }
): Promise<{
  updatedStatusesCount: number;
  updatedDescriptionsCount: number;
}> {
  let updatedStatusesCount = 0;
  let updatedDescriptionsCount = 0;

  for (const importedIssue of params.importedIssues) {
    if (params.allIssuesById.has(importedIssue.githubIssueId)) {
      continue;
    }

    try {
      updateSyncFailureContext(params.syncFailureContext, {
        phase: 'evaluating_github_status',
        repositoryUrl: params.sourceRepository.url,
        githubIssueNumber: importedIssue.githubIssueNumber
      });
      const transfer = await fetchTransferredGitHubIssueForImportedRecord(
        params.octokit,
        params.sourceRepository,
        importedIssue
      );
      if (!transfer) {
        continue;
      }

      const targetMapping = findTransferredIssueTargetMapping(params.allMappings, {
        companyId: params.sourceMapping.companyId,
        repositoryUrl: transfer.transferredRepository.url
      });
      if (targetMapping) {
        const moveResult = await moveImportedIssueToTransferredGitHubMapping(ctx, {
          sourceMapping: params.sourceMapping,
          targetMapping,
          importedIssue,
          githubIssue: transfer.githubIssue,
          nextRegistry: params.nextRegistry,
          paperclipApiBaseUrl: params.paperclipApiBaseUrl
        });
        updatedDescriptionsCount += moveResult.updatedDescriptionsCount;
        continue;
      }

      const cancelResult = await cancelUnmappedTransferredGitHubIssue(ctx, {
        mapping: params.sourceMapping,
        importedIssue,
        transferredRepository: transfer.transferredRepository,
        paperclipApiBaseUrl: params.paperclipApiBaseUrl
      });
      for (let index = params.nextRegistry.length - 1; index >= 0; index -= 1) {
        const entry = params.nextRegistry[index];
        if (
          entry?.paperclipIssueId === importedIssue.paperclipIssueId &&
          (!entry.companyId || entry.companyId === params.sourceMapping.companyId)
        ) {
          params.nextRegistry.splice(index, 1);
        }
      }
      updatedStatusesCount += cancelResult.updatedStatusesCount;
    } catch (error) {
      if (isGitHubRateLimitError(error)) {
        throw error;
      }

      recordRecoverableSyncFailure(ctx, params.failures, error, params.syncFailureContext);
      continue;
    }
  }

  return {
    updatedStatusesCount,
    updatedDescriptionsCount
  };
}

async function synchronizePaperclipIssueStatuses(
  ctx: PluginSetupContext,
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  mapping: RepositoryMapping,
  advancedSettings: GitHubSyncAdvancedSettings,
  allIssuesById: Map<number, GitHubIssueRecord>,
  importedIssues: ImportedIssueRecord[],
  createdIssueIds: Set<number>,
  availableLabels: PaperclipLabelDirectory,
  paperclipApiBaseUrl: string | undefined,
  linkedPullRequestsByIssueNumber: Map<number, GitHubLinkedPullRequestRecord[]>,
  issueStatusSnapshotCache: Map<number, GitHubIssueStatusSnapshot | null>,
  pullRequestStatusCache: GitHubPullRequestStatusSnapshotCache,
  repositoryMaintainerCache: Map<string, boolean>,
  syncFailureContext: SyncFailureContext,
  failures: SyncProcessingFailure[],
  persistImportRegistry: () => Promise<void>,
  assertNotCancelled?: () => Promise<void>,
  onGitHubIssueClosed?: (params: {
    companyId: string;
    githubIssueId: number;
    githubIssueNumber: number;
    repositoryUrl: string;
    occurredAt: string;
  }) => Promise<void>,
  onProgress?: (progress: {
    githubIssueId: number;
    completedIssueCount: number;
    totalIssueCount: number;
    currentIssueNumber?: number;
  }) => Promise<void>
): Promise<{
  updatedStatusesCount: number;
  updatedLabelsCount: number;
  updatedDescriptionsCount: number;
}> {
  if (
    !mapping.companyId ||
    !ctx.issues ||
    typeof ctx.issues.get !== 'function' ||
    typeof ctx.issues.update !== 'function'
  ) {
    return {
      updatedStatusesCount: 0,
      updatedLabelsCount: 0,
      updatedDescriptionsCount: 0
    };
  }

  let updatedStatusesCount = 0;
  let updatedLabelsCount = 0;
  let updatedDescriptionsCount = 0;
  let completedIssueCount = 0;
  const totalIssueCount = importedIssues.length;
  const queuedIssueWakeups: Array<{
    assigneeAgentId?: string | null;
    paperclipIssueId: string;
    reason: string;
    mutation: 'import' | 'status_transition';
    actionFingerprint?: string;
    previousStatus?: PaperclipIssueStatus;
    nextStatus?: PaperclipIssueStatus;
    onSuccess?: () => Promise<void>;
  }> = [];
  const pullRequestCommentCountCache = new Map<string, GitHubPullRequestCommentCountRecord>();

  for (const importedIssue of importedIssues) {
      if (assertNotCancelled) {
        await assertNotCancelled();
      }

      const githubIssue = allIssuesById.get(importedIssue.githubIssueId);

      try {
        if (!githubIssue) {
          continue;
        }

        const paperclipIssue = await ctx.issues.get(importedIssue.paperclipIssueId, mapping.companyId);
        let descriptionUpdated = false;
        let currentDescription = paperclipIssue?.description;
        const warmedLinkedPullRequestNumbers = (linkedPullRequestsByIssueNumber.get(githubIssue.number) ?? []).map(
          (pullRequest) => pullRequest.number
        );

        if (paperclipIssue) {
          updateSyncFailureContext(syncFailureContext, {
            phase: 'syncing_labels',
            repositoryUrl: repository.url,
            githubIssueNumber: githubIssue.number
          });
          if (
            await synchronizePaperclipIssueLabels(
              ctx,
              mapping.companyId,
              paperclipIssue,
              githubIssue,
              availableLabels,
              paperclipApiBaseUrl
            )
          ) {
            updatedLabelsCount += 1;
          }
        }

        updateSyncFailureContext(syncFailureContext, {
          phase: 'syncing_description',
          repositoryUrl: repository.url,
          githubIssueNumber: githubIssue.number
        });
        if (
          await synchronizePaperclipIssueDescription(
            ctx,
            {
              companyId: mapping.companyId,
              issueId: importedIssue.paperclipIssueId,
              currentDescription,
              githubIssue,
              linkedPullRequestNumbers: warmedLinkedPullRequestNumbers,
              paperclipApiBaseUrl
            }
          )
        ) {
          descriptionUpdated = true;
          currentDescription = buildPaperclipIssueDescription(githubIssue, warmedLinkedPullRequestNumbers);
        }

        updateSyncFailureContext(syncFailureContext, {
          phase: 'evaluating_github_status',
          repositoryUrl: repository.url,
        githubIssueNumber: githubIssue.number
      });
      const snapshot = await getGitHubIssueStatusSnapshot(
        octokit,
        repository,
        githubIssue.number,
        githubIssue,
        linkedPullRequestsByIssueNumber,
        issueStatusSnapshotCache,
        pullRequestStatusCache
      );

      const snapshotLinkedPullRequestNumbers = snapshot?.linkedPullRequests.map((pullRequest) => pullRequest.number) ?? [];
      const previousGitHubState = importedIssue.lastSeenGitHubState;
      if (!doIssueNumberListsMatch(snapshotLinkedPullRequestNumbers, warmedLinkedPullRequestNumbers)) {
        updateSyncFailureContext(syncFailureContext, {
          phase: 'syncing_description',
          repositoryUrl: repository.url,
          githubIssueNumber: githubIssue.number
        });
        if (
          await synchronizePaperclipIssueDescription(
            ctx,
            {
              companyId: mapping.companyId,
              issueId: importedIssue.paperclipIssueId,
              currentDescription,
              githubIssue,
              linkedPullRequestNumbers: snapshotLinkedPullRequestNumbers,
              paperclipApiBaseUrl
            }
          )
        ) {
          descriptionUpdated = true;
          currentDescription = buildPaperclipIssueDescription(githubIssue, snapshotLinkedPullRequestNumbers);
        }
      }

      if (descriptionUpdated) {
        updatedDescriptionsCount += 1;
      }

        if (!paperclipIssue || !snapshot) {
          continue;
        }

      await upsertGitHubIssueLinkRecord(
        ctx,
        mapping,
        importedIssue.paperclipIssueId,
        {
          ...githubIssue,
          state: snapshot.state,
          stateReason: snapshot.stateReason,
          commentsCount: snapshot.commentCount
        },
        snapshot.linkedPullRequests
      );

      if (
        previousGitHubState === 'open'
        && snapshot.state === 'closed'
        && typeof onGitHubIssueClosed === 'function'
      ) {
        await onGitHubIssueClosed({
          companyId: mapping.companyId,
          githubIssueId: githubIssue.id,
          githubIssueNumber: githubIssue.number,
          repositoryUrl: repository.url,
          occurredAt: new Date().toISOString()
        });
      }

      const previousCommentCount = importedIssue.lastSeenCommentCount;
      const hasNewIssueComments = snapshot.commentCount > (previousCommentCount ?? snapshot.commentCount);
      const hasTrustedNewIssueComment =
        paperclipIssue.status === 'backlog' || !hasNewIssueComments
          ? false
          : await hasTrustedNewGitHubIssueComment({
              octokit,
              repository,
              githubIssue,
              previousCommentCount,
              currentCommentCount: snapshot.commentCount,
              maintainerCache: repositoryMaintainerCache
            });
      let currentLinkedPullRequestCommentCounts = snapshot.linkedPullRequests.length === 0
        ? []
        : importedIssue.linkedPullRequestCommentCounts ?? [];
      if (snapshot.linkedPullRequests.length > 0) {
        try {
          currentLinkedPullRequestCommentCounts = await listGitHubPullRequestCommentCountRecords(
            octokit,
            snapshot.linkedPullRequests,
            pullRequestCommentCountCache
          );
        } catch (error) {
          if (isGitHubRateLimitError(error)) {
            throw error;
          }
        }
      }
      const trustedNewLinkedPullRequestCommentSources =
        paperclipIssue.status === 'backlog' || currentLinkedPullRequestCommentCounts.length === 0
          ? []
          : await listTrustedNewLinkedPullRequestCommentSources({
              octokit,
              originalPosterLogin: githubIssue.authorLogin,
              previousCommentCounts: importedIssue.linkedPullRequestCommentCounts,
              currentCommentCounts: currentLinkedPullRequestCommentCounts,
              maintainerCache: repositoryMaintainerCache
            });
      const hasTrustedNewLinkedPullRequestComment = trustedNewLinkedPullRequestCommentSources.length > 0;
      const hasTrustedNewComment = hasTrustedNewIssueComment || hasTrustedNewLinkedPullRequestComment;
      const issueLinkedPullRequestLinks = snapshot.linkedPullRequests.length === 0
        ? []
        : await listGitHubPullRequestLinkRecords(ctx, {
            paperclipIssueId: importedIssue.paperclipIssueId
          });
      const effectiveGate = selectEffectiveIssueLinkedPullRequestGate(
        snapshot.linkedPullRequests,
        trustedNewLinkedPullRequestCommentSources,
        hasTrustedNewIssueComment,
        issueLinkedPullRequestLinks,
        importedIssue.selectedPullRequestGate
      );
      const followThroughAssigneeAgentId = await resolveValidFollowThroughAssigneeAgentId(
        ctx,
        mapping.companyId,
        effectiveGate?.ownerCandidate
      );
      const transitionFollowThroughAssigneeAgentId = isActionableDirectPullRequestGate(effectiveGate)
        ? followThroughAssigneeAgentId
        : undefined;
      const remoteActionFingerprint = createHash('sha256').update(JSON.stringify({
        issue: buildRemoteActionFingerprint(snapshot, effectiveGate),
        followThroughAssigneeAgentId
      })).digest('hex');
      const actionJournalFingerprint = createHash('sha256').update(JSON.stringify({
        remoteActionFingerprint,
        issueCommentCount: snapshot.commentCount,
        linkedPullRequestCommentCounts: canonicalizeGitHubPullRequestCommentCounts(
          currentLinkedPullRequestCommentCounts
        )
      })).digest('hex');
      const createWakeFingerprint = () => createRemoteActionWakeFingerprint(remoteActionFingerprint);
      if (
        importedIssue.pendingRemoteActionWake
        && isPendingWakeApplied(
          importedIssue.pendingRemoteActionWake,
          paperclipIssue.status,
          getPaperclipIssueSyncContext(paperclipIssue).assignee
        )
      ) {
        const pendingWake = importedIssue.pendingRemoteActionWake;
        const admitted = await wakePaperclipIssueAssignee(ctx, {
          assigneeAgentId: pendingWake.assigneeAgentId,
          paperclipIssueId: importedIssue.paperclipIssueId,
          companyId: mapping.companyId,
          paperclipApiBaseUrl,
          reason: pendingWake.reason,
          mutation: pendingWake.mutation,
          actionFingerprint: pendingWake.fingerprint,
          previousStatus: pendingWake.previousStatus,
          nextStatus: pendingWake.nextStatus
        });
        if (admitted) {
          delete importedIssue.pendingRemoteActionWake;
          delete importedIssue.activationPending;
          await persistImportRegistry();
        }
      }
      const wasImportedThisRun = createdIssueIds.has(importedIssue.githubIssueId);
      const isPendingInitialActivation = wasImportedThisRun || importedIssue.activationPending === true;
      const maintainerAuthoredImportedIssue =
        isPendingInitialActivation &&
        advancedSettings.defaultStatus !== 'todo' &&
        snapshot.state === 'open' &&
        snapshot.linkedPullRequests.length === 0
          ? await isMaintainerAuthoredGitHubIssue({
              octokit,
              repository,
              githubIssue,
              maintainerCache: repositoryMaintainerCache
            })
          : false;
      const paperclipIssueSyncContext = getPaperclipIssueSyncContext(paperclipIssue);
      const executorTransitionAssignee = resolvePaperclipIssueExecutorAssignee(
        paperclipIssueSyncContext,
        advancedSettings,
        transitionFollowThroughAssigneeAgentId
      );
      let nextStatus = resolvePaperclipIssueStatus({
        currentStatus: paperclipIssue.status,
        snapshot,
        effectiveGate,
        hasTrustedNewComment,
        wasImportedThisRun: isPendingInitialActivation,
        defaultImportedStatus: advancedSettings.defaultStatus,
        maintainerAuthoredImportedIssue,
        hasExecutorHandoffTarget: Boolean(executorTransitionAssignee)
      });
      if (
        paperclipIssue.status === 'blocked'
        && nextStatus !== 'blocked'
        && await hasUnresolvedPaperclipIssueBlocker(ctx, paperclipIssue, mapping.companyId)
      ) {
        nextStatus = 'blocked';
      }
      const currentExternalStateHash = buildExternalPullRequestStateHash(snapshot.linkedPullRequests);
      const previousUnblockedExternalStateHash = importedIssue.unblockedExternalStateHash;
      if (shouldPreserveDeliberateBlockedWait({
        currentStatus: paperclipIssue.status,
        nextStatus,
        currentExternalStateHash,
        unblockedExternalStateHash: previousUnblockedExternalStateHash
      })) {
        nextStatus = 'blocked';
      }
      const nextUnblockedExternalStateHash = resolveUnblockedExternalStateHash({
        currentStatus: paperclipIssue.status,
        nextStatus,
        currentExternalStateHash,
        previousHash: previousUnblockedExternalStateHash
      });
      if (nextUnblockedExternalStateHash === undefined) {
        delete importedIssue.unblockedExternalStateHash;
      } else {
        importedIssue.unblockedExternalStateHash = nextUnblockedExternalStateHash;
      }
      // Persist at the mutation point. The registry writes further down are conditional, so
      // relying on them would lose this and the loop would come straight back.
      if (nextUnblockedExternalStateHash !== previousUnblockedExternalStateHash) {
        await persistImportRegistry();
      }

      const shouldPreserveMaintainerWaitRouting = isHealthyMaintainerWaitTransition({
        currentStatus: paperclipIssue.status,
        nextStatus,
        syncContext: paperclipIssueSyncContext
      });
      const shouldClearCompletedExecutionPolicy = nextStatus === 'done' || nextStatus === 'cancelled';
      const shouldPreserveImportedTriageRouting = Boolean(paperclipIssueSyncContext.assignee)
        && shouldPreserveImportedTriageAssignee({
          currentStatus: paperclipIssue.status,
          nextStatus,
          wasImportedThisRun: isPendingInitialActivation,
          maintainerAuthoredImportedIssue
        });
      const configuredDefaultAssignee = getConfiguredAdvancedAssigneePrincipal(advancedSettings, 'default');
      const nextTransitionAssignee = isPendingInitialActivation
        && configuredDefaultAssignee
        ? { principal: configuredDefaultAssignee, role: 'executor' as const }
        : shouldPreserveImportedTriageRouting
          ? null
          : resolveSyncTransitionAssignee({
            currentStatus: paperclipIssue.status,
            nextStatus,
            syncContext: paperclipIssueSyncContext,
            advancedSettings,
            followThroughAssigneeAgentId: transitionFollowThroughAssigneeAgentId
          });
      const shouldClearTransitionAssignee =
        nextStatus === 'in_review'
        && (nextTransitionAssignee === null || shouldPreserveMaintainerWaitRouting);
      const nextAssigneeChanged = nextTransitionAssignee
        ? !doesPaperclipIssueAssigneeMatch(paperclipIssueSyncContext.assignee, nextTransitionAssignee.principal)
        : false;
      const importedActivationAssignee = paperclipIssueSyncContext.assignee?.kind === 'agent'
        ? paperclipIssueSyncContext.assignee
        : nextTransitionAssignee?.principal.kind === 'agent'
          ? nextTransitionAssignee.principal
          : undefined;
      const shouldWakeImportedAssignee =
        isPendingInitialActivation
        && nextStatus === 'todo'
        && Boolean(importedActivationAssignee);
      const shouldWakeTransitionAssignee =
        nextTransitionAssignee?.principal.kind === 'agent'
        && isActionablePaperclipIssueStatus(nextStatus)
        && (nextAssigneeChanged || paperclipIssue.status !== nextStatus);

      const persistObservedRemoteState = async (pendingWake?: PendingRemoteActionWake): Promise<void> => {
        importedIssue.githubIssueNumber = githubIssue.number;
        importedIssue.lastSeenCommentCount = snapshot.commentCount;
        importedIssue.lastSeenGitHubState = snapshot.state;
        importedIssue.linkedPullRequestCommentCounts = currentLinkedPullRequestCommentCounts;
        importedIssue.remoteActionFingerprint = remoteActionFingerprint;
        importedIssue.selectedPullRequestGate = effectiveGate
          ? { repositoryUrl: effectiveGate.repositoryUrl, number: effectiveGate.number }
          : undefined;
        if (pendingWake) importedIssue.pendingRemoteActionWake = pendingWake;
        // The activation status and assignee have been applied at this point. Clear the flag even when a
        // wake is still pending: keeping it made later syncs re-run the first-sync status mapping
        // (`maintainerAuthoredImportedIssue` -> todo + default assignee) and clobber issues a human or
        // an agent had already moved on. The pending wake alone carries the retry.
        delete importedIssue.activationPending;
        await persistImportRegistry();
      };

      if (paperclipIssue.status === nextStatus) {
        const pendingWake: PendingRemoteActionWake | undefined =
          shouldWakeImportedAssignee && importedActivationAssignee
            ? reuseOrCreatePendingWake(importedIssue.pendingRemoteActionWake, {
                assigneeAgentId: importedActivationAssignee.id,
                reason: IMPORTED_ISSUE_WAKE_REASON,
                mutation: 'import',
                nextStatus
              }, createWakeFingerprint)
            : shouldWakeTransitionAssignee && nextTransitionAssignee?.principal.kind === 'agent'
              ? reuseOrCreatePendingWake(importedIssue.pendingRemoteActionWake, {
                  assigneeAgentId: nextTransitionAssignee.principal.id,
                  reason: STATUS_TRANSITION_WAKE_REASON,
                  mutation: 'status_transition',
                  previousStatus: paperclipIssue.status,
                  nextStatus
                }, createWakeFingerprint)
              : undefined;
        if (pendingWake) importedIssue.pendingRemoteActionWake = pendingWake;
        if (pendingWake || isPendingInitialActivation) await persistImportRegistry();
        const shouldClearExecutionPolicy =
          (shouldPreserveMaintainerWaitRouting || shouldClearCompletedExecutionPolicy)
          && Boolean(paperclipIssueSyncContext.executionPolicy);
        // Nothing to patch: the status is unchanged and no assignee or policy change is due. Skip the
        // durable status mutation entirely instead of recording an intent/no-op pair in the interaction
        // ledger for every synced issue on every run (that pair is what grew the ledger by ~2 rows per
        // issue per sync and, before the scope-aware scan fix, tripped the scan cap for every issue).
        const hasStatusMutation = nextAssigneeChanged || shouldClearTransitionAssignee || shouldClearExecutionPolicy;
        if (hasStatusMutation) {
          updateSyncFailureContext(syncFailureContext, {
            phase: 'updating_paperclip_status',
            repositoryUrl: repository.url,
            githubIssueNumber: githubIssue.number
          });
          await updatePaperclipIssueState(ctx, {
            companyId: mapping.companyId,
            issueId: importedIssue.paperclipIssueId,
            currentStatus: paperclipIssue.status,
            syncContext: paperclipIssueSyncContext,
            nextStatus,
            ...(nextAssigneeChanged && nextTransitionAssignee ? { nextAssignee: nextTransitionAssignee.principal } : {}),
            ...(shouldClearTransitionAssignee ? { clearAssignee: true } : {}),
            ...(shouldClearExecutionPolicy ? { clearExecutionPolicy: true } : {}),
            transitionComment: '',
            actionFingerprint: actionJournalFingerprint,
            paperclipApiBaseUrl
          });
        }

        if (pendingWake) {
          await persistObservedRemoteState(pendingWake);
          queuedIssueWakeups.push({
            assigneeAgentId: pendingWake.assigneeAgentId,
            paperclipIssueId: importedIssue.paperclipIssueId,
            reason: pendingWake.reason,
            mutation: pendingWake.mutation,
            actionFingerprint: pendingWake.fingerprint,
            previousStatus: pendingWake.previousStatus,
            nextStatus,
            onSuccess: async () => {
              if (importedIssue.pendingRemoteActionWake?.fingerprint === pendingWake.fingerprint) {
                delete importedIssue.pendingRemoteActionWake;
                delete importedIssue.activationPending;
                await persistImportRegistry();
              }
            }
          });
        } else {
          await persistObservedRemoteState();
        }
        continue;
      }

      const transitionComment = buildPaperclipIssueStatusTransitionComment({
        previousStatus: paperclipIssue.status,
        nextStatus,
        repository,
        snapshot,
        hasTrustedNewComment,
        maintainerAuthoredImportedIssue
      });

      updateSyncFailureContext(syncFailureContext, {
        phase: 'updating_paperclip_status',
        repositoryUrl: repository.url,
        githubIssueNumber: githubIssue.number
      });
      const pendingWake: PendingRemoteActionWake | undefined =
        shouldWakeImportedAssignee && importedActivationAssignee
          ? reuseOrCreatePendingWake(importedIssue.pendingRemoteActionWake, {
              assigneeAgentId: importedActivationAssignee.id,
              reason: IMPORTED_ISSUE_WAKE_REASON,
              mutation: 'import',
              previousStatus: paperclipIssue.status,
              nextStatus
            }, createWakeFingerprint)
          : shouldWakeTransitionAssignee && nextTransitionAssignee?.principal.kind === 'agent'
            ? reuseOrCreatePendingWake(importedIssue.pendingRemoteActionWake, {
                assigneeAgentId: nextTransitionAssignee.principal.id,
                reason: STATUS_TRANSITION_WAKE_REASON,
                mutation: 'status_transition',
                previousStatus: paperclipIssue.status,
                nextStatus
              }, createWakeFingerprint)
            : undefined;
      if (pendingWake) importedIssue.pendingRemoteActionWake = pendingWake;
      if (pendingWake || isPendingInitialActivation) await persistImportRegistry();
      await updatePaperclipIssueState(ctx, {
        companyId: mapping.companyId,
        issueId: importedIssue.paperclipIssueId,
        currentStatus: paperclipIssue.status,
        syncContext: paperclipIssueSyncContext,
        nextStatus,
        ...(nextTransitionAssignee ? { nextAssignee: nextTransitionAssignee.principal } : {}),
        ...(shouldClearTransitionAssignee ? { clearAssignee: true } : {}),
        ...(shouldPreserveMaintainerWaitRouting || shouldClearCompletedExecutionPolicy ? { clearExecutionPolicy: true } : {}),
        transitionComment: transitionComment.body,
        transitionCommentAnnotation: transitionComment.annotation,
        actionFingerprint: actionJournalFingerprint,
        paperclipApiBaseUrl
      });
      await persistObservedRemoteState(pendingWake);
      updatedStatusesCount += 1;

      if (pendingWake) {
        queuedIssueWakeups.push({
          assigneeAgentId: pendingWake.assigneeAgentId,
          paperclipIssueId: importedIssue.paperclipIssueId,
          reason: pendingWake.reason,
          mutation: pendingWake.mutation,
          actionFingerprint: pendingWake.fingerprint,
          previousStatus: pendingWake.previousStatus,
          nextStatus: pendingWake.nextStatus,
          onSuccess: async () => {
            if (importedIssue.pendingRemoteActionWake?.fingerprint === pendingWake.fingerprint) {
              delete importedIssue.pendingRemoteActionWake;
              delete importedIssue.activationPending;
              await persistImportRegistry();
            }
          }
        });
      }
    } catch (error) {
      if (isGitHubRateLimitError(error)) {
        throw error;
      }

      recordRecoverableSyncFailure(ctx, failures, error, syncFailureContext);
      continue;
    } finally {
      completedIssueCount += 1;

      if (onProgress) {
        await onProgress({
          githubIssueId: importedIssue.githubIssueId,
          completedIssueCount,
          totalIssueCount,
          currentIssueNumber: githubIssue?.number ?? importedIssue.githubIssueNumber
        });
      }
    }
  }

  await mapWithConcurrency(
    queuedIssueWakeups,
    IMPORTED_ISSUE_WAKEUP_CONCURRENCY,
    async (queuedWakeup) => {
      const admitted = await wakePaperclipIssueAssignee(ctx, {
        assigneeAgentId: queuedWakeup.assigneeAgentId,
        paperclipIssueId: queuedWakeup.paperclipIssueId,
        companyId: mapping.companyId,
        paperclipApiBaseUrl,
        reason: queuedWakeup.reason,
        mutation: queuedWakeup.mutation,
        actionFingerprint: queuedWakeup.actionFingerprint,
        previousStatus: queuedWakeup.previousStatus,
        nextStatus: queuedWakeup.nextStatus
      });
      if (admitted) await queuedWakeup.onSuccess?.();
    }
  );

  return {
    updatedStatusesCount,
    updatedLabelsCount,
    updatedDescriptionsCount
  };
}

function groupGitHubPullRequestLinksByPaperclipIssue(
  pullRequestLinks: GitHubPullRequestLinkRecord[]
): Map<string, GitHubPullRequestLinkRecord[]> {
  const groups = new Map<string, GitHubPullRequestLinkRecord[]>();
  const sortedLinks = [...pullRequestLinks].sort((left, right) =>
    left.paperclipIssueId.localeCompare(right.paperclipIssueId)
    || left.data.repositoryUrl.localeCompare(right.data.repositoryUrl)
    || left.data.githubPullRequestNumber - right.data.githubPullRequestNumber
  );

  for (const pullRequestLink of sortedLinks) {
    const group = groups.get(pullRequestLink.paperclipIssueId) ?? [];
    group.push(pullRequestLink);
    groups.set(pullRequestLink.paperclipIssueId, group);
  }

  return groups;
}

async function synchronizePaperclipPullRequestIssueStatuses(
  ctx: PluginSetupContext,
  octokit: Octokit,
  mapping: RepositoryMapping,
  advancedSettings: GitHubSyncAdvancedSettings,
  pullRequestLinks: GitHubPullRequestLinkRecord[],
  paperclipApiBaseUrl: string | undefined,
  pullRequestStatusCache: GitHubPullRequestStatusSnapshotCache,
  syncFailureContext: SyncFailureContext,
  failures: SyncProcessingFailure[],
  remoteActionRegistry: RemoteActionRecord[],
  persistRemoteActionRegistry: () => Promise<void>,
  assertNotCancelled?: () => Promise<void>,
  onProgress?: (progress: {
    pullRequestLink: GitHubPullRequestLinkRecord;
    completedIssueCount: number;
    totalIssueCount: number;
  }) => Promise<void>
): Promise<{
  updatedStatusesCount: number;
}> {
  if (
    !mapping.companyId ||
    !ctx.issues ||
    typeof ctx.issues.get !== 'function' ||
    typeof ctx.issues.update !== 'function'
  ) {
    return {
      updatedStatusesCount: 0
    };
  }

  let updatedStatusesCount = 0;
  let completedIssueCount = 0;
  const mappingCompanyId = mapping.companyId;
  const mappingProjectId = mapping.paperclipProjectId;
  const totalIssueCount = pullRequestLinks.length;
  const pullRequestLinkGroups = groupGitHubPullRequestLinksByPaperclipIssue(pullRequestLinks);
  const queuedIssueWakeups: Array<{
    assigneeAgentId?: string | null;
    paperclipIssueId: string;
    reason: string;
    mutation: 'status_transition';
    actionFingerprint?: string;
    previousStatus?: PaperclipIssueStatus;
    nextStatus?: PaperclipIssueStatus;
    onSuccess?: () => Promise<void>;
  }> = [];

  for (const [paperclipIssueId, issuePullRequestLinks] of pullRequestLinkGroups.entries()) {
    const pullRequestSnapshots: GitHubDirectPullRequestSyncSnapshot[] = [];
    let groupHadFailure = false;

    for (const pullRequestLink of issuePullRequestLinks) {
      if (assertNotCancelled) {
        await assertNotCancelled();
      }

      try {
        const pullRequestRepository = requireRepositoryReference(pullRequestLink.data.repositoryUrl);
        updateSyncFailureContext(syncFailureContext, {
          phase: 'evaluating_github_status',
          repositoryUrl: pullRequestRepository.url,
          githubIssueNumber: undefined
        });
        const pullRequestResponse = await octokit.rest.pulls.get({
          owner: pullRequestRepository.owner,
          repo: pullRequestRepository.repo,
          pull_number: pullRequestLink.data.githubPullRequestNumber,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        });
        const livePullRequestLifecycleState = getPullRequestApiState({
          state: pullRequestResponse.data.state,
          merged: pullRequestResponse.data.merged
        });
        const livePullRequestLinkState = livePullRequestLifecycleState === 'open' ? 'open' : 'closed';
        if (
          livePullRequestLinkState !== pullRequestLink.data.githubPullRequestState
          || pullRequestResponse.data.html_url !== pullRequestLink.data.githubPullRequestUrl
          || pullRequestResponse.data.title !== pullRequestLink.data.title
        ) {
          await upsertGitHubPullRequestLinkRecord(ctx, {
            companyId: pullRequestLink.data.companyId ?? mappingCompanyId,
            projectId: pullRequestLink.data.paperclipProjectId ?? mappingProjectId,
            issueId: pullRequestLink.paperclipIssueId,
            repositoryUrl: pullRequestRepository.url,
            pullRequestNumber: pullRequestLink.data.githubPullRequestNumber,
            pullRequestUrl: pullRequestResponse.data.html_url ?? pullRequestLink.data.githubPullRequestUrl,
            pullRequestTitle: pullRequestResponse.data.title || pullRequestLink.data.title || `Pull request #${pullRequestLink.data.githubPullRequestNumber}`,
            pullRequestState: livePullRequestLinkState
          });
        }

        const directPullRequestMetadata = {
          ...(normalizeGitHubUsername(pullRequestResponse.data.user?.login)
            ? { authorLogin: normalizeGitHubUsername(pullRequestResponse.data.user?.login) }
            : {}),
          commentCounts: {
            number: pullRequestLink.data.githubPullRequestNumber,
            repositoryUrl: pullRequestRepository.url,
            topLevelCommentCount:
              typeof pullRequestResponse.data.comments === 'number' && pullRequestResponse.data.comments >= 0
                ? Math.floor(pullRequestResponse.data.comments)
                : 0,
            reviewCommentCount:
              typeof pullRequestResponse.data.review_comments === 'number' && pullRequestResponse.data.review_comments >= 0
                ? Math.floor(pullRequestResponse.data.review_comments)
                : 0
          }
        };
        if (livePullRequestLifecycleState === 'open') {
          const pullRequest = await getGitHubPullRequestStatusSnapshot(
            octokit,
            pullRequestRepository,
            pullRequestLink.data.githubPullRequestNumber,
            pullRequestStatusCache
          );
          pullRequestSnapshots.push({
            pullRequestLink,
            repository: pullRequestRepository,
            lifecycleState: 'open',
            pullRequest,
            ...directPullRequestMetadata
          });
        } else {
          pullRequestSnapshots.push({
            pullRequestLink,
            repository: pullRequestRepository,
            lifecycleState: livePullRequestLifecycleState,
            ...directPullRequestMetadata
          });
        }
      } catch (error) {
        if (isGitHubRateLimitError(error)) {
          throw error;
        }

        groupHadFailure = true;
        recordRecoverableSyncFailure(ctx, failures, error, syncFailureContext);
      } finally {
        completedIssueCount += 1;

        if (onProgress) {
          await onProgress({
            pullRequestLink,
            completedIssueCount,
            totalIssueCount
          });
        }
      }
    }

    if (groupHadFailure || pullRequestSnapshots.length === 0) {
      continue;
    }

    const primaryRepository = pullRequestSnapshots[0]?.repository;
    try {
      if (assertNotCancelled) {
        await assertNotCancelled();
      }

      const paperclipIssue = await ctx.issues.get(paperclipIssueId, mapping.companyId);
      if (!paperclipIssue) {
        continue;
      }
      const remoteActionKey = `direct-pr:${mapping.companyId}:${paperclipIssueId}`;
      let remoteAction = remoteActionRegistry.find((entry) => entry.key === remoteActionKey);
      if (!remoteAction) {
        remoteAction = { key: remoteActionKey };
        remoteActionRegistry.push(remoteAction);
      }
      if (
        remoteAction.pendingWake
        && isPendingWakeApplied(
          remoteAction.pendingWake,
          paperclipIssue.status,
          getPaperclipIssueSyncContext(paperclipIssue).assignee
        )
      ) {
        const pendingWake = remoteAction.pendingWake;
        const admitted = await wakePaperclipIssueAssignee(ctx, {
          assigneeAgentId: pendingWake.assigneeAgentId,
          paperclipIssueId,
          companyId: mapping.companyId,
          paperclipApiBaseUrl,
          reason: pendingWake.reason,
          mutation: pendingWake.mutation,
          actionFingerprint: pendingWake.fingerprint,
          previousStatus: pendingWake.previousStatus,
          nextStatus: pendingWake.nextStatus
        });
        if (admitted) {
          delete remoteAction.pendingWake;
          await persistRemoteActionRegistry();
        }
      }
      const currentCommentCounts = pullRequestSnapshots
        .map((snapshot) => snapshot.commentCounts)
        .filter((counts): counts is GitHubPullRequestCommentCountRecord => Boolean(counts));
      const trustedCommentSources: GitHubTrustedPullRequestCommentSource[] = [];
      if (paperclipIssue.status !== 'backlog' && remoteAction.linkedPullRequestCommentCounts) {
        const maintainerCache = new Map<string, boolean>();
        for (const snapshot of pullRequestSnapshots) {
          if (!snapshot.commentCounts) continue;
          trustedCommentSources.push(...await listTrustedNewLinkedPullRequestCommentSources({
            octokit,
            originalPosterLogin: snapshot.authorLogin,
            previousCommentCounts: remoteAction.linkedPullRequestCommentCounts,
            currentCommentCounts: [snapshot.commentCounts],
            maintainerCache
          }));
        }
      }
      const effectiveGate = selectEffectiveDirectPullRequestGate(
        pullRequestSnapshots,
        trustedCommentSources,
        remoteAction.selectedPullRequestGate
      );
      const hasTrustedNewComment = Boolean(effectiveGate?.trustedCommentKinds.length);
      const closedPullRequestHandoff = effectiveGate
        ? undefined
        : selectClosedDirectPullRequestHandoff(pullRequestSnapshots);
      const followThroughAssigneeAgentId = await resolveValidFollowThroughAssigneeAgentId(
        ctx,
        mapping.companyId,
        effectiveGate?.ownerCandidate ?? closedPullRequestHandoff?.ownerCandidate
      );
      const transitionFollowThroughAssigneeAgentId = isActionableDirectPullRequestGate(effectiveGate)
        ? followThroughAssigneeAgentId
        : undefined;
      const remoteActionFingerprint = createHash('sha256').update(JSON.stringify({
        pullRequest: buildDirectPullRequestActionFingerprint(pullRequestSnapshots, effectiveGate),
        followThroughAssigneeAgentId
      })).digest('hex');
      const actionJournalFingerprint = createHash('sha256').update(JSON.stringify({
        remoteActionFingerprint,
        commentCounts: canonicalizeGitHubPullRequestCommentCounts(currentCommentCounts)
      })).digest('hex');
      const createWakeFingerprint = () => createRemoteActionWakeFingerprint(remoteActionFingerprint);
      // A merged or closed PR with a follow-through owner leaves work for that owner (closing out
      // the work product, the merge handover), so sync hands the issue to that owner once and
      // leaves closing it to them. The fingerprint marks the handoff as done; afterwards the issue
      // is the owner's. An issue already `done` or `cancelled` when sync first sees the outcome
      // stays closed: sync does not reopen a closed issue for an outcome it never handed over.
      if (closedPullRequestHandoff && followThroughAssigneeAgentId) {
        const isNewClosedOutcome = remoteAction.fingerprint !== remoteActionFingerprint;
        if (!isNewClosedOutcome || paperclipIssue.status === 'done' || paperclipIssue.status === 'cancelled') {
          if (isNewClosedOutcome) {
            remoteAction.fingerprint = remoteActionFingerprint;
            remoteAction.linkedPullRequestCommentCounts = currentCommentCounts;
            remoteAction.selectedPullRequestGate = undefined;
            await persistRemoteActionRegistry();
          }
          continue;
        }
      }
      const closedPullRequestOwnerHandoff = closedPullRequestHandoff && followThroughAssigneeAgentId
        ? {
            principal: { kind: 'agent' as const, id: followThroughAssigneeAgentId },
            role: 'executor' as const,
            wakeReason: closedPullRequestHandoff.outcome === 'merged'
              ? PULL_REQUEST_MERGED_WAKE_REASON
              : PULL_REQUEST_CLOSED_WAKE_REASON
          }
        : undefined;
      const transitionWakeReason = closedPullRequestOwnerHandoff?.wakeReason ?? STATUS_TRANSITION_WAKE_REASON;
      const paperclipIssueSyncContext = getPaperclipIssueSyncContext(paperclipIssue);
      const executorTransitionAssignee = resolvePaperclipIssueExecutorAssignee(
        paperclipIssueSyncContext,
        advancedSettings,
        transitionFollowThroughAssigneeAgentId
      );
      let nextStatus = closedPullRequestOwnerHandoff
        ? 'in_progress'
        : resolvePaperclipDirectPullRequestIssueStatus({
            currentStatus: paperclipIssue.status,
            pullRequests: pullRequestSnapshots,
            effectiveGate,
            hasExecutorHandoffTarget: Boolean(executorTransitionAssignee)
          });
      if (
        paperclipIssue.status === 'blocked'
        && nextStatus !== 'blocked'
        && pullRequestSnapshots.some((entry) => entry.lifecycleState === 'open')
        && await hasUnresolvedPaperclipIssueBlocker(ctx, paperclipIssue, mapping.companyId)
      ) {
        nextStatus = 'blocked';
      }
      const currentExternalStateHash = buildExternalPullRequestStateHash(
        pullRequestSnapshots
          .map((entry) => entry.pullRequest)
          .filter((pullRequest): pullRequest is GitHubPullRequestStatusSnapshot => Boolean(pullRequest))
      );
      const previousUnblockedExternalStateHash = remoteAction.unblockedExternalStateHash;
      if (shouldPreserveDeliberateBlockedWait({
        currentStatus: paperclipIssue.status,
        nextStatus,
        currentExternalStateHash,
        unblockedExternalStateHash: previousUnblockedExternalStateHash
      })) {
        nextStatus = 'blocked';
      }
      const nextUnblockedExternalStateHash = resolveUnblockedExternalStateHash({
        currentStatus: paperclipIssue.status,
        nextStatus,
        currentExternalStateHash,
        previousHash: previousUnblockedExternalStateHash
      });
      if (nextUnblockedExternalStateHash === undefined) {
        delete remoteAction.unblockedExternalStateHash;
      } else {
        remoteAction.unblockedExternalStateHash = nextUnblockedExternalStateHash;
      }
      // Persist here, and re-resolve the record: `persistRemoteActionRegistry` is followed
      // elsewhere by a registry re-read, which would otherwise discard this write.
      if (nextUnblockedExternalStateHash !== previousUnblockedExternalStateHash) {
        await persistRemoteActionRegistry();
        remoteAction = remoteActionRegistry.find((record) => record.key === remoteActionKey) ?? remoteAction;
      }

      const shouldPreserveMaintainerWaitRouting = isHealthyMaintainerWaitTransition({
        currentStatus: paperclipIssue.status,
        nextStatus,
        syncContext: paperclipIssueSyncContext
      });
      const shouldClearCompletedExecutionPolicy = nextStatus === 'done' || nextStatus === 'cancelled';
      const nextTransitionAssignee = closedPullRequestOwnerHandoff ?? resolveSyncTransitionAssignee({
        currentStatus: paperclipIssue.status,
        nextStatus,
        syncContext: paperclipIssueSyncContext,
        advancedSettings,
        followThroughAssigneeAgentId: transitionFollowThroughAssigneeAgentId
      });
      const shouldClearTransitionAssignee =
        nextStatus === 'in_review'
        && (nextTransitionAssignee === null || shouldPreserveMaintainerWaitRouting);
      const nextAssigneeChanged = nextTransitionAssignee
        ? !doesPaperclipIssueAssigneeMatch(paperclipIssueSyncContext.assignee, nextTransitionAssignee.principal)
        : false;
      const shouldWakeTransitionAssignee =
        nextTransitionAssignee?.principal.kind === 'agent'
        && isActionablePaperclipIssueStatus(nextStatus)
        && (nextAssigneeChanged || paperclipIssue.status !== nextStatus || Boolean(closedPullRequestOwnerHandoff));

      if (paperclipIssue.status === nextStatus) {
        if (
          shouldWakeTransitionAssignee
          && nextTransitionAssignee?.principal.kind === 'agent'
          && !canReservePendingWake(remoteActionRegistry, remoteAction)
        ) {
          throw new Error(
            `Remote action registry pending-wake capacity ${MAX_REMOTE_ACTION_REGISTRY_RECORDS} reached; refusing an untracked assignment update`
          );
        }
        const pendingWake = shouldWakeTransitionAssignee && nextTransitionAssignee?.principal.kind === 'agent'
          ? reuseOrCreatePendingWake(remoteAction.pendingWake, {
              assigneeAgentId: nextTransitionAssignee.principal.id,
              reason: transitionWakeReason,
              mutation: 'status_transition',
              previousStatus: paperclipIssue.status,
              nextStatus
            }, createWakeFingerprint)
          : undefined;
        if (pendingWake) {
          remoteAction.pendingWake = pendingWake;
          await persistRemoteActionRegistry();
          remoteAction = remoteActionRegistry.find((record) => record.key === remoteActionKey) ?? remoteAction;
        }
        // Only clear a completed policy when one exists; otherwise a done or cancelled PR issue is
        // re-patched (and its ledger written) on every sync although nothing changes.
        const shouldClearExistingExecutionPolicy =
          (shouldPreserveMaintainerWaitRouting || shouldClearCompletedExecutionPolicy)
          && Boolean(paperclipIssueSyncContext.executionPolicy);
        if (shouldClearTransitionAssignee || shouldClearExistingExecutionPolicy || nextAssigneeChanged) {
          updateSyncFailureContext(syncFailureContext, {
            phase: 'updating_paperclip_status',
            repositoryUrl: primaryRepository?.url,
            githubIssueNumber: undefined
          });
          await updatePaperclipIssueState(ctx, {
            companyId: mapping.companyId,
            issueId: paperclipIssueId,
            currentStatus: paperclipIssue.status,
            syncContext: paperclipIssueSyncContext,
            nextStatus,
            ...(nextAssigneeChanged && nextTransitionAssignee ? { nextAssignee: nextTransitionAssignee.principal } : {}),
            ...(shouldClearTransitionAssignee ? { clearAssignee: true } : {}),
            ...(shouldClearExistingExecutionPolicy ? { clearExecutionPolicy: true } : {}),
            transitionComment: '',
            actionFingerprint: actionJournalFingerprint,
            paperclipApiBaseUrl
          });
        }

        remoteAction.fingerprint = remoteActionFingerprint;
        remoteAction.linkedPullRequestCommentCounts = currentCommentCounts;
        remoteAction.selectedPullRequestGate = effectiveGate
          ? { repositoryUrl: effectiveGate.repositoryUrl, number: effectiveGate.number }
          : undefined;
        if (pendingWake) remoteAction.pendingWake = pendingWake;
        await persistRemoteActionRegistry();
        if (pendingWake) {
          queuedIssueWakeups.push({
            assigneeAgentId: pendingWake.assigneeAgentId,
            paperclipIssueId,
            reason: pendingWake.reason,
            mutation: 'status_transition',
            actionFingerprint: pendingWake.fingerprint,
            previousStatus: pendingWake.previousStatus,
            nextStatus: pendingWake.nextStatus,
            onSuccess: async () => {
              const persistedRemoteAction = remoteActionRegistry.find((record) => record.key === remoteActionKey);
              if (persistedRemoteAction?.pendingWake?.fingerprint === pendingWake.fingerprint) {
                delete persistedRemoteAction.pendingWake;
                await persistRemoteActionRegistry();
              }
            }
          });
        }
        continue;
      }

      const transitionComment = buildPaperclipPullRequestIssueStatusTransitionComment({
        previousStatus: paperclipIssue.status,
        nextStatus,
        pullRequests: pullRequestSnapshots
      });
      updateSyncFailureContext(syncFailureContext, {
        phase: 'updating_paperclip_status',
        repositoryUrl: primaryRepository?.url,
        githubIssueNumber: undefined
      });
      if (
        shouldWakeTransitionAssignee
        && nextTransitionAssignee?.principal.kind === 'agent'
        && !canReservePendingWake(remoteActionRegistry, remoteAction)
      ) {
        throw new Error(
          `Remote action registry pending-wake capacity ${MAX_REMOTE_ACTION_REGISTRY_RECORDS} reached; refusing an untracked status transition`
        );
      }
      const pendingWake = shouldWakeTransitionAssignee && nextTransitionAssignee?.principal.kind === 'agent'
        ? reuseOrCreatePendingWake(remoteAction.pendingWake, {
            assigneeAgentId: nextTransitionAssignee.principal.id,
            reason: transitionWakeReason,
            mutation: 'status_transition',
            previousStatus: paperclipIssue.status,
            nextStatus
          }, createWakeFingerprint)
        : undefined;
      if (pendingWake) {
        remoteAction.pendingWake = pendingWake;
        await persistRemoteActionRegistry();
        remoteAction = remoteActionRegistry.find((record) => record.key === remoteActionKey) ?? remoteAction;
      }
      await updatePaperclipIssueState(ctx, {
        companyId: mapping.companyId,
        issueId: paperclipIssueId,
        currentStatus: paperclipIssue.status,
        syncContext: paperclipIssueSyncContext,
        nextStatus,
        ...(nextTransitionAssignee ? { nextAssignee: nextTransitionAssignee.principal } : {}),
        ...(shouldClearTransitionAssignee ? { clearAssignee: true } : {}),
        ...(shouldPreserveMaintainerWaitRouting || shouldClearCompletedExecutionPolicy ? { clearExecutionPolicy: true } : {}),
        transitionComment,
        actionFingerprint: actionJournalFingerprint,
        paperclipApiBaseUrl
      });
      remoteAction.fingerprint = remoteActionFingerprint;
      remoteAction.linkedPullRequestCommentCounts = currentCommentCounts;
      remoteAction.selectedPullRequestGate = effectiveGate
        ? { repositoryUrl: effectiveGate.repositoryUrl, number: effectiveGate.number }
        : undefined;
      if (pendingWake) remoteAction.pendingWake = pendingWake;
      await persistRemoteActionRegistry();
      updatedStatusesCount += 1;

      if (pendingWake) {
        queuedIssueWakeups.push({
          assigneeAgentId: pendingWake.assigneeAgentId,
          paperclipIssueId,
          reason: pendingWake.reason,
          mutation: pendingWake.mutation,
          actionFingerprint: pendingWake.fingerprint,
          previousStatus: pendingWake.previousStatus,
          nextStatus: pendingWake.nextStatus,
          onSuccess: async () => {
            const persistedRemoteAction = remoteActionRegistry.find((record) => record.key === remoteActionKey);
            if (persistedRemoteAction?.pendingWake?.fingerprint === pendingWake.fingerprint) {
              delete persistedRemoteAction.pendingWake;
              await persistRemoteActionRegistry();
            }
          }
        });
      }
    } catch (error) {
      if (isGitHubRateLimitError(error)) {
        throw error;
      }

      recordRecoverableSyncFailure(ctx, failures, error, syncFailureContext);
    }
  }

  await mapWithConcurrency(
    queuedIssueWakeups,
    IMPORTED_ISSUE_WAKEUP_CONCURRENCY,
    async (queuedWakeup) => {
      const admitted = await wakePaperclipIssueAssignee(ctx, {
        assigneeAgentId: queuedWakeup.assigneeAgentId,
        paperclipIssueId: queuedWakeup.paperclipIssueId,
        companyId: mapping.companyId,
        paperclipApiBaseUrl,
        reason: queuedWakeup.reason,
        mutation: queuedWakeup.mutation,
        actionFingerprint: queuedWakeup.actionFingerprint,
        previousStatus: queuedWakeup.previousStatus,
        nextStatus: queuedWakeup.nextStatus
      });
      if (admitted) await queuedWakeup.onSuccess?.();
    }
  );

  return {
    updatedStatusesCount
  };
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

interface ReadTrustedConfigOptions {
  /**
   * Sync execution must not silently continue for a company the host refuses to scope: when the
   * host denies the company scope and it never delivered a config for that company (no saved
   * plugin-config row), rethrow so the caller records `COMPANY_SCOPE_DENIED_SYNC_MESSAGE` instead
   * of running with an empty or worker-local fallback config.
   */
  requireCompanyScope?: boolean;
}

/**
 * Reads the company-scoped plugin config from the host. Paperclip 2026.831 requires a company
 * scope for `ctx.config.get()`; when the host cannot derive one (scheduled jobs, actions without a
 * company, companies without a saved config row) the worker falls back to the config the host
 * delivered through `configChanged` so company-keyed settings still resolve. Data/settings paths
 * keep that lenient behavior so the UI can render an empty config; sync execution opts into
 * `requireCompanyScope` so the scope-denied condition surfaces as a recorded sync error.
 */
async function readTrustedConfig(
  ctx: PluginSetupContext,
  companyId?: string,
  options: ReadTrustedConfigOptions = {}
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
    if (options.requireCompanyScope && normalizedCompanyId && !remembered && isCompanyScopeDeniedError(error)) {
      throw error;
    }
    const warningKey = `${normalizedCompanyId ?? '<instance>'}:${getErrorMessage(error)}`;
    if (!reportedTrustedConfigReadFailures.has(warningKey)) {
      reportedTrustedConfigReadFailures.add(warningKey);
      ctx.logger.warn(
        'GitHub Sync could not read company-scoped plugin config from the Paperclip host; using the last config the host delivered for this scope.',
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
  companyId?: string,
  options: ReadTrustedConfigOptions = {}
): Promise<GitHubSyncConfig> {
  const [savedConfig, externalConfig] = await Promise.all([
    readTrustedConfig(ctx, companyId, options),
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

function getConfiguredGithubTokenRef(
  settings: Pick<GitHubSyncSettings, 'githubTokenRefs' | 'githubTokenRef'> | null | undefined,
  config: GitHubSyncConfig,
  companyId?: string
): string | undefined {
  return getConfiguredGithubTokenSource(settings, config, companyId).secretRef;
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

function getSavedPaperclipBoardApiTokenRef(
  settings: Pick<GitHubSyncSettings, 'paperclipBoardApiTokenRefs'> | null | undefined,
  companyId?: string
): string | undefined {
  if (!companyId) {
    return undefined;
  }

  return normalizeSecretRef(settings?.paperclipBoardApiTokenRefs?.[companyId]);
}

function getConfiguredPaperclipBoardApiTokenRef(
  config: Pick<GitHubSyncConfig, 'paperclipBoardApiTokenRefs'> | null | undefined,
  companyId?: string
): string | undefined {
  if (!companyId) {
    return undefined;
  }

  return normalizeSecretRef(config?.paperclipBoardApiTokenRefs?.[companyId]);
}

function hasConfiguredPaperclipBoardAccess(
  settings: Pick<GitHubSyncSettings, 'paperclipBoardApiTokenRefs'> | null | undefined,
  config: Pick<GitHubSyncConfig, 'paperclipBoardApiTokenRefs'> | null | undefined,
  companyId?: string
): boolean {
  if (companyId) {
    return Boolean(
      getConfiguredPaperclipBoardApiTokenRef(config, companyId)
      ?? getSavedPaperclipBoardApiTokenRef(settings, companyId)
    );
  }

  return Boolean(
    (settings?.paperclipBoardApiTokenRefs && Object.keys(settings.paperclipBoardApiTokenRefs).length > 0)
    || (config?.paperclipBoardApiTokenRefs && Object.keys(config.paperclipBoardApiTokenRefs).length > 0)
  );
}

function hasConfiguredPaperclipBoardAccessForMappings(
  settings: Pick<GitHubSyncSettings, 'paperclipBoardApiTokenRefs'> | null | undefined,
  config: Pick<GitHubSyncConfig, 'paperclipBoardApiTokenRefs'> | null | undefined,
  mappings: RepositoryMapping[]
): boolean {
  const companyIds = [
    ...new Set(
      mappings
        .map((mapping) => normalizeCompanyId(mapping.companyId))
        .filter((companyId): companyId is string => Boolean(companyId))
    )
  ];

  if (companyIds.length === 0) {
    return false;
  }

  return companyIds.every((companyId) => hasConfiguredPaperclipBoardAccess(settings, config, companyId));
}

function getMappingsMissingPaperclipBoardAccess(
  settings: Pick<GitHubSyncSettings, 'paperclipBoardApiTokenRefs'> | null | undefined,
  config: Pick<GitHubSyncConfig, 'paperclipBoardApiTokenRefs'> | null | undefined,
  mappings: RepositoryMapping[]
): RepositoryMapping[] {
  return mappings.filter((mapping) => {
    const companyId = normalizeCompanyId(mapping.companyId);
    return Boolean(companyId && !hasConfiguredPaperclipBoardAccess(settings, config, companyId));
  });
}

async function resolvePaperclipApiAuthTokens(
  ctx: PluginSetupContext,
  settings: Pick<GitHubSyncSettings, 'paperclipBoardApiTokenRefs'>,
  config: Pick<GitHubSyncConfig, 'paperclipBoardApiTokenRefs' | 'paperclipBoardApiTokensByCompanyId'>,
  mappings: RepositoryMapping[]
): Promise<Map<string, string>> {
  const companyIds = [
    ...new Set(
      mappings
        .map((mapping) => normalizeCompanyId(mapping.companyId))
        .filter((companyId): companyId is string => Boolean(companyId))
    )
  ];
  const tokensByCompanyId = new Map<string, string>();

  for (const companyId of companyIds) {
    const token = await resolvePaperclipApiAuthTokenForCompany(ctx, settings, config, companyId);
    if (token) {
      tokensByCompanyId.set(companyId, token);
    }
  }

  return tokensByCompanyId;
}

async function resolvePaperclipApiAuthTokenForCompany(
  ctx: PluginSetupContext,
  settings: Pick<GitHubSyncSettings, 'paperclipBoardApiTokenRefs'>,
  config: Pick<GitHubSyncConfig, 'paperclipBoardApiTokenRefs' | 'paperclipBoardApiTokensByCompanyId'>,
  companyId: string
): Promise<string | null> {
  const configuredSecretRef = getConfiguredPaperclipBoardApiTokenRef(config, companyId);
  const savedSecretRef = getSavedPaperclipBoardApiTokenRef(settings, companyId);
  const fallbackToken = normalizeGitHubToken(config.paperclipBoardApiTokensByCompanyId?.[companyId]);
  const secretRef = configuredSecretRef ?? savedSecretRef;
  if (!secretRef) {
    return null;
  }

  if (!configuredSecretRef && savedSecretRef) {
    if (fallbackToken) {
      return fallbackToken;
    }

    ctx.logger.warn(
      'Paperclip board access is saved in plugin state but has not been mirrored into plugin config yet. Open plugin settings to finish migrating it, or reconnect board access, before retrying sync.',
      {
        companyId,
        secretRef: savedSecretRef
      }
    );
    return null;
  }

  try {
    const token = (await resolvePluginSecret(ctx, secretRef, {
      companyId,
      configPath: getPaperclipBoardApiTokenRefConfigPath(companyId)
    })).trim();
    return token ? token : null;
  } catch (error) {
    if (fallbackToken && isPluginSecretReferenceUnavailableError(error)) {
      ctx.logger.warn('GitHub Sync is using a worker-local Paperclip board token fallback because plugin secret refs are unavailable in this host.', {
        companyId,
        secretRef,
        error: getErrorMessage(error)
      });
      return fallbackToken;
    }

    ctx.logger.warn('Unable to resolve the saved Paperclip board API token. Direct REST calls will continue without it.', {
      companyId,
      secretRef,
      error: getErrorMessage(error)
    });
    return null;
  }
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
        ctx.logger.warn('GitHub Sync is using a worker-local company token fallback because plugin secret refs are unavailable in this host.', {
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

function normalizePositiveIntegerReference(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }

  if (typeof value !== 'string') {
    return undefined;
  }

  const match = value.trim().match(/^#?(\d+)$/);
  if (!match) {
    return undefined;
  }

  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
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

function assertExplicitRepositoryMatchesLinkedRepository(
  explicitRepositoryInput: unknown,
  linkedRepositoryUrl: string,
  mismatchMessage: string
): ParsedRepositoryReference {
  const linkedRepository = requireRepositoryReference(linkedRepositoryUrl);
  const explicitRepository = normalizeOptionalToolString(explicitRepositoryInput);
  if (!explicitRepository) {
    return linkedRepository;
  }

  const requestedRepository = requireRepositoryReference(explicitRepository);
  if (!areRepositoriesEqual(requestedRepository, linkedRepository)) {
    throw new Error(mismatchMessage);
  }

  return linkedRepository;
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

function normalizeCompanyActivityMetricInputValue(value: unknown): CompanyActivityMetricName | undefined {
  switch (value) {
    case 'pull_request_created':
      return 'paperclipPullRequestsCreatedCount';
    default:
      return undefined;
  }
}

async function persistCompanyActivityMetricEvent(
  ctx: PluginSetupContext,
  params: {
    companyId?: string;
    metric: CompanyActivityMetricName;
    count?: number;
    occurredAt?: string;
    eventKey?: string;
    repositoryUrl?: string;
    pullRequestNumber?: number;
    pullRequestUrl?: string;
  },
  options: {
    throwOnPersistFailure?: boolean;
  } = {}
): Promise<{
  recorded: boolean;
  eventKey?: string;
}> {
  const normalizedCompanyId = normalizeCompanyId(params.companyId);
  if (!normalizedCompanyId) {
    return {
      recorded: false
    };
  }

  const currentState = normalizeCompanyKpiState(await ctx.state.get(COMPANY_KPI_SCOPE));
  const result = recordCompanyActivityMetricEvent(currentState, {
    companyId: normalizedCompanyId,
    metric: params.metric,
    count: params.count,
    occurredAt: params.occurredAt,
    eventKey: params.eventKey,
    repositoryUrl: params.repositoryUrl,
    pullRequestNumber: params.pullRequestNumber,
    pullRequestUrl: params.pullRequestUrl
  });
  if (!result.recorded) {
    return {
      recorded: false,
      ...(result.eventKey ? { eventKey: result.eventKey } : {})
    };
  }

  try {
    await ctx.state.set(COMPANY_KPI_SCOPE, result.state);
  } catch (error) {
    if (options.throwOnPersistFailure) {
      throw error;
    }

    ctx.logger.warn('GitHub Sync could not persist a company activity metric event.', {
      companyId: normalizedCompanyId,
      metric: params.metric,
      repositoryUrl: params.repositoryUrl,
      pullRequestNumber: params.pullRequestNumber,
      error: getErrorMessage(error)
    });
    return {
      recorded: false,
      ...(result.eventKey ? { eventKey: result.eventKey } : {})
    };
  }

  return {
    recorded: true,
    ...(result.eventKey ? { eventKey: result.eventKey } : {})
  };
}

function parseCompanyMetricApiRouteBody(input: PluginApiRequestInput): Record<string, unknown> {
  if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body)) {
    throw new Error('Company KPI route body must be a JSON object.');
  }

  return input.body as Record<string, unknown>;
}

async function handleCompanyMetricApiRoute(
  ctx: PluginSetupContext,
  input: PluginApiRequestInput
): Promise<PluginApiResponse> {
  if (input.actor.actorType !== 'agent') {
    throw new Error('Company KPI metric events must be recorded by an authenticated Paperclip agent.');
  }

  const companyId = normalizeCompanyId(input.companyId);
  if (!companyId) {
    throw new Error('Company KPI metric events require the host to provide the authenticated agent company.');
  }

  const payload = parseCompanyMetricApiRouteBody(input);
  const requestedCompanyId = normalizeCompanyId(payload.companyId);
  if (requestedCompanyId && requestedCompanyId !== companyId) {
    throw new Error('companyId must match the authenticated Paperclip agent company.');
  }

  const repositoryInput = normalizeOptionalString(payload.repository);
  const repository = repositoryInput ? parseRepositoryReference(repositoryInput) : null;
  if (repositoryInput && !repository) {
    throw new Error('repository must be owner/repo or https://github.com/owner/repo.');
  }

  const metric = normalizeCompanyActivityMetricInputValue(payload.metric);
  if (!metric) {
    throw new Error('metric must be "pull_request_created".');
  }

  const pullRequestNumber = normalizeToolPositiveInteger(payload.pullRequestNumber);
  const pullRequestUrl = normalizeGitHubPullRequestHtmlUrl(normalizeOptionalString(payload.pullRequestUrl));
  const eventKey = normalizeOptionalString(payload.eventKey);
  const paperclipIssueId = normalizeOptionalString(payload.paperclipIssueId);
  let linkedPaperclipIssueId: string | undefined;
  let linkedRepository: ParsedRepositoryReference | null = null;
  let linkedPullRequestNumber: number | undefined;
  let linkedPullRequestUrl: string | undefined;
  let linkedFollowThroughAssigneeAgentId: string | undefined;
  let linkedFollowThroughAssigneeUpdatedAt: string | undefined;
  if (paperclipIssueId) {
    const linkResult = await linkPaperclipIssueToGitHubPullRequest(ctx, {
      companyId,
      issueId: paperclipIssueId,
      repositoryUrl: repository?.url,
      pullRequestNumber,
      pullRequestUrl,
      followThroughAssigneeAgentId: payload.followThroughAssigneeAgentId
    });
    linkedPaperclipIssueId =
      typeof linkResult.paperclipIssueId === 'string' ? linkResult.paperclipIssueId : paperclipIssueId;
    const resultRepositoryUrl = normalizeOptionalString(linkResult.repositoryUrl);
    linkedRepository = resultRepositoryUrl ? parseRepositoryReference(resultRepositoryUrl) : null;
    linkedPullRequestNumber = normalizeToolPositiveInteger(linkResult.githubPullRequestNumber);
    linkedPullRequestUrl = normalizeGitHubPullRequestHtmlUrl(normalizeOptionalString(linkResult.githubPullRequestUrl));
    linkedFollowThroughAssigneeAgentId = normalizeOptionalString(linkResult.followThroughAssigneeAgentId);
    linkedFollowThroughAssigneeUpdatedAt = normalizeOptionalString(linkResult.followThroughAssigneeUpdatedAt);
  }

  const metricRepositoryUrl = repository?.url ?? linkedRepository?.url;
  const metricPullRequestNumber = pullRequestNumber ?? linkedPullRequestNumber;
  const metricPullRequestUrl = pullRequestUrl ?? linkedPullRequestUrl;
  const dedupeKey = buildCompanyMetricEventKey({
    metric,
    eventKey,
    repositoryUrl: metricRepositoryUrl,
    pullRequestNumber: metricPullRequestNumber,
    pullRequestUrl: metricPullRequestUrl
  });
  if (!dedupeKey) {
    throw new Error(
      'Company KPI metric events require pullRequestUrl, repository plus pullRequestNumber, or eventKey so duplicate deliveries can be ignored.'
    );
  }

  const recordedMetric = await persistCompanyActivityMetricEvent(
    ctx,
    {
      companyId,
      metric,
      count: normalizeToolPositiveInteger(payload.count),
      occurredAt: normalizeOptionalString(payload.occurredAt),
      eventKey,
      repositoryUrl: metricRepositoryUrl,
      pullRequestNumber: metricPullRequestNumber,
      pullRequestUrl: metricPullRequestUrl
    },
    {
      throwOnPersistFailure: true
    }
  );

  ctx.logger.info(
    recordedMetric.recorded
      ? 'GitHub Sync recorded a company KPI API route event.'
      : 'GitHub Sync ignored a duplicate company KPI API route event.',
    {
      routeKey: input.routeKey,
      companyId,
      metric,
      repositoryUrl: metricRepositoryUrl,
      pullRequestNumber: metricPullRequestNumber,
      pullRequestUrl: metricPullRequestUrl,
      linkedPaperclipIssueId: linkedPaperclipIssueId ?? null,
      agentId: input.actor.agentId ?? null,
      runId: input.actor.runId ?? null
    }
  );

  return {
    status: recordedMetric.recorded ? 201 : 200,
    body: {
      status: recordedMetric.recorded ? 'recorded' : 'duplicate',
      recorded: recordedMetric.recorded,
      companyId,
      metric: 'pull_request_created',
      ...(linkedPaperclipIssueId ? { paperclipIssueId: linkedPaperclipIssueId } : {}),
      ...(linkedFollowThroughAssigneeAgentId
        ? { followThroughAssigneeAgentId: linkedFollowThroughAssigneeAgentId }
        : {}),
      ...(linkedFollowThroughAssigneeUpdatedAt
        ? { followThroughAssigneeUpdatedAt: linkedFollowThroughAssigneeUpdatedAt }
        : {})
    }
  };
}

async function createGitHubToolOctokit(
  ctx: PluginSetupContext,
  companyId?: string,
  context: Pick<GitHubOctokitLogContext, 'repositoryUrl' | 'toolName'> = {}
): Promise<Octokit> {
  const token = (await resolveGithubToken(ctx, { companyId })).trim();
  if (!token) {
    throw new Error(MISSING_GITHUB_TOKEN_SYNC_MESSAGE);
  }

  return createGitHubOctokit(ctx, token, {
    companyId,
    operation: 'github-api',
    ...context
  });
}

async function listGitHubRepositoryOpenPullRequestNumbers(
  octokit: Octokit,
  repository: ParsedRepositoryReference
): Promise<number[]> {
  const response = await octokit.rest.pulls.list({
    owner: repository.owner,
    repo: repository.repo,
    state: 'open',
    per_page: 1,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });

  return (response.data ?? [])
    .map((pullRequest) => (typeof pullRequest.number === 'number' && pullRequest.number > 0 ? Math.floor(pullRequest.number) : null))
    .filter((number): number is number => number !== null);
}

async function probeGitHubRepositoryTokenCapability(
  fn: () => Promise<unknown>,
  options: {
    grantedStatuses?: number[];
    allowNotFoundAsGranted?: boolean;
  } = {}
): Promise<'granted' | 'missing' | 'unknown'> {
  try {
    await fn();
    return 'granted';
  } catch (error) {
    return classifyGitHubCapabilityProbeError(error, options);
  }
}

async function loadGitHubRepositoryTokenCapabilityAudit(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  options?: {
    samplePullRequestNumber?: number;
  }
): Promise<GitHubRepositoryTokenCapabilityAudit> {
  try {
    await octokit.rest.repos.get({
      owner: repository.owner,
      repo: repository.repo,
      headers: {
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });
  } catch (error) {
    const status = getErrorStatus(error);
    return buildGitHubRepositoryTokenCapabilityAudit({
      repository,
      canComment: false,
      canReview: false,
      canClose: false,
      canUpdateBranch: false,
      canMerge: false,
      canRerunCi: false,
      missingPermissions:
        status === 401 || status === 403 || status === 404
          ? [
              'Metadata: read',
              'Issues: write or Pull requests: write',
              'Pull requests: write',
              'Contents: write',
              'Checks: write'
            ]
          : [],
      warnings: [
        status === 401 || status === 403 || status === 404
          ? `GitHub Sync could not confirm repository access for ${formatRepositoryLabel(repository)} with the configured token.`
          : `GitHub Sync could not verify repository permissions for ${formatRepositoryLabel(repository)} because GitHub returned an unexpected error.`
      ]
    });
  }

  let samplePullRequestNumber =
    typeof options?.samplePullRequestNumber === 'number' && options.samplePullRequestNumber > 0
      ? Math.floor(options.samplePullRequestNumber)
      : undefined;
  if (!samplePullRequestNumber) {
    try {
      samplePullRequestNumber = (await listGitHubRepositoryOpenPullRequestNumbers(octokit, repository))[0];
    } catch {
      return buildGitHubRepositoryTokenCapabilityAudit({
        repository,
        canComment: false,
        canReview: false,
        canClose: false,
        canUpdateBranch: false,
        canMerge: false,
        canRerunCi: false,
        missingPermissions: [],
        warnings: [
          `GitHub Sync could not verify write permissions for ${formatRepositoryLabel(repository)} because GitHub did not return a sample pull request.`
        ]
      });
    }
  }

  if (!samplePullRequestNumber) {
    return buildGitHubRepositoryTokenCapabilityAudit({
      repository,
      canComment: false,
      canReview: false,
      canClose: false,
      canUpdateBranch: false,
      canMerge: false,
      canRerunCi: false,
      missingPermissions: [],
      warnings: [
        `GitHub Sync could not verify write permissions for ${formatRepositoryLabel(repository)} because the repository has no open pull requests to probe safely.`
      ]
    });
  }

  const impossibleSha = '0000000000000000000000000000000000000000';
  const [
    commentProbe,
    reviewProbe,
    closeProbe,
    updateBranchProbe,
    mergeProbe,
    rerunCiProbe
  ] = await Promise.all([
    probeGitHubRepositoryTokenCapability(
      () =>
        octokit.rest.issues.createComment({
          owner: repository.owner,
          repo: repository.repo,
          issue_number: samplePullRequestNumber,
          body: '',
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        }),
      { grantedStatuses: [422] }
    ),
    probeGitHubRepositoryTokenCapability(
      () =>
        octokit.rest.pulls.createReview({
          owner: repository.owner,
          repo: repository.repo,
          pull_number: samplePullRequestNumber,
          event: 'REQUEST_CHANGES',
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        }),
      { grantedStatuses: [422] }
    ),
    probeGitHubRepositoryTokenCapability(
      () =>
        octokit.request('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', {
          owner: repository.owner,
          repo: repository.repo,
          pull_number: samplePullRequestNumber,
          state: '__paperclip_invalid_state__' as unknown as 'open',
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        }),
      { grantedStatuses: [422] }
    ),
    probeGitHubRepositoryTokenCapability(
      () =>
        octokit.request('PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch', {
          owner: repository.owner,
          repo: repository.repo,
          pull_number: samplePullRequestNumber,
          expected_head_sha: impossibleSha,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        }),
      { grantedStatuses: [409, 422] }
    ),
    probeGitHubRepositoryTokenCapability(
      () =>
        octokit.rest.pulls.merge({
          owner: repository.owner,
          repo: repository.repo,
          pull_number: samplePullRequestNumber,
          sha: impossibleSha,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        }),
      { grantedStatuses: [405, 409, 422] }
    ),
    probeGitHubRepositoryTokenCapability(
      () =>
        octokit.rest.checks.rerequestSuite({
          owner: repository.owner,
          repo: repository.repo,
          check_suite_id: 0,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        }),
      { allowNotFoundAsGranted: true }
    )
  ]);

  const missingPermissions = [
    ...(commentProbe === 'missing' ? [getGitHubCapabilityMissingPermissionLabel('comment')] : []),
    ...(reviewProbe === 'missing' ? [getGitHubCapabilityMissingPermissionLabel('review')] : []),
    ...(closeProbe === 'missing' ? [getGitHubCapabilityMissingPermissionLabel('close')] : []),
    ...(updateBranchProbe === 'missing' ? [getGitHubCapabilityMissingPermissionLabel('update_branch')] : []),
    ...(mergeProbe === 'missing' ? [getGitHubCapabilityMissingPermissionLabel('merge')] : []),
    ...(rerunCiProbe === 'missing' ? [getGitHubCapabilityMissingPermissionLabel('rerun_ci')] : [])
  ];
  const warnings = [
    ...(commentProbe === 'unknown' ? ['GitHub Sync could not verify comment permissions.'] : []),
    ...(reviewProbe === 'unknown' ? ['GitHub Sync could not verify review permissions.'] : []),
    ...(closeProbe === 'unknown' ? ['GitHub Sync could not verify close permissions.'] : []),
    ...(updateBranchProbe === 'unknown' ? ['GitHub Sync could not verify update-branch permissions.'] : []),
    ...(mergeProbe === 'unknown' ? ['GitHub Sync could not verify merge permissions.'] : []),
    ...(rerunCiProbe === 'unknown' ? ['GitHub Sync could not verify re-run CI permissions.'] : [])
  ];

  return buildGitHubRepositoryTokenCapabilityAudit({
    repository,
    samplePullRequestNumber,
    canComment: commentProbe === 'granted',
    canReview: reviewProbe === 'granted',
    canClose: closeProbe === 'granted',
    canUpdateBranch: updateBranchProbe === 'granted',
    canMerge: mergeProbe === 'granted',
    canRerunCi: rerunCiProbe === 'granted',
    missingPermissions,
    warnings
  });
}

async function getOrLoadGitHubRepositoryTokenCapabilityAudit(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  options?: {
    samplePullRequestNumber?: number;
  }
): Promise<GitHubRepositoryTokenCapabilityAudit> {
  const cacheKey = buildGitHubRepositoryTokenCapabilityAuditCacheKey(repository, options?.samplePullRequestNumber);
  const cachedAudit = getFreshCacheValue(activeGitHubRepositoryTokenCapabilityAuditCache, cacheKey);
  if (cachedAudit) {
    return cachedAudit;
  }

  const inFlightAudit = activeGitHubRepositoryTokenCapabilityAuditPromiseCache.get(cacheKey);
  if (inFlightAudit) {
    return inFlightAudit;
  }

  const loadAuditPromise = (async () => {
    const audit = await loadGitHubRepositoryTokenCapabilityAudit(octokit, repository, options);
    return setCacheValue(
      activeGitHubRepositoryTokenCapabilityAuditCache,
      cacheKey,
      audit,
      GITHUB_TOKEN_PERMISSION_AUDIT_CACHE_TTL_MS
    );
  })();
  activeGitHubRepositoryTokenCapabilityAuditPromiseCache.set(cacheKey, loadAuditPromise);

  try {
    return await loadAuditPromise;
  } finally {
    if (activeGitHubRepositoryTokenCapabilityAuditPromiseCache.get(cacheKey) === loadAuditPromise) {
      activeGitHubRepositoryTokenCapabilityAuditPromiseCache.delete(cacheKey);
    }
  }
}

async function resolveRepositoryFromRunContext(
  ctx: PluginSetupContext,
  runCtx: ToolRunContext
): Promise<ParsedRepositoryReference> {
  const settings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const mappings = getSyncableMappingsForTarget(settings.mappings, {
    kind: 'project',
    companyId: runCtx.companyId,
    projectId: runCtx.projectId,
    displayLabel: 'project'
  });
  const repositories = [
    ...new Map(
      mappings
        .map((mapping) => {
          const repository = parseRepositoryReference(mapping.repositoryUrl);
          return repository ? [repository.url, repository] as const : null;
        })
        .filter((entry): entry is readonly [string, ParsedRepositoryReference] => entry !== null)
    ).values()
  ];

  if (repositories.length === 1) {
    return repositories[0];
  }

  if (repositories.length === 0) {
    throw new Error('No GitHub repository is mapped to the current Paperclip project. Pass repository explicitly.');
  }

  throw new Error('Multiple GitHub repositories are mapped to the current Paperclip project. Pass repository explicitly.');
}

async function resolveGitHubToolRepository(
  ctx: PluginSetupContext,
  runCtx: ToolRunContext,
  input: Record<string, unknown>
): Promise<ParsedRepositoryReference> {
  const explicitRepository = normalizeOptionalToolString(input.repository);
  if (explicitRepository) {
    return requireRepositoryReference(explicitRepository);
  }

  const paperclipIssueId = normalizeOptionalToolString(input.paperclipIssueId);
  if (paperclipIssueId) {
    const link = await resolvePaperclipIssueGitHubLink(ctx, paperclipIssueId, runCtx.companyId);
    if (!link) {
      throw new Error('This Paperclip issue is not linked to a GitHub issue yet. Pass repository explicitly.');
    }

    return requireRepositoryReference(link.repositoryUrl);
  }

  return resolveRepositoryFromRunContext(ctx, runCtx);
}

async function resolveGitHubIssueToolTarget(
  ctx: PluginSetupContext,
  runCtx: ToolRunContext,
  input: Record<string, unknown>
): Promise<{
  repository: ParsedRepositoryReference;
  issueNumber: number;
  paperclipIssueId?: string;
  githubIssueId?: number;
  githubIssueUrl?: string;
}> {
  const paperclipIssueId = normalizeOptionalToolString(input.paperclipIssueId);
  if (paperclipIssueId) {
    const link = await resolvePaperclipIssueGitHubLink(ctx, paperclipIssueId, runCtx.companyId);
    if (!link) {
      throw new Error('This Paperclip issue is not linked to a GitHub issue yet.');
    }

    const repository = assertExplicitRepositoryMatchesLinkedRepository(
      input.repository,
      link.repositoryUrl,
      'The provided repository does not match the linked GitHub repository for this Paperclip issue.'
    );
    const explicitIssueNumber = normalizeToolPositiveInteger(input.issueNumber);
    if (explicitIssueNumber !== undefined && explicitIssueNumber !== link.githubIssueNumber) {
      throw new Error('The provided issue number does not match the linked GitHub issue for this Paperclip issue.');
    }

    return {
      repository,
      issueNumber: link.githubIssueNumber,
      paperclipIssueId,
      githubIssueId: link.githubIssueId,
      githubIssueUrl: link.githubIssueUrl
    };
  }

  const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
  const issueNumber = normalizeToolPositiveInteger(input.issueNumber);
  if (issueNumber === undefined) {
    throw new Error('issueNumber is required when paperclipIssueId is not provided.');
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
  paperclipIssueId?: string;
}> {
  const paperclipIssueId = normalizeOptionalToolString(input.paperclipIssueId);
  if (paperclipIssueId) {
    const [link, directPullRequestLinks] = await Promise.all([
      resolvePaperclipIssueGitHubLink(ctx, paperclipIssueId, runCtx.companyId),
      listPaperclipIssueGitHubPullRequestLinks(ctx, paperclipIssueId, runCtx.companyId)
    ]);
    const directPullRequestReferences = normalizeLinkedPullRequestReferences(
      directPullRequestLinks.map((record) => ({
        number: record.data.githubPullRequestNumber,
        repositoryUrl: record.data.repositoryUrl
      }))
    );
    if (!link && directPullRequestReferences.length === 0) {
      throw new Error('This Paperclip issue is not linked to GitHub yet.');
    }

    const explicitPullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
    if (!link) {
      const explicitRepository = normalizeOptionalToolString(input.repository);
      if (explicitPullRequestNumber !== undefined) {
        const matchingPullRequests = directPullRequestReferences.filter(
          (pullRequest) => pullRequest.number === explicitPullRequestNumber
        );
        if (explicitRepository) {
          const requestedRepository = requireRepositoryReference(explicitRepository);
          const matchingPullRequest = matchingPullRequests.find((pullRequest) =>
            areRepositoriesEqual(requestedRepository, requireRepositoryReference(pullRequest.repositoryUrl))
          );
          if (!matchingPullRequest) {
            throw new Error('repository and pullRequestNumber must match a pull request directly linked to the provided Paperclip issue.');
          }
          return {
            repository: requestedRepository,
            pullRequestNumber: explicitPullRequestNumber,
            paperclipIssueId
          };
        }
        if (matchingPullRequests.length === 1) {
          return {
            repository: requireRepositoryReference(matchingPullRequests[0].repositoryUrl),
            pullRequestNumber: explicitPullRequestNumber,
            paperclipIssueId
          };
        }
        if (matchingPullRequests.length > 1) {
          throw new Error('repository is required because the Paperclip issue has matching direct pull request links in multiple repositories.');
        }
        throw new Error('pullRequestNumber must match a pull request directly linked to the provided Paperclip issue.');
      }

      if (directPullRequestReferences.length === 1) {
        const inferredPullRequest = directPullRequestReferences[0];
        if (explicitRepository) {
          const requestedRepository = requireRepositoryReference(explicitRepository);
          if (!areRepositoriesEqual(requestedRepository, requireRepositoryReference(inferredPullRequest.repositoryUrl))) {
            throw new Error('repository must match the GitHub repository for the directly linked pull request.');
          }
        }
        return {
          repository: requireRepositoryReference(inferredPullRequest.repositoryUrl),
          pullRequestNumber: inferredPullRequest.number,
          paperclipIssueId
        };
      }

      throw new Error('pullRequestNumber is required unless the Paperclip issue has exactly one directly linked pull request.');
    }

    const linkedPullRequests = normalizeLinkedPullRequestReferences([
      ...(link.linkedPullRequests.length > 0
        ? link.linkedPullRequests
        : normalizeLinkedPullRequestReferences(link.linkedPullRequestNumbers, link.repositoryUrl)),
      ...directPullRequestReferences
    ]);
    if (explicitPullRequestNumber !== undefined) {
      const explicitRepository = normalizeOptionalToolString(input.repository);
      const matchingLinkedPullRequests = linkedPullRequests.filter(
        (pullRequest) => pullRequest.number === explicitPullRequestNumber
      );

      if (explicitRepository) {
        const requestedRepository = requireRepositoryReference(explicitRepository);
        if (matchingLinkedPullRequests.length > 0) {
          const matchingLinkedPullRequest = matchingLinkedPullRequests.find((pullRequest) =>
            areRepositoriesEqual(requestedRepository, requireRepositoryReference(pullRequest.repositoryUrl))
          );
          if (!matchingLinkedPullRequest) {
            const linkedIssueRepository = requireRepositoryReference(link.repositoryUrl);
            const allMatchingPullRequestsUseIssueRepository = matchingLinkedPullRequests.every((pullRequest) =>
              areRepositoriesEqual(linkedIssueRepository, requireRepositoryReference(pullRequest.repositoryUrl))
            );
            throw new Error(
              allMatchingPullRequestsUseIssueRepository
                ? 'repository must match the GitHub repository linked to the provided Paperclip issue.'
                : 'repository must match the GitHub repository for the selected linked pull request.'
            );
          }

          return {
            repository: requestedRepository,
            pullRequestNumber: explicitPullRequestNumber,
            paperclipIssueId
          };
        }

        const repository = assertExplicitRepositoryMatchesLinkedRepository(
          input.repository,
          link.repositoryUrl,
          'repository must match the GitHub repository linked to the provided Paperclip issue.'
        );
        return {
          repository,
          pullRequestNumber: explicitPullRequestNumber,
          paperclipIssueId
        };
      }

      if (matchingLinkedPullRequests.length === 1) {
        return {
          repository: requireRepositoryReference(matchingLinkedPullRequests[0].repositoryUrl),
          pullRequestNumber: explicitPullRequestNumber,
          paperclipIssueId
        };
      }

      if (matchingLinkedPullRequests.length > 1) {
        throw new Error('repository is required because the linked Paperclip issue has matching pull request numbers in multiple repositories.');
      }

      return {
        repository: requireRepositoryReference(link.repositoryUrl),
        pullRequestNumber: explicitPullRequestNumber,
        paperclipIssueId
      };
    }

    if (linkedPullRequests.length === 1) {
      const inferredPullRequest = linkedPullRequests[0];
      const explicitRepository = normalizeOptionalToolString(input.repository);
      if (explicitRepository) {
        const requestedRepository = requireRepositoryReference(explicitRepository);
        if (!areRepositoriesEqual(requestedRepository, requireRepositoryReference(inferredPullRequest.repositoryUrl))) {
          throw new Error('repository must match the GitHub repository for the selected linked pull request.');
        }
      }

      return {
        repository: requireRepositoryReference(inferredPullRequest.repositoryUrl),
        pullRequestNumber: inferredPullRequest.number,
        paperclipIssueId
      };
    }

    throw new Error('pullRequestNumber is required unless the linked Paperclip issue has exactly one linked pull request.');
  }

  const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (pullRequestNumber === undefined) {
    throw new Error('pullRequestNumber is required when paperclipIssueId is not provided.');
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

function formatAiAuthorshipFooter(subject: AiAuthorshipFooterSubject, llmModel?: string): string {
  const trimmedModel = llmModel?.trim();
  return `\n\n---\n${AI_AUTHORED_FOOTER_MARKDOWN_PREFIX}${subject} was AI-generated${trimmedModel ? ` using ${trimmedModel}` : ''}`;
}

function appendAiAuthorshipFooter(
  body: string,
  subject: AiAuthorshipFooterSubject,
  llmModel?: string
): string {
  const trimmedBody = stripAiAuthorshipFooter(body).trim();
  if (!trimmedBody) {
    throw new Error('Comment body cannot be empty.');
  }

  return `${trimmedBody}${formatAiAuthorshipFooter(subject, llmModel)}`;
}

function appendOptionalAiAuthorshipFooter(
  body: string,
  subject: AiAuthorshipFooterSubject,
  llmModel?: string
): string | undefined {
  const trimmedBody = stripAiAuthorshipFooter(body).trim();
  if (!trimmedBody) {
    return undefined;
  }

  return `${trimmedBody}${formatAiAuthorshipFooter(subject, llmModel)}`;
}

type PullRequestReviewEvent = 'COMMENT' | 'REQUEST_CHANGES';

interface PullRequestReviewCommentInput {
  path: string;
  line: number;
  side: 'LEFT' | 'RIGHT';
  start_line?: number;
  start_side?: 'LEFT' | 'RIGHT';
  body: string;
}

const PULL_REQUEST_REVIEW_MAX_INLINE_COMMENTS = 50;

/** Agents may comment or request changes, never approve: approval stays with human reviewers. */
function normalizePullRequestReviewEvent(value: unknown): PullRequestReviewEvent {
  if (value === undefined || value === null || value === '') {
    return 'COMMENT';
  }
  const normalized = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (normalized === 'COMMENT' || normalized === 'REQUEST_CHANGES') {
    return normalized;
  }
  if (normalized === 'APPROVE') {
    throw new Error('Agents cannot approve pull requests. Use COMMENT or REQUEST_CHANGES; approval stays with human reviewers.');
  }
  throw new Error('event must be COMMENT or REQUEST_CHANGES.');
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
      throw new Error(`GitHub refused to write the check run (${getErrorMessage(error)}). Check runs can only be written when GitHub Sync authenticates as a GitHub App with the checks: write permission.`);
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

async function fetchGitHubIssue(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  issueNumber: number
): Promise<GitHubIssueRecord> {
  const response = await octokit.rest.issues.get({
    owner: repository.owner,
    repo: repository.repo,
    issue_number: issueNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });

  return normalizeGitHubIssueRecord(response.data as GitHubApiIssueRecord);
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

async function listPaperclipIssuesForProject(
  ctx: PluginSetupContext,
  companyId: string,
  projectId: string
): Promise<Issue[]> {
  const issues: Issue[] = [];

  for (let offset = 0; ; ) {
    const page = await ctx.issues.list({
      companyId,
      projectId,
      limit: PAPERCLIP_LABEL_PAGE_SIZE,
      offset
    });

    if (page.length === 0) {
      break;
    }

    issues.push(...page);

    if (page.length < PAPERCLIP_LABEL_PAGE_SIZE) {
      break;
    }

    offset += page.length;
  }

  return issues;
}

function buildProjectPullRequestPerson(input: {
  login?: string | null;
  url?: string | null;
  name?: string | null;
  avatarUrl?: string | null;
}): {
  name: string;
  handle: string;
  profileUrl: string;
  avatarUrl?: string;
} {
  const normalizedLogin = normalizeGitHubUsername(input.login) ?? 'unknown';
  const displayName =
    typeof input.name === 'string' && input.name.trim() ? input.name.trim() : normalizedLogin;
  const profileUrl =
    typeof input.url === 'string' && input.url.trim() ? input.url.trim() : `https://github.com/${normalizedLogin}`;
  const avatarUrl = typeof input.avatarUrl === 'string' && input.avatarUrl.trim() ? input.avatarUrl.trim() : undefined;

  return {
    name: displayName,
    handle: `@${normalizedLogin}`,
    profileUrl,
    ...(avatarUrl ? { avatarUrl } : {})
  };
}

function normalizeProjectPullRequestLabels(
  nodes: Array<{
    name?: string | null;
    color?: string | null;
  } | null> | null | undefined
): GitHubIssueLabelRecord[] {
  if (!Array.isArray(nodes)) {
    return [];
  }

  const seen = new Set<string>();
  const labels: GitHubIssueLabelRecord[] = [];

  for (const entry of nodes) {
    const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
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
      ...(normalizeHexColor(entry?.color) ? { color: normalizeHexColor(entry?.color) } : {})
    });
  }

  return labels;
}

function summarizeGitHubPullRequestReviewsFromEntries(
  entries: Array<{
    state?: string | null;
    authorLogin?: string | null;
  }>
): GitHubProjectPullRequestReviewSummary {
  const latestStateByReviewer = new Map<string, 'APPROVED' | 'CHANGES_REQUESTED'>();
  let anonymousApprovals = 0;
  let anonymousChangesRequested = 0;

  for (const entry of entries) {
    const state = typeof entry.state === 'string' ? entry.state.trim().toUpperCase() : '';
    const authorLogin = normalizeGitHubUsername(entry.authorLogin);

    if (state === 'APPROVED') {
      if (authorLogin) {
        latestStateByReviewer.set(authorLogin, 'APPROVED');
      } else {
        anonymousApprovals += 1;
      }
      continue;
    }

    if (state === 'CHANGES_REQUESTED') {
      if (authorLogin) {
        latestStateByReviewer.set(authorLogin, 'CHANGES_REQUESTED');
      } else {
        anonymousChangesRequested += 1;
      }
      continue;
    }

    if (state === 'DISMISSED' && authorLogin) {
      latestStateByReviewer.delete(authorLogin);
    }
  }

  let approvals = anonymousApprovals;
  let changesRequested = anonymousChangesRequested;

  for (const state of latestStateByReviewer.values()) {
    if (state === 'APPROVED') {
      approvals += 1;
    } else if (state === 'CHANGES_REQUESTED') {
      changesRequested += 1;
    }
  }

  return {
    approvals,
    changesRequested
  };
}

function summarizeGitHubPullRequestReviewNodes(
  nodes: Array<{
    state?: string | null;
    author?: {
      login?: string | null;
    } | null;
  } | null> | null | undefined
): GitHubProjectPullRequestReviewSummary {
  const entries = (nodes ?? []).map((node) => ({
    state: node?.state ?? undefined,
    authorLogin: node?.author?.login ?? undefined
  }));

  return summarizeGitHubPullRequestReviewsFromEntries(entries);
}

async function listGitHubPullRequestReviewSummary(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number
): Promise<GitHubProjectPullRequestReviewSummary> {
  const entries: Array<{
    state?: string | null;
    authorLogin?: string | null;
  }> = [];

  for await (const response of octokit.paginate.iterator(octokit.rest.pulls.listReviews, {
    owner: repository.owner,
    repo: repository.repo,
    pull_number: pullRequestNumber,
    per_page: 100,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  })) {
    for (const review of response.data) {
      entries.push({
        state: review.state ?? undefined,
        authorLogin: review.user?.login ?? undefined
      });
    }
  }

  return summarizeGitHubPullRequestReviewsFromEntries(entries);
}

type LinkedPaperclipIssueForPullRequest = {
  paperclipIssueId: string;
  paperclipIssueKey?: string;
};

function buildProjectPullRequestScopeCacheKey(
  params: {
    companyId: string;
    projectId: string;
    repositoryUrl: string;
  }
): string {
  return `${params.companyId}:${params.projectId}:${getNormalizedMappingRepositoryUrl({
    repositoryUrl: params.repositoryUrl
  })}`;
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

function buildRepositoryPullRequestCompareCacheKey(
  repository: ParsedRepositoryReference,
  baseBranch: string,
  headBranch: string,
  headRepositoryOwner?: string
): string {
  const normalizedBaseBranch = baseBranch.trim();
  const normalizedHeadBranch = headBranch.trim();
  const normalizedHeadRepositoryOwner =
    typeof headRepositoryOwner === 'string' && headRepositoryOwner.trim()
      ? headRepositoryOwner.trim()
      : repository.owner;
  const compareHeadRef =
    normalizedHeadRepositoryOwner.toLowerCase() === repository.owner.toLowerCase()
      ? normalizedHeadBranch
      : `${normalizedHeadRepositoryOwner}:${normalizedHeadBranch}`;

  return `${buildRepositoryPullRequestCollectionCacheKey(repository, 'compare')}:${encodeURIComponent(`${normalizedBaseBranch}...${compareHeadRef}`)}`;
}

function buildProjectPullRequestPageCacheKey(
  scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>,
  filter: ProjectPullRequestFilter,
  pageIndex: number,
  cursor?: string
): string {
  return `${buildProjectPullRequestScopeCacheKey({
    companyId: scope.companyId,
    projectId: scope.projectId,
    repositoryUrl: scope.repository.url
  })}:page:${filter}:${pageIndex}:${cursor ?? ''}`;
}

function buildProjectPullRequestDetailCacheKey(
  scope: ResolvedProjectPullRequestScope,
  pullRequestNumber: number
): string {
  return `${buildProjectPullRequestScopeCacheKey({
    companyId: scope.companyId,
    projectId: scope.projectId,
    repositoryUrl: scope.repository.url
  })}:detail:${pullRequestNumber}`;
}

function buildProjectPullRequestSummaryRecordCacheKey(
  scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>,
  pullRequestNumber: number
): string {
  return `${buildProjectPullRequestScopeCacheKey({
    companyId: scope.companyId,
    projectId: scope.projectId,
    repositoryUrl: scope.repository.url
  })}:summary-record:${Math.max(1, Math.floor(pullRequestNumber))}`;
}

function invalidateProjectPullRequestCaches(scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>): void {
  const cacheKeyPrefix = `${buildProjectPullRequestScopeCacheKey({
    companyId: scope.companyId,
    projectId: scope.projectId,
    repositoryUrl: scope.repository.url
  })}:`;
  const repositoryCacheKeyPrefix = `${buildRepositoryPullRequestCacheScopeKey(scope.repository)}:`;

  for (const cache of [
    activeProjectPullRequestPageCache,
    activeProjectPullRequestSummaryCache,
    activeProjectPullRequestSummaryRecordCache,
    activeProjectPullRequestDetailCache,
    activeProjectPullRequestIssueLookupCache
  ]) {
    for (const key of cache.keys()) {
      if (key.startsWith(cacheKeyPrefix)) {
        cache.delete(key);
      }
    }
  }

  for (const cache of [
    activeProjectPullRequestCountCache,
    activeProjectPullRequestMetricsCache,
    activeGitHubPullRequestBehindCountCache,
    activeGitHubPullRequestStatusSnapshotCache,
    activeGitHubPullRequestReviewSummaryCache,
    activeGitHubPullRequestReviewThreadSummaryCache
  ]) {
    for (const key of cache.keys()) {
      if (key.startsWith(repositoryCacheKeyPrefix)) {
        cache.delete(key);
      }
    }
  }

  for (const key of activeProjectPullRequestSummaryPromiseCache.keys()) {
    if (key.startsWith(cacheKeyPrefix)) {
      activeProjectPullRequestSummaryPromiseCache.delete(key);
    }
  }

  for (const promiseCache of [
    activeProjectPullRequestCountPromiseCache,
    activeProjectPullRequestMetricsPromiseCache,
    activeGitHubPullRequestBehindCountPromiseCache,
    activeGitHubPullRequestStatusSnapshotPromiseCache,
    activeGitHubPullRequestReviewSummaryPromiseCache,
    activeGitHubPullRequestReviewThreadSummaryPromiseCache
  ]) {
    for (const key of promiseCache.keys()) {
      if (key.startsWith(repositoryCacheKeyPrefix)) {
        promiseCache.delete(key);
      }
    }
  }
}

async function getGitHubPullRequestBehindCount(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  options: {
    baseBranch?: string | null;
    headBranch?: string | null;
    headRepositoryOwner?: string | null;
  }
): Promise<number | null> {
  const baseBranch = typeof options.baseBranch === 'string' ? options.baseBranch.trim() : '';
  const headBranch = typeof options.headBranch === 'string' ? options.headBranch.trim() : '';
  if (!baseBranch || !headBranch) {
    return null;
  }

  const headRepositoryOwner =
    typeof options.headRepositoryOwner === 'string' && options.headRepositoryOwner.trim()
      ? options.headRepositoryOwner.trim()
      : repository.owner;
  const compareHeadRef =
    headRepositoryOwner.toLowerCase() === repository.owner.toLowerCase()
      ? headBranch
      : `${headRepositoryOwner}:${headBranch}`;
  const cacheKey = buildRepositoryPullRequestCompareCacheKey(repository, baseBranch, headBranch, headRepositoryOwner);
  const cachedBehindCountEntry = getFreshCacheEntry(activeGitHubPullRequestBehindCountCache, cacheKey);
  if (cachedBehindCountEntry) {
    return cachedBehindCountEntry.value;
  }

  const inFlightBehindCount = activeGitHubPullRequestBehindCountPromiseCache.get(cacheKey);
  if (inFlightBehindCount) {
    return inFlightBehindCount;
  }

  const loadBehindCountPromise = (async () => {
    try {
      const response = await octokit.request('GET /repos/{owner}/{repo}/compare/{basehead}', {
        owner: repository.owner,
        repo: repository.repo,
        basehead: `${baseBranch}...${compareHeadRef}`
      });
      const behindBy = response.data?.behind_by;
      return setCacheValue(
        activeGitHubPullRequestBehindCountCache,
        cacheKey,
        typeof behindBy === 'number' && behindBy >= 0 ? Math.floor(behindBy) : null,
        PROJECT_PULL_REQUEST_BRANCH_COMPARE_CACHE_TTL_MS
      );
    } catch {
      return setCacheValue(
        activeGitHubPullRequestBehindCountCache,
        cacheKey,
        null,
        PROJECT_PULL_REQUEST_BRANCH_COMPARE_CACHE_TTL_MS
      );
    }
  })();
  activeGitHubPullRequestBehindCountPromiseCache.set(cacheKey, loadBehindCountPromise);

  try {
    return await loadBehindCountPromise;
  } finally {
    if (activeGitHubPullRequestBehindCountPromiseCache.get(cacheKey) === loadBehindCountPromise) {
      activeGitHubPullRequestBehindCountPromiseCache.delete(cacheKey);
    }
  }
}

function cacheGitHubPullRequestReviewSummary(
  repository: ParsedRepositoryReference,
  pullRequestNumber: number,
  summary: GitHubProjectPullRequestReviewSummary
): GitHubProjectPullRequestReviewSummary {
  return setCacheValue(
    activeGitHubPullRequestReviewSummaryCache,
    buildRepositoryPullRequestRecordCacheKey(repository, pullRequestNumber, 'review-summary'),
    summary,
    PROJECT_PULL_REQUEST_GITHUB_INSIGHT_CACHE_TTL_MS
  );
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

async function getOrLoadCachedGitHubPullRequestReviewSummary(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number,
  inlineSummary?: GitHubProjectPullRequestReviewSummary | null
): Promise<GitHubProjectPullRequestReviewSummary> {
  const cacheKey = buildRepositoryPullRequestRecordCacheKey(repository, pullRequestNumber, 'review-summary');
  const cachedSummary = getFreshCacheValue(activeGitHubPullRequestReviewSummaryCache, cacheKey);
  if (cachedSummary) {
    return cachedSummary;
  }

  if (inlineSummary) {
    return cacheGitHubPullRequestReviewSummary(repository, pullRequestNumber, inlineSummary);
  }

  const inFlightSummary = activeGitHubPullRequestReviewSummaryPromiseCache.get(cacheKey);
  if (inFlightSummary) {
    return inFlightSummary;
  }

  const loadSummaryPromise = (async () =>
    cacheGitHubPullRequestReviewSummary(
      repository,
      pullRequestNumber,
      await listGitHubPullRequestReviewSummary(octokit, repository, pullRequestNumber)
    ))();
  activeGitHubPullRequestReviewSummaryPromiseCache.set(cacheKey, loadSummaryPromise);

  try {
    return await loadSummaryPromise;
  } finally {
    if (activeGitHubPullRequestReviewSummaryPromiseCache.get(cacheKey) === loadSummaryPromise) {
      activeGitHubPullRequestReviewSummaryPromiseCache.delete(cacheKey);
    }
  }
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

function getProjectPullRequestNumbersForFilter(
  metrics: CachedProjectPullRequestMetrics,
  filter: Exclude<ProjectPullRequestFilter, 'all'>
): number[] {
  switch (filter) {
    case 'mergeable':
      return metrics.mergeablePullRequestNumbers;
    case 'reviewable':
      return metrics.reviewablePullRequestNumbers;
    case 'failing':
      return metrics.failingPullRequestNumbers;
  }
}

function cacheProjectPullRequestSummaryRecords(
  scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>,
  pullRequests: Record<string, unknown>[],
  ttlMs = PROJECT_PULL_REQUEST_SUMMARY_CACHE_TTL_MS
): void {
  const now = Date.now();
  for (const pullRequest of pullRequests) {
    const pullRequestNumber = getProjectPullRequestNumber(pullRequest);
    if (pullRequestNumber === null) {
      continue;
    }

    setCacheValue(
      activeProjectPullRequestSummaryRecordCache,
      buildProjectPullRequestSummaryRecordCacheKey(scope, pullRequestNumber),
      pullRequest,
      ttlMs,
      now
    );
  }
}

function selectImportedPaperclipIssueReference(
  current: {
    paperclipIssueId: string;
    paperclipIssueKey?: string;
    createdAt?: unknown;
  } | undefined,
  next: {
    paperclipIssueId: string;
    paperclipIssueKey?: string;
    createdAt?: unknown;
  }
): {
  paperclipIssueId: string;
  paperclipIssueKey?: string;
  createdAt?: unknown;
} {
  if (!current) {
    return next;
  }

  return compareImportedPaperclipIssueCreatedAt(
    {
      id: next.paperclipIssueId,
      createdAt: next.createdAt
    },
    {
      id: current.paperclipIssueId,
      createdAt: current.createdAt
    }
  ) < 0
    ? next
    : current;
}

async function buildProjectPullRequestIssueLookup(
  ctx: PluginSetupContext,
  scope: ResolvedProjectPullRequestScope
): Promise<ProjectPullRequestIssueLookup> {
  const cacheKey = `${buildProjectPullRequestScopeCacheKey({
    companyId: scope.companyId,
    projectId: scope.projectId,
    repositoryUrl: scope.repository.url
  })}:issue-lookup`;
  const cachedLookup = getFreshCacheValue(activeProjectPullRequestIssueLookupCache, cacheKey);
  if (cachedLookup) {
    return cachedLookup;
  }

  const [projectIssues, issueLinks, pullRequestLinks] = await Promise.all([
    listPaperclipIssuesForProject(ctx, scope.companyId, scope.projectId),
    listGitHubIssueLinkRecords(ctx),
    listGitHubPullRequestLinkRecords(ctx)
  ]);
  const issuesById = new Map(projectIssues.map((issue) => [issue.id, issue] as const));
  const normalizedRepositoryUrl = scope.repository.url;
  const linkedIssuesByGitHubIssueUrl = new Map<string, {
    paperclipIssueId: string;
    paperclipIssueKey?: string;
    createdAt?: unknown;
  }>();

  for (const record of issueLinks) {
    if (record.data.repositoryUrl !== normalizedRepositoryUrl) {
      continue;
    }

    if (record.data.companyId && record.data.companyId !== scope.companyId) {
      continue;
    }

    if (record.data.paperclipProjectId && record.data.paperclipProjectId !== scope.projectId) {
      continue;
    }

    const linkedIssue = issuesById.get(record.paperclipIssueId);
    linkedIssuesByGitHubIssueUrl.set(
      record.data.githubIssueUrl,
      selectImportedPaperclipIssueReference(
        linkedIssuesByGitHubIssueUrl.get(record.data.githubIssueUrl),
        {
          paperclipIssueId: record.paperclipIssueId,
          ...(linkedIssue?.identifier ? { paperclipIssueKey: linkedIssue.identifier } : {}),
          createdAt: record.createdAt
        }
      )
    );
  }

  for (const issue of projectIssues) {
    const githubIssueUrl = extractImportedGitHubIssueUrlFromDescription(issue.description);
    if (!githubIssueUrl) {
      continue;
    }

    linkedIssuesByGitHubIssueUrl.set(
      githubIssueUrl,
      selectImportedPaperclipIssueReference(
        linkedIssuesByGitHubIssueUrl.get(githubIssueUrl),
        {
          paperclipIssueId: issue.id,
          ...(issue.identifier ? { paperclipIssueKey: issue.identifier } : {}),
          createdAt: issue.createdAt
        }
      )
    );
  }

  const fallbackIssuesByPullRequestNumber = new Map<number, LinkedPaperclipIssueForPullRequest>();
  const sortedLinks = [...pullRequestLinks].sort((left, right) => {
    const rightTimestamp = Date.parse(right.updatedAt ?? right.createdAt ?? '');
    const leftTimestamp = Date.parse(left.updatedAt ?? left.createdAt ?? '');
    const safeRightTimestamp = Number.isFinite(rightTimestamp) ? rightTimestamp : 0;
    const safeLeftTimestamp = Number.isFinite(leftTimestamp) ? leftTimestamp : 0;
    return safeRightTimestamp - safeLeftTimestamp;
  });

  for (const record of sortedLinks) {
    if (record.data.repositoryUrl !== normalizedRepositoryUrl) {
      continue;
    }

    if (record.data.companyId && record.data.companyId !== scope.companyId) {
      continue;
    }

    if (record.data.paperclipProjectId && record.data.paperclipProjectId !== scope.projectId) {
      continue;
    }

    if (fallbackIssuesByPullRequestNumber.has(record.data.githubPullRequestNumber)) {
      continue;
    }

    const linkedIssue = issuesById.get(record.paperclipIssueId);
    fallbackIssuesByPullRequestNumber.set(record.data.githubPullRequestNumber, {
      paperclipIssueId: record.paperclipIssueId,
      ...(linkedIssue?.identifier ? { paperclipIssueKey: linkedIssue.identifier } : {})
    });
  }

  return setCacheValue(
    activeProjectPullRequestIssueLookupCache,
    cacheKey,
    {
      linkedIssuesByGitHubIssueUrl: new Map(
        [...linkedIssuesByGitHubIssueUrl.entries()].map(([githubIssueUrl, value]) => [
          githubIssueUrl,
          {
            paperclipIssueId: value.paperclipIssueId,
            ...(value.paperclipIssueKey ? { paperclipIssueKey: value.paperclipIssueKey } : {})
          }
        ])
      ),
      fallbackIssuesByPullRequestNumber
    },
    PROJECT_PULL_REQUEST_ISSUE_LOOKUP_CACHE_TTL_MS
  );
}

function resolveLinkedPaperclipIssueForPullRequest(
  pullRequestNumber: number,
  closingIssues: Array<{
    number: number;
    url: string;
  }>,
  issueLookup: ProjectPullRequestIssueLookup
): LinkedPaperclipIssueForPullRequest | undefined {
  for (const closingIssue of closingIssues) {
    const linkedIssue = issueLookup.linkedIssuesByGitHubIssueUrl.get(closingIssue.url);
    if (linkedIssue) {
      return linkedIssue;
    }
  }

  return issueLookup.fallbackIssuesByPullRequestNumber.get(pullRequestNumber);
}

function getProjectPullRequestStatus(
  state: 'OPEN' | 'CLOSED' | 'MERGED' | null | undefined
): 'open' | 'closed' | 'merged' {
  switch (state) {
    case 'MERGED':
      return 'merged';
    case 'CLOSED':
      return 'closed';
    default:
      return 'open';
  }
}

async function buildProjectPullRequestSummaryRecord(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  node: GitHubProjectPullRequestSummaryNode,
  issueLookup: ProjectPullRequestIssueLookup,
  pullRequestStatusCache: GitHubPullRequestStatusSnapshotCache,
  defaultBranchName?: string
): Promise<Record<string, unknown> | null> {
  if (!node || typeof node.number !== 'number' || !node.url || !node.title?.trim()) {
    return null;
  }

  const inlineReviewThreadSummary = node.reviewThreads?.pageInfo?.hasNextPage
    ? null
    : summarizeProjectPullRequestReviewThreadsFromConnection(node.reviewThreads);
  const inlineReviewSummary = node.reviews?.pageInfo?.hasNextPage
    ? null
    : summarizeGitHubPullRequestReviewNodes(node.reviews?.nodes);
  const inlineCiState = tryBuildGitHubPullRequestCiStateFromBatchNode({
    statusCheckRollup: node.statusCheckRollup
  });
  const inlineMergeability = normalizeGitHubPullRequestMergeability(node.mergeable);
  const inlineMergeStateStatus = normalizeGitHubPullRequestMergeStateStatus(node.mergeStateStatus);
  const inlineReviewDecision = normalizeGitHubPullRequestReviewDecision(node.reviewDecision);
  const [reviewThreadSummary, reviewSummary, statusSnapshot, behindBy] = await Promise.all([
    getOrLoadCachedGitHubPullRequestReviewThreadSummary(
      octokit,
      repository,
      node.number,
      inlineReviewThreadSummary
    ),
    getOrLoadCachedGitHubPullRequestReviewSummary(
      octokit,
      repository,
      node.number,
      inlineReviewSummary
    ),
    getGitHubPullRequestStatusSnapshot(octokit, repository, node.number, pullRequestStatusCache, {
      reviewThreadSummary: inlineReviewThreadSummary,
      ciState: inlineCiState,
      mergeability: inlineMergeability,
      mergeStateStatus: inlineMergeStateStatus,
      reviewDecision: inlineReviewDecision
    }),
    getGitHubPullRequestBehindCount(octokit, repository, {
      baseBranch: node.baseRefName,
      headBranch: node.headRefName,
      headRepositoryOwner: node.headRepositoryOwner?.login
    })
  ]);
  const closingIssues = normalizeProjectPullRequestClosingIssues(repository, node.closingIssuesReferences?.nodes);
  const linkedIssue = resolveLinkedPaperclipIssueForPullRequest(node.number, closingIssues, issueLookup);
  const author = buildProjectPullRequestPerson({
    login: node.author?.login,
    url: node.author?.url,
    avatarUrl: node.author?.avatarUrl
  });
  const checksStatus =
    statusSnapshot.ciState === 'green'
      ? 'passed'
      : statusSnapshot.ciState === 'red'
        ? 'failed'
        : 'pending';
  const githubMergeable = node.mergeable === 'MERGEABLE';
  const reviewable = resolveProjectPullRequestReviewable({
    checksStatus,
    copilotUnresolvedReviewThreads: reviewThreadSummary.copilotUnresolvedReviewThreads,
    githubMergeable
  });
  const mergeable = resolveProjectPullRequestMergeable({
    checksStatus,
    reviewApprovals: reviewSummary.approvals,
    reviewChangesRequested: reviewSummary.changesRequested,
    unresolvedReviewThreads: reviewThreadSummary.unresolvedReviewThreads,
    githubMergeable,
    baseBranch: node.baseRefName,
    defaultBranchName
  });
  const upToDateStatus = resolveProjectPullRequestUpToDateStatus({
    mergeStateStatus: node.mergeStateStatus,
    mergeable: node.mergeable,
    behindBy
  });

  return {
    id: node.id ?? `github-pull-request-${repository.owner}-${repository.repo}-${node.number}`,
    number: node.number,
    title: node.title.trim(),
    labels: normalizeProjectPullRequestLabels(node.labels?.nodes),
    author,
    assignees: [],
    checksStatus,
    upToDateStatus,
    githubMergeable,
    reviewable,
    reviewApprovals: reviewSummary.approvals,
    reviewChangesRequested: reviewSummary.changesRequested,
    reviewCommentCount: 0,
    unresolvedReviewThreads: reviewThreadSummary.unresolvedReviewThreads,
    copilotUnresolvedReviewThreads: reviewThreadSummary.copilotUnresolvedReviewThreads,
    commentsCount:
      typeof node.comments?.totalCount === 'number' && node.comments.totalCount >= 0
        ? Math.floor(node.comments.totalCount)
        : 0,
    createdAt: node.createdAt ?? new Date().toISOString(),
    updatedAt: node.updatedAt ?? node.createdAt ?? new Date().toISOString(),
    ...(linkedIssue?.paperclipIssueId ? { paperclipIssueId: linkedIssue.paperclipIssueId } : {}),
    ...(linkedIssue?.paperclipIssueKey ? { paperclipIssueKey: linkedIssue.paperclipIssueKey } : {}),
    mergeable,
    status: getProjectPullRequestStatus(node.state),
    githubUrl: node.url,
    checksUrl: `${node.url}/checks`,
    reviewsUrl: `${node.url}/files`,
    reviewThreadsUrl: `${node.url}/files`,
    commentsUrl: node.url,
    baseBranch: node.baseRefName ?? '',
    headBranch: node.headRefName ?? '',
    commits: typeof node.commits?.totalCount === 'number' && node.commits.totalCount >= 0 ? Math.floor(node.commits.totalCount) : 0,
    changedFiles: typeof node.changedFiles === 'number' && node.changedFiles >= 0 ? Math.floor(node.changedFiles) : 0
  };
}

async function listProjectPullRequestSummaryRecords(
  ctx: PluginSetupContext,
  octokit: Octokit,
  scope: ResolvedProjectPullRequestScope,
  options?: {
    after?: string;
    first?: number;
    collectAll?: boolean;
  }
): Promise<{
  pullRequests: Record<string, unknown>[];
  totalOpenPullRequests: number;
  defaultBranchName?: string;
  hasNextPage: boolean;
  nextCursor?: string;
}> {
  const issueLookup = await buildProjectPullRequestIssueLookup(ctx, scope);
  const pullRequestStatusCache = new Map<string, GitHubPullRequestStatusSnapshot>();
  const pullRequests: Record<string, unknown>[] = [];
  const first = Math.max(1, Math.floor(options?.first ?? PROJECT_PULL_REQUEST_PAGE_SIZE));
  let after = typeof options?.after === 'string' && options.after.trim() ? options.after.trim() : undefined;
  let totalOpenPullRequests = 0;
  let defaultBranchName: string | undefined;
  let hasNextPage = false;
  let nextCursor: string | undefined;

  do {
    const response = await octokit.graphql<GitHubProjectPullRequestsQueryResult>(
      GITHUB_PROJECT_PULL_REQUESTS_QUERY,
      {
        owner: scope.repository.owner,
        repo: scope.repository.repo,
        first,
        after
      }
    );

    const connection = response.repository?.pullRequests;
    if (typeof connection?.totalCount === 'number' && connection.totalCount >= 0) {
      totalOpenPullRequests = Math.floor(connection.totalCount);
    }
    defaultBranchName ??= normalizeOptionalString(response.repository?.defaultBranchRef?.name);

    const pageNodes = (connection?.nodes ?? []).filter((node): node is NonNullable<typeof node> => node !== null);
    const pageRecords = await mapWithConcurrency(
      pageNodes,
      PROJECT_PULL_REQUEST_SUMMARY_CONCURRENCY,
      async (node) =>
        buildProjectPullRequestSummaryRecord(
          octokit,
          scope.repository,
          node,
          issueLookup,
          pullRequestStatusCache,
          defaultBranchName
        )
    );

    pullRequests.push(...pageRecords.filter((record): record is Record<string, unknown> => Boolean(record)));
    nextCursor = getPageCursor(connection?.pageInfo);
    hasNextPage = Boolean(connection?.pageInfo?.hasNextPage && nextCursor);

    if (!options?.collectAll) {
      break;
    }

    after = nextCursor;
  } while (after);

  return {
    pullRequests: sortProjectPullRequestRecordsByUpdatedAt(pullRequests),
    totalOpenPullRequests,
    ...(defaultBranchName ? { defaultBranchName } : {}),
    hasNextPage,
    ...(nextCursor ? { nextCursor } : {})
  };
}

async function buildProjectPullRequestMetricCounts(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  node: NonNullable<NonNullable<NonNullable<GitHubProjectPullRequestMetricsQueryResult['repository']>['pullRequests']>['nodes']>[number],
  pullRequestStatusCache: GitHubPullRequestStatusSnapshotCache,
  defaultBranchName?: string
): Promise<{
  pullRequestNumber: number | null;
  mergeablePullRequests: number;
  reviewablePullRequests: number;
  failingPullRequests: number;
}> {
  if (!node || typeof node.number !== 'number') {
    return {
      pullRequestNumber: null,
      mergeablePullRequests: 0,
      reviewablePullRequests: 0,
      failingPullRequests: 0
    };
  }

  const inlineReviewThreadSummary = node.reviewThreads?.pageInfo?.hasNextPage
    ? null
    : summarizeProjectPullRequestReviewThreadsFromConnection(node.reviewThreads);
  const inlineReviewSummary = node.reviews?.pageInfo?.hasNextPage
    ? null
    : summarizeGitHubPullRequestReviewNodes(node.reviews?.nodes);
  const inlineCiState = tryBuildGitHubPullRequestCiStateFromBatchNode({
    statusCheckRollup: node.statusCheckRollup
  });
  const inlineMergeability = normalizeGitHubPullRequestMergeability(node.mergeable);
  const inlineMergeStateStatus = normalizeGitHubPullRequestMergeStateStatus(node.mergeStateStatus);
  const inlineReviewDecision = normalizeGitHubPullRequestReviewDecision(node.reviewDecision);
  const [reviewThreadSummary, reviewSummary, statusSnapshot] = await Promise.all([
    getOrLoadCachedGitHubPullRequestReviewThreadSummary(
      octokit,
      repository,
      node.number,
      inlineReviewThreadSummary
    ),
    getOrLoadCachedGitHubPullRequestReviewSummary(
      octokit,
      repository,
      node.number,
      inlineReviewSummary
    ),
    getGitHubPullRequestStatusSnapshot(octokit, repository, node.number, pullRequestStatusCache, {
      reviewThreadSummary: inlineReviewThreadSummary,
      ciState: inlineCiState,
      mergeability: inlineMergeability,
      mergeStateStatus: inlineMergeStateStatus,
      reviewDecision: inlineReviewDecision
    })
  ]);
  const checksStatus =
    statusSnapshot.ciState === 'green'
      ? 'passed'
      : statusSnapshot.ciState === 'red'
        ? 'failed'
        : 'pending';
  const githubMergeable = node.mergeable === 'MERGEABLE';
  const reviewable = resolveProjectPullRequestReviewable({
    checksStatus,
    copilotUnresolvedReviewThreads: reviewThreadSummary.copilotUnresolvedReviewThreads,
    githubMergeable
  });
  const mergeable = resolveProjectPullRequestMergeable({
    checksStatus,
    reviewApprovals: reviewSummary.approvals,
    reviewChangesRequested: reviewSummary.changesRequested,
    unresolvedReviewThreads: reviewThreadSummary.unresolvedReviewThreads,
    githubMergeable,
    baseBranch: node.baseRefName,
    defaultBranchName
  });

  return {
    pullRequestNumber: Math.floor(node.number),
    mergeablePullRequests: mergeable ? 1 : 0,
    reviewablePullRequests: reviewable ? 1 : 0,
    failingPullRequests: checksStatus === 'failed' ? 1 : 0
  };
}

async function listProjectPullRequestCount(
  octokit: Octokit,
  scope: ResolvedProjectPullRequestScope
): Promise<number> {
  const response = await octokit.graphql<GitHubProjectPullRequestCountQueryResult>(
    GITHUB_PROJECT_OPEN_PULL_REQUEST_COUNT_QUERY,
    {
      owner: scope.repository.owner,
      repo: scope.repository.repo
    }
  );

  const totalCount = response.repository?.pullRequests?.totalCount;
  return typeof totalCount === 'number' && totalCount >= 0 ? Math.floor(totalCount) : 0;
}

async function listProjectPullRequestMetrics(
  octokit: Octokit,
  scope: ResolvedProjectPullRequestScope
): Promise<CachedProjectPullRequestMetrics> {
  const pullRequestStatusCache = new Map<string, GitHubPullRequestStatusSnapshot>();
  let totalOpenPullRequests = 0;
  let defaultBranchName: string | undefined;
  let mergeablePullRequests = 0;
  let reviewablePullRequests = 0;
  let failingPullRequests = 0;
  const mergeablePullRequestNumbers: number[] = [];
  const reviewablePullRequestNumbers: number[] = [];
  const failingPullRequestNumbers: number[] = [];
  let after: string | undefined;

  do {
    const response = await octokit.graphql<GitHubProjectPullRequestMetricsQueryResult>(
      GITHUB_PROJECT_PULL_REQUEST_METRICS_QUERY,
      {
        owner: scope.repository.owner,
        repo: scope.repository.repo,
        first: PROJECT_PULL_REQUEST_METRICS_BATCH_SIZE,
        after
      }
    );

    const connection = response.repository?.pullRequests;
    if (typeof connection?.totalCount === 'number' && connection.totalCount >= 0) {
      totalOpenPullRequests = Math.floor(connection.totalCount);
    }
    defaultBranchName ??= normalizeOptionalString(response.repository?.defaultBranchRef?.name);

    const pageNodes = (connection?.nodes ?? []).filter((node): node is NonNullable<typeof node> => node !== null);
    const pageMetrics = await mapWithConcurrency(
      pageNodes,
      PROJECT_PULL_REQUEST_SUMMARY_CONCURRENCY,
      async (node) =>
        buildProjectPullRequestMetricCounts(
          octokit,
          scope.repository,
          node,
          pullRequestStatusCache,
          defaultBranchName
        )
    );

    for (const pageMetric of pageMetrics) {
      mergeablePullRequests += pageMetric.mergeablePullRequests;
      reviewablePullRequests += pageMetric.reviewablePullRequests;
      failingPullRequests += pageMetric.failingPullRequests;
      if (pageMetric.pullRequestNumber !== null && pageMetric.mergeablePullRequests > 0) {
        mergeablePullRequestNumbers.push(pageMetric.pullRequestNumber);
      }
      if (pageMetric.pullRequestNumber !== null && pageMetric.reviewablePullRequests > 0) {
        reviewablePullRequestNumbers.push(pageMetric.pullRequestNumber);
      }
      if (pageMetric.pullRequestNumber !== null && pageMetric.failingPullRequests > 0) {
        failingPullRequestNumbers.push(pageMetric.pullRequestNumber);
      }
    }

    after = getPageCursor(connection?.pageInfo);
  } while (after);

  return {
    totalOpenPullRequests,
    ...(defaultBranchName ? { defaultBranchName } : {}),
    mergeablePullRequests,
    reviewablePullRequests,
    failingPullRequests,
    mergeablePullRequestNumbers,
    reviewablePullRequestNumbers,
    failingPullRequestNumbers
  };
}

function buildProjectPullRequestMetricsCacheKey(
  scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>
): string {
  return buildRepositoryPullRequestCollectionCacheKey(scope.repository, 'metrics');
}

function buildProjectPullRequestSummaryCacheKey(
  scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>
): string {
  return `${buildProjectPullRequestScopeCacheKey({
    companyId: scope.companyId,
    projectId: scope.projectId,
    repositoryUrl: scope.repository.url
  })}:summary`;
}

function buildProjectPullRequestCountCacheKey(
  scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>
): string {
  return buildRepositoryPullRequestCollectionCacheKey(scope.repository, 'count');
}

function getCachedProjectPullRequestSummarySeed(
  scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>
): CachedProjectPullRequestPageSeed | null {
  const cachedPage = getFreshCacheValue(
    activeProjectPullRequestPageCache,
    buildProjectPullRequestPageCacheKey(scope, 'all', 0)
  );
  if (!cachedPage || cachedPage.status !== 'ready') {
    return null;
  }

  const totalOpenPullRequests =
    typeof cachedPage.totalOpenPullRequests === 'number' && cachedPage.totalOpenPullRequests >= 0
      ? Math.floor(cachedPage.totalOpenPullRequests)
      : null;
  const pullRequests = Array.isArray(cachedPage.pullRequests)
    ? cachedPage.pullRequests.filter(
        (record): record is Record<string, unknown> =>
          Boolean(record) && typeof record === 'object' && !Array.isArray(record)
      )
    : null;
  if (totalOpenPullRequests === null || !pullRequests) {
    return null;
  }

  const hasNextPage = cachedPage.hasNextPage === true;
  const nextCursor =
    typeof cachedPage.nextCursor === 'string' && cachedPage.nextCursor.trim()
      ? cachedPage.nextCursor.trim()
      : undefined;
  if (hasNextPage && !nextCursor) {
    return null;
  }

  const defaultBranchName = normalizeOptionalString(cachedPage.defaultBranchName);

  return {
    totalOpenPullRequests,
    ...(defaultBranchName ? { defaultBranchName } : {}),
    pullRequests: sortProjectPullRequestRecordsByUpdatedAt(pullRequests),
    hasNextPage,
    ...(nextCursor ? { nextCursor } : {})
  };
}

function cacheProjectPullRequestSummary(
  scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>,
  summary: {
    totalOpenPullRequests: number;
    defaultBranchName?: string;
    pullRequests: Record<string, unknown>[];
  }
): CachedProjectPullRequestSummary {
  const pullRequests = sortProjectPullRequestRecordsByUpdatedAt(summary.pullRequests);
  const metrics = buildProjectPullRequestMetrics(
    pullRequests,
    summary.totalOpenPullRequests,
    summary.defaultBranchName
  );
  cacheProjectPullRequestSummaryRecords(scope, pullRequests);
  cacheProjectPullRequestMetricsEntry(scope, metrics);

  return setCacheValue(
    activeProjectPullRequestSummaryCache,
    buildProjectPullRequestSummaryCacheKey(scope),
    {
      totalOpenPullRequests: summary.totalOpenPullRequests,
      ...(summary.defaultBranchName ? { defaultBranchName: summary.defaultBranchName } : {}),
      pullRequests,
      metrics
    },
    PROJECT_PULL_REQUEST_SUMMARY_CACHE_TTL_MS
  );
}

function cacheProjectPullRequestCount(
  scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>,
  totalOpenPullRequests: number,
  ttlMs = PROJECT_PULL_REQUEST_SUMMARY_CACHE_TTL_MS
): number {
  return setCacheValue(
    activeProjectPullRequestCountCache,
    buildProjectPullRequestCountCacheKey(scope),
    Math.max(0, Math.floor(totalOpenPullRequests)),
    ttlMs
  );
}

function cacheProjectPullRequestMetricsEntry(
  scope: Pick<ResolvedProjectPullRequestScope, 'companyId' | 'projectId' | 'repository'>,
  metrics: CachedProjectPullRequestMetrics,
  ttlMs = PROJECT_PULL_REQUEST_SUMMARY_CACHE_TTL_MS
): CachedProjectPullRequestMetrics {
  cacheProjectPullRequestCount(scope, metrics.totalOpenPullRequests, ttlMs);
  return setCacheValue(
    activeProjectPullRequestMetricsCache,
    buildProjectPullRequestMetricsCacheKey(scope),
    metrics,
    ttlMs
  );
}

async function getOrLoadCachedProjectPullRequestMetricsEntry(
  ctx: PluginSetupContext,
  scope: ResolvedProjectPullRequestScope,
  octokit?: Octokit
): Promise<CachedProjectPullRequestMetrics> {
  const summaryCacheKey = buildProjectPullRequestSummaryCacheKey(scope);
  const cachedSummary = getFreshCacheValue(activeProjectPullRequestSummaryCache, summaryCacheKey);
  if (cachedSummary) {
    return cachedSummary.metrics;
  }

  const metricsCacheKey = buildProjectPullRequestMetricsCacheKey(scope);
  const cachedMetrics = getFreshCacheValue(activeProjectPullRequestMetricsCache, metricsCacheKey);
  if (cachedMetrics) {
    return cachedMetrics;
  }

  const inFlightMetrics = activeProjectPullRequestMetricsPromiseCache.get(metricsCacheKey);
  if (inFlightMetrics) {
    return inFlightMetrics;
  }

  const loadMetricsPromise = (async () => {
    const resolvedOctokit = octokit ?? await createGitHubToolOctokit(ctx, scope.companyId);
    const metrics = await listProjectPullRequestMetrics(resolvedOctokit, scope);
    return cacheProjectPullRequestMetricsEntry(scope, metrics);
  })();

  activeProjectPullRequestMetricsPromiseCache.set(metricsCacheKey, loadMetricsPromise);

  try {
    return await loadMetricsPromise;
  } finally {
    if (activeProjectPullRequestMetricsPromiseCache.get(metricsCacheKey) === loadMetricsPromise) {
      activeProjectPullRequestMetricsPromiseCache.delete(metricsCacheKey);
    }
  }
}

async function getOrLoadCachedProjectPullRequestCount(
  ctx: PluginSetupContext,
  scope: ResolvedProjectPullRequestScope,
  octokit?: Octokit
): Promise<number> {
  const summaryCacheKey = buildProjectPullRequestSummaryCacheKey(scope);
  const cachedSummary = getFreshCacheValue(activeProjectPullRequestSummaryCache, summaryCacheKey);
  if (cachedSummary) {
    return cachedSummary.totalOpenPullRequests;
  }

  const metricsCacheKey = buildProjectPullRequestMetricsCacheKey(scope);
  const cachedMetrics = getFreshCacheValue(activeProjectPullRequestMetricsCache, metricsCacheKey);
  if (cachedMetrics) {
    return cachedMetrics.totalOpenPullRequests;
  }

  const countCacheKey = buildProjectPullRequestCountCacheKey(scope);
  const cachedCount = getFreshCacheValue(activeProjectPullRequestCountCache, countCacheKey);
  if (cachedCount !== null) {
    return cachedCount;
  }

  const cachedSummarySeed = getCachedProjectPullRequestSummarySeed(scope);
  if (cachedSummarySeed) {
    return cacheProjectPullRequestCount(scope, cachedSummarySeed.totalOpenPullRequests);
  }

  const inFlightCount = activeProjectPullRequestCountPromiseCache.get(countCacheKey);
  if (inFlightCount) {
    return inFlightCount;
  }

  const loadCountPromise = (async () => {
    const resolvedOctokit = octokit ?? await createGitHubToolOctokit(ctx, scope.companyId);
    const totalOpenPullRequests = await listProjectPullRequestCount(resolvedOctokit, scope);

    return setCacheValue(
      activeProjectPullRequestCountCache,
      countCacheKey,
      totalOpenPullRequests,
      PROJECT_PULL_REQUEST_SUMMARY_CACHE_TTL_MS
    );
  })();
  activeProjectPullRequestCountPromiseCache.set(countCacheKey, loadCountPromise);

  try {
    return await loadCountPromise;
  } finally {
    if (activeProjectPullRequestCountPromiseCache.get(countCacheKey) === loadCountPromise) {
      activeProjectPullRequestCountPromiseCache.delete(countCacheKey);
    }
  }
}

async function getOrLoadCachedProjectPullRequestMetrics(
  ctx: PluginSetupContext,
  scope: ResolvedProjectPullRequestScope,
  octokit?: Octokit
): Promise<ProjectPullRequestMetrics> {
  return getPublicProjectPullRequestMetrics(
    await getOrLoadCachedProjectPullRequestMetricsEntry(ctx, scope, octokit)
  );
}

async function listProjectPullRequestSummaryRecordsByNumbers(
  ctx: PluginSetupContext,
  octokit: Octokit,
  scope: ResolvedProjectPullRequestScope,
  pullRequestNumbers: number[]
): Promise<Record<string, unknown>[]> {
  const normalizedPullRequestNumbers = [
    ...new Set(
      pullRequestNumbers
        .map((value) => Math.floor(value))
        .filter((value) => Number.isFinite(value) && value > 0)
    )
  ];
  if (normalizedPullRequestNumbers.length === 0) {
    return [];
  }

  const query = buildGitHubProjectPullRequestsByNumberQuery(normalizedPullRequestNumbers);
  const response = await octokit.graphql<{ repository?: Record<string, GitHubProjectPullRequestSummaryNode | null> | null }>(
    query,
    {
      owner: scope.repository.owner,
      repo: scope.repository.repo
    }
  );
  const repository = response.repository && typeof response.repository === 'object'
    ? response.repository
    : {};
  const issueLookup = await buildProjectPullRequestIssueLookup(ctx, scope);
  const pullRequestStatusCache = new Map<string, GitHubPullRequestStatusSnapshot>();
  const recordsByNumber = new Map<number, Record<string, unknown>>();

  const builtRecords = await mapWithConcurrency(
    normalizedPullRequestNumbers,
    PROJECT_PULL_REQUEST_SUMMARY_CONCURRENCY,
    async (pullRequestNumber) => {
      const node = repository[buildGitHubProjectPullRequestByNumberAlias(pullRequestNumber)];
      if (!node) {
        return null;
      }

      const record = await buildProjectPullRequestSummaryRecord(
        octokit,
        scope.repository,
        node,
        issueLookup,
        pullRequestStatusCache
      );
      if (!record) {
        return null;
      }

      return {
        pullRequestNumber,
        record
      };
    }
  );

  for (const builtRecord of builtRecords) {
    if (!builtRecord) {
      continue;
    }

    recordsByNumber.set(builtRecord.pullRequestNumber, builtRecord.record);
  }

  return normalizedPullRequestNumbers
    .map((pullRequestNumber) => recordsByNumber.get(pullRequestNumber))
    .filter((record): record is Record<string, unknown> => Boolean(record));
}

async function getOrLoadProjectPullRequestSummaryRecordsForNumbers(
  ctx: PluginSetupContext,
  scope: ResolvedProjectPullRequestScope,
  pullRequestNumbers: number[],
  octokit?: Octokit
): Promise<Record<string, unknown>[]> {
  const normalizedPullRequestNumbers = [
    ...new Set(
      pullRequestNumbers
        .map((value) => Math.floor(value))
        .filter((value) => Number.isFinite(value) && value > 0)
    )
  ];
  if (normalizedPullRequestNumbers.length === 0) {
    return [];
  }

  const cachedSummary = getFreshCacheValue(
    activeProjectPullRequestSummaryCache,
    buildProjectPullRequestSummaryCacheKey(scope)
  );
  const summaryRecordsByNumber = cachedSummary
    ? new Map(
        cachedSummary.pullRequests
          .map((pullRequest) => {
            const pullRequestNumber = getProjectPullRequestNumber(pullRequest);
            return pullRequestNumber === null ? null : [pullRequestNumber, pullRequest] as const;
          })
          .filter((entry): entry is readonly [number, Record<string, unknown>] => Boolean(entry))
      )
    : null;

  const recordsByNumber = new Map<number, Record<string, unknown>>();
  for (const pullRequestNumber of normalizedPullRequestNumbers) {
    const cachedSummaryRecord = summaryRecordsByNumber?.get(pullRequestNumber);
    if (cachedSummaryRecord) {
      recordsByNumber.set(pullRequestNumber, cachedSummaryRecord);
      continue;
    }

    const cachedRecord = getFreshCacheValue(
      activeProjectPullRequestSummaryRecordCache,
      buildProjectPullRequestSummaryRecordCacheKey(scope, pullRequestNumber)
    );
    if (cachedRecord) {
      recordsByNumber.set(pullRequestNumber, cachedRecord);
    }
  }

  const missingPullRequestNumbers = normalizedPullRequestNumbers.filter((pullRequestNumber) => !recordsByNumber.has(pullRequestNumber));
  if (missingPullRequestNumbers.length > 0) {
    const resolvedOctokit = octokit ?? await createGitHubToolOctokit(ctx, scope.companyId);
    const loadedRecords = await listProjectPullRequestSummaryRecordsByNumbers(
      ctx,
      resolvedOctokit,
      scope,
      missingPullRequestNumbers
    );
    cacheProjectPullRequestSummaryRecords(scope, loadedRecords);

    for (const loadedRecord of loadedRecords) {
      const pullRequestNumber = getProjectPullRequestNumber(loadedRecord);
      if (pullRequestNumber === null) {
        continue;
      }

      recordsByNumber.set(pullRequestNumber, loadedRecord);
    }
  }

  return normalizedPullRequestNumbers
    .map((pullRequestNumber) => recordsByNumber.get(pullRequestNumber))
    .filter((record): record is Record<string, unknown> => Boolean(record));
}

async function getOrLoadCachedProjectPullRequestSummary(
  ctx: PluginSetupContext,
  scope: ResolvedProjectPullRequestScope,
  octokit?: Octokit
): Promise<CachedProjectPullRequestSummary> {
  const cacheKey = buildProjectPullRequestSummaryCacheKey(scope);
  const cachedSummary = getFreshCacheValue(activeProjectPullRequestSummaryCache, cacheKey);
  if (cachedSummary) {
    return cachedSummary;
  }

  const inFlightSummary = activeProjectPullRequestSummaryPromiseCache.get(cacheKey);
  if (inFlightSummary) {
    return inFlightSummary;
  }

  const loadSummaryPromise = (async () => {
    const cachedSummarySeed = getCachedProjectPullRequestSummarySeed(scope);
    if (cachedSummarySeed && !cachedSummarySeed.hasNextPage) {
      return cacheProjectPullRequestSummary(scope, {
        totalOpenPullRequests: cachedSummarySeed.totalOpenPullRequests,
        ...(cachedSummarySeed.defaultBranchName ? { defaultBranchName: cachedSummarySeed.defaultBranchName } : {}),
        pullRequests: cachedSummarySeed.pullRequests
      });
    }

    const resolvedOctokit = octokit ?? await createGitHubToolOctokit(ctx, scope.companyId);
    const remainingSummary = await listProjectPullRequestSummaryRecords(ctx, resolvedOctokit, scope, {
      collectAll: true,
      first: PROJECT_PULL_REQUEST_SUMMARY_BATCH_SIZE,
      ...(cachedSummarySeed?.nextCursor ? { after: cachedSummarySeed.nextCursor } : {})
    });
    const completeSummary = cachedSummarySeed
      ? {
          totalOpenPullRequests: Math.max(
            cachedSummarySeed.totalOpenPullRequests,
            remainingSummary.totalOpenPullRequests
          ),
          defaultBranchName: cachedSummarySeed.defaultBranchName ?? remainingSummary.defaultBranchName,
          pullRequests: [...cachedSummarySeed.pullRequests, ...remainingSummary.pullRequests]
        }
      : {
          totalOpenPullRequests: remainingSummary.totalOpenPullRequests,
          ...(remainingSummary.defaultBranchName ? { defaultBranchName: remainingSummary.defaultBranchName } : {}),
          pullRequests: remainingSummary.pullRequests
        };

    return cacheProjectPullRequestSummary(scope, completeSummary);
  })();

  activeProjectPullRequestSummaryPromiseCache.set(cacheKey, loadSummaryPromise);

  try {
    return await loadSummaryPromise;
  } finally {
    if (activeProjectPullRequestSummaryPromiseCache.get(cacheKey) === loadSummaryPromise) {
      activeProjectPullRequestSummaryPromiseCache.delete(cacheKey);
    }
  }
}

function buildPaperclipIssueDescriptionFromPullRequest(params: {
  repository: ParsedRepositoryReference;
  pullRequestNumber: number;
  pullRequestUrl: string;
  body?: string | null;
}): string {
  const importLine =
    `Imported from GitHub pull request [#${params.pullRequestNumber}](${params.pullRequestUrl})`
    + ` in ${formatRepositoryLabel(params.repository)}.`;
  const body = typeof params.body === 'string' ? params.body.trim() : '';
  return body ? `${importLine}\n\n${body}` : importLine;
}

interface ResolvedProjectPullRequestScope {
  companyId: string;
  projectId: string;
  projectLabel: string;
  mapping: RepositoryMapping;
  repository: ParsedRepositoryReference;
  mappingCount: number;
}

async function requireProjectPullRequestScope(
  ctx: PluginSetupContext,
  input: Record<string, unknown>,
  resolvedProjectMappings?: RepositoryMapping[]
): Promise<ResolvedProjectPullRequestScope> {
  const companyId = normalizeCompanyId(input.companyId);
  const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : undefined;

  if (!companyId || !projectId) {
    throw new Error('A company id and project id are required to load project pull requests.');
  }

  const mappings =
    resolvedProjectMappings
    ?? await resolveProjectScopedMappings(
      ctx,
      normalizeSettings(await ctx.state.get(SETTINGS_SCOPE)).mappings,
      {
        companyId,
        projectId
      }
    );
  if (mappings.length === 0) {
    throw new Error('No saved GitHub repository mapping matches this Paperclip project.');
  }

  const requestedRepositoryUrl =
    typeof input.repositoryUrl === 'string' && input.repositoryUrl.trim()
      ? getNormalizedMappingRepositoryUrl({
          repositoryUrl: input.repositoryUrl
        })
      : undefined;
  const sortedMappings = [...mappings].sort((left, right) =>
    getNormalizedMappingRepositoryUrl(left).localeCompare(getNormalizedMappingRepositoryUrl(right))
  );
  const mapping = requestedRepositoryUrl
    ? sortedMappings.find((entry) => getNormalizedMappingRepositoryUrl(entry) === requestedRepositoryUrl)
    : sortedMappings[0];

  if (!mapping) {
    throw new Error('This Paperclip project is not mapped to the requested GitHub repository.');
  }

  return {
    companyId,
    projectId,
    projectLabel: mapping.paperclipProjectName.trim() || 'Project',
    mapping,
    repository: requireRepositoryReference(mapping.repositoryUrl),
    mappingCount: sortedMappings.length
  };
}

async function buildProjectPullRequestsPageData(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const filter = normalizeProjectPullRequestFilter(input.filter);
  const pageIndex = normalizeProjectPullRequestPageIndex(input.pageIndex);
  const cursor = typeof input.cursor === 'string' && input.cursor.trim() ? input.cursor.trim() : undefined;
  const companyId = normalizeCompanyId(input.companyId);
  const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : null;

  if (!companyId || !projectId) {
    return {
      status: 'missing_project',
      projectId,
      projectLabel: 'Project',
      repositoryLabel: '',
      repositoryUrl: '',
      repositoryDescription: '',
      filter,
      pageIndex: 0,
      pageSize: PROJECT_PULL_REQUEST_PAGE_SIZE,
      hasNextPage: false,
      hasPreviousPage: false,
      totalFilteredPullRequests: 0,
      pullRequests: [],
      message: 'Open this page from a mapped Paperclip project.'
    };
  }

  const settings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const projectMappings = await resolveProjectScopedMappings(ctx, settings.mappings, {
    companyId,
    projectId
  });
  if (projectMappings.length === 0) {
    return {
      status: 'unmapped',
      projectId,
      projectLabel: 'Project',
      repositoryLabel: '',
      repositoryUrl: '',
      repositoryDescription: '',
      filter,
      pageIndex: 0,
      pageSize: PROJECT_PULL_REQUEST_PAGE_SIZE,
      hasNextPage: false,
      hasPreviousPage: false,
      totalFilteredPullRequests: 0,
      pullRequests: [],
      message: 'No GitHub repository is mapped to this project yet.'
    };
  }

  const scope = await requireProjectPullRequestScope(ctx, input, projectMappings);
  const config = await getResolvedConfig(ctx, scope.companyId);
  if (!hasConfiguredGithubToken(settings, config, scope.companyId)) {
    return {
      status: 'missing_token',
      projectId,
      projectLabel: scope.projectLabel,
      repositoryLabel: formatRepositoryLabel(scope.repository),
      repositoryUrl: scope.repository.url,
      repositoryDescription: '',
      filter,
      pageIndex: 0,
      pageSize: PROJECT_PULL_REQUEST_PAGE_SIZE,
      hasNextPage: false,
      hasPreviousPage: false,
      totalFilteredPullRequests: 0,
      pullRequests: [],
      message: 'Configure a GitHub token before opening pull requests.'
    };
  }

  try {
    const octokit = await createGitHubToolOctokit(ctx, scope.companyId);
    const pageCacheKey = buildProjectPullRequestPageCacheKey(scope, filter, pageIndex, cursor);
    const cachedPage = getFreshCacheValue(activeProjectPullRequestPageCache, pageCacheKey);
    if (cachedPage) {
      return cachedPage;
    }

    if (filter !== 'all') {
      const metrics = await getOrLoadCachedProjectPullRequestMetricsEntry(ctx, scope, octokit);
      const filteredPullRequestNumbers = getProjectPullRequestNumbersForFilter(metrics, filter);
      const page = sliceProjectPullRequestNumbers(filteredPullRequestNumbers, pageIndex, PROJECT_PULL_REQUEST_PAGE_SIZE);
      const pullRequests = sortProjectPullRequestRecordsByUpdatedAt(
        await getOrLoadProjectPullRequestSummaryRecordsForNumbers(
          ctx,
          scope,
          page.pullRequestNumbers,
          octokit
        )
      );
      const tokenPermissionAudit = await getOrLoadGitHubRepositoryTokenCapabilityAudit(octokit, scope.repository, {
        samplePullRequestNumber: pullRequests[0] ? getProjectPullRequestNumber(pullRequests[0]) ?? undefined : undefined
      });
      cacheProjectPullRequestCount(scope, metrics.totalOpenPullRequests);

      return setCacheValue(
        activeProjectPullRequestPageCache,
        pageCacheKey,
        {
          status: 'ready',
          projectId,
          projectLabel: scope.projectLabel,
          repositoryLabel: formatRepositoryLabel(scope.repository),
          repositoryUrl: scope.repository.url,
          repositoryDescription: '',
          ...(metrics.defaultBranchName ? { defaultBranchName: metrics.defaultBranchName } : {}),
          filter,
          pageIndex: page.pageIndex,
          pageSize: PROJECT_PULL_REQUEST_PAGE_SIZE,
          hasNextPage: page.hasNextPage,
          hasPreviousPage: page.hasPreviousPage,
          totalFilteredPullRequests: filteredPullRequestNumbers.length,
          totalOpenPullRequests: metrics.totalOpenPullRequests,
          pullRequests,
          tokenPermissionAudit
        },
        PROJECT_PULL_REQUEST_PAGE_CACHE_TTL_MS
      );
    }

    const cachedFullSummary = getFreshCacheValue(
      activeProjectPullRequestSummaryCache,
      buildProjectPullRequestSummaryCacheKey(scope)
    );
    if (cachedFullSummary) {
      cacheProjectPullRequestCount(scope, cachedFullSummary.totalOpenPullRequests);
      const page = sliceProjectPullRequestRecords(
        cachedFullSummary.pullRequests,
        pageIndex,
        PROJECT_PULL_REQUEST_PAGE_SIZE
      );
      const tokenPermissionAudit = await getOrLoadGitHubRepositoryTokenCapabilityAudit(octokit, scope.repository, {
        samplePullRequestNumber: page.pullRequests[0] ? getProjectPullRequestNumber(page.pullRequests[0]) ?? undefined : undefined
      });

      return setCacheValue(
        activeProjectPullRequestPageCache,
        pageCacheKey,
        {
          status: 'ready',
          projectId,
          projectLabel: scope.projectLabel,
          repositoryLabel: formatRepositoryLabel(scope.repository),
          repositoryUrl: scope.repository.url,
          repositoryDescription: '',
          ...(cachedFullSummary.defaultBranchName ? { defaultBranchName: cachedFullSummary.defaultBranchName } : {}),
          filter,
          pageIndex: page.pageIndex,
          pageSize: PROJECT_PULL_REQUEST_PAGE_SIZE,
          hasNextPage: page.hasNextPage,
          hasPreviousPage: page.hasPreviousPage,
          totalFilteredPullRequests: cachedFullSummary.totalOpenPullRequests,
          totalOpenPullRequests: cachedFullSummary.totalOpenPullRequests,
          pullRequests: page.pullRequests,
          tokenPermissionAudit
        },
        PROJECT_PULL_REQUEST_PAGE_CACHE_TTL_MS
      );
    }

    const summary = await listProjectPullRequestSummaryRecords(ctx, octokit, scope, {
      after: cursor,
      first: PROJECT_PULL_REQUEST_PAGE_SIZE
    });
    cacheProjectPullRequestCount(scope, summary.totalOpenPullRequests);
    cacheProjectPullRequestSummaryRecords(scope, summary.pullRequests, PROJECT_PULL_REQUEST_PAGE_CACHE_TTL_MS);
    if (pageIndex === 0 && !summary.hasNextPage) {
      cacheProjectPullRequestSummary(scope, {
        totalOpenPullRequests: summary.totalOpenPullRequests,
        ...(summary.defaultBranchName ? { defaultBranchName: summary.defaultBranchName } : {}),
        pullRequests: summary.pullRequests
      });
    }
    const tokenPermissionAudit = await getOrLoadGitHubRepositoryTokenCapabilityAudit(octokit, scope.repository, {
      samplePullRequestNumber: summary.pullRequests[0] ? getProjectPullRequestNumber(summary.pullRequests[0]) ?? undefined : undefined
    });

    return setCacheValue(
      activeProjectPullRequestPageCache,
      pageCacheKey,
      {
        status: 'ready',
        projectId,
        projectLabel: scope.projectLabel,
        repositoryLabel: formatRepositoryLabel(scope.repository),
        repositoryUrl: scope.repository.url,
        repositoryDescription: '',
        ...(summary.defaultBranchName ? { defaultBranchName: summary.defaultBranchName } : {}),
        filter,
        pageIndex,
        pageSize: PROJECT_PULL_REQUEST_PAGE_SIZE,
        hasNextPage: summary.hasNextPage,
        hasPreviousPage: pageIndex > 0,
        totalFilteredPullRequests: summary.totalOpenPullRequests,
        totalOpenPullRequests: summary.totalOpenPullRequests,
        ...(summary.nextCursor ? { nextCursor: summary.nextCursor } : {}),
        pullRequests: summary.pullRequests,
        tokenPermissionAudit
      },
      PROJECT_PULL_REQUEST_PAGE_CACHE_TTL_MS
    );
  } catch (error) {
    return {
      status: 'error',
      projectId,
      projectLabel: scope.projectLabel,
      repositoryLabel: formatRepositoryLabel(scope.repository),
      repositoryUrl: scope.repository.url,
      repositoryDescription: '',
      filter,
      pageIndex,
      pageSize: PROJECT_PULL_REQUEST_PAGE_SIZE,
      hasNextPage: false,
      hasPreviousPage: pageIndex > 0,
      totalFilteredPullRequests: 0,
      pullRequests: [],
      message: getErrorMessage(error)
    };
  }
}

async function buildProjectPullRequestMetricsData(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const companyId = normalizeCompanyId(input.companyId);
  const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : null;

  if (!companyId || !projectId) {
    return {
      status: 'missing_project',
      projectId,
      totalOpenPullRequests: 0,
      mergeablePullRequests: 0,
      reviewablePullRequests: 0,
      failingPullRequests: 0
    };
  }

  const settings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const projectMappings = await resolveProjectScopedMappings(ctx, settings.mappings, {
    companyId,
    projectId
  });
  if (projectMappings.length === 0) {
    return {
      status: 'unmapped',
      projectId,
      totalOpenPullRequests: 0,
      mergeablePullRequests: 0,
      reviewablePullRequests: 0,
      failingPullRequests: 0
    };
  }

  const config = await getResolvedConfig(ctx, companyId);
  if (!hasConfiguredGithubToken(settings, config, companyId)) {
    return {
      status: 'missing_token',
      projectId,
      totalOpenPullRequests: 0,
      mergeablePullRequests: 0,
      reviewablePullRequests: 0,
      failingPullRequests: 0
    };
  }

  try {
    const scope = await requireProjectPullRequestScope(ctx, input, projectMappings);
    const metrics = await getOrLoadCachedProjectPullRequestMetrics(ctx, scope);
    return {
      status: 'ready',
      projectId,
      ...metrics
    };
  } catch (error) {
    return {
      status: 'error',
      projectId,
      message: getErrorMessage(error)
    };
  }
}

async function buildProjectPullRequestCountData(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const companyId = normalizeCompanyId(input.companyId);
  const projectId = typeof input.projectId === 'string' && input.projectId.trim() ? input.projectId.trim() : null;

  if (!companyId || !projectId) {
    return {
      status: 'missing_project',
      projectId,
      totalOpenPullRequests: 0
    };
  }

  const settings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const projectMappings = await resolveProjectScopedMappings(ctx, settings.mappings, {
    companyId,
    projectId
  });
  if (projectMappings.length === 0) {
    return {
      status: 'unmapped',
      projectId,
      totalOpenPullRequests: 0
    };
  }

  const config = await getResolvedConfig(ctx, companyId);
  if (!hasConfiguredGithubToken(settings, config, companyId)) {
    return {
      status: 'missing_token',
      projectId,
      totalOpenPullRequests: 0
    };
  }

  try {
    const scope = await requireProjectPullRequestScope(ctx, input, projectMappings);
    const totalOpenPullRequests = await getOrLoadCachedProjectPullRequestCount(ctx, scope);
    return {
      status: 'ready',
      projectId,
      totalOpenPullRequests
    };
  } catch (error) {
    return {
      status: 'error',
      projectId,
      totalOpenPullRequests: 0,
      message: getErrorMessage(error)
    };
  }
}

/**
 * Paperclip 2026.720 routes agent tool discovery through the MCP tool gateway, whose policy
 * evaluation ends in `deny_default` (`server/src/services/tool-access-policy.ts:1275`) when no
 * profile, grant or allow policy matches. Plugin tools carry no connection or catalog id
 * (`server/src/services/tool-gateway.ts:842`), so only a `tool_name` (or `risk_level`) profile
 * entry — or a profile with `defaultAction: "allow"` — can make them visible to an agent.
 *
 * This read-only probe reports how many `paperclip-github-plugin:*` tool names **one sampled
 * agent** of the company can currently see, so the settings page can warn about a company that
 * never got a tool profile. It is deliberately a single-agent sample: the effective-profile route
 * is per agent, and agent-scoped bindings win over company-scoped ones, so the result describes
 * `checkedAgentId` and not every agent in the company. Consumers must present it that way.
 * It is best-effort: hosts without the route, without board access, or that refuse the call are
 * reported as unavailable rather than as an error.
 */
type AgentToolAccessStatus = 'ready' | 'unavailable' | 'no_agents' | 'not_checked';

interface AgentToolAccessSummary {
  status: AgentToolAccessStatus;
  /**
   * Count of GitHub Sync tool names the sampled agent can see, or null when it could not be
   * determined. Because agent-scoped bindings override company-scoped ones, this is a sample of
   * `checkedAgentId`, not a company-wide guarantee.
   */
  toolsVisibleToAgents: number | null;
  totalToolCount: number;
  checkedAgentId?: string;
  checkedAgentName?: string;
  /** How many agents of the company were eligible to be sampled. */
  checkableAgentCount?: number;
}

const AGENT_TOOL_ACCESS_CACHE_TTL_MS = 120_000;
const GITHUB_SYNC_AGENT_TOOL_NAME_PREFIX = `${GITHUB_SYNC_PLUGIN_ID}:`;
const AGENT_TOOL_ACCESS_CHECKABLE_AGENT_STATUSES = new Set(['active', 'idle', 'running', 'error']);

const agentToolAccessSummaryCache = new Map<string, { expiresAt: number; summary: AgentToolAccessSummary }>();

function clearAgentToolAccessSummaryCache(companyId?: string | null) {
  if (companyId) {
    agentToolAccessSummaryCache.delete(companyId);
    return;
  }

  agentToolAccessSummaryCache.clear();
}

function buildUnavailableAgentToolAccessSummary(status: AgentToolAccessStatus): AgentToolAccessSummary {
  return {
    status,
    toolsVisibleToAgents: null,
    totalToolCount: GITHUB_AGENT_TOOLS.length
  };
}

function countGitHubSyncToolNames(value: unknown): number {
  if (!Array.isArray(value)) {
    return 0;
  }

  return new Set(
    value.filter((entry): entry is string =>
      typeof entry === 'string' && entry.startsWith(GITHUB_SYNC_AGENT_TOOL_NAME_PREFIX))
  ).size;
}

/**
 * A profile that allows everything by default, or one that includes tools by risk level, can grant
 * GitHub Sync tools without naming them, and `allowedToolNames` then lists only catalog-backed MCP
 * tools. Those cases are reported as "unknown" instead of zero so the settings page never warns
 * about a company whose agents do have access.
 */
function effectiveToolProfilesGrantUnnamedTools(payload: Record<string, unknown>): boolean {
  const profiles = Array.isArray(payload.profiles) ? payload.profiles : [];
  if (profiles.some((profile) => isPlainRecord(profile) && profile.defaultAction === 'allow')) {
    return true;
  }

  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  return entries.some((entry) =>
    isPlainRecord(entry) && entry.selectorType === 'risk_level' && entry.effect === 'include');
}

async function selectAgentForToolAccessCheck(
  ctx: PluginSetupContext,
  companyId: string
): Promise<{ agent: { id: string; name: string } | null; checkableAgentCount: number }> {
  const agents = await ctx.agents.list({
    companyId,
    limit: 500
  });
  const checkableAgents = agents.filter((agent) =>
    !agent.status || AGENT_TOOL_ACCESS_CHECKABLE_AGENT_STATUSES.has(agent.status));
  const preferredAgent = checkableAgents.find((agent) => agent.status === 'active') ?? checkableAgents[0];

  return {
    agent: preferredAgent ? { id: preferredAgent.id, name: preferredAgent.name } : null,
    checkableAgentCount: checkableAgents.length
  };
}

async function buildAgentToolAccessSummary(
  ctx: PluginSetupContext,
  companyId: string,
  settings: Pick<GitHubSyncSettings, 'paperclipApiBaseUrl' | 'paperclipApiBaseUrlByCompanyId' | 'paperclipBoardApiTokenRefs'>,
  config: GitHubSyncConfig
): Promise<AgentToolAccessSummary> {
  const cached = agentToolAccessSummaryCache.get(companyId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.summary;
  }

  const summary = await loadAgentToolAccessSummary(ctx, companyId, settings, config);
  agentToolAccessSummaryCache.set(companyId, {
    expiresAt: Date.now() + AGENT_TOOL_ACCESS_CACHE_TTL_MS,
    summary
  });
  return summary;
}

async function loadAgentToolAccessSummary(
  ctx: PluginSetupContext,
  companyId: string,
  settings: Pick<GitHubSyncSettings, 'paperclipApiBaseUrl' | 'paperclipApiBaseUrlByCompanyId' | 'paperclipBoardApiTokenRefs'>,
  config: GitHubSyncConfig
): Promise<AgentToolAccessSummary> {
  const paperclipApiBaseUrl = getConfiguredPaperclipApiBaseUrl(settings, config, companyId);
  if (!paperclipApiBaseUrl) {
    return buildUnavailableAgentToolAccessSummary('not_checked');
  }

  const boardApiToken = await resolvePaperclipApiAuthTokenForCompany(ctx, settings, config, companyId);
  if (!boardApiToken) {
    return buildUnavailableAgentToolAccessSummary('not_checked');
  }

  let sample: { agent: { id: string; name: string } | null; checkableAgentCount: number };
  try {
    sample = await selectAgentForToolAccessCheck(ctx, companyId);
  } catch (error) {
    ctx.logger.debug('GitHub Sync could not list company agents for the tool-access check.', {
      companyId,
      error: getErrorMessage(error)
    });
    return buildUnavailableAgentToolAccessSummary('unavailable');
  }

  if (!sample.agent) {
    return buildUnavailableAgentToolAccessSummary('no_agents');
  }

  const agentId = sample.agent.id;

  try {
    const response = await fetchPaperclipApi(
      getPaperclipEffectiveAgentToolProfilesEndpoint(paperclipApiBaseUrl, companyId, agentId),
      {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${boardApiToken}`
        }
      },
      {
        companyId
      }
    );
    const payloadResult = await readPaperclipApiJsonResponse<unknown>(response, {
      operationLabel: 'agent tool access'
    });

    if (payloadResult.failure || !isPlainRecord(payloadResult.data)) {
      // Older hosts answer 404, hosts that refuse the board actor answer 403. Neither is an error
      // the operator has to act on, so the check simply reports itself as unavailable.
      ctx.logger.debug('GitHub Sync could not read effective agent tool profiles.', {
        companyId,
        agentId,
        ...(payloadResult.failure?.status !== undefined ? { status: payloadResult.failure.status } : {})
      });
      return buildUnavailableAgentToolAccessSummary('unavailable');
    }

    const sampleFields = {
      checkedAgentId: agentId,
      checkedAgentName: sample.agent.name,
      checkableAgentCount: sample.checkableAgentCount
    };

    if (effectiveToolProfilesGrantUnnamedTools(payloadResult.data)) {
      return {
        ...buildUnavailableAgentToolAccessSummary('ready'),
        ...sampleFields
      };
    }

    return {
      status: 'ready',
      toolsVisibleToAgents: countGitHubSyncToolNames(payloadResult.data.allowedToolNames),
      totalToolCount: GITHUB_AGENT_TOOLS.length,
      ...sampleFields
    };
  } catch (error) {
    ctx.logger.debug('GitHub Sync could not reach the effective agent tool profile route.', {
      companyId,
      agentId,
      error: getErrorMessage(error)
    });
    return buildUnavailableAgentToolAccessSummary('unavailable');
  }
}

async function buildSettingsTokenPermissionAuditData(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<GitHubTokenPermissionAuditSummary> {
  const requestedCompanyId = normalizeCompanyId(input.companyId);
  if (!requestedCompanyId) {
    return {
      status: 'ready',
      allRequiredPermissionsGranted: true,
      repositories: [],
      missingPermissions: [],
      warnings: ['Open a company to audit token permissions for its mapped repositories.']
    };
  }

  const settings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const config = await getResolvedConfig(ctx, requestedCompanyId);
  if (!hasConfiguredGithubToken(settings, config, requestedCompanyId)) {
    return {
      status: 'missing_token',
      allRequiredPermissionsGranted: false,
      repositories: [],
      missingPermissions: [],
      warnings: [],
      message: 'Save a GitHub token before auditing repository permissions.'
    };
  }

  const scopedMappings = getSyncableMappings(filterMappingsByCompany(settings.mappings, requestedCompanyId));
  if (scopedMappings.length === 0) {
    return {
      status: 'ready',
      allRequiredPermissionsGranted: true,
      repositories: [],
      missingPermissions: [],
      warnings: ['Add at least one mapped repository in this company to audit token permissions.']
    };
  }

  try {
    const octokit = await createGitHubToolOctokit(ctx, requestedCompanyId);
    const repositories = await Promise.all(
      [
        ...new Map(
          scopedMappings
            .map((mapping) => {
              const repository = parseRepositoryReference(mapping.repositoryUrl);
              return repository ? [repository.url, repository] as const : null;
            })
            .filter((entry): entry is readonly [string, ParsedRepositoryReference] => entry !== null)
        ).values()
      ].map((repository) => getOrLoadGitHubRepositoryTokenCapabilityAudit(octokit, repository))
    );
    const missingPermissions = [
      ...new Set(repositories.flatMap((repository) => repository.missingPermissions))
    ].sort((left, right) => left.localeCompare(right));
    const warnings = repositories.flatMap((repository) => repository.warnings);

    return {
      status: 'ready',
      allRequiredPermissionsGranted:
        repositories.length > 0
        && repositories.every((repository) => repository.status === 'verified'),
      repositories,
      missingPermissions,
      warnings
    };
  } catch (error) {
    return {
      status: 'error',
      allRequiredPermissionsGranted: false,
      repositories: [],
      missingPermissions: [],
      warnings: [],
      message: getErrorMessage(error)
    };
  }
}

async function listProjectPullRequestClosingIssues(
  octokit: Octokit,
  repository: ParsedRepositoryReference,
  pullRequestNumber: number
): Promise<Array<{
  number: number;
  url: string;
}>> {
  const response = await octokit.graphql<GitHubPullRequestClosingIssuesQueryResult>(
    GITHUB_PULL_REQUEST_CLOSING_ISSUES_QUERY,
    {
      owner: repository.owner,
      repo: repository.repo,
      pullRequestNumber
    }
  );

  return normalizeProjectPullRequestClosingIssues(
    repository,
    response.repository?.pullRequest?.closingIssuesReferences?.nodes
  );
}

function getPullRequestApiState(value: {
  state?: string | null;
  merged?: boolean | null;
}): 'open' | 'closed' | 'merged' {
  if (value.merged === true) {
    return 'merged';
  }

  return value.state === 'closed' ? 'closed' : 'open';
}

async function getGitHubRepositoryDefaultBranchName(
  octokit: Octokit,
  repository: ParsedRepositoryReference
): Promise<string | undefined> {
  try {
    const response = await octokit.rest.repos.get({
      owner: repository.owner,
      repo: repository.repo,
      headers: {
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });

    return normalizeOptionalString(response.data.default_branch);
  } catch {
    return undefined;
  }
}

async function buildProjectPullRequestDetailData(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (!pullRequestNumber) {
    return null;
  }

  const scope = await requireProjectPullRequestScope(ctx, input);
  const detailCacheKey = buildProjectPullRequestDetailCacheKey(scope, pullRequestNumber);
  const cachedDetail = getFreshCacheValue(activeProjectPullRequestDetailCache, detailCacheKey);
  if (cachedDetail !== null) {
    return cachedDetail;
  }

  const cachedSummaryRecord = getFreshCacheValue(
    activeProjectPullRequestSummaryRecordCache,
    buildProjectPullRequestSummaryRecordCacheKey(scope, pullRequestNumber)
  );
  const cachedSummary = getFreshCacheValue(
    activeProjectPullRequestSummaryCache,
    buildProjectPullRequestSummaryCacheKey(scope)
  );
  const cachedMetrics = getFreshCacheValue(
    activeProjectPullRequestMetricsCache,
    buildProjectPullRequestMetricsCacheKey(scope)
  );
  const cachedDefaultBranchName =
    normalizeOptionalString(cachedSummary?.defaultBranchName)
    ?? normalizeOptionalString(cachedMetrics?.defaultBranchName);
  const cachedLinkedIssue = cachedSummaryRecord
    ? getLinkedPaperclipIssueFromProjectPullRequestRecord(cachedSummaryRecord)
    : undefined;
  const octokit = await createGitHubToolOctokit(ctx, scope.companyId);
  const response = await octokit.rest.pulls.get({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    pull_number: pullRequestNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const pullRequest = response.data;
  const reviewSummaryPromise =
    getOrLoadCachedGitHubPullRequestReviewSummary(octokit, scope.repository, pullRequestNumber);
  const reviewThreadSummaryPromise =
    getOrLoadCachedGitHubPullRequestReviewThreadSummary(octokit, scope.repository, pullRequestNumber);
  const statusSnapshotPromise = reviewThreadSummaryPromise.then((reviewThreadSummary) =>
    getGitHubPullRequestStatusSnapshot(octokit, scope.repository, pullRequestNumber, new Map(), {
      reviewThreadSummary
    })
  );
  const defaultBranchNamePromise = cachedDefaultBranchName
    ? Promise.resolve(cachedDefaultBranchName)
    : getGitHubRepositoryDefaultBranchName(octokit, scope.repository);
  const [reviewSummary, reviewThreadSummary, comments, linkedIssue, statusSnapshot, defaultBranchName] = await Promise.all([
    reviewSummaryPromise,
    reviewThreadSummaryPromise,
    listAllGitHubIssueComments(octokit, scope.repository, pullRequestNumber),
    cachedLinkedIssue
      ? Promise.resolve(cachedLinkedIssue)
      : (async () => {
          const issueLookup = await buildProjectPullRequestIssueLookup(ctx, scope);
          return resolveLinkedPaperclipIssueForPullRequest(
            pullRequestNumber,
            await listProjectPullRequestClosingIssues(octokit, scope.repository, pullRequestNumber),
            issueLookup
          );
        })(),
    statusSnapshotPromise,
    defaultBranchNamePromise
  ]);
  const author = buildProjectPullRequestPerson({
    login: pullRequest.user?.login,
    url: pullRequest.user?.html_url,
    avatarUrl: pullRequest.user?.avatar_url
  });
  const timeline: Array<Record<string, unknown>> = [];
  const trimmedBody = pullRequest.body?.trim() ?? '';

  if (trimmedBody) {
    timeline.push({
      id: `github-pull-request-${pullRequestNumber}-description`,
      kind: 'description',
      author,
      createdAt: pullRequest.created_at ?? new Date().toISOString(),
      body: trimmedBody
    });
  }

  for (const comment of comments) {
    timeline.push({
      id: `github-pull-request-${pullRequestNumber}-comment-${comment.id}`,
      kind: 'comment',
      author: buildProjectPullRequestPerson({
        login: comment.authorLogin,
        url: comment.authorUrl,
        avatarUrl: comment.authorAvatarUrl
      }),
      createdAt: comment.createdAt ?? comment.updatedAt ?? pullRequest.updated_at ?? new Date().toISOString(),
      body: comment.body
    });
  }

  timeline.sort((left, right) =>
    Date.parse(String(left.createdAt ?? '')) - Date.parse(String(right.createdAt ?? ''))
  );

  const checksStatus =
    statusSnapshot.ciState === 'green'
      ? 'passed'
      : statusSnapshot.ciState === 'red'
        ? 'failed'
        : 'pending';
  const githubMergeable = pullRequest.mergeable === true;
  const reviewable = resolveProjectPullRequestReviewable({
    checksStatus,
    copilotUnresolvedReviewThreads: reviewThreadSummary.copilotUnresolvedReviewThreads,
    githubMergeable
  });
  const mergeable = resolveProjectPullRequestMergeable({
    checksStatus,
    reviewApprovals: reviewSummary.approvals,
    reviewChangesRequested: reviewSummary.changesRequested,
    unresolvedReviewThreads: reviewThreadSummary.unresolvedReviewThreads,
    githubMergeable,
    baseBranch: pullRequest.base.ref,
    defaultBranchName
  });

  return setCacheValue(
    activeProjectPullRequestDetailCache,
    detailCacheKey,
    {
      id: `github-pull-request-${scope.repository.owner}-${scope.repository.repo}-${pullRequestNumber}`,
      number: pullRequest.number,
      title: pullRequest.title,
      labels: normalizeGitHubIssueLabels((pullRequest as GitHubApiIssueRecord).labels),
      author,
      assignees: (pullRequest.assignees ?? []).map((assignee) => buildProjectPullRequestPerson({
        login: assignee?.login,
        url: assignee?.html_url,
        avatarUrl: assignee?.avatar_url
      })),
      checksStatus,
      githubMergeable,
      reviewable,
      reviewApprovals: reviewSummary.approvals,
      reviewChangesRequested: reviewSummary.changesRequested,
      reviewCommentCount:
        typeof pullRequest.review_comments === 'number' && pullRequest.review_comments >= 0
          ? Math.floor(pullRequest.review_comments)
          : 0,
      unresolvedReviewThreads: reviewThreadSummary.unresolvedReviewThreads,
      copilotUnresolvedReviewThreads: reviewThreadSummary.copilotUnresolvedReviewThreads,
      commentsCount:
        typeof pullRequest.comments === 'number' && pullRequest.comments >= 0
          ? Math.floor(pullRequest.comments)
          : comments.length,
      createdAt: pullRequest.created_at ?? new Date().toISOString(),
      updatedAt: pullRequest.updated_at ?? pullRequest.created_at ?? new Date().toISOString(),
      ...(linkedIssue?.paperclipIssueId ? { paperclipIssueId: linkedIssue.paperclipIssueId } : {}),
      ...(linkedIssue?.paperclipIssueKey ? { paperclipIssueKey: linkedIssue.paperclipIssueKey } : {}),
      mergeable,
      status: getPullRequestApiState({
        state: pullRequest.state,
        merged: pullRequest.merged
      }),
      githubUrl: pullRequest.html_url,
      checksUrl: `${pullRequest.html_url}/checks`,
      reviewsUrl: `${pullRequest.html_url}/files`,
      reviewThreadsUrl: `${pullRequest.html_url}/files`,
      commentsUrl: pullRequest.html_url,
      baseBranch: pullRequest.base.ref,
      headBranch: pullRequest.head.ref,
      commits: typeof pullRequest.commits === 'number' && pullRequest.commits >= 0 ? pullRequest.commits : 0,
      changedFiles:
        typeof pullRequest.changed_files === 'number' && pullRequest.changed_files >= 0
          ? pullRequest.changed_files
          : 0,
      timeline
    },
    PROJECT_PULL_REQUEST_DETAIL_CACHE_TTL_MS
  );
}

async function createProjectPullRequestPaperclipIssue(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (!pullRequestNumber) {
    throw new Error('pullRequestNumber is required.');
  }

  if (!ctx.issues || typeof ctx.issues.create !== 'function') {
    throw new Error('This Paperclip runtime does not expose plugin issue creation yet.');
  }

  const scope = await requireProjectPullRequestScope(ctx, input);
  const followThroughAssigneeAgentId = await validateFollowThroughAssigneeAgentId(
    ctx,
    scope.companyId,
    input.followThroughAssigneeAgentId
  );
  const octokit = await createGitHubToolOctokit(ctx, scope.companyId);
  const pullRequestResponse = await octokit.rest.pulls.get({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    pull_number: pullRequestNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const pullRequest = pullRequestResponse.data;
  const pullRequestUrl = pullRequest.html_url;
  const pullRequestState = getPullRequestApiState({
    state: pullRequest.state,
    merged: pullRequest.merged
  }) === 'open'
    ? 'open'
    : 'closed';
  const pullRequestReferenceKey = buildGitHubPullRequestReferenceKey({
    repositoryUrl: scope.repository.url,
    number: pullRequestNumber
  });
  const creationLockKey = `hosted-create:${scope.companyId}:${scope.projectId}:${pullRequestReferenceKey}`;

  return withPullRequestLinkMutationLock(creationLockKey, async () => {
    const sortMatchingLinks = (records: GitHubPullRequestLinkRecord[]) => records
      .filter((record) =>
        record.data.githubPullRequestNumber === pullRequestNumber &&
        buildGitHubPullRequestReferenceKey({
          repositoryUrl: record.data.repositoryUrl,
          number: record.data.githubPullRequestNumber
        }) === pullRequestReferenceKey
      )
      .sort((left, right) =>
        left.paperclipIssueId.localeCompare(right.paperclipIssueId) ||
        (left.externalId ?? '').localeCompare(right.externalId ?? '')
      );
    const findReusableLinkedIssue = async (records: GitHubPullRequestLinkRecord[]) => {
      for (const link of sortMatchingLinks(records)) {
        const issue = await ctx.issues.get(link.paperclipIssueId, scope.companyId);
        if (issue?.companyId === scope.companyId && issue.projectId === scope.projectId) {
          return { link, issue };
        }
      }
      return null;
    };
    const exactLinks = await listGitHubPullRequestLinkRecords(ctx, {
      externalId: pullRequestUrl
    });
    const linkedMatch = await findReusableLinkedIssue(exactLinks)
      ?? await findReusableLinkedIssue(await listGitHubPullRequestLinkRecords(ctx));
    const existingLink = linkedMatch?.link ?? null;
    const existingIssue = linkedMatch?.issue ?? null;
    const recoveredOriginIssue = existingIssue
      ? null
      : (await listPaperclipIssuesForProject(ctx, scope.companyId, scope.projectId)).find((issue) => {
          const originLink = resolvePaperclipIssueOriginGitHubPullRequestLink(issue);
          if (!originLink) {
            return false;
          }
          return buildGitHubPullRequestReferenceKey({
            repositoryUrl: originLink.repositoryUrl,
            number: originLink.githubPullRequestNumber
          }) === pullRequestReferenceKey;
        }) ?? null;
    const reusableIssue = existingIssue ?? recoveredOriginIssue;

    if (reusableIssue) {
      const persistedLink = await upsertGitHubPullRequestLinkRecord(ctx, {
        companyId: scope.companyId,
        projectId: scope.projectId,
        issueId: reusableIssue.id,
        repositoryUrl: scope.repository.url,
        pullRequestNumber,
        pullRequestUrl,
        pullRequestTitle: pullRequest.title,
        pullRequestState,
        followThroughAssigneeAgentId
      });
      invalidateProjectPullRequestCaches(scope);
      return {
        paperclipIssueId: reusableIssue.id,
        ...(reusableIssue.identifier ? { paperclipIssueKey: reusableIssue.identifier } : {}),
        ...(persistedLink.followThroughAssigneeAgentId
          ? { followThroughAssigneeAgentId: persistedLink.followThroughAssigneeAgentId }
          : {}),
        ...(persistedLink.followThroughAssigneeUpdatedAt
          ? { followThroughAssigneeUpdatedAt: persistedLink.followThroughAssigneeUpdatedAt }
          : {}),
        alreadyLinked: Boolean(existingLink && existingIssue)
      };
    }

    const requestedTitle = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : pullRequest.title.trim();
    const createdIssue = await ensurePaperclipIssueStandardWorkMode(
    ctx,
    await ctx.issues.create({
      companyId: scope.companyId,
      projectId: scope.projectId,
      title: requestedTitle,
      status: 'todo',
      originKind: GITHUB_PULL_REQUEST_ORIGIN_KIND,
      originId: pullRequestUrl,
      description: buildPaperclipIssueDescriptionFromPullRequest({
        repository: scope.repository,
        pullRequestNumber,
        pullRequestUrl,
        body: pullRequest.body
      })
    }),
    scope.companyId
  );
  const resolvedIssue = await ctx.issues.get(createdIssue.id, scope.companyId) ?? createdIssue;

  const persistedLink = await upsertGitHubPullRequestLinkRecord(ctx, {
    companyId: scope.companyId,
    projectId: scope.projectId,
    issueId: resolvedIssue.id,
    repositoryUrl: scope.repository.url,
    pullRequestNumber,
    pullRequestUrl,
    pullRequestTitle: pullRequest.title,
    pullRequestState,
    followThroughAssigneeAgentId
  });
  invalidateProjectPullRequestCaches(scope);

  return {
    paperclipIssueId: resolvedIssue.id,
    ...(resolvedIssue.identifier ? { paperclipIssueKey: resolvedIssue.identifier } : {}),
    ...(persistedLink.followThroughAssigneeAgentId
      ? { followThroughAssigneeAgentId: persistedLink.followThroughAssigneeAgentId }
      : {}),
      ...(persistedLink.followThroughAssigneeUpdatedAt
        ? { followThroughAssigneeUpdatedAt: persistedLink.followThroughAssigneeUpdatedAt }
        : {}),
      alreadyLinked: false
    };
  });
}

async function refreshProjectPullRequests(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const scope = await requireProjectPullRequestScope(ctx, input);
  invalidateProjectPullRequestCaches(scope);
  return {
    status: 'refreshed',
    projectId: scope.projectId,
    repositoryUrl: scope.repository.url,
    refreshedAt: new Date().toISOString()
  };
}

async function updateProjectPullRequestBranch(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (!pullRequestNumber) {
    throw new Error('pullRequestNumber is required.');
  }

  const scope = await requireProjectPullRequestScope(ctx, input);
  const octokit = await createGitHubToolOctokit(ctx, scope.companyId);
  const pullRequestResponse = await octokit.rest.pulls.get({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    pull_number: pullRequestNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const pullRequest = pullRequestResponse.data;
  const githubUrl = pullRequest.html_url ?? `${scope.repository.url}/pull/${pullRequestNumber}`;
  const pullRequestState = getPullRequestApiState({
    state: pullRequest.state,
    merged: pullRequest.merged
  });
  if (pullRequestState !== 'open') {
    throw new Error('Only open pull requests can be updated with the base branch.');
  }

  const behindBy = await getGitHubPullRequestBehindCount(octokit, scope.repository, {
    baseBranch: pullRequest.base.ref,
    headBranch: pullRequest.head.ref,
    headRepositoryOwner: pullRequest.head.repo?.owner?.login
  });
  if (typeof behindBy === 'number' && behindBy <= 0) {
    invalidateProjectPullRequestCaches(scope);
    return {
      githubUrl,
      status: 'already_up_to_date'
    };
  }

  const mergeableState =
    typeof pullRequest.mergeable_state === 'string'
      ? pullRequest.mergeable_state.trim().toLowerCase()
      : '';
  if ((mergeableState === 'dirty' || pullRequest.mergeable === false) && (behindBy === null || behindBy > 0)) {
    throw new Error('This pull request needs conflict resolution before it can be updated with the base branch.');
  }

  try {
    await octokit.request('PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch', {
      owner: scope.repository.owner,
      repo: scope.repository.repo,
      pull_number: pullRequestNumber,
      ...(typeof pullRequest.head.sha === 'string' && pullRequest.head.sha.trim()
        ? { expected_head_sha: pullRequest.head.sha.trim() }
        : {}),
      headers: {
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });
  } catch (error) {
    throw buildGitHubPullRequestWriteActionError({
      action: 'update_branch',
      error,
      repositoryLabel: `${scope.repository.owner}/${scope.repository.repo}`
    });
  }

  invalidateProjectPullRequestCaches(scope);
  return {
    githubUrl,
    status: 'update_requested'
  };
}

async function mergeProjectPullRequest(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (!pullRequestNumber) {
    throw new Error('pullRequestNumber is required.');
  }

  const scope = await requireProjectPullRequestScope(ctx, input);
  const octokit = await createGitHubToolOctokit(ctx, scope.companyId);
  const pullRequestResponse = await octokit.rest.pulls.get({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    pull_number: pullRequestNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const pullRequest = pullRequestResponse.data;
  const reviewSummaryPromise =
    getOrLoadCachedGitHubPullRequestReviewSummary(octokit, scope.repository, pullRequestNumber);
  const reviewThreadSummaryPromise =
    getOrLoadCachedGitHubPullRequestReviewThreadSummary(octokit, scope.repository, pullRequestNumber);
  const statusSnapshotPromise = reviewThreadSummaryPromise.then((reviewThreadSummary) =>
    getGitHubPullRequestStatusSnapshot(octokit, scope.repository, pullRequestNumber, new Map(), {
      reviewThreadSummary
    })
  );
  const defaultBranchNamePromise = getGitHubRepositoryDefaultBranchName(octokit, scope.repository);
  const [reviewSummary, reviewThreadSummary, statusSnapshot, defaultBranchName] = await Promise.all([
    reviewSummaryPromise,
    reviewThreadSummaryPromise,
    statusSnapshotPromise,
    defaultBranchNamePromise
  ]);
  if (!defaultBranchName) {
    throw new Error(
      'Could not determine the repository default branch before merging this pull request. Retry the merge, and if it keeps failing check GitHub token permissions and connectivity.'
    );
  }
  const checksStatus =
    statusSnapshot.ciState === 'green'
      ? 'passed'
      : statusSnapshot.ciState === 'red'
        ? 'failed'
        : 'pending';
  const mergeable = resolveProjectPullRequestMergeable({
    checksStatus,
    reviewApprovals: reviewSummary.approvals,
    reviewChangesRequested: reviewSummary.changesRequested,
    unresolvedReviewThreads: reviewThreadSummary.unresolvedReviewThreads,
    githubMergeable: pullRequest.mergeable === true,
    baseBranch: pullRequest.base.ref,
    defaultBranchName
  });

  if (!mergeable) {
    throw new Error(
      'This pull request is not mergeable yet. It must target the current default branch, have passing checks, at least one approval, no outstanding changes requests, and no unresolved review threads.'
    );
  }

  const response = await octokit.rest.pulls.merge({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    pull_number: pullRequestNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });

  if (response.data.merged !== true) {
    throw new Error(response.data.message ?? `GitHub did not merge pull request #${pullRequestNumber}.`);
  }

  invalidateProjectPullRequestCaches(scope);
  return {
    githubUrl: `${scope.repository.url}/pull/${pullRequestNumber}`,
    status: 'merged'
  };
}

async function closeProjectPullRequest(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (!pullRequestNumber) {
    throw new Error('pullRequestNumber is required.');
  }

  const scope = await requireProjectPullRequestScope(ctx, input);
  const octokit = await createGitHubToolOctokit(ctx, scope.companyId);
  const response = await octokit.rest.pulls.update({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    pull_number: pullRequestNumber,
    state: 'closed',
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });

  invalidateProjectPullRequestCaches(scope);
  return {
    githubUrl: response.data.html_url ?? `${scope.repository.url}/pull/${pullRequestNumber}`,
    status: getPullRequestApiState({
      state: response.data.state,
      merged: response.data.merged
    })
  };
}

async function addProjectPullRequestComment(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (!pullRequestNumber) {
    throw new Error('pullRequestNumber is required.');
  }

  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (!body) {
    throw new Error('Comment body cannot be empty.');
  }

  const scope = await requireProjectPullRequestScope(ctx, input);
  const octokit = await createGitHubToolOctokit(ctx, scope.companyId);
  const response = await createProjectPullRequestGitHubComment(octokit, scope, pullRequestNumber, body);

  invalidateProjectPullRequestCaches(scope);
  return {
    commentId: response.id,
    commentUrl: response.htmlUrl ?? `${scope.repository.url}/pull/${pullRequestNumber}`
  };
}

async function createProjectPullRequestGitHubComment(
  octokit: Octokit,
  scope: Pick<ResolvedProjectPullRequestScope, 'repository'>,
  pullRequestNumber: number,
  body: string
): Promise<{
  id: number;
  htmlUrl?: string;
}> {
  let response;
  try {
    response = await octokit.rest.issues.createComment({
      owner: scope.repository.owner,
      repo: scope.repository.repo,
      issue_number: pullRequestNumber,
      body,
      headers: {
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });
  } catch (error) {
    throw buildGitHubPullRequestWriteActionError({
      action: 'comment',
      error,
      repositoryLabel: `${scope.repository.owner}/${scope.repository.repo}`
    });
  }

  return {
    id: response.data.id,
    ...(response.data.html_url ? { htmlUrl: response.data.html_url } : {})
  };
}

function buildProjectPullRequestCopilotComment(
  action: ProjectPullRequestCopilotAction,
  options?: {
    baseBranch?: string | null;
  }
): string {
  const baseBranch = typeof options?.baseBranch === 'string' ? options.baseBranch.trim() : '';
  const baseBranchLabel = baseBranch ? `\`${baseBranch}\`` : 'the base branch';

  switch (action) {
    case 'fix_ci':
      return '@copilot Please investigate the failing CI on this pull request, push the smallest fix needed to this branch, and summarize the root cause and changes.';
    case 'rebase':
      return `@copilot This pull request is behind ${baseBranchLabel} and needs conflict resolution. Please bring this branch up to date with ${baseBranchLabel}, resolve the conflicts, push the updated branch, and summarize any non-trivial conflict decisions.`;
    case 'address_review_feedback':
      return '@copilot Please address the unresolved review feedback on this pull request, push the necessary updates to this branch, and summarize what you changed.';
    case 'review':
      return '@copilot Please review this pull request and leave feedback as GitHub review comments. Focus on correctness, regressions, and missing tests.';
  }
}

const COPILOT_PULL_REQUEST_REVIEWER_LOGIN = 'copilot-pull-request-reviewer[bot]';

async function requestProjectPullRequestCopilotAction(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (!pullRequestNumber) {
    throw new Error('pullRequestNumber is required.');
  }

  const action = normalizeProjectPullRequestCopilotAction(input.action);
  if (!action) {
    throw new Error('action must be one of "fix_ci", "rebase", "address_review_feedback", or "review".');
  }

  const scope = await requireProjectPullRequestScope(ctx, input);
  const octokit = await createGitHubToolOctokit(ctx, scope.companyId);
  const pullRequestResponse = await octokit.rest.pulls.get({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    pull_number: pullRequestNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });
  const pullRequest = pullRequestResponse.data;
  const githubUrl = pullRequest.html_url ?? `${scope.repository.url}/pull/${pullRequestNumber}`;
  const pullRequestState = getPullRequestApiState({
    state: pullRequest.state,
    merged: pullRequest.merged
  });
  if (pullRequestState !== 'open') {
    throw new Error('Only open pull requests can request Copilot actions.');
  }

  switch (action) {
    case 'fix_ci': {
      const ciState = await getGitHubPullRequestCiState(octokit, scope.repository, pullRequestNumber);
      if (ciState !== 'red') {
        throw new Error('This pull request does not currently have failing checks.');
      }
      break;
    }
    case 'rebase': {
      const behindBy = await getGitHubPullRequestBehindCount(octokit, scope.repository, {
        baseBranch: pullRequest.base.ref,
        headBranch: pullRequest.head.ref,
        headRepositoryOwner: pullRequest.head.repo?.owner?.login
      });
      if (typeof behindBy === 'number' && behindBy <= 0) {
        throw new Error('This pull request is already up to date with the base branch.');
      }

      const mergeableState =
        typeof pullRequest.mergeable_state === 'string'
          ? pullRequest.mergeable_state.trim().toLowerCase()
          : '';
      const needsConflictResolution =
        (mergeableState === 'dirty' || pullRequest.mergeable === false)
        && (behindBy === null || behindBy > 0);
      if (!needsConflictResolution) {
        throw new Error('This pull request can be updated without Copilot. Use Update branch instead.');
      }
      break;
    }
    case 'address_review_feedback': {
      const reviewThreadSummary = await getOrLoadCachedGitHubPullRequestReviewThreadSummary(
        octokit,
        scope.repository,
        pullRequestNumber
      );
      if (reviewThreadSummary.unresolvedReviewThreads <= 0) {
        throw new Error('This pull request does not currently have unresolved review threads.');
      }
      break;
    }
    case 'review':
      break;
  }

  if (action === 'review') {
    const pullRequestId =
      typeof pullRequest.node_id === 'string' && pullRequest.node_id.trim()
        ? pullRequest.node_id.trim()
        : null;
    if (!pullRequestId) {
      throw new Error('GitHub did not return a pull request node id for this review request.');
    }

    let response;
    try {
      response = await octokit.graphql<GitHubRequestPullRequestCopilotReviewMutationResult>(
        GITHUB_REQUEST_PULL_REQUEST_COPILOT_REVIEW_MUTATION,
        {
          pullRequestId,
          botLogins: [COPILOT_PULL_REQUEST_REVIEWER_LOGIN]
        }
      );
    } catch (error) {
      throw buildGitHubPullRequestWriteActionError({
        action: 'review',
        error,
        repositoryLabel: `${scope.repository.owner}/${scope.repository.repo}`
      });
    }

    const requestedReviewers = (response.requestReviews?.requestedReviewers?.edges ?? [])
      .map((edge) => edge?.node?.login?.trim() ?? '')
      .filter(Boolean);

    invalidateProjectPullRequestCaches(scope);
    return {
      action,
      actionLabel: getProjectPullRequestCopilotActionLabel(action),
      requestedReviewer: requestedReviewers[0] ?? COPILOT_PULL_REQUEST_REVIEWER_LOGIN,
      githubUrl: response.requestReviews?.pullRequest?.url ?? githubUrl
    };
  }

  const comment = await createProjectPullRequestGitHubComment(
    octokit,
    scope,
    pullRequestNumber,
    buildProjectPullRequestCopilotComment(action, {
      baseBranch: pullRequest.base.ref
    })
  );

  invalidateProjectPullRequestCaches(scope);
  return {
    action,
    actionLabel: getProjectPullRequestCopilotActionLabel(action),
    commentId: comment.id,
    commentUrl: comment.htmlUrl ?? githubUrl,
    githubUrl
  };
}

async function reviewProjectPullRequest(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (!pullRequestNumber) {
    throw new Error('pullRequestNumber is required.');
  }

  const reviewType =
    input.review === 'approve'
      ? 'APPROVE'
      : input.review === 'request_changes'
        ? 'REQUEST_CHANGES'
        : input.review === 'comment'
          ? 'COMMENT'
        : undefined;
  if (!reviewType) {
    throw new Error('review must be "approve", "request_changes", or "comment".');
  }

  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (reviewType === 'COMMENT' && !body) {
    throw new Error('Add a review summary before submitting a comment-only review.');
  }
  const scope = await requireProjectPullRequestScope(ctx, input);
  const octokit = await createGitHubToolOctokit(ctx, scope.companyId);
  let response;
  try {
    response = await octokit.rest.pulls.createReview({
      owner: scope.repository.owner,
      repo: scope.repository.repo,
      pull_number: pullRequestNumber,
      event: reviewType,
      ...(body ? { body } : {}),
      headers: {
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });
  } catch (error) {
    throw buildGitHubPullRequestWriteActionError({
      action: 'review',
      error,
      repositoryLabel: `${scope.repository.owner}/${scope.repository.repo}`,
      reviewType,
      body
    });
  }

  invalidateProjectPullRequestCaches(scope);
  return {
    reviewId: response.data.id,
    review:
      reviewType === 'APPROVE'
        ? 'approved'
        : reviewType === 'REQUEST_CHANGES'
          ? 'changes_requested'
          : 'commented',
    reviewUrl: response.data.html_url ?? `${scope.repository.url}/pull/${pullRequestNumber}`
  };
}

function isFailedCheckSuiteConclusion(value: string | null | undefined): boolean {
  switch (value?.trim().toLowerCase()) {
    case 'action_required':
    case 'cancelled':
    case 'failure':
    case 'stale':
    case 'timed_out':
      return true;
    default:
      return false;
  }
}

async function rerunProjectPullRequestCi(
  ctx: PluginSetupContext,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const pullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);
  if (!pullRequestNumber) {
    throw new Error('pullRequestNumber is required.');
  }

  const scope = await requireProjectPullRequestScope(ctx, input);
  const octokit = await createGitHubToolOctokit(ctx, scope.companyId);
  const pullRequestResponse = await octokit.rest.pulls.get({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    pull_number: pullRequestNumber,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });

  const checkSuitesResponse = await octokit.rest.checks.listSuitesForRef({
    owner: scope.repository.owner,
    repo: scope.repository.repo,
    ref: pullRequestResponse.data.head.sha,
    per_page: 100,
    headers: {
      'X-GitHub-Api-Version': GITHUB_API_VERSION
    }
  });

  const rerunnableSuites = checkSuitesResponse.data.check_suites.filter((suite) =>
    suite.status === 'completed' && isFailedCheckSuiteConclusion(suite.conclusion)
  );
  if (rerunnableSuites.length === 0) {
    throw new Error('No failed GitHub check suites are available to re-run for this pull request.');
  }

  for (const suite of rerunnableSuites) {
    await octokit.rest.checks.rerequestSuite({
      owner: scope.repository.owner,
      repo: scope.repository.repo,
      check_suite_id: suite.id,
      headers: {
        'X-GitHub-Api-Version': GITHUB_API_VERSION
      }
    });
  }

  invalidateProjectPullRequestCaches(scope);
  return {
    rerunCheckSuiteCount: rerunnableSuites.length,
    githubUrl: `${scope.repository.url}/pull/${pullRequestNumber}/checks`
  };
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

function shouldRunScheduledSync(settings: GitHubSyncSettings, scheduledAt?: string): boolean {
  const scheduledTime = scheduledAt ? Date.parse(scheduledAt) : NaN;
  const now = Number.isNaN(scheduledTime) ? Date.now() : scheduledTime;
  if (getActiveGitHubRateLimitPause(settings.syncState, now)) {
    return false;
  }

  if (settings.syncState.status === 'running') {
    return false;
  }

  if (!settings.syncState.checkedAt) {
    return true;
  }

  const lastCheckedAt = Date.parse(settings.syncState.checkedAt);
  if (Number.isNaN(lastCheckedAt)) {
    return true;
  }

  return now - lastCheckedAt >= settings.scheduleFrequencyMinutes * 60_000;
}

async function listScheduledSyncTargets(
  ctx: PluginSetupContext,
  settings: GitHubSyncSettings
): Promise<Array<ResolvedSyncTarget | undefined>> {
  const externalLinkCompanyIds = await getExternalGitHubLinkCompanyIds(ctx);
  const companyIds = [
    ...new Set(
      [
        ...settings.mappings
          .map((mapping) => normalizeCompanyId(mapping.companyId))
          .filter((companyId): companyId is string => Boolean(companyId)),
        ...externalLinkCompanyIds
      ]
    )
  ];

  if (companyIds.length === 0) {
    return settings.mappings.length > 0 ? [undefined] : [];
  }

  return companyIds.map((companyId) => getScopedSyncTarget(companyId));
}

async function performSync(
  ctx: PluginSetupContext,
  trigger: 'manual' | 'schedule' | 'retry',
  options: {
    resolvedToken?: string;
    target?: ResolvedSyncTarget;
    externalSyncWork?: ExternalGitHubLinkSyncWork;
  } = {}
) {
  const targetCompanyId = normalizeCompanyId(options.target?.companyId);
  const baseSettings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
  const config = await getResolvedConfig(ctx, targetCompanyId);
  const settings = materializeScopedSettings(baseSettings, config, targetCompanyId);
  const importRegistry = normalizeImportRegistry(await ctx.state.get(IMPORT_REGISTRY_SCOPE));
  const remoteActionRegistry = normalizeRemoteActionRegistry(await ctx.state.get(REMOTE_ACTION_REGISTRY_SCOPE));
  let companyKpiState = normalizeCompanyKpiState(await ctx.state.get(COMPANY_KPI_SCOPE));
  let companyKpiStateDirty = false;
  const token = typeof options.resolvedToken === 'string'
    ? options.resolvedToken
    : await resolveGithubToken(ctx, { companyId: targetCompanyId });
  const paperclipApiBaseUrl = getConfiguredPaperclipApiBaseUrl(baseSettings, config, targetCompanyId);
  const mappings = getSyncableMappingsForTarget(settings.mappings, options.target);
  const externalSyncWork = options.externalSyncWork ?? await listExternalGitHubLinkSyncWork(ctx, settings.mappings, options.target);
  const externalLinkAuthMappings = buildExternalLinkAuthMappings(externalSyncWork);
  const externalLinkCount = externalSyncWork.issueLinks.length + externalSyncWork.pullRequestLinks.length;
  activePaperclipApiAuthTokensByCompanyId = null;
  // Synchronization decisions must observe current remote action signals. The
  // longer-lived UI insight caches are useful within a run, but reusing them
  // across runs can hide a new head, check result, or review action.
  activeGitHubPullRequestStatusSnapshotCache.clear();
  activeGitHubPullRequestStatusSnapshotPromiseCache.clear();
  activeGitHubPullRequestReviewThreadSummaryCache.clear();
  activeGitHubPullRequestReviewThreadSummaryPromiseCache.clear();
  const failureContext: SyncFailureContext = {
    phase: 'configuration'
  };

  if (!token) {
    const next = {
      ...settings,
      syncState: createSetupConfigurationErrorSyncState('missing_token', trigger)
    };
    return saveSettingsSyncState(ctx, settings, next.syncState, targetCompanyId);
  }

  if (mappings.length === 0 && externalLinkCount === 0) {
    const next = {
      ...settings,
      syncState: createSetupConfigurationErrorSyncState('missing_mapping', trigger)
    };
    return saveSettingsSyncState(ctx, settings, next.syncState, targetCompanyId);
  }

  const mappingsMissingBoardAccess = getMappingsMissingPaperclipBoardAccess(
    settings,
    config,
    [...mappings, ...externalLinkAuthMappings]
  );
  if (
    mappingsMissingBoardAccess.length > 0
    && await detectPaperclipBoardAccessRequirement(paperclipApiBaseUrl)
  ) {
    const next = {
      ...settings,
      syncState: createSetupConfigurationErrorSyncState('missing_board_access', trigger)
    };
    return saveSettingsSyncState(ctx, settings, next.syncState, targetCompanyId);
  }

  if (mappings.length > 0 && (!ctx.issues || typeof ctx.issues.create !== 'function')) {
    const errorDetails: SyncErrorDetails = {
      phase: 'configuration',
      suggestedAction: 'Update Paperclip to a runtime that supports plugin issue creation, then retry sync.'
    };
    const next = {
      ...settings,
      syncState: createErrorSyncState({
        message: 'This Paperclip runtime does not expose plugin issue creation yet.',
        trigger,
        syncedIssuesCount: 0,
        createdIssuesCount: 0,
        skippedIssuesCount: 0,
        erroredIssuesCount: 0,
        errorDetails,
        recentFailures: appendRecentSyncFailureLogEntry(
          undefined,
          createSyncFailureLogEntry({
            message: 'This Paperclip runtime does not expose plugin issue creation yet.',
            errorDetails
          })
        )
      })
    };
    return saveSettingsSyncState(ctx, settings, next.syncState, targetCompanyId);
  }

  activePaperclipApiAuthTokensByCompanyId = await resolvePaperclipApiAuthTokens(
    ctx,
    settings,
    config,
    [...mappings, ...externalLinkAuthMappings]
  );

  const octokitLogContext: GitHubOctokitLogContext = {
    companyId: targetCompanyId,
    operation: 'sync.github-issues',
    syncTrigger: trigger
  };
  const octokit = createGitHubOctokit(ctx, token, octokitLogContext);
  let syncedIssuesCount = 0;
  let createdIssuesCount = 0;
  let skippedIssuesCount = 0;
  let updatedStatusesCount = 0;
  let updatedLabelsCount = 0;
  let updatedDescriptionsCount = 0;
  const recoverableFailures: SyncProcessingFailure[] = [];
  const nextRegistry = [...importRegistry];
  const companyLabelDirectoryCache = new Map<string, PaperclipLabelDirectory>();
  const repositoryMaintainerCache = new Map<string, boolean>();
  const supportsPaperclipLabelMapping =
    typeof ctx.issues?.list === 'function' && typeof ctx.issues?.update === 'function';
  let currentSettings = settings;
  let totalTrackedIssueCount = 0;
  let completedTrackedIssueCount = 0;
  const completedTrackedIssueKeys = new Set<string>();
  let currentProgress: SyncProgressState | undefined =
    normalizeSyncProgress(currentSettings.syncState.progress) ?? {
      phase: 'preparing',
      totalRepositoryCount: mappings.length
    };
  let lastProgressPersistedAt = Date.now();
  let lastProgressPersistSignature = JSON.stringify({
    syncedIssuesCount,
    createdIssuesCount,
    skippedIssuesCount,
    erroredIssuesCount: recoverableFailures.length,
    progress: currentProgress
  });

  async function flushCompanyKpiState(): Promise<void> {
    if (!companyKpiStateDirty) {
      return;
    }

    try {
      await ctx.state.set(COMPANY_KPI_SCOPE, companyKpiState);
      companyKpiStateDirty = false;
    } catch (error) {
      ctx.logger.warn('GitHub Sync could not persist company KPI state.', {
        error: getErrorMessage(error)
      });
    }
  }

  async function throwIfSyncCancelled(): Promise<void> {
    const cancellationRequest = await getSyncCancellationRequest(ctx);
    if (!cancellationRequest) {
      return;
    }

    throw new SyncCancellationError(cancellationRequest.requestedAt);
  }

  async function persistRunningProgress(force = false): Promise<void> {
    const progress = normalizeSyncProgress(currentProgress);
    const recentFailures = buildRecentSyncFailureLogEntries(recoverableFailures);
    const signature = JSON.stringify({
      syncedIssuesCount,
      createdIssuesCount,
      skippedIssuesCount,
      erroredIssuesCount: recoverableFailures.length,
      progress,
      recentFailures
    });
    const now = Date.now();

    if (!force) {
      if (signature === lastProgressPersistSignature) {
        return;
      }

      if (now - lastProgressPersistedAt < SYNC_PROGRESS_PERSIST_INTERVAL_MS) {
        return;
      }
    }

    currentSettings = await saveSettingsSyncState(
      ctx,
      currentSettings,
      createRunningSyncState(currentSettings.syncState, trigger, {
        syncedIssuesCount,
        createdIssuesCount,
        skippedIssuesCount,
        erroredIssuesCount: recoverableFailures.length,
        progress,
        recentFailures
      }),
      targetCompanyId
    );
    activeRunningSyncState = currentSettings;
    lastProgressPersistedAt = now;
    lastProgressPersistSignature = signature;
  }

  function markTrackedIssueProcessed(mapping: RepositoryMapping, githubIssueId: number): void {
    const key = buildTrackedIssueProgressKey(mapping, githubIssueId);
    if (completedTrackedIssueKeys.has(key)) {
      return;
    }

    completedTrackedIssueKeys.add(key);
    completedTrackedIssueCount += 1;
  }

  function markTrackedPullRequestIssueProcessed(
    mapping: RepositoryMapping,
    record: GitHubPullRequestLinkRecord
  ): void {
    const key = buildTrackedPullRequestIssueProgressKey(mapping, record);
    if (completedTrackedIssueKeys.has(key)) {
      return;
    }

    completedTrackedIssueKeys.add(key);
    completedTrackedIssueCount += 1;
  }

  function recordCompanyBacklogSnapshotsFromPlans(repositoryPlans: RepositorySyncPlan[]): void {
    if (options.target?.kind === 'project' || options.target?.kind === 'issue') {
      return;
    }

    const expectedMappingsByCompanyId = new Map<string, number>();
    for (const mapping of mappings) {
      const companyId = normalizeCompanyId(mapping.companyId);
      if (!companyId) {
        continue;
      }

      expectedMappingsByCompanyId.set(companyId, (expectedMappingsByCompanyId.get(companyId) ?? 0) + 1);
    }

    const planBacklogByCompanyId = new Map<string, {
      repositoryCount: number;
      openIssueCount: number;
    }>();
    for (const plan of repositoryPlans) {
      const companyId = normalizeCompanyId(plan.mapping.companyId);
      if (!companyId) {
        continue;
      }

      const current = planBacklogByCompanyId.get(companyId) ?? {
        repositoryCount: 0,
        openIssueCount: 0
      };
      current.repositoryCount += 1;
      current.openIssueCount += plan.issues.length;
      planBacklogByCompanyId.set(companyId, current);
    }

    const capturedAt = new Date().toISOString();
    const day = getIsoDayString(capturedAt);

    for (const [companyId, expectedRepositoryCount] of expectedMappingsByCompanyId.entries()) {
      const planned = planBacklogByCompanyId.get(companyId);
      if (!planned || planned.repositoryCount !== expectedRepositoryCount) {
        continue;
      }

      companyKpiState = upsertCompanyBacklogSnapshot(companyKpiState, companyId, {
        day,
        capturedAt,
        openIssueCount: planned.openIssueCount,
        repositoryCount: planned.repositoryCount
      });
      companyKpiStateDirty = true;
    }
  }

  const repositoryPlans: RepositorySyncPlan[] = [];

  try {
    await throwIfSyncCancelled();

    for (const [mappingIndex, mapping] of mappings.entries()) {
      await throwIfSyncCancelled();

      try {
        const repository = requireRepositoryReference(mapping.repositoryUrl);
        octokitLogContext.repositoryUrl = repository.url;
        const importedIssueRecords = nextRegistry
          .filter((entry) => doesImportedIssueRecordMatchMapping(entry, mapping))
          .filter((entry) => doesImportedIssueMatchTarget(entry, options.target));
        const shouldLoadClosedIssues = options.target?.kind === 'issue' || importedIssueRecords.length > 0;
        currentProgress = {
          phase: 'preparing',
          totalRepositoryCount: mappings.length,
          currentRepositoryIndex: mappingIndex + 1,
          currentRepositoryUrl: repository.url,
          detailLabel: `Listing ${shouldLoadClosedIssues ? 'open and closed' : 'open'} GitHub issues from ${repository.owner}/${repository.repo}.`
        };
        await persistRunningProgress(true);
        updateSyncFailureContext(failureContext, {
          repositoryUrl: repository.url,
          githubIssueNumber: undefined
        });
        const companyId = mapping.companyId;
        let availableLabels = companyId ? companyLabelDirectoryCache.get(companyId) : undefined;
        if (!availableLabels) {
          updateSyncFailureContext(failureContext, {
            phase: 'loading_paperclip_labels'
          });
          availableLabels =
            supportsPaperclipLabelMapping && companyId
              ? await buildPaperclipLabelDirectory(ctx, companyId, paperclipApiBaseUrl)
              : new Map();
          if (companyId) {
            companyLabelDirectoryCache.set(companyId, availableLabels);
          }
        }

        updateSyncFailureContext(failureContext, {
          phase: 'listing_github_issues'
        });
        const allIssues = await listRepositoryIssuesForSyncTarget(
          octokit,
          repository,
          shouldLoadClosedIssues ? 'all' : 'open',
          options.target,
          {
            onProgress: async (progress) => {
              currentProgress = {
                phase: 'preparing',
                totalRepositoryCount: mappings.length,
                currentRepositoryIndex: mappingIndex + 1,
                currentRepositoryUrl: repository.url,
                completedIssueCount: progress.loadedIssueCount,
                detailLabel: `Fetched ${formatGitHubIssueCountLabel(progress.loadedIssueCount)} from ${repository.owner}/${repository.repo}.`
              };
              await persistRunningProgress();
            }
          }
        );
        updateSyncFailureContext(failureContext, {
          phase: 'building_import_plan'
        });
        const advancedSettings = getCompanyAdvancedSettings(settings, mapping.companyId);
        const eligibleIssues = allIssues.filter((issue) => !shouldIgnoreGitHubIssue(issue, advancedSettings));
        const issues = (await listRepositoryIssuesForImport(eligibleIssues)).filter((issue) =>
          doesGitHubIssueMatchTarget(issue, options.target)
        );
        const allIssuesById = new Map(eligibleIssues.map((issue) => [issue.id, issue] as const));
        const importRegistryByIssueId = new Map(
          importedIssueRecords.map((entry) => [entry.githubIssueId, entry])
        );
        const githubIssueLinkedPaperclipIssueIds = await listGitHubIssueLinkedPaperclipIssueIdsForMapping(
          ctx,
          mapping,
          importedIssueRecords,
          options.target
        );
        const pullRequestLinks = (await listGitHubPullRequestIssueLinksForMapping(ctx, mapping, options.target))
          .filter((record) => !githubIssueLinkedPaperclipIssueIds.has(record.paperclipIssueId));
        const ensuredPaperclipIssueIds = new Map<number, string>();
        const trackedIssueIds = new Set<number>([
          ...issues.map((issue) => issue.id),
          ...importRegistryByIssueId.keys()
        ]);
        const trackedIssueCount =
          [...trackedIssueIds].filter((issueId) => allIssuesById.has(issueId)).length
          + pullRequestLinks.length;
        totalTrackedIssueCount += trackedIssueCount;
        syncedIssuesCount = totalTrackedIssueCount;
        currentProgress = {
          phase: 'preparing',
          totalRepositoryCount: mappings.length,
          currentRepositoryIndex: mappingIndex + 1,
          currentRepositoryUrl: repository.url,
          detailLabel: `Calculated ${formatGitHubIssueCountLabel(trackedIssueCount)} to sync for ${repository.owner}/${repository.repo}.`
        };
        await persistRunningProgress(true);

        repositoryPlans.push({
          mapping,
          advancedSettings,
          repository,
          repositoryIndex: mappingIndex + 1,
          allIssues: eligibleIssues,
          issues,
          allIssuesById,
          pullRequestLinks,
          trackedIssueCount
        });
      } catch (error) {
        if (error instanceof SyncCancellationError || isGitHubRateLimitError(error)) {
          throw error;
        }

        recordRecoverableSyncFailure(ctx, recoverableFailures, error, failureContext);
        continue;
      }
    }

    totalTrackedIssueCount += externalLinkCount;
    syncedIssuesCount = totalTrackedIssueCount;

    recordCompanyBacklogSnapshotsFromPlans(repositoryPlans);

    if (repositoryPlans.length > 0) {
      const firstPlan = repositoryPlans[0];
      currentProgress = {
        phase: 'preparing',
        totalRepositoryCount: mappings.length,
        currentRepositoryIndex: firstPlan.repositoryIndex,
        currentRepositoryUrl: firstPlan.repository.url,
        completedIssueCount: completedTrackedIssueCount,
        totalIssueCount: totalTrackedIssueCount,
        detailLabel: 'Loading linked pull requests, review threads, and CI status before syncing.'
      };
    } else if (externalLinkCount > 0) {
      currentProgress = {
        phase: 'preparing',
        totalRepositoryCount: countExternalLinkRepositories(externalSyncWork),
        completedIssueCount: completedTrackedIssueCount,
        totalIssueCount: totalTrackedIssueCount,
        detailLabel: 'Loading linked GitHub issues and pull requests before syncing.'
      };
    } else {
      currentProgress = {
        phase: 'preparing',
        totalRepositoryCount: mappings.length,
        completedIssueCount: completedTrackedIssueCount,
        totalIssueCount: totalTrackedIssueCount,
        detailLabel: 'No GitHub issues need syncing right now.'
      };
    }
    await persistRunningProgress(true);

    for (const plan of repositoryPlans) {
      await throwIfSyncCancelled();

      try {
        const { mapping, advancedSettings, repository, repositoryIndex, allIssuesById, issues, pullRequestLinks } = plan;
        octokitLogContext.repositoryUrl = repository.url;
        const companyId = mapping.companyId;
        let availableLabels = companyId ? companyLabelDirectoryCache.get(companyId) : undefined;
        if (!availableLabels) {
          updateSyncFailureContext(failureContext, {
            phase: 'loading_paperclip_labels',
            repositoryUrl: repository.url,
            githubIssueNumber: undefined
          });
          availableLabels =
            supportsPaperclipLabelMapping && companyId
              ? await buildPaperclipLabelDirectory(ctx, companyId, paperclipApiBaseUrl)
              : new Map();
          if (companyId) {
            companyLabelDirectoryCache.set(companyId, availableLabels);
          }
        }

        const existingImportedPaperclipIssuesByUrl = await listImportedPaperclipIssuesForMapping(ctx, mapping);
        const importRegistryByIssueId = new Map(
          nextRegistry
            .filter((entry) => doesImportedIssueRecordMatchMapping(entry, mapping))
            .filter((entry) => doesImportedIssueMatchTarget(entry, options.target))
            .map((entry) => [entry.githubIssueId, entry])
        );
        const ensuredPaperclipIssueIds = new Map<number, string>();
        const createdIssueIds = new Set<number>();
        const skippedIssueIds = new Set<number>();
        const issueStatusSnapshotCache = new Map<number, GitHubIssueStatusSnapshot | null>();
        const pullRequestStatusCache = new Map<string, GitHubPullRequestStatusSnapshot>();
        const linkedPullRequestsByIssueNumber = new Map<number, GitHubLinkedPullRequestRecord[]>();
        currentProgress = {
          phase: 'preparing',
          totalRepositoryCount: mappings.length,
          currentRepositoryIndex: repositoryIndex,
          currentRepositoryUrl: repository.url,
          completedIssueCount: completedTrackedIssueCount,
          totalIssueCount: totalTrackedIssueCount,
          detailLabel: `Loading linked pull requests, review threads, and CI status for ${repository.owner}/${repository.repo}.`
        };
        await persistRunningProgress(true);

        try {
          const warmedLinkedPullRequests =
            options.target?.kind === 'issue'
              ? new Map<number, GitHubLinkedPullRequestRecord[]>()
              : await loadLinkedPullRequestsForOpenIssues(octokit, repository);
          for (const [issueNumber, linkedPullRequests] of warmedLinkedPullRequests.entries()) {
            linkedPullRequestsByIssueNumber.set(issueNumber, linkedPullRequests);
          }

          const openLinkedPullRequestNumbersByRepository = new Map<string, {
            repository: ParsedRepositoryReference;
            numbers: Set<number>;
          }>();
          for (const linkedPullRequests of warmedLinkedPullRequests.values()) {
            for (const pullRequest of linkedPullRequests) {
              if (pullRequest.state === 'OPEN') {
                const pullRequestRepository = requireRepositoryReference(pullRequest.repositoryUrl);
                const entry = openLinkedPullRequestNumbersByRepository.get(pullRequestRepository.url) ?? {
                  repository: pullRequestRepository,
                  numbers: new Set<number>()
                };
                entry.numbers.add(pullRequest.number);
                openLinkedPullRequestNumbersByRepository.set(pullRequestRepository.url, entry);
              }
            }
          }
          for (const pullRequestLink of pullRequestLinks) {
            const pullRequestRepository = requireRepositoryReference(pullRequestLink.data.repositoryUrl);
            const entry = openLinkedPullRequestNumbersByRepository.get(pullRequestRepository.url) ?? {
              repository: pullRequestRepository,
              numbers: new Set<number>()
            };
            entry.numbers.add(pullRequestLink.data.githubPullRequestNumber);
            openLinkedPullRequestNumbersByRepository.set(pullRequestRepository.url, entry);
          }

          for (const entry of openLinkedPullRequestNumbersByRepository.values()) {
            await warmGitHubPullRequestStatusCache(
              octokit,
              entry.repository,
              entry.numbers,
              pullRequestStatusCache
            );
          }
          await throwIfSyncCancelled();
        } catch (error) {
          if (error instanceof SyncCancellationError || isGitHubRateLimitError(error)) {
            throw error;
          }

          // Fall back to per-issue and per-PR lookups for any repository that
          // cannot be warmed in bulk. This preserves correctness for edge cases
          // and keeps existing behavior available.
        }

        currentProgress = {
          phase: 'importing',
          totalRepositoryCount: mappings.length,
          currentRepositoryIndex: repositoryIndex,
          currentRepositoryUrl: repository.url,
          completedIssueCount: completedTrackedIssueCount,
          totalIssueCount: totalTrackedIssueCount,
          detailLabel: `Importing issues from ${repository.owner}/${repository.repo}.`
        };
        await persistRunningProgress(true);

        for (const [issueIndex, issue] of issues.entries()) {
          await throwIfSyncCancelled();

          const createdIssueCountBefore = createdIssueIds.size;
          const skippedIssueCountBefore = skippedIssueIds.size;

          try {
            await ensurePaperclipIssueImported(
              ctx,
              mapping,
              advancedSettings,
              issue,
              availableLabels,
              paperclipApiBaseUrl,
              importRegistryByIssueId,
              existingImportedPaperclipIssuesByUrl,
              nextRegistry,
              ensuredPaperclipIssueIds,
              createdIssueIds,
              skippedIssueIds,
              failureContext
            );
          } catch (error) {
            recordRecoverableSyncFailure(ctx, recoverableFailures, error, failureContext);
          } finally {
            createdIssuesCount += createdIssueIds.size - createdIssueCountBefore;
            skippedIssuesCount += skippedIssueIds.size - skippedIssueCountBefore;
            markTrackedIssueProcessed(mapping, issue.id);
            currentProgress = {
              phase: 'importing',
              totalRepositoryCount: mappings.length,
              currentRepositoryIndex: repositoryIndex,
              currentRepositoryUrl: repository.url,
              completedIssueCount: completedTrackedIssueCount,
              totalIssueCount: totalTrackedIssueCount,
              currentIssueNumber: issue.number
            };
            await persistRunningProgress(issueIndex === issues.length - 1);
          }
        }

        const transferReconciliationResult = await reconcileTransferredImportedIssues(ctx, {
          octokit,
          sourceMapping: mapping,
          sourceRepository: repository,
          allMappings: settings.mappings,
          importedIssues: [...importRegistryByIssueId.values()].filter((importedIssue) =>
            doesImportedIssueMatchTarget(importedIssue, options.target)
          ),
          allIssuesById,
          nextRegistry,
          paperclipApiBaseUrl,
          syncFailureContext: failureContext,
          failures: recoverableFailures
        });
        updatedStatusesCount += transferReconciliationResult.updatedStatusesCount;
        updatedDescriptionsCount += transferReconciliationResult.updatedDescriptionsCount;

        const importedIssuesForSynchronization = [...importRegistryByIssueId.values()].filter((importedIssue) =>
          allIssuesById.has(importedIssue.githubIssueId) &&
          doesImportedIssueMatchTarget(importedIssue, options.target)
        );
        const newlyImportedIssuesForMaintainerWarmup: GitHubIssueRecord[] =
          advancedSettings.defaultStatus === 'todo'
            ? []
            : importedIssuesForSynchronization
                .filter((importedIssue) => createdIssueIds.has(importedIssue.githubIssueId))
                .map((importedIssue) => allIssuesById.get(importedIssue.githubIssueId))
                .filter(
                  (githubIssue): githubIssue is GitHubIssueRecord =>
                    githubIssue !== undefined && githubIssue.state === 'open'
                )
                .filter(
                  (githubIssue) => !(linkedPullRequestsByIssueNumber.get(githubIssue.number) ?? []).some(
                    (pullRequest) => pullRequest.state === 'OPEN'
                  )
                );

        if (newlyImportedIssuesForMaintainerWarmup.length > 0) {
          await warmGitHubRepositoryMaintainerCache({
            octokit,
            repository,
            githubIssues: newlyImportedIssuesForMaintainerWarmup,
            maintainerCache: repositoryMaintainerCache
          });
          await throwIfSyncCancelled();
        }

        currentProgress = {
          phase: 'syncing',
          totalRepositoryCount: mappings.length,
          currentRepositoryIndex: repositoryIndex,
          currentRepositoryUrl: repository.url,
          completedIssueCount: completedTrackedIssueCount,
          totalIssueCount: totalTrackedIssueCount
        };
        await persistRunningProgress(true);
        await throwIfSyncCancelled();

        const synchronizationResult = await synchronizePaperclipIssueStatuses(
          ctx,
          octokit,
          repository,
          mapping,
          advancedSettings,
          allIssuesById,
          importedIssuesForSynchronization,
          createdIssueIds,
          availableLabels,
          paperclipApiBaseUrl,
          linkedPullRequestsByIssueNumber,
          issueStatusSnapshotCache,
          pullRequestStatusCache,
          repositoryMaintainerCache,
          failureContext,
          recoverableFailures,
          async () => ctx.state.set(IMPORT_REGISTRY_SCOPE, nextRegistry),
          throwIfSyncCancelled,
          async (params) => {
            const recorded = recordCompanyActivityMetricEvent(companyKpiState, {
              companyId: params.companyId,
              metric: 'githubIssuesClosedCount',
              eventKey: `${params.repositoryUrl}/issues/${params.githubIssueNumber}:${coerceDate(params.occurredAt).toISOString()}`,
              repositoryUrl: params.repositoryUrl,
              occurredAt: params.occurredAt
            });
            companyKpiState = recorded.state;
            companyKpiStateDirty = companyKpiStateDirty || recorded.recorded;
          },
          async (progress) => {
            markTrackedIssueProcessed(mapping, progress.githubIssueId);
            currentProgress = {
              phase: 'syncing',
              totalRepositoryCount: mappings.length,
              currentRepositoryIndex: repositoryIndex,
              currentRepositoryUrl: repository.url,
              completedIssueCount: completedTrackedIssueCount,
              totalIssueCount: totalTrackedIssueCount,
              ...(progress.currentIssueNumber !== undefined
                ? { currentIssueNumber: progress.currentIssueNumber }
                : {})
            };
            await persistRunningProgress(progress.completedIssueCount === progress.totalIssueCount);
          }
        );
        updatedStatusesCount += synchronizationResult.updatedStatusesCount;
        updatedLabelsCount += synchronizationResult.updatedLabelsCount;
        updatedDescriptionsCount += synchronizationResult.updatedDescriptionsCount;

        const pullRequestSynchronizationResult = await synchronizePaperclipPullRequestIssueStatuses(
          ctx,
          octokit,
          mapping,
          advancedSettings,
          pullRequestLinks,
          paperclipApiBaseUrl,
          pullRequestStatusCache,
          failureContext,
          recoverableFailures,
          remoteActionRegistry,
          async () => {
            const compacted = normalizeRemoteActionRegistry(remoteActionRegistry);
            remoteActionRegistry.splice(0, remoteActionRegistry.length, ...compacted);
            await ctx.state.set(REMOTE_ACTION_REGISTRY_SCOPE, remoteActionRegistry);
          },
          throwIfSyncCancelled,
          async (progress) => {
            markTrackedPullRequestIssueProcessed(mapping, progress.pullRequestLink);
            const pullRequestRepository = requireRepositoryReference(progress.pullRequestLink.data.repositoryUrl);
            currentProgress = {
              phase: 'syncing',
              totalRepositoryCount: mappings.length,
              currentRepositoryIndex: repositoryIndex,
              currentRepositoryUrl: repository.url,
              completedIssueCount: completedTrackedIssueCount,
              totalIssueCount: totalTrackedIssueCount,
              detailLabel: `Synced pull request #${progress.pullRequestLink.data.githubPullRequestNumber} in ${pullRequestRepository.owner}/${pullRequestRepository.repo}.`
            };
            await persistRunningProgress(progress.completedIssueCount === progress.totalIssueCount);
          }
        );
        updatedStatusesCount += pullRequestSynchronizationResult.updatedStatusesCount;
      } catch (error) {
        if (error instanceof SyncCancellationError || isGitHubRateLimitError(error)) {
          throw error;
        }

        recordRecoverableSyncFailure(ctx, recoverableFailures, error, failureContext);
        continue;
      }
    }

    for (const [externalIssueIndex, issueLink] of externalSyncWork.issueLinks.entries()) {
      await throwIfSyncCancelled();

      try {
        const companyId = normalizeCompanyId(issueLink.data.companyId);
        if (!companyId) {
          continue;
        }

        const repository = requireRepositoryReference(issueLink.data.repositoryUrl);
        octokitLogContext.repositoryUrl = repository.url;
        const advancedSettings = getCompanyAdvancedSettings(settings, companyId);
        let availableLabels = companyLabelDirectoryCache.get(companyId);
        if (!availableLabels) {
          updateSyncFailureContext(failureContext, {
            phase: 'loading_paperclip_labels',
            repositoryUrl: repository.url,
            githubIssueNumber: issueLink.data.githubIssueNumber
          });
          availableLabels =
            supportsPaperclipLabelMapping
              ? await buildPaperclipLabelDirectory(ctx, companyId, paperclipApiBaseUrl)
              : new Map();
          companyLabelDirectoryCache.set(companyId, availableLabels);
        }

        currentProgress = {
          phase: 'syncing',
          totalRepositoryCount: Math.max(mappings.length, countExternalLinkRepositories(externalSyncWork)),
          currentRepositoryUrl: repository.url,
          completedIssueCount: completedTrackedIssueCount,
          totalIssueCount: totalTrackedIssueCount,
          currentIssueNumber: issueLink.data.githubIssueNumber,
          detailLabel: `Syncing linked GitHub issue #${issueLink.data.githubIssueNumber} in ${repository.owner}/${repository.repo}.`
        };
        await persistRunningProgress(true);
        updateSyncFailureContext(failureContext, {
          phase: 'evaluating_github_status',
          repositoryUrl: repository.url,
          githubIssueNumber: issueLink.data.githubIssueNumber
        });
        const response = await octokit.rest.issues.get({
          owner: repository.owner,
          repo: repository.repo,
          issue_number: issueLink.data.githubIssueNumber,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        });
        const githubIssue = normalizeGitHubIssueRecord(response.data as GitHubApiIssueRecord);
        if ((response.data as GitHubApiIssueRecord).pull_request) {
          continue;
        }

        const virtualMapping: RepositoryMapping = {
          id: `external-link:${companyId}:${repository.url}`,
          repositoryUrl: repository.url,
          paperclipProjectName: '',
          ...(issueLink.data.paperclipProjectId ? { paperclipProjectId: issueLink.data.paperclipProjectId } : {}),
          companyId
        };
        const existingImportedIssue = nextRegistry.find((entry) =>
          entry.paperclipIssueId === issueLink.paperclipIssueId
          && entry.companyId === companyId
          && entry.repositoryUrl === repository.url
        );
        const importedIssue = existingImportedIssue ?? upsertImportedIssueRecord(nextRegistry, {
          mappingId: virtualMapping.id,
          githubIssueId: githubIssue.id,
          githubIssueNumber: githubIssue.number,
          paperclipIssueId: issueLink.paperclipIssueId,
          importedAt: issueLink.createdAt ?? issueLink.data.syncedAt,
          lastSeenCommentCount: issueLink.data.commentsCount,
          lastSeenGitHubState: issueLink.data.githubIssueState,
          linkedPullRequestCommentCounts: [],
          repositoryUrl: repository.url,
          ...(issueLink.data.paperclipProjectId ? { paperclipProjectId: issueLink.data.paperclipProjectId } : {}),
          companyId
        });
        if (!existingImportedIssue) {
          // Entity-only links previously used a temporary record while persisting
          // an unrelated registry array. Establish the durable baseline before
          // any status action so failures and worker restarts cannot consume a
          // trusted comment or lose a pending wake.
          await ctx.state.set(IMPORT_REGISTRY_SCOPE, nextRegistry);
        }
        const synchronizationResult = await synchronizePaperclipIssueStatuses(
          ctx,
          octokit,
          repository,
          virtualMapping,
          advancedSettings,
          new Map([[githubIssue.id, githubIssue]]),
          [importedIssue],
          new Set(),
          availableLabels,
          paperclipApiBaseUrl,
          new Map(),
          new Map(),
          new Map(),
          repositoryMaintainerCache,
          failureContext,
          recoverableFailures,
          async () => ctx.state.set(IMPORT_REGISTRY_SCOPE, nextRegistry),
          throwIfSyncCancelled,
          async (params) => {
            const recorded = recordCompanyActivityMetricEvent(companyKpiState, {
              companyId: params.companyId,
              metric: 'githubIssuesClosedCount',
              eventKey: `${params.repositoryUrl}/issues/${params.githubIssueNumber}:${coerceDate(params.occurredAt).toISOString()}`,
              repositoryUrl: params.repositoryUrl,
              occurredAt: params.occurredAt
            });
            companyKpiState = recorded.state;
            companyKpiStateDirty = companyKpiStateDirty || recorded.recorded;
          },
          async (progress) => {
            completedTrackedIssueCount += 1;
            currentProgress = {
              phase: 'syncing',
              totalRepositoryCount: Math.max(mappings.length, countExternalLinkRepositories(externalSyncWork)),
              currentRepositoryUrl: repository.url,
              completedIssueCount: completedTrackedIssueCount,
              totalIssueCount: totalTrackedIssueCount,
              ...(progress.currentIssueNumber !== undefined
                ? { currentIssueNumber: progress.currentIssueNumber }
                : {})
            };
            await persistRunningProgress(externalIssueIndex === externalSyncWork.issueLinks.length - 1);
          }
        );
        updatedStatusesCount += synchronizationResult.updatedStatusesCount;
        updatedLabelsCount += synchronizationResult.updatedLabelsCount;
        updatedDescriptionsCount += synchronizationResult.updatedDescriptionsCount;
      } catch (error) {
        if (error instanceof SyncCancellationError || isGitHubRateLimitError(error)) {
          throw error;
        }

        recordRecoverableSyncFailure(ctx, recoverableFailures, error, failureContext);
        continue;
      }
    }

    const externalPullRequestLinksByCompanyId = new Map<string, GitHubPullRequestLinkRecord[]>();
    for (const pullRequestLink of externalSyncWork.pullRequestLinks) {
      const companyId = normalizeCompanyId(pullRequestLink.data.companyId);
      if (!companyId) {
        continue;
      }

      const companyLinks = externalPullRequestLinksByCompanyId.get(companyId) ?? [];
      companyLinks.push(pullRequestLink);
      externalPullRequestLinksByCompanyId.set(companyId, companyLinks);
    }

    for (const [companyId, pullRequestLinks] of externalPullRequestLinksByCompanyId.entries()) {
      await throwIfSyncCancelled();

      try {
        const firstRepositoryUrl = pullRequestLinks[0]?.data.repositoryUrl;
        if (!firstRepositoryUrl) {
          continue;
        }

        const repository = requireRepositoryReference(firstRepositoryUrl);
        octokitLogContext.repositoryUrl = repository.url;
        currentProgress = {
          phase: 'syncing',
          totalRepositoryCount: Math.max(mappings.length, countExternalLinkRepositories(externalSyncWork)),
          currentRepositoryUrl: repository.url,
          completedIssueCount: completedTrackedIssueCount,
          totalIssueCount: totalTrackedIssueCount,
          detailLabel: `Syncing ${pullRequestLinks.length} linked GitHub pull request${pullRequestLinks.length === 1 ? '' : 's'}.`
        };
        await persistRunningProgress(true);
        const pullRequestStatusCache = new Map<string, GitHubPullRequestStatusSnapshot>();
        const synchronizationResult = await synchronizePaperclipPullRequestIssueStatuses(
          ctx,
          octokit,
          {
            id: `external-link:${companyId}:${repository.url}`,
            repositoryUrl: repository.url,
            paperclipProjectName: '',
            companyId
          },
          getCompanyAdvancedSettings(settings, companyId),
          pullRequestLinks,
          paperclipApiBaseUrl,
          pullRequestStatusCache,
          failureContext,
          recoverableFailures,
          remoteActionRegistry,
          async () => {
            const compacted = normalizeRemoteActionRegistry(remoteActionRegistry);
            remoteActionRegistry.splice(0, remoteActionRegistry.length, ...compacted);
            await ctx.state.set(REMOTE_ACTION_REGISTRY_SCOPE, remoteActionRegistry);
          },
          throwIfSyncCancelled,
          async (progress) => {
            completedTrackedIssueCount += 1;
            const pullRequestRepository = requireRepositoryReference(progress.pullRequestLink.data.repositoryUrl);
            currentProgress = {
              phase: 'syncing',
              totalRepositoryCount: Math.max(mappings.length, countExternalLinkRepositories(externalSyncWork)),
              currentRepositoryUrl: pullRequestRepository.url,
              completedIssueCount: completedTrackedIssueCount,
              totalIssueCount: totalTrackedIssueCount,
              detailLabel: `Synced pull request #${progress.pullRequestLink.data.githubPullRequestNumber} in ${pullRequestRepository.owner}/${pullRequestRepository.repo}.`
            };
            await persistRunningProgress(progress.completedIssueCount === progress.totalIssueCount);
          }
        );
        updatedStatusesCount += synchronizationResult.updatedStatusesCount;
      } catch (error) {
        if (error instanceof SyncCancellationError || isGitHubRateLimitError(error)) {
          throw error;
        }

        recordRecoverableSyncFailure(ctx, recoverableFailures, error, failureContext);
        continue;
      }
    }

    if (recoverableFailures.length > 0) {
      const primaryFailure = recoverableFailures[0];
      const errorDetails = buildSyncErrorDetails(primaryFailure.error, primaryFailure.context);
      const next = {
        ...currentSettings,
        syncState: createErrorSyncState({
          message: buildRecoverableSyncFailureMessage(
            primaryFailure.error,
            primaryFailure.context,
            recoverableFailures.length
          ),
          trigger,
          syncedIssuesCount,
          createdIssuesCount,
          skippedIssuesCount,
          erroredIssuesCount: recoverableFailures.length,
          progress: currentProgress,
          errorDetails,
          recentFailures: buildRecentSyncFailureLogEntries(recoverableFailures)
        })
      };
      await saveSettingsSyncState(ctx, currentSettings, next.syncState, targetCompanyId);
      await ctx.state.set(IMPORT_REGISTRY_SCOPE, nextRegistry);
      return materializeScopedSettings(next, config, targetCompanyId);
    }

    const nextSyncState = {
      status: 'success' as const,
      message: `${options.target ? `GitHub sync for ${options.target.displayLabel} is complete. ` : 'Sync complete. '}Imported ${createdIssuesCount} issues, updated ${updatedStatusesCount} issue status${updatedStatusesCount === 1 ? '' : 'es'}, updated ${updatedLabelsCount} issue label set${updatedLabelsCount === 1 ? '' : 's'}, updated ${updatedDescriptionsCount} issue description${updatedDescriptionsCount === 1 ? '' : 's'}, and skipped ${skippedIssuesCount} already-synced issue${skippedIssuesCount === 1 ? '' : 's'}.`,
      checkedAt: new Date().toISOString(),
      syncedIssuesCount,
      createdIssuesCount,
      skippedIssuesCount,
      erroredIssuesCount: 0,
      lastRunTrigger: trigger
    };
    const next = await saveSettingsSyncState(ctx, currentSettings, nextSyncState, targetCompanyId);
    await ctx.state.set(IMPORT_REGISTRY_SCOPE, nextRegistry);
    return next;
  } catch (error) {
    if (error instanceof SyncCancellationError) {
      const next = await saveSettingsSyncState(
        ctx,
        currentSettings,
        createCancelledSyncState({
          message: buildCancelledSyncMessage(options.target, currentProgress),
          trigger,
          syncedIssuesCount,
          createdIssuesCount,
          skippedIssuesCount,
          erroredIssuesCount: recoverableFailures.length,
          progress: currentProgress
        }),
        targetCompanyId
      );
      await ctx.state.set(IMPORT_REGISTRY_SCOPE, nextRegistry);
      return next;
    }

    const errorDetails = buildSyncErrorDetails(error, failureContext);
    const next = {
      ...currentSettings,
      syncState: createErrorSyncState({
        message: buildSyncFailureMessage(error, failureContext),
        trigger,
        syncedIssuesCount,
        createdIssuesCount,
        skippedIssuesCount,
        erroredIssuesCount: recoverableFailures.length,
        progress: currentProgress,
        errorDetails,
        recentFailures: appendRecentSyncFailureLogEntry(
          buildRecentSyncFailureLogEntries(recoverableFailures),
          buildSyncFailureLogEntry(error, failureContext)
        )
      })
    };
    await saveSettingsSyncState(ctx, currentSettings, next.syncState, targetCompanyId);
    await ctx.state.set(IMPORT_REGISTRY_SCOPE, nextRegistry);
    return materializeScopedSettings(next, config, targetCompanyId);
  } finally {
    await flushCompanyKpiState();
  }
}

async function startSync(
  ctx: PluginSetupContext,
  trigger: 'manual' | 'schedule' | 'retry',
  options: {
    awaitCompletion?: boolean;
    paperclipApiBaseUrl?: string;
    target?: ResolvedSyncTarget;
  } = {}
): Promise<GitHubSyncSettings> {
  if (activeSyncPromise) {
    if (options.awaitCompletion) {
      return activeSyncPromise;
    }

    const quickResult = await waitForSyncResultWithinGracePeriod(
      activeSyncPromise,
      MANUAL_SYNC_RESPONSE_GRACE_PERIOD_MS
    );

    return quickResult ?? await getActiveOrCurrentSyncState(ctx);
  }

  await reconcileOrphanedRunningSyncState(ctx, options.target?.companyId);

  const targetCompanyId = normalizeCompanyId(options.target?.companyId);
  let config: GitHubSyncConfig;
  let persistedSettings: GitHubSyncSettings;
  try {
    [config, persistedSettings] = await Promise.all([
      getResolvedConfig(ctx, targetCompanyId, { requireCompanyScope: true }),
      ctx.state.get(SETTINGS_SCOPE).then((value) => normalizeSettings(value))
    ]);
  } catch (error) {
    if (!isCompanyScopeDeniedError(error)) {
      throw error;
    }
    // The host refused to scope plugin config for this company and never delivered one, so the
    // company has no saved GitHub Sync plugin config. Record the operator-facing sync error
    // instead of continuing with an empty or worker-local fallback config.
    return createUnexpectedSyncErrorResult(ctx, trigger, error, targetCompanyId);
  }
  const token = await resolveGithubToken(ctx, {
    companyId: targetCompanyId,
    config,
    settings: persistedSettings
  }).catch(() => '');
  let currentSettings = sanitizeSettingsForCurrentSetup(materializeScopedSettings(persistedSettings, config, targetCompanyId), {
    hasToken: Boolean(token.trim()),
    hasMappings: getSyncableMappingsForScope(persistedSettings.mappings, targetCompanyId).length > 0
  });

  const nextPaperclipApiBaseUrl =
    trigger === 'manual'
      ? resolveTrustedPaperclipApiBaseUrlInput(options.paperclipApiBaseUrl, persistedSettings, config, targetCompanyId)
      : getConfiguredPaperclipApiBaseUrl(persistedSettings, config, targetCompanyId);

  if (nextPaperclipApiBaseUrl !== currentSettings.paperclipApiBaseUrl) {
    const nextPersistedSettings = upsertScopedPaperclipApiBaseUrl(
      {
        ...persistedSettings,
        updatedAt: new Date().toISOString()
      },
      nextPaperclipApiBaseUrl,
      targetCompanyId
    );
    await ctx.state.set(SETTINGS_SCOPE, nextPersistedSettings);
    await ctx.state.set(SYNC_STATE_SCOPE, currentSettings.syncState);
    currentSettings = materializeScopedSettings(nextPersistedSettings, config, targetCompanyId);
  }

  if (JSON.stringify(currentSettings.syncState) !== JSON.stringify(getScopedSyncState(persistedSettings, targetCompanyId))) {
    await saveSettingsSyncState(ctx, persistedSettings, currentSettings.syncState, targetCompanyId);
  }

  if (getActiveGitHubRateLimitPause(currentSettings.syncState)) {
    return currentSettings;
  }

  if (trigger !== 'manual' && !token.trim()) {
    return currentSettings;
  }

  const externalSyncWork = await listExternalGitHubLinkSyncWork(ctx, currentSettings.mappings, options.target);
  const externalLinkCount = externalSyncWork.issueLinks.length + externalSyncWork.pullRequestLinks.length;

  if (
    trigger !== 'manual'
    && getSyncableMappingsForTarget(currentSettings.mappings, options.target).length === 0
    && externalLinkCount === 0
  ) {
    return currentSettings;
  }

  await setSyncCancellationRequest(ctx, null);

  const runningStatePromise = (async () => {
    const syncableMappings = getSyncableMappingsForTarget(currentSettings.mappings, options.target);
    const syncState = createRunningSyncState(currentSettings.syncState, trigger, {
      syncedIssuesCount: 0,
      createdIssuesCount: 0,
      skippedIssuesCount: 0,
      erroredIssuesCount: 0,
      message: getSyncTargetRunningMessage(options.target),
      progress: {
        phase: 'preparing',
        totalRepositoryCount: syncableMappings.length + countExternalLinkRepositories(externalSyncWork)
      }
    });
    activeRunningSyncState = {
      ...currentSettings,
      syncState
    };
    activeRunningSyncCompanyId = targetCompanyId;
    return saveSettingsSyncState(ctx, currentSettings, syncState, targetCompanyId);
  })();

  activeSyncPromise = (async () => {
    try {
      await runningStatePromise;
      return await performSync(ctx, trigger, {
        resolvedToken: token,
        target: options.target,
        externalSyncWork
      });
    } catch (error) {
      return await createUnexpectedSyncErrorResult(ctx, trigger, error, targetCompanyId);
    } finally {
      await setSyncCancellationRequest(ctx, null);
      activePaperclipApiAuthTokensByCompanyId = null;
      activeRunningSyncState = null;
      activeRunningSyncCompanyId = undefined;
      activeSyncPromise = null;
    }
  })();

  if (options.awaitCompletion) {
    return activeSyncPromise;
  }

  const quickResult = await waitForSyncResultWithinGracePeriod(
    activeSyncPromise,
    MANUAL_SYNC_RESPONSE_GRACE_PERIOD_MS
  );

  if (quickResult) {
    return quickResult;
  }

  try {
    return await runningStatePromise;
  } catch {
    if (activeSyncPromise) {
      return activeSyncPromise;
    }

    return getActiveOrCurrentSyncState(ctx);
  }
}

async function persistIssueInteractionEvent(
  ctx: PluginSetupContext,
  event: IssueInteractionEvent
): Promise<void> {
  const sanitized = sanitizeIssueInteractionEvent(event);
  const contentAddress = createHash('sha256').update(JSON.stringify(sanitized)).digest('hex');
  await ctx.entities.upsert({
    entityType: ISSUE_INTERACTION_ENTITY_TYPE,
    scopeKind: 'issue',
    scopeId: sanitized.paperclipIssueId,
    externalId: `event:${contentAddress}`,
    title: `${sanitized.source}: ${sanitized.action}`,
    status: sanitized.outcome,
    data: { ...sanitized }
  });
}

async function listIssueInteractionEvents(
  ctx: PluginSetupContext,
  companyId: string,
  paperclipIssueId: string,
  range: { from: string; to: string }
): Promise<{
  events: IssueInteractionEvent[];
  ledgerStartedAt: string | null;
  integrity: { malformedRows: number; conflictingKeys: number; scanTruncated: boolean; scannedRows: number };
}> {
  const byDedupeKey = new Map<string, { event: IssueInteractionEvent; serialized: string }>();
  const conflictingKeys = new Set<string>();
  let malformedRows = 0;
  let scannedRows = 0;
  let scanTruncated = false;
  let ledgerStartedAt: string | null = null;
  const fromMs = Date.parse(range.from);
  const toMs = Date.parse(range.to);

  // The host's entity list only filters by plugin, entity type, and external id; it ignores
  // `scopeKind`/`scopeId` (server/src/services/plugin-registry.ts `listEntities`, through
  // 2026.831.1). Every page may therefore carry rows from other issues. Those rows are skipped
  // without counting toward the per-issue scan cap: counting them made every issue's scan hit
  // ISSUE_INTERACTION_MAX_SCAN_ROWS as soon as the company-wide ledger exceeded the cap, which
  // refused every status transition. A separate hard ceiling still bounds the total listing.
  let listedRows = 0;
  outer: for (let offset = 0; ; ) {
    const page = await ctx.entities.list({
      entityType: ISSUE_INTERACTION_ENTITY_TYPE,
      scopeKind: 'issue',
      scopeId: paperclipIssueId,
      limit: 100,
      offset
    });
    for (const entry of page) {
      listedRows += 1;
      if (listedRows > ISSUE_INTERACTION_MAX_LIST_ROWS) {
        scanTruncated = true;
        break outer;
      }
      if (entry.scopeKind !== 'issue' || entry.scopeId !== paperclipIssueId) continue;
      const raw = entry.data as Record<string, unknown> | null;
      if (raw?.companyId !== companyId || raw?.paperclipIssueId !== paperclipIssueId) continue;
      if (scannedRows >= ISSUE_INTERACTION_MAX_SCAN_ROWS) {
        scanTruncated = true;
        break outer;
      }
      scannedRows += 1;
      try {
        const event = sanitizeIssueInteractionEvent(raw as unknown as IssueInteractionEvent);
        if (ledgerStartedAt === null || event.occurredAt < ledgerStartedAt) ledgerStartedAt = event.occurredAt;
        const serialized = JSON.stringify(event);
        const existing = byDedupeKey.get(event.dedupeKey);
        if (existing && existing.serialized !== serialized) conflictingKeys.add(event.dedupeKey);
        else if (!existing) byDedupeKey.set(event.dedupeKey, { event, serialized });
      } catch {
        malformedRows += 1;
      }
    }
    if (page.length < 100) break;
    offset += page.length;
  }

  const events = [...byDedupeKey.entries()]
    .filter(([dedupeKey, { event }]) => {
      if (conflictingKeys.has(dedupeKey)) return false;
      const timestamp = Date.parse(event.occurredAt);
      return timestamp >= fromMs && timestamp < toMs;
    })
    .map(([, value]) => value.event);
  return {
    events,
    ledgerStartedAt,
    integrity: { malformedRows, conflictingKeys: conflictingKeys.size, scanTruncated, scannedRows }
  };
}

async function buildIssueInteractionSummaryForTool(
  ctx: PluginSetupContext,
  input: Record<string, unknown>,
  runCtx: ToolRunContext
) {
  const paperclipIssueId = normalizeOptionalToolString(input.paperclipIssueId);
  if (!paperclipIssueId) throw new Error('paperclipIssueId is required.');
  const issue = await ctx.issues.get(paperclipIssueId, runCtx.companyId);
  if (!issue) throw new Error('Paperclip issue was not found in the authenticated company.');
  const range = parseIssueInteractionRange({ from: input.from, to: input.to });
  const ledger = await listIssueInteractionEvents(ctx, runCtx.companyId, paperclipIssueId, range);
  return buildIssueInteractionSummary({
    companyId: runCtx.companyId,
    paperclipIssueId,
    range,
    events: ledger.events,
    ledgerStartedAt: ledger.ledgerStartedAt,
    integrity: ledger.integrity
  });
}

function trackedMutationOutcome(result: ToolResult): 'changed' | 'noop' | 'failed' {
  if (result.error) return 'failed';
  const content = typeof result.content === 'string' ? result.content.toLowerCase() : '';
  if (/\bno (?:github )?.*changes? (?:were )?requested\b/.test(content) || /\bwas already\b/.test(content) || /\bis already\b/.test(content)) {
    return 'noop';
  }
  return 'changed';
}

function resolveTrackedMutationRemoteFromInput(input: Record<string, unknown>): {
  repositoryUrl?: string;
  kind?: 'issue' | 'pull_request';
  number?: number;
} | undefined {
  const reference = normalizeOptionalToolString(input.reference);
  const issueReference = reference ? parseGitHubIssueHtmlUrl(reference) : undefined;
  const pullRequestReference = (reference ? parseGitHubPullRequestHtmlUrl(reference) : undefined)
    ?? parseGitHubPullRequestHtmlUrl(normalizeOptionalToolString(input.pullRequestUrl) ?? '');
  const explicitRepository = parseRepositoryReference(normalizeOptionalToolString(input.repository) ?? '');
  const explicitKind = normalizeIssueGitHubLinkKind(input.kind);
  const numericReference = normalizePositiveIntegerReference(input.reference);
  const explicitIssueNumber = normalizeToolPositiveInteger(input.issueNumber);
  const explicitPullRequestNumber = normalizeToolPositiveInteger(input.pullRequestNumber);

  let kind: 'issue' | 'pull_request' | undefined;
  let number: number | undefined;
  let repository = explicitRepository;
  if (explicitKind === 'issue') {
    kind = 'issue';
    number = issueReference?.issueNumber ?? numericReference ?? explicitIssueNumber;
    repository = parseRepositoryReference(issueReference?.repositoryUrl ?? '') ?? explicitRepository;
  } else if (explicitKind === 'pull_request') {
    kind = 'pull_request';
    number = pullRequestReference?.pullRequestNumber ?? explicitPullRequestNumber ?? numericReference;
    repository = parseRepositoryReference(pullRequestReference?.repositoryUrl ?? '') ?? explicitRepository;
  } else if (issueReference || explicitIssueNumber) {
    kind = 'issue';
    number = issueReference?.issueNumber ?? explicitIssueNumber;
    repository = parseRepositoryReference(issueReference?.repositoryUrl ?? '') ?? explicitRepository;
  } else if (pullRequestReference || explicitPullRequestNumber) {
    kind = 'pull_request';
    number = pullRequestReference?.pullRequestNumber ?? explicitPullRequestNumber;
    repository = parseRepositoryReference(pullRequestReference?.repositoryUrl ?? '') ?? explicitRepository;
  }

  if (!repository && !kind && !number) return undefined;
  return { repositoryUrl: repository?.url, kind, number };
}

const TRACKED_ISSUE_MUTATIONS = new Set([
  'update_issue',
  'assign_to_current_user',
  'add_issue_comment'
]);
const TRACKED_PULL_REQUEST_MUTATIONS = new Set([
  'update_pull_request',
  'request_pull_request_reviewers',
  'add_pull_request_to_project',
  'upload_pull_request_asset',
  'submit_pull_request_review',
  'create_check_run',
  'add_pull_request_labels',
  'remove_pull_request_labels'
]);

async function resolveTrackedMutationRemote(
  ctx: PluginSetupContext,
  action: string,
  input: Record<string, unknown>,
  runCtx: ToolRunContext
): Promise<ReturnType<typeof resolveTrackedMutationRemoteFromInput>> {
  const fallback = resolveTrackedMutationRemoteFromInput(input);
  try {
    if (TRACKED_ISSUE_MUTATIONS.has(action)) {
      const target = await resolveGitHubIssueToolTarget(ctx, runCtx, input);
      return { repositoryUrl: target.repository.url, kind: 'issue', number: target.issueNumber };
    }
    if (TRACKED_PULL_REQUEST_MUTATIONS.has(action)) {
      const target = await resolveGitHubPullRequestToolTarget(ctx, runCtx, input);
      return { repositoryUrl: target.repository.url, kind: 'pull_request', number: target.pullRequestNumber };
    }
    if (action === 'create_pull_request') {
      const explicitRepository = parseRepositoryReference(normalizeOptionalToolString(input.repository) ?? '');
      const paperclipIssueId = normalizeOptionalToolString(input.paperclipIssueId);
      const repository = explicitRepository ?? (paperclipIssueId
        ? (await resolveIssueGitHubLinkMapping(ctx, { companyId: runCtx.companyId, issueId: paperclipIssueId })).repository
        : undefined);
      if (repository) return { repositoryUrl: repository.url, kind: 'pull_request' };
    }
  } catch {
    // Attribution must never change mutation behavior; the mutation path returns its own validation error.
  }
  return fallback;
}

function resolveTrackedMutationResultRemote(
  result: ToolResult,
  fallback: ReturnType<typeof resolveTrackedMutationRemoteFromInput>
): ReturnType<typeof resolveTrackedMutationRemoteFromInput> {
  const data = result.data && typeof result.data === 'object'
    ? result.data as Record<string, unknown>
    : {};
  const pullRequest = data.pullRequest && typeof data.pullRequest === 'object'
    ? data.pullRequest as Record<string, unknown>
    : {};
  const issue = data.issue && typeof data.issue === 'object'
    ? data.issue as Record<string, unknown>
    : {};
  const repository = parseRepositoryReference(
    normalizeOptionalToolString(data.repository)
      ?? normalizeOptionalToolString(data.repositoryUrl)
      ?? fallback?.repositoryUrl
      ?? ''
  );
  const pullRequestNumber = normalizeToolPositiveInteger(data.pullRequestNumber)
    ?? normalizeToolPositiveInteger(data.githubPullRequestNumber)
    ?? normalizeToolPositiveInteger(pullRequest.number);
  const issueNumber = normalizeToolPositiveInteger(data.issueNumber)
    ?? normalizeToolPositiveInteger(data.githubIssueNumber)
    ?? normalizeToolPositiveInteger(issue.number);
  const kind = pullRequestNumber
    ? 'pull_request'
    : issueNumber ? 'issue' : fallback?.kind;
  const number = kind === 'pull_request'
    ? pullRequestNumber ?? fallback?.number
    : kind === 'issue' ? issueNumber ?? fallback?.number : fallback?.number;
  if (!repository && !kind && !number) return undefined;
  return { repositoryUrl: repository?.url, kind, number };
}

async function executeTrackedGitHubMutation(
  ctx: PluginSetupContext,
  action: string,
  params: unknown,
  runCtx: ToolRunContext,
  fn: () => Promise<ToolResult>
): Promise<ToolResult> {
  return executeGitHubTool(async () => {
    const input = getToolInputRecord(params);
    const paperclipIssueId = normalizeOptionalToolString(input.paperclipIssueId);
    if (paperclipIssueId && !await ctx.issues.get(paperclipIssueId, runCtx.companyId)) {
      throw new Error('Paperclip issue was not found in the authenticated company.');
    }
    const startedAt = new Date();
    if (!paperclipIssueId) return fn();

    const runRecord = runCtx as unknown as Record<string, unknown>;
    const fingerprintInput = JSON.stringify(input, Object.keys(input).sort());
    const fingerprint = createHash('sha256').update(fingerprintInput).digest('hex').slice(0, 24);
    const runId = normalizeOptionalToolString(runRecord.runId);
    const remote = await resolveTrackedMutationRemote(ctx, action, input, runCtx);
    const attemptId = createHash('sha256')
      .update([runId ?? 'no-run-id', action, fingerprint, startedAt.toISOString(), randomUUID()].join('\n'))
      .digest('hex');
    const dedupeBase = `agent_tool:${attemptId}`;

    await persistIssueInteractionEvent(ctx, {
      schemaVersion: 1,
      companyId: runCtx.companyId,
      paperclipIssueId,
      occurredAt: startedAt.toISOString(),
      category: action === 'link_github_item'
        ? 'paperclip_link'
        : action.includes('comment') || action.includes('reply') ? 'comment' : 'github_write',
      action,
      source: 'agent_tool',
      actor: {
        agentId: normalizeOptionalToolString(runRecord.agentId),
        runId,
        llmModel: normalizeOptionalToolString(input.llmModel)
      },
      ...(remote ? { remote } : {}),
      outcome: 'observed',
      durationMs: 0,
      dedupeKey: `${dedupeBase}:intent`
    });

    const result = await executeGitHubTool(fn);
    const resultRemote = resolveTrackedMutationResultRemote(result, remote);
    const durationMs = Math.max(0, Date.now() - startedAt.getTime());

    try {
      await persistIssueInteractionEvent(ctx, {
        schemaVersion: 1,
        companyId: runCtx.companyId,
        paperclipIssueId,
        occurredAt: startedAt.toISOString(),
        category: action === 'link_github_item'
          ? 'paperclip_link'
          : action.includes('comment') || action.includes('reply') ? 'comment' : 'github_write',
        action,
        source: 'agent_tool',
        actor: {
          agentId: normalizeOptionalToolString(runRecord.agentId),
          runId,
          llmModel: normalizeOptionalToolString(input.llmModel)
        },
        ...(resultRemote ? { remote: resultRemote } : {}),
        outcome: trackedMutationOutcome(result),
        durationMs,
        dedupeKey: `${dedupeBase}:result`
      });
    } catch (persistenceError) {
      if (result.error) {
        throw new AggregateError(
          [new Error(result.error), persistenceError],
          `GitHub mutation failed (${result.error}) and its result could not be persisted: ${getErrorMessage(persistenceError)}`
        );
      }
      throw persistenceError;
    }
    return result;
  });
}

function resolveTrustedWorkspacePath(workspacePath: string, workspaceRelativePath?: string): string {
  if (!workspaceRelativePath) {
    return workspacePath;
  }
  const trustedRoot = realpathSync(workspacePath);
  if (isAbsolute(workspaceRelativePath)) {
    throw new Error('workspaceRelativePath must be relative to the trusted execution workspace.');
  }

  const candidate = realpathSync(resolve(trustedRoot, workspaceRelativePath));
  const relativeCandidate = relative(trustedRoot, candidate);
  if (relativeCandidate === '..' || relativeCandidate.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(relativeCandidate)) {
    throw new Error('workspaceRelativePath must stay inside the trusted execution workspace.');
  }
  return candidate;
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
      const repository = await resolveGitHubToolRepository(ctx, runCtx, input);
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
        `repo:${formatRepositoryLabel(repository)}`,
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
        `Found ${items.length} matching GitHub ${items.length === 1 ? 'item' : 'items'} in ${formatRepositoryLabel(repository)}.`,
        {
          repository: repository.url,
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
      const llmModel = normalizeOptionalToolString(input.llmModel);
      const body = Object.prototype.hasOwnProperty.call(input, 'body') && typeof input.body === 'string'
        ? appendOptionalAiAuthorshipFooter(input.body, 'issue description', llmModel)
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
      const body = appendAiAuthorshipFooter(String(input.body ?? ''), 'comment', normalizeOptionalToolString(input.llmModel));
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
    'create_pull_request',
    getGitHubAgentToolDeclaration('create_pull_request'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'create_pull_request', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const paperclipIssueId = normalizeOptionalToolString(input.paperclipIssueId);
      const explicitRepository = normalizeOptionalToolString(input.repository);
      const workspaceRelativePath = normalizeOptionalToolString(input.workspaceRelativePath);
      const head = normalizeOptionalToolString(input.head);
      const headCommitSha = normalizeOptionalToolString(input.headCommitSha);
      const base = normalizeOptionalToolString(input.base);
      const title = normalizeOptionalToolString(input.title);
      if (!paperclipIssueId || !head || !headCommitSha || !base || !title) {
        throw new Error('paperclipIssueId, head, headCommitSha, base, and title are required.');
      }

      const issue = await ctx.issues.get(paperclipIssueId, runCtx.companyId);
      if (!issue) {
        throw new Error('Paperclip issue was not found.');
      }
      const followThroughAssigneeAgentId = await validateFollowThroughAssigneeAgentId(
        ctx,
        runCtx.companyId,
        input.followThroughAssigneeAgentId
      );
      const issueProjectId = normalizeOptionalToolString(issue.projectId);
      if (!issueProjectId || issueProjectId !== runCtx.projectId) {
        throw new Error('The selected Paperclip issue does not belong to the current tool run project.');
      }
      if (
        issue.assigneeAgentId
        && issue.assigneeAgentId !== runCtx.agentId
      ) {
        throw new Error('The selected Paperclip issue is assigned to another agent.');
      }
      await ctx.issues.assertCheckoutOwner({
        issueId: paperclipIssueId,
        companyId: runCtx.companyId,
        actorAgentId: runCtx.agentId,
        actorRunId: runCtx.runId
      });

      const executionWorkspaceId = normalizeOptionalToolString(issue.executionWorkspaceId);
      if (!executionWorkspaceId) {
        throw new Error('The selected Paperclip issue does not have an execution workspace for branch publication.');
      }
      const workspace = await ctx.executionWorkspaces.get(executionWorkspaceId, runCtx.companyId);
      if (
        !workspace
        || workspace.companyId !== runCtx.companyId
        || workspace.projectId !== runCtx.projectId
      ) {
        throw new Error('The selected Paperclip issue execution workspace does not belong to the current tool run project.');
      }
      const workspacePath = normalizeOptionalToolString(workspace.cwd)
        ?? normalizeOptionalToolString(workspace.path);
      if (!workspacePath) {
        throw new Error('The selected Paperclip issue execution workspace is not locally realized.');
      }
      const publicationWorkspacePath = resolveTrustedWorkspacePath(workspacePath, workspaceRelativePath);
      const repository = explicitRepository
        ? parseRepositoryReference(explicitRepository)
        : (await resolveIssueGitHubLinkMapping(ctx, {
            companyId: runCtx.companyId,
            issueId: paperclipIssueId
          })).repository;
      if (!repository) {
        throw new Error(`Invalid GitHub repository: ${explicitRepository}. Use owner/repo or https://github.com/owner/repo.`);
      }

      const githubToken = (await resolveGithubToken(ctx, { companyId: runCtx.companyId })).trim();
      if (!githubToken) {
        throw new Error(MISSING_GITHUB_TOKEN_SYNC_MESSAGE);
      }
      const publishedBranch = await createPullRequestBranchPublisher({
        workspacePath: publicationWorkspacePath,
        repositoryUrl: repository.url,
        branchName: head,
        expectedCommitSha: headCommitSha,
        baseBranch: base,
        githubToken
      });

      const body = typeof input.body === 'string'
        ? appendOptionalAiAuthorshipFooter(
            input.body,
            'pull request description',
            normalizeOptionalToolString(input.llmModel)
          )
        : undefined;
      const octokit = createGitHubOctokit(ctx, githubToken, {
        companyId: runCtx.companyId,
        operation: 'github-api',
        repositoryUrl: repository.url,
        toolName: 'create_pull_request'
      });
      let pullRequestData: {
        number: number;
        title: string;
        body: string | null;
        html_url: string;
        state: string;
        draft?: boolean;
        head: { ref: string; sha: string };
        base: { ref: string };
      };
      try {
        pullRequestData = (await octokit.rest.pulls.create({
          owner: repository.owner,
          repo: repository.repo,
          head: publishedBranch.branchName,
          base,
          title,
          ...(body !== undefined ? { body } : {}),
          ...(typeof input.draft === 'boolean' ? { draft: input.draft } : {}),
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        })).data;
      } catch (error) {
        if (getErrorStatus(error) !== 422) {
          throw error;
        }
        const existingResponse = await octokit.rest.pulls.list({
          owner: repository.owner,
          repo: repository.repo,
          state: 'open',
          head: `${repository.owner}:${publishedBranch.branchName}`,
          base,
          per_page: 100,
          headers: {
            'X-GitHub-Api-Version': GITHUB_API_VERSION
          }
        });
        const existingPullRequest = existingResponse.data.find((candidate) =>
          candidate.head.ref === publishedBranch.branchName
          && candidate.base.ref === base
          && candidate.head.sha.toLowerCase() === publishedBranch.commitSha.toLowerCase()
        );
        if (!existingPullRequest) {
          throw error;
        }
        pullRequestData = existingPullRequest;
      }

      const postCreationWarnings: string[] = [];
      let persistedFollowThroughAssigneeAgentId = followThroughAssigneeAgentId ?? undefined;
      let persistedFollowThroughAssigneeUpdatedAt: string | undefined;
      if (paperclipIssueId) {
        const pullRequestUrl =
          normalizeGitHubPullRequestHtmlUrl(pullRequestData.html_url)
          ?? `${repository.url}/pull/${pullRequestData.number}`;

        const persistedLink = await upsertGitHubPullRequestLinkRecord(ctx, {
          companyId: runCtx.companyId,
          projectId: issueProjectId,
          issueId: paperclipIssueId,
          repositoryUrl: repository.url,
          pullRequestNumber: pullRequestData.number,
          pullRequestUrl,
          pullRequestTitle: pullRequestData.title || title,
          pullRequestState: getGitHubPullRequestStateForLink({
            state: pullRequestData.state,
            merged: false
          }),
          followThroughAssigneeAgentId
        });
        persistedFollowThroughAssigneeAgentId = persistedLink.followThroughAssigneeAgentId;
        persistedFollowThroughAssigneeUpdatedAt = persistedLink.followThroughAssigneeUpdatedAt;
        invalidateProjectPullRequestCaches({
          companyId: runCtx.companyId,
          projectId: issueProjectId,
          repository
        });
        try {
          await appendPullRequestToGitHubIssueLinkRecords(ctx, {
            companyId: runCtx.companyId,
            issueId: paperclipIssueId,
            repositoryUrl: repository.url,
            pullRequestNumber: pullRequestData.number
          });
        } catch (error) {
          postCreationWarnings.push(
            `Pull request #${pullRequestData.number} was created, but the Paperclip issue link could not be refreshed yet: ${getErrorMessage(error)}`
          );
        }
      }

      const requestedLabels = normalizeToolStringArray(input.labels);
      let appliedLabels: string[] | undefined;
      if (requestedLabels.length > 0) {
        try {
          const labelResponse = await octokit.rest.issues.addLabels({
            owner: repository.owner,
            repo: repository.repo,
            issue_number: pullRequestData.number,
            labels: requestedLabels,
            headers: {
              'X-GitHub-Api-Version': GITHUB_API_VERSION
            }
          });
          appliedLabels = (labelResponse.data ?? [])
            .map((label) => (typeof label === 'string' ? label : label?.name ?? ''))
            .filter(Boolean);
        } catch (error) {
          postCreationWarnings.push(
            `Pull request #${pullRequestData.number} was created, but labels could not be applied: ${getErrorMessage(error)}`
          );
        }
      }

      const requestedUserReviewers = normalizeToolStringArray(input.userReviewers);
      const requestedTeamReviewers = normalizeToolStringArray(input.teamReviewers);
      let requestedReviewers: string[] | undefined;
      let requestedTeams: string[] | undefined;
      if (requestedUserReviewers.length > 0 || requestedTeamReviewers.length > 0) {
        try {
          const reviewerResponse = await octokit.rest.pulls.requestReviewers({
            owner: repository.owner,
            repo: repository.repo,
            pull_number: pullRequestData.number,
            reviewers: requestedUserReviewers,
            team_reviewers: requestedTeamReviewers,
            headers: {
              'X-GitHub-Api-Version': GITHUB_API_VERSION
            }
          });
          requestedReviewers = (reviewerResponse.data.requested_reviewers ?? [])
            .map((reviewer) => reviewer?.login ?? '')
            .filter(Boolean);
          requestedTeams = (reviewerResponse.data.requested_teams ?? [])
            .map((team) => team?.slug ?? '')
            .filter(Boolean);
        } catch (error) {
          postCreationWarnings.push(
            `Pull request #${pullRequestData.number} was created, but reviewers could not be requested: ${getErrorMessage(error)}`
          );
        }
      }

      await persistCompanyActivityMetricEvent(
        ctx,
        {
          companyId: runCtx.companyId,
          metric: 'paperclipPullRequestsCreatedCount',
          repositoryUrl: repository.url,
          pullRequestNumber: pullRequestData.number,
          pullRequestUrl: pullRequestData.html_url ?? undefined
        },
        {
          throwOnPersistFailure: false
        }
      );

      return buildToolSuccessResult(
        postCreationWarnings.length > 0
          ? `Created pull request #${pullRequestData.number} in ${formatRepositoryLabel(repository)} with follow-up warnings: ${postCreationWarnings.join(' ')}`
          : `Created pull request #${pullRequestData.number} in ${formatRepositoryLabel(repository)}.`,
        {
          repository: repository.url,
          ...(appliedLabels ? { labels: appliedLabels } : {}),
          ...(requestedReviewers ? { requestedReviewers } : {}),
          ...(requestedTeams ? { requestedTeams } : {}),
          ...(postCreationWarnings.length > 0 ? { warnings: postCreationWarnings } : {}),
          publishedBranch: {
            name: publishedBranch.branchName,
            commitSha: publishedBranch.commitSha,
            remoteRef: publishedBranch.remoteRef
          },
          ...(persistedFollowThroughAssigneeAgentId
            ? {
                followThroughAssigneeAgentId: persistedFollowThroughAssigneeAgentId,
                ...(persistedFollowThroughAssigneeUpdatedAt
                  ? { followThroughAssigneeUpdatedAt: persistedFollowThroughAssigneeUpdatedAt }
                  : {})
              }
            : {}),
          pullRequest: {
            number: pullRequestData.number,
            title: pullRequestData.title,
            body: pullRequestData.body ?? '',
            url: pullRequestData.html_url,
            state: pullRequestData.state,
            isDraft: pullRequestData.draft,
            headRefName: pullRequestData.head.ref,
            baseRefName: pullRequestData.base.ref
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
            baseRefName: response.data.base.ref,
            authorLogin: response.data.user?.login ?? undefined,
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
      const llmModel = normalizeOptionalToolString(input.llmModel);
      const body = Object.prototype.hasOwnProperty.call(input, 'body') && typeof input.body === 'string'
        ? appendOptionalAiAuthorshipFooter(input.body, 'pull request description', llmModel)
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

      const body = appendAiAuthorshipFooter(String(input.body ?? ''), 'comment', normalizeOptionalToolString(input.llmModel));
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
      const body = appendAiAuthorshipFooter(String(input.body ?? ''), 'review', normalizeOptionalToolString(input.llmModel));
      const commitId = normalizeOptionalToolString(input.commitId);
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
        `Submitted a ${event === 'REQUEST_CHANGES' ? 'changes-requested' : 'comment'} review on pull request #${target.pullRequestNumber}${comments.length > 0 ? ` with ${comments.length} inline comment${comments.length === 1 ? '' : 's'}` : ''}.`,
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
      const hasPullRequestTarget = Boolean(normalizeOptionalToolString(input.paperclipIssueId))
        || normalizeToolPositiveInteger(input.pullRequestNumber) !== undefined;
      const target = hasPullRequestTarget
        ? await resolveGitHubPullRequestToolTarget(ctx, runCtx, input)
        : undefined;
      const repository = target?.repository ?? await resolveGitHubToolRepository(ctx, runCtx, input);
      if (!explicitHeadSha && !target) {
        throw new Error('Provide headSha, pullRequestNumber, or paperclipIssueId.');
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
    'link_github_item',
    getGitHubAgentToolDeclaration('link_github_item'),
    async (params, runCtx) => executeTrackedGitHubMutation(ctx, 'link_github_item', params, runCtx, async () => {
      const input = getToolInputRecord(params);
      const kind = normalizeIssueGitHubLinkKind(input.kind);
      if (!kind) {
        throw new Error('kind must be "issue" or "pull_request".');
      }

      const paperclipIssueId = normalizeOptionalToolString(input.paperclipIssueId);
      if (!paperclipIssueId) {
        throw new Error('paperclipIssueId is required.');
      }

      const linkResult = kind === 'issue'
        ? await linkPaperclipIssueToGitHubIssue(ctx, {
            companyId: runCtx.companyId,
            issueId: paperclipIssueId,
            reference: input.reference,
            repositoryUrl: normalizeOptionalToolString(input.repository),
            issueNumber: input.issueNumber,
            allowUnmapped: true
          })
        : await linkPaperclipIssueToGitHubPullRequest(ctx, {
            companyId: runCtx.companyId,
            issueId: paperclipIssueId,
            reference: input.reference,
            repositoryUrl: normalizeOptionalToolString(input.repository),
            pullRequestNumber: input.pullRequestNumber,
            pullRequestUrl: input.pullRequestUrl,
            allowUnmapped: true,
            followThroughAssigneeAgentId: input.followThroughAssigneeAgentId
          });

      const itemLabel = kind === 'issue'
        ? `issue #${normalizeToolPositiveInteger(linkResult.githubIssueNumber) ?? ''}`.trim()
        : `pull request #${normalizeToolPositiveInteger(linkResult.githubPullRequestNumber) ?? ''}`.trim();

      return buildToolSuccessResult(
        `Linked Paperclip issue ${paperclipIssueId} to GitHub ${itemLabel}.`,
        linkResult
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

  ctx.tools.register(
    'get_issue_interaction_summary',
    getGitHubAgentToolDeclaration('get_issue_interaction_summary'),
    async (params, runCtx) => executeGitHubTool(async () => {
      const summary = await buildIssueInteractionSummaryForTool(ctx, getToolInputRecord(params), runCtx);
      return buildToolSuccessResult(
        `Loaded ${summary.counts.events} captured interactions for Paperclip issue ${summary.paperclipIssueId}.`,
        { summary }
      );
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
  listIssueInteractionEvents,
  isLiveGitHubIssueLinkRecord,
  buildExternalPullRequestStateHash,
  resolveUnblockedExternalStateHash,
  shouldPreserveDeliberateBlockedWait,
  buildDirectPullRequestActionFingerprint,
  buildRemoteActionFingerprint,
  canReservePendingWake,
  canonicalizeGitHubPullRequestCommentCounts,
  buildSyncFallbackExecutionStatePatch,
  createGitHubToolOctokit,
  formatPaperclipApiFetchErrorMessage,
  hasUnresolvedPaperclipIssueBlocker,
  isHealthyMaintainerWaitTransition,
  isPaperclipIssuePatchApplied,
  findSettledNoopAttempt,
  listTrustedNewLinkedPullRequestCommentSources,
  normalizePaperclipIssueAssigneePrincipal,
  normalizeImportRegistry,
  normalizeRemoteActionRegistry,
  persistIssueInteractionEvent,
  trackedMutationOutcome,
  selectHighestPriorityEffectivePullRequestGate,
  selectEffectiveDirectPullRequestGate,
  selectEffectiveIssueLinkedPullRequestAction,
  selectEffectiveIssueLinkedPullRequestGate,
  resolvePaperclipApiAuthTokens,
  resolveGithubToken,
  resolvePaperclipIssueStatus,
  resolvePaperclipPullRequestIssueStatus,
  resolveSyncTransitionAssignee,
  resolveTrustedWorkspacePath,
  updatePaperclipIssueState,
  upsertGitHubPullRequestLinkRecord,
  wakePaperclipIssueAssignee,
  setCreatePullRequestBranchPublisher(
    publisher?: CreatePullRequestBranchPublisher
  ): void {
    createPullRequestBranchPublisher = publisher ?? publishLocalBranchForPullRequest;
  }
};

const plugin = definePlugin({
  async onWebhook(input) {
    if (!pluginRuntimeContext) {
      throw new Error('GitHub Sync is still starting.');
    }
    await handleGitHubWebhook(pluginRuntimeContext, input);
  },
  // GitHub Sync serves every company on the instance from one worker; Paperclip 2026.831 delivers
  // one company-scoped config per configured company and rejects that fan-out unless the plugin
  // declares it keys config by company.
  multiCompanyConfig: true,
  async onConfigChanged(newConfig, context) {
    const companyId = normalizeCompanyId(context?.companyId) ?? null;
    rememberTrustedConfig(companyId, newConfig);
    // Token audits are keyed by the resolved token, so a new secret ref must invalidate them.
    clearGitHubRepositoryTokenCapabilityAudits();
    clearAgentToolAccessSummaryCache(companyId);
    pluginRuntimeContext?.logger.debug('GitHub Sync received company-scoped plugin config.', {
      companyId,
      configKeys: Object.keys(isPlainRecord(newConfig) ? newConfig : {})
    });
  },
  async setup(ctx) {
    pluginRuntimeContext = ctx;
    // A fresh worker must not inherit a previous process's tool-access probe results.
    clearAgentToolAccessSummaryCache();

    ctx.data.register('settings.registration', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      const requestedCompanyId = normalizeCompanyId(record.companyId);
      const includeAssignees = Boolean(requestedCompanyId && record.includeAssignees === true);
      await reconcileOrphanedRunningSyncState(ctx, requestedCompanyId);
      const saved = await ctx.state.get(SETTINGS_SCOPE);
      const importRegistry = normalizeImportRegistry(await ctx.state.get(IMPORT_REGISTRY_SCOPE));
      const normalizedSettings = normalizeSettings(saved);
      const [config, rawTrustedConfig] = await Promise.all([
        getResolvedConfig(ctx, requestedCompanyId),
        readTrustedConfig(ctx, requestedCompanyId)
      ]);
      const trustedConfig = normalizeConfig(rawTrustedConfig);
      const githubTokenConfigured = hasConfiguredGithubToken(normalizedSettings, config, requestedCompanyId);
      const configuredGitHubTokenRef = getConfiguredGitHubTokenRef(trustedConfig, requestedCompanyId);
      const savedGitHubTokenRef = getSavedGitHubTokenRef(normalizedSettings, requestedCompanyId);
      const configuredBoardTokenRef = getConfiguredPaperclipBoardApiTokenRef(trustedConfig, requestedCompanyId);
      const savedBoardTokenRef = getSavedPaperclipBoardApiTokenRef(normalizedSettings, requestedCompanyId);
      // Paperclip 2026.831 only binds (and resolves) secret refs stored as `{ type: "secret_ref" }`
      // objects; a bare UUID left behind by an older release must be mirrored again by the UI.
      const configuredGitHubTokenRefIsLegacy = Boolean(
        requestedCompanyId
        && isLegacySecretRefString(readCompanyScopedConfigValue(rawTrustedConfig, 'githubTokenRefs', requestedCompanyId))
      );
      const configuredBoardTokenRefIsLegacy = Boolean(
        requestedCompanyId
        && isLegacySecretRefString(
          readCompanyScopedConfigValue(rawTrustedConfig, 'paperclipBoardApiTokenRefs', requestedCompanyId)
        )
      );
      const settingsForResponse = sanitizeSettingsForCurrentSetup(
        materializeScopedSettings(normalizedSettings, config, requestedCompanyId),
        {
        hasToken: githubTokenConfigured,
        hasMappings: getSyncableMappingsForScope(normalizedSettings.mappings, requestedCompanyId).length > 0
      }
      );

      if (
        JSON.stringify(settingsForResponse.syncState)
        !== JSON.stringify(getScopedSyncState(normalizedSettings, requestedCompanyId))
      ) {
        await saveSettingsSyncState(ctx, normalizedSettings, settingsForResponse.syncState, requestedCompanyId);
      }

      const scopedMappings = filterMappingsByCompany(settingsForResponse.mappings, requestedCompanyId);
      const [availableAssignees, agentToolAccess] = await Promise.all([
        includeAssignees && requestedCompanyId
          ? listAvailableAssignees(ctx, requestedCompanyId, settingsForResponse)
          : Promise.resolve<GitHubSyncAssigneeOption[]>([]),
        requestedCompanyId
          ? buildAgentToolAccessSummary(ctx, requestedCompanyId, normalizedSettings, config)
          : Promise.resolve(buildUnavailableAgentToolAccessSummary('not_checked'))
      ]);

      return {
        ...getPublicSettingsForScope(settingsForResponse, requestedCompanyId),
        ...(includeAssignees ? { availableAssignees } : {}),
        totalSyncedIssuesCount: countImportedIssuesForMappings(importRegistry, scopedMappings),
        agentToolAccess,
        paperclipApiBaseUrlConfigured: Boolean(normalizePaperclipApiBaseUrl(config.paperclipApiBaseUrl)),
        githubTokenConfigured,
        paperclipBoardAccessConfigured: requestedCompanyId
          ? hasConfiguredPaperclipBoardAccess(settingsForResponse, config, requestedCompanyId)
          : hasConfiguredPaperclipBoardAccessForMappings(settingsForResponse, config, scopedMappings),
        ...(savedGitHubTokenRef ? { githubTokenConfigSyncRef: savedGitHubTokenRef } : {}),
        githubTokenNeedsConfigSync: Boolean(
          savedGitHubTokenRef
          && (configuredGitHubTokenRef !== savedGitHubTokenRef || configuredGitHubTokenRefIsLegacy)
        ),
        ...(savedBoardTokenRef ? { paperclipBoardAccessConfigSyncRef: savedBoardTokenRef } : {}),
        paperclipBoardAccessNeedsConfigSync: Boolean(
          savedBoardTokenRef
          && (configuredBoardTokenRef !== savedBoardTokenRef || configuredBoardTokenRefIsLegacy)
        )
      };
    });

    ctx.data.register('dashboard.metrics', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return buildDashboardMetricsData(ctx, record);
    });

    ctx.data.register('sync.toolbarState', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return buildToolbarSyncState(ctx, record);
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

    ctx.data.register('settings.tokenPermissionAudit', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return buildSettingsTokenPermissionAuditData(ctx, record);
    });

    ctx.data.register('project.pullRequests.page', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return buildProjectPullRequestsPageData(ctx, record);
    });

    ctx.data.register('project.pullRequests.metrics', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return buildProjectPullRequestMetricsData(ctx, record);
    });

    ctx.data.register('project.pullRequests.count', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return buildProjectPullRequestCountData(ctx, record);
    });

    ctx.data.register('project.pullRequests.detail', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return buildProjectPullRequestDetailData(ctx, record);
    });

    ctx.data.register('project.pullRequests.paperclipIssue', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return buildProjectPullRequestPaperclipIssueData(ctx, record);
    });

    ctx.data.register('issue.githubDetails', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return buildIssueGitHubDetails(ctx, record);
    });

    ctx.data.register('issue.resolveByIdentifier', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return resolveIssueByIdentifier(ctx, record);
    });

    ctx.data.register('comment.annotation', async (input) => {
      const record = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return buildCommentAnnotationData(ctx, record);
    });

    ctx.actions.register('issue.linkGitHubItem', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      const kind = normalizeIssueGitHubLinkKind(record.kind);
      if (!kind) {
        throw new Error('kind must be "issue" or "pull_request".');
      }

      const companyId = normalizeCompanyId(record.companyId);
      const issueId = normalizeOptionalString(record.issueId);
      if (!companyId || !issueId) {
        throw new Error('companyId and issueId are required.');
      }

      return kind === 'issue'
        ? linkPaperclipIssueToGitHubIssue(ctx, {
            companyId,
            issueId,
            reference: record.reference,
            repositoryUrl: normalizeOptionalString(record.repository),
            issueNumber: record.issueNumber,
            requireUnlinked: true
          })
        : linkPaperclipIssueToGitHubPullRequest(ctx, {
            companyId,
            issueId,
            reference: record.reference,
            repositoryUrl: normalizeOptionalString(record.repository),
            pullRequestNumber: record.pullRequestNumber,
            pullRequestUrl: record.pullRequestUrl,
            requireUnlinked: true,
            followThroughAssigneeAgentId: record.followThroughAssigneeAgentId
          });
    });

    ctx.actions.register('issue.unlinkGitHubItem', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      const companyId = normalizeCompanyId(record.companyId);
      const issueId = normalizeOptionalString(record.issueId);
      if (!companyId || !issueId) {
        throw new Error('companyId and issueId are required.');
      }

      return unlinkPaperclipIssueFromGitHub(ctx, {
        companyId,
        issueId
      });
    });

    ctx.actions.register('settings.saveRegistration', async (input, actionContext) => {
      const previous = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
      const record = normalizeActionRecord(input, actionContext);
      const requestedCompanyId = normalizeCompanyId(record.companyId);
      const config = await getResolvedConfig(ctx, requestedCompanyId);
      const requestedGitHubTokenLogin =
        'githubTokenLogin' in record ? normalizeOptionalString(record.githubTokenLogin) : undefined;
      const hasMappingsPatch = 'mappings' in record;
      const hasAdvancedSettingsPatch = 'advancedSettings' in record;
      const previousScopedSettings = materializeScopedSettings(previous, config, requestedCompanyId);
      const nextGitHubTokenRefs = {
        ...(previous.githubTokenRefs ?? {})
      };
      if (requestedCompanyId) {
        const companyScopedGitHubTokenRef = normalizeGitHubTokenRefs(record.githubTokenRefs)?.[requestedCompanyId]
          ?? ('githubTokenRef' in record ? normalizeGitHubTokenRef(record.githubTokenRef) : undefined);
        if (companyScopedGitHubTokenRef) {
          nextGitHubTokenRefs[requestedCompanyId] = companyScopedGitHubTokenRef;
        }
      }
      const githubTokenRefs = Object.keys(nextGitHubTokenRefs).length > 0 ? nextGitHubTokenRefs : undefined;
      const githubTokenRef =
        !requestedCompanyId && 'githubTokenRef' in record
          ? normalizeGitHubTokenRef(record.githubTokenRef)
          : normalizeGitHubTokenRef(previous.githubTokenRef) ?? normalizeGitHubTokenRef(config.githubTokenRef);
      const nextGitHubTokenLoginByCompanyId = {
        ...(previous.githubTokenLoginByCompanyId ?? {})
      };
      if (requestedCompanyId && 'githubTokenLogin' in record) {
        const companyScopedGitHubTokenLogin = requestedGitHubTokenLogin;
        if (companyScopedGitHubTokenLogin) {
          nextGitHubTokenLoginByCompanyId[requestedCompanyId] = companyScopedGitHubTokenLogin;
        } else {
          delete nextGitHubTokenLoginByCompanyId[requestedCompanyId];
        }
      }
      const githubTokenLoginByCompanyId =
        Object.keys(nextGitHubTokenLoginByCompanyId).length > 0
          ? nextGitHubTokenLoginByCompanyId
          : undefined;
      const githubTokenLogin =
        !requestedCompanyId && 'githubTokenLogin' in record
          ? requestedGitHubTokenLogin
          : previous.githubTokenLogin;
      const inputMappings = hasMappingsPatch ? normalizeMappings(record.mappings) : previous.mappings;
      const nextCompanyAdvancedSettingsByCompanyId = {
        ...(previous.companyAdvancedSettingsByCompanyId ?? {})
      };

      if (requestedCompanyId && hasAdvancedSettingsPatch) {
        nextCompanyAdvancedSettingsByCompanyId[requestedCompanyId] = normalizeAdvancedSettings(record.advancedSettings);
      }

      const mergedMappings =
        requestedCompanyId && hasMappingsPatch
          ? [
              ...previous.mappings.filter((mapping) => normalizeCompanyId(mapping.companyId) !== requestedCompanyId),
              ...inputMappings.map((mapping) => ({
                ...mapping,
                companyId: requestedCompanyId
              }))
            ]
          : inputMappings;
      let current = normalizeSettings({
        mappings: mergedMappings,
        syncState: previous.syncState,
        ...(previous.syncStateByCompanyId ? { syncStateByCompanyId: previous.syncStateByCompanyId } : {}),
        scheduleFrequencyMinutes: previous.scheduleFrequencyMinutes,
        ...(previous.scheduleFrequencyMinutesByCompanyId
          ? { scheduleFrequencyMinutesByCompanyId: previous.scheduleFrequencyMinutesByCompanyId }
          : {}),
        ...(previous.paperclipApiBaseUrl ? { paperclipApiBaseUrl: previous.paperclipApiBaseUrl } : {}),
        ...(previous.paperclipApiBaseUrlByCompanyId
          ? { paperclipApiBaseUrlByCompanyId: previous.paperclipApiBaseUrlByCompanyId }
          : {}),
        ...(githubTokenRefs ? { githubTokenRefs } : {}),
        ...(githubTokenLoginByCompanyId ? { githubTokenLoginByCompanyId } : {}),
        ...(githubTokenLogin ? { githubTokenLogin } : {}),
        paperclipBoardApiTokenRefs: previous.paperclipBoardApiTokenRefs,
        paperclipBoardAccessIdentityByCompanyId: previous.paperclipBoardAccessIdentityByCompanyId,
        paperclipBoardAccessUserIdByCompanyId: previous.paperclipBoardAccessUserIdByCompanyId,
        ...(Object.keys(nextCompanyAdvancedSettingsByCompanyId).length > 0
          ? { companyAdvancedSettingsByCompanyId: nextCompanyAdvancedSettingsByCompanyId }
          : {}),
        ...(githubTokenRef ? { githubTokenRef } : {})
      });
      const nextScheduleFrequencyMinutes =
        'scheduleFrequencyMinutes' in record
          ? normalizeScheduleFrequencyMinutes(record.scheduleFrequencyMinutes)
          : getScopedScheduleFrequencyMinutes(previous, requestedCompanyId);
      current = upsertScopedScheduleFrequencyMinutes(current, nextScheduleFrequencyMinutes, requestedCompanyId);
      const nextPaperclipApiBaseUrl =
        'paperclipApiBaseUrl' in record
          ? resolveTrustedPaperclipApiBaseUrlInput(record.paperclipApiBaseUrl, previous, config, requestedCompanyId)
          : getConfiguredPaperclipApiBaseUrl(previous, config, requestedCompanyId);
      current = upsertScopedPaperclipApiBaseUrl(current, nextPaperclipApiBaseUrl, requestedCompanyId);
      const nextMappings = current.mappings.map((mapping, index) => ({
        id: mapping.id.trim() || createMappingId(index),
        repositoryUrl: parseRepositoryReference(mapping.repositoryUrl)?.url ?? mapping.repositoryUrl.trim(),
        paperclipProjectName: mapping.paperclipProjectName.trim(),
        paperclipProjectId: mapping.paperclipProjectId,
        companyId: mapping.companyId
      }));
      const materializedCurrent = materializeScopedSettings(current, config, requestedCompanyId);
      const next = sanitizeSettingsForCurrentSetup({
        ...current,
        mappings: nextMappings,
        syncState: materializedCurrent.syncState,
        scheduleFrequencyMinutes: materializedCurrent.scheduleFrequencyMinutes,
        ...(materializedCurrent.paperclipApiBaseUrl ? { paperclipApiBaseUrl: materializedCurrent.paperclipApiBaseUrl } : {}),
        ...(current.githubTokenRefs ? { githubTokenRefs: current.githubTokenRefs } : {}),
        ...(current.githubTokenLoginByCompanyId ? { githubTokenLoginByCompanyId: current.githubTokenLoginByCompanyId } : {}),
        ...(current.githubTokenLogin ? { githubTokenLogin: current.githubTokenLogin } : {}),
        ...(current.paperclipBoardApiTokenRefs ? { paperclipBoardApiTokenRefs: current.paperclipBoardApiTokenRefs } : {}),
        ...(current.paperclipBoardAccessIdentityByCompanyId
          ? { paperclipBoardAccessIdentityByCompanyId: current.paperclipBoardAccessIdentityByCompanyId }
          : {}),
        ...(current.paperclipBoardAccessUserIdByCompanyId
          ? { paperclipBoardAccessUserIdByCompanyId: current.paperclipBoardAccessUserIdByCompanyId }
          : {}),
        ...(current.companyAdvancedSettingsByCompanyId
          ? { companyAdvancedSettingsByCompanyId: current.companyAdvancedSettingsByCompanyId }
          : {}),
        ...(githubTokenRef ? { githubTokenRef } : {}),
        updatedAt: new Date().toISOString()
      }, {
        hasToken: hasConfiguredGithubToken(current, config, requestedCompanyId),
        hasMappings: getSyncableMappingsForScope(nextMappings, requestedCompanyId).length > 0
      });

      await ctx.state.set(SETTINGS_SCOPE, next);
      await ctx.state.set(SYNC_STATE_SCOPE, next.syncState);
      clearGitHubRepositoryTokenCapabilityAudits();
      const scopedGitHubTokenLogin =
        (requestedCompanyId && 'githubTokenLogin' in record ? requestedGitHubTokenLogin : undefined)
        ?? getGitHubTokenLogin(next, requestedCompanyId);
      return {
        ...getPublicSettingsForScope(next, requestedCompanyId),
        ...(scopedGitHubTokenLogin ? { githubTokenLogin: scopedGitHubTokenLogin } : {}),
        availableAssignees: requestedCompanyId
          ? await listAvailableAssignees(ctx, requestedCompanyId, next)
          : []
      };
    });

    ctx.actions.register('settings.updateBoardAccess', async (input, actionContext) => {
      const previous = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
      const record = normalizeActionRecord(input, actionContext);
      const companyId = normalizeCompanyId(record.companyId);
      if (!companyId) {
        throw new Error('A company id is required to update Paperclip board access.');
      }

      const [config, trustedConfig] = await Promise.all([
        getResolvedConfig(ctx, companyId),
        readTrustedConfig(ctx, companyId).then((value) => normalizeConfig(value))
      ]);

      const nextSecretRef = normalizeSecretRef(record.paperclipBoardApiTokenRef);
      const boardAccessRecord = record.paperclipBoardAccess && typeof record.paperclipBoardAccess === 'object'
        ? record.paperclipBoardAccess as Record<string, unknown>
        : {};
      const boardAuthorizationRecord = boardAccessRecord.authorization && typeof boardAccessRecord.authorization === 'object'
        ? boardAccessRecord.authorization as Record<string, unknown>
        : {};
      const nextBoardApiToken = normalizeGitHubToken(record.paperclipBoardApiToken)
        ?? normalizeGitHubToken(boardAuthorizationRecord.bearer);
      const nextPaperclipBoardApiTokenRefs = {
        ...(previous.paperclipBoardApiTokenRefs ?? {})
      };
      const nextPaperclipBoardAccessIdentityByCompanyId = {
        ...(previous.paperclipBoardAccessIdentityByCompanyId ?? {})
      };
      const nextPaperclipBoardAccessUserIdByCompanyId = {
        ...(previous.paperclipBoardAccessUserIdByCompanyId ?? {})
      };

      if (nextSecretRef) {
        nextPaperclipBoardApiTokenRefs[companyId] = nextSecretRef;
        if (nextBoardApiToken) {
          const configuredSecretRef = getConfiguredPaperclipBoardApiTokenRef(trustedConfig, companyId);
          if (
            configuredSecretRef !== nextSecretRef
            || await shouldSeedExternalPaperclipBoardTokenFallback(ctx, companyId, nextSecretRef)
          ) {
            await writeExternalCompanyPaperclipBoardApiTokenFallback(ctx, companyId, nextBoardApiToken);
          } else {
            await clearExternalCompanyPaperclipBoardApiTokenFallback(ctx, companyId);
          }
        }
      } else {
        delete nextPaperclipBoardApiTokenRefs[companyId];
        delete nextPaperclipBoardAccessIdentityByCompanyId[companyId];
        delete nextPaperclipBoardAccessUserIdByCompanyId[companyId];
        await clearExternalCompanyPaperclipBoardApiTokenFallback(ctx, companyId);
      }

      if ('paperclipBoardAccessIdentity' in record) {
        const nextIdentityLabel = normalizeOptionalString(record.paperclipBoardAccessIdentity);
        if (nextIdentityLabel) {
          nextPaperclipBoardAccessIdentityByCompanyId[companyId] = nextIdentityLabel;
        } else {
          delete nextPaperclipBoardAccessIdentityByCompanyId[companyId];
        }
      }

      if ('paperclipBoardAccessUserId' in record) {
        const nextUserId = normalizeOptionalString(record.paperclipBoardAccessUserId);
        if (nextUserId) {
          nextPaperclipBoardAccessUserIdByCompanyId[companyId] = nextUserId;
        } else {
          delete nextPaperclipBoardAccessUserIdByCompanyId[companyId];
        }
      }

      const {
        paperclipBoardApiTokenRefs: _previousPaperclipBoardApiTokenRefs,
        paperclipBoardAccessIdentityByCompanyId: _previousPaperclipBoardAccessIdentityByCompanyId,
        paperclipBoardAccessUserIdByCompanyId: _previousPaperclipBoardAccessUserIdByCompanyId,
        ...previousWithoutBoardAccess
      } = previous;
      const nextBase = sanitizeSettingsForCurrentSetup({
        ...previousWithoutBoardAccess,
        ...(Object.keys(nextPaperclipBoardApiTokenRefs).length > 0
          ? { paperclipBoardApiTokenRefs: nextPaperclipBoardApiTokenRefs }
          : {}),
        ...(Object.keys(nextPaperclipBoardAccessIdentityByCompanyId).length > 0
          ? { paperclipBoardAccessIdentityByCompanyId: nextPaperclipBoardAccessIdentityByCompanyId }
          : {}),
        ...(Object.keys(nextPaperclipBoardAccessUserIdByCompanyId).length > 0
          ? { paperclipBoardAccessUserIdByCompanyId: nextPaperclipBoardAccessUserIdByCompanyId }
          : {}),
        updatedAt: new Date().toISOString()
      }, {
        hasToken: hasConfiguredGithubToken(previous, config, companyId),
        hasMappings: getSyncableMappingsForScope(previous.mappings, companyId).length > 0
      });
      const next = materializeScopedSettings(nextBase, config, companyId);

      await ctx.state.set(SETTINGS_SCOPE, next);
      await ctx.state.set(SYNC_STATE_SCOPE, next.syncState);

      return {
        ...getPublicSettingsForScope(next, companyId),
        paperclipBoardAccessConfigured: hasConfiguredPaperclipBoardAccess(next, config, companyId)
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

    ctx.actions.register('project.pullRequests.createIssue', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      return createProjectPullRequestPaperclipIssue(ctx, record);
    });

    ctx.actions.register('project.pullRequests.refresh', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      return refreshProjectPullRequests(ctx, record);
    });

    ctx.actions.register('project.pullRequests.updateBranch', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      return updateProjectPullRequestBranch(ctx, record);
    });

    ctx.actions.register('project.pullRequests.requestCopilotAction', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      return requestProjectPullRequestCopilotAction(ctx, record);
    });

    ctx.actions.register('project.pullRequests.merge', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      return mergeProjectPullRequest(ctx, record);
    });

    ctx.actions.register('project.pullRequests.close', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      return closeProjectPullRequest(ctx, record);
    });

    ctx.actions.register('project.pullRequests.addComment', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      return addProjectPullRequestComment(ctx, record);
    });

    ctx.actions.register('project.pullRequests.review', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      return reviewProjectPullRequest(ctx, record);
    });

    ctx.actions.register('project.pullRequests.rerunCi', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      return rerunProjectPullRequestCi(ctx, record);
    });

    ctx.actions.register('sync.runNow', async (input, actionContext) => {
      const record = normalizeActionRecord(input, actionContext);
      const waitForCompletion =
        'waitForCompletion' in record
          ? Boolean(record.waitForCompletion)
          : true;
      const paperclipApiBaseUrl =
        'paperclipApiBaseUrl' in record
          ? record.paperclipApiBaseUrl
          : undefined;
      const companyId =
        'companyId' in record && typeof record.companyId === 'string'
          ? record.companyId
          : undefined;
      const projectId =
        'projectId' in record && typeof record.projectId === 'string'
          ? record.projectId
          : undefined;
      const issueId =
        'issueId' in record && typeof record.issueId === 'string'
          ? record.issueId
          : undefined;
      const currentSettings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
      const target = await resolveManualSyncTarget(ctx, currentSettings, {
        ...(companyId ? { companyId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(issueId ? { issueId } : {})
      });

      return startSync(ctx, 'manual', {
        awaitCompletion: waitForCompletion,
        ...(typeof paperclipApiBaseUrl === 'string' ? { paperclipApiBaseUrl } : {}),
        ...(target ? { target } : {})
      });
    });

    ctx.actions.register('sync.cancel', async () => {
      const persistedRunningSyncCompanyId =
        activeRunningSyncState?.syncState.status === 'running'
          ? activeRunningSyncCompanyId
          : resolvePersistedRunningSyncCompanyId(normalizeSettings(await ctx.state.get(SETTINGS_SCOPE)));
      const currentSettings = await reconcileOrphanedRunningSyncState(
        ctx,
        persistedRunningSyncCompanyId === null ? undefined : persistedRunningSyncCompanyId,
        'cancelled'
      );
      if (currentSettings.syncState.status !== 'running') {
        return currentSettings;
      }

      const existingRequest =
        currentSettings.syncState.cancelRequestedAt?.trim()
          ? { requestedAt: currentSettings.syncState.cancelRequestedAt.trim() }
          : await getSyncCancellationRequest(ctx);
      const cancellationRequest = existingRequest ?? {
        requestedAt: new Date().toISOString()
      };

      await setSyncCancellationRequest(ctx, cancellationRequest);
      const next = await saveSettingsSyncState(
        ctx,
        currentSettings,
        createRunningSyncState(currentSettings.syncState, currentSettings.syncState.lastRunTrigger ?? 'manual', {
          syncedIssuesCount: currentSettings.syncState.syncedIssuesCount ?? 0,
          createdIssuesCount: currentSettings.syncState.createdIssuesCount ?? 0,
          skippedIssuesCount: currentSettings.syncState.skippedIssuesCount ?? 0,
          erroredIssuesCount: currentSettings.syncState.erroredIssuesCount ?? 0,
          progress: currentSettings.syncState.progress,
          message: CANCELLING_SYNC_MESSAGE,
          cancelRequestedAt: cancellationRequest.requestedAt
        }),
        persistedRunningSyncCompanyId === null ? undefined : persistedRunningSyncCompanyId
      );
      activeRunningSyncState = next;
      return next;
    });

    registerGitHubAgentTools(ctx);

    ctx.jobs.register('sync.github-issues', async (job) => {
      const settings = normalizeSettings(await ctx.state.get(SETTINGS_SCOPE));
      const trigger = job.trigger === 'retry' ? 'retry' : 'schedule';
      const scheduledTargets = await listScheduledSyncTargets(ctx, settings);

      if (scheduledTargets.length === 0) {
        const reconciledSettings = await reconcileOrphanedRunningSyncState(ctx);
        if (job.trigger === 'schedule' && !shouldRunScheduledSync(reconciledSettings, job.scheduledAt)) {
          return;
        }

        await startSync(ctx, trigger, { awaitCompletion: true });
        return;
      }

      for (const target of scheduledTargets) {
        const scopedSettings = await reconcileOrphanedRunningSyncState(ctx, target?.companyId);
        if (job.trigger === 'schedule' && !shouldRunScheduledSync(scopedSettings, job.scheduledAt)) {
          continue;
        }

        await startSync(ctx, trigger, {
          awaitCompletion: true,
          ...(target ? { target } : {})
        });
      }
    });
  },
  async onApiRequest(input) {
    if (!pluginRuntimeContext) {
      throw new Error('GitHub Sync worker is not ready to handle API routes yet.');
    }

    if (input.routeKey === COMPANY_METRIC_API_ROUTE_KEY) {
      return handleCompanyMetricApiRoute(pluginRuntimeContext, input);
    }
    return {
      status: 404,
      body: {
        error: `Unsupported plugin API route: ${input.routeKey}.`
      }
    };
  },
  async onShutdown() {
    pluginRuntimeContext = null;
  }
});

export default plugin;

if (shouldStartWorkerHost(import.meta.url)) {
  startWorkerRpcHost({ plugin });
}

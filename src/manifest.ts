import { createRequire } from 'node:module';
import type { PaperclipPluginManifestV1 } from '@paperclipai/plugin-sdk';

import { GITHUB_AGENT_TOOLS } from './github-agent-tools.ts';
import { GITHUB_WAKE_RECONCILE_JOB_KEY, GITHUB_WAKE_RECONCILE_SCHEDULE } from './github-wake-issues.ts';
import { GITHUB_BACKLOG_JOB_KEY, GITHUB_BACKLOG_SCHEDULE } from './github-backlog.ts';
import { GITHUB_SCHEDULED_WORKFLOWS_JOB_KEY, GITHUB_SCHEDULED_WORKFLOWS_SCHEDULE } from './github-scheduled-workflows.ts';
import { GITHUB_FILES_SYNC_JOB_KEY, GITHUB_FILES_SYNC_SCHEDULE } from './github-files-sync.ts';
import { GITHUB_WEBHOOK_ENDPOINT_KEY } from './github-webhooks.ts';
import { GITHUB_REVIEW_DEFERRED_JOB_KEY, GITHUB_REVIEW_DEFERRED_SCHEDULE } from './github-rate-limit.ts';
import { GITHUB_SYNC_PLUGIN_ID } from './plugin-id.ts';

const require = createRequire(import.meta.url);
const packageJson = require('../package.json') as { version?: unknown };
const MANIFEST_VERSION =
  process.env.PLUGIN_VERSION?.trim()
  || (typeof packageJson.version === 'string' && packageJson.version.trim())
  || process.env.npm_package_version?.trim()
  || '0.0.0-dev';

// Paperclip 2026.831 binds and resolves plugin secret refs only when they are stored as the shared
// `{ type: "secret_ref", secretId, version? }` binding. Bare secret-id strings are still accepted by
// the schema so config rows written by older releases keep validating until the settings UI
// re-mirrors them as bindings.
const COMPANY_SECRET_REF_VALUE_SCHEMA = {
  anyOf: [
    { type: 'string' },
    {
      type: 'object',
      properties: {
        type: { const: 'secret_ref' },
        secretId: { type: 'string' },
        version: { anyOf: [{ type: 'string' }, { type: 'integer' }] }
      },
      required: ['type', 'secretId']
    }
  ]
};

export const manifest: PaperclipPluginManifestV1 = {
  id: GITHUB_SYNC_PLUGIN_ID,
  apiVersion: 1,
  version: MANIFEST_VERSION,
  displayName: 'GitHub',
  description: 'GitHub App identity, webhook wakes, GitHub tools and shared memory for Paperclip agents.',
  author: 'Álvaro Sánchez-Mariscal',
  categories: ['connector', 'ui'],
  capabilities: [
    'plugin.state.read',
    'plugin.state.write',
    'instance.settings.register',
    'companies.read',
    'agents.read',
    'issues.read',
    'issues.create',
    'issues.update',
    'issues.wakeup',
    'issues.orchestration.read',
    'jobs.schedule',
    'http.outbound',
    'secrets.read-ref',
    'agent.tools.register',
    'webhooks.receive'
  ],
  instanceConfigSchema: {
    type: 'object',
    properties: {
      githubTokenRefs: {
        type: 'object',
        title: 'GitHub Token Secrets',
        description: 'Company id to Paperclip secret reference for the GitHub token.',
        additionalProperties: COMPANY_SECRET_REF_VALUE_SCHEMA
      },
      githubAppsByCompanyId: {
        type: 'object',
        title: 'GitHub App Authentication',
        description: 'Company id to the GitHub App and installation the company authenticates as. Takes precedence over the GitHub token.',
        additionalProperties: {
          type: 'object',
          properties: {
            appId: { type: 'string' },
            installationId: { type: 'integer' },
            slug: { type: 'string' }
          },
          required: ['appId', 'installationId']
        }
      },
      githubAppPrivateKeyRefs: {
        type: 'object',
        title: 'GitHub App Private Key Secrets',
        description: 'Company id to Paperclip secret reference for the GitHub App private key.',
        additionalProperties: COMPANY_SECRET_REF_VALUE_SCHEMA
      },
      githubWebhookSecretRefs: {
        type: 'object',
        title: 'GitHub App Webhook Secrets',
        description: 'Company id to Paperclip secret reference for the GitHub App webhook secret.',
        additionalProperties: COMPANY_SECRET_REF_VALUE_SCHEMA
      },
      githubEventRoutesByCompanyId: {
        type: 'object',
        title: 'GitHub Event Routes',
        description: 'Company id to the list of GitHub events that wake a Paperclip agent.',
        additionalProperties: {
          type: 'array',
          items: { type: 'object' }
        }
      },
      githubReadTokenRepositoriesByCompanyId: {
        type: 'object',
        title: 'Private Repository Mirrors',
        description: 'Company id to the private repositories (owner/repo, no wildcards) the worker mirrors for agents with the sync_private_mirror tool, such as repositories a review script reads.',
        additionalProperties: {
          type: 'array',
          items: { type: 'string' }
        }
      },
      githubIssueFieldsByCompanyId: {
        type: 'object',
        title: 'GitHub Issue Fields',
        description: 'Company id to the mapping from type and status labels to GitHub issue Type and Status, kept in step on webhook events.',
        additionalProperties: { type: 'object' }
      },
      githubFilesSyncByCompanyId: {
        type: 'object',
        title: 'Files Sync',
        description: 'Company id to the template repository whose manifest (.github/files-sync.json) lists the repositories and common files to keep in step, with one pull request per repository.',
        additionalProperties: {
          type: 'object',
          properties: {
            templateRepository: { type: 'string' },
            manifestPath: { type: 'string' },
            hourUtc: { type: 'integer', minimum: 0, maximum: 23 },
            mode: { enum: ['shadow', 'enforce'] }
          },
          required: ['templateRepository']
        }
      },
      githubScheduledWorkflowsByCompanyId: {
        type: 'object',
        title: 'Scheduled Workflows',
        description: 'Company id to the workflows dispatched once a day, at hourUtc, on the default branch of each matching repository whose head moved since the workflow last succeeded there.',
        additionalProperties: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              workflow: { type: 'string' },
              repositories: { type: 'array', items: { type: 'string' } },
              hourUtc: { type: 'integer', minimum: 0, maximum: 23 },
              mode: { enum: ['shadow', 'enforce'] },
              skipPrivateRepositories: { type: 'boolean' }
            },
            required: ['id', 'workflow', 'repositories', 'hourUtc']
          }
        }
      },
      githubCommentWorkflowsByCompanyId: {
        type: 'object',
        title: 'Comment Workflows',
        description: 'Company id to the pull request comment commands, such as /sonar, that dispatch a workflow on the default branch when someone with write access posts them.',
        additionalProperties: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              command: { type: 'string' },
              workflow: { type: 'string' },
              repositories: { type: 'array', items: { type: 'string' } },
              mode: { enum: ['shadow', 'enforce'] }
            },
            required: ['command', 'workflow', 'repositories']
          }
        }
      },
      githubReviewAutomationByCompanyId: {
        type: 'object',
        title: 'GitHub Review Automation',
        description: 'Company id to the review automation that runs the risk-tier script at a pinned commit on webhook events and reports its review policy as the review-policy check, the required-reviews commit status, or both (reviewReport).',
        additionalProperties: {
          type: 'object',
          properties: {
            repositories: { type: 'array', items: { type: 'string' } },
            mode: { enum: ['shadow', 'enforce'] },
            scriptRepository: { type: 'string' },
            scriptRef: { type: 'string', pattern: '^[0-9a-fA-F]{40}$' },
            rulesRef: { type: 'string' },
            typesafeApiKeyRef: COMPANY_SECRET_REF_VALUE_SCHEMA,
            skipPrivateRepositories: { type: 'boolean' },
            commands: { type: 'array', items: { enum: ['event', 'review', 'issue'] } },
            reviewReport: { enum: ['check', 'both', 'status'] }
          },
          required: ['repositories', 'scriptRef']
        }
      }
    }
  },
  jobs: [
    {
      jobKey: GITHUB_WAKE_RECONCILE_JOB_KEY,
      displayName: 'Retry GitHub wakes',
      description: 'Closes GitHub wake issues whose run succeeded, wakes again those whose run failed or was lost, and blocks a wake after three attempts.',
      schedule: GITHUB_WAKE_RECONCILE_SCHEDULE
    },
    {
      jobKey: GITHUB_BACKLOG_JOB_KEY,
      displayName: 'Feed the backlog to agents',
      description: 'Each hour, wakes routes with backlogPerDay for open issues or pull requests that predate them, newest first, up to that many a day.',
      schedule: GITHUB_BACKLOG_SCHEDULE
    },
    {
      jobKey: GITHUB_SCHEDULED_WORKFLOWS_JOB_KEY,
      displayName: 'Dispatch scheduled workflows',
      description: 'Once a day per configured workflow, dispatches it on the default branch of each matching repository whose head moved since the workflow last succeeded there.',
      schedule: GITHUB_SCHEDULED_WORKFLOWS_SCHEDULE
    },
    {
      jobKey: GITHUB_FILES_SYNC_JOB_KEY,
      displayName: 'Sync common files from the template',
      description: 'When the template repository moves, and once a day, opens or updates one pull request per listed repository whose common files differ from the template.',
      schedule: GITHUB_FILES_SYNC_SCHEDULE
    },
    {
      jobKey: GITHUB_REVIEW_DEFERRED_JOB_KEY,
      displayName: 'Run rate-limited review automation again',
      description: 'Every 5 minutes, queues again the risk tier, review policy and other review automation runs that a GitHub rate limit stopped, once it has reset.',
      schedule: GITHUB_REVIEW_DEFERRED_SCHEDULE
    }
  ],
  webhooks: [
    {
      endpointKey: GITHUB_WEBHOOK_ENDPOINT_KEY,
      displayName: 'GitHub App events',
      description: 'Signed GitHub App webhook deliveries. Matching events wake the Paperclip agent named by an event route.'
    }
  ],
  tools: GITHUB_AGENT_TOOLS,
  entrypoints: {
    worker: './dist/worker.js',
    ui: './dist/ui/'
  },
  ui: {
    slots: [
      {
        type: 'settingsPage',
        id: 'paperclip-github-plugin-settings-page',
        displayName: 'GitHub',
        exportName: 'GitHubSyncSettingsPage'
      }
    ]
  }
};

export default manifest;

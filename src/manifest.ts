import { createRequire } from 'node:module';
import type { PaperclipPluginManifestV1 } from '@paperclipai/plugin-sdk';

import { GITHUB_AGENT_TOOLS } from './github-agent-tools.ts';
import { GITHUB_WEBHOOK_ENDPOINT_KEY } from './github-webhooks.ts';
import {
  COMPANY_METRIC_API_ROUTE_KEY,
  COMPANY_METRIC_API_ROUTE_PATH,
  GITHUB_SYNC_PLUGIN_ID
} from './kpi-contract.ts';

const require = createRequire(import.meta.url);
const packageJson = require('../package.json') as { version?: unknown };
const SCHEDULE_TICK_CRON = '* * * * *';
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
  displayName: 'GitHub Sync',
  description: 'Synchronize GitHub issues into Paperclip projects.',
  author: 'Álvaro Sánchez-Mariscal',
  categories: ['connector', 'ui'],
  capabilities: [
    'ui.sidebar.register',
    'ui.page.register',
    'ui.dashboardWidget.register',
    'ui.detailTab.register',
    'ui.action.register',
    'plugin.state.read',
    'plugin.state.write',
    'instance.settings.register',
    'projects.read',
    'execution.workspaces.read',
    'issues.read',
    'issues.checkout',
    'issues.create',
    'issues.update',
    'issues.wakeup',
    'issue.relations.read',
    'issue.comments.read',
    'issue.comments.create',
    'agents.read',
    'agents.invoke',
    'jobs.schedule',
    'api.routes.register',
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
      paperclipBoardApiTokenRefs: {
        type: 'object',
        title: 'Paperclip Board Token Secrets',
        description: 'Company id to Paperclip secret reference for the board access token.',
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
      paperclipApiBaseUrl: {
        type: 'string',
        title: 'Trusted Paperclip API Origin'
      }
    }
  },
  jobs: [
    {
      jobKey: 'sync.github-issues',
      displayName: 'Sync GitHub issues',
      description: 'Checks for GitHub issue updates and syncs them on the configured cadence.',
      schedule: SCHEDULE_TICK_CRON
    }
  ],
  apiRoutes: [
    {
      routeKey: COMPANY_METRIC_API_ROUTE_KEY,
      method: 'POST',
      path: COMPANY_METRIC_API_ROUTE_PATH,
      auth: 'agent',
      capability: 'api.routes.register'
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
        type: 'page',
        id: 'paperclip-github-plugin-project-pull-requests-page',
        displayName: 'Pull Requests',
        exportName: 'GitHubSyncProjectPullRequestsPage',
        routePath: 'github-pull-requests'
      },
      {
        type: 'projectSidebarItem',
        id: 'paperclip-github-plugin-project-pull-requests-sidebar-item',
        displayName: 'Pull Requests',
        exportName: 'GitHubSyncProjectPullRequestsSidebarItem',
        entityTypes: ['project'],
        order: 40
      },
      {
        type: 'dashboardWidget',
        id: 'paperclip-github-plugin-dashboard-widget',
        displayName: 'GitHub Sync',
        exportName: 'GitHubSyncDashboardWidget'
      },
      {
        type: 'dashboardWidget',
        id: 'paperclip-github-plugin-kpi-dashboard-widget',
        displayName: 'GitHub KPIs',
        exportName: 'GitHubSyncKpiDashboardWidget'
      },
      {
        type: 'taskDetailView',
        id: 'paperclip-github-plugin-issue-detail-tab',
        displayName: 'GitHub',
        exportName: 'GitHubSyncIssueTaskDetailView',
        entityTypes: ['issue']
      },
      {
        type: 'globalToolbarButton',
        id: 'paperclip-github-plugin-global-toolbar-button',
        displayName: 'GitHub Sync',
        exportName: 'GitHubSyncGlobalToolbarButton'
      },
      {
        type: 'toolbarButton',
        id: 'paperclip-github-plugin-toolbar-button',
        displayName: 'GitHub Sync',
        exportName: 'GitHubSyncEntityToolbarButton',
        entityTypes: ['project']
      },
      {
        type: 'settingsPage',
        id: 'paperclip-github-plugin-settings-page',
        displayName: 'GitHub Sync',
        exportName: 'GitHubSyncSettingsPage'
      }
    ]
  }
};

export default manifest;

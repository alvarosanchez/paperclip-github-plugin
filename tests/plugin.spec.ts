import { strict as assert } from 'node:assert';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import type { Agent } from '@paperclipai/plugin-sdk';
import { createTestHarness } from '@paperclipai/plugin-sdk/testing';

import { GITHUB_AGENT_TOOLS } from '../src/github-agent-tools.ts';
import manifest from '../src/manifest.ts';
import { GITHUB_SYNC_PLUGIN_ID } from '../src/plugin-id.ts';
import {
  buildCompanySecretCreateRequest,
  buildCompanySecretListRequest,
  buildCompanySecretRotateRequest,
  findCompanySecretByName
} from '../src/ui/host-secrets.ts';
import { resolveInstalledGitHubSyncPluginId } from '../src/ui/plugin-installation.ts';
import {
  hasLegacyPluginSecretRefs,
  mergePluginConfig,
  normalizePluginConfig,
  type GitHubSyncPluginConfig
} from '../src/ui/plugin-config.ts';

const TEST_GITHUB_TOKEN = 'ghp_test_token';
const TEST_GITHUB_SECRET_ID = '00000000-0000-4000-8000-000000000001';

let plugin!: typeof import('../src/worker.ts').default;
let workerImportSerial = 0;

async function importFreshWorkerModule() {
  workerImportSerial += 1;
  const workerModuleUrl = new URL(`../src/worker.ts?worker-test=${workerImportSerial}`, import.meta.url);
  return await import(workerModuleUrl.href);
}

async function importFreshWorker(): Promise<typeof import('../src/worker.ts').default> {
  return (await importFreshWorkerModule()).default;
}

async function withExternalPluginConfig<T>(
  config: Record<string, unknown>,
  run: () => Promise<T>,
  options: { usePaperclipHome?: boolean } = {}
): Promise<T> {
  const temporaryHomeDirectory = await mkdtemp(join(tmpdir(), 'paperclip-github-plugin-'));
  const paperclipHomeDirectory = options.usePaperclipHome
    ? join(temporaryHomeDirectory, 'paperclip-home')
    : join(temporaryHomeDirectory, '.paperclip');
  const configDirectory = join(paperclipHomeDirectory, 'plugins', 'github-sync');
  const configFilePath = join(configDirectory, 'config.json');
  const previousHome = process.env.HOME;
  const previousPaperclipHome = process.env.PAPERCLIP_HOME;

  await mkdir(configDirectory, { recursive: true });
  await writeFile(configFilePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  process.env.HOME = temporaryHomeDirectory;
  if (options.usePaperclipHome) {
    process.env.PAPERCLIP_HOME = paperclipHomeDirectory;
  } else {
    delete process.env.PAPERCLIP_HOME;
  }

  try {
    return await run();
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }

    if (previousPaperclipHome === undefined) {
      delete process.env.PAPERCLIP_HOME;
    } else {
      process.env.PAPERCLIP_HOME = previousPaperclipHome;
    }

    await rm(temporaryHomeDirectory, { recursive: true, force: true });
  }
}

async function withTemporaryPaperclipHome<T>(
  run: (paths: { temporaryHomeDirectory: string; paperclipHomeDirectory: string; configFilePath: string }) => Promise<T>
): Promise<T> {
  const temporaryHomeDirectory = await mkdtemp(join(tmpdir(), 'paperclip-github-plugin-'));
  const paperclipHomeDirectory = join(temporaryHomeDirectory, 'paperclip-home');
  const configFilePath = join(paperclipHomeDirectory, 'plugins', 'github-sync', 'config.json');
  const previousHome = process.env.HOME;
  const previousPaperclipHome = process.env.PAPERCLIP_HOME;

  process.env.HOME = temporaryHomeDirectory;
  process.env.PAPERCLIP_HOME = paperclipHomeDirectory;

  try {
    return await run({ temporaryHomeDirectory, paperclipHomeDirectory, configFilePath });
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }

    if (previousPaperclipHome === undefined) {
      delete process.env.PAPERCLIP_HOME;
    } else {
      process.env.PAPERCLIP_HOME = previousPaperclipHome;
    }

    await rm(temporaryHomeDirectory, { recursive: true, force: true });
  }
}

let uiImportSerial = 0;

async function importFreshUiModule() {
  uiImportSerial += 1;
  const uiModuleUrl = new URL(`../src/ui/index.tsx?ui-test=${uiImportSerial}`, import.meta.url);
  return await import(uiModuleUrl.href);
}

test.beforeEach(async () => {
  plugin = await importFreshWorker();
});

async function createGitHubAgentToolHarness(options: {
  config?: Record<string, unknown>;
} = {}) {
  const harness = createTestHarness({
    manifest,
    config: options.config ?? {
      githubToken: TEST_GITHUB_TOKEN
    }
  });
  await plugin.definition.setup(harness.ctx);
  return harness;
}

test('manifest registers the settings page, the GitHub webhook, the wake sweep and the agent tools', () => {
  assert.deepEqual(manifest.ui?.slots?.map((slot) => slot.type), ['settingsPage']);
  assert.deepEqual(manifest.jobs?.map((job) => [job.jobKey, job.schedule]), [['wakes.reconcile', '*/5 * * * *'], ['wakes.backlog', '17 * * * *'], ['workflows.scheduled', '7 * * * *'], ['files.sync', '37 * * * *'], ['review.deferred', '*/5 * * * *']]);
  assert.equal(manifest.apiRoutes, undefined);
  assert.deepEqual(manifest.webhooks?.map((webhook) => webhook.endpointKey), ['github']);
  assert.ok(manifest.capabilities.includes('companies.read'), 'webhooks find the company by reading each company config');
  for (const capability of ['issues.read', 'issues.create', 'issues.update', 'issues.wakeup', 'issues.orchestration.read', 'jobs.schedule']) {
    assert.ok(manifest.capabilities.includes(capability as never), `${capability} runs webhook wakes through issues`);
  }
  for (const capability of ['agents.invoke', 'projects.read', 'api.routes.register']) {
    assert.ok(!manifest.capabilities.includes(capability as never), `${capability} is not used`);
  }
  const toolNames = (manifest.tools ?? []).map((tool) => tool.name);
  for (const removed of ['link_github_item', 'get_issue_interaction_summary']) {
    assert.ok(!toolNames.includes(removed), `${removed} worked on Paperclip issues`);
  }
  for (const name of ['submit_pull_request_review', 'push_branch_files', 'create_pull_request', 'delete_agent_branch', 'approve_pull_request_workflows']) {
    assert.ok(toolNames.includes(name), name);
  }
  assert.doesNotMatch(JSON.stringify(GITHUB_AGENT_TOOLS), /paperclipIssueId/);
});

test('GitHub tools require an explicit repository', async () => {
  const harness = await createGitHubAgentToolHarness();
  const result = await harness.executeTool('get_pull_request', { pullRequestNumber: 7 }, { companyId: 'company-1', projectId: 'project-1' });
  assert.match(String(result.error), /repository is required/);
});




// Paperclip 2026.831 workers must hand the host a `{ type: "secret_ref", secretId }` binding;
// tests compare on the secret id so the assertions stay readable.
function secretRefId(secretRef: unknown): string {
  if (typeof secretRef === 'string') {
    return secretRef;
  }

  const secretId = (secretRef as { secretId?: unknown } | null)?.secretId;
  return typeof secretId === 'string' ? secretId : '';
}


async function importManifestWithPluginVersion(pluginVersion?: string): Promise<typeof manifest> {
  const previousPluginVersion = process.env.PLUGIN_VERSION;
  const manifestModuleUrl = new URL(
    `../src/manifest.ts?plugin-version-test=${encodeURIComponent(pluginVersion ?? 'package')}-${Date.now()}`,
    import.meta.url
  );

  if (pluginVersion === undefined) {
    delete process.env.PLUGIN_VERSION;
  } else {
    process.env.PLUGIN_VERSION = pluginVersion;
  }

  try {
    return (await import(manifestModuleUrl.href)).default;
  } finally {
    if (previousPluginVersion === undefined) {
      delete process.env.PLUGIN_VERSION;
    } else {
      process.env.PLUGIN_VERSION = previousPluginVersion;
    }
  }
}


function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json'
    }
  });
}


function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8'
    }
  });
}


function graphqlResponse(data: unknown): Response {
  return jsonResponse({ data });
}


function githubRateLimitedResponse(params: {
  status?: number;
  message?: string;
  resetAtMs?: number;
  resource?: string;
  retryAfterSeconds?: number;
} = {}): Response {
  const resetAtMs = params.resetAtMs ?? Date.now() + 5 * 60_000;

  return new Response(
    JSON.stringify({
      message: params.message ?? 'API rate limit exceeded for user ID 123.'
    }),
    {
      status: params.status ?? 403,
      headers: {
        'content-type': 'application/json',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(Math.floor(resetAtMs / 1_000)),
        'x-ratelimit-resource': params.resource ?? 'core',
        ...(params.retryAfterSeconds !== undefined
          ? { 'retry-after': String(params.retryAfterSeconds) }
          : {})
      }
    }
  );
}


function getRequestUrl(input: unknown): string {
  if (typeof input === 'string') {
    return input;
  }

  if (input instanceof URL) {
    return input.toString();
  }

  if (input && typeof input === 'object' && 'url' in input) {
    const url = (input as { url?: unknown }).url;
    if (typeof url === 'string') {
      return url;
    }
  }

  throw new Error('Unable to resolve fetch request URL.');
}


function getDecodedRequestPathname(input: unknown): string {
  return decodeURIComponent(new URL(getRequestUrl(input)).pathname);
}


function getJsonRequestBody(init?: RequestInit): Record<string, unknown> | null {
  if (typeof init?.body !== 'string') {
    return null;
  }

  return JSON.parse(init.body) as Record<string, unknown>;
}


function getRequestHeader(input: unknown, init: RequestInit | undefined, name: string): string | null {
  const headers = new Headers(
    typeof input === 'string' || input instanceof URL
      ? init?.headers
      : input && typeof input === 'object' && 'headers' in input
        ? (input as { headers?: HeadersInit }).headers
        : init?.headers
  );

  return headers.get(name);
}


function getGraphqlRequest(init?: RequestInit): { query: string; variables: Record<string, unknown> } {
  const body = getJsonRequestBody(init);
  const query = typeof body?.query === 'string' ? body.query : '';
  const variables =
    body?.variables && typeof body.variables === 'object' ? body.variables as Record<string, unknown> : {};

  return { query, variables };
}


function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}


test(
  'manifest version defaults to package.json when no build-stamped version is provided',
  { concurrency: false },
  async () => {
    const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    const resolvedManifest = await importManifestWithPluginVersion();

    assert.equal(resolvedManifest.version, packageJson.version);
  }
);


test(
  'manifest version prefers the build-stamped plugin version when provided',
  { concurrency: false },
  async () => {
    const resolvedManifest = await importManifestWithPluginVersion('9.9.9-test');

    assert.equal(resolvedManifest.version, '9.9.9-test');
  }
);


test('manifest does not enforce a strict host version gate during upgrade', () => {
  assert.equal('minimumHostVersion' in manifest, false);
  assert.equal('minimumPaperclipVersion' in manifest, false);
});


test('resolveInstalledGitHubSyncPluginId finds the GitHub Sync installation id from plugin listings', () => {
  const records = [
    {
      id: 'plugin-123',
      pluginKey: 'paperclip-github-plugin',
      displayName: 'GitHub Sync'
    },
    {
      id: 'plugin-456',
      pluginKey: 'another-plugin',
      displayName: 'Another Plugin'
    }
  ];

  assert.equal(resolveInstalledGitHubSyncPluginId(records), 'plugin-123');
  assert.equal(resolveInstalledGitHubSyncPluginId(records, 'plugin-from-route'), 'plugin-from-route');
});


function createAgentFixture(params: {
  id: string;
  companyId: string;
  name: string;
  title?: string;
  status?: Agent['status'];
}): Agent {
  const now = new Date('2026-04-12T10:00:00.000Z');

  return {
    id: params.id,
    companyId: params.companyId,
    name: params.name,
    urlKey: params.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    role: 'general',
    title: params.title ?? null,
    icon: null,
    status: params.status ?? 'idle',
    reportsTo: null,
    capabilities: null,
    adapterType: 'codex_local',
    adapterConfig: {},
    runtimeConfig: {},
    budgetMonthlyCents: 0,
    spentMonthlyCents: 0,
    pauseReason: null,
    pausedAt: null,
    permissions: {
      canCreateAgents: false
    },
    lastHeartbeatAt: now,
    metadata: null,
    createdAt: now,
    updatedAt: now
  };
}


test('upload_pull_request_asset publishes an image asset with embeddable markdown', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  const imageBase64 = Buffer.from('fake png bytes').toString('base64');
  const seenPaths: string[] = [];
  let uploadedBody: Record<string, unknown> | null = null;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    seenPaths.push(`${init?.method ?? 'GET'} ${url.pathname}`);

    if (url.pathname === '/repos/paperclipai/example-repo/pulls/42') {
      return jsonResponse({
        number: 42,
        head: {
          sha: 'abcdef1234567890abcdef1234567890abcdef12'
        },
        base: {
          sha: '1111111111111111111111111111111111111111'
        }
      });
    }

    if (getDecodedRequestPathname(input) === '/repos/paperclipai/example-repo/git/ref/heads/paperclip-artifacts-pr-42') {
      return jsonResponse({ message: 'Not Found' }, 404);
    }

    if (url.pathname === '/repos/paperclipai/example-repo/git/refs' && init?.method === 'POST') {
      assert.deepEqual(getJsonRequestBody(init), {
        ref: 'refs/heads/paperclip-artifacts-pr-42',
        sha: '1111111111111111111111111111111111111111'
      });
      return jsonResponse({ ref: 'refs/heads/paperclip-artifacts-pr-42' }, 201);
    }

    if (getDecodedRequestPathname(input) === '/repos/paperclipai/example-repo/contents/assets/pr-42/abcdef123456/metrics-dashboard.png') {
      if (init?.method === 'PUT') {
        uploadedBody = getJsonRequestBody(init);
        return jsonResponse({
          content: {
            path: 'assets/pr-42/abcdef123456/metrics-dashboard.png'
          },
          commit: {
            sha: '2222222222222222222222222222222222222222'
          }
        });
      }

      return jsonResponse({ message: 'Not Found' }, 404);
    }

    throw new Error(`Unexpected GitHub request: ${init?.method ?? 'GET'} ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('upload_pull_request_asset', {
      repository: 'paperclipai/example-repo',
      pullRequestNumber: 42,
      fileName: 'metrics dashboard.png',
      alt: 'Metrics dashboard',
      contentBase64: imageBase64,
      mimeType: 'image/png'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    const asset = (result.data as { asset: Record<string, unknown> }).asset;
    assert.equal(asset.fileName, 'metrics-dashboard.png');
    assert.equal(asset.artifactBranch, 'paperclip-artifacts-pr-42');
    assert.equal(asset.path, 'assets/pr-42/abcdef123456/metrics-dashboard.png');
    assert.equal(
      asset.rawUrl,
      'https://raw.githubusercontent.com/paperclipai/example-repo/2222222222222222222222222222222222222222/assets/pr-42/abcdef123456/metrics-dashboard.png'
    );
    assert.equal(
      asset.markdown,
      '![Metrics dashboard](https://raw.githubusercontent.com/paperclipai/example-repo/2222222222222222222222222222222222222222/assets/pr-42/abcdef123456/metrics-dashboard.png)'
    );
    const capturedUploadBody = uploadedBody as Record<string, unknown> | null;
    assert.equal(capturedUploadBody?.content, imageBase64);
    assert.equal(capturedUploadBody?.branch, 'paperclip-artifacts-pr-42');
    assert.ok(seenPaths.includes('POST /repos/paperclipai/example-repo/git/refs'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('search_repository_items strips repository qualifiers from the free-text query', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let capturedQuery = '';

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/search/issues') {
      capturedQuery = url.searchParams.get('q') ?? '';
      return jsonResponse({
        total_count: 0,
        incomplete_results: false,
        items: []
      });
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('search_repository_items', {
      repository: 'https://github.com/paperclipai/example-repo',
      query: 'repo:other/repo org:other duplicate crash'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.match(capturedQuery, /^repo:paperclipai\/example-repo /);
    assert.doesNotMatch(capturedQuery, /repo:other\/repo/);
    assert.doesNotMatch(capturedQuery, /org:other/);
    assert.match(capturedQuery, /duplicate crash/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('search_repository_items searches every public repository of an organization', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let capturedQuery = '';

  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/search/issues') {
      capturedQuery = url.searchParams.get('q') ?? '';
      return jsonResponse({
        total_count: 1,
        incomplete_results: false,
        items: [{ number: 3, title: 'Stalled', state: 'open', html_url: 'https://github.com/paperclipai/other/issues/3', repository_url: 'https://api.github.com/repos/paperclipai/other', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z', user: { login: 'someone' }, labels: [] }]
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('search_repository_items', {
      organization: 'paperclipai',
      query: 'label:"status: in progress" org:other'
    }, { companyId: 'company-1', projectId: 'project-1' });
    assert.ok(!result.error);
    assert.match(capturedQuery, /^org:paperclipai is:public /);
    assert.doesNotMatch(capturedQuery, /org:other/);
    assert.equal((result.data as { items: Array<{ repository: string }> }).items[0]!.repository, 'paperclipai/other');

    const both = await harness.executeTool('search_repository_items', {
      organization: 'paperclipai',
      repository: 'paperclipai/example-repo',
      query: 'x'
    }, { companyId: 'company-1', projectId: 'project-1' });
    assert.match(String(both.error), /not both/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('assign_to_current_user assigns the GitHub issue to the token owner without removing existing assignees', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let patchRequestBody: Record<string, unknown> | null = null;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/user') {
      return jsonResponse({
        login: 'paperclip-dev'
      });
    }

    if (url.pathname === '/repos/paperclipai/example-repo/issues/12' && init?.method === 'PATCH') {
      patchRequestBody = getJsonRequestBody(init);
      return jsonResponse({
        id: 1200,
        number: 12,
        title: 'Importer bug',
        body: 'Original issue body.',
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'open',
        comments: 3,
        user: {
          login: 'octocat'
        },
        assignees: [
          {
            login: 'maintainer'
          },
          {
            login: 'paperclip-dev'
          }
        ],
        labels: [],
        milestone: null
      });
    }

    if (url.pathname === '/repos/paperclipai/example-repo/issues/12') {
      return jsonResponse({
        id: 1200,
        number: 12,
        title: 'Importer bug',
        body: 'Original issue body.',
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'open',
        comments: 3,
        user: {
          login: 'octocat'
        },
        assignees: [
          {
            login: 'maintainer'
          }
        ],
        labels: [],
        milestone: null
      });
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('assign_to_current_user', {
      repository: 'https://github.com/paperclipai/example-repo',
      issueNumber: 12
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.deepEqual(patchRequestBody, {
      assignees: ['maintainer', 'paperclip-dev']
    });
    assert.equal((result.data as { assignedLogin: string }).assignedLogin, 'paperclip-dev');
    assert.deepEqual((result.data as { issue: { assignees: string[] } }).issue.assignees, ['maintainer', 'paperclip-dev']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('add_issue_comment posts the body without an AI footer, even with llmModel', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let postedBody = '';

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12/comments') {
      const requestBody = getJsonRequestBody(init);
      postedBody = typeof requestBody?.body === 'string' ? requestBody.body : '';
      return jsonResponse({
        id: 9001,
        html_url: 'https://github.com/paperclipai/example-repo/issues/12#issuecomment-9001',
        body: postedBody,
        created_at: '2026-04-12T10:00:00Z',
        user: {
          login: 'paperclip-bot'
        }
      }, 201);
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('add_issue_comment', {
      repository: 'https://github.com/paperclipai/example-repo',
      issueNumber: 12,
      body: 'I am investigating this now.',
      llmModel: 'gpt-5.4'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.match(postedBody, /^I am investigating this now\./);
    assert.doesNotMatch(postedBody, /AI-generated|---|gpt-5\.4/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('add_issue_comment posts the body unchanged when llmModel is omitted', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let postedBody = '';

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12/comments') {
      const requestBody = getJsonRequestBody(init);
      postedBody = typeof requestBody?.body === 'string' ? requestBody.body : '';
      return jsonResponse({
        id: 9002,
        html_url: 'https://github.com/paperclipai/example-repo/issues/12#issuecomment-9002',
        body: postedBody,
        created_at: '2026-04-12T10:01:00Z',
        user: {
          login: 'paperclip-bot'
        }
      }, 201);
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('add_issue_comment', {
      repository: 'https://github.com/paperclipai/example-repo',
      issueNumber: 12,
      body: 'I am still investigating this.'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.match(postedBody, /^I am still investigating this\./);
    assert.doesNotMatch(postedBody, /AI-generated/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('update_issue declares every GitHub-native state reason', () => {
  const declaration = manifest.tools?.find((tool) => tool.name === 'update_issue');
  const properties = declaration?.parametersSchema?.properties as Record<string, { enum?: unknown[]; minimum?: number }> | undefined;

  assert.deepEqual(properties?.stateReason?.enum, ['completed', 'not_planned', 'duplicate', 'reopened']);
  assert.equal(properties?.duplicateIssueNumber?.minimum, 1);
});


test('update_issue sends each native non-duplicate state reason', async (t) => {
  for (const scenario of [
    { state: 'closed', stateReason: 'completed', currentState: 'open' },
    { state: 'closed', stateReason: 'not_planned', currentState: 'open' },
    { state: 'open', stateReason: 'reopened', currentState: 'closed' }
  ] as const) {
    await t.test(scenario.stateReason, async () => {
      const harness = await createGitHubAgentToolHarness();
      const originalFetch = globalThis.fetch;
      let patchRequestBody: Record<string, unknown> | null = null;

      globalThis.fetch = async (input, init) => {
        const url = new URL(getRequestUrl(input));
        if (url.pathname === '/repos/paperclipai/example-repo/issues/12' && init?.method === 'PATCH') {
          patchRequestBody = getJsonRequestBody(init);
          return jsonResponse({
            id: 1200,
            number: 12,
            title: 'Importer bug',
            body: 'Original issue body.',
            html_url: 'https://github.com/paperclipai/example-repo/issues/12',
            state: scenario.state,
            state_reason: scenario.stateReason,
            comments: 3,
            user: { login: 'octocat' },
            assignees: [],
            labels: [],
            milestone: null
          });
        }
        if (url.pathname === '/repos/paperclipai/example-repo/issues/12') {
          return jsonResponse({
            id: 1200,
            number: 12,
            title: 'Importer bug',
            body: 'Original issue body.',
            html_url: 'https://github.com/paperclipai/example-repo/issues/12',
            state: scenario.currentState,
            state_reason: scenario.currentState === 'closed' ? 'completed' : null,
            comments: 3,
            user: { login: 'octocat' },
            assignees: [],
            labels: [],
            milestone: null
          });
        }
        throw new Error(`Unexpected GitHub request: ${url.toString()}`);
      };

      try {
        const result = await harness.executeTool('update_issue', {
          repository: 'https://github.com/paperclipai/example-repo',
          issueNumber: 12,
          state: scenario.state,
          stateReason: scenario.stateReason
        }, {
          companyId: 'company-1',
          projectId: 'project-1'
        });

        assert.ok(!result.error, result.error);
        assert.deepEqual(patchRequestBody, {
          state: scenario.state,
          state_reason: scenario.stateReason,
          labels: [],
          assignees: []
        });
        assert.equal((result.data as { issue: { stateReason?: string } }).issue.stateReason, scenario.stateReason);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  }
});


test('update_issue resolves duplicateIssueNumber to GitHub duplicate_issue_id', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let patchRequestBody: Record<string, unknown> | null = null;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12' && init?.method === 'PATCH') {
      patchRequestBody = getJsonRequestBody(init);
      return jsonResponse({
        id: 1200,
        number: 12,
        title: 'Duplicate importer bug',
        body: '',
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'closed',
        state_reason: 'duplicate',
        comments: 0,
        user: { login: 'octocat' },
        assignees: [],
        labels: [],
        milestone: null
      });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/issues/99') {
      return jsonResponse({ id: 9900, number: 99, state: 'open' });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12') {
      return jsonResponse({
        id: 1200,
        number: 12,
        title: 'Duplicate importer bug',
        body: '',
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'open',
        state_reason: null,
        comments: 0,
        user: { login: 'octocat' },
        assignees: [],
        labels: [],
        milestone: null
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('update_issue', {
      repository: 'https://github.com/paperclipai/example-repo',
      issueNumber: 12,
      state: 'closed',
      stateReason: 'duplicate',
      duplicateIssueNumber: 99
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error, result.error);
    assert.deepEqual(patchRequestBody, {
      state: 'closed',
      state_reason: 'duplicate',
      duplicate_issue_id: 9900,
      labels: [],
      assignees: []
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('update_issue refuses to guess an already-closed duplicate target', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let patchCalls = 0;

  globalThis.fetch = async (input, init) => {
    fetchCalls += 1;
    const url = new URL(getRequestUrl(input));
    if (init?.method === 'PATCH') {
      patchCalls += 1;
    }
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12' && init?.method !== 'PATCH') {
      return jsonResponse({
        id: 1200,
        number: 12,
        title: 'Duplicate importer bug',
        body: '',
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'closed',
        state_reason: 'duplicate',
        comments: 0,
        user: { login: 'octocat' },
        assignees: [],
        labels: [],
        milestone: null
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('update_issue', {
      repository: 'https://github.com/paperclipai/example-repo',
      issueNumber: 12,
      title: 'Retitled duplicate',
      state: 'closed',
      stateReason: 'duplicate',
      duplicateIssueNumber: 99
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.match(result.error ?? '', /does not expose the current canonical duplicate target/i);
    assert.equal(fetchCalls, 1);
    assert.equal(patchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('update_issue rejects incompatible state reasons before GitHub access', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('GitHub must not be called');
  };

  try {
    for (const input of [
      { issueNumber: 12, state: 'open', stateReason: 'not_planned' },
      { issueNumber: 12, state: 'closed', stateReason: 'reopened' },
      { issueNumber: 12, state: 'closed', stateReason: 'duplicate' },
      { issueNumber: 12, state: 'closed', stateReason: 'not_planned', duplicateIssueNumber: 99 }
    ]) {
      const result = await harness.executeTool('update_issue', input, {
        companyId: 'company-1',
        projectId: 'project-1'
      });
      assert.ok(result.error);
    }
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('update_issue treats an identical closed reason as a no-op and rejects an ignored reason change', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let patchCalls = 0;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12' && init?.method === 'PATCH') {
      patchCalls += 1;
    }
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12') {
      return jsonResponse({
        id: 1200,
        number: 12,
        title: 'Closed importer bug',
        body: '',
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'closed',
        state_reason: 'not_planned',
        comments: 0,
        user: { login: 'octocat' },
        assignees: [],
        labels: [],
        milestone: null
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const noOp = await harness.executeTool('update_issue', {
      repository: 'https://github.com/paperclipai/example-repo',
      issueNumber: 12,
      state: 'closed',
      stateReason: 'not_planned'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.ok(!noOp.error, noOp.error);
    assert.match(noOp.content ?? '', /no github issue changes were requested/i);

    const mismatch = await harness.executeTool('update_issue', {
      repository: 'https://github.com/paperclipai/example-repo',
      issueNumber: 12,
      state: 'closed',
      stateReason: 'completed'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.match(mismatch.error ?? '', /reopen issue #12 before closing it as completed/i);
    assert.equal(patchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('update_issue omits a blank body update after stripping AI footers', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let patchRequestBody: Record<string, unknown> | null = null;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12' && init?.method === 'PATCH') {
      patchRequestBody = getJsonRequestBody(init);
      const patchedTitle =
        patchRequestBody !== null && typeof patchRequestBody.title === 'string'
          ? patchRequestBody.title
          : 'Retitled issue';
      return jsonResponse({
        id: 1200,
        number: 12,
        title: patchedTitle,
        body: 'Original issue body.',
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'open',
        comments: 3,
        user: {
          login: 'octocat'
        },
        assignees: [],
        labels: [],
        milestone: null
      });
    }

    if (url.pathname === '/repos/paperclipai/example-repo/issues/12') {
      return jsonResponse({
        id: 1200,
        number: 12,
        title: 'Importer bug',
        body: 'Original issue body.',
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'open',
        comments: 3,
        user: {
          login: 'octocat'
        },
        assignees: [],
        labels: [],
        milestone: null
      });
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('update_issue', {
      repository: 'https://github.com/paperclipai/example-repo',
      issueNumber: 12,
      title: 'Retitled issue',
      body: '\n\n---\n###### ✨ This issue description was AI-generated using old-model'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.ok(patchRequestBody);
    const patchTitle = patchRequestBody['title'];
    assert.equal(patchTitle, 'Retitled issue');
    assert.ok(!Object.prototype.hasOwnProperty.call(patchRequestBody, 'body'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('update_issue reports a no-op when requested fields already match', async () => {
  const harness = await createGitHubAgentToolHarness();

  const originalFetch = globalThis.fetch;
  let patchCalls = 0;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12' && init?.method === 'PATCH') {
      patchCalls += 1;
    }
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12') {
      return jsonResponse({
        id: 1200,
        number: 12,
        title: 'Importer bug',
        body: 'Original issue body.',
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'open',
        comments: 3,
        user: { login: 'octocat' },
        assignees: [{ login: 'octocat' }],
        labels: [{ name: 'bug' }],
        milestone: null
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('update_issue', {
      repository: 'paperclipai/example-repo',
      issueNumber: 12,
      title: 'Importer bug',
      state: 'open',
      setLabels: ['bug'],
      setAssignees: ['octocat'],
      milestoneNumber: null
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.ok(!result.error, result.error);
    assert.match(result.content ?? '', /no github issue changes were requested/i);
    assert.equal(patchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('update_issue drops an earlier AI footer when updating the issue body', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let updatedBody = '';

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/issues/12' && init?.method === 'PATCH') {
      const requestBody = getJsonRequestBody(init);
      updatedBody = typeof requestBody?.body === 'string' ? requestBody.body : '';
      return jsonResponse({
        id: 1200,
        number: 12,
        title: 'Importer bug',
        body: updatedBody,
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'open',
        comments: 3,
        user: {
          login: 'octocat'
        },
        assignees: [],
        labels: [],
        milestone: null
      });
    }

    if (url.pathname === '/repos/paperclipai/example-repo/issues/12') {
      return jsonResponse({
        id: 1200,
        number: 12,
        title: 'Importer bug',
        body: 'Original issue body.',
        html_url: 'https://github.com/paperclipai/example-repo/issues/12',
        state: 'open',
        comments: 3,
        user: {
          login: 'octocat'
        },
        assignees: [],
        labels: [],
        milestone: null
      });
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('update_issue', {
      repository: 'https://github.com/paperclipai/example-repo',
      issueNumber: 12,
      body: 'Updated issue details.\n\n---\nCreated by a Paperclip AI agent using old-model.\n\n---\nCreated by a Paperclip AI agent using older-model.',
      llmModel: 'gpt-5.4'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.doesNotMatch(updatedBody, /AI-generated|old-model|gpt-5\.4/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('update_pull_request drops earlier AI footers when updating the pull request body', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let updatedBody = '';

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7' && init?.method === 'PATCH') {
      const requestBody = getJsonRequestBody(init);
      updatedBody = typeof requestBody?.body === 'string' ? requestBody.body : '';
      return jsonResponse({
        number: 7,
        title: 'Fix the importer',
        body: updatedBody,
        html_url: 'https://github.com/paperclipai/example-repo/pull/7',
        state: 'open',
        draft: false,
        merged: false,
        mergeable: true,
        mergeable_state: 'clean',
        head: {
          ref: 'feature/fix-importer',
          sha: 'abc123'
        },
        base: {
          ref: 'main'
        }
      });
    }

    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7') {
      return jsonResponse({
        number: 7,
        title: 'Fix the importer',
        body: 'Existing PR description.',
        html_url: 'https://github.com/paperclipai/example-repo/pull/7',
        state: 'open',
        draft: false,
        merged: false,
        mergeable: true,
        mergeable_state: 'clean',
        head: {
          ref: 'feature/fix-importer',
          sha: 'abc123'
        },
        base: {
          ref: 'main'
        }
      });
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('update_pull_request', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      body: 'Updated PR summary.\n\n---\nCreated by a Paperclip AI agent using old-model.\n\n---\n###### ✨ This pull request description was AI-generated using older-model',
      llmModel: 'gpt-5.4'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.equal(updatedBody, 'Updated PR summary.');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('update_pull_request reports a no-op when no fields differ', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let patchCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7' && init?.method === 'PATCH') patchCalls += 1;
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7') {
      return jsonResponse({
        number: 7,
        title: 'Fix the importer',
        body: 'Existing PR description.',
        html_url: 'https://github.com/paperclipai/example-repo/pull/7',
        state: 'open',
        draft: false,
        merged: false,
        mergeable: true,
        mergeable_state: 'clean',
        node_id: 'PR_node',
        head: { ref: 'feature/fix-importer', sha: 'abc123' },
        base: { ref: 'main' }
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
  try {
    const result = await harness.executeTool('update_pull_request', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      title: 'Fix the importer',
      state: 'open',
      base: 'main',
      isDraft: false
    }, { companyId: 'company-1', projectId: 'project-1' });
    assert.ok(!result.error);
    assert.match(result.content ?? '', /No GitHub pull request changes were requested/);
    assert.equal(patchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('update_pull_request replaces the label set and can clear all labels', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  const labelPuts: unknown[] = [];
  let currentLabels: Array<{ name: string }> = [{ name: 'type: docs' }, { name: 'stale' }];
  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/issues/7/labels' && init?.method === 'PUT') {
      const requestBody = getJsonRequestBody(init);
      labelPuts.push(requestBody);
      currentLabels = (Array.isArray(requestBody?.labels) ? requestBody.labels as string[] : []).map((name) => ({ name }));
      return jsonResponse(currentLabels, 200);
    }
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7' && init?.method !== 'PATCH') {
      return jsonResponse({
        number: 7,
        title: 'Fix the importer',
        body: 'Existing PR description.',
        html_url: 'https://github.com/paperclipai/example-repo/pull/7',
        state: 'open',
        draft: false,
        merged: false,
        mergeable: true,
        mergeable_state: 'clean',
        node_id: 'PR_node',
        labels: currentLabels,
        head: { ref: 'feature/fix-importer', sha: 'abc123' },
        base: { ref: 'main' }
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
  try {
    const replaced = await harness.executeTool('update_pull_request', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      labels: ['type: bug']
    }, { companyId: 'company-1', projectId: 'project-1' });
    assert.ok(!replaced.error, replaced.error);
    assert.match(replaced.content ?? '', /Updated pull request #7/);
    assert.deepEqual((replaced.data as { pullRequest: { labels?: string[] } }).pullRequest.labels, ['type: bug']);

    const unchanged = await harness.executeTool('update_pull_request', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      labels: ['type: bug']
    }, { companyId: 'company-1', projectId: 'project-1' });
    assert.ok(!unchanged.error, unchanged.error);
    assert.match(unchanged.content ?? '', /No GitHub pull request changes were requested/);

    const cleared = await harness.executeTool('update_pull_request', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      labels: []
    }, { companyId: 'company-1', projectId: 'project-1' });
    assert.ok(!cleared.error, cleared.error);
    assert.deepEqual((cleared.data as { pullRequest: { labels?: string[] } }).pullRequest.labels, []);
    assert.deepEqual(labelPuts, [{ labels: ['type: bug'] }, { labels: [] }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('get_issue degrades to author-only participants with a warning when issue comments cannot be listed', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  const originalEntityList = harness.ctx.entities.list.bind(harness.ctx.entities);

  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/issues/32') {
      return jsonResponse({
        id: 3201,
        number: 32,
        title: 'Comments forbidden',
        body: 'Body imported from GitHub.',
        html_url: 'https://github.com/paperclipai/example-repo/issues/32',
        state: 'open',
        comments: 2,
        user: { login: 'octocat', type: 'User' },
        author_association: 'COLLABORATOR',
        assignees: [],
        labels: [],
        milestone: null
      });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/issues/32/comments') {
      return jsonResponse({ message: 'Resource not accessible by integration' }, 403);
    }
    if (url.pathname === '/graphql') {
      return graphqlResponse({ repository: { issue: { number: 32, state: 'OPEN', stateReason: null, timelineItems: { nodes: [] } } } });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
  harness.ctx.entities.list = async (input) => {
    if (input && typeof input === 'object' && 'entityType' in input
      && (input as { entityType?: unknown }).entityType === 'paperclip-github-plugin.issue-link') {
      return [];
    }
    return originalEntityList(input);
  };

  try {
    const result = await harness.executeTool('get_issue', {
      repository: 'https://github.com/paperclipai/example-repo',
      issueNumber: 32
    }, { companyId: 'company-1', projectId: 'project-1' });

    assert.ok(!result.error, result.error);
    const issue = (result.data as {
      issue: { participants: Array<{ login: string; role: string }>; reviewerCandidates: string[]; participantsWarning?: string };
    }).issue;
    assert.deepEqual(issue.participants.map((participant) => `${participant.role}:${participant.login}`), ['author:octocat']);
    assert.deepEqual(issue.reviewerCandidates, ['octocat']);
    assert.match(String(issue.participantsWarning), /could not be listed/i);
  } finally {
    globalThis.fetch = originalFetch;
    harness.ctx.entities.list = originalEntityList;
  }
});


test('get_pull_request_checks returns CI jobs, status contexts, and workflow runs', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  const ciContextsByPullRequest = new Map<number, Array<Record<string, unknown>>>([[7, [
    {
      __typename: 'CheckRun',
      name: 'Application generation UI',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      startedAt: '2026-04-12T09:00:00Z',
      completedAt: '2026-04-12T09:10:00Z'
    },
    {
      __typename: 'CheckRun',
      name: 'Application generation UI',
      status: 'COMPLETED',
      conclusion: 'FAILURE',
      startedAt: '2026-04-12T10:00:00Z',
      completedAt: '2026-04-12T10:10:00Z'
    },
    {
      __typename: 'CheckRun',
      name: 'Application generation UI',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      startedAt: '2026-04-12T11:00:00Z',
      completedAt: '2026-04-12T11:10:00Z'
    }
  ]], [8, [
    {
      __typename: 'CheckRun', name: 'Application generation UI', status: 'COMPLETED', conclusion: 'SUCCESS',
      startedAt: '2026-04-12T11:00:00Z', completedAt: '2026-04-12T11:10:00Z'
    },
    {
      __typename: 'CheckRun', name: 'Application generation UI', status: 'COMPLETED', conclusion: 'FAILURE',
      startedAt: '2026-04-12T12:00:00Z', completedAt: '2026-04-12T12:10:00Z'
    }
  ]], [9, [
    {
      __typename: 'CheckRun', name: 'Application generation UI', status: 'COMPLETED', conclusion: 'FAILURE',
      startedAt: '2026-04-12T12:00:00Z', completedAt: '2026-04-12T12:10:00Z'
    },
    {
      __typename: 'CheckRun', name: 'Application generation UI', status: 'IN_PROGRESS', conclusion: null,
      startedAt: '2026-04-12T13:00:00Z', completedAt: null
    }
  ]], [10, [
    {
      __typename: 'CheckRun', name: 'test (ubuntu)', status: 'COMPLETED', conclusion: 'SUCCESS',
      startedAt: '2026-04-12T14:00:00Z', completedAt: '2026-04-12T14:10:00Z'
    },
    {
      __typename: 'CheckRun', name: 'test (windows)', status: 'COMPLETED', conclusion: 'FAILURE',
      startedAt: '2026-04-12T14:00:00Z', completedAt: '2026-04-12T14:10:00Z'
    }
  ]]]);
  for (const contexts of ciContextsByPullRequest.values()) {
    for (const context of contexts) {
      if (context.__typename === 'CheckRun') {
        context.checkSuite = {
          createdAt: context.startedAt,
          app: { id: 'APP_actions', slug: 'github-actions' },
          workflowRun: { workflow: { id: 'WORKFLOW_CI' } }
        };
      }
    }
  }
  ciContextsByPullRequest.set(11, [
    {
      __typename: 'CheckRun', name: 'Application generation UI', status: 'COMPLETED', conclusion: 'FAILURE',
      startedAt: '2026-04-12T10:00:00Z', completedAt: '2026-04-12T14:00:00Z',
      checkSuite: {
        createdAt: '2026-04-12T09:59:00Z', app: { id: 'APP_actions', slug: 'github-actions' },
        workflowRun: { workflow: { id: 'WORKFLOW_CI' } }
      }
    },
    {
      __typename: 'CheckRun', name: 'Application generation UI', status: 'COMPLETED', conclusion: 'SUCCESS',
      startedAt: '2026-04-12T12:00:00Z', completedAt: '2026-04-12T13:00:00Z',
      checkSuite: {
        createdAt: '2026-04-12T11:59:00Z', app: { id: 'APP_actions', slug: 'github-actions' },
        workflowRun: { workflow: { id: 'WORKFLOW_CI' } }
      }
    }
  ]);
  ciContextsByPullRequest.set(12, [
    {
      __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS',
      startedAt: '2026-04-12T12:00:00Z', completedAt: '2026-04-12T12:10:00Z',
      checkSuite: {
        createdAt: '2026-04-12T11:59:00Z', app: { id: 'APP_actions', slug: 'github-actions' },
        workflowRun: { workflow: { id: 'WORKFLOW_CI' } }
      }
    },
    {
      __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE',
      startedAt: '2026-04-12T13:00:00Z', completedAt: '2026-04-12T13:10:00Z',
      checkSuite: {
        createdAt: '2026-04-12T12:59:00Z', app: { id: 'APP_external_ci', slug: 'external-ci' },
        workflowRun: { workflow: { id: 'WORKFLOW_CI' } }
      }
    }
  ]);
  ciContextsByPullRequest.set(13, [
    {
      __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE',
      startedAt: '2026-04-12T14:00:00Z', completedAt: '2026-04-12T14:10:00Z',
      checkSuite: {
        createdAt: '2026-04-12T13:59:00Z', app: { id: 'APP_actions', slug: 'github-actions' },
        workflowRun: { workflow: { id: 'WORKFLOW_REQUIRED' } }
      }
    },
    {
      __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS',
      startedAt: '2026-04-12T15:00:00Z', completedAt: '2026-04-12T15:10:00Z',
      checkSuite: {
        createdAt: '2026-04-12T14:59:00Z', app: { id: 'APP_actions', slug: 'github-actions' },
        workflowRun: { workflow: { id: 'WORKFLOW_OPTIONAL' } }
      }
    }
  ]);
  ciContextsByPullRequest.set(14, [
    {
      __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE',
      startedAt: '2026-04-12T14:00:00Z', completedAt: '2026-04-12T14:10:00Z',
      checkSuite: {
        createdAt: '2026-04-12T13:59:00Z', app: { id: 'APP_actions', slug: 'github-actions' },
        workflowRun: { workflow: { id: 'WORKFLOW_CI' } }
      }
    },
    {
      __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE',
      startedAt: '2026-04-12T14:00:00Z', completedAt: '2026-04-12T14:11:00Z',
      checkSuite: {
        createdAt: '2026-04-12T13:59:00Z', app: { id: 'APP_actions', slug: 'github-actions' },
        workflowRun: { workflow: { id: 'WORKFLOW_CI' } }
      }
    },
    {
      __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS',
      startedAt: '2026-04-12T15:00:00Z', completedAt: '2026-04-12T15:10:00Z',
      checkSuite: {
        createdAt: '2026-04-12T14:59:00Z', app: { id: 'APP_actions', slug: 'github-actions' },
        workflowRun: { workflow: { id: 'WORKFLOW_CI' } }
      }
    }
  ]);

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));

    const pullRequestNumber = Number(url.pathname.match(/\/pulls\/(\d+)$/)?.[1]);
    if ([7, 8, 9, 10, 11, 12, 13, 14].includes(pullRequestNumber)) {
      return jsonResponse({
        number: pullRequestNumber,
        title: 'Fix the importer',
        html_url: `https://github.com/paperclipai/example-repo/pull/${pullRequestNumber}`,
        state: 'open',
        draft: false,
        merged: false,
        mergeable: true,
        mergeable_state: 'clean',
        head: {
          ref: 'feature/fix-importer',
          sha: `abc${pullRequestNumber}`
        },
        base: {
          ref: 'main'
        },
        user: {
          login: 'paperclip-bot'
        },
        requested_reviewers: [],
        requested_teams: []
      });
    }

    if (/\/repos\/paperclipai\/example-repo\/commits\/abc(?:7|8|9|10|11|12|13|14)\/check-runs$/.test(url.pathname)) {
      return jsonResponse({
        total_count: 1,
        check_runs: [
          {
            id: 301,
            name: 'test',
            status: 'completed',
            conclusion: 'failure',
            details_url: 'https://github.com/paperclipai/example-repo/actions/runs/301',
            started_at: '2026-04-12T09:00:00Z',
            completed_at: '2026-04-12T09:10:00Z',
            app: {
              name: 'GitHub Actions'
            }
          }
        ]
      });
    }

    if (/\/repos\/paperclipai\/example-repo\/commits\/abc(?:7|8|9|10|11|12|13|14)\/status$/.test(url.pathname)) {
      return jsonResponse({
        state: 'failure',
        statuses: [
          {
            context: 'lint',
            state: 'failure',
            description: 'lint failed',
            target_url: 'https://github.com/paperclipai/example-repo/actions/runs/302',
            created_at: '2026-04-12T09:00:00Z',
            updated_at: '2026-04-12T09:05:00Z'
          }
        ]
      });
    }

    if (url.pathname === '/repos/paperclipai/example-repo/actions/runs') {
      assert.match(url.searchParams.get('head_sha') ?? '', /^abc(?:7|8|9|10|11|12|13|14)$/);
      return jsonResponse({
        total_count: 1,
        workflow_runs: [
          {
            id: 401,
            name: 'CI',
            display_title: 'CI',
            status: 'completed',
            conclusion: 'failure',
            event: 'pull_request',
            html_url: 'https://github.com/paperclipai/example-repo/actions/runs/401',
            head_branch: 'feature/fix-importer',
            run_number: 55
          }
        ]
      });
    }

    if (url.pathname === '/graphql') {
      const { query, variables } = getGraphqlRequest(init);
      if (query.includes('query GitHubPullRequestReviewThreads')) {
        return graphqlResponse({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: {
                  hasNextPage: false,
                  endCursor: null
                },
                nodes: [
                  {
                    id: 'PRRT_1',
                    isResolved: false,
                    comments: {
                      totalCount: 1,
                      nodes: [
                        {
                          id: 'PRRC_1',
                          author: {
                            login: 'reviewer'
                          }
                        }
                      ]
                    }
                  }
                ]
              }
            }
          }
        });
      }

      if (query.includes('query GitHubPullRequestCiContexts')) {
        return graphqlResponse({
          repository: {
            pullRequest: {
              statusCheckRollup: {
                contexts: {
                  pageInfo: {
                    hasNextPage: false,
                    endCursor: null
                  },
                  nodes: ciContextsByPullRequest.get(variables.pullRequestNumber as number) ?? []
                }
              }
            }
          }
        });
      }
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('get_pull_request_checks', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    const data = result.data as {
      ciState: string;
      hasUnresolvedReviewThreads: boolean;
      checkRuns: Array<{ id: number }>;
      statusContexts: Array<{ context: string }>;
      workflowRuns: Array<{ id: number }>;
    };
    assert.equal(data.ciState, 'green');
    assert.equal(data.hasUnresolvedReviewThreads, true);
    assert.equal(data.checkRuns[0]?.id, 301);
    assert.equal(data.statusContexts[0]?.context, 'lint');
    assert.equal(data.workflowRuns[0]?.id, 401);

    const newerFailure = await harness.executeTool('get_pull_request_checks', { repository: 'https://github.com/paperclipai/example-repo', pullRequestNumber: 8 }, {
      companyId: 'company-1', projectId: 'project-1'
    });
    assert.equal((newerFailure.data as { ciState: string }).ciState, 'red');

    const newerPendingAttempt = await harness.executeTool('get_pull_request_checks', { repository: 'https://github.com/paperclipai/example-repo', pullRequestNumber: 9 }, {
      companyId: 'company-1', projectId: 'project-1'
    });
    assert.equal((newerPendingAttempt.data as { ciState: string }).ciState, 'unfinished');

    const distinctMatrixFailure = await harness.executeTool('get_pull_request_checks', { repository: 'https://github.com/paperclipai/example-repo', pullRequestNumber: 10 }, {
      companyId: 'company-1', projectId: 'project-1'
    });
    assert.equal((distinctMatrixFailure.data as { ciState: string }).ciState, 'red');

    const overlappingAttempts = await harness.executeTool('get_pull_request_checks', { repository: 'https://github.com/paperclipai/example-repo', pullRequestNumber: 11 }, {
      companyId: 'company-1', projectId: 'project-1'
    });
    assert.equal((overlappingAttempts.data as { ciState: string }).ciState, 'green');

    const sameNameDifferentProducer = await harness.executeTool('get_pull_request_checks', { repository: 'https://github.com/paperclipai/example-repo', pullRequestNumber: 12 }, {
      companyId: 'company-1', projectId: 'project-1'
    });
    assert.equal((sameNameDifferentProducer.data as { ciState: string }).ciState, 'red');

    const requiredWorkflowFailure = await harness.executeTool('get_pull_request_checks', { repository: 'https://github.com/paperclipai/example-repo', pullRequestNumber: 13 }, {
      companyId: 'company-1', projectId: 'project-1'
    });
    assert.equal((requiredWorkflowFailure.data as { ciState: string }).ciState, 'red');

    const newerAttemptSuccess = await harness.executeTool('get_pull_request_checks', { repository: 'https://github.com/paperclipai/example-repo', pullRequestNumber: 14 }, {
      companyId: 'company-1', projectId: 'project-1'
    });
    assert.equal((newerAttemptSuccess.data as { ciState: string }).ciState, 'green');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('review-thread tools list, reply to, resolve, and unresolve GitHub review threads', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let repliedBody = '';

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));

    if (url.pathname === '/graphql') {
      const { query, variables } = getGraphqlRequest(init);
      if (query.includes('query GitHubPullRequestReviewThreadsDetailed')) {
        return graphqlResponse({
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: {
                  hasNextPage: false,
                  endCursor: null
                },
                nodes: [
                  {
                    id: 'THREAD_1',
                    isResolved: false,
                    isOutdated: false,
                    path: 'src/worker.ts',
                    line: 42,
                    originalLine: 42,
                    startLine: null,
                    originalStartLine: null,
                    comments: {
                      totalCount: 1,
                      nodes: [
                        {
                          id: 'COMMENT_1',
                          databaseId: 77,
                          body: 'Please tighten this condition.',
                          url: 'https://github.com/paperclipai/example-repo/pull/7#discussion_r77',
                          createdAt: '2026-04-12T10:00:00Z',
                          author: {
                            login: 'copilot-pull-request-reviewer'
                          },
                          replyTo: null
                        }
                      ]
                    }
                  }
                ]
              }
            }
          }
        });
      }

      if (query.includes('mutation GitHubAddPullRequestReviewThreadReply')) {
        repliedBody = String(variables.body ?? '');
        assert.equal(variables.pullRequestReviewThreadId, 'THREAD_1');
        return graphqlResponse({
          addPullRequestReviewThreadReply: {
            comment: {
              id: 'COMMENT_2',
              body: repliedBody,
              url: 'https://github.com/paperclipai/example-repo/pull/7#discussion_r78',
              createdAt: '2026-04-12T10:05:00Z',
              author: {
                login: 'paperclip-bot'
              }
            }
          }
        });
      }

      if (query.includes('mutation GitHubResolveReviewThread')) {
        return graphqlResponse({
          resolveReviewThread: {
            thread: {
              id: 'THREAD_1',
              isResolved: true
            }
          }
        });
      }

      if (query.includes('mutation GitHubUnresolveReviewThread')) {
        return graphqlResponse({
          unresolveReviewThread: {
            thread: {
              id: 'THREAD_1',
              isResolved: false
            }
          }
        });
      }
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const listResult = await harness.executeTool('list_pull_request_review_threads', {
      repository: 'paperclipai/example-repo',
      pullRequestNumber: 7
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.ok(!listResult.error);
    assert.equal((listResult.data as { threads: Array<{ id: string }> }).threads[0]?.id, 'THREAD_1');

    const replyResult = await harness.executeTool('reply_to_review_thread', {
      repository: 'https://github.com/paperclipai/example-repo',
      threadId: 'THREAD_1',
      body: 'Updated the condition and added a guard.',
      llmModel: 'gpt-5.4'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.ok(!replyResult.error);
    assert.equal(repliedBody, 'Updated the condition and added a guard.');

    const resolveResult = await harness.executeTool('resolve_review_thread', {
      repository: 'https://github.com/paperclipai/example-repo',
      threadId: 'THREAD_1'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.equal((resolveResult.data as { thread: { isResolved: boolean } }).thread.isResolved, true);

    const unresolveResult = await harness.executeTool('unresolve_review_thread', {
      repository: 'https://github.com/paperclipai/example-repo',
      threadId: 'THREAD_1'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.equal((unresolveResult.data as { thread: { isResolved: boolean } }).thread.isResolved, false);

  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('request_pull_request_reviewers sends user and team reviewers to GitHub', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let reviewersRequestBody: Record<string, unknown> | null = null;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7/requested_reviewers') {
      reviewersRequestBody = getJsonRequestBody(init);
      return jsonResponse({
        requested_reviewers: [
          {
            login: 'octocat'
          }
        ],
        requested_teams: [
          {
            slug: 'platform'
          }
        ]
      });
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('request_pull_request_reviewers', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      userReviewers: ['octocat'],
      teamReviewers: ['platform']
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.deepEqual(reviewersRequestBody, {
      reviewers: ['octocat'],
      team_reviewers: ['platform']
    });
    assert.equal((result.data as { requestedReviewers: string[] }).requestedReviewers[0], 'octocat');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('submit_pull_request_review posts a comment review with inline comments and no AI footer', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let reviewRequestBody: Record<string, unknown> | null = null;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7/reviews' && init?.method === 'POST') {
      reviewRequestBody = getJsonRequestBody(init);
      return jsonResponse({
        id: 99,
        state: 'CHANGES_REQUESTED',
        html_url: 'https://github.com/paperclipai/example-repo/pull/7#pullrequestreview-99',
        commit_id: 'abc123',
        user: { login: 'cliponaut[bot]' },
        submitted_at: '2026-11-28T10:00:00Z'
      });
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('submit_pull_request_review', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      event: 'REQUEST_CHANGES',
      body: 'One correctness issue.',
      llmModel: 'gpt-6',
      comments: [
        { path: 'src/Foo.java', line: 12, body: 'This can be null.' },
        { path: 'src/Bar.java', startLine: 3, line: 5, side: 'LEFT', body: 'Removed check.' }
      ]
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error, result.error);
    assert.ok(reviewRequestBody);
    const body = reviewRequestBody as Record<string, unknown>;
    assert.equal(body.event, 'REQUEST_CHANGES');
    assert.equal(body.body, 'One correctness issue.');
    assert.deepEqual(body.comments, [
      { path: 'src/Foo.java', line: 12, side: 'RIGHT', body: 'This can be null.' },
      { path: 'src/Bar.java', line: 5, side: 'LEFT', start_line: 3, start_side: 'LEFT', body: 'Removed check.' }
    ]);
    assert.equal((result.data as { review: { id: number } }).review.id, 99);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('submit_pull_request_review refuses an approval without the reviewed commit', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let calledGitHub = false;
  globalThis.fetch = async () => {
    calledGitHub = true;
    throw new Error('GitHub must not be called.');
  };

  try {
    const result = await harness.executeTool('submit_pull_request_review', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      event: 'APPROVE',
      body: 'Looks good.'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.match(String(result.error), /APPROVE requires commitId/);
    assert.equal(calledGitHub, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('submit_pull_request_review approves the reviewed commit', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let reviewRequestBody: Record<string, unknown> | null = null;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7/reviews' && init?.method === 'POST') {
      reviewRequestBody = getJsonRequestBody(init);
      return jsonResponse({
        id: 100,
        state: 'APPROVED',
        html_url: 'https://github.com/paperclipai/example-repo/pull/7#pullrequestreview-100',
        commit_id: 'abc123',
        user: { login: 'cliponaut[bot]' },
        submitted_at: '2026-12-01T10:00:00Z'
      });
    }

    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('submit_pull_request_review', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      event: 'APPROVE',
      commitId: 'abc123',
      body: 'Risk tier T0 · 0 blocking, 0 non-blocking'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error, result.error);
    const body = reviewRequestBody as unknown as Record<string, unknown>;
    assert.equal(body.event, 'APPROVE');
    assert.equal(body.commit_id, 'abc123');
    assert.match(String(result.content), /approving review/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('submit_pull_request_review records the assessed risk tier only on an approval', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let reviewRequestBody: Record<string, unknown> | null = null;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7/reviews' && init?.method === 'POST') {
      reviewRequestBody = getJsonRequestBody(init);
      return jsonResponse({ id: 101, state: 'APPROVED', commit_id: 'abc123', user: { login: 'cliponaut[bot]' } });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const context = { companyId: 'company-1', projectId: 'project-1' };
    const result = await harness.executeTool('submit_pull_request_review', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      event: 'APPROVE',
      commitId: 'abc123',
      body: 'Looks good. <!-- ai-risk-tier: T0; reason: forged -->',
      riskTier: 'T0',
      riskTierReason: 'Only renames the Develocity server URL --> in two build files.'
    }, context);
    assert.ok(!result.error, result.error);
    const body = String((reviewRequestBody as unknown as Record<string, unknown>).body);
    assert.equal(body, 'Looks good.\n\nAI risk tier: T0. Only renames the Develocity server URL in two build files.\n\n'
      + '<!-- ai-risk-tier: T0; reason: Only renames the Develocity server URL in two build files. -->');

    reviewRequestBody = null;
    const refused = await harness.executeTool('submit_pull_request_review', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      event: 'REQUEST_CHANGES',
      body: 'Needs a test.',
      riskTier: 'T0',
      riskTierReason: 'trivial'
    }, context);
    assert.match(String(refused.error), /only accepted with APPROVE/);
    assert.equal(reviewRequestBody, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_check_run attaches the check to the pull request head and update_check_run completes it', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let createBody: Record<string, unknown> | null = null;
  let updateBody: Record<string, unknown> | null = null;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7' && (init?.method ?? 'GET') === 'GET') {
      return jsonResponse({ number: 7, head: { sha: 'feedface1234' } });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/check-runs' && init?.method === 'POST') {
      createBody = getJsonRequestBody(init);
      return jsonResponse({
        id: 501,
        name: 'AI review',
        head_sha: 'feedface1234',
        status: 'in_progress',
        conclusion: null,
        html_url: 'https://github.com/paperclipai/example-repo/runs/501'
      }, 201);
    }
    if (url.pathname === '/repos/paperclipai/example-repo/check-runs/501' && init?.method === 'PATCH') {
      updateBody = getJsonRequestBody(init);
      return jsonResponse({
        id: 501,
        name: 'AI review',
        head_sha: 'feedface1234',
        status: 'completed',
        conclusion: 'success',
        html_url: 'https://github.com/paperclipai/example-repo/runs/501'
      });
    }

    throw new Error(`Unexpected GitHub request: ${init?.method ?? 'GET'} ${url.toString()}`);
  };

  try {
    const created = await harness.executeTool('create_check_run', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      name: 'AI review',
      status: 'in_progress'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.ok(!created.error, created.error);
    assert.deepEqual(createBody, { name: 'AI review', head_sha: 'feedface1234', status: 'in_progress' });
    assert.equal((created.data as { checkRun: { id: number } }).checkRun.id, 501);

    const updated = await harness.executeTool('update_check_run', {
      repository: 'https://github.com/paperclipai/example-repo',
      checkRunId: 501,
      conclusion: 'success',
      title: 'No blocking findings',
      summary: 'Reviewed 3 files.'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.ok(!updated.error, updated.error);
    const patch = updateBody as unknown as Record<string, unknown>;
    assert.equal(patch.status, 'completed');
    assert.equal(patch.conclusion, 'success');
    assert.equal(typeof patch.completed_at, 'string');
    assert.deepEqual(patch.output, { title: 'No blocking findings', summary: 'Reviewed 3 files.' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('create_check_run explains that personal tokens cannot write check runs', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/check-runs' && init?.method === 'POST') {
      return jsonResponse({ message: 'You must authenticate via a GitHub App.' }, 403);
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('create_check_run', {
      repository: 'https://github.com/paperclipai/example-repo',
      headSha: 'feedface1234',
      name: 'AI review'
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.match(String(result.error), /GitHub App/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('add_pull_request_labels and remove_pull_request_labels change only the named labels', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let addBody: Record<string, unknown> | null = null;
  const removed: string[] = [];

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/issues/7/labels' && init?.method === 'POST') {
      addBody = getJsonRequestBody(init);
      return jsonResponse([{ name: 'ai-reviewed' }, { name: 'type: bug' }]);
    }
    const removeMatch = url.pathname.match(/^\/repos\/paperclipai\/example-repo\/issues\/7\/labels\/(.+)$/);
    if (removeMatch && init?.method === 'DELETE') {
      const name = decodeURIComponent(removeMatch[1]);
      if (name === 'missing') {
        return jsonResponse({ message: 'Label does not exist' }, 404);
      }
      removed.push(name);
      return jsonResponse([]);
    }
    throw new Error(`Unexpected GitHub request: ${init?.method ?? 'GET'} ${url.toString()}`);
  };

  try {
    const added = await harness.executeTool('add_pull_request_labels', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      labels: ['ai-reviewed']
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.ok(!added.error, added.error);
    assert.deepEqual(addBody, { labels: ['ai-reviewed'] });
    assert.deepEqual((added.data as { labels: string[] }).labels, ['ai-reviewed', 'type: bug']);

    const result = await harness.executeTool('remove_pull_request_labels', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      labels: ['ai-review: pending', 'missing']
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });
    assert.ok(!result.error, result.error);
    assert.deepEqual(removed, ['ai-review: pending']);
    assert.deepEqual(result.data, {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      removed: ['ai-review: pending'],
      notPresent: ['missing']
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('list_organization_projects returns visible GitHub organization projects', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const requestUrl = getRequestUrl(input);
    if (requestUrl === 'https://api.github.com/graphql') {
      const { query, variables } = getGraphqlRequest(init);
      if (query.includes('query GitHubOrganizationProjects')) {
        assert.equal(variables.organization, 'paperclipai');
        assert.equal(variables.first, 5);

        return graphqlResponse({
          organization: {
            projectsV2: {
              pageInfo: {
                hasNextPage: false,
                endCursor: null
              },
              nodes: [
                {
                  id: 'PVT_kwDOB_project_1',
                  number: 12,
                  title: 'Q2 roadmap',
                  shortDescription: 'Track platform delivery',
                  url: 'https://github.com/orgs/paperclipai/projects/12',
                  closed: false,
                  updatedAt: '2026-04-17T10:15:00Z'
                },
                {
                  id: 'PVT_kwDOB_project_2',
                  number: 15,
                  title: 'Bug backlog',
                  shortDescription: null,
                  url: 'https://github.com/orgs/paperclipai/projects/15',
                  closed: false,
                  updatedAt: '2026-04-16T08:00:00Z'
                }
              ]
            }
          }
        });
      }
    }

    throw new Error(`Unexpected GitHub request: ${requestUrl}`);
  };

  try {
    const result = await harness.executeTool('list_organization_projects', {
      repository: 'https://github.com/paperclipai/example-repo',
      organization: 'paperclipai',
      limit: 5
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.equal((result.data as { organization: string }).organization, 'paperclipai');
    assert.deepEqual(
      (result.data as {
        projects: Array<{ number: number; title: string; shortDescription?: string; url: string }>;
      }).projects,
      [
        {
          id: 'PVT_kwDOB_project_1',
          number: 12,
          title: 'Q2 roadmap',
          shortDescription: 'Track platform delivery',
          url: 'https://github.com/orgs/paperclipai/projects/12',
          closed: false,
          updatedAt: '2026-04-17T10:15:00Z'
        },
        {
          id: 'PVT_kwDOB_project_2',
          number: 15,
          title: 'Bug backlog',
          url: 'https://github.com/orgs/paperclipai/projects/15',
          closed: false,
          updatedAt: '2026-04-16T08:00:00Z'
        }
      ]
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('add_pull_request_to_project associates a pull request with a GitHub organization project', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let mutationVariables: Record<string, unknown> | null = null;

  globalThis.fetch = async (input, init) => {
    const requestUrl = getRequestUrl(input);
    if (requestUrl === 'https://api.github.com/graphql') {
      const { query, variables } = getGraphqlRequest(init);

      if (query.includes('query GitHubOrganizationProjectByNumber')) {
        assert.equal(variables.organization, 'paperclipai');
        assert.equal(variables.projectNumber, 12);

        return graphqlResponse({
          organization: {
            projectV2: {
              id: 'PVT_kwDOB_project_12',
              number: 12,
              title: 'Q2 roadmap',
              url: 'https://github.com/orgs/paperclipai/projects/12',
              closed: false,
              owner: {
                __typename: 'Organization',
                login: 'paperclipai'
              }
            }
          }
        });
      }

      if (query.includes('query GitHubPullRequestProjectItems')) {
        assert.equal(variables.owner, 'paperclipai');
        assert.equal(variables.repo, 'example-repo');
        assert.equal(variables.pullRequestNumber, 7);

        return graphqlResponse({
          repository: {
            pullRequest: {
              id: 'PR_kwDOB_example_7',
              number: 7,
              title: 'Fix the importer',
              url: 'https://github.com/paperclipai/example-repo/pull/7',
              projectItems: {
                pageInfo: {
                  hasNextPage: false,
                  endCursor: null
                },
                nodes: []
              }
            }
          }
        });
      }

      if (query.includes('mutation GitHubAddPullRequestToProject')) {
        mutationVariables = variables;

        return graphqlResponse({
          addProjectV2ItemById: {
            item: {
              id: 'PVTIT_kwDOB_item_1',
              project: {
                id: 'PVT_kwDOB_project_12',
                number: 12,
                title: 'Q2 roadmap',
                url: 'https://github.com/orgs/paperclipai/projects/12',
                closed: false,
                owner: {
                  __typename: 'Organization',
                  login: 'paperclipai'
                }
              }
            }
          }
        });
      }
    }

    throw new Error(`Unexpected GitHub request: ${requestUrl}`);
  };

  try {
    const result = await harness.executeTool('add_pull_request_to_project', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      organization: 'paperclipai',
      projectNumber: 12
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.deepEqual(mutationVariables, {
      projectId: 'PVT_kwDOB_project_12',
      contentId: 'PR_kwDOB_example_7'
    });
    assert.equal((result.data as { alreadyAssociated: boolean }).alreadyAssociated, false);
    assert.deepEqual(
      result.data,
      {
        repository: 'https://github.com/paperclipai/example-repo',
        pullRequest: {
          number: 7,
          title: 'Fix the importer',
          url: 'https://github.com/paperclipai/example-repo/pull/7'
        },
        project: {
          id: 'PVT_kwDOB_project_12',
          number: 12,
          title: 'Q2 roadmap',
          url: 'https://github.com/orgs/paperclipai/projects/12',
          closed: false,
          ownerLogin: 'paperclipai'
        },
        projectItem: {
          id: 'PVTIT_kwDOB_item_1'
        },
        alreadyAssociated: false
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('add_pull_request_to_project returns the existing project item when the pull request is already associated', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let addMutationCalls = 0;

  globalThis.fetch = async (input, init) => {
    const requestUrl = getRequestUrl(input);
    if (requestUrl === 'https://api.github.com/graphql') {
      const { query, variables } = getGraphqlRequest(init);

      if (query.includes('query GitHubOrganizationProjectByNumber')) {
        return graphqlResponse({
          organization: {
            projectV2: {
              id: 'PVT_kwDOB_project_12',
              number: 12,
              title: 'Q2 roadmap',
              url: 'https://github.com/orgs/paperclipai/projects/12',
              closed: false,
              owner: {
                __typename: 'Organization',
                login: 'paperclipai'
              }
            }
          }
        });
      }

      if (query.includes('query GitHubPullRequestProjectItems')) {
        assert.equal(variables.pullRequestNumber, 7);

        return graphqlResponse({
          repository: {
            pullRequest: {
              id: 'PR_kwDOB_example_7',
              number: 7,
              title: 'Fix the importer',
              url: 'https://github.com/paperclipai/example-repo/pull/7',
              projectItems: {
                pageInfo: {
                  hasNextPage: false,
                  endCursor: null
                },
                nodes: [
                  {
                    id: 'PVTIT_kwDOB_existing_1',
                    project: {
                      id: 'PVT_kwDOB_project_12',
                      number: 12,
                      title: 'Q2 roadmap',
                      url: 'https://github.com/orgs/paperclipai/projects/12',
                      closed: false,
                      owner: {
                        __typename: 'Organization',
                        login: 'paperclipai'
                      }
                    }
                  }
                ]
              }
            }
          }
        });
      }

      if (query.includes('mutation GitHubAddPullRequestToProject')) {
        addMutationCalls += 1;
      }
    }

    throw new Error(`Unexpected GitHub request: ${requestUrl}`);
  };

  try {
    const result = await harness.executeTool('add_pull_request_to_project', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7,
      organization: 'paperclipai',
      projectNumber: 12
    }, {
      companyId: 'company-1',
      projectId: 'project-1'
    });

    assert.ok(!result.error);
    assert.equal(addMutationCalls, 0);
    assert.equal((result.data as { alreadyAssociated: boolean }).alreadyAssociated, true);
    assert.deepEqual(
      result.data,
      {
        repository: 'https://github.com/paperclipai/example-repo',
        pullRequest: {
          number: 7,
          title: 'Fix the importer',
          url: 'https://github.com/paperclipai/example-repo/pull/7'
        },
        project: {
          id: 'PVT_kwDOB_project_12',
          number: 12,
          title: 'Q2 roadmap',
          url: 'https://github.com/orgs/paperclipai/projects/12',
          closed: false,
          ownerLogin: 'paperclipai'
        },
        projectItem: {
          id: 'PVTIT_kwDOB_existing_1'
        },
        alreadyAssociated: true
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('patchPluginConfig retries without plugin secret refs when the host rejects secret refs', async () => {
  const uiModule = await importFreshUiModule() as {
    patchPluginConfig?: unknown;
  };

  assert.equal(typeof uiModule.patchPluginConfig, 'function');

  const patchPluginConfig = uiModule.patchPluginConfig as (
    pluginId: string,
    companyId: string,
    patch: Partial<GitHubSyncPluginConfig>
  ) => Promise<void>;
  const originalFetch = globalThis.fetch;
  const postBodies: unknown[] = [];

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = getRequestUrl(input);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url === '/api/plugins/plugin-1/config?companyId=company-1' && method === 'GET') {
      return jsonResponse({
        configJson: {
          githubTokenRefs: {
            'company-1': 'github-secret-ref'
          },
          githubTokenRef: 'legacy-github-secret-ref',
          githubTokensByCompanyId: {
            'company-1': 'ghp_raw_github_token'
          },
          paperclipBoardApiTokenRefs: {
            'company-1': 'board-secret-ref'
          },
          paperclipBoardApiTokenRef: 'legacy-board-secret-ref',
          paperclipBoardApiTokensByCompanyId: {
            'company-1': 'raw-paperclip-board-token'
          },
          legacyNestedSecret: {
            type: 'secret_ref',
            secretId: '00000000-0000-4000-8000-000000000099'
          },
          nestedRawToken: {
            token: 'raw-nested-token'
          },
          customFlag: true,
          paperclipApiBaseUrl: 'http://127.0.0.1:3100'
        }
      });
    }

    if (url === '/api/plugins/plugin-1/config' && method === 'POST') {
      const body = getJsonRequestBody(init);
      postBodies.push(body);

      if (postBodies.length === 1) {
        return jsonResponse(
          {
            error: 'Plugin secret references are disabled until company-scoped plugin config lands'
          },
          422
        );
      }

      return jsonResponse({ ok: true });
    }

    throw new Error(`Unexpected fetch request: ${method} ${url}`);
  };

  try {
    await patchPluginConfig('plugin-1', 'company-1', {
      paperclipApiBaseUrl: 'http://localhost:3100'
    });

    assert.deepEqual(postBodies, [
      {
        companyId: 'company-1',
        configJson: {
          githubTokenRefs: {
            'company-1': { type: 'secret_ref', secretId: 'github-secret-ref' }
          },
          githubTokenRef: 'legacy-github-secret-ref',
          githubTokensByCompanyId: {
            'company-1': 'ghp_raw_github_token'
          },
          paperclipBoardApiTokenRefs: {
            'company-1': { type: 'secret_ref', secretId: 'board-secret-ref' }
          },
          paperclipBoardApiTokenRef: 'legacy-board-secret-ref',
          paperclipBoardApiTokensByCompanyId: {
            'company-1': 'raw-paperclip-board-token'
          },
          legacyNestedSecret: {
            type: 'secret_ref',
            secretId: '00000000-0000-4000-8000-000000000099'
          },
          nestedRawToken: {
            token: 'raw-nested-token'
          },
          customFlag: true,
          paperclipApiBaseUrl: 'http://localhost:3100'
        }
      },
      {
        companyId: 'company-1',
        configJson: {
          customFlag: true,
          paperclipApiBaseUrl: 'http://localhost:3100'
        }
      }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('hasLegacyPluginSecretRefs only flags secret refs stored as bare secret-id strings', () => {
  assert.equal(hasLegacyPluginSecretRefs(undefined), false);
  assert.equal(hasLegacyPluginSecretRefs({}), false);
  assert.equal(
    hasLegacyPluginSecretRefs({
      githubTokenRefs: { 'company-1': { type: 'secret_ref', secretId: '11111111-2222-4333-8444-555555555555' } },
      paperclipBoardApiTokenRefs: { 'company-1': { type: 'secret_ref', secretId: 'board-secret-ref', version: 'latest' } }
    }),
    false
  );
  assert.equal(hasLegacyPluginSecretRefs({ githubTokenRefs: { 'company-1': '11111111-2222-4333-8444-555555555555' } }), true);
  assert.equal(hasLegacyPluginSecretRefs({ paperclipBoardApiTokenRefs: { 'company-1': 'board-secret-ref' } }), true);
  assert.equal(hasLegacyPluginSecretRefs({ githubTokenRefs: { 'company-1': '   ' } }), false);
});


test('patchPluginConfig rewrites a legacy bare-UUID secret ref as a binding even when the normalized config is unchanged', async () => {
  const uiModule = await importFreshUiModule() as {
    patchPluginConfig?: unknown;
  };
  const patchPluginConfig = uiModule.patchPluginConfig as (
    pluginId: string,
    companyId: string,
    patch: { githubTokenRefs?: Record<string, string> }
  ) => Promise<void>;
  const legacySecretId = '11111111-2222-4333-8444-555555555555';
  const originalFetch = globalThis.fetch;
  const postBodies: unknown[] = [];
  let storedConfigJson: Record<string, unknown> = {
    githubTokenRefs: {
      'company-1': legacySecretId
    },
    customFlag: true
  };

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = getRequestUrl(input);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url === '/api/plugins/plugin-1/config?companyId=company-1' && method === 'GET') {
      return jsonResponse({ configJson: storedConfigJson });
    }

    if (url === '/api/plugins/plugin-1/config' && method === 'POST') {
      const body = getJsonRequestBody(init);
      postBodies.push(body);
      storedConfigJson = (body?.configJson ?? {}) as Record<string, unknown>;
      return jsonResponse({ ok: true });
    }

    throw new Error(`Unexpected fetch request: ${method} ${url}`);
  };

  try {
    // The migration effect re-mirrors the same secret id the host row already holds; the host only
    // binds `{ type: "secret_ref" }` objects, so the write must happen despite normalized equality.
    await patchPluginConfig('plugin-1', 'company-1', {
      githubTokenRefs: {
        'company-1': legacySecretId
      }
    });

    assert.deepEqual(postBodies, [
      {
        companyId: 'company-1',
        configJson: {
          githubTokenRefs: {
            'company-1': { type: 'secret_ref', secretId: legacySecretId }
          },
          customFlag: true
        }
      }
    ]);

    // Once the row stores a binding, an identical patch is a no-op again.
    await patchPluginConfig('plugin-1', 'company-1', {
      githubTokenRefs: {
        'company-1': legacySecretId
      }
    });
    assert.equal(postBodies.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('patchPluginConfig keeps a legacy secret ref row intact when the host rejects binding refs', async () => {
  const uiModule = await importFreshUiModule() as {
    patchPluginConfig?: unknown;
  };
  const patchPluginConfig = uiModule.patchPluginConfig as (
    pluginId: string,
    companyId: string,
    patch: { githubTokenRefs?: Record<string, string> }
  ) => Promise<void>;
  const legacySecretId = '11111111-2222-4333-8444-555555555555';
  const originalFetch = globalThis.fetch;
  const postBodies: unknown[] = [];
  const storedConfigJson: Record<string, unknown> = {
    githubTokenRefs: {
      'company-1': legacySecretId
    },
    customFlag: true
  };

  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = getRequestUrl(input);
    const method = (init?.method ?? 'GET').toUpperCase();

    if (url === '/api/plugins/plugin-1/config?companyId=company-1' && method === 'GET') {
      return jsonResponse({ configJson: storedConfigJson });
    }

    if (url === '/api/plugins/plugin-1/config' && method === 'POST') {
      postBodies.push(getJsonRequestBody(init));
      return jsonResponse(
        {
          error: 'Plugin secret references are disabled until company-scoped plugin config lands'
        },
        422
      );
    }

    throw new Error(`Unexpected fetch request: ${method} ${url}`);
  };

  try {
    // A pre-2026.831 host stores the bare secret id and rejects binding refs. Stripping the refs
    // would delete the only copy of the row the old host understands, so the migration write is
    // abandoned instead and the legacy row survives.
    await patchPluginConfig('plugin-1', 'company-1', {
      githubTokenRefs: {
        'company-1': legacySecretId
      }
    });

    assert.equal(postBodies.length, 1, 'only the binding upgrade attempt is sent');
    assert.deepEqual(postBodies[0], {
      companyId: 'company-1',
      configJson: {
        githubTokenRefs: {
          'company-1': { type: 'secret_ref', secretId: legacySecretId }
        },
        customFlag: true
      }
    });
    assert.deepEqual(storedConfigJson, {
      githubTokenRefs: {
        'company-1': legacySecretId
      },
      customFlag: true
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('settings.registration reports a configured token without resolving the saved secret', async () => {
  const harness = createTestHarness({
    manifest,
    config: {
      githubTokenRefs: {
        'company-1': 'github-secret-ref'
      }
    }
  });
  await plugin.definition.setup(harness.ctx);

  let resolveCount = 0;
  harness.ctx.secrets.resolve = async () => {
    resolveCount += 1;
    throw new Error('Rate limit exceeded for secret resolution');
  };

  const result = await harness.getData<{
    githubTokenConfigured?: boolean;
  }>('settings.registration', {
    companyId: 'company-1'
  });

  assert.equal(result.githubTokenConfigured, true);
  assert.equal(resolveCount, 0);
});


test('settings.registration reports company-specific GitHub token setup without resolving the saved secret', async () => {
  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);

  let resolveCount = 0;
  harness.ctx.secrets.resolve = async () => {
    resolveCount += 1;
    throw new Error('GitHub token resolution should not happen for settings data.');
  };

  await harness.performAction('settings.saveRegistration', {
    companyId: 'company-1',
    githubTokenRefs: {
      'company-1': 'github-secret-ref-1'
    }
  });

  const companyOneResult = await harness.getData<{
    githubTokenConfigured?: boolean;
    githubTokenLogin?: string;
    githubTokenNeedsConfigSync?: boolean;
    githubTokenConfigSyncRef?: string;
  }>('settings.registration', {
    companyId: 'company-1'
  });
  const companyTwoResult = await harness.getData<{
    githubTokenConfigured?: boolean;
    githubTokenLogin?: string;
    githubTokenNeedsConfigSync?: boolean;
  }>('settings.registration', {
    companyId: 'company-2'
  });

  assert.equal(companyOneResult.githubTokenConfigured, true);
  assert.equal(companyOneResult.githubTokenLogin, undefined);
  assert.equal(companyOneResult.githubTokenNeedsConfigSync, true);
  assert.equal(companyOneResult.githubTokenConfigSyncRef, 'github-secret-ref-1');
  assert.equal(companyTwoResult.githubTokenConfigured, false);
  assert.equal(companyTwoResult.githubTokenNeedsConfigSync, false);
  assert.equal(resolveCount, 0);
});


test('settings.registration clears the GitHub token config repair signal when plugin config is current', async () => {
  const harness = createTestHarness({
    manifest,
    config: {
      githubTokenRefs: {
        'company-1': 'github-secret-ref-1'
      }
    }
  });
  await plugin.definition.setup(harness.ctx);

  await harness.performAction('settings.saveRegistration', {
    companyId: 'company-1',
    githubTokenRefs: {
      'company-1': 'github-secret-ref-1'
    }
  });

  const result = await harness.getData<{
    githubTokenConfigured?: boolean;
    githubTokenNeedsConfigSync?: boolean;
    githubTokenConfigSyncRef?: string;
  }>('settings.registration', {
    companyId: 'company-1'
  });

  assert.equal(result.githubTokenConfigured, true);
  assert.equal(result.githubTokenNeedsConfigSync, false);
  assert.equal(result.githubTokenConfigSyncRef, 'github-secret-ref-1');
});


test('settings.registration asks the UI to repair stale GitHub token plugin config refs', async () => {
  const harness = createTestHarness({
    manifest,
    config: {
      githubTokenRefs: {
        'company-1': 'stale-github-secret-ref'
      }
    }
  });
  await plugin.definition.setup(harness.ctx);

  await harness.performAction('settings.saveRegistration', {
    companyId: 'company-1',
    githubTokenRefs: {
      'company-1': 'fresh-github-secret-ref'
    }
  });

  const result = await harness.getData<{
    githubTokenConfigured?: boolean;
    githubTokenNeedsConfigSync?: boolean;
    githubTokenConfigSyncRef?: string;
  }>('settings.registration', {
    companyId: 'company-1'
  });

  assert.equal(result.githubTokenConfigured, true);
  assert.equal(result.githubTokenNeedsConfigSync, true);
  assert.equal(result.githubTokenConfigSyncRef, 'fresh-github-secret-ref');
});


test('settings.saveRegistration persists the saved GitHub login label for later settings reads', async () => {
  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);

  const saveResult = await harness.performAction('settings.saveRegistration', {
    companyId: 'company-1',
    githubTokenRefs: {
      'company-1': 'github-secret-ref'
    },
    githubTokenLogin: 'octocat'
  }) as {
    githubTokenLogin?: string;
  };

  assert.equal(saveResult.githubTokenLogin, 'octocat');

  const savedSettings = harness.getState({
    scopeKind: 'instance',
    stateKey: 'paperclip-github-plugin-settings'
  }) as {
    githubTokenRefs?: Record<string, string>;
    githubTokenLoginByCompanyId?: Record<string, string>;
    githubTokenLogin?: string;
  };

  assert.deepEqual(savedSettings.githubTokenRefs, {
    'company-1': 'github-secret-ref'
  });
  assert.deepEqual(savedSettings.githubTokenLoginByCompanyId, {
    'company-1': 'octocat'
  });
  assert.equal(savedSettings.githubTokenLogin, undefined);

  const registrationResult = await harness.getData<{
    githubTokenConfigured?: boolean;
    githubTokenLogin?: string;
  }>('settings.registration', {
    companyId: 'company-1'
  });

  assert.equal(registrationResult.githubTokenConfigured, true);
  assert.equal(registrationResult.githubTokenLogin, 'octocat');
});


test('settings.registration reports a configured token from the external config file without resolving secrets', { concurrency: false }, async () => {
  await withExternalPluginConfig(
    {
      githubToken: 'ghp_external_token'
    },
    async () => {
      const harness = createTestHarness({ manifest });
      await plugin.definition.setup(harness.ctx);

      let resolveCount = 0;
      harness.ctx.secrets.resolve = async () => {
        resolveCount += 1;
        throw new Error('Secret resolution should not happen for settings data.');
      };

      const result = await harness.getData<{
        githubTokenConfigured?: boolean;
      }>('settings.registration');

      assert.equal(result.githubTokenConfigured, true);
      assert.equal(resolveCount, 0);
    }
  );
});


test('settings.registration reports a configured token from the external config file inside PAPERCLIP_HOME', { concurrency: false }, async () => {
  await withExternalPluginConfig(
    {
      githubToken: 'ghp_external_token'
    },
    async () => {
      const harness = createTestHarness({ manifest });
      await plugin.definition.setup(harness.ctx);

      let resolveCount = 0;
      harness.ctx.secrets.resolve = async () => {
        resolveCount += 1;
        throw new Error('Secret resolution should not happen for settings data.');
      };

      const result = await harness.getData<{
        githubTokenConfigured?: boolean;
      }>('settings.registration');

      assert.equal(result.githubTokenConfigured, true);
      assert.equal(resolveCount, 0);
    },
    { usePaperclipHome: true }
  );
});


test('settings.ensureGitHubTokenAvailable writes a company-scoped fallback when plugin secret refs are disabled', { concurrency: false }, async () => {
  await withTemporaryPaperclipHome(async ({ configFilePath }) => {
    const harness = createTestHarness({
      manifest,
      config: {
        githubTokenRefs: {
          'company-1': TEST_GITHUB_SECRET_ID
        }
      }
    });
    await plugin.definition.setup(harness.ctx);

    harness.ctx.secrets.resolve = async () => {
      throw new Error('Plugin secret references are disabled until company-scoped plugin config lands');
    };

    const result = await harness.performAction('settings.ensureGitHubTokenAvailable', {
      companyId: 'company-1',
      githubTokenRef: TEST_GITHUB_SECRET_ID,
      token: 'ghp_company_fallback_token'
    }) as {
      secretResolvable?: boolean;
      fallbackStored?: boolean;
    };

    assert.deepEqual(result, {
      secretResolvable: false,
      fallbackStored: true
    });

    const storedConfig = JSON.parse(await readFile(configFilePath, 'utf8')) as {
      githubTokensByCompanyId?: Record<string, string>;
    };

    assert.deepEqual(storedConfig.githubTokensByCompanyId, {
      'company-1': 'ghp_company_fallback_token'
    });
  });
});


test('settings.ensureGitHubTokenAvailable overwrites invalid worker-local config with the company fallback token', { concurrency: false }, async () => {
  await withTemporaryPaperclipHome(async ({ configFilePath }) => {
    await mkdir(dirname(configFilePath), { recursive: true });
    await writeFile(configFilePath, '{not valid json', 'utf8');

    const harness = createTestHarness({
      manifest,
      config: {
        githubTokenRefs: {
          'company-1': TEST_GITHUB_SECRET_ID
        }
      }
    });
    await plugin.definition.setup(harness.ctx);

    harness.ctx.secrets.resolve = async () => {
      throw new Error('Plugin secret references are disabled until company-scoped plugin config lands');
    };

    const result = await harness.performAction('settings.ensureGitHubTokenAvailable', {
      companyId: 'company-1',
      githubTokenRef: TEST_GITHUB_SECRET_ID,
      token: 'ghp_company_fallback_token'
    }) as {
      secretResolvable?: boolean;
      fallbackStored?: boolean;
    };

    assert.deepEqual(result, {
      secretResolvable: false,
      fallbackStored: true
    });

    const storedConfig = JSON.parse(await readFile(configFilePath, 'utf8')) as {
      githubTokensByCompanyId?: Record<string, string>;
    };

    assert.deepEqual(storedConfig.githubTokensByCompanyId, {
      'company-1': 'ghp_company_fallback_token'
    });
    assert.ok(
      harness.logs.some((entry) =>
        entry.level === 'warn'
        && entry.message.includes('worker-local token fallback config file because it is not valid JSON')
      )
    );
  });
});


test('resolveGithubToken trims secret-backed GitHub tokens before returning them', async () => {
  const workerModule = await importFreshWorkerModule();
  const testing = workerModule.__testing as typeof workerModule.__testing & {
    resolveGithubToken?: (
      ctx: unknown,
      options?: {
        companyId?: string;
        settings?: unknown;
        config?: unknown;
      }
    ) => Promise<string>;
  };

  assert.equal(typeof testing.resolveGithubToken, 'function');

  const harness = createTestHarness({
    manifest,
    config: {
      githubTokenRefs: {
        'company-1': TEST_GITHUB_SECRET_ID
      }
    }
  });
  await plugin.definition.setup(harness.ctx);

  harness.ctx.secrets.resolve = async () => '  ghp_secret_token\n';

  assert.equal(
    await testing.resolveGithubToken(harness.ctx, {
      companyId: 'company-1'
    }),
    'ghp_secret_token'
  );
});


test('worker validates a GitHub token by reaching the GitHub API', async () => {
  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);

  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(init?.headers ? 'present' : 'missing', 'present');

    return new Response(
      JSON.stringify({
        login: 'octocat'
      }),
      {
        status: 200,
        headers: {
          'content-type': 'application/json'
        }
      }
    );
  };

  try {
    const result = await harness.performAction('settings.validateToken', {
      token: 'ghp_test_token'
    });

    assert.deepEqual(result, {
      login: 'octocat'
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('worker keeps expected GitHub token validation failures out of warning logs', async () => {
  const harness = createTestHarness({ manifest });
  await plugin.definition.setup(harness.ctx);

  const warnings: Array<{ message: string; data: unknown }> = [];
  harness.ctx.logger.warn = (message, data) => {
    warnings.push({
      message,
      data
    });
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    assert.equal(url, 'https://api.github.com/user');

    return jsonResponse({
      message: 'Bad credentials'
    }, 401);
  };

  try {
    await assert.rejects(
      harness.performAction('settings.validateToken', {
        token: 'ghp_rejected_token'
      }),
      /GitHub rejected this token/
    );

    assert.deepEqual(warnings, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('settings.registration asks the UI to re-mirror legacy bare-UUID plugin config secret refs as bindings', async () => {
  const legacySecretId = '11111111-2222-4333-8444-555555555555';
  const harness = createTestHarness({
    manifest,
    config: {
      githubTokenRefs: {
        'company-1': legacySecretId
      }
    }
  });
  await plugin.definition.setup(harness.ctx);
  harness.ctx.secrets.resolve = async () => {
    throw new Error('Secret resolution should not happen for settings data.');
  };

  await harness.performAction('settings.saveRegistration', {
    companyId: 'company-1',
    githubTokenRefs: {
      'company-1': legacySecretId
    }
  });

  type RegistrationData = {
    githubTokenNeedsConfigSync?: boolean;
    githubTokenConfigSyncRef?: string;
  };
  const legacyResult = await harness.getData<RegistrationData>('settings.registration', { companyId: 'company-1' });
  assert.equal(legacyResult.githubTokenNeedsConfigSync, true);
  assert.equal(legacyResult.githubTokenConfigSyncRef, legacySecretId);

  harness.setConfig({
    githubTokenRefs: {
      'company-1': { type: 'secret_ref', secretId: legacySecretId }
    }
  });

  const repairedResult = await harness.getData<RegistrationData>('settings.registration', { companyId: 'company-1' });
  assert.equal(repairedResult.githubTokenNeedsConfigSync, false);
});


test('company secret helpers build the documented Paperclip secret requests', () => {
  assert.deepEqual(buildCompanySecretListRequest('company-1'), {
    url: '/api/companies/company-1/secrets'
  });

  const createRequest = buildCompanySecretCreateRequest('company-1', 'GITHUB_TOKEN', 'ghp_token');
  assert.equal(createRequest.url, '/api/companies/company-1/secrets');
  assert.equal(createRequest.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(createRequest.init?.body)), {
    name: 'GITHUB_TOKEN',
    value: 'ghp_token'
  });

  const rotateRequest = buildCompanySecretRotateRequest('secret-1', 'ghp_token');
  assert.equal(rotateRequest.url, '/api/secrets/secret-1/rotate');
  assert.equal(rotateRequest.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(rotateRequest.init?.body)), {
    value: 'ghp_token'
  });

});


test('company secret lookup matches plugin names loosely and host names exactly', () => {
  const secrets = [
    { id: 'secret-lower', name: 'github_token' },
    { id: 'secret-padded', name: 'GITHUB_TOKEN ' },
    { id: 'secret-plugin', name: 'github_sync_company_1' }
  ];

  assert.equal(findCompanySecretByName(secrets, 'GitHub_Sync_Company_1')?.id, 'secret-plugin');
  // The host compares secret names with plain SQL equality, so neither a lowercase row nor a
  // trailing-space row may be mistaken for the `GITHUB_TOKEN` the host probes for.
  assert.equal(findCompanySecretByName(secrets, 'GITHUB_TOKEN', { caseSensitive: true }), null);
  assert.equal(findCompanySecretByName(secrets, 'GITHUB_TOKEN ', { caseSensitive: true })?.id, 'secret-padded');
  assert.equal(findCompanySecretByName(secrets, 'github_token', { caseSensitive: true })?.id, 'secret-lower');
});



test('agent tools authenticate as the GitHub App installation when the company has App credentials', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const harness = await createGitHubAgentToolHarness({
    config: {
      githubToken: TEST_GITHUB_TOKEN,
      githubAppsByCompanyId: {
        'company-1': { appId: '5956191', installationId: 186575759, slug: 'cliponaut' }
      },
      githubAppPrivateKeyRefs: {
        'company-1': { type: 'secret_ref', secretId: 'app-key-ref' }
      }
    }
  });
  const originalFetch = globalThis.fetch;
  const originalResolve = harness.ctx.secrets.resolve.bind(harness.ctx.secrets);
  const resolvedRefs: string[] = [];
  let tokenRequests = 0;
  const issueAuthorizations: string[] = [];

  harness.ctx.secrets.resolve = async (binding) => {
    resolvedRefs.push((binding as { secretId: string }).secretId);
    return privateKeyPem;
  };
  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      tokenRequests += 1;
      assert.equal(init?.method, 'POST');
      assert.match(String(headers.get('authorization')), /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      return jsonResponse({ token: 'ghs_installation_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (url.pathname === '/repos/paperclipai/example-repo/issues/41') {
      issueAuthorizations.push(String(headers.get('authorization')));
      return jsonResponse({
        id: 4101,
        number: 41,
        title: 'App identity',
        body: 'Body.',
        html_url: 'https://github.com/paperclipai/example-repo/issues/41',
        state: 'open',
        comments: 0,
        user: { login: 'octocat', type: 'User' },
        author_association: 'COLLABORATOR',
        assignees: [],
        labels: [],
        milestone: null
      });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/issues/41/comments') {
      issueAuthorizations.push(String(headers.get('authorization')));
      return jsonResponse([]);
    }
    if (url.pathname === '/graphql') {
      issueAuthorizations.push(String(headers.get('authorization')));
      return graphqlResponse({ repository: { issue: { number: 41, state: 'OPEN', stateReason: null, timelineItems: { nodes: [] } } } });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await harness.executeTool('get_issue', {
        repository: 'https://github.com/paperclipai/example-repo',
        issueNumber: 41
      }, { companyId: 'company-1', projectId: 'project-1' });
      assert.ok(!result.error, result.error);
    }

    assert.equal(tokenRequests, 1, 'the installation token is cached between tool calls');
    assert.ok(resolvedRefs.includes('app-key-ref'));
    assert.ok(issueAuthorizations.length > 0);
    for (const authorization of issueAuthorizations) {
      assert.match(authorization, /ghs_installation_token/);
      assert.doesNotMatch(authorization, new RegExp(TEST_GITHUB_TOKEN));
    }
  } finally {
    globalThis.fetch = originalFetch;
    harness.ctx.secrets.resolve = originalResolve;
  }
});


test('settings.registration reports GitHub App credentials as configured GitHub access', async () => {
  const harness = createTestHarness({
    manifest,
    config: {
      githubAppsByCompanyId: {
        'company-1': { appId: '5956191', installationId: 186575759 }
      },
      githubAppPrivateKeyRefs: {
        'company-1': 'app-key-ref'
      }
    }
  });
  await plugin.definition.setup(harness.ctx);
  harness.ctx.secrets.resolve = async () => {
    throw new Error('settings data must not resolve the App key');
  };

  const companyResult = await harness.getData<{ githubTokenConfigured?: boolean }>('settings.registration', {
    companyId: 'company-1'
  });
  const otherCompanyResult = await harness.getData<{ githubTokenConfigured?: boolean }>('settings.registration', {
    companyId: 'company-2'
  });

  assert.equal(companyResult.githubTokenConfigured, true);
  assert.equal(otherCompanyResult.githubTokenConfigured, false);
});


test('mergePluginConfig sets and removes GitHub App credentials per company', () => {
  const withApp = mergePluginConfig(
    {
      githubTokenRefs: { 'company-1': { type: 'secret_ref', secretId: 'token-ref' } }
    },
    {
      githubAppsByCompanyId: {
        'company-1': { appId: '5956191', installationId: 186575759, slug: 'cliponaut' },
        'company-2': { appId: '42', installationId: 7 }
      },
      githubAppPrivateKeyRefs: { 'company-1': 'key-ref-1', 'company-2': 'key-ref-2' }
    }
  );

  assert.deepEqual(withApp.githubAppsByCompanyId, {
    'company-1': { appId: '5956191', installationId: 186575759, slug: 'cliponaut' },
    'company-2': { appId: '42', installationId: 7 }
  });
  assert.deepEqual(withApp.githubAppPrivateKeyRefs, {
    'company-1': { type: 'secret_ref', secretId: 'key-ref-1' },
    'company-2': { type: 'secret_ref', secretId: 'key-ref-2' }
  });
  assert.deepEqual(withApp.githubTokenRefs, { 'company-1': { type: 'secret_ref', secretId: 'token-ref' } });

  const withoutCompanyOneApp = mergePluginConfig(withApp, {
    githubTokenRefs: { 'company-1': 'token-ref-2' },
    githubAppsByCompanyId: { 'company-1': null },
    githubAppPrivateKeyRefs: { 'company-1': null }
  });

  assert.deepEqual(withoutCompanyOneApp.githubAppsByCompanyId, {
    'company-2': { appId: '42', installationId: 7 }
  });
  assert.deepEqual(withoutCompanyOneApp.githubAppPrivateKeyRefs, {
    'company-2': { type: 'secret_ref', secretId: 'key-ref-2' }
  });

  const unrelatedPatch = mergePluginConfig(withoutCompanyOneApp, { paperclipApiBaseUrl: 'https://paperclip.example.com/x' });
  assert.deepEqual(unrelatedPatch.githubAppsByCompanyId, withoutCompanyOneApp.githubAppsByCompanyId);
});


async function createGitHubWebhookHarness(extraRoutes: Array<Record<string, unknown>> = [], extraConfig: Record<string, unknown> = {}) {
  const { generateKeyPairSync, createHmac } = await import('node:crypto');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const harness = await createGitHubAgentToolHarness({
    config: {
      githubAppsByCompanyId: {
        'company-1': { appId: '5956191', installationId: 186575759, slug: 'cliponaut' }
      },
      githubAppPrivateKeyRefs: { 'company-1': { type: 'secret_ref', secretId: 'app-key-ref' } },
      githubWebhookSecretRefs: { 'company-1': { type: 'secret_ref', secretId: 'webhook-secret-ref' } },
      githubEventRoutesByCompanyId: {
        'company-1': [
          { id: 'review', event: 'ci_completed', agentId: 'agent-reviewer', excludedLabels: ['risk-tier: T0'], instructions: 'Run the AI review.' },
          { id: 'triage', event: 'issues', agentId: 'agent-triage' },
          ...extraRoutes
        ]
      },
      ...extraConfig
    }
  });
  harness.seed({
    companies: [{ id: 'company-1', name: 'Micronaut' } as never],
    agents: [
      createAgentFixture({ id: 'agent-reviewer', companyId: 'company-1', name: 'Reviewer' }),
      createAgentFixture({ id: 'agent-triage', companyId: 'company-1', name: 'Triage' })
    ]
  });
  harness.ctx.secrets.resolve = async (binding) =>
    (binding as { secretId: string }).secretId === 'webhook-secret-ref' ? 'whsec-test' : privateKeyPem;
  // A webhook delivery has no company context, and Paperclip refuses instance-wide config reads
  // from it (2026.1117 answers "company context is required").
  const companyConfigGet = harness.ctx.config.get.bind(harness.ctx.config);
  harness.ctx.config.get = async (companyId?: string) => {
    if (!companyId) {
      throw new Error('Plugin is not allowed to perform "config.get": company context is required');
    }
    return companyConfigGet(companyId);
  };
  const invocations: Array<{ agentId: string; companyId: string; issueId: string; prompt: string; reason?: string; idempotencyKey?: string | null }> = [];
  const wakeIssues = harness.ctx.issues;
  const requestWakeup = wakeIssues.requestWakeup.bind(wakeIssues);
  wakeIssues.requestWakeup = async (issueId, companyId, options) => {
    const result = await requestWakeup(issueId, companyId, options);
    const issue = await wakeIssues.get(issueId, companyId);
    invocations.push({
      agentId: issue!.assigneeAgentId!,
      companyId,
      issueId,
      prompt: issue!.description ?? '',
      reason: options?.reason,
      idempotencyKey: options?.idempotencyKey
    });
    return result;
  };
  const deliver = (event: string, payload: Record<string, unknown>, options: { deliveryId?: string; secret?: string } = {}) => {
    const rawBody = JSON.stringify({ installation: { id: 186575759 }, ...payload });
    const signature = `sha256=${createHmac('sha256', options.secret ?? 'whsec-test').update(rawBody).digest('hex')}`;
    return plugin.definition.onWebhook!({
      endpointKey: 'github',
      headers: {
        'x-github-event': event,
        'x-github-delivery': options.deliveryId ?? randomDeliveryId(),
        'x-hub-signature-256': signature
      },
      rawBody,
      requestId: 'request-1'
    });
  };
  return { harness, invocations, deliver };
}


let webhookDeliveryCounter = 0;

function randomDeliveryId(): string {
  webhookDeliveryCounter += 1;
  return `delivery-${webhookDeliveryCounter}`;
}


test('GitHub App webhooks wake the routed agent once per delivery and reject bad signatures', async () => {
  const { invocations, deliver } = await createGitHubWebhookHarness();
  const issuePayload = {
    action: 'opened',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login: 'reporter' },
    issue: { number: 88, title: 'NPE on startup', html_url: 'https://github.com/paperclipai/example-repo/issues/88', user: { login: 'reporter', type: 'User' }, labels: [] }
  };

  await deliver('ping', { zen: 'Design for failure.' });
  await deliver('issues', issuePayload, { deliveryId: 'issue-delivery' });
  await deliver('issues', issuePayload, { deliveryId: 'issue-delivery' });
  await assert.rejects(deliver('issues', issuePayload, { secret: 'wrong' }), /signature did not match/);

  assert.equal(invocations.length, 1, 'a redelivery does not wake the agent twice');
  assert.equal(invocations[0].agentId, 'agent-triage');
  assert.equal(invocations[0].companyId, 'company-1');
  assert.equal(invocations[0].reason, 'github:issues.opened');
  assert.match(invocations[0].prompt, /^GitHub event: issues\.opened\nRepository: paperclipai\/example-repo\nIssue: #88 /);
});


test('A handoff label wakes the next agent when the App or a writer adds it, never the reporter', async () => {
  const { invocations, deliver } = await createGitHubWebhookHarness([
    { id: 'fix', event: 'issues', agentId: 'agent-reviewer', handoffLabels: ['status: validated'] }
  ]);
  const permissions: Record<string, string> = { maintainer: 'write', reporter: 'read' };
  const permissionLookups: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_webhook_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    const permission = /^\/repos\/paperclipai\/example-repo\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
    if (permission) {
      permissionLookups.push(permission[1]);
      return jsonResponse({ permission: permissions[permission[1]] ?? 'none', role_name: permissions[permission[1]] ?? 'none' });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
  const labeled = (sender: string, label = 'status: validated') => ({
    action: 'labeled',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login: sender },
    label: { name: label },
    issue: { number: 88, title: 'NPE', user: { login: 'reporter', type: 'User' }, author_association: 'NONE', labels: [{ name: label }] }
  });
  try {
    await deliver('issues', labeled('cliponaut[bot]'));
    await deliver('issues', labeled('maintainer'));
    await deliver('issues', labeled('reporter'));
    await deliver('issues', labeled('github-actions[bot]'));
    await deliver('issues', labeled('reporter', 'type: bug'));
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(invocations.map((wake) => wake.reason), [
    'github:issues.labeled',
    'github:issues.labeled',
    'github:issues.labeled'
  ], 'the App, a writer and a repository workflow hand work on; the reporter cannot');
  assert.deepEqual(permissionLookups, ['maintainer', 'reporter'], 'only label events of other senders are looked up');
  assert.match(invocations[0].prompt, /^Label added: status: validated by cliponaut\[bot\]$/m);
});

test('A mention of the App wakes an agent only when its author can write to the repository', async () => {
  const { invocations, deliver } = await createGitHubWebhookHarness([
    { id: 'ask-reviewer', event: 'issue_comment', agentId: 'agent-reviewer' }
  ]);
  const permissions: Record<string, string> = { maintainer: 'maintain', contributor: 'read' };
  const permissionLookups: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_webhook_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    const permission = /^\/repos\/paperclipai\/example-repo\/collaborators\/([^/]+)\/permission$/.exec(url.pathname);
    if (permission) {
      permissionLookups.push(permission[1]);
      return jsonResponse({ permission: permissions[permission[1]] ?? 'none', role_name: permissions[permission[1]] ?? 'none' });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
  let commentId = 0;
  const comment = (login: string, body: string) => ({
    action: 'created',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login },
    issue: { number: 42, title: 'Fix', user: { login: 'contributor', type: 'User' }, author_association: 'CONTRIBUTOR', labels: [], pull_request: { url: 'x' } },
    comment: { id: ++commentId, body, user: { login, type: 'User' }, author_association: login === 'maintainer' ? 'MEMBER' : 'CONTRIBUTOR' }
  });
  try {
    await deliver('issue_comment', comment('contributor', '@cliponaut please review again'));
    await deliver('issue_comment', comment('contributor', 'no mention here'));
    await deliver('issue_comment', comment('maintainer', '@cliponaut please review again'));
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(invocations.map((wake) => wake.reason), ['github:issue_comment.created'], 'only the writer\'s mention wakes the agent');
  assert.match(invocations[0].prompt, /^Comment by maintainer /m);
  assert.deepEqual(permissionLookups, ['contributor', 'maintainer'], 'only comments that mention the App are looked up');
});

test('A route with addLabels labels the item it woke an agent for, once the wake succeeded', async () => {
  const { invocations, deliver } = await createGitHubWebhookHarness([
    { id: 'triage-maintainer-issue', event: 'issues', agentId: 'agent-triage', authorTrust: 'maintainer', handoffLabels: ['type: bug'], addLabels: ['status: acknowledged'] }
  ]);
  const added: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_webhook_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (url.pathname === '/repos/paperclipai/example-repo/collaborators/maintainer/permission') {
      return jsonResponse({ permission: 'write', role_name: 'write' });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/issues/88/labels' && init?.method === 'POST') {
      added.push(JSON.parse(String(init.body)));
      return jsonResponse([]);
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
  const labeled = (association: string, labels: string[]) => ({
    action: 'labeled',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login: 'maintainer' },
    label: { name: 'type: bug' },
    issue: { number: 88, title: 'NPE', user: { login: 'author', type: 'User' }, author_association: association, labels: labels.map((name) => ({ name })) }
  });
  try {
    await deliver('issues', labeled('MEMBER', ['type: bug']));
    await deliver('issues', labeled('NONE', ['type: bug']));
    await deliver('issues', labeled('MEMBER', ['type: bug', 'status: acknowledged']));
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(invocations.length, 2, 'the external issue does not match the maintainer route');
  assert.deepEqual(added, [{ labels: ['status: acknowledged'] }], 'a label the item already has is not added again');
});

test('An external author gets at most the route limit of wakes a day', async () => {
  const { invocations, deliver } = await createGitHubWebhookHarness([
    { id: 'external-triage', event: 'issues', agentId: 'agent-reviewer', authorTrust: 'external', maxWakesPerExternalAuthorPerDay: 2 }
  ]);
  const opened = (number: number, login: string, association: string) => ({
    action: 'opened',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login },
    issue: { number, title: `Issue ${number}`, user: { login, type: 'User' }, author_association: association, labels: [] }
  });
  for (const number of [1, 2, 3]) {
    await deliver('issues', opened(number, 'spammer', 'NONE'));
  }
  await deliver('issues', opened(4, 'other', 'FIRST_TIME_CONTRIBUTOR'));
  await deliver('issues', opened(5, 'graemerocher', 'MEMBER'));

  const external = invocations.filter((wake) => wake.agentId === 'agent-reviewer');
  assert.equal(external.length, 3, 'two for spammer, one for another external author, none for a maintainer');
  assert.equal(invocations.filter((wake) => wake.agentId === 'agent-triage').length, 5, 'routes without a limit are not limited');
});

test('a fork pull request workflow run waiting for approval wakes the approval route once, not the CI route', async () => {
  const { invocations, deliver } = await createGitHubWebhookHarness([
    { id: 'approve-fork-ci', event: 'ci_approval_requested', agentId: 'agent-reviewer', authorTrust: 'external' }
  ]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_webhook_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (url.pathname === '/repos/paperclipai/example-repo/commits/c0ffee/pulls') {
      return jsonResponse([{ number: 9, state: 'open', head: { sha: 'c0ffee' } }]);
    }
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/9') {
      return jsonResponse({
        number: 9, state: 'open', title: 'Fix a typo', html_url: 'https://github.com/paperclipai/example-repo/pull/9', draft: false,
        user: { login: 'newcomer', type: 'User' }, author_association: 'FIRST_TIME_CONTRIBUTOR', labels: [],
        head: { sha: 'c0ffee', repo: { full_name: 'newcomer/example-repo' } }, base: { ref: 'main', repo: { full_name: 'paperclipai/example-repo' } }
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
  const waiting = (id: number) => ({
    action: 'completed',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login: 'newcomer' },
    workflow_run: { id, head_sha: 'c0ffee', head_branch: 'patch-1', conclusion: 'action_required', pull_requests: [], head_repository: { owner: { login: 'newcomer' } } }
  });

  try {
    await deliver('workflow_run', waiting(1));
    await deliver('workflow_run', waiting(2));
    assert.equal(invocations.length, 1, 'every workflow of the commit waits at once; one wake covers them');
    assert.equal(invocations[0].agentId, 'agent-reviewer');
    assert.match(invocations[0].prompt, /GitHub event: ci_approval_requested\.completed/);
    assert.match(invocations[0].prompt, /wait for approval before they can run/);
    assert.doesNotMatch(invocations[0].prompt, /Route: review/, 'the ci_completed route is not woken by a run that never ran');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('approve_pull_request_workflows approves waiting runs of a safe fork pull request and refuses a risky one', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  const approved: string[] = [];
  let files: Array<Record<string, unknown>> = [{ filename: 'src/main/java/Foo.java', status: 'modified', additions: 3, deletions: 1, patch: '@@' }];
  let fork = true;
  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/9') {
      return jsonResponse({
        number: 9, state: 'open', changed_files: files.length,
        head: { sha: 'c0ffee', repo: { full_name: fork ? 'newcomer/example-repo' : 'paperclipai/example-repo' } },
        base: { ref: 'main', repo: { full_name: 'paperclipai/example-repo' } }
      });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/9/files') {
      return jsonResponse(files);
    }
    if (url.pathname === '/repos/paperclipai/example-repo/actions/runs' && (init?.method ?? 'GET') === 'GET') {
      assert.equal(url.searchParams.get('status'), 'action_required');
      assert.equal(url.searchParams.get('head_sha'), 'c0ffee');
      return jsonResponse({ total_count: 3, workflow_runs: [
        { id: 11, head_sha: 'c0ffee', head_repository: { full_name: 'newcomer/example-repo' } },
        { id: 12, head_sha: 'c0ffee', head_repository: { full_name: 'newcomer/example-repo' } },
        { id: 13, head_sha: 'c0ffee', head_repository: { full_name: 'someone-else/example-repo' } }
      ] });
    }
    const approve = url.pathname.match(/^\/repos\/paperclipai\/example-repo\/actions\/runs\/(\d+)\/approve$/);
    if (approve && init?.method === 'POST') {
      approved.push(approve[1]);
      return jsonResponse({}, 201);
    }
    throw new Error(`Unexpected GitHub request: ${init?.method ?? 'GET'} ${url.toString()}`);
  };
  const run = () => harness.executeTool('approve_pull_request_workflows', { repository: 'paperclipai/example-repo', pullRequestNumber: 9 }, { companyId: 'company-1', projectId: 'project-1' });

  try {
    const safe = await run();
    assert.ok(!safe.error, String(safe.error));
    assert.deepEqual(approved, ['11', '12'], 'only runs of the pull request head repository');
    assert.match(String(safe.content), /Approved 2 workflow run/);

    files = [...files, { filename: '.github/workflows/ci.yml', status: 'modified', additions: 1, deletions: 0, patch: '@@' }];
    const risky = await run();
    assert.ok(!risky.error, String(risky.error));
    assert.match(String(risky.content), /Approved nothing .*CI definitions/);
    assert.deepEqual(approved, ['11', '12']);

    fork = false;
    const own = await run();
    assert.match(String(own.content), /not from a fork/);
    assert.deepEqual(approved, ['11', '12']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('GitHub CI webhooks wake the reviewer once when every other check on the PR head has finished', async () => {
  const { invocations, deliver } = await createGitHubWebhookHarness();
  const originalFetch = globalThis.fetch;
  let testRunStatus = 'in_progress';
  let labels = [{ name: 'type: bug' }];
  let headSha = 'feedface';

  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_webhook_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (url.pathname === `/repos/paperclipai/example-repo/commits/${headSha}/check-runs`) {
      return jsonResponse({
        total_count: 3,
        check_runs: [
          { name: 'build', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
          { name: 'test', status: testRunStatus, conclusion: testRunStatus === 'completed' ? 'failure' : null, app: { slug: 'github-actions' } },
          { name: 'AI review', status: 'queued', conclusion: null, app: { slug: 'cliponaut' } }
        ]
      });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7') {
      return jsonResponse({
        number: 7,
        state: 'open',
        title: 'Fix bean lookup',
        html_url: 'https://github.com/paperclipai/example-repo/pull/7',
        draft: false,
        user: { login: 'contributor', type: 'User' },
        labels,
        head: { sha: headSha },
        base: { ref: 'main' }
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  const ciPayload = {
    action: 'completed',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login: 'github-actions[bot]' },
    check_suite: { head_sha: 'feedface', head_branch: 'fix', conclusion: 'success', pull_requests: [{ number: 7 }], app: { slug: 'github-actions' } }
  };

  try {
    await deliver('check_suite', ciPayload);
    assert.equal(invocations.length, 0, 'CI is still running');

    testRunStatus = 'completed';
    await deliver('check_suite', ciPayload);
    await deliver('workflow_run', {
      action: 'completed',
      repository: { full_name: 'paperclipai/example-repo' },
      workflow_run: { head_sha: 'feedface', head_branch: 'fix', conclusion: 'failure', pull_requests: [{ number: 7 }] }
    });
    assert.equal(invocations.length, 1, 'several suites finishing on one commit wake the reviewer once');
    assert.equal(invocations[0].agentId, 'agent-reviewer');
    assert.match(invocations[0].prompt, /GitHub event: ci_completed\.completed/);
    assert.match(invocations[0].prompt, /CI: finished \(failure\)/);
    assert.match(invocations[0].prompt, /Run the AI review\.\n\n---\nThis Paperclip issue tracks one GitHub wake\./);

    await deliver('check_suite', {
      ...ciPayload,
      check_suite: { ...ciPayload.check_suite, app: { slug: 'cliponaut' } }
    });
    assert.equal(invocations.length, 1, 'the App\'s own check suite never triggers a review');

    headSha = 'beefcafe';
    labels = [{ name: 'risk-tier: T0' }];
    await deliver('check_suite', { ...ciPayload, check_suite: { ...ciPayload.check_suite, head_sha: 'beefcafe' } });
    assert.equal(invocations.length, 1, 'excluded labels skip the review');

    labels = [{ name: 'type: bug' }];
    await deliver('check_suite', { ...ciPayload, check_suite: { ...ciPayload.check_suite, head_sha: 'beefcafe' } });
    assert.equal(invocations.length, 2, 'a new head commit is reviewed again');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


function mockReviewerCi(prs: Record<number, string>) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_webhook_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (/^\/repos\/paperclipai\/example-repo\/commits\/[a-z0-9]+\/check-runs$/.test(url.pathname)) {
      return jsonResponse({
        total_count: 1,
        check_runs: [{ name: 'build', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }]
      });
    }
    const pull = /^\/repos\/paperclipai\/example-repo\/pulls\/(\d+)$/.exec(url.pathname);
    if (pull) {
      const number = Number(pull[1]);
      return jsonResponse({
        number,
        state: 'open',
        title: `PR ${number}`,
        html_url: `https://github.com/paperclipai/example-repo/pull/${number}`,
        draft: false,
        user: { login: 'contributor', type: 'User' },
        labels: [],
        head: { sha: prs[number] },
        base: { ref: 'main' }
      });
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
  return () => {
    globalThis.fetch = originalFetch;
  };
}

function ciCompleted(number: number, headSha: string) {
  return {
    action: 'completed',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login: 'github-actions[bot]' },
    check_suite: { head_sha: headSha, head_branch: 'fix', conclusion: 'success', pull_requests: [{ number }], app: { slug: 'github-actions' } }
  };
}

test('A webhook burst resolves each secret once and skips deliveries no route can use', async () => {
  const { harness, invocations, deliver } = await createGitHubWebhookHarness();
  const resolve = harness.ctx.secrets.resolve.bind(harness.ctx.secrets);
  const resolved: string[] = [];
  harness.ctx.secrets.resolve = async (binding, options) => {
    resolved.push((binding as { secretId: string }).secretId);
    return resolve(binding, options);
  };
  await harness.ctx.config.get('company-1');
  await plugin.definition.onConfigChanged!({}, { companyId: 'company-1' } as never);

  for (let index = 0; index < 40; index += 1) {
    await deliver('workflow_run', {
      action: index % 2 === 0 ? 'requested' : 'in_progress',
      repository: { full_name: 'paperclipai/example-repo' },
      workflow_run: { head_sha: 'feedface', pull_requests: [{ number: 7 }] }
    });
  }
  assert.deepEqual(resolved, [], 'CI that has not finished is dropped before the signature check');

  for (let index = 0; index < 40; index += 1) {
    await deliver('issues', {
      action: 'opened',
      repository: { full_name: 'paperclipai/example-repo' },
      sender: { login: 'reporter' },
      issue: { number: 100 + index, title: 'Bug', user: { login: 'reporter', type: 'User' }, labels: [] }
    });
  }
  assert.equal(invocations.length, 40);
  assert.deepEqual(resolved, ['webhook-secret-ref'], 'the webhook secret is resolved once for the whole burst');

  await plugin.definition.onConfigChanged!({}, { companyId: 'company-1' } as never);
  await deliver('issues', {
    action: 'opened',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login: 'reporter' },
    issue: { number: 200, title: 'Bug', user: { login: 'reporter', type: 'User' }, labels: [] }
  });
  assert.deepEqual(resolved, ['webhook-secret-ref', 'webhook-secret-ref'], 'a config change drops cached secrets');
});

test('Check run and status deliveries that are not a finished CI run are skipped without failing', async () => {
  const { invocations, deliver } = await createGitHubWebhookHarness();
  await deliver('check_run', {
    action: 'created',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login: 'github-actions[bot]' },
    check_run: { name: 'build', status: 'queued', head_sha: 'feedface', pull_requests: [{ number: 7 }], app: { slug: 'github-actions' } }
  });
  await deliver('status', {
    state: 'pending',
    sha: 'feedface',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login: 'ci-bot' }
  });
  assert.equal(invocations.length, 0);
});

test('GitHub wakes for different pull requests get their own hidden Paperclip issue', async () => {
  const { harness, invocations, deliver } = await createGitHubWebhookHarness();
  const prs: Record<number, string> = { 7: 'aaaaaaa1', 8: 'bbbbbbb2' };
  const restore = mockReviewerCi(prs);
  try {
    await deliver('check_suite', ciCompleted(7, prs[7]));
    await deliver('check_suite', ciCompleted(8, prs[8]));
  } finally {
    restore();
  }

  assert.equal(invocations.length, 2);
  assert.notEqual(invocations[0].issueId, invocations[1].issueId, 'each wake runs under its own task key');
  const issues = await harness.ctx.issues.list({ companyId: 'company-1', originKind: 'plugin:paperclip-github-plugin:operation:wake' });
  assert.deepEqual(issues.map((issue) => [issue.originId, issue.status, issue.assigneeAgentId, issue.title]).sort(), [
    ['review|paperclipai/example-repo#7', 'todo', 'agent-reviewer', 'GitHub review: paperclipai/example-repo#7 @ aaaaaaa'],
    ['review|paperclipai/example-repo#8', 'todo', 'agent-reviewer', 'GitHub review: paperclipai/example-repo#8 @ bbbbbbb']
  ]);
  assert.equal(invocations[0].reason, 'github:ci_completed.completed');
  assert.equal(invocations[0].idempotencyKey, `${invocations[0].issueId}|1`);
});

test('A new head commit cancels the outdated wake that has not started', async () => {
  const { harness, invocations, deliver } = await createGitHubWebhookHarness();
  const prs: Record<number, string> = { 7: 'aaaaaaa1' };
  const restore = mockReviewerCi(prs);
  try {
    await deliver('check_suite', ciCompleted(7, 'aaaaaaa1'));
    prs[7] = 'ccccccc3';
    await deliver('check_suite', ciCompleted(7, 'ccccccc3'));
  } finally {
    restore();
  }

  assert.equal(invocations.length, 2);
  const [first, second] = await Promise.all(invocations.map((invocation) => harness.ctx.issues.get(invocation.issueId, 'company-1')));
  assert.equal(first!.status, 'cancelled');
  assert.equal(second!.status, 'todo');
});

test('A wake that fails is released and fails the delivery so GitHub can redeliver it', async () => {
  const { harness, invocations, deliver } = await createGitHubWebhookHarness();
  const issuePayload = {
    action: 'opened',
    repository: { full_name: 'paperclipai/example-repo' },
    sender: { login: 'reporter' },
    issue: { number: 88, title: 'NPE on startup', user: { login: 'reporter', type: 'User' }, labels: [] }
  };
  const create = harness.ctx.issues.create.bind(harness.ctx.issues);
  let failNext = true;
  harness.ctx.issues.create = async (input) => {
    if (failNext) {
      failNext = false;
      throw new Error('database is busy');
    }
    return create(input);
  };

  await assert.rejects(deliver('issues', issuePayload, { deliveryId: 'flaky' }), /could not wake an agent: triage paperclipai\/example-repo#88: database is busy/);
  await deliver('issues', issuePayload, { deliveryId: 'flaky' });
  assert.equal(invocations.length, 1, 'the redelivery wakes the agent');
});

async function createWakeIssueHarness() {
  const wakeIssues = await import('../src/github-wake-issues.ts');
  const harness = createTestHarness({ manifest, config: {} });
  harness.seed({
    companies: [{ id: 'company-1', name: 'Micronaut' } as never],
    agents: [createAgentFixture({ id: 'agent-reviewer', companyId: 'company-1', name: 'Reviewer' })]
  });
  const wakes: string[] = [];
  const requestWakeup = harness.ctx.issues.requestWakeup.bind(harness.ctx.issues);
  harness.ctx.issues.requestWakeup = async (issueId, companyId, options) => {
    wakes.push(`${issueId}:${options?.reason}`);
    return requestWakeup(issueId, companyId, options);
  };
  const runs = new Map<string, Array<{ status: string; finishedAt: string | null }>>();
  const getOrchestration = harness.ctx.issues.summaries.getOrchestration.bind(harness.ctx.issues.summaries);
  harness.ctx.issues.summaries.getOrchestration = async (input) => ({
    ...await getOrchestration(input),
    runs: (runs.get(input.issueId) ?? []).map((run, index) => ({
      id: `run-${index}`,
      issueId: input.issueId,
      agentId: 'agent-reviewer',
      status: run.status,
      invocationSource: 'assignment',
      triggerDetail: null,
      startedAt: run.finishedAt,
      finishedAt: run.finishedAt,
      error: null,
      createdAt: run.finishedAt ?? new Date(0).toISOString()
    }))
  });
  const route = { id: 'review', event: 'ci_completed', actions: ['completed'], agentId: 'agent-reviewer', repositories: [], includeDrafts: false, includeBotAuthors: false, requiredLabels: [], excludedLabels: [], excludedAuthors: [], requireMention: true } as never;
  const subject = (headSha: string) => ({ event: 'ci_completed', action: 'completed', repository: 'paperclipai/example-repo', kind: 'pull_request', number: 7, authorIsBot: false, draft: false, labels: [], headSha }) as never;
  const start = new Date('2026-11-29T00:00:00Z');
  const minutes = (count: number) => new Date(start.getTime() + count * 60_000);
  const wake = (headSha: string, at: Date) => wakeIssues.wakeGitHubAgentThroughIssue(harness.ctx, {
    companyId: 'company-1', route, subject: subject(headSha), prompt: 'Review it.', reason: 'github:ci_completed.completed'
  }, at);
  const givenUp: Array<{ originId: string; attempts: number }> = [];
  const sweep = (at: Date) => wakeIssues.reconcileGitHubWakeIssues(harness.ctx, 'company-1', at, async ({ originId, attempts }) => {
    givenUp.push({ originId, attempts });
  });
  const status = async (issueId: string) => (await harness.ctx.issues.get(issueId, 'company-1'))!.status;
  return { harness, wakes, runs, wake, sweep, status, minutes, start, wakeIssues, givenUp };
}

test('The wake sweep retries failed or lost runs with backoff and blocks a wake after three attempts', async () => {
  const { harness, wakes, runs, wake, sweep, status, minutes, start, wakeIssues, givenUp } = await createWakeIssueHarness();
  const { issueId } = await wake('aaaaaaa1', start);
  assert.deepEqual(wakes, [`${issueId}:github:ci_completed.completed`]);
  assert.deepEqual(wakeIssues.parseGitHubWakeIssueOriginId('review|paperclipai/example-repo#7'), { routeId: 'review', repository: 'paperclipai/example-repo', number: 7 });
  assert.equal(wakeIssues.parseGitHubWakeIssueOriginId('nonsense'), undefined);

  assert.equal((await sweep(minutes(5))).rewoken, 0, 'too early after the first wake');
  runs.set(issueId, [{ status: 'running', finishedAt: null }]);
  assert.equal((await sweep(minutes(15))).rewoken, 0, 'a queued or running run is left alone');
  runs.set(issueId, [{ status: 'timed_out', finishedAt: minutes(14).toISOString() }]);
  await harness.ctx.issues.update(issueId, { status: 'in_progress' }, 'company-1');
  assert.equal((await sweep(minutes(15))).rewoken, 1, 'a timed-out run is retried');
  assert.equal((await sweep(minutes(30))).rewoken, 0, 'the second wait is twice as long');
  // Paperclip blocks an issue whose run failed; the sweep reopens and wakes it.
  runs.set(issueId, [{ status: 'failed', finishedAt: minutes(20).toISOString() }]);
  await harness.ctx.issues.update(issueId, { status: 'blocked' }, 'company-1');
  assert.equal((await sweep(minutes(36))).rewoken, 1);
  assert.equal(await status(issueId), 'todo');
  assert.equal(wakes.length, 3);

  const exhausted = await sweep(minutes(80));
  assert.deepEqual([exhausted.rewoken, exhausted.blocked], [0, 1]);
  assert.equal(await status(issueId), 'blocked');
  assert.deepEqual(givenUp, [{ originId: 'review|paperclipai/example-repo#7', attempts: 3 }], 'people on GitHub are told once');
  assert.equal((await sweep(minutes(500))).rewoken, 0, 'an exhausted wake stays blocked');
  assert.equal(givenUp.length, 1, 'a blocked wake is not reported again');

  // A person reopens the blocked wake: it is woken on the next sweep and gets three more attempts.
  await harness.ctx.issues.update(issueId, { status: 'todo' }, 'company-1');
  assert.equal((await sweep(minutes(505))).rewoken, 1);
  assert.equal(wakes.length, 4);

  // That run succeeds but the agent leaves the issue open: the sweep closes it instead of paying for another run.
  runs.set(issueId, [{ status: 'succeeded', finishedAt: minutes(510).toISOString() }]);
  const closed = await sweep(minutes(516));
  assert.deepEqual([closed.closed, closed.rewoken], [1, 0]);
  assert.equal(await status(issueId), 'done');
  assert.equal((await sweep(minutes(600))).open, 0, 'done wakes are not looked at');
  assert.equal(wakeIssues.GITHUB_WAKE_ISSUE_ORIGIN_KIND, 'plugin:paperclip-github-plugin:operation:wake');
});

test('Comment wakes join a wake of the same route and item that is still waiting for its run', async () => {
  const { harness, wakes, runs, wakeIssues } = await createWakeIssueHarness();
  const route = { id: 'ask-reviewer-inline', event: 'pull_request_review_comment', actions: ['created'], agentId: 'agent-reviewer', repositories: [], includeDrafts: false, includeBotAuthors: false, requiredLabels: [], excludedLabels: [], excludedAuthors: [], requireMention: false } as never;
  const subject = { event: 'pull_request_review_comment', action: 'created', repository: 'paperclipai/example-repo', kind: 'pull_request', number: 7, authorIsBot: false, draft: false, labels: [] } as never;
  const comment = (text: string) => wakeIssues.wakeGitHubAgentThroughIssue(harness.ctx, {
    companyId: 'company-1', route, subject, prompt: text, reason: 'github:pull_request_review_comment.created'
  });
  const description = async (issueId: string) => (await harness.ctx.issues.get(issueId, 'company-1'))!.description ?? '';

  const first = await comment('Fixed in abc.');
  assert.equal(first.folded, undefined);
  // The agent runs one wake at a time, so this one waits behind another review.
  runs.set(first.issueId, [{ status: 'queued', finishedAt: null }]);
  const second = await comment('Also fixed in abc.');
  const third = await comment('And this one.');
  assert.deepEqual([second.issueId, second.folded, third.issueId, third.folded], [first.issueId, true, first.issueId, true]);
  assert.equal(wakes.length, 1, 'one run handles the burst');
  const folded = await description(first.issueId);
  assert.ok(folded.startsWith('Fixed in abc.'));
  assert.ok(folded.indexOf('Also fixed in abc.') < folded.indexOf('And this one.'));
  assert.ok(folded.endsWith('set the issue to done without repeating it.'), 'the footer stays last');
  assert.equal(folded.match(/This Paperclip issue tracks one GitHub wake/g)?.length, 1);

  // Once the run has started, a new comment gets its own wake.
  runs.set(first.issueId, [{ status: 'running', finishedAt: null }]);
  const fourth = await comment('One more.');
  assert.notEqual(fourth.issueId, first.issueId);
  assert.equal(fourth.folded, undefined);
  assert.equal(wakes.length, 2);
  assert.ok(!(await description(first.issueId)).includes('One more.'));

  // A run that starts while the comment is being added: the comment gets its own wake as well.
  runs.set(fourth.issueId, [{ status: 'queued', finishedAt: null }]);
  const getOrchestration = harness.ctx.issues.summaries.getOrchestration;
  let reads = 0;
  harness.ctx.issues.summaries.getOrchestration = async (input) => {
    if (input.issueId === fourth.issueId && ++reads === 2) {
      runs.set(fourth.issueId, [{ status: 'running', finishedAt: null }]);
    }
    return getOrchestration(input);
  };
  const fifth = await comment('Raced.');
  assert.notEqual(fifth.issueId, fourth.issueId);
  assert.equal(wakes.length, 3);
  harness.ctx.issues.summaries.getOrchestration = getOrchestration;

  // A burst is capped, so one run never carries an unbounded prompt.
  runs.set(fifth.issueId, [{ status: 'queued', finishedAt: null }]);
  for (let index = 1; index < wakeIssues.GITHUB_WAKE_MAX_FOLDED_EVENTS; index += 1) {
    assert.equal((await comment(`Burst ${index}.`)).issueId, fifth.issueId);
  }
  assert.notEqual((await comment('Past the cap.')).issueId, fifth.issueId);
});

test('The wake sweep leaves a wake the agent blocked after a successful run', async () => {
  const { harness, wakes, runs, wake, sweep, status, minutes, start } = await createWakeIssueHarness();
  const { issueId } = await wake('aaaaaaa1', start);
  runs.set(issueId, [{ status: 'succeeded', finishedAt: minutes(3).toISOString() }]);
  await harness.ctx.issues.update(issueId, { status: 'blocked' }, 'company-1');
  const summary = await sweep(minutes(60));
  assert.deepEqual([summary.closed, summary.rewoken, summary.blocked], [0, 0, 0]);
  assert.equal(await status(issueId), 'blocked');
  assert.equal(wakes.length, 1);
});

test('The wake sweep closes a wake whose run succeeded before a failed Paperclip follow-up blocked it', async () => {
  const { harness, wakes, runs, wake, sweep, status, minutes, start } = await createWakeIssueHarness();
  const { issueId } = await wake('aaaaaaa1', start);
  // The review succeeded and left the issue open; Paperclip's continuation run then failed setup and blocked it.
  runs.set(issueId, [
    { status: 'succeeded', finishedAt: minutes(2).toISOString() },
    { status: 'failed', finishedAt: minutes(3).toISOString() }
  ]);
  await harness.ctx.issues.update(issueId, { status: 'blocked' }, 'company-1');
  const summary = await sweep(minutes(11));
  assert.deepEqual([summary.closed, summary.rewoken], [1, 0]);
  assert.equal(await status(issueId), 'done');
  assert.equal(wakes.length, 1, 'finished work is not woken again');
});

test('The wake sweep closes a wake whose success came before a sweep retry that then failed', async () => {
  const { harness, wakes, runs, wake, sweep, status, minutes, start } = await createWakeIssueHarness();
  const { issueId } = await wake('aaaaaaa1', start);
  // An older sweep retried the wake after the review had succeeded; the retry failed setup and blocked it.
  await harness.ctx.state.set(
    { scopeKind: 'issue', scopeId: issueId, stateKey: 'github-wake' },
    { attempts: 2, lastWakeAt: minutes(11).toISOString() }
  );
  runs.set(issueId, [
    { status: 'succeeded', finishedAt: minutes(2).toISOString() },
    { status: 'failed', finishedAt: minutes(3).toISOString() },
    { status: 'failed', finishedAt: minutes(12).toISOString() }
  ]);
  await harness.ctx.issues.update(issueId, { status: 'blocked' }, 'company-1');
  const summary = await sweep(minutes(40));
  assert.deepEqual([summary.closed, summary.rewoken, summary.blocked], [1, 0, 0]);
  assert.equal(await status(issueId), 'done');
  assert.equal(wakes.length, 1, 'finished work is not woken again');
});

test('A new head keeps an outdated wake whose run already started, and a failed wakeup cancels its issue', async () => {
  const { harness, runs, wake, status, start } = await createWakeIssueHarness();
  const first = await wake('aaaaaaa1', start);
  runs.set(first.issueId, [{ status: 'running', finishedAt: null }]);
  await wake('bbbbbbb2', start);
  assert.equal(await status(first.issueId), 'todo', 'a started run is not cut off');

  harness.ctx.issues.requestWakeup = async () => {
    throw new Error('agent is paused');
  };
  await assert.rejects(wake('ccccccc3', start), /agent is paused/);
  const cancelled = (await harness.ctx.issues.list({ companyId: 'company-1', status: 'cancelled' }))
    .filter((issue) => issue.title.endsWith('@ ccccccc'));
  assert.equal(cancelled.length, 1, 'the issue of a wake that failed does not linger');
});


test('mergePluginConfig sets and removes webhook secrets and event routes per company', () => {
  const withEvents = mergePluginConfig({}, {
    githubWebhookSecretRefs: { 'company-1': 'webhook-ref-1' },
    githubEventRoutesByCompanyId: { 'company-1': [{ event: 'issues', agentId: 'a' }] }
  });
  assert.deepEqual(withEvents.githubWebhookSecretRefs, { 'company-1': { type: 'secret_ref', secretId: 'webhook-ref-1' } });
  assert.deepEqual(withEvents.githubEventRoutesByCompanyId, { 'company-1': [{ event: 'issues', agentId: 'a' }] });

  const cleared = mergePluginConfig(withEvents, {
    githubWebhookSecretRefs: { 'company-1': null },
    githubEventRoutesByCompanyId: { 'company-1': null }
  });
  assert.equal(cleared.githubWebhookSecretRefs, undefined);
  assert.equal(cleared.githubEventRoutesByCompanyId, undefined);
});


test('memory tools share notes across agents of a company and keep companies apart', async () => {
  const harness = await createGitHubAgentToolHarness();
  const agentA = { companyId: 'company-1', projectId: 'project-1', agentId: 'agent-a' };
  const agentB = { companyId: 'company-1', projectId: 'project-1', agentId: 'agent-b' };

  const saved = await harness.executeTool('remember_memory', {
    repository: 'paperclipai/example-repo',
    topic: 'Flaky test: HttpClientSpec',
    content: 'Retries once on CI; not a regression.',
    tags: ['ci']
  }, agentA);
  assert.ok(!saved.error, saved.error);
  await harness.executeTool('remember_memory', { topic: 'Review style', content: 'Be brief.' }, agentA);

  const recalled = await harness.executeTool('recall_memories', {
    query: 'flaky',
    repository: 'paperclipai/example-repo'
  }, agentB);
  assert.ok(!recalled.error, recalled.error);
  assert.equal(recalled.content, '- [paperclipai/example-repo] Flaky test: HttpClientSpec: Retries once on CI; not a regression.');

  const updated = await harness.executeTool('remember_memory', {
    repository: 'paperclipai/example-repo',
    topic: 'flaky test: httpclientspec',
    content: 'Fixed in 4.9.2.'
  }, agentB);
  assert.equal((updated.data as { replaced: boolean }).replaced, true);

  const otherCompany = await harness.executeTool('recall_memories', {}, { companyId: 'company-2', projectId: 'project-1', agentId: 'agent-c' });
  assert.equal(otherCompany.content, 'No matching notes in the company memory.');

  const forgotten = await harness.executeTool('forget_memory', {
    repository: 'paperclipai/example-repo',
    topic: 'Flaky test: HttpClientSpec'
  }, agentB);
  assert.equal((forgotten.data as { forgotten: boolean }).forgotten, true);
  const remaining = await harness.executeTool('recall_memories', { repository: 'paperclipai/example-repo' }, agentA);
  assert.equal(remaining.content, '- [company] Review style: Be brief.');
});

test('get_pull_request returns the labels, whether the pull request comes from a fork, and who approves it', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/graphql') {
      return graphqlResponse({
        repository: {
          pullRequest: {
            number: 7,
            mergeable: 'MERGEABLE',
            mergeStateStatus: 'CLEAN',
            reviewDecision: null,
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            commits: { nodes: [] }
          }
        }
      });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7') {
      return jsonResponse({
        number: 7,
        title: 'Fix the importer',
        body: 'Existing PR description.',
        html_url: 'https://github.com/paperclipai/example-repo/pull/7',
        state: 'open',
        draft: false,
        merged: false,
        mergeable: true,
        mergeable_state: 'clean',
        node_id: 'PR_node',
        user: { login: 'octocat' },
        labels: [{ name: 'risk-tier: T1' }, { name: 'type: bug' }],
        head: { ref: 'feature/fix-importer', sha: 'abc123', repo: { full_name: 'octocat/example-repo' } },
        base: { ref: 'main', repo: { full_name: 'paperclipai/example-repo' } }
      });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7/reviews') {
      return jsonResponse([
        { state: 'APPROVED', user: { login: 'cliponaut[bot]', type: 'Bot' } },
        { state: 'APPROVED', user: { login: 'alice', type: 'User' } },
        { state: 'COMMENTED', user: { login: 'alice', type: 'User' } },
        { state: 'APPROVED', user: { login: 'bob', type: 'User' } },
        { state: 'CHANGES_REQUESTED', user: { login: 'bob', type: 'User' } },
        { state: 'APPROVED', user: { login: 'carol', type: 'User' } },
        { state: 'DISMISSED', user: { login: 'carol', type: 'User' } }
      ]);
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
  try {
    const result = await harness.executeTool('get_pull_request', {
      repository: 'https://github.com/paperclipai/example-repo',
      pullRequestNumber: 7
    }, { companyId: 'company-1', projectId: 'project-1' });
    assert.ok(!result.error, result.error);
    const data = result.data as { pullRequest: { labels: string[]; headSha: string; headRepository: string; fromFork: boolean; approvedBy: string[] } };
    assert.deepEqual(data.pullRequest.labels, ['risk-tier: T1', 'type: bug']);
    assert.equal(data.pullRequest.headSha, 'abc123');
    assert.equal(data.pullRequest.headRepository, 'octocat/example-repo');
    assert.equal(data.pullRequest.fromFork, true);
    assert.deepEqual(data.pullRequest.approvedBy, ['alice']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_pull_request opens a pull request from an agent branch with labels and no AI footer', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let created: Record<string, unknown> | undefined;
  let labelled: unknown;

  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/pulls' && init?.method === 'POST') {
      created = getJsonRequestBody(init) as Record<string, unknown>;
      return jsonResponse({
        number: 21,
        title: created.title,
        html_url: 'https://github.com/paperclipai/example-repo/pull/21',
        draft: created.draft,
        head: { ref: created.head, sha: 'def456' },
        base: { ref: created.base }
      }, 201);
    }
    if (url.pathname === '/repos/paperclipai/example-repo/issues/21/labels' && init?.method === 'POST') {
      labelled = getJsonRequestBody(init);
      return jsonResponse([{ name: 'type: bug' }]);
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('create_pull_request', {
      repository: 'paperclipai/example-repo',
      head: 'agent/issue-12',
      base: '4.7.x',
      title: 'Fix the lookup',
      body: 'Fixes #12',
      llmModel: 'gpt-6.2-sol',
      draft: true,
      labels: ['type: bug']
    }, { companyId: 'company-1', projectId: 'project-1' });

    assert.ok(!result.error, String(result.error));
    assert.equal(created?.head, 'agent/issue-12');
    assert.equal(created?.draft, true);
    assert.match(String(created?.body), /^Fixes #12/);
    assert.doesNotMatch(String(created?.body), /AI-generated/);
    assert.deepEqual((labelled as { labels: string[] }).labels, ['type: bug']);
    assert.deepEqual((result.data as { pullRequest: { number: number; labels: string[] } }).pullRequest.labels, ['type: bug']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('delete_agent_branch deletes an agent branch, treats a missing one as done and keeps one an open pull request uses', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  const deletions: string[] = [];
  let openHead = '';
  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/repos/paperclipai/example-repo/pulls' && (init?.method ?? 'GET') === 'GET') {
      const head = url.searchParams.get('head');
      return jsonResponse(head === `paperclipai:${openHead}` ? [{ number: 5 }] : []);
    }
    if (url.pathname.startsWith('/repos/paperclipai/example-repo/git/refs/') && init?.method === 'DELETE') {
      const branch = decodeURIComponent(url.pathname.slice('/repos/paperclipai/example-repo/git/refs/'.length)).replace(/^heads\//, '');
      if (branch === 'agent/gone') {
        return jsonResponse({ message: 'Reference does not exist' }, 422);
      }
      deletions.push(branch);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected GitHub request: ${init?.method ?? 'GET'} ${url.toString()}`);
  };

  try {
    const deleted = await harness.executeTool('delete_agent_branch', { repository: 'paperclipai/example-repo', branch: 'agent/repro-12' }, { companyId: 'company-1', projectId: 'project-1' });
    assert.ok(!deleted.error, String(deleted.error));
    assert.deepEqual(deletions, ['agent/repro-12']);
    assert.equal((deleted.data as { deleted: boolean }).deleted, true);

    const gone = await harness.executeTool('delete_agent_branch', { repository: 'paperclipai/example-repo', branch: 'agent/gone' }, { companyId: 'company-1', projectId: 'project-1' });
    assert.ok(!gone.error, String(gone.error));
    assert.equal((gone.data as { deleted: boolean }).deleted, false);

    openHead = 'agent/fix-12';
    const kept = await harness.executeTool('delete_agent_branch', { repository: 'paperclipai/example-repo', branch: 'agent/fix-12' }, { companyId: 'company-1', projectId: 'project-1' });
    assert.match(String(kept.error), /head of open pull request #5/);
    assert.deepEqual(deletions, ['agent/repro-12']);

    const other = await harness.executeTool('delete_agent_branch', { repository: 'paperclipai/example-repo', branch: 'main' }, { companyId: 'company-1', projectId: 'project-1' });
    assert.match(String(other.error), /branch must be a branch under agent\//);
    assert.deepEqual(deletions, ['agent/repro-12']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('create_pull_request and push_branch_files refuse branches outside agent/ before calling GitHub', async () => {
  const harness = await createGitHubAgentToolHarness();
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    throw new Error('GitHub must not be called');
  };

  try {
    const pullRequest = await harness.executeTool('create_pull_request', {
      repository: 'paperclipai/example-repo', head: 'main', base: '4.7.x', title: 'x', body: 'y'
    }, { companyId: 'company-1', projectId: 'project-1' });
    assert.match(String(pullRequest.error), /head must be a branch under agent\//);

    const push = await harness.executeTool('push_branch_files', {
      repository: 'paperclipai/example-repo', branch: '4.7.x', message: 'x', files: [{ path: 'a', content: 'b' }]
    }, { companyId: 'company-1', projectId: 'project-1' });
    assert.match(String(push.error), /branch must be a branch under agent\//);

    const workflow = await harness.executeTool('push_branch_files', {
      repository: 'paperclipai/example-repo', branch: 'agent/x', baseBranch: 'main', message: 'x', files: [{ path: '.github/workflows/ci.yml', content: 'b' }]
    }, { companyId: 'company-1', projectId: 'project-1' });
    assert.match(String(workflow.error), /agents may not change/);
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('run_in_sandbox resolves a branch, sends only validated input to the runner and waits for the result', async () => {
  const harness = await createGitHubAgentToolHarness({
    config: {
      githubToken: TEST_GITHUB_TOKEN,
      sandboxRunnerUrls: { 'company-1': 'http://172.17.0.1:8765/' },
      sandboxRunnerTokenRefs: { 'company-1': { type: 'secret_ref', secretId: 'runner-token' } }
    }
  });
  const originalFetch = globalThis.fetch;
  const runnerCalls: { url: string; method: string; body?: unknown; auth?: string }[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (decodeURIComponent(url.pathname) === '/repos/paperclipai/example-repo/git/ref/heads/agent/issue-12') {
      return jsonResponse({ object: { sha: 'a'.repeat(40) } });
    }
    if (url.host === '172.17.0.1:8765') {
      const headers = new Headers(init?.headers);
      runnerCalls.push({ url: url.pathname + url.search, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined, auth: headers.get('authorization') ?? undefined });
      return url.pathname === '/runs'
        ? jsonResponse({ runId: 'run-1', status: 'queued' }, 202)
        : jsonResponse({ runId: 'run-1', status: 'failed', exitCode: 1, failedTests: [{ class: 'RecordSpec', name: 'compact', message: 'boom' }], logTail: '...' });
    }
    throw new Error(`Unexpected request: ${url.toString()}`);
  };

  try {
    const result = await harness.executeTool('run_in_sandbox', {
      repository: 'paperclipai/example-repo',
      ref: 'agent/issue-12',
      tasks: [':serde:test'],
      tests: ['*RecordSpec'],
      waitSeconds: 20
    }, { companyId: 'company-1', projectId: 'project-1' });

    assert.ok(!result.error, String(result.error));
    assert.match(String(result.content), /run-1 failed \(exit 1\)/);
    assert.deepEqual(runnerCalls.map((call) => [call.method, call.url]), [['POST', '/runs'], ['GET', '/runs/run-1?wait=20']]);
    assert.deepEqual(runnerCalls[0].body, { repository: 'paperclipai/example-repo', ref: 'a'.repeat(40), tasks: [':serde:test'], tests: ['*RecordSpec'] });
    assert.match(String(runnerCalls[0].auth), /^Bearer \S+/);

    for (const [params, error] of [
      [{ tasks: ['test', '--init-script=x'] }, /tasks\[1\]/],
      [{ tasks: ['test'], tests: ['-Dx'] }, /tests\[0\]/],
      [{ tasks: [] }, /at least one/],
      [{ tasks: ['test'], waitSeconds: 999 }, /waitSeconds/]
    ] as const) {
      const refused = await harness.executeTool('run_in_sandbox', { repository: 'paperclipai/example-repo', ref: 'a'.repeat(40), ...params }, { companyId: 'company-1', projectId: 'project-1' });
      assert.match(String(refused.error), error);
    }
    assert.equal(runnerCalls.length, 2, 'refused input never reaches the runner');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('run_in_sandbox explains a missing runner configuration', async () => {
  const harness = await createGitHubAgentToolHarness();
  const result = await harness.executeTool('get_sandbox_run', { runId: 'run-1' }, { companyId: 'company-1', projectId: 'project-1' });
  assert.match(String(result.error), /No build sandbox runner is configured/);
});

test('the backlog job wakes a handoff route for open labelled issues, newest first, each once and within the daily quota', async () => {
  const { harness, invocations } = await createGitHubWebhookHarness([
    {
      id: 'triage-backlog',
      event: 'issues',
      agentId: 'agent-triage',
      repositories: ['paperclipai/example-repo'],
      authorTrust: 'maintainer',
      handoffLabels: ['type: bug'],
      excludedLabels: ['status: validated'],
      backlogPerDay: 2
    }
  ]);
  const originalFetch = globalThis.fetch;
  const queries: string[] = [];
  const issue = (number: number, association = 'MEMBER') => ({
    number,
    title: `Bug ${number}`,
    html_url: `https://github.com/paperclipai/example-repo/issues/${number}`,
    repository_url: 'https://api.github.com/repos/paperclipai/example-repo',
    user: { login: 'maintainer', type: 'User' },
    author_association: association,
    labels: [{ name: 'type: bug' }]
  });
  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_installation_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (url.pathname === '/search/issues') {
      queries.push(url.searchParams.get('q') ?? '');
      return jsonResponse({ total_count: 4, items: [issue(9), issue(8, 'NONE'), issue(7), issue(6)] });
    }
    throw new Error(`Unexpected request: ${url.toString()}`);
  };

  try {
    await harness.runJob('wakes.backlog');
    assert.deepEqual(queries, ['repo:paperclipai/example-repo is:issue is:open label:"type: bug" -label:"status: validated"']);
    assert.deepEqual(invocations.map((wake) => wake.prompt.match(/Issue: #(\d+)/)?.[1]), ['9', '7'], 'external #8 fails authorTrust; quota is 2');
    assert.equal(invocations[0].reason, 'github:issues.backlog');
    assert.match(invocations[0].prompt, /^GitHub event: issues\.backlog/);

    await harness.runJob('wakes.backlog');
    assert.equal(invocations.length, 2, 'the day quota is used up');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('retry_later hands an issue back to the backlog after an infrastructure failure, at most three times', async () => {
  const { harness, invocations } = await createGitHubWebhookHarness([
    {
      id: 'triage-backlog',
      event: 'issues',
      agentId: 'agent-triage',
      repositories: ['paperclipai/example-repo'],
      handoffLabels: ['status: acknowledged'],
      backlogPerDay: 20
    }
  ]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_installation_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (url.pathname === '/search/issues') {
      return jsonResponse({ total_count: 1, items: [{
        number: 9,
        title: 'Bug 9',
        html_url: 'https://github.com/paperclipai/example-repo/issues/9',
        repository_url: 'https://api.github.com/repos/paperclipai/example-repo',
        user: { login: 'reporter', type: 'User' },
        author_association: 'NONE',
        labels: [{ name: 'status: acknowledged' }]
      }] });
    }
    throw new Error(`Unexpected request: ${url.toString()}`);
  };
  const retry = () => harness.executeTool('retry_later', {
    repository: 'paperclipai/example-repo',
    issueNumber: 9,
    reason: 'sandbox run abc errored: PKIX path building failed'
  }, { companyId: 'company-1', projectId: '', agentId: 'agent-triage', runId: 'run-1' });

  try {
    await harness.runJob('wakes.backlog');
    await harness.runJob('wakes.backlog');
    assert.equal(invocations.length, 1, 'each issue is woken once');

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await retry();
      assert.ok(!result.error, String(result.error));
      assert.match(String(result.content), new RegExp(`retry ${attempt} of 3`));
      await harness.runJob('wakes.backlog');
      assert.equal(invocations.length, 1 + attempt, `retry ${attempt} wakes the agent again`);
    }

    const exhausted = await retry();
    assert.match(String(exhausted.content), /No retries left/);
    await harness.runJob('wakes.backlog');
    assert.equal(invocations.length, 4, 'no fourth retry');

    const otherAgent = await harness.executeTool('retry_later', { repository: 'paperclipai/example-repo', issueNumber: 9, reason: 'x' },
      { companyId: 'company-1', projectId: '', agentId: 'agent-reviewer', runId: 'run-2' });
    assert.match(String(otherAgent.error), /None of your routes has a backlog/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('requeue_for_agent wakes another route on an item that still matches it, once per item', async () => {
  const { harness, invocations } = await createGitHubWebhookHarness([
    { id: 'fix-validated-issue', event: 'issues', agentId: 'agent-engineer', repositories: ['paperclipai/example-repo'], handoffLabels: ['status: validated'], excludedLabels: ['status: in progress'] }
  ]);
  const labels: Record<number, string[]> = { 9: ['status: validated'], 10: ['status: validated', 'status: in progress'] };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_installation_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    const issue = /^\/repos\/paperclipai\/example-repo\/issues\/(\d+)$/.exec(url.pathname);
    if (issue) {
      const number = Number(issue[1]);
      return jsonResponse({ number, state: 'open', title: `Bug ${number}`, html_url: `https://github.com/paperclipai/example-repo/issues/${number}`,
        user: { login: 'reporter', type: 'User' }, author_association: 'NONE', labels: (labels[number] ?? []).map((name) => ({ name })) });
    }
    throw new Error(`Unexpected request: ${url.toString()}`);
  };
  const steward = { companyId: 'company-1', projectId: '', agentId: 'agent-steward', runId: 'run-1' };
  const requeue = (number: number, routeId = 'fix-validated-issue', run = steward) => harness.executeTool('requeue_for_agent', {
    repository: 'paperclipai/example-repo', number, routeId, reason: 'status: validated for 9 days and no pull request links it'
  }, run);
  try {
    const first = await requeue(9);
    assert.ok(!first.error, String(first.error));
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].agentId, 'agent-engineer');
    assert.match(invocations[0].prompt, /Requeued by the Steward because it stalled: status: validated for 9 days/);

    const again = await requeue(9);
    assert.match(String(again.content), /already requeued .* Hand it to a person/);
    assert.equal(invocations.length, 1, 'an item is requeued once per route');

    assert.match(String((await requeue(10)).error), /does not match route fix-validated-issue now \(excluded_label\)/);
    assert.match(String((await requeue(9, 'nope')).error), /No issues or ci_completed route/);
    assert.match(String((await requeue(9, 'fix-validated-issue', { ...steward, agentId: 'agent-engineer' })).error), /use retry_later/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the backlog job wakes a ci_completed route only for pull requests whose CI finished', async () => {
  const { harness, invocations } = await createGitHubWebhookHarness();
  const config = await harness.ctx.config.get('company-1') as Record<string, unknown>;
  const routes = (config.githubEventRoutesByCompanyId as Record<string, Array<Record<string, unknown>>>)['company-1'];
  routes[0] = { ...routes[0], repositories: ['paperclipai/*'], backlogPerDay: 5 };
  harness.setConfig(config);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_installation_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (url.pathname === '/search/issues') {
      assert.equal(url.searchParams.get('q'), 'org:paperclipai is:pr is:open draft:false -label:"risk-tier: t0"');
      return jsonResponse({ total_count: 2, items: [12, 11].map((number) => ({ number, repository_url: 'https://api.github.com/repos/paperclipai/example-repo' })) });
    }
    const pull = url.pathname.match(/^\/repos\/paperclipai\/example-repo\/pulls\/(\d+)$/);
    if (pull) {
      return jsonResponse({
        number: Number(pull[1]), state: 'open', draft: false, title: `PR ${pull[1]}`, html_url: `https://github.com/paperclipai/example-repo/pull/${pull[1]}`,
        user: { login: 'contributor', type: 'User' }, author_association: 'CONTRIBUTOR', labels: [], head: { sha: `sha${pull[1]}` }, base: { ref: 'main' }
      });
    }
    const checks = url.pathname.match(/^\/repos\/paperclipai\/example-repo\/commits\/sha(\d+)\/check-runs$/);
    if (checks) {
      const running = checks[1] === '11';
      return jsonResponse({ total_count: 1, check_runs: [{ name: 'build', status: running ? 'in_progress' : 'completed', conclusion: running ? null : 'success', app: { slug: 'github-actions' } }] });
    }
    throw new Error(`Unexpected request: ${url.toString()}`);
  };

  try {
    await harness.runJob('wakes.backlog');
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].agentId, 'agent-reviewer');
    assert.match(invocations[0].prompt, /^GitHub event: ci_completed\.completed[\s\S]*Pull request: #12 /);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sync_private_mirror fetches a listed private repository with a scoped token in the worker and returns only the path', async () => {
  const workerModule = await importFreshWorkerModule();
  plugin = workerModule.default;
  const setPrivateMirrorSyncerForTests = workerModule.setPrivateMirrorSyncerForTests as (syncer: unknown) => void;
  const { PrivateMirrorSyncer } = await import('../src/github-private-mirror.ts');
  const root = await mkdtemp(join(tmpdir(), 'private-mirrors-'));
  const gitCalls: Array<{ args: string[]; header?: string }> = [];
  setPrivateMirrorSyncerForTests(new PrivateMirrorSyncer(root, async (args, env) => {
    gitCalls.push({ args, header: env.GIT_CONFIG_VALUE_0 });
    if (args[0] === 'init') {
      await mkdir(args[3], { recursive: true });
      await writeFile(join(args[3], 'HEAD'), 'ref: refs/heads/main\n');
    }
  }));
  const { harness } = await createGitHubWebhookHarness([], {
    githubReadTokenRepositoriesByCompanyId: { 'company-1': ['paperclipai/Private-Repo', 'paperclipai/*'] }
  });
  const originalFetch = globalThis.fetch;
  const mints: unknown[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      mints.push(init?.body ? JSON.parse(String(init.body)) : undefined);
      return jsonResponse({ token: `ghs_scoped_${mints.length}`, expires_at: '2026-12-09T11:00:00Z' }, 201);
    }
    throw new Error(`Unexpected request: ${url.toString()}`);
  };
  const call = (repository: string) => harness.executeTool('sync_private_mirror', { repository, waitSeconds: 5 }, { companyId: 'company-1', projectId: '', agentId: 'agent-reviewer', runId: 'run-1' });

  try {
    const result = await call('paperclipai/private-repo');
    assert.ok(!result.error, String(result.error));
    const mirrorPath = join(root, 'paperclipai/private-repo.git');
    assert.deepEqual(result.data, { repository: 'paperclipai/private-repo', mirrorPath, status: 'ready', syncedAt: (result.data as { syncedAt: string }).syncedAt });
    assert.doesNotMatch(JSON.stringify(result), /ghs_|extraheader|basic /i, 'nothing token-like leaves the worker');
    assert.deepEqual(mints, [{ repositories: ['private-repo'], permissions: { contents: 'read' } }]);
    assert.deepEqual(gitCalls.map((entry) => entry.args.slice(0, 4)), [
      ['init', '--bare', '--quiet', `${mirrorPath}.building`],
      ['--git-dir', `${mirrorPath}.building`, 'remote', 'add'],
      ['--git-dir', `${mirrorPath}.building`, 'fetch', '--quiet']
    ]);
    assert.ok(gitCalls[2].args.includes('+refs/pull/*/head:refs/pull/*/head'));
    assert.equal(gitCalls[2].header, `AUTHORIZATION: basic ${Buffer.from('x-access-token:ghs_scoped_1').toString('base64')}`);
    assert.ok((await stat(join(mirrorPath, 'HEAD'))).isFile(), 'the finished mirror is moved into place');

    await call('paperclipai/private-repo');
    assert.deepEqual(gitCalls[3].args.slice(0, 3), ['--git-dir', mirrorPath, 'fetch'], 'later syncs fetch into the existing mirror');

    for (const repository of ['paperclipai/example-repo', 'other/private-repo']) {
      const refused = await call(repository);
      assert.match(String(refused.error), /not listed in githubReadTokenRepositoriesByCompanyId/);
    }
    assert.equal(mints.length, 2, 'unlisted repositories, wildcards included, get nothing');
  } finally {
    globalThis.fetch = originalFetch;
    setPrivateMirrorSyncerForTests(undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test('a slow private mirror sync answers syncing, keeps one fetch running and reports a failure', async () => {
  const { PrivateMirrorSyncer } = await import('../src/github-private-mirror.ts');
  const root = await mkdtemp(join(tmpdir(), 'private-mirrors-'));
  let release!: () => void;
  let fetches = 0;
  const syncer = new PrivateMirrorSyncer(root, async (args) => {
    if (args.includes('fetch')) {
      fetches += 1;
      await new Promise<void>((resolve) => { release = resolve; });
      throw new Error('fatal: repository not found');
    }
    if (args[0] === 'init') await mkdir(args[3], { recursive: true });
  });
  try {
    assert.equal((await syncer.sync('a/b', async () => 't', 0)).status, 'syncing');
    assert.equal((await syncer.sync('a/b', async () => 't', 0)).status, 'syncing');
    assert.equal(fetches, 1, 'a second call joins the running sync');
    release();
    const failed = await syncer.sync('a/b', async () => 't', 1);
    assert.equal(failed.status, 'failed');
    assert.match(String(failed.error), /repository not found/);
    await assert.rejects(syncer.sync('../x', async () => 't', 0), /owner\/repo/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('get_pull_request lists the App\'s own reviews, so an agent without local state knows what it reviewed', async () => {
  const { harness } = await createGitHubWebhookHarness();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(getRequestUrl(input));
    if (url.pathname === '/app/installations/186575759/access_tokens') {
      return jsonResponse({ token: 'ghs_installation_token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
    }
    if (url.pathname === '/graphql') {
      return graphqlResponse({ repository: { pullRequest: { number: 7, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null, reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, commits: { nodes: [] } } } });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7') {
      return jsonResponse({
        number: 7, title: 'Fix', body: '', html_url: 'https://github.com/paperclipai/example-repo/pull/7', state: 'open', draft: false, merged: false,
        mergeable: true, mergeable_state: 'clean', node_id: 'PR_node', user: { login: 'octocat' }, labels: [],
        head: { ref: 'fix', sha: 'b'.repeat(40), repo: { full_name: 'paperclipai/example-repo' } },
        base: { ref: 'main', repo: { full_name: 'paperclipai/example-repo' } }
      });
    }
    if (url.pathname === '/repos/paperclipai/example-repo/pulls/7/reviews') {
      return jsonResponse([
        { state: 'CHANGES_REQUESTED', commit_id: 'a'.repeat(40), submitted_at: '2026-12-09T10:00:00Z', body: 'Security review: 1 blocking', user: { login: 'Cliponaut[bot]', type: 'Bot' } },
        { state: 'APPROVED', commit_id: 'b'.repeat(40), user: { login: 'alice', type: 'User' } },
        { state: 'APPROVED', commit_id: 'b'.repeat(40), submitted_at: '2026-12-09T11:00:00Z', body: 'x'.repeat(300), user: { login: 'cliponaut[bot]', type: 'Bot' } }
      ]);
    }
    throw new Error(`Unexpected GitHub request: ${url.toString()}`);
  };
  try {
    const result = await harness.executeTool('get_pull_request', { repository: 'paperclipai/example-repo', pullRequestNumber: 7 }, { companyId: 'company-1', projectId: '' });
    assert.ok(!result.error, result.error);
    const { ownReviews } = (result.data as { pullRequest: { ownReviews: Array<{ state: string; commitId: string; bodyStart: string }> } }).pullRequest;
    assert.deepEqual(ownReviews.map((review) => [review.state, review.commitId]), [['CHANGES_REQUESTED', 'a'.repeat(40)], ['APPROVED', 'b'.repeat(40)]]);
    assert.equal(ownReviews[1].bodyStart.length, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('private mirrors live under PAPERCLIP_HOME, or the worker home itself, never <home>/.paperclip', async () => {
  const { getPrivateMirrorRoot } = await importFreshWorkerModule();
  assert.equal(getPrivateMirrorRoot({ PAPERCLIP_HOME: '/srv/paperclip' }, () => '/home/node'), '/srv/paperclip/.cache/github-private-mirrors');
  assert.equal(getPrivateMirrorRoot({}, () => '/paperclip'), '/paperclip/.cache/github-private-mirrors');
  assert.equal(getPrivateMirrorRoot({ PAPERCLIP_HOME: '  ' }, () => '/paperclip'), '/paperclip/.cache/github-private-mirrors');
});

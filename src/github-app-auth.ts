import { createPrivateKey, createSign } from 'node:crypto';

/**
 * GitHub App authentication: a company can act on GitHub as a GitHub App installation instead of
 * a saved personal token. The worker signs a short-lived app JWT with the App's private key and
 * exchanges it for an installation access token (valid for one hour), which it caches and reuses
 * until shortly before it expires. Everything the plugin does with that token is attributed to the
 * App's bot account (`<slug>[bot]`).
 */

export const GITHUB_API_BASE_URL = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
/** Refresh an installation token this long before GitHub says it expires. */
const INSTALLATION_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** GitHub rejects app JWTs that live longer than ten minutes; clock drift is absorbed by backdating `iat`. */
const APP_JWT_LIFETIME_SECONDS = 9 * 60;
const APP_JWT_BACKDATE_SECONDS = 60;

export interface GitHubAppCredentials {
  appId: string;
  privateKey: string;
  installationId: number;
}

export interface GitHubAppInstallationSummary {
  id: number;
  account: string;
  accountType: string;
  repositorySelection: string;
}

export interface GitHubAppDescription {
  appId: string;
  slug: string;
  name: string;
  login: string;
  installations: GitHubAppInstallationSummary[];
}

export interface GitHubInstallationToken {
  token: string;
  expiresAt: number;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function base64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

export function normalizeGitHubAppId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return String(value);
  }

  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return /^\d+$/.test(trimmed) && Number(trimmed) > 0 ? trimmed : undefined;
}

export function normalizeGitHubAppInstallationId(value: unknown): number | undefined {
  const normalized = normalizeGitHubAppId(value);
  return normalized ? Number(normalized) : undefined;
}

/**
 * Accepts the PEM exactly as GitHub downloads it, including keys pasted with escaped newlines,
 * and rejects anything that is not a usable RSA private key.
 */
export function normalizeGitHubAppPrivateKey(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trim();
  if (!normalized.includes('PRIVATE KEY-----')) {
    return undefined;
  }

  try {
    const key = createPrivateKey(normalized);
    return key.asymmetricKeyType === 'rsa' ? `${normalized}\n` : undefined;
  } catch {
    return undefined;
  }
}

export function getGitHubAppBotLogin(slug: string): string {
  return `${slug}[bot]`;
}

export function createGitHubAppJwt(appId: string, privateKey: string, nowMs: number = Date.now()): string {
  const nowSeconds = Math.floor(nowMs / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({
    iat: nowSeconds - APP_JWT_BACKDATE_SECONDS,
    exp: nowSeconds + APP_JWT_LIFETIME_SECONDS,
    iss: appId
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  signer.end();
  return `${header}.${payload}.${base64Url(signer.sign(privateKey))}`;
}

async function requestAsApp<T>(
  fetchImpl: FetchLike,
  appId: string,
  privateKey: string,
  path: string,
  init: { method?: string; body?: unknown } = {}
): Promise<T> {
  const response = await fetchImpl(`${GITHUB_API_BASE_URL}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${createGitHubAppJwt(appId, privateKey)}`,
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': 'paperclip-github-plugin',
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {})
  });

  if (!response.ok) {
    let message = '';
    try {
      const body = await response.json() as { message?: unknown };
      message = typeof body.message === 'string' ? body.message : '';
    } catch {
      message = '';
    }

    if (response.status === 401) {
      throw new Error('GitHub rejected the App credentials. Check the App ID and that the private key belongs to this App.');
    }

    if (response.status === 404 && path.includes('/installations/')) {
      throw new Error('GitHub could not find this App installation. Check that the App is still installed.');
    }

    throw new Error(`GitHub App request failed with status ${response.status}${message ? `: ${message}` : ''}.`);
  }

  return await response.json() as T;
}

/** Reads the App's identity and installations, used by the settings page to validate credentials. */
export async function describeGitHubApp(
  fetchImpl: FetchLike,
  appId: string,
  privateKey: string
): Promise<GitHubAppDescription> {
  const app = await requestAsApp<{ id?: unknown; slug?: unknown; name?: unknown }>(fetchImpl, appId, privateKey, '/app');
  const slug = typeof app.slug === 'string' ? app.slug : '';
  if (!slug) {
    throw new Error('GitHub did not return the App slug.');
  }

  const installations = await requestAsApp<Array<{
    id?: unknown;
    account?: { login?: unknown; type?: unknown } | null;
    repository_selection?: unknown;
  }>>(fetchImpl, appId, privateKey, '/app/installations?per_page=100');

  return {
    appId,
    slug,
    name: typeof app.name === 'string' ? app.name : slug,
    login: getGitHubAppBotLogin(slug),
    installations: installations
      .map((installation) => ({
        id: normalizeGitHubAppInstallationId(installation.id) ?? 0,
        account: typeof installation.account?.login === 'string' ? installation.account.login : '',
        accountType: typeof installation.account?.type === 'string' ? installation.account.type : '',
        repositorySelection: typeof installation.repository_selection === 'string' ? installation.repository_selection : ''
      }))
      .filter((installation) => installation.id > 0)
  };
}

/**
 * Narrows an installation token to some of the installation's repositories and fewer permissions
 * than the App has, for a token that leaves the worker.
 */
export interface GitHubInstallationTokenScope {
  /** Repository names, without the owner. */
  repositories: string[];
  permissions: Record<string, 'read' | 'write'>;
}

export async function createGitHubInstallationToken(
  fetchImpl: FetchLike,
  credentials: GitHubAppCredentials,
  scope?: GitHubInstallationTokenScope
): Promise<GitHubInstallationToken> {
  const response = await requestAsApp<{ token?: unknown; expires_at?: unknown }>(
    fetchImpl,
    credentials.appId,
    credentials.privateKey,
    `/app/installations/${credentials.installationId}/access_tokens`,
    { method: 'POST', ...(scope ? { body: { repositories: scope.repositories, permissions: scope.permissions } } : {}) }
  );
  const token = typeof response.token === 'string' ? response.token : '';
  const expiresAt = typeof response.expires_at === 'string' ? Date.parse(response.expires_at) : Number.NaN;
  if (!token || !Number.isFinite(expiresAt)) {
    throw new Error('GitHub did not return an installation access token.');
  }

  return { token, expiresAt };
}

/**
 * Caches one installation token per App installation. Concurrent callers share a single in-flight
 * request, and a token is replaced once it is within the refresh margin of its expiry.
 */
export class GitHubInstallationTokenCache {
  private readonly tokens = new Map<string, GitHubInstallationToken>();
  private readonly pending = new Map<string, Promise<GitHubInstallationToken>>();

  constructor(
    private readonly fetchImpl: FetchLike,
    private readonly now: () => number = Date.now
  ) {}

  async getToken(credentials: GitHubAppCredentials): Promise<string> {
    const key = `${credentials.appId}:${credentials.installationId}`;
    const cached = this.tokens.get(key);
    if (cached && cached.expiresAt - INSTALLATION_TOKEN_REFRESH_MARGIN_MS > this.now()) {
      return cached.token;
    }

    let request = this.pending.get(key);
    if (!request) {
      request = createGitHubInstallationToken(this.fetchImpl, credentials).finally(() => {
        this.pending.delete(key);
      });
      this.pending.set(key, request);
    }

    const minted = await request;
    this.tokens.set(key, minted);
    return minted.token;
  }

  clear(): void {
    this.tokens.clear();
  }
}

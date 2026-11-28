/**
 * Paperclip 2026.831 binds plugin secret refs only when plugin config stores them as the shared
 * `{ type: "secret_ref", secretId, version? }` binding, and the worker can only resolve bound refs.
 * Older releases mirrored bare secret-id strings; the helpers below accept both shapes and always
 * write bindings so a re-save upgrades legacy rows.
 */
export interface PluginSecretRefBinding {
  type: 'secret_ref';
  secretId: string;
  version?: number | 'latest';
}

export type PluginConfigSecretRefInput = string | PluginSecretRefBinding;
export type PluginConfigBoardTokenRefs = Record<string, PluginSecretRefBinding>;
export type PluginConfigGitHubTokenRefs = Record<string, PluginSecretRefBinding>;

export interface PluginConfigGitHubApp {
  appId: string;
  installationId: number;
  slug?: string;
}

export type PluginConfigGitHubApps = Record<string, PluginConfigGitHubApp>;

/** Event routes as saved; the worker and the settings page validate them with github-webhooks.ts. */
export type PluginConfigGitHubEventRoutes = Record<string, unknown[]>;

export interface GitHubSyncPluginConfig extends Record<string, unknown> {
  githubAppsByCompanyId?: PluginConfigGitHubApps;
  githubAppPrivateKeyRefs?: PluginConfigGitHubTokenRefs;
  githubWebhookSecretRefs?: PluginConfigGitHubTokenRefs;
  githubEventRoutesByCompanyId?: PluginConfigGitHubEventRoutes;
  githubTokenRefs?: PluginConfigGitHubTokenRefs;
  paperclipBoardApiTokenRefs?: PluginConfigBoardTokenRefs;
  paperclipApiBaseUrl?: string;
}

export interface GitHubSyncPluginConfigPatch extends Record<string, unknown> {
  /** A `null` value removes that company's App configuration. */
  githubAppsByCompanyId?: Record<string, PluginConfigGitHubApp | null>;
  /** A `null` value removes that company's App private key ref. */
  githubAppPrivateKeyRefs?: Record<string, PluginConfigSecretRefInput | null>;
  /** A `null` value removes that company's webhook secret ref. */
  githubWebhookSecretRefs?: Record<string, PluginConfigSecretRefInput | null>;
  /** A `null` value (or an empty list) removes that company's event routes. */
  githubEventRoutesByCompanyId?: Record<string, unknown[] | null>;
  githubTokenRefs?: Record<string, PluginConfigSecretRefInput>;
  paperclipBoardApiTokenRefs?: Record<string, PluginConfigSecretRefInput>;
  paperclipApiBaseUrl?: string;
}

function normalizeOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isPluginSecretRefBinding(value: unknown): value is PluginSecretRefBinding {
  return (
    isPlainRecord(value)
    && value.type === 'secret_ref'
    && typeof value.secretId === 'string'
    && Boolean(value.secretId.trim())
  );
}

export function normalizePluginSecretRefBinding(value: unknown): PluginSecretRefBinding | undefined {
  if (isPluginSecretRefBinding(value)) {
    const version = value.version;
    return {
      type: 'secret_ref',
      secretId: value.secretId.trim(),
      ...(version === 'latest' || (typeof version === 'number' && Number.isInteger(version) && version > 0)
        ? { version }
        : {})
    };
  }

  const secretId = normalizeOptionalString(value);
  return secretId ? { type: 'secret_ref', secretId } : undefined;
}

export function normalizePaperclipApiBaseUrl(value: unknown): string | undefined {
  const normalizedValue = normalizeOptionalString(value);
  if (!normalizedValue) {
    return undefined;
  }

  try {
    return new URL(normalizedValue).origin;
  } catch {
    return undefined;
  }
}

function normalizeCompanySecretRefMap(value: unknown): Record<string, PluginSecretRefBinding> | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }

  const entries = Object.entries(value)
    .map(([companyId, secretRef]) => {
      const normalizedCompanyId = normalizeOptionalString(companyId);
      const normalizedSecretRef = normalizePluginSecretRefBinding(secretRef);
      return normalizedCompanyId && normalizedSecretRef
        ? [normalizedCompanyId, normalizedSecretRef] as const
        : null;
    })
    .filter((entry): entry is readonly [string, PluginSecretRefBinding] => Boolean(entry));

  if (entries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(entries);
}

/**
 * Reports whether a raw plugin config row still stores any secret ref in the legacy bare
 * secret-id string shape. Such rows normalize to the same `{ type: "secret_ref" }` bindings a
 * patch produces, so callers must not skip a write based on normalized equality alone: the host
 * only binds (and the worker only resolves) refs stored as binding objects.
 */
export function hasLegacyPluginSecretRefs(value: unknown): boolean {
  if (!isPlainRecord(value)) {
    return false;
  }

  return [value.githubTokenRefs, value.paperclipBoardApiTokenRefs, value.githubAppPrivateKeyRefs, value.githubWebhookSecretRefs].some((refs) =>
    isPlainRecord(refs)
    && Object.values(refs).some((secretRef) => !isPluginSecretRefBinding(secretRef) && Boolean(normalizeOptionalString(secretRef)))
  );
}

export function normalizePluginConfigBoardTokenRefs(value: unknown): PluginConfigBoardTokenRefs | undefined {
  return normalizeCompanySecretRefMap(value);
}

export function normalizePluginConfigGitHubTokenRefs(value: unknown): PluginConfigGitHubTokenRefs | undefined {
  return normalizeCompanySecretRefMap(value);
}

function normalizePositiveInteger(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }

  const normalized = normalizeOptionalString(value);
  return normalized && /^\d+$/.test(normalized) && Number(normalized) > 0 ? Number(normalized) : undefined;
}

export function normalizePluginConfigGitHubApp(value: unknown): PluginConfigGitHubApp | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }

  const appId = normalizePositiveInteger(value.appId);
  const installationId = normalizePositiveInteger(value.installationId);
  const slug = normalizeOptionalString(value.slug);
  return appId && installationId
    ? { appId: String(appId), installationId, ...(slug ? { slug } : {}) }
    : undefined;
}

export function normalizePluginConfigGitHubApps(value: unknown): PluginConfigGitHubApps | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }

  const entries = Object.entries(value)
    .map(([companyId, app]) => {
      const normalizedCompanyId = normalizeOptionalString(companyId);
      const normalizedApp = normalizePluginConfigGitHubApp(app);
      return normalizedCompanyId && normalizedApp ? [normalizedCompanyId, normalizedApp] as const : null;
    })
    .filter((entry): entry is readonly [string, PluginConfigGitHubApp] => Boolean(entry));

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Merges a per-company map patch into the current map: a company key with `null` removes that
 * company's entry, any other value replaces it, and companies absent from the patch are kept.
 */
function mergeCompanyMap<T>(
  current: Record<string, T> | undefined,
  patch: Record<string, unknown> | undefined,
  normalizeEntry: (value: unknown) => T | undefined
): Record<string, T> | undefined {
  const merged: Record<string, T> = { ...(current ?? {}) };
  for (const [companyId, value] of Object.entries(patch ?? {})) {
    const normalizedCompanyId = normalizeOptionalString(companyId);
    if (!normalizedCompanyId) {
      continue;
    }

    const normalizedValue = value === null ? undefined : normalizeEntry(value);
    if (normalizedValue === undefined) {
      delete merged[normalizedCompanyId];
    } else {
      merged[normalizedCompanyId] = normalizedValue;
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function normalizeEventRouteList(value: unknown): unknown[] | undefined {
  return Array.isArray(value) && value.length > 0 ? value.filter((entry) => isPlainRecord(entry)) : undefined;
}

function normalizePluginConfigGitHubEventRoutes(value: unknown): PluginConfigGitHubEventRoutes | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }

  const entries = Object.entries(value)
    .map(([companyId, routes]) => {
      const normalizedCompanyId = companyId.trim();
      const normalizedRoutes = normalizeEventRouteList(routes);
      return normalizedCompanyId && normalizedRoutes && normalizedRoutes.length > 0
        ? [normalizedCompanyId, normalizedRoutes] as const
        : null;
    })
    .filter((entry): entry is readonly [string, unknown[]] => entry !== null);

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function normalizePluginConfig(value: unknown): GitHubSyncPluginConfig {
  if (!isPlainRecord(value)) {
    return {};
  }

  const record = { ...value };
  const githubTokenRefs = normalizePluginConfigGitHubTokenRefs(record.githubTokenRefs);
  const paperclipBoardApiTokenRefs = normalizePluginConfigBoardTokenRefs(record.paperclipBoardApiTokenRefs);
  const paperclipApiBaseUrl = normalizePaperclipApiBaseUrl(record.paperclipApiBaseUrl);
  const githubAppsByCompanyId = normalizePluginConfigGitHubApps(record.githubAppsByCompanyId);
  const githubAppPrivateKeyRefs = normalizeCompanySecretRefMap(record.githubAppPrivateKeyRefs);
  const githubWebhookSecretRefs = normalizeCompanySecretRefMap(record.githubWebhookSecretRefs);
  const githubEventRoutesByCompanyId = normalizePluginConfigGitHubEventRoutes(record.githubEventRoutesByCompanyId);

  if (githubWebhookSecretRefs) {
    record.githubWebhookSecretRefs = githubWebhookSecretRefs;
  } else {
    delete record.githubWebhookSecretRefs;
  }

  if (githubEventRoutesByCompanyId) {
    record.githubEventRoutesByCompanyId = githubEventRoutesByCompanyId;
  } else {
    delete record.githubEventRoutesByCompanyId;
  }

  if (githubAppsByCompanyId) {
    record.githubAppsByCompanyId = githubAppsByCompanyId;
  } else {
    delete record.githubAppsByCompanyId;
  }

  if (githubAppPrivateKeyRefs) {
    record.githubAppPrivateKeyRefs = githubAppPrivateKeyRefs;
  } else {
    delete record.githubAppPrivateKeyRefs;
  }

  if (githubTokenRefs) {
    record.githubTokenRefs = githubTokenRefs;
  } else {
    delete record.githubTokenRefs;
  }

  if (paperclipBoardApiTokenRefs) {
    record.paperclipBoardApiTokenRefs = paperclipBoardApiTokenRefs;
  } else {
    delete record.paperclipBoardApiTokenRefs;
  }

  if (paperclipApiBaseUrl) {
    record.paperclipApiBaseUrl = paperclipApiBaseUrl;
  } else {
    delete record.paperclipApiBaseUrl;
  }

  return record as GitHubSyncPluginConfig;
}

export function resolvePaperclipApiBaseUrlForPluginAction(value: unknown, fallbackOrigin?: unknown): string | undefined {
  return normalizePluginConfig(value).paperclipApiBaseUrl ?? normalizePaperclipApiBaseUrl(fallbackOrigin);
}

export function mergePluginConfig(
  currentValue: unknown,
  patch: GitHubSyncPluginConfigPatch
): GitHubSyncPluginConfig {
  const current = normalizePluginConfig(currentValue);
  const currentGitHubTokenRefs = normalizePluginConfigGitHubTokenRefs(current.githubTokenRefs);
  const patchGitHubTokenRefs = normalizePluginConfigGitHubTokenRefs(patch.githubTokenRefs);
  const currentBoardTokenRefs = normalizePluginConfigBoardTokenRefs(current.paperclipBoardApiTokenRefs);
  const patchBoardTokenRefs = normalizePluginConfigBoardTokenRefs(patch.paperclipBoardApiTokenRefs);
  const {
    githubAppsByCompanyId: patchGitHubApps,
    githubAppPrivateKeyRefs: patchGitHubAppKeyRefs,
    githubWebhookSecretRefs: patchWebhookSecretRefs,
    githubEventRoutesByCompanyId: patchEventRoutes,
    ...restPatch
  } = patch;
  const next = normalizePluginConfig({
    ...current,
    ...restPatch
  });

  const mergedGitHubApps = mergeCompanyMap(
    normalizePluginConfigGitHubApps(current.githubAppsByCompanyId),
    patchGitHubApps,
    normalizePluginConfigGitHubApp
  );
  if (mergedGitHubApps) {
    next.githubAppsByCompanyId = mergedGitHubApps;
  } else {
    delete next.githubAppsByCompanyId;
  }

  const mergedGitHubAppKeyRefs = mergeCompanyMap(
    normalizeCompanySecretRefMap(current.githubAppPrivateKeyRefs),
    patchGitHubAppKeyRefs,
    normalizePluginSecretRefBinding
  );
  if (mergedGitHubAppKeyRefs) {
    next.githubAppPrivateKeyRefs = mergedGitHubAppKeyRefs;
  } else {
    delete next.githubAppPrivateKeyRefs;
  }

  const mergedWebhookSecretRefs = mergeCompanyMap(
    normalizeCompanySecretRefMap(current.githubWebhookSecretRefs),
    patchWebhookSecretRefs,
    normalizePluginSecretRefBinding
  );
  if (mergedWebhookSecretRefs) {
    next.githubWebhookSecretRefs = mergedWebhookSecretRefs;
  } else {
    delete next.githubWebhookSecretRefs;
  }

  const mergedEventRoutes = mergeCompanyMap(
    normalizePluginConfigGitHubEventRoutes(current.githubEventRoutesByCompanyId),
    patchEventRoutes,
    normalizeEventRouteList
  );
  if (mergedEventRoutes) {
    next.githubEventRoutesByCompanyId = mergedEventRoutes;
  } else {
    delete next.githubEventRoutesByCompanyId;
  }

  if ('githubTokenRefs' in patch) {
    const mergedGitHubTokenRefs = {
      ...(currentGitHubTokenRefs ?? {}),
      ...(patchGitHubTokenRefs ?? {})
    };

    if (Object.keys(mergedGitHubTokenRefs).length > 0) {
      next.githubTokenRefs = mergedGitHubTokenRefs;
    } else {
      delete next.githubTokenRefs;
    }
  } else if (currentGitHubTokenRefs) {
    next.githubTokenRefs = currentGitHubTokenRefs;
  }

  if ('paperclipBoardApiTokenRefs' in patch) {
    const mergedBoardTokenRefs = {
      ...(currentBoardTokenRefs ?? {}),
      ...(patchBoardTokenRefs ?? {})
    };

    if (Object.keys(mergedBoardTokenRefs).length > 0) {
      next.paperclipBoardApiTokenRefs = mergedBoardTokenRefs;
    } else {
      delete next.paperclipBoardApiTokenRefs;
    }
  } else if (currentBoardTokenRefs) {
    next.paperclipBoardApiTokenRefs = currentBoardTokenRefs;
  }

  return next;
}

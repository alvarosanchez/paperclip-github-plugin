

export interface CompanySecretSummary {
  id: string;
  name: string;
  /** Paperclip secret lifecycle status: `active`, `disabled`, `archived` or `deleted`. */
  status?: string;
}

export interface PaperclipJsonRequest {
  url: string;
  init?: RequestInit;
}

export type PaperclipJsonFetcher = <T>(url: string, init?: RequestInit) => Promise<T>;

export function buildCompanySecretListRequest(companyId: string): PaperclipJsonRequest {
  return {
    url: `/api/companies/${encodeURIComponent(companyId)}/secrets`
  };
}

export function buildCompanySecretCreateRequest(
  companyId: string,
  name: string,
  value: string
): PaperclipJsonRequest {
  return {
    url: `/api/companies/${encodeURIComponent(companyId)}/secrets`,
    init: {
      method: 'POST',
      body: JSON.stringify({
        name,
        value
      })
    }
  };
}

export function buildCompanySecretRotateRequest(secretId: string, value: string): PaperclipJsonRequest {
  return {
    url: `/api/secrets/${encodeURIComponent(secretId)}/rotate`,
    init: {
      method: 'POST',
      body: JSON.stringify({
        value
      })
    }
  };
}

/**
 * Match an existing company secret by name.
 *
 * GitHub Sync's own secrets are created by this UI with a generated lowercase name, so matching
 * them case-insensitively avoids duplicating a row that an older release wrote with different
 * casing. The host's `GITHUB_TOKEN` probe compares names with a plain SQL equality, so that one
 * must be matched exactly: rotating a `github_token` row would leave the host probe unsatisfied.
 */
export function findCompanySecretByName(
  secrets: ReadonlyArray<CompanySecretSummary>,
  name: string,
  options: { caseSensitive?: boolean } = {}
): CompanySecretSummary | null {
  const caseSensitive = options.caseSensitive === true;
  // The host compares the stored name byte for byte, so the exact branch must not trim either
  // side: a row stored as `GITHUB_TOKEN ` is a different secret as far as the host probe is
  // concerned, and rotating it would leave the probe unsatisfied.
  const expectedName = caseSensitive ? name : name.trim().toLowerCase();
  return secrets.find((secret) => {
    if (typeof secret?.name !== 'string') {
      return false;
    }

    const candidate = caseSensitive ? secret.name : secret.name.trim().toLowerCase();
    return candidate === expectedName;
  }) ?? null;
}

export async function resolveOrCreateCompanySecret(
  fetchJson: PaperclipJsonFetcher,
  companyId: string,
  name: string,
  value: string,
  options: { caseSensitive?: boolean } = {}
): Promise<CompanySecretSummary> {
  const listRequest = buildCompanySecretListRequest(companyId);
  const existingSecrets = await fetchJson<Array<CompanySecretSummary>>(listRequest.url, listRequest.init);
  const existing = findCompanySecretByName(Array.isArray(existingSecrets) ? existingSecrets : [], name, options);

  if (existing) {
    const rotateRequest = buildCompanySecretRotateRequest(existing.id, value);
    return fetchJson<CompanySecretSummary>(rotateRequest.url, rotateRequest.init);
  }

  const createRequest = buildCompanySecretCreateRequest(companyId, name, value);
  return fetchJson<CompanySecretSummary>(createRequest.url, createRequest.init);
}

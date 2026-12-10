/**
 * GitHub rate limits, shared by every Octokit the worker creates for one App installation.
 *
 * The plugin's agents, webhooks and jobs all spend one installation budget (about 11.5k REST calls
 * an hour for an organization installation). When GitHub says the budget is spent, the gate pauses
 * that installation until the reset: requests in the meantime fail at once, without a call, with
 * an error that carries the reset time, so callers can report or defer the work instead of
 * spending more calls. Short waits (a secondary limit's retry-after) are slept through instead.
 */

export const GITHUB_REVIEW_DEFERRED_JOB_KEY = 'review.deferred';
export const GITHUB_REVIEW_DEFERRED_SCHEDULE = '*/5 * * * *';

/** The longest wait a request sleeps through before it is retried; longer waits fail it. */
export const GITHUB_RATE_LIMIT_MAX_WAIT_MS = 20_000;
/** How often the remaining budget is logged per installation and resource, when it is not low. */
const STATUS_LOG_INTERVAL_MS = 15 * 60_000;
/** How often a low budget is logged per installation and resource. */
const LOW_LOG_INTERVAL_MS = 60_000;
/** Below this share of the limit, the remaining budget is logged as low. */
const LOW_SHARE = 0.1;

export interface GitHubRateLimitSnapshot {
  resource: string;
  limit: number;
  remaining: number;
  used?: number;
  /** Epoch milliseconds when the window resets. */
  resetAt: number;
  observedAt: number;
}

export interface GitHubRateLimitLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

/**
 * Thrown in place of a request while an installation is paused. It looks like Octokit's
 * RequestError for a spent primary limit (status 429, x-ratelimit-remaining 0 and
 * x-ratelimit-reset), so code that recognises GitHub's own answer recognises this one too.
 */
export class GitHubRateLimitPausedError extends Error {
  readonly status = 429;
  readonly response: { status: number; headers: Record<string, string>; data: { message: string } };

  constructor(readonly resetAt: number, readonly resource?: string) {
    const message = `GitHub API rate limit reached for this installation; it resets at ${new Date(resetAt).toISOString()}.`;
    super(message);
    this.name = 'GitHubRateLimitPausedError';
    this.response = {
      status: 429,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': String(Math.ceil(resetAt / 1_000)),
        ...(resource ? { 'x-ratelimit-resource': resource } : {})
      },
      data: { message }
    };
  }
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const value = (headers as Record<string, unknown>)[name] ?? (headers as Record<string, unknown>)[name.toLowerCase()];
  if (typeof value === 'string') {
    return value;
  }
  return typeof value === 'number' ? String(value) : undefined;
}

/** The rate limit headers of a response, or undefined when it has none (such as a raw download). */
export function readGitHubRateLimitSnapshot(headers: unknown, now = Date.now()): GitHubRateLimitSnapshot | undefined {
  const limit = Number(readHeader(headers, 'x-ratelimit-limit'));
  const remaining = Number(readHeader(headers, 'x-ratelimit-remaining'));
  const reset = Number(readHeader(headers, 'x-ratelimit-reset'));
  if (!Number.isFinite(limit) || !Number.isFinite(remaining) || !Number.isFinite(reset) || limit <= 0) {
    return undefined;
  }
  const used = Number(readHeader(headers, 'x-ratelimit-used'));
  return {
    resource: readHeader(headers, 'x-ratelimit-resource')?.trim().toLowerCase() || 'core',
    limit,
    remaining,
    ...(Number.isFinite(used) ? { used } : {}),
    resetAt: reset * 1_000,
    observedAt: now
  };
}

/**
 * Pauses per installation (or per company, which has one installation), remembers the last budget
 * seen per resource and logs it. One gate is shared by the whole worker.
 */
export class GitHubRateLimitGate {
  private readonly pauses = new Map<string, { until: number; resource?: string }>();
  private readonly snapshots = new Map<string, GitHubRateLimitSnapshot>();
  private readonly lastLogged = new Map<string, number>();
  private readonly hitCounts = new Map<string, number>();

  constructor(private readonly clock: () => number = Date.now) {}

  /** Pauses the installation until `until` (epoch ms); an earlier pause never shortens a later one. */
  pause(key: string, until: number, resource?: string): void {
    const current = this.pauses.get(key);
    if (!current || current.until < until) {
      this.pauses.set(key, { until, ...(resource ? { resource } : {}) });
    }
    this.hitCounts.set(key, (this.hitCounts.get(key) ?? 0) + 1);
  }

  /** The pause of the installation, while it lasts. */
  pausedUntil(key: string): { until: number; resource?: string } | undefined {
    const pause = this.pauses.get(key);
    if (pause && pause.until <= this.clock()) {
      this.pauses.delete(key);
      return undefined;
    }
    return pause;
  }

  /** How many times the installation hit a limit since the worker started; jobs compare it before and after a run. */
  hits(key: string): number {
    return this.hitCounts.get(key) ?? 0;
  }

  snapshot(key: string, resource = 'core'): GitHubRateLimitSnapshot | undefined {
    return this.snapshots.get(`${key}|${resource}`);
  }

  /**
   * Records the budget a response reports. A spent budget pauses the installation until its reset.
   * The budget is logged every 15 minutes, and every minute while it is below a tenth of the limit.
   */
  observe(key: string, headers: unknown, logger: GitHubRateLimitLogger, meta: Record<string, unknown> = {}): GitHubRateLimitSnapshot | undefined {
    const now = this.clock();
    const snapshot = readGitHubRateLimitSnapshot(headers, now);
    if (!snapshot) {
      return undefined;
    }
    const snapshotKey = `${key}|${snapshot.resource}`;
    this.snapshots.set(snapshotKey, snapshot);
    if (snapshot.remaining <= 0 && snapshot.resetAt > now) {
      this.pause(key, snapshot.resetAt, snapshot.resource);
    }
    const low = snapshot.remaining < snapshot.limit * LOW_SHARE;
    const last = this.lastLogged.get(snapshotKey) ?? 0;
    if (now - last >= (low ? LOW_LOG_INTERVAL_MS : STATUS_LOG_INTERVAL_MS)) {
      this.lastLogged.set(snapshotKey, now);
      const details = {
        ...meta,
        resource: snapshot.resource,
        limit: snapshot.limit,
        remaining: snapshot.remaining,
        ...(snapshot.used !== undefined ? { used: snapshot.used } : {}),
        resetAt: new Date(snapshot.resetAt).toISOString()
      };
      if (low) {
        logger.warn('GitHub rate limit is low.', details);
      } else {
        logger.info('GitHub rate limit status.', details);
      }
    }
    return snapshot;
  }
}

/** The worker-wide gate. */
export const githubRateLimitGate = new GitHubRateLimitGate();

/**
 * The reset time a risk-tier.py run reports when GitHub's rate limit stopped it, or undefined when
 * it did not. The script prints "GitHub API rate limit reached (HTTP 403); it resets at
 * 2026-12-10T12:00:00Z" when it gives up; older scripts only fail with GitHub's own "rate limit"
 * answer, which pauses for the fallback.
 */
export function readGitHubScriptRateLimit(exitCode: number, stderr: string, now = Date.now(), fallbackMs = 5 * 60_000): number | undefined {
  if (exitCode === 0) {
    return undefined;
  }
  const match = /GitHub API rate limit reached \(HTTP \d+\); it resets at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)/.exec(stderr);
  if (match) {
    const resetAt = Date.parse(match[1]!);
    if (Number.isFinite(resetAt)) {
      return Math.max(resetAt, now + 1_000);
    }
  }
  return /HTTP Error (403|429): rate limit/i.test(stderr) || /secondary rate limit/i.test(stderr) ? now + fallbackMs : undefined;
}

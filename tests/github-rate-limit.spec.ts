import { strict as assert } from 'node:assert';
import test from 'node:test';

import {
  GitHubRateLimitGate,
  GitHubRateLimitPausedError,
  githubRateLimitGate,
  readGitHubRateLimitSnapshot,
  readGitHubScriptRateLimit
} from '../src/github-rate-limit.ts';
import { createGitHubOctokit } from '../src/worker.ts';

function logger() {
  const lines: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
  return {
    lines,
    info: (message: string, meta?: Record<string, unknown>) => { lines.push({ level: 'info', message, meta }); },
    warn: (message: string, meta?: Record<string, unknown>) => { lines.push({ level: 'warn', message, meta }); },
    error: (message: string, meta?: Record<string, unknown>) => { lines.push({ level: 'error', message, meta }); },
    debug: () => undefined
  };
}

function budget(remaining: number, resetSeconds: number, limit = 11500): Record<string, string> {
  return {
    'x-ratelimit-limit': String(limit),
    'x-ratelimit-remaining': String(remaining),
    'x-ratelimit-reset': String(resetSeconds),
    'x-ratelimit-used': String(limit - remaining),
    'x-ratelimit-resource': 'core'
  };
}

test('the gate records the budget, logs it sparingly and pauses when it is spent', () => {
  let now = 1_000_000;
  const gate = new GitHubRateLimitGate(() => now);
  const log = logger();
  gate.observe('c', budget(9000, 2000), log);
  gate.observe('c', budget(8999, 2000), log);
  assert.deepEqual(log.lines.map((line) => [line.level, line.message, line.meta?.remaining]), [['info', 'GitHub rate limit status.', 9000]]);
  assert.equal(gate.snapshot('c')?.remaining, 8999);

  now += 60_000;
  gate.observe('c', budget(100, 2000), log);
  assert.equal(log.lines.at(-1)?.level, 'warn');
  assert.equal(log.lines.at(-1)?.meta?.remaining, 100);
  assert.equal(gate.pausedUntil('c'), undefined);

  gate.observe('c', budget(0, 2000), log);
  assert.equal(gate.pausedUntil('c')?.until, 2_000_000);
  assert.equal(gate.hits('c'), 1);
  assert.equal(gate.pausedUntil('other'), undefined);
  now = 2_000_000;
  assert.equal(gate.pausedUntil('c'), undefined);
});

test('a later pause is never shortened, and responses without budget headers are ignored', () => {
  const gate = new GitHubRateLimitGate(() => 0);
  gate.pause('c', 5_000);
  gate.pause('c', 3_000);
  assert.equal(gate.pausedUntil('c')?.until, 5_000);
  assert.equal(readGitHubRateLimitSnapshot({}), undefined);
  assert.equal(gate.observe('c', {}, logger()), undefined);
});

test('the paused error looks like GitHub\'s answer for a spent budget', () => {
  const error = new GitHubRateLimitPausedError(1_800_000_000_000, 'core');
  assert.equal(error.status, 429);
  assert.equal(error.response.headers['x-ratelimit-remaining'], '0');
  assert.equal(error.response.headers['x-ratelimit-reset'], '1800000000');
  assert.match(error.message, /rate limit reached/);
});

test('a script run stopped by the rate limit gives its reset time', () => {
  const now = Date.parse('2026-12-10T11:00:00Z');
  assert.equal(readGitHubScriptRateLimit(0, 'GitHub API rate limit reached (HTTP 403); it resets at 2026-12-10T12:00:00Z', now), undefined);
  assert.equal(readGitHubScriptRateLimit(1, 'Traceback ...\nGitHubRateLimited: GitHub API rate limit reached (HTTP 403); it resets at 2026-12-10T12:00:00Z', now),
    Date.parse('2026-12-10T12:00:00Z'));
  assert.equal(readGitHubScriptRateLimit(1, 'urllib.error.HTTPError: HTTP Error 403: rate limit exceeded', now), now + 5 * 60_000);
  assert.equal(readGitHubScriptRateLimit(1, 'urllib.error.HTTPError: HTTP Error 403: Forbidden', now), undefined);
});

function response(status: number, headers: Record<string, string>, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

test('a spent installation budget pauses every Octokit of the company until the reset, without calls', async () => {
  const companyId = 'company-paused';
  const reset = Math.ceil(Date.now() / 1_000) + 3_600;
  const calls: string[] = [];
  const fetchStub = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return response(403, budget(0, reset), { message: 'API rate limit exceeded for installation ID 1.' });
  }) as typeof fetch;
  const log = logger();
  const octokit = createGitHubOctokit({ logger: log } as never, 'token', { companyId }, fetchStub);
  await assert.rejects(octokit.request('GET /repos/{owner}/{repo}', { owner: 'o', repo: 'r' }), (error: unknown) =>
    (error as { status?: number }).status === 403);
  assert.equal(calls.length, 1);
  assert.ok((githubRateLimitGate.pausedUntil(companyId)?.until ?? 0) >= reset * 1_000);
  assert.ok(log.lines.some((line) => line.message === 'GitHub rate limit hit; pausing until it resets.'));

  const other = createGitHubOctokit({ logger: log } as never, 'token', { companyId }, fetchStub);
  await assert.rejects(other.request('GET /repos/{owner}/{repo}', { owner: 'o', repo: 'r' }), GitHubRateLimitPausedError);
  assert.equal(calls.length, 1);
});

test('a short secondary limit is waited out and retried', async () => {
  const companyId = 'company-secondary';
  let calls = 0;
  const fetchStub = (async () => {
    calls += 1;
    return calls === 1
      ? response(429, { 'retry-after': '1' }, { message: 'You have exceeded a secondary rate limit.' })
      : response(200, budget(5000, Math.ceil(Date.now() / 1_000) + 3_600), { ok: true });
  }) as typeof fetch;
  const log = logger();
  const octokit = createGitHubOctokit({ logger: log } as never, 'token', { companyId }, fetchStub);
  const answer = await octokit.request('GET /repos/{owner}/{repo}', { owner: 'o', repo: 'r' });
  assert.deepEqual(answer.data, { ok: true });
  assert.equal(calls, 2);
  assert.ok(log.lines.some((line) => line.message === 'GitHub rate limit hit; retrying after the wait.'));
  assert.ok(log.lines.some((line) => line.message === 'GitHub rate limit status.' && line.meta?.remaining === 5000));
});

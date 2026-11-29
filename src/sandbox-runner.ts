/**
 * Client for the build sandbox runner: a small service next to the Paperclip host that runs Gradle
 * tasks for one commit of a GitHub repository in a fresh, network-restricted sandbox and reports
 * the result. Agents never get a shell on it; they name a commit, tasks and test filters, and these
 * checks keep everything else out of the request.
 */

export const SANDBOX_MAX_TASKS = 8;
export const SANDBOX_MAX_TESTS = 8;
/**
 * Paperclip ends a plugin tool call after 30 seconds, so a call waits at most 20 seconds for the
 * run and the runner's answer, leaving room for queuing the run first. Agents poll with
 * get_sandbox_run until the run finishes.
 */
export const SANDBOX_MAX_WAIT_SECONDS = 20;

const TASK_PATTERN = /^[A-Za-z0-9:_-]{1,200}$/;
const TEST_PATTERN = /^[A-Za-z0-9_.*$#-]{1,300}$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

export interface SandboxRunRequest {
  repository: string;
  ref: string;
  tasks: string[];
  tests: string[];
}

export interface SandboxRunResult {
  runId: string;
  status: string;
  exitCode?: number | null;
  durationSec?: number | null;
  failedTests?: unknown[];
  logTail?: string;
}

export interface SandboxRunnerConfig {
  url: string;
  token: string;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function stringList(value: unknown, field: string, pattern: RegExp, max: number, required: boolean): string[] {
  if (value === undefined && !required) {
    return [];
  }
  if (!Array.isArray(value) || (required && value.length === 0)) {
    throw new Error(`${field} must list ${required ? 'at least one' : 'zero or more'} entries.`);
  }
  if (value.length > max) {
    throw new Error(`${field} takes at most ${max} entries.`);
  }
  return value.map((entry, index) => {
    const text = typeof entry === 'string' ? entry.trim() : '';
    if (!pattern.test(text) || text.startsWith('-')) {
      throw new Error(`${field}[${index}] must match ${pattern.source} and must not start with "-".`);
    }
    return text;
  });
}

/** Validates the tasks and test filters of a run; the commit is resolved separately. */
export function normalizeSandboxRunInput(input: { tasks?: unknown; tests?: unknown }): { tasks: string[]; tests: string[] } {
  return {
    tasks: stringList(input.tasks, 'tasks', TASK_PATTERN, SANDBOX_MAX_TASKS, true),
    tests: stringList(input.tests, 'tests', TEST_PATTERN, SANDBOX_MAX_TESTS, false)
  };
}

export function isFullCommitSha(value: string): boolean {
  return SHA_PATTERN.test(value);
}

export function normalizeSandboxWait(value: unknown): number {
  if (value === undefined || value === null) {
    return SANDBOX_MAX_WAIT_SECONDS;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > SANDBOX_MAX_WAIT_SECONDS) {
    throw new Error(`waitSeconds must be a whole number from 0 to ${SANDBOX_MAX_WAIT_SECONDS}.`);
  }
  return value;
}

export function normalizeSandboxRunnerUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString().replace(/\/+$/, '') : undefined;
  } catch {
    return undefined;
  }
}

async function call(fetcher: FetchLike, runner: SandboxRunnerConfig, path: string, init: RequestInit, timeoutMs: number): Promise<SandboxRunResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetcher(`${runner.url}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${runner.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      signal: controller.signal
    });
  } catch (error) {
    throw new Error(`The build sandbox runner could not be reached: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  if (!response.ok) {
    const message = body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error
      : text.slice(0, 500);
    throw new Error(`The build sandbox runner answered ${response.status}${message ? `: ${message}` : ''}`);
  }
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  if (typeof record.runId !== 'string' || !RUN_ID_PATTERN.test(record.runId)) {
    throw new Error('The build sandbox runner returned no run id.');
  }
  return record as unknown as SandboxRunResult;
}

/** Fetches a run, waiting up to waitSeconds for it to finish. */
export function getSandboxRun(fetcher: FetchLike, runner: SandboxRunnerConfig, runId: string, waitSeconds: number): Promise<SandboxRunResult> {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error('runId is not a sandbox run id.');
  }
  return call(fetcher, runner, `/runs/${encodeURIComponent(runId)}?wait=${waitSeconds}`, { method: 'GET' }, (waitSeconds + 5) * 1000);
}

/** Queues a run, then waits up to waitSeconds for it to finish. */
export async function startSandboxRun(
  fetcher: FetchLike,
  runner: SandboxRunnerConfig,
  request: SandboxRunRequest,
  waitSeconds: number
): Promise<SandboxRunResult> {
  if (!isFullCommitSha(request.ref)) {
    throw new Error('ref must be a full commit SHA.');
  }
  const started = await call(fetcher, runner, '/runs', { method: 'POST', body: JSON.stringify(request) }, 5_000);
  return waitSeconds > 0 ? getSandboxRun(fetcher, runner, started.runId, waitSeconds) : started;
}

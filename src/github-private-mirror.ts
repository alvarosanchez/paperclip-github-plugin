/**
 * Read-only mirrors of private repositories, kept by the worker so that a review script can read a
 * private repository without any token leaving the worker. Paperclip's tool gateway redacts
 * credentials from tool results, so the worker fetches with the App's token itself and agents
 * only get the mirror's path, which their sandbox mounts read-only.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Paperclip ends a tool call after 30 seconds; a call waits at most this long for a sync. */
export const PRIVATE_MIRROR_MAX_WAIT_SECONDS = 20;
const FETCH_TIMEOUT_MS = 30 * 60 * 1000;
const REPOSITORY_PATTERN = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;

export type PrivateMirrorStatus = 'ready' | 'syncing' | 'failed';

export interface PrivateMirrorState {
  repository: string;
  mirrorPath: string;
  status: PrivateMirrorStatus;
  startedAt?: string;
  syncedAt?: string;
  error?: string;
}

export type RunGit = (args: string[], env: NodeJS.ProcessEnv) => Promise<void>;

export const runGit: RunGit = (args, env) => new Promise((resolve, reject) => {
  execFile('git', args, { env, timeout: FETCH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (error, _stdout, stderr) => {
    if (error) {
      reject(new Error(`git ${args.filter((arg) => !arg.startsWith('http')).slice(-4).join(' ')} failed: ${String(stderr || error.message).trim().slice(0, 500)}`));
      return;
    }
    resolve();
  });
});

/** Sends the token as a header on every request to github.com, without a command line or config file holding it. */
export function gitAuthEnvironment(token: string): NodeJS.ProcessEnv {
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
  };
}

export function getPrivateMirrorPath(root: string, repository: string): string {
  const normalized = repository.trim().toLowerCase();
  if (!REPOSITORY_PATTERN.test(normalized) || normalized.split('/').some((part) => part === '.' || part === '..')) {
    throw new Error('repository must be owner/repo.');
  }
  return join(root, `${normalized}.git`);
}

/**
 * Keeps one sync per repository in flight. A sync fetches every branch, every pull request head and
 * the tags, so one mirror serves every pull request of the repository and its backports.
 */
export class PrivateMirrorSyncer {
  private readonly states = new Map<string, PrivateMirrorState>();
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    private readonly root: string,
    private readonly git: RunGit = runGit,
    private readonly now: () => Date = () => new Date()
  ) {}

  state(repository: string): PrivateMirrorState | undefined {
    return this.states.get(repository.toLowerCase());
  }

  /** Starts a sync unless one is running, then waits up to waitSeconds for it. */
  async sync(repository: string, token: () => Promise<string>, waitSeconds: number): Promise<PrivateMirrorState> {
    const key = repository.toLowerCase();
    const mirrorPath = getPrivateMirrorPath(this.root, key);
    let running = this.pending.get(key);
    if (!running) {
      const previous = this.states.get(key);
      this.states.set(key, {
        repository: key,
        mirrorPath,
        status: 'syncing',
        startedAt: this.now().toISOString(),
        ...(previous?.syncedAt ? { syncedAt: previous.syncedAt } : {})
      });
      running = this.fetch(key, mirrorPath, token)
        .then(() => {
          this.states.set(key, { repository: key, mirrorPath, status: 'ready', syncedAt: this.now().toISOString() });
        })
        .catch((error: unknown) => {
          const previous = this.states.get(key);
          this.states.set(key, {
            repository: key,
            mirrorPath,
            status: 'failed',
            error: error instanceof Error ? error.message : String(error),
            ...(previous?.syncedAt ? { syncedAt: previous.syncedAt } : {})
          });
        })
        .finally(() => {
          this.pending.delete(key);
        });
      this.pending.set(key, running);
    }
    const wait = Math.max(0, Math.min(PRIVATE_MIRROR_MAX_WAIT_SECONDS, waitSeconds));
    await Promise.race([running, new Promise((resolve) => setTimeout(resolve, wait * 1000))]);
    return this.states.get(key)!;
  }

  private async fetch(repository: string, mirrorPath: string, token: () => Promise<string>): Promise<void> {
    const env = { ...process.env, ...gitAuthEnvironment(await token()) };
    if (!existsSync(join(mirrorPath, 'HEAD'))) {
      // Build the first mirror next to its final place, so a reader never sees a half-made one.
      const building = `${mirrorPath}.building`;
      await rm(building, { recursive: true, force: true });
      await mkdir(dirname(mirrorPath), { recursive: true });
      await this.git(['init', '--bare', '--quiet', building], env);
      await this.git(['--git-dir', building, 'remote', 'add', 'origin', `https://github.com/${repository}.git`], env);
      await this.fetchInto(building, env);
      await rename(building, mirrorPath);
      return;
    }
    await this.fetchInto(mirrorPath, env);
  }

  private async fetchInto(gitDir: string, env: NodeJS.ProcessEnv): Promise<void> {
    await this.git([
      '--git-dir', gitDir, 'fetch', '--quiet', '--prune', '--force', 'origin',
      '+refs/heads/*:refs/heads/*',
      '+refs/pull/*/head:refs/pull/*/head',
      '+refs/tags/*:refs/tags/*'
    ], env);
  }
}

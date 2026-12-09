/**
 * Paperclip 2026.1202+ (paperclipai/paperclip#20411) rejects a worker→host call that carries no
 * host-issued invocation while any agent-originated invocation (an agent calling one of our tools)
 * is in flight. Webhook and job handlers run without an invocation, so their host calls fail with
 * "Missing or unknown invocation scope" (JSON-RPC -32005) whenever they overlap an agent tool call,
 * and GitHub never redelivers the dropped webhook. The overlap ends when the tool call returns, so
 * these calls are retried with a short backoff instead of failing the whole handler.
 */

export const INVOCATION_SCOPE_DENIED_CODE = -32005;

/** Delays between attempts; the last retry starts about 14 s after the first call. */
export const INVOCATION_SCOPE_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000, 6000];

/** Context namespaces left untouched: they register handlers or log, and never hit the scope gate. */
const PASSTHROUGH_KEYS = new Set<PropertyKey>(['logger', 'tools', 'data', 'actions', 'jobs', 'events', 'webhooks']);

export function isInvocationScopeDenied(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const record = error as { code?: unknown; message?: unknown };
  if (record.code === INVOCATION_SCOPE_DENIED_CODE || record.code === 'INVOCATION_SCOPE_DENIED') {
    return true;
  }
  return typeof record.message === 'string' && /invocation scope/i.test(record.message);
}

interface RetryOptions {
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (details: { method: string; attempt: number; delayMs: number }) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => {
  setTimeout(resolve, ms);
});

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return Boolean(value) && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * Wraps the plugin context so every asynchronous host call that the host refuses for a missing
 * invocation scope is retried. Synchronous members (registrations, the logger) are returned as is.
 */
export function withInvocationScopeRetry<T extends object>(ctx: T, options: RetryOptions = {}): T {
  const delays = options.delaysMs ?? INVOCATION_SCOPE_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  const cache = new WeakMap<object, unknown>();

  const callWithRetry = (fn: (...args: unknown[]) => unknown, thisArg: unknown, args: unknown[], method: string) => {
    const first = fn.apply(thisArg, args);
    if (!isThenable(first)) {
      return first;
    }
    return (async () => {
      let pending: PromiseLike<unknown> = first;
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await pending;
        } catch (error) {
          if (!isInvocationScopeDenied(error) || attempt >= delays.length) {
            throw error;
          }
          const delayMs = delays[attempt]!;
          options.onRetry?.({ method, attempt: attempt + 1, delayMs });
          await sleep(delayMs);
          pending = Promise.resolve(fn.apply(thisArg, args));
        }
      }
    })();
  };

  const wrap = (target: object, path: string, depth: number): unknown => {
    const cached = cache.get(target);
    if (cached) {
      return cached;
    }
    const proxy = new Proxy(target, {
      get(obj, prop, receiver) {
        const value = Reflect.get(obj, prop, receiver);
        if (typeof prop === 'symbol' || (depth === 0 && PASSTHROUGH_KEYS.has(prop))) {
          return value;
        }
        const method = path ? `${path}.${prop}` : prop;
        if (typeof value === 'function') {
          return (...args: unknown[]) => callWithRetry(value as (...a: unknown[]) => unknown, obj, args, method);
        }
        if (value && typeof value === 'object' && !Array.isArray(value) && depth < 2) {
          return wrap(value, method, depth + 1);
        }
        return value;
      }
    });
    cache.set(target, proxy);
    return proxy;
  };

  return wrap(ctx, '', 0) as T;
}

import { strict as assert } from 'node:assert';
import test from 'node:test';

import { isInvocationScopeDenied, withInvocationScopeRetry } from '../src/invocation-scope-retry.ts';

const denied = () => Object.assign(new Error('Missing or unknown invocation scope'), { code: -32005 });
const noSleep = async () => {};

test('a host call refused for a missing invocation scope is retried until it succeeds', async () => {
  let calls = 0;
  const ctx = withInvocationScopeRetry({
    state: {
      async get(key: string) {
        calls += 1;
        if (calls < 3) throw denied();
        return `value:${key}`;
      }
    }
  }, { sleep: noSleep });

  assert.equal(await ctx.state.get('k'), 'value:k');
  assert.equal(calls, 3);
});

test('retries stop after the last delay and the refusal is rethrown', async () => {
  let calls = 0;
  const ctx = withInvocationScopeRetry({
    issues: { async list() { calls += 1; throw denied(); } }
  }, { sleep: noSleep, delaysMs: [1, 1] });

  await assert.rejects(() => ctx.issues.list(), /invocation scope/);
  assert.equal(calls, 3);
});

test('other errors are not retried', async () => {
  let calls = 0;
  const ctx = withInvocationScopeRetry({
    config: { async get() { calls += 1; throw new Error('boom'); } }
  }, { sleep: noSleep });

  await assert.rejects(() => ctx.config.get(), /boom/);
  assert.equal(calls, 1);
});

test('synchronous members and registrations are returned unchanged', () => {
  const registered: string[] = [];
  const logger = { info() {} };
  const ctx = withInvocationScopeRetry({
    logger,
    data: { register(key: string) { registered.push(key); } },
    companies: { count() { return 2; } }
  }, { sleep: noSleep });

  assert.equal(ctx.logger, logger);
  ctx.data.register('x');
  assert.deepEqual(registered, ['x']);
  assert.equal(ctx.companies.count(), 2);
});

test('the refusal is recognised by code or by message', () => {
  assert.equal(isInvocationScopeDenied({ code: -32005, message: 'x' }), true);
  assert.equal(isInvocationScopeDenied(new Error('the worker referenced a missing, expired, or unknown invocation scope')), true);
  assert.equal(isInvocationScopeDenied(new Error('nope')), false);
  assert.equal(isInvocationScopeDenied(undefined), false);
});

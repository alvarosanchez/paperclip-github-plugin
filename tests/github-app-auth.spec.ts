import { strict as assert } from 'node:assert';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import {
  createGitHubAppJwt,
  describeGitHubApp,
  GitHubInstallationTokenCache,
  normalizeGitHubAppId,
  normalizeGitHubAppPrivateKey,
  type FetchLike
} from '../src/github-app-auth.ts';
import { selectGitHubAppInstallation } from '../src/ui/index.tsx';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_KEY_PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('createGitHubAppJwt signs an RS256 token GitHub accepts: issuer, backdated iat, under ten minutes', () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  const jwt = createGitHubAppJwt('5956191', PRIVATE_KEY_PEM, now);
  const [header, payload, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });

  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { iat: number; exp: number; iss: string };
  assert.equal(claims.iss, '5956191');
  assert.equal(claims.iat, now / 1000 - 60);
  assert.ok(claims.exp - claims.iat <= 600);
  assert.ok(claims.exp > now / 1000);

  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${header}.${payload}`);
  assert.ok(verifier.verify(createPublicKey(PRIVATE_KEY_PEM), Buffer.from(signature, 'base64url')));
});

test('normalizeGitHubAppPrivateKey accepts pasted keys with escaped newlines and rejects anything else', () => {
  assert.equal(normalizeGitHubAppPrivateKey(PRIVATE_KEY_PEM), `${PRIVATE_KEY_PEM.trim()}\n`);
  assert.equal(normalizeGitHubAppPrivateKey(PRIVATE_KEY_PEM.trim().replace(/\n/g, '\\n')), `${PRIVATE_KEY_PEM.trim()}\n`);
  assert.equal(normalizeGitHubAppPrivateKey('ghp_not_a_key'), undefined);
  assert.equal(normalizeGitHubAppPrivateKey('-----BEGIN RSA PRIVATE KEY-----\nnope\n-----END RSA PRIVATE KEY-----'), undefined);
  const { privateKey: ecKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.equal(normalizeGitHubAppPrivateKey(ecKey.export({ type: 'pkcs8', format: 'pem' }).toString()), undefined);
});

test('normalizeGitHubAppId accepts numeric ids only', () => {
  assert.equal(normalizeGitHubAppId(' 5956191 '), '5956191');
  assert.equal(normalizeGitHubAppId(5956191), '5956191');
  assert.equal(normalizeGitHubAppId('cliponaut'), undefined);
  assert.equal(normalizeGitHubAppId(0), undefined);
});

test('GitHubInstallationTokenCache mints once, shares concurrent requests and refreshes near expiry', async () => {
  let now = Date.parse('2026-11-28T12:00:00Z');
  let minted = 0;
  const fetchImpl: FetchLike = async (url, init) => {
    assert.equal(url, 'https://api.github.com/app/installations/186575759/access_tokens');
    assert.equal(init?.method, 'POST');
    minted += 1;
    return jsonResponse({ token: `ghs_${minted}`, expires_at: new Date(now + 60 * 60 * 1000).toISOString() }, 201);
  };
  const cache = new GitHubInstallationTokenCache(fetchImpl, () => now);
  const credentials = { appId: '5956191', installationId: 186575759, privateKey: PRIVATE_KEY_PEM };

  const [first, second] = await Promise.all([cache.getToken(credentials), cache.getToken(credentials)]);
  assert.equal(first, 'ghs_1');
  assert.equal(second, 'ghs_1');
  assert.equal(minted, 1);

  now += 50 * 60 * 1000;
  assert.equal(await cache.getToken(credentials), 'ghs_1');

  now += 6 * 60 * 1000;
  assert.equal(await cache.getToken(credentials), 'ghs_2');
  assert.equal(minted, 2);
});

test('describeGitHubApp returns the bot login and installations, and explains rejected credentials', async () => {
  const fetchImpl: FetchLike = async (url) => {
    if (url === 'https://api.github.com/app') {
      return jsonResponse({ id: 5956191, slug: 'cliponaut', name: 'Cliponaut' });
    }
    if (url === 'https://api.github.com/app/installations?per_page=100') {
      return jsonResponse([
        { id: 186575759, account: { login: 'micronaut-projects', type: 'Organization' }, repository_selection: 'all' }
      ]);
    }
    throw new Error(`Unexpected request ${url}`);
  };

  assert.deepEqual(await describeGitHubApp(fetchImpl, '5956191', PRIVATE_KEY_PEM), {
    appId: '5956191',
    slug: 'cliponaut',
    name: 'Cliponaut',
    login: 'cliponaut[bot]',
    installations: [
      { id: 186575759, account: 'micronaut-projects', accountType: 'Organization', repositorySelection: 'all' }
    ]
  });

  await assert.rejects(
    describeGitHubApp(async () => jsonResponse({ message: 'A JSON web token could not be decoded' }, 401), '1', PRIVATE_KEY_PEM),
    /private key belongs to this App/
  );
});

test('selectGitHubAppInstallation picks the only installation or the one for the named account', () => {
  const organization = { id: 1, account: 'micronaut-projects', accountType: 'Organization', repositorySelection: 'all' };
  const personal = { id: 2, account: 'alvarosanchez', accountType: 'User', repositorySelection: 'selected' };

  assert.equal(selectGitHubAppInstallation([personal], ''), personal);
  assert.equal(selectGitHubAppInstallation([personal, organization], 'Micronaut-Projects'), organization);
  assert.throws(() => selectGitHubAppInstallation([], ''), /not installed/);
  assert.throws(() => selectGitHubAppInstallation([personal, organization], ''), /installed on alvarosanchez, micronaut-projects/);
  assert.throws(() => selectGitHubAppInstallation([personal], 'micronaut-projects'), /not installed on micronaut-projects/);
});

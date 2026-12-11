import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { compareVersions, nextPatch, planRelease } from '../scripts/release-version.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../scripts/release-version.mjs', import.meta.url));

test('defaults to the next patch after the newest of package.json, tag and npm', () => {
  assert.deepEqual(
    planRelease({ packageVersion: '0.49.0', latestTag: 'v0.52.0', npmVersion: '0.51.0' }),
    { releaseVersion: '0.52.1', nextVersion: '0.52.2', baseline: '0.52.0' }
  );
  assert.equal(planRelease({ packageVersion: '0.53.0', npmVersion: '0.53.1' }).releaseVersion, '0.53.2');
});

test('nextVersion in package.json plans a minor or major release', () => {
  assert.deepEqual(
    planRelease({ packageVersion: '0.52.0', nextVersion: '0.53.0', latestTag: 'v0.52.0' }),
    { releaseVersion: '0.53.0', nextVersion: '0.53.1', baseline: '0.52.0' }
  );
  assert.equal(planRelease({ packageVersion: '0.52.0', nextVersion: '1.0.0' }).releaseVersion, '1.0.0');
});

test('a requested version wins over nextVersion', () => {
  assert.equal(
    planRelease({ requested: 'v0.60.0', packageVersion: '0.52.0', nextVersion: '0.53.0' }).releaseVersion,
    '0.60.0'
  );
});

test('refuses a version that is not newer than the latest release', () => {
  assert.throws(
    () => planRelease({ packageVersion: '0.52.0', nextVersion: '0.52.0', npmVersion: '0.52.0' }),
    /not newer than the latest release 0\.52\.0/
  );
  assert.throws(
    () => planRelease({ requested: '0.51.9', packageVersion: '0.50.0', latestTag: 'v0.52.0' }),
    /not newer/
  );
  assert.throws(() => planRelease({ requested: 'banana', packageVersion: '0.52.0' }), /not a SemVer version/);
});

test('version helpers', () => {
  assert.equal(nextPatch('1.2.3'), '1.2.4');
  assert.equal(nextPatch('1.3.0-rc.1'), '1.3.0');
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0-rc.2', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0-rc.10', '1.0.0-rc.9'), 1);
});

test('the script stamps version and nextVersion into package.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'release-version-'));
  try {
    await writeFile(join(dir, 'package.json'), `${JSON.stringify({ name: 'x', version: '0.52.0', nextVersion: '0.53.0' }, null, 2)}\n`);
    const output = join(dir, 'github-output');
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT, '--latest-tag', 'v0.52.0', '--npm-version', '0.52.0'], {
      cwd: dir,
      env: { ...process.env, GITHUB_OUTPUT: output }
    });
    assert.equal(stdout.trim(), '0.53.0');
    const stamped = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    assert.equal(stamped.version, '0.53.0');
    assert.equal(stamped.nextVersion, '0.53.1');
    assert.equal(await readFile(output, 'utf8'), 'version=0.53.0\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

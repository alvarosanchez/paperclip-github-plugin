import { execFile } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const RELEASE_UNDER_TEST = '2026.831.1';
const PNPM_ACTION_SETUP_SHA_PATTERN = '[0-9a-f]{40}';

test('build script reports missing local dependencies clearly when node_modules is absent', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'paperclip-github-plugin-build-no-deps-'));

  try {
    await cp(new URL('../scripts', import.meta.url), join(tempDir, 'scripts'), { recursive: true });
    await writeFile(join(tempDir, 'package.json'), JSON.stringify({
      name: 'paperclip-github-plugin-test-fixture',
      version: '0.0.0-test',
      type: 'module'
    }, null, 2));

    let failure = null;

    try {
      await execFileAsync(process.execPath, [join(tempDir, 'scripts/build.mjs')], {
        cwd: tempDir
      });
    } catch (error) {
      failure = error;
    }

    assert.ok(failure, 'expected build.mjs to fail without installed dependencies');
    const output = `${failure?.stdout ?? ''}\n${failure?.stderr ?? ''}`;

    assert.match(output, /Missing build dependency "esbuild"/);
    assert.match(output, /Run `pnpm install`/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('plugin SDK dependency targets the current Paperclip release', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

  assert.equal(packageJson.dependencies?.['@paperclipai/plugin-sdk'], `^${RELEASE_UNDER_TEST}`);
});

test('GitHub workflows let packageManager select the pnpm version', async () => {
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const ciWorkflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const releaseWorkflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const pnpmWorkspace = await readFile(new URL('../pnpm-workspace.yaml', import.meta.url), 'utf8');

  assert.match(packageJson.packageManager, /^pnpm@\d+\.\d+\.\d+$/);
  assert.match(ciWorkflow, new RegExp(`pnpm/action-setup@${PNPM_ACTION_SETUP_SHA_PATTERN} # v6`));
  assert.match(releaseWorkflow, new RegExp(`pnpm/action-setup@${PNPM_ACTION_SETUP_SHA_PATTERN} # v6`));
  assert.doesNotMatch(ciWorkflow, /pnpm\/action-setup@[\s\S]*?with:[\s\S]*?\n\s*version:\s/);
  assert.doesNotMatch(releaseWorkflow, /pnpm\/action-setup@[\s\S]*?with:[\s\S]*?\n\s*version:\s/);
  assert.match(pnpmWorkspace, /^allowBuilds:\n  esbuild: true\n/);
  assert.match(pnpmWorkspace, /minimumReleaseAgeExclude:\n  - '@paperclipai\/plugin-sdk@2026\.831\.1'\n  - '@paperclipai\/shared@2026\.831\.1'\n?$/);
});

test('documents and enforces the Paperclip 2026.831 company-scoped boundary', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const spec = await readFile(new URL('../SPEC.md', import.meta.url), 'utf8');
  const manifestSource = await readFile(new URL('../src/manifest.ts', import.meta.url), 'utf8');
  const workerSource = await readFile(new URL('../src/worker.ts', import.meta.url), 'utf8');

  assert.match(readme, /"type": "secret_ref"/);
  assert.match(readme, /tool gateway/i);
  assert.match(spec, /MUST NOT create, update or sync Paperclip issues or projects/);
  assert.match(spec, /MUST NOT read instance-wide config/);
  assert.match(spec, /no strict host-version gate/);
  assert.match(workerSource, /multiCompanyConfig:\s*true/);
  assert.match(workerSource, /async onConfigChanged\(/);
  assert.doesNotMatch(workerSource, /async onHealth\(/);
  assert.doesNotMatch(workerSource, /ctx\.issues\.|ctx\.projects\.|ctx\.jobs\./, 'the worker no longer touches Paperclip issues, projects or jobs');
  assert.doesNotMatch(manifestSource, /minimumHostVersion|minimumPaperclipVersion/);
  assert.doesNotMatch(manifestSource, /external\.objects\.|commentAnnotation|watchdog/i);
});

#!/usr/bin/env node
// Works out the version an automatic release publishes and stamps it into package.json.
//
// The release version is, in order:
//   1. the version passed as the first argument (manual run of the release workflow),
//   2. package.json `nextVersion`, which a pull request sets to plan a minor or major release,
//   3. the next patch after the newest of package.json `version`, the newest SemVer tag and the
//      version on npm.
// It must be newer than all three. package.json then gets `version` = the release and
// `nextVersion` = the patch after it.
//
// Usage: node scripts/release-version.mjs [version] [--latest-tag <v>] [--npm-version <v>] [--dry-run]
// Writes `version=<v>` to $GITHUB_OUTPUT when set, and prints the version.

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parseVersion(raw) {
  const match = String(raw ?? '').trim().match(SEMVER);
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? '',
    text: `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ''}`
  };
}

function requireVersion(raw, what) {
  const version = parseVersion(raw);
  if (!version) {
    throw new Error(`${what} "${raw}" is not a SemVer version such as 1.2.3.`);
  }
  return version;
}

export function compareVersions(left, right) {
  const a = typeof left === 'string' ? requireVersion(left, 'Version') : left;
  const b = typeof right === 'string' ? requireVersion(right, 'Version') : right;
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) {
      return Math.sign(a[field] - b[field]);
    }
  }
  if (a.prerelease === b.prerelease) {
    return 0;
  }
  if (!a.prerelease) {
    return 1;
  }
  if (!b.prerelease) {
    return -1;
  }
  return Math.sign(a.prerelease.localeCompare(b.prerelease, 'en', { numeric: true }));
}

export function nextPatch(raw) {
  const version = requireVersion(raw, 'Version');
  // A prerelease such as 1.2.0-rc.1 is followed by 1.2.0 itself.
  if (version.prerelease) {
    return `${version.major}.${version.minor}.${version.patch}`;
  }
  return `${version.major}.${version.minor}.${version.patch + 1}`;
}

/**
 * @param {{ requested?: string, packageVersion: string, nextVersion?: string, latestTag?: string, npmVersion?: string }} input
 * @returns {{ releaseVersion: string, nextVersion: string, baseline: string }}
 */
export function planRelease({ requested, packageVersion, nextVersion, latestTag, npmVersion }) {
  const candidates = [packageVersion, latestTag, npmVersion]
    .map((value) => parseVersion(value))
    .filter(Boolean);
  if (candidates.length === 0) {
    throw new Error('No current version found in package.json, tags or npm.');
  }
  const baseline = candidates.reduce((max, value) => (compareVersions(value, max) > 0 ? value : max)).text;

  let releaseVersion;
  let source;
  if (requested && requested.trim()) {
    releaseVersion = requireVersion(requested, 'Requested version').text;
    source = 'requested version';
  } else if (nextVersion && nextVersion.trim()) {
    releaseVersion = requireVersion(nextVersion, 'package.json nextVersion').text;
    source = 'package.json nextVersion';
  } else {
    releaseVersion = nextPatch(baseline);
    source = 'next patch';
  }

  if (compareVersions(releaseVersion, baseline) <= 0) {
    throw new Error(
      `The ${source} ${releaseVersion} is not newer than the latest release ${baseline}. `
      + 'Set package.json nextVersion (or the workflow input) to a newer version.'
    );
  }

  return { releaseVersion, nextVersion: nextPatch(releaseVersion), baseline };
}

function latestSemverTag(cwd) {
  try {
    const out = execFileSync('git', ['tag', '--list', '--sort=-v:refname'], { cwd, encoding: 'utf8' });
    return out.split(/\r?\n/).map((line) => line.trim()).find((tag) => parseVersion(tag)) ?? '';
  } catch {
    return '';
  }
}

function publishedNpmVersion(name, cwd) {
  try {
    return execFileSync('npm', ['view', name, 'version'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function parseArgs(argv) {
  const options = { requested: '', latestTag: undefined, npmVersion: undefined, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--latest-tag') {
      options.latestTag = argv[++index] ?? '';
    } else if (arg === '--npm-version') {
      options.npmVersion = argv[++index] ?? '';
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (!options.requested) {
      options.requested = arg;
    } else {
      throw new Error(`Unexpected argument "${arg}".`);
    }
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const cwd = process.cwd();
  const packagePath = resolve(cwd, 'package.json');
  const packageJson = JSON.parse(readFileSync(packagePath, 'utf8'));

  const plan = planRelease({
    requested: options.requested,
    packageVersion: packageJson.version,
    nextVersion: packageJson.nextVersion,
    latestTag: options.latestTag ?? latestSemverTag(cwd),
    npmVersion: options.npmVersion ?? publishedNpmVersion(packageJson.name, cwd)
  });

  if (!options.dryRun) {
    packageJson.version = plan.releaseVersion;
    packageJson.nextVersion = plan.nextVersion;
    writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
  }

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `version=${plan.releaseVersion}\n`);
  }
  process.stdout.write(`${plan.releaseVersion}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

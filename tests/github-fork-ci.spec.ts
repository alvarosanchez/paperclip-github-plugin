import { strict as assert } from 'node:assert';
import test from 'node:test';

import { explainForkCiRisk } from '../src/github-fork-ci.ts';

const source = (filename: string, lines = 10) => ({ filename, status: 'modified', additions: lines, deletions: 0, patch: '@@ -1 +1 @@' });

test('a fork pull request that only changes sources and tests passes the gate', () => {
  assert.deepEqual(explainForkCiRisk([
    source('serde-api/src/main/java/io/micronaut/serde/Foo.java'),
    source('serde-jackson/src/test/groovy/io/micronaut/serde/FooSpec.groovy'),
    source('src/main/docs/guide/foo.adoc'),
    { filename: 'serde-api/src/main/java/io/micronaut/serde/Old.java', status: 'removed', additions: 0, deletions: 40 }
  ]), []);
});

test('the gate refuses CI, build, wrapper, script and binary changes, including renames away from them', () => {
  for (const [file, reason] of [
    ['.github/workflows/gradle.yml', /CI definitions/],
    ['.github/dependabot.yml', /CI definitions/],
    ['build.gradle', /Gradle build script/],
    ['serde-api/build.gradle.kts', /Gradle build script/],
    ['settings.gradle.kts', /Gradle build script/],
    ['gradle/libs.versions.toml', /wrapper or version catalog/],
    ['gradle/wrapper/gradle-wrapper.properties', /wrapper or version catalog/],
    ['gradlew', /wrapper script/],
    ['buildSrc/src/main/groovy/Conventions.groovy', /build logic/],
    ['gradle.properties', /gradle\.properties/],
    ['scripts/release.sh', /script or binary/],
    ['libs/helper.jar', /script or binary/]
  ] as const) {
    const reasons = explainForkCiRisk([source(file)]);
    assert.ok(reasons.some((entry) => reason.test(entry)), `${file}: ${reasons.join('; ')}`);
  }
  const renamed = explainForkCiRisk([{ filename: 'docs/notes.md', previous_filename: '.github/workflows/ci.yml', status: 'renamed', additions: 0, deletions: 0 }]);
  assert.ok(renamed.some((entry) => /CI definitions/.test(entry)));
});

test('the gate refuses binary files, too many files and too many lines', () => {
  assert.ok(explainForkCiRisk([{ filename: 'src/test/resources/data.dat', status: 'added', additions: 0, deletions: 0 }]).some((entry) => /without a readable diff/.test(entry)));
  assert.ok(explainForkCiRisk([source('a/Foo.java')], 101).some((entry) => /more than 100 files/.test(entry)));
  assert.ok(explainForkCiRisk([source('a/Foo.java', 2001)]).some((entry) => /more than 2000 lines/.test(entry)));
});

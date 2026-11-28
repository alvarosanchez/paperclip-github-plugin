import { strict as assert } from 'node:assert';
import test from 'node:test';

import {
  buildAgentMemoryEntry,
  getAgentMemoryKey,
  normalizeAgentMemoryRepository,
  readAgentMemoryEntry,
  recallAgentMemories,
  type AgentMemoryEntry
} from '../src/agent-memory.ts';

function note(repository: string, topic: string, content: string, updatedAt: string, tags: string[] = []): AgentMemoryEntry {
  return { companyId: 'company-1', repository, topic, content, tags, updatedAt };
}

test('agent memory notes are normalized and keyed by repository and topic', () => {
  const entry = buildAgentMemoryEntry('company-1', {
    repository: 'https://github.com/Micronaut-Projects/micronaut-core.git',
    topic: '  Flaky   test: HttpClientSpec ',
    content: ' Retries once on CI. ',
    tags: ['CI', 'ci', ' review ']
  }, { agentId: 'agent-1', now: new Date('2026-11-28T10:00:00Z') });

  assert.deepEqual(entry, {
    companyId: 'company-1',
    repository: 'micronaut-projects/micronaut-core',
    topic: 'Flaky test: HttpClientSpec',
    content: 'Retries once on CI.',
    tags: ['ci', 'review'],
    updatedAt: '2026-11-28T10:00:00.000Z',
    updatedByAgentId: 'agent-1'
  });
  assert.equal(getAgentMemoryKey(entry.repository, entry.topic), 'micronaut-projects/micronaut-core|flaky test: httpclientspec');
  assert.equal(normalizeAgentMemoryRepository(undefined), '*');
  assert.equal(normalizeAgentMemoryRepository('all'), '*');
  assert.throws(() => normalizeAgentMemoryRepository('core'), /owner\/repo/);
  assert.throws(() => buildAgentMemoryEntry('company-1', { topic: 't', content: '' }), /content is required/);
  assert.throws(() => buildAgentMemoryEntry('company-1', { topic: 't', content: 'x'.repeat(2001) }), /limited to 2000/);
});

test('readAgentMemoryEntry ignores other companies and forgotten notes', () => {
  const stored = { ...note('*', 'Style', 'Use records.', '2026-11-28T10:00:00Z') };
  assert.ok(readAgentMemoryEntry(stored, 'company-1'));
  assert.equal(readAgentMemoryEntry(stored, 'company-2'), undefined);
  assert.equal(readAgentMemoryEntry({ ...stored, forgotten: true }, 'company-1'), undefined);
});

test('recallAgentMemories ranks by topic and content matches, scoped to the repository plus company-wide notes', () => {
  const entries = [
    note('micronaut-projects/micronaut-core', 'Flaky test: HttpClientSpec', 'Retries once on CI.', '2026-11-01T00:00:00Z', ['ci']),
    note('micronaut-projects/micronaut-data', 'Flaky test: JdbcSpec', 'Needs Docker.', '2026-11-20T00:00:00Z', ['ci']),
    note('*', 'Review style', 'Do not ask for flaky test fixes in unrelated PRs.', '2026-11-10T00:00:00Z', ['review']),
    note('*', 'Release cadence', 'Patch releases on Tuesdays.', '2026-11-27T00:00:00Z')
  ];

  assert.deepEqual(
    recallAgentMemories(entries, { query: 'flaky test', repository: 'micronaut-projects/micronaut-core' }).map((entry) => entry.topic),
    ['Flaky test: HttpClientSpec', 'Review style']
  );
  assert.deepEqual(
    recallAgentMemories(entries, { repository: 'micronaut-projects/micronaut-core', limit: 2 }).map((entry) => entry.topic),
    ['Release cadence', 'Review style'],
    'without a query the most recent notes come first'
  );
  assert.deepEqual(recallAgentMemories(entries, { tags: ['review'] }).map((entry) => entry.topic), ['Review style']);
  assert.deepEqual(recallAgentMemories(entries, { query: 'kubernetes' }), []);
});

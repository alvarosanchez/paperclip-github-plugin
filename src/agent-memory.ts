/**
 * Shared agent memory: short notes that every agent in a company can save and look up, such as a
 * repository convention or a known flaky test. Notes are plugin entities scoped to the company and
 * keyed by repository and topic, so saving the same topic again replaces the note. Recall ranks
 * notes by word overlap, which is deterministic and costs no model call.
 */

export const AGENT_MEMORY_ENTITY_TYPE = 'paperclip-github-plugin.agent-memory';
export const AGENT_MEMORY_ANY_REPOSITORY = '*';
export const AGENT_MEMORY_MAX_TOPIC_LENGTH = 120;
export const AGENT_MEMORY_MAX_CONTENT_LENGTH = 2000;
export const AGENT_MEMORY_MAX_TAGS = 10;
export const AGENT_MEMORY_MAX_ENTRIES_PER_COMPANY = 1000;
export const AGENT_MEMORY_DEFAULT_RECALL_LIMIT = 10;
export const AGENT_MEMORY_MAX_RECALL_LIMIT = 25;

export interface AgentMemoryEntry {
  companyId: string;
  repository: string;
  topic: string;
  content: string;
  tags: string[];
  updatedAt: string;
  updatedByAgentId?: string;
  forgotten?: boolean;
}

export interface AgentMemoryInput {
  repository?: unknown;
  topic?: unknown;
  content?: unknown;
  tags?: unknown;
}

export function normalizeAgentMemoryRepository(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return AGENT_MEMORY_ANY_REPOSITORY;
  }
  const raw = String(value).trim().toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
  if (raw === AGENT_MEMORY_ANY_REPOSITORY || raw === 'all') {
    return AGENT_MEMORY_ANY_REPOSITORY;
  }
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(raw)) {
    throw new Error('repository must be owner/repo, a GitHub repository URL, or omitted for a company-wide note.');
  }
  return raw;
}

export function normalizeAgentMemoryTopic(value: unknown): string {
  const topic = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!topic) {
    throw new Error('topic is required.');
  }
  if (topic.length > AGENT_MEMORY_MAX_TOPIC_LENGTH) {
    throw new Error(`topic is limited to ${AGENT_MEMORY_MAX_TOPIC_LENGTH} characters.`);
  }
  return topic;
}

function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('tags must be an array of strings.');
  }
  const tags = [...new Set(
    value
      .filter((tag): tag is string => typeof tag === 'string')
      .map((tag) => tag.trim().toLowerCase())
      .filter(Boolean)
  )];
  if (tags.length > AGENT_MEMORY_MAX_TAGS) {
    throw new Error(`At most ${AGENT_MEMORY_MAX_TAGS} tags are allowed.`);
  }
  return tags;
}

/** The stable key of a note: saving the same repository and topic again replaces it. */
export function getAgentMemoryKey(repository: string, topic: string): string {
  return `${repository}|${topic.toLowerCase()}`;
}

export function buildAgentMemoryEntry(
  companyId: string,
  input: AgentMemoryInput,
  options: { agentId?: string; now?: Date } = {}
): AgentMemoryEntry {
  const content = typeof input.content === 'string' ? input.content.trim() : '';
  if (!content) {
    throw new Error('content is required.');
  }
  if (content.length > AGENT_MEMORY_MAX_CONTENT_LENGTH) {
    throw new Error(`content is limited to ${AGENT_MEMORY_MAX_CONTENT_LENGTH} characters. Keep notes short and specific.`);
  }

  return {
    companyId,
    repository: normalizeAgentMemoryRepository(input.repository),
    topic: normalizeAgentMemoryTopic(input.topic),
    content,
    tags: normalizeTags(input.tags),
    updatedAt: (options.now ?? new Date()).toISOString(),
    ...(options.agentId ? { updatedByAgentId: options.agentId } : {})
  };
}

/** Reads a stored note, or undefined when the record is not a live note of this company. */
export function readAgentMemoryEntry(value: unknown, companyId: string): AgentMemoryEntry | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (record.companyId !== companyId || record.forgotten === true) {
    return undefined;
  }
  if (typeof record.repository !== 'string' || typeof record.topic !== 'string' || typeof record.content !== 'string') {
    return undefined;
  }
  return {
    companyId,
    repository: record.repository,
    topic: record.topic,
    content: record.content,
    tags: Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    ...(typeof record.updatedByAgentId === 'string' ? { updatedByAgentId: record.updatedByAgentId } : {})
  };
}

function words(value: string): string[] {
  return value.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((word) => word.length > 1);
}

export interface AgentMemoryRecallQuery {
  query?: string;
  repository?: string;
  tags?: string[];
  limit?: number;
}

/**
 * Picks the notes worth showing: notes for the repository plus company-wide ones, narrowed by
 * tags, ranked by how many query words appear in the topic (counted twice), tags or content, and
 * then by recency. Without a query, the most recent notes come first.
 */
export function recallAgentMemories(entries: AgentMemoryEntry[], query: AgentMemoryRecallQuery): AgentMemoryEntry[] {
  const repository = query.repository ? normalizeAgentMemoryRepository(query.repository) : undefined;
  const tags = (query.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean);
  const terms = [...new Set(words(query.query ?? ''))];
  const limit = Math.min(
    Math.max(1, Math.floor(query.limit ?? AGENT_MEMORY_DEFAULT_RECALL_LIMIT)),
    AGENT_MEMORY_MAX_RECALL_LIMIT
  );

  return entries
    .filter((entry) => !repository || entry.repository === repository || entry.repository === AGENT_MEMORY_ANY_REPOSITORY)
    .filter((entry) => tags.length === 0 || tags.some((tag) => entry.tags.includes(tag)))
    .map((entry) => {
      if (terms.length === 0) {
        return { entry, score: 0 };
      }
      const topicWords = new Set(words(entry.topic));
      const otherWords = new Set([...words(entry.content), ...entry.tags.flatMap(words)]);
      const score = terms.reduce((total, term) => total + (topicWords.has(term) ? 2 : 0) + (otherWords.has(term) ? 1 : 0), 0);
      return { entry, score };
    })
    .filter(({ score }) => terms.length === 0 || score > 0)
    .sort((left, right) => right.score - left.score || right.entry.updatedAt.localeCompare(left.entry.updatedAt))
    .slice(0, limit)
    .map(({ entry }) => entry);
}

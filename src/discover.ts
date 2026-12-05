import { open, stat } from 'node:fs/promises';
import { ADAPTERS, adapterFor } from './adapters/registry.js';
import type { FindOptions } from './options.js';
import type { AgentId, SessionRef } from './schema.js';

export type { FindOptions } from './options.js';
export { claudeDirs } from './adapters/claude-code-find.js';
export { codexHome } from './adapters/codex-find.js';

/**
 * Find sessions on disk for every registered agent (or `options.agents`).
 * Reads directory listings, file stats and small sidecar files, never the
 * transcripts. Missing folders yield nothing. Sorted by agent, then path.
 */
export async function* findSessions(options: FindOptions = {}): AsyncGenerator<SessionRef> {
  const wanted = options.agents;
  for (const a of [...ADAPTERS].sort((x, y) => x.agent.localeCompare(y.agent))) {
    if (wanted && !wanted.includes(a.agent)) continue;
    yield* a.find(options);
  }
}

async function head(path: string): Promise<string> {
  try {
    if (!(await stat(path)).isFile()) return '';
    const fh = await open(path, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return '';
  }
}

/** Which agent a bare path belongs to: by path, then by the file's first bytes; the last adapter is the fallback. */
export async function detectAgent(path: string): Promise<AgentId> {
  for (const a of ADAPTERS) if (a.claims?.(path)) return a.agent;
  const h = await head(path);
  for (const a of ADAPTERS) if (a.sniff?.(h, path)) return a.agent;
  return ADAPTERS[ADAPTERS.length - 1]!.agent;
}

/** Build a SessionRef for a path given directly. The agent is detected unless given. */
export async function refForFile(path: string, agent?: AgentId): Promise<SessionRef> {
  return adapterFor(agent ?? (await detectAgent(path))).refFor(path);
}

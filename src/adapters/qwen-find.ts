import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { envValue, homeOf, list, makeRef, refAt } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef, SubagentInfo } from '../schema.js';
import { defined, obj, str, tryJson } from '../util.js';
import { findGeminiLike, geminiLikeRefFor } from './gemini-find.js';

/**
 * Qwen Code locations (qwen-code cd7089c4, config/storage.ts,
 * services/sessionService.ts, agents/agent-transcript.ts):
 *   `$QWEN_HOME` (a leading `~` is the home folder), else `<home>/.qwen`;
 *   `projects/<cwd with every non-alphanumeric as "-">/chats/<sessionId>.jsonl`;
 *   `.../chats/archive/<sessionId>.jsonl` for archived sessions;
 *   `projects/<project>/subagents/<sessionId>/agent-<id>.jsonl` with an
 *   `agent-<id>.meta.json` sidecar (type, description, launching tool call);
 *   older releases: `tmp/<sha256 of cwd>/chats/`, where splitrail reports
 *   whole-JSON sessions in the Gemini CLI shape Qwen Code forked from.
 * Other files in `chats/` (`<id>.runtime.json`, title and prompt-time
 * sidecars) are not transcripts.
 */
export function qwenHome(options: Pick<FindOptions, 'qwenHome' | 'env' | 'home'> = {}): string {
  if (options.qwenHome) return options.qwenHome;
  const env = envValue(options, 'QWEN_HOME');
  if (env) return env === '~' || env.startsWith('~/') ? join(homeOf(options), env.slice(1)) : resolve(env);
  return join(homeOf(options), '.qwen');
}

export async function* findQwen(options: FindOptions): AsyncGenerator<SessionRef> {
  const home = qwenHome(options);
  const projects = join(home, 'projects');
  for (const p of await list(projects)) {
    if (!p.dir) continue;
    const chats = join(projects, p.name, 'chats');
    yield* transcripts(chats, p.name, options);
    if (options.includeArchived !== false) yield* transcripts(join(chats, 'archive'), p.name, options);
    if (options.includeSubagents === false) continue;
    const subRoot = join(projects, p.name, 'subagents');
    for (const s of await list(subRoot)) {
      if (!s.dir) continue;
      const dir = join(subRoot, s.name);
      for (const e of await list(dir)) {
        if (!e.file || !e.name.startsWith('agent-') || !e.name.endsWith('.jsonl')) continue;
        const stem = e.name.slice(0, -'.jsonl'.length);
        const subagent = await subagentInfo(dir, stem);
        const ref = await makeRef('qwen-code', join(dir, e.name), stem, { project: p.name, parentSessionId: s.name, subagent }, options.modifiedSince);
        if (ref) yield ref;
      }
    }
  }
  yield* findGeminiLike('qwen-code', join(home, 'tmp'), options);
}

/**
 * Upstream's own SESSION_FILE_PATTERN (services/sessionService.ts): a session
 * id of 32 to 36 hex digits and hyphens. Sidecars beside the transcripts,
 * such as the prompt ledger `<sessionId>.ledger.jsonl`, also end in `.jsonl`
 * and are not sessions.
 */
const SESSION_FILE = /^[0-9a-fA-F-]{32,36}\.jsonl$/;

async function* transcripts(dir: string, project: string, options: FindOptions): AsyncGenerator<SessionRef> {
  for (const e of await list(dir)) {
    if (!e.file || !SESSION_FILE.test(e.name)) continue;
    const ref = await makeRef('qwen-code', join(dir, e.name), e.name.slice(0, -'.jsonl'.length), { project }, options.modifiedSince);
    if (ref) yield ref;
  }
}

/** `agent-<id>.meta.json` beside a subagent transcript (AgentMeta in agent-transcript.ts). */
async function subagentInfo(dir: string, stem: string): Promise<SubagentInfo> {
  const base: SubagentInfo = { agentId: stem.slice('agent-'.length) };
  try {
    const text = await readFile(join(dir, stem + '.meta.json'), 'utf8');
    const m = text.length < 1_000_000 ? obj(tryJson(text)) : undefined;
    if (!m) return base;
    return { ...base, ...defined({ agentId: str(m.agentId), type: str(m.agentType), description: str(m.description), parentToolCallId: str(m.toolUseId) }) };
  } catch {
    return base;
  }
}

export async function qwenRefFor(file: string): Promise<SessionRef> {
  const name = basename(file);
  const dir = dirname(file);
  if (name.startsWith('agent-') && name.endsWith('.jsonl') && basename(dirname(dir)) === 'subagents') {
    const stem = name.slice(0, -'.jsonl'.length);
    const project = basename(dirname(dirname(dir)));
    return refAt('qwen-code', file, stem, { project, parentSessionId: basename(dir), subagent: await subagentInfo(dir, stem) });
  }
  if (name.endsWith('.json')) return geminiLikeRefFor('qwen-code', file);
  const chats = basename(dir) === 'archive' ? dirname(dir) : dir;
  const extra = basename(chats) === 'chats' ? { project: basename(dirname(chats)) } : {};
  return refAt('qwen-code', file, name.replace(/\.jsonl$/, ''), extra);
}

export const qwenClaims = (path: string): boolean => /[\\/]\.qwen[\\/](projects|tmp)[\\/]/.test(path);

/**
 * Qwen Code lines look like Claude Code's (uuid, parentUuid, sessionId, cwd,
 * version, gitBranch), so the sniff looks for what Claude Code never writes:
 * Qwen's own keys (`provenance` comes early in every main-session record,
 * `agentColor` in every subagent record) or a Gemini `Content` message
 * (`{"role": "user"|"model", "parts": [...]}` where Claude Code has
 * `content`). Keys inside JSON strings are escaped, so prompt text cannot
 * match.
 */
const QWEN_KEYS = /"(provenance|usageMetadata|systemPayload|toolCallResult|executionContext|agentColor)"\s*:/;
const GEMINI_CONTENT = /"message"\s*:\s*\{\s*"role"\s*:\s*"(user|model)"\s*,\s*"parts"\s*:/;
export const qwenSniff = (head: string): boolean => /"uuid"\s*:/.test(head) && (QWEN_KEYS.test(head) || GEMINI_CONTENT.test(head));

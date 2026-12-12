import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { envValue, homeOf, list, makeRef, refAt } from '../fsutil.js';
import type { FindOptions } from '../options.js';
import type { SessionRef } from '../schema.js';

/**
 * Where OpenHands keeps conversations.
 *
 * OpenHands-CLI 283c6ac3 (openhands_cli/locations.py):
 *   `$OPENHANDS_CONVERSATIONS_DIR`, else
 *   `$OPENHANDS_PERSISTENCE_DIR/conversations`, else
 *   `~/.openhands/conversations`, on every OS. A leading `~` is expanded.
 * Each conversation is a folder named by its id, holding `base_state.json`
 * and an `events/` folder (software-agent-sdk f6d5bcdc,
 * openhands/sdk/conversation/persistence_const.py). The CLI writes the
 * state after every event, so the folder is a session once that file
 * exists; the event log may be empty at the very start.
 */
export function openhandsConversationsDir(options: Pick<FindOptions, 'openhandsConversationsDir' | 'openhandsPersistenceDir' | 'env' | 'home'> = {}): string {
  if (options.openhandsConversationsDir) return options.openhandsConversationsDir;
  const conversations = envValue(options, 'OPENHANDS_CONVERSATIONS_DIR');
  if (conversations) return expandHome(conversations, options);
  return join(openhandsPersistenceDir(options), 'conversations');
}

export function openhandsPersistenceDir(options: Pick<FindOptions, 'openhandsPersistenceDir' | 'env' | 'home'> = {}): string {
  if (options.openhandsPersistenceDir) return options.openhandsPersistenceDir;
  const env = envValue(options, 'OPENHANDS_PERSISTENCE_DIR');
  return env ? expandHome(env, options) : join(homeOf(options), '.openhands');
}

function expandHome(path: string, options: Pick<FindOptions, 'home'>): string {
  return path === '~' || path.startsWith('~/') ? join(homeOf(options), path.slice(1)) : resolve(path);
}

export const OPENHANDS_BASE_STATE = 'base_state.json';
export const OPENHANDS_EVENTS = 'events';
/** How the store names one event file (`event-{index:05d}-{event_id}.json`). The index may grow past five digits. */
export const OPENHANDS_EVENT_FILE = /^event-(\d+)-[0-9a-fA-F-]{8,}\.json$/;

export async function* findOpenHands(options: FindOptions): AsyncGenerator<SessionRef> {
  const root = openhandsConversationsDir(options);
  for (const entry of await list(root)) {
    if (!entry.dir) continue;
    const dir = join(root, entry.name);
    const ref = await makeRef('openhands', join(dir, OPENHANDS_BASE_STATE), entry.name, { file: dir, project: basename(root) }, options.modifiedSince);
    if (ref) yield ref;
  }
}

/** Whether a path names an OpenHands conversation folder, its state file, its events folder or one event file. */
function conversationDir(path: string): string | undefined {
  const name = basename(path);
  if (name === OPENHANDS_BASE_STATE) return dirname(path);
  if (OPENHANDS_EVENT_FILE.test(name)) return dirname(dirname(path));
  if (name === OPENHANDS_EVENTS) return dirname(path);
  try {
    return statSync(path).isDirectory() ? path : undefined;
  } catch {
    return undefined;
  }
}

export async function openhandsRefFor(path: string): Promise<SessionRef> {
  const dir = conversationDir(path);
  if (dir && existsSync(join(dir, OPENHANDS_BASE_STATE))) return refAt('openhands', dir, basename(dir), {});
  if (dir && basename(dir) === 'conversations') {
    const newest = (await list(dir))
      .filter((e) => e.dir)
      .map((e) => join(dir, e.name))
      .filter((d) => existsSync(join(d, OPENHANDS_BASE_STATE)))
      .sort()
      .at(-1);
    if (newest) return refAt('openhands', newest, basename(newest), {});
  }
  return refAt('openhands', path, basename(path), {});
}

export const openhandsClaims = (path: string): boolean =>
  basename(path) === OPENHANDS_BASE_STATE ||
  OPENHANDS_EVENT_FILE.test(basename(path)) ||
  /[\\/]\.openhands[\\/]conversations[\\/]/.test(path) ||
  /[\\/]conversations[\\/][^\\/]+[\\/]base_state\.json$/.test(path) ||
  /[\\/]conversations[\\/][^\\/]+[\\/]events[\\/]event-\d+-[0-9a-fA-F-]{8,}\.json$/.test(path);

/**
 * A conversation folder carries no head bytes. A file is OpenHands when it
 * names the state (`base_state`) or an event (`kind`); the state's first
 * fields (`persistence_dir`, `leaf_event_id`) are usually within the first
 * 4 KiB, while `stats` can push `usage_to_metrics` past it.
 */
const OPENHANDS_HEAD = /"(usage_to_metrics|persistence_dir|leaf_event_id)"\s*:/;
const OPENHANDS_KIND = /"kind"\s*:\s*"(MessageEvent|SystemPromptEvent|ActionEvent|ObservationEvent|AgentErrorEvent|UserRejectObservation|TokenEvent|Condensation|CondensationRequest|CondensationSummaryEvent|ConversationStateUpdateEvent|HookExecutionEvent|LLMCompletionLogEvent|MessageEditEvent|ReactionEvent|StreamingDeltaEvent|SecurityAnalysisEvent|ACPToolCallEvent|PauseEvent|InterruptEvent|ConversationErrorEvent)"/;
export const openhandsSniff = (head: string, path: string): boolean => {
  if (OPENHANDS_HEAD.test(head) || OPENHANDS_KIND.test(head)) return true;
  if (OPENHANDS_EVENT_FILE.test(basename(path))) return true;
  try {
    return statSync(path).isDirectory() && (existsSync(join(path, OPENHANDS_BASE_STATE)) || existsSync(join(path, OPENHANDS_EVENTS)));
  } catch {
    return false;
  }
};

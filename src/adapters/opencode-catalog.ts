/**
 * Field catalogue for OpenCode (and Kilo, its fork) session storage, built
 * from the upstream types, not from real files (no real file of either agent
 * has been read yet):
 *
 * - legacy JSON files (OpenCode before 1.2): `packages/opencode/src/session/
 *   message-v2.ts` and `session/index.ts` at tag v1.1.4;
 * - v1 SQLite (`session`, `message`, `part`): `packages/schema/src/v1/session.ts`
 *   and `packages/core/src/session/sql.ts` of anomalyco/opencode at 1852322
 *   and Kilo-Org/kilocode at 4f54b94;
 * - v2 SQLite (`session_v2`, `session_message`, `session_part`):
 *   `packages/schema/src/session-message.ts` and `packages/core/src/session/sql.ts`
 *   of opencode at 1852322, plus the older v2 message shape Kilo still ships
 *   (`packages/schema/src/session-message.ts` at 4f54b94: shell `callID`, tool
 *   `structured`/`result`/`attachments`, compaction `recent`).
 *
 * `doctor` reports anything outside these sets, so a field added upstream
 * shows up the day it is written.
 */

const set = (...xs: string[]): ReadonlySet<string> => new Set(xs);
const union = (...sets: ReadonlySet<string>[]): ReadonlySet<string> => new Set(sets.flatMap((s) => [...s]));

/** What differs between OpenCode and Kilo: extra fields and tables Kilo adds (marked `kilocode_change` upstream). */
export interface Catalog {
  sessionColumns: ReadonlySet<string>;
  messageColumns: ReadonlySet<string>;
  partColumns: ReadonlySet<string>;
  sessionMessageColumns: ReadonlySet<string>;
  sessionPartColumns: ReadonlySet<string>;
  /** Session-scoped side tables read whole as meta rows, with their known columns. */
  sideTables: Readonly<Record<string, ReadonlySet<string>>>;
  /** Every table name the agent's database is known to hold that looks session related; others are drift. */
  knownTables: ReadonlySet<string>;
  sessionJson: ReadonlySet<string>;
  user: ReadonlySet<string>;
  assistant: ReadonlySet<string>;
  parts: Readonly<Record<string, ReadonlySet<string>>>;
  toolState: ReadonlySet<string>;
  v2: Readonly<Record<string, ReadonlySet<string>>>;
  v2Content: Readonly<Record<string, ReadonlySet<string>>>;
  v2ToolState: ReadonlySet<string>;
}

const TIMESTAMPS = ['time_created', 'time_updated'];

/** `session` (v1 and older v2) and `session_v2` columns, all generations together. */
const SESSION_COLUMNS = set(
  'id', 'project_id', 'workspace_id', 'parent_id', 'fork_session_id', 'fork_boundary', 'slug', 'directory', 'path',
  'title', 'version', 'share_url', 'summary_additions', 'summary_deletions', 'summary_files', 'summary_diffs',
  'metadata', 'cost', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write',
  'revert', 'permission', 'agent', 'model', ...TIMESTAMPS, 'time_busy', 'time_idle', 'time_viewed', 'idle_outcome',
  'time_compacting', 'time_archived', 'time_suspended', 'resume_attempts',
);
const MESSAGE_COLUMNS = set('id', 'session_id', ...TIMESTAMPS, 'data');
const PART_COLUMNS = set('id', 'message_id', 'session_id', ...TIMESTAMPS, 'data');
const SESSION_MESSAGE_COLUMNS = set('id', 'session_id', 'type', 'seq', ...TIMESTAMPS, 'data');
const SESSION_PART_COLUMNS = set('message_id', 'session_id', 'ordinal', 'type', 'call_id', ...TIMESTAMPS, 'data');

/**
 * Tables of the OpenCode database whose names look session related but hold
 * no transcript (indexes, settings, instruction caches, blobs). Listed so that
 * only a really new table is reported as drift.
 */
const OPENCODE_TABLES = set(
  'session', 'session_v2', 'message', 'part', 'session_message', 'session_part', 'session_inbox', 'session_share',
  'instruction_entry', 'instruction_blob', 'instruction_state', 'blob', 'blob_ref', 'todo', 'permission',
  // 1.x builds from 2026-06 (migrations 20260603141458 to 20260605003541) until the v2 upgrade dropped them.
  'session_input', 'session_context_epoch',
  // v2 builds from 2026-08-04 until 20261025154125 dropped it.
  'session_pending',
  // Short-lived (20260413175956 to 20260427172553); its rows were never a transcript.
  'session_entry',
);

/** Session-scoped side tables shared by OpenCode 1.x and Kilo, all column generations together. */
const SESSION_INPUT = set('id', 'session_id', 'prompt', 'delivery', 'admitted_seq', 'promoted_seq', 'time_created');
const SESSION_CONTEXT_EPOCH = set('session_id', 'baseline', 'snapshot', 'baseline_seq', 'replacement_seq', 'revision', 'agent');

/** Legacy `storage/session/<projectID>/<sessionID>.json` (v1.1.4 Session.Info, plus later SessionV1.Info fields). */
const SESSION_JSON = set(
  'id', 'slug', 'projectID', 'workspaceID', 'directory', 'path', 'parentID', 'summary', 'share', 'title', 'version',
  'time', 'permission', 'revert', 'cost', 'tokens', 'agent', 'model', 'metadata',
);

// v1 message `data` (the JSON files also carry id and sessionID, which the SQLite rows strip).
const MESSAGE_BASE = ['id', 'sessionID', 'role', 'time'];
const USER = set(...MESSAGE_BASE, 'format', 'summary', 'agent', 'model', 'system', 'tools', 'variant');
const ASSISTANT = set(
  ...MESSAGE_BASE, 'error', 'parentID', 'modelID', 'providerID', 'mode', 'agent', 'path', 'summary', 'cost', 'tokens',
  'structured', 'variant', 'finish',
);

// v1 part `data` (JSON files also carry id, sessionID, messageID).
const PART_BASE = ['id', 'sessionID', 'messageID', 'type'];
const PARTS: Record<string, ReadonlySet<string>> = {
  text: set(...PART_BASE, 'text', 'synthetic', 'ignored', 'time', 'metadata'),
  reasoning: set(...PART_BASE, 'text', 'metadata', 'time'),
  file: set(...PART_BASE, 'mime', 'filename', 'url', 'source'),
  agent: set(...PART_BASE, 'name', 'source'),
  compaction: set(...PART_BASE, 'auto', 'overflow', 'tail_start_id'),
  subtask: set(...PART_BASE, 'prompt', 'description', 'agent', 'model', 'command'),
  retry: set(...PART_BASE, 'attempt', 'error', 'time'),
  'step-start': set(...PART_BASE, 'snapshot'),
  'step-finish': set(...PART_BASE, 'reason', 'snapshot', 'cost', 'tokens'),
  snapshot: set(...PART_BASE, 'snapshot'),
  patch: set(...PART_BASE, 'hash', 'files'),
  tool: set(...PART_BASE, 'callID', 'tool', 'state', 'metadata'),
};
/** Union of the four v1 tool states (pending, running, completed, error). */
const TOOL_STATE = set('status', 'input', 'raw', 'title', 'metadata', 'time', 'output', 'attachments', 'error');

// v2 `session_message.data` per row type (`type` and `id` live in columns; kept in the sets for JSON exports).
const V2_BASE = ['id', 'type', 'metadata', 'time'];
const V2: Record<string, ReadonlySet<string>> = {
  user: set(...V2_BASE, 'text', 'files', 'agents', 'skills'),
  synthetic: set(...V2_BASE, 'text', 'description', 'sessionID'),
  system: set(...V2_BASE, 'text', 'description'),
  skill: set(...V2_BASE, 'skill', 'name', 'text'),
  shell: set(...V2_BASE, 'shellID', 'callID', 'command', 'status', 'exit', 'output'),
  assistant: set(
    ...V2_BASE, 'agent', 'model', 'content', 'snapshot', 'finish', 'rawFinish', 'native', 'cost', 'tokens', 'error',
    'retry',
  ),
  compaction: set(...V2_BASE, 'status', 'reason', 'model', 'native', 'summary', 'recent', 'error', 'cost', 'tokens'),
  idle: set(...V2_BASE, 'outcome', 'error'),
  'agent-switched': set(...V2_BASE, 'agent', 'previous'),
  'model-switched': set(...V2_BASE, 'model', 'previous'),
  'location-switched': set(...V2_BASE, 'location', 'projectID', 'subpath', 'previous'),
};
/** v2 assistant content items (inline in `data.content` or one per `session_part` row). */
const V2_CONTENT: Record<string, ReadonlySet<string>> = {
  text: set('type', 'id', 'text', 'native'),
  reasoning: set('type', 'id', 'text', 'native', 'providerMetadata', 'time'),
  tool: set('type', 'id', 'name', 'executed', 'native', 'provider', 'state', 'time'),
};
const V2_TOOL_STATE = set('status', 'input', 'metadata', 'data', 'content', 'error', 'structured', 'result', 'attachments', 'outputPaths');

export const OPENCODE_CATALOG: Catalog = {
  sessionColumns: SESSION_COLUMNS,
  messageColumns: MESSAGE_COLUMNS,
  partColumns: PART_COLUMNS,
  sessionMessageColumns: SESSION_MESSAGE_COLUMNS,
  sessionPartColumns: SESSION_PART_COLUMNS,
  sideTables: {
    session_inbox: set('id', 'session_id', 'type', 'payload', 'delivery', 'wake_on_restart', 'enqueued_seq', 'time_created'),
    session_pending: set('id', 'session_id', 'type', 'data', 'delivery', 'admitted_seq', 'time_created'),
    session_input: SESSION_INPUT,
    session_context_epoch: SESSION_CONTEXT_EPOCH,
    todo: set('session_id', 'content', 'status', 'priority', 'position', ...TIMESTAMPS),
  },
  knownTables: OPENCODE_TABLES,
  sessionJson: SESSION_JSON,
  user: USER,
  assistant: ASSISTANT,
  parts: PARTS,
  toolState: TOOL_STATE,
  v2: V2,
  v2Content: V2_CONTENT,
  v2ToolState: V2_TOOL_STATE,
};

/** Kilo: the OpenCode v1 schema plus the fields and tables its `kilocode_change` blocks add. */
export const KILO_CATALOG: Catalog = {
  ...OPENCODE_CATALOG,
  // Kilo's board feature (migration 20260828074139_kilocode_board) keeps agent-to-agent board messages keyed by
  // board, not by session: known, not read as transcript.
  knownTables: union(OPENCODE_TABLES, set('kilo_board_message')),
  user: union(USER, set('editorContext')),
  parts: {
    ...PARTS,
    subtask: union(PARTS.subtask!, set('variant')),
    'step-finish': union(PARTS['step-finish']!, set('model', 'generationID', 'vercelID', 'metrics', 'time')),
  },
  v2: { ...V2, compaction: union(V2.compaction!, set('kilo_summary')) },
};

/** Keys of v1 `tokens` and v2 `tokens` (both `{input, output, reasoning, cache: {read, write}}`, `total` optional). */
export const TOKEN_FIELDS = set('input', 'output', 'reasoning', 'cache', 'total');
export const TOKEN_COUNTS = ['input', 'output', 'reasoning', 'total'] as const;
export const CACHE_FIELDS = set('read', 'write');

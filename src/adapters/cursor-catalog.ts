/**
 * Known shapes of Cursor's local history, for drift detection. Cursor is
 * closed source and documents none of this; every entry comes from an open
 * parser or is marked as an inference:
 * - codeburn src/providers/cursor.ts and cursor-agent.ts at 60f2bee6
 *   (getagentseal/codeburn), with its tests and docs/providers/cursor*.md;
 * - jazzyalex/agent-sessions at 387c34ad: AgentSessions/Cursor/
 *   CursorChatMetaReader.swift, AgentSessions/Services/CursorSessionParser.swift
 *   and its fixtures.
 * None of it has been checked against a real file yet, so `doctor` on a real
 * Cursor history is
 * expected to report fields this catalogue lacks. Those reports are the
 * point: each one is a field to look at and add.
 */
const set = (...keys: string[]): ReadonlySet<string> => new Set(keys);

// ---------------------------------------------------------------------------
// IDE: <user dir>/User/globalStorage/state.vscdb

/** Tables of the global database: VS Code's `ItemTable` and Cursor's `cursorDiskKV` (codeburn cursor.ts L343-357; its tests create both). */
export const IDE_TABLES = set('ItemTable', 'cursorDiskKV');
export const KV_COLUMNS = set('key', 'value');

/**
 * Key prefixes of `cursorDiskKV` (the part up to and including the first
 * colon). `composerData:` and `bubbleId:` are read; `agentKv:` (the agent
 * stream, content-addressed `agentKv:blob:<id>` rows) is known and not read
 * (codeburn cursor.ts L360-378).
 */
export const KV_PREFIXES = set('composerData:', 'bubbleId:', 'agentKv:');

/**
 * `composerData:<composerId>` fields. Sourced (codeburn cursor.ts L497-507
 * and docs/providers/cursor.md): `createdAt`, `promptTokenBreakdown`,
 * `contextTokensUsed`, `latestChatGenerationUUID`, `subagentInfo`,
 * `usageData`. Inference (not in either parser; names from Cursor's own
 * composer state as other exporters show it): `_v`, `composerId`, `name`,
 * `lastUpdatedAt`, `modelConfig`, `fullConversationHeadersOnly` (the
 * ordered bubble list of current builds) and `conversation` (bubbles stored
 * inline in older builds).
 */
export const COMPOSER_FIELDS = set(
  'createdAt', 'promptTokenBreakdown', 'contextTokensUsed', 'latestChatGenerationUUID', 'subagentInfo', 'usageData',
  '_v', 'composerId', 'name', 'lastUpdatedAt', 'modelConfig', 'fullConversationHeadersOnly', 'conversation',
);
/** `subagentInfo` fields (codeburn cursor.ts L504). */
export const SUBAGENT_INFO_FIELDS = set('parentRequestId');

/**
 * `bubbleId:<composerId>:<bubbleId>` fields. Sourced (codeburn cursor.ts
 * L343-358, L851, its test fixtures): `type` (1 user, 2 assistant),
 * `bubbleId`, `text`, `tokenCount`, `modelInfo`, `createdAt`, `requestId`,
 * `codeBlocks`, `conversationId` (empty in current builds). Inference:
 * `_v`, `richText` (the editor's rich form of `text`), `thinking`,
 * `toolFormerData` (an agent tool call and its result).
 */
export const BUBBLE_FIELDS = set(
  'type', 'bubbleId', 'text', 'tokenCount', 'modelInfo', 'createdAt', 'requestId', 'codeBlocks', 'conversationId',
  '_v', 'richText', 'thinking', 'toolFormerData',
);
export const TOKEN_COUNT_FIELDS = set('inputTokens', 'outputTokens');
export const MODEL_INFO_FIELDS = set('modelName');
/** Inference: `thinking` holds readable text and, for signed reasoning, a signature. */
export const THINKING_FIELDS = set('text', 'signature');
/** Inference: the tool call fields this adapter maps. Anything else on a real file is reported. */
export const TOOL_FORMER_FIELDS = set('tool', 'toolCallId', 'name', 'status', 'rawArgs', 'params', 'result');
/** Bubble `type` values (codeburn cursor.ts L746-865: 1 is the user's turn, everything else is the assistant's). */
export const BUBBLE_TYPES: Readonly<Record<number, 'user' | 'assistant'>> = { 1: 'user', 2: 'assistant' };

/** Per-workspace `state.vscdb` `ItemTable` keys that list the workspace's composers (codeburn cursor.ts L228-237). */
export const WORKSPACE_COMPOSER_KEYS = ['composer.composerData', 'composer.composerHeaders'] as const;

// ---------------------------------------------------------------------------
// CLI and Agents Window: ~/.cursor

/**
 * Transcript line fields: `{role, message: {content}}` and the
 * `{type: "turn_ended", status, error}` marker (codeburn cursor-agent.ts
 * L262-337; jazzyalex/agent-sessions CursorSessionParser.swift L40-80, L192-230).
 */
export const TRANSCRIPT_LINE_FIELDS = set('role', 'message', 'type', 'status', 'error');
export const TRANSCRIPT_MESSAGE_FIELDS = set('content');
/**
 * Transcript content blocks. `text` and `tool_use` are what codeburn reads
 * (cursor-agent.ts L306-318); jazzyalex/agent-sessions also accepts `thinking`,
 * `tool_call` / `tool-call`, `tool_result` / `tool-result`
 * (CursorSessionParser.swift L286-360). Whether Cursor writes those is not
 * shown by either: they are accepted, not claimed.
 */
export const TRANSCRIPT_BLOCK_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  text: set('type', 'text'),
  tool_use: set('type', 'name', 'input', 'id'),
  tool_call: set('type', 'name', 'input', 'id'),
  'tool-call': set('type', 'name', 'input', 'id'),
  thinking: set('type', 'thinking'),
  tool_result: set('type', 'name', 'content', 'output', 'tool_use_id', 'is_error'),
  'tool-result': set('type', 'name', 'content', 'output', 'tool_use_id', 'is_error'),
};
/** `turn_ended.status` values seen in jazzyalex/agent-sessions' fixtures (stage0 schema_drift.jsonl, CursorSessionParser.swift L53). */
export const TURN_STATUSES = set('success', 'error');

/** `chats/<hash>/<id>/store.db` tables (codeburn cursor-agent.ts L527-575 and its test `writeStoreDb`). */
export const STORE_TABLES = set('meta', 'blobs');
export const STORE_META_COLUMNS = set('key', 'value');
export const STORE_BLOB_COLUMNS = set('id', 'data');
/**
 * `meta['0']` (hex-encoded JSON) fields: codeburn's test fixture
 * (`agentId`, `latestRootBlobId`, `name`, `mode`, `isRunEverything`,
 * `createdAt`, `blobEncryptionKey`) and jazzyalex/agent-sessions
 * CursorChatMetaReader.swift L140-150 (`lastUsedModel`).
 */
export const STORE_META_FIELDS = set('agentId', 'latestRootBlobId', 'name', 'mode', 'isRunEverything', 'createdAt', 'blobEncryptionKey', 'lastUsedModel');
/** Fields never copied into events: `blobEncryptionKey` is a key ("never read", codeburn docs/providers/cursor-agent.md). */
export const STORE_SECRET_FIELDS = set('blobEncryptionKey');
/** JSON message blob fields (codeburn cursor-agent.ts L498-510 and its test messages). */
export const STORE_MESSAGE_FIELDS = set('id', 'role', 'content', 'providerOptions');
export const STORE_ROLES = set('system', 'user', 'assistant', 'tool');
/** Content blocks of JSON message blobs (codeburn cursor-agent.ts L603-622 and its test messages STEP_ONE, TOOL_RESULT). */
export const STORE_BLOCK_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  text: set('type', 'text', 'providerOptions'),
  reasoning: set('type', 'text', 'signature', 'providerOptions'),
  'tool-call': set('type', 'toolCallId', 'toolName', 'args', 'providerOptions'),
  'tool-result': set('type', 'toolCallId', 'toolName', 'result', 'isError', 'providerOptions'),
};

/**
 * Wrapper tags Cursor puts around text it injects into a user turn rather
 * than text a person typed: `<user_info>` (codeburn cursor-agent.ts
 * L594-596). The typed prompt sits in `<user_query>` (cursor-agent.ts
 * L53-54, L241-260), and a `<timestamp>` tag carries the send time
 * (cursor-agent.ts L58-60). A new wrapper tag counts as typed until added.
 */
export const INJECTED_TAGS = ['user_info'] as const;
/**
 * Opening of the summary Cursor puts in place of summarised turns (codeburn
 * cursor-agent.test.ts L608, a fixture). Inference: it is a compaction.
 */
export const SUMMARY_PREFIX = '[Previous conversation summary]';

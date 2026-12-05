/**
 * Known Gemini CLI record types and fields, from the writer and its types at
 * google-gemini/gemini-cli 52ea5bea (packages/core/src/services/
 * chatRecordingTypes.ts and chatRecordingService.ts, 0.73.0-nightly). A key
 * or type missing here is reported by `doctor` as drift.
 */

/** ConversationRecord minus `messages`: the metadata line, `$set` keys, and the legacy whole-JSON document. */
export const METADATA_FIELDS: ReadonlySet<string> = new Set([
  'sessionId', 'projectHash', 'startTime', 'lastUpdated', 'summary', 'memoryScratchpad', 'directories', 'kind', 'messages',
]);

/** MessageRecord: BaseMessageRecord plus the per-type extras. */
export const MESSAGE_FIELDS: ReadonlySet<string> = new Set([
  'id', 'timestamp', 'content', 'displayContent', 'type', 'toolCalls', 'thoughts', 'tokens', 'model',
]);

/** MessageRecord `type` values. */
export const MESSAGE_TYPES: ReadonlySet<string> = new Set(['user', 'gemini', 'info', 'error', 'warning']);

/** TokensSummary, mapped from the API's usage metadata. */
export const TOKEN_FIELDS = ['input', 'output', 'cached', 'thoughts', 'tool', 'total'] as const;
export const TOKEN_FIELD_SET: ReadonlySet<string> = new Set(TOKEN_FIELDS);

/** ToolCallRecord. */
export const TOOL_CALL_FIELDS: ReadonlySet<string> = new Set([
  'id', 'name', 'args', 'result', 'status', 'timestamp', 'agentId', 'displayName', 'description', 'resultDisplay', 'renderOutputAsMarkdown',
]);

/** CoreToolCallStatus (scheduler/types.ts). */
export const TOOL_STATUSES: ReadonlySet<string> = new Set(['validating', 'scheduled', 'error', 'success', 'executing', 'cancelled', 'awaiting_approval']);

/** ThoughtSummary plus the timestamp the recorder adds. */
export const THOUGHT_FIELDS: ReadonlySet<string> = new Set(['subject', 'description', 'timestamp']);

/** MessagePatchRecord `$patch`, a MessagePatch inside `updates`, and a ToolCallPatch. */
export const PATCH_FIELDS: ReadonlySet<string> = new Set(['id', 'content', 'toolCalls', 'updates', 'removeIds', 'orderIds']);
export const MESSAGE_PATCH_FIELDS: ReadonlySet<string> = new Set(['id', 'content', 'toolCalls']);
export const TOOL_CALL_PATCH_FIELDS: ReadonlySet<string> = new Set(['id', 'result']);

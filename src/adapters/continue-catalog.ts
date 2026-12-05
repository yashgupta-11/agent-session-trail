/**
 * Known shapes of Continue's session files, for drift detection. Built from
 * continuedev/continue at 5522c6f4 (2026-07-20): `Session`, `ChatHistoryItem`,
 * `ChatMessage`, `Usage`, `ToolCallState`, `PromptLog` in core/index.d.ts, the
 * writer core/util/history.ts, and the `cn` CLI (extensions/cli/src/session.ts,
 * stream/handleToolCalls.ts), which stores the raw OpenAI-style usage object
 * of the call on assistant messages instead of the camelCase `Usage`.
 */
const set = (...keys: string[]): ReadonlySet<string> => new Set(keys);

/** Top-level `Session` fields (history.ts `save` writes them in this order). */
export const SESSION_FIELDS = set('sessionId', 'title', 'workspaceDirectory', 'history', 'mode', 'chatModelTitle', 'usage');

/** `ChatHistoryItem` fields. `editorState` is the CLI's copy of a user message's content. */
export const ITEM_FIELDS = set(
  'message', 'contextItems', 'editorState', 'modifiers', 'promptLogs', 'toolCallStates', 'isGatheringContext', 'reasoning',
  'appliedRules', 'conversationSummary',
);

/**
 * Fields per message role. `id` is added by the IDE GUI
 * (ChatHistoryItemWithMessageId); `metadata` is the free-form per-message map.
 */
export const MESSAGE_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  user: set('role', 'content', 'metadata', 'id'),
  assistant: set('role', 'content', 'toolCalls', 'usage', 'metadata', 'id'),
  thinking: set('role', 'content', 'signature', 'redactedThinking', 'toolCalls', 'reasoning_details', 'metadata', 'id'),
  system: set('role', 'content', 'metadata', 'id'),
  tool: set('role', 'content', 'toolCallId', 'metadata', 'id'),
};

/** `MessagePart` types inside array content. */
export const PART_TYPES = set('text', 'imageUrl');

/** `ToolCall` / `ToolCallDelta` on assistant messages (the CLI adds Gemini's `extra_content`). */
export const TOOL_CALL_FIELDS = set('id', 'type', 'function', 'extra_content');
export const TOOL_FUNCTION_FIELDS = set('name', 'arguments');

export const TOOL_CALL_STATE_FIELDS = set('toolCallId', 'toolCall', 'status', 'parsedArgs', 'processedArgs', 'output', 'tool', 'mcpUiState');
/** `ToolStatus` values that end a call; a result is synthesised from `output` only for these. */
export const FINAL_TOOL_STATUSES = set('done', 'errored', 'canceled');

export const REASONING_FIELDS = set('active', 'text', 'startAt', 'endAt');

/** camelCase `Usage` (core) plus `totalCost` on `SessionUsage`. */
export const USAGE_FIELDS = set('promptTokens', 'completionTokens', 'promptTokensDetails', 'completionTokensDetails', 'totalCost');
export const PROMPT_DETAILS_FIELDS = set('cachedTokens', 'cacheWriteTokens', 'audioTokens');
export const COMPLETION_DETAILS_FIELDS = set('acceptedPredictionTokens', 'reasoningTokens', 'rejectedPredictionTokens', 'audioTokens');
export const USAGE_COUNTS = ['promptTokens', 'completionTokens', 'totalCost'] as const;

/** snake_case usage as the CLI stores it (the API chunk's `usage`, after Continue's openai-adapters). */
/** The CLI adds `model` (the model id) and `cost_cents` (its cost, rounded) before saving (streamChatResponse.ts). */
export const WIRE_USAGE_FIELDS = set('prompt_tokens', 'completion_tokens', 'total_tokens', 'prompt_tokens_details', 'completion_tokens_details', 'model', 'cost_cents');
export const WIRE_PROMPT_DETAILS_FIELDS = set('cached_tokens', 'cache_read_tokens', 'cache_write_tokens', 'audio_tokens');
export const WIRE_COMPLETION_DETAILS_FIELDS = set('reasoning_tokens', 'accepted_prediction_tokens', 'rejected_prediction_tokens', 'audio_tokens');
export const WIRE_USAGE_COUNTS = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cost_cents'] as const;

/** `BaseSessionMetadata` in sessions/sessions.json. */
export const INDEX_FIELDS = set('sessionId', 'title', 'dateCreated', 'workspaceDirectory', 'messageCount');

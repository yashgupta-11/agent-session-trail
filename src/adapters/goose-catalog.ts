/**
 * Known shapes of Goose's session store, for drift detection. Built from
 * aaif-goose/goose at fa09753f (2026-12-04): the DDL and the 18 migrations in
 * crates/goose/src/session/session_manager.rs, `MessageContentBlock`,
 * `MessageMetadata`, `InferenceMetadata` and `MessageUsage` in
 * crates/oi-kit-provider-types/src/conversation/message.rs, the tool result
 * encoding in tool_result_serde.rs, the legacy JSONL reader in
 * session/legacy.rs, and v1.9.0's message.rs for content types that later
 * releases migrate away on read (`reasoning`, `conversationCompacted`,
 * `frontendToolRequest`, `contextLengthExceeded`, `summarizationRequested`).
 */
const set = (...keys: string[]): ReadonlySet<string> => new Set(keys);

/** `CURRENT_SCHEMA_VERSION` at the pinned commit. A higher stored version is drift. */
export const KNOWN_SCHEMA_VERSION = 18;

/**
 * Tables Goose creates. `threads` and `thread_messages` come from migration
 * 10; the pinned commit no longer writes them (Inference: no writer found in
 * crates/goose/src/session), so they are known but not read.
 * `provider_inventory_*` hold the model catalogue, not history.
 */
export const KNOWN_TABLES = set(
  'schema_version', 'sessions', 'messages', 'usage_ledger', 'threads', 'thread_messages', 'session_tags',
  'provider_inventory_entries', 'provider_inventory_models',
);

/** `sessions` columns: the fresh DDL plus `thread_id`, which migration 10 adds to older databases. */
export const SESSION_COLUMNS = set(
  'id', 'name', 'description', 'user_set_name', 'session_type', 'working_dir', 'created_at', 'updated_at', 'extension_data',
  'total_tokens', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
  'accumulated_total_tokens', 'accumulated_input_tokens', 'accumulated_output_tokens', 'accumulated_cache_read_tokens',
  'accumulated_cache_write_tokens', 'accumulated_cost', 'schedule_id', 'recipe_json', 'user_recipe_values_json',
  'provider_name', 'model_config_json', 'goose_mode', 'archived_at', 'project_id', 'parent_session_id',
  'system_prompt_override', 'system_prompt_extras_json', 'container_id', 'thread_id',
);
export const SESSION_COUNT_COLUMNS = [
  'total_tokens', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'accumulated_total_tokens',
  'accumulated_input_tokens', 'accumulated_output_tokens', 'accumulated_cache_read_tokens', 'accumulated_cache_write_tokens',
  'accumulated_cost',
] as const;

export const MESSAGE_COLUMNS = set('id', 'message_id', 'session_id', 'role', 'content_json', 'created_timestamp', 'timestamp', 'tokens', 'metadata_json');

export const LEDGER_COLUMNS = set(
  'id', 'session_id', 'created_timestamp', 'model', 'input_tokens', 'output_tokens', 'total_tokens', 'cache_read_tokens',
  'cache_write_tokens', 'cost', 'cost_source', 'is_compaction',
);
export const LEDGER_COUNT_COLUMNS = ['input_tokens', 'output_tokens', 'total_tokens', 'cache_read_tokens', 'cache_write_tokens', 'cost'] as const;
/** `cost_source` values: the two `CostSource` variants plus the row that carries pre-ledger totals forward. */
export const COST_SOURCES = set('provider_reported', 'estimated', 'carried_forward');

export const TAG_COLUMNS = set('session_id', 'key', 'value');

/** Fields per `MessageContentBlock` type (serde tag `type`, camelCase), including pre-1.10 types. */
export const CONTENT_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  text: set('type', 'text', 'annotations', '_meta'),
  image: set('type', 'data', 'mimeType', 'annotations', '_meta'),
  document: set('type', 'data', 'mimeType', 'name'),
  toolRequest: set('type', 'id', 'toolCall', 'metadata', '_meta'),
  toolResponse: set('type', 'id', 'toolResult', 'metadata'),
  toolConfirmationRequest: set('type', 'id', 'toolName', 'arguments', 'prompt'),
  actionRequired: set('type', 'data'),
  thinking: set('type', 'thinking', 'signature'),
  redactedThinking: set('type', 'data'),
  systemNotification: set('type', 'notificationType', 'msg', 'data'),
  error: set('type', 'kind', 'message'),
  // Older releases; Goose drops or migrates these when it reads them back.
  reasoning: set('type', 'text'),
  conversationCompacted: set('type', 'msg'),
  frontendToolRequest: set('type', 'id', 'toolCall'),
  contextLengthExceeded: set('type', 'msg'),
  summarizationRequested: set('type', 'msg'),
};

export const METADATA_FIELDS = set(
  'userVisible', 'agentVisible', 'inference', 'outputTokenLimitReached', 'steer', 'turnContext', 'compactionSummary',
  'hideResponse', 'usage', 'operationLogs', 'operations',
);
export const INFERENCE_FIELDS = set('provider', 'requestedModel', 'resolvedModel', 'providerSessionId');
export const MESSAGE_USAGE_FIELDS = set(
  'inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cost', 'costSource', 'elapsedMs',
  'timeToFirstTokenMs', 'isCompaction',
);

/** `ToolResult` encoding (tool_result_serde.rs). */
export const TOOL_RESULT_FIELDS = set('status', 'value', 'error', 'error_data');
/** rmcp `CallToolResult`. */
export const CALL_TOOL_RESULT_FIELDS = set('content', 'structuredContent', 'isError', '_meta');

/** Legacy JSONL: the first line (the `Session` struct as serialised then, flat token fields). */
export const LEGACY_META_FIELDS = set(
  'id', 'name', 'description', 'user_set_name', 'session_type', 'working_dir', 'created_at', 'updated_at', 'extension_data',
  'message_count', 'schedule_id', 'recipe', 'user_recipe_values', 'project_id', 'provider_name', 'model_config', 'goose_mode',
  'archived_at', 'parent_session_id', 'conversation', 'last_message_at', 'usage', 'accumulated_usage', 'accumulated_cost',
  'total_tokens', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'accumulated_total_tokens',
  'accumulated_input_tokens', 'accumulated_output_tokens', 'accumulated_cache_read_tokens', 'accumulated_cache_write_tokens',
);
/** Legacy JSONL message lines (`Message`). */
export const LEGACY_MESSAGE_FIELDS = set('id', 'role', 'created', 'content', 'metadata');

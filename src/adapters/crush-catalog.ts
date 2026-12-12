/**
 * Known shapes of Crush's session store, for drift detection. Built from
 * charmbracelet/crush at 53032942c48d498a3cfd108183b2b47ed3d20092:
 * internal/db/models.go (sqlc models), the migrations in internal/db/migrations
 * (DDL), internal/message/content.go and the partType constants in
 * internal/message/message.go. A table, column, role or part field missing
 * here is reported by `doctor` as drift.
 */
const set = (...keys: string[]): ReadonlySet<string> => new Set(keys);

/** Tables Crush creates. `sqlite_sequence` is SQLite's own and is ignored. */
export const KNOWN_TABLES = set(
  'goose_db_version', 'sessions', 'messages', 'files', 'read_files', 'disabled_skills', 'enabled_skills',
  'mcp_disabled_servers', 'mcp_enabled_servers',
);

export const SESSION_COLUMNS = set(
  'id', 'parent_session_id', 'title', 'message_count', 'prompt_tokens', 'completion_tokens', 'cost',
  'updated_at', 'created_at', 'summary_message_id', 'todos', 'channel',
);
export const SESSION_COUNT_COLUMNS = ['message_count', 'prompt_tokens', 'completion_tokens', 'cost'] as const;

export const MESSAGE_COLUMNS = set(
  'id', 'session_id', 'role', 'parts', 'model', 'created_at', 'updated_at', 'finished_at', 'provider',
  'is_summary_message', 'prism_model_id', 'prism_model_name', 'prism_hypercredit_savings',
  'prism_dollar_savings', 'model_name', 'prism_model_effort_id', 'prism_model_effort_name',
);
export const MESSAGE_COUNT_COLUMNS = [
  'created_at', 'updated_at', 'finished_at', 'is_summary_message', 'prism_hypercredit_savings', 'prism_dollar_savings',
] as const;

/** `MessageRole` in internal/message/content.go. */
export const ROLES = set('user', 'assistant', 'system', 'tool');

/** The keys on each element of `parts` (`partWrapper`). */
export const PART_WRAPPER_FIELDS = set('type', 'data');

/** The payload fields of every `partType` (`unmarshalPart` and the structs in content.go). */
export const PART_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  reasoning: set('thinking', 'signature', 'thought_signature', 'tool_id', 'responses_data', 'started_at', 'finished_at'),
  text: set('text', 'hidden', 'context'),
  image_url: set('url', 'detail'),
  // BinaryContent has no json tags: Go writes the field names as-is.
  binary: set('Path', 'MIMEType', 'Data'),
  tool_call: set('id', 'name', 'input', 'provider_executed', 'finished', 'started_at_ms'),
  tool_result: set('tool_call_id', 'name', 'content', 'data', 'mime_type', 'metadata', 'is_error', 'finished_at_ms'),
  finish: set('reason', 'time', 'message', 'details'),
  shell_command: set('command', 'output', 'exit_code'),
  sub_agent_report: set('label', 'output', 'failed', 'model', 'mid_turn', 'job'),
};
export const PART_TYPES: ReadonlySet<string> = new Set(Object.keys(PART_FIELDS));

/** `FinishReason` values in content.go. */
export const FINISH_REASONS = set(
  'end_turn', 'max_tokens', 'tool_use', 'canceled', 'error', 'content_filter', 'unknown',
);

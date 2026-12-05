/**
 * Known record shapes of Cline's two storage formats, for drift detection.
 * Built from the upstream types (cline/cline):
 *
 * - Legacy (classic VS Code extension, JetBrains and standalone hosts):
 *   `ClineMessage`, `ClineApiReqInfo`, `ClineCompactionInfo` and
 *   `ClineSubagentUsageInfo` in apps/vscode/src/shared/ExtensionMessage.ts,
 *   `HistoryItem` in apps/vscode/src/shared/HistoryItem.ts, the stored API
 *   message `ClineStorageMessage` in apps/vscode/src/shared/messages/content.ts
 *   and metrics.ts, and `TaskMetadata` in
 *   apps/vscode/src/core/context/context-tracking/ContextTrackerTypes.ts.
 *   Read at main fa6a3452 (4.1.28, which still reads these files) and at the
 *   `legacy-extension` branch 77613702 (the 3.89.x code that writes them,
 *   published as 4.0.x).
 * - SDK (CLI and the SDK bundle): `MessageWithMetadata` in
 *   sdk/packages/shared/src/llms/messages.ts, the messages file payload in
 *   sdk/packages/core/src/services/session-data.ts, `SessionManifestSchema`
 *   and `SessionCompactionStateSchema` in sdk/packages/core/src/session/models/,
 *   and the `sessions` table in sdk/packages/shared/src/db/sqlite-db.ts, at
 *   fa6a3452.
 *
 * Fields that hold free-form maps (`metadata`, tool `input`) are not checked
 * key by key: their keys are data, not schema.
 */

const set = (...keys: string[]): ReadonlySet<string> => new Set(keys);

// ---------------------------------------------------------------- legacy

/** `HistoryItem`, one element of `state/taskHistory.json`. A roll-up per task. */
export const HISTORY_ITEM_FIELDS = set(
  'id', 'ulid', 'ts', 'task', 'tokensIn', 'tokensOut', 'cacheWrites', 'cacheReads', 'totalCost', 'size',
  'shadowGitConfigWorkTree', 'cwdOnTaskInitialization', 'conversationHistoryDeletedRange', 'isFavorited',
  'checkpointManagerErrorMessage', 'modelId', 'apiProvider', 'isLegacy', 'executionTarget', 'cloudStatus',
  'cloudRepoUrl', 'cloudBranch', 'cloudUsageAvailable',
);

/** `ClineMessage`, one element of `ui_messages.json` (union of the classic and current types). */
export const UI_MESSAGE_FIELDS = set(
  'ts', 'type', 'ask', 'say', 'text', 'reasoning', 'images', 'media', 'files', 'partial', 'seq', 'epoch',
  'commandCompleted', 'lastCheckpointHash', 'isCheckpointCheckedOut', 'isOperationOutsideWorkspace',
  'conversationHistoryIndex', 'conversationHistoryDeletedRange', 'modelInfo',
);

/** `ClineSay` values, classic and current (classic-only: error_retry, api_req_retried, generate_explanation, task_progress). */
export const UI_SAY_TYPES = set(
  'task', 'error', 'error_retry', 'api_req_started', 'api_req_finished', 'api_req_retried', 'text', 'reasoning',
  'completion_result', 'plan_completion_result', 'user_feedback', 'user_feedback_diff', 'command', 'command_output',
  'tool', 'shell_integration_warning', 'shell_integration_warning_with_suggestion', 'browser_action_launch',
  'browser_action', 'browser_action_result', 'mcp_server_request_started', 'mcp_server_response',
  'mcp_notification', 'use_mcp_server', 'diff_error', 'deleted_api_reqs', 'clineignore_error',
  'command_permission_denied', 'checkpoint_created', 'load_mcp_documentation', 'generate_explanation', 'info',
  'task_progress', 'hook_status', 'hook_output_stream', 'subagent', 'use_subagents', 'subagent_usage',
  'conditional_rules_applied', 'compaction', 'cloud_provisioning',
);

/** `ClineAsk` values, classic and current. */
export const UI_ASK_TYPES = set(
  'followup', 'plan_mode_respond', 'act_mode_respond', 'command', 'command_output', 'completion_result', 'tool',
  'api_req_failed', 'resume_task', 'resume_completed_task', 'mistake_limit_reached', 'browser_action_launch',
  'use_mcp_server', 'new_task', 'condense', 'summarize_task', 'report_bug', 'use_subagents',
);

/** `ClineApiReqInfo`, the JSON string in an `api_req_started` (or old `api_req_finished`, `deleted_api_reqs`) row. */
export const API_REQ_INFO_FIELDS = set(
  'request', 'tokensIn', 'tokensOut', 'cacheWrites', 'cacheReads', 'cost', 'cancelReason', 'streamingFailedMessage',
  'retryStatus',
);
/** Token counts in the JSON payloads of usage rows; a changed type is drift. */
export const API_REQ_COUNTS = ['tokensIn', 'tokensOut', 'cacheWrites', 'cacheReads', 'cost'] as const;

/** `ClineSubagentUsageInfo`, the JSON string in a `subagent_usage` row. */
export const SUBAGENT_USAGE_FIELDS = set('source', 'tokensIn', 'tokensOut', 'cacheWrites', 'cacheReads', 'cost');

/** `ClineCompactionInfo`, the JSON string in a `compaction` row. */
export const COMPACTION_INFO_FIELDS = set('status', 'mode', 'tokensBefore', 'tokensAfter', 'messagesBefore', 'messagesAfter');

/** `ClineStorageMessage`, one element of `api_conversation_history.json`. */
export const API_MESSAGE_FIELDS = set('role', 'content', 'id', 'modelInfo', 'metrics', 'ts');
export const API_MODEL_INFO_FIELDS = set('modelId', 'providerId', 'mode');
export const API_METRICS_FIELDS = set('tokens', 'cost');
export const API_TOKENS_FIELDS = set('prompt', 'completion', 'cached');

/** `TaskMetadata` (`task_metadata.json`). */
export const TASK_METADATA_FIELDS = set('files_in_context', 'model_usage', 'environment_history');
export const MODEL_USAGE_FIELDS = set('ts', 'model_id', 'model_provider_id', 'mode');
export const ENVIRONMENT_FIELDS = set('ts', 'os_name', 'os_version', 'os_arch', 'host_name', 'host_version', 'cline_version');

/** Anthropic content blocks as the classic extension stores them, with Cline's extra fields. */
export const LEGACY_BLOCK_FIELDS: Record<string, ReadonlySet<string>> = {
  text: set('type', 'text', 'citations', 'cache_control', 'call_id', 'reasoning_details', 'signature'),
  image: set('type', 'source', 'cache_control', 'call_id'),
  document: set('type', 'source', 'title', 'context', 'citations', 'cache_control', 'call_id'),
  tool_use: set('type', 'id', 'name', 'input', 'cache_control', 'call_id', 'reasoning_details', 'signature'),
  tool_result: set('type', 'tool_use_id', 'content', 'is_error', 'cache_control', 'call_id'),
  thinking: set('type', 'thinking', 'signature', 'call_id', 'summary'),
  redacted_thinking: set('type', 'data', 'call_id'),
};

// ---------------------------------------------------------------- SDK

/** `MessageWithMetadata`, one element of `<id>.messages.json`. */
export const SDK_MESSAGE_FIELDS = set('role', 'content', 'id', 'agent', 'sessionId', 'metadata', 'modelInfo', 'metrics', 'ts');
export const SDK_MODEL_INFO_FIELDS = set('id', 'provider', 'family');
/**
 * Persisted per-call metrics. `reasoningTokenCount` is in the runtime's
 * `AgentMessage.metrics` but the persistence codec drops it at fa6a3452; it
 * is listed so a release that starts persisting it is read, not flagged.
 */
export const SDK_METRICS_FIELDS = set('inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cost', 'reasoningTokenCount');
export const SDK_METRICS_COUNTS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cost', 'reasoningTokenCount'] as const;

export const SDK_BLOCK_FIELDS: Record<string, ReadonlySet<string>> = {
  text: set('type', 'text', 'signature'),
  image: set('type', 'data', 'mediaType'),
  media: set('type', 'media'),
  file: set('type', 'content', 'path', 'source'),
  tool_use: set('type', 'id', 'call_id', 'name', 'input', 'signature'),
  tool_result: set('type', 'tool_use_id', 'name', 'content', 'is_error'),
  thinking: set('type', 'thinking', 'signature', 'call_id', 'details', 'summary'),
  redacted_thinking: set('type', 'data', 'call_id'),
};

/** The object form of `<id>.messages.json` (`buildMessagesFilePayload`). Older files are a bare array. */
export const MESSAGES_FILE_FIELDS = set('version', 'updated_at', 'agent', 'sessionId', 'taskType', 'origin', 'messages', 'system_prompt');
export const ORIGIN_FIELDS = set('source', 'mode', 'sessionId', 'parentThreadId', 'subagent', 'version', 'trigger');

/** `SessionManifestSchema` (`<id>.json`). */
export const MANIFEST_FIELDS = set(
  'version', 'session_id', 'source', 'pid', 'started_at', 'ended_at', 'exit_code', 'status', 'interactive', 'provider',
  'model', 'cwd', 'workspace_root', 'team_name', 'enable_tools', 'enable_spawn', 'enable_teams', 'prompt', 'metadata',
  'messages_path', 'compaction_path',
);

/**
 * `<id>.compaction.json`: `SessionCompactionStateSchema`, plus the keys of
 * the older shape that reused the messages file payload (upstream fixture
 * sdk/packages/core/fixtures/session/agentic.compaction.json).
 */
export const COMPACTION_FILE_FIELDS = set(
  'version', 'updated_at', 'conversation_id', 'source_message_count', 'source_prefix_hash', 'source_last_message_key',
  'messages', 'system_prompt', 'agent', 'sessionId', 'taskType', 'origin',
);

/** Columns of the `sessions` table (current schema plus legacy migrations). */
export const SESSIONS_COLUMNS = set(
  'session_id', 'source', 'pid', 'started_at', 'ended_at', 'exit_code', 'status', 'status_lock', 'interactive', 'provider',
  'model', 'cwd', 'workspace_root', 'team_name', 'enable_tools', 'enable_spawn', 'enable_teams', 'parent_session_id',
  'parent_agent_id', 'agent_id', 'conversation_id', 'is_subagent', 'prompt', 'metadata_json', 'transcript_path',
  'hook_path', 'messages_path', 'updated_at',
);

/**
 * User-role messages the SDK runtime writes itself, by `metadata.kind`
 * (`SYNTHETIC_USER_MESSAGE_KINDS` in sdk/packages/core/src/session/user-run-messages.ts,
 * plus the compaction summary and the folded compaction message).
 */
export const SDK_SYNTHETIC_KINDS = set(
  'auto_compaction', 'compaction_budget_emergency', 'completion_reminder', 'loop_detection_notice', 'manual_compaction',
  'mistake_stop_notice', 'recovery_notice', 'compaction_summary', 'compaction',
);

/**
 * The user message the SDK appends when it resumes a classic task
 * (`LEGACY_RESUME_MODEL_WARNING` in apps/vscode/src/sdk/legacy-task-handling.ts).
 * Every message before it in an SDK transcript is a copy of the classic
 * history, and the last copied assistant message carries the classic task's
 * whole roll-up as `metrics`.
 */
export const LEGACY_RESUME_WARNING =
  'Warning: this is a legacy conversation, which means tool names may have changed. Please use the most up-to-date tools you are aware of.';

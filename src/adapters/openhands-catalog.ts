/**
 * Known OpenHands records and fields, from the SDK models at
 * OpenHands/software-agent-sdk f6d5bcdc and the CLI store at
 * OpenHands/OpenHands-CLI 283c6ac3. A key, event kind, content type or token
 * field missing here is reported by `doctor` as drift.
 */
const set = (...keys: string[]): ReadonlySet<string> => new Set(keys);

/** `ConversationState` in base_state.json (state.py). Private and computed fields are not serialized. */
export const BASE_STATE_FIELDS = set(
  'id', 'agent', 'workspace', 'persistence_dir', 'max_iterations', 'max_budget_per_run', 'stuck_detection',
  'execution_status', 'confirmation_policy', 'security_analyzer', 'activated_knowledge_skills', 'activated_path_rules',
  'invoked_skills', 'ambient_plugin_skills', 'ambient_plugin_mcp_servers', 'runtime_mcp_servers', 'blocked_actions',
  'blocked_messages', 'last_user_message_id', 'leaf_event_id', 'head_is_empty', 'stats', 'secret_registry', 'tags',
  'agent_state', 'hook_config',
);

/** `ConversationStats` (conversation_stats.py). */
export const STATS_FIELDS = set('usage_to_metrics');

/** `Metrics`/`MetricsSnapshot` (metrics.py). */
export const METRICS_FIELDS = set(
  'model_name', 'accumulated_cost', 'max_budget_per_task', 'accumulated_token_usage', 'costs', 'response_latencies',
  'token_usages',
);

/** One `TokenUsage` per completion call (metrics.py). */
export const TOKEN_USAGE_FIELDS = set(
  'model', 'prompt_tokens', 'completion_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens',
  'context_window', 'per_turn_token', 'response_id',
);
export const TOKEN_USAGE_COUNTS = [
  'prompt_tokens', 'completion_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens',
  'context_window', 'per_turn_token',
] as const;

/** `Cost` and `ResponseLatency` (metrics.py). */
export const COST_FIELDS = set('model', 'cost', 'timestamp');
export const LATENCY_FIELDS = set('model', 'latency', 'response_id');

/** Fields every event carries (`Event` in event/base.py). */
export const EVENT_FIELDS = set('id', 'timestamp', 'source', 'parent_id', 'kind');

/** Event kinds the SDK writes (openhands/sdk/event/__init__.py and base.py). */
export const EVENT_TYPES = set(
  'ACPToolCallEvent', 'ActionEvent', 'AgentErrorEvent', 'Condensation', 'CondensationRequest',
  'CondensationSummaryEvent', 'ConversationErrorEvent', 'ConversationStateUpdateEvent', 'HookExecutionEvent',
  'InterruptEvent', 'LLMCompletionLogEvent', 'MessageEditEvent', 'MessageEvent', 'ObservationEvent', 'PauseEvent',
  'ReactionEvent', 'SecurityAnalysisEvent', 'StreamingDeltaEvent', 'SystemPromptEvent', 'TokenEvent',
  'UserRejectObservation',
);

/** `MessageEvent` (event/llm_convertible/message.py). */
export const MESSAGE_EVENT_FIELDS = set(
  'llm_message', 'llm_response_id', 'activated_skills', 'extended_content', 'sender', 'critic_result',
);

/** LLM `Message` (llm/message.py), including deprecated fields the reader removes on load. */
export const MESSAGE_FIELDS = set(
  'role', 'content', 'tool_calls', 'tool_call_id', 'name', 'reasoning_content', 'thinking_blocks',
  'responses_reasoning_item', 'cache_enabled', 'vision_enabled', 'function_calling_enabled', 'force_string_serializer',
  'send_reasoning_content',
);

/** `TextContent` and `ImageContent` (llm/message.py). */
export const CONTENT_TYPES = set('text', 'image');
export const CONTENT_FIELDS = set('type', 'text', 'image_urls', 'cache_prompt');

/** `MessageToolCall` (llm/message.py). */
export const TOOL_CALL_FIELDS = set('id', 'responses_item_id', 'name', 'arguments', 'origin');

/** `ThinkingBlock` and `RedactedThinkingBlock` (llm/message.py). */
export const THINKING_TYPES = set('thinking', 'redacted_thinking');
export const THINKING_FIELDS = set('type', 'thinking', 'signature');
export const REDACTED_THINKING_FIELDS = set('type', 'data');

/** `ReasoningItemModel` (llm/message.py). */
export const REASONING_ITEM_FIELDS = set('id', 'summary', 'content', 'encrypted_content', 'status');

/** `SystemPromptEvent` (event/llm_convertible/system.py). */
export const SYSTEM_PROMPT_EVENT_FIELDS = set('system_prompt', 'tools', 'dynamic_context');

/** `ActionEvent` (event/llm_convertible/action.py). */
export const ACTION_EVENT_FIELDS = set(
  'thought', 'reasoning_content', 'thinking_blocks', 'responses_reasoning_item', 'action', 'tool_name', 'tool_call_id',
  'tool_call', 'llm_response_id', 'security_risk', 'critic_result', 'summary',
);

/** `ObservationEvent` (event/llm_convertible/observation.py). */
export const OBSERVATION_EVENT_FIELDS = set('tool_name', 'tool_call_id', 'observation', 'action_id', 'extended_content');
export const OBSERVATION_FIELDS = set('content', 'is_error');

/** `AgentErrorEvent` and `UserRejectObservation`. */
export const AGENT_ERROR_FIELDS = set('tool_name', 'tool_call_id', 'error', 'action_id', 'classification', 'recovery_reason', 'validation_errors', 'cancelled');
export const USER_REJECT_FIELDS = set('tool_name', 'tool_call_id', 'rejection_reason', 'rejection_source', 'action_id');

/** Compaction events (event/condenser.py). */
export const CONDENSATION_FIELDS = set('forgotten_event_ids', 'summary', 'summary_offset', 'llm_response_id');
export const CONDENSATION_SUMMARY_FIELDS = set('summary');

/** State, token, hook, completion-log, edit and reaction events. */
export const STATE_UPDATE_FIELDS = set('key', 'value');
export const TOKEN_EVENT_FIELDS = set('prompt_token_ids', 'response_token_ids');
export const HOOK_EVENT_FIELDS = set(
  'hook_event_type', 'hook_command', 'tool_name', 'success', 'blocked', 'exit_code', 'stdout', 'stderr', 'reason',
  'additional_context', 'error', 'action_id', 'message_id', 'hook_input',
);
export const COMPLETION_LOG_FIELDS = set('filename', 'log_data', 'model_name', 'usage_id');
export const MESSAGE_EDIT_FIELDS = set('target_event_id', 'text');
export const REACTION_FIELDS = set('target_event_id', 'emoji', 'removed', 'target_text_ending', 'target_text_clipped');
export const SECURITY_FIELDS = set('analyzer', 'policy', 'risks', 'details');

/** `ConversationErrorEvent` (event/conversation_error.py). */
export const CONVERSATION_ERROR_FIELDS = set('code', 'detail', 'classification');

/** `ACPToolCallEvent` (event/acp_tool_call.py). */
export const ACP_TOOL_CALL_FIELDS = set('tool_call_id', 'title', 'status', 'tool_kind', 'raw_input', 'raw_output', 'content', 'is_error');

/** Streaming deltas, pause and interrupt (never persisted as session records except pause/interrupt). */
export const STREAMING_DELTA_FIELDS = set('content', 'reasoning_content');

/**
 * Field catalogue for Codex CLI rollout files. Built from the structure (key
 * names only) of real rollouts from Codex 0.128.0 to 0.158.0-alpha, two
 * event types read from the source at rust-v0.174.0 (marked below), plus the
 * record shapes of older public releases: the 2025 layout where the first
 * line is bare session metadata and later lines are bare response items,
 * with `{"record_type":"state"}` markers. `doctor` reports anything outside it.
 */

const set = (...xs: string[]): ReadonlySet<string> => new Set(xs);

/** Top-level fields of a wrapped rollout line. */
export const LINE_FIELDS = set('timestamp', 'type', 'payload', 'ordinal', 'metadata');

/** Turn metadata Codex attaches to response items. */
const PASSTHROUGH_META = 'internal_chat_message_metadata_passthrough';

export const SESSION_META_FIELDS = set(
  'id', 'timestamp', 'cwd', 'originator', 'cli_version', 'source', 'model_provider', 'base_instructions', 'git',
  'session_id', 'thread_source', 'dynamic_tools', 'history_mode', 'context_window', 'parent_thread_id',
  'subagent_history_start_ordinal', 'multi_agent_version', 'forked_from_id', 'agent_nickname', 'agent_path',
  'agent_role', 'runtime_workspace_roots', 'history_base', 'creator_user_id', 'creator_account_id',
  // older releases
  'instructions',
);

export const TURN_CONTEXT_FIELDS = set(
  'turn_id', 'cwd', 'current_date', 'timezone', 'approval_policy', 'sandbox_policy', 'permission_profile', 'model',
  'personality', 'collaboration_mode', 'realtime_active', 'effort', 'summary', 'developer_instructions',
  'truncation_policy', 'workspace_roots', 'approvals_reviewer', 'file_system_sandbox_policy', 'comp_hash',
  'multi_agent_version', 'multi_agent_mode', 'active_permission_profile', 'root_turn_id', 'disabled_plugin_ids',
  'cyber_access_program',
  // older releases
  'user_instructions', 'final_output_json_schema', 'reasoning_effort', 'network_access', 'writable_roots',
);

export const COMPACTED_FIELDS = set(
  'message', 'replacement_history', 'window_number', 'first_window_id', 'previous_window_id', 'window_id',
  'compaction_response_id', 'latest_token_usage_record', 'guardian_history', 'replacement_history_metadata',
  'retained_context', 'resume_metadata',
);

/** Response item payload types and their fields. */
export const RESPONSE_ITEM_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  message: set('type', 'role', 'content', 'phase', 'id', 'status', 'end_turn', PASSTHROUGH_META),
  reasoning: set('type', 'summary', 'content', 'encrypted_content', 'id', PASSTHROUGH_META),
  function_call: set('type', 'name', 'arguments', 'call_id', 'namespace', 'id', 'status', PASSTHROUGH_META),
  function_call_output: set('type', 'call_id', 'output', 'id', PASSTHROUGH_META),
  custom_tool_call: set('type', 'status', 'call_id', 'name', 'input', 'id', PASSTHROUGH_META),
  custom_tool_call_output: set('type', 'call_id', 'output', 'id', PASSTHROUGH_META),
  local_shell_call: set('type', 'id', 'call_id', 'status', 'action', PASSTHROUGH_META),
  web_search_call: set('type', 'id', 'status', 'action', PASSTHROUGH_META),
  tool_search_call: set('type', 'id', 'call_id', 'status', 'execution', 'arguments', PASSTHROUGH_META),
  tool_search_output: set('type', 'id', 'call_id', 'status', 'execution', 'tools', PASSTHROUGH_META),
  agent_message: set('type', 'author', 'recipient', 'content', 'id', PASSTHROUGH_META),
  compaction: set('type', 'id', 'encrypted_content', PASSTHROUGH_META),
};

/** Content part types inside messages and tool outputs. */
export const CONTENT_TYPES = set('input_text', 'output_text', 'input_image', 'encrypted_content', 'refusal');

/**
 * event_msg payload types. Most mirror response items for the UI and are kept
 * as meta events; task, token and error events are normalised.
 */
export const EVENT_MSG_TYPES: Readonly<Record<string, ReadonlySet<string> | null>> = {
  token_count: set('type', 'info', 'rate_limits'),
  task_started: set('type', 'turn_id', 'started_at', 'model_context_window', 'collaboration_mode_kind', 'root_turn_id'),
  task_complete: set('type', 'turn_id', 'last_agent_message', 'completed_at', 'duration_ms', 'time_to_first_token_ms', 'started_at', 'error'),
  turn_aborted: set('type', 'turn_id', 'reason', 'completed_at', 'duration_ms', 'started_at'),
  error: set('type', 'message', 'codex_error_info'),
  stream_error: set('type', 'message', 'codex_error_info', 'additional_details'),
  thread_settings_applied: set('type', 'thread_settings', 'thread_id'),
  // Persisted by every release the catalogue covers (codex-rs/rollout/src/policy.rs
  // at rust-v0.150.0 and rust-v0.174.0) but not seen in the files it was built
  // from; fields from codex-rs/protocol/src/protocol.rs ThreadRolledBackEvent and
  // ThreadGoalUpdatedEvent at rust-v0.174.0. Kept as meta: a rollback removes turns
  // from the model's context, not from the bill, so their token_counts still count.
  thread_rolled_back: set('type', 'num_turns'),
  thread_goal_updated: set('type', 'thread_id', 'turn_id', 'goal'),
  // UI mirrors and lifecycle notices (fields not checked)
  user_message: null,
  agent_message: null,
  agent_reasoning: null,
  agent_reasoning_raw_content: null,
  agent_reasoning_section_break: null,
  item_started: null,
  item_completed: null,
  context_compacted: null,
  warning: null,
  background_event: null,
  session_configured: null,
  exec_command_begin: null,
  exec_command_end: null,
  exec_approval_request: null,
  apply_patch_approval_request: null,
  patch_apply_begin: null,
  patch_apply_end: null,
  mcp_tool_call_begin: null,
  mcp_tool_call_end: null,
  web_search_begin: null,
  web_search_end: null,
  view_image_tool_call: null,
  turn_diff: null,
  plan_update: null,
  entered_review_mode: null,
  exited_review_mode: null,
  shutdown_complete: null,
  deprecation_notice: null,
  undo_started: null,
  undo_completed: null,
};

/** Fields of `event_msg:token_count` payload.info and of its usage objects. */
export const TOKEN_INFO_FIELDS = set('total_token_usage', 'last_token_usage', 'model_context_window');
export const TOKEN_USAGE_FIELDS = set('input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens');

/** Top-level record types kept whole as meta events. */
export const PASSTHROUGH_TYPES = set('world_state', 'inter_agent_communication_metadata', 'token_usage_record');

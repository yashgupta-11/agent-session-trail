/** Vibe v2.9.6: LLMMessage, ToolCall and AgentStats in vibe/core/types.py;
 * SessionLogger.save_interaction() adds the extra metadata keys. */
export const MESSAGE_FIELDS = new Set([
  'role', 'content', 'injected', 'reasoning_content', 'reasoning_state',
  'reasoning_signature', 'reasoning_message_id', 'tool_calls', 'name',
  'tool_call_id', 'message_id',
]);
export const MESSAGE_ROLES = new Set(['user', 'assistant', 'system', 'tool']);
export const TOOL_FIELDS = new Set(['id', 'index', 'function', 'type']);
export const FUNCTION_FIELDS = new Set(['name', 'arguments']);
export const META_FIELDS = new Set([
  'session_id', 'parent_session_id', 'start_time', 'end_time', 'git_commit',
  'git_branch', 'environment', 'username', 'loops', 'title', 'title_source',
  'stats', 'total_messages', 'tools_available', 'config', 'agent_profile', 'system_prompt',
]);
export const STATS_FIELDS = new Set([
  'steps', 'session_prompt_tokens', 'session_completion_tokens', 'tool_calls_agreed',
  'tool_calls_rejected', 'tool_calls_failed', 'tool_calls_succeeded', 'context_tokens',
  'last_turn_prompt_tokens', 'last_turn_completion_tokens', 'last_turn_duration',
  'tokens_per_second', 'input_price_per_million', 'output_price_per_million',
  'session_total_llm_tokens', 'last_turn_total_tokens', 'session_cost',
]);

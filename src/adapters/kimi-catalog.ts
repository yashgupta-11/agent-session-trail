/**
 * Known Kimi Code and Kimi CLI record types and fields. A type, field or
 * content part missing here is reported by `doctor` as drift.
 *
 * Kimi Code (MoonshotAI/kimi-code, read at 2dc6a9a9): the generated
 * manifest of every persisted record type,
 * packages/agent-core-v2/docs/wire-manifest.d.ts (68 types, wire protocol
 * 1.5), plus the record types the official reader still accepts from older
 * files (apps/vis/server/src/lib/agent-record-types.ts), the goal records
 * of protocol 1.3 (wire/migration/v1.4.ts), the undo-branch records
 * (wire/tree/fork.ts) and the fields the compaction schema and the loop
 * fold declare beyond the manifest's sketch
 * (agent/contextMemory/contextEvents.ts, loopEventFold.ts).
 *
 * Kimi CLI (MoonshotAI/kimi-cli, read at 9ab1286b): the wire message
 * classes of src/kimi_cli/wire/types.py and the kosong message models
 * (packages/kosong/src/kosong/message.py, tooling/__init__.py).
 */

const set = (...keys: string[]): ReadonlySet<string> => new Set(keys);

// ---------------------------------------------------------------- Kimi Code

/** Every record line carries these besides its own fields. */
export const KC_COMMON: ReadonlySet<string> = set('type', 'time');

/** The first line of each `wire.jsonl`. */
export const KC_METADATA_FIELDS: ReadonlySet<string> = set('type', 'protocol_version', 'min_protocol_version', 'created_at');

/** Record type to its payload fields (without `type` and `time`). */
export const KC_RECORD_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['changeNotifier.snapshot', set('agentId', 'agentsMdHash', 'agentsMdFiles', 'skillsHash', 'subagentNames', 'modelPool', 'workspacePrimaryByWorkspace', 'workspaceAdditionalDirs')],
  ['config.update', set('agentId', 'modelAlias', 'profileName', 'thinkingEffort', 'thinkingLevel', 'systemPrompt', 'environmentDisclosure', 'renderGeneration', 'agentsMdPaths', 'disallowedTools')],
  ['context.append_loop_event', set('agentId', 'event')],
  ['context.append_message', set('agentId', 'message')],
  [
    'context.apply_compaction',
    set(
      'agentId', 'tokensBefore', 'tokensAfter', 'summaryOutputTokens', 'keptUserMessageCount', 'keptHeadUserMessageCount',
      'appendedInjectionCount', 'droppedCount', 'legacyTail', 'wireLines', 'summary', 'compactedCount', 'contextSummary', 'count',
    ),
  ],
  ['context.clear', set('agentId')],
  ['context.undo', set('agentId', 'count')],
  ['context.undone', set('agentId', 'turns', 'fromTurnId')],
  ['agent.switched', set('agentId', 'branch', 'reason', 'base', 'turns', 'legacyUndoLine')],
  ['cron.add', set('task')],
  ['cron.cursor', set('id', 'lastFiredAt')],
  ['cron.delete', set('ids')],
  ['environment.set_binding', set('agentId', 'environmentId', 'cwd', 'originCwd', 'pendingBaseline')],
  ['file_history.checkpoint', set('agentId', 'turnId', 'phase', 'entries')],
  ['file_history.tracked', set('agentId', 'turnId', 'path', 'entry')],
  ['forked', set('agentId')],
  ['full_compaction.begin', set('agentId', 'instruction', 'source')],
  ['full_compaction.cancel', set('agentId', 'error')],
  ['full_compaction.complete', set('agentId')],
  ['goal.clear', set('agentId', 'goalId')],
  ['goal.create', set('agentId', 'goalId', 'objective', 'completionCriterion', 'wallClockResumedAt', 'status', 'actor', 'budgetLimits')],
  ['goal.update', set('agentId', 'goalId', 'objective', 'status', 'reason', 'turnsUsed', 'tokensUsed', 'wallClockMs', 'wallClockResumedAt', 'budgetLimits', 'actor')],
  // Protocol 1.3, folded into goal.update by the 1.4 migration.
  ['goal.account_usage', set('agentId', 'goalId', 'tokensUsed', 'wallClockMs')],
  ['goal.continuation', set('agentId', 'goalId', 'turnsUsed')],
  ['interaction.request', set('agentId', 'id', 'kind', 'toolCallId', 'request')],
  ['interaction.resolved', set('agentId', 'id', 'response')],
  ['interruptionReminder.recorded', set('agentId', 'turnId')],
  ['interruptionReminder.requested', set('agentId', 'turnId', 'ownerPromptId')],
  [
    'llm.request',
    set(
      'agentId', 'kind', 'provider', 'model', 'modelAlias', 'thinkingEffort', 'thinkingKeep', 'temperature', 'topP', 'maxTokens', 'betaApi',
      'toolSelect', 'systemPromptHash', 'systemPrompt', 'toolsHash', 'messageCount', 'turnStep', 'attempt', 'projection', 'droppedCount',
    ),
  ],
  ['llm.tools_snapshot', set('agentId', 'hash', 'tools')],
  ['mcp.server_failed', set('agentId', 'serverName', 'transport', 'error')],
  ['mcp.server_failure_resolved', set('agentId', 'serverName', 'transport', 'resolution')],
  ['mcp.tools_discovered', set('agentId', 'serverName', 'hash', 'tools', 'enabledNames', 'collisions')],
  ['permission.record_approval_result', set('agentId', 'turnId', 'toolCallId', 'toolName', 'action', 'sessionApprovalRule', 'result')],
  ['permission.set_mode', set('agentId', 'mode')],
  ['plan_mode.cancel', set('agentId', 'id')],
  ['plan_mode.enter', set('agentId', 'id')],
  ['plan_mode.exit', set('agentId', 'id')],
  // `path` is the older spelling the official reader still converts to `key`.
  ['plan.revision', set('agentId', 'id', 'version', 'key', 'sha256', 'bytes', 'path')],
  ['plugin.session_start', set('agentId', 'content')],
  [
    'profile.bind',
    set('agentId', 'modelAlias', 'profileName', 'thinkingEffort', 'systemPrompt', 'environmentDisclosure', 'renderGeneration', 'agentsMdPaths', 'activeToolNames', 'disallowedTools', 'subagents'),
  ],
  ['prompt.aborted', set('agentId', 'promptId', 'abortedAt')],
  ['prompt.accepted', set('agentId', 'promptId', 'content')],
  ['prompt.completed', set('agentId', 'promptId', 'finishedAt', 'reason')],
  ['prompt.steered', set('agentId', 'activePromptId', 'promptIds', 'content', 'steeredAt', 'messageId')],
  ['subagent.cancelled', set('subagentId')],
  ['subagent.completed', set('subagentId', 'resultSummary', 'usage', 'contextTokens')],
  ['subagent.failed', set('subagentId', 'error')],
  [
    'subagent.spawned',
    set('subagentId', 'subagentName', 'parentToolCallId', 'parentToolCallUuid', 'parentAgentId', 'callerAgentId', 'description', 'swarmIndex', 'runInBackground', 'model', 'thinkingEffort', 'taskId'),
  ],
  ['subagent.started', set('subagentId')],
  ['swarm_mode.enter', set('agentId', 'trigger')],
  ['swarm_mode.exit', set('agentId')],
  ['task.started', set('agentId', 'info')],
  ['task.terminated', set('agentId', 'info')],
  ['task.waitDelivered', set('agentId', 'keys')],
  ['token_counting.measured', set('agentId', 'length', 'tokens')],
  ['token_counting.rebased', set('agentId', 'length', 'tokens', 'measured')],
  ['token_counting.truncated', set('agentId', 'length', 'tokens')],
  ['token_counting.turn_recorded', set('agentId', 'length', 'tokens', 'turnId')],
  ['tool_select.initialized', set('agentId', 'tools')],
  ['tool_select.tools_changed', set('agentId', 'added', 'removed')],
  ['tools.register_user_tool', set('agentId', 'name', 'description', 'parameters', 'disclosure')],
  ['tools.reset_active_tools', set('agentId')],
  ['tools.set_active_tools', set('agentId', 'names')],
  ['tools.settled', set('agentId', 'tools')],
  ['tools.unregister_user_tool', set('agentId', 'name')],
  ['tools.update_store', set('agentId', 'key', 'value')],
  ['tower_mode.enter', set('agentId', 'sessionId')],
  ['tower_mode.exit', set('agentId')],
  ['turn.cancel', set('agentId', 'turnId', 'target', 'reason')],
  ['turn.ended', set('agentId', 'turnId', 'reason', 'error', 'durationMs', 'stopReason', 'requestId', 'replyModel', 'modelSteps', 'continuation')],
  ['turn.prompt', set('agentId', 'input', 'origin', 'promptId', 'turnId', 'trigger')],
  ['turn.steer', set('agentId', 'input', 'origin', 'messageId', 'promptIds', 'turnId')],
  ['turn.step.interrupted', set('agentId', 'turnId', 'step', 'stepId', 'reason', 'message')],
  ['turn.step.retrying', set('agentId', 'turnId', 'step', 'stepId', 'failedAttempt', 'nextAttempt', 'maxAttempts', 'delayMs', 'errorName', 'errorMessage', 'statusCode')],
  ['usage.record', set('agentId', 'model', 'usage', 'usageScope')],
  // Older record types the official reader still accepts.
  ['context.update_token_count', set('tokenCount')],
  ['micro_compaction.apply', set('cutoff')],
  ['staleGuard.recorded', set('path', 'mtimeMs')],
  ['staleGuard.cleared', set()],
]);

/** `ContextMessage` as persisted in `context.append_message`. */
export const KC_MESSAGE_FIELDS: ReadonlySet<string> = set(
  'role', 'name', 'content', 'toolCalls', 'toolCallId', 'partial', 'tools', 'id', 'providerMessageId', 'origin', 'isError',
  'toolCallDisplays', 'note', 'usage', 'llmTiming', 'durationMs',
);

/** `ToolCall`: the flat form of protocol 1.1 on, and the `function` wrapper of 1.0. */
export const KC_TOOL_CALL_FIELDS: ReadonlySet<string> = set('type', 'id', 'name', 'arguments', 'argumentsError', 'extras', 'passthrough', 'rawId', '_streamIndex', 'function');

/** `TokenUsage` (packages/core/src/llm/usage.ts). */
export const KC_USAGE_FIELDS: ReadonlySet<string> = set('inputOther', 'output', 'inputCacheRead', 'inputCacheCreation', 'raw');

/** Loop event subtype to its fields (`LoopRecordedEvent`). */
export const KC_LOOP_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['step.begin', set('type', 'uuid', 'turnId', 'step')],
  [
    'step.end',
    set(
      'type', 'uuid', 'turnId', 'step', 'finishReason', 'usage', 'llmFirstTokenLatencyMs', 'llmStreamDurationMs', 'llmRequestBuildMs',
      'llmServerFirstTokenMs', 'llmServerDecodeMs', 'llmClientConsumeMs', 'llmClientBlockedMs', 'messageId', 'providerFinishReason', 'rawFinishReason',
    ),
  ],
  ['content.part', set('type', 'stepUuid', 'part', 'block', 'startedAt', 'durationMs', 'uuid', 'turnId', 'step')],
  ['tool.call', set('type', 'stepUuid', 'toolCallId', 'callIndex', 'rawId', 'name', 'args', 'argsRaw', 'argumentsError', 'extras', 'passthrough', 'display', 'uuid', 'turnId', 'step')],
  ['tool.result', set('type', 'toolCallId', 'result', 'parentUuid')],
]);

/** `tool.result` `result`, with the tool message attributes it carries (core/src/llm/message.ts). */
export const KC_TOOL_RESULT_FIELDS: ReadonlySet<string> = set('output', 'isError', 'note', 'durationMs', 'stopTurn', 'detached');

/** Content part type to its fields (core/src/llm/message.ts `ContentPart`). */
const PART_BASE = ['type', 'contentType', 'meta', 'passthrough'];
export const KC_PART_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['text', set(...PART_BASE, 'text')],
  ['think', set(...PART_BASE, 'think', 'encrypted', 'detailsIndex', 'hidden', 'reasoningKey')],
  ['image_url', set('type', 'imageUrl', 'omitted')],
  ['audio_url', set('type', 'audioUrl', 'omitted')],
  ['video_url', set('type', 'videoUrl', 'omitted')],
]);

/**
 * `PromptOrigin` kinds a person typed. Every other kind (injection,
 * system_trigger, skill_activation, plugin_command, shell_command,
 * compaction_summary, task, cron_job, cron_missed, hook_result, retry) is
 * text the agent put into the conversation.
 */
export const KC_TYPED_ORIGINS: ReadonlySet<string> = set('user');

/** Every `PromptOrigin` kind of the manifest. */
export const KC_ORIGINS: ReadonlySet<string> = set(
  'user', 'skill_activation', 'plugin_command', 'injection', 'shell_command', 'compaction_summary', 'system_trigger', 'task', 'cron_job',
  'cron_missed', 'hook_result', 'retry',
);

// ---------------------------------------------------------------- Kimi CLI

/** A persisted wire line, `WireMessageRecord`. Its metadata header (`type`, `protocol_version`) is a subset of Kimi Code's. */
export const KL_RECORD_FIELDS: ReadonlySet<string> = set('timestamp', 'message');
export const KL_ENVELOPE_FIELDS: ReadonlySet<string> = set('type', 'payload');

/** Wire message type to its payload fields. `ApprovalRequestResolved` is the pre-1.1 name of `ApprovalResponse`. */
export const KL_PAYLOAD_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['TurnBegin', set('user_input')],
  ['SteerInput', set('user_input')],
  ['TurnEnd', set()],
  ['StepBegin', set('n')],
  ['StepInterrupted', set()],
  ['StepRetry', set('n', 'next_attempt', 'max_attempts', 'wait_s', 'error_type', 'status_code')],
  ['CompactionBegin', set()],
  ['CompactionEnd', set()],
  ['HookTriggered', set('event', 'target', 'hook_count')],
  ['HookResolved', set('event', 'target', 'action', 'reason', 'duration_ms')],
  ['MCPLoadingBegin', set()],
  ['MCPLoadingEnd', set()],
  ['StatusUpdate', set('context_usage', 'context_tokens', 'max_context_tokens', 'token_usage', 'message_id', 'plan_mode', 'mcp_status')],
  ['Notification', set('id', 'category', 'type', 'source_kind', 'source_id', 'title', 'body', 'severity', 'created_at', 'payload')],
  ['ContentPart', set('type', 'text', 'think', 'encrypted', 'image_url', 'audio_url', 'video_url')],
  ['ToolCall', set('type', 'id', 'function', 'extras')],
  ['ToolCallPart', set('arguments_part')],
  ['ToolResult', set('tool_call_id', 'return_value')],
  ['ApprovalResponse', set('request_id', 'response', 'feedback')],
  ['ApprovalRequestResolved', set('request_id', 'response', 'feedback')],
  ['SubagentEvent', set('parent_tool_call_id', 'task_tool_call_id', 'agent_id', 'subagent_type', 'event')],
  ['PlanDisplay', set('content', 'file_path')],
  ['BtwBegin', set('id', 'question')],
  ['BtwEnd', set('id', 'response', 'error')],
  [
    'ApprovalRequest',
    set('id', 'tool_call_id', 'sender', 'action', 'description', 'source_kind', 'source_id', 'agent_id', 'subagent_type', 'source_description', 'display'),
  ],
  ['ToolCallRequest', set('id', 'name', 'arguments')],
  ['QuestionRequest', set('id', 'tool_call_id', 'questions')],
  ['HookRequest', set('id', 'subscription_id', 'event', 'target', 'input_data')],
]);

/** kosong `TokenUsage`. */
export const KL_USAGE_FIELDS: ReadonlySet<string> = set('input_other', 'output', 'input_cache_read', 'input_cache_creation');

/** kosong `ToolReturnValue`. */
export const KL_RETURN_FIELDS: ReadonlySet<string> = set('is_error', 'output', 'message', 'display', 'extras');

/** kosong `ToolCall.FunctionBody`. */
export const KL_FUNCTION_FIELDS: ReadonlySet<string> = set('name', 'arguments');

/** kosong content part type to its fields. */
export const KL_PART_FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['text', set('type', 'text')],
  ['think', set('type', 'think', 'encrypted')],
  ['image_url', set('type', 'image_url')],
  ['audio_url', set('type', 'audio_url')],
  ['video_url', set('type', 'video_url')],
]);

/** A line of `context.jsonl`: kosong `Message`, plus the bookkeeping roles kimi-cli writes into the same file. */
export const KL_CONTEXT_FIELDS: ReadonlySet<string> = set('role', 'name', 'content', 'tool_calls', 'tool_call_id', 'partial', 'token_count', 'id');
export const KL_CONTEXT_ROLES: ReadonlySet<string> = set('system', 'user', 'assistant', 'tool', '_system_prompt', '_checkpoint', '_usage');

/**
 * Field catalogue for GitHub Copilot CLI session event logs (events.jsonl).
 *
 * Generated from the public SDK types at microsoft/copilot-sdk b66e831 (nodejs/src/generated/session-events.ts
 * and go/rpc/zsession_events.go, both generated from the CLI's session-events.schema.json). The Go file lists
 * 169 event types and the TypeScript file 160; this catalogue holds their union, plus types seen in
 * published parsers' fixtures but absent from the schema (see EXTRA_TYPES). Data fields are listed only for
 * the event types the adapter maps; passthrough types are recognised by name and kept whole as meta events.
 * Anything outside this file is drift and shows up in doctor.
 */

const set = (...xs: string[]): ReadonlySet<string> => new Set(xs);

/** Envelope fields of every event line. */
export const ENVELOPE_FIELDS = set('agentId', 'checkpoint', 'data', 'ephemeral', 'id', 'occurredAt', 'parentId', 'timestamp', 'type');

/** Every event type in the pinned schema (TypeScript and Go union). */
export const SCHEMA_TYPES: ReadonlySet<string> = new Set([
  'abort', 'agent.interrupted', 'assistant.fusion_phase_activity', 'assistant.fusion_phase_completed',
  'assistant.fusion_phase_failed', 'assistant.fusion_phase_started', 'assistant.idle', 'assistant.intent',
  'assistant.message', 'assistant.message_delta', 'assistant.message_start', 'assistant.reasoning',
  'assistant.reasoning_delta', 'assistant.server_tool_progress', 'assistant.streaming_delta',
  'assistant.tool_call_delta', 'assistant.turn_end', 'assistant.turn_retry', 'assistant.turn_start',
  'assistant.usage', 'auto_mode_recovery.outcome', 'auto_mode_recovery_consent.completed',
  'auto_mode_recovery_consent.requested', 'auto_mode_switch.completed', 'auto_mode_switch.requested',
  'capabilities.changed', 'command.completed', 'command.execute', 'command.queued', 'commands.changed',
  'elicitation.completed', 'elicitation.requested', 'exit_plan_mode.completed', 'exit_plan_mode.requested',
  'external_tool.completed', 'external_tool.requested', 'hook.end', 'hook.progress', 'hook.start',
  'human_response.recorded', 'ide.add_file_reference', 'ide.connection_changed', 'ide.elicitation_complete',
  'ide.selection_changed', 'instruction.update', 'mcp.headers_refresh_completed', 'mcp.headers_refresh_required',
  'mcp.oauth_completed', 'mcp.oauth_recovery_completed', 'mcp.oauth_required', 'mcp.prompts.list_changed',
  'mcp.resources.list_changed', 'mcp.tools.list_changed', 'mcp_app.tool_call_complete', 'model.call_failure',
  'model.call_final_result', 'model.call_finished', 'model.call_start', 'pending_messages.modified',
  'permission.assentDetected', 'permission.carriedForward', 'permission.completed',
  'permission.contextualAuthorization', 'permission.messageAuthorization', 'permission.messageAuthorizationDegraded',
  'permission.messageAuthorizationRead', 'permission.requested', 'prompt_cache_break', 'sampling.completed',
  'sampling.requested', 'sandbox.decision', 'session.auto_mode_resolved', 'session.auto_tier_recommendation',
  'session.auto_tier_switch_failed', 'session.autopilot_objective_changed', 'session.autopilot_stopped',
  'session.background_tasks_changed', 'session.binary_asset', 'session.canvas.closed', 'session.canvas.opened',
  'session.canvas.recorded', 'session.canvas.registry_changed', 'session.canvas.removed',
  'session.canvas.unavailable', 'session.compaction_complete', 'session.compaction_start',
  'session.compaction_summarized', 'session.completion_receipt', 'session.context_changed', 'session.context_cleared',
  'session.custom_agents_updated', 'session.custom_notification', 'session.error',
  'session.extensions.attachments_pushed', 'session.extensions_loaded', 'session.feedback_nudge',
  'session.fusion_completed', 'session.fusion_resolved', 'session.fusion_route_failed',
  'session.fusion_route_started', 'session.handoff', 'session.idle', 'session.indexed_search', 'session.info',
  'session.journal_link', 'session.managed_plugin_progress', 'session.managed_settings_enforced',
  'session.managed_settings_resolved', 'session.mcp_server_needs_reconnect', 'session.mcp_server_removed',
  'session.mcp_server_status_changed', 'session.mcp_server_tools_loaded', 'session.mcp_servers_loaded',
  'session.mode_changed', 'session.mode_notice_delivered', 'session.model_change', 'session.model_deselected',
  'session.permission_recovery', 'session.permissions_changed', 'session.plan_changed', 'session.quota_observation',
  'session.remote_steerable_changed', 'session.resume', 'session.sandbox_state_changed', 'session.schedule_cancelled',
  'session.schedule_created', 'session.schedule_rearmed', 'session.sensitivity_label_observation',
  'session.session_limits_changed', 'session.shutdown', 'session.skills_loaded', 'session.snapshot_rewind',
  'session.start', 'session.task_complete', 'session.title_changed', 'session.todos_changed', 'session.tools_updated',
  'session.truncation', 'session.usage_checkpoint', 'session.usage_info', 'session.warning',
  'session.workspace_file_changed', 'session_limits_exhausted.completed', 'session_limits_exhausted.requested',
  'skill.context_delivered', 'skill.context_delivered_ref', 'skill.invoked', 'skill.invoked_ref',
  'subagent.completed', 'subagent.configured', 'subagent.deselected', 'subagent.failed', 'subagent.selected',
  'subagent.started', 'system.message', 'system.notification', 'tool.execution_complete', 'tool.execution_progress',
  'tool.execution_start', 'tool.shell_output', 'tool.user_requested', 'tool_search.activated', 'ui.ephemeral_query',
  'user.message', 'user_input.completed', 'user_input.requested', 'workflow.run_settled', 'workflow.run_started',
  'workflow.run_updated',
]);

/**
 * Types the schema marks `ephemeral: true` ("transient and not persisted to the session event log on
 * disk"). They should never appear in events.jsonl; when one does, it is read like any other event.
 */
export const EPHEMERAL_TYPES: ReadonlySet<string> = new Set([
  'assistant.fusion_phase_activity', 'assistant.fusion_phase_started', 'assistant.idle', 'assistant.intent',
  'assistant.message_delta', 'assistant.message_start', 'assistant.reasoning_delta', 'assistant.server_tool_progress',
  'assistant.streaming_delta', 'assistant.tool_call_delta', 'assistant.usage', 'auto_mode_recovery.outcome',
  'auto_mode_recovery_consent.completed', 'auto_mode_recovery_consent.requested', 'auto_mode_switch.completed',
  'auto_mode_switch.requested', 'capabilities.changed', 'command.completed', 'command.execute', 'command.queued',
  'commands.changed', 'elicitation.completed', 'elicitation.requested', 'exit_plan_mode.completed',
  'exit_plan_mode.requested', 'external_tool.completed', 'hook.progress', 'ide.add_file_reference',
  'ide.connection_changed', 'ide.elicitation_complete', 'ide.selection_changed', 'mcp.headers_refresh_completed',
  'mcp.headers_refresh_required', 'mcp.oauth_completed', 'mcp.oauth_required', 'mcp.prompts.list_changed',
  'mcp.resources.list_changed', 'mcp.tools.list_changed', 'mcp_app.tool_call_complete', 'model.call_failure',
  'model.call_finished', 'pending_messages.modified', 'sampling.completed', 'sampling.requested',
  'session.auto_tier_recommendation', 'session.auto_tier_switch_failed', 'session.autopilot_stopped',
  'session.background_tasks_changed', 'session.canvas.closed', 'session.canvas.opened',
  'session.canvas.registry_changed', 'session.canvas.unavailable', 'session.compaction_summarized',
  'session.custom_agents_updated', 'session.custom_notification', 'session.extensions.attachments_pushed',
  'session.extensions_loaded', 'session.feedback_nudge', 'session.fusion_route_started', 'session.idle',
  'session.indexed_search', 'session.managed_plugin_progress', 'session.managed_settings_enforced',
  'session.managed_settings_resolved', 'session.mcp_server_needs_reconnect', 'session.mcp_server_removed',
  'session.mcp_server_status_changed', 'session.mcp_server_tools_loaded', 'session.mcp_servers_loaded',
  'session.quota_observation', 'session.sandbox_state_changed', 'session.sensitivity_label_observation',
  'session.skills_loaded', 'session.snapshot_rewind', 'session.title_changed', 'session.todos_changed',
  'session.tools_updated', 'session.usage_info', 'session_limits_exhausted.completed',
  'session_limits_exhausted.requested', 'tool.execution_progress', 'tool.shell_output', 'ui.ephemeral_query',
  'user_input.completed', 'user_input.requested', 'workflow.run_settled', 'workflow.run_started',
  'workflow.run_updated',
]);

/** Top-level `data` fields of each mapped event type. */
export const DATA_FIELDS: Record<string, ReadonlySet<string>> = {
  'session.start': set(
    'alreadyInUse', 'autoTier', 'autoTierManaged', 'context', 'contextTier', 'contextTierManaged', 'copilotVersion',
    'detachedFromSpawningParentSessionId', 'githubMcpToolConfig', 'maxToolTurns', 'producer', 'providerId',
    'providerRouting', 'reasoningEffort', 'reasoningEffortManaged', 'reasoningEffortModel', 'reasoningSummary',
    'remoteSteerable', 'selectedModel', 'sessionId', 'sessionLimits', 'startTime', 'verbosity', 'version',
  ),
  'session.resume': set(
    'alreadyInUse', 'autoTier', 'autoTierManaged', 'context', 'contextTier', 'contextTierManaged',
    'continuePendingWork', 'eventCount', 'eventsFileSizeBytes', 'maxToolTurns', 'providerId', 'providerRouting',
    'reasoningEffort', 'reasoningEffortManaged', 'reasoningEffortModel', 'reasoningSummary', 'remoteSteerable',
    'responsesReasoningKept', 'responsesReasoningOverridden', 'resumeTime', 'selectedModel', 'sessionLimits',
    'sessionWasActive', 'verbosity',
  ),
  'session.context_changed': set(
    'baseCommit', 'branch', 'cwd', 'gitRoot', 'headCommit', 'hostType', 'pendingGitContext', 'repository',
    'repositoryHost',
  ),
  'session.model_change': set(
    'autoTier', 'autoTierManaged', 'cause', 'contextTier', 'contextTierManaged', 'newModel', 'previousAutoTier',
    'previousModel', 'previousProviderId', 'previousReasoningEffort', 'previousReasoningSummary', 'previousVerbosity',
    'providerId', 'providerRouting', 'reasoningEffort', 'reasoningEffortManaged', 'reasoningEffortModel',
    'reasoningInvalidated', 'reasoningSummary', 'source', 'verbosity',
  ),
  'session.title_changed': set(
    'title',
  ),
  'session.error': set(
    'dlpBlock', 'eligibleForAutoSwitch', 'errorCode', 'errorType', 'message', 'originatingMessageId',
    'providerCallId', 'providerErrorCode', 'providerErrorParam', 'providerErrorType', 'remediation',
    'serviceRequestId', 'stack', 'statusCode', 'turnId', 'url',
  ),
  'session.compaction_complete': set(
    'activeWorkflowSummary', 'attemptMetrics', 'behaviorModelId', 'checkpointNumber', 'checkpointPath',
    'clientRequestId', 'compactionAttemptId', 'compactionTokensUsed', 'conversationTokens', 'customInstructions',
    'error', 'execution', 'failureDiagnostics', 'failureReason', 'fusion', 'initialModel', 'messagesRemoved', 'model',
    'outcome', 'outcomeReason', 'postCompactionTokens', 'preCompactionMessagesLength', 'preCompactionTokens',
    'reasoningEffort', 'reasoningPruned', 'requestId', 'responsesReasoning', 'serviceRequestId', 'statusCode',
    'success', 'summarizerProgress', 'summaryContent', 'switchTargetModel', 'systemTokens', 'targetPromptTokenLimit',
    'tokenAccountingBasis', 'tokenLimit', 'tokensRemoved', 'toolDefinitionsTokens', 'trigger',
  ),
  'session.truncation': set(
    'compactionAttemptId', 'messagesRemovedDuringTruncation', 'performedBy', 'postTruncationMessagesLength',
    'postTruncationTokensInMessages', 'preTruncationMessagesLength', 'preTruncationTokensInMessages', 'tokenLimit',
    'tokensRemovedDuringTruncation',
  ),
  'session.snapshot_rewind': set(
    'eventIds', 'eventsRemoved', 'upToEventId',
  ),
  'session.shutdown': set(
    'accountingSnapshot', 'agentInvocationCounts', 'agentMetrics', 'codeChanges', 'conversationTokens',
    'currentModel', 'currentTokens', 'errorReason', 'eventsFileSizeBytes', 'modelMetrics', 'providerModelMetrics',
    'sessionStartTime', 'shutdownType', 'systemTokens', 'tokenDetails', 'toolDefinitionsTokens',
    'toolUsageRequestIds', 'totalApiDurationMs', 'totalNanoAiu', 'totalPremiumRequests', 'usageAccountingWatermarks',
  ),
  'session.usage_checkpoint': set(
    'accountingSnapshot', 'agentInvocationCounts', 'modelCacheState', 'promptCacheBreakState', 'providerModelMetrics',
    'toolUsageRequestIds', 'totalNanoAiu', 'totalPremiumRequests', 'usageAccountingWatermarks',
  ),
  'user.message': set(
    'agentAuthored', 'agentMode', 'attachments', 'causalDependencies', 'clientTurnId', 'content', 'delivery',
    'hasSubmittedTask', 'hostInstructionsAfter', 'hostInstructionsBefore', 'interactionId', 'isAutopilotContinuation',
    'messageId', 'nativeDocumentPathFallbackPaths', 'parentAgentTaskId', 'responsesReasoning', 'responsesTextFormat',
    'source', 'supportedNativeDocumentMimeTypes', 'transformedContent', 'turnId',
  ),
  'system.message': set(
    'content', 'contentBlocks', 'interactionId', 'metadata', 'name', 'role',
  ),
  'system.notification': set(
    'causalDependencies', 'content', 'kind', 'responsesReasoning', 'responsesTextFormat',
  ),
  'assistant.turn_start': set(
    'agentMode', 'interactionId', 'model', 'parentToolCallId', 'toolTurnBudget', 'turnId',
  ),
  'assistant.turn_end': set(
    'model', 'parentToolCallId', 'turnId',
  ),
  'assistant.message': set(
    'apiCallId', 'chunkCount', 'chunkIndex', 'citations', 'clientRequestId', 'content', 'encryptedContent', 'fusion',
    'interactionId', 'messageId', 'model', 'originatingMessageId', 'outputTokens', 'phase', 'providerId',
    'reasoningBlocks', 'reasoningOpaque', 'reasoningText', 'reasoningWireField', 'requestId', 'rte', 'serverTools',
    'serviceRequestId', 'toolRequests', 'turnId',
  ),
  'assistant.reasoning': set(
    'apiCallId', 'content', 'fusion', 'isByok', 'model', 'reasoningId', 'rte', 'turnId',
  ),
  'assistant.usage': set(
    'acceptedPredictionTokens', 'accounting', 'afterResume', 'aiCreditsStatus', 'apiCallId', 'apiEndpoint',
    'attemptIndex', 'availableToolCount', 'byokKind', 'cacheDetailsReported', 'cacheExpiresAt',
    'cachePolicyTtlSeconds', 'cacheReadTokens', 'cacheTtlSeconds', 'cacheWriteTokens', 'contentFilterTriggered',
    'copilotUsage', 'cost', 'customToolCallCount', 'duration', 'finishReason', 'frontierSource', 'fusion',
    'inferenceGateway', 'initiator', 'inputTokens', 'instructionUpdateDeliveryId', 'instructionUpdateLatestEventId',
    'interTokenLatencyMs', 'interactionType', 'isAuto', 'isByok', 'logicalRequestId', 'maxOutputTokens',
    'maxPromptTokens', 'model', 'modelDisplayName', 'modelProvider', 'numToolCalls', 'orphanToolCallCount',
    'outputTokens', 'outputTtftMs', 'promptCacheCreditsBucket', 'promptCacheTtlReason', 'provider', 'providerCallId',
    'providerType', 'quotaSnapshots', 'reasoningEffort', 'reasoningSummary', 'reasoningTokens',
    'rejectedPredictionTokens', 'requestBodyBytes', 'requestBodyCompressionFallback',
    'requestBodyCompressionFallbackFrom', 'requestBodyCompressionRejectedStatus', 'requestBodyEncoding',
    'requestBodyWireBytes', 'responseModel', 'resumeGeneration', 'retryIndex', 'routedAutoTier', 'rte',
    'serviceRequestId', 'thinkingDroppedBlocks', 'thinkingDroppedReasons', 'timeToFirstTokenMs', 'toolCounts',
    'toolTokenCount', 'transport', 'unmatchedToolResultCount', 'websocketFallbackAfterMs',
    'websocketFallbackCloseCode', 'websocketFallbackErrorKind', 'websocketFallbackReason',
    'websocketFallbackReconnectAttempted', 'websocketFallbackStartedThisCall', 'websocketFallbackStatusCode',
  ),
  'abort': set(
    'reason',
  ),
  'tool.user_requested': set(
    'arguments', 'toolCallId', 'toolName',
  ),
  'tool.execution_start': set(
    'arguments', 'displayVerbatim', 'fusion', 'mcpConfigServerName', 'mcpConfigSource', 'mcpServerDisplayName',
    'mcpServerName', 'mcpToolName', 'mcpTransport', 'model', 'programToolCallId', 'readOnly', 'rte', 'shellToolInfo',
    'toolCallId', 'toolDescription', 'toolName', 'toolTitle', 'turnId',
  ),
  'tool.execution_complete': set(
    'causalDependencies', 'error', 'fileEdits', 'fusion', 'interactionId', 'isUserRequested', 'mcpMeta', 'model',
    'programToolCallId', 'result', 'rte', 'sandboxed', 'shellExecution', 'success', 'toolCallId', 'toolDescription',
    'toolTelemetry', 'toolUsage', 'turnId',
  ),
  'subagent.started': set(
    'agentDescription', 'agentDisplayName', 'agentName', 'agentType', 'executionMode', 'interactionId', 'model',
    'modelSelectionSource', 'parentId', 'resumable', 'taskModelSource', 'toolCallId', 'workflowRunId',
  ),
  'subagent.completed': set(
    'agentDisplayName', 'agentName', 'cancelled', 'configuredModelMatchesActual', 'configuredModelPreference',
    'durationMs', 'explicitModelMatchesPreference', 'explicitModelOverride', 'firstDispatchedModel', 'interactionId',
    'model', 'modelOverrideReason', 'modelSelectionSource', 'toolCallId', 'totalTokens', 'totalToolCalls',
  ),
  'subagent.failed': set(
    'agentDisplayName', 'agentName', 'configuredModelMatchesActual', 'configuredModelPreference', 'durationMs',
    'error', 'explicitModelMatchesPreference', 'explicitModelOverride', 'firstDispatchedModel', 'interactionId',
    'model', 'modelOverrideReason', 'modelSelectionSource', 'toolCallId', 'totalTokens', 'totalToolCalls',
  ),
  'session.compaction_start': set(
    'compactionAttemptId', 'conversationTokens', 'currentTokens', 'execution', 'model', 'rejectedRequestTokens',
    'rejectionKind', 'retainedInputMessages', 'switchTargetModel', 'systemTokens', 'targetPromptTokenLimit',
    'tokenLimit', 'toolDefinitionsTokens', 'trigger',
  ),
};

/** session.start context, session.resume context and session.context_changed data (WorkingDirectoryContext). */
export const CONTEXT_FIELDS = set(
  'baseCommit', 'branch', 'cwd', 'gitRoot', 'headCommit', 'hostType', 'pendingGitContext', 'repository',
  'repositoryHost',
);

/** assistant.message toolRequests[] (AssistantMessageToolRequest). */
export const TOOL_REQUEST_FIELDS = set(
  'arguments', 'caller', 'intentionSummary', 'mcpServerDisplayName', 'mcpServerName', 'mcpToolName', 'name',
  'toolCallId', 'toolTitle', 'type',
);

/** tool.execution_complete result (ToolExecutionCompleteResult). */
export const TOOL_RESULT_FIELDS = set(
  'binaryResultsForLlm', 'citableSources', 'content', 'contents', 'detailedContent', 'mcpMeta', 'mcpResultMeta',
  'sensitivityLabel', 'structuredContent', 'toolReferences', 'uiResource',
);

/** tool.execution_complete error (ToolExecutionCompleteError). */
export const TOOL_ERROR_FIELDS = set(
  'code', 'message', 'remediation',
);

/** assistant.usage data and session.usage_record data.usage (AssistantUsageData). */
export const USAGE_FIELDS = set(
  'acceptedPredictionTokens', 'accounting', 'afterResume', 'aiCreditsStatus', 'apiCallId', 'apiEndpoint',
  'attemptIndex', 'availableToolCount', 'byokKind', 'cacheDetailsReported', 'cacheExpiresAt', 'cachePolicyTtlSeconds',
  'cacheReadTokens', 'cacheTtlSeconds', 'cacheWriteTokens', 'contentFilterTriggered', 'copilotUsage', 'cost',
  'customToolCallCount', 'duration', 'finishReason', 'frontierSource', 'fusion', 'inferenceGateway', 'initiator',
  'inputTokens', 'instructionUpdateDeliveryId', 'instructionUpdateLatestEventId', 'interTokenLatencyMs',
  'interactionType', 'isAuto', 'isByok', 'logicalRequestId', 'maxOutputTokens', 'maxPromptTokens', 'model',
  'modelDisplayName', 'modelProvider', 'numToolCalls', 'orphanToolCallCount', 'outputTokens', 'outputTtftMs',
  'promptCacheCreditsBucket', 'promptCacheTtlReason', 'provider', 'providerCallId', 'providerType', 'quotaSnapshots',
  'reasoningEffort', 'reasoningSummary', 'reasoningTokens', 'rejectedPredictionTokens', 'requestBodyBytes',
  'requestBodyCompressionFallback', 'requestBodyCompressionFallbackFrom', 'requestBodyCompressionRejectedStatus',
  'requestBodyEncoding', 'requestBodyWireBytes', 'responseModel', 'resumeGeneration', 'retryIndex', 'routedAutoTier',
  'rte', 'serviceRequestId', 'thinkingDroppedBlocks', 'thinkingDroppedReasons', 'timeToFirstTokenMs', 'toolCounts',
  'toolTokenCount', 'transport', 'unmatchedToolResultCount', 'websocketFallbackAfterMs', 'websocketFallbackCloseCode',
  'websocketFallbackErrorKind', 'websocketFallbackReason', 'websocketFallbackReconnectAttempted',
  'websocketFallbackStartedThisCall', 'websocketFallbackStatusCode',
);

/** usage accounting identity (UsageAccountingIdentity). */
export const ACCOUNTING_FIELDS = set(
  'sequence', 'sourceSessionId', 'usageId',
);

/** session.shutdown modelMetrics[model] (ShutdownModelMetric). */
export const MODEL_METRIC_FIELDS = set(
  'requests', 'tokenDetails', 'totalNanoAiu', 'usage',
);

/** session.shutdown modelMetrics[model].usage (ShutdownModelMetricUsage). */
export const MODEL_METRIC_USAGE_FIELDS = set(
  'cacheReadTokens', 'cacheWriteTokens', 'inputTokens', 'outputTokens', 'reasoningTokens',
);

/** session.shutdown modelMetrics[model].requests (ShutdownModelMetricRequests). */
export const MODEL_METRIC_REQUEST_FIELDS = set(
  'cost', 'count',
);

// ---------------------------------------------------------------------------
// Hand-written additions (everything above is generated from the schema).
// ---------------------------------------------------------------------------

/**
 * Event types real logs carry that the pinned schema does not list.
 *
 * `session.usage_record` is the per-call usage receipt: ccusage reads it as
 * such (rust/adapters/copilot README and parser/session_state.rs @ b3a135b),
 * jazzyalex/agent-sessions' fixture `Resources/Fixtures/stage0/agents/copilot/small.jsonl`
 * @ 387c34a carries it, and the schema's checkpoint and shutdown docs speak of
 * "usage receipts" and per-source "accounting sequence watermarks". Its
 * `data.usage` has the shape of `assistant.usage` data. The adapter maps it.
 *
 * The others appear in that same jazzyalex/agent-sessions fixture (debug and router
 * telemetry of some 2025-2026 releases); they are recognised and kept whole.
 */
export const EXTRA_TYPES: ReadonlySet<string> = new Set([
  'session.usage_record', 'session.tool_baseline', 'model.turn_started', 'model.model_call_started',
  'model.captured_assignment_context', 'model.model_call_success', 'model.message', 'model.response',
  'model.turn_ended', 'model.messages_snapshot', 'model.model_call_failure', 'model.turn_failed',
]);

/** `session.usage_record` data (from the fixtures named above). */
export const USAGE_RECORD_FIELDS = set('usage', 'apiCallIdFromUsageId');

/**
 * Data fields older releases wrote that the current schema no longer lists.
 * Before the `agentId` envelope field, sub-agent events carried the launching
 * tool call as `data.parentToolCallId` (jazzyalex/agent-sessions fixture above, and its
 * Copilot CLI guide: "subagent work is joined to its parent through
 * parentToolCallId").
 */
const LEGACY_DATA_FIELDS: Record<string, readonly string[]> = {
  'assistant.message': ['parentToolCallId'],
  'assistant.reasoning': ['parentToolCallId'],
  'tool.execution_start': ['parentToolCallId'],
  'tool.execution_complete': ['parentToolCallId'],
  'user.message': ['parentToolCallId'],
  // CLI 1.0.11 (jazzyalex/agent-sessions fixture subdir_v1/.../events.jsonl).
  'assistant.turn_end': ['interactionId'],
};
for (const [type, extra] of Object.entries(LEGACY_DATA_FIELDS)) {
  const known = DATA_FIELDS[type];
  if (known) DATA_FIELDS[type] = new Set([...known, ...extra]);
}

/** Token counts whose type is checked (a count that stops being a number is drift, not a zero). */
export const USAGE_COUNT_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const;

/**
 * Keys of workspace.yaml, the small sidecar beside events.jsonl: cwd,
 * git_root, repository and branch (jazzyalex/agent-sessions guide @ 387c34a), `name`
 * (written by /rename, often as a block scalar; jazzyalex/agent-sessions
 * CopilotSessionParser.swift), and id, summary, summary_count, created_at,
 * updated_at (the WorkspaceYAML struct of marcus/sidecar,
 * internal/adapter/copilot/types.go, read 2026-12-04). Only cwd, branch and
 * name are used; the rest are listed so they are not reported as drift.
 */
export const WORKSPACE_FIELDS = set(
  'id', 'cwd', 'git_root', 'repository', 'branch', 'name', 'summary', 'summary_count', 'created_at', 'updated_at',
);

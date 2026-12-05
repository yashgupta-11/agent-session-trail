/**
 * Known Qwen Code record types and fields, from the writer and its types at
 * QwenLM/qwen-code cd7089c4 (packages/core/src/services/
 * chatRecordingService.ts `ChatRecord`, core/turn.ts `ToolCallResponseInfo`,
 * agents/agent-transcript.ts for subagent transcripts). A key, type or
 * subtype missing here is reported by `doctor` as drift.
 */

/** ChatRecord, including TelemetryDeletionIds (utils/message-group-deletion.ts). */
export const RECORD_FIELDS: ReadonlySet<string> = new Set([
  'daemonPromptId', 'uuid', 'parentUuid', 'sessionId', 'timestamp', 'type', 'subtype', 'provenance', 'goalContext',
  'backgroundTurn', 'deliveredTurn', 'teammateTurn', 'cwd', 'version', 'gitBranch', 'promptId', 'message', 'usageMetadata',
  'model', 'clientInitiatedSkills', 'executionContext', 'contextWindowSize', 'toolCallResult', 'systemPayload', 'agentId',
  'agentName', 'agentColor', 'isSidechain', 'agentRunId', 'agentRound', 'externalInputKind', 'externalRecordKey',
  'forkedFrom', 'deletedTelemetryPromptIds', 'deletedTelemetryAgentLaunchIds',
]);

export const RECORD_TYPES: ReadonlySet<string> = new Set(['user', 'assistant', 'tool_result', 'system']);

/** ChatRecord `subtype`, every value of the union. */
export const SUBTYPES: ReadonlySet<string> = new Set([
  'chat_compression', 'memory_catalog_snapshot', 'permission_context_snapshot', 'slash_command', 'ui_telemetry', 'at_command',
  'attribution_snapshot', 'notification', 'background_task_completed', 'cron', 'mid_turn_user_message', 'custom_title',
  'parent_session', 'session_source', 'session_execution_engine', 'omni_recall', 'session_model', 'session_approval_mode',
  'session_workflow_mode', 'rewind', 'agent_bootstrap', 'agent_launch_prompt', 'agent_retry', 'agent_session_ready',
  'file_history_snapshot', 'user_text_elements', 'session_artifact_event', 'session_artifact_snapshot',
  'session_sources_snapshot', 'generated_ui_state', 'branch_checkpoint', 'goal_state', 'goal_runtime', 'goal_turn_end',
  'code_mode_tool_result', 'tool_loop_end', 'realtime_message', 'turn_result', 'turn_attempt', 'managed_session_header_v1',
  'managed_session_event_v1', 'managed_session_commit_v1', 'agent_mention', 'agent_message',
]);

/**
 * User-role subtypes a person typed (or spoke). Every other user-role
 * subtype (notification, cron, goal_runtime, agent_message, agent_mention)
 * is text the agent or another agent wrote into the conversation.
 */
export const TYPED_USER_SUBTYPES: ReadonlySet<string> = new Set(['mid_turn_user_message', 'realtime_message']);

/** `toolCallResult`: Partial<ToolCallResponseInfo> plus `status` and the subagent writer's `durationMs`. */
export const TOOL_CALL_RESULT_FIELDS: ReadonlySet<string> = new Set([
  'projectCodeModeResult', 'callId', 'responseParts', 'resultDisplay', 'error', 'errorType', 'executionStatus', 'contentLength',
  'persistedOutputFiles', 'modelOverride', 'terminateTurn', 'hookStopReason', 'approvalRequired', 'visionBridgeNotice',
  'artifacts', 'policyArtifacts', 'boundaryArtifact', 'status', 'durationMs',
]);

export const EXECUTION_CONTEXT_FIELDS: ReadonlySet<string> = new Set(['modelId', 'authType', 'approvalMode']);

/** Gemini `Content`. */
export const CONTENT_FIELDS: ReadonlySet<string> = new Set(['role', 'parts']);

/** ChatCompressionRecordPayload and its ChatCompressionInfo. */
export const COMPRESSION_FIELDS: ReadonlySet<string> = new Set([
  'info', 'compressedHistory', 'contextPrefixLength', 'summaryPrefixLength', 'promptIds', 'directoryContextIndices', 'completedToolCallIds',
]);

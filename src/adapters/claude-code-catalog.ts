/**
 * Field catalogue for Claude Code transcripts: every record type, subtype and
 * field name the adapter knows. Anything outside it is reported by `doctor`
 * as drift. Built from the structure (key names only) of real transcripts
 * from Claude Code 2.1.285 to 2.1.337, plus record shapes of older public
 * releases (`summary` and `progress` records, `system:api_error`,
 * `system:microcompact_boundary`, older user and assistant fields). Update it
 * when a new release adds fields, after deciding how each one maps.
 */

const set = (...xs: string[]): ReadonlySet<string> => new Set(xs);

/** Fields shared by transcript records of many types. */
export const ENVELOPE = [
  'agentId', 'attachment', 'content', 'cwd', 'dataFlowOn', 'entrypoint', 'gitBranch', 'isMeta', 'isSidechain',
  'parentUuid', 'logicalParentUuid', 'rendered', 'renderedRole', 'sessionId', 'sessionKind', 'session_id', 'slug',
  'subtype', 'timestamp', 'toolLimits', 'type', 'userType', 'uuid', 'version', 'level',
  // older releases
  'teamName', 'agentName',
];

const withEnvelope = (...xs: string[]): ReadonlySet<string> => new Set([...ENVELOPE, ...xs]);

export const USER_FIELDS = withEnvelope(
  'promptId', 'message', 'permissionMode', 'origin', 'promptSource', 'turnOrigin', 'turnPosition', 'rowSource',
  'toolUseResult', 'serverClassifierContext', 'sandboxed', 'sourceToolAssistantUUID', 'permissionDecision',
  'turnCompanion', 'sourceToolUseID', 'toolEndsTurn', 'mcpMeta', 'joinedNoticeLengths', 'joinedNoticeOwn',
  'joinedNoticeRunIds', 'toolDenialKind', 'isVisibleInTranscriptOnly', 'isCompactSummary', 'interruptedMessageId',
  'queueSkipAttachments', 'queueSkipSlashCommands', 'queueTranscriptOnly', 'toolDenialBeforeRun', 'imagePasteIds',
  'turnPromptId', 'toolResultScreened', 'toolResultRemedy', 'sentAtMs', 'resultEndsInWaitingNote',
  'interruptedByCancel', 'ownNote', 'retractedMessageUuids', 'queuePriority', 'interruptedBySendNow',
  'mcpCallNotReadOnly', 'notificationsRead', 'earlierMessages', 'toolResultTypedCommand', 'toolResultFileRefusal',
  'refusedMessageId', 'isVirtual', 'refusalRetry', 'wakeupSource', 'scheduledTaskId', 'scheduledFireId', 'wakeupText',
  // older releases
  'thinkingMetadata', 'todos', 'requestId',
);

export const ASSISTANT_FIELDS = withEnvelope(
  'message', 'thinkingDurationMs', 'apiBlockIndex', 'requestId', 'requestSessionId', 'requestedModel', 'advisorModel', 'effort',
  'perTurnEffort', 'thinkingDisplay', 'serverClassifierRequest', 'requestRef', 'promptCacheRequested',
  'attributionAgent', 'madeBy', 'toolInputStreamMs', 'wireToolInputs', 'wireIngestContext', 'attributionSkill',
  'attributionMcpServer', 'attributionMcpTool', 'isAbortedMidStream', 'staysIfReplyIsCut', 'isApiErrorMessage',
  'closesQuietTurn', 'error', 'apiError', 'failedResponseHadNoToolCall', 'attributionPlugin', 'streamCutCause',
  'apiErrorParams', 'quotaLimits', 'apiErrorStatus', 'apiErrorType', 'resendCannotCure', 'truncatedAfterOutput',
  'refusedMessageId', 'refusingModel',
);

export const MESSAGE_FIELDS = set(
  'model', 'id', 'type', 'role', 'content', 'container', 'stop_reason', 'stop_sequence', 'stop_details', 'usage',
  'input_transformations', 'diagnostics', 'context_management', 'safeguard_results',
);

export const USAGE_FIELDS = set(
  'input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens', 'output_tokens_details',
  'server_tool_use', 'service_tier', 'cache_creation', 'inference_geo', 'iterations', 'speed', 'fallback_credit',
);

/** Content block types and their fields. */
export const BLOCK_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  text: set('type', 'text', 'citations', 'cache_control'),
  thinking: set('type', 'thinking', 'signature'),
  redacted_thinking: set('type', 'data'),
  tool_use: set('type', 'id', 'name', 'input', 'caller', 'cache_control'),
  server_tool_use: set('type', 'id', 'name', 'input', 'caller'),
  mcp_tool_use: set('type', 'id', 'name', 'input', 'server_name'),
  tool_result: set('type', 'tool_use_id', 'content', 'is_error', 'cache_control'),
  mcp_tool_result: set('type', 'tool_use_id', 'content', 'is_error'),
  web_search_tool_result: set('type', 'tool_use_id', 'content', 'caller'),
  web_fetch_tool_result: set('type', 'tool_use_id', 'content', 'caller'),
  code_execution_tool_result: set('type', 'tool_use_id', 'content'),
  bash_code_execution_tool_result: set('type', 'tool_use_id', 'content'),
  text_editor_code_execution_tool_result: set('type', 'tool_use_id', 'content'),
  image: set('type', 'source', 'cache_control'),
  document: set('type', 'source', 'title', 'context', 'citations', 'cache_control'),
  container_upload: set('type', 'file_id'),
};

/** System record subtypes and how each maps. */
export const SYSTEM_SUBTYPES: Readonly<Record<string, ReadonlySet<string>>> = {
  compact_boundary: withEnvelope('compactMetadata'),
  microcompact_boundary: withEnvelope('microcompactMetadata'),
  turn_duration: withEnvelope('durationMs', 'messageCount', 'pendingBackgroundAgentCount', 'pendingWorkflowCount'),
  api_error: withEnvelope('error', 'cause', 'retryInMs', 'retryAttempt', 'maxRetries'),
  model_refusal_no_fallback: withEnvelope('originalModel', 'requestId', 'apiRefusalCategory', 'apiRefusalExplanation', 'refusedUserMessageUuid'),
  away_summary: withEnvelope(),
  bridge_status: withEnvelope('url'),
  informational: withEnvelope('tag'),
  local_command: withEnvelope('commandRun', 'commandOutcome'),
  scheduled_task_fire: withEnvelope('taskId', 'cron', 'prompt', 'taskKind', 'cronKind', 'noOpStreak', 'streakStartedAt', 'foldedUuids'),
  stop_hook_summary: withEnvelope('hookCount', 'hookInfos', 'hookErrors', 'hookAdditionalContext', 'preventedContinuation', 'stopReason', 'hasOutput', 'toolUseID', 'failedHookErrorIndexes'),
};

/** Attachment subtypes. Only queued_command is normalised; the rest are kept as meta events. */
export const ATTACHMENT_SUBTYPES = set(
  'agent_listing_delta', 'auto_mode', 'budget_usd', 'command_permissions', 'compact_file_reference', 'credential_org',
  'date', 'deferred_tools_delta', 'deferred_tools_record', 'diagnostics', 'edited_text_file', 'environment', 'file',
  'fork_briefing', 'goal_status', 'hook_additional_context', 'hook_cancelled', 'hook_non_blocking_error',
  'hook_permission_decision', 'hook_success', 'inlined_image_paths', 'instructions', 'invoked_skills',
  'mcp_instructions_delta', 'model', 'nested_memory', 'prompt_snapshot', 'queued_command', 'read_truncation_notice',
  'remote_session_change', 'session_context', 'session_cron_carry', 'silent_turn_reminder', 'skill_listing',
  'skill_mention', 'task_reminder', 'task_status', 'thinking_drop', 'total_tokens_reminder', 'ultra_effort_enter',
  'ultra_effort_exit',
);
export const ATTACHMENT_FIELDS = withEnvelope('renderedInHumanTurn', 'renderedBesideToolResult');
export const QUEUED_COMMAND_FIELDS = set(
  'type', 'prompt', 'source_uuid', 'delivery_id', 'commandMode', 'origin', 'runId', 'timestamp', 'isMeta', 'reminderId',
  'sendMessageToolAbsent', 'toolsUsedDelta', 'usage', 'humanTurn', 'rowSource', 'resultEndsInWaitingNote', 'typed',
  'imagePasteIds',
);

/** Record types that carry no conversation content and are kept whole as meta events. */
export const PASSTHROUGH_TYPES: Readonly<Record<string, ReadonlySet<string>>> = {
  'agent-name': set('type', 'agentName', 'sessionId'),
  'agent-setting': set('type', 'agentSetting', 'sessionId'),
  'api-request': set('type', 'sessionId', 'agentId', 'id', 'timestamp', 'version', 'querySource', 'shapeHash', 'params', 'keep', 'tail', 'cacheControl', 'requestDigest', 'base', 'thread', 'echoWireToolInputs', 'account'),
  'api-request-blob': set('type', 'sessionId', 'agentId', 'hash', 'message'),
  'api-request-route': set('type', 'provider', 'credential', 'sessionId'),
  'api-request-shape': set('type', 'sessionId', 'agentId', 'shapeHash', 'timestamp', 'version', 'shape'),
  'atis-latch': set('type', 'atis', 'sessionId'),
  'bridge-session': set('type', 'sessionId', 'bridgeSessionId', 'lastSequenceNum', 'ownerAccountUuid', 'ownerOrganizationUuid'),
  'continued-in': set('type', 'timestamp', 'sessionId', 'continuedInSessionId'),
  'cost-state': set('type', 'sessionId', 'totalCostUSD', 'totalAPIDuration', 'totalAPIDurationWithoutRetries', 'totalToolDuration', 'totalLinesAdded', 'totalLinesRemoved', 'totalDuration', 'startTime', 'modelUsage', 'hasUnknownModelCost', 'modelCallCostUSD'),
  'data-flow-incomplete': set('type', 'v', 'sessionId', 'codes'),
  'data-flow-records': set('type', 'v', 'sessionId', 'records', 'snapshot', 'agentId'),
  'derived-from': set('type', 'v', 'sessionId', 'sessions'),
  'file-history-delta': set('type', 'messageId', 'snapshotMessageId', 'trackingPath', 'backup', 'timestamp'),
  'file-history-snapshot': set('type', 'messageId', 'snapshot', 'isSnapshotUpdate'),
  'last-prompt': set('type', 'lastPrompt', 'leafUuid', 'sessionId', 'explicit'),
  mode: set('type', 'mode', 'sessionId'),
  'permission-mode': set('type', 'permissionMode', 'sessionId'),
  'pr-link': set('type', 'sessionId', 'prNumber', 'prUrl', 'prRepository', 'timestamp'),
  'queue-operation': set('type', 'operation', 'timestamp', 'sessionId', 'content', 'reason', 'commandUuid', 'deliveryId'),
  'session-owner': set('type', 'accountUuid', 'organizationUuid', 'via', 'sessionId'),
  'tools-used': set('type', 'tools', 'sessionId'),
  // older releases: hook and tool progress lines
  progress: withEnvelope('data', 'toolUseID', 'parentToolUseID'),
};

/** Record types that set the session title. */
export const TITLE_TYPES: Readonly<Record<string, { field: string; known: ReadonlySet<string> }>> = {
  'custom-title': { field: 'customTitle', known: set('type', 'customTitle', 'sessionId') },
  'ai-title': { field: 'aiTitle', known: set('type', 'aiTitle', 'sessionId') },
  // older releases: a generated summary of the conversation leaf, used as its title
  summary: { field: 'summary', known: set('type', 'summary', 'leafUuid') },
};

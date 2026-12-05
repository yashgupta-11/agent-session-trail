/**
 * Known record shapes of the Roo Code task folders and of the legacy Kilo
 * Code extension (4.x and 5.x, a Roo fork), for drift detection.
 *
 * Built from the upstream types, as a union over their history so files
 * written by any release read clean:
 * - Roo Code (RooCodeInc/Roo-Code, archived; pinned b867ec91, 3.53.0):
 *   `clineAsks`, `clineSays` and `clineMessageSchema` in
 *   packages/types/src/message.ts at every commit that touched it (2025-05
 *   on), src/schemas/index.ts before that, and `ClineAsk`/`ClineSay` in
 *   src/shared/ExtensionMessage.ts from 2024-10 to 2025-05;
 *   `ClineApiReqInfo` (packages/types/src/vscode-extension-host.ts, earlier
 *   src/shared/ExtensionMessage.ts); `historyItemSchema`
 *   (packages/types/src/history.ts, earlier src/schemas/index.ts and
 *   src/shared/HistoryItem.ts); `ApiMessage`
 *   (src/core/task-persistence/apiMessages.ts); the content blocks
 *   `Task.addToApiConversationHistory` writes (src/core/task/Task.ts);
 *   `HistoryIndex` (src/core/task-persistence/TaskHistoryStore.ts);
 *   `taskMetadataSchema` (src/core/context-tracking/FileContextTrackerTypes.ts).
 * - Kilo Code legacy (Kilo-Org/kilocode-legacy, archived; last extension tag
 *   v5.16.2, 660f3a1d): the same files, whose `kilocode_change` blocks add
 *   asks, two `ClineApiReqInfo` fields and two `HistoryItem` fields; unions
 *   over the history of packages/types/src/message.ts and history.ts and,
 *   before 2025-07, src/schemas/index.ts and src/shared/ExtensionMessage.ts.
 *
 * `metadata` (GPT-5 response metadata in Roo 2025, `kiloCode` in Kilo),
 * `checkpoint` and tool `input` hold free-form maps: their keys are data,
 * not schema, and are not checked key by key.
 */
import { LEGACY_BLOCK_FIELDS } from './cline-catalog.js';

const set = (...keys: string[]): ReadonlySet<string> => new Set(keys);
const union = (a: ReadonlySet<string>, ...more: string[]): ReadonlySet<string> => new Set([...a, ...more]);

export interface RooCatalog {
  /** `HistoryItem`: `history_item.json`, an `_index.json` entry, or a VS Code globalState `taskHistory` element. */
  historyItem: ReadonlySet<string>;
  /** `_index.json` itself. */
  historyIndex: ReadonlySet<string>;
  /** `ClineMessage`, one element of `ui_messages.json`. */
  uiMessage: ReadonlySet<string>;
  says: ReadonlySet<string>;
  asks: ReadonlySet<string>;
  /** `ClineApiReqInfo`, the JSON string in an `api_req_started` (or old `api_req_finished`) row. */
  apiReqInfo: ReadonlySet<string>;
  contextCondense: ReadonlySet<string>;
  contextTruncation: ReadonlySet<string>;
  /** `ApiMessage`, one element of `api_conversation_history.json`. */
  apiMessage: ReadonlySet<string>;
  blocks: Record<string, ReadonlySet<string>>;
  taskMetadata: ReadonlySet<string>;
}

const ROO_HISTORY_ITEM = set(
  'id', 'rootTaskId', 'parentTaskId', 'number', 'ts', 'task', 'tokensIn', 'tokensOut', 'cacheWrites', 'cacheReads',
  'totalCost', 'size', 'workspace', 'mode', 'toolProtocol', 'apiConfigName', 'status', 'delegatedToId', 'childIds',
  'awaitingChildId', 'completedByChildId', 'completionResultSummary',
);

const ROO_UI_MESSAGE = set(
  'ts', 'type', 'ask', 'say', 'text', 'images', 'partial', 'reasoning', 'conversationHistoryIndex', 'checkpoint',
  'progressStatus', 'contextCondense', 'contextTruncation', 'isProtected', 'apiProtocol', 'isAnswered', 'metadata',
);

const ROO_SAYS = set(
  'error', 'api_req_started', 'api_req_finished', 'api_req_retried', 'api_req_retry_delayed', 'api_req_rate_limit_wait',
  'api_req_deleted', 'text', 'image', 'reasoning', 'completion_result', 'user_feedback', 'user_feedback_diff', 'command',
  'command_output', 'shell_integration_warning', 'browser_action', 'browser_action_result', 'browser_session_status',
  'mcp_server_request_started', 'mcp_server_response', 'subtask_result', 'checkpoint_saved', 'rooignore_error',
  'diff_error', 'condense_context', 'condense_context_error', 'sliding_window_truncation', 'codebase_search_result',
  'user_edit_todos', 'too_many_tools_warning', 'tool', 'new_task', 'new_task_started', 'inspect_site_result', 'task',
);

const ROO_ASKS = set(
  'followup', 'command', 'command_output', 'completion_result', 'tool', 'api_req_failed', 'resume_task',
  'resume_completed_task', 'mistake_limit_reached', 'browser_action_launch', 'use_mcp_server',
  'auto_approval_max_req_reached',
);

const ROO_API_REQ_INFO = set(
  'request', 'tokensIn', 'tokensOut', 'cacheWrites', 'cacheReads', 'cost', 'cancelReason', 'streamingFailedMessage',
  'apiProtocol',
);

const ROO_API_MESSAGE = set(
  'role', 'content', 'ts', 'isSummary', 'id', 'type', 'summary', 'encrypted_content', 'text', 'reasoning_details',
  'reasoning_content', 'condenseId', 'condenseParent', 'truncationId', 'truncationParent', 'isTruncationMarker',
);

/**
 * Anthropic blocks as Cline's classic extension stores them, plus the two
 * Roo adds in assistant messages: `reasoning` (plain or OpenAI-encrypted
 * reasoning of non-Anthropic providers) and `thoughtSignature` (Gemini's
 * signature, kept for round-tripping).
 */
const ROO_BLOCKS: Record<string, ReadonlySet<string>> = {
  ...LEGACY_BLOCK_FIELDS,
  reasoning: set('type', 'text', 'summary', 'encrypted_content', 'id'),
  thoughtSignature: set('type', 'thoughtSignature'),
};

export const ROO_CATALOG: RooCatalog = {
  historyItem: ROO_HISTORY_ITEM,
  historyIndex: set('version', 'updatedAt', 'entries'),
  uiMessage: ROO_UI_MESSAGE,
  says: ROO_SAYS,
  asks: ROO_ASKS,
  apiReqInfo: ROO_API_REQ_INFO,
  contextCondense: set('cost', 'prevContextTokens', 'newContextTokens', 'summary', 'condenseId'),
  contextTruncation: set('truncationId', 'messagesRemoved', 'prevContextTokens', 'newContextTokens'),
  apiMessage: ROO_API_MESSAGE,
  blocks: ROO_BLOCKS,
  taskMetadata: set('files_in_context'),
};

/**
 * Legacy Kilo Code: Roo's shapes plus its `kilocode_change` additions. Kilo
 * never wrote `history_item.json` or `_index.json` (its task list stayed in
 * VS Code globalState), so the index set is Roo's and unused.
 */
export const KILO_CODE_CATALOG: RooCatalog = {
  ...ROO_CATALOG,
  historyItem: union(ROO_HISTORY_ITEM, 'isFavorited', 'fileNotfound'),
  asks: union(
    ROO_ASKS, 'payment_required_prompt', 'unauthorized_prompt', 'promotion_model_sign_up_required_prompt', 'invalid_model',
    'report_bug', 'condense', 'checkpoint_restore',
  ),
  apiReqInfo: union(ROO_API_REQ_INFO, 'usageMissing', 'inferenceProvider'),
};

/** Token counts in a usage row's JSON payload; a changed type is drift. */
export const ROO_REQ_COUNTS = ['tokensIn', 'tokensOut', 'cacheWrites', 'cacheReads', 'cost'] as const;

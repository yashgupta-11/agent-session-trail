import { join } from 'node:path';
import { list, pathsFingerprint } from '../fsutil.js';
import { readJsonDoc } from '../jsondoc.js';
import type { Attachment, EventBase, SessionEvent, SessionInfoEvent, SessionRef, TokenUsage, UsageEvent } from '../schema.js';
import { arr, bool, checkTypes, defined, isObj, isStr, num, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  ACP_TOOL_CALL_FIELDS,
  ACTION_EVENT_FIELDS,
  AGENT_ERROR_FIELDS,
  BASE_STATE_FIELDS,
  COMPLETION_LOG_FIELDS,
  CONDENSATION_FIELDS,
  CONDENSATION_SUMMARY_FIELDS,
  CONTENT_FIELDS,
  CONTENT_TYPES,
  CONVERSATION_ERROR_FIELDS,
  COST_FIELDS,
  EVENT_FIELDS,
  EVENT_TYPES,
  HOOK_EVENT_FIELDS,
  MESSAGE_EDIT_FIELDS,
  MESSAGE_EVENT_FIELDS,
  MESSAGE_FIELDS,
  METRICS_FIELDS,
  OBSERVATION_EVENT_FIELDS,
  OBSERVATION_FIELDS,
  REACTION_FIELDS,
  REASONING_ITEM_FIELDS,
  REDACTED_THINKING_FIELDS,
  SECURITY_FIELDS,
  STATE_UPDATE_FIELDS,
  STATS_FIELDS,
  STREAMING_DELTA_FIELDS,
  SYSTEM_PROMPT_EVENT_FIELDS,
  THINKING_FIELDS,
  THINKING_TYPES,
  TOKEN_EVENT_FIELDS,
  TOKEN_USAGE_COUNTS,
  TOKEN_USAGE_FIELDS,
  TOOL_CALL_FIELDS,
  USER_REJECT_FIELDS,
} from './openhands-catalog.js';
import { findOpenHands, OPENHANDS_BASE_STATE, OPENHANDS_EVENTS, OPENHANDS_EVENT_FILE, openhandsClaims, openhandsRefFor, openhandsSniff } from './openhands-find.js';
import type { Adapter, ReadContext } from './types.js';

/**
 * OpenHands sessions, as written by OpenHands-CLI 283c6ac3 with
 * software-agent-sdk f6d5bcdc. Locations: openhands-find.ts. Known types and
 * fields: openhands-catalog.ts.
 *
 * One conversation is one folder: `base_state.json` (ConversationState,
 * exclude_none) and `events/event-<index>-<event_id>.json`, one persisted
 * event per file. The index in the filename is sortable numerically (the
 * writer pads to five digits but does not cap the width), and each file's
 * `kind` is its Python class name. The reader emits the state as line 1 and
 * the events in index order from line 2. Common event fields are `id`,
 * `timestamp`, `source`, `parent_id`, `kind`.
 *
 * Events:
 *   - MessageEvent.llm_message (role user, assistant or system) becomes a
 *     message; text content parts are joined, image parts become attachments.
 *     reasoning_content (or thinking_blocks) becomes reasoning and tool_calls
 *     become tool calls. A tool-role message becomes a tool result.
 *   - SystemPromptEvent.system_prompt becomes a system message.
 *   - ActionEvent becomes reasoning (thought, else reasoning_content, else
 *     thinking blocks) and a tool call. A finish action becomes the
 *     assistant's final message instead.
 *   - ObservationEvent becomes a tool result. AgentErrorEvent and
 *     UserRejectObservation become error tool results. A result whose call
 *     was not seen is marked orphan.
 *   - Condensation and CondensationSummaryEvent become compactions.
 *     CondensationRequest, ConversationStateUpdateEvent, TokenEvent,
 *     HookExecutionEvent, LLMCompletionLogEvent, MessageEditEvent,
 *     ReactionEvent, StreamingDeltaEvent, SecurityAnalysisEvent, PauseEvent
 *     and InterruptEvent are kept whole as meta. ACPToolCallEvent becomes a
 *     call and its result. ConversationErrorEvent becomes an agent error.
 *     An unrecognised kind is an unknown record.
 *
 * Usage. `base_state.json` holds `stats.usage_to_metrics`, one Metrics per
 * usage id; Metrics.token_usages has one entry per completion and
 * Metrics.costs one per call. The SDK records the cost before the token
 * usage in telemetry.py, so costs[i] belongs to token_usages[i] when the
 * lists have the same length. Where one cost is recorded per call, this
 * reader follows that order; otherwise it puts the accumulated cost on the
 * last call and invents no per-call split. A metric with no token usage gets
 * one cost-only usage event.
 *
 * Token counts after the SDK's provider normalisation: LiteLLM, OpenAI and
 * Anthropic report `prompt_tokens` with cache reads and writes included, so
 * `input = prompt - cacheRead - cacheWrite`. ACP can report cache tokens
 * separately; when the cache counts exceed the prompt count, `input` is the
 * prompt count as written. `output = completion_tokens`, which includes
 * reasoning, and `reasoning = reasoning_tokens` (a subset, omitted when
 * zero). Cost is in US dollars, as recorded. The timestamp of a paired call
 * comes from its cost entry (epoch seconds); an unpaired accumulated cost
 * has no per-call time. dedupeKey `openhands:<response_id>`, or
 * `openhands:<session>:<usage id>:<index>` when a call has no response id.
 *
 * `line`: 1 for the state, then the event's position in index order (2, 3,
 * ...). A result is orphan when no earlier call in the same stream used its
 * id. No agent version is stored in either file.
 */
export const openhands: Adapter = {
  agent: 'openhands',
  find: findOpenHands,
  refFor: openhandsRefFor,
  async *read(ref, ctx) {
    yield* readOpenHands(ref, ctx);
  },
  fingerprint: (ref) => pathsFingerprint([join(ref.file, OPENHANDS_BASE_STATE), join(ref.file, OPENHANDS_EVENTS)]),
  claims: openhandsClaims,
  sniff: openhandsSniff,
};

/** Bookkeeping shared by the whole conversation stream. */
interface State {
  calls: Set<string>;
}

async function* readOpenHands(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const state: State = { calls: new Set() };
  const base = join(ref.file, OPENHANDS_BASE_STATE);
  const doc = await readJsonDoc(base, ctx.maxLineBytes);
  if ('value' in doc) {
    const value = obj(doc.value);
    if (!value) {
      ctx.report({ type: 'base_state', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line: 1, reason: 'not_an_object', raw: doc.value };
    } else {
      const result = baseState(value, ref);
      ctx.report({ type: 'base_state', status: 'mapped', unknownFields: result.unknownFields });
      yield* result.events;
    }
  } else {
    ctx.report({ type: doc.reason === 'invalid_json' ? '<invalid-json>' : doc.reason === 'line_too_long' ? '<too-large>' : '<read-error>', status: 'invalid', unknownFields: [] });
    const raw = doc.reason === 'line_too_long' ? undefined : doc.raw;
    yield { kind: 'unknown', line: 1, reason: doc.reason, raw, detail: doc.detail };
  }

  let line = 2;
  for (const file of await eventFiles(join(ref.file, OPENHANDS_EVENTS))) {
    const event = await readJsonDoc(file, ctx.maxLineBytes);
    if (!('value' in event)) {
      ctx.report({ type: event.reason === 'invalid_json' ? '<invalid-json>' : event.reason === 'line_too_long' ? '<too-large>' : '<read-error>', status: 'invalid', unknownFields: [] });
      const raw = event.reason === 'line_too_long' ? undefined : event.raw;
      yield { kind: 'unknown', line, reason: event.reason, raw, detail: event.detail };
      line++;
      continue;
    }
    const rec = obj(event.value);
    if (!rec) {
      ctx.report({ type: '<not-an-object>', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line, reason: 'not_an_object', raw: event.value };
      line++;
      continue;
    }
    const result = mapEvent(rec, line, state);
    ctx.report({ type: result.type, status: result.status, unknownFields: result.unknownFields });
    yield* result.events;
    line++;
  }
}

/** Event files in numeric index order; lock files, markers and anything else are ignored. */
async function eventFiles(dir: string): Promise<string[]> {
  const out: { file: string; index: number; name: string }[] = [];
  for (const entry of await list(dir)) {
    if (!entry.file) continue;
    const m = OPENHANDS_EVENT_FILE.exec(entry.name);
    if (m) out.push({ file: join(dir, entry.name), index: Number(m[1]), name: entry.name });
  }
  return out.sort((a, b) => a.index - b.index || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((e) => e.file);
}

function base(rec: Obj, line: number): EventBase {
  return defined({ line, timestamp: toIso(rec.timestamp), recordId: str(rec.id) });
}

interface Mapped {
  events: SessionEvent[];
  type: string;
  status: 'mapped' | 'passthrough' | 'unknown';
  unknownFields: string[];
}

function mapEvent(rec: Obj, line: number, state: State): Mapped {
  const kind = str(rec.kind);
  const unknownFields: string[] = [];
  if (kind === undefined) return { events: [{ ...base(rec, line), kind: 'unknown', reason: 'unknown_record_type', raw: rec }], type: '<no-kind>', status: 'unknown', unknownFields };
  if (!EVENT_TYPES.has(kind)) {
    return { events: [{ ...base(rec, line), kind: 'unknown', reason: 'unknown_record_type', type: kind, raw: rec }], type: kind, status: 'unknown', unknownFields };
  }
  checkTypes(rec, ['id', 'source'], isStr, '', unknownFields);
  const events: SessionEvent[] = [];
  let status: Mapped['status'] = 'mapped';
  switch (kind) {
    case 'MessageEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, MESSAGE_EVENT_FIELDS)));
      events.push(...messageEvent(rec, line, state, unknownFields));
      break;
    case 'SystemPromptEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, SYSTEM_PROMPT_EVENT_FIELDS)));
      events.push(...systemPromptEvent(rec, line, unknownFields));
      break;
    case 'ActionEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, ACTION_EVENT_FIELDS)));
      events.push(...actionEvent(rec, line, state, unknownFields));
      break;
    case 'ObservationEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, OBSERVATION_EVENT_FIELDS)));
      events.push(...observationEvent(rec, line, state, unknownFields));
      break;
    case 'AgentErrorEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, AGENT_ERROR_FIELDS)));
      events.push(...agentErrorEvent(rec, line, state, unknownFields));
      break;
    case 'UserRejectObservation':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, USER_REJECT_FIELDS)));
      events.push(...rejectionEvent(rec, line, state, unknownFields));
      break;
    case 'Condensation':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, CONDENSATION_FIELDS)));
      events.push({ ...base(rec, line), kind: 'compaction', ...defined({ summary: str(rec.summary) }) });
      break;
    case 'CondensationSummaryEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, CONDENSATION_SUMMARY_FIELDS)));
      events.push({ ...base(rec, line), kind: 'compaction', ...defined({ summary: str(rec.summary) }) });
      break;
    case 'ACPToolCallEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, ACP_TOOL_CALL_FIELDS)));
      events.push(...acpEvent(rec, line, state, unknownFields));
      break;
    case 'ConversationErrorEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, CONVERSATION_ERROR_FIELDS)));
      events.push({ ...base(rec, line), kind: 'agent_error', message: str(rec.detail) ?? str(rec.code) ?? 'Conversation error', ...defined({ code: str(rec.code) }) });
      break;
    case 'ConversationStateUpdateEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, STATE_UPDATE_FIELDS)));
      events.push(meta(rec, line, kind));
      status = 'passthrough';
      break;
    case 'TokenEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, TOKEN_EVENT_FIELDS)));
      events.push(meta(rec, line, kind));
      status = 'passthrough';
      break;
    case 'HookExecutionEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, HOOK_EVENT_FIELDS)));
      events.push(meta(rec, line, kind));
      status = 'passthrough';
      break;
    case 'LLMCompletionLogEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, COMPLETION_LOG_FIELDS)));
      events.push(meta(rec, line, kind));
      status = 'passthrough';
      break;
    case 'MessageEditEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, MESSAGE_EDIT_FIELDS)));
      events.push(meta(rec, line, kind));
      status = 'passthrough';
      break;
    case 'ReactionEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, REACTION_FIELDS)));
      events.push(meta(rec, line, kind));
      status = 'passthrough';
      break;
    case 'StreamingDeltaEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, STREAMING_DELTA_FIELDS)));
      events.push(meta(rec, line, kind));
      status = 'passthrough';
      break;
    case 'SecurityAnalysisEvent':
      unknownFields.push(...unknownKeys(rec, union(EVENT_FIELDS, SECURITY_FIELDS)));
      events.push(meta(rec, line, kind));
      status = 'passthrough';
      break;
    case 'CondensationRequest':
    case 'PauseEvent':
    case 'InterruptEvent':
      unknownFields.push(...unknownKeys(rec, EVENT_FIELDS));
      events.push(meta(rec, line, kind));
      status = 'passthrough';
      break;
    default:
      events.push(meta(rec, line, kind));
      status = 'passthrough';
  }
  return { events, type: kind, status, unknownFields };
}

function union(a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> {
  return new Set([...a, ...b]);
}

function meta(rec: Obj, line: number, type: string): SessionEvent {
  return { ...base(rec, line), kind: 'meta', type, raw: rec };
}

function baseState(state: Obj, ref: SessionRef): { events: SessionEvent[]; unknownFields: string[] } {
  const unknownFields = unknownKeys(state, BASE_STATE_FIELDS);
  checkTypes(state, ['id', 'persistence_dir', 'execution_status', 'leaf_event_id'], isStr, '', unknownFields);
  checkTypes(state, ['agent', 'workspace', 'stats'], isObj, '', unknownFields);
  const agent = obj(state.agent);
  const llm = obj(agent?.llm);
  const workspace = obj(state.workspace);
  const stats = obj(state.stats);
  if (agent) checkTypes(agent, ['llm'], isObj, 'agent.', unknownFields);
  if (llm) checkTypes(llm, ['model'], isStr, 'agent.llm.', unknownFields);
  if (workspace) checkTypes(workspace, ['working_dir'], isStr, 'workspace.', unknownFields);
  const info: SessionInfoEvent = {
    kind: 'session_info',
    line: 1,
    ...defined({ sessionId: str(state.id) ?? ref.id, cwd: str(workspace?.working_dir), model: str(llm?.model), usageRecorded: true }),
  };
  const events: SessionEvent[] = [info];
  if (stats) {
    unknownFields.push(...unknownKeys(stats, STATS_FIELDS, 'stats.'));
    checkTypes(stats, ['usage_to_metrics'], isObj, 'stats.', unknownFields);
    const metrics = obj(stats.usage_to_metrics);
    if (metrics) for (const [key, raw] of Object.entries(metrics)) events.push(...metricEvents(key, raw, ref.id, unknownFields));
  }
  return { events, unknownFields };
}

function metricEvents(key: string, raw: unknown, sessionId: string, unknownFields: string[]): UsageEvent[] {
  const m = obj(raw);
  if (!m) {
    unknownFields.push(`stats.usage_to_metrics.${key}:type`);
    return [];
  }
  unknownFields.push(...unknownKeys(m, METRICS_FIELDS, `stats.usage_to_metrics.${key}.`));
  checkTypes(m, ['model_name'], isStr, `stats.usage_to_metrics.${key}.`, unknownFields);
  checkTypes(m, ['accumulated_cost'], (v) => num(v) !== undefined, `stats.usage_to_metrics.${key}.`, unknownFields);
  checkTypes(m, ['costs', 'token_usages', 'response_latencies'], Array.isArray, `stats.usage_to_metrics.${key}.`, unknownFields);
  const tokens = arr(m.token_usages) ?? [];
  const costs = arr(m.costs) ?? [];
  const modelName = str(m.model_name);
  const pairCosts = costs.length > 0 && costs.length === tokens.length;
  const events: UsageEvent[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const u = obj(tokens[i]);
    const path = `stats.usage_to_metrics.${key}.token_usages[${i}]`;
    if (!u) {
      unknownFields.push(`${path}:type`);
      continue;
    }
    unknownFields.push(...unknownKeys(u, TOKEN_USAGE_FIELDS, `${path}.`));
    checkTypes(u, TOKEN_USAGE_COUNTS, (v) => num(v) !== undefined, `${path}.`, unknownFields);
    checkTypes(u, ['model', 'response_id'], isStr, `${path}.`, unknownFields);
    const prompt = num(u.prompt_tokens) ?? 0;
    const completion = num(u.completion_tokens) ?? 0;
    const cacheRead = num(u.cache_read_tokens) ?? 0;
    const cacheWrite = num(u.cache_write_tokens) ?? 0;
    const reasoning = num(u.reasoning_tokens) ?? 0;
    let cost: number | undefined;
    let timestamp: string | undefined;
    if (pairCosts) {
      const c = obj(costs[i]);
      if (c) {
        const p = `stats.usage_to_metrics.${key}.costs[${i}]`;
        unknownFields.push(...unknownKeys(c, COST_FIELDS, `${p}.`));
        checkTypes(c, ['model'], isStr, `${p}.`, unknownFields);
        checkTypes(c, ['cost'], (v) => num(v) !== undefined, `${p}.`, unknownFields);
        checkTypes(c, ['timestamp'], (v) => num(v) !== undefined || isStr(v), `${p}.`, unknownFields);
        cost = num(c.cost);
        timestamp = toIso(c.timestamp);
      }
    }
    const usage: TokenUsage = {
      input: cacheRead + cacheWrite > prompt ? prompt : Math.max(0, prompt - cacheRead - cacheWrite),
      output: completion,
      cacheRead,
      cacheWrite,
      ...(reasoning > 0 ? { reasoning } : {}),
    };
    if (!hasTokens(usage) && cost === undefined) continue;
    const responseId = str(u.response_id);
    const event: UsageEvent = {
      kind: 'usage',
      line: 1,
      ...defined({ model: str(u.model) ?? modelName }),
      usage,
      dedupeKey: responseId ? `openhands:${responseId}` : `openhands:${sessionId}:${key}:${i}`,
      ...defined({ timestamp, cost }),
    };
    events.push(event);
  }
  if (!pairCosts) {
    const accumulated = num(m.accumulated_cost) ?? sumCosts(costs);
    if (accumulated !== undefined && accumulated > 0) {
      const last = events.at(-1);
      if (last) last.cost = accumulated;
      else events.push({ kind: 'usage', line: 1, ...defined({ model: modelName }), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: accumulated, dedupeKey: `openhands:${sessionId}:${key}:cost` });
    }
  }
  return events;
}

function sumCosts(costs: unknown[]): number | undefined {
  let sum = 0;
  let seen = false;
  for (const raw of costs) {
    const c = num(obj(raw)?.cost);
    if (c !== undefined) {
      sum += c;
      seen = true;
    }
  }
  return seen ? sum : undefined;
}

function hasTokens(u: TokenUsage): boolean {
  return u.input > 0 || u.output > 0 || u.cacheRead > 0 || u.cacheWrite > 0 || (u.reasoning ?? 0) > 0;
}

function messageEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  const message = obj(rec.llm_message);
  if (!message) {
    unknownFields.push('llm_message:type');
    return [];
  }
  unknownFields.push(...unknownKeys(message, MESSAGE_FIELDS, 'llm_message.'));
  checkTypes(message, ['role', 'reasoning_content', 'tool_call_id', 'name'], isStr, 'llm_message.', unknownFields);
  checkTypes(message, ['tool_calls'], Array.isArray, 'llm_message.', unknownFields);
  checkTypes(message, ['thinking_blocks', 'responses_reasoning_item'], Array.isArray, 'llm_message.', unknownFields);
  const parts = content(message.content, 'llm_message.content', unknownFields);
  const responseId = str(rec.llm_response_id);
  const out: SessionEvent[] = [];
  const role = str(message.role);
  if (role === 'tool') {
    const callId = str(message.tool_call_id) ?? '';
    const orphan = !state.calls.has(callId);
    out.push({
      ...base(rec, line),
      kind: 'tool_result',
      callId,
      ...defined({ name: str(message.name) }),
      output: parts.text,
      ...(orphan ? { orphan: true } : {}),
      ...(parts.attachments.length > 0 ? { attachments: parts.attachments } : {}),
    });
  } else if (role === 'user' || role === 'assistant' || role === 'system' || role === 'developer') {
    out.push({
      ...base(rec, line),
      kind: 'message',
      role,
      text: parts.text,
      ...(parts.attachments.length > 0 ? { attachments: parts.attachments } : {}),
      ...defined({ messageId: responseId }),
    });
  } else {
    out.push({ ...base(rec, line), kind: 'meta', type: `MessageEvent:role=${role ?? '<missing>'}`, raw: rec });
  }
  out.push(...reasoning(str(message.reasoning_content), message.thinking_blocks, responseId, rec, line, 'llm_message', unknownFields));
  out.push(...toolCalls(message.tool_calls, responseId, rec, line, 'llm_message', state, unknownFields));
  return out;
}

function systemPromptEvent(rec: Obj, line: number, unknownFields: string[]): SessionEvent[] {
  const prompt = obj(rec.system_prompt);
  if (!prompt) {
    unknownFields.push('system_prompt:type');
    return [];
  }
  checkTypes(prompt, ['type', 'text'], isStr, 'system_prompt.', unknownFields);
  const text = str(prompt.text) ?? '';
  return [{ ...base(rec, line), kind: 'message', role: 'system', text }];
}

function actionEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  const out: SessionEvent[] = [];
  const responseId = str(rec.llm_response_id);
  out.push(...reasoning(str(rec.reasoning_content) || thought(rec.thought), rec.thinking_blocks, responseId, rec, line, '', unknownFields));
  const action = obj(rec.action);
  if (action) checkTypes(action, ['kind'], isStr, 'action.', unknownFields);
  const kind = str(action?.kind) ?? '';
  const toolName = str(rec.tool_name);
  if (kind.endsWith('FinishAction') || toolName === 'finish' || toolName === 'finish_tool') {
    const text = str(action?.message) ?? str(rec.summary) ?? finishFromArguments(rec.tool_call) ?? '';
    out.push({ ...base(rec, line), kind: 'message', role: 'assistant', text, ...defined({ messageId: responseId }) });
  }
  const call = obj(rec.tool_call);
  if (call) unknownFields.push(...unknownKeys(call, TOOL_CALL_FIELDS, 'tool_call.'));
  const callId = str(call?.id) ?? str(rec.tool_call_id) ?? `action:${str(rec.id) ?? line}`;
  const name = str(call?.name) ?? toolName ?? kind ?? 'action';
  const input = call && 'arguments' in call ? callArguments(call.arguments, 'tool_call.arguments', unknownFields) : action ?? str(rec.summary) ?? '';
  out.push({ ...base(rec, line), kind: 'tool_call', callId, name, input, ...defined({ messageId: responseId }) });
  state.calls.add(callId);
  return out;
}

function observationEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  const observation = obj(rec.observation);
  if (!observation) unknownFields.push('observation:type');
  else {
    unknownFields.push(...unknownKeys(observation, OBSERVATION_FIELDS, 'observation.'));
    checkTypes(observation, ['is_error'], (v) => bool(v) !== undefined, 'observation.', unknownFields);
  }
  const parts = content(observation?.content, 'observation.content', unknownFields);
  const callId = str(rec.tool_call_id) ?? '';
  const orphan = !state.calls.has(callId);
  return [{
    ...base(rec, line),
    kind: 'tool_result',
    callId,
    ...defined({ name: str(rec.tool_name) }),
    output: parts.text,
    ...defined({ isError: bool(observation?.is_error), orphan: orphan || undefined }),
    ...(parts.attachments.length > 0 ? { attachments: parts.attachments } : {}),
  }];
}

function agentErrorEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  const callId = str(rec.tool_call_id);
  if (callId === undefined) {
    return [{ ...base(rec, line), kind: 'agent_error', message: str(rec.error) ?? 'Agent error', ...defined({ code: str(rec.classification) }) }];
  }
  const orphan = !state.calls.has(callId);
  return [{
    ...base(rec, line),
    kind: 'tool_result',
    callId,
    ...defined({ name: str(rec.tool_name) }),
    output: str(rec.error) ?? 'Agent error',
    isError: true,
    ...(orphan ? { orphan: true } : {}),
  }];
}

function rejectionEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  const callId = str(rec.tool_call_id) ?? '';
  const orphan = !state.calls.has(callId);
  return [{
    ...base(rec, line),
    kind: 'tool_result',
    callId,
    ...defined({ name: str(rec.tool_name) }),
    output: str(rec.rejection_reason) ?? 'User rejected the tool call',
    isError: true,
    ...(orphan ? { orphan: true } : {}),
  }];
}

function acpEvent(rec: Obj, line: number, state: State, unknownFields: string[]): SessionEvent[] {
  const callId = str(rec.tool_call_id) ?? `acp:${str(rec.id) ?? line}`;
  const name = str(rec.title) ?? str(rec.tool_kind) ?? 'acp_tool';
  const input = rec.raw_input ?? '';
  state.calls.add(callId);
  const parts = content(rec.raw_output ?? rec.content, 'content', unknownFields, false);
  const status = str(rec.status);
  return [
    { ...base(rec, line), kind: 'tool_call', callId, name, input },
    {
      ...base(rec, line),
      kind: 'tool_result',
      callId,
      name,
      output: parts.text,
      ...defined({ isError: bool(rec.is_error) ?? (status === 'failed' ? true : undefined) }),
      ...(parts.attachments.length > 0 ? { attachments: parts.attachments } : {}),
    },
  ];
}

function reasoning(
  text: string | undefined,
  blocks: unknown,
  responseId: string | undefined,
  rec: Obj,
  line: number,
  prefix: string,
  unknownFields: string[],
): SessionEvent[] {
  let encrypted = false;
  const fromBlocks: string[] = [];
  for (const raw of arr(blocks) ?? []) {
    const b = obj(raw);
    if (!b) continue;
    const type = str(b.type);
    if (type === 'thinking') {
      unknownFields.push(...unknownKeys(b, THINKING_FIELDS, `${prefix ? `${prefix}.` : ''}thinking_blocks.`));
      const t = str(b.thinking);
      if (t) fromBlocks.push(t);
    } else if (type === 'redacted_thinking') {
      unknownFields.push(...unknownKeys(b, REDACTED_THINKING_FIELDS, `${prefix ? `${prefix}.` : ''}thinking_blocks.`));
      encrypted = true;
    } else {
      unknownFields.push(`${prefix ? `${prefix}.` : ''}thinking_blocks:${type ?? '<missing>'}`);
    }
  }
  const reasoningItem = obj(rec.responses_reasoning_item);
  if (reasoningItem) unknownFields.push(...unknownKeys(reasoningItem, REASONING_ITEM_FIELDS, `${prefix ? `${prefix}.` : ''}responses_reasoning_item.`));
  const body = text ?? (fromBlocks.length > 0 ? fromBlocks.join('\n') : undefined);
  if (body === undefined && !encrypted) return [];
  return [{ ...base(rec, line), kind: 'reasoning', text: body ?? '', ...(encrypted ? { encrypted: true } : {}), ...defined({ messageId: responseId }) }];
}

function toolCalls(raw: unknown, responseId: string | undefined, rec: Obj, line: number, prefix: string, state: State, unknownFields: string[]): SessionEvent[] {
  const out: SessionEvent[] = [];
  for (const item of arr(raw) ?? []) {
    const call = obj(item);
    if (!call) continue;
    unknownFields.push(...unknownKeys(call, TOOL_CALL_FIELDS, `${prefix}.tool_calls.`));
    const callId = str(call.id);
    if (callId === undefined) continue;
    const name = str(call.name) ?? 'tool';
    state.calls.add(callId);
    out.push({ ...base(rec, line), kind: 'tool_call', callId, name, input: callArguments(call.arguments, `${prefix}.tool_calls.arguments`, unknownFields), ...defined({ messageId: responseId }) });
  }
  return out;
}

function callArguments(raw: unknown, prefix: string, unknownFields: string[]): unknown {
  if (isObj(raw)) return raw;
  const text = str(raw);
  if (text === undefined) return raw ?? '';
  const parsed = tryJson(text);
  if (parsed === undefined) return text;
  return parsed;
}

function thought(raw: unknown): string | undefined {
  const parts = arr(raw)?.filter((v): v is string => typeof v === 'string');
  return parts && parts.length > 0 ? parts.join('\n') : undefined;
}

function finishFromArguments(raw: unknown): string | undefined {
  if (!isObj(raw)) return undefined;
  const args = str(raw.arguments);
  if (args === undefined) return str(raw.message);
  const parsed = obj(tryJson(args));
  return str(parsed?.message);
}

function content(raw: unknown, prefix: string, unknownFields: string[], strict = true): { text: string; attachments: Attachment[] } {
  if (typeof raw === 'string') return { text: raw, attachments: [] };
  if (isObj(raw)) raw = [raw];
  const texts: string[] = [];
  const attachments: Attachment[] = [];
  for (const item of arr(raw) ?? []) {
    const part = obj(item);
    if (!part) continue;
    const type = str(part.type);
    if (type === 'text') {
      unknownFields.push(...unknownKeys(part, CONTENT_FIELDS, `${prefix}[].`));
      const t = str(part.text);
      if (t !== undefined) texts.push(t);
    } else if (type === 'image') {
      unknownFields.push(...unknownKeys(part, CONTENT_FIELDS, `${prefix}[].`));
      const urls = part.image_urls;
      const list = arr(urls) ?? (typeof urls === 'string' ? [urls] : []);
      for (const u of list) if (typeof u === 'string') attachments.push({ type: 'image', source: u });
    } else if (type !== undefined && !CONTENT_TYPES.has(type)) {
      if (strict) unknownFields.push(`${prefix}:${type}`);
      attachments.push({ type: 'other' });
    }
  }
  return { text: texts.join('\n'), attachments };
}

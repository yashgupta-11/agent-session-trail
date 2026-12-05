/**
 * Reader for Cline's legacy task folders (`tasks/<taskId>/`), written by the
 * classic VS Code extension (3.x, and 4.0.x from the `legacy-extension`
 * branch) and by JetBrains and standalone hosts. Parameterised by agent and
 * task-index file so the Roo Code and Kilo Code forks can reuse it.
 *
 * Every file is one JSON document rewritten whole on each change, so each is
 * read into memory whole (bounded by `maxLineBytes` per file); there is no
 * way to stream a JSON array without a streaming JSON parser, which would be
 * a dependency.
 *
 * Source records, in read order, numbered 1.. as `line` (the ordinal of the
 * record, not a line in a file): the task's `HistoryItem` in the task index,
 * `task_metadata.json`, then the elements of `api_conversation_history.json`
 * and `ui_messages.json` merged by timestamp (each file keeps its own order),
 * then `context_history.json`.
 *
 * What comes from where:
 * - Messages, reasoning and tool calls: `api_conversation_history.json`
 *   (Anthropic `MessageParam`s plus Cline's `id`, `modelInfo`, `metrics`, `ts`).
 * - Usage and cost: `ui_messages.json` rows `say: "api_req_started"`, one per
 *   model request, whose `text` is a JSON `ClineApiReqInfo`. Older files
 *   also have `api_req_finished` rows carrying the numbers (used only when
 *   the request's started row has none, as Cline's own `combineApiRequests`
 *   merges them). `deleted_api_reqs` rows (the roll-up Cline writes for
 *   request rows it deleted) and `subagent_usage` rows (subagent batches,
 *   recorded nowhere else) are usage too: Cline's own `getApiMetrics` sums
 *   exactly these three. The per-message `metrics` in the API history repeat
 *   the started rows and the `HistoryItem` totals are a roll-up: neither
 *   becomes usage.
 * - Errors: `say: "error"`, `ask: "api_req_failed"`, `ask:
 *   "mistake_limit_reached"`, and a started row's `cancelReason`.
 * - Compaction: a change of `conversationHistoryDeletedRange` on a ui row
 *   (classic truncation: the history stays on disk, the range is what the
 *   model stopped seeing), a completed `say: "compaction"` row, or the
 *   range on the `HistoryItem` when no ui row carried one.
 * - Version: `task_metadata.json` `environment_history[].cline_version`, in
 *   force from its `ts`. Model and provider per request: `model_usage[]` and
 *   assistant `modelInfo`, in force from their `ts`; else the HistoryItem.
 *
 * Input tokens. `tokensIn` is what the provider handler put in its usage
 * chunk's `inputTokens`, summed over the request's chunks, and the handlers
 * disagree (apps/vscode/src/core/api/providers/*.ts on legacy-extension):
 * Anthropic, Bedrock, Vertex, OpenRouter, Cline, Gemini, DeepSeek, Groq,
 * OpenAI Native, Moonshot and Vercel report input without cache reads or
 * writes; the handlers in INCLUSIVE_PROVIDERS pass the OpenAI-style
 * `prompt_tokens`, which already includes `cached_tokens` (and DeepSeek-style
 * `prompt_cache_miss_tokens`, which they report as cache writes). So
 * `input = tokensIn` for the first group and `max(0, tokensIn - cacheReads -
 * cacheWrites)` for the second. With no provider known, tokensIn is taken as
 * exclusive, the reading Cline itself uses when it migrates a classic task
 * (`legacyApiHistoryToSdkMessages` adds cache reads and writes back on top).
 * `tokensOut` is the handler's output count; Gemini reports thinking tokens
 * apart and the classic task loop drops them, so Gemini output excludes
 * reasoning (nothing to recover).
 *
 * Not corrected, with the reason: before cac0309579 (first released in
 * v3.9.0, 2025-04-04), the OpenAI Native handler (from v3.5.0, 2025-03-01)
 * and the DeepSeek handler (from v3.1.0, 2025-01-06) reported `inputTokens`
 * as `prompt_tokens`, cache included, alongside their cache counts. Rows of
 * that era record no model or provider anywhere (ClineMessage,
 * ClineApiReqInfo and HistoryItem at v3.8.6 have no such field), so they are
 * read as exclusive like any row with no provider, and for those two
 * providers input is high by the cache reads (and, for DeepSeek, the misses
 * it reports as cache writes). A date alone cannot tell them from the other
 * providers of the same weeks.
 *
 * Cost: a row's `cost` is the agent's own US-dollar figure, except AskSage's,
 * which is a count of AskSage tokens (see `usageRow`) and is dropped.
 */
import { join, dirname } from 'node:path';
import { readJsonDoc } from '../jsondoc.js';
import type { SessionEvent, SessionRef, TokenUsage } from '../schema.js';
import { arr, checkTypes, defined, isNum, isStr, num, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  API_MESSAGE_FIELDS,
  API_METRICS_FIELDS,
  API_MODEL_INFO_FIELDS,
  API_REQ_COUNTS,
  API_REQ_INFO_FIELDS,
  API_TOKENS_FIELDS,
  COMPACTION_INFO_FIELDS,
  ENVIRONMENT_FIELDS,
  HISTORY_ITEM_FIELDS,
  LEGACY_BLOCK_FIELDS,
  MODEL_USAGE_FIELDS,
  SUBAGENT_USAGE_FIELDS,
  TASK_METADATA_FIELDS,
  UI_ASK_TYPES,
  UI_MESSAGE_FIELDS,
  UI_SAY_TYPES,
} from './cline-catalog.js';
import { mapMessage, writtenByCline, type Base } from './cline-content.js';
import type { TaskTreeConfig } from './cline-find.js';
import type { ReadContext } from './types.js';

/**
 * Classic provider ids whose handler reports `inputTokens` as the full
 * prompt, cache reads (and cache "writes") included: openai (OpenAI
 * Compatible), openai-codex (ChatGPT subscription: `input_tokens` of the
 * Responses API, which includes `cached_tokens`), lmstudio, requesty,
 * fireworks, qwen, doubao, litellm, xai, zai, oca, hicap. Checked handler by
 * handler on legacy-extension 77613702.
 */
export const INCLUSIVE_PROVIDERS: ReadonlySet<string> = new Set([
  'openai', 'openai-codex', 'lmstudio', 'requesty', 'fireworks', 'qwen', 'doubao', 'litellm', 'xai', 'zai', 'oca', 'hicap',
]);

/** A value in force from a timestamp on (versions, models). */
interface Timed<T> {
  ts: number;
  value: T;
}
/**
 * The entry in force at `ts`: the latest one at or before it (the latest
 * overall when `ts` is unknown). Before the first entry, the earliest one is
 * the best guess (the task's first model). Entries need not be sorted: model
 * changes seen in the API history are added as they are read.
 */
function at<T>(list: Timed<T>[], ts: number | undefined): T | undefined {
  let best: Timed<T> | undefined;
  let first: Timed<T> | undefined;
  for (const e of list) {
    if (!first || e.ts < first.ts) first = e;
    if ((ts === undefined || e.ts <= ts) && (!best || e.ts >= best.ts)) best = e;
  }
  return (best ?? first)?.value;
}

type Doc = { value: unknown } | { reason: 'read_error' | 'line_too_long' | 'invalid_json'; detail: string; raw?: string };

export async function* readTaskFolder(config: TaskTreeConfig, ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const reader = new TaskReader(config, ref, ctx);
  yield* reader.run();
}

class TaskReader {
  private ordinal = 0;
  private versions: Timed<string>[] = [];
  private models: Timed<{ model?: string; provider?: string }>[] = [];
  private fallbackModel: string | undefined;
  private fallbackProvider: string | undefined;
  private toolNames = new Map<string, string>();
  private lastRange: string | undefined;
  private historyRange: unknown;
  private lastStartedHadUsage = false;
  private readonly taskId: string;

  constructor(private readonly config: TaskTreeConfig, private readonly ref: SessionRef, private readonly ctx: ReadContext) {
    this.taskId = ref.id;
  }

  private next(): number {
    return ++this.ordinal;
  }

  private async load(name: string): Promise<Doc | undefined> {
    const doc = await readJsonDoc(join(this.ref.file, name), this.ctx.maxLineBytes);
    // A missing file is normal (not every version writes every file).
    if ('reason' in doc && doc.reason === 'read_error' && /ENOENT/.test(doc.detail)) return undefined;
    return doc;
  }

  /** A whole file that could not be read or parsed: one invalid record and one unknown event. */
  private bad(doc: Exclude<Doc, { value: unknown }>, type: string): SessionEvent {
    this.ctx.report({ type: '<invalid>', status: 'invalid', unknownFields: [] });
    return defined({ kind: 'unknown' as const, line: this.next(), reason: doc.reason, type, raw: doc.raw, detail: doc.detail });
  }

  async *run(): AsyncGenerator<SessionEvent> {
    yield* this.historyItem();
    yield* this.taskMetadata();

    const api = await this.load('api_conversation_history.json');
    const ui = await this.load('ui_messages.json');
    if (!api && !ui) {
      this.ctx.report({ type: '<missing>', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line: this.next(), reason: 'read_error', detail: `no api_conversation_history.json or ui_messages.json in ${this.ref.file}` };
    }
    const apiList = this.list(api, 'api_conversation_history');
    const uiList = this.list(ui, 'ui_messages');
    if ('event' in apiList) yield apiList.event;
    if ('event' in uiList) yield uiList.event;
    const a = 'items' in apiList ? apiList.items : [];
    const u = 'items' in uiList ? uiList.items : [];

    // Merge by timestamp so usage rows sit next to the messages of their
    // request. Messages without `ts` (older files) take the previous one's.
    // A ui row goes first on a tie: Cline writes the request's
    // api_req_started row before it stores the request's user message.
    const apiTs: number[] = [];
    let last = -Infinity;
    for (const m of a) apiTs.push((last = num(obj(m)?.ts) ?? last));
    let i = 0;
    let j = 0;
    while (i < a.length || j < u.length) {
      const uiTs = j < u.length ? (num(obj(u[j])?.ts) ?? Infinity) : Infinity;
      if (i < a.length && (j >= u.length || apiTs[i]! < uiTs)) yield* this.apiMessage(a[i++]);
      else yield* this.uiMessage(u[j++]);
    }

    const ctxDoc = await this.load('context_history.json');
    if (ctxDoc) {
      if ('value' in ctxDoc) {
        this.report('context_history', 'passthrough', [], undefined);
        yield { kind: 'meta', line: this.next(), type: 'context_history', raw: ctxDoc.value };
      } else yield this.bad(ctxDoc, 'context_history');
    }

    // The task index keeps the latest truncation range even when no ui row carries it.
    if (this.lastRange === undefined && Array.isArray(this.historyRange)) {
      yield { kind: 'compaction', line: this.ordinal || 1, trigger: 'truncation' };
    }
  }

  private list(doc: Doc | undefined, type: string): { items: unknown[] } | { event: SessionEvent } | Record<string, never> {
    if (!doc) return {};
    if (!('value' in doc)) return { event: this.bad(doc, type) };
    const items = arr(doc.value);
    if (!items) {
      this.ctx.report({ type, status: 'invalid', unknownFields: [] });
      return { event: { kind: 'unknown', line: this.next(), reason: 'malformed_record', type, raw: doc.value, detail: `${type} is not a JSON array` } };
    }
    return { items };
  }

  private version(ts: number | undefined): string | undefined {
    return at(this.versions, ts);
  }

  private report(type: string, status: 'mapped' | 'passthrough' | 'unknown' | 'invalid', unknownFields: string[], ts: number | undefined): void {
    this.ctx.report(defined({ type, status, unknownFields, agentVersion: this.version(ts) }));
  }

  // ------------------------------------------------------------ index and metadata

  private async *historyItem(): AsyncGenerator<SessionEvent> {
    // <root>/tasks/<id> -> <root>/<historyFile>
    const index = join(dirname(dirname(this.ref.file)), this.config.historyFile);
    const doc = await readJsonDoc(index, this.ctx.maxLineBytes);
    let item: Obj | undefined;
    if ('value' in doc) item = (arr(doc.value) ?? []).map(obj).find((o) => o && str(o.id) === this.taskId);
    // The index is shared by every task: when it is missing or unreadable that is not this task's record.
    if (!item) {
      yield { kind: 'session_info', line: 1, sessionId: this.taskId };
      return;
    }
    const line = this.next();
    const unknownFields = unknownKeys(item, HISTORY_ITEM_FIELDS);
    checkTypes(item, ['tokensIn', 'tokensOut', 'cacheWrites', 'cacheReads', 'totalCost', 'ts'], isNum, '', unknownFields);
    checkTypes(item, ['task', 'cwdOnTaskInitialization', 'modelId', 'apiProvider'], isStr, '', unknownFields);
    this.fallbackModel = str(item.modelId) || undefined;
    this.fallbackProvider = str(item.apiProvider) || undefined;
    this.historyRange = item.conversationHistoryDeletedRange;
    this.ctx.report({ type: 'history_item', status: 'mapped', unknownFields });
    yield defined({
      kind: 'session_info' as const,
      line,
      timestamp: toIso(item.ts),
      sessionId: this.taskId,
      cwd: str(item.cwdOnTaskInitialization) || undefined,
      gitBranch: str(item.cloudBranch),
      title: str(item.task),
      model: this.fallbackModel,
      origin: str(item.executionTarget),
    });
    // The roll-up totals and the rest stay readable here; they are not usage (the ui rows are).
    yield { kind: 'meta', line, type: 'history_item', raw: item };
  }

  private async *taskMetadata(): AsyncGenerator<SessionEvent> {
    const doc = await this.load('task_metadata.json');
    if (!doc) return;
    if (!('value' in doc)) {
      yield this.bad(doc, 'task_metadata');
      return;
    }
    const line = this.next();
    const meta = obj(doc.value);
    if (!meta) {
      this.ctx.report({ type: 'task_metadata', status: 'invalid', unknownFields: [] });
      yield { kind: 'unknown', line, reason: 'not_an_object', type: 'task_metadata', raw: doc.value };
      return;
    }
    const unknownFields = unknownKeys(meta, TASK_METADATA_FIELDS);
    for (const e of arr(meta.environment_history) ?? []) {
      const o = obj(e);
      if (!o) continue;
      unknownFields.push(...unknownKeys(o, ENVIRONMENT_FIELDS, 'environment_history.'));
      const v = str(o.cline_version);
      if (v) this.versions.push({ ts: num(o.ts) ?? 0, value: v });
    }
    for (const e of arr(meta.model_usage) ?? []) {
      const o = obj(e);
      if (!o) continue;
      unknownFields.push(...unknownKeys(o, MODEL_USAGE_FIELDS, 'model_usage.'));
      this.models.push({ ts: num(o.ts) ?? 0, value: defined({ model: str(o.model_id) || undefined, provider: str(o.model_provider_id) || undefined }) });
    }
    const version = this.version(undefined);
    this.ctx.report(defined({ type: 'task_metadata', status: 'mapped' as const, unknownFields: [...new Set(unknownFields)], agentVersion: version }));
    if (version) yield { kind: 'session_info', line, agentVersion: version };
    yield { kind: 'meta', line, type: 'task_metadata', raw: meta };
  }

  // ------------------------------------------------------------ API history

  private *apiMessage(raw: unknown): Generator<SessionEvent> {
    const line = this.next();
    const rec = obj(raw);
    if (!rec) {
      this.report('<not-an-object>', 'invalid', [], undefined);
      yield { kind: 'unknown', line, reason: 'not_an_object', raw };
      return;
    }
    const ts = num(rec.ts);
    const roleRaw = str(rec.role);
    if (roleRaw !== 'user' && roleRaw !== 'assistant') {
      this.report(roleRaw ?? '<missing>', 'unknown', [], ts);
      yield defined({ kind: 'unknown' as const, line, reason: 'unknown_record_type' as const, type: roleRaw, raw: rec });
      return;
    }
    const role: 'user' | 'assistant' = roleRaw;
    const unknownFields = unknownKeys(rec, API_MESSAGE_FIELDS);
    const modelInfo = obj(rec.modelInfo);
    if (modelInfo) unknownFields.push(...unknownKeys(modelInfo, API_MODEL_INFO_FIELDS, 'modelInfo.'));
    const metrics = obj(rec.metrics);
    if (metrics) {
      unknownFields.push(...unknownKeys(metrics, API_METRICS_FIELDS, 'metrics.'));
      const tokens = obj(metrics.tokens);
      if (tokens) {
        unknownFields.push(...unknownKeys(tokens, API_TOKENS_FIELDS, 'metrics.tokens.'));
        checkTypes(tokens, ['prompt', 'completion', 'cached'], isNum, 'metrics.tokens.', unknownFields);
      }
    }
    const model = str(modelInfo?.modelId) || undefined;
    if (model && ts !== undefined) {
      // Only changes are kept, so the list stays as short as the number of model switches.
      const provider = str(modelInfo?.providerId) || undefined;
      const now = at(this.models, ts);
      if (now?.model !== model || now?.provider !== provider) this.models.push({ ts, value: defined({ model, provider }) });
    }
    if (typeof rec.content !== 'string' && !Array.isArray(rec.content)) {
      this.report(role, 'unknown', unknownFields, ts);
      yield { kind: 'unknown', line, reason: 'malformed_record', type: role, raw: rec, detail: 'content is neither text nor a list' };
      return;
    }
    const base: Base = defined({ line, timestamp: toIso(ts), recordId: str(rec.id) });
    const out = mapMessage(defined({
      role,
      content: rec.content,
      base,
      blocks: LEGACY_BLOCK_FIELDS,
      toolNames: this.toolNames,
      injected: writtenByCline,
      model: role === 'assistant' ? (model ?? this.modelAt(ts).model) : undefined,
      messageId: str(rec.id),
    }));
    unknownFields.push(...out.unknownFields);
    this.report(role, 'mapped', unknownFields, ts);
    yield* out.events;
  }

  private modelAt(ts: number | undefined): { model?: string; provider?: string } {
    const m = at(this.models, ts);
    return defined({ model: m?.model ?? this.fallbackModel, provider: m?.provider ?? this.fallbackProvider });
  }

  // ------------------------------------------------------------ UI rows

  private *uiMessage(raw: unknown): Generator<SessionEvent> {
    const line = this.next();
    const row = obj(raw);
    if (!row) {
      this.report('<not-an-object>', 'invalid', [], undefined);
      yield { kind: 'unknown', line, reason: 'not_an_object', raw };
      return;
    }
    const ts = num(row.ts);
    const kind = str(row.type);
    const sub = kind === 'say' ? str(row.say) : kind === 'ask' ? str(row.ask) : undefined;
    const type = `${kind ?? '<missing>'}:${sub ?? '<missing>'}`;
    const known = kind === 'say' ? UI_SAY_TYPES : kind === 'ask' ? UI_ASK_TYPES : undefined;
    const base: Base = defined({ line, timestamp: toIso(ts) });
    if (!known || sub === undefined || !known.has(sub)) {
      this.report(type, 'unknown', [], ts);
      yield { kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: row };
      return;
    }
    const unknownFields = unknownKeys(row, UI_MESSAGE_FIELDS);
    checkTypes(row, ['ts'], isNum, '', unknownFields);
    const events: SessionEvent[] = [];

    // Classic truncation: rows carry the deleted range in force when they were added.
    const range = row.conversationHistoryDeletedRange;
    if (Array.isArray(range)) {
      const key = JSON.stringify(range);
      if (key !== this.lastRange) {
        this.lastRange = key;
        events.push({ kind: 'compaction', ...base, trigger: 'truncation' });
      }
    }

    let status: 'mapped' | 'passthrough' = 'mapped';
    if (kind === 'say' && (sub === 'api_req_started' || sub === 'api_req_finished' || sub === 'deleted_api_reqs' || sub === 'subagent_usage')) {
      const info = this.payload(row, sub === 'subagent_usage' ? SUBAGENT_USAGE_FIELDS : API_REQ_INFO_FIELDS, unknownFields);
      if (info) events.push(...this.usageRow(sub, info, row, base, ts));
      else events.push({ kind: 'meta', ...base, type, raw: row });
    } else if (kind === 'say' && sub === 'compaction') {
      const info = this.payload(row, COMPACTION_INFO_FIELDS, unknownFields);
      if (info && str(info.status) === 'completed') {
        events.push(defined({ kind: 'compaction' as const, ...base, trigger: str(info.mode), preTokens: num(info.tokensBefore) }));
      } else events.push({ kind: 'meta', ...base, type, raw: row });
    } else if ((kind === 'say' && sub === 'error') || (kind === 'ask' && (sub === 'api_req_failed' || sub === 'mistake_limit_reached'))) {
      events.push(defined({ kind: 'agent_error' as const, ...base, message: str(row.text) ?? '', code: sub === 'error' ? undefined : sub }));
    } else {
      // Everything else mirrors the API history for the chat view (task text,
      // assistant text, tool approvals, command output): kept whole as meta.
      status = 'passthrough';
      events.push({ kind: 'meta', ...base, type, raw: row });
    }
    this.report(type, status, unknownFields, ts);
    yield* events;
  }

  /** The JSON object in a row's `text`; undefined (and drift noted) when it is not one. */
  private payload(row: Obj, known: ReadonlySet<string>, unknownFields: string[]): Obj | undefined {
    const text = str(row.text);
    if (text === undefined) return undefined;
    const info = obj(tryJson(text));
    if (!info) {
      unknownFields.push('text:json');
      return undefined;
    }
    unknownFields.push(...unknownKeys(info, known, 'text.'));
    checkTypes(info, API_REQ_COUNTS, isNum, 'text.', unknownFields);
    return info;
  }

  private usageRow(sub: string, info: Obj, row: Obj, base: Base, ts: number | undefined): SessionEvent[] {
    const events: SessionEvent[] = [];
    const counts = {
      tokensIn: num(info.tokensIn) ?? 0,
      tokensOut: num(info.tokensOut) ?? 0,
      cacheWrites: num(info.cacheWrites) ?? 0,
      cacheReads: num(info.cacheReads) ?? 0,
    };
    const cost = num(info.cost);
    const any = counts.tokensIn > 0 || counts.tokensOut > 0 || counts.cacheWrites > 0 || counts.cacheReads > 0 || (cost ?? 0) > 0;
    // Old files: the numbers sit on api_req_finished when the started row has none.
    const counted = any && !(sub === 'api_req_finished' && this.lastStartedHadUsage);
    if (sub === 'api_req_started') this.lastStartedHadUsage = any;
    if (counted) {
      const { model, provider } = this.modelAt(ts);
      // AskSage's handler (asksage.ts L132-140 on legacy-extension 77613702, from v3.39.0 of 2025-12-02) reports
      // AskSage tokens, not dollars, as `totalCost`, and Task writes that as the row's `cost`. Such rows are known
      // by the provider id each ClineMessage carries in `modelInfo` (v3.37.0 on): their cost is dropped, so the
      // tokens are priced by model like any call without a recorded cost.
      const askSage = (str(obj(row.modelInfo)?.providerId) ?? provider) === 'asksage';
      events.push(defined({
        kind: 'usage' as const,
        ...base,
        // Subagent batches can run on a different model; the row does not say which.
        model: sub === 'subagent_usage' ? undefined : model,
        provider,
        usage: legacyUsage(counts, provider),
        cost: askSage ? undefined : cost,
        dedupeKey: ts !== undefined ? `${this.config.agent}:${this.taskId}:${ts}` : undefined,
      }));
    } else {
      events.push({ kind: 'meta', ...base, type: `say:${sub}`, raw: row });
    }
    const reason = str(info.cancelReason);
    if (reason === 'user_cancelled') events.push({ kind: 'turn', ...base, phase: 'aborted', reason });
    else if (reason) events.push(defined({ kind: 'agent_error' as const, ...base, message: str(info.streamingFailedMessage) ?? reason, code: reason }));
    return events;
  }
}

/** Normalise one usage row's counts; see the header for the provider rule. */
export function legacyUsage(c: { tokensIn: number; tokensOut: number; cacheWrites: number; cacheReads: number }, provider: string | undefined): TokenUsage {
  const inclusive = provider !== undefined && INCLUSIVE_PROVIDERS.has(provider);
  return {
    input: inclusive ? Math.max(0, c.tokensIn - c.cacheReads - c.cacheWrites) : c.tokensIn,
    output: c.tokensOut,
    cacheRead: c.cacheReads,
    cacheWrite: c.cacheWrites,
  };
}

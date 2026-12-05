/**
 * Reader for Roo Code and legacy Kilo Code task folders (`tasks/<taskId>/`).
 * The layout is Cline's (cline-legacy.ts), but the forks moved apart: other
 * ui row types, non-destructive condensing, no version or model metadata,
 * and a different meaning of `tokensIn`. So this reader is their own, built
 * on the shared content mapper (cline-content.ts).
 *
 * Source records, in read order, numbered 1.. as `line` (the ordinal of the
 * record): the task's `HistoryItem` (see roo-find.ts for its three homes),
 * `task_metadata.json`, then the elements of `api_conversation_history.json`
 * (or its oldest name `claude_messages.json`) and `ui_messages.json` merged
 * by timestamp (a ui row first on a tie: the request's `api_req_started` row
 * is written before the request's user message).
 *
 * What comes from where:
 * - Messages, reasoning and tool calls: the API history. Roo adds
 *   `reasoning` blocks (plain text, or OpenAI-encrypted), `thoughtSignature`
 *   blocks (Gemini; opaque, not an event), `reasoning_details` (OpenRouter's
 *   array, the only copy of the reasoning when present), `reasoning_content`
 *   (DeepSeek), and older releases stored encrypted reasoning as a separate
 *   element `{type: "reasoning"}` with no role.
 * - Condensing is non-destructive (Roo 3.36 on): the condensed messages stay
 *   in the file tagged `condenseParent`, a summary message (`isSummary`,
 *   role user) is appended, and sliding-window truncation tags messages
 *   `truncationParent` behind a marker message (`isTruncationMarker`).
 *   Every stored message becomes an event once; the summary is a
 *   `compactSummary` message and the marker an injected one. The ui rows
 *   `condense_context` (with `contextCondense`) and
 *   `sliding_window_truncation` (with `contextTruncation`) give the
 *   compaction events. Usage never comes from the API history, so the
 *   condensed copies cannot be counted twice.
 * - Usage and cost: `ui_messages.json` rows `say: "api_req_started"`, one
 *   per model request, whose `text` is a JSON `ClineApiReqInfo` (older files
 *   put the numbers on a following `api_req_finished` row instead), and the
 *   `contextCondense.cost` of `condense_context` rows (the summarising call;
 *   only its dollar cost is recorded). Roo's own totals
 *   (packages/core/src/message-utils/consolidateTokenUsage.ts) sum exactly
 *   these. The HistoryItem totals are a roll-up and not usage.
 * - Checkpoint restores: restoring a checkpoint (`checkpointRestore` in
 *   src/core/checkpoints/index.ts, Roo b867ec91 L255-280, Kilo Code v5.16.2
 *   L294-301) sums the `api_req_started` rows and condense costs after the
 *   restore point, deletes those rows from `ui_messages.json`, and writes one
 *   `say: "api_req_deleted"` row whose `text` is
 *   `{tokensIn, tokensOut, cacheWrites, cacheReads, cost}`. Those requests
 *   were made and billed, so the row is one usage event (dedupe key
 *   `<agent>:<taskId>:<ts>:deleted`). Roo's own totals skip these rows, so
 *   its task header shows less than was spent. A restore over an earlier
 *   restore deletes the earlier `api_req_deleted` row without adding it to
 *   the new one (consolidateTokenUsage reads only `api_req_started`), so that
 *   earlier spend is gone from the file and cannot be counted.
 * - Model: the API history has no model field. Every user message Roo sends
 *   ends with `<environment_details>` holding `<model>id</model>`
 *   (src/core/environment/getEnvironmentDetails.ts). A request's model is
 *   the one in its own user message, stored just after its
 *   `api_req_started` row; else the last one before.
 * - Provider: not recorded by Roo. Kilo's rows carry `inferenceProvider`
 *   (the upstream provider OpenRouter-style gateways report), used as is.
 * - Errors: `say: "error"`, `condense_context_error`, `ask:
 *   "api_req_failed"`, `mistake_limit_reached`, Kilo's
 *   `payment_required_prompt`, `unauthorized_prompt`, `invalid_model`, and a
 *   usage row's `cancelReason`.
 * - Version: neither fork records its version in task files, so every
 *   record reports no version.
 *
 * Input tokens. The rule comes from Task.ts and shared/cost.ts of each fork,
 * read at Roo b867ec91 (3.53.0) and Kilo Code v5.16.2 (660f3a1d), with
 * their histories:
 * - Since Roo 416fa572 "Fix cost and token tracking between provider
 *   styles" (#8954, released in Roo 3.29.5 on 2025-11-01, and in Kilo Code
 *   4.119.0 on 2025-11-12, checked in both trees: 4.118.0 still wrote the
 *   raw sum), Task.ts writes `tokensIn: costResult.totalInputTokens`. For
 *   the Anthropic protocol (`calculateApiCostAnthropic`) that is input plus
 *   cache writes plus cache reads; for the OpenAI protocol
 *   (`calculateApiCostOpenAI`) it is the handler's input count, which Roo
 *   takes to be the full prompt already. So `tokensIn` includes cache for
 *   every provider and `input = tokensIn - cacheReads - cacheWrites`.
 * - Before that, `tokensIn` was the sum of the handler's `inputTokens`,
 *   and the handlers disagreed. The row's `apiProtocol` (written since Roo
 *   0ecae9d4, 2025-07-11; Roo v3.22.0's Task.ts writes none) and the
 *   request's model decide:
 *   - Anthropic protocol: input without cache, kept as is.
 *   - OpenAI protocol: the full prompt, cache subtracted; except Roo's
 *     OpenAI provider (`openai-native`), which until Roo v3.25.11
 *     (2025-08-11T21:09Z) and Kilo Code v4.82.0 (2025-08-18T23:23Z) sent
 *     `nonCachedInputTokens` (`prompt_tokens` minus cache; checked at Roo
 *     v3.20.0 to v3.25.10 and Kilo v4.81.0). The row does not name the
 *     provider, so a bare OpenAI model id (`gpt-*`, `o1`, `o3`, `o4-*`,
 *     `chatgpt-*`, `codex-*`, no `/`) before that date is read as
 *     openai-native. Inference: the same bare id through an
 *     OpenAI-compatible endpoint sent the full prompt and is misread.
 *   - No `apiProtocol`: by model id. Claude ids (`claude-*`,
 *     `anthropic.claude-*`, `us.anthropic.claude-*`) came from the
 *     Anthropic, Bedrock and Vertex handlers, without cache; bare OpenAI
 *     ids from openai-native, without cache; any other model (Gemini
 *     `promptTokenCount`, DeepSeek and router `prompt_tokens`) is the full
 *     prompt. A row with no model known is kept as is. Inference: a Claude
 *     id through an OpenAI-compatible proxy sent the full prompt and is
 *     misread.
 * - The cut-over is by the row's own time: `RooFlavor.grossFrom`, each
 *   fork's release (Roo 3.29.5 published 2025-11-01T19:38Z; Kilo Code
 *   4.119.0 tagged 2025-11-12T18:03Z). A row written by a build that had not
 *   updated yet would be misread, so one more check: a row whose `tokensIn`
 *   is below its own cache reads plus writes cannot include them, and is
 *   read as excluding them whatever its date. (tokscale's roocode.rs uses
 *   the day after Roo's release for both forks and the protocol alone.)
 * - Provider by provider (pinned trees): the Anthropic-protocol handlers
 *   (`ANTHROPIC_STYLE_PROVIDERS`: anthropic, bedrock, minimax, and Kilo's
 *   claude-code; vertex with a Claude model; vercel-ai-gateway and Kilo's
 *   roo with an `anthropic/` model) report input without cache, except
 *   vercel-ai-gateway, which passes OpenAI-style `prompt_tokens`
 *   (Inference: that count already includes cached tokens, so Roo's own
 *   `tokensIn` counts cache reads twice for those calls and so does this
 *   reading; nothing in the row tells them apart). Bedrock's Converse
 *   `inputTokens` excludes cache (Inference, from AWS's usage field names;
 *   not checked against a live response). The OpenAI-protocol handlers
 *   pass `prompt_tokens` or an equivalent full-prompt count (openai,
 *   openrouter, Kilo's kilocode gateway, deepseek, gemini `promptTokenCount`,
 *   openai-native and openai-codex `input_tokens`, lite-llm, requesty,
 *   unbound, qwen-code, the OpenAI-compatible base, AI SDK based moonshot
 *   and openai-compatible). DeepSeek reports cache misses as cache writes, so
 *   its input comes out as 0 with the misses under `cacheWrite`. Handlers of
 *   Roo 3.46 to 3.47, which moved some providers to the AI SDK and were
 *   reverted, were not checked one by one.
 * - `tokensOut` is the handler's output count. Gemini reports thinking
 *   tokens apart (`reasoningTokens`) and Task.ts does not store them, so
 *   Gemini output excludes reasoning (nothing to recover).
 */
import { join } from 'node:path';
import { readJsonDoc } from '../jsondoc.js';
import type { SessionEvent, SessionRef, TokenUsage } from '../schema.js';
import { arr, checkTypes, defined, isNum, isStr, num, obj, str, toIso, tryJson, unknownKeys, type Obj } from '../util.js';
import { mapMessage, type Base } from './cline-content.js';
import { ROO_REQ_COUNTS } from './roo-catalog.js';
import { taskItem, type RooFlavor } from './roo-find.js';
import type { ReadContext } from './types.js';

type Doc = { value: unknown } | { reason: 'read_error' | 'line_too_long' | 'invalid_json'; detail: string; raw?: string };
type Bad = Exclude<Doc, { value: unknown }>;

export interface UsageCounts {
  tokensIn: number;
  tokensOut: number;
  cacheWrites: number;
  cacheReads: number;
}

/** Bare OpenAI model ids, as Roo's OpenAI provider names them. */
const OPENAI_ID = /^(gpt-|o[134](-|$)|chatgpt-|codex-)/i;
/** Claude ids as the Anthropic (`claude-*`), Vertex (`claude-*@date`) and Bedrock (`[region.]anthropic.claude-*`) handlers name them. */
const CLAUDE_ID = /^([a-z]{2,6}\.)?(anthropic\.)?claude-/i;
export const isBareOpenAiModel = (m: string | undefined): boolean => !!m && !m.includes('/') && OPENAI_ID.test(m);
export const isClaudeModel = (m: string | undefined): boolean => !!m && !m.includes('/') && CLAUDE_ID.test(m);

/** What decides how one row's `tokensIn` reads. */
export interface UsageContext {
  protocol: string | undefined;
  ts: number | undefined;
  model: string | undefined;
}

/** Whether a row's `tokensIn` includes cache reads and writes; see the header for the rule. */
export function tokensInIncludesCache(c: UsageCounts, x: UsageContext, flavor: Pick<RooFlavor, 'grossFrom' | 'openAiNativeFixedFrom'>): boolean {
  let gross: boolean;
  if (x.ts !== undefined && x.ts >= flavor.grossFrom) gross = true;
  else if (x.protocol === 'anthropic') gross = false;
  else if (x.protocol === 'openai') gross = !(isBareOpenAiModel(x.model) && (x.ts === undefined || x.ts < flavor.openAiNativeFixedFrom));
  else gross = x.model !== undefined && !isClaudeModel(x.model) && !isBareOpenAiModel(x.model);
  return gross && c.tokensIn >= c.cacheReads + c.cacheWrites;
}

/** Normalise one usage row's counts; see the header for the rule. */
export function rooUsage(c: UsageCounts, x: UsageContext, flavor: Pick<RooFlavor, 'grossFrom' | 'openAiNativeFixedFrom'>): TokenUsage {
  const cache = c.cacheReads + c.cacheWrites;
  const gross = tokensInIncludesCache(c, x, flavor);
  return { input: gross ? c.tokensIn - cache : c.tokensIn, output: c.tokensOut, cacheRead: c.cacheReads, cacheWrite: c.cacheWrites };
}

/**
 * Text the forks write into user-role messages themselves: environment
 * details, resumption and error notices, tool results sent as text
 * (`[read_file for 'x'] Result:`, and `Tool result:` for results whose call
 * was condensed away), the sliding-window marker. A user message is injected
 * when every text part is one of these; a typed part (`<task>`,
 * `<feedback>`, `<answer>`, `<user_message>`) keeps it typed.
 */
const ROO_WRITTEN = /^\s*(<environment_details>|\[TASK RESUMPTION\]|\[ERROR\]|\[Response interrupted|\[Sliding window truncation|Tool result:\n|\[[^\]\n]{1,300}\] Result:)/;
export const writtenByRoo = (texts: string[]): boolean => texts.length > 0 && texts.every((t) => ROO_WRITTEN.test(t));

const MODEL_TAG = /<model>([^<\n]{1,300})<\/model>/g;
const ENV_BLOCK = /<environment_details>([\s\S]*?)(<\/environment_details>|$)/g;

/** The last `<model>` named inside the environment details of a user message, if any. */
function envModel(content: unknown): string | undefined {
  const texts = typeof content === 'string' ? [content] : (arr(content) ?? []).map((b) => str(obj(b)?.text) ?? '');
  let model: string | undefined;
  for (const t of texts) {
    if (!t.includes('<environment_details>')) continue;
    for (const env of t.matchAll(ENV_BLOCK)) for (const m of env[1]!.matchAll(MODEL_TAG)) model = m[1]!.trim() || model;
  }
  return model;
}

const ERROR_ASKS = new Set(['api_req_failed', 'mistake_limit_reached', 'payment_required_prompt', 'unauthorized_prompt', 'invalid_model']);

export async function* readRooTask(flavor: RooFlavor, ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  yield* new RooReader(flavor, ref, ctx).run();
}

class RooReader {
  private ordinal = 0;
  private toolNames = new Map<string, string>();
  /** Model changes from the API history, in file order. */
  private models: { ts: number; model: string }[] = [];
  /** Times of `api_req_started` rows, ascending. */
  private requests: number[] = [];
  private lastStartedHadUsage = false;
  private lastProtocol: string | undefined;
  private readonly taskId: string;
  private readonly agent: string;

  constructor(private readonly flavor: RooFlavor, private readonly ref: SessionRef, private readonly ctx: ReadContext) {
    this.taskId = ref.id;
    this.agent = flavor.agent;
  }

  private next(): number {
    return ++this.ordinal;
  }

  private async load(name: string): Promise<Doc | undefined> {
    const doc = await readJsonDoc(join(this.ref.file, name), this.ctx.maxLineBytes);
    if ('reason' in doc && doc.reason === 'read_error' && /ENOENT/.test(doc.detail)) return undefined;
    return doc;
  }

  private bad(doc: Bad, type: string): SessionEvent {
    this.ctx.report({ type: '<invalid>', status: 'invalid', unknownFields: [] });
    return defined({ kind: 'unknown' as const, line: this.next(), reason: doc.reason, type, raw: doc.raw, detail: doc.detail });
  }

  async *run(): AsyncGenerator<SessionEvent> {
    yield* this.historyItem();
    yield* this.taskMetadata();

    const api = (await this.load('api_conversation_history.json')) ?? (await this.load('claude_messages.json'));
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

    // Timestamps: API messages without `ts` (older files) take the previous one's.
    const apiTs: number[] = [];
    let last = -Infinity;
    for (const m of a) apiTs.push((last = num(obj(m)?.ts) ?? last));
    // Model changes and request times are needed before the rows that use them.
    a.forEach((m, k) => {
      const rec = obj(m);
      if (rec?.role !== 'user') return;
      const model = envModel(rec.content);
      if (model && model !== this.models[this.models.length - 1]?.model) this.models.push({ ts: apiTs[k]!, model });
    });
    for (const r of u) {
      const row = obj(r);
      const ts = num(row?.ts);
      if (ts !== undefined && row?.type === 'say' && row.say === 'api_req_started') this.requests.push(ts);
    }
    this.requests.sort((x, y) => x - y);

    let i = 0;
    let j = 0;
    while (i < a.length || j < u.length) {
      const uiTs = j < u.length ? (num(obj(u[j])?.ts) ?? Infinity) : Infinity;
      if (i < a.length && (j >= u.length || apiTs[i]! < uiTs)) yield* this.apiMessage(a[i], apiTs[i++]!);
      else yield* this.uiMessage(u[j++]);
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

  private report(type: string, status: 'mapped' | 'passthrough' | 'unknown' | 'invalid', unknownFields: string[]): void {
    this.ctx.report({ type, status, unknownFields: [...new Set(unknownFields)] });
  }

  /** The model in force at `ts`: the latest change at or before it, else the first one. */
  private modelAt(ts: number | undefined): string | undefined {
    let best: string | undefined;
    for (const m of this.models) if (ts === undefined || m.ts <= ts) best = m.model;
    return best ?? this.models[0]?.model;
  }

  /** A request's model: the one its own user message names (stored after the row, before the next request), else the one in force. */
  private requestModel(ts: number | undefined): string | undefined {
    if (ts === undefined) return this.modelAt(undefined);
    const next = this.requests.find((r) => r > ts) ?? Infinity;
    for (const m of this.models) if (m.ts >= ts && m.ts < next) return m.model;
    return this.modelAt(ts);
  }

  // ------------------------------------------------------------ task list and metadata

  private async *historyItem(): AsyncGenerator<SessionEvent> {
    const found = await taskItem(this.flavor, this.ref.file, this.ctx.maxLineBytes);
    if (found.bad) yield this.bad(found.bad, 'history_item');
    const item = found.item;
    // The index and globalState are shared by every task: no entry there is not this task's record.
    if (!item) {
      // Discovery may have known the working folder from a task list this read cannot reach.
      yield defined({ kind: 'session_info' as const, line: 1, sessionId: this.taskId, cwd: this.ref.project });
      return;
    }
    const line = this.next();
    const unknownFields = unknownKeys(item, this.flavor.catalog.historyItem);
    if (found.indexTop) unknownFields.push(...unknownKeys(found.indexTop, this.flavor.catalog.historyIndex, 'index.'));
    checkTypes(item, ['tokensIn', 'tokensOut', 'cacheWrites', 'cacheReads', 'totalCost', 'ts', 'number'], isNum, '', unknownFields);
    checkTypes(item, ['task', 'workspace', 'parentTaskId', 'rootTaskId', 'mode'], isStr, '', unknownFields);
    this.report('history_item', 'mapped', unknownFields);
    const parent = str(item.parentTaskId) || undefined;
    yield defined({
      kind: 'session_info' as const,
      line,
      timestamp: toIso(item.ts),
      sessionId: this.taskId,
      cwd: str(item.workspace) || undefined,
      title: str(item.task),
      parentSessionId: parent,
      subagent: parent ? defined({ type: str(item.mode) || undefined, depth: this.ref.subagent?.depth }) : undefined,
    });
    // The roll-up totals, mode, status and child links stay readable here; they are not usage.
    yield { kind: 'meta', line, type: `history_item:${found.source}`, raw: item };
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
      this.report('task_metadata', 'invalid', []);
      yield { kind: 'unknown', line, reason: 'not_an_object', type: 'task_metadata', raw: doc.value };
      return;
    }
    this.report('task_metadata', 'passthrough', unknownKeys(meta, this.flavor.catalog.taskMetadata));
    yield { kind: 'meta', line, type: 'task_metadata', raw: meta };
  }

  // ------------------------------------------------------------ API history

  private *apiMessage(raw: unknown, ts: number): Generator<SessionEvent> {
    const line = this.next();
    const rec = obj(raw);
    if (!rec) {
      this.report('<not-an-object>', 'invalid', []);
      yield { kind: 'unknown', line, reason: 'not_an_object', raw };
      return;
    }
    const cat = this.flavor.catalog;
    const base: Base = defined({ line, timestamp: Number.isFinite(ts) ? toIso(ts) : undefined, recordId: str(rec.id) });
    const unknownFields = unknownKeys(rec, cat.apiMessage);

    // Older releases stored encrypted reasoning as its own element, with no role.
    if (rec.role === undefined && str(rec.type) === 'reasoning') {
      this.report('reasoning', 'mapped', unknownFields);
      yield this.reasoningItem(rec, base);
      return;
    }
    const role = str(rec.role);
    if (role !== 'user' && role !== 'assistant') {
      this.report(role ?? '<missing>', 'unknown', []);
      yield defined({ kind: 'unknown' as const, line, reason: 'unknown_record_type' as const, type: role, raw: rec });
      return;
    }
    if (typeof rec.content !== 'string' && !Array.isArray(rec.content)) {
      this.report(role, 'unknown', unknownFields);
      yield { kind: 'unknown', line, reason: 'malformed_record', type: role, raw: rec, detail: 'content is neither text nor a list' };
      return;
    }
    const isMarker = rec.isTruncationMarker === true;
    const common = {
      base,
      blocks: cat.blocks,
      toolNames: this.toolNames,
      injected: (texts: string[]) => isMarker || writtenByRoo(texts),
      compactSummary: rec.isSummary === true,
    };
    const events: SessionEvent[] = [];
    if (role === 'user') {
      const out = mapMessage({ role, content: rec.content, ...common });
      unknownFields.push(...out.unknownFields);
      events.push(...out.events);
    } else {
      const messageId = str(rec.id);
      const withId = defined({ messageId });
      const model = this.modelAt(Number.isFinite(ts) ? ts : undefined);
      const reasoningText = str(rec.reasoning_content);
      if (reasoningText) events.push(defined({ kind: 'reasoning' as const, ...base, ...withId, text: reasoningText }));
      const details = arr(rec.reasoning_details);
      if (details?.length) events.push(this.reasoningDetails(details, base, withId));
      const blocks: unknown[] = typeof rec.content === 'string' ? [{ type: 'text', text: rec.content }] : (rec.content as unknown[]);
      for (const b of blocks) {
        const block = obj(b);
        const bt = str(block?.type);
        if (block && bt === 'reasoning') {
          unknownFields.push(...unknownKeys(block, cat.blocks.reasoning!, 'block:reasoning.'));
          events.push(this.reasoningItem(block, base, withId));
        } else if (block && bt === 'thoughtSignature') {
          // Gemini's opaque signature, kept by Roo only to send back: nothing to read.
          unknownFields.push(...unknownKeys(block, cat.blocks.thoughtSignature!, 'block:thoughtSignature.'));
        } else {
          const out = mapMessage(defined({ role: 'assistant' as const, content: [b], ...common, model, messageId }));
          unknownFields.push(...out.unknownFields);
          events.push(...out.events);
        }
      }
    }
    this.report(role, 'mapped', unknownFields);
    yield* events;
  }

  /** A `reasoning` block or element: readable text or summary, else encrypted content only. */
  private reasoningItem(rec: Obj, base: Base, withId: { messageId?: string } = {}): SessionEvent {
    const summary = (arr(rec.summary) ?? []).map((s) => str(obj(s)?.text) ?? str(s) ?? '').filter(Boolean);
    const text = str(rec.text) || summary.join('\n');
    return defined({ kind: 'reasoning' as const, ...base, ...withId, text, encrypted: (!text && !!str(rec.encrypted_content)) || undefined });
  }

  /** OpenRouter `reasoning_details`: text and summary entries joined; encrypted entries only mark the event. */
  private reasoningDetails(details: unknown[], base: Base, withId: { messageId?: string }): SessionEvent {
    const texts: string[] = [];
    let encrypted = false;
    for (const d of details) {
      const o = obj(d);
      const t = str(o?.text) ?? str(o?.summary);
      if (t) texts.push(t);
      else if (str(o?.data)) encrypted = true;
    }
    const text = texts.join('\n');
    return defined({ kind: 'reasoning' as const, ...base, ...withId, text, encrypted: (!text && encrypted) || undefined });
  }

  // ------------------------------------------------------------ UI rows

  private *uiMessage(raw: unknown): Generator<SessionEvent> {
    const line = this.next();
    const row = obj(raw);
    if (!row) {
      this.report('<not-an-object>', 'invalid', []);
      yield { kind: 'unknown', line, reason: 'not_an_object', raw };
      return;
    }
    const cat = this.flavor.catalog;
    const ts = num(row.ts);
    const kind = str(row.type);
    const sub = kind === 'say' ? str(row.say) : kind === 'ask' ? str(row.ask) : undefined;
    const type = `${kind ?? '<missing>'}:${sub ?? '<missing>'}`;
    const known = kind === 'say' ? cat.says : kind === 'ask' ? cat.asks : undefined;
    const base: Base = defined({ line, timestamp: toIso(ts) });
    if (!known || sub === undefined || !known.has(sub)) {
      this.report(type, 'unknown', []);
      yield { kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: row };
      return;
    }
    const unknownFields = unknownKeys(row, cat.uiMessage);
    checkTypes(row, ['ts'], isNum, '', unknownFields);
    const condense = obj(row.contextCondense);
    if (condense) {
      unknownFields.push(...unknownKeys(condense, cat.contextCondense, 'contextCondense.'));
      checkTypes(condense, ['cost', 'prevContextTokens', 'newContextTokens'], isNum, 'contextCondense.', unknownFields);
    }
    const truncation = obj(row.contextTruncation);
    if (truncation) unknownFields.push(...unknownKeys(truncation, cat.contextTruncation, 'contextTruncation.'));

    const events: SessionEvent[] = [];
    let status: 'mapped' | 'passthrough' = 'mapped';
    if (kind === 'say' && (sub === 'api_req_started' || sub === 'api_req_finished')) {
      const info = this.payload(row, unknownFields);
      if (info) events.push(...this.usageRow(sub, info, row, base, ts));
      else events.push({ kind: 'meta', ...base, type, raw: row });
    } else if (kind === 'say' && sub === 'api_req_deleted') {
      const info = this.payload(row, unknownFields);
      const u = info ? this.deletedRow(info, base, ts) : undefined;
      events.push(u ?? { kind: 'meta', ...base, type, raw: row });
    } else if (kind === 'say' && sub === 'condense_context' && condense && row.partial !== true) {
      events.push(defined({ kind: 'compaction' as const, ...base, trigger: 'condense', summary: str(condense.summary), preTokens: num(condense.prevContextTokens) }));
      const cost = num(condense.cost);
      if (cost !== undefined && cost > 0) {
        // The summarising call records only its dollar cost. Its model is the task's (Inference: a separate
        // condensing profile, when one was configured, is not recorded).
        events.push(defined({
          kind: 'usage' as const,
          ...base,
          model: this.modelAt(ts),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          cost,
          dedupeKey: ts !== undefined ? `${this.agent}:${this.taskId}:${ts}:condense` : undefined,
        }));
      }
    } else if (kind === 'say' && sub === 'sliding_window_truncation' && truncation) {
      events.push(defined({ kind: 'compaction' as const, ...base, trigger: 'truncation', preTokens: num(truncation.prevContextTokens) }));
    } else if ((kind === 'say' && (sub === 'error' || sub === 'condense_context_error')) || (kind === 'ask' && ERROR_ASKS.has(sub))) {
      events.push(defined({ kind: 'agent_error' as const, ...base, message: str(row.text) ?? '', code: sub === 'error' ? undefined : sub }));
    } else {
      // Everything else mirrors the API history for the chat view (task text, assistant text, tool approvals,
      // command output, subtask results, checkpoints): kept whole as meta.
      status = 'passthrough';
      events.push({ kind: 'meta', ...base, type, raw: row });
    }
    this.report(type, status, unknownFields);
    yield* events;
  }

  /** The JSON object in a row's `text`; undefined (and drift noted) when it is not one. */
  private payload(row: Obj, unknownFields: string[]): Obj | undefined {
    const text = str(row.text);
    if (text === undefined) return undefined;
    const info = obj(tryJson(text));
    if (!info) {
      unknownFields.push('text:json');
      return undefined;
    }
    unknownFields.push(...unknownKeys(info, this.flavor.catalog.apiReqInfo, 'text.'));
    checkTypes(info, ROO_REQ_COUNTS, isNum, 'text.', unknownFields);
    return info;
  }

  /**
   * An `api_req_deleted` row: the summed counts and cost of the requests a
   * checkpoint restore removed (header, "Usage and cost"). One usage event
   * for all of them, so `stats` counts it as one call. The sum carries no
   * `apiProtocol`, so its `tokensIn` is read like a protocol-less row of the
   * model in force when the restore was made (Inference: the removed
   * requests used that model; their API messages were removed with them, so
   * nothing else names it).
   */
  private deletedRow(info: Obj, base: Base, ts: number | undefined): SessionEvent | undefined {
    const counts: UsageCounts = {
      tokensIn: num(info.tokensIn) ?? 0,
      tokensOut: num(info.tokensOut) ?? 0,
      cacheWrites: num(info.cacheWrites) ?? 0,
      cacheReads: num(info.cacheReads) ?? 0,
    };
    const cost = num(info.cost);
    const any = counts.tokensIn > 0 || counts.tokensOut > 0 || counts.cacheWrites > 0 || counts.cacheReads > 0 || (cost ?? 0) > 0;
    if (!any) return undefined;
    const model = this.modelAt(ts);
    return defined({
      kind: 'usage' as const,
      ...base,
      model,
      usage: rooUsage(counts, { protocol: undefined, ts, model }, this.flavor),
      cost: cost !== undefined && cost > 0 ? cost : undefined,
      // Its own key: the row's time is never a request's, but a suffix keeps it apart from any `api_req_started` key.
      dedupeKey: ts !== undefined ? `${this.agent}:${this.taskId}:${ts}:deleted` : undefined,
    });
  }

  private usageRow(sub: string, info: Obj, row: Obj, base: Base, ts: number | undefined): SessionEvent[] {
    const events: SessionEvent[] = [];
    const counts: UsageCounts = {
      tokensIn: num(info.tokensIn) ?? 0,
      tokensOut: num(info.tokensOut) ?? 0,
      cacheWrites: num(info.cacheWrites) ?? 0,
      cacheReads: num(info.cacheReads) ?? 0,
    };
    const cost = num(info.cost);
    const protocol = str(info.apiProtocol) ?? (sub === 'api_req_finished' ? this.lastProtocol : undefined);
    const any = counts.tokensIn > 0 || counts.tokensOut > 0 || counts.cacheWrites > 0 || counts.cacheReads > 0 || (cost ?? 0) > 0;
    // Old files: the numbers sit on api_req_finished when the started row has none.
    const counted = any && !(sub === 'api_req_finished' && this.lastStartedHadUsage);
    if (sub === 'api_req_started') {
      this.lastStartedHadUsage = any;
      this.lastProtocol = str(info.apiProtocol);
    }
    if (counted) {
      const model = this.requestModel(ts);
      events.push(defined({
        kind: 'usage' as const,
        ...base,
        model,
        provider: str(info.inferenceProvider) || undefined,
        usage: rooUsage(counts, { protocol, ts, model }, this.flavor),
        cost,
        dedupeKey: ts !== undefined ? `${this.agent}:${this.taskId}:${ts}` : undefined,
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

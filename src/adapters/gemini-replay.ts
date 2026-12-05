import { readJsonDoc } from '../jsondoc.js';
import type { AgentId, SessionEvent, SessionRef, ToolResultEvent } from '../schema.js';
import { arr, checkTypes, defined, isNum, isObj, isStr, obj, str, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  MESSAGE_FIELDS,
  MESSAGE_PATCH_FIELDS,
  MESSAGE_TYPES,
  METADATA_FIELDS,
  PATCH_FIELDS,
  THOUGHT_FIELDS,
  TOKEN_FIELDS,
  TOKEN_FIELD_SET,
  TOOL_CALL_FIELDS,
  TOOL_CALL_PATCH_FIELDS,
  TOOL_STATUSES,
} from './gemini-catalog.js';
import { geminiParts, geminiUsage, n0 } from './gemini-parts.js';
import { readJsonl } from './jsonl.js';
import type { ReadContext, RecordParser, RecordResult } from './types.js';

/**
 * Replay of a Gemini CLI conversation (`ConversationRecord`), shared by the
 * JSONL event log, the legacy whole-JSON file, and Qwen Code's pre-JSONL
 * sessions (Qwen Code is a Gemini CLI fork).
 *
 * The JSONL file is an event log, not a message list. Lines are, in the
 * order upstream's `createJsonlRecordAccumulator` tests them
 * (chatRecordingService.ts at gemini-cli 52ea5bea):
 *   - `{"$rewindTo": id}`: drop that message and every later one (all of
 *     them when the id is not found);
 *   - `{"$patch": {id?, content?, toolCalls?, updates[]?, removeIds[]?, orderIds[]?}}`:
 *     patch one or several messages in place, remove some, move the listed
 *     ids to the end in the given order;
 *   - a MessageRecord (string `id`): insert, or replace in place when the
 *     id is already present (the recorder rewrites the whole message when
 *     tokens or tool calls arrive);
 *   - `{"$set": {...}}`: metadata update; a deprecated `$set.messages`
 *     replaces the whole message list (a checkpoint);
 *   - the metadata line (`sessionId` and `projectHash`), whose optional
 *     `messages` are inserted without clearing.
 * Upstream ignores any other line; here it becomes an unknown event.
 *
 * Events describe the final state, as `gemini --resume` shows it, so the
 * whole session is held in memory until the end of the file (the format
 * cannot be streamed: a later line can rewrite or remove any earlier
 * message). Every line is still reported once, as it is read, for drift.
 *
 * Usage counts every model call ever written, not only those in the final
 * state. A message removed by `$rewindTo`, `removeIds` (which is also how
 * chat compression and history rewrites drop old turns) or a `$set.messages`
 * checkpoint was still a billed API call. tokscale and codeburn make the same
 * choice: both take usage from every `gemini` record in the file and ignore
 * rewinds and removals. Within a file the last write of a message id wins
 * (the recorder writes a message first without tokens and again with them,
 * or with the same tokens plus tool calls); across files the dedupe key
 * `<agent>:<sessionId>:<messageId>` counts a call once (a legacy `.json`
 * session is copied whole into the `.jsonl` that replaces it on resume).
 * Messages no longer in the final state are kept as `meta` events of type
 * `message:removed`, raw record included, so nothing is dropped.
 *
 * `line` is the 1-based line of the JSONL record that first wrote the
 * message (usage: the line that last wrote its tokens). For a whole-JSON
 * document it is the 1-based ordinal of the record in read order: 1 for the
 * document, 2 + i for `messages[i]`.
 */

interface Entry {
  rec: Obj;
  /** Line that first wrote this id. */
  line: number;
  /** Line of the latest full write (where its tokens come from). */
  usageLine: number;
}

export interface ConversationOptions {
  agent: AgentId;
  ref: SessionRef;
  /** Working directory for the session, from the project folder or the metadata's projectHash. */
  cwdFor(projectHash: string | undefined): string | undefined;
}

const isMessageRecord = (v: unknown): boolean => isObj(v) && typeof v.id === 'string' && !('$patch' in v);

export class GeminiConversation {
  private metadata: Obj = {};
  private metaLine: number | undefined;
  private readonly messages = new Map<string, Entry>();
  /** The latest version of every message id ever written, for usage and removed-message meta. */
  private readonly written = new Map<string, Entry>();
  /** Events not tied to the final message list ($rewindTo, $patch, removed messages), emitted after it. */
  private readonly side: SessionEvent[] = [];
  private synthetic = 0;

  constructor(private readonly opts: ConversationOptions) {}

  /** Apply one record (a JSONL line or a whole legacy document) and say what it was. */
  apply(rec: Obj, line: number): RecordResult {
    const unknownFields = new Set<string>();
    const events: SessionEvent[] = [];
    if (typeof rec.$rewindTo === 'string') {
      for (const k of unknownKeys(rec, new Set(['$rewindTo']))) unknownFields.add(k);
      this.rewind(rec.$rewindTo);
      this.side.push({ kind: 'meta', line, type: '$rewindTo', raw: rec });
      return { events, type: '$rewindTo', status: 'mapped', unknownFields: [...unknownFields] };
    }
    if (isObj(rec.$patch)) {
      for (const k of unknownKeys(rec, new Set(['$patch']))) unknownFields.add(k);
      this.checkPatch(rec.$patch, unknownFields);
      this.patch(rec.$patch, line);
      this.side.push({ kind: 'meta', line, type: '$patch', raw: rec });
      return { events, type: '$patch', status: 'mapped', unknownFields: [...unknownFields] };
    }
    if (isMessageRecord(rec)) {
      const type = str(rec.type) ?? '<untyped>';
      if (!MESSAGE_TYPES.has(type)) {
        // Upstream would keep it as a message; we cannot say what it means.
        this.put(rec, line);
        events.push(defined({ kind: 'unknown' as const, line, timestamp: str(rec.timestamp), recordId: rec.id as string, reason: 'unknown_record_type' as const, type, raw: rec }));
        return { events, type, status: 'unknown', unknownFields: [] };
      }
      checkMessage(rec, '', unknownFields);
      this.put(rec, line);
      return { events, type, status: 'mapped', unknownFields: [...unknownFields] };
    }
    if (isObj(rec.$set)) {
      const set = rec.$set;
      for (const k of unknownKeys(rec, new Set(['$set']))) unknownFields.add(k);
      for (const k of unknownKeys(set, METADATA_FIELDS, '$set.')) unknownFields.add(k);
      const msgs = arr(set.messages);
      if (msgs) {
        // Deprecated full-history checkpoint: replaces the message list.
        this.messages.clear();
        for (const m of msgs) {
          if (!isMessageRecord(m)) continue;
          checkMessage(m as Obj, '$set.messages[].', unknownFields);
          this.put(m as Obj, line);
        }
      }
      this.mergeMetadata(set, line);
      // Keys other than these are not shown elsewhere; keep the record whole.
      if (Object.keys(set).some((k) => k !== 'lastUpdated' && k !== 'sessionId' && k !== 'summary' && k !== 'messages')) {
        this.side.push({ kind: 'meta', line, type: '$set', raw: msgs ? { $set: { ...set, messages: `[${msgs.length} messages]` } } : rec });
      }
      return { events, type: '$set', status: 'mapped', unknownFields: [...unknownFields] };
    }
    if (typeof rec.sessionId === 'string' && typeof rec.projectHash === 'string') {
      for (const k of unknownKeys(rec, METADATA_FIELDS)) unknownFields.add(k);
      this.metaLine ??= line;
      for (const m of arr(rec.messages) ?? []) {
        if (!isMessageRecord(m)) continue;
        checkMessage(m as Obj, 'messages[].', unknownFields);
        this.put(m as Obj, line);
      }
      this.mergeMetadata(rec, line);
      return { events, type: 'metadata', status: 'mapped', unknownFields: [...unknownFields] };
    }
    events.push({ kind: 'unknown', line, reason: 'unknown_record_type', raw: rec, ...(typeof rec.type === 'string' ? { type: rec.type } : {}) });
    return { events, type: typeof rec.type === 'string' ? rec.type : '<untyped>', status: 'unknown', unknownFields: [] };
  }

  /**
   * A legacy whole-JSON ConversationRecord: the document is record 1 and
   * `messages[i]` record 2 + i. Each is reported separately.
   */
  applyDocument(doc: Obj, report: ReadContext['report']): SessionEvent[] {
    const events: SessionEvent[] = [];
    const docUnknown = unknownKeys(doc, METADATA_FIELDS);
    const isConversation = typeof doc.sessionId === 'string';
    report({ type: isConversation ? 'conversation' : '<not-a-conversation>', status: isConversation ? 'mapped' : 'unknown', unknownFields: isConversation ? docUnknown : [] });
    if (!isConversation) {
      events.push({ kind: 'unknown', line: 1, reason: 'malformed_record', raw: doc, detail: 'no sessionId' });
      return events;
    }
    this.metaLine = 1;
    this.mergeMetadata(doc, 1);
    const msgs = arr(doc.messages) ?? [];
    msgs.forEach((m, i) => {
      const line = i + 2;
      if (!isMessageRecord(m)) {
        report({ type: '<not-a-message>', status: 'unknown', unknownFields: [] });
        events.push({ kind: 'unknown', line, reason: isObj(m) ? 'malformed_record' : 'not_an_object', raw: m });
        return;
      }
      const r = this.apply(m as Obj, line);
      report({ type: r.type, status: r.status, unknownFields: r.unknownFields ?? [] });
      events.push(...r.events);
    });
    return events;
  }

  private mergeMetadata(o: Obj, line: number): void {
    const { messages: _ignored, ...rest } = o;
    this.metadata = { ...this.metadata, ...rest };
    this.metaLine ??= line;
  }

  private put(rec: Obj, line: number): void {
    const id = rec.id as string;
    const prev = this.messages.get(id) ?? this.written.get(id);
    const entry: Entry = { rec, line: prev?.line ?? line, usageLine: line };
    // Map.set on an existing key keeps its position, as upstream's messagesMap does.
    this.messages.set(id, entry);
    this.written.set(id, entry);
  }

  private rewind(id: string): void {
    let found = false;
    const drop: string[] = [];
    for (const k of this.messages.keys()) {
      if (k === id) found = true;
      if (found) drop.push(k);
    }
    if (found) for (const k of drop) this.messages.delete(k);
    else this.messages.clear();
  }

  private patchOne(p: Obj): void {
    const id = str(p.id);
    if (id === undefined) return;
    const e = this.messages.get(id);
    if (!e) return;
    let rec = e.rec;
    if ('content' in p && p.content !== undefined) rec = { ...rec, content: p.content };
    const tcPatches = arr(p.toolCalls);
    const tcs = arr(rec.toolCalls);
    if (tcPatches && rec.type === 'gemini' && tcs) {
      const next = tcs.slice();
      for (const tp of tcPatches) {
        if (!isObj(tp)) continue;
        const i = next.findIndex((t) => isObj(t) && t.id === tp.id);
        if (i !== -1 && 'result' in tp) next[i] = { ...(next[i] as Obj), result: tp.result };
      }
      rec = { ...rec, toolCalls: next };
    }
    // Copies, never in-place edits: the raw records other events hold stay as written.
    const entry: Entry = { ...e, rec };
    this.messages.set(id, entry);
    this.written.set(id, entry);
  }

  private patch(p: Obj, _line: number): void {
    if (typeof p.id === 'string') this.patchOne(p);
    for (const u of arr(p.updates) ?? []) if (isObj(u) && typeof u.id === 'string') this.patchOne(u);
    for (const id of arr(p.removeIds) ?? []) if (typeof id === 'string') this.messages.delete(id);
    const order = arr(p.orderIds);
    if (order) {
      const ordered: [string, Entry][] = [];
      const inOrder = new Set<string>();
      for (const id of order) {
        if (typeof id !== 'string') continue;
        const e = this.messages.get(id);
        if (e) {
          inOrder.add(id);
          ordered.push([id, e]);
        }
      }
      const prefix = [...this.messages].filter(([id]) => !inOrder.has(id));
      this.messages.clear();
      for (const [id, e] of [...prefix, ...ordered]) this.messages.set(id, e);
    }
  }

  private checkPatch(p: Obj, out: Set<string>): void {
    for (const k of unknownKeys(p, PATCH_FIELDS, '$patch.')) out.add(k);
    const one = (m: Obj, prefix: string, known: ReadonlySet<string>): void => {
      for (const k of unknownKeys(m, known, prefix)) out.add(k);
      if (m.content !== undefined) for (const k of geminiParts(m.content).unknownParts) out.add(`${prefix}content.${k}`);
      for (const tp of arr(m.toolCalls) ?? []) {
        if (!isObj(tp)) continue;
        for (const k of unknownKeys(tp, TOOL_CALL_PATCH_FIELDS, `${prefix}toolCalls[].`)) out.add(k);
        for (const k of geminiParts(tp.result).unknownParts) out.add(`${prefix}toolCalls[].result.${k}`);
      }
    };
    one(p, '$patch.', PATCH_FIELDS);
    for (const u of arr(p.updates) ?? []) if (isObj(u)) one(u, '$patch.updates[].', MESSAGE_PATCH_FIELDS);
  }

  /** Events for the final state, then removed messages and log bookkeeping. */
  finish(): SessionEvent[] {
    const out: SessionEvent[] = [];
    const sessionId = str(this.metadata.sessionId) ?? this.opts.ref.id;
    const ref = this.opts.ref;
    const subagent = ref.subagent ?? (this.metadata.kind === 'subagent' ? {} : undefined);
    out.push(defined({
      kind: 'session_info' as const,
      line: this.metaLine ?? 1,
      timestamp: str(this.metadata.startTime),
      sessionId,
      cwd: this.opts.cwdFor(str(this.metadata.projectHash)),
      title: str(this.metadata.summary),
      parentSessionId: ref.parentSessionId,
      subagent,
    }));
    const callNames = new Map<string, string>();
    const resulted = new Set<string>();
    for (const e of this.messages.values()) {
      try {
        out.push(...this.messageEvents(e, sessionId, callNames, resulted));
      } catch (err) {
        // A message shaped in a way the mapping did not expect: keep it whole rather than lose the rest.
        out.push({ kind: 'unknown', line: e.line, reason: 'malformed_record', raw: e.rec, detail: err instanceof Error ? err.message : String(err) });
      }
    }
    const side = [...this.side];
    for (const [id, e] of this.written) {
      if (this.messages.has(id)) continue;
      side.push(defined({ kind: 'meta' as const, line: e.line, timestamp: str(e.rec.timestamp), recordId: id, type: 'message:removed', raw: e.rec }));
      const u = this.usage(e, sessionId);
      if (u) side.push(u);
    }
    side.sort((a, b) => a.line - b.line);
    // A loop, not push(...side): a spread of a very long array overflows the call stack.
    for (const e of side) out.push(e);
    return out;
  }

  private usage(e: Entry, sessionId: string): SessionEvent | undefined {
    const rec = e.rec;
    const t = obj(rec.tokens);
    if (rec.type !== 'gemini' || !t) return undefined;
    if (n0(t.input) === 0 && n0(t.output) === 0 && n0(t.total) === 0 && n0(t.thoughts) === 0) return undefined;
    return defined({
      kind: 'usage' as const,
      line: e.usageLine,
      timestamp: str(rec.timestamp),
      recordId: rec.id as string,
      model: str(rec.model),
      usage: geminiUsage({ prompt: n0(t.input), cached: n0(t.cached), candidates: n0(t.output), thoughts: n0(t.thoughts), tool: n0(t.tool) }),
      dedupeKey: `${this.opts.agent}:${sessionId}:${rec.id as string}`,
    });
  }

  private messageEvents(e: Entry, sessionId: string, callNames: Map<string, string>, resulted: Set<string>): SessionEvent[] {
    const rec = e.rec;
    const id = rec.id as string;
    const base = defined({ line: e.line, timestamp: str(rec.timestamp), recordId: id });
    const events: SessionEvent[] = [];
    const p = geminiParts(rec.content);
    const text = p.texts.join('\n');
    const result = (r: Omit<ToolResultEvent, 'kind' | 'line' | 'name' | 'orphan'>): void => {
      if (resulted.has(r.callId)) return;
      resulted.add(r.callId);
      const name = callNames.get(r.callId);
      events.push(defined({ kind: 'tool_result' as const, ...base, ...r, name, orphan: name === undefined || undefined }));
    };
    switch (rec.type) {
      case 'user': {
        // A user turn that only carries function responses is the tool-result turn, not something typed.
        if (text || p.attachments.length || !p.responses.length) {
          events.push(defined({
            kind: 'message' as const,
            ...base,
            role: 'user' as const,
            text,
            // Context the CLI adds as a user turn (upstream isIgnoredUserContent); slash commands stay typed.
            injected: /^\s*<(session_context|hook_context)>/.test(text) || undefined,
            attachments: p.attachments.length ? p.attachments : undefined,
          }));
        }
        for (const r of p.responses) result(defined({ callId: r.id ?? this.syntheticId(), output: r.output, isError: r.isError || undefined, details: r.response }));
        break;
      }
      case 'gemini': {
        const model = str(rec.model);
        if (p.thoughts.length) {
          // Newer sessions keep thought parts in content, the source of truth upstream.
          for (const t of p.thoughts) events.push({ kind: 'reasoning', ...base, text: t, messageId: id });
        } else {
          for (const t of arr(rec.thoughts) ?? []) {
            if (!isObj(t)) continue;
            const subject = str(t.subject);
            const description = str(t.description) ?? '';
            events.push(defined({ kind: 'reasoning' as const, ...base, timestamp: str(t.timestamp) ?? base.timestamp, text: subject ? `${subject}\n${description}` : description, messageId: id }));
          }
        }
        const tcs = (arr(rec.toolCalls) ?? []).filter(isObj);
        if (text || (!tcs.length && !p.calls.length)) {
          events.push(defined({ kind: 'message' as const, ...base, role: 'assistant' as const, text, model, messageId: id, attachments: p.attachments.length ? p.attachments : undefined }));
        }
        const recorded = new Set<string>();
        for (const tc of tcs) {
          const callId = str(tc.id) ?? this.syntheticId();
          const name = str(tc.name) ?? '';
          recorded.add(callId);
          callNames.set(callId, name);
          events.push(defined({ kind: 'tool_call' as const, ...base, timestamp: str(tc.timestamp) ?? base.timestamp, callId, name, input: tc.args, messageId: id }));
        }
        for (const c of p.calls) {
          if (c.id !== undefined && recorded.has(c.id)) continue;
          const callId = c.id ?? this.syntheticId();
          callNames.set(callId, c.name);
          events.push({ kind: 'tool_call', ...base, callId, name: c.name, input: c.args, messageId: id });
        }
        for (const tc of tcs) {
          const callId = str(tc.id);
          const status = str(tc.status);
          const has = tc.result !== undefined && tc.result !== null;
          if (callId === undefined || (!has && status !== 'error' && status !== 'cancelled')) continue;
          const rp = geminiParts(tc.result);
          let output = [...rp.responses.map((r) => r.output), ...rp.texts].join('\n');
          if (!output && typeof tc.resultDisplay === 'string') output = tc.resultDisplay;
          const isError = status === 'error' || rp.responses.some((r) => r.isError);
          result(defined({ callId, output, isError: isError || undefined, attachments: rp.attachments.length ? rp.attachments : undefined, details: defined({ status, resultDisplay: tc.resultDisplay }) }));
        }
        const u = this.usage(e, sessionId);
        if (u) events.push(u);
        break;
      }
      case 'info':
      case 'warning':
        events.push({ kind: 'message', ...base, role: 'system', text, injected: true });
        break;
      case 'error':
        events.push({ kind: 'agent_error', ...base, message: text || 'error' });
        break;
      // Messages of unknown type were reported as unknown events when read.
    }
    return events;
  }

  private syntheticId(): string {
    return `${this.opts.agent}-synthetic-${++this.synthetic}`;
  }
}

/** Unknown keys, unexpected enum values and changed types inside one MessageRecord. */
function checkMessage(m: Obj, prefix: string, out: Set<string>): void {
  const list: string[] = [];
  list.push(...unknownKeys(m, MESSAGE_FIELDS, prefix));
  checkTypes(m, ['id', 'type', 'timestamp', 'model'], isStr, prefix, list);
  const t = m.tokens;
  if (isObj(t)) {
    list.push(...unknownKeys(t, TOKEN_FIELD_SET, `${prefix}tokens.`));
    checkTypes(t, TOKEN_FIELDS, isNum, `${prefix}tokens.`, list);
  } else if (t !== undefined && t !== null) list.push(`${prefix}tokens:type`);
  list.push(...geminiParts(m.content).unknownParts.map((k) => `${prefix}content.${k}`));
  for (const tc of arr(m.toolCalls) ?? []) {
    if (!isObj(tc)) continue;
    list.push(...unknownKeys(tc, TOOL_CALL_FIELDS, `${prefix}toolCalls[].`));
    const status = str(tc.status);
    if (status !== undefined && !TOOL_STATUSES.has(status)) list.push(`${prefix}toolCalls[].status=${status}`);
    list.push(...geminiParts(tc.result).unknownParts.map((k) => `${prefix}toolCalls[].result.${k}`));
  }
  for (const th of arr(m.thoughts) ?? []) if (isObj(th)) list.push(...unknownKeys(th, THOUGHT_FIELDS, `${prefix}thoughts[].`));
  for (const k of list) out.add(k);
}

/** JSONL reader glue: every line goes to the conversation, the final state comes out at the end. */
class ConversationParser implements RecordParser {
  readonly agentVersion = undefined;
  constructor(private readonly conv: GeminiConversation) {}
  record(rec: Obj, line: number): RecordResult {
    return this.conv.apply(rec, line);
  }
  end(): SessionEvent[] {
    // readJsonl drops an exception from end(), and every event of this format comes from here.
    try {
      return this.conv.finish();
    } catch (err) {
      return [{ kind: 'unknown', line: 1, reason: 'read_error', detail: `replay failed: ${err instanceof Error ? err.message : String(err)}` }];
    }
  }
}

/** Read a Gemini CLI JSONL event log. */
export function readConversationJsonl(ref: SessionRef, ctx: ReadContext, opts: ConversationOptions): AsyncGenerator<SessionEvent> {
  return readJsonl(ref, ctx, new ConversationParser(new GeminiConversation(opts)));
}

/**
 * Read a legacy whole-JSON session. Upstream tries the JSONL reader first and
 * falls back to whole-JSON parsing; a `.json` file that is not one JSON
 * document but starts with a JSON object line is read as JSONL here.
 */
export async function* readConversationFile(ref: SessionRef, ctx: ReadContext, opts: ConversationOptions): AsyncGenerator<SessionEvent> {
  const r = await readJsonDoc(ref.file, ctx.maxLineBytes);
  if ('reason' in r) {
    const firstLine = r.raw?.split('\n').find((l) => l.trim());
    if (r.reason === 'invalid_json' && firstLine !== undefined && isObj(tryJson(firstLine))) {
      yield* readConversationJsonl(ref, ctx, opts);
      return;
    }
    ctx.report({ type: r.reason === 'invalid_json' ? '<invalid-json>' : r.reason === 'line_too_long' ? '<line-too-long>' : '<read-error>', status: 'invalid', unknownFields: [] });
    yield defined({ kind: 'unknown' as const, line: 1, reason: r.reason, detail: r.detail, raw: r.raw });
    return;
  }
  if (!isObj(r.value)) {
    ctx.report({ type: '<not-an-object>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: 1, reason: 'not_an_object', raw: r.value };
    return;
  }
  const conv = new GeminiConversation(opts);
  yield* conv.applyDocument(r.value, ctx.report);
  yield* conv.finish();
}

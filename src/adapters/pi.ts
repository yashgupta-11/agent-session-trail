import type { Attachment, SessionEvent, TokenUsage } from '../schema.js';
import { arr, checkTypes, defined, isNum, isObj, isStr, num, obj, str, unknownKeys, type Obj } from '../util.js';
import {
  CONTENT_FIELDS,
  CONTENT_TYPES,
  COST_FIELDS,
  DEFERRED_FIELDS,
  ENTRY_FIELDS,
  HEADER_FIELDS,
  MESSAGE_FIELDS,
  MESSAGE_ROLES,
  NESTED_CALL_FIELDS,
  NESTED_CALLS_FIELDS,
  REPLACEMENT_FIELDS,
  TOOL_FIELDS,
  TOOL_REFERENCE_FIELDS,
  USAGE_FIELDS,
} from './pi-catalog.js';
import { findPi, parentIdFromPath, piClaims, piFingerprint, piRefFor, piSniff } from './pi-find.js';
import { readJsonl } from './jsonl.js';
import type { Adapter, RecordParser, RecordResult } from './types.js';

/**
 * Pi (earendil-works/pi, read at 3d5c66a8c353f3806ce46e78ee0b9ff2153ea0e2,
 * docs/session-format.md and docs/message-types.md, writer in
 * coding-agent/src/core/session-manager.ts, types in ai/src/types.ts and
 * coding-agent/src/core/messages.ts).
 *
 * One JSONL file per session. Line 1 is a SessionHeader (id, timestamp, cwd,
 * version and an optional parentSession path); the other lines are entries in
 * an append-only tree linked by id/parentId. Every line is streamed in file
 * order and memory is bounded by one record. Versions 1 to 3 are accepted:
 * v2 introduced the tree and v3 renamed a message's `hookMessage` role to
 * `custom`. Pi migrates older files on load, so hand-edited v1/v2 entries may
 * lack ids; a missing id simply leaves `recordId` and `dedupeKey` absent.
 *
 * Usage, mapped to the shared rule: Pi's `input` excludes cache reads and
 * writes (`input + output + cacheRead + cacheWrite = totalTokens`), so it is
 * taken as written; `output` already includes `reasoning` and `imageOutput`,
 * which are subsets and are not added again; `cacheWrite1h` is the one-hour
 * subset of `cacheWrite`. `cost.total` is in US dollars (from the model price
 * table or, when `totalFromProvider` is set, the billed amount), and is set on
 * the event only when it is positive: a zero recorded cost means "not priced",
 * and `collectUsage` prices the call from its own table instead (stats.ts).
 * One usage event per assistant message with usage, per `usage` entry (an
 * extension or cache-warming operation), per compaction or branch summary
 * with usage, and per toolResult whose nested call used a model. The latter
 * three are kept as meta too so their `kind`, `firstKeptEntryId` and other
 * Pi-only fields remain visible.
 *
 * dedupeKey `pi:<entry id>`: an entry id is stable when Pi copies entries into
 * a fork, and a file's own entries each carry one. A toolResult's nested usage
 * uses `pi:<entry id>:tool` because its assistant message calls are separate
 * billed calls. Inference: this is what makes a copied call count once, since
 * Pi's writer gives a copied entry the same id it had in the source file.
 *
 * Inferences, marked where the source does not say what this reader does:
 * - A `system` message holds the prompt and tool declarations; only its text
 *   becomes a system-role `message`, and the whole record is also kept as meta
 *   so the sections and tools are not lost. A later system message patches
 *   sections by name, and replaying them in order is left to consumers.
 * - A `custom` message role (v3) or `hookMessage` (v2), and a `custom_message`
 *   entry, participate in model context as user text (message-types.md), so
 *   they become injected user messages. A `custom` entry does not, and stays
 *   meta.
 * - `bashExecution` messages become Pi user text before the next request; the
 *   raw command and output are kept as meta instead of being passed off as a
 *   typed user prompt. `branchSummary` and `compactionSummary` message roles
 *   are generated from their entries and are kept as meta.
 * - `model_change` sets the model for later turns; the model string in
 *   `session_info` is the `modelId` as Pi names it, while assistant messages
 *   keep the physical `model` they answer with (`responseModel` when present).
 *   Inference: `provider/modelId` would not match either spelling.
 * - A header `parentSession` path names another session file. Inference: its
 *   file stem after the timestamp is the id other adapters use, so it is
 *   reported as `parentSessionId` rather than the raw path.
 * - Tool result usage is Pi's nested model work: it contributes to session
 *   token and cost totals but is not the main call's usage, hence its own key.
 * - Images are kept as attachment references with their MIME type; inline
 *   base64 bytes are never copied into events.
 * - `parentId`, `sections`, `details`, `parameters`, `diagnostics` and
 *   `constrainedSampling` are structural or extension-owned; they are checked
 *   as fields of the entries that hold them, but their own contents are not
 *   normalised here.
 */
export const pi: Adapter = {
  agent: 'pi',
  find: findPi,
  refFor: piRefFor,
  async *read(ref, ctx) {
    yield* readJsonl(ref, ctx, new PiParser());
  },
  fingerprint: piFingerprint,
  claims: piClaims,
  sniff: piSniff,
};

type Base = { line: number; timestamp?: string; recordId?: string };

interface Block {
  type: string;
  raw: Obj;
}

class PiParser implements RecordParser {
  agentVersion: string | undefined;
  private sessionId: string | undefined;
  private cwd: string | undefined;
  private parentSessionId: string | undefined;
  private versionSent: string | undefined;
  private model: string | undefined;
  private calls = new Set<string>();
  private synthetic = 0;

  record(rec: Obj, line: number): RecordResult {
    const type = str(rec.type);
    if (type === undefined) return this.unknown('<untyped>', rec, line);
    const base: Base = defined({ line, timestamp: str(rec.timestamp), recordId: str(rec.id) });
    if (type === 'session') {
      const unknownFields = unknownKeys(rec, HEADER_FIELDS);
      checkTypes(rec, ['id', 'timestamp', 'cwd'], isStr, '', unknownFields);
      checkTypes(rec, ['version'], isNum, '', unknownFields);
      const version = num(rec.version);
      if (version !== undefined) this.agentVersion = String(version);
      const changed: { sessionId?: string; cwd?: string; agentVersion?: string; parentSessionId?: string } = {};
      const id = str(rec.id);
      const cwd = str(rec.cwd);
      const parent = str(rec.parentSession);
      if (id) changed.sessionId = this.sessionId = id;
      if (cwd) changed.cwd = this.cwd = cwd;
      if (this.agentVersion && this.agentVersion !== this.versionSent) changed.agentVersion = this.versionSent = this.agentVersion;
      if (parent) changed.parentSessionId = this.parentSessionId = parentIdFromPath(parent);
      return { events: [defined({ kind: 'session_info' as const, ...base, ...changed })], type, status: 'mapped', unknownFields };
    }
    const known = ENTRY_FIELDS[type];
    if (!known) return this.unknown(type, rec, line);
    const unknownFields = unknownKeys(rec, known);
    checkTypes(rec, ['id', 'timestamp', 'type'], isStr, '', unknownFields);
    if ('parentId' in rec && rec.parentId !== null && !isStr(rec.parentId)) unknownFields.push('parentId:type');

    const events: SessionEvent[] = [];
    const meta = (): SessionEvent => ({ kind: 'meta', ...base, type, raw: rec });
    let mapped = false;
    switch (type) {
      case 'message': {
        const m = obj(rec.message);
        if (!m) {
          if (rec.message !== undefined && rec.message !== null) unknownFields.push('message:type');
          events.push({ kind: 'unknown', ...base, reason: 'malformed_record', type, raw: rec, detail: 'message without an object' });
          return { events, type, status: 'unknown', unknownFields };
        }
        const role = str(m.role);
        if (!role || !MESSAGE_ROLES.has(role)) {
          events.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', type: `message:${role ?? '<untyped>'}`, raw: rec });
          return { events, type, status: 'unknown', unknownFields };
        }
        unknownFields.push(...unknownKeys(m, MESSAGE_FIELDS[role]!, 'message.'));
        mapped = this.message(m, role, base, events, unknownFields, meta);
        break;
      }
      case 'model_change': {
        checkTypes(rec, ['provider', 'modelId'], isStr, '', unknownFields);
        const model = str(rec.modelId);
        if (model && model !== this.model) {
          this.model = model;
          events.push({ kind: 'session_info', ...base, model });
          mapped = true;
        }
        events.push(meta());
        break;
      }
      case 'thinking_level_change':
        checkTypes(rec, ['thinkingLevel'], isStr, '', unknownFields);
        events.push(meta());
        break;
      case 'usage': {
        checkTypes(rec, ['kind', 'provider', 'model'], isStr, '', unknownFields);
        mapped = this.emitUsage(rec.usage, 'usage.', base, events, unknownFields, {
          model: str(rec.model) ?? this.model,
          provider: str(rec.provider),
          dedupeKey: base.recordId ? `pi:${base.recordId}` : undefined,
        });
        events.push(meta());
        break;
      }
      case 'compaction': {
        checkTypes(rec, ['summary', 'firstKeptEntryId'], isStr, '', unknownFields);
        checkTypes(rec, ['tokensBefore'], isNum, '', unknownFields);
        if ('fromHook' in rec && typeof rec.fromHook !== 'boolean') unknownFields.push('fromHook:type');
        const system = obj(rec.systemMessage);
        if (system) {
          const role = str(system.role);
          unknownFields.push(...unknownKeys(system, role && MESSAGE_ROLES.has(role) ? MESSAGE_FIELDS[role]! : MESSAGE_FIELDS['system']!, 'systemMessage.'));
        } else if (rec.systemMessage !== undefined) unknownFields.push('systemMessage:type');
        events.push(defined({
          kind: 'compaction' as const,
          ...base,
          summary: str(rec.summary) || undefined,
          preTokens: num(rec.tokensBefore),
        }));
        mapped = true;
        if (this.emitUsage(rec.usage, 'usage.', base, events, unknownFields, {
          model: this.model,
          dedupeKey: base.recordId ? `pi:${base.recordId}` : undefined,
        })) mapped = true;
        events.push(meta());
        break;
      }
      case 'branch_summary': {
        checkTypes(rec, ['fromId', 'summary'], isStr, '', unknownFields);
        if ('fromHook' in rec && typeof rec.fromHook !== 'boolean') unknownFields.push('fromHook:type');
        if (this.emitUsage(rec.usage, 'usage.', base, events, unknownFields, {
          model: this.model,
          dedupeKey: base.recordId ? `pi:${base.recordId}` : undefined,
        })) mapped = true;
        events.push(meta());
        break;
      }
      case 'context_edit': {
        checkTypes(rec, ['targetId'], isStr, '', unknownFields);
        const replacement = obj(rec.replacement);
        if (replacement) unknownFields.push(...unknownKeys(replacement, REPLACEMENT_FIELDS, 'replacement.'));
        else if (rec.replacement !== null && rec.replacement !== undefined) unknownFields.push('replacement:type');
        events.push(meta());
        break;
      }
      case 'custom':
        checkTypes(rec, ['customType'], isStr, '', unknownFields);
        events.push(meta());
        break;
      case 'custom_message': {
        checkTypes(rec, ['customType'], isStr, '', unknownFields);
        if ('display' in rec && typeof rec.display !== 'boolean') unknownFields.push('display:type');
        const blocks = this.content(rec.content, 'content.', unknownFields);
        events.push(defined({
          kind: 'message' as const,
          ...base,
          role: 'user' as const,
          text: blocks.filter((b) => b.type === 'text').map((b) => str(b.raw.text) ?? '').join('\n'),
          injected: true,
          attachments: this.images(blocks),
        }));
        mapped = true;
        break;
      }
      case 'label':
        checkTypes(rec, ['targetId'], isStr, '', unknownFields);
        if (rec.label !== undefined && rec.label !== null && !isStr(rec.label)) unknownFields.push('label:type');
        events.push(meta());
        break;
      case 'session_info': {
        const name = str(rec.name);
        if (name) {
          events.push({ kind: 'session_info', ...base, title: name });
          mapped = true;
        }
        events.push(meta());
        break;
      }
    }
    return { events, type, status: mapped ? 'mapped' : 'passthrough', unknownFields };
  }

  end(): SessionEvent[] {
    return [];
  }

  private unknown(type: string, rec: Obj, line: number): RecordResult {
    return { events: [{ kind: 'unknown', line, reason: 'unknown_record_type', type, raw: rec }], type, status: 'unknown' };
  }

  /** Map one AgentMessage. Returns true when it produced more than a meta event. */
  private message(m: Obj, role: string, base: Base, events: SessionEvent[], unknownFields: string[], meta: () => SessionEvent): boolean {
    const prefix = 'message.';
    const blocks = this.content(m.content, prefix + 'content.', unknownFields);
    const texts = blocks.filter((b) => b.type === 'text').map((b) => str(b.raw.text) ?? '');
    const thoughts = blocks.filter((b) => b.type === 'thinking');
    const calls = blocks.filter((b) => b.type === 'toolCall');
    const attachments = this.images(blocks);
    const messageId = str(m.responseId) ?? base.recordId;
    const text = texts.join('\n');
    switch (role) {
      case 'system':
        events.push(defined({ kind: 'message' as const, ...base, role: 'system' as const, text, injected: true, attachments }));
        this.tools(m.toolsAdded, prefix + 'toolsAdded.', unknownFields, TOOL_FIELDS);
        this.tools(m.toolsRemoved, prefix + 'toolsRemoved.', unknownFields, TOOL_REFERENCE_FIELDS);
        return true;
      case 'user':
        events.push(defined({ kind: 'message' as const, ...base, role: 'user' as const, text, attachments }));
        return true;
      case 'assistant': {
        const model = str(m.model) ?? this.model;
        for (const b of thoughts) {
          events.push(defined({
            kind: 'reasoning' as const,
            ...base,
            text: str(b.raw.thinking) ?? '',
            encrypted: b.raw.redacted === true || undefined,
            messageId,
          }));
        }
        if (text || (!calls.length && !thoughts.length)) {
          events.push(defined({ kind: 'message' as const, ...base, role: 'assistant' as const, text, model, messageId, attachments }));
        }
        for (const b of calls) {
          const callId = str(b.raw.id) ?? this.syntheticId();
          this.calls.add(callId);
          events.push(defined({
            kind: 'tool_call' as const,
            ...base,
            callId,
            name: str(b.raw.name) ?? '',
            input: b.raw.arguments,
            namespace: str(b.raw.namespace),
            messageId,
          }));
        }
        const deferred = obj(m.deferred);
        if (deferred) unknownFields.push(...unknownKeys(deferred, DEFERRED_FIELDS, prefix + 'deferred.'));
        else if (m.deferred !== undefined) unknownFields.push(prefix + 'deferred:type');
        this.emitUsage(m.usage, prefix + 'usage.', base, events, unknownFields, {
          model,
          provider: str(m.provider),
          dedupeKey: base.recordId ? `pi:${base.recordId}` : undefined,
        });
        const stop = str(m.stopReason);
        const error = str(m.errorMessage);
        if (error || stop === 'error') {
          events.push(defined({ kind: 'agent_error' as const, ...base, message: error ?? 'model call failed', code: stop }));
        }
        return true;
      }
      case 'toolResult': {
        const callId = str(m.toolCallId) ?? this.syntheticId();
        const nested = obj(m.nestedCalls);
        if (nested) {
          unknownFields.push(...unknownKeys(nested, NESTED_CALLS_FIELDS, prefix + 'nestedCalls.'));
          for (const c of arr(nested.calls) ?? []) {
            const call = obj(c);
            if (call) unknownFields.push(...unknownKeys(call, NESTED_CALL_FIELDS, prefix + 'nestedCalls.calls[].'));
            else unknownFields.push(prefix + 'nestedCalls.calls[]:type');
          }
        } else if (m.nestedCalls !== undefined) unknownFields.push(prefix + 'nestedCalls:type');
        events.push(defined({
          kind: 'tool_result' as const,
          ...base,
          callId,
          name: str(m.toolName),
          output: text,
          isError: m.isError === true || undefined,
          orphan: this.calls.has(callId) ? undefined : true,
          attachments,
          details: m.details,
        }));
        this.emitUsage(m.usage, prefix + 'usage.', base, events, unknownFields, {
          model: this.model,
          dedupeKey: base.recordId ? `pi:${base.recordId}:tool` : undefined,
        });
        return true;
      }
      case 'custom':
      case 'hookMessage':
        events.push(defined({ kind: 'message' as const, ...base, role: 'user' as const, text, injected: true, attachments }));
        return true;
      default:
        // bashExecution, branchSummary and compactionSummary are context
        // messages Pi generates from other entries, not typed prompts.
        events.push(meta());
        return false;
    }
  }

  /** One billed call. Reports unknown fields and a changed field type as drift. */
  private emitUsage(v: unknown, prefix: string, base: Base, events: SessionEvent[], unknownFields: string[], info: { model?: string | undefined; provider?: string | undefined; dedupeKey?: string | undefined }): boolean {
    const u = obj(v);
    if (!u) {
      if (v !== undefined && v !== null) unknownFields.push(prefix.slice(0, -1) + ':type');
      return false;
    }
    unknownFields.push(...unknownKeys(u, USAGE_FIELDS, prefix));
    checkTypes(u, ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning', 'imageOutput', 'totalTokens'], isNum, prefix, unknownFields);
    const cost = obj(u.cost);
    if (cost) {
      unknownFields.push(...unknownKeys(cost, COST_FIELDS, prefix + 'cost.'));
      checkTypes(cost, ['input', 'output', 'cacheRead', 'cacheWrite', 'total'], isNum, prefix + 'cost.', unknownFields);
      if ('totalFromProvider' in cost && typeof cost.totalFromProvider !== 'boolean') unknownFields.push(prefix + 'cost.totalFromProvider:type');
    } else if (u.cost !== undefined && u.cost !== null) unknownFields.push(prefix + 'cost:type');
    const usage: TokenUsage = defined({
      input: num(u.input) ?? 0,
      output: num(u.output) ?? 0,
      cacheRead: num(u.cacheRead) ?? 0,
      cacheWrite: num(u.cacheWrite) ?? 0,
      reasoning: num(u.reasoning),
      cacheWrite1h: num(u.cacheWrite1h),
    });
    const dollars = num(cost?.total);
    events.push(defined({
      kind: 'usage' as const,
      ...base,
      model: info.model,
      provider: info.provider,
      usage,
      cost: dollars !== undefined && dollars > 0 ? dollars : undefined,
      dedupeKey: info.dedupeKey,
    }));
    return true;
  }

  /** Content may be a string (system, user, custom) or an array of blocks. */
  private content(v: unknown, prefix: string, unknownFields: string[]): Block[] {
    const p = prefix.endsWith('.') ? prefix.slice(0, -1) : prefix;
    if (v === undefined || v === null) return [];
    if (typeof v === 'string') return [{ type: 'text', raw: { type: 'text', text: v } }];
    if (!Array.isArray(v)) {
      unknownFields.push(p + ':type');
      return [];
    }
    const out: Block[] = [];
    for (const b of v) {
      if (!isObj(b)) {
        unknownFields.push(p + '[]:type');
        continue;
      }
      const type = str(b.type);
      if (!type || !CONTENT_TYPES.has(type)) {
        unknownFields.push(p + ':' + (type ?? '<untyped>'));
        continue;
      }
      unknownFields.push(...unknownKeys(b, CONTENT_FIELDS[type]!, p + '.'));
      checkTypes(b, ['text', 'textSignature', 'data', 'mimeType', 'thinking', 'thinkingSignature', 'id', 'name', 'namespace', 'argumentsError'], isStr, p + '.', unknownFields);
      out.push({ type, raw: b });
    }
    return out;
  }

  private images(blocks: Block[]): Attachment[] {
    return blocks.filter((b) => b.type === 'image').map((b) => defined({ type: 'image' as const, mediaType: str(b.raw.mimeType) }));
  }

  private tools(v: unknown, prefix: string, unknownFields: string[], known: ReadonlySet<string>): void {
    const list = arr(v);
    if (!list) {
      if (v !== undefined && v !== null) unknownFields.push(prefix.slice(0, -1) + ':type');
      return;
    }
    for (const t of list) {
      if (!isObj(t)) {
        unknownFields.push(prefix + '[]:type');
        continue;
      }
      unknownFields.push(...unknownKeys(t, known, prefix + '[]:'));
    }
  }

  private syntheticId(): string {
    return `pi-synthetic-${++this.synthetic}`;
  }
}

/**
 * Goose (aaif-goose/goose, formerly block/goose).
 *
 * Storage (see goose-find.ts for folders): one SQLite database
 * `sessions/sessions.db` for all sessions, plus legacy one-file-per-session
 * `sessions/<id>.jsonl` from releases before it. A ref from discovery is one
 * session (`file` = the database, `id` = the session id); a bare database
 * path (`id` = "*") reads every session in it, one after another, each
 * opening with its own `session_info`.
 *
 * Records and `line`: for the database, the 1-based ordinal of the source
 * row in read order: the `sessions` row, its `session_tags` rows, then its
 * `messages` rows and `usage_ledger` rows merged by time (a ledger row goes
 * before the first message written in a later second). For legacy JSONL,
 * the line number. The database's agent version is its schema version
 * (`schema-18`), the only version Goose stores; a version above the one the
 * catalogue was built from, an unknown table and an unknown column of a
 * table this adapter reads are reported as drift on the session record
 * (`schema_version:19`, `table:x`, `column:messages.x`).
 *
 * Messages: `content_json` holds `MessageContentBlock[]`. Text, images and
 * documents become one `message` event per row; tool requests and responses
 * become `tool_call` / `tool_result` (joined by the request id); thinking
 * becomes `reasoning`; `error` blocks become `agent_error`; confirmations,
 * action requests and system notifications are `meta`. A user-role row that
 * Goose wrote for the agent alone (`metadata.userVisible` false, or
 * `turnContext`) is `injected`. A row with `metadata.compactionSummary` is
 * the summary compaction left in place of the messages it removed: a
 * `compaction` event plus the message marked `compactSummary`. The removed
 * messages stay in the table with `agentVisible` false and are read as the
 * messages they were.
 *
 * Usage, normalised: Goose's `Usage` documents `input_tokens` as the total
 * input including cache reads and writes, with the cache fields as subsets
 * (crates/oi-kit-provider-types/src/conversation/token_usage.rs: "Parsers for
 * providers that report cache tokens separately from input (e.g. Anthropic,
 * Bedrock) must fold them into input_tokens"). So
 * `input = input_tokens - cache_read_tokens - cache_write_tokens`.
 * One usage event per `usage_ledger` row (one billed call, compaction calls
 * included; `cost` is the dollar cost Goose recorded, provider-reported or
 * estimated; the dedupe key is the session id plus the ledger row id). The
 * `carried_forward` row Goose inserts when a session from before the ledger
 * is resumed holds the older totals and has no model: it takes the session's
 * model (Inference: the session's current model, which may differ from the
 * one that made those older calls). Only a session with no ledger rows
 * (written before schema 15, or never resumed since) falls back to one usage
 * event from the session's accumulated totals. `metadata.usage` on messages
 * copies the ledger and is not counted. Reasoning tokens are not recorded
 * separately; `output` includes them as the providers count them, with one
 * known gap: Goose's Google format (`get_usage` in formats/google.rs) took
 * output as `candidatesTokenCount` alone until cb9cbec0 (#10354), first
 * released in v1.48.0 (2026-08-27), and only then added
 * `thoughtsTokenCount`. Google calls written by earlier releases store
 * output without the thinking tokens; the thinking count was never stored,
 * so there is nothing to add back.
 *
 * Checked and not a problem: a subagent's usage is never also in its
 * parent's totals. #10103 (fold subagent usage into the parent's
 * accumulated totals) was closed unmerged in favour of #10172, which shipped
 * in v1.42.0 with the ledger itself and keeps one ledger row per call in the
 * session that made it.
 *
 * Memory: rows are streamed; only the tool-name map grows with the session.
 */
import { pathsFingerprint, fileFingerprint } from '../fsutil.js';
import type { Attachment, Role, SessionEvent, SessionRef, TokenUsage } from '../schema.js';
import { openDb, type Db, type Row } from '../sqlite.js';
import { arr, checkTypes, defined, isNum, isObj, num, obj, str, tryJson, unknownKeys, type Obj } from '../util.js';
import {
  CALL_TOOL_RESULT_FIELDS,
  CONTENT_FIELDS,
  COST_SOURCES,
  INFERENCE_FIELDS,
  KNOWN_SCHEMA_VERSION,
  KNOWN_TABLES,
  LEDGER_COLUMNS,
  LEDGER_COUNT_COLUMNS,
  LEGACY_MESSAGE_FIELDS,
  LEGACY_META_FIELDS,
  MESSAGE_COLUMNS,
  MESSAGE_USAGE_FIELDS,
  METADATA_FIELDS,
  SESSION_COLUMNS,
  SESSION_COUNT_COLUMNS,
  TAG_COLUMNS,
  TOOL_RESULT_FIELDS,
} from './goose-catalog.js';
import { ALL_SESSIONS, findGoose, gooseClaims, gooseRefFor, gooseSniff } from './goose-find.js';
import { intOf, isCount, sqlTime, textOf } from './goose-util.js';
import { readJsonl } from './jsonl.js';
import type { Adapter, ReadContext, RecordParser, RecordResult } from './types.js';

const isJsonl = (ref: SessionRef): boolean => ref.file.endsWith('.jsonl');

export const goose: Adapter = {
  agent: 'goose',
  find: findGoose,
  refFor: gooseRefFor,
  read: (ref, ctx) => (isJsonl(ref) ? readJsonl(ref, ctx, new LegacyParser(ref)) : readDb(ref, ctx)),
  fingerprint: (ref) => (isJsonl(ref) ? fileFingerprint(ref) : pathsFingerprint([ref.file, ref.file + '-wal'])),
  claims: gooseClaims,
  sniff: gooseSniff,
};

type Base = { line: number; timestamp?: string; recordId?: string };

/** Normalised usage from Goose's inclusive input count (see the header). */
function usageOf(input: number, output: number, cacheRead: number, cacheWrite: number): TokenUsage {
  return { input: Math.max(0, input - cacheRead - cacheWrite), output, cacheRead, cacheWrite };
}
const total = (u: TokenUsage): number => u.input + u.output + u.cacheRead + u.cacheWrite;

/** Text and attachments of rmcp content blocks (tool results). */
function rmcpContent(blocks: unknown[], attachments: Attachment[]): string {
  const texts: string[] = [];
  for (const b of blocks) {
    if (!isObj(b)) continue;
    switch (str(b.type)) {
      case 'text':
        texts.push(str(b.text) ?? '');
        break;
      case 'image':
        attachments.push(defined({ type: 'image' as const, mediaType: str(b.mimeType) }));
        break;
      case 'audio':
        attachments.push(defined({ type: 'other' as const, mediaType: str(b.mimeType) }));
        break;
      case 'resource': {
        const r = obj(b.resource);
        if (str(r?.text) !== undefined) texts.push(str(r!.text)!);
        else attachments.push(defined({ type: 'file' as const, mediaType: str(r?.mimeType), source: str(r?.uri) }));
        break;
      }
      case 'resource_link':
        attachments.push(defined({ type: 'file' as const, mediaType: str(b.mimeType), source: str(b.uri) }));
        break;
    }
  }
  return texts.join('\n');
}

/** Maps one Goose `Message` (a database row or a legacy JSONL line) to events. Shared state: tool names, session model. */
class MessageMapper {
  private toolNames = new Map<string, string>();
  constructor(public sessionModel: string | undefined) {}

  map(roleRaw: string, content: unknown[], metadata: Obj | undefined, base: Base, fields: string[]): SessionEvent[] {
    const role: Role = roleRaw === 'assistant' ? 'assistant' : 'user';
    if (metadata) {
      fields.push(...unknownKeys(metadata, METADATA_FIELDS, 'metadata.'));
      const inf = obj(metadata.inference);
      if (inf) fields.push(...unknownKeys(inf, INFERENCE_FIELDS, 'metadata.inference.'));
      const u = obj(metadata.usage);
      if (u) {
        fields.push(...unknownKeys(u, MESSAGE_USAGE_FIELDS, 'metadata.usage.'));
        checkTypes(u, ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'], isNum, 'metadata.usage.', fields);
      }
    }
    const inference = obj(metadata?.inference);
    const model = role === 'assistant' ? str(inference?.resolvedModel) || str(inference?.requestedModel) || this.sessionModel : undefined;
    const compactSummary = metadata?.compactionSummary === true;
    const injected = role === 'user' && (metadata?.userVisible === false || metadata?.turnContext === true || compactSummary);

    const texts: string[] = [];
    const attachments: Attachment[] = [];
    const after: SessionEvent[] = [];
    const before: SessionEvent[] = [];
    for (const b of content) {
      if (!isObj(b)) {
        fields.push('content:<not-an-object>');
        after.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', raw: b });
        continue;
      }
      const type = str(b.type) ?? '<untyped>';
      const known = CONTENT_FIELDS[type];
      if (!known) {
        fields.push('content:' + type);
        after.push({ kind: 'unknown', ...base, reason: 'unknown_content_type', type, raw: b });
        continue;
      }
      fields.push(...unknownKeys(b, known, `content:${type}.`));
      switch (type) {
        case 'text':
          texts.push(str(b.text) ?? '');
          break;
        case 'image':
          attachments.push(defined({ type: 'image' as const, mediaType: str(b.mimeType) }));
          break;
        case 'document':
          attachments.push(defined({ type: 'document' as const, mediaType: str(b.mimeType), source: str(b.name) }));
          break;
        case 'thinking':
        case 'reasoning':
          before.push({ kind: 'reasoning', ...base, text: str(b.thinking) ?? str(b.text) ?? '' });
          break;
        case 'redactedThinking':
          before.push({ kind: 'reasoning', ...base, text: '', encrypted: true });
          break;
        case 'toolRequest':
        case 'frontendToolRequest':
          after.push(this.toolCall(b, base, fields, type === 'frontendToolRequest' ? 'frontend' : 'function'));
          break;
        case 'toolResponse':
          after.push(this.toolResult(b, base, fields));
          break;
        case 'error':
          after.push(defined({ kind: 'agent_error' as const, ...base, message: str(b.message) ?? '', code: str(b.kind) }));
          break;
        case 'contextLengthExceeded':
          after.push({ kind: 'agent_error', ...base, message: str(b.msg) ?? '', code: 'contextLengthExceeded' });
          break;
        case 'conversationCompacted':
          after.push(defined({ kind: 'compaction' as const, ...base, summary: str(b.msg) || undefined, trigger: 'conversationCompacted' }));
          break;
        default:
          // toolConfirmationRequest, actionRequired, systemNotification, summarizationRequested
          after.push({ kind: 'meta', ...base, type: 'content:' + type, raw: b });
      }
    }
    const events: SessionEvent[] = [...before];
    const text = texts.join('\n');
    if (compactSummary) events.push(defined({ kind: 'compaction' as const, ...base, summary: text || undefined }));
    if (texts.length || attachments.length || content.length === 0) {
      events.push(defined({
        kind: 'message' as const,
        ...base,
        role,
        text,
        model,
        injected: injected || undefined,
        attachments: attachments.length ? attachments : undefined,
        messageId: base.recordId,
        compactSummary: compactSummary || undefined,
      }));
    }
    events.push(...after);
    return events;
  }

  private toolCall(b: Obj, base: Base, fields: string[], toolType: string): SessionEvent {
    const callId = str(b.id) ?? '';
    const tc = obj(b.toolCall) ?? {};
    fields.push(...unknownKeys(tc, TOOL_RESULT_FIELDS, 'toolCall.'));
    const value = obj(tc.value);
    const name = str(value?.name) ?? '';
    this.toolNames.set(callId, name);
    // Extension tools are named `<extension>__<tool>` (ToolNameParts).
    const sep = name.indexOf('__');
    return defined({
      kind: 'tool_call' as const,
      ...base,
      callId,
      name,
      input: str(tc.status) === 'success' ? (value?.arguments ?? {}) : tc,
      toolType,
      namespace: sep > 0 ? name.slice(0, sep) : undefined,
    });
  }

  private toolResult(b: Obj, base: Base, fields: string[]): SessionEvent {
    const callId = str(b.id) ?? '';
    const tr = obj(b.toolResult) ?? {};
    fields.push(...unknownKeys(tr, TOOL_RESULT_FIELDS, 'toolResult.'));
    const attachments: Attachment[] = [];
    let output = '';
    let isError = false;
    let details: unknown;
    if (str(tr.status) === 'error') {
      isError = true;
      output = str(tr.error) ?? '';
      details = tr.error_data;
    } else if (Array.isArray(tr.value)) {
      // Before CallToolResult was stored whole, the value was the content list.
      output = rmcpContent(tr.value, attachments);
    } else {
      const v = obj(tr.value) ?? {};
      fields.push(...unknownKeys(v, CALL_TOOL_RESULT_FIELDS, 'toolResult.value.'));
      output = rmcpContent(arr(v.content) ?? [], attachments);
      isError = v.isError === true;
      details = v.structuredContent;
    }
    const name = this.toolNames.get(callId);
    return defined({
      kind: 'tool_result' as const,
      ...base,
      callId,
      name,
      output,
      isError: isError || undefined,
      attachments: attachments.length ? attachments : undefined,
      orphan: name === undefined ? true : undefined,
      details,
    });
  }
}

function modelOfConfig(v: unknown): string | undefined {
  const cfg = typeof v === 'string' ? obj(tryJson(v)) : obj(v);
  return str(cfg?.model_name) || undefined;
}

const secondsOf = (v: unknown): number => {
  const n = intOf(v) ?? (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN);
  if (Number.isNaN(n)) return Number.MAX_SAFE_INTEGER;
  return n > 10_000_000_000 ? Math.floor(n / 1000) : n;
};

async function* readDb(ref: SessionRef, ctx: ReadContext): AsyncGenerator<SessionEvent> {
  const db = await openDb(ref.file);
  if (typeof db === 'string') {
    ctx.report({ type: '<open-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: db };
    return;
  }
  const counter = { n: 0 };
  try {
    yield* readDbSessions(db, ref, ctx, counter);
  } catch (err) {
    // A corrupt or non-SQLite file, or a table changed under us.
    ctx.report({ type: '<read-error>', status: 'invalid', unknownFields: [] });
    yield { kind: 'unknown', line: counter.n + 1, reason: 'read_error', detail: err instanceof Error ? err.message : String(err) };
  } finally {
    db.close();
  }
}

function* readDbSessions(db: Db, ref: SessionRef, ctx: ReadContext, counter: { n: number }): Generator<SessionEvent> {
  const tables = db.tables();
  const drift: string[] = [];
  for (const t of tables) if (!KNOWN_TABLES.has(t) && !t.startsWith('sqlite_')) drift.push('table:' + t);
  const read: [string, ReadonlySet<string>][] = [['sessions', SESSION_COLUMNS], ['messages', MESSAGE_COLUMNS], ['usage_ledger', LEDGER_COLUMNS], ['session_tags', TAG_COLUMNS]];
  for (const [t, known] of read) if (tables.has(t)) for (const c of db.columns(t)) if (!known.has(c)) drift.push(`column:${t}.${c}`);
  let version: number | undefined;
  if (tables.has('schema_version')) version = intOf(db.all('SELECT MAX(version) AS v FROM schema_version')[0]?.v);
  if (version !== undefined && version > KNOWN_SCHEMA_VERSION) drift.push(`schema_version:${version}`);
  const agentVersion = version !== undefined ? `schema-${version}` : undefined;
  const report = (type: string, status: 'mapped' | 'passthrough' | 'unknown' | 'invalid', unknownFields: string[]): void =>
    ctx.report(defined({ type, status, unknownFields, agentVersion }));

  if (!tables.has('sessions')) {
    report('<no-sessions-table>', 'unknown', drift);
    yield { kind: 'unknown', line: 1, reason: 'read_error', detail: 'no sessions table: not a Goose session database' };
    return;
  }
  const ids = ref.id === ALL_SESSIONS ? db.all('SELECT id FROM sessions ORDER BY id').map((r) => String(r.id)) : [ref.id];
  for (const id of ids) yield* readOne(db, id, tables, drift, report, counter);
}

function* readOne(
  db: Db,
  id: string,
  tables: ReadonlySet<string>,
  drift: readonly string[],
  report: (type: string, status: 'mapped' | 'passthrough' | 'unknown' | 'invalid', unknownFields: string[]) => void,
  counter: { n: number },
): Generator<SessionEvent> {
  const row = db.all('SELECT * FROM sessions WHERE id = ?', id)[0];
  const sessionLine = ++counter.n;
  if (!row) {
    report('session', 'unknown', []);
    yield { kind: 'unknown', line: sessionLine, reason: 'read_error', detail: `session ${id} not found` };
    return;
  }
  const fields = [...drift];
  checkTypes(row, SESSION_COUNT_COLUMNS, isCount, '', fields);
  const model = modelOfConfig(textOf(row.model_config_json));
  const provider = str(row.provider_name) || undefined;
  const parent = str(row.parent_session_id) || undefined;
  const type = str(row.session_type);
  report('session', 'mapped', fields);
  const head: Base = defined({ line: sessionLine, timestamp: sqlTime(row.created_at) });
  yield defined({
    kind: 'session_info' as const,
    ...head,
    sessionId: id,
    cwd: str(row.working_dir) || undefined,
    title: str(row.name) || str(row.description) || undefined,
    model,
    parentSessionId: parent,
    subagent: parent || type === 'sub_agent' ? {} : undefined,
    origin: type,
  });
  yield { kind: 'meta', ...head, type: 'session', raw: row };

  if (tables.has('session_tags')) {
    for (const t of db.iterate('SELECT * FROM session_tags WHERE session_id = ? ORDER BY key', id)) {
      const line = ++counter.n;
      report('session_tag', 'passthrough', []);
      yield { kind: 'meta', line, type: 'session_tag', raw: t };
    }
  }

  const mapper = new MessageMapper(model);
  const empty = (): Iterator<Row> => [][Symbol.iterator]();
  const msgs = tables.has('messages') ? db.iterate('SELECT * FROM messages WHERE session_id = ? ORDER BY created_timestamp, id', id)[Symbol.iterator]() : empty();
  const ledger = tables.has('usage_ledger') ? db.iterate('SELECT * FROM usage_ledger WHERE session_id = ? ORDER BY created_timestamp, id', id)[Symbol.iterator]() : empty();
  let m = msgs.next();
  let u = ledger.next();
  let ledgerRows = 0;
  while (!m.done || !u.done) {
    if (!u.done && (m.done || secondsOf(u.value.created_timestamp) < secondsOf(m.value.created_timestamp))) {
      ledgerRows++;
      yield* ledgerRow(u.value, id, model, provider, ++counter.n, report);
      u = ledger.next();
    } else if (!m.done) {
      yield* messageRow(m.value, mapper, ++counter.n, report);
      m = msgs.next();
    }
  }

  if (ledgerRows === 0) {
    // Before the ledger (or a session never resumed since): the session's own totals, once.
    const acc = ['accumulated_input_tokens', 'accumulated_output_tokens', 'accumulated_total_tokens'].some((c) => row[c] !== null && row[c] !== undefined);
    const p = acc ? 'accumulated_' : '';
    const usage = usageOf(intOf(row[p + 'input_tokens']) ?? 0, intOf(row[p + 'output_tokens']) ?? 0, intOf(row[p + 'cache_read_tokens']) ?? 0, intOf(row[p + 'cache_write_tokens']) ?? 0);
    if (total(usage) > 0) {
      yield defined({
        kind: 'usage' as const,
        line: sessionLine,
        timestamp: sqlTime(row.updated_at) ?? head.timestamp,
        model,
        provider,
        usage,
        cost: num(row.accumulated_cost),
        dedupeKey: `goose:${id}:session-total`,
      });
    }
  }
}

function* ledgerRow(
  row: Row,
  sessionId: string,
  sessionModel: string | undefined,
  provider: string | undefined,
  line: number,
  report: (type: string, status: 'mapped', unknownFields: string[]) => void,
): Generator<SessionEvent> {
  const fields: string[] = [];
  checkTypes(row, LEDGER_COUNT_COLUMNS, isCount, '', fields);
  const source = str(row.cost_source);
  if (source && !COST_SOURCES.has(source)) fields.push('cost_source:' + source);
  const compaction = intOf(row.is_compaction) === 1;
  report(compaction ? 'usage_ledger:compaction' : 'usage_ledger', 'mapped', fields);
  const rowId = intOf(row.id);
  yield defined({
    kind: 'usage' as const,
    line,
    timestamp: sqlTime(row.created_timestamp),
    recordId: rowId !== undefined ? String(rowId) : undefined,
    model: str(row.model) || sessionModel,
    provider,
    usage: usageOf(intOf(row.input_tokens) ?? 0, intOf(row.output_tokens) ?? 0, intOf(row.cache_read_tokens) ?? 0, intOf(row.cache_write_tokens) ?? 0),
    cost: num(row.cost),
    dedupeKey: rowId !== undefined ? `goose:${sessionId}:ledger:${rowId}` : undefined,
  });
}

function* messageRow(
  row: Row,
  mapper: MessageMapper,
  line: number,
  report: (type: string, status: 'mapped' | 'unknown' | 'invalid', unknownFields: string[]) => void,
): Generator<SessionEvent> {
  const role = str(row.role) ?? '<missing>';
  const type = 'message:' + role;
  const base: Base = defined({ line, timestamp: sqlTime(row.created_timestamp), recordId: str(row.message_id) });
  const text = textOf(row.content_json);
  const content = text === undefined ? undefined : tryJson(text);
  if (text !== undefined && content === undefined) {
    report('<invalid-json>', 'invalid', []);
    yield { kind: 'unknown', ...base, reason: 'invalid_json', raw: text };
    return;
  }
  if (role !== 'user' && role !== 'assistant') {
    report(type, 'unknown', []);
    yield { kind: 'unknown', ...base, reason: 'unknown_record_type', type, raw: row };
    return;
  }
  if (!Array.isArray(content)) {
    report(type, 'unknown', ['content_json:type']);
    yield { kind: 'unknown', ...base, reason: 'malformed_record', type, raw: row };
    return;
  }
  const metaText = textOf(row.metadata_json);
  const metadata = metaText !== undefined ? obj(tryJson(metaText)) : undefined;
  const fields: string[] = [];
  const events = mapper.map(role, content, metadata, base, fields);
  report(type, 'mapped', fields);
  yield* events;
}

/**
 * Legacy JSONL (session/legacy.rs): the first line is the session metadata
 * (flat token fields), every later line a `Message`. No version is stored.
 * The session's totals become one usage event at the end, since these files
 * predate the per-call ledger.
 */
class LegacyParser implements RecordParser {
  readonly agentVersion = undefined;
  private records = 0;
  private meta: Obj | undefined;
  private mapper = new MessageMapper(undefined);
  private sessionId: string;
  private lastTime: string | undefined;

  constructor(ref: SessionRef) {
    this.sessionId = ref.id;
  }

  record(rec: Obj, line: number): RecordResult {
    this.records++;
    if (this.records === 1 && rec.role === undefined && rec.content === undefined) {
      this.meta = rec;
      const model = modelOfConfig(rec.model_config);
      this.mapper.sessionModel = model;
      const fields = unknownKeys(rec, LEGACY_META_FIELDS);
      checkTypes(rec, ['total_tokens', 'input_tokens', 'output_tokens', 'accumulated_total_tokens', 'accumulated_input_tokens', 'accumulated_output_tokens'], isCount, '', fields);
      const head: Base = defined({ line, timestamp: sqlTime(rec.created_at) });
      const parent = str(rec.parent_session_id) || undefined;
      const events: SessionEvent[] = [
        defined({
          kind: 'session_info' as const,
          ...head,
          sessionId: this.sessionId,
          cwd: str(rec.working_dir) || undefined,
          title: str(rec.name) || str(rec.description) || undefined,
          model,
          parentSessionId: parent,
          origin: str(rec.session_type),
        }),
        { kind: 'meta', ...head, type: 'session', raw: rec },
      ];
      return { events, type: 'session', status: 'mapped', unknownFields: fields };
    }
    const role = str(rec.role) ?? '<missing>';
    const type = 'message:' + role;
    const content = arr(rec.content);
    const base: Base = defined({ line, timestamp: sqlTime(rec.created), recordId: str(rec.id) });
    if (base.timestamp) this.lastTime = base.timestamp;
    if ((role !== 'user' && role !== 'assistant') || !content) {
      return { events: [{ kind: 'unknown', ...base, reason: role === 'user' || role === 'assistant' ? 'malformed_record' : 'unknown_record_type', type, raw: rec }], type, status: 'unknown' };
    }
    const fields = unknownKeys(rec, LEGACY_MESSAGE_FIELDS);
    const events = this.mapper.map(role, content, obj(rec.metadata), base, fields);
    return { events, type, status: 'mapped', unknownFields: fields };
  }

  end(): SessionEvent[] {
    const m = this.meta;
    if (!m) return [];
    // Flat fields as the files store them; nested `usage` objects as later Session serialisations do.
    // Accumulated totals when the file has any, else the plain ones; never a mix of the two.
    const accNested = obj(m.accumulated_usage);
    const hasAcc = accNested !== undefined || Object.keys(m).some((k) => k.startsWith('accumulated_') && k.endsWith('_tokens') && m[k] !== null);
    const nested = hasAcc ? accNested : obj(m.usage);
    const prefix = hasAcc ? 'accumulated_' : '';
    const pick = (flat: string, nestedKey: string): number => intOf(m[prefix + flat]) ?? intOf(nested?.[nestedKey]) ?? 0;
    const usage = usageOf(
      pick('input_tokens', 'input_tokens'),
      pick('output_tokens', 'output_tokens'),
      pick('cache_read_tokens', 'cache_read_input_tokens'),
      pick('cache_write_tokens', 'cache_write_input_tokens'),
    );
    if (total(usage) === 0) return [];
    return [defined({
      kind: 'usage' as const,
      line: 1,
      // Old files often lack updated_at; the last message is the closest time then.
      timestamp: sqlTime(m.updated_at) ?? this.lastTime ?? sqlTime(m.created_at),
      model: this.mapper.sessionModel,
      usage,
      cost: num(m.accumulated_cost),
      dedupeKey: `goose:${this.sessionId}:session-total`,
    })];
  }
}
